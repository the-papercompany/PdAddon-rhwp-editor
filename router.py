"""한글문서 에디터 (RHWP) — 서버 API (/api/x/rhwp_editor/...)."""

from __future__ import annotations

import os
import re
import tempfile
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from fastapi import HTTPException, Query, Request
from fastapi.responses import FileResponse

import backend.config as _backend_config
from backend.addons.sdk import Sdk
from backend.db.connection import db_session
from backend.routers.common import (
    get_attachment_block_limit_bytes,
    resolve_safe_attachment_path,
)

sdk = Sdk("rhwp_editor")
router = sdk.router()

_HWP_EXTS = ("hwp", "hwpx", "hml")
_STUDIO_DIR = Path(__file__).resolve().parent / "studio"

_HWPX_MAGIC = b"PK\x03\x04"
_HWP5_OLE_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
_HWP3_MAGIC = b"HWP Document File"

_STUDIO_MEDIA: Dict[str, str] = {
    "html": "text/html; charset=utf-8",
    "js": "text/javascript; charset=utf-8",
    "css": "text/css; charset=utf-8",
    "wasm": "application/wasm",
    "woff2": "font/woff2",
    "woff": "font/woff",
    "svg": "image/svg+xml",
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
    "json": "application/json; charset=utf-8",
    "txt": "text/plain; charset=utf-8",
    "md": "text/markdown; charset=utf-8",
}

_SAFE_NAME_RE = re.compile(r'[\\/:*?"<>|\x00-\x1f]+')


def _normalize_ext(raw_ext: str, filename: str) -> str:
    ext = str(raw_ext or "").strip().lower().lstrip(".")
    if not ext and filename and "." in filename:
        ext = filename.rsplit(".", 1)[-1].lower()
    return ext


def _sanitize_filename(filename: str, fallback_ext: str = "hwpx") -> Tuple[str, str, str]:
    """파일명을 정규화하고 (original_name, stem, ext)를 반환한다."""
    raw = str(filename or "").strip()
    raw = raw.replace("\\", "/").rsplit("/", 1)[-1]
    cleaned = _SAFE_NAME_RE.sub("_", raw).strip(" .")
    if not cleaned:
        cleaned = f"document.{fallback_ext}"

    if "." in cleaned:
        stem, ext = cleaned.rsplit(".", 1)
        ext = ext.lower().strip()
    else:
        stem, ext = cleaned, fallback_ext.lower().strip()

    if ext not in _HWP_EXTS:
        ext = fallback_ext.lower().strip()
        if ext not in _HWP_EXTS:
            ext = "hwpx"
        cleaned = f"{stem}.{ext}"

    stem = (stem.strip(" .") or "document")[:120]
    original_name = f"{stem}.{ext}"
    return original_name, stem, ext


def _validate_hwp_payload(ext: str, data: bytes) -> None:
    """저장 직전 파일 시그니처를 검증해 손상된 바이트로 원본을 덮어쓰지 않도록 막는다."""
    if ext == "hwpx":
        if not data.startswith(_HWPX_MAGIC):
            raise HTTPException(
                status_code=400,
                detail="올바른 HWPX 형식이 아닙니다. 저장을 중단했습니다.",
            )
    elif ext == "hwp":
        if not (data.startswith(_HWP5_OLE_MAGIC) or data.startswith(_HWP3_MAGIC)):
            raise HTTPException(
                status_code=400,
                detail="올바른 HWP 형식이 아닙니다. 저장을 중단했습니다.",
            )
    elif ext == "hml":
        try:
            head = data[:512].decode("utf-8-sig").lstrip()
        except UnicodeDecodeError as exc:
            raise HTTPException(
                status_code=400,
                detail="올바른 HML(XML) 형식이 아닙니다. 저장을 중단했습니다.",
            ) from exc
        if not head.startswith("<"):
            raise HTTPException(
                status_code=400,
                detail="올바른 HML(XML) 형식이 아닙니다. 저장을 중단했습니다.",
            )


def _get_attachments_dir() -> Path:
    """서재 전환 시에도 현재 활성 서재의 첨부 디렉터리를 반환한다."""
    getter = getattr(_backend_config, "get_attachments_dir", None)
    if callable(getter):
        return Path(str(getter()))
    return Path(str(_backend_config.ATTACHMENTS_DIR))


def _get_max_upload_bytes() -> int:
    try:
        limit = int(get_attachment_block_limit_bytes())
        return limit if limit > 0 else 100 * 1024 * 1024
    except Exception:
        return 100 * 1024 * 1024


async def _read_bounded_body(request: Request, max_bytes: int) -> bytes:
    """요청 본문을 메모리 상한 내에서 읽는다."""
    chunks: List[bytes] = []
    total = 0
    async for chunk in request.stream():
        if not chunk:
            continue
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(
                status_code=413,
                detail=f"문서 크기가 허용 한도({max_bytes // (1024 * 1024)}MB)를 넘었습니다.",
            )
        chunks.append(chunk)
    data = b"".join(chunks)
    if not data:
        raise HTTPException(status_code=400, detail="저장할 문서 데이터가 비어 있습니다.")
    return data


def _atomic_write_bytes(target_path: Path, data: bytes) -> None:
    """임시 파일에 기록한 뒤 원자적으로 교체한다."""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".rhwp_tmp_", dir=str(target_path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(str(tmp_path), str(target_path))
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except Exception:
            pass
        raise


def _resolve_studio_asset(rel_path: str) -> Tuple[Path, str]:
    """studio/ 디렉터리 내부의 허용된 정적 파일 경로를 해석한다."""
    clean = str(rel_path or "").strip().lstrip("/")
    if not clean:
        clean = "index.html"
    parts = [p for p in clean.replace("\\", "/").split("/") if p]
    if not parts or any(p in (".", "..") or p.startswith(".") for p in parts):
        raise HTTPException(status_code=404, detail="Not Found")

    ext = parts[-1].rsplit(".", 1)[-1].lower() if "." in parts[-1] else ""
    if ext not in _STUDIO_MEDIA:
        raise HTTPException(status_code=404, detail="Not Found")

    base = _STUDIO_DIR.resolve()
    target = base.joinpath(*parts).resolve()
    if not target.is_relative_to(base) or not target.is_file():
        raise HTTPException(status_code=404, detail="Not Found")
    return target, ext


@router.get("/studio/{file_path:path}", level=2)
def serve_studio_asset(file_path: str):
    """번들된 rhwp-studio 정적 파일을 same-origin으로 서빙한다."""
    target, ext = _resolve_studio_asset(file_path)
    is_hashed_asset = file_path.startswith("assets/") and ext in ("js", "css", "wasm")
    cache_ctrl = (
        "public, max-age=31536000, immutable"
        if is_hashed_asset
        else "no-cache, must-revalidate"
    )
    headers = {
        "Cache-Control": cache_ctrl,
        "X-Content-Type-Options": "nosniff",
    }
    return FileResponse(
        str(target),
        media_type=_STUDIO_MEDIA[ext],
        headers=headers,
    )


@router.get("/attachments", level=2)
def list_hwp_attachments():
    """현재 활성 서재의 논문·컬렉션 첨부문서 중 HWP/HWPX/HML 목록을 반환한다."""
    items: List[Dict[str, Any]] = []
    with db_session() as conn:
        cur = conn.cursor()
        tables = {
            r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        if "paper_attachments" in tables and "papers" in tables:
            cur.execute(
                """
                SELECT a.id, a.paper_id, a.filename, a.original_name, a.file_size, a.file_ext, a.updated_at,
                       p.title AS paper_title, p.authors AS paper_authors, p.year AS paper_year
                FROM paper_attachments a
                JOIN papers p ON p.id = a.paper_id
                WHERE COALESCE(p.is_deleted, 0) = 0
                ORDER BY a.updated_at DESC, a.id DESC
                """
            )
            for row in cur.fetchall():
                d = dict(row)
                ext = _normalize_ext(d.get("file_ext", ""), d.get("original_name") or d.get("filename") or "")
                if ext not in _HWP_EXTS:
                    continue
                items.append({
                    "kind": "paper",
                    "id": d["id"],
                    "paper_id": d["paper_id"],
                    "collection_id": None,
                    "name": d.get("original_name") or d.get("filename") or f"document.{ext}",
                    "ext": ext,
                    "file_size": int(d.get("file_size") or 0),
                    "updated_at": d.get("updated_at") or "",
                    "owner_title": d.get("paper_title") or f"논문 #{d['paper_id']}",
                    "owner_meta": " · ".join(
                        p for p in (str(d.get("paper_authors") or "").strip(), str(d.get("paper_year") or "").strip()) if p
                    ),
                })

        if "collection_attachments" in tables and "collections" in tables:
            cur.execute(
                """
                SELECT a.id, a.collection_id, a.filename, a.original_name, a.file_size, a.file_ext, a.updated_at,
                       c.name AS collection_name
                FROM collection_attachments a
                JOIN collections c ON c.id = a.collection_id
                ORDER BY a.updated_at DESC, a.id DESC
                """
            )
            for row in cur.fetchall():
                d = dict(row)
                ext = _normalize_ext(d.get("file_ext", ""), d.get("original_name") or d.get("filename") or "")
                if ext not in _HWP_EXTS:
                    continue
                items.append({
                    "kind": "collection",
                    "id": d["id"],
                    "paper_id": None,
                    "collection_id": d["collection_id"],
                    "name": d.get("original_name") or d.get("filename") or f"document.{ext}",
                    "ext": ext,
                    "file_size": int(d.get("file_size") or 0),
                    "updated_at": d.get("updated_at") or "",
                    "owner_title": d.get("collection_name") or f"컬렉션 #{d['collection_id']}",
                    "owner_meta": "컬렉션 첨부",
                })

    items.sort(key=lambda x: (str(x.get("updated_at") or ""), int(x.get("id") or 0)), reverse=True)
    return {"items": items, "count": len(items)}


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _format_paper_meta(d: Dict[str, Any]) -> str:
    authors = str(d.get("authors") or d.get("paper_authors") or "").strip()
    year = str(d.get("year") or d.get("paper_year") or "").strip()
    journal = str(d.get("journal") or d.get("paper_journal") or "").strip()
    volume = str(d.get("volume") or d.get("paper_volume") or "").strip()
    issue = str(d.get("issue") or d.get("paper_issue") or "").strip()
    vol_issue = ""
    if volume and issue:
        vol_issue = f"{volume}({issue})"
    elif volume:
        vol_issue = f"{volume}권" if volume.isdigit() else volume
    elif issue:
        vol_issue = f"{issue}호" if issue.isdigit() else issue
    venue = " ".join(p for p in (journal, vol_issue) if p)
    return " · ".join(p for p in (authors, year, venue) if p)


@router.get("/targets", level=2)
def list_save_targets(q: str = Query("", max_length=120), limit: int = Query(50, ge=1, le=200)):
    """새 첨부문서 저장 대상으로 선택할 수 있는 논문 및 컬렉션 목록을 반환한다."""
    query = str(q or "").strip()
    like = f"%{_escape_like(query)}%"
    papers: List[Dict[str, Any]] = []
    collections: List[Dict[str, Any]] = []
    total_papers = 0
    total_collections = 0

    with db_session() as conn:
        cur = conn.cursor()
        tables = {
            r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        if "papers" in tables:
            p_cols = {r[1] for r in cur.execute("PRAGMA table_info(papers)").fetchall()}
            has_journal = "journal" in p_cols
            has_volume = "volume" in p_cols
            has_issue = "issue" in p_cols
            sel_cols = ["id", "title", "authors", "year"]
            if has_journal:
                sel_cols.append("journal")
            if has_volume:
                sel_cols.append("volume")
            if has_issue:
                sel_cols.append("issue")
            col_sql = ", ".join(sel_cols)
            if query:
                where_parts = [
                    "title LIKE ? ESCAPE '\\'",
                    "COALESCE(authors, '') LIKE ? ESCAPE '\\'",
                    "COALESCE(year, '') LIKE ? ESCAPE '\\'",
                ]
                params: List[Any] = [like, like, like]
                if has_journal:
                    where_parts.append("COALESCE(journal, '') LIKE ? ESCAPE '\\'")
                    params.append(like)
                where_sql = " OR ".join(where_parts)
                total_papers = int(cur.execute(
                    f"SELECT COUNT(*) FROM papers WHERE COALESCE(is_deleted, 0) = 0 AND ({where_sql})",
                    tuple(params),
                ).fetchone()[0])
                cur.execute(
                    f"""
                    SELECT {col_sql}
                    FROM papers
                    WHERE COALESCE(is_deleted, 0) = 0
                      AND ({where_sql})
                    ORDER BY id DESC
                    LIMIT ?
                    """,
                    tuple(params + [int(limit)]),
                )
            else:
                total_papers = int(cur.execute(
                    "SELECT COUNT(*) FROM papers WHERE COALESCE(is_deleted, 0) = 0"
                ).fetchone()[0])
                cur.execute(
                    f"""
                    SELECT {col_sql}
                    FROM papers
                    WHERE COALESCE(is_deleted, 0) = 0
                    ORDER BY id DESC
                    LIMIT ?
                    """,
                    (int(limit),),
                )
            for row in cur.fetchall():
                d = dict(row)
                papers.append({
                    "kind": "paper",
                    "id": d["id"],
                    "title": d.get("title") or f"논문 #{d['id']}",
                    "meta": _format_paper_meta(d),
                })

        if "collections" in tables:
            if query:
                total_collections = int(cur.execute(
                    "SELECT COUNT(*) FROM collections WHERE name LIKE ? ESCAPE '\\'",
                    (like,),
                ).fetchone()[0])
                cur.execute(
                    "SELECT id, name FROM collections WHERE name LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT ?",
                    (like, int(limit)),
                )
            else:
                total_collections = int(cur.execute("SELECT COUNT(*) FROM collections").fetchone()[0])
                cur.execute("SELECT id, name FROM collections ORDER BY id DESC LIMIT ?", (int(limit),))
            for row in cur.fetchall():
                d = dict(row)
                collections.append({
                    "kind": "collection",
                    "id": d["id"],
                    "title": d.get("name") or f"컬렉션 #{d['id']}",
                    "meta": "컬렉션",
                })

    return {
        "papers": papers,
        "collections": collections,
        "total_papers": total_papers,
        "total_collections": total_collections,
    }


def _fetch_attachment_row(kind: str, att_id: int) -> Dict[str, Any]:
    if kind not in ("paper", "collection"):
        raise HTTPException(status_code=400, detail="지원하지 않는 첨부 종류입니다.")

    with db_session() as conn:
        cur = conn.cursor()
        tables = {
            r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        if kind == "paper":
            if "paper_attachments" not in tables or "papers" not in tables:
                raise HTTPException(status_code=404, detail="첨부문서를 찾을 수 없습니다.")
            cur.execute(
                """
                SELECT a.id, a.paper_id, a.filename, a.original_name, a.file_ext, a.updated_at
                FROM paper_attachments a
                JOIN papers p ON p.id = a.paper_id
                WHERE a.id = ? AND COALESCE(p.is_deleted, 0) = 0
                """,
                (int(att_id),),
            )
        else:
            if "collection_attachments" not in tables:
                raise HTTPException(status_code=404, detail="첨부문서를 찾을 수 없습니다.")
            cur.execute(
                "SELECT id, collection_id, filename, original_name, file_ext, updated_at FROM collection_attachments WHERE id = ?",
                (int(att_id),),
            )
        row = cur.fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="첨부문서를 찾을 수 없습니다.")
    return dict(row)


@router.get("/attachments/{kind}/{att_id}/raw", level=2)
def download_hwp_attachment_raw(kind: str, att_id: int):
    """활성 서재에서 지정한 HWP/HWPX/HML 첨부문서 바이트를 반환한다."""
    d = _fetch_attachment_row(kind, att_id)
    ext = _normalize_ext(d.get("file_ext", ""), d.get("original_name") or d.get("filename") or "")
    if ext not in _HWP_EXTS:
        raise HTTPException(status_code=400, detail="한글 문서(HWP/HWPX/HML)가 아닙니다.")

    path = resolve_safe_attachment_path(_get_attachments_dir(), d["filename"])
    headers = {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
    }
    if d.get("updated_at"):
        headers["X-Attachment-Updated-At"] = str(d["updated_at"])
    return FileResponse(
        str(path),
        media_type="application/octet-stream",
        headers=headers,
    )


@router.put("/attachments/{kind}/{att_id}", level="3a")
async def overwrite_hwp_attachment(
    kind: str,
    att_id: int,
    request: Request,
    ext: Optional[str] = Query(None),
    name: Optional[str] = Query(None),
    expected_updated_at: Optional[str] = Query(None),
):
    """편집한 한글 문서 바이트로 기존 서재 첨부문서를 원자적으로 덮어쓴다."""
    d = _fetch_attachment_row(kind, att_id)
    current_ext = _normalize_ext(d.get("file_ext", ""), d.get("original_name") or d.get("filename") or "")
    if current_ext not in _HWP_EXTS:
        raise HTTPException(status_code=400, detail="한글 문서(HWP/HWPX/HML)가 아닙니다.")

    if expected_updated_at:
        current_updated = str(d.get("updated_at") or "").strip()
        if current_updated and current_updated != str(expected_updated_at).strip():
            raise HTTPException(
                status_code=409,
                detail="문서를 연 뒤 외부에서 파일이 변경되었습니다. 다시 불러오거나 사본으로 저장해 주세요.",
            )

    target_ext = _normalize_ext(ext or current_ext, name or "")
    if target_ext not in _HWP_EXTS:
        raise HTTPException(status_code=400, detail="지원하지 않는 저장 형식입니다. (hwp, hwpx, hml)")
    if target_ext != current_ext:
        raise HTTPException(
            status_code=400,
            detail=f"형식을 변경({current_ext.upper()} → {target_ext.upper()})해 저장하려면 '다른 이름으로'를 사용해 주세요.",
        )

    data = await _read_bounded_body(request, _get_max_upload_bytes())
    _validate_hwp_payload(target_ext, data)
    target_path = resolve_safe_attachment_path(_get_attachments_dir(), d["filename"])

    orig_name_input = name or d.get("original_name") or d.get("filename") or f"document.{target_ext}"
    original_name, _stem, _norm_ext = _sanitize_filename(orig_name_input, fallback_ext=target_ext)
    if not original_name.lower().endswith(f".{target_ext}"):
        base_stem = original_name.rsplit(".", 1)[0] if "." in original_name else original_name
        original_name = f"{base_stem}.{target_ext}"

    _atomic_write_bytes(target_path, data)
    now_iso = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    with db_session() as conn:
        cur = conn.cursor()
        table = "paper_attachments" if kind == "paper" else "collection_attachments"
        cur.execute(
            f"""
            UPDATE {table}
            SET original_name = ?, file_size = ?, file_ext = ?, updated_at = ?
            WHERE id = ?
            """,
            (original_name, len(data), target_ext, now_iso, int(att_id)),
        )

    return {
        "status": "ok",
        "kind": kind,
        "id": int(att_id),
        "name": original_name,
        "ext": target_ext,
        "file_size": len(data),
        "updated_at": now_iso,
    }


@router.post("/attachments/{kind}/{owner_id}", level="3a")
async def create_hwp_attachment(
    kind: str,
    owner_id: int,
    request: Request,
    name: str = Query("새 문서.hwpx"),
    ext: Optional[str] = Query(None),
):
    """편집한 한글 문서를 지정한 논문 또는 컬렉션의 새 첨부문서로 저장한다."""
    if kind not in ("paper", "collection"):
        raise HTTPException(status_code=400, detail="지원하지 않는 저장 대상입니다.")

    fallback_ext = _normalize_ext(ext or "", name) or "hwpx"
    if fallback_ext not in _HWP_EXTS:
        raise HTTPException(status_code=400, detail="지원하지 않는 저장 형식입니다. (hwp, hwpx, hml)")

    original_name, stem, norm_ext = _sanitize_filename(name, fallback_ext=fallback_ext)
    if ext and _normalize_ext(ext, "") in _HWP_EXTS:
        norm_ext = _normalize_ext(ext, "")
        original_name = f"{stem}.{norm_ext}"

    with db_session() as conn:
        cur = conn.cursor()
        tables = {
            r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        if kind == "paper":
            if "papers" not in tables or "paper_attachments" not in tables:
                raise HTTPException(status_code=404, detail="논문 테이블을 찾을 수 없습니다.")
            row = cur.execute(
                "SELECT id, title FROM papers WHERE id = ? AND COALESCE(is_deleted, 0) = 0",
                (int(owner_id),),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="대상 논문을 찾을 수 없습니다.")
            owner_title = dict(row).get("title") or f"논문 #{owner_id}"
        else:
            if "collections" not in tables or "collection_attachments" not in tables:
                raise HTTPException(status_code=404, detail="컬렉션 테이블을 찾을 수 없습니다.")
            row = cur.execute("SELECT id, name FROM collections WHERE id = ?", (int(owner_id),)).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="대상 컬렉션을 찾을 수 없습니다.")
            owner_title = dict(row).get("name") or f"컬렉션 #{owner_id}"

    data = await _read_bounded_body(request, _get_max_upload_bytes())
    _validate_hwp_payload(norm_ext, data)

    attachments_dir = _get_attachments_dir()
    attachments_dir.mkdir(parents=True, exist_ok=True)
    ts_ms = int(datetime.now().timestamp() * 1000)
    prefix = "p" if kind == "paper" else "c"
    stored_filename = f"{prefix}{int(owner_id)}_{ts_ms}_{uuid.uuid4().hex[:6]}_{stem}.{norm_ext}"
    target_path = attachments_dir / stored_filename

    _atomic_write_bytes(target_path, data)
    now_iso = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    try:
        with db_session() as conn:
            cur = conn.cursor()
            if kind == "paper":
                cur.execute(
                    """
                    INSERT INTO paper_attachments
                        (paper_id, filename, original_name, file_size, file_ext, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (int(owner_id), stored_filename, original_name, len(data), norm_ext, now_iso, now_iso),
                )
            else:
                cur.execute(
                    """
                    INSERT INTO collection_attachments
                        (collection_id, filename, original_name, file_size, file_ext, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (int(owner_id), stored_filename, original_name, len(data), norm_ext, now_iso, now_iso),
                )
            att_id = int(cur.lastrowid)
    except Exception:
        try:
            target_path.unlink(missing_ok=True)
        except Exception:
            pass
        raise

    return {
        "status": "ok",
        "kind": kind,
        "id": att_id,
        "paper_id": int(owner_id) if kind == "paper" else None,
        "collection_id": int(owner_id) if kind == "collection" else None,
        "owner_title": owner_title,
        "name": original_name,
        "ext": norm_ext,
        "file_size": len(data),
        "updated_at": now_iso,
    }
