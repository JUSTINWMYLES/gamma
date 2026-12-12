package controller

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/types"
	crclient "sigs.k8s.io/controller-runtime/pkg/client"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// perPodInstance is two server pods behind the operator's Ingress, with Redis
// (newTestInstance's default) — per-pod routing mode.
func perPodInstance() *gammav1alpha1.GammaInstance {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Server.Replicas = int32Ptr(2)
	instance.Spec.Client.ServerURL = ""
	instance.Spec.Networking.Ingress = gammav1alpha1.IngressSpec{Enabled: true, Host: "gamma.example.com"}
	return instance
}

func exists(t *testing.T, c crclient.Client, name string, obj crclient.Object) bool {
	t.Helper()
	err := c.Get(context.Background(), types.NamespacedName{Name: name, Namespace: "default"}, obj)
	if apierrors.IsNotFound(err) {
		return false
	}
	require.NoError(t, err)
	return true
}

func envByName(env []corev1.EnvVar) map[string]corev1.EnvVar {
	m := map[string]corev1.EnvVar{}
	for _, e := range env {
		m[e.Name] = e
	}
	return m
}

func TestServerPublicBase(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	cases := map[string]string{
		"wss://gamma.example.com/ws":  "gamma.example.com/ws",
		"wss://gamma.example.com/ws/": "gamma.example.com/ws",
		"https://games.example.com":   "games.example.com",
		"ws://10.0.0.5:2567":          "10.0.0.5:2567",
		"":                            "",
		"not a url":                   "",
	}
	for in, want := range cases {
		instance.Spec.Client.ServerURL = in
		assert.Equal(t, want, serverPublicBase(instance), in)
	}

	instance.Spec.Client.ServerURL = ""
	instance.Spec.Networking.Ingress = gammav1alpha1.IngressSpec{Enabled: true, Host: "play.example.com", TLS: gammav1alpha1.IngressTLSSpec{Enabled: true}}
	assert.Equal(t, "play.example.com/ws", serverPublicBase(instance), "derived from the Ingress host")
}

func TestUsesPerPodRouting(t *testing.T) {
	assert.True(t, usesPerPodRouting(perPodInstance()))

	one := perPodInstance()
	one.Spec.Server.Replicas = int32Ptr(1)
	assert.False(t, usesPerPodRouting(one), "one pod stays a Deployment")

	proxy := perPodInstance()
	proxy.Spec.Server.Annotations = map[string]string{"gamma.io/colyseus-proxy": "true"}
	assert.False(t, usesPerPodRouting(proxy), "a proxy keeps the Deployment")

	noRedis := perPodInstance()
	noRedis.Spec.Redis.Enabled = boolPtr(false)
	assert.False(t, usesPerPodRouting(noRedis))

	hpa := perPodInstance()
	hpa.Spec.Server.Replicas = int32Ptr(1)
	hpa.Spec.Autoscaling = &gammav1alpha1.AutoscalingSpec{Enabled: true, MinReplicas: 1, MaxReplicas: 4}
	assert.True(t, usesPerPodRouting(hpa), "an HPA that can scale past 1 needs per-pod routes")
	assert.Equal(t, int32(4), serverMaxReplicas(hpa))
}

func TestReconcile_PerPodRoutingStatefulSet(t *testing.T) {
	r, c := newFakeReconciler(perPodInstance())
	reconcileOnce(t, r, "my-gamma")

	assert.False(t, exists(t, c, "my-gamma-server", &appsv1.Deployment{}), "per-pod mode runs no Deployment")

	sts := &appsv1.StatefulSet{}
	getObj(t, c, "my-gamma-server", sts)
	require.NotNil(t, sts.Spec.Replicas)
	assert.Equal(t, int32(2), *sts.Spec.Replicas)
	assert.Equal(t, appsv1.ParallelPodManagement, sts.Spec.PodManagementPolicy)
	assert.Equal(t, appsv1.RollingUpdateStatefulSetStrategyType, sts.Spec.UpdateStrategy.Type)
	pod := sts.Spec.Template.Spec
	require.NotNil(t, pod.TerminationGracePeriodSeconds)
	assert.Equal(t, int64(serverTerminationGraceSeconds), *pod.TerminationGracePeriodSeconds)

	env := envByName(pod.Containers[0].Env)
	require.NotNil(t, env["POD_NAME"].ValueFrom)
	assert.Equal(t, "metadata.name", env["POD_NAME"].ValueFrom.FieldRef.FieldPath)
	assert.Equal(t, "gamma.example.com/ws/p/{ordinal}", env["GAMMA_PUBLIC_ADDRESS"].Value)
	assert.Equal(t, "redis", env["STATE_BACKEND"].Value)
	assert.NotEmpty(t, env["GAMMA_DRAIN_MAX_SECONDS"].Value)

	for i, name := range []string{"my-gamma-server-0", "my-gamma-server-1"} {
		svc := &corev1.Service{}
		getObj(t, c, name, svc)
		assert.True(t, svc.Spec.PublishNotReadyAddresses, "a draining pod must stay reachable")
		assert.Equal(t, name, svc.Spec.Selector["statefulset.kubernetes.io/pod-name"])
		assert.Equal(t, "server", svc.Spec.Selector["app.kubernetes.io/component"])
		assert.Equal(t, []string{"0", "1"}[i], svc.Labels[serverPodServiceLabel])
	}
	assert.False(t, exists(t, c, "my-gamma-server-2", &corev1.Service{}))

	ingress := &networkingv1.Ingress{}
	getObj(t, c, "my-gamma", ingress)
	backends := map[string]string{}
	for _, p := range ingress.Spec.Rules[0].HTTP.Paths {
		backends[p.Path] = p.Backend.Service.Name
	}
	assert.Equal(t, "my-gamma-server-0", backends["/ws/p/0"])
	assert.Equal(t, "my-gamma-server-1", backends["/ws/p/1"])
	assert.Equal(t, "my-gamma-server", backends["/ws"])
	assert.Equal(t, "my-gamma-client", backends["/"])

	pdb := &policyv1.PodDisruptionBudget{}
	getObj(t, c, "my-gamma-server", pdb)
	assert.Equal(t, 1, pdb.Spec.MaxUnavailable.IntValue(), "evict one server pod at a time")
}

func TestReconcile_PerPodServicesFollowReplicaCount(t *testing.T) {
	instance := perPodInstance()
	instance.Spec.Server.Replicas = int32Ptr(3)
	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")
	assert.True(t, exists(t, c, "my-gamma-server-2", &corev1.Service{}))

	fresh := &gammav1alpha1.GammaInstance{}
	getObj(t, c, "my-gamma", fresh)
	fresh.Spec.Server.Replicas = int32Ptr(2)
	require.NoError(t, c.Update(context.Background(), fresh))
	reconcileOnce(t, r, "my-gamma")
	assert.False(t, exists(t, c, "my-gamma-server-2", &corev1.Service{}), "the extra pod's route goes")
	assert.True(t, exists(t, c, "my-gamma-server-1", &corev1.Service{}))
}

func TestReconcile_PerPodModeSwitchHandsOver(t *testing.T) {
	instance := perPodInstance()
	instance.Spec.Server.Replicas = int32Ptr(1)
	r, c := newFakeReconciler(instance)
	ctx := context.Background()

	// One pod: a Deployment, no per-pod routes.
	reconcileOnce(t, r, "my-gamma")
	deploy := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-server", deploy)
	assert.False(t, exists(t, c, "my-gamma-server-0", &corev1.Service{}))
	assert.False(t, exists(t, c, "my-gamma-server", &policyv1.PodDisruptionBudget{}))

	// Two pods: the StatefulSet comes up; the Deployment stays until a
	// StatefulSet pod is ready to take its rooms.
	fresh := &gammav1alpha1.GammaInstance{}
	getObj(t, c, "my-gamma", fresh)
	fresh.Spec.Server.Replicas = int32Ptr(2)
	require.NoError(t, c.Update(ctx, fresh))
	reconcileOnce(t, r, "my-gamma")
	sts := &appsv1.StatefulSet{}
	getObj(t, c, "my-gamma-server", sts)
	assert.True(t, exists(t, c, "my-gamma-server", &appsv1.Deployment{}), "kept until the StatefulSet is ready")

	sts.Status.ReadyReplicas = 1
	require.NoError(t, c.Status().Update(ctx, sts))
	reconcileOnce(t, r, "my-gamma")
	assert.False(t, exists(t, c, "my-gamma-server", &appsv1.Deployment{}), "retired once a StatefulSet pod is ready")

	// Back to one pod: the Deployment returns; the StatefulSet and its routes
	// stay until the Deployment is ready.
	getObj(t, c, "my-gamma", fresh)
	fresh.Spec.Server.Replicas = int32Ptr(1)
	require.NoError(t, c.Update(ctx, fresh))
	reconcileOnce(t, r, "my-gamma")
	getObj(t, c, "my-gamma-server", deploy)
	assert.True(t, exists(t, c, "my-gamma-server", &appsv1.StatefulSet{}))
	assert.True(t, exists(t, c, "my-gamma-server-1", &corev1.Service{}), "routes stay while the old pods drain")

	deploy.Status.ReadyReplicas = 1
	require.NoError(t, c.Status().Update(ctx, deploy))
	reconcileOnce(t, r, "my-gamma")
	assert.False(t, exists(t, c, "my-gamma-server", &appsv1.StatefulSet{}))
	reconcileOnce(t, r, "my-gamma")
	assert.False(t, exists(t, c, "my-gamma-server-0", &corev1.Service{}))
	assert.False(t, exists(t, c, "my-gamma-server-1", &corev1.Service{}))
	assert.False(t, exists(t, c, "my-gamma-server", &policyv1.PodDisruptionBudget{}))
}

func TestReconcile_PerPodHPAKeepsTwoPods(t *testing.T) {
	instance := perPodInstance()
	instance.Spec.Server.Replicas = int32Ptr(1)
	instance.Spec.Autoscaling = &gammav1alpha1.AutoscalingSpec{Enabled: true, MinReplicas: 1, MaxReplicas: 3}
	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")

	sts := &appsv1.StatefulSet{}
	getObj(t, c, "my-gamma-server", sts)
	require.NotNil(t, sts.Spec.Replicas)
	assert.Equal(t, int32(2), *sts.Spec.Replicas, "per-pod routing starts with two pods")
	assert.True(t, exists(t, c, "my-gamma-server-2", &corev1.Service{}), "a route for every pod the HPA may add")
}
