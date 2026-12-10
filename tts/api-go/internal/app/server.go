package app

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// errPendingObjectDeletion is returned by deleteJob when the object-store delete
// failed (and the job's Redis state was intentionally preserved). Callers that
// surface this to HTTP clients should respond 202 with pendingObject=true.
var errPendingObjectDeletion = errors.New("object deletion pending")

var (
	jobsCreatedTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "gamma_tts_jobs_created_total",
		Help: "Total async TTS jobs created.",
	})
	jobsDeletedTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "gamma_tts_jobs_deleted_total",
		Help: "Total TTS jobs deleted or expired.",
	})
	jobsRequeuedTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "gamma_tts_jobs_requeued_total",
		Help: "Total TTS jobs requeued after lease recovery.",
	})
	cleanupRunsTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "gamma_tts_cleanup_runs_total",
		Help: "Total backup cleanup loop executions.",
	})
	queueDepthGauge = prometheus.NewGaugeVec(prometheus.GaugeOpts{
		Name: "gamma_tts_queue_depth",
		Help: "Approximate queue depth per priority lane.",
	}, []string{"lane"})
)

func init() {
	prometheus.MustRegister(jobsCreatedTotal, jobsDeletedTotal, jobsRequeuedTotal, cleanupRunsTotal, queueDepthGauge)
}

type Server struct {
	cfg         Config
	store       *RedisStore
	objectStore *ObjectStore
	voices      *VoiceRegistry
	router      *gin.Engine
}

// maxRequestBodyBytes caps every request body (INF-24). The largest legitimate
// body is a CreateJobRequest whose text is capped at TTS_MAX_TEXT_LENGTH
// (default 3000) — 64 KiB leaves ample headroom for JSON escaping while
// stopping a client from streaming an unbounded body into the JSON decoder.
const maxRequestBodyBytes int64 = 64 << 10

// limitRequestBody wraps every request body in http.MaxBytesReader (INF-24).
func limitRequestBody(limit int64) gin.HandlerFunc {
	return func(c *gin.Context) {
		if c.Request.Body != nil {
			c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, limit)
		}
		c.Next()
	}
}

// objectStoreHealthcheck runs the read-only bucket probe by default and the
// write+delete deep probe when /readyz?deep=1 is requested (T16). Keeping this
// as a small helper avoids branching the readiness handler inline.
func (s *Server) objectStoreHealthcheck(c *gin.Context) error {
	if c.Query("deep") == "1" {
		return s.objectStore.DeepHealthcheck(c.Request.Context())
	}
	return s.objectStore.Healthcheck(c.Request.Context())
}

func NewServer(ctx context.Context, cfg Config) (*Server, error) {
	store, err := NewRedisStore(cfg)
	if err != nil {
		return nil, err
	}
	if err := store.Ping(ctx); err != nil {
		return nil, fmt.Errorf("connect redis: %w", err)
	}
	objectStore, err := NewObjectStore(ctx, cfg)
	if err != nil {
		return nil, err
	}
	voices, err := NewVoiceRegistry(cfg.VoiceManifestPath)
	if err != nil {
		return nil, err
	}

	gin.SetMode(gin.ReleaseMode)
	router := gin.New()
	router.Use(gin.Logger(), gin.Recovery(), limitRequestBody(maxRequestBodyBytes))

	server := &Server{
		cfg:         cfg,
		store:       store,
		objectStore: objectStore,
		voices:      voices,
		router:      router,
	}
	server.registerRoutes()
	return server, nil
}

func (s *Server) RunBackgroundLoops(ctx context.Context) {
	go s.cleanupExpiredJobsLoop(ctx)
	go s.recoverExpiredLeasesLoop(ctx)
	go s.refreshQueueDepthLoop(ctx)
}

func (s *Server) Handler() http.Handler {
	return s.router
}

func (s *Server) registerRoutes() {
	s.router.GET("/healthz", s.handleHealthz)
	s.router.GET("/readyz", s.handleReadyz)
	// All remaining routes require the shared bearer token (D3/T9).
	// /healthz and /readyz are intentionally left ungated for k8s probes.
	gated := s.router.Group("", s.authMiddleware())
	gated.GET("/metrics", gin.WrapH(promhttp.Handler()))
	gated.GET("/tts/voices", s.handleListVoices)
	gated.GET("/tts/voices/:voiceId/preview", s.handleVoicePreview)
	gated.POST("/tts/jobs", s.handleCreateJob)
	gated.GET("/tts/jobs/:jobId", s.handleGetJob)
	gated.PATCH("/tts/jobs/:jobId/priority", s.handleUpdatePriority)
	gated.GET("/tts/jobs/:jobId/artifact", s.handleGetArtifact)
	gated.DELETE("/tts/jobs/:jobId", s.handleDeleteJob)
	gated.DELETE("/tts/rooms/:roomId/artifacts", s.handleDeleteRoomArtifacts)
}

// authMiddleware enforces the shared bearer token (D3/T9). The token comes
// from TTS_API_TOKEN (falling back to the deprecated TTS_API_SECRET); when it
// is empty auth is skipped (dev mode — main.go logs a startup warning).
// /healthz and /readyz are routed outside the gated group and stay public for
// k8s probes. Comparison uses constant time to avoid timing leaks.
func (s *Server) authMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		if !s.requestAuthorized(c) {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "unauthorized"})
			return
		}
		c.Next()
	}
}

// requestAuthorized reports whether the request carries the shared bearer
// token (always true when auth is disabled in dev mode).
func (s *Server) requestAuthorized(c *gin.Context) bool {
	secret := s.cfg.APIToken()
	if secret == "" {
		return true
	}
	const prefix = "Bearer "
	header := c.GetHeader("Authorization")
	if !strings.HasPrefix(header, prefix) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(header[len(prefix):]), []byte(secret)) == 1
}

func (s *Server) handleHealthz(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{"status": "ok", "time": time.Now().UTC()})
}

func (s *Server) handleReadyz(c *gin.Context) {
	// INF-24: the deep probe writes and deletes an object (Class A writes) on
	// every call. /readyz stays public for kubelet probes, but the deep
	// variant requires the bearer token so an anonymous caller cannot use it
	// to hammer the object store.
	if c.Query("deep") == "1" && !s.requestAuthorized(c) {
		c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "unauthorized"})
		return
	}
	if err := s.voices.RefreshIfChanged(); err != nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"ready": false, "error": err.Error()})
		return
	}
	if err := s.store.Ping(c.Request.Context()); err != nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"ready": false, "error": err.Error()})
		return
	}
	if err := s.objectStoreHealthcheck(c); err != nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"ready": false, "error": err.Error()})
		return
	}
	if ok, reason := s.voices.Readiness(s.cfg.RequireCustomVoicePack); !ok {
		c.JSON(http.StatusServiceUnavailable, gin.H{"ready": false, "error": reason})
		return
	}
	workerHeartbeats, err := s.store.ListWorkerHeartbeats(c.Request.Context())
	if err != nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"ready": false, "error": err.Error()})
		return
	}
	if s.cfg.RequireWorkerReady {
		// T37: judge freshness from Redis's own key TTL (clock-independent)
		// instead of `time.Since(UpdatedAt) > MaxAge`, which flaps readiness
		// when the API and worker clocks skew. Fall back to the wall-clock
		// check only when the TTL wasn't captured.
		workerFresh := false
		for _, b := range workerHeartbeats {
			if b.RemainingTTL > 0 ||
				(b.RemainingTTL == 0 && time.Since(b.UpdatedAt) <= s.cfg.WorkerHeartbeatMaxAge) {
				workerFresh = true
				break
			}
		}
		if len(workerHeartbeats) == 0 || !workerFresh {
			c.JSON(http.StatusServiceUnavailable, gin.H{"ready": false, "error": "no healthy worker heartbeat detected"})
			return
		}
	}
	c.JSON(http.StatusOK, gin.H{
		"ready":             true,
		"availableVoices":   len(filterAvailableVoices(s.voices.List())),
		"workerHeartbeats":  workerHeartbeats,
		"retention":         s.cfg.Retention.String(),
		"cleanupInterval":   s.cfg.CleanupInterval.String(),
		"voicePackRequired": s.cfg.RequireCustomVoicePack,
	})
}

func (s *Server) handleListVoices(c *gin.Context) {
	if err := s.voices.RefreshIfChanged(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"voices": s.voices.List()})
}

// handleVoicePreview serves a voice's curated preview clip (manifest
// `previewPath`, see tts/voices/previews/). 404 means the voice has none and
// the caller should synthesise a preview through the job flow instead.
func (s *Server) handleVoicePreview(c *gin.Context) {
	if err := s.voices.RefreshIfChanged(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	path, ok := s.voices.PreviewFile(c.Param("voiceId"))
	if !ok {
		c.JSON(http.StatusNotFound, gin.H{"error": "no curated preview for this voice"})
		return
	}
	file, err := os.Open(path)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "no curated preview for this voice"})
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "no curated preview for this voice"})
		return
	}
	c.Header("Content-Type", previewContentType(path))
	c.Header("Cache-Control", "private, max-age=3600")
	http.ServeContent(c.Writer, c.Request, filepath.Base(path), info.ModTime(), file)
}

// previewContentType maps a curated preview clip's extension to its MIME type.
func previewContentType(path string) string {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".wav":
		return "audio/wav"
	case ".ogg", ".oga", ".opus":
		return "audio/ogg"
	case ".m4a", ".mp4", ".aac":
		return "audio/mp4"
	case ".webm":
		return "audio/webm"
	default:
		return "audio/mpeg"
	}
}

func (s *Server) handleCreateJob(c *gin.Context) {
	if err := s.voices.RefreshIfChanged(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	var req CreateJobRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	text := normalizeTTSInput(req.Text)
	if text == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "text is required"})
		return
	}
	// T10 — text length cap. Avoid a single abusive request burning the
	// monthly Azure char quota (and MinIO write quota).
	if s.cfg.MaxTextLength > 0 && len(text) > s.cfg.MaxTextLength {
		c.JSON(http.StatusBadRequest, gin.H{"error": "text too long"})
		return
	}

	voice, err := s.voices.ResolveAvailable(req.VoicePresetID)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	// T11 — reject `.`/`..` / path-segment-bearing ids BEFORE building the key
	// so a roomID of ".." can't escape the news-broadcast/ prefix.
	if !validateObjectSegment(req.RoomID) || !validateObjectSegment(req.RoundID) || !validateObjectSegment(req.PlayerID) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid room/round/player id"})
		return
	}

	if strings.TrimSpace(req.RoomID) == "" || strings.TrimSpace(req.RoundID) == "" || strings.TrimSpace(req.PlayerID) == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "roomId, roundId, playerId, and voicePresetId are required"})
		return
	}

	// T23 — include Locale and the server-wide synthesis config
	// (sample_mode/do_sample/random_seed/max_new_frames/mp3_bitrate) so two
	// jobs with identical text+voice but different config don't collide to a
	// single artifact. Locale is per-job; the rest come from server env and
	// mirror the worker's TTS_SAMPLE_MODE/TTS_DO_SAMPLE/TTS_RANDOM_SEED/
	// TTS_MAX_NEW_FRAMES/TTS_MP3_BITRATE_KBPS. Existing hashes won't match
	// new ones, but dedup is per-deployment so this is backward-compatible.
	contentHash := jobContentHash(s.cfg, req.RoomID, text, voice.ID, req.Locale)
	idempotencyKey := strings.TrimSpace(req.IdempotencyKey)
	ctx := c.Request.Context()

	// T15 — idempotency key lookup (before dedup). A transient client timeout
	// must not create a duplicate job; if we already accepted one under this
	// key, return it.
	if idempotencyKey != "" {
		existingID, lerr := s.store.LookupJobByIdempotencyKey(ctx, idempotencyKey)
		if lerr == nil && existingID != "" {
			if existing, jerr := s.store.LoadJob(ctx, existingID); jerr == nil && existing != nil {
				c.JSON(http.StatusOK, existing)
				return
			}
			// Stale index entry — referenced job is gone/expired. Drop it.
			_ = s.store.DeleteIdempotencyIndex(ctx, idempotencyKey)
		}
	}

	// T1 — content-hash dedup. If a live ready/queued/processing job already
	// exists for this (text, voice, model) tuple, return it instead of
	// re-synthesizing (HTTP 200, not 202).
	existingID, lerr := s.store.LookupJobByContentHash(ctx, contentHash)
	if lerr == nil && existingID != "" {
		if existing, jerr := s.store.LoadJob(ctx, existingID); jerr == nil && existing != nil {
			if existing.Status == JobStatusReady || existing.Status == JobStatusQueued || existing.Status == JobStatusProcessing {
				// Point the idempotency key at the reused job so later retries
				// under the same key resolve here too.
				if idempotencyKey != "" {
					_ = s.store.SetIdempotencyIndex(ctx, idempotencyKey, existing.ID)
				}
				c.JSON(http.StatusOK, existing)
				return
			}
		}
		// Stale: referenced job gone/expired/failed. Drop the index and proceed.
		_ = s.store.DeleteContentHashIndex(ctx, contentHash)
	}

	now := time.Now().UTC()
	jobID := uuid.NewString()
	priority := normalizePriority(req.Priority)
	artifactKey := buildArtifactKey(req.RoomID, req.RoundID, req.PlayerID, jobID, "mp3")
	job := &Job{
		ID:                jobID,
		RoomID:            strings.TrimSpace(req.RoomID),
		RoundID:           strings.TrimSpace(req.RoundID),
		PlayerID:          strings.TrimSpace(req.PlayerID),
		Locale:            firstNonEmpty(strings.TrimSpace(req.Locale), "en"),
		VoicePresetID:     voice.ID,
		VoiceEngineName:   voice.EngineVoiceName,
		VoiceSource:       voice.Source,
		Text:              text,
		Priority:          priority,
		Status:            JobStatusQueued,
		ArtifactKey:       artifactKey,
		MimeType:          "audio/mpeg",
		EstimatedSpeechMs: req.EstimatedSpeechMs,
		ContentHash:       contentHash,
		IdempotencyKey:    idempotencyKey,
		ModelVersion:      s.cfg.ModelVersion,
		CreatedAt:         now,
		UpdatedAt:         now,
		ExpiresAt:         now.Add(s.cfg.Retention),
	}

	if err := s.store.CreateJob(ctx, job); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	jobsCreatedTotal.Inc()

	// Best-effort index writes (SET NX, first writer wins). Failures here do
	// not affect the job — they only reduce future dedup/idempotency hits.
	if idempotencyKey != "" {
		_ = s.store.SetIdempotencyIndex(ctx, idempotencyKey, job.ID)
	}
	_ = s.store.SetContentHashIndex(ctx, contentHash, job.ID)

	c.JSON(http.StatusAccepted, job)
}

func (s *Server) handleGetJob(c *gin.Context) {
	job, err := s.store.LoadJob(c.Request.Context(), c.Param("jobId"))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if job == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "job not found"})
		return
	}
	c.JSON(http.StatusOK, job)
}

func (s *Server) handleUpdatePriority(c *gin.Context) {
	jobID := c.Param("jobId")
	// Load first to 404 cheaply before invoking the CAS. The CAS itself also
	// handles a gone job, but this keeps the 404 path independent of Redis
	// script behavior.
	if existing, err := s.store.LoadJob(c.Request.Context(), jobID); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	} else if existing == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "job not found"})
		return
	}
	var req UpdatePriorityRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	priority := normalizePriority(req.Priority)
	// T31 — CAS the priority patch. Only queued/failed_retryable jobs are
	// moved between lanes (preserving the existing runAt so a failed_retryable
	// job's exponential backoff is NOT reset); processing/ready/failed_final/
	// expired jobs only have their Priority field updated, never Status/Lease.
	if ok, err := s.store.UpdatePriorityCAS(c.Request.Context(), jobID, priority, time.Now().UTC()); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	} else if !ok {
		// Job disappeared between the load above and the CAS.
		c.JSON(http.StatusNotFound, gin.H{"error": "job not found"})
		return
	}
	// T29 — return a fresh LoadJob so the caller sees persisted state, not the
	// in-memory snapshot (the CAS may have preserved a scheduled runAt the
	// caller needs to observe).
	fresh, err := s.store.LoadJob(c.Request.Context(), jobID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if fresh == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "job not found"})
		return
	}
	c.JSON(http.StatusOK, fresh)
}

func (s *Server) handleGetArtifact(c *gin.Context) {
	job, err := s.store.LoadJob(c.Request.Context(), c.Param("jobId"))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if job == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "job not found"})
		return
	}
	if job.Status != JobStatusReady || strings.TrimSpace(job.ArtifactKey) == "" {
		c.JSON(http.StatusConflict, gin.H{"error": "artifact is not ready"})
		return
	}
	object, info, err := s.objectStore.GetObject(c.Request.Context(), job.ArtifactKey)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	defer object.Close()
	c.Header("Content-Type", firstNonEmpty(info.ContentType, job.MimeType, "audio/mpeg"))
	c.Header("Cache-Control", "private, max-age=7200, immutable")
	// T4 — use http.ServeContent so Content-Length, ranges, Last-Modified and
	// (crucially) mid-read errors are handled by the standard handler. The
	// previous io.Copy ignored read errors after 200+Content-Length were sent,
	// so a delete-between-Stat-and-Copy or a mid-read failure produced a 200
	// with a truncated body that the Node client played as corrupt audio. A
	// logging reader surfaces truncation in the server logs.
	name := filepath.Base(job.ArtifactKey)
	http.ServeContent(c.Writer, c.Request, name, info.LastModified, &loggingReadSeeker{src: object, ctx: c.Request.Context(), key: job.ArtifactKey})
}

// loggingReadSeeker wraps a minio.Object ReadSeeker so read errors that occur
// after http.ServeContent has started streaming are at least visible in the
// server logs (ServeContent can't return them to the caller once headers are
// written). Reads are passed through unchanged.
type loggingReadSeeker struct {
	src io.ReadSeeker
	ctx context.Context
	key string
}

func (l *loggingReadSeeker) Read(p []byte) (int, error) {
	n, err := l.src.Read(p)
	if err != nil && err != io.EOF {
		// Best-effort log — don't replace the real error.
		fmt.Printf("tts artifact stream read error key=%s: %v\n", l.key, err)
	}
	return n, err
}

func (l *loggingReadSeeker) Seek(offset int64, whence int) (int64, error) {
	return l.src.Seek(offset, whence)
}

func (s *Server) handleDeleteJob(c *gin.Context) {
	job, err := s.store.LoadJob(c.Request.Context(), c.Param("jobId"))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if job == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "job not found"})
		return
	}
	if deleted, err := s.deleteJob(c.Request.Context(), job); err != nil {
		if errors.Is(err, errPendingObjectDeletion) {
			// Object delete failed; Redis state preserved for retry. Caller
			// can poll again — the pending sweep will finish the delete.
			c.JSON(http.StatusAccepted, gin.H{"deleted": false, "pendingObject": true, "jobId": job.ID})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	} else if deleted {
		c.JSON(http.StatusOK, gin.H{"deleted": true, "jobId": job.ID})
		return
	}
	// deleted == false with no error: nothing to remove (defensive path).
	c.JSON(http.StatusOK, gin.H{"deleted": false, "jobId": job.ID})
}

func (s *Server) handleDeleteRoomArtifacts(c *gin.Context) {
	roomID := strings.TrimSpace(c.Param("roomId"))
	jobIDs, err := s.store.ListRoomJobIDs(c.Request.Context(), roomID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	deleted := make([]string, 0, len(jobIDs))
	pendingCount := 0
	// T21 — surface LoadJob/redis errors so the caller can see failed/pending
	// deletes instead of a silent best-effort success. Keep best-effort: one
	// failure does not abort the room delete.
	failedCount := 0
	failedJobIDs := make([]string, 0)
	for _, jobID := range jobIDs {
		job, err := s.store.LoadJob(c.Request.Context(), jobID)
		if err != nil {
			failedCount++
			failedJobIDs = append(failedJobIDs, jobID)
			continue
		}
		if job == nil {
			// Already gone — not a failure.
			continue
		}
		deletedNow, derr := s.deleteJob(c.Request.Context(), job)
		if deletedNow {
			deleted = append(deleted, job.ID)
			continue
		}
		// Best-effort: keep going. Count pending object-deletes separately so
		// the caller knows which rooms still have object-store orphans.
		if derr != nil && errors.Is(derr, errPendingObjectDeletion) {
			pendingCount++
			continue
		}
		// Other redis/object errors: record as a failure but keep going.
		failedCount++
		failedJobIDs = append(failedJobIDs, job.ID)
	}
	c.JSON(http.StatusOK, DeleteRoomArtifactsResponse{
		RoomID:       roomID,
		DeletedJobs:  deleted,
		Count:        len(deleted),
		PendingCount: pendingCount,
		FailedCount:  failedCount,
		FailedJobIDs: failedJobIDs,
	})
}

func (s *Server) cleanupExpiredJobsLoop(ctx context.Context) {
	ticker := time.NewTicker(s.cfg.CleanupInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			cleanupRunsTotal.Inc()
			now := time.Now().UTC()
			s.runCleanupTick(ctx, now, 200, true)
			// T5 — drain any pending object-deletions left over from a previous
			// tick (object delete failed but Redis state was preserved).
			s.pendingObjectDeletionRetry(ctx)
		}
	}
}

// runCleanupTick processes up to `limit` expired-job IDs in one tick. T30: when
// a job key has been evicted under maxmemory-policy allkeys-lru the ZSET member
// survives; such stale members have the oldest scores and are returned first
// every tick, consuming the cap and starving real expired jobs. We reap them
// with ZRem. When the entire batch was stale (staleCount == limit == batch
// size) the ZSET likely holds more dead members than the per-tick cap, so we
// drain one larger follow-up batch — 200 stays the safe default.
func (s *Server) runCleanupTick(ctx context.Context, now time.Time, limit int64, allowDrain bool) {
	jobIDs, err := s.store.ListExpiredJobIDs(ctx, now, limit)
	if err != nil {
		return
	}
	staleCount := 0
	for _, jobID := range jobIDs {
		job, err := s.store.LoadJob(ctx, jobID)
		if err != nil {
			continue
		}
		if job == nil {
			// T30 — job key gone; reap the stale :expiries member.
			_ = s.store.RemoveFromExpiries(ctx, jobID)
			staleCount++
			continue
		}
		if now.Before(job.ExpiresAt) {
			continue
		}
		_, _ = s.deleteJob(ctx, job)
	}
	if allowDrain && limit > 0 && staleCount == int(limit) && len(jobIDs) == int(limit) {
		s.runCleanupTick(ctx, now, limit*4, false)
	}
}

// pendingObjectDeletionRetry drains the pending-object-deletion set and
// retries deleteJob for each entry. Succeeds once the object is gone (or
// NoSuchKey, which DeleteObject now treats as success). On success the job's
// Redis state is removed and the pending entry is cleared.
func (s *Server) pendingObjectDeletionRetry(ctx context.Context) {
	pending, err := s.store.ListPendingObjectDeletions(ctx)
	if err != nil {
		return
	}
	for _, jobID := range pending {
		job, err := s.store.LoadJob(ctx, jobID)
		if err != nil || job == nil {
			// Job already gone (e.g. manually deleted). Drop the stale entry.
			_ = s.store.RemovePendingObjectDeletion(ctx, jobID)
			continue
		}
		if _, err := s.deleteJob(ctx, job); err == nil {
			// deleteJob already removed the pending entry on full success.
		}
	}
}

func (s *Server) recoverExpiredLeasesLoop(ctx context.Context) {
	ticker := time.NewTicker(s.cfg.LeaseRecoveryInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			now := time.Now().UTC()
			s.runLeaseRecoveryTick(ctx, now, 200, true)
		}
	}
}

// runLeaseRecoveryTick reclaims expired leases. T18: the transition is a CAS
// — we only requeue/failed_final a job whose stored state is still
// `processing` with the same lease we observed. If the worker's mark_ready
// landed in the meantime the job is left `ready` (no resurrection / no
// re-synthesis). T7: the requeue backoff uses the SAME exponential policy as
// the worker (min(max, base * 2^(retryCount-1))) via LeaseRetryBackoffBase/
// Max, and a lease expiry counts as one retry (RetryCount++ once here). T30:
// a missing job key (evicted) is reaped from the :leases ZSET so it doesn't
// starve real leases out of the cap.
func (s *Server) runLeaseRecoveryTick(ctx context.Context, now time.Time, limit int64, allowDrain bool) {
	jobIDs, err := s.store.ListExpiredLeaseJobIDs(ctx, now, limit)
	if err != nil {
		return
	}
	staleCount := 0
	for _, jobID := range jobIDs {
		job, err := s.store.LoadJob(ctx, jobID)
		if err != nil {
			continue
		}
		if job == nil {
			// T30 — job key gone; reap the stale :leases member.
			_ = s.store.ClearLease(ctx, jobID)
			staleCount++
			continue
		}
		if job.LeaseExpiresAt == nil || now.Before(*job.LeaseExpiresAt) {
			continue
		}
		if job.Status != JobStatusProcessing {
			// The worker moved the job on (ready/failed_final/expired) and
			// already cleared the :leases entry; clear idempotently.
			_ = s.store.ClearLease(ctx, job.ID)
			continue
		}
		// Capture the lease we're recovering for the CAS comparison.
		expectedOwner := job.LeaseOwner
		expectedExpiresAt := job.LeaseExpiresAt
		// T7 — count the lease expiry as one retry and apply the worker's
		// exponential backoff (lease loss is a distinct failure type from a
		// processing failure, but they share the single RetryCount field by
		// design — see config.go).
		job.RetryCount++
		job.LeaseOwner = ""
		job.LeaseExpiresAt = nil
		job.UpdatedAt = now

		if job.RetryCount > s.cfg.MaxRetries {
			job.Status = JobStatusFailedFinal
			job.Error = "lease expired too many times"
			payload, mErr := json.Marshal(job)
			if mErr != nil {
				continue
			}
			if ok, _ := s.store.CompareAndRequeue(ctx, job.ID, expectedOwner, expectedExpiresAt, payload, job.Priority, time.Time{}, false); ok {
				jobsRequeuedTotal.Inc()
			}
			continue
		}

		runAt := now.Add(leaseRetryBackoff(job.RetryCount, s.cfg))
		job.Status = JobStatusQueued
		job.Error = "lease expired, job requeued"
		payload, mErr := json.Marshal(job)
		if mErr != nil {
			continue
		}
		if ok, _ := s.store.CompareAndRequeue(ctx, job.ID, expectedOwner, expectedExpiresAt, payload, job.Priority, runAt, true); ok {
			jobsRequeuedTotal.Inc()
		}
	}
	if allowDrain && limit > 0 && staleCount == int(limit) && len(jobIDs) == int(limit) {
		s.runLeaseRecoveryTick(ctx, now, limit*4, false)
	}
}

// leaseRetryBackoff returns the exponential requeue delay for a lease
// expiry, matching the worker's policy: min(max, base * 2^(retryCount-1)).
// retryCount is the post-increment value (>=1). T7.
func leaseRetryBackoff(retryCount int, cfg Config) time.Duration {
	if retryCount < 1 {
		retryCount = 1
	}
	base := cfg.LeaseRetryBackoffBase
	if base <= 0 {
		base = 2 * time.Second
	}
	max := cfg.LeaseRetryBackoffMax
	if max <= 0 {
		max = 30 * time.Second
	}
	shift := retryCount - 1
	if shift > 30 {
		shift = 30 // avoid overflow on absurd retry counts
	}
	delay := base * time.Duration(int64(1)<<uint(shift))
	if delay > max || delay < 0 {
		return max
	}
	return delay
}

func (s *Server) refreshQueueDepthLoop(ctx context.Context) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			// T22 — ZCount with score (-inf, now] so only currently-runnable
			// jobs are counted. ZCard would include future-scheduled
			// failed_retryable retries as "runnable", misleadings autoscaling.
			now := time.Now().UTC()
			for _, lane := range []JobPriority{PriorityBlocker, PriorityNext, PriorityBackground} {
				depth, err := s.store.QueueDepth(ctx, lane, now)
				if err == nil {
					queueDepthGauge.WithLabelValues(string(lane)).Set(float64(depth))
				}
			}
		}
	}
}

// deleteJob removes the object-store artifact AND the Redis job state in an
// order that never orphans a file with no record (T5). If the object delete
// fails (with any error other than NoSuchKey, which DeleteObject already
// converts to nil), the Redis job is preserved and the jobID is added to the
// pending-object-deletion set so the sweep can retry. Returns (true, nil) on
// full delete; (false, errPendingObjectDeletion) when the object delete is
// pending; (false, err) for Redis failures.
func (s *Server) deleteJob(ctx context.Context, job *Job) (bool, error) {
	if job == nil {
		return false, nil
	}
	if err := s.objectStore.DeleteObject(ctx, job.ArtifactKey); err != nil {
		// Object delete failed (non-NoSuchKey). Preserve Redis state so the
		// sweep can retry; record it on the pending set.
		_ = s.store.AddPendingObjectDeletion(ctx, job.ID)
		return false, fmt.Errorf("%w: %v", errPendingObjectDeletion, err)
	}
	if err := s.store.DeleteJob(ctx, job); err != nil {
		return false, err
	}
	// Best-effort cleanup of the dedup/idempotency indices now that the job
	// is gone, so stale entries don't point at a dead jobID forever.
	_ = s.store.DeleteContentHashIndex(ctx, job.ContentHash)
	if strings.TrimSpace(job.IdempotencyKey) != "" {
		_ = s.store.DeleteIdempotencyIndex(ctx, job.IdempotencyKey)
	}
	_ = s.store.RemovePendingObjectDeletion(ctx, job.ID)
	jobsDeletedTotal.Inc()
	return true, nil
}

func normalizePriority(value string) JobPriority {
	switch strings.TrimSpace(value) {
	case string(PriorityBlocker):
		return PriorityBlocker
	case string(PriorityNext):
		return PriorityNext
	default:
		return PriorityBackground
	}
}

var multiSpaceRegex = regexp.MustCompile(`\s+`)

func normalizeTTSInput(value string) string {
	normalized := strings.TrimSpace(value)
	normalized = multiSpaceRegex.ReplaceAllString(normalized, " ")
	normalized = collapseRepeatedPunctuation(normalized)
	return strings.TrimSpace(normalized)
}

func collapseRepeatedPunctuation(value string) string {
	if value == "" {
		return ""
	}

	var builder strings.Builder
	builder.Grow(len(value))

	var prev rune
	for i, current := range value {
		if i > 0 && current == prev && isCollapsiblePunctuation(current) {
			continue
		}
		builder.WriteRune(current)
		prev = current
	}

	return builder.String()
}

func isCollapsiblePunctuation(value rune) bool {
	switch value {
	case '!', '?', '.', ',':
		return true
	default:
		return false
	}
}

func buildArtifactKey(roomID string, roundID string, playerID string, jobID string, extension string) string {
	segments := []string{
		"news-broadcast",
		safeObjectSegment(roomID),
		safeObjectSegment(roundID),
		safeObjectSegment(playerID),
		safeObjectSegment(jobID),
		fmt.Sprintf("final.%s", extension),
	}
	return filepath.ToSlash(filepath.Join(segments...))
}

var unsafePathRegex = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)

// validateObjectSegment rejects ids that, after trimming, are "." or ".." or
// contain a path separator (T11). safeObjectSegment still sanitizes such
// values for the rest of the key, but we surface a 400 in handleCreateJob
// BEFORE building the key so a roomID of ".." can't escape the
// news-broadcast/ prefix via filepath.Join collapsing.
func validateObjectSegment(value string) bool {
	trimmed := strings.TrimSpace(value)
	if trimmed == "." || trimmed == ".." {
		return false
	}
	if strings.ContainsAny(trimmed, "/\\") {
		return false
	}
	return true
}

func safeObjectSegment(value string) string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return "unknown"
	}
	return unsafePathRegex.ReplaceAllString(trimmed, "_")
}

// jobContentHash is the dedup key for a synthesis request (T1/T23).
//
// INF-20: the room ID is part of the key, so dedup only ever shares a job
// WITHIN a room. Jobs and their artifacts are room-scoped (the artifact key
// embeds the room, and DELETE /tts/rooms/:roomId/artifacts deletes every job
// the room references); sharing one job across rooms meant room A's teardown
// deleted the audio room B was still playing.
func jobContentHash(cfg Config, roomID, text, voiceID, locale string) string {
	return hashContent(
		strings.TrimSpace(roomID),
		text,
		voiceID,
		cfg.ModelVersion,
		strings.TrimSpace(locale),
		cfg.SampleMode,
		strconv.FormatBool(cfg.DoSample),
		strconv.Itoa(cfg.RandomSeed),
		strconv.Itoa(cfg.MaxNewFrames),
		strconv.Itoa(cfg.MP3BitrateKbps),
	)
}

func hashContent(parts ...string) string {
	h := sha256.New()
	for _, part := range parts {
		_, _ = h.Write([]byte(part))
		_, _ = h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))
}

func filterAvailableVoices(voices []VoicePreset) []VoicePreset {
	filtered := make([]VoicePreset, 0, len(voices))
	for _, voice := range voices {
		if voice.Available {
			filtered = append(filtered, voice)
		}
	}
	return filtered
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}
