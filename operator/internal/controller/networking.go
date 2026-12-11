package controller

import (
	"context"
	"fmt"

	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// reconcileIngress ensures the Ingress resource exists with WebSocket-aware annotations.
//
// serverRoutes is the number of per-pod paths to add (per-pod routing mode):
// /ws/p/<ordinal> → <instance>-server-<ordinal>, the address each server pod
// advertises to clients for the rooms it hosts.
func (r *GammaInstanceReconciler) reconcileIngress(ctx context.Context, instance *gammav1alpha1.GammaInstance, serverRoutes int32) error {
	ingressName := instance.Name
	serverName := fmt.Sprintf("%s-server", instance.Name)
	clientName := fmt.Sprintf("%s-client", instance.Name)
	serverPort := instance.Spec.Server.ServerPort()

	ingress := &networkingv1.Ingress{
		ObjectMeta: metav1.ObjectMeta{
			Name:      ingressName,
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, ingress, func() error {
		ingress.Labels = labelsForComponent(instance, "ingress")

		// Build annotations — start with WebSocket defaults for nginx.
		// Cookie affinity is used for sticky sessions. Do NOT add
		// upstream-hash-by here — consistent hashing redistributes clients
		// when pods scale, breaking Colyseus seat reservations which are
		// stored in local memory per-pod.
		annotations := map[string]string{
			"nginx.ingress.kubernetes.io/proxy-read-timeout":     "3600",
			"nginx.ingress.kubernetes.io/proxy-send-timeout":     "3600",
			"nginx.ingress.kubernetes.io/affinity":               "cookie",
			"nginx.ingress.kubernetes.io/affinity-mode":          "persistent",
			"nginx.ingress.kubernetes.io/session-cookie-name":    "gamma-sticky",
			"nginx.ingress.kubernetes.io/session-cookie-max-age": "3600",
			"nginx.ingress.kubernetes.io/proxy-http-version":     "1.1",
		}

		// Merge user-supplied annotations (user annotations take precedence).
		for k, v := range instance.Spec.Networking.Ingress.Annotations {
			annotations[k] = v
		}
		ingress.Annotations = annotations

		// Set ingress class.
		className := instance.Spec.Networking.Ingress.ClassName
		if className == "" {
			className = "nginx"
		}
		ingress.Spec.IngressClassName = &className

		pathTypePrefix := networkingv1.PathTypePrefix
		wsPort := int32(serverPort)
		clientPort := int32(80)

		// Per-pod paths come first; the longest Prefix wins either way.
		var paths []networkingv1.HTTPIngressPath
		for i := int32(0); i < serverRoutes; i++ {
			paths = append(paths, networkingv1.HTTPIngressPath{
				Path:     fmt.Sprintf("/ws/p/%d", i),
				PathType: &pathTypePrefix,
				Backend: networkingv1.IngressBackend{
					Service: &networkingv1.IngressServiceBackend{
						Name: serverPodServiceName(instance, i),
						Port: networkingv1.ServiceBackendPort{
							Number: wsPort,
						},
					},
				},
			})
		}

		rules := []networkingv1.IngressRule{
			{
				Host: instance.Spec.Networking.Ingress.Host,
				IngressRuleValue: networkingv1.IngressRuleValue{
					HTTP: &networkingv1.HTTPIngressRuleValue{
						Paths: append(paths,
							// Browsers fetch Audio Overlay clips from the Gamma server,
							// which proxies private object-store reads.
							networkingv1.HTTPIngressPath{
								Path:     "/api/audio-overlay",
								PathType: &pathTypePrefix,
								Backend: networkingv1.IngressBackend{
									Service: &networkingv1.IngressServiceBackend{
										Name: serverName,
										Port: networkingv1.ServiceBackendPort{
											Number: wsPort,
										},
									},
								},
							},
							// Browsers fetch News Broadcast audio from the Gamma server
							// (/api/tts/audio/<id>), which synthesizes it through the
							// cloud speech API and serves it from memory or the
							// object store. (/ws/api/tts and the per-pod
							// /ws/p/<n>/api/tts forms ride the /ws routes.)
							networkingv1.HTTPIngressPath{
								Path:     "/api/tts",
								PathType: &pathTypePrefix,
								Backend: networkingv1.IngressBackend{
									Service: &networkingv1.IngressServiceBackend{
										Name: serverName,
										Port: networkingv1.ServiceBackendPort{
											Number: wsPort,
										},
									},
								},
							},
							networkingv1.HTTPIngressPath{
								Path:     "/ws",
								PathType: &pathTypePrefix,
								Backend: networkingv1.IngressBackend{
									Service: &networkingv1.IngressServiceBackend{
										Name: serverName,
										Port: networkingv1.ServiceBackendPort{
											Number: wsPort,
										},
									},
								},
							},
							networkingv1.HTTPIngressPath{
								Path:     "/",
								PathType: &pathTypePrefix,
								Backend: networkingv1.IngressBackend{
									Service: &networkingv1.IngressServiceBackend{
										Name: clientName,
										Port: networkingv1.ServiceBackendPort{
											Number: clientPort,
										},
									},
								},
							},
						),
					},
				},
			},
		}
		ingress.Spec.Rules = rules

		// Configure TLS if enabled.
		if instance.Spec.Networking.Ingress.TLS.Enabled {
			ingress.Spec.TLS = []networkingv1.IngressTLS{
				{
					Hosts:      []string{instance.Spec.Networking.Ingress.Host},
					SecretName: instance.Spec.Networking.Ingress.TLS.SecretName,
				},
			}
		} else {
			ingress.Spec.TLS = nil
		}

		return nil
	})
}

// cleanupIngress removes the Ingress if it exists, is controlled by this
// instance (INF-15), and ingress is disabled.
func (r *GammaInstanceReconciler) cleanupIngress(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	return r.getAndDelete(ctx, instance, clientObjectKey{name: instance.Name, object: &networkingv1.Ingress{}})
}
