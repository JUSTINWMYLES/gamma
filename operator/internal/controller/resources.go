package controller

import (
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
)

// guaranteedResources returns the spec's resource requirements when the user
// set any requests or limits; otherwise it returns a Guaranteed-QoS default
// (requests == limits) sized for the workload. D9: managed pods previously
// defaulted to empty resources, giving them BestEffort QoS and no protection
// against node memory pressure.
func guaranteedResources(spec corev1.ResourceRequirements, cpu, memory string) corev1.ResourceRequirements {
	if len(spec.Requests) > 0 || len(spec.Limits) > 0 {
		return spec
	}
	return corev1.ResourceRequirements{
		Requests: corev1.ResourceList{
			corev1.ResourceCPU:    resource.MustParse(cpu),
			corev1.ResourceMemory: resource.MustParse(memory),
		},
		Limits: corev1.ResourceList{
			corev1.ResourceCPU:    resource.MustParse(cpu),
			corev1.ResourceMemory: resource.MustParse(memory),
		},
	}
}
