package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/minio/minio-go/v7"
)

func TestValidateObjectSegment(t *testing.T) {
	t.Parallel()
	cases := []struct {
		value string
		want  bool
	}{
		{"", true},
		{"room-1", true},
		{"player_2", true},
		{".", false},
		{"..", false},
		{" ../", false},
		{"a/b", false},
		{"a\\b", false},
		{"a b", true}, // spaces are sanitized by safeObjectSegment, not rejected here
	}
	for _, tc := range cases {
		if got := validateObjectSegment(tc.value); got != tc.want {
			t.Errorf("validateObjectSegment(%q) = %v, want %v", tc.value, got, tc.want)
		}
	}
}

func TestIsNoSuchKey(t *testing.T) {
	t.Parallel()
	if isNoSuchKey(nil) {
		t.Fatal("nil error should not be NoSuchKey")
	}
	if !isNoSuchKey(minio.ErrorResponse{Code: "NoSuchKey"}) {
		t.Fatal("NoSuchKey code should be detected")
	}
	if !isNoSuchKey(minio.ErrorResponse{StatusCode: http.StatusNotFound}) {
		t.Fatal("404 status should be detected as NoSuchKey")
	}
	if isNoSuchKey(minio.ErrorResponse{Code: "AccessDenied", StatusCode: http.StatusForbidden}) {
		t.Fatal("AccessDenied should not be NoSuchKey")
	}
}

func TestIsBucketAlreadyOwned(t *testing.T) {
	t.Parallel()
	if isBucketAlreadyOwned(nil) {
		t.Fatal("nil should not match")
	}
	if !isBucketAlreadyOwned(minio.ErrorResponse{Code: "BucketAlreadyOwnedByYou"}) {
		t.Fatal("BucketAlreadyOwnedByYou code should match")
	}
	if !isBucketAlreadyOwned(minio.ErrorResponse{Code: "BucketAlreadyExists"}) {
		t.Fatal("BucketAlreadyExists code should match")
	}
	if isBucketAlreadyOwned(minio.ErrorResponse{Code: "NoSuchBucket"}) {
		t.Fatal("NoSuchBucket should not match")
	}
}

func TestAuthMiddleware(t *testing.T) {
	t.Parallel()
	gin.SetMode(gin.TestMode)

	runCase := func(secret, header string, wantStatus int) {
		s := &Server{cfg: Config{TTSAPISecret: secret}}
		r := gin.New()
		r.Use(s.authMiddleware())
		r.GET("/x", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"ok": true}) })

		req := httptest.NewRequest(http.MethodGet, "/x", nil)
		if header != "" {
			req.Header.Set("Authorization", header)
		}
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != wantStatus {
			t.Errorf("secret=%q header=%q: status=%d want=%d", secret, header, w.Code, wantStatus)
		}
	}

	// Auth disabled (empty secret) — everything allowed.
	runCase("", "", http.StatusOK)
	runCase("", "Bearer wrong", http.StatusOK)
	// Auth enabled.
	runCase("s3cr3t", "Bearer s3cr3t", http.StatusOK)
	runCase("s3cr3t", "Bearer wrong", http.StatusUnauthorized)
	runCase("s3cr3t", "", http.StatusUnauthorized)
	runCase("s3cr3t", "s3cr3t", http.StatusUnauthorized) // missing Bearer prefix
}
// --- T7: leaseRetryBackoff ---

func TestLeaseRetryBackoff(t *testing.T) {
	t.Parallel()
	cfg := Config{LeaseRetryBackoffBase: 2 * time.Second, LeaseRetryBackoffMax: 30 * time.Second}
	cases := []struct {
		retry int
		want  time.Duration
	}{
		{1, 2 * time.Second},
		{2, 4 * time.Second},
		{3, 8 * time.Second},
		{4, 16 * time.Second},
		{5, 30 * time.Second}, // capped at max
		{6, 30 * time.Second}, // still capped
	}
	for _, tc := range cases {
		if got := leaseRetryBackoff(tc.retry, cfg); got != tc.want {
			t.Errorf("retry=%d: got %v want %v", tc.retry, got, tc.want)
		}
	}
}

func TestLeaseRetryBackoffDefaultsOnZeroConfig(t *testing.T) {
	t.Parallel()
	cfg := Config{}
	if got := leaseRetryBackoff(1, cfg); got != 2*time.Second {
		t.Errorf("zero-config base default: got %v want 2s", got)
	}
	if got := leaseRetryBackoff(10, cfg); got != 30*time.Second {
		t.Errorf("zero-config max default: got %v want 30s", got)
	}
}

func TestLeaseRetryBackoffClampsNegativeRetry(t *testing.T) {
	t.Parallel()
	cfg := Config{LeaseRetryBackoffBase: 2 * time.Second, LeaseRetryBackoffMax: 30 * time.Second}
	if got := leaseRetryBackoff(0, cfg); got != 2*time.Second {
		t.Errorf("retry=0 should clamp to retry=1: got %v want 2s", got)
	}
	if got := leaseRetryBackoff(-5, cfg); got != 2*time.Second {
		t.Errorf("negative retry should clamp to retry=1: got %v want 2s", got)
	}
}

// --- T18/T31: CAS helpers ---

func TestFormatLeaseExpiresAtMilli(t *testing.T) {
	t.Parallel()
	if got := formatLeaseExpiresAtMilli(nil); got != "" {
		t.Errorf("nil should render as empty, got %q", got)
	}
	// Matches the worker's isoformat(timespec="milliseconds") Z format.
	ts := time.Date(2024, 7, 30, 12, 0, 0, 123_000_000, time.UTC)
	if got := formatLeaseExpiresAtMilli(&ts); got != "2024-07-30T12:00:00.123Z" {
		t.Errorf("milli format mismatch: got %q", got)
	}
	// Whole-second time still emits 3-digit millis so it round-trips against
	// the worker's format_timestamp output (which always includes .000).
	whole := time.Date(2024, 7, 30, 12, 0, 0, 0, time.UTC)
	if got := formatLeaseExpiresAtMilli(&whole); got != "2024-07-30T12:00:00.000Z" {
		t.Errorf("whole-second milli format mismatch: got %q", got)
	}
}

func TestQueueKeyIndex(t *testing.T) {
	t.Parallel()
	cases := []struct {
		p    JobPriority
		want int
	}{
		{PriorityBlocker, 2},
		{PriorityNext, 3},
		{PriorityBackground, 4},
		{"unknown", 4}, // defaults to background
	}
	for _, tc := range cases {
		if got := queueKeyIndex(tc.p); got != tc.want {
			t.Errorf("priority=%q: got %d want %d", tc.p, got, tc.want)
		}
	}
}

func TestCompareAndRequeueLuaShape(t *testing.T) {
	t.Parallel()
	// The CAS must check status == processing AND lease owner/expiry match,
	// and must NOT touch the :leases entry when the lease was renewed
	// (owner/exp changed but status still processing).
	mustContain := []string{
		"cjson.decode",
		"'processing'",
		"ARGV[2]", // expectedOwner
		"ARGV[3]", // expectedExpiresAt
		"ZADD",
		"ZREM",
		"KEYS[5]", // leases
	}
	for _, s := range mustContain {
		if !strings.Contains(compareAndRequeueLua, s) {
			t.Errorf("compareAndRequeueLua missing %q", s)
		}
	}
}

func TestUpdatePriorityCASLuaShape(t *testing.T) {
	t.Parallel()
	// Must only move between queues when status is queued/failed_retryable
	// and must preserve the existing ZSET score (the worker's runAt).
	mustContain := []string{
		"'queued'",
		"'failed_retryable'",
		"ZSCORE",   // read existing score
		"ZADD",
		"priority",
	}
	for _, s := range mustContain {
		if !strings.Contains(updatePriorityCASLua, s) {
			t.Errorf("updatePriorityCASLua missing %q", s)
		}
	}
}

// --- T22: QueueDepth would use ZCount (-inf, now] ---
// (The ZCount call itself needs a live Redis; here we verify the helper
// exists and the queueKey indexing is correct so the lane labels match.)

func TestQueueKeyLabels(t *testing.T) {
	t.Parallel()
	s := &RedisStore{prefix: "gamma:tts"}
	if got := s.queueKey(PriorityBlocker); got != "gamma:tts:queue:blocker" {
		t.Errorf("blocker key: got %q", got)
	}
	if got := s.queueKey(PriorityNext); got != "gamma:tts:queue:next" {
		t.Errorf("next key: got %q", got)
	}
	if got := s.queueKey(PriorityBackground); got != "gamma:tts:queue:background" {
		t.Errorf("background key: got %q", got)
	}
}

// --- T23: hashContent includes config ---

func TestHashContentIncludesConfig(t *testing.T) {
	t.Parallel()
	base := hashContent("hi", "v1", "model", "en", "fixed", "false", "0", "375", "128")
	// Different locale → different hash.
	if got := hashContent("hi", "v1", "model", "es", "fixed", "false", "0", "375", "128"); got == base {
		t.Error("different locale produced same hash")
	}
	// Different sample_mode → different hash.
	if got := hashContent("hi", "v1", "model", "en", "random", "false", "0", "375", "128"); got == base {
		t.Error("different sample_mode produced same hash")
	}
	// Different do_sample → different hash.
	if got := hashContent("hi", "v1", "model", "en", "fixed", "true", "0", "375", "128"); got == base {
		t.Error("different do_sample produced same hash")
	}
	// Different random_seed → different hash.
	if got := hashContent("hi", "v1", "model", "en", "fixed", "false", "42", "375", "128"); got == base {
		t.Error("different random_seed produced same hash")
	}
	// Different max_new_frames → different hash.
	if got := hashContent("hi", "v1", "model", "en", "fixed", "false", "0", "500", "128"); got == base {
		t.Error("different max_new_frames produced same hash")
	}
	// Different mp3_bitrate → different hash.
	if got := hashContent("hi", "v1", "model", "en", "fixed", "false", "0", "375", "64"); got == base {
		t.Error("different mp3_bitrate produced same hash")
	}
	// Identical inputs → identical hash (stable).
	if got := hashContent("hi", "v1", "model", "en", "fixed", "false", "0", "375", "128"); got != base {
		t.Error("identical inputs produced different hash")
	}
}

// --- T21: DeleteRoomArtifactsResponse omitempty fields ---

func TestDeleteRoomArtifactsResponseOmitEmpty(t *testing.T) {
	t.Parallel()
	// No failures → failedCount/failedJobIDs should be omitted from JSON.
	resp := DeleteRoomArtifactsResponse{RoomID: "r", DeletedJobs: []string{"a"}, Count: 1}
	// Marshal via encoding/json to confirm omitempty behavior.
	out, err := json.Marshal(resp)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(out), "failedCount") {
		t.Errorf("failedCount should be omitempty when 0: %s", out)
	}
	if strings.Contains(string(out), "failedJobIDs") {
		t.Errorf("failedJobIDs should be omitempty when empty: %s", out)
	}
	// With failures → fields present.
	resp.FailedCount = 2
	resp.FailedJobIDs = []string{"x", "y"}
	out2, err := json.Marshal(resp)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out2), "\"failedCount\":2") {
		t.Errorf("failedCount missing from %s", out2)
	}
	if !strings.Contains(string(out2), "\"failedJobIDs\":[\"x\",\"y\"]") {
		t.Errorf("failedJobIDs missing from %s", out2)
	}
}
