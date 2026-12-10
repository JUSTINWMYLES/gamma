package app

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

// newPreviewRegistry writes a manifest with three builtin voices: one with a
// curated preview clip on disk, one whose clip is missing, and one whose
// previewPath tries to leave the manifest directory.
func newPreviewRegistry(t *testing.T) (*VoiceRegistry, string) {
	t.Helper()
	tempDir := t.TempDir()
	manifestDir := filepath.Join(tempDir, "voices")
	if err := os.MkdirAll(filepath.Join(manifestDir, "previews"), 0o755); err != nil {
		t.Fatalf("create preview directory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(manifestDir, "previews", "with-clip.mp3"), []byte("ID3-fake-mp3-bytes"), 0o644); err != nil {
		t.Fatalf("write preview clip: %v", err)
	}
	// A real file just outside the manifest directory: "../outside.mp3".
	if err := os.WriteFile(filepath.Join(tempDir, "outside.mp3"), []byte("not a preview"), 0o644); err != nil {
		t.Fatalf("write outside file: %v", err)
	}
	manifestPath := filepath.Join(manifestDir, "manifest.json")

	manifest := `{
		"version": 1,
		"description": "preview test voices",
		"voices": [
			{
				"id": "with-clip",
				"label": "With Clip",
				"source": "builtin",
				"engineVoiceName": "alloy",
				"previewPath": "previews/with-clip.mp3"
			},
			{
				"id": "missing-clip",
				"label": "Missing Clip",
				"source": "builtin",
				"engineVoiceName": "alloy",
				"previewPath": "previews/missing-clip.mp3"
			},
			{
				"id": "escaping-clip",
				"label": "Escaping Clip",
				"source": "builtin",
				"engineVoiceName": "alloy",
				"previewPath": "../outside.mp3"
			}
		]
	}`
	if err := os.WriteFile(manifestPath, []byte(manifest), 0o644); err != nil {
		t.Fatalf("write manifest: %v", err)
	}
	registry, err := NewVoiceRegistry(manifestPath)
	if err != nil {
		t.Fatalf("create registry: %v", err)
	}
	return registry, manifestDir
}

func TestVoiceRegistryPreviewAvailability(t *testing.T) {
	t.Parallel()
	registry, _ := newPreviewRegistry(t)

	byID := map[string]VoicePreset{}
	for _, voice := range registry.List() {
		byID[voice.ID] = voice
	}
	if !byID["with-clip"].PreviewAvailable {
		t.Fatal("expected with-clip to report a curated preview")
	}
	if byID["missing-clip"].PreviewAvailable {
		t.Fatal("expected missing-clip to report no curated preview")
	}
	if byID["escaping-clip"].PreviewAvailable {
		t.Fatal("a previewPath outside the manifest directory must not count as a preview")
	}

	if path, ok := registry.PreviewFile("with-clip"); !ok || filepath.Base(path) != "with-clip.mp3" {
		t.Fatalf("PreviewFile(with-clip) = %q, %v", path, ok)
	}
	for _, id := range []string{"missing-clip", "escaping-clip", "unknown"} {
		if path, ok := registry.PreviewFile(id); ok {
			t.Fatalf("PreviewFile(%s) = %q, want none", id, path)
		}
	}
}

func TestVoiceRegistryPreviewFileRechecksDisk(t *testing.T) {
	t.Parallel()
	registry, manifestDir := newPreviewRegistry(t)

	if err := os.Remove(filepath.Join(manifestDir, "previews", "with-clip.mp3")); err != nil {
		t.Fatalf("remove preview clip: %v", err)
	}
	if _, ok := registry.PreviewFile("with-clip"); ok {
		t.Fatal("expected PreviewFile to notice the clip is gone")
	}
}

func TestVoiceRegistryPreviewRejectsOversizedClip(t *testing.T) {
	t.Parallel()
	registry, manifestDir := newPreviewRegistry(t)

	big := make([]byte, maxPreviewClipBytes+1)
	if err := os.WriteFile(filepath.Join(manifestDir, "previews", "with-clip.mp3"), big, 0o644); err != nil {
		t.Fatalf("write oversized clip: %v", err)
	}
	if _, ok := registry.PreviewFile("with-clip"); ok {
		t.Fatal("expected an oversized clip to be refused")
	}
}

func TestHandleVoicePreview(t *testing.T) {
	t.Parallel()
	gin.SetMode(gin.TestMode)
	registry, _ := newPreviewRegistry(t)
	s := &Server{voices: registry}
	r := gin.New()
	r.GET("/tts/voices/:voiceId/preview", s.handleVoicePreview)

	req := httptest.NewRequest(http.MethodGet, "/tts/voices/with-clip/preview", nil)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("curated preview: status=%d want=200", w.Code)
	}
	if got := w.Header().Get("Content-Type"); got != "audio/mpeg" {
		t.Fatalf("curated preview content type = %q", got)
	}
	if body := w.Body.String(); body != "ID3-fake-mp3-bytes" {
		t.Fatalf("curated preview body = %q", body)
	}

	for _, id := range []string{"missing-clip", "escaping-clip", "unknown"} {
		req = httptest.NewRequest(http.MethodGet, "/tts/voices/"+id+"/preview", nil)
		w = httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != http.StatusNotFound {
			t.Fatalf("%s preview: status=%d want=404", id, w.Code)
		}
		if !strings.Contains(w.Body.String(), "no curated preview") {
			t.Fatalf("%s preview body = %q", id, w.Body.String())
		}
	}
}

func TestPreviewContentType(t *testing.T) {
	t.Parallel()
	cases := map[string]string{
		"a.mp3":  "audio/mpeg",
		"a.WAV":  "audio/wav",
		"a.ogg":  "audio/ogg",
		"a.m4a":  "audio/mp4",
		"a.webm": "audio/webm",
		"a":      "audio/mpeg",
	}
	for name, want := range cases {
		if got := previewContentType(name); got != want {
			t.Fatalf("previewContentType(%q) = %q want %q", name, got, want)
		}
	}
}
