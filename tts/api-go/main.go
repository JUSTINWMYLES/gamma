package main

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"os/signal"
	"syscall"
	"time"

	"github.com/JUSTINWMYLES/gamma/tts/api-go/internal/app"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	cfg := app.LoadConfig()
	if cfg.APIToken() == "" {
		log.Printf("[tts-api] WARNING: TTS_API_TOKEN is not set — API auth is DISABLED; all /tts/* endpoints are open. Set TTS_API_TOKEN outside local dev.")
	}
	server, err := app.NewServer(ctx, cfg)
	if err != nil {
		log.Fatalf("failed to start tts api: %v", err)
	}
	server.RunBackgroundLoops(ctx)

	// INF-24: bound every phase of a connection, not just the headers, so a
	// slow or stalled client cannot pin goroutines/sockets indefinitely.
	// WriteTimeout covers streaming an artifact (MP3s of a few hundred KB).
	httpServer := &http.Server{
		Addr:              fmt.Sprintf(":%s", cfg.Port),
		Handler:           server.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}

	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = httpServer.Shutdown(shutdownCtx)
	}()

	log.Printf("[tts-api] listening on :%s", cfg.Port)
	if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("tts api serve failed: %v", err)
	}
}
