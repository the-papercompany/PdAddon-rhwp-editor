"""단위 테스트용 Paperdana 코어 모듈 스텁 및 임시 SQLite 서재 환경."""

from __future__ import annotations

import importlib.util
import sqlite3
import sys
import tempfile
import types
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from fastapi import HTTPException

ROOT = Path(__file__).resolve().parent.parent


class FakeLibraryEnv:
    def __init__(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="rhwp_editor_test_")
        self.root = Path(self._tmp.name)
        self.attachments_dir = self.root / "attachments"
        self.attachments_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.root / "library.db"
        self.max_upload_bytes = 10 * 1024 * 1024
        self._init_db()

    def _init_db(self) -> None:
        with self.db_session() as conn:
            conn.executescript(
                """
                CREATE TABLE papers (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    title TEXT,
                    authors TEXT,
                    year TEXT,
                    is_deleted INTEGER DEFAULT 0
                );
                CREATE TABLE paper_attachments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    paper_id INTEGER NOT NULL,
                    filename TEXT NOT NULL,
                    original_name TEXT,
                    file_size INTEGER DEFAULT 0,
                    file_ext TEXT,
                    created_at TEXT,
                    updated_at TEXT
                );
                CREATE TABLE collections (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL
                );
                CREATE TABLE collection_attachments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    collection_id INTEGER NOT NULL,
                    filename TEXT NOT NULL,
                    original_name TEXT,
                    file_size INTEGER DEFAULT 0,
                    file_ext TEXT,
                    created_at TEXT,
                    updated_at TEXT
                );
                """
            )

    @contextmanager
    def db_session(self):
        conn = sqlite3.connect(str(self.db_path))
        conn.row_factory = sqlite3.Row
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()

    def cleanup(self) -> None:
        self._tmp.cleanup()


def load_router_module(env: FakeLibraryEnv):
    """router.py를 가짜 Paperdana backend 모듈과 함께 동적 로드한다."""
    stubs_dir = str(ROOT / "stubs")
    if stubs_dir not in sys.path:
        sys.path.insert(0, stubs_dir)

    # backend 패키지 트리 주입
    backend_pkg = types.ModuleType("backend")
    backend_pkg.__path__ = [str(ROOT / "stubs" / "backend")]
    sys.modules["backend"] = backend_pkg

    config_mod = types.ModuleType("backend.config")
    config_mod.ATTACHMENTS_DIR = env.attachments_dir
    sys.modules["backend.config"] = config_mod

    db_pkg = types.ModuleType("backend.db")
    sys.modules["backend.db"] = db_pkg
    conn_mod = types.ModuleType("backend.db.connection")
    conn_mod.db_session = env.db_session
    sys.modules["backend.db.connection"] = conn_mod

    routers_pkg = types.ModuleType("backend.routers")
    sys.modules["backend.routers"] = routers_pkg
    common_mod = types.ModuleType("backend.routers.common")

    def resolve_safe_attachment_path(attachments_dir: Path, stored_filename: str) -> Path:
        base = Path(attachments_dir).resolve()
        candidate = (base / str(stored_filename or "")).resolve()
        if not candidate.is_relative_to(base) or not candidate.is_file():
            raise HTTPException(status_code=404, detail="파일을 찾을 수 없습니다.")
        return candidate

    def get_attachment_block_limit_bytes() -> int:
        return env.max_upload_bytes

    common_mod.resolve_safe_attachment_path = resolve_safe_attachment_path
    common_mod.get_attachment_block_limit_bytes = get_attachment_block_limit_bytes
    sys.modules["backend.routers.common"] = common_mod

    spec = importlib.util.spec_from_file_location("rhwp_editor_router_under_test", ROOT / "router.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod
