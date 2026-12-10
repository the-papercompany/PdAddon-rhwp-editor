"""router.py API 및 보안·무결성 단위 테스트."""

from __future__ import annotations

import unittest

from fastapi import FastAPI
from fastapi.testclient import TestClient

from _fake_core import FakeLibraryEnv, load_router_module

VALID_HWPX = b"PK\x03\x04dummy-hwpx-payload"
VALID_HWP5 = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1dummy-hwp5-payload"
VALID_HML = b'<?xml version="1.0" encoding="UTF-8"?><HWPML></HWPML>'


class RouterApiTest(unittest.TestCase):
    def setUp(self) -> None:
        self.env = FakeLibraryEnv()
        self.mod = load_router_module(self.env)
        self.app = FastAPI()
        self.app.include_router(self.mod.router)
        self.client = TestClient(self.app)

        with self.env.db_session() as conn:
            conn.execute("INSERT INTO papers (id, title, authors, year, is_deleted) VALUES (1, '한글 연구', '김철수', '2026', 0)")
            conn.execute("INSERT INTO papers (id, title, authors, year, is_deleted) VALUES (2, '삭제된 논문', '이영희', '2025', 1)")
            conn.execute("INSERT INTO collections (id, name) VALUES (10, '과제 모음')")

            (self.env.attachments_dir / "p1_sample.hwpx").write_bytes(VALID_HWPX)
            (self.env.attachments_dir / "p1_notes.pdf").write_bytes(b"%PDF-1.7")
            (self.env.attachments_dir / "c10_draft.hwp").write_bytes(VALID_HWP5)

            conn.execute(
                """
                INSERT INTO paper_attachments (id, paper_id, filename, original_name, file_size, file_ext, created_at, updated_at)
                VALUES (101, 1, 'p1_sample.hwpx', '초안.hwpx', ?, 'hwpx', '2026-01-01 00:00:00', '2026-01-02 00:00:00')
                """,
                (len(VALID_HWPX),),
            )
            conn.execute(
                """
                INSERT INTO paper_attachments (id, paper_id, filename, original_name, file_size, file_ext, created_at, updated_at)
                VALUES (102, 1, 'p1_notes.pdf', '참고.pdf', 8, 'pdf', '2026-01-01 00:00:00', '2026-01-03 00:00:00')
                """
            )
            conn.execute(
                """
                INSERT INTO collection_attachments (id, collection_id, filename, original_name, file_size, file_ext, created_at, updated_at)
                VALUES (201, 10, 'c10_draft.hwp', '공지.hwp', ?, 'hwp', '2026-01-01 00:00:00', '2026-01-05 00:00:00')
                """,
                (len(VALID_HWP5),),
            )

    def tearDown(self) -> None:
        self.env.cleanup()

    def test_route_levels(self) -> None:
        levels = self.mod.router.route_levels
        self.assertEqual(levels[("GET", "/studio/{file_path:path}")], 2)
        self.assertEqual(levels[("GET", "/attachments")], 2)
        self.assertEqual(levels[("GET", "/targets")], 2)
        self.assertEqual(levels[("GET", "/attachments/{kind}/{att_id}/raw")], 2)
        self.assertEqual(levels[("PUT", "/attachments/{kind}/{att_id}")], "3a")
        self.assertEqual(levels[("POST", "/attachments/{kind}/{owner_id}")], "3a")

    def test_serve_studio_index_and_block_traversal(self) -> None:
        res = self.client.get("/api/x/rhwp_editor/studio/index.html")
        self.assertEqual(res.status_code, 200)
        self.assertIn("text/html", res.headers["content-type"])
        self.assertIn("rhwp-studio", res.text)
        self.assertEqual(res.headers.get("x-content-type-options"), "nosniff")

        for bad in ("../addon.json", "../../etc/passwd", ".hidden", "index.py"):
            r = self.client.get(f"/api/x/rhwp_editor/studio/{bad}")
            self.assertEqual(r.status_code, 404, f"Expected 404 for {bad}")

    def test_list_attachments_filters_hwp_only(self) -> None:
        res = self.client.get("/api/x/rhwp_editor/attachments")
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertEqual(data["count"], 2)
        names = [item["name"] for item in data["items"]]
        self.assertEqual(names, ["공지.hwp", "초안.hwpx"])

    def test_list_targets(self) -> None:
        res = self.client.get("/api/x/rhwp_editor/targets?q=한글")
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertEqual(len(data["papers"]), 1)
        self.assertEqual(data["papers"][0]["id"], 1)

    def test_download_raw_attachment(self) -> None:
        res = self.client.get("/api/x/rhwp_editor/attachments/paper/101/raw")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.content, VALID_HWPX)
        self.assertEqual(res.headers.get("x-attachment-updated-at"), "2026-01-02 00:00:00")

        bad = self.client.get("/api/x/rhwp_editor/attachments/paper/102/raw")
        self.assertEqual(bad.status_code, 400)

    def test_overwrite_paper_attachment_atomically(self) -> None:
        new_bytes = b"PK\x03\x04updated-hwpx-content"
        res = self.client.put(
            "/api/x/rhwp_editor/attachments/paper/101?ext=hwpx&name=초안_수정.hwpx&expected_updated_at=2026-01-02%2000:00:00",
            content=new_bytes,
            headers={"Content-Type": "application/octet-stream"},
        )
        self.assertEqual(res.status_code, 200)
        payload = res.json()
        self.assertEqual(payload["file_size"], len(new_bytes))
        self.assertEqual(payload["name"], "초안_수정.hwpx")
        self.assertEqual((self.env.attachments_dir / "p1_sample.hwpx").read_bytes(), new_bytes)

        with self.env.db_session() as conn:
            row = dict(conn.execute("SELECT * FROM paper_attachments WHERE id = 101").fetchone())
            self.assertEqual(row["file_size"], len(new_bytes))
            self.assertEqual(row["original_name"], "초안_수정.hwpx")

    def test_overwrite_conflict_on_stale_updated_at(self) -> None:
        res = self.client.put(
            "/api/x/rhwp_editor/attachments/paper/101?ext=hwpx&expected_updated_at=2025-12-31%2000:00:00",
            content=b"PK\x03\x04stale-overwrite",
        )
        self.assertEqual(res.status_code, 409)
        self.assertEqual((self.env.attachments_dir / "p1_sample.hwpx").read_bytes(), VALID_HWPX)

    def test_rejects_corrupted_magic_bytes(self) -> None:
        bad_hwpx = self.client.put(
            "/api/x/rhwp_editor/attachments/paper/101?ext=hwpx",
            content=b"NOT-A-ZIP-FILE",
        )
        self.assertEqual(bad_hwpx.status_code, 400)
        self.assertEqual((self.env.attachments_dir / "p1_sample.hwpx").read_bytes(), VALID_HWPX)

        bad_hwp = self.client.put(
            "/api/x/rhwp_editor/attachments/collection/201?ext=hwp",
            content=b"CORRUPTED-HWP",
        )
        self.assertEqual(bad_hwp.status_code, 400)
        self.assertEqual((self.env.attachments_dir / "c10_draft.hwp").read_bytes(), VALID_HWP5)

        bad_hml = self.client.post(
            "/api/x/rhwp_editor/attachments/paper/1?name=bad.hml&ext=hml",
            content=b"plain text not xml",
        )
        self.assertEqual(bad_hml.status_code, 400)

    def test_overwrite_rejects_format_change(self) -> None:
        res = self.client.put(
            "/api/x/rhwp_editor/attachments/collection/201?ext=hwpx&name=공지.hwpx",
            content=VALID_HWPX,
        )
        self.assertEqual(res.status_code, 400)
        self.assertEqual((self.env.attachments_dir / "c10_draft.hwp").read_bytes(), VALID_HWP5)

    def test_overwrite_rejects_empty_and_oversized(self) -> None:
        empty_res = self.client.put("/api/x/rhwp_editor/attachments/paper/101", content=b"")
        self.assertEqual(empty_res.status_code, 400)

        self.env.max_upload_bytes = 16
        big_res = self.client.put("/api/x/rhwp_editor/attachments/paper/101", content=b"PK\x03\x04" + b"0" * 32)
        self.assertEqual(big_res.status_code, 413)
        self.assertEqual((self.env.attachments_dir / "p1_sample.hwpx").read_bytes(), VALID_HWPX)

    def test_create_new_attachment_for_paper_and_collection(self) -> None:
        body = b"PK\x03\x04new-hwpx-doc-bytes"
        res = self.client.post(
            "/api/x/rhwp_editor/attachments/paper/1?name=새보고서.hwpx&ext=hwpx",
            content=body,
            headers={"Content-Type": "application/octet-stream"},
        )
        self.assertEqual(res.status_code, 200)
        created = res.json()
        self.assertEqual(created["kind"], "paper")
        self.assertEqual(created["paper_id"], 1)
        self.assertEqual(created["name"], "새보고서.hwpx")

        raw = self.client.get(f"/api/x/rhwp_editor/attachments/paper/{created['id']}/raw")
        self.assertEqual(raw.status_code, 200)
        self.assertEqual(raw.content, body)

        cres = self.client.post(
            "/api/x/rhwp_editor/attachments/collection/10?name=모음문서.hwp&ext=hwp",
            content=VALID_HWP5,
        )
        self.assertEqual(cres.status_code, 200)
        self.assertEqual(cres.json()["collection_id"], 10)

        hml_res = self.client.post(
            "/api/x/rhwp_editor/attachments/paper/1?name=메모.hml&ext=hml",
            content=VALID_HML,
        )
        self.assertEqual(hml_res.status_code, 200)

        dres = self.client.post(
            "/api/x/rhwp_editor/attachments/paper/2?name=불가.hwpx",
            content=VALID_HWPX,
        )
        self.assertEqual(dres.status_code, 404)


if __name__ == "__main__":
    unittest.main()
