package controller

import (
	"context"
	"fmt"
	"strconv"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"sigs.k8s.io/controller-runtime/pkg/client"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// Gateway API mode. The operator creates HTTPRoutes attached to a Gateway the
// user runs (Envoy Gateway, NGINX Gateway Fabric, ...); it never deploys a
// Gateway or a Gateway controller.
//
// HTTPRoutes are handled as unstructured objects (no sigs.k8s.io/gateway-api
// dependency), and only in gateway mode — or once when leaving it — so a
// cluster without the Gateway API CRDs (envtest included) never sees a
// request for them. Missing CRDs in gateway mode become a NetworkingReady
// condition, not a crash loop or a failed reconcile.

const gatewayAPIGroup = "gateway.networking.k8s.io"

// gatewayComponent labels the operator's HTTPRoutes.
const gatewayComponent = "gateway"

var (
	httpRouteGVK     = schema.GroupVersionKind{Group: gatewayAPIGroup, Version: "v1", Kind: "HTTPRoute"}
	httpRouteListGVK = schema.GroupVersionKind{Group: gatewayAPIGroup, Version: "v1", Kind: "HTTPRouteList"}
)

func newHTTPRoute(name, namespace string) *unstructured.Unstructured {
	route := &unstructured.Unstructured{}
	route.SetGroupVersionKind(httpRouteGVK)
	route.SetName(name)
	route.SetNamespace(namespace)
	return route
}

// isGatewayAPIMissing reports whether err means the cluster has no HTTPRoute
// API: the RESTMapper knows no such kind, or the apiserver has no endpoint
// for it (the CRD was removed after discovery).
func isGatewayAPIMissing(err error) bool {
	return meta.IsNoMatchError(err) || apierrors.IsNotFound(err)
}

// gatewayParent returns the HTTPRoute parentRef. The group and kind are the
// Gateway API defaults, written out so the live object (which the apiserver
// defaults) and the desired one compare equal and CreateOrUpdate does not
// rewrite the route on every reconcile.
func gatewayParent(instance *gammav1alpha1.GammaInstance) map[string]interface{} {
	ref := instance.Spec.Networking.Gateway.ParentRef
	parent := map[string]interface{}{
		"group": gatewayAPIGroup,
		"kind":  "Gateway",
		"name":  ref.Name,
	}
	if ref.Namespace != "" {
		parent["namespace"] = ref.Namespace
	}
	if ref.SectionName != "" {
		parent["sectionName"] = ref.SectionName
	}
	return parent
}

func gatewayParentNamespace(instance *gammav1alpha1.GammaInstance) string {
	if ns := instance.Spec.Networking.Gateway.ParentRef.Namespace; ns != "" {
		return ns
	}
	return instance.Namespace
}

func pathPrefixMatch(path string) map[string]interface{} {
	return map[string]interface{}{"path": map[string]interface{}{"type": "PathPrefix", "value": path}}
}

// serviceBackend is a backendRef with the Gateway API defaults written out
// (see gatewayParent).
func serviceBackend(name string, port int32) map[string]interface{} {
	return map[string]interface{}{
		"group":  "",
		"kind":   "Service",
		"name":   name,
		"port":   int64(port),
		"weight": int64(1),
	}
}

// websocketRule routes matches to one Service with the request timeout
// disabled: a WebSocket is one long request, and a Gateway's default request
// timeout (Envoy's is 15 s) would cut every game connection. A zero duration
// "MUST be interpreted as disabling the timeout" (Gateway API GEP-1742,
// HTTPRouteTimeouts.request; Extended support).
func websocketRule(matches []interface{}, backend map[string]interface{}) map[string]interface{} {
	return map[string]interface{}{
		"matches":     matches,
		"backendRefs": []interface{}{backend},
		"timeouts":    map[string]interface{}{"request": "0s"},
	}
}

func httpRouteSpec(instance *gammav1alpha1.GammaInstance, rules []interface{}) map[string]interface{} {
	host, _ := instance.Spec.Networking.PublicHost()
	return map[string]interface{}{
		"parentRefs": []interface{}{gatewayParent(instance)},
		"hostnames":  []interface{}{host},
		"rules":      rules,
	}
}

// mainHTTPRouteRules is the shared routing, the same paths as the tunnel and
// Ingress modes: /api/audio-overlay, /api/tts and /ws to the server Service,
// everything else to the client.
func mainHTTPRouteRules(instance *gammav1alpha1.GammaInstance) []interface{} {
	port := instance.Spec.Server.ServerPort()
	var matches []interface{}
	for _, path := range sharedServerPaths {
		matches = append(matches, pathPrefixMatch(path))
	}
	return []interface{}{
		websocketRule(matches, serviceBackend(serverName(instance), port)),
		map[string]interface{}{
			"matches":     []interface{}{pathPrefixMatch("/")},
			"backendRefs": []interface{}{serviceBackend(clientName(instance), clientServicePort)},
		},
	}
}

// perPodHTTPRouteRules routes one server pod's public path, unstripped, to
// its own Service. A PathPrefix matches whole path segments, so /ws/p/1 never
// catches /ws/p/10, and a longer prefix beats /ws across routes.
func perPodHTTPRouteRules(instance *gammav1alpha1.GammaInstance, ordinal int32) []interface{} {
	return []interface{}{
		websocketRule(
			[]interface{}{pathPrefixMatch(perPodPath(ordinal))},
			serviceBackend(serverPodServiceName(instance, ordinal), instance.Spec.Server.ServerPort()),
		),
	}
}

// reconcileGatewayRoutes keeps the HTTPRoute <instance> (shared routes) and
// one HTTPRoute <instance>-server-<n> per server pod route. (One route per
// pod rather than one route for all: an HTTPRoute holds at most 16 rules, and
// each pod needs a rule of its own.) It returns the NetworkingReady
// condition: the Gateway's verdict on the main route, or a clear
// "Gateway API not installed" when the CRDs are missing.
func (r *GammaInstanceReconciler) reconcileGatewayRoutes(ctx context.Context, instance *gammav1alpha1.GammaInstance, serverRoutes int32) (*metav1.Condition, error) {
	main := newHTTPRoute(instance.Name, instance.Namespace)
	if err := r.createOrUpdate(ctx, instance, main, func() error {
		main.SetLabels(labelsForComponent(instance, gatewayComponent))
		return unstructured.SetNestedField(main.Object, httpRouteSpec(instance, mainHTTPRouteRules(instance)), "spec")
	}); err != nil {
		if isGatewayAPIMissing(err) {
			return gatewayAPIMissingCondition(), nil
		}
		return nil, fmt.Errorf("HTTPRoute %s: %w", instance.Name, err)
	}

	for i := int32(0); i < serverRoutes; i++ {
		ordinal := i
		route := newHTTPRoute(serverPodServiceName(instance, ordinal), instance.Namespace)
		if err := r.createOrUpdate(ctx, instance, route, func() error {
			labels := labelsForComponent(instance, gatewayComponent)
			labels[serverPodServiceLabel] = strconv.Itoa(int(ordinal))
			route.SetLabels(labels)
			return unstructured.SetNestedField(route.Object, httpRouteSpec(instance, perPodHTTPRouteRules(instance, ordinal)), "spec")
		}); err != nil {
			return nil, fmt.Errorf("HTTPRoute %s: %w", route.GetName(), err)
		}
	}

	// Routes for pods that no longer exist.
	if err := r.deleteGatewayRoutes(ctx, instance, func(route *unstructured.Unstructured) bool {
		raw, ok := route.GetLabels()[serverPodServiceLabel]
		if !ok {
			return false
		}
		ordinal, err := strconv.Atoi(raw)
		return err != nil || int32(ordinal) >= serverRoutes
	}); err != nil {
		return nil, err
	}

	return httpRouteCondition(instance, main), nil
}

// cleanupGatewayRoutes removes every HTTPRoute this instance made, after
// leaving the gateway mode. Without the Gateway API there is nothing to
// remove.
func (r *GammaInstanceReconciler) cleanupGatewayRoutes(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	err := r.deleteGatewayRoutes(ctx, instance, func(*unstructured.Unstructured) bool { return true })
	if err != nil && isGatewayAPIMissing(err) {
		return nil
	}
	return err
}

// deleteGatewayRoutes deletes the instance's HTTPRoutes (by label, and only
// those it controls, INF-15) for which drop returns true.
func (r *GammaInstanceReconciler) deleteGatewayRoutes(ctx context.Context, instance *gammav1alpha1.GammaInstance, drop func(*unstructured.Unstructured) bool) error {
	routes := &unstructured.UnstructuredList{}
	routes.SetGroupVersionKind(httpRouteListGVK)
	if err := r.List(ctx, routes,
		client.InNamespace(instance.Namespace),
		client.MatchingLabels{"gamma.io/instance": instance.Name, "app.kubernetes.io/component": gatewayComponent},
	); err != nil {
		return fmt.Errorf("listing HTTPRoutes: %w", err)
	}
	for i := range routes.Items {
		route := &routes.Items[i]
		if !metav1.IsControlledBy(route, instance) || !drop(route) {
			continue
		}
		if err := r.deleteResource(ctx, route); err != nil {
			return fmt.Errorf("deleting HTTPRoute %s: %w", route.GetName(), err)
		}
	}
	return nil
}

func gatewayAPIMissingCondition() *metav1.Condition {
	return &metav1.Condition{
		Type:   networkingReadyCondition,
		Status: metav1.ConditionFalse,
		Reason: "GatewayAPINotInstalled",
		Message: "networking.mode is gateway, but the cluster has no Gateway API " +
			"(gateway.networking.k8s.io/v1 HTTPRoute): install the Gateway API CRDs and a Gateway " +
			"controller, or choose another networking.mode",
	}
}

// httpRouteCondition reads the Gateway's verdict on the main route from its
// status.parents entry for our Gateway.
func httpRouteCondition(instance *gammav1alpha1.GammaInstance, route *unstructured.Unstructured) *metav1.Condition {
	ref := instance.Spec.Networking.Gateway.ParentRef
	gateway := fmt.Sprintf("%s/%s", gatewayParentNamespace(instance), ref.Name)
	pending := &metav1.Condition{
		Type:    networkingReadyCondition,
		Status:  metav1.ConditionUnknown,
		Reason:  "RoutePending",
		Message: fmt.Sprintf("waiting for Gateway %s to accept HTTPRoute %s", gateway, route.GetName()),
	}

	parents, _, _ := unstructured.NestedSlice(route.Object, "status", "parents")
	for _, raw := range parents {
		parent, ok := raw.(map[string]interface{})
		if !ok {
			continue
		}
		name, _, _ := unstructured.NestedString(parent, "parentRef", "name")
		namespace, _, _ := unstructured.NestedString(parent, "parentRef", "namespace")
		if namespace == "" {
			namespace = instance.Namespace
		}
		if name != ref.Name || namespace != gatewayParentNamespace(instance) {
			continue
		}
		conditions, _, _ := unstructured.NestedSlice(parent, "conditions")
		accepted := false
		for _, rawCond := range conditions {
			cond, ok := rawCond.(map[string]interface{})
			if !ok {
				continue
			}
			condType, _, _ := unstructured.NestedString(cond, "type")
			status, _, _ := unstructured.NestedString(cond, "status")
			message, _, _ := unstructured.NestedString(cond, "message")
			reason, _, _ := unstructured.NestedString(cond, "reason")
			switch {
			case condType == "Accepted" && status == string(metav1.ConditionFalse):
				return &metav1.Condition{
					Type:    networkingReadyCondition,
					Status:  metav1.ConditionFalse,
					Reason:  "RouteNotAccepted",
					Message: fmt.Sprintf("Gateway %s did not accept HTTPRoute %s (%s): %s", gateway, route.GetName(), reason, message),
				}
			case condType == "ResolvedRefs" && status == string(metav1.ConditionFalse):
				return &metav1.Condition{
					Type:    networkingReadyCondition,
					Status:  metav1.ConditionFalse,
					Reason:  "RouteRefsUnresolved",
					Message: fmt.Sprintf("HTTPRoute %s has unresolved backends (%s): %s", route.GetName(), reason, message),
				}
			case condType == "Accepted" && status == string(metav1.ConditionTrue):
				accepted = true
			}
		}
		if accepted {
			return &metav1.Condition{
				Type:    networkingReadyCondition,
				Status:  metav1.ConditionTrue,
				Reason:  "RouteAccepted",
				Message: fmt.Sprintf("Gateway %s accepted HTTPRoute %s", gateway, route.GetName()),
			}
		}
	}
	return pending
}
