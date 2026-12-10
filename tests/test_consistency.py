"""버전·CSP·SVG·아이콘·공존성·패키징 일관성 단위 테스트."""

from __future__ import annotations

import importlib.util
import json
import re
import tempfile
import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

from _fake_core import ROOT

SAFE_SVG_TAGS = {
    "svg", "g", "defs", "title", "desc",
    "path", "circle", "rect", "line", "polyline", "polygon", "ellipse",
    "lineargradient", "radialgradient", "stop", "clippath", "mask",
}

# Paperdana static/js/lucide.bundle.js에 포함된 핵심 아이콘 집합
PAPERDANA_LUCIDE_ICONS = {
    "save-pen", "file-plus-corner", "download", "file", "file-down", "image",
    "ellipsis", "sheet", "external-link", "panel-right-dashed", "upload", "x",
    "info", "copy", "search", "chevron-up", "chevron-down", "plus", "minus",
    "file-text", "check", "refresh-cw",
}


def _load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class ConsistencyAndPackagingTest(unittest.TestCase):
    def test_hooks_status_ready(self) -> None:
        hooks = _load_module("rhwp_editor_hooks", ROOT / "hooks.py")
        self.assertEqual(hooks.status(None), {"state": "ready"})

    def test_version_sync(self) -> None:
        manifest = json.loads((ROOT / "addon.json").read_text(encoding="utf-8"))
        version = manifest["version"]
        self.assertEqual(manifest["id"], "rhwp_editor")

        main_js = (ROOT / "static" / "main.js").read_text(encoding="utf-8")
        self.assertIn(f"const ADDON_VERSION = '{version}';", main_js)

        changelog = (ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
        m = re.search(r"^##\s+(\d+\.\d+\.\d+)", changelog, re.MULTILINE)
        self.assertIsNotNone(m)
        self.assertEqual(m.group(1), version)

    def test_coexists_with_rhwp_viewer(self) -> None:
        """기본(auto) 모드에서는 rhwp_viewer가 활성 상태일 때 연결 문서 열기를 가로채지 않는다."""
        main_js = (ROOT / "static" / "main.js").read_text(encoding="utf-8")
        self.assertIn("open_link_mode: 'auto'", main_js)
        self.assertIn("window.Addons.isActive('rhwp_viewer')", main_js)
        self.assertIn("mode === 'auto' && !isViewerAddonActive()", main_js)

    def test_overwrite_safety_guards_present(self) -> None:
        """Studio 내부 문서 교체 감지(documentEpoch) 및 쓰기 권한 체크가 포함되어 있는지 확인한다."""
        main_js = (ROOT / "static" / "main.js").read_text(encoding="utf-8")
        self.assertIn("detachLibraryBindingOnExternalDocChange", main_js)
        self.assertIn("info.documentEpoch !== st.docEpoch", main_js)
        self.assertIn("api.canWrite", main_js)

    def test_lucide_icons_exist_in_paperdana_bundle(self) -> None:
        """main.js에서 호출하는 api.icon(...) 이름이 Paperdana 번들에 모두 존재하는지 확인한다."""
        main_js = (ROOT / "static" / "main.js").read_text(encoding="utf-8")
        used = set(re.findall(r"api\.icon\(['\"]([a-z0-9-]+)['\"]", main_js))
        self.assertTrue(used, "api.icon 호출이 하나 이상 있어야 합니다.")
        missing = used - PAPERDANA_LUCIDE_ICONS
        self.assertEqual(missing, set(), f"Paperdana Lucide 번들에 없는 아이콘 사용: {missing}")

    def test_icon_svg_uses_safe_tags_only(self) -> None:
        manifest = json.loads((ROOT / "addon.json").read_text(encoding="utf-8"))
        icon_cfg = manifest.get("icon")
        icon_names = (
            sorted({str(v) for v in icon_cfg.values() if v})
            if isinstance(icon_cfg, dict)
            else [str(icon_cfg)]
        )
        self.assertTrue(icon_names)
        for name in icon_names:
            icon_path = ROOT / "static" / name
            self.assertTrue(icon_path.is_file(), f"Missing icon file: {icon_path}")
            tree = ET.parse(icon_path)
            for elem in tree.iter():
                tag = elem.tag.split("}")[-1].lower()
                self.assertIn(tag, SAFE_SVG_TAGS, f"Disallowed SVG tag in {name}: {tag}")

    def test_package_zip_build_and_constraints(self) -> None:
        pkg = _load_module("rhwp_editor_package", ROOT / "package.py")
        with tempfile.TemporaryDirectory() as tmp:
            out = pkg.build_zip(ROOT, Path(tmp))
            self.assertTrue(out.is_file())
            self.assertLess(out.stat().st_size, pkg.MAX_ZIP_BYTES)
            with zipfile.ZipFile(out, "r") as zf:
                names = zf.namelist()
                self.assertLess(len(names), pkg.MAX_FILES)
                self.assertIn("rhwp_editor/addon.json", names)
                self.assertIn("rhwp_editor/studio/index.html", names)
                self.assertIn("rhwp_editor/static/vendor/rhwp-editor/index.js", names)
                for n in names:
                    self.assertFalse(n.startswith("rhwp_editor/tests/"))
                    self.assertFalse(n.startswith("rhwp_editor/stubs/"))
                    self.assertFalse(n.startswith("rhwp_editor/tools/"))


if __name__ == "__main__":
    unittest.main()
