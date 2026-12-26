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
	"fmt"
	"path/filepath"
	"strings"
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

	// 8. TTS: a valid Azure engine is accepted, and the defaults are applied
	// (secret key names; an omitted engine is "none").
	azure := validEnvtestInstance("tts-azure", ns)
	azure.Spec.TTS = gammav1alpha1.TTSSpec{
		Engine:    "azure",
		Azure:     gammav1alpha1.TTSAzureSpec{Region: "eastus"},
		SecretRef: &gammav1alpha1.TTSSecretRef{Name: "gamma-tts"},
	}
	require.NoError(t, cli.Create(ctx, azure))
	require.Equal(t, "AZURE_SPEECH_KEY", azure.Spec.TTS.SecretRef.AzureKey, "default key name")
	require.Equal(t, "GOOGLE_TTS_API_KEY", azure.Spec.TTS.SecretRef.GoogleKey, "default key name")
	require.Equal(t, "none", valid.Spec.TTS.Engine, "engine defaults to none")

	rejected := func(name string, mutate func(*gammav1alpha1.GammaInstance)) {
		t.Helper()
		gi := validEnvtestInstance(name, ns)
		mutate(gi)
		err := cli.Create(ctx, gi)
		require.True(t, apierrors.IsInvalid(err) || apierrors.IsForbidden(err), "%s should be rejected, got: %v", name, err)
	}
	// …an engine needs the key Secret…
	rejected("tts-no-secret", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.TTS = gammav1alpha1.TTSSpec{Engine: "google"}
	})
	// …Azure needs its region…
	rejected("tts-no-region", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.TTS = gammav1alpha1.TTSSpec{Engine: "azure", SecretRef: &gammav1alpha1.TTSSecretRef{Name: "gamma-tts"}}
	})
	// …unknown engines are refused…
	rejected("tts-bad-engine", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.TTS = gammav1alpha1.TTSSpec{Engine: "polly", SecretRef: &gammav1alpha1.TTSSecretRef{Name: "gamma-tts"}}
	})
	// …and so is a negative rate limit.
	rejected("tts-negative-rpm", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.TTS = gammav1alpha1.TTSSpec{RequestsPerMinute: -1}
	})

	// 9. External object store: accepted with an endpoint and a Secret
	// (useSSL defaults to true)…
	external := validEnvtestInstance("store-external", ns)
	external.Spec.ObjectStore.External = &gammav1alpha1.ExternalObjectStoreSpec{
		Endpoint:  "0123abcd.r2.cloudflarestorage.com",
		Region:    "auto",
		SecretRef: corev1.LocalObjectReference{Name: "r2-credentials"},
	}
	require.NoError(t, cli.Create(ctx, external))
	require.NotNil(t, external.Spec.ObjectStore.External.UseSSL)
	require.True(t, *external.Spec.ObjectStore.External.UseSSL, "useSSL defaults to true")

	// …but not without the Secret, nor with a scheme in the endpoint.
	rejected("store-no-secret", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.ObjectStore.External = &gammav1alpha1.ExternalObjectStoreSpec{Endpoint: "0123abcd.r2.cloudflarestorage.com"}
	})
	rejected("store-url-endpoint", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.ObjectStore.External = &gammav1alpha1.ExternalObjectStoreSpec{
			Endpoint:  "https://0123abcd.r2.cloudflarestorage.com",
			SecretRef: corev1.LocalObjectReference{Name: "r2-credentials"},
		}
	})

	accepted := func(name string, mutate func(*gammav1alpha1.GammaInstance)) *gammav1alpha1.GammaInstance {
		t.Helper()
		gi := validEnvtestInstance(name, ns)
		mutate(gi)
		require.NoError(t, cli.Create(ctx, gi), name)
		return gi
	}
	tunnel := func() *gammav1alpha1.TunnelSpec {
		return &gammav1alpha1.TunnelSpec{
			TunnelID:             "6ff42ae2-765d-4adf-8112-31c55c1551ef",
			CredentialsSecretRef: gammav1alpha1.TunnelCredentialsSecretRef{Name: "gamma-tunnel"},
		}
	}
	gateway := func() *gammav1alpha1.GatewaySpec {
		return &gammav1alpha1.GatewaySpec{ParentRef: gammav1alpha1.GatewayParentRef{Name: "public", Namespace: "gateway-system"}}
	}

	// 10. Networking modes. A host plus a tunnel is the default tunnel mode;
	// the tunnel's defaults are applied.
	tunnelGI := accepted("net-tunnel", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Server.Replicas = &replicas // per-pod routing on the tunnel host
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Host: "gamma.example.com", Tunnel: tunnel()}
	})
	require.Equal(t, int32(2), *tunnelGI.Spec.Networking.Tunnel.Replicas, "two cloudflared replicas by default")
	require.Equal(t, gammav1alpha1.DefaultCloudflaredImage, tunnelGI.Spec.Networking.Tunnel.Image)
	require.Equal(t, "credentials.json", tunnelGI.Spec.Networking.Tunnel.CredentialsSecretRef.Key)
	require.Empty(t, tunnelGI.Spec.Networking.Mode, "the mode is derived, not defaulted")

	gatewayGI := accepted("net-gateway", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Server.Replicas = &replicas
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Mode: "gateway", Host: "gamma.example.com", Gateway: gateway()}
	})
	require.True(t, *gatewayGI.Spec.Networking.Gateway.TLS, "gateway.tls defaults to true")

	accepted("net-ingress-explicit", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Server.Replicas = &replicas // networking.host serves the ingress mode too
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Mode: "ingress", Host: "gamma.example.com"}
	})
	accepted("net-none", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Mode: "none"}
	})

	rejected("net-host-no-tunnel", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Host: "gamma.example.com"}
	})
	rejected("net-tunnel-no-host", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Mode: "tunnel", Tunnel: tunnel()}
	})
	rejected("net-tunnel-bad-id", func(gi *gammav1alpha1.GammaInstance) {
		bad := tunnel()
		bad.TunnelID = "my-tunnel"
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Host: "gamma.example.com", Tunnel: bad}
	})
	rejected("net-tunnel-no-secret", func(gi *gammav1alpha1.GammaInstance) {
		bad := tunnel()
		bad.CredentialsSecretRef.Name = ""
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Host: "gamma.example.com", Tunnel: bad}
	})
	rejected("net-tunnel-zero-replicas", func(gi *gammav1alpha1.GammaInstance) {
		bad := tunnel()
		bad.Replicas = new(int32)
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Host: "gamma.example.com", Tunnel: bad}
	})
	rejected("net-gateway-no-parent", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Mode: "gateway", Host: "gamma.example.com"}
	})
	rejected("net-gateway-no-host", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Mode: "gateway", Gateway: gateway()}
	})
	rejected("net-gateway-empty-parent", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Mode: "gateway", Host: "gamma.example.com",
			Gateway: &gammav1alpha1.GatewaySpec{}}
	})
	rejected("net-bad-mode", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Mode: "loadbalancer"}
	})
	rejected("net-ingress-flag-in-tunnel", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Mode: "tunnel", Host: "gamma.example.com", Tunnel: tunnel(),
			Ingress: gammav1alpha1.IngressSpec{Enabled: true}}
	})
	rejected("net-host-with-scheme", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Host: "https://gamma.example.com", Tunnel: tunnel()}
	})
	rejected("net-host-upper-case", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Host: "Gamma.Example.com", Tunnel: tunnel()}
	})
	// Mode none routes nothing, so its host is no public URL for per-pod routing.
	rejected("net-none-multi", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Server.Replicas = &replicas
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Mode: "none", Host: "gamma.example.com"}
	})

	// 11. Server settings passed through as env.
	accepted("settings", func(gi *gammav1alpha1.GammaInstance) {
		zero := int32(0)
		gi.Spec.Server.MaxRoomsPerPod = &zero
		perAddress, window := int32(10), int32(600)
		gi.Spec.Server.RoomCreateLimit = &gammav1alpha1.RoomCreateLimitSpec{PerAddress: &perAddress, WindowSeconds: &window}
		gi.Spec.Server.ClientUpdate = &gammav1alpha1.ClientUpdateSpec{
			MinVersion:   "1.4.0",
			AppStoreURL:  "https://apps.apple.com/app/id123",
			PlayStoreURL: "https://play.google.com/store/apps/details?id=io.gamma",
		}
	})
	negative := int32(-1)
	rejected("settings-negative-rooms", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Server.MaxRoomsPerPod = &negative
	})
	rejected("settings-negative-per-address", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Server.RoomCreateLimit = &gammav1alpha1.RoomCreateLimitSpec{PerAddress: &negative}
	})
	rejected("settings-zero-window", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Server.RoomCreateLimit = &gammav1alpha1.RoomCreateLimitSpec{WindowSeconds: new(int32)}
	})
	for i, bad := range []string{"1.4", "v1.4.0", "1.4.0-beta", "latest"} {
		version := bad
		rejected(fmt.Sprintf("settings-version-%d", i), func(gi *gammav1alpha1.GammaInstance) {
			gi.Spec.Server.ClientUpdate = &gammav1alpha1.ClientUpdateSpec{MinVersion: version}
		})
	}

	// 12. App links: fingerprints as Play Console shows them (either case)
	// and "<Team ID>.<bundle id>" are accepted…
	fingerprint := strings.TrimSuffix(strings.Repeat("AB:", 32), ":")
	accepted("app-links", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Client.AppLinks = &gammav1alpha1.AppLinksSpec{
			AndroidPackage:          "com.gamma.party",
			AndroidCertFingerprints: []string{fingerprint, strings.ToLower(fingerprint)},
			IOSAppIDs:               []string{"ABCDE12345.com.gamma.party"},
		}
	})
	// …anything else is refused before it reaches the served JSON.
	for i, links := range []gammav1alpha1.AppLinksSpec{
		{AndroidCertFingerprints: []string{"AB:CD"}},                  // too short
		{AndroidCertFingerprints: []string{strings.Repeat("AB", 32)}}, // no colons
		{AndroidCertFingerprints: []string{fingerprint + `"`}},
		{IOSAppIDs: []string{"com.gamma.party"}},            // no Team ID
		{IOSAppIDs: []string{"abcde12345.com.gamma.party"}}, // Team IDs are upper case
		{IOSAppIDs: []string{`ABCDE12345.com.gamma"party`}},
		{AndroidPackage: "gamma"}, // needs a dot
		{AndroidPackage: `com.gamma","x`},
	} {
		appLinks := links
		rejected(fmt.Sprintf("app-links-bad-%d", i), func(gi *gammav1alpha1.GammaInstance) {
			gi.Spec.Client.AppLinks = &appLinks
		})
	}

	// 13. Turnstile: requires a valid siteKey and secretRef.name; secretRef.key defaults.
	tsGI := accepted("turnstile-valid", func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Turnstile = &gammav1alpha1.TurnstileSpec{
			SiteKey:          "0x4AAAAAAA_valid-key",
			SecretRef:        gammav1alpha1.TurnstileSecretRef{Name: "gamma-turnstile"},
			ExpectedHostname: "gammagames.xyz",
		}
	})
	require.Equal(t, "TURNSTILE_SECRET_KEY", tsGI.Spec.Turnstile.SecretRef.Key, "default Turnstile secret key name")

	for i, bad := range []gammav1alpha1.TurnstileSpec{
		{SiteKey: "", SecretRef: gammav1alpha1.TurnstileSecretRef{Name: "gamma-turnstile"}},
		{SiteKey: `bad"key`, SecretRef: gammav1alpha1.TurnstileSecretRef{Name: "gamma-turnstile"}},
		{SiteKey: "0x4AAAAAAA_valid", SecretRef: gammav1alpha1.TurnstileSecretRef{Name: ""}},
	} {
		ts := bad
		rejected(fmt.Sprintf("turnstile-bad-%d", i), func(gi *gammav1alpha1.GammaInstance) {
			gi.Spec.Turnstile = &ts
		})
	}
}
