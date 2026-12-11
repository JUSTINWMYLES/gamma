package controller

import (
	"context"
	"fmt"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// reconcileRedisConfigMap ensures the Redis configuration ConfigMap exists.
func (r *GammaInstanceReconciler) reconcileRedisConfigMap(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	cm := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Name:      fmt.Sprintf("%s-redis-config", instance.Name),
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, cm, func() error {
		cm.Labels = labelsForComponent(instance, "redis")
		// INF-17: `noeviction`, not `allkeys-lru`. Redis here holds Colyseus
		// presence/room-directory keys, the server pods' draining flags and
		// the snapshots of rooms moving between pods (ADR-009) — an LRU
		// policy silently evicts those under memory pressure (rooms that
		// cannot be found, a hand-off that loses its snapshot). With
		// noeviction a full Redis rejects writes loudly instead; the
		// hand-off snapshots are small and short-lived.
		cm.Data = map[string]string{
			"redis.conf": fmt.Sprintf(`appendonly yes
appendfsync everysec
maxmemory %s
maxmemory-policy noeviction
tcp-keepalive 60
timeout 300
`, redisMaxMemory(instance)),
		}
		return nil
	})
}

// Default Redis container resources (D9) — shared by the StatefulSet and the
// maxmemory derivation below so they cannot drift.
const (
	redisDefaultCPU    = "100m"
	redisDefaultMemory = "256Mi"
)

// redisMaxMemory returns the maxmemory setting for redis.conf. An explicit
// spec.redis.maxMemory always wins. INF-12: otherwise the 200mb default is
// clamped to 80% of the container's memory limit, so a small limit (e.g. the
// constrained example's 128Mi) does not get a maxmemory above the limit and
// OOM-kill Redis before it ever starts rejecting writes. The headroom covers
// Redis overhead plus the copy-on-write fork of an AOF rewrite. The default
// 256Mi limit keeps the historical 200mb.
func redisMaxMemory(instance *gammav1alpha1.GammaInstance) string {
	if instance.Spec.Redis.MaxMemory != "" {
		return instance.Spec.Redis.MaxMemory
	}
	const defaultMiB = 200
	resources := guaranteedResources(instance.Spec.Redis.Resources, redisDefaultCPU, redisDefaultMemory)
	limit, ok := resources.Limits[corev1.ResourceMemory]
	if !ok || limit.IsZero() {
		return instance.Spec.Redis.MaxMemoryValue()
	}
	// Redis "mb" units are MiB.
	clampedMiB := limit.Value() * 4 / 5 / (1024 * 1024)
	if clampedMiB >= defaultMiB {
		return instance.Spec.Redis.MaxMemoryValue()
	}
	if clampedMiB < 1 {
		clampedMiB = 1
	}
	return fmt.Sprintf("%dmb", clampedMiB)
}

// reconcileRedisStatefulSet ensures the Redis StatefulSet exists.
func (r *GammaInstanceReconciler) reconcileRedisStatefulSet(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	redisName := fmt.Sprintf("%s-redis", instance.Name)
	labels := labelsForComponent(instance, "redis")
	selectorLabels := selectorLabelsForComponent(instance, "redis")
	replicas := int32(1)

	// INF-13: restart Redis when its password Secret is rotated, in lockstep
	// with the clients that embed the same password (same checksum).
	checksum, err := r.authChecksum(ctx, instance, redisAuthSecretName(instance))
	if err != nil {
		return err
	}

	sts := &appsv1.StatefulSet{
		ObjectMeta: metav1.ObjectMeta{
			Name:      redisName,
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, sts, func() error {
		sts.Labels = labels
		desired := appsv1.StatefulSetSpec{
			Replicas:    &replicas,
			ServiceName: redisName,
			Selector: &metav1.LabelSelector{
				MatchLabels: selectorLabels,
			},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{
					Labels: labels,
					// INF-02: keep foreign template annotations (kubectl
					// rollout restart) instead of reverting them.
					Annotations: podTemplateAnnotations(sts.Spec.Template.Annotations, checksum, nil),
				},
				Spec: corev1.PodSpec{
					// D8: restricted Pod Security. fsGroup 999 (the redis image's
					// `redis` user) makes the /data PVC group-writable by the
					// non-root container user.
					SecurityContext: restrictedPodSecurityContext(int64Ptr(999)),
					Containers: []corev1.Container{
						{
							Name:  "redis",
							Image: instance.Spec.Redis.RedisImage(),
							// D2: enforce requirepass from the auth Secret. The
							// password is injected via REDIS_PASSWORD; `exec`
							// makes redis-server PID 1 so it receives SIGTERM.
							Command: []string{
								"sh", "-c",
								"exec redis-server /usr/local/etc/redis/redis.conf --requirepass \"$REDIS_PASSWORD\"",
							},
							Env: []corev1.EnvVar{
								{
									Name: "REDIS_PASSWORD",
									ValueFrom: &corev1.EnvVarSource{
										SecretKeyRef: &corev1.SecretKeySelector{
											LocalObjectReference: corev1.LocalObjectReference{
												Name: redisAuthSecretName(instance),
											},
											Key: redisPasswordKey,
										},
									},
								},
							},
							Ports: []corev1.ContainerPort{
								{
									Name:          "redis",
									ContainerPort: 6379,
									Protocol:      corev1.ProtocolTCP,
								},
							},
							Resources: guaranteedResources(instance.Spec.Redis.Resources, redisDefaultCPU, redisDefaultMemory), // D9: Guaranteed QoS (fits the 200mb default maxmemory)
							// D8: run as the redis image's non-root `redis`
							// user (uid 999) instead of root.
							SecurityContext: restrictedContainerSecurityContext(int64Ptr(999)),
							VolumeMounts: []corev1.VolumeMount{
								{
									Name:      "data",
									MountPath: "/data",
								},
								{
									Name:      "config",
									MountPath: "/usr/local/etc/redis",
								},
							},
							ReadinessProbe: &corev1.Probe{
								ProbeHandler: corev1.ProbeHandler{
									TCPSocket: &corev1.TCPSocketAction{
										Port: intstr.FromInt32(6379),
									},
								},
								InitialDelaySeconds: 5,
								PeriodSeconds:       10,
							},
							LivenessProbe: &corev1.Probe{
								ProbeHandler: corev1.ProbeHandler{
									TCPSocket: &corev1.TCPSocketAction{
										Port: intstr.FromInt32(6379),
									},
								},
								InitialDelaySeconds: 15,
								PeriodSeconds:       20,
							},
						},
					},
					Volumes: []corev1.Volume{
						{
							Name: "config",
							VolumeSource: corev1.VolumeSource{
								ConfigMap: &corev1.ConfigMapVolumeSource{
									LocalObjectReference: corev1.LocalObjectReference{
										Name: fmt.Sprintf("%s-redis-config", instance.Name),
									},
								},
							},
						},
					},
				},
			},
			VolumeClaimTemplates: []corev1.PersistentVolumeClaim{
				{
					ObjectMeta: metav1.ObjectMeta{
						Name: "data",
					},
					Spec: corev1.PersistentVolumeClaimSpec{
						AccessModes: []corev1.PersistentVolumeAccessMode{
							corev1.ReadWriteOnce,
						},
						Resources: corev1.VolumeResourceRequirements{
							Requests: corev1.ResourceList{
								corev1.ResourceStorage: resource.MustParse(instance.Spec.Redis.Storage.RedisStorageSize()),
							},
						},
					},
				},
			},
		}

		// D43/M6: StatefulSet Selector and VolumeClaimTemplates are IMMUTABLE.
		// Wholesale-replacing the spec with freshly built templates makes the
		// apiserver reject any reconcile after creation (e.g. a storage.size
		// edit), wedging the instance in Phase=Failed forever. Preserve the live
		// immutable fields when the StatefulSet already exists; only fresh
		// creates get the desired values.
		if sts.Spec.Selector != nil {
			desired.Selector = sts.Spec.Selector
		}
		if len(sts.Spec.VolumeClaimTemplates) > 0 {
			desired.VolumeClaimTemplates = sts.Spec.VolumeClaimTemplates
		} else {
			// Set storage class if specified (create-time only).
			if instance.Spec.Redis.Storage.StorageClassName != "" {
				sc := instance.Spec.Redis.Storage.StorageClassName
				desired.VolumeClaimTemplates[0].Spec.StorageClassName = &sc
			}
		}

		sts.Spec = desired
		return nil
	})
}

// reconcileRedisService ensures the Redis headless Service exists.
func (r *GammaInstanceReconciler) reconcileRedisService(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	redisName := fmt.Sprintf("%s-redis", instance.Name)
	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{
			Name:      redisName,
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, svc, func() error {
		svc.Labels = labelsForComponent(instance, "redis")
		applyServiceSpec(svc, corev1.ServiceSpec{
			ClusterIP: corev1.ClusterIPNone, // Headless
			Ports: []corev1.ServicePort{
				{
					Name:       "redis",
					Port:       6379,
					TargetPort: intstr.FromInt32(6379),
					Protocol:   corev1.ProtocolTCP,
				},
			},
			Selector: selectorLabelsForComponent(instance, "redis"),
		})
		return nil
	})
}
