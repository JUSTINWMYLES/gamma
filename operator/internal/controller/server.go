package controller

import (
	"context"
	"strings"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// reconcileServerDeployment ensures the server Deployment exists and matches the desired state.
func (r *GammaInstanceReconciler) reconcileServerDeployment(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	serverName := serverName(instance)
	labels := labelsForComponent(instance, "server")
	selectorLabels := selectorLabelsForComponent(instance, "server")
	// Colyseus rooms are pod-local — scaling beyond 1 replica causes
	// "seat reservation expired" errors because WebSocket connections
	// may land on a pod that does not host the room. Without a
	// @colyseus/proxy layer for room-aware routing, cap replicas at 1 (D15).
	replicas := capServerReplicas(instance, instance.Spec.Server.ServerReplicas())
	port := instance.Spec.Server.ServerPort()

	deploy := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{
			Name:      serverName,
			Namespace: instance.Namespace,
		},
	}

	// C36: checksum of the object-store auth Secret, stamped on the pod
	// template so rotating the Secret rolls the Deployment (pods otherwise
	// keep stale in-memory creds and 403 against the store).
	objectStoreChecksum, err := r.objectStoreSecretChecksum(ctx, instance)
	if err != nil {
		return err
	}

	return r.createOrUpdate(ctx, instance, deploy, func() error {
		deploy.Labels = labels

		// Apply spec.server.annotations to both the Deployment object and its
		// pod template (D42). The field is documented as "annotations applied to
		// the server Deployment" but was previously read only by hasColyseusProxy
		// and never written onto the reconciled resource, so LB/mesh annotations
		// were silently ignored.
		annotations := map[string]string{}
		for k, v := range instance.Spec.Server.Annotations {
			annotations[k] = v
		}
		if objectStoreChecksum != "" {
			annotations[objectStoreSecretChecksumAnnotation] = objectStoreChecksum
		}
		deploy.Annotations = annotations

		// Build environment variables.
		env := buildServerEnv(instance)

		// When autoscaling is active, do not set replicas (let HPA manage it).
		// On the update path, the apiserver's SetDefaults_Deployment stamps a nil
		// spec.replicas to 1, resetting whatever the HPA scaled to — so preserve
		// the live object's replica count when autoscaling manages this
		// Deployment (D46).
		autoscalingEnabled := instance.Spec.Autoscaling != nil && instance.Spec.Autoscaling.Enabled
		var replicaPtr *int32
		if !autoscalingEnabled {
			replicaPtr = &replicas
		}
		var existingReplicas *int32
		if autoscalingEnabled && deploy.ResourceVersion != "" {
			existingReplicas = deploy.Spec.Replicas
		}

		maxUnavailable := intstr.FromInt32(0)
		maxSurge := intstr.FromInt32(1)

		deploy.Spec = appsv1.DeploymentSpec{
			Replicas: replicaPtr,
			Selector: &metav1.LabelSelector{
				MatchLabels: selectorLabels,
			},
			Strategy: appsv1.DeploymentStrategy{
				Type: appsv1.RollingUpdateDeploymentStrategyType,
				RollingUpdate: &appsv1.RollingUpdateDeployment{
					MaxUnavailable: &maxUnavailable,
					MaxSurge:       &maxSurge,
				},
			},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{
					Labels:      labels,
					Annotations: annotations,
				},
				Spec: corev1.PodSpec{
					// D20: the grace period must cover the preStop drain
					// (65s) plus time for the server to shut down after it.
					TerminationGracePeriodSeconds: int64Ptr(90),
					SecurityContext:               restrictedPodSecurityContext(nil),
					Containers: []corev1.Container{
						{
							Name:  "server",
							Image: instance.Spec.Server.Image,
							Ports: []corev1.ContainerPort{
								{
									Name:          "ws",
									ContainerPort: port,
									Protocol:      corev1.ProtocolTCP,
								},
							},
							Env: env,
							// D9: Guaranteed-QoS defaults (250m/512Mi) unless
							// the spec overrides resources.
							Resources: guaranteedResources(instance.Spec.Server.Resources, "250m", "512Mi"),
							// D8: restricted Pod Security. The server image runs
							// as the non-root `node` user (uid 1000).
							SecurityContext: restrictedContainerSecurityContext(int64Ptr(1000)),
							ReadinessProbe: &corev1.Probe{
								ProbeHandler: corev1.ProbeHandler{
									HTTPGet: &corev1.HTTPGetAction{
										Path: "/health",
										Port: intstr.FromInt32(port),
									},
								},
								InitialDelaySeconds: 5,
								PeriodSeconds:       10,
							},
							LivenessProbe: &corev1.Probe{
								ProbeHandler: corev1.ProbeHandler{
									HTTPGet: &corev1.HTTPGetAction{
										Path: "/health",
										Port: intstr.FromInt32(port),
									},
								},
								InitialDelaySeconds: 15,
								PeriodSeconds:       20,
							},
							Lifecycle: &corev1.Lifecycle{
								PreStop: &corev1.LifecycleHandler{
									Exec: &corev1.ExecAction{
										// D20: drain longer than the reconnect
										// grace window (RECONNECT_GRACE_SECONDS,
										// up to 60s) so rolling updates do not
										// kill sessions that are still
										// reclaimable.
										Command: []string{"sh", "-c", "sleep 65"},
									},
								},
							},
						},
					},
					Affinity: &corev1.Affinity{
						PodAntiAffinity: &corev1.PodAntiAffinity{
							PreferredDuringSchedulingIgnoredDuringExecution: []corev1.WeightedPodAffinityTerm{
								{
									Weight: 100,
									PodAffinityTerm: corev1.PodAffinityTerm{
										LabelSelector: &metav1.LabelSelector{
											MatchLabels: selectorLabels,
										},
										TopologyKey: "kubernetes.io/hostname",
									},
								},
							},
						},
					},
				},
			},
		}
		// Restore the live replica count after the wholesale spec replace
		// above (see the existingReplicas capture at the top of the mutate).
		if existingReplicas != nil {
			deploy.Spec.Replicas = existingReplicas
		}
		return nil
	})
}

// buildServerEnv constructs the environment variable list for the server container.
func buildServerEnv(instance *gammav1alpha1.GammaInstance) []corev1.EnvVar {
	var env []corev1.EnvVar

	if instance.Spec.Redis.IsRedisEnabled() {
		// L8: REDIS_URL (which embeds the password) is mounted from the auth
		// Secret via secretKeyRef — the Deployment spec never carries the
		// plaintext password.
		env = append(env,
			corev1.EnvVar{Name: "STATE_BACKEND", Value: "redis"},
			corev1.EnvVar{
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
		)
	} else {
		env = append(env,
			corev1.EnvVar{Name: "STATE_BACKEND", Value: "memory"},
		)
	}

	// D44: `COLYSEUS_SEAT_RESERVATION_TIME` was injected with a misleading
	// "safety margin" claim, but the server never reads it (seat reservation
	// time is set in code, not env). Removed to avoid dead configuration.

	// Inject OTEL environment variables when observability is explicitly configured.
	obs := instance.Spec.Observability
	if obs.Enabled != nil {
		if *obs.Enabled {
			env = append(env, corev1.EnvVar{Name: "OTEL_ENABLED", Value: "true"})
			if obs.OTLPEndpoint != "" {
				env = append(env, corev1.EnvVar{Name: "OTEL_EXPORTER_OTLP_ENDPOINT", Value: obs.OTLPEndpoint})
			}
			if obs.ServiceName != "" {
				env = append(env, corev1.EnvVar{Name: "OTEL_SERVICE_NAME", Value: obs.ServiceName})
			}
		} else {
			env = append(env, corev1.EnvVar{Name: "OTEL_ENABLED", Value: "false"})
		}
	}

	if instance.Spec.TTS.IsTTSEnabled() {
		env = append(env, corev1.EnvVar{Name: "TTS_API_URL", Value: ttsAPIServiceURL(instance)})
		// D3: shared bearer token for the TTS API, sourced from the
		// operator-generated auth Secret.
		env = append(env, ttsAPITokenEnvVar(instance))
	}

	// D19: explicit browser-origin allowlist. When empty, no ALLOWED_ORIGINS
	// is injected and the server fails closed to same-origin requests.
	if len(instance.Spec.Server.AllowedOrigins) > 0 {
		env = append(env, corev1.EnvVar{Name: "ALLOWED_ORIGINS", Value: strings.Join(instance.Spec.Server.AllowedOrigins, ",")})
	}

	if instance.Spec.AudioOverlay.UsesObjectStore() {
		env = append(env,
			corev1.EnvVar{Name: "AUDIO_OVERLAY_OBJECT_STORE_ENDPOINT", Value: objectStoreServiceEndpoint(instance)},
			corev1.EnvVar{Name: "AUDIO_OVERLAY_OBJECT_STORE_USE_SSL", Value: "false"},
		)
		// D1: source object-store creds from the user SecretRef or the
		// operator-generated auth Secret (never the baked-in defaults).
		env = append(env, objectStoreCredEnvVars(objectStoreSecretName(instance))...)
		env = append(env,
			corev1.EnvVar{Name: "AUDIO_OVERLAY_OBJECT_STORE_BUCKET", Value: instance.Spec.AudioOverlay.ObjectStore.BucketNameValue()},
			corev1.EnvVar{Name: "AUDIO_OVERLAY_OBJECT_STORE_PREFIX", Value: instance.Spec.AudioOverlay.ObjectStore.PrefixValue()},
		)

		for i := range env {
			switch env[i].Name {
			case "WEED_S3_ACCESS_KEY":
				env[i].Name = "AUDIO_OVERLAY_OBJECT_STORE_ACCESS_KEY"
			case "WEED_S3_SECRET_KEY":
				env[i].Name = "AUDIO_OVERLAY_OBJECT_STORE_SECRET_KEY"
			}
		}
	}

	// Append user-supplied env vars.
	env = append(env, instance.Spec.Server.Env...)

	// Append secret-sourced env vars (e.g. third-party API keys).
	for _, s := range instance.Spec.Server.SecretEnvVars {
		env = append(env, corev1.EnvVar{
			Name: s.Name,
			ValueFrom: &corev1.EnvVarSource{
				SecretKeyRef: &corev1.SecretKeySelector{
					LocalObjectReference: corev1.LocalObjectReference{
						Name: s.SecretName,
					},
					Key: s.SecretKey,
				},
			},
		})
	}

	return env
}

// reconcileServerService ensures the server Service exists with sticky sessions.
func (r *GammaInstanceReconciler) reconcileServerService(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	serverName := serverName(instance)
	port := instance.Spec.Server.ServerPort()
	timeoutSeconds := int32(3600)

	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{
			Name:      serverName,
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, svc, func() error {
		svc.Labels = labelsForComponent(instance, "server")
		applyServiceSpec(svc, corev1.ServiceSpec{
			Type:            corev1.ServiceTypeClusterIP,
			SessionAffinity: corev1.ServiceAffinityClientIP,
			SessionAffinityConfig: &corev1.SessionAffinityConfig{
				ClientIP: &corev1.ClientIPConfig{
					TimeoutSeconds: &timeoutSeconds,
				},
			},
			Ports: []corev1.ServicePort{
				{
					Name:       "ws",
					Port:       port,
					TargetPort: intstr.FromInt32(port),
					Protocol:   corev1.ProtocolTCP,
				},
			},
			Selector: selectorLabelsForComponent(instance, "server"),
		})
		return nil
	})
}

func int64Ptr(i int64) *int64 {
	return &i
}

// hasColyseusProxy returns true when the GammaInstance spec indicates a
// @colyseus/proxy layer is deployed, which enables room-aware routing
// across multiple server pods.
func hasColyseusProxy(instance *gammav1alpha1.GammaInstance) bool {
	if instance.Spec.Server.Annotations == nil {
		return false
	}
	_, ok := instance.Spec.Server.Annotations["gamma.io/colyseus-proxy"]
	return ok
}

// capServerReplicas enforces the single-replica ceiling for the game server
// (D15): Colyseus rooms live in pod-local memory, so without a
// @colyseus/proxy routing layer the server can only ever run 1 replica
// regardless of the requested count. All replica-count decisions (Reconcile
// validation, the server Deployment, and the HPA bounds) go through this one
// helper so the rule cannot drift between call sites.
func capServerReplicas(instance *gammav1alpha1.GammaInstance, desired int32) int32 {
	if !hasColyseusProxy(instance) && desired > 1 {
		return 1
	}
	return desired
}
