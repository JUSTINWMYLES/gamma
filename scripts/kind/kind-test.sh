#!/usr/bin/env bash
# scripts/kind/kind-test.sh
#
# The whole stack in a local kind cluster, the way production runs it, then
# tested from outside through the gateway:
#
#   - images built from this checkout (server, client, operator)
#   - Envoy Gateway (Gateway API) as the public edge, on http://localhost:$GAMMA_KIND_PORT
#   - the operator installed from helm/gamma-operator
#   - a GammaInstance with two server pods (per-pod routing, ADR-009), Redis
#     and the web app (scripts/kind/gammainstance.yaml)
#
# Checks: the per-pod routes, the app-link files (/.well-known/),
# scripts/uptime-check.mjs, a lobby moving to the other pod when its pod is
# deleted (scripts/kind/handoff-check.mjs), and the Playwright suite in a
# browser against the cluster (playwright.kind.config.ts).
#
# Usage:  scripts/kind/kind-test.sh [all|up|test|down]     (make test-kind)
#   all   up + test, then delete the cluster (kept with KIND_KEEP=1)
#   up    build, create the cluster and deploy; leaves it running
#   test  run the checks against a running cluster
#   down  delete the cluster
#
# Needs Docker, or nerdctl (rootless works) or Podman for kind's nodes; kind,
# kubectl and helm are used from PATH or downloaded once, at pinned versions
# with pinned checksums, into $GAMMA_KIND_CACHE. Node.js and the repo's
# npm install (colyseus.js, Playwright) run the checks.
#
# Settings (environment):
#   KIND_CLUSTER        cluster name (gamma-kind)
#   GAMMA_KIND_PORT     host port of the gateway on 127.0.0.1 (8480)
#   KIND_KEEP=1         `all`: keep the cluster afterwards
#   KIND_SKIP_BUILD=1   reuse the images already built (gamma-*:kind)
#   KIND_SKIP_BROWSER=1 skip the Playwright suite
#   CONTAINER_ENGINE    docker | nerdctl | podman (first one that answers)
#   GAMMA_KIND_CACHE    tools, downloads, image archives (~/.cache/gamma-kind)
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HERE="$REPO/scripts/kind"
CLUSTER="${KIND_CLUSTER:-gamma-kind}"
PORT="${GAMMA_KIND_PORT:-8480}"
BASE_URL="http://localhost:$PORT"
NAMESPACE=gamma
INSTANCE=gamma
CACHE="${GAMMA_KIND_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/gamma-kind}"
LOG_DIR="$REPO/test-results/kind"
IMAGES=(gamma-server:kind gamma-client:kind gamma-operator:kind)

# ── Pinned versions ──────────────────────────────────────────────────────────
KIND_VERSION=v0.33.0
KIND_NODE_IMAGE="kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5"
KUBECTL_VERSION=v1.37.4
HELM_VERSION=v4.3.3
ENVOY_GATEWAY_VERSION=v1.10.1
# install.yaml of that release: Gateway API + Envoy Gateway CRDs, controller.
ENVOY_GATEWAY_SHA256=fee298f4b50aecf1e61a356ca89df7efa12b07e897ed1e1a86f57e9fbe0ffb70

log() { printf '\n\033[1m── %s\033[0m\n' "$*"; }
die() { printf 'kind-test: %s\n' "$*" >&2; exit 1; }

platform() {
  local os arch
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  arch="$(uname -m)"
  case "$arch" in x86_64 | amd64) arch=amd64 ;; aarch64 | arm64) arch=arm64 ;; *) die "unsupported CPU: $arch" ;; esac
  case "$os" in linux | darwin) ;; *) die "unsupported OS: $os (use WSL on Windows)" ;; esac
  echo "$os-$arch"
}

# sha256 <tool> <os-arch>: the published checksum of each pinned download.
sha256_of() {
  case "$1:$2" in
    kind:linux-amd64) echo aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d ;;
    kind:linux-arm64) echo 20022bee6cfcd5086cb7234d218e3454e6090022f2a8f55d1fa7fcf42c3867a2 ;;
    kind:darwin-amd64) echo 5a99f26f57246dc9319dd294803313197a0f34d33c525b3ea8b655db5916ece0 ;;
    kind:darwin-arm64) echo 0c8c7dbe5e23594a198b786c4bc13dacc101fa6196b0cb0b23a1ca44e61f4b4f ;;
    kubectl:linux-amd64) echo dbb78632a3ce9f64c5dbe98bf4200d3063ef67f806745cdf95caf0e1497f4ca8 ;;
    kubectl:linux-arm64) echo 266da77a984d697e61062c7e37ddfee81b95804913ea7e564a9188a04784d871 ;;
    kubectl:darwin-amd64) echo c05ca5243893c412800aae8f5fbec76408775bc4df5bff20c0d174cc8a51f410 ;;
    kubectl:darwin-arm64) echo 8d1fa50cc2f7d4bce004a0fd91c3e4d25cb4f8af4ba72c0ca2f6087c594b4e70 ;;
    helm:linux-amd64) echo 6cdf79e68da335e67f615c89c9ff090ff4733dbfef5ee8fd5f93ffbdd7460656 ;;
    helm:linux-arm64) echo 4df87b2eb63600185b960efb3eb16524e4cc50a0165555943639fae4ca462637 ;;
    helm:darwin-amd64) echo 5507653dc84c6df03802241446486777b421737ea15cf16f5bc59db8b31244fe ;;
    helm:darwin-arm64) echo f9159afca8952e25e7fd4f9b74b07cb402b11a6c38c5366f930cfd2ef27f5462 ;;
    *) die "no pinned checksum for $1 on $2" ;;
  esac
}

sha256_file() {
  if command -v sha256sum >/dev/null; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi
}

# download <url> <dest> <sha256>: fetch to a temp name, keep it only if the
# checksum matches.
download() {
  local url="$1" dest="$2" want="$3" got
  mkdir -p "$(dirname "$dest")"
  curl -fsSL --retry 3 -o "$dest.part" "$url" || die "download failed: $url"
  got="$(sha256_file "$dest.part")"
  if [ "$got" != "$want" ]; then
    rm -f "$dest.part"
    die "checksum mismatch for $url (got $got, want $want)"
  fi
  mv "$dest.part" "$dest"
}

# ── Tools ────────────────────────────────────────────────────────────────────

# tool <name> <version> <url>: the tool on PATH if its version matches the
# pinned one closely enough to work, else the pinned download in the cache.
ensure_tools() {
  local plat bin
  plat="$(platform)"
  bin="$CACHE/bin/$plat"
  mkdir -p "$bin"

  if command -v kind >/dev/null; then KIND="$(command -v kind)"; else
    KIND="$bin/kind-$KIND_VERSION"
    [ -x "$KIND" ] || {
      download "https://github.com/kubernetes-sigs/kind/releases/download/$KIND_VERSION/kind-$plat" "$KIND" "$(sha256_of kind "$plat")"
      chmod +x "$KIND"
    }
  fi
  if command -v kubectl >/dev/null; then KUBECTL="$(command -v kubectl)"; else
    KUBECTL="$bin/kubectl-$KUBECTL_VERSION"
    [ -x "$KUBECTL" ] || {
      download "https://dl.k8s.io/release/$KUBECTL_VERSION/bin/${plat%-*}/${plat#*-}/kubectl" "$KUBECTL" "$(sha256_of kubectl "$plat")"
      chmod +x "$KUBECTL"
    }
  fi
  if command -v helm >/dev/null && helm version --short 2>/dev/null | grep -qE '^v(3\.1[4-9]|3\.[2-9][0-9]|[4-9]\.)'; then
    HELM="$(command -v helm)"
  else
    HELM="$bin/helm-$HELM_VERSION"
    [ -x "$HELM" ] || {
      local tgz="$CACHE/downloads/helm-$HELM_VERSION-$plat.tar.gz"
      download "https://get.helm.sh/helm-$HELM_VERSION-$plat.tar.gz" "$tgz" "$(sha256_of helm "$plat")"
      tar -xzf "$tgz" -C "$CACHE/downloads" "$plat/helm"
      mv "$CACHE/downloads/$plat/helm" "$HELM"
      chmod +x "$HELM"
    }
  fi
  export KIND KUBECTL HELM
}

kctl() { "$KUBECTL" --context "kind-$CLUSTER" "$@"; }

# ── Container engine ─────────────────────────────────────────────────────────

ensure_engine() {
  local candidates=(docker nerdctl podman)
  [ -n "${CONTAINER_ENGINE:-}" ] && candidates=("$CONTAINER_ENGINE")
  ENGINE=""
  for e in "${candidates[@]}"; do
    if command -v "$e" >/dev/null && "$e" info >/dev/null 2>&1; then ENGINE="$e"; break; fi
  done
  [ -n "$ENGINE" ] || die "no container engine answers (tried: ${candidates[*]}). Start Docker, or containerd for nerdctl."
  # kind drives Docker by default; nerdctl and Podman are its other providers.
  case "$ENGINE" in
    nerdctl | podman) export KIND_EXPERIMENTAL_PROVIDER="$ENGINE" ;;
  esac
  echo "container engine: $ENGINE"
}

# ── Steps ────────────────────────────────────────────────────────────────────

build_images() {
  if [ "${KIND_SKIP_BUILD:-0}" = 1 ]; then
    echo "KIND_SKIP_BUILD=1: using the images already built"
    return
  fi
  log "Building images from this checkout"
  (cd "$REPO" && "$ENGINE" build -t gamma-server:kind -f server/Dockerfile .)
  (cd "$REPO" && "$ENGINE" build -t gamma-client:kind -f client/app/Dockerfile .)
  (cd "$REPO/operator" && "$ENGINE" build -t gamma-operator:kind .)
}

cluster_exists() { "$KIND" get clusters 2>/dev/null | grep -qx "$CLUSTER"; }

create_cluster() {
  if cluster_exists; then
    echo "cluster $CLUSTER already exists: reusing it"
    return
  fi
  log "Creating kind cluster $CLUSTER (gateway on 127.0.0.1:$PORT)"
  local config="$CACHE/kind-config-$CLUSTER.yaml"
  sed "s/__PORT__/$PORT/g" "$HERE/kind-config.yaml" >"$config"
  "$KIND" create cluster --name "$CLUSTER" --image "$KIND_NODE_IMAGE" --config "$config" --wait 180s
}

load_images() {
  log "Loading images into the cluster"
  mkdir -p "$CACHE/images"
  local img archive
  for img in "${IMAGES[@]}"; do
    archive="$CACHE/images/${img%%:*}.tar"
    "$ENGINE" save -o "$archive" "$img"
    "$KIND" load image-archive "$archive" --name "$CLUSTER"
    rm -f "$archive"
  done
}

install_gateway() {
  log "Installing Envoy Gateway $ENVOY_GATEWAY_VERSION"
  local manifest="$CACHE/downloads/envoy-gateway-$ENVOY_GATEWAY_VERSION-install.yaml"
  [ -f "$manifest" ] || download \
    "https://github.com/envoyproxy/gateway/releases/download/$ENVOY_GATEWAY_VERSION/install.yaml" \
    "$manifest" "$ENVOY_GATEWAY_SHA256"
  # Server-side: the CRDs are too large for a client-side apply annotation.
  kctl apply --server-side --force-conflicts -f "$manifest" >/dev/null
  kctl -n envoy-gateway-system rollout status deployment/envoy-gateway --timeout=300s
  kctl create namespace "$NAMESPACE" --dry-run=client -o yaml | kctl apply -f - >/dev/null
  kctl apply -f "$HERE/gateway.yaml"
  kctl -n "$NAMESPACE" wait gateway/public --for=condition=Programmed --timeout=300s
}

install_operator() {
  log "Installing the operator (helm/gamma-operator)"
  "$HELM" --kube-context "kind-$CLUSTER" upgrade --install gamma-operator "$REPO/helm/gamma-operator" \
    --namespace gamma-system --create-namespace \
    --set image.repository=gamma-operator --set image.tag=kind --set image.pullPolicy=IfNotPresent \
    --wait --timeout 5m
}

deploy_instance() {
  log "Deploying the GammaInstance (2 server pods, Redis, web app)"
  sed "s/__PORT__/$PORT/g" "$HERE/gammainstance.yaml" | kctl apply -f -
  # A re-run with new images: restart what runs the :kind tags.
  if [ "${KIND_SKIP_BUILD:-0}" != 1 ]; then
    kctl -n gamma-system rollout restart deployment -l app.kubernetes.io/name=gamma-operator >/dev/null 2>&1 || true
    kctl -n "$NAMESPACE" rollout restart statefulset/"$INSTANCE-server" deployment/"$INSTANCE-client" >/dev/null 2>&1 || true
  fi
  kctl -n "$NAMESPACE" wait "gammainstance/$INSTANCE" --for=jsonpath='{.status.phase}'=Running --timeout=600s
  kctl -n "$NAMESPACE" rollout status statefulset/"$INSTANCE-server" --timeout=300s
  kctl -n "$NAMESPACE" rollout status deployment/"$INSTANCE-client" --timeout=300s
  local i
  for i in $(seq 1 120); do
    curl -fsS -o /dev/null "$BASE_URL/ws/health" 2>/dev/null && { echo "gateway answers on $BASE_URL"; return; }
    sleep 1
  done
  die "$BASE_URL/ws/health never answered"
}

run_checks() {
  log "Per-pod routes"
  local n
  for n in 0 1; do
    curl -fsS "$BASE_URL/ws/p/$n/health" >/dev/null || die "$BASE_URL/ws/p/$n/health failed"
    echo "ok    /ws/p/$n reaches server pod $n"
  done

  log "App links: /.well-known/ files from spec.client.appLinks"
  local file type
  for file in assetlinks.json apple-app-site-association; do
    type="$(curl -fsS -o "$TMPDIR/$file" -w '%{content_type}' "$BASE_URL/.well-known/$file")" \
      || die "$BASE_URL/.well-known/$file failed"
    case "$type" in
      application/json*) ;;
      *) die "/.well-known/$file is served as '$type', not application/json" ;;
    esac
  done
  node -e '
    const fs = require("fs");
    const [android, apple] = process.argv.slice(1).map((f) => JSON.parse(fs.readFileSync(f, "utf8")));
    const fp = "AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89";
    const t = android[0].target;
    if (t.package_name !== "com.gamma.party" || t.sha256_cert_fingerprints[0] !== fp) throw new Error("assetlinks.json: " + JSON.stringify(android));
    if (apple.applinks.details[0].appIDs[0] !== "KINDTEST01.com.gamma.party") throw new Error("apple-app-site-association: " + JSON.stringify(apple));
  ' "$TMPDIR/assetlinks.json" "$TMPDIR/apple-app-site-association" || die "the app-link files don't carry the instance's values"
  echo "ok    assetlinks.json and apple-app-site-association are JSON with the instance's values"

  log "Uptime check (web app, health, a room over the WebSocket)"
  (cd "$REPO" && node scripts/uptime-check.mjs "$BASE_URL")

  log "Hand-off: a lobby moves to the other pod when its pod is deleted"
  (cd "$REPO" && KUBECTL="$KUBECTL" KUBE_CONTEXT="kind-$CLUSTER" GAMMA_KIND_NAMESPACE="$NAMESPACE" \
    GAMMA_KIND_INSTANCE="$INSTANCE" node scripts/kind/handoff-check.mjs "$BASE_URL")

  if [ "${KIND_SKIP_BROWSER:-0}" = 1 ]; then
    echo "KIND_SKIP_BROWSER=1: skipping the browser suite"
  else
    log "Browser suite against the cluster (playwright.kind.config.ts)"
    (cd "$REPO" && GAMMA_KIND_URL="$BASE_URL" npx playwright test -c playwright.kind.config.ts)
  fi
  log "All kind checks passed"
}

diagnostics() {
  [ -n "${KUBECTL:-}" ] && cluster_exists || return 0
  mkdir -p "$LOG_DIR"
  echo "kind-test: failed; cluster state and logs in $LOG_DIR" >&2
  {
    kctl get gammainstance,all,gateway,httproute -A -o wide
    kctl -n "$NAMESPACE" describe "gammainstance/$INSTANCE"
    kctl get events -A --sort-by=.lastTimestamp | tail -80
  } >"$LOG_DIR/cluster.txt" 2>&1 || true
  local pod
  for pod in $(kctl get pods -A --no-headers -o custom-columns=NS:.metadata.namespace,NAME:.metadata.name 2>/dev/null |
    awk '$1 ~ /^(gamma|gamma-system|envoy-gateway-system)$/ {print $1"/"$2}'); do
    kctl -n "${pod%%/*}" logs "${pod#*/}" --all-containers --tail=400 >"$LOG_DIR/${pod//\//_}.log" 2>&1 || true
  done
}

down() {
  if cluster_exists; then
    log "Deleting kind cluster $CLUSTER"
    "$KIND" delete cluster --name "$CLUSTER"
  fi
}

up() {
  build_images
  create_cluster
  load_images
  install_gateway
  install_operator
  deploy_instance
}

# One exit handler, because set -e does not survive `cmd || …` or `if cmd`
# and an ERR trap does not reach into functions: on a failure write the
# cluster's state to $LOG_DIR; after `all`, delete the cluster either way.
COLLECT_DIAGNOSTICS=0
DELETE_ON_EXIT=0
LOCK_HELD=0
on_exit() {
  local status=$?
  set +e
  [ "$LOCK_HELD" = 1 ] || exit "$status" # another run owns the cluster: leave it be
  if [ "$status" -ne 0 ] && [ "$COLLECT_DIAGNOSTICS" = 1 ]; then diagnostics; fi
  if [ "$DELETE_ON_EXIT" = 1 ]; then
    if [ "${KIND_KEEP:-0}" = 1 ]; then
      echo "KIND_KEEP=1: cluster $CLUSTER left running at $BASE_URL"
    else
      down
    fi
  fi
  rmdir "$CACHE/lock-$CLUSTER" 2>/dev/null
  exit "$status"
}

# One run per cluster at a time: two would rebuild, reload and delete under
# each other. mkdir is atomic everywhere (no flock on macOS).
take_lock() {
  local lock="$CACHE/lock-$CLUSTER"
  if ! mkdir "$lock" 2>/dev/null; then
    die "another kind-test run is using $CLUSTER (remove $lock if none is)"
  fi
  LOCK_HELD=1
}

main() {
  local cmd="${1:-all}"
  mkdir -p "$CACHE/tmp"
  # kind and the engines stage files in TMPDIR; keep them off a small /tmp.
  export TMPDIR="$CACHE/tmp"
  trap on_exit EXIT
  take_lock
  ensure_tools
  ensure_engine
  case "$cmd" in
    down) down ;;
    up)
      COLLECT_DIAGNOSTICS=1
      up
      echo "Gamma is running at $BASE_URL (kubectl --context kind-$CLUSTER; delete with: $0 down)"
      ;;
    test)
      COLLECT_DIAGNOSTICS=1
      run_checks
      ;;
    all)
      COLLECT_DIAGNOSTICS=1
      DELETE_ON_EXIT=1
      up
      run_checks
      ;;
    *) die "usage: $0 [all|up|test|down]" ;;
  esac
}

main "$@"
