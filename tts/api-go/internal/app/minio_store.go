package app

import (
	"context"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strings"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
	"github.com/minio/minio-go/v7/pkg/lifecycle"
)

type ObjectStore struct {
	client *minio.Client
	bucket string
}

func NewObjectStore(ctx context.Context, cfg Config) (*ObjectStore, error) {
	client, err := minio.New(cfg.MinIOEndpoint, &minio.Options{
		Creds:  credentials.NewStaticV4(cfg.MinIOAccessKey, cfg.MinIOSecretKey, ""),
		Secure: cfg.MinIOUseSSL,
		Region: cfg.MinIORegion,
	})
	if err != nil {
		return nil, fmt.Errorf("create minio client: %w", err)
	}

	store := &ObjectStore{client: client, bucket: cfg.MinIOBucketName}
	if err := store.EnsureBucket(ctx); err != nil {
		return nil, err
	}
	store.ensureLifecycleRules(ctx, cfg)
	return store, nil
}

// ensureLifecycleRules installs the storage-side expiration backstop (R2 plan
// Layer 3, T28/T14): even if the app-driven deletes and sweeps both fail, the
// object store itself expires TTS artifacts and audio-overlay clips after
// LifecycleExpiryDays days. Best-effort — backends without lifecycle support
// (or an audio-overlay bucket that does not exist in this deployment) only
// produce a startup warning; startup never fails on this path.
func (s *ObjectStore) ensureLifecycleRules(ctx context.Context, cfg Config) {
	days := cfg.LifecycleExpiryDays
	if days <= 0 {
		return
	}
	// The TTS bucket is dedicated to synthesized artifacts — expire the whole
	// bucket (covers stray/orphan objects outside the news-broadcast/ prefix).
	if err := s.EnsureLifecycleRule(ctx, s.bucket, "", days); err != nil {
		log.Printf("[tts-api] WARNING: could not set lifecycle expiration rule on bucket %q: %v", s.bucket, err)
	}
	overlayBucket := strings.TrimSpace(cfg.AudioOverlayBucket)
	if overlayBucket == "" || strings.EqualFold(overlayBucket, "none") {
		return
	}
	prefix := strings.Trim(strings.TrimSpace(cfg.AudioOverlayPrefix), "/")
	if prefix != "" {
		prefix += "/"
	}
	if err := s.EnsureLifecycleRule(ctx, overlayBucket, prefix, days); err != nil {
		resp := minio.ToErrorResponse(err)
		if resp.Code == "NoSuchBucket" {
			log.Printf("[tts-api] audio-overlay bucket %q not found; skipping lifecycle rule", overlayBucket)
			return
		}
		log.Printf("[tts-api] WARNING: could not set lifecycle expiration rule on audio-overlay bucket %q: %v", overlayBucket, err)
	}
}

// lifecycleRuleID derives a stable, bucket-scoped rule ID so re-applying the
// rule on every startup is idempotent (SetBucketLifecycle replaces the whole
// configuration; a stable ID keeps the resulting config deterministic).
func lifecycleRuleID(bucket string) string {
	return "gamma-expire-" + bucket
}

// buildLifecycleConfiguration builds a single-rule lifecycle config that
// expires objects under prefix (empty = whole bucket) after days days.
func buildLifecycleConfiguration(ruleID, prefix string, days int) *lifecycle.Configuration {
	cfg := lifecycle.NewConfiguration()
	cfg.Rules = []lifecycle.Rule{
		{
			ID:         ruleID,
			Status:     "Enabled",
			RuleFilter: lifecycle.Filter{Prefix: prefix},
			Expiration: lifecycle.Expiration{Days: lifecycle.ExpirationDays(days)},
		},
	}
	return cfg
}

// EnsureLifecycleRule (re)installs the expiration rule on the given bucket.
// Note: SetBucketLifecycle replaces the bucket's entire lifecycle
// configuration; the gamma buckets are dedicated, so this is intentional.
func (s *ObjectStore) EnsureLifecycleRule(ctx context.Context, bucket, prefix string, days int) error {
	if days <= 0 {
		return nil
	}
	if err := s.client.SetBucketLifecycle(ctx, bucket, buildLifecycleConfiguration(lifecycleRuleID(bucket), prefix, days)); err != nil {
		return fmt.Errorf("set lifecycle on bucket %q: %w", bucket, err)
	}
	return nil
}

func (s *ObjectStore) EnsureBucket(ctx context.Context) error {
	exists, err := s.client.BucketExists(ctx, s.bucket)
	if err != nil {
		return fmt.Errorf("check minio bucket: %w", err)
	}
	if exists {
		return nil
	}
	if err := s.client.MakeBucket(ctx, s.bucket, minio.MakeBucketOptions{}); err != nil {
		// R2 / pre-provisioned buckets may reject MakeBucket. If the bucket
		// now reports as existing (or the error is "already owned by you"),
		// treat as success so startup does not fail.
		if isBucketAlreadyOwned(err) {
			return nil
		}
		if existsNow, checkErr := s.client.BucketExists(ctx, s.bucket); checkErr == nil && existsNow {
			return nil
		}
		return fmt.Errorf("create minio bucket: %w", err)
	}
	return nil
}

// isBucketAlreadyOwned reports whether err is an S3 "BucketAlreadyOwnedByYou"
// / "BucketAlreadyExists" style error (R2 / S3 return these when a bucket is
// pre-provisioned or was concurrently created).
func isBucketAlreadyOwned(err error) bool {
	if err == nil {
		return false
	}
	resp := minio.ToErrorResponse(err)
	switch resp.Code {
	case "BucketAlreadyOwnedByYou", "BucketAlreadyExists":
		return true
	}
	// Some backends return a generic message without a structured code.
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "already owned by you") || strings.Contains(msg, "bucket already exists") {
		return true
	}
	return false
}

func (s *ObjectStore) PutFile(ctx context.Context, objectKey string, filePath string, metadata map[string]string, contentType string) (int64, error) {
	info, err := s.client.FPutObject(ctx, s.bucket, objectKey, filePath, minio.PutObjectOptions{
		ContentType:  contentType,
		UserMetadata: metadata,
	})
	if err != nil {
		return 0, fmt.Errorf("upload object %q: %w", objectKey, err)
	}
	return info.Size, nil
}

func (s *ObjectStore) GetObject(ctx context.Context, objectKey string) (*minio.Object, minio.ObjectInfo, error) {
	object, err := s.client.GetObject(ctx, s.bucket, objectKey, minio.GetObjectOptions{})
	if err != nil {
		return nil, minio.ObjectInfo{}, fmt.Errorf("get object %q: %w", objectKey, err)
	}
	info, err := object.Stat()
	if err != nil {
		return nil, minio.ObjectInfo{}, fmt.Errorf("stat object %q: %w", objectKey, err)
	}
	return object, info, nil
}

func (s *ObjectStore) DeleteObject(ctx context.Context, objectKey string) error {
	if strings.TrimSpace(objectKey) == "" {
		return nil
	}
	if err := s.client.RemoveObject(ctx, s.bucket, objectKey, minio.RemoveObjectOptions{}); err != nil {
		if isNoSuchKey(err) {
			// Idempotent: object is already gone.
			return nil
		}
		return fmt.Errorf("delete object %q: %w", objectKey, err)
	}
	return nil
}

// isNoSuchKey reports whether err is an S3/MinIO "NoSuchKey" error (or the
// underlying HTTP 404 surfaced by minio-go). Such a response from DeleteObject
// means the object is already absent and should be treated as success.
func isNoSuchKey(err error) bool {
	if err == nil {
		return false
	}
	resp := minio.ToErrorResponse(err)
	if resp.Code == "NoSuchKey" {
		return true
	}
	if resp.StatusCode == http.StatusNotFound {
		return true
	}
	return false
}

// Healthcheck is a READ-ONLY probe used by plain /readyz. It avoids Class A
// writes on every k8s probe by only checking that the bucket is reachable.
func (s *ObjectStore) Healthcheck(ctx context.Context) error {
	exists, err := s.client.BucketExists(ctx, s.bucket)
	if err != nil {
		return fmt.Errorf("head bucket: %w", err)
	}
	if !exists {
		return fmt.Errorf("bucket %q does not exist", s.bucket)
	}
	return nil
}

// DeepHealthcheck performs the legacy write+delete round-trip and is gated
// behind /readyz?deep=1. It costs Class A writes and should not be used by
// routine k8s readiness probes.
func (s *ObjectStore) DeepHealthcheck(ctx context.Context) error {
	if err := s.EnsureBucket(ctx); err != nil {
		return err
	}
	tmpFile, err := os.CreateTemp("", "gamma-tts-healthcheck-*.txt")
	if err != nil {
		return err
	}
	defer os.Remove(tmpFile.Name())
	_, _ = io.WriteString(tmpFile, "ok")
	_ = tmpFile.Close()

	objectKey := "healthcheck/last-readyz.txt"
	if _, err := s.PutFile(ctx, objectKey, tmpFile.Name(), map[string]string{"healthcheck": "true"}, "text/plain"); err != nil {
		return err
	}
	return s.DeleteObject(ctx, objectKey)
}
