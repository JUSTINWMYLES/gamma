package controller

// News Broadcast speech (the game server calls the cloud speech API itself;
// the operator only injects env) and the shared object store (in-cluster
// SeaweedFS or an external bucket service such as Cloudflare R2).

import (
	"context"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/types"
	crclient "sigs.k8s.io/controller-runtime/pkg/client"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// azureTTSSpec is a valid Azure engine config with the default key name.
func azureTTSSpec() gammav1alpha1.TTSSpec {
	return gammav1alpha1.TTSSpec{
		Engine:    gammav1alpha1.TTSEngineAzure,
		Azure:     gammav1alpha1.TTSAzureSpec{Region: "eastus"},
		SecretRef: &gammav1alpha1.TTSSecretRef{Name: "gamma-tts"},
	}
}

// serverContainerEnv returns the env of the reconciled server Deployment.
func serverContainerEnv(t *testing.T, c crclient.Client) []corev1.EnvVar {
	t.Helper()
	deploy := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-server", deploy)
	return deploy.Spec.Template.Spec.Containers[0].Env
}

// plainEnv maps env names to their literal values (secret-sourced vars map to
// "" so a leaked plaintext value would show up).
func plainEnv(env []corev1.EnvVar) map[string]string {
	out := make(map[string]string, len(env))
	for _, e := range env {
		out[e.Name] = e.Value
	}
	return out
}

func assertNoEnvWithPrefix(t *testing.T, env []corev1.EnvVar, prefixes ...string) {
	t.Helper()
	for _, e := range env {
		for _, p := range prefixes {
			assert.False(t, strings.HasPrefix(e.Name, p), "unexpected env %s", e.Name)
		}
	}
}

func TestReconcile_TTSAzureInjectsEnvFromSecret(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.TTS = azureTTSSpec()
	instance.Spec.TTS.Azure.Endpoint = "https://gamma-speech.cognitiveservices.azure.com"
	instance.Spec.TTS.DailyCharLimit = 20000
	instance.Spec.TTS.RequestsPerMinute = 18
	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")

	env := serverContainerEnv(t, c)
	values := plainEnv(env)
	assert.Equal(t, "azure", values["TTS_ENGINE"])
	assert.Equal(t, "eastus", values["AZURE_SPEECH_REGION"])
	assert.Equal(t, "https://gamma-speech.cognitiveservices.azure.com", values["AZURE_SPEECH_ENDPOINT"])
	assert.Equal(t, "20000", values["TTS_DAILY_CHAR_LIMIT"])
	assert.Equal(t, "18", values["TTS_REQUESTS_PER_MINUTE"])

	// The key comes from the user's Secret (default key name), never inline.
	assertCredSecretRef(t, env, "AZURE_SPEECH_KEY", "gamma-tts", "AZURE_SPEECH_KEY")
	assert.Empty(t, values["AZURE_SPEECH_KEY"], "the key must not be a plain value")
	assertNoEnvWithPrefix(t, env, "GOOGLE_TTS_", "TTS_OBJECT_STORE_", "TTS_API_")

	// Nothing is deployed for TTS: no API, no worker, no object store.
	deployments := &appsv1.DeploymentList{}
	require.NoError(t, c.List(context.Background(), deployments, crclient.InNamespace("default")))
	var names []string
	for _, d := range deployments.Items {
		names = append(names, d.Name)
	}
	assert.ElementsMatch(t, []string{"my-gamma-server", "my-gamma-client"}, names)
}

func TestBuildServerEnv_TTSGoogleCustomKey(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.TTS = gammav1alpha1.TTSSpec{
		Engine:    gammav1alpha1.TTSEngineGoogle,
		SecretRef: &gammav1alpha1.TTSSecretRef{Name: "speech-keys", GoogleKey: "google-api-key"},
	}

	env := buildServerEnv(instance)
	values := plainEnv(env)
	assert.Equal(t, "google", values["TTS_ENGINE"])
	assertCredSecretRef(t, env, "GOOGLE_TTS_API_KEY", "speech-keys", "google-api-key")
	assert.Empty(t, values["GOOGLE_TTS_API_KEY"])
	assertNoEnvWithPrefix(t, env, "AZURE_SPEECH_", "TTS_DAILY_CHAR_LIMIT", "TTS_REQUESTS_PER_MINUTE", "TTS_OBJECT_STORE_")
}

func TestReconcile_TTSEngineNoneInjectsNoTTSEnv(t *testing.T) {
	for _, engine := range []string{"", gammav1alpha1.TTSEngineNone} {
		t.Run("engine="+engine, func(t *testing.T) {
			instance := newTestInstance("my-gamma", "default")
			// Everything else configured: none of it may leak into the pod.
			instance.Spec.TTS = azureTTSSpec()
			instance.Spec.TTS.Engine = engine
			instance.Spec.TTS.DailyCharLimit = 1000
			instance.Spec.TTS.RequestsPerMinute = 18
			instance.Spec.TTS.ObjectStore.Enabled = true
			r, c := newFakeReconciler(instance)
			reconcileOnce(t, r, "my-gamma")

			assertNoEnvWithPrefix(t, serverContainerEnv(t, c), "TTS_", "AZURE_SPEECH_", "GOOGLE_TTS_")
			err := c.Get(context.Background(), types.NamespacedName{Name: "my-gamma-object-store", Namespace: "default"}, &appsv1.Deployment{})
			assert.True(t, apierrors.IsNotFound(err), "no object store without an engine")
		})
	}
}

// TTS no longer needs Redis (the old job queue lived there); Redis stays a
// separate choice, needed for more than one server pod.
func TestReconcile_TTSWorksWithoutRedis(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Redis.Enabled = boolPtr(false)
	instance.Spec.TTS = azureTTSSpec()
	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")

	updated := &gammav1alpha1.GammaInstance{}
	getObj(t, c, "my-gamma", updated)
	assert.NotEqual(t, "Failed", updated.Status.Phase)
	values := plainEnv(serverContainerEnv(t, c))
	assert.Equal(t, "azure", values["TTS_ENGINE"])
	assert.Equal(t, "memory", values["STATE_BACKEND"])
}

func TestReconcile_TTSClipStoreUsesInClusterObjectStore(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.TTS = azureTTSSpec()
	instance.Spec.TTS.ObjectStore = gammav1alpha1.TTSObjectStoreSpec{Enabled: true, Prefix: "/news/"}
	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")

	// TTS clip storage alone is enough to deploy SeaweedFS.
	getObj(t, c, "my-gamma-object-store", &appsv1.Deployment{})

	env := serverContainerEnv(t, c)
	values := plainEnv(env)
	assert.Equal(t, "my-gamma-object-store.default.svc.cluster.local:8333", values["TTS_OBJECT_STORE_ENDPOINT"])
	assert.Equal(t, "false", values["TTS_OBJECT_STORE_USE_SSL"])
	assert.Equal(t, "gamma-tts-clips", values["TTS_OBJECT_STORE_BUCKET"])
	assert.Equal(t, "news", values["TTS_OBJECT_STORE_PREFIX"])
	assertCredSecretRef(t, env, "TTS_OBJECT_STORE_ACCESS_KEY", "my-gamma-object-store-auth", objectStoreAccessKey)
	assertCredSecretRef(t, env, "TTS_OBJECT_STORE_SECRET_KEY", "my-gamma-object-store-auth", objectStoreSecretKey)
	assertNoEnvWithPrefix(t, env, "TTS_OBJECT_STORE_REGION", "AUDIO_OVERLAY_OBJECT_STORE_")

	updated := &gammav1alpha1.GammaInstance{}
	getObj(t, c, "my-gamma", updated)
	assert.Equal(t, "my-gamma-object-store.default.svc.cluster.local:8333", updated.Status.ObjectStoreEndpoint)
	assert.NotNil(t, meta.FindStatusCondition(updated.Status.Conditions, "ObjectStoreReady"))
}

// An external object store (Cloudflare R2 here) replaces SeaweedFS: switching
// to it removes the in-cluster store, and both clients point at the bucket
// service with the credentials from the user's Secret.
func TestReconcile_ExternalObjectStoreReplacesSeaweedFS(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.AudioOverlay.ObjectStore.Enabled = true
	instance.Spec.TTS = azureTTSSpec()
	instance.Spec.TTS.ObjectStore.Enabled = true
	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")
	getObj(t, c, "my-gamma-object-store", &appsv1.Deployment{})

	fresh := &gammav1alpha1.GammaInstance{}
	getObj(t, c, "my-gamma", fresh)
	fresh.Spec.ObjectStore.External = &gammav1alpha1.ExternalObjectStoreSpec{
		Endpoint:  "0123abcd.r2.cloudflarestorage.com",
		Region:    "auto",
		SecretRef: corev1.LocalObjectReference{Name: "r2-credentials"},
	}
	require.NoError(t, c.Update(context.Background(), fresh))
	reconcileOnce(t, r, "my-gamma")

	for _, item := range []struct {
		name string
		obj  crclient.Object
	}{
		{"my-gamma-object-store", &appsv1.Deployment{}},
		{"my-gamma-object-store", &corev1.Service{}},
		{"my-gamma-object-store", &networkingv1.NetworkPolicy{}},
		{"my-gamma-object-store", &policyv1.PodDisruptionBudget{}},
		{"my-gamma-object-store-data", &corev1.PersistentVolumeClaim{}},
		{"my-gamma-object-store-auth", &corev1.Secret{}},
	} {
		err := c.Get(context.Background(), types.NamespacedName{Name: item.name, Namespace: "default"}, item.obj)
		assert.True(t, apierrors.IsNotFound(err), "%T %s must be removed for an external store, got %v", item.obj, item.name, err)
	}

	env := serverContainerEnv(t, c)
	values := plainEnv(env)
	for _, prefix := range []string{"AUDIO_OVERLAY_OBJECT_STORE_", "TTS_OBJECT_STORE_"} {
		assert.Equal(t, "0123abcd.r2.cloudflarestorage.com", values[prefix+"ENDPOINT"], prefix)
		assert.Equal(t, "true", values[prefix+"USE_SSL"], prefix)
		assert.Equal(t, "auto", values[prefix+"REGION"], prefix)
		assertCredSecretRef(t, env, prefix+"ACCESS_KEY", "r2-credentials", objectStoreAccessKey)
		assertCredSecretRef(t, env, prefix+"SECRET_KEY", "r2-credentials", objectStoreSecretKey)
	}
	assert.Equal(t, "gamma-audio-overlay-clips", values["AUDIO_OVERLAY_OBJECT_STORE_BUCKET"])
	assert.Equal(t, "gamma-tts-clips", values["TTS_OBJECT_STORE_BUCKET"])

	// The server consumes no operator-generated object-store Secret any more,
	// so its credential checksum is Redis's alone.
	server := &appsv1.Deployment{}
	redis := &appsv1.StatefulSet{}
	getObj(t, c, "my-gamma-server", server)
	getObj(t, c, "my-gamma-redis", redis)
	assert.Equal(t, redis.Spec.Template.Annotations[authChecksumAnnotation], server.Spec.Template.Annotations[authChecksumAnnotation])

	updated := &gammav1alpha1.GammaInstance{}
	getObj(t, c, "my-gamma", updated)
	assert.Equal(t, "0123abcd.r2.cloudflarestorage.com", updated.Status.ObjectStoreEndpoint)
	assert.False(t, updated.Status.ObjectStoreReady)
	assert.Nil(t, meta.FindStatusCondition(updated.Status.Conditions, "ObjectStoreReady"))
}

func TestBuildServerEnv_ExternalObjectStorePlainHTTP(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.AudioOverlay.ObjectStore.Enabled = true
	instance.Spec.ObjectStore.External = &gammav1alpha1.ExternalObjectStoreSpec{
		Endpoint:  "minio.storage.svc:9000",
		UseSSL:    boolPtr(false),
		SecretRef: corev1.LocalObjectReference{Name: "minio-credentials"},
	}

	env := buildServerEnv(instance)
	values := plainEnv(env)
	assert.Equal(t, "minio.storage.svc:9000", values["AUDIO_OVERLAY_OBJECT_STORE_ENDPOINT"])
	assert.Equal(t, "false", values["AUDIO_OVERLAY_OBJECT_STORE_USE_SSL"])
	assertNoEnvWithPrefix(t, env, "AUDIO_OVERLAY_OBJECT_STORE_REGION", "TTS_")
}
