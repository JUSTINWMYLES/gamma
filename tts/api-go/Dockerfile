FROM golang:1.25-alpine AS builder
WORKDIR /src
COPY tts/api-go/go.mod tts/api-go/go.sum ./
RUN go mod download
COPY tts/api-go/ ./
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o /out/tts-api ./main.go

FROM alpine:3.22
RUN apk add --no-cache ca-certificates
# D4: run as a non-root user. The binary is root-owned but world-executable;
# /tmp (used for any transient transcoding) is world-writable, and the API
# streams artifacts to Redis/object storage rather than local disk.
RUN addgroup -S gamma && adduser -S -G gamma -h /app gamma
WORKDIR /app
COPY --from=builder /out/tts-api /usr/local/bin/tts-api
COPY tts/voices /app/voices
RUN chown -R gamma:gamma /app
USER gamma
ENV PORT=8090
EXPOSE 8090
CMD ["/usr/local/bin/tts-api"]
