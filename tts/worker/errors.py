from __future__ import annotations


class WorkerError(Exception):
    """Base worker exception."""


class RetryableJobError(WorkerError):
    """Failure that should be retried when retry budget remains."""


class FatalJobError(WorkerError):
    """Failure that should mark the job failed_final immediately."""


class EncoderUnavailableError(FatalJobError):
    """Encoder/decoder dependency is missing in the environment.

    T12: missing ffmpeg binary or the optional ``lameenc`` package is an
    *environment* problem, not a per-job transient failure. Raising this as a
    :class:`FatalJobError` subclass means the job fails immediately instead of
    burning the whole retry budget on the same missing-dependency error before
    eventually reaching ``failed_final``. Because it subclasses
    :class:`FatalJobError`, existing ``except FatalJobError`` handlers in the
    worker pick it up without change.
    """