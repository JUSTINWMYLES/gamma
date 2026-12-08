package controller

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"fmt"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

const redisPasswordKey = "redis-password"

// redisURLKey stores the FULL `redis://:<pw>@host/0` URL so the server/TTS
// deployments can reference it via secretKeyRef instead of embedding the
// password in the Deployment spec (L8).
const redisURLKey = "redis-url"

func redisAuthSecretName(instance *gammav1alpha1.GammaInstance) string {
	return fmt.Sprintf("%s-redis-auth", instance.Name)
}

// reconcileRedisAuthSecret ensures a Secret holding a random Redis password
// exists. D2: the generated redis.conf never set requirepass, so any pod in the
// namespace could read/write game state and the TTS queue. The password is
// generated once and persisted in the Secret; subsequent reconciles reuse it
// (so rotating it intentionally requires deleting the Secret).
func (r *GammaInstanceReconciler) reconcileRedisAuthSecret(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      redisAuthSecretName(instance),
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, secret, func() error {
		secret.Labels = labelsForComponent(instance, "redis")
		secret.Type = corev1.SecretTypeOpaque
		if secret.Data == nil {
			secret.Data = map[string][]byte{}
		}
		if _, ok := secret.Data[redisPasswordKey]; !ok {
			pw, err := generateRedisPassword()
			if err != nil {
				return fmt.Errorf("generating redis password: %w", err)
			}
			secret.Data[redisPasswordKey] = []byte(pw)
		}
		// L8: persist the full connection URL (password embedded) in the Secret
		// so deployments can mount it via secretKeyRef and never carry the
		// plaintext password in their spec.
		secret.Data[redisURLKey] = []byte(redisServiceURL(instance, string(secret.Data[redisPasswordKey])))
		return nil
	})
}

// generateRedisPassword returns a 32-char URL-safe random password.
func generateRedisPassword() (string, error) {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// redisPassword returns the persisted Redis password for the instance. The
// caller is expected to have reconciled the auth Secret first.
func (r *GammaInstanceReconciler) redisPassword(ctx context.Context, instance *gammav1alpha1.GammaInstance) (string, error) {
	secret := &corev1.Secret{}
	if err := r.Get(ctx, types.NamespacedName{Name: redisAuthSecretName(instance), Namespace: instance.Namespace}, secret); err != nil {
		return "", fmt.Errorf("getting redis auth secret: %w", err)
	}
	pw, ok := secret.Data[redisPasswordKey]
	if !ok || len(pw) == 0 {
		return "", fmt.Errorf("redis auth secret %s missing key %s", secret.Name, redisPasswordKey)
	}
	return string(pw), nil
}
