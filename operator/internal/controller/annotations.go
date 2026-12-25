package controller

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sort"
	"strings"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// managedAnnotationsKey records (on the Deployment object) which annotation
// keys the operator copied from spec.server.annotations, so a key removed from
// the spec can be removed from the live object without touching annotations
// owned by anyone else.
const managedAnnotationsKey = "gamma.io/managed-annotations"

// authChecksumAnnotation is stamped on pod templates with a hash of the
// operator-generated credential Secrets the pod consumes (INF-13). When a
// Secret is rotated (deleted and regenerated) the hash changes, so every
// workload that embeds the credential rolls together instead of the next
// unrelated restart picking up a password Redis does not know (NOAUTH).
const authChecksumAnnotation = "gamma.io/auth-checksum"

// mergeAnnotations returns the live annotations with every desired key applied
// and every key in `managed` that is no longer desired removed. All other keys
// are preserved untouched.
//
// INF-02: reconcilers used to assign the desired map wholesale, which stripped
// annotations written by other controllers — the Deployment controller's
// `deployment.kubernetes.io/revision` (it re-adds it, the operator strips it
// again: an endless update loop) and `kubectl rollout restart`'s
// `kubectl.kubernetes.io/restartedAt` pod-template marker (the operator
// reverted it, triggering a second rollout).
//
// The result is nil when empty so an absent map stays absent and
// CreateOrUpdate does not see a spurious nil-vs-empty diff.
func mergeAnnotations(live, desired map[string]string, managed ...string) map[string]string {
	out := make(map[string]string, len(live)+len(desired))
	for k, v := range live {
		out[k] = v
	}
	for _, k := range managed {
		if _, stillDesired := desired[k]; !stillDesired {
			delete(out, k)
		}
	}
	for k, v := range desired {
		out[k] = v
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// managedAnnotationKeys parses the managedAnnotationsKey tracker.
func managedAnnotationKeys(annotations map[string]string) []string {
	raw := strings.TrimSpace(annotations[managedAnnotationsKey])
	if raw == "" {
		return nil
	}
	return strings.Split(raw, ",")
}

// managedAnnotationTracker renders the tracker value for a desired set.
func managedAnnotationTracker(desired map[string]string) string {
	keys := make([]string, 0, len(desired))
	for k := range desired {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return strings.Join(keys, ",")
}

// podTemplateAnnotations builds the pod-template annotations for a workload:
// live template annotations are preserved (e.g. kubectl's restartedAt), the
// auth checksum is applied (or removed when the pod consumes no
// operator-generated credentials), plus any extra desired keys.
func podTemplateAnnotations(live map[string]string, authChecksum string, extra map[string]string, extraManaged ...string) map[string]string {
	desired := make(map[string]string, len(extra)+1)
	for k, v := range extra {
		desired[k] = v
	}
	if authChecksum != "" {
		desired[authChecksumAnnotation] = authChecksum
	}
	return mergeAnnotations(live, desired, append([]string{authChecksumAnnotation}, extraManaged...)...)
}

// secretReader returns the reader used for credential checksums. It prefers
// the uncached APIReader so a Secret created moments earlier in the same
// reconcile is always visible (the informer cache can lag a fresh create),
// which keeps the checksum — and therefore the pod template — stable.
func (r *GammaInstanceReconciler) secretReader() client.Reader {
	if r.APIReader != nil {
		return r.APIReader
	}
	return r.Client
}

// authChecksum hashes the named operator-generated Secrets (INF-13). Missing
// Secrets are skipped. Returns "" when no names are given.
func (r *GammaInstanceReconciler) authChecksum(ctx context.Context, instance *gammav1alpha1.GammaInstance, secretNames ...string) (string, error) {
	if len(secretNames) == 0 {
		return "", nil
	}
	h := sha256.New()
	for _, name := range secretNames {
		secret := &corev1.Secret{}
		if err := r.secretReader().Get(ctx, types.NamespacedName{Name: name, Namespace: instance.Namespace}, secret); err != nil {
			if errors.IsNotFound(err) {
				continue
			}
			return "", fmt.Errorf("reading secret %s for auth checksum: %w", name, err)
		}
		keys := make([]string, 0, len(secret.Data))
		for k := range secret.Data {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		_, _ = h.Write([]byte(name))
		_, _ = h.Write([]byte{0})
		for _, k := range keys {
			_, _ = h.Write([]byte(k))
			_, _ = h.Write([]byte{0})
			_, _ = h.Write(secret.Data[k])
			_, _ = h.Write([]byte{0})
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// operatorObjectStoreSecretNames returns the operator-GENERATED object-store
// credential Secret when the instance uses it. A user-supplied SecretRef (or
// an external object store's) is deliberately excluded: the operator never
// reads user Secrets (INF-09).
func operatorObjectStoreSecretNames(instance *gammav1alpha1.GammaInstance) []string {
	if instance.Spec.ObjectStore.IsExternal() {
		return nil
	}
	if ref := instance.Spec.ObjectStore.Credentials.SecretRef; ref != nil && ref.Name != "" {
		return nil
	}
	return []string{objectStoreAuthSecretName(instance)}
}
