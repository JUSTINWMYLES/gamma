package controller

import (
	"context"

	policyv1 "k8s.io/api/policy/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// reconcilePodDisruptionBudget ensures a PodDisruptionBudget exists for a
// workload. D18: single-replica workloads with persistent data use
// maxUnavailable=0, so voluntary disruptions (node drains, cluster autoscaler
// evictions) block instead of evicting the only replica ungracefully; an
// operator must explicitly migrate the workload first. The per-pod-routed
// game server uses 1: one pod at a time drains and hands its rooms to the
// others. Rolling updates are unaffected — Deployments/StatefulSets delete
// pods directly rather than via the eviction API.
func (r *GammaInstanceReconciler) reconcilePodDisruptionBudget(ctx context.Context, instance *gammav1alpha1.GammaInstance, name, component string, maxUnavailableCount int32) error {
	pdb := &policyv1.PodDisruptionBudget{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, pdb, func() error {
		pdb.Labels = labelsForComponent(instance, component)
		maxUnavailable := intstr.FromInt32(maxUnavailableCount)
		pdb.Spec = policyv1.PodDisruptionBudgetSpec{
			MaxUnavailable: &maxUnavailable,
			Selector: &metav1.LabelSelector{
				MatchLabels: selectorLabelsForComponent(instance, component),
			},
		}
		return nil
	})
}
