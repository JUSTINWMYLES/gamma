package controller

import (
	"context"
	"fmt"
	"strings"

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
		clientEnv = append(clientEnv, appLinksEnv(instance.Spec.Client.AppLinks)...)
		if ts := instance.Spec.Turnstile; ts != nil && ts.SiteKey != "" {
			clientEnv = append(clientEnv, corev1.EnvVar{
				Name:  "GAMMA_TURNSTILE_SITE_KEY",
				Value: ts.SiteKey,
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

// appLinksEnv passes spec.client.appLinks to the client container, which
// writes /.well-known/assetlinks.json and apple-app-site-association from it
// at start (client/app/docker/40-gamma-runtime-config.sh). Each variable is
// set only when its field is; lists are comma-separated.
func appLinksEnv(links *gammav1alpha1.AppLinksSpec) []corev1.EnvVar {
	if links == nil {
		return nil
	}
	var env []corev1.EnvVar
	if links.AndroidPackage != "" {
		env = append(env, corev1.EnvVar{Name: "GAMMA_ANDROID_PACKAGE", Value: links.AndroidPackage})
	}
	if len(links.AndroidCertFingerprints) > 0 {
		env = append(env, corev1.EnvVar{Name: "GAMMA_ANDROID_CERT_FINGERPRINTS", Value: strings.Join(links.AndroidCertFingerprints, ",")})
	}
	if len(links.IOSAppIDs) > 0 {
		env = append(env, corev1.EnvVar{Name: "GAMMA_IOS_APP_IDS", Value: strings.Join(links.IOSAppIDs, ",")})
	}
	return env
}

// runtimeClientServerURL is the server URL browsers use (GAMMA_SERVER_URL):
// client.serverUrl when set, else ws(s)://<public host>/ws from the
// networking mode (NetworkingSpec.PublicHost: tunnel always wss, gateway per
// gateway.tls, ingress per ingress.tls). It is also the base of each server
// pod's public address (serverPublicBase). Empty when there is no public host.
func runtimeClientServerURL(instance *gammav1alpha1.GammaInstance) string {
	if instance.Spec.Client.ServerURL != "" {
		return instance.Spec.Client.ServerURL
	}

	host, tls := instance.Spec.Networking.PublicHost()
	if host == "" {
		return ""
	}
	protocol := "ws"
	if tls {
		protocol = "wss"
	}
	return fmt.Sprintf("%s://%s/ws", protocol, host)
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
					Port:       clientServicePort,
					TargetPort: intstr.FromInt32(8080),
					Protocol:   corev1.ProtocolTCP,
				},
			},
			Selector: selectorLabelsForComponent(instance, "client"),
		})
		return nil
	})
}
