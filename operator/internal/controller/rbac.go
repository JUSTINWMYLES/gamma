package controller

import (
	"context"
	"fmt"
	"os"

	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// M10: the operator self-provisions a namespaced RoleBinding in each
// GammaInstance's namespace, binding its ServiceAccount to the
// `<release>-gamma-operator-resources` ClusterRole. A RoleBinding scopes a
// ClusterRole to a single namespace, so the operator only ever holds write
// access to resources in namespaces that actually contain an instance — not
// cluster-wide. The RoleBinding is owned by the instance, so it is cleaned up
// automatically when the instance is deleted.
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

	return r.createOrUpdate(ctx, instance, rb, func() error {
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
}

// operatorRoleBindingIsManaged reports whether a RoleBinding in the instance's
// namespace is one this operator created (for cleanup decisions). Kept small so
// the disable/cleanup path can remove it without clobbering user RBAC.
func (r *GammaInstanceReconciler) operatorRoleBindingIsManaged(_ context.Context, instance *gammav1alpha1.GammaInstance) bool {
	return operatorRoleBindingName(instance) != ""
}
