"""Pure-stdlib unit tests for the TTS worker hardening (round 2).

Covers the pieces of T12 / T26 / T33 that can be exercised without the heavy
runtime dependencies (numpy / redis / minio / lameenc / ffmpeg), which are not
installed in this environment. The SIGTERM drain (T32), mark_ready-None
cleanup (T19), and the `_retry_run_at` backoff floor inside `worker.py` are
exercised only at runtime because importing `worker.py` pulls in numpy/redis;
their logic is documented here for reference.

Run:  cd tts/worker && python3 -m unittest test_hardening -v
"""
from __future__ import annotations

import os
import sys
import unittest
from datetime import timedelta
from unittest import mock

# These two modules are stdlib-only and importable without the heavy deps.
from errors import EncoderUnavailableError, FatalJobError, RetryableJobError
import settings


class EncoderUnavailableErrorTests(unittest.TestCase):
    """T12: encoder-availability failures must be environment-fatal, not retryable."""

    def test_subclasses_fatal_job_error(self) -> None:
        # The worker's `except FatalJobError` handler must catch it so the job
        # fails immediately (failed_final) instead of burning the retry budget.
        self.assertTrue(issubclass(EncoderUnavailableError, FatalJobError))

    def test_not_a_retryable_error(self) -> None:
        self.assertFalse(issubclass(EncoderUnavailableError, RetryableJobError))

    def test_raised_as_fatal_is_caught_by_fatal_handler(self) -> None:
        try:
            raise EncoderUnavailableError("ffmpeg missing")
        except FatalJobError as exc:
            self.assertIn("ffmpeg missing", str(exc))
        else:
            self.fail("EncoderUnavailableError was not caught as FatalJobError")


class EnvDurationClampingTests(unittest.TestCase):
    """T26: negative-duration env vars must not produce negative backoffs."""

    def _set(self, name: str, value: str) -> None:
        os.environ[name] = value

    def _unset(self, name: str) -> None:
        os.environ.pop(name, None)

    def test_negative_seconds_clamped_to_fallback(self) -> None:
        with mock.patch.dict(os.environ, {"TTS_TEST_DUR": "-5s"}, clear=False):
            result = settings.env_duration("TTS_TEST_DUR", timedelta(seconds=10))
        self.assertEqual(result, timedelta(seconds=10))

    def test_negative_milliseconds_clamped_to_fallback(self) -> None:
        with mock.patch.dict(os.environ, {"TTS_TEST_DUR": "-250ms"}, clear=False):
            result = settings.env_duration("TTS_TEST_DUR", timedelta(seconds=2))
        self.assertEqual(result, timedelta(seconds=2))

    def test_zero_is_allowed(self) -> None:
        with mock.patch.dict(os.environ, {"TTS_TEST_DUR": "0s"}, clear=False):
            result = settings.env_duration("TTS_TEST_DUR", timedelta(seconds=2))
        self.assertEqual(result, timedelta(seconds=0))

    def test_positive_passes_through(self) -> None:
        with mock.patch.dict(os.environ, {"TTS_TEST_DUR": "30s"}, clear=False):
            result = settings.env_duration("TTS_TEST_DUR", timedelta(seconds=2))
        self.assertEqual(result, timedelta(seconds=30))

    def test_malformed_falls_back(self) -> None:
        with mock.patch.dict(os.environ, {"TTS_TEST_DUR": "abc"}, clear=False):
            result = settings.env_duration("TTS_TEST_DUR", timedelta(seconds=7))
        self.assertEqual(result, timedelta(seconds=7))


class EnvDurationSecondsTests(unittest.TestCase):
    """T33 env helper: socket/connect timeouts must be non-negative floats."""

    def test_negative_clamped_to_fallback(self) -> None:
        with mock.patch.dict(os.environ, {"TTS_TEST_DUR_S": "-3s"}, clear=False):
            result = settings.env_duration_seconds("TTS_TEST_DUR_S", 3.0)
        self.assertEqual(result, 3.0)

    def test_positive_passes_through(self) -> None:
        with mock.patch.dict(os.environ, {"TTS_TEST_DUR_S": "5s"}, clear=False):
            result = settings.env_duration_seconds("TTS_TEST_DUR_S", 3.0)
        self.assertEqual(result, 5.0)

    def test_default_when_unset(self) -> None:
        os.environ.pop("TTS_TEST_DUR_S", None)
        result = settings.env_duration_seconds("TTS_TEST_DUR_S", 3.0)
        self.assertEqual(result, 3.0)


class LoadConfigHardeningFieldsTests(unittest.TestCase):
    """T33 + T32: load_config must populate the new timeout / drain fields."""

    def test_defaults_populated(self) -> None:
        # Ensure the relevant env vars are unset so we get defaults.
        for key in (
            "TTS_REDIS_SOCKET_TIMEOUT",
            "TTS_REDIS_CONNECT_TIMEOUT",
            "TTS_REDIS_HEALTH_CHECK_INTERVAL",
            "TTS_WORKER_DRAIN_TIMEOUT",
            "REDIS_URL",
        ):
            os.environ.pop(key, None)
        config = settings.load_config()
        self.assertEqual(config.redis_socket_timeout, 3.0)
        self.assertEqual(config.redis_connect_timeout, 3.0)
        self.assertEqual(config.redis_health_check_interval, 30.0)
        self.assertEqual(config.drain_timeout, timedelta(seconds=120))

    def test_negative_redis_timeouts_clamped_to_default(self) -> None:
        env = {
            "TTS_REDIS_SOCKET_TIMEOUT": "-1s",
            "TTS_REDIS_CONNECT_TIMEOUT": "-2s",
            "TTS_REDIS_HEALTH_CHECK_INTERVAL": "-5s",
            "TTS_WORKER_DRAIN_TIMEOUT": "-10s",
        }
        with mock.patch.dict(os.environ, env, clear=False):
            config = settings.load_config()
        self.assertEqual(config.redis_socket_timeout, 3.0)
        self.assertEqual(config.redis_connect_timeout, 3.0)
        self.assertEqual(config.redis_health_check_interval, 30.0)
        self.assertEqual(config.drain_timeout, timedelta(seconds=120))


class RetryBackoffFloorTests(unittest.TestCase):
    """T26: the retry backoff must never go below a small positive floor.

    `worker._retry_run_at` lives in worker.py (unimportable here without
    numpy/redis), but it uses the module constant `RETRY_BACKOFF_MIN_SECONDS`
    plus `env_duration`-parsed config. We assert the constant is positive and
    that a negative backoff base is clamped by env_duration, so the computed
    delay can never be negative or instant.
    """

    def test_backoff_min_constant_is_positive(self) -> None:
        # Import the constant without importing worker.py (which needs numpy).
        import importlib
        import inspect

        # Read the constant from the source to avoid importing worker.py.
        worker_src = (
            os.path.join(os.path.dirname(__file__), "worker.py")
            if "__file__" in dir()
            else "worker.py"
        )
        with open(worker_src, "r", encoding="utf-8") as handle:
            source = handle.read()
        self.assertIn("RETRY_BACKOFF_MIN_SECONDS = 1.0", source)

    def test_negative_backoff_base_clamped_by_env_duration(self) -> None:
        with mock.patch.dict(os.environ, {"TTS_WORKER_RETRY_BACKOFF_BASE": "-2s"}, clear=False):
            base = settings.env_duration("TTS_WORKER_RETRY_BACKOFF_BASE", timedelta(seconds=2))
        # A negative value falls back to the 2s default rather than producing a
        # negative timedelta that would make _retry_run_at fire immediately.
        self.assertEqual(base, timedelta(seconds=2))
        self.assertGreaterEqual(base.total_seconds(), 0)



class HealthFileStalenessTests(unittest.TestCase):
    """INF-22: /healthz must fail when the heartbeat stops touching the file."""

    def setUp(self) -> None:
        import tempfile

        handle = tempfile.NamedTemporaryFile(delete=False)
        handle.close()
        self.path = handle.name
        self.addCleanup(lambda: os.path.exists(self.path) and os.unlink(self.path))

    def test_fresh_file_is_healthy(self) -> None:
        import health_server

        ok, detail = health_server.check_health_file(self.path, 120.0)
        self.assertTrue(ok)
        self.assertEqual(detail, "ok")

    def test_stale_file_is_unhealthy(self) -> None:
        import health_server

        mtime = os.path.getmtime(self.path)
        ok, detail = health_server.check_health_file(self.path, 120.0, now=mtime + 121)
        self.assertFalse(ok)
        self.assertTrue(detail.startswith("stale"), detail)

    def test_missing_file_is_unhealthy(self) -> None:
        import health_server

        os.unlink(self.path)
        ok, detail = health_server.check_health_file(self.path, 120.0)
        self.assertFalse(ok)
        self.assertEqual(detail, "missing")

    def test_zero_max_age_disables_staleness(self) -> None:
        import health_server

        mtime = os.path.getmtime(self.path)
        ok, _ = health_server.check_health_file(self.path, 0, now=mtime + 10_000)
        self.assertTrue(ok)

    def test_config_reads_max_age_env(self) -> None:
        with mock.patch.dict(os.environ, {"TTS_WORKER_HEALTH_MAX_AGE_SECONDS": "45"}, clear=False):
            self.assertEqual(settings.load_config().health_max_age_seconds, 45.0)
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("TTS_WORKER_HEALTH_MAX_AGE_SECONDS", None)
            self.assertEqual(settings.load_config().health_max_age_seconds, 120.0)


class ModelRevisionPinTests(unittest.TestCase):
    """INF-23: model downloads are pinned to commit SHAs, overridable by env."""

    @staticmethod
    def _load_defaults():
        # Load defaults.py directly: importing the runtime package pulls in
        # numpy/onnxruntime, which are not installed in the unit-test env.
        import importlib.util

        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "runtime", "moss_tts_nano", "defaults.py")
        spec = importlib.util.spec_from_file_location("moss_defaults_under_test", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_default_revisions_are_commit_shas(self) -> None:
        import re

        defaults = self._load_defaults()
        for revision in (defaults.DEFAULT_BROWSER_ONNX_TTS_REVISION, defaults.DEFAULT_BROWSER_ONNX_CODEC_REVISION):
            self.assertRegex(revision, re.compile(r"^[0-9a-f]{40}$"))

    def test_env_override(self) -> None:
        defaults = self._load_defaults()
        with mock.patch.dict(os.environ, {"TTS_MODEL_REVISION": " abc123 "}, clear=False):
            self.assertEqual(defaults.resolve_model_revision("TTS_MODEL_REVISION", "pinned"), "abc123")
        with mock.patch.dict(os.environ, {"TTS_MODEL_REVISION": ""}, clear=False):
            self.assertEqual(defaults.resolve_model_revision("TTS_MODEL_REVISION", "pinned"), "pinned")

    def test_runtime_passes_revision_to_snapshot_download(self) -> None:
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "runtime", "moss_tts_nano", "runtime.py")
        with open(path, "r", encoding="utf-8") as handle:
            source = handle.read()
        self.assertIn("revision=revision", source)
        self.assertEqual(source.count("resolve_model_revision("), 2)


def _import_worker_with_stubs():
    """Import worker.py with its heavy dependencies (numpy, redis, minio,
    onnxruntime) stubbed, so _process_job logic can be unit-tested."""
    import importlib
    import types

    audio = types.ModuleType("audio")
    audio.encode_mp3 = lambda *_a, **_k: b"mp3"
    audio.waveform_duration_ms = lambda *_a, **_k: 1000
    object_store = types.ModuleType("object_store")
    object_store.ObjectStore = object
    redis_store = types.ModuleType("redis_store")
    redis_store.RedisStore = object
    runtime = types.ModuleType("runtime")
    runtime.MossSynthesisResult = object
    runtime.MossTTSNanoRuntime = object
    stubs = {"audio": audio, "object_store": object_store, "redis_store": redis_store, "runtime": runtime}
    with mock.patch.dict(sys.modules, stubs):
        sys.modules.pop("worker", None)
        return importlib.import_module("worker")


class LostOwnershipAfterUploadTests(unittest.TestCase):
    """INF-21: losing the lease after upload must not delete the job's shared
    artifact key while the job still exists (another worker owns it)."""

    def _service(self, worker_module, *, job_exists):
        from types import SimpleNamespace

        service = worker_module.WorkerService.__new__(worker_module.WorkerService)
        service.config = SimpleNamespace(worker_id="w1", mp3_bitrate_kbps=128, model_version="m", max_retries=3)
        service.lease_state = worker_module.LeaseState()
        service.store = mock.Mock()
        service.store.mark_ready.return_value = None  # ownership lost
        if isinstance(job_exists, Exception):
            service.store.job_exists.side_effect = job_exists
        else:
            service.store.job_exists.return_value = job_exists
        service.object_store = mock.Mock()
        service.object_store.put_bytes.return_value = 3
        service._synthesize_job = mock.Mock(
            return_value=SimpleNamespace(waveform=[0.0], sample_rate=24000, text_chunks=["hi"])
        )
        job = SimpleNamespace(
            id="job-1", artifact_key="news-broadcast/r/rd/p/job-1.mp3", mime_type="audio/mpeg",
            room_id="r", round_id="rd", player_id="p", voice_preset_id="v", model_version="m",
            retry_count=0, priority="next",
        )
        return service, job

    def test_job_still_exists_keeps_artifact(self) -> None:
        worker = _import_worker_with_stubs()
        service, job = self._service(worker, job_exists=True)
        service._process_job(job)
        service.object_store.put_bytes.assert_called_once()
        service.object_store.delete.assert_not_called()
        service.store.mark_failure.assert_not_called()

    def test_job_deleted_removes_orphan(self) -> None:
        worker = _import_worker_with_stubs()
        service, job = self._service(worker, job_exists=False)
        service._process_job(job)
        service.object_store.delete.assert_called_once_with(job.artifact_key)
        service.store.mark_failure.assert_not_called()

    def test_existence_check_error_keeps_artifact(self) -> None:
        worker = _import_worker_with_stubs()
        service, job = self._service(worker, job_exists=RuntimeError("redis down"))
        service._process_job(job)
        service.object_store.delete.assert_not_called()


if __name__ == "__main__":
    unittest.main(verbosity=2)