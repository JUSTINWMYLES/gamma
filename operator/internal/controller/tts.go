package controller

import (
	"context"
	"fmt"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	"k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/intstr"
	"sigs.k8s.io/controller-runtime/pkg/client"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

const (
	defaultTTSWorkerHealthFile          = "/tmp/gamma-tts-worker-health"
	defaultTTSWorkerHealthMaxAgeSeconds = "120"
)

// reconcileTTSAPIService ensures the TTS API service exists.
func (r *GammaInstanceReconciler) reconcileTTSAPIService(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	name := ttsAPIName(instance)
	port := instance.Spec.TTS.API.APIPort()

	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, svc, func() error {
		svc.Labels = labelsForComponent(instance, "tts-api")
		applyServiceSpec(svc, corev1.ServiceSpec{
			Type: corev1.ServiceTypeClusterIP,
			Ports: []corev1.ServicePort{
				{
					Name:       "http",
					Port:       port,
					TargetPort: intstr.FromInt32(port),
					Protocol:   corev1.ProtocolTCP,
				},
			},
			Selector: selectorLabelsForComponent(instance, "tts-api"),
		})
		return nil
	})
}

// reconcileTTSAPIDeployment ensures the TTS API deployment exists.
func (r *GammaInstanceReconciler) reconcileTTSAPIDeployment(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	name := ttsAPIName(instance)
	labels := labelsForComponent(instance, "tts-api")
	selectorLabels := selectorLabelsForComponent(instance, "tts-api")
	replicas := instance.Spec.TTS.API.APIReplicas()
	port := instance.Spec.TTS.API.APIPort()

	// L8: REDIS_URL (which embeds the password) is mounted from the auth Secret
	// via secretKeyRef — the Deployment spec never carries the plaintext.
	env := buildTTSEnv(instance, true)

	// C36: checksum of the object-store auth Secret, stamped on the pod
	// template so rotating the Secret rolls the Deployment.
	objectStoreChecksum, err := r.objectStoreSecretChecksum(ctx, instance)
	if err != nil {
		return err
	}

	deploy := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, deploy, func() error {
		deploy.Labels = labels
		podAnnotations := map[string]string{}
		if objectStoreChecksum != "" {
			podAnnotations[objectStoreSecretChecksumAnnotation] = objectStoreChecksum
		}
		deploy.Spec = appsv1.DeploymentSpec{
			Replicas: &replicas,
			Selector: &metav1.LabelSelector{MatchLabels: selectorLabels},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: labels, Annotations: podAnnotations},
				Spec: corev1.PodSpec{
					// D8: restricted Pod Security (image runs as non-root gamma).
					SecurityContext: restrictedPodSecurityContext(nil),
					Containers: []corev1.Container{
						{
							Name:      "tts-api",
							Image:     instance.Spec.TTS.API.APIImage(),
							Ports:     []corev1.ContainerPort{{Name: "http", ContainerPort: port, Protocol: corev1.ProtocolTCP}},
							Env:       env,
							Resources: guaranteedResources(instance.Spec.TTS.API.Resources, "100m", "256Mi"), // D9: Guaranteed QoS
							// D8: restricted container security (image USER gamma).
							SecurityContext: restrictedContainerSecurityContext(nil),
							// M8: readiness gates on /readyz (worker heartbeat), not
							// /healthz (always 200) — otherwise the API pod reports
							// Ready before any TTS worker exists.
							ReadinessProbe: &corev1.Probe{
								ProbeHandler: corev1.ProbeHandler{
									HTTPGet: &corev1.HTTPGetAction{
										Path: "/readyz",
										Port: intstr.FromInt32(port),
									},
								},
								InitialDelaySeconds: 5,
								PeriodSeconds:       10,
								TimeoutSeconds:      5,
							},
							LivenessProbe: &corev1.Probe{
								ProbeHandler: corev1.ProbeHandler{
									HTTPGet: &corev1.HTTPGetAction{
										Path: "/healthz",
										Port: intstr.FromInt32(port),
									},
								},
								InitialDelaySeconds: 15,
								PeriodSeconds:       20,
							},
						},
					},
				},
			},
		}
		return nil
	})
}

// reconcileTTSWorkerDeployment ensures the TTS worker deployment exists.
func (r *GammaInstanceReconciler) reconcileTTSWorkerDeployment(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	name := ttsWorkerName(instance)
	labels := labelsForComponent(instance, "tts-worker")
	selectorLabels := selectorLabelsForComponent(instance, "tts-worker")
	replicas := instance.Spec.TTS.Worker.WorkerReplicas()
	healthPort := instance.Spec.TTS.Worker.WorkerHealthPort()

	// L8: REDIS_URL is mounted from the auth Secret via secretKeyRef.
	env := buildTTSEnv(instance, false)

	// C36: checksum of the object-store auth Secret, stamped on the pod
	// template so rotating the Secret rolls the Deployment.
	objectStoreChecksum, err := r.objectStoreSecretChecksum(ctx, instance)
	if err != nil {
		return err
	}

	deploy := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, deploy, func() error {
		deploy.Labels = labels
		podAnnotations := map[string]string{}
		if objectStoreChecksum != "" {
			podAnnotations[objectStoreSecretChecksumAnnotation] = objectStoreChecksum
		}
		deploy.Spec = appsv1.DeploymentSpec{
			Replicas: &replicas,
			Selector: &metav1.LabelSelector{MatchLabels: selectorLabels},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: labels, Annotations: podAnnotations},
				Spec: corev1.PodSpec{
					// D8: restricted Pod Security (image runs as non-root gamma).
					SecurityContext: restrictedPodSecurityContext(nil),
					Containers: []corev1.Container{
						{
							Name:  "tts-worker",
							Image: instance.Spec.TTS.Worker.WorkerImage(),
							Env:   env,
							Ports: []corev1.ContainerPort{
								{Name: "health", ContainerPort: healthPort, Protocol: corev1.ProtocolTCP},
							},
							Resources: guaranteedResources(instance.Spec.TTS.Worker.Resources, "1000m", "2Gi"), // D9: Guaranteed QoS
							// D8: restricted container security (image USER gamma).
							SecurityContext: restrictedContainerSecurityContext(nil),
							ReadinessProbe: &corev1.Probe{
								ProbeHandler: corev1.ProbeHandler{
									HTTPGet: &corev1.HTTPGetAction{
										Path: "/healthz",
										Port: intstr.FromInt32(healthPort),
									},
								},
								InitialDelaySeconds: 10,
								PeriodSeconds:       20,
								TimeoutSeconds:      10,
							},
							LivenessProbe: &corev1.Probe{
								ProbeHandler: corev1.ProbeHandler{
									HTTPGet: &corev1.HTTPGetAction{
										Path: "/healthz",
										Port: intstr.FromInt32(healthPort),
									},
								},
								InitialDelaySeconds: 60,
								PeriodSeconds:       30,
								TimeoutSeconds:      10,
							},
						},
					},
				},
			},
		}
		return nil
	})
}

func buildTTSEnv(instance *gammav1alpha1.GammaInstance, isAPI bool) []corev1.EnvVar {
	objectStoreEndpoint := objectStoreServiceEndpoint(instance)
	// D1: source object-store creds from the user SecretRef or the
	// operator-generated auth Secret (never the baked-in defaults).
	env := []corev1.EnvVar{
		// L8: REDIS_URL (which embeds the password) is mounted from the auth
		// Secret via secretKeyRef — the Deployment spec never carries the
		// plaintext password.
		{
			Name: "REDIS_URL",
			ValueFrom: &corev1.EnvVarSource{
				SecretKeyRef: &corev1.SecretKeySelector{
					LocalObjectReference: corev1.LocalObjectReference{
						Name: redisAuthSecretName(instance),
					},
					Key: redisURLKey,
				},
			},
		},
		{Name: "TTS_REDIS_KEY_PREFIX", Value: instance.Spec.TTS.Config.RedisKeyPrefixValue()},
		{Name: "MINIO_ENDPOINT", Value: objectStoreEndpoint},
		{Name: "MINIO_USE_SSL", Value: "false"},
	}
	env = append(env, objectStoreCredEnvVars(objectStoreSecretName(instance))...)
	env = append(env,
		corev1.EnvVar{Name: "MINIO_BUCKET_NAME", Value: instance.Spec.TTS.Config.BucketNameValue()},
		corev1.EnvVar{Name: "TTS_MODEL_VERSION", Value: instance.Spec.TTS.Config.ModelVersionValue()},
		corev1.EnvVar{Name: "TTS_VOICE_MANIFEST_PATH", Value: "/app/voices/manifest.json"},
	)

	// Rename the env var names for API/worker containers
	for i := range env {
		switch env[i].Name {
		case "WEED_S3_ACCESS_KEY":
			env[i].Name = "MINIO_ACCESS_KEY"
		case "WEED_S3_SECRET_KEY":
			env[i].Name = "MINIO_SECRET_KEY"
		}
	}

	if isAPI {
		env = append(env,
			corev1.EnvVar{Name: "PORT", Value: fmt.Sprintf("%d", instance.Spec.TTS.API.APIPort())},
			corev1.EnvVar{Name: "TTS_REQUIRE_WORKER_READY", Value: boolString(instance.Spec.TTS.Config.RequireWorkerReadyEnabled())},
			corev1.EnvVar{Name: "TTS_REQUIRE_CUSTOM_VOICE_PACK", Value: boolString(instance.Spec.TTS.Config.RequireCustomVoicePackEnabled())},
			// D3: the API enforces "Authorization: Bearer <token>" against the
			// operator-generated token. The worker never calls the API (it
			// consumes the Redis queue directly), so only the API gets it here;
			// the Gamma server gets its own copy in buildServerEnv.
			ttsAPITokenEnvVar(instance),
		)
	} else {
		env = append(env,
			corev1.EnvVar{Name: "TTS_LOG_LEVEL", Value: "INFO"},
			corev1.EnvVar{Name: "TTS_WORKER_HEALTH_FILE", Value: defaultTTSWorkerHealthFile},
			corev1.EnvVar{Name: "TTS_WORKER_HEALTH_PORT", Value: fmt.Sprintf("%d", instance.Spec.TTS.Worker.WorkerHealthPort())},
			corev1.EnvVar{Name: "TTS_WORKER_HEALTH_MAX_AGE_SECONDS", Value: defaultTTSWorkerHealthMaxAgeSeconds},
			corev1.EnvVar{Name: "TTS_WARMUP_ENABLED", Value: "true"},
			corev1.EnvVar{Name: "TTS_WORKER_LEASE_DURATION", Value: "300s"},
		)
	}

	return env
}

func boolString(value bool) string {
	if value {
		return "true"
	}
	return "false"
}

// cleanupTTS removes TTS resources when tts.enabled is false.
func (r *GammaInstanceReconciler) cleanupTTS(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	objects := []clientObjectKey{
		{name: ttsWorkerName(instance), object: &appsv1.Deployment{}},
		{name: ttsAPIName(instance), object: &appsv1.Deployment{}},
		{name: ttsAPIName(instance), object: &corev1.Service{}},
		{name: ttsAPIAuthSecretName(instance), object: &corev1.Secret{}},
	}

	for _, item := range objects {
		if err := r.getAndDelete(ctx, instance.Namespace, item); err != nil {
			return err
		}
	}

	return nil
}

func (r *GammaInstanceReconciler) cleanupSharedObjectStore(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	objects := []clientObjectKey{
		{name: ttsObjectStoreName(instance), object: &appsv1.Deployment{}},
		{name: ttsObjectStoreName(instance), object: &corev1.Service{}},
		{name: ttsObjectStoreName(instance), object: &policyv1.PodDisruptionBudget{}},
		{name: ttsObjectStorePVCName(instance), object: &corev1.PersistentVolumeClaim{}},
	}

	for _, item := range objects {
		if err := r.getAndDelete(ctx, instance.Namespace, item); err != nil {
			return err
		}
	}

	return nil
}

type clientObjectKey struct {
	name   string
	object client.Object
}

func (r *GammaInstanceReconciler) getAndDelete(ctx context.Context, namespace string, item clientObjectKey) error {
	err := r.Get(ctx, types.NamespacedName{Name: item.name, Namespace: namespace}, item.object)
	if errors.IsNotFound(err) {
		return nil
	}
	if err != nil {
		return err
	}
	return r.deleteResource(ctx, item.object)
}
