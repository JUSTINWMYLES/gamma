# operator/Makefile
# Build and test targets for the Gamma operator.

# INF-08: release.yml publishes to ghcr.io/<repository owner>.
IMG ?= ghcr.io/justinwmyles/gamma-operator:latest
GOBIN ?= $(shell go env GOPATH)/bin
LOCALBIN ?= $(CURDIR)/bin
# INF-34: pin the generator so `make manifests generate` is reproducible — the
# CI drift check diffs its output, and the CRD records the controller-gen
# version in an annotation, so an unpinned @latest would flag false drift.
CONTROLLER_TOOLS_VERSION ?= v0.20.1
CONTROLLER_GEN ?= $(LOCALBIN)/controller-gen-$(CONTROLLER_TOOLS_VERSION)
# setup-envtest branch matching the controller-runtime minor in go.mod.
ENVTEST_VERSION ?= release-0.23
ENVTEST ?= $(LOCALBIN)/setup-envtest-$(ENVTEST_VERSION)
ENVTEST_K8S_VERSION ?= 1.32.x

.PHONY: build test test-envtest fmt fmt-check vet manifests generate verify-generated docker-build docker-push run setup-envtest

## Build the operator binary
build: fmt vet
	go build -o bin/manager ./cmd/main.go

## Run unit tests (fake client — fast, no binaries needed)
test: fmt vet
	go test ./... -coverprofile cover.out

## Run the envtest suite (M9): boots a real kube-apiserver + etcd so admission
## validation (CEL rules, immutable fields) is actually exercised. Downloads
## the test binaries via setup-envtest if needed.
test-envtest: setup-envtest
	KUBEBUILDER_ASSETS="$$($(ENVTEST) use $(ENVTEST_K8S_VERSION) -p path)" \
		go test -tags envtest ./internal/controller/... -run 'TestEnvtest' -v -count=1

## Install setup-envtest into the local bin dir
setup-envtest: $(ENVTEST)

$(ENVTEST):
	@mkdir -p $(LOCALBIN)
	GOBIN=$(LOCALBIN) go install sigs.k8s.io/controller-runtime/tools/setup-envtest@$(ENVTEST_VERSION)
	mv $(LOCALBIN)/setup-envtest $(ENVTEST)

## Format Go code
fmt:
	go fmt ./...

## INF-34: fail (without rewriting files) if any Go file is not gofmt-clean
fmt-check:
	@unformatted="$$(gofmt -l .)"; \
	if [ -n "$$unformatted" ]; then echo "gofmt needed on:"; echo "$$unformatted"; exit 1; fi

## Run Go vet
vet:
	go vet ./...

## Run the operator locally (requires kubeconfig)
run: fmt vet
	go run ./cmd/main.go

$(CONTROLLER_GEN):
	@mkdir -p $(LOCALBIN)
	GOBIN=$(LOCALBIN) go install sigs.k8s.io/controller-tools/cmd/controller-gen@$(CONTROLLER_TOOLS_VERSION)
	mv $(LOCALBIN)/controller-gen $(CONTROLLER_GEN)

## Build the Docker image
docker-build:
	docker build -t $(IMG) .

## Push the Docker image
docker-push:
	docker push $(IMG)

## Generate CRD manifests and sync repo copies (D17). The Helm copy is derived
## from the controller-gen output by hack/sync_helm_crd.py (crds.install guard,
## chart labels, INF-04 `helm.sh/resource-policy: keep`).
manifests: $(CONTROLLER_GEN)
	@mkdir -p ../k8s/crds ../helm/gamma-operator/templates/crds
	$(CONTROLLER_GEN) crd paths="./api/..." output:crd:artifacts:config=../k8s/crds
	python3 hack/sync_helm_crd.py

## Generate DeepCopy methods
generate: $(CONTROLLER_GEN)
	$(CONTROLLER_GEN) object:headerFile=/dev/null paths="./api/..."

## INF-34: regenerate CRDs + deepcopy and fail if the committed copies drift
verify-generated: generate manifests
	@git diff --exit-code -- api ../k8s/crds ../helm/gamma-operator/templates/crds || \
		{ echo "Generated files are stale — run 'make generate manifests' in operator/ and commit the result."; exit 1; }
