package controller

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"fmt"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

const ttsAPITokenKey = "token"

// ttsAPITokenEnvName is the environment variable every TTS API client (the
// Gamma server) and the TTS API itself read the shared bearer token from.
const ttsAPITokenEnvName = "TTS_API_TOKEN"

func ttsAPIAuthSecretName(instance *gammav1alpha1.GammaInstance) string {
	return fmt.Sprintf("%s-tts-api-auth", instance.Name)
}

// reconcileTTSAPIAuthSecret ensures a Secret holding a random TTS API bearer
// token exists. D3: the TTS API is reachable namespace-locally and previously
// accepted requests unauthenticated; it now enforces
// "Authorization: Bearer <token>" whenever TTS_API_TOKEN is set. The token is
// generated once and persisted in the Secret; subsequent reconciles reuse it
// (rotating it intentionally requires deleting the Secret).
func (r *GammaInstanceReconciler) reconcileTTSAPIAuthSecret(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      ttsAPIAuthSecretName(instance),
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, secret, func() error {
		secret.Labels = labelsForComponent(instance, "tts-api")
		secret.Type = corev1.SecretTypeOpaque
		if secret.Data == nil {
			secret.Data = map[string][]byte{}
		}
		if _, ok := secret.Data[ttsAPITokenKey]; !ok {
			token, err := generateTTSAPIToken()
			if err != nil {
				return fmt.Errorf("generating tts api token: %w", err)
			}
			secret.Data[ttsAPITokenKey] = []byte(token)
		}
		return nil
	})
}

// generateTTSAPIToken returns a 32-char URL-safe random token.
func generateTTSAPIToken() (string, error) {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// ttsAPITokenEnvVar returns the TTS_API_TOKEN env var sourced from the
// operator-generated auth Secret. The caller is expected to have reconciled
// the Secret first.
func ttsAPITokenEnvVar(instance *gammav1alpha1.GammaInstance) corev1.EnvVar {
	return corev1.EnvVar{
		Name: ttsAPITokenEnvName,
		ValueFrom: &corev1.EnvVarSource{
			SecretKeyRef: &corev1.SecretKeySelector{
				LocalObjectReference: corev1.LocalObjectReference{
					Name: ttsAPIAuthSecretName(instance),
				},
				Key: ttsAPITokenKey,
			},
		},
	}
}
