"""Paperdana 한글문서 에디터(rhwp_editor) 배포용 ZIP 패키저."""

from __future__ import annotations

import json
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DIST_DIR = ROOT / "dist"

MAX_ZIP_BYTES = 150 * 1024 * 1024
MAX_FILES = 2000

ALLOWED_EXT = {
    ".py", ".pyi", ".js", ".ts", ".css", ".json", ".md", ".wasm",
    ".svg", ".png", ".webp", ".jpg", ".jpeg", ".txt",
    ".woff2", ".woff", ".html", ".map",
}
ALLOWED_BASENAMES = {"LICENSE", "NOTICE", "COPYING"}
SKIP_PARTS = {"__pycache__", ".git", ".github", "tests", "dist", "build", "tools", "stubs", ".vscode", ".idea"}

INLINE_SCRIPT_RE = re.compile(r"<script(?![^>]*\bsrc=)[^>]*>", re.IGNORECASE)


def iter_package_files(root: Path = ROOT):
    """배포 ZIP에 포함할 파일의 (상대 경로, 절대 경로) 목록을 반환한다."""
    include_roots = [
        "addon.json",
        "hooks.py",
        "router.py",
        "README.md",
        "CHANGELOG.md",
        "LICENSE",
        "THIRD_PARTY_LICENSES.md",
        "static",
        "studio",
    ]
    files = []
    for entry in include_roots:
        p = root / entry
        if p.is_file():
            files.append((entry, p))
        elif p.is_dir():
            for child in sorted(p.rglob("*")):
                if not child.is_file():
                    continue
                rel = child.relative_to(root)
                if any(part in SKIP_PARTS or part.startswith(".") for part in rel.parts):
                    continue
                ext = child.suffix.lower()
                if ext not in ALLOWED_EXT and child.name.upper() not in ALLOWED_BASENAMES:
                    raise ValueError(f"Paperdana ZIP 허용 확장자가 아닌 파일이 포함됨: {rel.as_posix()}")
                files.append((rel.as_posix(), child))
    return files


def validate_bundle(root: Path = ROOT) -> dict:
    manifest_path = root / "addon.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    for key in ("id", "name", "version", "api_version"):
        if not manifest.get(key):
            raise ValueError(f"addon.json 필수 키 누락: {key}")

    index_html = root / "studio" / "index.html"
    if not index_html.is_file():
        raise ValueError("studio/index.html 누락")
    html_text = index_html.read_text(encoding="utf-8")
    if INLINE_SCRIPT_RE.search(html_text):
        raise ValueError("studio/index.html에 Paperdana CSP가 차단하는 인라인 <script>가 포함되어 있습니다.")

    wasm_files = list((root / "studio" / "assets").glob("rhwp_bg-*.wasm"))
    if not wasm_files:
        raise ValueError("studio/assets/rhwp_bg-*.wasm 누락")

    bridge = root / "static" / "vendor" / "rhwp-editor" / "index.js"
    if not bridge.is_file():
        raise ValueError("static/vendor/rhwp-editor/index.js 누락")

    return manifest


def build_zip(root: Path = ROOT, out_dir: Path = DIST_DIR) -> Path:
    manifest = validate_bundle(root)
    addon_id = manifest["id"]
    version = manifest["version"]
    files = iter_package_files(root)
    if len(files) > MAX_FILES:
        raise ValueError(f"파일 수({len(files)})가 Paperdana 상한({MAX_FILES})을 초과했습니다.")

    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / f"{addon_id}-{version}.zip"
    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for rel, full in files:
            zf.write(full, arcname=f"{addon_id}/{rel}")

    size = out_path.stat().st_size
    if size > MAX_ZIP_BYTES:
        out_path.unlink(missing_ok=True)
        raise ValueError(f"ZIP 크기({size} bytes)가 Paperdana 상한({MAX_ZIP_BYTES} bytes)을 초과했습니다.")

    return out_path


def main() -> int:
    out_path = build_zip()
    size_mb = out_path.stat().st_size / (1024 * 1024)
    print(f"Built {out_path} ({size_mb:.2f} MB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
