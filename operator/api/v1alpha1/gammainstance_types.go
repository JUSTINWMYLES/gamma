package v1alpha1

import (
	"strings"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// M11: CEL validation — more than one server replica needs per-pod routing
// (Redis plus a public server URL: a public host in a networking mode that
// routes it, or client.serverUrl) or a @colyseus/proxy layer (the
// gamma.io/colyseus-proxy annotation). The rule lives here, not on
// ServerSpec, because it reads the redis, networking and client sections.
// The public-host part mirrors NetworkingSpec.PublicHost: networking.host in
// any mode but none, or networking.ingress.host in the (deprecated) ingress
// mode. (The null-coalesce `?? {}` form is NOT accepted by the apiserver's
// CEL compiler, so use `has()` + `in` — verified by the envtest suite, M9.)
// +kubebuilder:validation:XValidation:rule="self.server.replicas == 1 || (has(self.server.annotations) && 'gamma.io/colyseus-proxy' in self.server.annotations) || ((!has(self.redis) || !has(self.redis.enabled) || self.redis.enabled) && ((has(self.client.serverUrl) && self.client.serverUrl != '') || (has(self.networking) && ((has(self.networking.host) && self.networking.host != '' && (!has(self.networking.mode) || self.networking.mode != 'none')) || (((has(self.networking.mode) && self.networking.mode == 'ingress') || (!has(self.networking.mode) && has(self.networking.ingress) && has(self.networking.ingress.enabled) && self.networking.ingress.enabled)) && has(self.networking.ingress) && has(self.networking.ingress.host) && self.networking.ingress.host != '')))))",message="server.replicas > 1 needs per-pod routing (redis enabled plus a public host — networking.host, or networking.ingress.host in ingress mode — or client.serverUrl) or the gamma.io/colyseus-proxy annotation"

// GammaInstanceSpec defines the desired state of a Gamma deployment.
type GammaInstanceSpec struct {
	// Server configuration for the Colyseus game server.
	Server ServerSpec `json:"server"`
	// Client configuration for the nginx SPA frontend.
	Client ClientSpec `json:"client"`
	// Redis configuration. Colyseus RedisPresence/RedisDriver share only the
	// room directory and presence across pods (plus the short-lived snapshot
	// of a room moving between server pods, ADR-009); in-room game state is
	// pod-local and is NOT persisted in Redis, so a crashed server pod still
	// loses its rooms. More than one server pod needs Redis.
	// +optional
	Redis RedisSpec `json:"redis,omitempty"`
	// TTS configures News Broadcast speech. The game server calls a cloud
	// speech API (Azure AI Speech or Google Cloud Text-to-Speech) itself and
	// keeps the clips in its own memory, or first in the shared object store
	// when tts.objectStore.enabled; the operator deploys nothing for it and
	// only injects the server's configuration.
	// +optional
	TTS TTSSpec `json:"tts,omitempty"`
	// AudioOverlay configures infrastructure for the Audio Overlay game.
	// +optional
	AudioOverlay AudioOverlaySpec `json:"audioOverlay,omitempty"`
	// ObjectStore configures the S3-compatible object store shared by Audio
	// Overlay clip storage (audioOverlay.objectStore.enabled) and News
	// Broadcast clip storage (tts.objectStore.enabled). It is used only when
	// one of those is on: then the server is pointed at an external bucket
	// service (objectStore.external, e.g. Cloudflare R2) or, without one, at a
	// SeaweedFS the operator runs in the cluster.
	// +optional
	ObjectStore ObjectStoreSpec `json:"objectStore,omitempty"`
	// Networking configures how players reach the instance: a Cloudflare
	// Tunnel (the default once networking.host is set), a Gateway API
	// HTTPRoute, or the deprecated ingress-nginx Ingress.
	// +optional
	Networking NetworkingSpec `json:"networking,omitempty"`
	// Autoscaling configuration for the server deployment.
	// +optional
	Autoscaling *AutoscalingSpec `json:"autoscaling,omitempty"`
	// Observability configures OpenTelemetry tracing and metrics export.
	// +optional
	Observability ObservabilitySpec `json:"observability,omitempty"`
	// Turnstile configures optional Cloudflare Turnstile verification on room
	// creation. When set, the client container receives GAMMA_TURNSTILE_SITE_KEY
	// and the server container receives TURNSTILE_SECRET_KEY (via secretKeyRef)
	// plus TURNSTILE_EXPECTED_HOSTNAME. Omitting this field leaves Turnstile off.
	// +optional
	Turnstile *TurnstileSpec `json:"turnstile,omitempty"`
	// Region is an informational label for future multi-region federation.
	// +optional
	Region string `json:"region,omitempty"`
}

// ServerSpec defines the desired state for the Gamma server component.
// The replica rule (M11) is on GammaInstanceSpec.
type ServerSpec struct {
	// Container image for the Gamma Colyseus server.
	Image string `json:"image"`
	// Number of server pod replicas.
	// Colyseus rooms live in local memory, so a client must reach the pod that
	// hosts its room. More than 1 replica needs either per-pod routing — Redis
	// enabled and a public server URL (networking.host, networking.ingress.host
	// in ingress mode, or client.serverUrl): the server runs as a StatefulSet and each pod is
	// reached at <server URL>/p/<ordinal> — or a @colyseus/proxy layer (the
	// gamma.io/colyseus-proxy annotation). With per-pod routing, a pod that
	// is shutting down hands its rooms to another pod at the next lobby or
	// results screen; 2 replicas give rollouts and node drains without ending
	// games.
	// +kubebuilder:default=1
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:validation:Maximum=100
	// +optional
	Replicas *int32 `json:"replicas,omitempty"`
	// Port the Colyseus server listens on.
	// +kubebuilder:default=2567
	// +kubebuilder:validation:Minimum=1024
	// +kubebuilder:validation:Maximum=65535
	// +optional
	Port int32 `json:"port,omitempty"`
	// Resource requirements for server pods.
	// +optional
	Resources corev1.ResourceRequirements `json:"resources,omitempty"`
	// Additional environment variables injected into server pods.
	// +optional
	Env []corev1.EnvVar `json:"env,omitempty"`
	// SecretEnvVars loads environment variables from Kubernetes Secrets.
	// Use this for sensitive values such as third-party API keys (e.g. a GIF
	// service API key) that must not be stored in plain text in the CR spec.
	// +optional
	SecretEnvVars []SecretEnvVar `json:"secretEnvVars,omitempty"`
	// Annotations applied to the server Deployment.
	// Special annotations:
	//   "gamma.io/colyseus-proxy" — when present, indicates a @colyseus/proxy
	//   layer is deployed, enabling multi-replica room-aware routing.
	// +optional
	Annotations map[string]string `json:"annotations,omitempty"`
	// AllowedOrigins lists the browser origins permitted to connect to the
	// server (HTTP CORS + WebSocket origin validation). The operator joins the
	// entries with commas into the server container's ALLOWED_ORIGINS env var.
	// When empty, the server fails closed and only allows same-origin requests
	// (D19). Example: ["https://gamma.example.com"].
	// +optional
	AllowedOrigins []string `json:"allowedOrigins,omitempty"`
	// MaxRoomsPerPod caps how many rooms one server process hosts
	// (MAX_ROOMS_PER_PROCESS); 0 means no cap. Unset leaves the server's own
	// default.
	// +kubebuilder:validation:Minimum=0
	// +optional
	MaxRoomsPerPod *int32 `json:"maxRoomsPerPod,omitempty"`
	// RoomCreateLimit limits how many rooms one client address may create in
	// a time window. The client address comes from the header the operator
	// picks for the networking mode (CLIENT_IP_HEADER).
	// +optional
	RoomCreateLimit *RoomCreateLimitSpec `json:"roomCreateLimit,omitempty"`
	// ClientUpdate tells app clients older than a minimum version to update,
	// with links to the app stores.
	// +optional
	ClientUpdate *ClientUpdateSpec `json:"clientUpdate,omitempty"`
}

// RoomCreateLimitSpec limits room creation per client address. Each field is
// passed to the server only when set.
type RoomCreateLimitSpec struct {
	// PerAddress is how many rooms one client address may create per window
	// (ROOM_CREATE_PER_ADDRESS_LIMIT); 0 turns the limit off.
	// +kubebuilder:validation:Minimum=0
	// +optional
	PerAddress *int32 `json:"perAddress,omitempty"`
	// WindowSeconds is the length of the window (ROOM_CREATE_WINDOW_SECONDS).
	// +kubebuilder:validation:Minimum=1
	// +optional
	WindowSeconds *int32 `json:"windowSeconds,omitempty"`
}

// ClientUpdateSpec configures the "please update" prompt for app clients.
// Each field is passed to the server only when set.
type ClientUpdateSpec struct {
	// MinVersion is the oldest client version the server accepts
	// (MIN_CLIENT_VERSION), as MAJOR.MINOR.PATCH, e.g. "1.4.0".
	// +kubebuilder:validation:Pattern=`^\d+\.\d+\.\d+$`
	// +optional
	MinVersion string `json:"minVersion,omitempty"`
	// AppStoreURL is the iOS App Store link shown with the prompt
	// (APP_STORE_URL).
	// +kubebuilder:validation:MaxLength=2048
	// +optional
	AppStoreURL string `json:"appStoreUrl,omitempty"`
	// PlayStoreURL is the Google Play link shown with the prompt
	// (PLAY_STORE_URL).
	// +kubebuilder:validation:MaxLength=2048
	// +optional
	PlayStoreURL string `json:"playStoreUrl,omitempty"`
}

// SecretEnvVar describes a single environment variable whose value is sourced
// from a key in a Kubernetes Secret.
type SecretEnvVar struct {
	// Name of the environment variable to expose in the server container.
	Name string `json:"name"`
	// SecretName is the name of the Kubernetes Secret in the same namespace.
	SecretName string `json:"secretName"`
	// SecretKey is the key within the Secret whose value will be used.
	SecretKey string `json:"secretKey"`
}

// ClientSpec defines the desired state for the Gamma client component.
type ClientSpec struct {
	// Container image for the Gamma client (nginx SPA).
	Image string `json:"image"`
	// Number of client pod replicas.
	// +kubebuilder:default=1
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:validation:Maximum=100
	// +optional
	Replicas *int32 `json:"replicas,omitempty"`
	// Resource requirements for client pods.
	// +optional
	Resources corev1.ResourceRequirements `json:"resources,omitempty"`
	// ServerURL overrides the public Colyseus base URL consumed by browsers.
	// This value is injected into the client container at runtime and should
	// point at a browser-reachable endpoint such as wss://gamma.example.com/ws.
	// When omitted, the client derives the URL from window.location.
	// +optional
	ServerURL string `json:"serverUrl,omitempty"`
	// AppLinks lets the store apps open this site's join links
	// (https://<host>/?join=CODE, the TV's QR code) instead of the browser.
	// The client pods publish /.well-known/assetlinks.json (Android App
	// Links) and /.well-known/apple-app-site-association (iOS Universal
	// Links) from it, each only when its list is set.
	// +optional
	AppLinks *AppLinksSpec `json:"appLinks,omitempty"`
}

// AppLinksSpec names the apps allowed to open this site's links. The values
// are public (they are served to anyone), so they are plain env on the client
// container: GAMMA_ANDROID_PACKAGE, GAMMA_ANDROID_CERT_FINGERPRINTS and
// GAMMA_IOS_APP_IDS.
type AppLinksSpec struct {
	// AndroidPackage is the Android application id. Empty means the app's,
	// com.gamma.party.
	// +kubebuilder:validation:Pattern=`^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$`
	// +kubebuilder:validation:MaxLength=255
	// +optional
	AndroidPackage string `json:"androidPackage,omitempty"`
	// AndroidCertFingerprints are the SHA-256 fingerprints of the keys that
	// sign the Android app, as Play Console shows them (Test and release →
	// App integrity → App signing), e.g. "14:6D:E9:…:B5". Setting one
	// publishes assetlinks.json.
	// +kubebuilder:validation:MaxItems=10
	// +kubebuilder:validation:items:Pattern=`^([0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$`
	// +optional
	AndroidCertFingerprints []string `json:"androidCertFingerprints,omitempty"`
	// IOSAppIDs are "<Team ID>.<bundle id>" values, e.g.
	// "ABCDE12345.com.gamma.party". Setting one publishes
	// apple-app-site-association.
	// +kubebuilder:validation:MaxItems=10
	// +kubebuilder:validation:items:Pattern=`^[A-Z0-9]{10}\.[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$`
	// +kubebuilder:validation:items:MaxLength=255
	// +optional
	IOSAppIDs []string `json:"iosAppIds,omitempty"`
}

// RedisSpec defines the desired state for the Redis component.
type RedisSpec struct {
	// Whether to deploy a Redis StatefulSet (room directory/presence and room
	// hand-off snapshots only — in-room game state stays pod-local). Required
	// for more than one server pod (per-pod routing, ADR-009).
	// +kubebuilder:default=true
	// +optional
	Enabled *bool `json:"enabled,omitempty"`
	// Container image for Redis.
	// +kubebuilder:default="redis:7-alpine"
	// +optional
	Image string `json:"image,omitempty"`
	// Resource requirements for Redis pods.
	// +optional
	Resources corev1.ResourceRequirements `json:"resources,omitempty"`
	// Persistent storage configuration.
	// +optional
	Storage RedisStorageSpec `json:"storage,omitempty"`
	// MaxMemory sets the Redis maxmemory limit (e.g. "256mb", "1gb").
	// When empty, defaults to "200mb", clamped to 80% of the Redis container
	// memory limit so a small limit cannot OOM-kill Redis.
	// +optional
	MaxMemory string `json:"maxMemory,omitempty"`
}

// RedisStorageSpec defines Redis persistent storage settings.
type RedisStorageSpec struct {
	// PVC size for Redis data.
	// +kubebuilder:default="1Gi"
	// +optional
	Size string `json:"size,omitempty"`
	// StorageClass name. Empty uses cluster default.
	// +optional
	StorageClassName string `json:"storageClassName,omitempty"`
}

// TTS engines (spec.tts.engine, the server's TTS_ENGINE).
const (
	// TTSEngineNone turns speech off: News Broadcast shows captions only.
	TTSEngineNone = "none"
	// TTSEngineAzure uses Azure AI Speech.
	TTSEngineAzure = "azure"
	// TTSEngineGoogle uses Google Cloud Text-to-Speech.
	TTSEngineGoogle = "google"
)

// TTSSpec configures News Broadcast speech. The game server calls the cloud
// speech API directly. By default it makes each clip just in time and keeps it
// in its own memory; with objectStore.enabled it makes clips ahead and keeps
// them in the shared object store until they air. Either way browsers fetch
// clips from the server at /api/tts/audio/<id>. The operator deploys nothing for TTS: it only
// injects the server env (TTS_ENGINE, the engine's settings, and the API key
// through a secretKeyRef). Free tiers: Azure F0 includes 0.5M characters a
// month; Google needs billing enabled and includes about 1M characters a month
// for WaveNet/Neural2/Chirp 3 HD voices and 4M for Standard voices.
// +kubebuilder:validation:XValidation:rule="!has(self.engine) || self.engine == 'none' || (has(self.secretRef) && size(self.secretRef.name) > 0)",message="tts.secretRef.name is required when tts.engine is azure or google"
// +kubebuilder:validation:XValidation:rule="!has(self.engine) || self.engine != 'azure' || (has(self.azure) && has(self.azure.region) && size(self.azure.region) > 0)",message="tts.azure.region is required when tts.engine is azure"
type TTSSpec struct {
	// Engine selects the speech API: "azure" (Azure AI Speech), "google"
	// (Google Cloud Text-to-Speech) or "none" (no speech; News Broadcast shows
	// captions only and no TTS env is injected).
	// +kubebuilder:validation:Enum=none;azure;google
	// +kubebuilder:default=none
	// +optional
	Engine string `json:"engine,omitempty"`
	// Azure configures the Azure AI Speech engine (engine: azure).
	// +optional
	Azure TTSAzureSpec `json:"azure,omitempty"`
	// SecretRef names the Secret holding the engine's API key. Required when
	// engine is azure or google.
	// +optional
	SecretRef *TTSSecretRef `json:"secretRef,omitempty"`
	// DailyCharLimit caps how many characters each server process sends to
	// the speech API per day (TTS_DAILY_CHAR_LIMIT); past it, lines are
	// captions only. The cap is per process, so with several server pods the
	// total can reach pods x limit. 0 means no cap.
	// +kubebuilder:validation:Minimum=0
	// +optional
	DailyCharLimit int64 `json:"dailyCharLimit,omitempty"`
	// RequestsPerMinute caps how many requests each server process sends to
	// the speech API per minute (TTS_REQUESTS_PER_MINUTE). Use it to stay
	// under the engine's rate limit: Azure's free F0 tier allows 20 requests a
	// minute, so set 18 there. Like dailyCharLimit the cap is per process, so
	// with several server pods the total can reach pods x limit. 0 means no
	// limit.
	// +kubebuilder:validation:Minimum=0
	// +optional
	RequestsPerMinute int32 `json:"requestsPerMinute,omitempty"`
	// ObjectStore makes clips ahead and keeps them in the shared object store
	// (spec.objectStore) until they air, instead of just in time in server
	// memory.
	// +optional
	ObjectStore TTSObjectStoreSpec `json:"objectStore,omitempty"`
}

// TTSAzureSpec configures the Azure AI Speech engine.
type TTSAzureSpec struct {
	// Region of the Azure Speech resource, e.g. "eastus"
	// (AZURE_SPEECH_REGION). Required when engine is azure.
	// +optional
	Region string `json:"region,omitempty"`
	// Endpoint overrides the regional endpoint the server derives from the
	// region (AZURE_SPEECH_ENDPOINT), e.g. for a custom domain. Leave empty
	// for the standard regional endpoint.
	// +optional
	Endpoint string `json:"endpoint,omitempty"`
}

// TTSSecretRef names a user-managed Secret, in the GammaInstance's namespace,
// that holds the speech API key. The operator never reads it: the key reaches
// the server through a secretKeyRef, never as a plain env value in the pod
// spec. The default key names match the env names, so a Secret made with
// `kubectl create secret generic <name> --from-literal=AZURE_SPEECH_KEY=...`
// needs no key settings.
type TTSSecretRef struct {
	// Name of the Secret.
	// +kubebuilder:validation:MinLength=1
	Name string `json:"name"`
	// AzureKey is the key in the Secret holding the Azure Speech resource key
	// (injected as AZURE_SPEECH_KEY when engine is azure).
	// +kubebuilder:default="AZURE_SPEECH_KEY"
	// +optional
	AzureKey string `json:"azureKey,omitempty"`
	// GoogleKey is the key in the Secret holding the Google Cloud API key
	// (injected as GOOGLE_TTS_API_KEY when engine is google).
	// +kubebuilder:default="GOOGLE_TTS_API_KEY"
	// +optional
	GoogleKey string `json:"googleKey,omitempty"`
}

// TTSObjectStoreSpec defines how News Broadcast uses the shared object store.
type TTSObjectStoreSpec struct {
	// Enabled keeps clips in the shared S3-compatible object store
	// (spec.objectStore; TTS_OBJECT_STORE_* env). Without it, clips are made
	// just in time: only the segment on air and the next one are
	// synthesized, in server memory, and each is freed once aired. With it,
	// every clip is made as soon as its script is filed and kept in the
	// bucket only; the server pulls it into memory when the segment before it
	// goes on air and deletes it from memory and the bucket once aired (and
	// when the room ends). Each clip then has minutes, not one segment's
	// length, to ride out a slow or failing engine, while memory still holds
	// about two clips per room; but a room that ends early has paid for
	// segments that never aired. Browsers still fetch clips only through the
	// server, never from the bucket. Ignored when engine is none.
	// +kubebuilder:default=false
	// +optional
	Enabled bool `json:"enabled,omitempty"`
	// BucketName is the bucket used for synthesized clips.
	// +kubebuilder:default="gamma-tts-clips"
	// +optional
	BucketName string `json:"bucketName,omitempty"`
	// Prefix namespaces clip objects within the bucket.
	// +kubebuilder:default="tts"
	// +optional
	Prefix string `json:"prefix,omitempty"`
}

// ObjectStoreSpec configures the S3-compatible object store shared by Audio
// Overlay and News Broadcast clip storage. Nothing is deployed or injected
// unless audioOverlay.objectStore.enabled or tts.objectStore.enabled (with a
// TTS engine) uses it. Then, with external set, the server uses that bucket
// service and no SeaweedFS is deployed; otherwise the operator runs a
// single-replica SeaweedFS in the cluster, configured by the other fields.
// +kubebuilder:validation:XValidation:rule="!has(self.external) || (has(self.external.secretRef.name) && size(self.external.secretRef.name) > 0)",message="objectStore.external.secretRef.name is required"
type ObjectStoreSpec struct {
	// External points the server at an S3-compatible service outside the
	// cluster, such as Cloudflare R2 or AWS S3. When set, no SeaweedFS is
	// deployed and the in-cluster fields below are ignored.
	// +optional
	External *ExternalObjectStoreSpec `json:"external,omitempty"`
	// Container image for the in-cluster object store (SeaweedFS).
	// +kubebuilder:default="chrislusf/seaweedfs:4.21"
	// +optional
	Image string `json:"image,omitempty"`
	// Resource requirements for the in-cluster object store pod.
	// +optional
	Resources corev1.ResourceRequirements `json:"resources,omitempty"`
	// Persistent storage configuration for the in-cluster object store.
	// +optional
	Storage ObjectStoreStorageSpec `json:"storage,omitempty"`
	// Service ports exposed by the in-cluster object store.
	// +optional
	Ports ObjectStorePortsSpec `json:"ports,omitempty"`
	// Bootstrap credentials enforced by the in-cluster object store and used
	// by the game server.
	// +optional
	Credentials ObjectStoreCredentialsSpec `json:"credentials,omitempty"`
}

// ExternalObjectStoreSpec describes an S3-compatible service outside the
// cluster. Its settings reach the server as AUDIO_OVERLAY_OBJECT_STORE_* and
// TTS_OBJECT_STORE_* (for whichever features use the store).
type ExternalObjectStoreSpec struct {
	// Endpoint is the S3 API host, with an optional port and no scheme or
	// path, e.g. "<account-id>.r2.cloudflarestorage.com" for Cloudflare R2.
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:Pattern=`^[^/]+$`
	Endpoint string `json:"endpoint"`
	// UseSSL connects to the endpoint over HTTPS.
	// +kubebuilder:default=true
	// +optional
	UseSSL *bool `json:"useSSL,omitempty"`
	// Region of the bucket service, e.g. "auto" for Cloudflare R2 or
	// "eu-west-1" for AWS S3. Empty leaves the server's client default.
	// +optional
	Region string `json:"region,omitempty"`
	// SecretRef references a Secret in the same namespace with keys named
	// "accessKey" and "secretKey" (for R2: an API token's Access Key ID and
	// Secret Access Key). The operator never reads it; the keys reach the
	// server through secretKeyRefs.
	SecretRef corev1.LocalObjectReference `json:"secretRef"`
}

// ObjectStoreStorageSpec defines object store persistent storage settings.
type ObjectStoreStorageSpec struct {
	// PVC size for object store data.
	// +kubebuilder:default="5Gi"
	// +optional
	Size string `json:"size,omitempty"`
	// StorageClass name. Empty uses cluster default.
	// +optional
	StorageClassName string `json:"storageClassName,omitempty"`
}

// ObjectStorePortsSpec defines the ports of the in-cluster object store.
type ObjectStorePortsSpec struct {
	// API is the S3-compatible API port (the only port on the Service).
	// +kubebuilder:default=8333
	// +kubebuilder:validation:Minimum=1024
	// +kubebuilder:validation:Maximum=65535
	// +optional
	API int32 `json:"api,omitempty"`
	// Console is the SeaweedFS filer port, reachable only inside the pod
	// (the master listens on Console+1).
	// +kubebuilder:default=9333
	// +kubebuilder:validation:Minimum=1024
	// +kubebuilder:validation:Maximum=65535
	// +optional
	Console int32 `json:"console,omitempty"`
}

// ObjectStoreCredentialsSpec defines the in-cluster object store bootstrap
// credentials.
type ObjectStoreCredentialsSpec struct {
	// SecretRef references a Kubernetes Secret that holds object store
	// credentials. The secret must contain keys named "accessKey" and
	// "secretKey". When unset, the operator generates random credentials.
	// +optional
	SecretRef *corev1.LocalObjectReference `json:"secretRef,omitempty"`
}

// AudioOverlaySpec defines infrastructure options for the Audio Overlay game.
type AudioOverlaySpec struct {
	// ObjectStore enables storage of recorded Audio Overlay clips in the shared
	// S3-compatible object store (spec.objectStore). Browsers still fetch clips
	// through the Gamma server proxy, never directly from the object store.
	// +optional
	ObjectStore AudioOverlayObjectStoreSpec `json:"objectStore,omitempty"`
}

// AudioOverlayObjectStoreSpec defines how Audio Overlay uses the shared object store.
type AudioOverlayObjectStoreSpec struct {
	// Enabled stores Audio Overlay clips in the shared S3-compatible object store
	// instead of sending base64 payloads during playback whenever the store is
	// available. When false, Audio Overlay keeps the inline/base64 behavior.
	// +kubebuilder:default=false
	// +optional
	Enabled bool `json:"enabled,omitempty"`
	// BucketName is the bucket used for recorded Audio Overlay clips.
	// +kubebuilder:default="gamma-audio-overlay-clips"
	// +optional
	BucketName string `json:"bucketName,omitempty"`
	// Prefix namespaces Audio Overlay clip objects within the bucket.
	// +kubebuilder:default="audio-overlay-clips"
	// +optional
	Prefix string `json:"prefix,omitempty"`
}

// Networking modes (spec.networking.mode).
const (
	// NetworkingModeTunnel runs cloudflared in the cluster: a Cloudflare
	// Tunnel carries all traffic, Cloudflare terminates TLS, and the routing
	// lives in an operator-generated cloudflared config.
	NetworkingModeTunnel = "tunnel"
	// NetworkingModeGateway attaches operator-generated Gateway API
	// HTTPRoutes to a Gateway the user runs.
	NetworkingModeGateway = "gateway"
	// NetworkingModeIngress is the deprecated ingress-nginx Ingress.
	NetworkingModeIngress = "ingress"
	// NetworkingModeNone exposes nothing (port-forward, or your own edge in
	// front of the Services).
	NetworkingModeNone = "none"
)

// DefaultCloudflaredImage is the cloudflared image used when
// networking.tunnel.image is empty.
const DefaultCloudflaredImage = "cloudflare/cloudflared:2026.12.0"

// NetworkingSpec defines how players reach the instance.
//
// The mode is spec.networking.mode when set. When it is not set, an enabled
// networking.ingress keeps the deprecated ingress mode (manifests written for
// earlier operator versions keep working), networking.host or
// networking.tunnel selects a Cloudflare Tunnel, and otherwise nothing is
// exposed.
// +kubebuilder:validation:XValidation:rule="!has(self.mode) || self.mode == 'ingress' || !has(self.ingress) || !has(self.ingress.enabled) || !self.ingress.enabled",message="networking.ingress.enabled belongs to the deprecated ingress mode: remove it, or set networking.mode to ingress"
// +kubebuilder:validation:XValidation:rule="!(has(self.mode) ? self.mode == 'tunnel' : (!(has(self.ingress) && has(self.ingress.enabled) && self.ingress.enabled) && ((has(self.host) && size(self.host) > 0) || has(self.tunnel)))) || (has(self.host) && size(self.host) > 0 && has(self.tunnel))",message="tunnel mode (the default when networking.host is set) needs networking.host and networking.tunnel (tunnelId and credentialsSecretRef)"
// +kubebuilder:validation:XValidation:rule="!has(self.mode) || self.mode != 'gateway' || (has(self.host) && size(self.host) > 0 && has(self.gateway))",message="gateway mode needs networking.host and networking.gateway.parentRef"
type NetworkingSpec struct {
	// Mode selects how traffic reaches the instance: "tunnel" (Cloudflare
	// Tunnel: the operator runs cloudflared and generates its routing),
	// "gateway" (HTTPRoutes attached to your Gateway API Gateway), "ingress"
	// (deprecated: an ingress-nginx Ingress) or "none". When unset: ingress
	// if networking.ingress.enabled, else tunnel if networking.host or
	// networking.tunnel is set, else none.
	// +kubebuilder:validation:Enum=tunnel;gateway;ingress;none
	// +optional
	Mode string `json:"mode,omitempty"`
	// Host is the public hostname players use, e.g. "gamma.example.com". The
	// tunnel and gateway modes route only this host; the ingress mode uses it
	// when networking.ingress.host is empty. The web client's server URL
	// (wss://<host>/ws) and each server pod's address (<host>/ws/p/<n>) are
	// derived from it.
	// +kubebuilder:validation:MaxLength=253
	// +kubebuilder:validation:Pattern=`^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$`
	// +optional
	Host string `json:"host,omitempty"`
	// Tunnel configures the Cloudflare Tunnel mode.
	// +optional
	Tunnel *TunnelSpec `json:"tunnel,omitempty"`
	// Gateway configures the Gateway API mode.
	// +optional
	Gateway *GatewaySpec `json:"gateway,omitempty"`
	// Ingress configures the deprecated ingress mode (an ingress-nginx
	// Ingress). The ingress-nginx project was retired in March 2026; use the
	// tunnel or gateway mode for new instances.
	// +optional
	Ingress IngressSpec `json:"ingress,omitempty"`
}

// TunnelSpec configures a locally-managed Cloudflare Tunnel: one made with
// `cloudflared tunnel create`, whose routing comes from the config file the
// operator generates. A tunnel created in the Cloudflare dashboard is
// remotely managed: it is run with a token and ignores a local config's
// ingress rules, so it does not work here.
type TunnelSpec struct {
	// TunnelID is the tunnel's UUID, as printed by `cloudflared tunnel
	// create` (and `cloudflared tunnel list`).
	// +kubebuilder:validation:Pattern=`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`
	TunnelID string `json:"tunnelId"`
	// CredentialsSecretRef names the Secret, in the instance's namespace,
	// holding the tunnel credentials file (<tunnel-UUID>.json from
	// `cloudflared tunnel create`). The operator never reads it; cloudflared
	// mounts it.
	CredentialsSecretRef TunnelCredentialsSecretRef `json:"credentialsSecretRef"`
	// Image is the cloudflared container image.
	// +kubebuilder:default="cloudflare/cloudflared:2026.12.0"
	// +optional
	Image string `json:"image,omitempty"`
	// Replicas is the number of cloudflared pods. They spread across nodes
	// and each keeps its own connections to Cloudflare, which sends a request
	// to whichever is closest and retries another if it fails.
	// +kubebuilder:default=2
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:validation:Maximum=10
	// +optional
	Replicas *int32 `json:"replicas,omitempty"`
	// Resources for the cloudflared pods. Empty gives Guaranteed defaults
	// (100m CPU, 128Mi memory).
	// +optional
	Resources corev1.ResourceRequirements `json:"resources,omitempty"`
}

// TunnelCredentialsSecretRef names the Secret key holding the tunnel
// credentials file.
type TunnelCredentialsSecretRef struct {
	// Name of the Secret.
	// +kubebuilder:validation:MinLength=1
	Name string `json:"name"`
	// Key in the Secret holding the credentials JSON.
	// +kubebuilder:default="credentials.json"
	// +optional
	Key string `json:"key,omitempty"`
}

// GatewaySpec configures the Gateway API mode. The operator creates
// HTTPRoutes (gateway.networking.k8s.io/v1) attached to an existing Gateway;
// it does not deploy a Gateway or a Gateway controller.
type GatewaySpec struct {
	// ParentRef is the Gateway the HTTPRoutes attach to. Its listener must
	// admit routes from the instance's namespace (allowedRoutes).
	ParentRef GatewayParentRef `json:"parentRef"`
	// TLS says whether players reach the Gateway over HTTPS (the Gateway, or
	// Cloudflare in front of it, terminates TLS). It sets the scheme of the
	// server URL handed to the web client: wss:// when true, ws:// when false.
	// +kubebuilder:default=true
	// +optional
	TLS *bool `json:"tls,omitempty"`
	// BehindCloudflare says the Gateway is reached through Cloudflare's proxy,
	// so the server takes the client address from CF-Connecting-IP instead of
	// X-Forwarded-For. Allow only Cloudflare's address ranges to reach the
	// Gateway's load balancer, or clients can forge the header.
	// +optional
	BehindCloudflare bool `json:"behindCloudflare,omitempty"`
}

// GatewayParentRef names the Gateway HTTPRoutes attach to.
type GatewayParentRef struct {
	// Name of the Gateway.
	// +kubebuilder:validation:MinLength=1
	Name string `json:"name"`
	// Namespace of the Gateway. Empty means the instance's namespace.
	// +optional
	Namespace string `json:"namespace,omitempty"`
	// SectionName attaches to one listener of the Gateway only.
	// +optional
	SectionName string `json:"sectionName,omitempty"`
}

// IngressSpec defines the desired state for the Ingress resource (the
// deprecated ingress mode).
type IngressSpec struct {
	// Whether to create an Ingress resource. With networking.mode unset, this
	// selects the deprecated ingress mode.
	// +optional
	Enabled bool `json:"enabled,omitempty"`
	// Ingress class name.
	// +optional
	ClassName string `json:"className,omitempty"`
	// Hostname for the Ingress resource. Empty falls back to networking.host.
	// +optional
	Host string `json:"host,omitempty"`
	// TLS configuration.
	// +optional
	TLS IngressTLSSpec `json:"tls,omitempty"`
	// Extra ingress annotations.
	// +optional
	Annotations map[string]string `json:"annotations,omitempty"`
}

// IngressTLSSpec defines TLS settings for the Ingress.
type IngressTLSSpec struct {
	// Whether to enable TLS.
	// +optional
	Enabled bool `json:"enabled,omitempty"`
	// Secret name containing TLS certificate.
	// +optional
	SecretName string `json:"secretName,omitempty"`
}

// AutoscalingSpec defines autoscaling settings for server pods.
// M11: CEL validation — an HPA with max < min previously only surfaced as a
// permanent Failed phase after the apiserver rejected the HPA.
// +kubebuilder:validation:XValidation:rule="self.maxReplicas >= self.minReplicas",message="autoscaling.maxReplicas must be >= autoscaling.minReplicas"
type AutoscalingSpec struct {
	// Whether to create an HPA for the server deployment.
	Enabled bool `json:"enabled"`
	// Minimum number of replicas.
	// +kubebuilder:default=1
	// +kubebuilder:validation:Minimum=1
	// +optional
	MinReplicas int32 `json:"minReplicas,omitempty"`
	// Maximum number of replicas.
	// +kubebuilder:default=10
	// +optional
	MaxReplicas int32 `json:"maxReplicas,omitempty"`
	// Target CPU utilization percentage.
	// +kubebuilder:default=70
	// +optional
	TargetCPUUtilizationPercentage int32 `json:"targetCPUUtilizationPercentage,omitempty"`
}

// ObservabilitySpec configures OpenTelemetry tracing and metrics export for the
// server component. The server reads OTEL_ENABLED, OTEL_EXPORTER_OTLP_ENDPOINT,
// and OTEL_SERVICE_NAME at startup; this spec translates those values into
// container environment variables automatically.
type ObservabilitySpec struct {
	// Whether to enable OpenTelemetry telemetry.
	// When false the operator injects OTEL_ENABLED=false, disabling all traces
	// and metrics regardless of the image's built-in defaults.
	// When true the operator injects OTEL_ENABLED=true and, if otlpEndpoint is
	// set, OTEL_EXPORTER_OTLP_ENDPOINT pointing at your OTEL Collector.
	// When the field is omitted entirely, no OTEL_* vars are injected and the
	// server falls back to its own built-in defaults.
	// +optional
	Enabled *bool `json:"enabled,omitempty"`
	// OTLPEndpoint is the base URL of an OpenTelemetry Collector that accepts
	// OTLP/HTTP (e.g. http://otel-collector.monitoring.svc:4318).
	// Traces are sent to <otlpEndpoint>/v1/traces and metrics to
	// <otlpEndpoint>/v1/metrics every 10 seconds.
	// Required when enabled is true and you want telemetry to reach a collector;
	// omit to keep the server's default (http://localhost:4318).
	// +optional
	OTLPEndpoint string `json:"otlpEndpoint,omitempty"`
	// ServiceName overrides the OTEL service name reported in traces and metrics.
	// Defaults to "gamma-server" when not set.
	// +optional
	ServiceName string `json:"serviceName,omitempty"`
}

// GammaInstanceStatus defines the observed state of a Gamma deployment.
type GammaInstanceStatus struct {
	// Current phase of the deployment.
	// +kubebuilder:validation:Enum=Pending;Deploying;Running;Degraded;Failed
	// +optional
	Phase string `json:"phase,omitempty"`
	// Number of ready server replicas.
	// +optional
	ServerReadyReplicas int32 `json:"serverReadyReplicas,omitempty"`
	// Number of ready client replicas.
	// +optional
	ClientReadyReplicas int32 `json:"clientReadyReplicas,omitempty"`
	// Whether Redis is ready.
	// +optional
	RedisReady bool `json:"redisReady,omitempty"`
	// Whether the in-cluster object store (SeaweedFS) is ready. False when
	// none is deployed: nothing uses the object store, or it is external.
	// +optional
	ObjectStoreReady bool `json:"objectStoreReady,omitempty"`
	// Server service endpoint.
	// +optional
	ServerEndpoint string `json:"serverEndpoint,omitempty"`
	// Client service endpoint.
	// +optional
	ClientEndpoint string `json:"clientEndpoint,omitempty"`
	// Redis service endpoint.
	// +optional
	RedisEndpoint string `json:"redisEndpoint,omitempty"`
	// NetworkingMode is the networking mode the operator last applied
	// (tunnel, gateway, ingress or none). Leaving the gateway mode removes
	// the HTTPRoutes the operator made for it.
	// +optional
	NetworkingMode string `json:"networkingMode,omitempty"`
	// S3 endpoint the game server uses for clip storage: the in-cluster
	// object store Service or objectStore.external.endpoint. Empty when
	// nothing uses the object store.
	// +optional
	ObjectStoreEndpoint string `json:"objectStoreEndpoint,omitempty"`
	// Status conditions for each component.
	// +optional
	Conditions []metav1.Condition `json:"conditions,omitempty"`
	// Last observed generation of the spec.
	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:resource:shortName=gi
// +kubebuilder:subresource:status
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="Server",type=integer,JSONPath=`.status.serverReadyReplicas`
// +kubebuilder:printcolumn:name="Client",type=integer,JSONPath=`.status.clientReadyReplicas`
// +kubebuilder:printcolumn:name="Redis",type=boolean,JSONPath=`.status.redisReady`
// +kubebuilder:printcolumn:name="Network",type=string,JSONPath=`.status.networkingMode`
// +kubebuilder:printcolumn:name="TTS",type=string,JSONPath=`.spec.tts.engine`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`

// GammaInstance is the Schema for the gammainstances API.
type GammaInstance struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`
	Spec              GammaInstanceSpec   `json:"spec,omitempty"`
	Status            GammaInstanceStatus `json:"status,omitempty"`
}

// +kubebuilder:object:root=true

// GammaInstanceList contains a list of GammaInstance.
type GammaInstanceList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []GammaInstance `json:"items"`
}

func init() {
	SchemeBuilder.Register(&GammaInstance{}, &GammaInstanceList{})
}

// Helper methods for safe access to optional fields.

// ServerReplicas returns the desired server replica count, defaulting to 1.
func (s *ServerSpec) ServerReplicas() int32 {
	if s.Replicas != nil {
		return *s.Replicas
	}
	return 1
}

// ServerPort returns the server port, defaulting to 2567.
func (s *ServerSpec) ServerPort() int32 {
	if s.Port != 0 {
		return s.Port
	}
	return 2567
}

// ClientReplicas returns the desired client replica count, defaulting to 1.
func (c *ClientSpec) ClientReplicas() int32 {
	if c.Replicas != nil {
		return *c.Replicas
	}
	return 1
}

// IsRedisEnabled returns whether Redis is enabled, defaulting to true.
func (r *RedisSpec) IsRedisEnabled() bool {
	if r.Enabled != nil {
		return *r.Enabled
	}
	return true
}

// RedisImage returns the Redis container image, defaulting to redis:7-alpine.
func (r *RedisSpec) RedisImage() string {
	if r.Image != "" {
		return r.Image
	}
	return "redis:7-alpine"
}

// RedisStorageSize returns the PVC size, defaulting to 1Gi.
func (s *RedisStorageSpec) RedisStorageSize() string {
	if s.Size != "" {
		return s.Size
	}
	return "1Gi"
}

// MaxMemoryValue returns the Redis maxmemory setting, defaulting to 200mb.
func (r *RedisSpec) MaxMemoryValue() string {
	if r.MaxMemory != "" {
		return r.MaxMemory
	}
	return "200mb"
}

// EngineValue returns the TTS engine, defaulting to "none".
func (t *TTSSpec) EngineValue() string {
	if t.Engine != "" {
		return t.Engine
	}
	return TTSEngineNone
}

// IsEnabled returns whether a speech engine is configured.
func (t *TTSSpec) IsEnabled() bool {
	return t.EngineValue() != TTSEngineNone
}

// UsesObjectStore returns whether News Broadcast clips go to the shared
// object store: clip storage is on and an engine produces clips.
func (t *TTSSpec) UsesObjectStore() bool {
	return t.IsEnabled() && t.ObjectStore.Enabled
}

// AzureKeyName returns the Secret key holding the Azure Speech key.
func (r *TTSSecretRef) AzureKeyName() string {
	if r.AzureKey != "" {
		return r.AzureKey
	}
	return "AZURE_SPEECH_KEY"
}

// GoogleKeyName returns the Secret key holding the Google Cloud API key.
func (r *TTSSecretRef) GoogleKeyName() string {
	if r.GoogleKey != "" {
		return r.GoogleKey
	}
	return "GOOGLE_TTS_API_KEY"
}

// BucketNameValue returns the object-store bucket used for News Broadcast clips.
func (s *TTSObjectStoreSpec) BucketNameValue() string {
	if s.BucketName != "" {
		return s.BucketName
	}
	return "gamma-tts-clips"
}

// PrefixValue returns the object prefix used for News Broadcast clips.
func (s *TTSObjectStoreSpec) PrefixValue() string {
	if trimmed := strings.Trim(s.Prefix, "/"); trimmed != "" {
		return trimmed
	}
	return "tts"
}

// EffectiveMode returns the networking mode in force: spec.networking.mode
// when set; otherwise ingress for an enabled networking.ingress (manifests
// from before the mode field), tunnel when networking.host or
// networking.tunnel is set, else none.
func (n *NetworkingSpec) EffectiveMode() string {
	if n.Mode != "" {
		return n.Mode
	}
	if n.Ingress.Enabled {
		return NetworkingModeIngress
	}
	if n.Host != "" || n.Tunnel != nil {
		return NetworkingModeTunnel
	}
	return NetworkingModeNone
}

// PublicHost returns the public hostname players use and whether they reach
// it over TLS: tunnel mode always (Cloudflare terminates TLS), gateway mode
// per gateway.tls (default true), ingress mode per ingress.tls.enabled. The
// host is empty in mode none. The M11 CEL rule on GammaInstanceSpec mirrors
// this.
func (n *NetworkingSpec) PublicHost() (string, bool) {
	host, tls := n.publicHost()
	if host == "" {
		return "", false
	}
	return host, tls
}

func (n *NetworkingSpec) publicHost() (string, bool) {
	switch n.EffectiveMode() {
	case NetworkingModeTunnel:
		return n.Host, true
	case NetworkingModeGateway:
		tls := true
		if n.Gateway != nil && n.Gateway.TLS != nil {
			tls = *n.Gateway.TLS
		}
		return n.Host, tls
	case NetworkingModeIngress:
		host := n.Ingress.Host
		if host == "" {
			host = n.Host
		}
		return host, n.Ingress.TLS.Enabled
	}
	return "", false
}

// CloudflaredImage returns the cloudflared image.
func (t *TunnelSpec) CloudflaredImage() string {
	if t.Image != "" {
		return t.Image
	}
	return DefaultCloudflaredImage
}

// CloudflaredReplicas returns the number of cloudflared pods, defaulting to 2.
func (t *TunnelSpec) CloudflaredReplicas() int32 {
	if t.Replicas != nil {
		return *t.Replicas
	}
	return 2
}

// CredentialsKey returns the Secret key holding the credentials JSON.
func (r *TunnelCredentialsSecretRef) CredentialsKey() string {
	if r.Key != "" {
		return r.Key
	}
	return "credentials.json"
}

// IsExternal returns whether the object store is an external service.
func (s *ObjectStoreSpec) IsExternal() bool {
	return s.External != nil
}

// ObjectStoreImage returns the in-cluster object store container image.
func (s *ObjectStoreSpec) ObjectStoreImage() string {
	if s.Image != "" {
		return s.Image
	}
	return "chrislusf/seaweedfs:4.21"
}

// UseSSLValue returns whether to reach the external object store over HTTPS,
// defaulting to true.
func (s *ExternalObjectStoreSpec) UseSSLValue() bool {
	if s.UseSSL != nil {
		return *s.UseSSL
	}
	return true
}

// StorageSize returns the object store PVC size.
func (s *ObjectStoreStorageSpec) StorageSize() string {
	if s.Size != "" {
		return s.Size
	}
	return "5Gi"
}

// APIPort returns the object store S3-compatible API port.
func (s *ObjectStorePortsSpec) APIPort() int32 {
	if s.API != 0 {
		return s.API
	}
	return 8333
}

// ConsolePort returns the object store filer port.
func (s *ObjectStorePortsSpec) ConsolePort() int32 {
	if s.Console != 0 {
		return s.Console
	}
	return 9333
}

// UsesObjectStore returns whether Audio Overlay clip storage is enabled.
func (s *AudioOverlaySpec) UsesObjectStore() bool {
	return s.ObjectStore.Enabled
}

// BucketNameValue returns the object-store bucket used for Audio Overlay clips.
func (s *AudioOverlayObjectStoreSpec) BucketNameValue() string {
	if s.BucketName != "" {
		return s.BucketName
	}
	return "gamma-audio-overlay-clips"
}

// PrefixValue returns the object prefix used for Audio Overlay clips.
func (s *AudioOverlayObjectStoreSpec) PrefixValue() string {
	if s.Prefix != "" {
		trimmed := strings.Trim(s.Prefix, "/")
		if trimmed != "" {
			return trimmed
		}
	}
	return "audio-overlay-clips"
}

// TurnstileSpec configures optional Cloudflare Turnstile verification on room
// creation (issue #27). Both siteKey and secretRef are required so client and
// server stay in sync.
type TurnstileSpec struct {
	// SiteKey is the public Cloudflare Turnstile site key exposed to browsers
	// via /config.js (GAMMA_TURNSTILE_SITE_KEY).
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9_-]{1,128}$`
	SiteKey string `json:"siteKey"`
	// SecretRef names the Kubernetes Secret in the same namespace holding the
	// Turnstile secret key (injected into server pods as TURNSTILE_SECRET_KEY).
	SecretRef TurnstileSecretRef `json:"secretRef"`
	// ExpectedHostname restricts accepted tokens to this hostname
	// (TURNSTILE_EXPECTED_HOSTNAME). When omitted, the operator uses the
	// instance's public host (networking.host / networking.ingress.host) if set.
	// +kubebuilder:validation:MaxLength=255
	// +optional
	ExpectedHostname string `json:"expectedHostname,omitempty"`
}

// TurnstileSecretRef names the Secret key holding the Cloudflare Turnstile
// secret key.
type TurnstileSecretRef struct {
	// Name of the Secret in the instance's namespace.
	// +kubebuilder:validation:MinLength=1
	Name string `json:"name"`
	// Key in the Secret holding the Turnstile secret key.
	// +kubebuilder:default="TURNSTILE_SECRET_KEY"
	// +optional
	Key string `json:"key,omitempty"`
}

// SecretKeyName returns the Secret key holding the Turnstile secret key.
func (r *TurnstileSecretRef) SecretKeyName() string {
	if r != nil && r.Key != "" {
		return r.Key
	}
	return "TURNSTILE_SECRET_KEY"
}
