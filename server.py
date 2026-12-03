"""Local workspace HTTP & REST API backend for md_previewer (stdlib only)."""

from __future__ import annotations

import argparse
import base64
from datetime import datetime
from functools import partial
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
from pathlib import Path
import posixpath
import re
import sys
import tempfile
import threading
from typing import Any
import urllib.parse
import webbrowser

STATIC_DIR = Path(__file__).resolve().parent
IGNORED_DIRS = {
    ".git",
    "node_modules",
    "__pycache__",
    ".venv",
    "venv",
    ".mypy_cache",
    ".pytest_cache",
    "dist",
    "build",
}
DEFAULT_TEXT_EXTS = {".md", ".markdown", ".mdx", ".txt"}
MAX_ASSET_BYTES = 20 * 1024 * 1024
MAX_REQUEST_BYTES = 30 * 1024 * 1024

# Ensure common modern web/font/image MIME types on Windows
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("font/woff2", ".woff2")
mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("image/svg+xml", ".svg")


def default_workspace_root() -> Path:
    """Return EdgeAI_Learning root if outline.md exists two levels up, else cwd."""
    candidate = STATIC_DIR.parent.parent
    if (candidate / "outline.md").is_file():
        return candidate.resolve()
    return Path.cwd().resolve()


def resolve_safe_path(root: Path, rel: str, allow_root: bool = False) -> Path:
    """Resolve a client-supplied relative path strictly inside root."""
    root_resolved = root.resolve()
    raw = (rel or "").replace("\\", "/").strip()
    while raw.startswith("/"):
        raw = raw[1:]
    if not raw or raw == ".":
        if allow_root:
            return root_resolved
        raise PermissionError("Path cannot refer to workspace root")
    # Reject Windows drive letters or colon-prefixed paths
    if re.match(r"^[A-Za-z]:", raw):
        raise PermissionError("Absolute drive paths are not allowed")
    target = (root_resolved / raw).resolve()
    if not target.is_relative_to(root_resolved):
        raise PermissionError("Path escapes workspace root")
    if target == root_resolved and not allow_root:
        raise PermissionError("Operation not permitted on workspace root")
    return target


def to_posix_rel(root: Path, target: Path) -> str:
    """Convert resolved path to POSIX relative path from root."""
    return target.resolve().relative_to(root.resolve()).as_posix()


def sanitize_filename(name: str) -> str:
    """Sanitize uploaded asset filename preserving extension."""
    base = Path(name or "image.png").name
    stem = re.sub(r"[^A-Za-z0-9._-]+", "_", Path(base).stem).strip("._-") or "asset"
    suffix = re.sub(r"[^A-Za-z0-9.]+", "", Path(base).suffix.lower())
    if not suffix or not suffix.startswith("."):
        suffix = ".png"
    return f"{stem[:64]}{suffix[:12]}"


def build_tree(
    root: Path,
    directory: Path,
    show_all: bool = False,
    include_empty: bool = True,
    depth: int = 0,
    max_depth: int = 8,
) -> list[dict[str, Any]]:
    """Build sorted directory/file tree inside root."""
    if depth > max_depth:
        return []
    dirs: list[dict[str, Any]] = []
    files: list[dict[str, Any]] = []
    try:
        entries = list(directory.iterdir())
    except OSError:
        return []

    for entry in entries:
        name = entry.name
        if entry.is_dir():
            if name in IGNORED_DIRS or (name.startswith(".") and name != ".github"):
                continue
            children = build_tree(
                root,
                entry,
                show_all=show_all,
                include_empty=include_empty,
                depth=depth + 1,
                max_depth=max_depth,
            )
            if children or (include_empty and depth < 5):
                try:
                    st = entry.stat()
                    mtime = st.st_mtime
                except OSError:
                    mtime = 0.0
                dirs.append(
                    {
                        "name": name,
                        "path": to_posix_rel(root, entry),
                        "type": "dir",
                        "mtime": mtime,
                        "size": 0,
                        "children": children,
                    }
                )
        elif entry.is_file():
            if not show_all and entry.suffix.lower() not in DEFAULT_TEXT_EXTS:
                continue
            try:
                st = entry.stat()
            except OSError:
                continue
            files.append(
                {
                    "name": name,
                    "path": to_posix_rel(root, entry),
                    "type": "file",
                    "mtime": st.st_mtime,
                    "size": st.st_size,
                }
            )

    dirs.sort(key=lambda item: item["name"].lower())
    files.sort(key=lambda item: item["name"].lower())
    return dirs + files


def atomic_write_text(path: Path, content: str) -> None:
    """Write UTF-8 text atomically via a temporary file in the target directory."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp_md_", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            handle.write(content)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def search_workspace_files(root: Path, query: str, limit: int = 50) -> list[dict[str, Any]]:
    """Case-insensitive line search across markdown/text files in workspace root."""
    needle = query.strip().lower()
    if not needle:
        return []
    results: list[dict[str, Any]] = []
    root_resolved = root.resolve()

    for current, dirnames, filenames in os.walk(root_resolved):
        dirnames[:] = sorted(
            d for d in dirnames if d not in IGNORED_DIRS and not d.startswith(".")
        )
        cur_path = Path(current)
        for fname in sorted(filenames):
            fpath = cur_path / fname
            if fpath.suffix.lower() not in DEFAULT_TEXT_EXTS:
                continue
            try:
                text = fpath.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            rel = to_posix_rel(root_resolved, fpath)
            for idx, line in enumerate(text.splitlines(), start=1):
                if needle in line.lower():
                    snippet = line.strip()
                    if len(snippet) > 180:
                        snippet = snippet[:177] + "..."
                    results.append(
                        {
                            "path": rel,
                            "name": fname,
                            "line": idx,
                            "snippet": snippet,
                        }
                    )
                    if len(results) >= limit:
                        return results
    return results


class WorkspaceHTTPServer(ThreadingHTTPServer):
    """Threaded HTTP server carrying thread-safe mutable workspace root."""

    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: tuple[str, int], handler_cls: type[SimpleHTTPRequestHandler], root: Path):
        self.workspace_lock = threading.Lock()
        self.workspace_root = root.resolve()
        super().__init__(server_address, handler_cls)

    def get_root(self) -> Path:
        with self.workspace_lock:
            return self.workspace_root

    def set_root(self, new_root: Path) -> Path:
        resolved = new_root.resolve()
        if not resolved.is_dir():
            raise ValueError(f"Not a valid directory: {new_root}")
        with self.workspace_lock:
            self.workspace_root = resolved
            return self.workspace_root


class MdPreviewerHandler(SimpleHTTPRequestHandler):
    """Serve static frontend files and workspace REST API."""

    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        # Keep console output clean unless debugging
        sys.stderr.write(f"[md_previewer] {self.address_string()} - {format % args}\n")

    def end_headers(self) -> None:
        parsed_path = urllib.parse.urlsplit(self.path).path
        if (
            parsed_path.startswith("/api/")
            or parsed_path == "/"
            or parsed_path.startswith("/favicon")
            or parsed_path.endswith((".html", ".css", ".js", ".svg"))
        ):
            self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
        super().end_headers()

    def _send_json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0:
            return {}
        if length > MAX_REQUEST_BYTES:
            raise ValueError("Request payload too large")
        raw = self.rfile.read(length)
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("JSON body must be an object")
        return data

    def _handle_api_error(self, exc: Exception) -> None:
        if isinstance(exc, PermissionError):
            self._send_json(HTTPStatus.FORBIDDEN, {"error": str(exc)})
        elif isinstance(exc, FileNotFoundError):
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        elif isinstance(exc, (ValueError, json.JSONDecodeError, KeyError)):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        else:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})

    def translate_path(self, path: str) -> str:
        """Restrict static file serving strictly to STATIC_DIR and block hidden git metadata."""
        parsed = urllib.parse.urlsplit(path).path
        clean = posixpath.normpath(urllib.parse.unquote(parsed))
        parts = [p for p in clean.split("/") if p and p != "."]
        if any(p == ".." or p.startswith(".git") for p in parts):
            return str(STATIC_DIR / "__forbidden__")
        rel = Path(*parts) if parts else Path("index.html")
        candidate = (STATIC_DIR / rel).resolve()
        if not candidate.is_relative_to(STATIC_DIR.resolve()):
            return str(STATIC_DIR / "__forbidden__")
        return str(candidate)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/favicon.ico":
            icon_path = STATIC_DIR / "favicon.svg"
            if icon_path.is_file():
                data = icon_path.read_bytes()
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "image/svg+xml")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
        if not parsed.path.startswith("/api/"):
            translated = Path(self.translate_path(self.path))
            if translated.name == "__forbidden__":
                self.send_error(HTTPStatus.FORBIDDEN, "Forbidden")
                return
            super().do_GET()
            return

        query = urllib.parse.parse_qs(parsed.query)
        srv: WorkspaceHTTPServer = self.server  # type: ignore[assignment]
        root = srv.get_root()

        try:
            if parsed.path == "/api/info":
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "server_mode": True,
                        "version": "1.0.0",
                        "root": str(root),
                        "root_name": root.name or str(root),
                    },
                )
            elif parsed.path == "/api/tree":
                show_all = query.get("show_all", ["0"])[0] in ("1", "true", "yes")
                include_empty = query.get("include_empty", ["1"])[0] in ("1", "true", "yes")
                tree = build_tree(root, root, show_all=show_all, include_empty=include_empty)
                self._send_json(HTTPStatus.OK, {"root": str(root), "tree": tree})
            elif parsed.path == "/api/file":
                rel = query.get("path", [""])[0]
                target = resolve_safe_path(root, rel)
                if not target.is_file():
                    raise FileNotFoundError(f"File not found: {rel}")
                content = target.read_text(encoding="utf-8", errors="replace")
                st = target.stat()
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "path": to_posix_rel(root, target),
                        "name": target.name,
                        "content": content,
                        "mtime": st.st_mtime,
                        "size": st.st_size,
                    },
                )
            elif parsed.path == "/api/stat":
                rel = query.get("path", [""])[0]
                target = resolve_safe_path(root, rel)
                if not target.exists():
                    self._send_json(HTTPStatus.OK, {"exists": False, "path": rel})
                else:
                    st = target.stat()
                    self._send_json(
                        HTTPStatus.OK,
                        {
                            "exists": True,
                            "path": to_posix_rel(root, target),
                            "is_file": target.is_file(),
                            "mtime": st.st_mtime,
                            "size": st.st_size,
                        },
                    )
            elif parsed.path == "/api/raw":
                rel = query.get("path", [""])[0]
                target = resolve_safe_path(root, rel)
                if not target.is_file():
                    raise FileNotFoundError(f"Asset not found: {rel}")
                data = target.read_bytes()
                mime, _ = mimetypes.guess_type(target.name)
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", mime or "application/octet-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            elif parsed.path == "/api/search":
                q = query.get("q", [""])[0]
                limit = min(max(int(query.get("limit", ["50"])[0] or "50"), 1), 200)
                results = search_workspace_files(root, q, limit=limit)
                self._send_json(HTTPStatus.OK, {"query": q, "results": results})
            else:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Unknown API endpoint: {parsed.path}"})
        except Exception as exc:
            self._handle_api_error(exc)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        srv: WorkspaceHTTPServer = self.server  # type: ignore[assignment]
        root = srv.get_root()

        try:
            body = self._read_json_body()
            if parsed.path == "/api/workspace":
                new_root = Path(str(body.get("root", "")).strip())
                updated = srv.set_root(new_root)
                self._send_json(
                    HTTPStatus.OK,
                    {"root": str(updated), "root_name": updated.name or str(updated)},
                )
            elif parsed.path == "/api/file":
                rel = str(body.get("path", "")).strip()
                entry_type = str(body.get("type", "file")).strip()
                target = resolve_safe_path(root, rel)
                if target.exists():
                    self._send_json(HTTPStatus.CONFLICT, {"error": f"Already exists: {rel}"})
                    return
                if entry_type == "dir":
                    target.mkdir(parents=True, exist_ok=False)
                elif entry_type == "file":
                    content = str(body.get("content", ""))
                    atomic_write_text(target, content)
                else:
                    raise ValueError(f"Unsupported type: {entry_type}")
                st = target.stat()
                self._send_json(
                    HTTPStatus.CREATED,
                    {"path": to_posix_rel(root, target), "type": entry_type, "mtime": st.st_mtime},
                )
            elif parsed.path == "/api/rename":
                old_rel = str(body.get("old_path", "")).strip()
                new_rel = str(body.get("new_path", "")).strip()
                old_target = resolve_safe_path(root, old_rel)
                new_target = resolve_safe_path(root, new_rel)
                if not old_target.exists():
                    raise FileNotFoundError(f"Source not found: {old_rel}")
                if new_target.exists():
                    self._send_json(HTTPStatus.CONFLICT, {"error": f"Target already exists: {new_rel}"})
                    return
                new_target.parent.mkdir(parents=True, exist_ok=True)
                old_target.rename(new_target)
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "old_path": old_rel.lstrip("/"),
                        "new_path": to_posix_rel(root, new_target),
                    },
                )
            elif parsed.path == "/api/assets":
                doc_path = str(body.get("doc_path", "")).strip()
                filename = sanitize_filename(str(body.get("filename", "image.png")))
                raw_b64 = str(body.get("data_base64", "")).strip()
                if "," in raw_b64 and raw_b64.startswith("data:"):
                    raw_b64 = raw_b64.split(",", 1)[1]
                if not raw_b64:
                    raise ValueError("Missing data_base64")
                binary = base64.b64decode(raw_b64, validate=True)
                if len(binary) > MAX_ASSET_BYTES:
                    raise ValueError("Asset exceeds 20 MB limit")

                if doc_path:
                    doc_target = resolve_safe_path(root, doc_path)
                    doc_dir = doc_target.parent
                else:
                    doc_dir = root.resolve()

                assets_dir = (doc_dir / "assets").resolve()
                if not assets_dir.is_relative_to(root.resolve()):
                    raise PermissionError("Assets path escapes workspace root")
                assets_dir.mkdir(parents=True, exist_ok=True)

                stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
                dest = assets_dir / f"{stamp}_{filename}"
                counter = 1
                while dest.exists():
                    dest = assets_dir / f"{stamp}_{counter}_{filename}"
                    counter += 1
                dest.write_bytes(binary)

                ws_rel = to_posix_rel(root, dest)
                api_url = f"/api/raw?path={urllib.parse.quote(ws_rel)}"
                self._send_json(
                    HTTPStatus.CREATED,
                    {
                        "rel_url": f"assets/{dest.name}",
                        "workspace_path": ws_rel,
                        "api_url": api_url,
                        "size": len(binary),
                    },
                )
            else:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Unknown API endpoint: {parsed.path}"})
        except Exception as exc:
            self._handle_api_error(exc)

    def do_PUT(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path != "/api/file":
            self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Unknown API endpoint: {parsed.path}"})
            return

        srv: WorkspaceHTTPServer = self.server  # type: ignore[assignment]
        root = srv.get_root()

        try:
            body = self._read_json_body()
            rel = str(body.get("path", "")).strip()
            content = str(body.get("content", ""))
            expected_mtime = body.get("expected_mtime")
            force = bool(body.get("force", False))

            target = resolve_safe_path(root, rel)
            if target.exists() and not target.is_file():
                raise ValueError(f"Target is a directory: {rel}")

            if target.is_file() and expected_mtime is not None and not force:
                current_mtime = target.stat().st_mtime
                if abs(current_mtime - float(expected_mtime)) > 0.01:
                    disk_content = target.read_text(encoding="utf-8", errors="replace")
                    self._send_json(
                        HTTPStatus.CONFLICT,
                        {
                            "error": "conflict",
                            "disk_mtime": current_mtime,
                            "disk_content": disk_content,
                        },
                    )
                    return

            atomic_write_text(target, content)
            st = target.stat()
            self._send_json(
                HTTPStatus.OK,
                {
                    "path": to_posix_rel(root, target),
                    "mtime": st.st_mtime,
                    "size": st.st_size,
                },
            )
        except Exception as exc:
            self._handle_api_error(exc)

    def do_DELETE(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path != "/api/file":
            self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Unknown API endpoint: {parsed.path}"})
            return

        query = urllib.parse.parse_qs(parsed.query)
        rel = query.get("path", [""])[0]
        srv: WorkspaceHTTPServer = self.server  # type: ignore[assignment]
        root = srv.get_root()

        try:
            target = resolve_safe_path(root, rel, allow_root=False)
            if not target.exists():
                raise FileNotFoundError(f"Path not found: {rel}")
            rel_posix = to_posix_rel(root, target)
            if target.is_dir():
                target.rmdir()
            else:
                target.unlink()
            self._send_json(HTTPStatus.OK, {"deleted": rel_posix})
        except OSError as exc:
            self._send_json(HTTPStatus.CONFLICT, {"error": str(exc)})
        except Exception as exc:
            self._handle_api_error(exc)


def create_server(root: Path, host: str = "127.0.0.1", port: int = 8765) -> WorkspaceHTTPServer:
    """Create configured WorkspaceHTTPServer instance."""
    handler = partial(MdPreviewerHandler, directory=str(STATIC_DIR))
    return WorkspaceHTTPServer((host, port), handler, root)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Markdown Work local workspace server")
    parser.add_argument("--root", type=Path, default=default_workspace_root(), help="Workspace root directory")
    parser.add_argument("--host", default="127.0.0.1", help="Bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8765, help="Port to listen on (default: 8765)")
    parser.add_argument("--open", action="store_true", help="Open browser automatically on startup")
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    root = args.root.resolve()
    if not root.is_dir():
        print(f"Error: workspace root is not a directory: {root}", file=sys.stderr)
        sys.exit(1)

    server = create_server(root, host=args.host, port=args.port)
    url = f"http://{args.host}:{server.server_port}/"
    print(f"Markdown Work server listening on {url}", flush=True)
    print(f"Workspace root: {root}", flush=True)
    if args.open:
        threading.Timer(0.4, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down server...", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
