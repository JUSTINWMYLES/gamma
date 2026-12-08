package controller

import (
	"context"
	"fmt"
	"os"

	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// M10: the operator self-provisions a namespaced RoleBinding in each
// GammaInstance's namespace, binding its ServiceAccount to the
// `<chart fullname>-resources` ClusterRole (`gamma-operator-resources` for
// the default release name). A RoleBinding scopes a
// ClusterRole to a single namespace, so the operator only ever holds write
// access to resources in namespaces that actually contain an instance — not
// cluster-wide.
//
// INF-01: creating that RoleBinding requires the `bind` verb on the
// `-resources` ClusterRole (granted, resourceNames-scoped, by the operator's
// cluster role) — RBAC escalation prevention otherwise rejects it because the
// operator does not itself hold the role's write verbs.
//
// INF-18: the RoleBinding is deliberately NOT owner-referenced to the
// instance. With foreground cascading deletion the garbage collector deletes
// owned dependents while the instance's finalizer is still pending, so an
// owned RoleBinding could vanish before finalizeInstance deletes the Redis
// PVCs — the delete would then be Forbidden and the instance would hang in
// Terminating forever. The finalizer deletes the RoleBinding itself, as the
// very last step.
//
// The operator's own name/namespace are injected via the Helm deployment's
// downward API (POD_NAMESPACE, OPERATOR_SERVICE_ACCOUNT) and
// OPERATOR_RESOURCES_CLUSTER_ROLE; they fall back to the chart defaults for
// bare-metal runs.

func operatorNamespace() string {
	if ns := os.Getenv("POD_NAMESPACE"); ns != "" {
		return ns
	}
	return "gamma-system"
}

func operatorServiceAccount() string {
	if sa := os.Getenv("OPERATOR_SERVICE_ACCOUNT"); sa != "" {
		return sa
	}
	return "gamma-operator"
}

func operatorResourcesClusterRole() string {
	if name := os.Getenv("OPERATOR_RESOURCES_CLUSTER_ROLE"); name != "" {
		return name
	}
	return "gamma-operator-resources"
}

func operatorRoleBindingName(instance *gammav1alpha1.GammaInstance) string {
	return fmt.Sprintf("%s-operator-rbac", instance.Name)
}

// reconcileOperatorRoleBinding ensures a namespaced RoleBinding exists binding
// the operator's ServiceAccount to the resources ClusterRole in the instance's
// namespace. This is the M10 blast-radius reduction: without it the operator
// held cluster-wide write access to secrets/deployments/sts/etc. in every
// namespace.
func (r *GammaInstanceReconciler) reconcileOperatorRoleBinding(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	rb := &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{
			Name:      operatorRoleBindingName(instance),
			Namespace: instance.Namespace,
		},
	}

	// INF-18: plain CreateOrUpdate (no controller reference) — see above.
	_, err := controllerutil.CreateOrUpdate(ctx, r.Client, rb, func() error {
		// Migrate RoleBindings created by earlier operator versions, which
		// owner-referenced the instance.
		rb.OwnerReferences = withoutOwnerReference(rb.OwnerReferences, instance.UID)
		rb.Labels = labelsForComponent(instance, "operator-rbac")
		rb.RoleRef = rbacv1.RoleRef{
			APIGroup: "rbac.authorization.k8s.io",
			Kind:     "ClusterRole",
			Name:     operatorResourcesClusterRole(),
		}
		rb.Subjects = []rbacv1.Subject{
			{
				Kind:      "ServiceAccount",
				Name:      operatorServiceAccount(),
				Namespace: operatorNamespace(),
			},
		}
		return nil
	})
	return err
}

// deleteOperatorRoleBinding removes the instance's RoleBinding. Called by the
// finalizer AFTER every other cleanup step, because those steps need the
// write access the binding grants (INF-18).
func (r *GammaInstanceReconciler) deleteOperatorRoleBinding(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	return r.deleteResource(ctx, &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{
			Name:      operatorRoleBindingName(instance),
			Namespace: instance.Namespace,
		},
	})
}

// withoutOwnerReference returns refs minus any reference to the given owner
// UID. Returns nil when nothing is left so an absent list stays absent.
func withoutOwnerReference(refs []metav1.OwnerReference, owner types.UID) []metav1.OwnerReference {
	var out []metav1.OwnerReference
	for _, ref := range refs {
		if ref.UID != owner {
			out = append(out, ref)
		}
	}
	return out
}

// operatorRoleBindingIsManaged reports whether a RoleBinding in the instance's
// namespace is one this operator created (for cleanup decisions). Kept small so
// the disable/cleanup path can remove it without clobbering user RBAC.
func (r *GammaInstanceReconciler) operatorRoleBindingIsManaged(_ context.Context, instance *gammav1alpha1.GammaInstance) bool {
	return operatorRoleBindingName(instance) != ""
}
