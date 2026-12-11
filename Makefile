.DEFAULT_GOAL := help

.PHONY: install dev dev-server dev-client compose-up compose-down compose-logs build docker-build docker-push tts-api-test tts-worker-check tts-worker-test tts-health test test-unit test-e2e test-e2e-headed test-playthrough test-multipod test-coverage smoke lint helm-lint helm-template helm-install-operator helm-uninstall-operator operator-manifests generate operator-build operator-test operator-docker-build operator-docker-push ios-build mobile-assets mobile-sync android-debug clean clean-deps help

# ── Variables ────────────────────────────────────────────────────────────────
# D52/L3/INF-08: the release workflow pushes to ghcr.io/<repository owner>,
# i.e. ghcr.io/justinwmyles for this repo — the same registry the operator's
# default images and the example CRs use. Override for a fork
# (e.g. `make docker-push REGISTRY=ghcr.io/your-org`).
REGISTRY   ?= ghcr.io/justinwmyles
TAG        ?= latest
NAMESPACE  ?= gamma-system

# ── Dependency installation ───────────────────────────────────────────────────
install: ## Install all workspace dependencies + Playwright browsers
	npm run install:all
	npx playwright install --with-deps chromium

# ── Local development ─────────────────────────────────────────────────────────
dev: ## Start server + unified client in watch mode
	npm run dev

dev-server: ## Start only the Colyseus server in watch mode
	npm run dev:server

dev-client: ## Start only the unified client Vite dev server
	npm run dev:client

# ── Docker Compose ────────────────────────────────────────────────────────────
compose-up: ## Bring up Gamma + News Broadcast TTS stack via Docker Compose
	docker compose up --build -d

compose-down: ## Tear down Docker Compose services
	docker compose down -v

compose-logs: ## View live logs from Compose services
	docker compose logs -f

# ── Build ─────────────────────────────────────────────────────────────────────
build: ## Build server TypeScript + Svelte client bundles
	npm run build

docker-build: ## Build Docker images for Gamma and TTS services
	docker build -t $(REGISTRY)/gamma-server:$(TAG) -f server/Dockerfile .
	docker build -t $(REGISTRY)/gamma-client:$(TAG) -f client/app/Dockerfile .
	docker build -t $(REGISTRY)/gamma-tts-api:$(TAG) -f tts/api-go/Dockerfile .
	docker build -t $(REGISTRY)/gamma-tts-worker:$(TAG) -f tts/worker/Dockerfile .

docker-push: docker-build ## Tag and push Docker images (requires docker login)
	docker push $(REGISTRY)/gamma-server:$(TAG)
	docker push $(REGISTRY)/gamma-client:$(TAG)
	docker push $(REGISTRY)/gamma-tts-api:$(TAG)
	docker push $(REGISTRY)/gamma-tts-worker:$(TAG)

tts-api-test: ## Build and test the Go TTS API
	cd tts/api-go && go test ./... && go build ./...

tts-worker-check: ## Syntax-check the Python TTS worker
	python3 -c "from pathlib import Path; [compile(path.read_text(encoding='utf-8'), str(path), 'exec') for path in Path('tts/worker').rglob('*.py')]"

tts-worker-test: ## Run the TTS worker unit tests (stdlib only — no numpy/onnx needed)
	cd tts/worker && python3 -m unittest -v test_hardening

tts-health: ## Check local TTS API health and voice list
	curl -fsS http://localhost:8090/healthz
	curl -fsS http://localhost:8090/tts/voices

# ── Tests ─────────────────────────────────────────────────────────────────────
test: test-unit test-e2e ## Run all tests (unit + e2e)

test-unit: ## Run server unit tests only (Vitest)
	npm run test --workspace=server

test-e2e: ## Run Playwright e2e tests
	npx playwright test

test-e2e-headed: ## Run e2e tests with visible browsers (headed mode)
	npx playwright test --headed

test-playthrough: ## Play every game to game_over in headless browsers (slow, ~90 min)
	npm run test:playthrough

# ADR-009: two server processes on one Redis (a throwaway container on 6390,
# flushed by the test). CI runs the same test with a Redis service.
test-multipod: ## Room hand-off between two server processes over Redis (needs Docker)
	npm run build --workspace=server
	@docker rm -f gamma-multipod-redis >/dev/null 2>&1 || true
	docker run -d --rm --name gamma-multipod-redis -p 6390:6379 redis:7-alpine >/dev/null
	@until docker exec gamma-multipod-redis redis-cli ping >/dev/null 2>&1; do sleep 0.2; done
	GAMMA_MULTIPOD_REDIS_URL=redis://localhost:6390/0 npm run test:multipod --workspace=server; \
	  status=$$?; docker rm -f gamma-multipod-redis >/dev/null; exit $$status

test-coverage: ## Run server unit tests with coverage report
	npm run test:coverage --workspace=server

smoke: ## Run acceptance-criteria smoke tests
	node scripts/smoke-test.mjs

lint: ## Lint server and client source files
	npm run lint

# ── Helm / Kubernetes ─────────────────────────────────────────────────────────
helm-lint: ## Lint the Helm chart
	helm lint helm/gamma-operator

helm-template: ## Template the Helm chart (dry-run render)
	helm template gamma-operator helm/gamma-operator --namespace $(NAMESPACE)

helm-install-operator: ## Install operator Helm chart into local cluster
	helm upgrade --install gamma-operator helm/gamma-operator \
		--namespace $(NAMESPACE) \
		--create-namespace \
		--values helm/gamma-operator/values.yaml

helm-uninstall-operator: ## Uninstall the operator Helm chart
	helm uninstall gamma-operator --namespace $(NAMESPACE)

# ── Operator (kubebuilder) ───────────────────────────────────────────────────
operator-manifests: ## Generate CRD manifests and Go code
	cd operator && make manifests generate

# H5/L4: the docs tell devs to run `make generate` — alias it to the operator
# target so following the docs actually works.
generate: operator-manifests

operator-build: ## Build the operator binary
	cd operator && make build

operator-test: ## Run operator unit tests (envtest)
	cd operator && make test

operator-docker-build: ## Build the operator Docker image
	cd operator && make docker-build IMG=$(REGISTRY)/gamma-operator:$(TAG)

operator-docker-push: ## Push the operator Docker image
	cd operator && make docker-push IMG=$(REGISTRY)/gamma-operator:$(TAG)

# ── iOS build (local, on the Mac) ─────────────────────────────────────────────
# mobile-app-design §14.2: iOS must be built on a Mac (macOS + Xcode are
# unavoidable). This produces a SIGNED .ipa and hands it to the PRIVATE
# gamma-deploy repo — never publish it to the public repo (a signed .ipa is
# directly installable by anyone). Requires full Xcode (not just Command Line
# Tools) + an Apple Developer account configured for automatic signing.
#
#   VERSION=v1.2.3 make ios-build
#
# The .ipa + checksum land in mobile/ios/build/ipa/ (gitignored, INF-38);
# upload them to the private
# deploy repo's GitHub Release for TestFlight (§14.3), or use the documented
# `xcrun altool` escape hatch to upload directly.
ios-build: ## Build a signed iOS .ipa for TestFlight (Mac + Xcode required)
	@test -n "$$VERSION" || { echo "Set VERSION=vX.Y.Z (the release tag)"; exit 1; }
	npm ci
	# VITE_MOBILE_BUILD (§8.8): phone build — exclude the viewer-only background
	# music (~89 MB); only the phone-played SFX (whip_crack.wav) ships.
	# The store app defaults to the hosted server (§6.1), same as the Android
	# release workflow — without it the bundle has no baked-in server.
	VITE_SERVER_URL=wss://gammagames.xyz VITE_MOBILE_BUILD=1 npm run build --workspace=client/app
	cd mobile && npx cap sync ios
	# INF-37: marketing version follows the release tag (v1.2.3 -> 1.2.3)
	# instead of the script's 1.0.0 default; build number = commit count.
	node mobile/scripts/bump-mobile-version.mjs --version "$${VERSION#v}" --build "$$(git rev-list --count HEAD)"
	# INF-37: the Xcode project lives at mobile/ios/App/App.xcodeproj.
	cd mobile/ios && xcodebuild -project App/App.xcodeproj -scheme App \
		-configuration Release -archivePath build/App.xcarchive archive
	cd mobile/ios && xcodebuild -exportArchive -archivePath build/App.xcarchive \
		-exportOptionsPlist ExportOptions.plist -exportPath build/ipa
	cd mobile/ios && shasum -a 256 build/ipa/App.ipa > build/ipa/App.ipa.sha256
	@echo "Signed .ipa ready: mobile/ios/build/ipa/App.ipa"
	@echo "Upload to the PRIVATE gamma-deploy repo (never the public repo):"
	@echo "  gh release create $$VERSION mobile/ios/build/ipa/App.ipa mobile/ios/build/ipa/App.ipa.sha256 --repo JUSTINWMYLES/gamma-deploy --title \"iOS $$VERSION\" --notes \"Signed .ipa for TestFlight upload\""

# ── Mobile (local development) ────────────────────────────────────────────────
# docs/mobile/README.md covers toolchains, devices and deep links.
mobile-assets: ## Regenerate app icons + splash screens (mobile/resources/icon-layers.mjs)
	node mobile/scripts/generate-assets.mjs

mobile-sync: ## Build the phone bundle and copy it into both native projects
	VITE_SERVER_URL=$${VITE_SERVER_URL:-wss://gammagames.xyz} VITE_MOBILE_BUILD=1 npm run build --workspace=client/app
	cd mobile && npx cap sync

android-debug: mobile-sync ## Build a debug APK (JDK 21 + Android SDK required)
	cd mobile/android && ./gradlew assembleDebug
	@echo "APK: mobile/android/app/build/outputs/apk/debug/app-debug.apk"

# ── Cleanup ───────────────────────────────────────────────────────────────────
clean: ## Remove build artifacts (NOT dependencies — L10)
	rm -rf server/dist client/app/dist server/coverage client/app/coverage operator/bin
	find . -type d \( -name dist -o -name coverage \) -not -path "*/node_modules/*" -prune -exec rm -rf {} + 2>/dev/null; true

clean-deps: ## Remove every node_modules tree in the repo (reinstall with `npm run install:all`)
	find . -name "node_modules" -not -path "*/.git/*" -prune -exec rm -rf {} + 2>/dev/null; true

# ── Help ──────────────────────────────────────────────────────────────────────
help: ## Show available make targets
	@awk 'BEGIN {FS = ":.*##"; printf "Usage: make \033[36m<target>\033[0m\n\n"} /^[a-zA-Z_][a-zA-Z0-9_-]*:.*##/ {printf "  \033[36m%-28s\033[0m %s\n", $$1, $$2}' $(MAKEFILE_LIST)
