package controller

import (
	"context"
	"fmt"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// reconcileObjectStorePVC ensures the object store PVC exists.
func (r *GammaInstanceReconciler) reconcileObjectStorePVC(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	pvc := &corev1.PersistentVolumeClaim{
		ObjectMeta: metav1.ObjectMeta{
			Name:      ttsObjectStorePVCName(instance),
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, pvc, func() error {
		pvc.Labels = labelsForComponent(instance, "tts-object-store")
		// Only mutate fields that are safe to change on an existing bound PVC.
		if len(pvc.Spec.AccessModes) == 0 {
			pvc.Spec.AccessModes = []corev1.PersistentVolumeAccessMode{corev1.ReadWriteOnce}
		}
		if pvc.Spec.Resources.Requests == nil {
			pvc.Spec.Resources.Requests = corev1.ResourceList{}
		}
		pvc.Spec.Resources.Requests[corev1.ResourceStorage] = resource.MustParse(instance.Spec.TTS.ObjectStore.Storage.StorageSize())
		if instance.Spec.TTS.ObjectStore.Storage.StorageClassName != "" {
			sc := instance.Spec.TTS.ObjectStore.Storage.StorageClassName
			pvc.Spec.StorageClassName = &sc
		}
		return nil
	})
}

// reconcileObjectStoreService ensures the object store Service exists.
// D7: only the S3 API port is exposed. The filer/console port (9333) is used
// internally by the S3 gateway over localhost and must not be reachable by
// other pods in the namespace, so it is no longer published on the Service.
func (r *GammaInstanceReconciler) reconcileObjectStoreService(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	name := ttsObjectStoreName(instance)
	apiPort := instance.Spec.TTS.ObjectStore.Ports.APIPort()

	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, svc, func() error {
		svc.Labels = labelsForComponent(instance, "tts-object-store")
		applyServiceSpec(svc, corev1.ServiceSpec{
			Type: corev1.ServiceTypeClusterIP,
			Ports: []corev1.ServicePort{
				{
					Name:       "api",
					Port:       apiPort,
					TargetPort: intstr.FromInt32(apiPort),
					Protocol:   corev1.ProtocolTCP,
				},
			},
			Selector: selectorLabelsForComponent(instance, "tts-object-store"),
		})
		return nil
	})
}

// reconcileObjectStoreDeployment ensures the SeaweedFS deployment exists.
func (r *GammaInstanceReconciler) reconcileObjectStoreDeployment(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	name := ttsObjectStoreName(instance)
	labels := labelsForComponent(instance, "tts-object-store")
	selectorLabels := selectorLabelsForComponent(instance, "tts-object-store")
	replicas := int32(1)
	apiPort := instance.Spec.TTS.ObjectStore.Ports.APIPort()
	consolePort := instance.Spec.TTS.ObjectStore.Ports.ConsolePort()

	deploy := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: instance.Namespace,
		},
	}

	// C36: checksum of the object-store auth Secret, stamped on the pod
	// template so rotating the Secret rolls the Deployment (the store itself
	// must pick up the new creds before its clients do).
	objectStoreChecksum, err := r.objectStoreSecretChecksum(ctx, instance)
	if err != nil {
		return err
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
					// D8: restricted Pod Security. fsGroup 1000 makes the /data
					// PVC group-writable by the non-root seaweedfs process.
					SecurityContext: restrictedPodSecurityContext(int64Ptr(1000)),
					Containers: []corev1.Container{
						{
							Name:    "seaweedfs",
							Image:   instance.Spec.TTS.ObjectStore.ObjectStoreImage(),
							Command: []string{"weed"},
							Args: []string{
								"server",
								"-dir=/data",
								"-s3",
								fmt.Sprintf("-s3.port=%d", apiPort),
								fmt.Sprintf("-master.port=%d", consolePort+1),
								fmt.Sprintf("-filer.port=%d", consolePort),
							},
							Env: objectStoreCredEnvVars(objectStoreSecretName(instance)),
							Ports: []corev1.ContainerPort{
								{Name: "api", ContainerPort: apiPort, Protocol: corev1.ProtocolTCP},
								{Name: "console", ContainerPort: consolePort, Protocol: corev1.ProtocolTCP},
							},
							Resources: guaranteedResources(instance.Spec.TTS.ObjectStore.Resources, "250m", "512Mi"), // D9: Guaranteed QoS
							// D8: run non-root (uid 1000) with dropped caps.
							SecurityContext: restrictedContainerSecurityContext(int64Ptr(1000)),
							VolumeMounts: []corev1.VolumeMount{
								{Name: "data", MountPath: "/data"},
							},
							// D10: the S3 root "/" returns 403/404, so an HTTP
							// probe fails and crash-loops the store (which gates
							// the whole TTS stack). Use a TCP probe on the S3
							// port instead — it succeeds once the listener is up.
							ReadinessProbe: &corev1.Probe{
								ProbeHandler: corev1.ProbeHandler{
									TCPSocket: &corev1.TCPSocketAction{
										Port: intstr.FromInt32(apiPort),
									},
								},
								InitialDelaySeconds: 10,
								PeriodSeconds:       10,
							},
							LivenessProbe: &corev1.Probe{
								ProbeHandler: corev1.ProbeHandler{
									TCPSocket: &corev1.TCPSocketAction{
										Port: intstr.FromInt32(apiPort),
									},
								},
								InitialDelaySeconds: 30,
								PeriodSeconds:       20,
							},
						},
					},
					Volumes: []corev1.Volume{
						{
							Name: "data",
							VolumeSource: corev1.VolumeSource{
								PersistentVolumeClaim: &corev1.PersistentVolumeClaimVolumeSource{
									ClaimName: ttsObjectStorePVCName(instance),
								},
							},
						},
					},
				},
			},
		}
		return nil
	})
}
