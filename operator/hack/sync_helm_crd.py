#!/usr/bin/env python3
"""Render the Helm copy of the GammaInstance CRD from the controller-gen output.

D17: k8s/crds/gamma.io_gammainstances.yaml (written by `controller-gen crd`)
is the single source of truth. This script derives
helm/gamma-operator/templates/crds/gamma.io_gammainstances.yaml from it by:
  * wrapping it in the `crds.install` guard,
  * adding the chart labels under metadata, and
  * INF-04: annotating it `helm.sh/resource-policy: keep` so `helm uninstall`
    never deletes the CRD — deleting a CRD cascades to every GammaInstance and
    (through their finalizers/owner references) to all instance data.

Run via `make manifests` from operator/ (never edit the Helm copy by hand).
"""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RAW = ROOT / "k8s" / "crds" / "gamma.io_gammainstances.yaml"
HELM = ROOT / "helm" / "gamma-operator" / "templates" / "crds" / "gamma.io_gammainstances.yaml"


def render(raw_lines: list[str]) -> list[str]:
    out = ["{{- if .Values.crds.install }}"]
    in_metadata = False
    keep_added = False
    for line in raw_lines:
        out.append(line)
        if line == "metadata:":
            in_metadata = True
            out.extend(["  labels:", '    {{- include "gamma-operator.labels" . | nindent 4 }}'])
            continue
        if in_metadata and line == "  annotations:":
            out.append("    helm.sh/resource-policy: keep")
            keep_added = True
            continue
        if in_metadata and line and not line.startswith(" "):
            in_metadata = False
    if not keep_added:
        sys.exit("sync_helm_crd: CRD metadata has no annotations block to extend")
    out.append("{{- end }}")
    return out


def main() -> None:
    raw_lines = RAW.read_text(encoding="utf-8").splitlines()
    HELM.parent.mkdir(parents=True, exist_ok=True)
    HELM.write_text("\n".join(render(raw_lines)) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
