"""Unit and integration tests for server.py REST API & path safety."""

from __future__ import annotations

import base64
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request

from server import create_server, resolve_safe_path


class ServerApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.cfg_tmp = tempfile.TemporaryDirectory()
        self.notes_tmp = tempfile.TemporaryDirectory()
        self._prev_cfg_dir = os.environ.get("FOLIO_CONFIG_DIR")
        self._prev_notes_dir = os.environ.get("FOLIO_NOTES_DIR")
        os.environ["FOLIO_CONFIG_DIR"] = self.cfg_tmp.name
        os.environ["FOLIO_NOTES_DIR"] = self.notes_tmp.name
        self.root = Path(self.tmp.name).resolve()
        (self.root / "readme.md").write_text("# Root Doc\n\nHello workspace\n", encoding="utf-8")
        (self.root / "notes").mkdir()
        (self.root / "notes" / "todo.md").write_text("# Todo\n\n- [ ] Write tests\n", encoding="utf-8")

        self.server = create_server(self.root, host="127.0.0.1", port=0)
        self.port = self.server.server_port
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)
        self.tmp.cleanup()
        self.cfg_tmp.cleanup()
        self.notes_tmp.cleanup()
        if self._prev_cfg_dir is None:
            os.environ.pop("FOLIO_CONFIG_DIR", None)
        else:
            os.environ["FOLIO_CONFIG_DIR"] = self._prev_cfg_dir
        if self._prev_notes_dir is None:
            os.environ.pop("FOLIO_NOTES_DIR", None)
        else:
            os.environ["FOLIO_NOTES_DIR"] = self._prev_notes_dir

    def request(
        self,
        method: str,
        path: str,
        body: dict | None = None,
    ) -> tuple[int, bytes, dict[str, str]]:
        url = f"http://127.0.0.1:{self.port}{path}"
        data = None
        headers: dict[str, str] = {}
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return resp.status, resp.read(), {k.lower(): v for k, v in resp.headers.items()}
        except urllib.error.HTTPError as err:
            return err.code, err.read(), {k.lower(): v for k, v in err.headers.items()}

    def test_resolve_safe_path_blocks_escape(self) -> None:
        with self.assertRaises(PermissionError):
            resolve_safe_path(self.root, "../../etc/passwd")
        with self.assertRaises(PermissionError):
            resolve_safe_path(self.root, "C:/Windows/System32")
        with self.assertRaises(PermissionError):
            resolve_safe_path(self.root, "")

    def test_info_and_tree(self) -> None:
        status, raw, _ = self.request("GET", "/api/info")
        self.assertEqual(status, 200)
        info = json.loads(raw.decode("utf-8"))
        self.assertTrue(info["server_mode"])
        self.assertEqual(Path(info["root"]).resolve(), self.root)

        status, raw, _ = self.request("GET", "/api/tree")
        self.assertEqual(status, 200)
        tree = json.loads(raw.decode("utf-8"))["tree"]
        names = [n["name"] for n in tree]
        self.assertEqual(names, ["notes", "readme.md"])
        self.assertEqual(tree[0]["children"][0]["path"], "notes/todo.md")

    def test_crud_and_conflict_detection(self) -> None:
        # Create dir and file
        status, _, _ = self.request("POST", "/api/file", {"path": "docs", "type": "dir"})
        self.assertEqual(status, 201)
        status, raw, _ = self.request(
            "POST",
            "/api/file",
            {"path": "docs/guide.md", "type": "file", "content": "# Guide\n"},
        )
        self.assertEqual(status, 201)
        mtime1 = json.loads(raw.decode("utf-8"))["mtime"]

        # Read file
        status, raw, _ = self.request("GET", "/api/file?path=docs/guide.md")
        self.assertEqual(status, 200)
        doc = json.loads(raw.decode("utf-8"))
        self.assertEqual(doc["content"], "# Guide\n")

        # Save with stale expected_mtime -> 409 conflict
        status, raw, _ = self.request(
            "PUT",
            "/api/file",
            {"path": "docs/guide.md", "content": "# Updated\n", "expected_mtime": mtime1 - 10.0},
        )
        self.assertEqual(status, 409)
        conflict = json.loads(raw.decode("utf-8"))
        self.assertEqual(conflict["error"], "conflict")

        # Save with force -> 200
        status, raw, _ = self.request(
            "PUT",
            "/api/file",
            {"path": "docs/guide.md", "content": "# Updated\n", "expected_mtime": mtime1 - 10.0, "force": True},
        )
        self.assertEqual(status, 200)

        # Rename
        status, _, _ = self.request(
            "POST",
            "/api/rename",
            {"old_path": "docs/guide.md", "new_path": "docs/manual.md"},
        )
        self.assertEqual(status, 200)
        self.assertTrue((self.root / "docs" / "manual.md").is_file())

        # Search
        status, raw, _ = self.request("GET", "/api/search?q=updated")
        self.assertEqual(status, 200)
        results = json.loads(raw.decode("utf-8"))["results"]
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]["path"], "docs/manual.md")

        # Delete
        status, _, _ = self.request("DELETE", "/api/file?path=docs/manual.md")
        self.assertEqual(status, 200)
        self.assertFalse((self.root / "docs" / "manual.md").exists())

    def test_assets_upload_and_raw_serve(self) -> None:
        png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
        b64 = base64.b64encode(png_bytes).decode("ascii")
        status, raw, _ = self.request(
            "POST",
            "/api/assets",
            {"doc_path": "notes/todo.md", "filename": "clip.png", "data_base64": b64},
        )
        self.assertEqual(status, 201)
        payload = json.loads(raw.decode("utf-8"))
        self.assertTrue(payload["rel_url"].startswith("assets/"))
        self.assertTrue(payload["workspace_path"].startswith("notes/assets/"))

        status, raw_img, headers = self.request("GET", payload["api_url"])
        self.assertEqual(status, 200)
        self.assertEqual(raw_img, png_bytes)
        self.assertIn("image/png", headers.get("content-type", ""))

    def test_workspace_switch_and_traversal_forbidden(self) -> None:
        status, _, _ = self.request("GET", "/api/file?path=../../secret.txt")
        self.assertEqual(status, 403)

        alt_dir = self.root / "notes"
        status, raw, _ = self.request("POST", "/api/workspace", {"root": str(alt_dir)})
        self.assertEqual(status, 200)
        self.assertEqual(Path(json.loads(raw.decode("utf-8"))["root"]).resolve(), alt_dir.resolve())

        status, raw, _ = self.request("GET", "/api/tree")
        self.assertEqual(status, 200)
        names = [n["name"] for n in json.loads(raw.decode("utf-8"))["tree"]]
        self.assertEqual(names, ["todo.md"])

    def test_favicon_routes(self) -> None:
        for url_path in ("/favicon.ico", "/favicon.svg?v=1"):
            status, raw, headers = self.request("GET", url_path)
            self.assertEqual(status, 200)
            self.assertIn("image/svg+xml", headers.get("content-type", ""))
            self.assertIn("no-cache", headers.get("cache-control", ""))
            self.assertIn(b"<svg", raw)

    def test_git_sync_push_fetch_and_pull(self) -> None:
        with tempfile.TemporaryDirectory() as remote_tmp, tempfile.TemporaryDirectory() as peer_tmp:
            bare_dir = Path(remote_tmp) / "remote.git"
            subprocess.run(["git", "init", "--bare", "-b", "main", str(bare_dir)], check=True, capture_output=True)
            remote_uri = bare_dir.resolve().as_uri()

            # Initially not a git repo
            status, raw, _ = self.request("GET", "/api/git/status")
            self.assertEqual(status, 200)
            st0 = json.loads(raw.decode("utf-8"))
            self.assertTrue(st0["git_available"])
            self.assertFalse(st0["is_repo"])

            # Invalid remote URL rejected with 400
            status, _, _ = self.request("POST", "/api/git/remote", {"url": "--upload-pack=evil"})
            self.assertEqual(status, 400)

            # Init repo & connect remote
            status, raw, _ = self.request("POST", "/api/git/remote", {"url": remote_uri, "init_if_needed": True})
            self.assertEqual(status, 200)
            res_rem = json.loads(raw.decode("utf-8"))
            self.assertTrue(res_rem["status"]["is_repo"])
            self.assertEqual(res_rem["status"]["remote_url"], remote_uri)
            self.assertGreater(res_rem["status"]["changed_count"], 0)

            subprocess.run(["git", "-C", str(self.root), "config", "user.name", "Folio Test"], check=True)
            subprocess.run(["git", "-C", str(self.root), "config", "user.email", "test@folio.local"], check=True)

            # One-click push auto-commits & sets upstream
            status, raw, _ = self.request("POST", "/api/git/push", {"message": "initial notes sync"})
            self.assertEqual(status, 200)
            res_push = json.loads(raw.decode("utf-8"))
            self.assertTrue(res_push["committed"])
            self.assertTrue(res_push["status"]["clean"])
            self.assertIsNotNone(res_push["status"]["upstream"])

            # Peer clones, commits & pushes a new file
            peer_dir = Path(peer_tmp) / "peer"
            subprocess.run(["git", "clone", remote_uri, str(peer_dir)], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(peer_dir), "config", "user.name", "Peer"], check=True)
            subprocess.run(["git", "-C", str(peer_dir), "config", "user.email", "peer@folio.local"], check=True)
            (peer_dir / "from_peer.md").write_text("# Peer Note\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(peer_dir), "add", "-A"], check=True)
            subprocess.run(["git", "-C", str(peer_dir), "commit", "-m", "peer note"], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(peer_dir), "push"], check=True, capture_output=True)

            # Fetch detects behind == 1
            status, raw, _ = self.request("POST", "/api/git/fetch", {})
            self.assertEqual(status, 200)
            res_fetch = json.loads(raw.decode("utf-8"))
            self.assertEqual(res_fetch["status"]["behind"], 1)

            # One-click pull brings in from_peer.md
            status, raw, _ = self.request("POST", "/api/git/pull", {})
            self.assertEqual(status, 200)
            res_pull = json.loads(raw.decode("utf-8"))
            self.assertEqual(res_pull["status"]["behind"], 0)
            self.assertTrue((self.root / "from_peer.md").is_file())

    def test_git_config_auth_and_setup_clone(self) -> None:
        with tempfile.TemporaryDirectory() as remote_tmp, tempfile.TemporaryDirectory() as notes_parent:
            bare_dir = Path(remote_tmp) / "notes.git"
            subprocess.run(["git", "init", "--bare", "-b", "main", str(bare_dir)], check=True, capture_output=True)
            remote_uri = bare_dir.resolve().as_uri()

            # Read default config
            status, raw, _ = self.request("GET", "/api/git/config")
            self.assertEqual(status, 200)
            cfg0 = json.loads(raw.decode("utf-8"))
            self.assertFalse(cfg0["auto_pull_on_start"])
            self.assertEqual(cfg0["authorized_targets"], [])

            # Update auto-sync trigger settings
            status, raw, _ = self.request(
                "POST",
                "/api/git/config",
                {
                    "auto_pull_on_start": True,
                    "auto_pull_interval_min": 15,
                    "auto_push_on_save": True,
                    "auto_push_debounce_sec": 30,
                    "auto_push_interval_min": 60,
                    "commit_message_template": "notes: {datetime} ({file})",
                },
            )
            self.assertEqual(status, 200)
            cfg1 = json.loads(raw.decode("utf-8"))
            self.assertTrue(cfg1["auto_pull_on_start"])
            self.assertEqual(cfg1["auto_pull_interval_min"], 15)
            self.assertTrue(cfg1["auto_push_on_save"])
            self.assertEqual(cfg1["auto_push_debounce_sec"], 30)
            self.assertEqual(cfg1["auto_push_interval_min"], 60)

            # Setup/clone dedicated notes folder and auto-switch + authorize
            notes_dir = Path(notes_parent) / "my_notes"
            status, raw, _ = self.request(
                "POST",
                "/api/git/setup",
                {"target_dir": str(notes_dir), "repo_url": remote_uri, "switch_workspace": True},
            )
            self.assertEqual(status, 200)
            setup_res = json.loads(raw.decode("utf-8"))
            self.assertEqual(Path(setup_res["root"]).resolve(), notes_dir.resolve())
            self.assertEqual(setup_res["config"]["github_repo_url"], remote_uri)
            self.assertEqual(len(setup_res["config"]["authorized_targets"]), 1)

            # Revoke current workspace authorization
            status, raw, _ = self.request("POST", "/api/git/config", {"revoke_current": True})
            self.assertEqual(status, 200)
            cfg2 = json.loads(raw.decode("utf-8"))
            self.assertEqual(cfg2["authorized_targets"], [])

    def test_git_init_local_and_cloud_only_auto_setup(self) -> None:
        with tempfile.TemporaryDirectory() as remote_tmp:
            bare_dir = Path(remote_tmp) / "cloud-vault.git"
            subprocess.run(["git", "init", "--bare", "-b", "main", str(bare_dir)], check=True, capture_output=True)
            remote_uri = bare_dir.resolve().as_uri()

            # 1) Initialize local Git repository in current workspace without remote
            status, raw, _ = self.request("POST", "/api/git/init", {"branch": "main"})
            self.assertEqual(status, 200)
            init_res = json.loads(raw.decode("utf-8"))
            self.assertTrue(init_res["status"]["is_repo"])
            self.assertEqual(init_res["status"]["branch"], "main")
            self.assertIsNone(init_res["status"]["remote_url"])

            # 2) Cloud-URL-only setup (target_dir omitted) auto-creates folder under FOLIO_NOTES_DIR and seeds README.md
            status, raw, _ = self.request(
                "POST",
                "/api/git/setup",
                {"repo_url": remote_uri, "switch_workspace": True, "seed_readme": True},
            )
            self.assertEqual(status, 200)
            auto_res = json.loads(raw.decode("utf-8"))
            expected_dir = (Path(self.notes_tmp.name) / "cloud-vault").resolve()
            self.assertEqual(Path(auto_res["root"]).resolve(), expected_dir)
            self.assertTrue((expected_dir / ".git").exists())
            self.assertTrue((expected_dir / "README.md").is_file())
            self.assertEqual(auto_res["config"]["sync_local_path"], str(expected_dir))
            self.assertEqual(len(auto_res["config"]["authorized_targets"]), 1)

    def test_git_sha256_auto_match_and_conversion(self) -> None:
        with tempfile.TemporaryDirectory() as remote_tmp, tempfile.TemporaryDirectory() as local_tmp:
            bare256 = Path(remote_tmp) / "sha256-notes.git"
            subprocess.run(
                ["git", "init", "--bare", "--object-format=sha256", "-b", "main", str(bare256)],
                check=True,
                capture_output=True,
            )
            remote256 = bare256.resolve().as_uri()

            # 1) Non-empty non-git folder auto-initializes as sha256 to match remote
            notes_new = Path(local_tmp) / "notes_new"
            notes_new.mkdir(parents=True, exist_ok=True)
            (notes_new / "hello.md").write_text("# SHA256\n", encoding="utf-8")
            status, raw, _ = self.request(
                "POST",
                "/api/git/setup",
                {"target_dir": str(notes_new), "repo_url": remote256, "switch_workspace": False, "seed_readme": False},
            )
            self.assertEqual(status, 200)
            fmt_out = subprocess.check_output(
                ["git", "-C", str(notes_new), "rev-parse", "--show-object-format"], text=True
            ).strip()
            self.assertEqual(fmt_out, "sha256")

            # 2) Existing sha1 repo refuses without convert_object_format=True, then converts & preserves files
            legacy_sha1 = Path(local_tmp) / "legacy_sha1"
            legacy_sha1.mkdir(parents=True, exist_ok=True)
            subprocess.run(["git", "init", "-b", "main", str(legacy_sha1)], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(legacy_sha1), "config", "user.name", "Tester"], check=True)
            subprocess.run(["git", "-C", str(legacy_sha1), "config", "user.email", "t@folio.local"], check=True)
            (legacy_sha1 / "old.md").write_text("# Old\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(legacy_sha1), "add", "-A"], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(legacy_sha1), "commit", "-m", "old commit"], check=True, capture_output=True)
            (legacy_sha1 / "untracked.md").write_text("keep me\n", encoding="utf-8")

            status, raw, _ = self.request(
                "POST",
                "/api/git/setup",
                {"target_dir": str(legacy_sha1), "repo_url": remote256, "switch_workspace": False},
            )
            self.assertEqual(status, 409)
            err_body = json.loads(raw.decode("utf-8"))
            self.assertEqual(err_body.get("code"), "OBJECT_FORMAT_MISMATCH")
            self.assertEqual(err_body.get("local_object_format"), "sha1")
            self.assertEqual(err_body.get("remote_object_format"), "sha256")

            status, raw, _ = self.request(
                "POST",
                "/api/git/setup",
                {
                    "target_dir": str(legacy_sha1),
                    "repo_url": remote256,
                    "switch_workspace": False,
                    "convert_object_format": True,
                },
            )
            self.assertEqual(status, 200)
            fmt_after = subprocess.check_output(
                ["git", "-C", str(legacy_sha1), "rev-parse", "--show-object-format"], text=True
            ).strip()
            self.assertEqual(fmt_after, "sha256")
            self.assertEqual((legacy_sha1 / "old.md").read_text(encoding="utf-8"), "# Old\n")
            self.assertEqual((legacy_sha1 / "untracked.md").read_text(encoding="utf-8"), "keep me\n")


if __name__ == "__main__":
    unittest.main(verbosity=2)
