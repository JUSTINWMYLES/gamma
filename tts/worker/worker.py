from __future__ import annotations

import logging
import signal
import threading
import traceback
from dataclasses import dataclass
from datetime import datetime, timedelta

try:  # pragma: no cover - import path compatibility
    from .audio import encode_mp3, waveform_duration_ms
    from .errors import FatalJobError, RetryableJobError
    from .health_server import HealthServer
    from .models import (
        Job,
        PRIORITY_ORDER,
        STATUS_FAILED_FINAL,
        STATUS_FAILED_RETRYABLE,
        utc_now,
    )
    from .object_store import ObjectStore
    from .redis_store import RedisStore
    from .runtime import MossSynthesisResult, MossTTSNanoRuntime
    from .settings import WorkerConfig, load_config
    from .voices import VoiceRegistry
except ImportError:  # pragma: no cover - direct script execution
    from audio import encode_mp3, waveform_duration_ms
    from errors import FatalJobError, RetryableJobError
    from health_server import HealthServer
    from models import (
        Job,
        PRIORITY_ORDER,
        STATUS_FAILED_FINAL,
        STATUS_FAILED_RETRYABLE,
        utc_now,
    )
    from object_store import ObjectStore
    from redis_store import RedisStore
    from runtime import MossSynthesisResult, MossTTSNanoRuntime
    from settings import WorkerConfig, load_config
    from voices import VoiceRegistry


LOGGER = logging.getLogger("gamma.tts.worker")

# T26: minimum backoff floor (seconds) so a misconfigured backoff base can't
# produce an immediate/negative retry that triggers a retry storm.
RETRY_BACKOFF_MIN_SECONDS = 1.0


@dataclass(slots=True)
class CurrentLease:
    job_id: str | None = None
    lease_lost: bool = False


class LeaseState:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._current = CurrentLease()

    def set(self, job_id: str) -> None:
        with self._lock:
            self._current = CurrentLease(job_id=job_id, lease_lost=False)

    def clear(self, job_id: str | None = None) -> None:
        with self._lock:
            if job_id is not None and self._current.job_id != job_id:
                return
            self._current = CurrentLease()

    def snapshot(self) -> CurrentLease:
        with self._lock:
            return CurrentLease(job_id=self._current.job_id, lease_lost=self._current.lease_lost)

    def mark_lost(self, job_id: str) -> None:
        with self._lock:
            if self._current.job_id == job_id:
                self._current.lease_lost = True

    def is_lost(self, job_id: str) -> bool:
        with self._lock:
            return self._current.job_id == job_id and self._current.lease_lost


class WorkerService:
    def __init__(self, config: WorkerConfig) -> None:
        self.config = config
        self.stop_event = threading.Event()
        # T32: drain state. `stop_event` stops the poll loop from CLAIMING new
        # jobs; the heartbeat loop keeps renewing the in-flight job's lease
        # until the job completes or `drain_timeout` elapses, so a SIGTERM mid
        # synthesis doesn't requeue and re-synthesize the job (2x Azure chars).
        self._shutdown_at: datetime | None = None
        self._drain_tick = threading.Event()  # never set; cadence timer for drain waits
        self._heartbeat_thread: threading.Thread | None = None
        self.lease_state = LeaseState()

        self.store = RedisStore(config)
        self.object_store = ObjectStore(config)
        self.voice_registry = VoiceRegistry(config.voice_manifest_path)
        self.runtime = MossTTSNanoRuntime(
            model_dir=config.model_dir,
            thread_count=config.cpu_threads,
            inter_op_thread_count=config.ort_inter_op_threads,
            max_new_frames=config.max_new_frames,
            do_sample=config.do_sample,
            sample_mode=config.sample_mode,
        )
        self._builtin_voice_names = {
            str(item.get("voice", "")).strip()
            for item in self.runtime.list_builtin_voices()
            if str(item.get("voice", "")).strip()
        }
        self._health_server: HealthServer | None = None

    def start(self) -> None:
        self._touch_health_file()
        self.store.ping()
        self.object_store.ensure_bucket()
        self.voice_registry.refresh()
        if self.config.warmup_enabled:
            LOGGER.info("warming up MOSS-TTS-Nano runtime")
            self.runtime.warmup()
        self.store.write_heartbeat(self.config.worker_id, self.config.heartbeat_ttl)
        self._touch_health_file()
        self._health_server = HealthServer(
            port=self.config.health_server_port,
            redis_store=self.store,
            health_file=str(self.config.health_file),
            max_age_seconds=self.config.health_max_age_seconds,
        )
        self._health_server.start()
        self._heartbeat_thread = threading.Thread(
            target=self._heartbeat_loop, name="tts-heartbeat", daemon=True
        )
        self._heartbeat_thread.start()
        LOGGER.info(
            "worker ready worker_id=%s model_dir=%s cpu_threads=%s ort_inter_op_threads=%s sample_mode=%s do_sample=%s",
            self.config.worker_id,
            self.config.model_dir,
            self.config.cpu_threads,
            self.config.ort_inter_op_threads,
            self.config.sample_mode,
            self.config.do_sample,
        )

    def run(self) -> None:
        self.start()
        while not self.stop_event.is_set():
            try:
                job = self._claim_next_job()
                if job is None:
                    self.stop_event.wait(self.config.poll_interval.total_seconds())
                    continue
                self._process_job(job)
            except Exception:
                LOGGER.exception("worker loop iteration failed")
                self.stop_event.wait(self.config.poll_interval.total_seconds())
        # T32: the poll loop has stopped claiming. If a job was in flight when
        # SIGTERM arrived, _process_job has now returned (run() is blocked in
        # it synchronously) and the heartbeat loop will exit on its next tick.
        # Join the heartbeat thread so the process doesn't tear it down mid
        # Redis call; bound the wait so a wedged heartbeat can't hang shutdown.
        if self._heartbeat_thread is not None:
            join_timeout = self.config.heartbeat_interval.total_seconds() + max(
                1.0, self.config.redis_socket_timeout
            )
            self._heartbeat_thread.join(timeout=join_timeout)
            if self._heartbeat_thread.is_alive():
                LOGGER.warning("heartbeat thread did not stop within %.1fs", join_timeout)

    def shutdown(self) -> None:
        # T32: stop CLAIMING new jobs (the poll loop checks stop_event) but do
        # NOT stop the heartbeat loop here — it must keep renewing the lease
        # for any in-flight job until _process_job returns (or drain_timeout).
        self.stop_event.set()
        self._shutdown_at = utc_now()
        if self._health_server:
            self._health_server.stop()

    def _drain_deadline_passed(self) -> bool:
        if self._shutdown_at is None:
            return False
        return utc_now() - self._shutdown_at >= self.config.drain_timeout

    def _heartbeat_loop(self) -> None:
        while True:
            current = self.lease_state.snapshot()
            draining = self.stop_event.is_set()
            if draining:
                # T32: on SIGTERM the poll loop stops claiming new jobs (run()
                # checks stop_event) but the heartbeat loop KEEPS renewing the
                # lease for the in-flight job until the job completes or
                # drain_timeout elapses, so a long synthesis isn't requeued and
                # synthesized twice. Once no job is in flight, exit.
                if not current.job_id:
                    return
                if self._drain_deadline_passed():
                    LOGGER.warning(
                        "drain timeout exceeded while job %s still in flight; "
                        "stopping lease renewal (job will be requeued)",
                        current.job_id,
                    )
                    self.lease_state.mark_lost(current.job_id)
                    return
            try:
                self.store.write_heartbeat(self.config.worker_id, self.config.heartbeat_ttl)
                self._touch_health_file()
                if current.job_id:
                    renewed = self.store.renew_lease(
                        current.job_id,
                        worker_id=self.config.worker_id,
                        lease_duration=self.config.lease_duration,
                    )
                    if not renewed:
                        LOGGER.warning("lease renewal failed for job %s", current.job_id)
                        self.lease_state.mark_lost(current.job_id)
            except Exception:
                LOGGER.exception("heartbeat loop failed")
            # During normal operation, stop_event.wait wakes promptly on
            # shutdown. During drain, stop_event is already set (wait returns
            # immediately), so sleep on a never-set event to keep the renewal
            # cadence and avoid a tight busy loop hammering Redis.
            if draining:
                self._drain_tick.wait(self.config.heartbeat_interval.total_seconds())
            else:
                self.stop_event.wait(self.config.heartbeat_interval.total_seconds())

    def _touch_health_file(self) -> None:
        try:
            self.config.health_file.parent.mkdir(parents=True, exist_ok=True)
            self.config.health_file.touch(exist_ok=True)
        except Exception:
            LOGGER.exception("failed to update worker health file path=%s", self.config.health_file)

    def _claim_next_job(self) -> Job | None:
        for priority in PRIORITY_ORDER:
            job = self.store.claim_next_job(
                priority,
                worker_id=self.config.worker_id,
                lease_duration=self.config.lease_duration,
                batch_size=self.config.queue_claim_batch_size,
            )
            if job is not None:
                LOGGER.info(
                    "claimed job id=%s priority=%s voicePresetId=%s retryCount=%s",
                    job.id,
                    job.priority,
                    job.voice_preset_id,
                    job.retry_count,
                )
                return job
        return None

    def _process_job(self, job: Job) -> None:
        self.lease_state.set(job.id)
        try:
            result = self._synthesize_job(job)
            # T20: do NOT discard completed synthesis on lease loss. The
            # artifact is reusable (dedup) and last-writer-wins is tolerable per
            # the audit, so upload the waveform even if the lease was lost and
            # let mark_ready's ownership check decide. Previously a Redis hiccup
            # longer than the heartbeat threw away the whole waveform and
            # re-ran it elsewhere (2x Azure chars).
            if self.lease_state.is_lost(job.id):
                LOGGER.warning(
                    "job %s lease was lost before upload; uploading artifact anyway",
                    job.id,
                )

            mime_type = job.mime_type or "audio/mpeg"
            if not job.artifact_key:
                raise FatalJobError("job artifactKey is missing")

            mp3_bytes = encode_mp3(
                result.waveform,
                result.sample_rate,
                bitrate_kbps=self.config.mp3_bitrate_kbps,
            )

            if self.lease_state.is_lost(job.id):
                LOGGER.warning(
                    "job %s lease was lost after synthesis; uploading artifact anyway",
                    job.id,
                )

            artifact_bytes = self.object_store.put_bytes(
                job.artifact_key,
                mp3_bytes,
                content_type=mime_type,
                metadata={
                    "job-id": job.id,
                    "room-id": job.room_id,
                    "round-id": job.round_id,
                    "player-id": job.player_id,
                    "voice-preset-id": job.voice_preset_id,
                    "model-version": job.model_version or self.config.model_version,
                },
            )
            duration_ms = waveform_duration_ms(result.waveform, result.sample_rate)
            updated_job = self.store.mark_ready(
                job.id,
                worker_id=self.config.worker_id,
                artifact_bytes=artifact_bytes,
                duration_ms=duration_ms,
                mime_type=mime_type,
                model_version=job.model_version or self.config.model_version,
            )
            if updated_job is None:
                self._handle_lost_ownership_after_upload(job)
                return
            LOGGER.info(
                "job ready id=%s durationMs=%s artifactBytes=%s chunks=%s",
                job.id,
                updated_job.duration_ms,
                updated_job.artifact_bytes,
                len(result.text_chunks),
            )
        except FatalJobError as exc:
            self._fail_job(job, str(exc), retryable=False)
        except RetryableJobError as exc:
            self._fail_job(job, str(exc), retryable=True)
        except Exception as exc:  # pragma: no cover - defensive fallback
            LOGGER.error("unexpected synthesis failure for job %s: %s", job.id, exc)
            LOGGER.debug("stack trace for job %s\n%s", job.id, traceback.format_exc())
            self._fail_job(job, str(exc) or exc.__class__.__name__, retryable=True)
        finally:
            self.lease_state.clear(job.id)

    def _handle_lost_ownership_after_upload(self, job: Job) -> None:
        """mark_ready returned None: this worker no longer owns the job.

        INF-21: the artifact key is per JOB, not per attempt. When our lease
        expired, lease recovery requeued the job and another worker may already
        have uploaded to the same key and marked it ready — deleting "our"
        orphan (the old T19 behaviour) deleted THAT artifact, so a ready job
        404'd. Only delete when the job itself is gone (room teardown/expiry
        while we were synthesizing); otherwise the current owner's upload
        overwrites ours (synthesis is deterministic, T2) or already has.

        No _fail_job here either: mark_failure requires lease ownership, which
        we just learned we no longer have, so it could only no-op.
        """
        try:
            job_exists = self.store.job_exists(job.id)
        except Exception:
            # Can't tell — leave the object; the bucket lifecycle rule and the
            # API's expiry sweep reap a true orphan, a wrong delete breaks a
            # ready job.
            LOGGER.exception("could not check job %s after losing lease; leaving artifact", job.id)
            return
        if job_exists:
            LOGGER.warning(
                "job %s lease ownership lost after upload; another worker owns it now, "
                "leaving artifact key=%s in place",
                job.id,
                job.artifact_key,
            )
            return
        LOGGER.warning(
            "job %s was deleted while in flight; removing orphaned artifact key=%s",
            job.id,
            job.artifact_key,
        )
        self._delete_artifact_best_effort(job.artifact_key)

    def _delete_artifact_best_effort(self, artifact_key: str) -> None:
        """Best-effort delete of an orphaned artifact (T19).

        object_store.delete already swallows NoSuchKey (T6), so this is safe
        against an already-reaped object; any other error is logged and
        swallowed so cleanup can't mask the retryable failure we just recorded.
        """
        try:
            self.object_store.delete(artifact_key)
        except Exception:
            LOGGER.exception("failed to delete orphaned artifact key=%s", artifact_key)

    def _synthesize_job(self, job: Job) -> MossSynthesisResult:
        resolved_voice = self.voice_registry.resolve_for_job(job)
        if resolved_voice.source == "builtin" and resolved_voice.engine_voice_name not in self._builtin_voice_names:
            raise FatalJobError(
                f"builtin engine voice {resolved_voice.engine_voice_name!r} is not present in the MOSS runtime manifest"
            )
        LOGGER.info(
            "starting synthesis id=%s source=%s voice=%s locale=%s textChars=%s",
            job.id,
            resolved_voice.source,
            resolved_voice.engine_voice_name or (str(resolved_voice.prompt_audio_path) if resolved_voice.prompt_audio_path else ""),
            job.locale,
            len(job.text),
        )
        return self.runtime.synthesize(
            text=job.text,
            voice=resolved_voice.engine_voice_name or None,
            prompt_audio_path=resolved_voice.prompt_audio_path,
            sample_mode=self.config.sample_mode,
            do_sample=self.config.do_sample,
            streaming=False,
            max_new_frames=self.config.max_new_frames,
            voice_clone_max_text_tokens=self.config.voice_clone_max_text_tokens,
            enable_wetext=self.config.enable_wetext_processing,
            enable_normalize_tts_text=self.config.enable_normalize_tts_text,
            seed=self.config.random_seed,
        )

    def _fail_job(self, job: Job, error: str, *, retryable: bool) -> None:
        message = self._normalize_error_message(error)
        if not retryable:
            updated = self.store.mark_failure(
                job.id,
                worker_id=self.config.worker_id,
                status=STATUS_FAILED_FINAL,
                error=message,
                retry_count=job.retry_count,
                priority=job.priority,
                run_at=None,
            )
            if updated is None:
                LOGGER.warning("job %s failed fatally but lease ownership was already lost", job.id)
                return
            LOGGER.warning("job failed_final id=%s error=%s", job.id, message)
            return

        next_retry_count = job.retry_count + 1
        if next_retry_count > self.config.max_retries:
            updated = self.store.mark_failure(
                job.id,
                worker_id=self.config.worker_id,
                status=STATUS_FAILED_FINAL,
                error=message,
                retry_count=next_retry_count,
                priority=job.priority,
                run_at=None,
            )
            if updated is None:
                LOGGER.warning("job %s exhausted retries but lease ownership was already lost", job.id)
                return
            LOGGER.warning("job failed_final after retries id=%s retryCount=%s error=%s", job.id, next_retry_count, message)
            return

        run_at = self._retry_run_at(next_retry_count)
        updated = self.store.mark_failure(
            job.id,
            worker_id=self.config.worker_id,
            status=STATUS_FAILED_RETRYABLE,
            error=message,
            retry_count=next_retry_count,
            priority=job.priority,
            run_at=run_at,
        )
        if updated is None:
            LOGGER.warning("job %s retry update skipped because lease ownership was already lost", job.id)
            return
        LOGGER.warning(
            "job failed_retryable id=%s retryCount=%s nextAttemptAt=%s error=%s",
            job.id,
            next_retry_count,
            run_at.isoformat(),
            message,
        )

    def _retry_run_at(self, retry_count: int):
        base_seconds = self.config.retry_backoff_base.total_seconds()
        max_seconds = self.config.retry_backoff_max.total_seconds()
        delay_seconds = min(max_seconds, base_seconds * (2 ** max(0, retry_count - 1)))
        # T26: clamp to a non-negative floor so a misconfigured (negative)
        # backoff base can't produce an immediate/negative backoff that turns
        # into a retry storm and exhausts Azure F0 monthly chars. env_duration
        # already clamps negative inputs to the fallback; this is belt-and-
        # suspenders plus a small minimum so retries never fire instantly.
        delay_seconds = max(delay_seconds, RETRY_BACKOFF_MIN_SECONDS)
        return utc_now() + timedelta(seconds=delay_seconds)

    @staticmethod
    def _normalize_error_message(error: str) -> str:
        message = " ".join(str(error or "worker failure").split())
        if len(message) > 400:
            return f"{message[:397]}..."
        return message


def configure_logging(level: str) -> None:
    logging.basicConfig(
        level=getattr(logging, level.upper(), logging.INFO),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )


def install_signal_handlers(service: WorkerService) -> None:
    def _handle_signal(signum: int, _frame: object) -> None:
        LOGGER.info("received signal %s, shutting down", signum)
        service.shutdown()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)


def main() -> int:
    config = load_config()
    configure_logging(config.log_level)
    service = WorkerService(config)
    install_signal_handlers(service)
    try:
        service.run()
    except KeyboardInterrupt:
        service.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
