package controller

import (
	"context"
	"fmt"

	appsv1 "k8s.io/api/apps/v1"
	networkingv1 "k8s.io/api/networking/v1"
	"k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/log"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// Routing shared by every networking mode (tunnel, gateway, ingress):
//
//	/ws/p/<n>           → <instance>-server-<n> (per-pod routing, path unstripped)
//	/api/audio-overlay  → <instance>-server
//	/api/tts            → <instance>-server
//	/ws                 → <instance>-server
//	/                   → <instance>-client
//
// Browsers fetch Audio Overlay clips from the server, which proxies private
// object-store reads, and News Broadcast audio (/api/tts/audio/<id>), which
// the server serves from memory or the object store. (/ws/api/tts and the
// per-pod /ws/p/<n>/api/tts forms ride the /ws routes.)
var sharedServerPaths = []string{"/api/audio-overlay", "/api/tts", "/ws"}

// clientServicePort is the client Service's port.
const clientServicePort int32 = 80

// networkingReadyCondition reports whether the public routing works.
const networkingReadyCondition = "NetworkingReady"

// perPodPath is a server pod's public path, the address it advertises to
// clients for the rooms it hosts (GAMMA_PUBLIC_ADDRESS).
func perPodPath(ordinal int32) string {
	return fmt.Sprintf("/ws/p/%d", ordinal)
}

// networkingOutcome is what the networking step hands to the status update.
type networkingOutcome struct {
	mode string
	// condition is a NetworkingReady condition decided during reconcile
	// (gateway mode: the Gateway's verdict, or a missing Gateway API).
	condition *metav1.Condition
}

// networkingSpecError returns the permanent configuration error of a
// networking spec the CRD's CEL rules should have rejected (objects stored
// before those rules existed, or created without admission), nil if none.
func networkingSpecError(instance *gammav1alpha1.GammaInstance) error {
	n := instance.Spec.Networking
	switch n.EffectiveMode() {
	case gammav1alpha1.NetworkingModeTunnel:
		if n.Host == "" || n.Tunnel == nil {
			return fmt.Errorf("tunnel mode (the default when networking.host is set) needs networking.host and " +
				"networking.tunnel (tunnelId and credentialsSecretRef)")
		}
	case gammav1alpha1.NetworkingModeGateway:
		if n.Host == "" || n.Gateway == nil {
			return fmt.Errorf("gateway mode needs networking.host and networking.gateway.parentRef")
		}
	}
	return nil
}

// reconcileNetworking applies the effective networking mode and removes what
// the other modes left behind (only objects this instance controls, INF-15).
// HTTPRoutes are only touched in gateway mode, or when status records that
// the instance just left it, so clusters without the Gateway API never see a
// request for them.
func (r *GammaInstanceReconciler) reconcileNetworking(ctx context.Context, instance *gammav1alpha1.GammaInstance, serverRoutes int32) (networkingOutcome, error) {
	logger := log.FromContext(ctx)
	mode := instance.Spec.Networking.EffectiveMode()
	outcome := networkingOutcome{mode: mode}

	if mode == gammav1alpha1.NetworkingModeIngress {
		if err := r.reconcileIngress(ctx, instance, serverRoutes); err != nil {
			return outcome, fmt.Errorf("ingress: %w", err)
		}
	} else if err := r.cleanupIngress(ctx, instance); err != nil {
		logger.Error(err, "failed to cleanup Ingress")
	}

	if mode == gammav1alpha1.NetworkingModeTunnel {
		if err := r.reconcileTunnel(ctx, instance, serverRoutes); err != nil {
			return outcome, fmt.Errorf("tunnel: %w", err)
		}
	} else if err := r.cleanupTunnel(ctx, instance); err != nil {
		logger.Error(err, "failed to cleanup cloudflared")
	}

	if mode == gammav1alpha1.NetworkingModeGateway {
		condition, err := r.reconcileGatewayRoutes(ctx, instance, serverRoutes)
		if err != nil {
			return outcome, fmt.Errorf("gateway: %w", err)
		}
		outcome.condition = condition
	} else if instance.Status.NetworkingMode == gammav1alpha1.NetworkingModeGateway {
		// Returned, not logged: status moves on to the new mode only after a
		// successful pass, so a failed cleanup is retried.
		if err := r.cleanupGatewayRoutes(ctx, instance); err != nil {
			return outcome, fmt.Errorf("gateway cleanup: %w", err)
		}
	}
	return outcome, nil
}

// updateNetworkingStatus records the NetworkingReady condition for the mode.
func (r *GammaInstanceReconciler) updateNetworkingStatus(ctx context.Context, instance *gammav1alpha1.GammaInstance, outcome networkingOutcome) error {
	instance.Status.NetworkingMode = outcome.mode
	set := func(status metav1.ConditionStatus, reason, message string) {
		meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
			Type:               networkingReadyCondition,
			Status:             status,
			Reason:             reason,
			Message:            message,
			LastTransitionTime: metav1.Now(),
		})
	}
	host, _ := instance.Spec.Networking.PublicHost()

	switch outcome.mode {
	case gammav1alpha1.NetworkingModeIngress:
		set(metav1.ConditionTrue, "IngressConfigured",
			fmt.Sprintf("Ingress %s routes %q (deprecated mode: move to tunnel or gateway)", instance.Name, host))
	case gammav1alpha1.NetworkingModeTunnel:
		deploy := &appsv1.Deployment{}
		err := r.Get(ctx, types.NamespacedName{Name: cloudflaredName(instance), Namespace: instance.Namespace}, deploy)
		if err != nil && !errors.IsNotFound(err) {
			return err
		}
		tunnel := instance.Spec.Networking.Tunnel
		wanted := tunnel.CloudflaredReplicas()
		if deploy.Status.ReadyReplicas > 0 {
			set(metav1.ConditionTrue, "TunnelConnected",
				fmt.Sprintf("%d/%d cloudflared replicas connected to Cloudflare for %q", deploy.Status.ReadyReplicas, wanted, host))
		} else {
			set(metav1.ConditionFalse, "TunnelNotConnected",
				fmt.Sprintf("no cloudflared replica is connected to Cloudflare yet: check Secret %q (key %q) holds the "+
					"credentials file of locally-managed tunnel %s", tunnel.CredentialsSecretRef.Name,
					tunnel.CredentialsSecretRef.CredentialsKey(), tunnel.TunnelID))
		}
	case gammav1alpha1.NetworkingModeGateway:
		if outcome.condition != nil {
			cond := *outcome.condition
			cond.LastTransitionTime = metav1.Now()
			meta.SetStatusCondition(&instance.Status.Conditions, cond)
		}
	default:
		removeCondition(&instance.Status.Conditions, networkingReadyCondition)
	}
	return nil
}

// reconcileIngress ensures the Ingress resource exists with WebSocket-aware
// annotations (the deprecated ingress mode, written for ingress-nginx).
//
// serverRoutes is the number of per-pod paths to add (per-pod routing mode):
// /ws/p/<ordinal> → <instance>-server-<ordinal>, the address each server pod
// advertises to clients for the rooms it hosts.
func (r *GammaInstanceReconciler) reconcileIngress(ctx context.Context, instance *gammav1alpha1.GammaInstance, serverRoutes int32) error {
	ingressName := instance.Name
	serverPort := instance.Spec.Server.ServerPort()
	host, _ := instance.Spec.Networking.PublicHost()

	ingress := &networkingv1.Ingress{
		ObjectMeta: metav1.ObjectMeta{
			Name:      ingressName,
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, ingress, func() error {
		ingress.Labels = labelsForComponent(instance, "ingress")

		// Build annotations — start with WebSocket defaults for nginx. The
		// cookie affinity is kept for existing ingress-mode instances; since
		// per-pod routing (ADR-009) nothing on the shared paths needs it —
		// see docs/deployment-architecture.md ("Affinity"). Do NOT add
		// upstream-hash-by here.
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
		backend := func(service string, port int32) networkingv1.IngressBackend {
			return networkingv1.IngressBackend{
				Service: &networkingv1.IngressServiceBackend{
					Name: service,
					Port: networkingv1.ServiceBackendPort{Number: port},
				},
			}
		}

		// Per-pod paths come first; the longest Prefix wins either way.
		var paths []networkingv1.HTTPIngressPath
		for i := int32(0); i < serverRoutes; i++ {
			paths = append(paths, networkingv1.HTTPIngressPath{
				Path:     perPodPath(i),
				PathType: &pathTypePrefix,
				Backend:  backend(serverPodServiceName(instance, i), serverPort),
			})
		}
		for _, path := range sharedServerPaths {
			paths = append(paths, networkingv1.HTTPIngressPath{
				Path:     path,
				PathType: &pathTypePrefix,
				Backend:  backend(serverName(instance), serverPort),
			})
		}
		paths = append(paths, networkingv1.HTTPIngressPath{
			Path:     "/",
			PathType: &pathTypePrefix,
			Backend:  backend(clientName(instance), clientServicePort),
		})

		ingress.Spec.Rules = []networkingv1.IngressRule{
			{
				Host: host,
				IngressRuleValue: networkingv1.IngressRuleValue{
					HTTP: &networkingv1.HTTPIngressRuleValue{Paths: paths},
				},
			},
		}

		// Configure TLS if enabled.
		if instance.Spec.Networking.Ingress.TLS.Enabled {
			ingress.Spec.TLS = []networkingv1.IngressTLS{
				{
					Hosts:      []string{host},
					SecretName: instance.Spec.Networking.Ingress.TLS.SecretName,
				},
			}
		} else {
			ingress.Spec.TLS = nil
		}

		return nil
	})
}

// cleanupIngress removes the Ingress if it exists and is controlled by this
// instance (INF-15), outside the ingress mode.
func (r *GammaInstanceReconciler) cleanupIngress(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	return r.getAndDelete(ctx, instance, clientObjectKey{name: instance.Name, object: &networkingv1.Ingress{}})
}
