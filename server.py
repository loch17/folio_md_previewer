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
import shutil
import subprocess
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


class GitCommandError(RuntimeError):
    """Raised when a Git subprocess fails with a user-actionable error."""


def _git_subprocess_env(cwd: Path) -> dict[str, str]:
    """Build subprocess environment for git, fixing Windows OpenSSH lookup when HOME is customized."""
    env = os.environ.copy()
    env["GIT_TERMINAL_PROMPT"] = "0"
    if os.name == "nt" and not env.get("GIT_SSH_COMMAND"):
        sys_root = Path(env.get("SystemRoot") or r"C:\Windows")
        win_ssh = sys_root / "System32" / "OpenSSH" / "ssh.exe"
        user_prof = env.get("USERPROFILE", "")
        home_dir = env.get("HOME", "")
        user_ssh_ok = bool(user_prof) and (Path(user_prof) / ".ssh").is_dir()
        home_ssh_ok = bool(home_dir) and (Path(home_dir) / ".ssh").is_dir()
        if win_ssh.is_file() and user_ssh_ok and not home_ssh_ok:
            cfg = subprocess.run(
                ["git", "config", "--get", "core.sshCommand"],
                cwd=str(cwd),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=env,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            if cfg.returncode != 0 or not cfg.stdout.strip():
                env["GIT_SSH_COMMAND"] = win_ssh.as_posix()
    return env


def _run_git(cwd: Path, args: list[str], timeout: int = 15, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    """Execute git safely without shell interpolation."""
    cmd_env = env if env is not None else _git_subprocess_env(cwd)
    try:
        return subprocess.run(
            ["git", "-c", "core.quotepath=false", *args],
            cwd=str(cwd),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            env=cmd_env,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except subprocess.TimeoutExpired as exc:
        raise GitCommandError(f"Git operation timed out after {timeout}s") from exc


def validate_remote_url(raw_url: str) -> str:
    """Validate Git remote URL (HTTPS, SSH, git@, or file://)."""
    url = (raw_url or "").strip()
    if not url or len(url) > 512:
        raise ValueError("Remote URL must be between 1 and 512 characters")
    if url.startswith("-") or any(ch.isspace() or ord(ch) < 32 for ch in url):
        raise ValueError("Remote URL contains invalid characters")
    if not re.match(r"^(https?://|ssh://|file://|git@[A-Za-z0-9._-]+:)", url):
        raise ValueError("Unsupported remote URL format (expected https://, ssh://, git@..., or file://)")
    return url


def _format_git_output(proc: subprocess.CompletedProcess[str]) -> str:
    parts = [p.strip() for p in (proc.stdout, proc.stderr) if p and p.strip()]
    return "\n".join(parts)


def get_git_status(root: Path) -> dict[str, Any]:
    """Inspect Git repository status, branch, upstream ahead/behind, and dirty files."""
    if shutil.which("git") is None:
        return {"git_available": False, "is_repo": False, "changes": []}

    env = _git_subprocess_env(root)
    top = _run_git(root, ["rev-parse", "--show-toplevel"], timeout=10, env=env)
    if top.returncode != 0 or not top.stdout.strip():
        return {"git_available": True, "is_repo": False, "changes": []}

    repo_root = Path(top.stdout.strip()).resolve()
    st = _run_git(repo_root, ["status", "--porcelain=v2", "--branch"], timeout=10, env=env)
    if st.returncode != 0:
        raise GitCommandError(_format_git_output(st) or "Failed to read git status")

    branch = ""
    upstream = None
    ahead = 0
    behind = 0
    staged_count = 0
    unstaged_count = 0
    untracked_count = 0
    has_conflicts = False
    changes: list[dict[str, Any]] = []

    for line in st.stdout.splitlines():
        if line.startswith("# branch.head "):
            head = line[len("# branch.head "):].strip()
            branch = "HEAD (detached)" if head == "(detached)" else head
        elif line.startswith("# branch.upstream "):
            upstream = line[len("# branch.upstream "):].strip() or None
        elif line.startswith("# branch.ab "):
            ab = line[len("# branch.ab "):].strip().split()
            for token in ab:
                if token.startswith("+"):
                    ahead = max(0, int(token[1:] or "0"))
                elif token.startswith("-"):
                    behind = max(0, int(token[1:] or "0"))
        elif line.startswith("? "):
            untracked_count += 1
            changes.append({"code": "??", "path": line[2:], "staged": False})
        elif line.startswith("1 ") or line.startswith("2 "):
            parts = line.split(" ", 8)
            xy = parts[1] if len(parts) > 1 else ".."
            raw_path = parts[8] if len(parts) > 8 else ""
            if line.startswith("2 ") and "\t" in raw_path:
                raw_path = raw_path.split("\t", 1)[0]
            x_code = xy[0] if len(xy) >= 1 else "."
            y_code = xy[1] if len(xy) >= 2 else "."
            if x_code != ".":
                staged_count += 1
            if y_code != ".":
                unstaged_count += 1
            code = x_code if x_code != "." else y_code
            changes.append({"code": code, "path": raw_path, "staged": x_code != "."})
        elif line.startswith("u "):
            has_conflicts = True
            parts = line.split(" ", 10)
            raw_path = parts[10] if len(parts) > 10 else ""
            changes.append({"code": "U", "path": raw_path, "staged": False})

    remote_name = None
    remote_url = None
    if upstream and "/" in upstream:
        remote_name = upstream.split("/", 1)[0]
    else:
        rem = _run_git(repo_root, ["remote"], timeout=10, env=env)
        if rem.returncode == 0:
            remotes = [r.strip() for r in rem.stdout.splitlines() if r.strip()]
            if "origin" in remotes:
                remote_name = "origin"
            elif remotes:
                remote_name = remotes[0]
    if remote_name:
        rurl = _run_git(repo_root, ["remote", "get-url", remote_name], timeout=10, env=env)
        if rurl.returncode == 0 and rurl.stdout.strip():
            remote_url = rurl.stdout.strip()

    last_commit = None
    log_proc = _run_git(repo_root, ["log", "-n", "1", "--format=%h%x1f%s%x1f%ci"], timeout=10, env=env)
    if log_proc.returncode == 0 and log_proc.stdout.strip():
        fields = log_proc.stdout.strip().split("\x1f")
        if len(fields) >= 3:
            last_commit = {"hash": fields[0], "message": fields[1], "time": fields[2]}

    return {
        "git_available": True,
        "is_repo": True,
        "repo_root": str(repo_root),
        "branch": branch or "HEAD",
        "upstream": upstream,
        "remote_name": remote_name,
        "remote_url": remote_url,
        "ahead": ahead,
        "behind": behind,
        "clean": len(changes) == 0,
        "changed_count": len(changes),
        "staged_count": staged_count,
        "unstaged_count": unstaged_count,
        "untracked_count": untracked_count,
        "has_conflicts": has_conflicts,
        "changes": changes,
        "last_commit": last_commit,
    }


def git_fetch_workspace(root: Path) -> dict[str, Any]:
    """Fetch updates from remote without modifying working tree."""
    status = get_git_status(root)
    if not status.get("is_repo"):
        raise ValueError("Current workspace is not a Git repository")
    remote_name = status.get("remote_name")
    if not remote_name or not status.get("remote_url"):
        raise ValueError("No Git remote configured")
    repo_root = Path(status["repo_root"])
    proc = _run_git(repo_root, ["fetch", "--prune", remote_name], timeout=60)
    if proc.returncode != 0:
        raise GitCommandError(_format_git_output(proc) or "git fetch failed")
    return {
        "ok": True,
        "action": "fetch",
        "output": _format_git_output(proc),
        "status": get_git_status(root),
    }


def git_pull_workspace(root: Path) -> dict[str, Any]:
    """Pull remote changes with rebase + autostash."""
    status = get_git_status(root)
    if not status.get("is_repo"):
        raise ValueError("Current workspace is not a Git repository")
    if status.get("has_conflicts"):
        raise GitCommandError("Unresolved merge conflicts exist; resolve them before pulling")
    remote_name = status.get("remote_name")
    if not remote_name or not status.get("remote_url"):
        raise ValueError("No Git remote configured")
    repo_root = Path(status["repo_root"])
    args = ["pull", "--rebase", "--autostash"]
    if not status.get("upstream"):
        branch = status.get("branch", "")
        if not branch or branch.startswith("HEAD"):
            raise ValueError("Cannot pull in detached HEAD state without upstream")
        args.extend([remote_name, branch])
    proc = _run_git(repo_root, args, timeout=60)
    if proc.returncode != 0:
        raise GitCommandError(_format_git_output(proc) or "git pull failed")
    out = _format_git_output(proc)
    summary = "Already up to date." if "up to date" in out.lower() else "Pulled latest changes from remote."
    return {
        "ok": True,
        "action": "pull",
        "summary": summary,
        "output": out,
        "status": get_git_status(root),
    }


def git_push_workspace(root: Path, message: str = "", auto_commit: bool = True) -> dict[str, Any]:
    """Optionally stage + commit local changes, then push to remote."""
    status = get_git_status(root)
    if not status.get("is_repo"):
        raise ValueError("Current workspace is not a Git repository")
    if status.get("has_conflicts"):
        raise GitCommandError("Unresolved merge conflicts exist; resolve them before pushing")
    remote_name = status.get("remote_name")
    if not remote_name or not status.get("remote_url"):
        raise ValueError("No Git remote configured")
    repo_root = Path(status["repo_root"])
    env = _git_subprocess_env(repo_root)

    committed = False
    commit_message = None
    if status.get("changed_count", 0) > 0:
        if not auto_commit:
            raise ValueError("Uncommitted changes present; enable commit or commit manually first")
        uname = _run_git(repo_root, ["config", "--get", "user.name"], timeout=10, env=env)
        uemail = _run_git(repo_root, ["config", "--get", "user.email"], timeout=10, env=env)
        if uname.returncode != 0 or not uname.stdout.strip() or uemail.returncode != 0 or not uemail.stdout.strip():
            raise ValueError("Git user.name and user.email must be configured before committing")
        add_proc = _run_git(repo_root, ["add", "-A"], timeout=20, env=env)
        if add_proc.returncode != 0:
            raise GitCommandError(_format_git_output(add_proc) or "git add failed")
        diff_chk = _run_git(repo_root, ["diff", "--cached", "--quiet"], timeout=10, env=env)
        if diff_chk.returncode != 0:
            commit_message = (message or "").strip() or f"docs(folio): sync workspace ({datetime.now().strftime('%Y-%m-%d %H:%M')})"
            cm_proc = _run_git(repo_root, ["commit", "-m", commit_message], timeout=20, env=env)
            if cm_proc.returncode != 0:
                raise GitCommandError(_format_git_output(cm_proc) or "git commit failed")
            committed = True

    if status.get("upstream"):
        push_args = ["push"]
    else:
        branch = status.get("branch", "")
        if not branch or branch.startswith("HEAD"):
            raise ValueError("Cannot push from detached HEAD without upstream")
        push_args = ["push", "-u", remote_name, branch]

    push_proc = _run_git(repo_root, push_args, timeout=60, env=env)
    if push_proc.returncode != 0:
        raise GitCommandError(_format_git_output(push_proc) or "git push failed")

    out = _format_git_output(push_proc)
    if committed:
        summary = f"Committed and pushed to {remote_name}."
    elif "everything up-to-date" in out.lower():
        summary = "Everything up-to-date."
    else:
        summary = f"Pushed to {remote_name}."
    return {
        "ok": True,
        "action": "push",
        "committed": committed,
        "commit_message": commit_message,
        "summary": summary,
        "output": out,
        "status": get_git_status(root),
    }


def git_set_remote_workspace(root: Path, url: str, init_if_needed: bool = True) -> dict[str, Any]:
    """Initialize repository if requested and configure origin remote URL."""
    clean_url = validate_remote_url(url)
    if shutil.which("git") is None:
        raise GitCommandError("git executable not found in PATH")
    status = get_git_status(root)
    if not status.get("is_repo"):
        if not init_if_needed:
            raise ValueError("Current workspace is not a Git repository")
        init_proc = _run_git(root, ["init", "-b", "main"], timeout=15)
        if init_proc.returncode != 0:
            init_proc = _run_git(root, ["init"], timeout=15)
        if init_proc.returncode != 0:
            raise GitCommandError(_format_git_output(init_proc) or "git init failed")
        repo_root = root.resolve()
    else:
        repo_root = Path(status["repo_root"])

    check_origin = _run_git(repo_root, ["remote", "get-url", "origin"], timeout=10)
    rem_args = ["remote", "set-url", "origin", clean_url] if check_origin.returncode == 0 else ["remote", "add", "origin", clean_url]
    rem_proc = _run_git(repo_root, rem_args, timeout=15)
    if rem_proc.returncode != 0:
        raise GitCommandError(_format_git_output(rem_proc) or "Failed to configure origin remote")
    return {"ok": True, "status": get_git_status(root)}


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
        elif isinstance(exc, GitCommandError):
            self._send_json(HTTPStatus.CONFLICT, {"error": str(exc)})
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
            elif parsed.path == "/api/git/status":
                self._send_json(HTTPStatus.OK, get_git_status(root))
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
            elif parsed.path == "/api/git/fetch":
                self._send_json(HTTPStatus.OK, git_fetch_workspace(root))
            elif parsed.path == "/api/git/pull":
                self._send_json(HTTPStatus.OK, git_pull_workspace(root))
            elif parsed.path == "/api/git/push":
                msg = str(body.get("message", ""))
                auto_commit = bool(body.get("auto_commit", True))
                self._send_json(HTTPStatus.OK, git_push_workspace(root, message=msg, auto_commit=auto_commit))
            elif parsed.path == "/api/git/remote":
                url = str(body.get("url", ""))
                init_if_needed = bool(body.get("init_if_needed", True))
                self._send_json(HTTPStatus.OK, git_set_remote_workspace(root, url=url, init_if_needed=init_if_needed))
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
