from __future__ import annotations

from io import BytesIO

from minio import Minio
from minio.error import S3Error

try:  # pragma: no cover - import path compatibility
    from .settings import WorkerConfig
except ImportError:  # pragma: no cover - direct script execution
    from settings import WorkerConfig


def is_no_such_key(err: BaseException) -> bool:
    """Return True if `err` is an S3/MinIO NoSuchKey (already-deleted) response.

    T6: deleting a never-synthesized (or already-reaped) object should be
    idempotent — R2/S3 raise NoSuchKey where MinIO returns nil. Treat both as
    success so the cleanup loop doesn't flag idempotent deletes as failures.
    """
    if isinstance(err, S3Error):
        return err.code in {"NoSuchKey", "NotFound"}
    # minio-python may surface a wrapped error whose code attribute is set.
    code = getattr(err, "code", None)
    if isinstance(code, str):
        return code in {"NoSuchKey", "NotFound"}
    return False


class ObjectStore:
    def __init__(self, config: WorkerConfig) -> None:
        self.bucket_name = config.minio_bucket_name
        self.client = Minio(
            config.minio_endpoint,
            access_key=config.minio_access_key,
            secret_key=config.minio_secret_key,
            secure=config.minio_use_ssl,
        )

    def ensure_bucket(self) -> None:
        if self.client.bucket_exists(self.bucket_name):
            return
        try:
            self.client.make_bucket(self.bucket_name)
        except S3Error as exc:
            if exc.code not in {"BucketAlreadyOwnedByYou", "BucketAlreadyExists"}:
                raise

    def put_bytes(
        self,
        object_key: str,
        payload: bytes,
        *,
        content_type: str,
        metadata: dict[str, str] | None = None,
    ) -> int:
        data = BytesIO(payload)
        self.client.put_object(
            self.bucket_name,
            object_key,
            data,
            length=len(payload),
            content_type=content_type,
            metadata=metadata or {},
        )
        return len(payload)

    def delete(self, object_key: str) -> None:
        """Delete an object, treating already-absent keys as success (T6)."""
        try:
            self.client.remove_object(self.bucket_name, object_key)
        except S3Error as exc:
            if not is_no_such_key(exc):
                raise
