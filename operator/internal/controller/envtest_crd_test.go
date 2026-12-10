//go:build envtest

/*
 * M9: envtest suite. The regular `go test ./...` uses only the fake client,
 * which never exercises apiserver admission — the class of bug behind D39
 * (immutable fields, CEL validations) silently slipped through. This suite
 * boots a real kube-apiserver + etcd (via setup-envtest / KUBEBUILDER_ASSETS),
 * installs the CRD, and asserts the CEL validations actually reject bad specs.
 *
 * Run with:  make test-envtest   (from operator/)
 * or:        KUBEBUILDER_ASSETS="$(setup-envtest use -p path)" go test -tags envtest ./internal/controller/ -run TestEnvtest
 */
package controller

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/envtest"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

func validEnvtestInstance(name, ns string) *gammav1alpha1.GammaInstance {
	replicas := int32(1)
	return &gammav1alpha1.GammaInstance{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns},
		Spec: gammav1alpha1.GammaInstanceSpec{
			Server: gammav1alpha1.ServerSpec{
				Image:    "ghcr.io/gamma/gamma-server:latest",
				Replicas: &replicas,
			},
			Client: gammav1alpha1.ClientSpec{
				Image: "ghcr.io/gamma/gamma-client:latest",
			},
			Redis: gammav1alpha1.RedisSpec{Enabled: boolPtr(true)},
		},
	}
}

func startEnvtest(t *testing.T) (client.Client, *envtest.Environment) {
	t.Helper()
	env := &envtest.Environment{
		CRDDirectoryPaths:     []string{filepath.Join("..", "..", "..", "k8s", "crds")},
		ErrorIfCRDPathMissing: true,
	}
	cfg, err := env.Start()
	require.NoError(t, err, "envtest.Start failed — is KUBEBUILDER_ASSETS set? Run `make test-envtest` or `setup-envtest use` first")

	scheme := runtime.NewScheme()
	_ = corev1.AddToScheme(scheme)
	_ = gammav1alpha1.AddToScheme(scheme)

	cli, err := client.New(cfg, client.Options{Scheme: scheme})
	require.NoError(t, err)

	t.Cleanup(func() { _ = env.Stop() })
	return cli, env
}

func TestEnvtest_CRDAdmissionValidations(t *testing.T) {
	cli, _ := startEnvtest(t)
	ctx := context.Background()
	ns := "envtest-ns"

	// envtest starts with an empty cluster — create the namespace first.
	require.NoError(t, cli.Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: ns}}))

	// 1. A valid instance is accepted.
	valid := validEnvtestInstance("valid", ns)
	require.NoError(t, cli.Create(ctx, valid))

	// 2. HPA max < min is rejected by CEL (M11).
	badHPA := validEnvtestInstance("bad-hpa", ns)
	badHPA.Spec.Autoscaling = &gammav1alpha1.AutoscalingSpec{
		Enabled:     true,
		MinReplicas: 5,
		MaxReplicas: 2,
	}
	err := cli.Create(ctx, badHPA)
	require.True(t, apierrors.IsInvalid(err) || apierrors.IsForbidden(err),
		"HPA max<min should be rejected at admission, got: %v", err)

	// 3. server.replicas > 1 with neither per-pod routing (no public server
	// URL) nor the colyseus-proxy annotation is rejected.
	multiNoProxy := validEnvtestInstance("multi-noproxy", ns)
	replicas := int32(3)
	multiNoProxy.Spec.Server.Replicas = &replicas
	err = cli.Create(ctx, multiNoProxy)
	require.True(t, apierrors.IsInvalid(err) || apierrors.IsForbidden(err),
		"replicas>1 without proxy annotation or public URL should be rejected, got: %v", err)

	// 4. server.replicas > 1 WITH the proxy annotation is accepted.
	multiProxy := validEnvtestInstance("multi-proxy", ns)
	multiProxy.Spec.Server.Replicas = &replicas
	multiProxy.Spec.Server.Annotations = map[string]string{"gamma.io/colyseus-proxy": "true"}
	require.NoError(t, cli.Create(ctx, multiProxy))

	// 5. Per-pod routing: Redis (the default) plus an Ingress host is accepted…
	perPodIngress := validEnvtestInstance("multi-ingress", ns)
	perPodIngress.Spec.Server.Replicas = &replicas
	perPodIngress.Spec.Redis = gammav1alpha1.RedisSpec{}
	perPodIngress.Spec.Networking.Ingress = gammav1alpha1.IngressSpec{Enabled: true, Host: "gamma.example.com"}
	require.NoError(t, cli.Create(ctx, perPodIngress))

	// …and so is Redis plus an explicit client.serverUrl.
	perPodURL := validEnvtestInstance("multi-url", ns)
	perPodURL.Spec.Server.Replicas = &replicas
	perPodURL.Spec.Client.ServerURL = "wss://gamma.example.com/ws"
	require.NoError(t, cli.Create(ctx, perPodURL))

	// 6. …but not without Redis: other pods could not find the room.
	perPodNoRedis := validEnvtestInstance("multi-noredis", ns)
	perPodNoRedis.Spec.Server.Replicas = &replicas
	perPodNoRedis.Spec.Client.ServerURL = "wss://gamma.example.com/ws"
	perPodNoRedis.Spec.Redis.Enabled = boolPtr(false)
	err = cli.Create(ctx, perPodNoRedis)
	require.True(t, apierrors.IsInvalid(err) || apierrors.IsForbidden(err),
		"replicas>1 without Redis should be rejected, got: %v", err)

	// 7. An Ingress that is disabled does not count as a public URL.
	disabledIngress := validEnvtestInstance("multi-ingress-off", ns)
	disabledIngress.Spec.Server.Replicas = &replicas
	disabledIngress.Spec.Networking.Ingress = gammav1alpha1.IngressSpec{Enabled: false, Host: "gamma.example.com"}
	err = cli.Create(ctx, disabledIngress)
	require.True(t, apierrors.IsInvalid(err) || apierrors.IsForbidden(err),
		"a disabled Ingress gives no public URL, got: %v", err)
}
