from __future__ import annotations

import os
import re
import socket
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path


_DURATION_RE = re.compile(r"^\s*(?P<value>\d+(?:\.\d+)?)(?P<unit>ms|s|m|h)?\s*$")

_WORKER_DIR = Path(__file__).resolve().parent
_TTS_DIR = _WORKER_DIR.parent


@dataclass(frozen=True, slots=True)
class WorkerConfig:
    worker_id: str
    redis_url: str
    redis_key_prefix: str
    minio_endpoint: str
    minio_use_ssl: bool
    minio_access_key: str
    minio_secret_key: str
    minio_bucket_name: str
    voice_manifest_path: Path
    model_dir: Path
    model_version: str
    max_retries: int
    heartbeat_interval: timedelta
    heartbeat_ttl: timedelta
    lease_duration: timedelta
    poll_interval: timedelta
    queue_claim_batch_size: int
    retry_backoff_base: timedelta
    retry_backoff_max: timedelta
    cpu_threads: int
    ort_inter_op_threads: int
    sample_mode: str
    do_sample: bool
    voice_clone_max_text_tokens: int
    max_new_frames: int
    enable_wetext_processing: bool
    enable_normalize_tts_text: bool
    mp3_bitrate_kbps: int
    warmup_enabled: bool
    random_seed: int | None
    ready_retention: timedelta
    log_level: str
    health_file: Path
    health_server_port: int
    health_max_age_seconds: float
    redis_socket_timeout: float
    redis_connect_timeout: float
    redis_health_check_interval: float
    drain_timeout: timedelta


def load_config() -> WorkerConfig:
    cpu_count = os.cpu_count() or 1
    cpu_default = max(1, min(4, cpu_count))
    ort_inter_op_default = 1 if cpu_count <= 2 else 2
    heartbeat_interval = env_duration("TTS_WORKER_HEARTBEAT_INTERVAL", timedelta(seconds=10))
    heartbeat_max_age = env_duration("TTS_WORKER_HEARTBEAT_MAX_AGE", timedelta(seconds=45))
    heartbeat_ttl = env_duration(
        "TTS_WORKER_HEARTBEAT_TTL",
        max(heartbeat_interval * 3, heartbeat_max_age),
    )

    # T2: deterministic synthesis defaults. Content-hash dedup (T1) is only sound
    # when the same text+voice+modelVersion yields identical bytes, so sampling is
    # disabled by default and the seed is pinned when unset. Setting TTS_DO_SAMPLE
    # (or TTS_RANDOM_SEED explicitly) opts back into stochastic output — note that
    # enabling sampling effectively opts out of dedup.
    random_seed = env_optional_int("TTS_RANDOM_SEED")
    if random_seed is None:
        random_seed = 0

    # T3: retention applied on top of ExpiresAt when a job transitions to ready,
    # so artifacts live `ready_retention` from completion (not creation). Reuses
    # the same TTS_RETENTION env as the Go API so operators set one variable.
    ready_retention = env_duration("TTS_RETENTION", timedelta(hours=2))

    # T33: explicit Redis socket/connect timeouts so a half-open connection
    # can't wedge claim_next_job / renew_lease / mark_ready (and the health
    # `ping`) indefinitely. Defaults match go-redis v9 (3s).
    redis_socket_timeout = env_duration_seconds("TTS_REDIS_SOCKET_TIMEOUT", 3.0)
    redis_connect_timeout = env_duration_seconds("TTS_REDIS_CONNECT_TIMEOUT", 3.0)
    redis_health_check_interval = env_duration_seconds("TTS_REDIS_HEALTH_CHECK_INTERVAL", 30.0)

    # T32: bound how long shutdown waits for an in-flight synthesis to finish
    # (while still renewing its lease) before forcing the worker to stop.
    drain_timeout = env_duration("TTS_WORKER_DRAIN_TIMEOUT", timedelta(seconds=120))

    return WorkerConfig(
        worker_id=env_string("TTS_WORKER_ID", f"{socket.gethostname()}-{os.getpid()}"),
        redis_url=env_string("REDIS_URL", "redis://localhost:6379/0"),
        redis_key_prefix=env_string("TTS_REDIS_KEY_PREFIX", "gamma:tts"),
        minio_endpoint=env_string("MINIO_ENDPOINT", "localhost:9000"),
        minio_use_ssl=env_bool("MINIO_USE_SSL", False),
        minio_access_key=env_string("MINIO_ACCESS_KEY", "gamma"),
        minio_secret_key=env_string("MINIO_SECRET_KEY", "gammalocal"),
        minio_bucket_name=env_string("MINIO_BUCKET_NAME", "gamma-tts-artifacts"),
        voice_manifest_path=env_path(
            "TTS_VOICE_MANIFEST_PATH",
            _TTS_DIR / "voices" / "manifest.json",
        ),
        model_dir=env_path("TTS_MODEL_DIR", _WORKER_DIR / "models"),
        model_version=env_string("TTS_MODEL_VERSION", "OpenMOSS-Team/MOSS-TTS-Nano-100M-ONNX"),
        max_retries=env_int("TTS_MAX_RETRIES", 3),
        heartbeat_interval=heartbeat_interval,
        heartbeat_ttl=heartbeat_ttl,
        lease_duration=env_duration("TTS_WORKER_LEASE_DURATION", timedelta(seconds=90)),
        poll_interval=env_duration("TTS_WORKER_POLL_INTERVAL", timedelta(milliseconds=250)),
        queue_claim_batch_size=env_int("TTS_WORKER_QUEUE_CLAIM_BATCH_SIZE", 10),
        retry_backoff_base=env_duration("TTS_WORKER_RETRY_BACKOFF_BASE", timedelta(seconds=2)),
        retry_backoff_max=env_duration("TTS_WORKER_RETRY_BACKOFF_MAX", timedelta(seconds=30)),
        cpu_threads=max(1, env_int("TTS_CPU_THREADS", cpu_default)),
        ort_inter_op_threads=max(1, env_int("TTS_ORT_INTER_OP_THREADS", ort_inter_op_default)),
        sample_mode=env_string("TTS_SAMPLE_MODE", "fixed"),
        do_sample=env_bool("TTS_DO_SAMPLE", False),
        voice_clone_max_text_tokens=max(1, env_int("TTS_VOICE_CLONE_MAX_TEXT_TOKENS", 75)),
        max_new_frames=max(1, env_int("TTS_MAX_NEW_FRAMES", 375)),
        enable_wetext_processing=env_bool("TTS_ENABLE_WETEXT_PROCESSING", True),
        enable_normalize_tts_text=env_bool("TTS_ENABLE_NORMALIZE_TTS_TEXT", True),
        mp3_bitrate_kbps=max(32, env_int("TTS_MP3_BITRATE_KBPS", 128)),
        warmup_enabled=env_bool("TTS_WARMUP_ENABLED", True),
        random_seed=random_seed,
        ready_retention=ready_retention,
        log_level=env_string("TTS_LOG_LEVEL", "INFO"),
        health_file=env_path("TTS_WORKER_HEALTH_FILE", Path("/tmp/gamma-tts-worker-health")),
        health_server_port=env_int("TTS_WORKER_HEALTH_PORT", 8091),
        # INF-22: /healthz fails when the heartbeat loop has not touched the
        # health file for this long (0 disables the staleness check).
        health_max_age_seconds=env_duration_seconds("TTS_WORKER_HEALTH_MAX_AGE_SECONDS", 120.0),
        redis_socket_timeout=redis_socket_timeout,
        redis_connect_timeout=redis_connect_timeout,
        redis_health_check_interval=redis_health_check_interval,
        drain_timeout=drain_timeout,
    )


def env_string(name: str, fallback: str) -> str:
    value = os.getenv(name, "").strip()
    return value or fallback


def env_bool(name: str, fallback: bool) -> bool:
    value = os.getenv(name, "").strip().lower()
    if not value:
        return fallback
    if value in {"1", "true", "yes", "on"}:
        return True
    if value in {"0", "false", "no", "off"}:
        return False
    return fallback


def env_int(name: str, fallback: int) -> int:
    value = os.getenv(name, "").strip()
    if not value:
        return fallback
    try:
        return int(value)
    except ValueError:
        return fallback


def env_optional_int(name: str) -> int | None:
    value = os.getenv(name, "").strip()
    if not value:
        return None
    try:
        return int(value)
    except ValueError:
        return None


def env_duration(name: str, fallback: timedelta) -> timedelta:
    value = os.getenv(name, "").strip()
    if not value:
        return fallback
    match = _DURATION_RE.match(value)
    if not match:
        return fallback
    amount = float(match.group("value"))
    unit = match.group("unit") or "s"
    if unit == "ms":
        seconds = amount / 1000.0
    elif unit == "m":
        seconds = amount * 60.0
    elif unit == "h":
        seconds = amount * 3600.0
    else:
        seconds = amount
    # T26: clamp negative durations to the fallback so a misconfigured env var
    # can't produce a negative/immediate backoff that turns into a retry storm
    # (which would exhaust Azure F0 monthly chars in minutes).
    if seconds < 0:
        return fallback
    return timedelta(seconds=seconds)


def env_duration_seconds(name: str, fallback: float) -> float:
    """Parse a duration env var and return seconds as a non-negative float.

    T26: like :func:`env_duration`, never returns a negative value — negatives
    fall back to ``fallback``. Used for Redis socket timeouts (T33) where a
    negative timeout is nonsensical.
    """
    td = env_duration(name, timedelta(seconds=fallback))
    seconds = td.total_seconds()
    if seconds < 0:
        return fallback
    return seconds


def env_path(name: str, fallback: Path) -> Path:
    value = os.getenv(name, "").strip()
    raw_path = Path(value).expanduser() if value else fallback.expanduser()
    return raw_path.resolve()
