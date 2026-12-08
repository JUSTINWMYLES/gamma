package controller

// Regression tests for the 2026-12-06 audit findings (docs/audit/registry-infra.md).

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	crclient "sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

func reconcileOnce(t *testing.T, r *GammaInstanceReconciler, name string) {
	t.Helper()
	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: name, Namespace: "default"},
	})
	require.NoError(t, err)
}

func getObj(t *testing.T, c crclient.Client, name string, obj crclient.Object) {
	t.Helper()
	require.NoError(t, c.Get(context.Background(), types.NamespacedName{Name: name, Namespace: "default"}, obj))
}

func newFakeReconciler(objs ...crclient.Object) (*GammaInstanceReconciler, crclient.Client) {
	s := newScheme()
	builder := fake.NewClientBuilder().WithScheme(s).WithObjects(objs...)
	for _, o := range objs {
		if gi, ok := o.(*gammav1alpha1.GammaInstance); ok {
			builder = builder.WithStatusSubresource(gi)
		}
	}
	c := builder.Build()
	return &GammaInstanceReconciler{Client: c, Scheme: s}, c
}

// INF-02: annotations written by other actors (the Deployment controller's
// revision, kubectl rollout restart's pod-template marker) must survive a
// reconcile; spec annotations removed from the CR must be removed again.
func TestReconcile_ServerDeploymentPreservesForeignAnnotations(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Server.Annotations = map[string]string{"example.com/lb": "internal"}
	r, c := newFakeReconciler(instance)
	ctx := context.Background()

	reconcileOnce(t, r, "my-gamma")

	deploy := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-server", deploy)
	assert.Equal(t, "internal", deploy.Annotations["example.com/lb"])
	assert.Equal(t, "internal", deploy.Spec.Template.Annotations["example.com/lb"])
	assert.Equal(t, "example.com/lb", deploy.Annotations[managedAnnotationsKey])

	// Simulate the Deployment controller + `kubectl rollout restart`.
	deploy.Annotations["deployment.kubernetes.io/revision"] = "3"
	deploy.Spec.Template.Annotations["kubectl.kubernetes.io/restartedAt"] = "2026-12-06T00:00:00Z"
	require.NoError(t, c.Update(ctx, deploy))
	rv := deploy.ResourceVersion

	reconcileOnce(t, r, "my-gamma")
	getObj(t, c, "my-gamma-server", deploy)
	assert.Equal(t, "3", deploy.Annotations["deployment.kubernetes.io/revision"])
	assert.Equal(t, "2026-12-06T00:00:00Z", deploy.Spec.Template.Annotations["kubectl.kubernetes.io/restartedAt"])
	assert.Equal(t, rv, deploy.ResourceVersion, "a no-op reconcile must not write the Deployment (no hot loop)")

	// Removing the spec annotation removes it from both maps, but nothing else.
	fresh := &gammav1alpha1.GammaInstance{}
	getObj(t, c, "my-gamma", fresh)
	fresh.Spec.Server.Annotations = nil
	require.NoError(t, c.Update(ctx, fresh))
	reconcileOnce(t, r, "my-gamma")
	getObj(t, c, "my-gamma-server", deploy)
	assert.NotContains(t, deploy.Annotations, "example.com/lb")
	assert.NotContains(t, deploy.Spec.Template.Annotations, "example.com/lb")
	assert.NotContains(t, deploy.Annotations, managedAnnotationsKey)
	assert.Equal(t, "3", deploy.Annotations["deployment.kubernetes.io/revision"])
	assert.Equal(t, "2026-12-06T00:00:00Z", deploy.Spec.Template.Annotations["kubectl.kubernetes.io/restartedAt"])
}

// INF-02: the other workloads must not revert `kubectl rollout restart` either.
func TestReconcile_ClientDeploymentPreservesRestartAnnotation(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")

	deploy := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-client", deploy)
	deploy.Spec.Template.Annotations = map[string]string{"kubectl.kubernetes.io/restartedAt": "now"}
	require.NoError(t, c.Update(context.Background(), deploy))

	reconcileOnce(t, r, "my-gamma")
	getObj(t, c, "my-gamma-client", deploy)
	assert.Equal(t, "now", deploy.Spec.Template.Annotations["kubectl.kubernetes.io/restartedAt"])
}

// INF-06: with the HPA active, a reconcile must keep the HPA-chosen replica
// count instead of sending nil (which the apiserver defaults to 1).
func TestReconcile_HPAManagedReplicasArePreserved(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Server.Annotations = map[string]string{"gamma.io/colyseus-proxy": "true"}
	instance.Spec.Autoscaling = &gammav1alpha1.AutoscalingSpec{Enabled: true, MinReplicas: 1, MaxReplicas: 5}
	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")

	deploy := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-server", deploy)
	deploy.Spec.Replicas = int32Ptr(4) // the HPA scaled up
	require.NoError(t, c.Update(context.Background(), deploy))

	reconcileOnce(t, r, "my-gamma")
	getObj(t, c, "my-gamma-server", deploy)
	require.NotNil(t, deploy.Spec.Replicas)
	assert.Equal(t, int32(4), *deploy.Spec.Replicas, "reconcile must not reset the HPA's replica count")
}

// INF-03 + INF-05: SeaweedFS rolls with Recreate (RWO volume), receives its
// credentials under the env names it actually reads, and is fenced by a
// NetworkPolicy to the instance's own pods.
func TestReconcile_ObjectStoreRecreateCredentialsAndNetworkPolicy(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.TTS.Enabled = true
	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")

	deploy := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-tts-object-store", deploy)
	assert.Equal(t, appsv1.RecreateDeploymentStrategyType, deploy.Spec.Strategy.Type)
	env := deploy.Spec.Template.Spec.Containers[0].Env
	assertCredSecretRef(t, env, "AWS_ACCESS_KEY_ID", "my-gamma-tts-object-store-auth", objectStoreAccessKey)
	assertCredSecretRef(t, env, "AWS_SECRET_ACCESS_KEY", "my-gamma-tts-object-store-auth", objectStoreSecretKey)
	for _, e := range env {
		assert.False(t, strings.HasPrefix(e.Name, "WEED_S3_"), "SeaweedFS ignores %s", e.Name)
	}

	policy := &networkingv1.NetworkPolicy{}
	getObj(t, c, "my-gamma-tts-object-store", policy)
	assert.Equal(t, selectorLabelsForComponent(instance, "tts-object-store"), policy.Spec.PodSelector.MatchLabels)
	require.Len(t, policy.Spec.Ingress, 1)
	require.Len(t, policy.Spec.Ingress[0].From, 1)
	assert.Equal(t, "my-gamma", policy.Spec.Ingress[0].From[0].PodSelector.MatchLabels["app.kubernetes.io/instance"])
	require.Len(t, policy.Spec.Ingress[0].Ports, 1)
	assert.Equal(t, int32(8333), policy.Spec.Ingress[0].Ports[0].Port.IntVal)

	// Disabling the object store removes the policy too.
	fresh := &gammav1alpha1.GammaInstance{}
	getObj(t, c, "my-gamma", fresh)
	fresh.Spec.TTS.Enabled = false
	require.NoError(t, c.Update(context.Background(), fresh))
	reconcileOnce(t, r, "my-gamma")
	err := c.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-object-store", Namespace: "default"}, &networkingv1.NetworkPolicy{})
	assert.True(t, apierrors.IsNotFound(err))
}

// INF-11: an error condition recorded by transientError is cleared once the
// resource reconciles successfully, and TTSDependenciesReady is persisted.
func TestReconcile_RecoveredErrorConditionsAreCleared(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.TTS.Enabled = true
	base := fake.NewClientBuilder().WithScheme(s).WithObjects(instance).WithStatusSubresource(instance).Build()

	failing := interceptor.NewClient(base, interceptor.Funcs{
		Create: func(ctx context.Context, c crclient.WithWatch, obj crclient.Object, opts ...crclient.CreateOption) error {
			if d, ok := obj.(*appsv1.Deployment); ok && d.Name == "my-gamma-server" {
				return fmt.Errorf("simulated apiserver outage")
			}
			return c.Create(ctx, obj, opts...)
		},
	})
	_, err := (&GammaInstanceReconciler{Client: failing, Scheme: s}).Reconcile(context.Background(),
		reconcile.Request{NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"}})
	require.Error(t, err)

	updated := &gammav1alpha1.GammaInstance{}
	getObj(t, base, "my-gamma", updated)
	cond := meta.FindStatusCondition(updated.Status.Conditions, "ServerDeploymentReady")
	require.NotNil(t, cond)
	assert.Equal(t, "ReconcileError", cond.Reason)

	reconcileOnce(t, &GammaInstanceReconciler{Client: base, Scheme: s}, "my-gamma")
	getObj(t, base, "my-gamma", updated)
	assert.Nil(t, meta.FindStatusCondition(updated.Status.Conditions, "ServerDeploymentReady"),
		"a recovered resource must not keep reporting its old error")
	deps := meta.FindStatusCondition(updated.Status.Conditions, "TTSDependenciesReady")
	require.NotNil(t, deps, "TTSDependenciesReady must be persisted")
	assert.Equal(t, metav1.ConditionTrue, deps.Status)
}

// INF-12: maxmemory never exceeds the container's memory limit.
func TestRedisMaxMemory(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	assert.Equal(t, "200mb", redisMaxMemory(instance), "default 256Mi limit keeps the historical 200mb")

	instance.Spec.Redis.Resources = corev1.ResourceRequirements{
		Limits: corev1.ResourceList{corev1.ResourceMemory: resource.MustParse("128Mi")},
	}
	assert.Equal(t, "102mb", redisMaxMemory(instance), "128Mi limit clamps to 80%")

	instance.Spec.Redis.Resources = corev1.ResourceRequirements{
		Limits: corev1.ResourceList{corev1.ResourceMemory: resource.MustParse("1Gi")},
	}
	assert.Equal(t, "200mb", redisMaxMemory(instance))

	instance.Spec.Redis.MaxMemory = "64mb"
	assert.Equal(t, "64mb", redisMaxMemory(instance), "explicit maxMemory always wins")
}

// INF-17: queue/presence/lease keys must never be silently evicted.
func TestReconcile_RedisConfigUsesNoEviction(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")

	cm := &corev1.ConfigMap{}
	getObj(t, c, "my-gamma-redis-config", cm)
	assert.Contains(t, cm.Data["redis.conf"], "maxmemory-policy noeviction")
	assert.NotContains(t, cm.Data["redis.conf"], "allkeys-lru")
}

// INF-13: rotating the Redis password Secret changes the auth checksum on
// Redis AND its clients, so they roll together instead of hitting NOAUTH.
func TestReconcile_RedisPasswordRotationRollsConsumers(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")

	sts := &appsv1.StatefulSet{}
	server := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-redis", sts)
	getObj(t, c, "my-gamma-server", server)
	before := sts.Spec.Template.Annotations[authChecksumAnnotation]
	require.NotEmpty(t, before)
	assert.Equal(t, before, server.Spec.Template.Annotations[authChecksumAnnotation],
		"server and Redis must carry the same credential checksum")

	// A stable Secret means a stable checksum (no spurious rollouts).
	reconcileOnce(t, r, "my-gamma")
	getObj(t, c, "my-gamma-redis", sts)
	assert.Equal(t, before, sts.Spec.Template.Annotations[authChecksumAnnotation])

	// Rotate: delete the Secret; the operator regenerates a new password.
	require.NoError(t, c.Delete(context.Background(), &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "my-gamma-redis-auth", Namespace: "default"}}))
	reconcileOnce(t, r, "my-gamma")
	getObj(t, c, "my-gamma-redis", sts)
	getObj(t, c, "my-gamma-server", server)
	after := sts.Spec.Template.Annotations[authChecksumAnnotation]
	assert.NotEqual(t, before, after, "rotation must roll Redis")
	assert.Equal(t, after, server.Spec.Template.Annotations[authChecksumAnnotation], "rotation must roll the server too")
}

// INF-14: the TTS worker outlasts its SIGTERM drain, uses a 90s lease, keeps
// its model on a volume, and has a startupProbe covering the model download.
func TestReconcile_TTSWorkerDrainLeaseAndStartup(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.TTS.Enabled = true
	readyObjectStore := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "my-gamma-tts-object-store", Namespace: "default"},
		Status:     appsv1.DeploymentStatus{ReadyReplicas: 1},
	}
	r, c := newFakeReconciler(instance, readyObjectStore)
	reconcileOnce(t, r, "my-gamma")

	deploy := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-tts-worker", deploy)
	pod := deploy.Spec.Template.Spec
	require.NotNil(t, pod.TerminationGracePeriodSeconds)
	assert.Greater(t, *pod.TerminationGracePeriodSeconds, int64(ttsWorkerDrainTimeoutSeconds))

	container := pod.Containers[0]
	env := map[string]string{}
	for _, e := range container.Env {
		env[e.Name] = e.Value
	}
	assert.Equal(t, "90s", env["TTS_WORKER_LEASE_DURATION"])
	assert.Equal(t, fmt.Sprintf("%ds", ttsWorkerDrainTimeoutSeconds), env["TTS_WORKER_DRAIN_TIMEOUT"])
	assert.Equal(t, ttsWorkerModelDir, env["TTS_MODEL_DIR"])

	require.NotNil(t, container.StartupProbe)
	assert.GreaterOrEqual(t, container.StartupProbe.PeriodSeconds*container.StartupProbe.FailureThreshold, int32(600),
		"startupProbe must allow a slow model download")
	require.Len(t, container.VolumeMounts, 1)
	assert.Equal(t, ttsWorkerModelDir, container.VolumeMounts[0].MountPath)
	require.Len(t, pod.Volumes, 1)
	assert.NotNil(t, pod.Volumes[0].EmptyDir)

	// runAsNonRoot needs a numeric uid the kubelet can verify (the images
	// declare a named user).
	require.NotNil(t, container.SecurityContext.RunAsUser)
	assert.Equal(t, ttsImageUID, *container.SecurityContext.RunAsUser)
	api := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-tts-api", api)
	require.NotNil(t, api.Spec.Template.Spec.Containers[0].SecurityContext.RunAsUser)
	assert.Equal(t, ttsImageUID, *api.Spec.Template.Spec.Containers[0].SecurityContext.RunAsUser)
}

// INF-15: disabling a feature must not delete a same-named object the
// instance does not control.
func TestReconcile_CleanupSkipsObjectsNotControlledByInstance(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	foreignIngress := &networkingv1.Ingress{ObjectMeta: metav1.ObjectMeta{Name: "my-gamma", Namespace: "default"}}
	foreignService := &corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: "my-gamma-tts-api", Namespace: "default"}}
	r, c := newFakeReconciler(instance, foreignIngress, foreignService)
	reconcileOnce(t, r, "my-gamma")

	getObj(t, c, "my-gamma", &networkingv1.Ingress{})
	getObj(t, c, "my-gamma-tts-api", &corev1.Service{})
}

// INF-18: the operator RoleBinding is not owner-referenced (foreground GC
// cannot remove it before the finalizer runs), earlier owner references are
// migrated away, and the finalizer deletes it as its last step.
func TestReconcile_OperatorRoleBindingLifecycle(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	controller := true
	legacy := &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{
			Name: "my-gamma-operator-rbac", Namespace: "default",
			OwnerReferences: []metav1.OwnerReference{{
				APIVersion: gammav1alpha1.GroupVersion.String(), Kind: "GammaInstance",
				Name: "my-gamma", UID: instance.UID, Controller: &controller,
			}},
		},
		RoleRef: rbacv1.RoleRef{APIGroup: "rbac.authorization.k8s.io", Kind: "ClusterRole", Name: "gamma-operator-resources"},
	}
	r, c := newFakeReconciler(instance, legacy)
	reconcileOnce(t, r, "my-gamma")

	rb := &rbacv1.RoleBinding{}
	getObj(t, c, "my-gamma-operator-rbac", rb)
	assert.Empty(t, rb.OwnerReferences, "the RoleBinding must not be garbage-collectable via the instance")

	// Delete the instance: the finalizer removes the PVCs and then the binding.
	fresh := &gammav1alpha1.GammaInstance{}
	getObj(t, c, "my-gamma", fresh)
	require.NoError(t, c.Delete(context.Background(), fresh))
	reconcileOnce(t, r, "my-gamma")
	err := c.Get(context.Background(), types.NamespacedName{Name: "my-gamma-operator-rbac", Namespace: "default"}, &rbacv1.RoleBinding{})
	assert.True(t, apierrors.IsNotFound(err), "finalizer must delete the operator RoleBinding")
}

func TestMergeAnnotations(t *testing.T) {
	live := map[string]string{"keep": "1", "managed-old": "x", "managed-kept": "y"}
	got := mergeAnnotations(live, map[string]string{"managed-kept": "z", "new": "n"}, "managed-old", "managed-kept")
	assert.Equal(t, map[string]string{"keep": "1", "managed-kept": "z", "new": "n"}, got)
	assert.Nil(t, mergeAnnotations(nil, nil), "empty stays nil (no nil-vs-empty diff)")
	assert.Equal(t, "a,b", managedAnnotationTracker(map[string]string{"b": "", "a": ""}))
}
