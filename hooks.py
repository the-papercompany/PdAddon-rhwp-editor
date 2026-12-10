"""한글문서 에디터 (RHWP) — 상태 훅."""

from pathlib import Path
from typing import Any, Dict


def status(sdk: Any) -> Dict[str, Any]:
    """번들된 rhwp-studio 정적 자원 및 @rhwp/editor 브리지 존재 여부를 검증한다."""
    root = Path(__file__).resolve().parent
    studio_index = root / "studio" / "index.html"
    editor_bridge = root / "static" / "vendor" / "rhwp-editor" / "index.js"
    assets_dir = root / "studio" / "assets"

    if not studio_index.is_file():
        return {"state": "error", "message": "에디터 번들(studio/index.html) 누락"}
    if not editor_bridge.is_file():
        return {"state": "error", "message": "@rhwp/editor 브리지 누락"}
    wasm_files = list(assets_dir.glob("rhwp_bg-*.wasm")) if assets_dir.is_dir() else []
    if not wasm_files:
        return {"state": "error", "message": "WASM 파일 누락"}
    return {"state": "ready"}
