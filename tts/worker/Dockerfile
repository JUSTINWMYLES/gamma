# D5: base image pinned to a registry digest — refresh digest when bumping the tag.
FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

# CI-01: `apt-get upgrade` applies Debian security fixes the pinned base has
# not picked up yet, so the CI Trivy gate (fixable HIGH/CRITICAL) holds
# between digest refreshes.
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg libgomp1 libsndfile1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY tts/worker/requirements.txt /tmp/tts-worker-requirements.txt
RUN pip install --no-cache-dir -r /tmp/tts-worker-requirements.txt

COPY tts/worker /app/tts/worker
COPY tts/voices /app/voices

# Fixed numeric uid/gid 10001: the operator sets runAsUser to it, because the
# kubelet cannot verify runAsNonRoot against a NAMED image user ("gamma") and
# refuses to start the container (CreateContainerConfigError).
RUN groupadd --system --gid 10001 gamma \
    && useradd --system --uid 10001 --gid gamma --create-home --home-dir /home/gamma gamma \
    && chown -R gamma:gamma /app \
    # D41/2.17: compose mounts a named volume at /tmp/tts-models which is
    # root-owned (0755) by default; pre-creating it gamma-owned lets the
    # non-root worker download the model on first synthesis instead of
    # crash-looping with a PermissionError.
    && mkdir -p /tmp/tts-models && chown -R gamma:gamma /tmp/tts-models
USER 10001:10001

CMD ["python", "-m", "tts.worker.worker"]
