package controller

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	appsv1 "k8s.io/api/apps/v1"
	autoscalingv2 "k8s.io/api/autoscaling/v2"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	crclient "sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

func newScheme() *runtime.Scheme {
	s := runtime.NewScheme()
	_ = clientgoscheme.AddToScheme(s)
	_ = gammav1alpha1.AddToScheme(s)
	return s
}

func int32Ptr(i int32) *int32 { return &i }

// assertCredSecretRef asserts an env var is sourced from a SecretKeyRef with
// the expected secret name and key (used to verify D1/D2 secret-sourced creds).
func assertCredSecretRef(t *testing.T, env []corev1.EnvVar, name, secretName, key string) {
	t.Helper()
	for _, e := range env {
		if e.Name != name {
			continue
		}
		require.NotNil(t, e.ValueFrom, "%s must be sourced from a secret", name)
		require.NotNil(t, e.ValueFrom.SecretKeyRef, "%s must reference a secret key", name)
		assert.Equal(t, secretName, e.ValueFrom.SecretKeyRef.Name, "%s secret name", name)
		assert.Equal(t, key, e.ValueFrom.SecretKeyRef.Key, "%s secret key", name)
		return
	}
	t.Fatalf("%s env var not found", name)
}

func newTestInstance(name, namespace string) *gammav1alpha1.GammaInstance {
	return &gammav1alpha1.GammaInstance{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: namespace,
			UID:       "test-uid-123",
		},
		Spec: gammav1alpha1.GammaInstanceSpec{
			Server: gammav1alpha1.ServerSpec{
				Image:    "ghcr.io/gamma/gamma-server:latest",
				Replicas: int32Ptr(1),
				Port:     2567,
			},
			Client: gammav1alpha1.ClientSpec{
				Image:     "ghcr.io/gamma/gamma-client:latest",
				Replicas:  int32Ptr(2),
				ServerURL: "wss://gamma.example.com/ws",
			},
			Redis: gammav1alpha1.RedisSpec{
				Enabled: boolPtr(true),
			},
		},
	}
}

func TestReconcile_CreatesServerDeployment(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	// Verify server deployment was created.
	deploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, deploy)
	require.NoError(t, err)

	assert.Equal(t, "ghcr.io/gamma/gamma-server:latest", deploy.Spec.Template.Spec.Containers[0].Image)
	assert.Equal(t, int32(1), *deploy.Spec.Replicas)
	assert.Equal(t, int32(2567), deploy.Spec.Template.Spec.Containers[0].Ports[0].ContainerPort)
}

// M10: reconciling an instance must self-provision a namespaced RoleBinding
// (operator SA → resources ClusterRole) in the instance's namespace, instead
// of the operator relying on cluster-wide write access.
func TestReconcile_CreatesOperatorRoleBinding(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	rb := &rbacv1.RoleBinding{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-operator-rbac", Namespace: "default"}, rb)
	require.NoError(t, err)

	assert.Equal(t, "ClusterRole", rb.RoleRef.Kind)
	assert.Equal(t, operatorResourcesClusterRole(), rb.RoleRef.Name)
	require.Len(t, rb.Subjects, 1)
	assert.Equal(t, "ServiceAccount", rb.Subjects[0].Kind)
	assert.Equal(t, operatorServiceAccount(), rb.Subjects[0].Name)
	assert.Equal(t, operatorNamespace(), rb.Subjects[0].Namespace)
}

func TestReconcile_CreatesServerServiceWithStickySession(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	svc := &corev1.Service{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, svc)
	require.NoError(t, err)

	assert.Equal(t, corev1.ServiceAffinityClientIP, svc.Spec.SessionAffinity)
	require.NotNil(t, svc.Spec.SessionAffinityConfig)
	require.NotNil(t, svc.Spec.SessionAffinityConfig.ClientIP)
	assert.Equal(t, int32(3600), *svc.Spec.SessionAffinityConfig.ClientIP.TimeoutSeconds)
}

func TestReconcile_CreatesClientDeployment(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	deploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-client", Namespace: "default"}, deploy)
	require.NoError(t, err)

	assert.Equal(t, "ghcr.io/gamma/gamma-client:latest", deploy.Spec.Template.Spec.Containers[0].Image)
	assert.Equal(t, int32(2), *deploy.Spec.Replicas)

	// Verify runtime-injected GAMMA_SERVER_URL env var.
	found := false
	for _, env := range deploy.Spec.Template.Spec.Containers[0].Env {
		if env.Name == "GAMMA_SERVER_URL" {
			found = true
			assert.Equal(t, "wss://gamma.example.com/ws", env.Value)
		}
	}
	assert.True(t, found, "GAMMA_SERVER_URL env var should be set")
}

func TestReconcile_DerivesClientServerURLFromIngress(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Client.ServerURL = ""
	instance.Spec.Networking.Ingress = gammav1alpha1.IngressSpec{
		Enabled:   true,
		Host:      "gamma.example.com",
		ClassName: "nginx",
		TLS: gammav1alpha1.IngressTLSSpec{
			Enabled: true,
		},
	}

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	deploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-client", Namespace: "default"}, deploy)
	require.NoError(t, err)

	found := false
	for _, env := range deploy.Spec.Template.Spec.Containers[0].Env {
		if env.Name == "GAMMA_SERVER_URL" {
			found = true
			assert.Equal(t, "wss://gamma.example.com/ws", env.Value)
		}
	}
	assert.True(t, found, "GAMMA_SERVER_URL env var should be derived from ingress")
}

func TestReconcile_CreatesTTSResourcesWhenEnabled(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.TTS = gammav1alpha1.TTSSpec{
		Enabled: true,
		API: gammav1alpha1.TTSAPISpec{
			Image: "ghcr.io/gamma/gamma-tts-api:latest",
		},
		Worker: gammav1alpha1.TTSWorkerSpec{
			Image: "ghcr.io/gamma/gamma-tts-worker:latest",
		},
		ObjectStore: gammav1alpha1.TTSObjectStoreSpec{
			Image: "chrislusf/seaweedfs:4.21",
		},
	}

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	// First reconcile creates object store but not API/worker (waiting for readiness).
	objectStoreDeploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-object-store", Namespace: "default"}, objectStoreDeploy)
	require.NoError(t, err)
	assert.Equal(t, "chrislusf/seaweedfs:4.21", objectStoreDeploy.Spec.Template.Spec.Containers[0].Image)

	// Simulate object store becoming ready.
	objectStoreDeploy.Status.ReadyReplicas = 1
	require.NoError(t, client.Status().Update(context.Background(), objectStoreDeploy))

	_, err = r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	apiDeploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-api", Namespace: "default"}, apiDeploy)
	require.NoError(t, err)
	assert.Equal(t, "ghcr.io/gamma/gamma-tts-api:latest", apiDeploy.Spec.Template.Spec.Containers[0].Image)

	workerDeploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-worker", Namespace: "default"}, workerDeploy)
	require.NoError(t, err)
	workerContainer := workerDeploy.Spec.Template.Spec.Containers[0]
	assert.Equal(t, "ghcr.io/gamma/gamma-tts-worker:latest", workerContainer.Image)
	assert.NotNil(t, workerContainer.ReadinessProbe)
	assert.NotNil(t, workerContainer.LivenessProbe)
	workerEnv := map[string]string{}
	for _, env := range workerContainer.Env {
		if env.Value != "" {
			workerEnv[env.Name] = env.Value
		}
	}
	assert.Equal(t, defaultTTSWorkerHealthFile, workerEnv["TTS_WORKER_HEALTH_FILE"])

	apiService := &corev1.Service{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-api", Namespace: "default"}, apiService)
	require.NoError(t, err)

	objectStoreService := &corev1.Service{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-object-store", Namespace: "default"}, objectStoreService)
	require.NoError(t, err)

	pvc := &corev1.PersistentVolumeClaim{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-object-store-data", Namespace: "default"}, pvc)
	require.NoError(t, err)
}

func TestReconcile_UsesCustomTTSImagesWhenSpecified(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.TTS = gammav1alpha1.TTSSpec{
		Enabled: true,
		API: gammav1alpha1.TTSAPISpec{
			Image: "custom-registry/gamma-tts-api:v2",
		},
		Worker: gammav1alpha1.TTSWorkerSpec{
			Image: "custom-registry/gamma-tts-worker:v2",
		},
		ObjectStore: gammav1alpha1.TTSObjectStoreSpec{
			Image: "custom-registry/seaweedfs:v2",
		},
	}

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	// First reconcile creates object store but not API/worker (waiting for readiness).
	objectStoreDeploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-object-store", Namespace: "default"}, objectStoreDeploy)
	require.NoError(t, err)
	assert.Equal(t, "custom-registry/seaweedfs:v2", objectStoreDeploy.Spec.Template.Spec.Containers[0].Image)

	// Simulate object store becoming ready.
	objectStoreDeploy.Status.ReadyReplicas = 1
	require.NoError(t, client.Status().Update(context.Background(), objectStoreDeploy))

	_, err = r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	apiDeploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-api", Namespace: "default"}, apiDeploy)
	require.NoError(t, err)
	assert.Equal(t, "custom-registry/gamma-tts-api:v2", apiDeploy.Spec.Template.Spec.Containers[0].Image)

	workerDeploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-worker", Namespace: "default"}, workerDeploy)
	require.NoError(t, err)
	assert.Equal(t, "custom-registry/gamma-tts-worker:v2", workerDeploy.Spec.Template.Spec.Containers[0].Image)
}

func TestReconcile_InjectsTTSAPIURLIntoServerWhenEnabled(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.TTS = gammav1alpha1.TTSSpec{Enabled: true}

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	deploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, deploy)
	require.NoError(t, err)

	envMap := map[string]string{}
	for _, env := range deploy.Spec.Template.Spec.Containers[0].Env {
		envMap[env.Name] = env.Value
	}
	assert.Equal(t, "http://my-gamma-tts-api.default.svc.cluster.local:8090", envMap["TTS_API_URL"])
}

func TestReconcile_FailsWhenTTSEnabledWithoutRedis(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Redis.Enabled = boolPtr(false)
	instance.Spec.TTS = gammav1alpha1.TTSSpec{Enabled: true}

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	// D11: a permanent configuration error sets Phase=Failed and does NOT
	// return an error — requeueing can never fix an invalid spec.
	result, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)
	assert.False(t, result.Requeue)
	assert.Zero(t, result.RequeueAfter)

	updated := &gammav1alpha1.GammaInstance{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma", Namespace: "default"}, updated))
	assert.Equal(t, "Failed", updated.Status.Phase)
	cond := meta.FindStatusCondition(updated.Status.Conditions, "TTSDependenciesReady")
	require.NotNil(t, cond)
	assert.Equal(t, metav1.ConditionFalse, cond.Status)
	assert.Contains(t, cond.Message, "spec.tts.enabled=true requires spec.redis.enabled=true")
}

func TestReconcile_DoesNotInjectClientServerURLWithoutIngressOrOverride(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Client.ServerURL = ""

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	deploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-client", Namespace: "default"}, deploy)
	require.NoError(t, err)

	for _, env := range deploy.Spec.Template.Spec.Containers[0].Env {
		assert.NotEqual(t, "GAMMA_SERVER_URL", env.Name)
	}
}

func TestReconcile_CreatesRedisResources(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	// Verify Redis ConfigMap.
	cm := &corev1.ConfigMap{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-redis-config", Namespace: "default"}, cm)
	require.NoError(t, err)
	assert.Contains(t, cm.Data["redis.conf"], "appendonly yes")

	// Verify Redis StatefulSet.
	sts := &appsv1.StatefulSet{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-redis", Namespace: "default"}, sts)
	require.NoError(t, err)
	assert.Equal(t, "redis:7-alpine", sts.Spec.Template.Spec.Containers[0].Image)
	assert.Equal(t, int32(1), *sts.Spec.Replicas)

	// Verify Redis headless Service.
	svc := &corev1.Service{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-redis", Namespace: "default"}, svc)
	require.NoError(t, err)
	assert.Equal(t, corev1.ClusterIPNone, svc.Spec.ClusterIP)
}

func TestReconcile_SkipsRedisWhenDisabled(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Redis.Enabled = boolPtr(false)

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	// Redis StatefulSet should NOT exist.
	sts := &appsv1.StatefulSet{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-redis", Namespace: "default"}, sts)
	assert.True(t, err != nil, "Redis StatefulSet should not exist when disabled")
}

func TestReconcile_InjectsRedisEnvVars(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Redis.Enabled = boolPtr(true)

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	deploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, deploy)
	require.NoError(t, err)

	envMap := map[string]string{}
	var redisURLSecretRef *corev1.SecretKeySelector
	for _, env := range deploy.Spec.Template.Spec.Containers[0].Env {
		envMap[env.Name] = env.Value
		if env.Name == "REDIS_URL" && env.ValueFrom != nil {
			redisURLSecretRef = env.ValueFrom.SecretKeyRef
		}
	}
	assert.Equal(t, "redis", envMap["STATE_BACKEND"])
	// D2 + L8: REDIS_URL (which embeds the auth password) must come from the
	// auth Secret via secretKeyRef, NOT inline in the Deployment spec.
	require.NotNil(t, redisURLSecretRef)
	assert.Equal(t, "my-gamma-redis-auth", redisURLSecretRef.Name)
	assert.Equal(t, redisURLKey, redisURLSecretRef.Key)
	assert.Empty(t, envMap["REDIS_URL"], "REDIS_URL must not embed the password inline")
}

func TestReconcile_RedisAuthEnforced(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Redis.Enabled = boolPtr(true)

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	// D2: an auth Secret with a non-empty password is provisioned.
	secret := &corev1.Secret{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-redis-auth", Namespace: "default"}, secret)
	require.NoError(t, err)
	password := string(secret.Data[redisPasswordKey])
	assert.NotEmpty(t, password, "redis auth secret must contain a password")
	assert.Greater(t, len(password), 15, "password should be reasonably long")

	// The Redis StatefulSet enforces requirepass and sources the password from
	// the Secret via REDIS_PASSWORD.
	sts := &appsv1.StatefulSet{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-redis", Namespace: "default"}, sts)
	require.NoError(t, err)
	container := sts.Spec.Template.Spec.Containers[0]
	assert.Contains(t, strings.Join(container.Command, " "), "--requirepass",
		"redis must be started with --requirepass")
	assert.NotContains(t, strings.Join(container.Command, " "), password,
		"the password must be injected via env, not baked into the command")

	var pwEnv *corev1.EnvVar
	for i := range container.Env {
		if container.Env[i].Name == "REDIS_PASSWORD" {
			pwEnv = &container.Env[i]
		}
	}
	require.NotNil(t, pwEnv, "REDIS_PASSWORD env must be set")
	require.NotNil(t, pwEnv.ValueFrom, "REDIS_PASSWORD must come from a secret")
	assert.Equal(t, "my-gamma-redis-auth", pwEnv.ValueFrom.SecretKeyRef.Name)
	assert.Equal(t, redisPasswordKey, pwEnv.ValueFrom.SecretKeyRef.Key)

	// Reconcile is idempotent: the password is reused, not rotated.
	_, err = r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)
	secret2 := &corev1.Secret{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-redis-auth", Namespace: "default"}, secret2))
	assert.Equal(t, password, string(secret2.Data[redisPasswordKey]), "password must be stable across reconciles")
}

func TestReconcile_ObjectStoreAuthGenerated(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.TTS.Enabled = true
	// No user SecretRef → operator must generate random creds (D1).

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	// D1: a generated auth Secret with non-empty random creds exists.
	secret := &corev1.Secret{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-object-store-auth", Namespace: "default"}, secret))
	accessKey := string(secret.Data[objectStoreAccessKey])
	secretKey := string(secret.Data[objectStoreSecretKey])
	assert.NotEmpty(t, accessKey)
	assert.NotEmpty(t, secretKey)
	assert.NotEqual(t, "gamma", accessKey, "must not use the baked-in default access key")
	assert.NotEqual(t, "gammalocal", secretKey, "must not use the baked-in default secret key")
}

func TestReconcile_ObjectStoreSecretChecksumRollsDeployments(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.TTS.Enabled = true

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	// C36: every deployment that consumes the object-store creds carries a
	// sha256-of-secret-data annotation on its pod template.
	serverDeploy := &appsv1.Deployment{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, serverDeploy))
	firstChecksum := serverDeploy.Spec.Template.Annotations[objectStoreSecretChecksumAnnotation]
	assert.NotEmpty(t, firstChecksum, "server pod template must carry the object-store secret checksum")

	storeDeploy := &appsv1.Deployment{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-object-store", Namespace: "default"}, storeDeploy))
	assert.Equal(t, firstChecksum, storeDeploy.Spec.Template.Annotations[objectStoreSecretChecksumAnnotation])

	// API/worker deployments are gated on object-store readiness; simulate it.
	storeDeploy.Status.ReadyReplicas = 1
	require.NoError(t, client.Status().Update(context.Background(), storeDeploy))
	_, err = r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	apiDeploy := &appsv1.Deployment{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-api", Namespace: "default"}, apiDeploy))
	assert.Equal(t, firstChecksum, apiDeploy.Spec.Template.Annotations[objectStoreSecretChecksumAnnotation])

	workerDeploy := &appsv1.Deployment{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-worker", Namespace: "default"}, workerDeploy))
	assert.Equal(t, firstChecksum, workerDeploy.Spec.Template.Annotations[objectStoreSecretChecksumAnnotation])

	// Rotate the Secret (delete + regenerate) and reconcile again: the
	// checksum must change so the Deployment rolls instead of keeping stale
	// in-memory creds.
	secret := &corev1.Secret{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-object-store-auth", Namespace: "default"}, secret))
	secret.Data[objectStoreSecretKey] = []byte("rotated-secret-key-value")
	require.NoError(t, client.Update(context.Background(), secret))

	_, err = r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	serverDeploy2 := &appsv1.Deployment{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, serverDeploy2))
	secondChecksum := serverDeploy2.Spec.Template.Annotations[objectStoreSecretChecksumAnnotation]
	assert.NotEmpty(t, secondChecksum)
	assert.NotEqual(t, firstChecksum, secondChecksum, "rotating the Secret must change the pod-template checksum")
}

func TestReconcile_InjectsMemoryBackendWhenRedisDisabled(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Redis.Enabled = boolPtr(false)

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	deploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, deploy)
	require.NoError(t, err)

	envMap := map[string]string{}
	for _, env := range deploy.Spec.Template.Spec.Containers[0].Env {
		envMap[env.Name] = env.Value
	}
	assert.Equal(t, "memory", envMap["STATE_BACKEND"])
	_, hasRedisURL := envMap["REDIS_URL"]
	assert.False(t, hasRedisURL, "REDIS_URL should not be set when Redis is disabled")
}

func TestReconcile_CreatesHPAWhenAutoscalingEnabled(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Autoscaling = &gammav1alpha1.AutoscalingSpec{
		Enabled:                        true,
		MinReplicas:                    2,
		MaxReplicas:                    10,
		TargetCPUUtilizationPercentage: 70,
	}

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	hpa := &autoscalingv2.HorizontalPodAutoscaler{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, hpa)
	require.NoError(t, err)

	assert.Equal(t, int32(1), *hpa.Spec.MinReplicas)
	assert.Equal(t, int32(1), hpa.Spec.MaxReplicas)
	assert.Equal(t, "my-gamma-server", hpa.Spec.ScaleTargetRef.Name)
}

func TestReconcile_DoesNotCreateHPAWhenAutoscalingDisabled(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	// Autoscaling is nil by default.

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	hpa := &autoscalingv2.HorizontalPodAutoscaler{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, hpa)
	assert.True(t, err != nil, "HPA should not exist when autoscaling is disabled")
}

func TestReconcile_DoesNotSetReplicasWhenAutoscalingEnabled(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Autoscaling = &gammav1alpha1.AutoscalingSpec{
		Enabled:     true,
		MinReplicas: 1,
		MaxReplicas: 5,
	}

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	deploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, deploy)
	require.NoError(t, err)

	// When autoscaling is enabled, replicas should NOT be set (let HPA manage).
	assert.Nil(t, deploy.Spec.Replicas, "Server deployment should not set replicas when HPA is active")
}

func TestReconcile_PreservesHPAReplicasOnUpdate(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Autoscaling = &gammav1alpha1.AutoscalingSpec{
		Enabled:     true,
		MinReplicas: 1,
		MaxReplicas: 5,
	}

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	// First reconcile creates the Deployment with replicas unset (HPA-managed).
	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	deploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, deploy)
	require.NoError(t, err)
	assert.Nil(t, deploy.Spec.Replicas)

	// Simulate the HPA scaling the Deployment up to 3 replicas.
	three := int32(3)
	deploy.Spec.Replicas = &three
	require.NoError(t, client.Update(context.Background(), deploy))

	// A subsequent reconcile must NOT reset the HPA-managed replica count.
	_, err = r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, deploy)
	require.NoError(t, err)
	require.NotNil(t, deploy.Spec.Replicas, "reconcile must preserve the HPA-managed replica count")
	assert.Equal(t, int32(3), *deploy.Spec.Replicas, "reconcile must not fight the HPA by resetting replicas")
}

func TestReconcile_CreatesIngressWhenEnabled(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Networking.Ingress = gammav1alpha1.IngressSpec{
		Enabled:   true,
		ClassName: "nginx",
		Host:      "gamma.example.com",
	}

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	ingress := &networkingv1.Ingress{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma", Namespace: "default"}, ingress)
	require.NoError(t, err)

	assert.Equal(t, "nginx", *ingress.Spec.IngressClassName)
	assert.Equal(t, "gamma.example.com", ingress.Spec.Rules[0].Host)
	require.Len(t, ingress.Spec.Rules[0].HTTP.Paths, 4)
	assert.Equal(t, "/api/audio-overlay", ingress.Spec.Rules[0].HTTP.Paths[0].Path)
	if assert.NotNil(t, ingress.Spec.Rules[0].HTTP.Paths[0].Backend.Service) {
		assert.Equal(t, "my-gamma-server", ingress.Spec.Rules[0].HTTP.Paths[0].Backend.Service.Name)
		assert.EqualValues(t, 2567, ingress.Spec.Rules[0].HTTP.Paths[0].Backend.Service.Port.Number)
	}
	assert.Equal(t, "/api/tts", ingress.Spec.Rules[0].HTTP.Paths[1].Path)
	assert.Equal(t, "/ws", ingress.Spec.Rules[0].HTTP.Paths[2].Path)
	assert.Equal(t, "/", ingress.Spec.Rules[0].HTTP.Paths[3].Path)

	// Verify sticky session annotations.
	assert.Equal(t, "cookie", ingress.Annotations["nginx.ingress.kubernetes.io/affinity"])
	assert.Equal(t, "3600", ingress.Annotations["nginx.ingress.kubernetes.io/proxy-read-timeout"])
	_, hasBadConnectionHeader := ingress.Annotations["nginx.ingress.kubernetes.io/connection-proxy-header"]
	assert.False(t, hasBadConnectionHeader)
}

func TestReconcile_DoesNotCreateIngressWhenDisabled(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	// Ingress is disabled by default.

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	ingress := &networkingv1.Ingress{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma", Namespace: "default"}, ingress)
	assert.True(t, err != nil, "Ingress should not exist when disabled")
}

func TestReconcile_HandlesDeletedInstance(t *testing.T) {
	s := newScheme()
	// Instance does NOT exist.
	client := fake.NewClientBuilder().WithScheme(s).Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	result, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "deleted-instance", Namespace: "default"},
	})
	require.NoError(t, err)
	assert.Equal(t, reconcile.Result{}, result)
}

func TestReconcile_SetsLabelsCorrectly(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	deploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, deploy)
	require.NoError(t, err)

	assert.Equal(t, "gamma", deploy.Labels["app.kubernetes.io/name"])
	assert.Equal(t, "my-gamma", deploy.Labels["app.kubernetes.io/instance"])
	assert.Equal(t, "server", deploy.Labels["app.kubernetes.io/component"])
	assert.Equal(t, "gamma-operator", deploy.Labels["app.kubernetes.io/managed-by"])
	assert.Equal(t, "my-gamma", deploy.Labels["gamma.io/instance"])
}

func TestReconcile_ServerDeploymentHasPreStopHook(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	deploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, deploy)
	require.NoError(t, err)

	container := deploy.Spec.Template.Spec.Containers[0]
	require.NotNil(t, container.Lifecycle)
	require.NotNil(t, container.Lifecycle.PreStop)
	// D20: the drain (65s) covers RECONNECT_GRACE_SECONDS (up to 60s) and the
	// termination grace period (90s) covers the drain plus shutdown.
	assert.Equal(t, []string{"sh", "-c", "sleep 65"}, container.Lifecycle.PreStop.Exec.Command)
	assert.Equal(t, int64(90), *deploy.Spec.Template.Spec.TerminationGracePeriodSeconds)
}

func TestReconcile_ServerDeploymentHasPodAntiAffinity(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	deploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, deploy)
	require.NoError(t, err)

	require.NotNil(t, deploy.Spec.Template.Spec.Affinity)
	require.NotNil(t, deploy.Spec.Template.Spec.Affinity.PodAntiAffinity)
	assert.Len(t, deploy.Spec.Template.Spec.Affinity.PodAntiAffinity.PreferredDuringSchedulingIgnoredDuringExecution, 1)
}

func TestReconcile_IngressWithTLS(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Networking.Ingress = gammav1alpha1.IngressSpec{
		Enabled:   true,
		ClassName: "nginx",
		Host:      "gamma.example.com",
		TLS: gammav1alpha1.IngressTLSSpec{
			Enabled:    true,
			SecretName: "gamma-tls",
		},
	}

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	ingress := &networkingv1.Ingress{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma", Namespace: "default"}, ingress)
	require.NoError(t, err)

	require.Len(t, ingress.Spec.TLS, 1)
	assert.Equal(t, "gamma-tls", ingress.Spec.TLS[0].SecretName)
	assert.Contains(t, ingress.Spec.TLS[0].Hosts, "gamma.example.com")
}

func TestHelpers_DefaultValues(t *testing.T) {
	// Test ServerSpec defaults.
	serverSpec := gammav1alpha1.ServerSpec{}
	assert.Equal(t, int32(1), serverSpec.ServerReplicas())
	assert.Equal(t, int32(2567), serverSpec.ServerPort())

	serverSpec.Replicas = int32Ptr(3)
	serverSpec.Port = 8080
	assert.Equal(t, int32(3), serverSpec.ServerReplicas())
	assert.Equal(t, int32(8080), serverSpec.ServerPort())

	// Test ClientSpec defaults.
	clientSpec := gammav1alpha1.ClientSpec{}
	assert.Equal(t, int32(1), clientSpec.ClientReplicas())

	clientSpec.Replicas = int32Ptr(5)
	assert.Equal(t, int32(5), clientSpec.ClientReplicas())

	// Test RedisSpec defaults.
	redisSpec := gammav1alpha1.RedisSpec{}
	assert.True(t, redisSpec.IsRedisEnabled())
	assert.Equal(t, "redis:7-alpine", redisSpec.RedisImage())

	redisSpec.Enabled = boolPtr(false)
	assert.False(t, redisSpec.IsRedisEnabled())

	redisSpec.Image = "redis:6"
	assert.Equal(t, "redis:6", redisSpec.RedisImage())

	// Test RedisStorageSpec defaults.
	storageSpec := gammav1alpha1.RedisStorageSpec{}
	assert.Equal(t, "1Gi", storageSpec.RedisStorageSize())

	storageSpec.Size = "5Gi"
	assert.Equal(t, "5Gi", storageSpec.RedisStorageSize())

	audioOverlayObjectStoreSpec := gammav1alpha1.AudioOverlayObjectStoreSpec{}
	assert.Equal(t, "gamma-audio-overlay-clips", audioOverlayObjectStoreSpec.BucketNameValue())
	assert.Equal(t, "audio-overlay-clips", audioOverlayObjectStoreSpec.PrefixValue())

	audioOverlayObjectStoreSpec.BucketName = "custom-bucket"
	audioOverlayObjectStoreSpec.Prefix = "/custom/prefix/"
	assert.Equal(t, "custom-bucket", audioOverlayObjectStoreSpec.BucketNameValue())
	assert.Equal(t, "custom/prefix", audioOverlayObjectStoreSpec.PrefixValue())
}

func TestBuildServerEnv_AudioOverlayObjectStoreEnabled(t *testing.T) {
	instance := newTestInstance("my-gamma", "test-ns")
	instance.Spec.AudioOverlay = gammav1alpha1.AudioOverlaySpec{
		ObjectStore: gammav1alpha1.AudioOverlayObjectStoreSpec{
			Enabled:    true,
			BucketName: "gamma-audio-overlay-clips",
			Prefix:     "round-clips",
		},
	}

	env := buildServerEnv(instance)

	envMap := map[string]string{}
	for _, e := range env {
		if e.Value != "" {
			envMap[e.Name] = e.Value
		}
	}

	assert.Equal(t, "my-gamma-tts-object-store.test-ns.svc.cluster.local:8333", envMap["AUDIO_OVERLAY_OBJECT_STORE_ENDPOINT"])
	assert.Equal(t, "false", envMap["AUDIO_OVERLAY_OBJECT_STORE_USE_SSL"])
	assert.Equal(t, "gamma-audio-overlay-clips", envMap["AUDIO_OVERLAY_OBJECT_STORE_BUCKET"])
	assert.Equal(t, "round-clips", envMap["AUDIO_OVERLAY_OBJECT_STORE_PREFIX"])
	_, hasTTSAPIURL := envMap["TTS_API_URL"]
	assert.False(t, hasTTSAPIURL)

	// D1: with no user SecretRef, access/secret keys are sourced from the
	// operator-generated auth Secret (never the baked-in "gamma"/"gammalocal").
	assertCredSecretRef(t, env, "AUDIO_OVERLAY_OBJECT_STORE_ACCESS_KEY", "my-gamma-tts-object-store-auth", objectStoreAccessKey)
	assertCredSecretRef(t, env, "AUDIO_OVERLAY_OBJECT_STORE_SECRET_KEY", "my-gamma-tts-object-store-auth", objectStoreSecretKey)
}

func TestBuildServerEnv_AudioOverlayObjectStoreSecretCredentials(t *testing.T) {
	instance := newTestInstance("my-gamma", "test-ns")
	instance.Spec.AudioOverlay = gammav1alpha1.AudioOverlaySpec{
		ObjectStore: gammav1alpha1.AudioOverlayObjectStoreSpec{Enabled: true},
	}
	instance.Spec.TTS.ObjectStore.Credentials.SecretRef = &corev1.LocalObjectReference{Name: "gamma-object-store-credentials"}

	env := buildServerEnv(instance)

	secretEnvs := map[string]*corev1.EnvVarSource{}
	for _, e := range env {
		if e.ValueFrom != nil {
			secretEnvs[e.Name] = e.ValueFrom
		}
	}

	require.Contains(t, secretEnvs, "AUDIO_OVERLAY_OBJECT_STORE_ACCESS_KEY")
	require.NotNil(t, secretEnvs["AUDIO_OVERLAY_OBJECT_STORE_ACCESS_KEY"].SecretKeyRef)
	assert.Equal(t, "gamma-object-store-credentials", secretEnvs["AUDIO_OVERLAY_OBJECT_STORE_ACCESS_KEY"].SecretKeyRef.Name)
	assert.Equal(t, "accessKey", secretEnvs["AUDIO_OVERLAY_OBJECT_STORE_ACCESS_KEY"].SecretKeyRef.Key)

	require.Contains(t, secretEnvs, "AUDIO_OVERLAY_OBJECT_STORE_SECRET_KEY")
	require.NotNil(t, secretEnvs["AUDIO_OVERLAY_OBJECT_STORE_SECRET_KEY"].SecretKeyRef)
	assert.Equal(t, "gamma-object-store-credentials", secretEnvs["AUDIO_OVERLAY_OBJECT_STORE_SECRET_KEY"].SecretKeyRef.Name)
	assert.Equal(t, "secretKey", secretEnvs["AUDIO_OVERLAY_OBJECT_STORE_SECRET_KEY"].SecretKeyRef.Key)
}

func TestBuildServerEnv_RedisEnabled(t *testing.T) {
	instance := newTestInstance("my-gamma", "test-ns")
	instance.Spec.Redis.Enabled = boolPtr(true)
	instance.Spec.Server.Env = []corev1.EnvVar{
		{Name: "LOG_LEVEL", Value: "debug"},
	}

	env := buildServerEnv(instance)

	envMap := map[string]string{}
	for _, e := range env {
		envMap[e.Name] = e.Value
	}
	assert.Equal(t, "redis", envMap["STATE_BACKEND"])
	// L8: REDIS_URL is sourced from the auth Secret (never inline in the spec).
	var redisURLRef *corev1.SecretKeySelector
	for _, e := range env {
		if e.Name == "REDIS_URL" && e.ValueFrom != nil {
			redisURLRef = e.ValueFrom.SecretKeyRef
		}
	}
	require.NotNil(t, redisURLRef)
	assert.Equal(t, "my-gamma-redis-auth", redisURLRef.Name)
	assert.Equal(t, redisURLKey, redisURLRef.Key)
	assert.Empty(t, envMap["REDIS_URL"])
	assert.Equal(t, "debug", envMap["LOG_LEVEL"])
}

func TestBuildServerEnv_RedisDisabled(t *testing.T) {
	instance := newTestInstance("my-gamma", "test-ns")
	instance.Spec.Redis.Enabled = boolPtr(false)

	env := buildServerEnv(instance)

	envMap := map[string]string{}
	for _, e := range env {
		envMap[e.Name] = e.Value
	}
	assert.Equal(t, "memory", envMap["STATE_BACKEND"])
	_, hasRedisURL := envMap["REDIS_URL"]
	assert.False(t, hasRedisURL)
}

func TestLabelsForComponent(t *testing.T) {
	instance := &gammav1alpha1.GammaInstance{
		ObjectMeta: metav1.ObjectMeta{Name: "test-gamma"},
	}

	labels := labelsForComponent(instance, "server")
	assert.Equal(t, "gamma", labels["app.kubernetes.io/name"])
	assert.Equal(t, "test-gamma", labels["app.kubernetes.io/instance"])
	assert.Equal(t, "server", labels["app.kubernetes.io/component"])
	assert.Equal(t, "gamma-operator", labels["app.kubernetes.io/managed-by"])
	assert.Equal(t, "test-gamma", labels["gamma.io/instance"])
}

func TestComputePhase(t *testing.T) {
	tests := []struct {
		name     string
		setup    func(*gammav1alpha1.GammaInstance)
		expected string
	}{
		{
			name: "all ready",
			setup: func(gi *gammav1alpha1.GammaInstance) {
				gi.Status.ServerReadyReplicas = 2
				gi.Status.ClientReadyReplicas = 2
				gi.Status.RedisReady = true
			},
			expected: "Running",
		},
		{
			name: "some replicas ready",
			setup: func(gi *gammav1alpha1.GammaInstance) {
				gi.Status.ServerReadyReplicas = 1
				gi.Status.ClientReadyReplicas = 0
			},
			expected: "Degraded",
		},
		{
			name: "no replicas ready",
			setup: func(gi *gammav1alpha1.GammaInstance) {
				gi.Status.ServerReadyReplicas = 0
				gi.Status.ClientReadyReplicas = 0
			},
			expected: "Deploying",
		},
		{
			name: "redis disabled and all else ready",
			setup: func(gi *gammav1alpha1.GammaInstance) {
				gi.Spec.Redis.Enabled = boolPtr(false)
				gi.Status.ServerReadyReplicas = 2
				gi.Status.ClientReadyReplicas = 2
				gi.Status.RedisReady = false
			},
			expected: "Running",
		},
		{
			name: "audio overlay object store enabled but not ready",
			setup: func(gi *gammav1alpha1.GammaInstance) {
				gi.Spec.AudioOverlay.ObjectStore.Enabled = true
				gi.Status.ServerReadyReplicas = 2
				gi.Status.ClientReadyReplicas = 2
				gi.Status.RedisReady = true
				gi.Status.TTSObjectStoreReady = false
			},
			expected: "Degraded",
		},
		{
			name: "audio overlay object store enabled and ready",
			setup: func(gi *gammav1alpha1.GammaInstance) {
				gi.Spec.AudioOverlay.ObjectStore.Enabled = true
				gi.Status.ServerReadyReplicas = 2
				gi.Status.ClientReadyReplicas = 2
				gi.Status.RedisReady = true
				gi.Status.TTSObjectStoreReady = true
			},
			expected: "Running",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			gi := newTestInstance("test", "default")
			tt.setup(gi)
			assert.Equal(t, tt.expected, computePhase(gi))
		})
	}
}

func TestReconcile_AppliesToCorrectNamespace(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "production")

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "production"},
	})
	require.NoError(t, err)

	// Verify resources are in the correct namespace.
	type namedObj struct {
		name string
		obj  crclient.Object
	}
	resources := []namedObj{
		{"my-gamma-server", &appsv1.Deployment{}},
		{"my-gamma-client", &appsv1.Deployment{}},
		{"my-gamma-server", &corev1.Service{}},
		{"my-gamma-client", &corev1.Service{}},
		{"my-gamma-redis", &appsv1.StatefulSet{}},
		{"my-gamma-redis", &corev1.Service{}},
		{"my-gamma-redis-config", &corev1.ConfigMap{}},
	}

	for _, res := range resources {
		t.Run(fmt.Sprintf("%T/%s", res.obj, res.name), func(t *testing.T) {
			err := client.Get(context.Background(), types.NamespacedName{
				Name: res.name, Namespace: "production",
			}, res.obj)
			assert.NoError(t, err, "resource %s should exist in production namespace", res.name)
		})
	}
}

func TestBuildServerEnv_SecretEnvVars(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Server.SecretEnvVars = []gammav1alpha1.SecretEnvVar{
		{
			Name:       "GIPHY_API_KEY",
			SecretName: "giphy-secret",
			SecretKey:  "api-key",
		},
		{
			Name:       "TENOR_API_KEY",
			SecretName: "tenor-secret",
			SecretKey:  "key",
		},
	}

	env := buildServerEnv(instance)

	// Find the secret-sourced env vars.
	secretEnvs := map[string]*corev1.EnvVarSource{}
	for _, e := range env {
		if e.ValueFrom != nil {
			secretEnvs[e.Name] = e.ValueFrom
		}
	}

	require.Contains(t, secretEnvs, "GIPHY_API_KEY")
	giphyRef := secretEnvs["GIPHY_API_KEY"].SecretKeyRef
	require.NotNil(t, giphyRef)
	assert.Equal(t, "giphy-secret", giphyRef.Name)
	assert.Equal(t, "api-key", giphyRef.Key)

	require.Contains(t, secretEnvs, "TENOR_API_KEY")
	tenorRef := secretEnvs["TENOR_API_KEY"].SecretKeyRef
	require.NotNil(t, tenorRef)
	assert.Equal(t, "tenor-secret", tenorRef.Name)
	assert.Equal(t, "key", tenorRef.Key)
}

func TestReconcile_InjectsSecretEnvVarsIntoServerDeployment(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Server.SecretEnvVars = []gammav1alpha1.SecretEnvVar{
		{
			Name:       "GIPHY_API_KEY",
			SecretName: "giphy-secret",
			SecretKey:  "api-key",
		},
	}

	cl := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: cl, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	deploy := &appsv1.Deployment{}
	err = cl.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, deploy)
	require.NoError(t, err)

	found := false
	for _, env := range deploy.Spec.Template.Spec.Containers[0].Env {
		if env.Name == "GIPHY_API_KEY" {
			found = true
			require.NotNil(t, env.ValueFrom)
			require.NotNil(t, env.ValueFrom.SecretKeyRef)
			assert.Equal(t, "giphy-secret", env.ValueFrom.SecretKeyRef.Name)
			assert.Equal(t, "api-key", env.ValueFrom.SecretKeyRef.Key)
		}
	}
	assert.True(t, found, "GIPHY_API_KEY secret env var should be injected into server deployment")
}

func TestReconcile_CreatesSharedObjectStoreForAudioOverlay(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.AudioOverlay = gammav1alpha1.AudioOverlaySpec{
		ObjectStore: gammav1alpha1.AudioOverlayObjectStoreSpec{Enabled: true},
	}

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	objectStoreDeploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-object-store", Namespace: "default"}, objectStoreDeploy)
	require.NoError(t, err)

	serverDeploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, serverDeploy)
	require.NoError(t, err)

	envMap := map[string]string{}
	for _, env := range serverDeploy.Spec.Template.Spec.Containers[0].Env {
		if env.Value != "" {
			envMap[env.Name] = env.Value
		}
	}

	assert.Equal(t, "my-gamma-tts-object-store.default.svc.cluster.local:8333", envMap["AUDIO_OVERLAY_OBJECT_STORE_ENDPOINT"])
	assert.Equal(t, "gamma-audio-overlay-clips", envMap["AUDIO_OVERLAY_OBJECT_STORE_BUCKET"])
	_, hasTTSAPIURL := envMap["TTS_API_URL"]
	assert.False(t, hasTTSAPIURL)
	assert.NotNil(t, objectStoreDeploy.Spec.Template.Spec.Containers[0].ReadinessProbe)
	assert.NotNil(t, objectStoreDeploy.Spec.Template.Spec.Containers[0].LivenessProbe)
}

func TestReconcile_DoesNotCreateSharedObjectStoreWhenUnused(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.TTS.Enabled = false
	instance.Spec.AudioOverlay.ObjectStore.Enabled = false

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	objectStoreDeploy := &appsv1.Deployment{}
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-object-store", Namespace: "default"}, objectStoreDeploy)
	assert.Error(t, err)
	assert.True(t, crclient.IgnoreNotFound(err) == nil)
}

func TestBuildServerEnv_OTELEnabled(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Observability = gammav1alpha1.ObservabilitySpec{
		Enabled:      boolPtr(true),
		OTLPEndpoint: "http://otel-collector.monitoring.svc:4318",
		ServiceName:  "my-gamma-server",
	}

	env := buildServerEnv(instance)

	envMap := map[string]string{}
	for _, e := range env {
		if e.Value != "" {
			envMap[e.Name] = e.Value
		}
	}

	assert.Equal(t, "true", envMap["OTEL_ENABLED"])
	assert.Equal(t, "http://otel-collector.monitoring.svc:4318", envMap["OTEL_EXPORTER_OTLP_ENDPOINT"])
	assert.Equal(t, "my-gamma-server", envMap["OTEL_SERVICE_NAME"])
}

func TestBuildServerEnv_OTELDisabled(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Observability = gammav1alpha1.ObservabilitySpec{
		Enabled: boolPtr(false),
	}

	env := buildServerEnv(instance)

	envMap := map[string]string{}
	for _, e := range env {
		envMap[e.Name] = e.Value
	}

	assert.Equal(t, "false", envMap["OTEL_ENABLED"])
	_, hasEndpoint := envMap["OTEL_EXPORTER_OTLP_ENDPOINT"]
	assert.False(t, hasEndpoint, "OTEL_EXPORTER_OTLP_ENDPOINT should not be set when OTEL is disabled")
}

func TestBuildServerEnv_OTELNotConfigured(t *testing.T) {
	// When observability is not configured, no OTEL_* env vars should be injected.
	instance := newTestInstance("my-gamma", "default")
	// instance.Spec.Observability is zero-value (Enabled == nil)

	env := buildServerEnv(instance)

	for _, e := range env {
		assert.False(t, e.Name == "OTEL_ENABLED" || e.Name == "OTEL_EXPORTER_OTLP_ENDPOINT" || e.Name == "OTEL_SERVICE_NAME",
			"OTEL env var %s should not be injected when observability is not configured", e.Name)
	}
}

func TestBuildServerEnv_OTELEnabledWithoutEndpoint(t *testing.T) {
	// Enabled=true but no endpoint/serviceName — only OTEL_ENABLED should be injected.
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Observability = gammav1alpha1.ObservabilitySpec{
		Enabled: boolPtr(true),
	}

	env := buildServerEnv(instance)

	envMap := map[string]string{}
	for _, e := range env {
		envMap[e.Name] = e.Value
	}

	assert.Equal(t, "true", envMap["OTEL_ENABLED"])
	_, hasEndpoint := envMap["OTEL_EXPORTER_OTLP_ENDPOINT"]
	assert.False(t, hasEndpoint, "OTEL_EXPORTER_OTLP_ENDPOINT should not be set when endpoint is not configured")
	_, hasServiceName := envMap["OTEL_SERVICE_NAME"]
	assert.False(t, hasServiceName, "OTEL_SERVICE_NAME should not be set when service name is not configured")
}

// --- D11: transient vs permanent error handling ---

func TestReconcile_PermanentReplicaErrorSetsFailedWithoutRequeue(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Server.Replicas = int32Ptr(3) // no colyseus-proxy annotation

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	result, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err, "permanent config errors must not be returned as retriable")
	assert.False(t, result.Requeue)
	assert.Zero(t, result.RequeueAfter)

	updated := &gammav1alpha1.GammaInstance{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma", Namespace: "default"}, updated))
	assert.Equal(t, "Failed", updated.Status.Phase)
	cond := meta.FindStatusCondition(updated.Status.Conditions, "ServerReplicasReady")
	require.NotNil(t, cond)
	assert.Equal(t, metav1.ConditionFalse, cond.Status)
	assert.Equal(t, "ReconcileFailed", cond.Reason)
}

func TestReconcile_TransientErrorRequeuesWithoutFailedPhase(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")

	base := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	// Fail every Deployment create to simulate an apiserver outage.
	client := interceptor.NewClient(base, interceptor.Funcs{
		Create: func(ctx context.Context, c crclient.WithWatch, obj crclient.Object, opts ...crclient.CreateOption) error {
			if _, ok := obj.(*appsv1.Deployment); ok {
				return fmt.Errorf("simulated apiserver outage")
			}
			return c.Create(ctx, obj, opts...)
		},
	})

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.Error(t, err, "transient errors must be returned so controller-runtime requeues with backoff")
	assert.Contains(t, err.Error(), "simulated apiserver outage")

	updated := &gammav1alpha1.GammaInstance{}
	require.NoError(t, base.Get(context.Background(), types.NamespacedName{Name: "my-gamma", Namespace: "default"}, updated))
	assert.NotEqual(t, "Failed", updated.Status.Phase, "transient errors must not hard-Fail the instance")
}

// --- D12: status update conflict retry ---

func TestReconcile_StatusUpdateRetriesOnConflict(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")

	base := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	conflictInjected := false
	client := interceptor.NewClient(base, interceptor.Funcs{
		SubResourceUpdate: func(ctx context.Context, c crclient.Client, subResourceName string, obj crclient.Object, opts ...crclient.SubResourceUpdateOption) error {
			if subResourceName == "status" && !conflictInjected {
				conflictInjected = true
				return apierrors.NewConflict(
					schema.GroupResource{Group: "gamma.io", Resource: "gammainstances"},
					obj.GetName(), fmt.Errorf("simulated conflict"))
			}
			return c.SubResource(subResourceName).Update(ctx, obj, opts...)
		},
	})

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err, "a single status conflict must be retried, not surfaced")
	assert.True(t, conflictInjected, "test must actually inject the conflict")

	updated := &gammav1alpha1.GammaInstance{}
	require.NoError(t, base.Get(context.Background(), types.NamespacedName{Name: "my-gamma", Namespace: "default"}, updated))
	assert.NotEmpty(t, updated.Status.Phase)
}

// --- D13: finalizer ---

func TestReconcile_AddsFinalizer(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	updated := &gammav1alpha1.GammaInstance{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma", Namespace: "default"}, updated))
	assert.Contains(t, updated.Finalizers, gammaInstanceFinalizer)
}

func TestReconcile_FinalizerDeletesRedisPVCsOnDeletion(t *testing.T) {
	s := newScheme()
	now := metav1.Now()
	instance := newTestInstance("my-gamma", "default")
	instance.Finalizers = []string{gammaInstanceFinalizer}
	instance.DeletionTimestamp = &now

	// PVCs as materialized by the Redis StatefulSet's VolumeClaimTemplates
	// (name "<template>-<statefulset>-<ordinal>"), plus an unrelated PVC that
	// must survive.
	redisPVC := &corev1.PersistentVolumeClaim{
		ObjectMeta: metav1.ObjectMeta{Name: "data-my-gamma-redis-0", Namespace: "default"},
	}
	unrelatedPVC := &corev1.PersistentVolumeClaim{
		ObjectMeta: metav1.ObjectMeta{Name: "some-other-data", Namespace: "default"},
	}

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance, redisPVC, unrelatedPVC).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	// Redis PVC is gone, unrelated PVC is untouched.
	err = client.Get(context.Background(), types.NamespacedName{Name: "data-my-gamma-redis-0", Namespace: "default"}, &corev1.PersistentVolumeClaim{})
	assert.True(t, apierrors.IsNotFound(err), "leftover redis PVC must be deleted by the finalizer")
	assert.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "some-other-data", Namespace: "default"}, &corev1.PersistentVolumeClaim{}))

	// Finalizer removed → the fake client deletes the instance itself.
	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma", Namespace: "default"}, &gammav1alpha1.GammaInstance{})
	assert.True(t, apierrors.IsNotFound(err), "instance should be deleted once the finalizer is removed")
}

// --- D15: consolidated replica cap ---

func TestCapServerReplicas(t *testing.T) {
	withoutProxy := newTestInstance("my-gamma", "default")
	assert.Equal(t, int32(1), capServerReplicas(withoutProxy, 1))
	assert.Equal(t, int32(1), capServerReplicas(withoutProxy, 5), "no proxy → hard cap at 1")

	withProxy := newTestInstance("my-gamma", "default")
	withProxy.Spec.Server.Annotations = map[string]string{"gamma.io/colyseus-proxy": "true"}
	assert.Equal(t, int32(1), capServerReplicas(withProxy, 1))
	assert.Equal(t, int32(5), capServerReplicas(withProxy, 5), "proxy → requested count honored")
}

// --- D3: TTS API bearer token ---

func TestReconcile_TTSAPIAuthGenerated(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.TTS.Enabled = true

	// Seed a ready object store Deployment so the reconcile passes the
	// readiness gate and creates the TTS API/worker deployments.
	objectStoreDeploy := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "my-gamma-tts-object-store", Namespace: "default"},
		Status:     appsv1.DeploymentStatus{ReadyReplicas: 1},
	}

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance, objectStoreDeploy).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	// D3: an auth Secret with a non-empty random token is provisioned.
	secret := &corev1.Secret{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-api-auth", Namespace: "default"}, secret))
	token := string(secret.Data[ttsAPITokenKey])
	assert.Len(t, token, 32, "token should be a 32-char random value")

	// The TTS API deployment enforces the token (sourced from the Secret).
	apiDeploy := &appsv1.Deployment{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-api", Namespace: "default"}, apiDeploy))
	assertCredSecretRef(t, apiDeploy.Spec.Template.Spec.Containers[0].Env, "TTS_API_TOKEN", "my-gamma-tts-api-auth", ttsAPITokenKey)

	// The Gamma server sends the same token to the TTS API.
	serverDeploy := &appsv1.Deployment{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, serverDeploy))
	assertCredSecretRef(t, serverDeploy.Spec.Template.Spec.Containers[0].Env, "TTS_API_TOKEN", "my-gamma-tts-api-auth", ttsAPITokenKey)

	// The worker never calls the API — it must not carry the token.
	workerDeploy := &appsv1.Deployment{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-worker", Namespace: "default"}, workerDeploy))
	for _, e := range workerDeploy.Spec.Template.Spec.Containers[0].Env {
		assert.NotEqual(t, "TTS_API_TOKEN", e.Name, "worker must not receive the API token")
	}

	// Reconcile is idempotent: the token is reused, not rotated.
	_, err = r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)
	secret2 := &corev1.Secret{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-api-auth", Namespace: "default"}, secret2))
	assert.Equal(t, token, string(secret2.Data[ttsAPITokenKey]), "token must be stable across reconciles")
}

func TestReconcile_TTSAPIAuthSecretRemovedWhenTTSDisabled(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	// TTS disabled, but a stale auth Secret exists from a previous spec.
	staleSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "my-gamma-tts-api-auth", Namespace: "default"},
		Data:       map[string][]byte{ttsAPITokenKey: []byte("stale")},
	}

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance, staleSecret).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	err = client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-tts-api-auth", Namespace: "default"}, &corev1.Secret{})
	assert.True(t, apierrors.IsNotFound(err), "stale TTS API auth secret must be cleaned up when TTS is disabled")

	// The server must not reference a token it cannot resolve.
	serverDeploy := &appsv1.Deployment{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, serverDeploy))
	for _, e := range serverDeploy.Spec.Template.Spec.Containers[0].Env {
		assert.NotEqual(t, "TTS_API_TOKEN", e.Name, "server must not receive the API token when TTS is disabled")
	}
}

// --- D18: PodDisruptionBudgets for single-replica stateful workloads ---

func TestReconcile_PodDisruptionBudgetsCreated(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.TTS.Enabled = true

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	for _, tc := range []struct{ name, component string }{
		{"my-gamma-redis", "redis"},
		{"my-gamma-tts-object-store", "tts-object-store"},
	} {
		pdb := &policyv1.PodDisruptionBudget{}
		require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: tc.name, Namespace: "default"}, pdb), "PDB %s", tc.name)
		require.NotNil(t, pdb.Spec.MaxUnavailable, "PDB %s must set maxUnavailable", tc.name)
		assert.Equal(t, 0, pdb.Spec.MaxUnavailable.IntValue(), "PDB %s must block voluntary eviction of the only replica", tc.name)
		assert.Equal(t, selectorLabelsForComponent(instance, tc.component), pdb.Spec.Selector.MatchLabels, "PDB %s selector", tc.name)
	}
}

// --- D9: Guaranteed-QoS default resources ---

func TestReconcile_DefaultResourcesGuaranteed(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	assertGuaranteed := func(name string, res corev1.ResourceRequirements, cpu, memory string) {
		t.Helper()
		assert.Equal(t, cpu, res.Requests.Cpu().String(), "%s cpu request", name)
		assert.Equal(t, memory, res.Requests.Memory().String(), "%s memory request", name)
		assert.Equal(t, res.Requests.Cpu().String(), res.Limits.Cpu().String(), "%s cpu request must equal limit (Guaranteed QoS)", name)
		assert.Equal(t, res.Requests.Memory().String(), res.Limits.Memory().String(), "%s memory request must equal limit (Guaranteed QoS)", name)
	}

	serverDeploy := &appsv1.Deployment{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, serverDeploy))
	assertGuaranteed("server", serverDeploy.Spec.Template.Spec.Containers[0].Resources, "250m", "512Mi")

	clientDeploy := &appsv1.Deployment{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-client", Namespace: "default"}, clientDeploy))
	assertGuaranteed("client", clientDeploy.Spec.Template.Spec.Containers[0].Resources, "50m", "64Mi")

	redisSts := &appsv1.StatefulSet{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-redis", Namespace: "default"}, redisSts))
	assertGuaranteed("redis", redisSts.Spec.Template.Spec.Containers[0].Resources, "100m", "256Mi")
}

func TestReconcile_SpecResourcesOverrideDefaults(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Server.Resources = corev1.ResourceRequirements{
		Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("500m")},
	}

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	serverDeploy := &appsv1.Deployment{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, serverDeploy))
	res := serverDeploy.Spec.Template.Spec.Containers[0].Resources
	assert.Equal(t, "500m", res.Requests.Cpu().String(), "explicit spec resources must pass through untouched")
	assert.Empty(t, res.Limits, "explicit spec resources must pass through untouched")
}

// --- D19: ALLOWED_ORIGINS from spec.server.allowedOrigins ---

func TestReconcile_AllowedOriginsEnv(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Server.AllowedOrigins = []string{"https://gamma.example.com", "https://party.example.com"}

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	serverDeploy := &appsv1.Deployment{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, serverDeploy))
	envMap := map[string]string{}
	for _, e := range serverDeploy.Spec.Template.Spec.Containers[0].Env {
		envMap[e.Name] = e.Value
	}
	assert.Equal(t, "https://gamma.example.com,https://party.example.com", envMap["ALLOWED_ORIGINS"])
}

func TestReconcile_NoAllowedOriginsEnvByDefault(t *testing.T) {
	s := newScheme()
	instance := newTestInstance("my-gamma", "default")

	client := fake.NewClientBuilder().WithScheme(s).
		WithObjects(instance).
		WithStatusSubresource(instance).
		Build()

	r := &GammaInstanceReconciler{Client: client, Scheme: s}

	_, err := r.Reconcile(context.Background(), reconcile.Request{
		NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
	})
	require.NoError(t, err)

	serverDeploy := &appsv1.Deployment{}
	require.NoError(t, client.Get(context.Background(), types.NamespacedName{Name: "my-gamma-server", Namespace: "default"}, serverDeploy))
	for _, e := range serverDeploy.Spec.Template.Spec.Containers[0].Env {
		assert.NotEqual(t, "ALLOWED_ORIGINS", e.Name, "ALLOWED_ORIGINS must stay unset so the server fails closed to same-origin (D19)")
	}
}

// --- D20 covered by TestReconcile_ServerDeploymentHasPreStopHook (sleep 65 / grace 90) ---
