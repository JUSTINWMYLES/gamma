package controller

import (
	"context"
	"fmt"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// objectStoreComponent is the component label of the in-cluster object store
// (SeaweedFS) and everything the operator creates for it.
const objectStoreComponent = "object-store"

// objectStoreClientEnv returns the connection env for one of the game
// server's object-store clients, under prefix (AUDIO_OVERLAY_OBJECT_STORE_ or
// TTS_OBJECT_STORE_): endpoint, TLS, the access/secret keys (always through
// secretKeyRefs) and, for an external service with one set, the region. The
// caller adds the bucket and prefix.
func objectStoreClientEnv(instance *gammav1alpha1.GammaInstance, prefix string) []corev1.EnvVar {
	if ext := instance.Spec.ObjectStore.External; ext != nil {
		env := []corev1.EnvVar{
			{Name: prefix + "ENDPOINT", Value: ext.Endpoint},
			{Name: prefix + "USE_SSL", Value: boolString(ext.UseSSLValue())},
		}
		env = append(env, objectStoreCredEnvVars(ext.SecretRef.Name, prefix+"ACCESS_KEY", prefix+"SECRET_KEY")...)
		if ext.Region != "" {
			env = append(env, corev1.EnvVar{Name: prefix + "REGION", Value: ext.Region})
		}
		return env
	}

	// In-cluster SeaweedFS: plain HTTP inside the namespace (the
	// NetworkPolicy admits only this instance's pods), D1 credentials from the
	// user SecretRef or the operator-generated auth Secret.
	env := []corev1.EnvVar{
		{Name: prefix + "ENDPOINT", Value: objectStoreServiceEndpoint(instance)},
		{Name: prefix + "USE_SSL", Value: "false"},
	}
	return append(env, objectStoreCredEnvVars(objectStoreSecretName(instance), prefix+"ACCESS_KEY", prefix+"SECRET_KEY")...)
}

// cleanupObjectStore removes the in-cluster object store when nothing uses it
// or the object store is external (only objects this instance controls,
// INF-15).
func (r *GammaInstanceReconciler) cleanupObjectStore(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	objects := []clientObjectKey{
		{name: objectStoreName(instance), object: &appsv1.Deployment{}},
		{name: objectStoreName(instance), object: &corev1.Service{}},
		{name: objectStoreName(instance), object: &policyv1.PodDisruptionBudget{}},
		{name: objectStoreName(instance), object: &networkingv1.NetworkPolicy{}},
		{name: objectStorePVCName(instance), object: &corev1.PersistentVolumeClaim{}},
		{name: objectStoreAuthSecretName(instance), object: &corev1.Secret{}},
	}

	for _, item := range objects {
		if err := r.getAndDelete(ctx, instance, item); err != nil {
			return err
		}
	}

	return nil
}

// reconcileObjectStorePVC ensures the object store PVC exists.
func (r *GammaInstanceReconciler) reconcileObjectStorePVC(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	pvc := &corev1.PersistentVolumeClaim{
		ObjectMeta: metav1.ObjectMeta{
			Name:      objectStorePVCName(instance),
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, pvc, func() error {
		pvc.Labels = labelsForComponent(instance, objectStoreComponent)
		// Only mutate fields that are safe to change on an existing bound PVC.
		if len(pvc.Spec.AccessModes) == 0 {
			pvc.Spec.AccessModes = []corev1.PersistentVolumeAccessMode{corev1.ReadWriteOnce}
		}
		if pvc.Spec.Resources.Requests == nil {
			pvc.Spec.Resources.Requests = corev1.ResourceList{}
		}
		pvc.Spec.Resources.Requests[corev1.ResourceStorage] = resource.MustParse(instance.Spec.ObjectStore.Storage.StorageSize())
		if instance.Spec.ObjectStore.Storage.StorageClassName != "" {
			sc := instance.Spec.ObjectStore.Storage.StorageClassName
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
	name := objectStoreName(instance)
	apiPort := instance.Spec.ObjectStore.Ports.APIPort()

	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, svc, func() error {
		svc.Labels = labelsForComponent(instance, objectStoreComponent)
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
			Selector: selectorLabelsForComponent(instance, objectStoreComponent),
		})
		return nil
	})
}

// reconcileObjectStoreDeployment ensures the SeaweedFS deployment exists.
func (r *GammaInstanceReconciler) reconcileObjectStoreDeployment(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	name := objectStoreName(instance)
	labels := labelsForComponent(instance, objectStoreComponent)
	selectorLabels := selectorLabelsForComponent(instance, objectStoreComponent)
	replicas := int32(1)
	apiPort := instance.Spec.ObjectStore.Ports.APIPort()
	consolePort := instance.Spec.ObjectStore.Ports.ConsolePort()

	// INF-13: restart SeaweedFS when the operator-generated credentials it
	// enforces are rotated (clients roll on the same checksum).
	checksum, err := r.authChecksum(ctx, instance, operatorObjectStoreSecretNames(instance)...)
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
		deploy.Spec = appsv1.DeploymentSpec{
			Replicas: &replicas,
			Selector: &metav1.LabelSelector{MatchLabels: selectorLabels},
			// INF-03: the data PVC is ReadWriteOnce and SeaweedFS is a
			// single-writer store. The default RollingUpdate surges a second
			// pod before the old one stops: it either stalls on a Multi-Attach
			// error (other node) or runs two `weed` processes on one volume
			// (same node). Recreate stops the old pod first.
			Strategy: appsv1.DeploymentStrategy{Type: appsv1.RecreateDeploymentStrategyType},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{
					Labels: labels,
					// INF-02: keep foreign template annotations.
					Annotations: podTemplateAnnotations(deploy.Spec.Template.Annotations, checksum, nil),
				},
				Spec: corev1.PodSpec{
					// D8: restricted Pod Security. fsGroup 1000 makes the /data
					// PVC group-writable by the non-root seaweedfs process.
					SecurityContext: restrictedPodSecurityContext(int64Ptr(1000)),
					Containers: []corev1.Container{
						{
							Name:    "seaweedfs",
							Image:   instance.Spec.ObjectStore.ObjectStoreImage(),
							Command: []string{"weed"},
							Args: []string{
								"server",
								"-dir=/data",
								"-s3",
								fmt.Sprintf("-s3.port=%d", apiPort),
								fmt.Sprintf("-master.port=%d", consolePort+1),
								fmt.Sprintf("-filer.port=%d", consolePort),
							},
							// INF-05: AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY are the
							// only env names SeaweedFS reads; with them set it
							// registers an admin identity and enforces S3 auth.
							Env: objectStoreCredEnvVars(objectStoreSecretName(instance),
								objectStoreServerAccessKeyEnv, objectStoreServerSecretKeyEnv),
							Ports: []corev1.ContainerPort{
								{Name: "api", ContainerPort: apiPort, Protocol: corev1.ProtocolTCP},
								{Name: "console", ContainerPort: consolePort, Protocol: corev1.ProtocolTCP},
							},
							Resources: guaranteedResources(instance.Spec.ObjectStore.Resources, "250m", "512Mi"), // D9: Guaranteed QoS
							// D8: run non-root (uid 1000) with dropped caps.
							SecurityContext: restrictedContainerSecurityContext(int64Ptr(1000)),
							VolumeMounts: []corev1.VolumeMount{
								{Name: "data", MountPath: "/data"},
							},
							// D10: the S3 root "/" returns 403/404, so an HTTP
							// probe fails and crash-loops the store. Use a TCP
							// probe on the S3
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
									ClaimName: objectStorePVCName(instance),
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

// reconcileObjectStoreNetworkPolicy restricts ingress to the SeaweedFS pod
// (INF-05, defense in depth on top of the now-enforced S3 credentials): only
// this instance's own pods (in practice the game server) may reach the S3 API
// port, and nothing may reach the internal filer/master ports. Enforcement
// requires a NetworkPolicy-capable CNI; elsewhere the object is inert.
func (r *GammaInstanceReconciler) reconcileObjectStoreNetworkPolicy(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	apiPort := intstr.FromInt32(instance.Spec.ObjectStore.Ports.APIPort())
	tcp := corev1.ProtocolTCP

	policy := &networkingv1.NetworkPolicy{
		ObjectMeta: metav1.ObjectMeta{
			Name:      objectStoreName(instance),
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, policy, func() error {
		policy.Labels = labelsForComponent(instance, objectStoreComponent)
		policy.Spec = networkingv1.NetworkPolicySpec{
			PodSelector: metav1.LabelSelector{MatchLabels: selectorLabelsForComponent(instance, objectStoreComponent)},
			PolicyTypes: []networkingv1.PolicyType{networkingv1.PolicyTypeIngress},
			Ingress: []networkingv1.NetworkPolicyIngressRule{
				{
					From: []networkingv1.NetworkPolicyPeer{
						{
							PodSelector: &metav1.LabelSelector{MatchLabels: map[string]string{
								"app.kubernetes.io/name":     "gamma",
								"app.kubernetes.io/instance": instance.Name,
							}},
						},
					},
					Ports: []networkingv1.NetworkPolicyPort{{Protocol: &tcp, Port: &apiPort}},
				},
			},
		}
		return nil
	})
}
