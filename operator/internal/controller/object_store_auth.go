package controller

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"sort"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

const (
	objectStoreAccessKey = "accessKey"
	objectStoreSecretKey = "secretKey"
	// objectStoreSecretChecksumAnnotation is the pod-template annotation
	// carrying a sha256 of the object-store auth Secret's data. When the
	// Secret is rotated (deleted + regenerated) the checksum changes, which
	// changes the pod template and triggers a Deployment rollout — otherwise
	// pods keep the old in-memory creds and 403 against the store until a
	// manual restart (C36).
	objectStoreSecretChecksumAnnotation = "gamma.io/object-store-secret-checksum"
)

func objectStoreAuthSecretName(instance *gammav1alpha1.GammaInstance) string {
	return fmt.Sprintf("%s-tts-object-store-auth", instance.Name)
}

// objectStoreSecretName returns the Secret name that holds the object-store
// credentials for the instance: the user-supplied SecretRef when one is set,
// otherwise the operator-generated auth Secret. D1: when no SecretRef is given
// the operator now generates random credentials instead of baking the
// publicly-known "gamma"/"gammalocal" defaults into the binary.
func objectStoreSecretName(instance *gammav1alpha1.GammaInstance) string {
	if ref := instance.Spec.TTS.ObjectStore.Credentials.SecretRef; ref != nil && ref.Name != "" {
		return ref.Name
	}
	return objectStoreAuthSecretName(instance)
}

// reconcileObjectStoreAuthSecret ensures an operator-generated Secret with
// random object-store credentials exists, but only when the user has NOT
// supplied their own SecretRef. The credentials are generated once and reused
// across reconciles so the SeaweedFS server and its clients stay in sync.
func (r *GammaInstanceReconciler) reconcileObjectStoreAuthSecret(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	// Respect a user-supplied SecretRef; do not generate one.
	if ref := instance.Spec.TTS.ObjectStore.Credentials.SecretRef; ref != nil && ref.Name != "" {
		return nil
	}

	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      objectStoreAuthSecretName(instance),
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, secret, func() error {
		secret.Labels = labelsForComponent(instance, "tts-object-store")
		secret.Type = corev1.SecretTypeOpaque
		if secret.Data == nil {
			secret.Data = map[string][]byte{}
		}
		if _, ok := secret.Data[objectStoreAccessKey]; !ok {
			ak, err := generateRandomSecretValue(20)
			if err != nil {
				return fmt.Errorf("generating object store access key: %w", err)
			}
			secret.Data[objectStoreAccessKey] = []byte(ak)
		}
		if _, ok := secret.Data[objectStoreSecretKey]; !ok {
			sk, err := generateRandomSecretValue(24)
			if err != nil {
				return fmt.Errorf("generating object store secret key: %w", err)
			}
			secret.Data[objectStoreSecretKey] = []byte(sk)
		}
		return nil
	})
}

// generateRandomSecretValue returns a URL-safe random string of ~n*4/3 chars.
func generateRandomSecretValue(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// objectStoreSecretChecksum returns a sha256 hex digest of the object-store
// auth Secret's data, or "" when the Secret does not exist yet (e.g. a user
// SecretRef that hasn't been created). Deterministic across reconciles: keys
// are hashed in sorted order so a stable Secret yields a stable checksum.
func (r *GammaInstanceReconciler) objectStoreSecretChecksum(ctx context.Context, instance *gammav1alpha1.GammaInstance) (string, error) {
	secret := &corev1.Secret{}
	key := types.NamespacedName{Name: objectStoreSecretName(instance), Namespace: instance.Namespace}
	if err := r.Get(ctx, key, secret); err != nil {
		if errors.IsNotFound(err) {
			return "", nil
		}
		return "", err
	}
	h := sha256.New()
	keys := make([]string, 0, len(secret.Data))
	for k := range secret.Data {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		h.Write([]byte(k))
		h.Write([]byte{0})
		h.Write(secret.Data[k])
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// objectStoreCredEnvVars returns the WEED_S3_ACCESS_KEY / WEED_S3_SECRET_KEY
// env vars sourced from the given Secret. Callers that need different env-var
// names (MINIO_*, AUDIO_OVERLAY_OBJECT_STORE_*) rename them after this call.
func objectStoreCredEnvVars(secretName string) []corev1.EnvVar {
	return []corev1.EnvVar{
		{
			Name: "WEED_S3_ACCESS_KEY",
			ValueFrom: &corev1.EnvVarSource{
				SecretKeyRef: &corev1.SecretKeySelector{
					LocalObjectReference: corev1.LocalObjectReference{Name: secretName},
					Key:                  objectStoreAccessKey,
				},
			},
		},
		{
			Name: "WEED_S3_SECRET_KEY",
			ValueFrom: &corev1.EnvVarSource{
				SecretKeyRef: &corev1.SecretKeySelector{
					LocalObjectReference: corev1.LocalObjectReference{Name: secretName},
					Key:                  objectStoreSecretKey,
				},
			},
		},
	}
}
