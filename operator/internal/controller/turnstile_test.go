package controller

import (
	"testing"

	"github.com/stretchr/testify/assert"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	crclient "sigs.k8s.io/controller-runtime/pkg/client"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

func clientContainerEnv(t *testing.T, c crclient.Client) []corev1.EnvVar {
	t.Helper()
	deploy := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-client", deploy)
	return deploy.Spec.Template.Spec.Containers[0].Env
}

func TestReconcile_TurnstileDisabledByDefault(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")

	assertNoEnvWithPrefix(t, serverContainerEnv(t, c), "TURNSTILE_")
	assertNoEnvWithPrefix(t, clientContainerEnv(t, c), "GAMMA_TURNSTILE_")
}

func TestReconcile_TurnstileInjectsClientAndServerEnv(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Networking = gammav1alpha1.NetworkingSpec{
		Host: "gammagames.xyz",
		Tunnel: &gammav1alpha1.TunnelSpec{
			TunnelID:             "tun-1",
			CredentialsSecretRef: gammav1alpha1.TunnelCredentialsSecretRef{Name: "gamma-tunnel"},
		},
	}
	instance.Spec.Turnstile = &gammav1alpha1.TurnstileSpec{
		SiteKey: "0x4AAAAAAA_site_key",
		SecretRef: gammav1alpha1.TurnstileSecretRef{
			Name: "gamma-turnstile",
		},
	}

	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")

	clientValues := plainEnv(clientContainerEnv(t, c))
	assert.Equal(t, "0x4AAAAAAA_site_key", clientValues["GAMMA_TURNSTILE_SITE_KEY"])

	sEnv := serverContainerEnv(t, c)
	serverValues := plainEnv(sEnv)
	assertCredSecretRef(t, sEnv, "TURNSTILE_SECRET_KEY", "gamma-turnstile", "TURNSTILE_SECRET_KEY")
	assert.Empty(t, serverValues["TURNSTILE_SECRET_KEY"], "secret must come from secretKeyRef, never inline")
	assert.Equal(t, "gammagames.xyz", serverValues["TURNSTILE_EXPECTED_HOSTNAME"])
}

func TestReconcile_TurnstileCustomSecretKeyAndExplicitHostname(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Turnstile = &gammav1alpha1.TurnstileSpec{
		SiteKey: "0x4AAAAAAA_custom",
		SecretRef: gammav1alpha1.TurnstileSecretRef{
			Name: "cloudflare-secrets",
			Key:  "turnstile_secret",
		},
		ExpectedHostname: "play.gammagames.xyz",
	}

	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")

	clientValues := plainEnv(clientContainerEnv(t, c))
	assert.Equal(t, "0x4AAAAAAA_custom", clientValues["GAMMA_TURNSTILE_SITE_KEY"])

	sEnv := serverContainerEnv(t, c)
	assertCredSecretRef(t, sEnv, "TURNSTILE_SECRET_KEY", "cloudflare-secrets", "turnstile_secret")
	assert.Equal(t, "play.gammagames.xyz", plainEnv(sEnv)["TURNSTILE_EXPECTED_HOSTNAME"])
}
