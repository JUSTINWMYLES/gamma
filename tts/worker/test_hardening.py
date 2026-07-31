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


if __name__ == "__main__":
    unittest.main(verbosity=2)