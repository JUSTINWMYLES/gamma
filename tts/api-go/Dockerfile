# D5: base images pinned to registry digests — refresh digest when bumping tags.
FROM golang:1.27.5-alpine@sha256:373193bcdbf03ded14f4fce730caddd5fd877bebf719d7829c50a75589e45c8d AS builder
WORKDIR /src
COPY tts/api-go/go.mod tts/api-go/go.sum ./
RUN go mod download
COPY tts/api-go/ ./
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o /out/tts-api ./main.go

FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
# CI-01: apply Alpine security fixes the pinned base has not picked up yet, so
# the CI Trivy gate (fixable HIGH/CRITICAL) holds between digest refreshes.
RUN apk upgrade --no-cache && apk add --no-cache ca-certificates
# D4: run as a non-root user. The binary is root-owned but world-executable;
# /tmp (used for any transient transcoding) is world-writable, and the API
# streams artifacts to Redis/object storage rather than local disk.
# Fixed numeric uid/gid 10001 (see tts/worker/Dockerfile): the operator sets
# runAsUser to it so runAsNonRoot can be verified by the kubelet.
RUN addgroup -S -g 10001 gamma && adduser -S -u 10001 -G gamma -h /app gamma
WORKDIR /app
COPY --from=builder /out/tts-api /usr/local/bin/tts-api
COPY tts/voices /app/voices
RUN chown -R gamma:gamma /app
USER 10001:10001
ENV PORT=8090
EXPOSE 8090
CMD ["/usr/local/bin/tts-api"]
