package app

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

type RedisStore struct {
	client *redis.Client
	prefix string

	// T18 — lease-recovery CAS. Atomically transitions a job from
	// `processing` to a caller-prepared next state (queued requeue or
	// failed_final) only when the stored job is still `processing` AND its
	// lease still matches the values we observed when we decided to recover.
	// Without this, the server's Load→Save window can resurrect a job the
	// worker already marked `ready` (re-synthesis + object overwrite).
	compareAndRequeueScript *redis.Script

	// T31 — priority-update CAS. Patches the stored Priority field and, only
	// when the stored status is still queued/failed_retryable, atomically
	// moves the member between lane queues preserving the existing score
	// (i.e. the worker's scheduled exponential backoff runAt). For
	// processing/ready/failed_final/expired jobs it only patches the Priority
	// field — it never touches Status/Lease/queue — so a concurrent
	// mark_ready can't be clobbered with a stale `processing` snapshot that
	// would otherwise stick the job "processing" forever.
	updatePriorityScript *redis.Script
}

// NewRedisStore parses cfg.RedisURL and returns a store backed by it. T34:
// a malformed REDIS_URL is a hard error — previously the fallback
// `TrimPrefix(redis://)` silently dropped auth/db/TLS and could dial a
// literal `rediss://…` address. Startup must fail loudly with the parse
// error.
func NewRedisStore(cfg Config) (*RedisStore, error) {
	options, err := redis.ParseURL(cfg.RedisURL)
	if err != nil {
		return nil, fmt.Errorf("parse REDIS_URL %q: %w", cfg.RedisURL, err)
	}
	s := &RedisStore{
		client:                  redis.NewClient(options),
		prefix:                  cfg.RedisKeyPrefix,
		compareAndRequeueScript: redis.NewScript(compareAndRequeueLua),
		updatePriorityScript:    redis.NewScript(updatePriorityCASLua),
	}
	return s, nil
}

func (s *RedisStore) Client() *redis.Client {
	return s.client
}

func (s *RedisStore) Ping(ctx context.Context) error {
	return s.client.Ping(ctx).Err()
}

func (s *RedisStore) jobKey(jobID string) string {
	return fmt.Sprintf("%s:job:%s", s.prefix, jobID)
}

func (s *RedisStore) roomJobsKey(roomID string) string {
	return fmt.Sprintf("%s:room:%s:jobs", s.prefix, roomID)
}

func (s *RedisStore) queueKey(priority JobPriority) string {
	return fmt.Sprintf("%s:queue:%s", s.prefix, priority)
}

func (s *RedisStore) expiriesKey() string {
	return fmt.Sprintf("%s:expiries", s.prefix)
}

func (s *RedisStore) leasesKey() string {
	return fmt.Sprintf("%s:leases", s.prefix)
}

func (s *RedisStore) workerHeartbeatPattern() string {
	return fmt.Sprintf("%s:worker:heartbeat:*", s.prefix)
}

func (s *RedisStore) contentHashKey(hash string) string {
	return fmt.Sprintf("%s:hash:%s", s.prefix, hash)
}

func (s *RedisStore) idempotencyKey(key string) string {
	return fmt.Sprintf("%s:idem:%s", s.prefix, key)
}

func (s *RedisStore) pendingObjectDeletionsKey() string {
	return fmt.Sprintf("%s:pending-object-deletions", s.prefix)
}

// queueKeyIndex returns the KEYS position (2..4) of the queue key for the
// given priority within the CAS scripts' KEYS lists. The scripts receive
// [jobKey, queueBlocker, queueNext, queueBackground, ...] so blocker=2,
// next=3, background=4.
func queueKeyIndex(priority JobPriority) int {
	switch priority {
	case PriorityBlocker:
		return 2
	case PriorityNext:
		return 3
	default:
		return 4
	}
}

// LookupJobByContentHash returns the jobID indexed by content hash, or "" if
// none. The index is written with SET NX (first writer wins) and has no expiry;
// stale entries are cleaned up lazily by the caller on create and on delete.
func (s *RedisStore) LookupJobByContentHash(ctx context.Context, hash string) (string, error) {
	if strings.TrimSpace(hash) == "" {
		return "", nil
	}
	result, err := s.client.Get(ctx, s.contentHashKey(hash)).Result()
	if err != nil {
		if err == redis.Nil {
			return "", nil
		}
		return "", err
	}
	return result, nil
}

// SetContentHashIndex writes hash→jobID with SET NX (best-effort, first writer
// wins). A non-empty existing value pointing elsewhere is left untouched.
func (s *RedisStore) SetContentHashIndex(ctx context.Context, hash string, jobID string) error {
	if strings.TrimSpace(hash) == "" || strings.TrimSpace(jobID) == "" {
		return nil
	}
	return s.client.SetNX(ctx, s.contentHashKey(hash), jobID, 0).Err()
}

// DeleteContentHashIndex removes a (stale) content-hash index entry.
func (s *RedisStore) DeleteContentHashIndex(ctx context.Context, hash string) error {
	if strings.TrimSpace(hash) == "" {
		return nil
	}
	return s.client.Del(ctx, s.contentHashKey(hash)).Err()
}

// LookupJobByIdempotencyKey returns the jobID indexed by idempotency key, or ""
// if none. Same staleness contract as the content-hash index.
func (s *RedisStore) LookupJobByIdempotencyKey(ctx context.Context, key string) (string, error) {
	if strings.TrimSpace(key) == "" {
		return "", nil
	}
	result, err := s.client.Get(ctx, s.idempotencyKey(key)).Result()
	if err != nil {
		if err == redis.Nil {
			return "", nil
		}
		return "", err
	}
	return result, nil
}

// SetIdempotencyIndex writes key→jobID with SET NX (best-effort, first writer
// wins).
func (s *RedisStore) SetIdempotencyIndex(ctx context.Context, key string, jobID string) error {
	if strings.TrimSpace(key) == "" || strings.TrimSpace(jobID) == "" {
		return nil
	}
	return s.client.SetNX(ctx, s.idempotencyKey(key), jobID, 0).Err()
}

// DeleteIdempotencyIndex removes a (stale) idempotency-key index entry.
func (s *RedisStore) DeleteIdempotencyIndex(ctx context.Context, key string) error {
	if strings.TrimSpace(key) == "" {
		return nil
	}
	return s.client.Del(ctx, s.idempotencyKey(key)).Err()
}

// AddPendingObjectDeletion records a job whose object-store delete failed and
// whose Redis state must be preserved until the object is confirmed gone.
func (s *RedisStore) AddPendingObjectDeletion(ctx context.Context, jobID string) error {
	if strings.TrimSpace(jobID) == "" {
		return nil
	}
	return s.client.SAdd(ctx, s.pendingObjectDeletionsKey(), jobID).Err()
}

// ListPendingObjectDeletions returns the set of jobIDs awaiting object-delete retry.
func (s *RedisStore) ListPendingObjectDeletions(ctx context.Context) ([]string, error) {
	return s.client.SMembers(ctx, s.pendingObjectDeletionsKey()).Result()
}

// RemovePendingObjectDeletion drops a jobID from the pending set once its
// object delete (and Redis state delete) has completed.
func (s *RedisStore) RemovePendingObjectDeletion(ctx context.Context, jobID string) error {
	if strings.TrimSpace(jobID) == "" {
		return nil
	}
	return s.client.SRem(ctx, s.pendingObjectDeletionsKey(), jobID).Err()
}

func (s *RedisStore) SaveJob(ctx context.Context, job *Job) error {
	payload, err := json.Marshal(job)
	if err != nil {
		return fmt.Errorf("marshal job: %w", err)
	}
	pipe := s.client.TxPipeline()
	pipe.Set(ctx, s.jobKey(job.ID), payload, 0)
	pipe.ZAdd(ctx, s.expiriesKey(), redis.Z{Score: float64(job.ExpiresAt.UnixMilli()), Member: job.ID})
	_, err = pipe.Exec(ctx)
	if err != nil {
		return fmt.Errorf("save job: %w", err)
	}
	return nil
}

func (s *RedisStore) CreateJob(ctx context.Context, job *Job) error {
	payload, err := json.Marshal(job)
	if err != nil {
		return fmt.Errorf("marshal job: %w", err)
	}
	pipe := s.client.TxPipeline()
	pipe.Set(ctx, s.jobKey(job.ID), payload, 0)
	pipe.SAdd(ctx, s.roomJobsKey(job.RoomID), job.ID)
	pipe.ZAdd(ctx, s.expiriesKey(), redis.Z{Score: float64(job.ExpiresAt.UnixMilli()), Member: job.ID})
	pipe.ZAdd(ctx, s.queueKey(job.Priority), redis.Z{Score: float64(job.CreatedAt.UnixMilli()), Member: job.ID})
	_, err = pipe.Exec(ctx)
	if err != nil {
		return fmt.Errorf("create job: %w", err)
	}
	return nil
}

func (s *RedisStore) LoadJob(ctx context.Context, jobID string) (*Job, error) {
	payload, err := s.client.Get(ctx, s.jobKey(jobID)).Result()
	if err != nil {
		if err == redis.Nil {
			return nil, nil
		}
		return nil, fmt.Errorf("load job: %w", err)
	}
	var job Job
	if err := json.Unmarshal([]byte(payload), &job); err != nil {
		return nil, fmt.Errorf("decode job payload: %w", err)
	}
	return &job, nil
}

// RemoveFromQueues removes the job from all three priority-lane queues in a
// single atomic TxPipeline.
func (s *RedisStore) RemoveFromQueues(ctx context.Context, jobID string) error {
	pipe := s.client.TxPipeline()
	pipe.ZRem(ctx, s.queueKey(PriorityBlocker), jobID)
	pipe.ZRem(ctx, s.queueKey(PriorityNext), jobID)
	pipe.ZRem(ctx, s.queueKey(PriorityBackground), jobID)
	_, err := pipe.Exec(ctx)
	return err
}

// EnqueueJob atomically removes the job from every priority lane and adds it
// to the target lane with the given runAt score. T17: the remove+add is a
// single TxPipeline so a drop between the two round-trips can't leave the job
// in no queue (stuck, no lease to expire) until ExpiresAt cleanup.
func (s *RedisStore) EnqueueJob(ctx context.Context, jobID string, priority JobPriority, runAt time.Time) error {
	pipe := s.client.TxPipeline()
	pipe.ZRem(ctx, s.queueKey(PriorityBlocker), jobID)
	pipe.ZRem(ctx, s.queueKey(PriorityNext), jobID)
	pipe.ZRem(ctx, s.queueKey(PriorityBackground), jobID)
	pipe.ZAdd(ctx, s.queueKey(priority), redis.Z{Score: float64(runAt.UnixMilli()), Member: jobID})
	_, err := pipe.Exec(ctx)
	return err
}

// UpdatePriorityCAS atomically reprioritizes a job without clobbering a
// concurrent worker transition (T31). It always patches the stored Priority
// field; only when the stored status is still queued/failed_retryable does it
// move the member between lane queues, preserving the existing score so a
// failed_retryable job's scheduled exponential backoff runAt is NOT reset.
// Returns (true, nil) on a successful patch. Returns (false, nil) when the
// job is gone — the caller should reflect that to the client (404). The
// caller is expected to LoadJob fresh after a true result (T29) so the
// response reflects persisted state, not the in-memory snapshot.
func (s *RedisStore) UpdatePriorityCAS(ctx context.Context, jobID string, priority JobPriority, now time.Time) (bool, error) {
	keys := []string{
		s.jobKey(jobID),
		s.queueKey(PriorityBlocker),
		s.queueKey(PriorityNext),
		s.queueKey(PriorityBackground),
	}
	args := []interface{}{
		jobID,
		string(priority),
		now.UTC().Format("2006-01-02T15:04:05.000Z07:00"),
	}
	res, err := s.updatePriorityScript.Run(ctx, s.client, keys, args...).Result()
	if err != nil {
		if err == redis.Nil {
			return false, nil
		}
		return false, fmt.Errorf("update priority cas: %w", err)
	}
	n, _ := res.(int64)
	return n == 1, nil
}

func (s *RedisStore) SetLease(ctx context.Context, jobID string, leaseUntil time.Time) error {
	return s.client.ZAdd(ctx, s.leasesKey(), redis.Z{Score: float64(leaseUntil.UnixMilli()), Member: jobID}).Err()
}

func (s *RedisStore) ClearLease(ctx context.Context, jobID string) error {
	return s.client.ZRem(ctx, s.leasesKey(), jobID).Err()
}

// RemoveFromExpiries drops a stale :expiries ZSET member. T30: when the job
// key has been evicted under maxmemory-policy allkeys-lru, the ZSET member
// survives and (having an old score) is returned first every tick, consuming
// the per-tick cap and starving real expired jobs.
func (s *RedisStore) RemoveFromExpiries(ctx context.Context, jobID string) error {
	return s.client.ZRem(ctx, s.expiriesKey(), jobID).Err()
}

// CompareAndRequeue atomically transitions a job from `processing` to the
// state encoded in newPayload (T18). The transition is applied only when the
// stored job is still `processing` AND its LeaseOwner/LeaseExpiresAt still
// match the values we observed when we decided to recover the lease. If the
// worker's mark_ready/mark_failure landed in between (status no longer
// processing) the stale :leases entry is cleared and the transition is a
// no-op (returns false). If the lease was renewed/reclaimed (owner or
// expiry changed) the live :leases entry is left untouched and the transition
// is a no-op (returns false) — the renewed lease is still valid.
//
// When enqueue is true, the member is moved to the target priority lane with
// runAt as the score (used for the queued requeue). When enqueue is false,
// the job is written without touching any queue (used for failed_final).
// expectedExpiresAt is formatted with formatLeaseExpiresAtMilli so it matches
// the worker's millisecond-precision timestamp format.
func (s *RedisStore) CompareAndRequeue(
	ctx context.Context,
	jobID string,
	expectedOwner string,
	expectedExpiresAt *time.Time,
	newPayload []byte,
	targetPriority JobPriority,
	runAt time.Time,
	enqueue bool,
) (bool, error) {
	keys := []string{
		s.jobKey(jobID),
		s.queueKey(PriorityBlocker),
		s.queueKey(PriorityNext),
		s.queueKey(PriorityBackground),
		s.leasesKey(),
	}
	runAtArg := ""
	if enqueue {
		runAtArg = fmt.Sprintf("%d", runAt.UnixMilli())
	}
	args := []interface{}{
		jobID,
		expectedOwner,
		formatLeaseExpiresAtMilli(expectedExpiresAt),
		string(newPayload),
		queueKeyIndex(targetPriority),
		runAtArg,
	}
	res, err := s.compareAndRequeueScript.Run(ctx, s.client, keys, args...).Result()
	if err != nil {
		if err == redis.Nil {
			return false, nil
		}
		return false, fmt.Errorf("compare and requeue: %w", err)
	}
	n, _ := res.(int64)
	return n == 1, nil
}

func (s *RedisStore) DeleteJob(ctx context.Context, job *Job) error {
	if job == nil {
		return nil
	}
	pipe := s.client.TxPipeline()
	pipe.Del(ctx, s.jobKey(job.ID))
	pipe.SRem(ctx, s.roomJobsKey(job.RoomID), job.ID)
	pipe.ZRem(ctx, s.expiriesKey(), job.ID)
	pipe.ZRem(ctx, s.leasesKey(), job.ID)
	pipe.ZRem(ctx, s.queueKey(PriorityBlocker), job.ID)
	pipe.ZRem(ctx, s.queueKey(PriorityNext), job.ID)
	pipe.ZRem(ctx, s.queueKey(PriorityBackground), job.ID)
	_, err := pipe.Exec(ctx)
	if err != nil {
		return fmt.Errorf("delete job metadata: %w", err)
	}
	return nil
}

func (s *RedisStore) ListRoomJobIDs(ctx context.Context, roomID string) ([]string, error) {
	result, err := s.client.SMembers(ctx, s.roomJobsKey(roomID)).Result()
	if err != nil {
		return nil, err
	}
	sort.Strings(result)
	return result, nil
}

func (s *RedisStore) ListExpiredJobIDs(ctx context.Context, now time.Time, limit int64) ([]string, error) {
	return s.client.ZRangeByScore(ctx, s.expiriesKey(), &redis.ZRangeBy{
		Min:   "-inf",
		Max:   fmt.Sprintf("%d", now.UnixMilli()),
		Count: limit,
	}).Result()
}

func (s *RedisStore) ListExpiredLeaseJobIDs(ctx context.Context, now time.Time, limit int64) ([]string, error) {
	return s.client.ZRangeByScore(ctx, s.leasesKey(), &redis.ZRangeBy{
		Min:   "-inf",
		Max:   fmt.Sprintf("%d", now.UnixMilli()),
		Count: limit,
	}).Result()
}

// QueueDepth returns the count of currently-runnable jobs in the lane (T22).
// Uses ZCount with score (-inf, now] so future-scheduled failed_retryable
// retries are NOT counted as runnable — ZCard would overcount them and
// mislead autoscaling/dashboards.
func (s *RedisStore) QueueDepth(ctx context.Context, priority JobPriority, now time.Time) (int64, error) {
	return s.client.ZCount(ctx, s.queueKey(priority), "-inf", fmt.Sprintf("%d", now.UnixMilli())).Result()
}

func (s *RedisStore) ListWorkerHeartbeats(ctx context.Context) ([]WorkerHeartbeat, error) {
	var cursor uint64
	var keys []string
	for {
		batch, nextCursor, err := s.client.Scan(ctx, cursor, s.workerHeartbeatPattern(), 100).Result()
		if err != nil {
			return nil, err
		}
		keys = append(keys, batch...)
		cursor = nextCursor
		if cursor == 0 {
			break
		}
	}
	beats := make([]WorkerHeartbeat, 0, len(keys))
	for _, key := range keys {
		payload, err := s.client.Get(ctx, key).Result()
		if err != nil {
			continue
		}
		var beat WorkerHeartbeat
		if err := json.Unmarshal([]byte(payload), &beat); err != nil {
			continue
		}
		// T37: capture the key's remaining TTL so readiness can judge freshness
		// from Redis's own (clock-independent) expiry instead of wall-clock
		// `time.Since(UpdatedAt)`, which is skew-sensitive.
		if ttl, err := s.client.TTL(ctx, key).Result(); err == nil && ttl > 0 {
			beat.RemainingTTL = ttl
		}
		beats = append(beats, beat)
	}
	sort.Slice(beats, func(i, j int) bool {
		return beats[i].UpdatedAt.After(beats[j].UpdatedAt)
	})
	return beats, nil
}

// formatLeaseExpiresAtMilli renders a lease expiry in the worker's
// millisecond-precision RFC3339 format ("...Z"). The CAS scripts compare this
// string against the stored value, which is always written by the Python
// worker (format_timestamp, isoformat timespec="milliseconds"). A nil pointer
// renders as "" so the script can distinguish "no lease" from a set one.
func formatLeaseExpiresAtMilli(t *time.Time) string {
	if t == nil {
		return ""
	}
	return t.UTC().Format("2006-01-02T15:04:05.000Z07:00")
}

// compareAndRequeueLua implements the T18 CAS. KEYS:
//   1. job key
//   2. queue:blocker
//   3. queue:next
//   4. queue:background
//   5. leases ZSET
//
// ARGV: jobID, expectedOwner ("" if nil), expectedExpiresAt (milli RFC3339 or
// ""), newPayload, targetQueueIndex (2/3/4, or "0" to skip enqueue),
// runAtMillis ("" to skip enqueue).
//
// Returns 1 on a successful transition, 0 otherwise. On a status change to a
// non-processing state the stale :leases entry is cleared (the worker's
// mark_ready/mark_failure already cleared it; this is idempotent). On a
// lease renewal/reclaim (owner or expiry changed but status still
// processing) the live :leases entry is preserved.
const compareAndRequeueLua = `
local payload = redis.call('GET', KEYS[1])
if not payload then
  redis.call('ZREM', KEYS[5], ARGV[1])
  return 0
end
local ok, job = pcall(cjson.decode, payload)
if not ok then
  redis.call('ZREM', KEYS[5], ARGV[1])
  return 0
end
local status = job['status']
if status ~= 'processing' then
  redis.call('ZREM', KEYS[5], ARGV[1])
  return 0
end
local owner = job['leaseOwner']
if owner == cjson.null then owner = '' end
if owner ~= ARGV[2] then
  -- Lease renewed or reclaimed; the live :leases entry is still valid.
  return 0
end
local exp = job['leaseExpiresAt']
if exp == cjson.null then exp = nil end
local expMatches = false
if exp == nil then
  expMatches = (ARGV[3] == '')
else
  expMatches = (exp == ARGV[3])
end
if not expMatches then
  -- Lease renewed (new expiry); live :leases entry is still valid.
  return 0
end
redis.call('SET', KEYS[1], ARGV[4])
if ARGV[6] ~= '' then
  redis.call('ZREM', KEYS[2], ARGV[1])
  redis.call('ZREM', KEYS[3], ARGV[1])
  redis.call('ZREM', KEYS[4], ARGV[1])
  local target = tonumber(ARGV[5])
  redis.call('ZADD', KEYS[target], ARGV[6], ARGV[1])
end
redis.call('ZREM', KEYS[5], ARGV[1])
return 1
`

// updatePriorityCASLua implements the T31 priority-update CAS. KEYS:
//   1. job key
//   2. queue:blocker
//   3. queue:next
//   4. queue:background
//
// ARGV: jobID, newPriority, updatedAt (milli RFC3339).
//
// Always patches the stored Priority and UpdatedAt fields. Only when the
// stored status is queued/failed_retryable does it move the member between
// lanes, preserving the existing ZSET score (the worker's scheduled runAt) so
// the reprioritize does NOT reset the exponential backoff. Returns 1 on
// success (job patched), 0 if the job is gone.
const updatePriorityCASLua = `
local payload = redis.call('GET', KEYS[1])
if not payload then
  return 0
end
local ok, job = pcall(cjson.decode, payload)
if not ok then
  return 0
end
job['priority'] = ARGV[2]
job['updatedAt'] = ARGV[3]
local newPayload = cjson.encode(job)
redis.call('SET', KEYS[1], newPayload)
local status = job['status']
if status == 'queued' or status == 'failed_retryable' then
  local score = nil
  for i = 2, 4 do
    local s = redis.call('ZSCORE', KEYS[i], ARGV[1])
    if s then score = s break end
  end
  if score == nil then
    local t = redis.call('TIME')
    score = string.format('%d%03d', t[1], math.floor(t[2] / 1000))
  end
  redis.call('ZREM', KEYS[2], ARGV[1])
  redis.call('ZREM', KEYS[3], ARGV[1])
  redis.call('ZREM', KEYS[4], ARGV[1])
  local target = 2
  if ARGV[2] == 'next' then target = 3
  elseif ARGV[2] == 'background' then target = 4 end
  redis.call('ZADD', KEYS[target], score, ARGV[1])
end
return 1
`