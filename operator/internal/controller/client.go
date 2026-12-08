package controller

import (
	"context"
	"fmt"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// reconcileClientDeployment ensures the client Deployment exists and matches the desired state.
func (r *GammaInstanceReconciler) reconcileClientDeployment(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	clientName := fmt.Sprintf("%s-client", instance.Name)
	labels := labelsForComponent(instance, "client")
	selectorLabels := selectorLabelsForComponent(instance, "client")
	replicas := instance.Spec.Client.ClientReplicas()

	deploy := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{
			Name:      clientName,
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, deploy, func() error {
		deploy.Labels = labels

		clientEnv := []corev1.EnvVar{}
		if serverURL := runtimeClientServerURL(instance); serverURL != "" {
			clientEnv = append(clientEnv, corev1.EnvVar{
				Name:  "GAMMA_SERVER_URL",
				Value: serverURL,
			})
		}

		deploy.Spec = appsv1.DeploymentSpec{
			Replicas: &replicas,
			Selector: &metav1.LabelSelector{
				MatchLabels: selectorLabels,
			},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{
					Labels: labels,
					// INF-02: keep foreign template annotations (kubectl
					// rollout restart) instead of reverting them.
					Annotations: podTemplateAnnotations(deploy.Spec.Template.Annotations, "", nil),
				},
				Spec: corev1.PodSpec{
					SecurityContext: restrictedPodSecurityContext(nil),
					Containers: []corev1.Container{
						{
							Name:  "client",
							Image: instance.Spec.Client.Image,
							Ports: []corev1.ContainerPort{
								{
									Name:          "http",
									ContainerPort: 8080,
									Protocol:      corev1.ProtocolTCP,
								},
							},
							Env: clientEnv,
							// D9: Guaranteed-QoS defaults (50m/64Mi) unless the
							// spec overrides resources.
							Resources: guaranteedResources(instance.Spec.Client.Resources, "50m", "64Mi"),
							// D8: restricted Pod Security. The client image
							// (nginx-unprivileged) runs as uid 101.
							SecurityContext: restrictedContainerSecurityContext(int64Ptr(101)),
							ReadinessProbe: &corev1.Probe{
								ProbeHandler: corev1.ProbeHandler{
									HTTPGet: &corev1.HTTPGetAction{
										Path: "/",
										Port: intstr.FromInt32(8080),
									},
								},
								InitialDelaySeconds: 5,
								PeriodSeconds:       10,
							},
							LivenessProbe: &corev1.Probe{
								ProbeHandler: corev1.ProbeHandler{
									HTTPGet: &corev1.HTTPGetAction{
										Path: "/",
										Port: intstr.FromInt32(8080),
									},
								},
								InitialDelaySeconds: 10,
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

func runtimeClientServerURL(instance *gammav1alpha1.GammaInstance) string {
	if instance.Spec.Client.ServerURL != "" {
		return instance.Spec.Client.ServerURL
	}

	if instance.Spec.Networking.Ingress.Enabled && instance.Spec.Networking.Ingress.Host != "" {
		protocol := "ws"
		if instance.Spec.Networking.Ingress.TLS.Enabled {
			protocol = "wss"
		}
		return fmt.Sprintf("%s://%s/ws", protocol, instance.Spec.Networking.Ingress.Host)
	}

	return ""
}

// reconcileClientService ensures the client Service exists.
func (r *GammaInstanceReconciler) reconcileClientService(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	clientName := fmt.Sprintf("%s-client", instance.Name)

	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{
			Name:      clientName,
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, svc, func() error {
		svc.Labels = labelsForComponent(instance, "client")
		applyServiceSpec(svc, corev1.ServiceSpec{
			Type: corev1.ServiceTypeClusterIP,
			Ports: []corev1.ServicePort{
				{
					Name:       "http",
					Port:       80,
					TargetPort: intstr.FromInt32(8080),
					Protocol:   corev1.ProtocolTCP,
				},
			},
			Selector: selectorLabelsForComponent(instance, "client"),
		})
		return nil
	})
}
