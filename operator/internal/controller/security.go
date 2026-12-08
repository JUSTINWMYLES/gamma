package controller

import (
	corev1 "k8s.io/api/core/v1"
)

// boolPtr returns a pointer to b. (Mirrors the helper in the test file so
// production code does not depend on test-package helpers.)
func boolPtr(b bool) *bool { return &b }

// restrictedPodSecurityContext returns a pod-level SecurityContext meeting
// the Kubernetes "restricted" Pod Security Standard: the pod must run as a
// non-root user and use the RuntimeDefault seccomp profile. D8: every
// operator-managed workload previously set no securityContext at all, so the
// pods it created were rejected by restricted namespaces and ran game pods as
// root.
//
// fsGroup, when non-nil, is set so volume mounts (PVCs backing Redis /data and
// the SeaweedFS /data) are group-writable by the non-root container user.
func restrictedPodSecurityContext(fsGroup *int64) *corev1.PodSecurityContext {
	sc := &corev1.PodSecurityContext{
		RunAsNonRoot:   boolPtr(true),
		SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
	}
	if fsGroup != nil {
		sc.FSGroup = fsGroup
	}
	return sc
}

// restrictedContainerSecurityContext returns a container SecurityContext
// meeting the "restricted" Pod Security Standard: run as non-root, no
// privilege escalation, drop ALL Linux capabilities, RuntimeDefault seccomp.
//
// runAsUser is optional: when nil, the container runs as whatever non-root
// USER the image declares (verified by RunAsNonRoot=true); when set, it
// overrides the image user with an explicit non-zero uid.
func restrictedContainerSecurityContext(runAsUser *int64) *corev1.SecurityContext {
	sc := &corev1.SecurityContext{
		RunAsNonRoot:             boolPtr(true),
		AllowPrivilegeEscalation: boolPtr(false),
		Capabilities: &corev1.Capabilities{
			Drop: []corev1.Capability{"ALL"},
		},
		SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
	}
	if runAsUser != nil {
		sc.RunAsUser = runAsUser
	}
	return sc
}
