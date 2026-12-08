import os
from pathlib import Path


WORKER_ROOT = Path(__file__).resolve().parents[2]

DEFAULT_MODEL_DIR = WORKER_ROOT / "models"
DEFAULT_OUTPUT_DIR = Path("/tmp/gamma-tts-output")
DEFAULT_BROWSER_ONNX_TTS_DIR = DEFAULT_MODEL_DIR / "MOSS-TTS-Nano-100M-ONNX"
DEFAULT_BROWSER_ONNX_CODEC_DIR = DEFAULT_MODEL_DIR / "MOSS-Audio-Tokenizer-Nano-ONNX"
DEFAULT_BROWSER_ONNX_TTS_REPO_ID = "OpenMOSS-Team/MOSS-TTS-Nano-100M-ONNX"
DEFAULT_BROWSER_ONNX_CODEC_REPO_ID = "OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX"

# INF-23: pin the Hugging Face repos to exact commits. Downloading `main`
# meant any upstream push silently changed the weights every new pod ran —
# breaking deterministic output (which content-hash dedup relies on, T2) and
# trusting whatever the repo serves today (supply chain). Bump deliberately,
# re-test, and bump TTS_MODEL_VERSION with it. Override per deployment with
# TTS_MODEL_REVISION / TTS_CODEC_REVISION (a commit SHA, tag or branch).
#   1a901c37... 2026-11-28 "docs: update MOSS AI branding and official links"
#               (weights unchanged since f52645cb "Add ONNX weights", 2026-04-17)
#   ceff0d07... 2026-04-17 "Add ONNX weights and update model card"
DEFAULT_BROWSER_ONNX_TTS_REVISION = "1a901c370ea95b087bb36ed0b6e227c51c9801ef"
DEFAULT_BROWSER_ONNX_CODEC_REVISION = "ceff0d0749bfb3fa2d61149794ec6feef0d1e1ae"


def resolve_model_revision(env_name: str, default: str) -> str:
    """Return the revision from ``env_name`` when set, else the pinned default."""
    return os.getenv(env_name, "").strip() or default
