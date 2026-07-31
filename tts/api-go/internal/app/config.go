package app

import (
	"os"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	Port                   string
	RedisURL               string
	RedisKeyPrefix         string
	MinIOEndpoint          string
	MinIOUseSSL            bool
	MinIOAccessKey         string
	MinIOSecretKey         string
	MinIOBucketName        string
	MinIORegion            string
	Retention              time.Duration
	CleanupInterval        time.Duration
	LeaseRecoveryInterval  time.Duration
	MaxRetries             int
	VoiceManifestPath      string
	RequireWorkerReady     bool
	RequireCustomVoicePack bool
	WorkerHeartbeatMaxAge  time.Duration
	ModelVersion           string
	// TTSAPIToken is the shared bearer token (D3) required on all endpoints
	// except /healthz and /readyz. Empty = auth disabled (dev only; a startup
	// warning is logged in main.go).
	TTSAPIToken string
	// TTSAPISecret is the deprecated T9-era name for the same token, kept as a
	// fallback so existing deployments keep working. TTSAPIToken wins when both
	// are set.
	TTSAPISecret  string
	MaxTextLength int
	// LifecycleExpiryDays drives the storage-side expiration backstop (R2 plan
	// Layer 3, T28): the API installs a bucket lifecycle rule expiring objects
	// after this many days on both the TTS bucket and the audio-overlay clips
	// bucket. 0 disables lifecycle management. Best-effort: backends without
	// lifecycle support only produce a startup warning.
	LifecycleExpiryDays int
	// AudioOverlayBucket/AudioOverlayPrefix identify the audio-overlay clips
	// bucket (owned by the Node server's audioOverlayObjectStore) so the
	// lifecycle backstop can cover it too (T14). Defaults mirror the Node
	// defaults; set the bucket to "none" to skip.
	AudioOverlayBucket string
	AudioOverlayPrefix string
	// T7 — lease-recovery backoff. Mirrors the worker's
	// TTS_WORKER_RETRY_BACKOFF_BASE/_MAX semantics so a lease-expiry requeue
	// uses the same exponential policy as a processing failure. Both paths
	// increment the single RetryCount field; lease loss and processing
	// failure are distinct failure types, so a shared counter is acceptable
	// (documented here so future readers don't assume two counters).
	LeaseRetryBackoffBase time.Duration
	LeaseRetryBackoffMax  time.Duration
	// T23 — synthesis config that affects the artifact bytes must be included
	// in the content hash so two jobs with identical text+voice but different
	// config don't collide to one artifact. These mirror the worker env vars
	// (TTS_SAMPLE_MODE / TTS_DO_SAMPLE / TTS_RANDOM_SEED / TTS_MAX_NEW_FRAMES /
	// TTS_MP3_BITRATE_KBPS); they are server-wide, not per-job.
	SampleMode     string
	DoSample       bool
	RandomSeed     int
	MaxNewFrames   int
	MP3BitrateKbps int
}

func LoadConfig() Config {
	return Config{
		Port:                   envString("PORT", "8090"),
		RedisURL:               envString("REDIS_URL", "redis://localhost:6379/0"),
		RedisKeyPrefix:         envString("TTS_REDIS_KEY_PREFIX", "gamma:tts"),
		MinIOEndpoint:          envString("MINIO_ENDPOINT", "localhost:9000"),
		MinIOUseSSL:            envBool("MINIO_USE_SSL", false),
		MinIOAccessKey:         envString("MINIO_ACCESS_KEY", "gamma"),
		MinIOSecretKey:         envString("MINIO_SECRET_KEY", "gammalocal"),
		MinIOBucketName:        envString("MINIO_BUCKET_NAME", "gamma-tts-artifacts"),
		MinIORegion:            envString("MINIO_REGION", "us-east-1"),
		Retention:              envDuration("TTS_RETENTION", 2*time.Hour),
		CleanupInterval:        envDuration("TTS_CLEANUP_INTERVAL", 10*time.Minute),
		LeaseRecoveryInterval:  envDuration("TTS_LEASE_RECOVERY_INTERVAL", 15*time.Second),
		MaxRetries:             envInt("TTS_MAX_RETRIES", 3),
		VoiceManifestPath:      envString("TTS_VOICE_MANIFEST_PATH", "/app/voices/manifest.json"),
		RequireWorkerReady:     envBool("TTS_REQUIRE_WORKER_READY", false),
		RequireCustomVoicePack: envBool("TTS_REQUIRE_CUSTOM_VOICE_PACK", false),
		WorkerHeartbeatMaxAge:  envDuration("TTS_WORKER_HEARTBEAT_MAX_AGE", 45*time.Second),
		ModelVersion:           envString("TTS_MODEL_VERSION", "OpenMOSS-Team/MOSS-TTS-Nano-100M-ONNX"),
		TTSAPIToken:            envString("TTS_API_TOKEN", ""),
		TTSAPISecret:           envString("TTS_API_SECRET", ""),
		MaxTextLength:          envInt("TTS_MAX_TEXT_LENGTH", 3000),
		LifecycleExpiryDays:    envInt("MINIO_LIFECYCLE_EXPIRY_DAYS", 1),
		AudioOverlayBucket:     envString("AUDIO_OVERLAY_OBJECT_STORE_BUCKET", "gamma-audio-overlay-clips"),
		AudioOverlayPrefix:     envString("AUDIO_OVERLAY_OBJECT_STORE_PREFIX", "audio-overlay-clips"),
		LeaseRetryBackoffBase:  envDuration("TTS_LEASE_RETRY_BACKOFF_BASE", 2*time.Second),
		LeaseRetryBackoffMax:   envDuration("TTS_LEASE_RETRY_BACKOFF_MAX", 30*time.Second),
		SampleMode:             envString("TTS_SAMPLE_MODE", "fixed"),
		DoSample:               envBool("TTS_DO_SAMPLE", false),
		RandomSeed:             envInt("TTS_RANDOM_SEED", 0),
		MaxNewFrames:           envInt("TTS_MAX_NEW_FRAMES", 375),
		MP3BitrateKbps:         envInt("TTS_MP3_BITRATE_KBPS", 128),
	}
}

// APIToken returns the effective bearer token: TTS_API_TOKEN wins, with the
// deprecated TTS_API_SECRET as a fallback. Empty means auth is disabled.
func (c Config) APIToken() string {
	if token := strings.TrimSpace(c.TTSAPIToken); token != "" {
		return token
	}
	return strings.TrimSpace(c.TTSAPISecret)
}

func envString(name string, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	return fallback
}

func envBool(name string, fallback bool) bool {
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		return fallback
	}
	parsed, err := strconv.ParseBool(value)
	if err != nil {
		return fallback
	}
	return parsed
}

func envInt(name string, fallback int) int {
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		return fallback
	}
	parsed, err := strconv.Atoi(value)
	if err != nil {
		return fallback
	}
	return parsed
}

func envDuration(name string, fallback time.Duration) time.Duration {
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		return fallback
	}
	parsed, err := time.ParseDuration(value)
	if err == nil {
		return parsed
	}
	if seconds, convErr := strconv.Atoi(value); convErr == nil {
		return time.Duration(seconds) * time.Second
	}
	return fallback
}
