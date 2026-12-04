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


class GitHashMismatchError(GitCommandError):
    """Raised when local and remote Git repositories use different hash object formats."""

    def __init__(self, local_fmt: str, remote_fmt: str, message: str) -> None:
        super().__init__(message)
        self.local_object_format = local_fmt
        self.remote_object_format = remote_fmt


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
    remote_branch, remote_fmt = _detect_remote_repo_info(clean_url, root)
    if not status.get("is_repo"):
        if not init_if_needed:
            raise ValueError("Current workspace is not a Git repository")
        _init_repo_with_format(root, remote_branch, remote_fmt)
        repo_root = root.resolve()
    else:
        repo_root = Path(status["repo_root"])
        local_fmt = get_local_object_format(repo_root)
        if local_fmt and remote_fmt and local_fmt != remote_fmt:
            raise GitHashMismatchError(
                local_fmt,
                remote_fmt,
                f'Object format mismatch: local repository uses {local_fmt}, while remote "{clean_url}" uses {remote_fmt}.',
            )

    check_origin = _run_git(repo_root, ["remote", "get-url", "origin"], timeout=10)
    rem_args = ["remote", "set-url", "origin", clean_url] if check_origin.returncode == 0 else ["remote", "add", "origin", clean_url]
    rem_proc = _run_git(repo_root, rem_args, timeout=15)
    if rem_proc.returncode != 0:
        raise GitCommandError(_format_git_output(rem_proc) or "Failed to configure origin remote")
    return {"ok": True, "status": get_git_status(root)}


def _folio_config_dir() -> Path:
    env_dir = os.environ.get("FOLIO_CONFIG_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    if os.name == "nt":
        base = os.environ.get("APPDATA") or os.environ.get("USERPROFILE") or str(Path.home())
        return Path(base) / "com.edgeai.folio"
    return Path.home() / ".config" / "folio"


def default_sync_base_dir() -> Path:
    env_dir = os.environ.get("FOLIO_NOTES_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    if os.name == "nt":
        base = os.environ.get("USERPROFILE") or str(Path.home())
        docs = Path(base) / "Documents"
        return (docs if docs.is_dir() else Path(base)) / "FolioNotes"
    return Path.home() / "Documents" / "FolioNotes"


def derive_repo_name_from_url(repo_url: str) -> str:
    s = (repo_url or "").strip().rstrip("/")
    if s.endswith(".git"):
        s = s[:-4]
    tail = re.split(r"[/:]", s)[-1] if s else ""
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "-", tail).strip("._-")
    if not cleaned or cleaned in (".", ".."):
        return "folio-notes"
    return cleaned[:64]


def _validate_branch_name(raw_branch: str) -> str:
    b = (raw_branch or "main").strip() or "main"
    if b.startswith("-") or b.startswith("/") or ".." in b or not re.match(r"^[A-Za-z0-9._/-]{1,64}$", b):
        raise ValueError("Invalid Git branch name")
    return b


def _normalize_sync_target_key(repo_root: Path | str, remote_url: str) -> str:
    raw_path = str(repo_root).strip()
    try:
        norm_path = Path(raw_path).resolve().as_posix()
    except OSError:
        norm_path = raw_path.replace("\\", "/")
    if os.name == "nt":
        norm_path = norm_path.lower()
    return f"{norm_path}::{(remote_url or '').strip()}"


def _default_git_sync_config() -> dict[str, Any]:
    return {
        "github_repo_url": "",
        "sync_local_path": "",
        "authorized_targets": [],
        "auto_pull_on_start": False,
        "auto_pull_interval_min": 0,
        "auto_push_on_save": False,
        "auto_push_debounce_sec": 10,
        "auto_push_interval_min": 0,
        "commit_message_template": "docs(folio): sync workspace ({datetime})",
    }


def _normalize_git_sync_config(raw: dict[str, Any] | None) -> dict[str, Any]:
    cfg = _default_git_sync_config()
    if not isinstance(raw, dict):
        return cfg
    if isinstance(raw.get("github_repo_url"), str):
        url_candidate = raw["github_repo_url"].strip()
        cfg["github_repo_url"] = validate_remote_url(url_candidate) if url_candidate else ""
    if isinstance(raw.get("sync_local_path"), str):
        cfg["sync_local_path"] = raw["sync_local_path"].strip()
    targets = raw.get("authorized_targets")
    if isinstance(targets, list):
        seen: list[str] = []
        for item in targets:
            s = str(item or "").strip()
            if s and "::" in s and s not in seen:
                seen.append(s)
        cfg["authorized_targets"] = seen[:32]
    cfg["auto_pull_on_start"] = bool(raw.get("auto_pull_on_start", False))
    try:
        cfg["auto_pull_interval_min"] = max(0, min(1440, int(raw.get("auto_pull_interval_min", 0))))
    except (TypeError, ValueError):
        cfg["auto_pull_interval_min"] = 0
    cfg["auto_push_on_save"] = bool(raw.get("auto_push_on_save", False))
    try:
        cfg["auto_push_debounce_sec"] = max(2, min(600, int(raw.get("auto_push_debounce_sec", 10))))
    except (TypeError, ValueError):
        cfg["auto_push_debounce_sec"] = 10
    try:
        cfg["auto_push_interval_min"] = max(0, min(1440, int(raw.get("auto_push_interval_min", 0))))
    except (TypeError, ValueError):
        cfg["auto_push_interval_min"] = 0
    tmpl = raw.get("commit_message_template")
    if isinstance(tmpl, str) and tmpl.strip():
        cfg["commit_message_template"] = tmpl.strip()[:200]
    return cfg


def load_git_sync_config() -> dict[str, Any]:
    path = _folio_config_dir() / "git_sync_config.json"
    if not path.is_file():
        cfg = _default_git_sync_config()
    else:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            cfg = _normalize_git_sync_config(data)
        except Exception:
            cfg = _default_git_sync_config()
    cfg["default_sync_base_dir"] = str(default_sync_base_dir())
    return cfg


def save_git_sync_config(cfg: dict[str, Any]) -> dict[str, Any]:
    normalized = _normalize_git_sync_config(cfg)
    cfg_dir = _folio_config_dir()
    cfg_dir.mkdir(parents=True, exist_ok=True)
    atomic_write_text(cfg_dir / "git_sync_config.json", json.dumps(normalized, indent=2, ensure_ascii=False))
    normalized["default_sync_base_dir"] = str(default_sync_base_dir())
    return normalized


def update_git_sync_config(root: Path, patch: dict[str, Any]) -> dict[str, Any]:
    current = load_git_sync_config()
    for key in (
        "github_repo_url",
        "sync_local_path",
        "authorized_targets",
        "auto_pull_on_start",
        "auto_pull_interval_min",
        "auto_push_on_save",
        "auto_push_debounce_sec",
        "auto_push_interval_min",
        "commit_message_template",
    ):
        if key in patch:
            current[key] = patch[key]

    if patch.get("authorize_current") or patch.get("revoke_current"):
        st = get_git_status(root)
        if not st.get("is_repo") or not st.get("remote_url"):
            raise ValueError("Current workspace does not have a Git remote to authorize")
        key = _normalize_sync_target_key(st["repo_root"], st["remote_url"])
        targets = list(current.get("authorized_targets", []))
        if patch.get("authorize_current") and key not in targets:
            targets.append(key)
        if patch.get("revoke_current"):
            targets = [t for t in targets if t != key]
        current["authorized_targets"] = targets

    return save_git_sync_config(current)


def _seed_readme_if_empty(target_dir: Path, title: str) -> bool:
    """Create a starter README.md only when target_dir contains no non-.git files."""
    try:
        entries = [p for p in target_dir.iterdir() if p.name != ".git"]
    except OSError:
        return False
    if entries:
        return False
    readme = target_dir / "README.md"
    atomic_write_text(readme, f"# {title}\n\nInitialized with Folio.\n")
    return True


def get_local_object_format(repo_root: Path) -> str | None:
    proc = _run_git(repo_root, ["rev-parse", "--show-object-format"], timeout=10)
    if proc.returncode != 0:
        return None
    fmt = proc.stdout.strip().lower()
    return fmt if fmt in ("sha1", "sha256") else None


def _detect_remote_repo_info(repo_url: str, cwd: Path) -> tuple[str, str | None]:
    env = _git_subprocess_env(cwd)
    env["GIT_TRACE_PACKET"] = "1"
    proc = _run_git(cwd, ["ls-remote", "--symref", repo_url, "HEAD"], timeout=20, env=env)
    branch = "main"
    obj_fmt: str | None = None
    if proc.returncode == 0:
        for line in proc.stdout.splitlines():
            t = line.strip()
            m = re.match(r"^ref:\s+refs/heads/(\S+)\s+HEAD$", t)
            if m:
                branch = m.group(1)
            elif t:
                oid = t.split()[0]
                if len(oid) == 64 and re.fullmatch(r"[0-9a-fA-F]{64}", oid):
                    obj_fmt = "sha256"
                elif len(oid) == 40 and re.fullmatch(r"[0-9a-fA-F]{40}", oid) and obj_fmt is None:
                    obj_fmt = "sha1"
        if obj_fmt is None:
            if "object-format=sha256" in proc.stderr:
                obj_fmt = "sha256"
            elif "ls-remote<" in proc.stderr:
                obj_fmt = "sha1"
    return branch, obj_fmt


def _init_repo_with_format(dir_path: Path, branch: str, object_format: str | None) -> str:
    args = ["init"]
    if object_format in ("sha1", "sha256"):
        args.extend(["--object-format", object_format])
    proc = _run_git(dir_path, [*args, "-b", branch], timeout=15)
    if proc.returncode != 0:
        proc = _run_git(dir_path, args, timeout=15)
    if proc.returncode != 0:
        raise GitCommandError(_format_git_output(proc) or "git init failed")
    return _format_git_output(proc)


def convert_repo_object_format(repo_root: Path, target_format: str) -> str:
    if target_format not in ("sha1", "sha256"):
        raise ValueError("Unsupported Git object format")
    cmd_env = _git_subprocess_env(repo_root)
    current_fmt = get_local_object_format(repo_root)
    if current_fmt == target_format:
        return ""
    git_dir = repo_root / ".git"
    if not git_dir.is_dir():
        raise GitCommandError("Only standalone .git directory repositories can be converted automatically.")

    sym = _run_git(repo_root, ["symbolic-ref", "--short", "HEAD"], timeout=10, env=cmd_env)
    branch = sym.stdout.strip() if sym.returncode == 0 and sym.stdout.strip() else "main"
    has_commits = _run_git(repo_root, ["rev-parse", "--verify", "HEAD"], timeout=10, env=cmd_env).returncode == 0
    un_proc = _run_git(repo_root, ["config", "--local", "--get", "user.name"], timeout=10, env=cmd_env)
    ue_proc = _run_git(repo_root, ["config", "--local", "--get", "user.email"], timeout=10, env=cmd_env)
    user_name = un_proc.stdout.strip() if un_proc.returncode == 0 else ""
    user_email = ue_proc.stdout.strip() if ue_proc.returncode == 0 else ""

    backup_dir = repo_root / f".git.folio-bak-{int(datetime.now().timestamp() * 1000)}"
    git_dir.rename(backup_dir)

    def rollback() -> None:
        if git_dir.exists():
            shutil.rmtree(git_dir, ignore_errors=True)
        if backup_dir.exists():
            backup_dir.rename(git_dir)

    try:
        _init_repo_with_format(repo_root, branch, target_format)
        if user_name:
            _run_git(repo_root, ["config", "user.name", user_name], timeout=10, env=cmd_env)
        if user_email:
            _run_git(repo_root, ["config", "user.email", user_email], timeout=10, env=cmd_env)

        if has_commits:
            exp = subprocess.run(
                ["git", "-c", "core.quotepath=false", "--git-dir", str(backup_dir), "fast-export", "--all", "--signed-tags=strip"],
                cwd=str(repo_root),
                capture_output=True,
                timeout=120,
                env=cmd_env,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            if exp.returncode != 0:
                raise GitCommandError(exp.stderr.decode("utf-8", "replace").strip() or "git fast-export failed")
            imp = subprocess.run(
                ["git", "-c", "core.quotepath=false", "fast-import", "--quiet"],
                cwd=str(repo_root),
                input=exp.stdout,
                capture_output=True,
                timeout=120,
                env=cmd_env,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            if imp.returncode != 0:
                raise GitCommandError(imp.stderr.decode("utf-8", "replace").strip() or "git fast-import failed")

            if _run_git(repo_root, ["rev-parse", "--verify", "HEAD"], timeout=10, env=cmd_env).returncode != 0:
                refs_proc = _run_git(repo_root, ["for-each-ref", "--format=%(refname)", "refs/heads"], timeout=10, env=cmd_env)
                first_ref = next((ln.strip() for ln in refs_proc.stdout.splitlines() if ln.strip()), "")
                if first_ref:
                    _run_git(repo_root, ["symbolic-ref", "HEAD", first_ref], timeout=10, env=cmd_env)
            _run_git(repo_root, ["reset", "--mixed", "HEAD"], timeout=30, env=cmd_env)

        if get_local_object_format(repo_root) != target_format:
            raise GitCommandError(f"Converted repository did not match expected format {target_format}")
    except Exception:
        rollback()
        raise

    shutil.rmtree(backup_dir, ignore_errors=True)
    return f"Converted local Git object format from {current_fmt or 'unknown'} to {target_format}"


def _sync_empty_local_with_remote_head(repo_root: Path, branch_hint: str) -> None:
    """If local repo has no commits yet and working tree is clean, fast-forward to remote branch."""
    head_chk = _run_git(repo_root, ["rev-parse", "--verify", "HEAD"], timeout=10)
    if head_chk.returncode == 0:
        return
    st_chk = _run_git(repo_root, ["status", "--porcelain"], timeout=10)
    if st_chk.returncode != 0 or st_chk.stdout.strip():
        return
    for candidate in (branch_hint, "main", "master"):
        ref_chk = _run_git(repo_root, ["rev-parse", "--verify", f"refs/remotes/origin/{candidate}"], timeout=10)
        if ref_chk.returncode == 0:
            _run_git(repo_root, ["checkout", "-B", candidate, "--track", f"origin/{candidate}"], timeout=15)
            return


def git_init_local_workspace(
    root: Path,
    branch: str = "main",
    remote_url: str = "",
    seed_readme: bool = False,
) -> dict[str, Any]:
    """Initialize a local Git repository in root, optionally bind origin & authorize for Folio sync."""
    if shutil.which("git") is None:
        raise GitCommandError("git executable not found in PATH")
    clean_branch = _validate_branch_name(branch)
    clean_url = validate_remote_url(remote_url) if (remote_url or "").strip() else ""

    status = get_git_status(root)
    repo_root = root.resolve()
    outputs: list[str] = []
    remote_fmt: str | None = None
    remote_branch = clean_branch
    if clean_url:
        remote_branch, remote_fmt = _detect_remote_repo_info(clean_url, repo_root)

    if not status.get("is_repo"):
        init_out = _init_repo_with_format(repo_root, clean_branch, remote_fmt)
        if init_out:
            outputs.append(init_out)
    else:
        repo_root = Path(status["repo_root"])

    if clean_url:
        git_set_remote_workspace(repo_root, clean_url, init_if_needed=False)
        fetch_proc = _run_git(repo_root, ["fetch", "--prune", "origin"], timeout=60)
        if fetch_proc.returncode != 0:
            raise GitCommandError(_format_git_output(fetch_proc) or "git fetch failed after binding remote")
        if _format_git_output(fetch_proc):
            outputs.append(_format_git_output(fetch_proc))
        _sync_empty_local_with_remote_head(repo_root, remote_branch)

    if seed_readme:
        _seed_readme_if_empty(repo_root, repo_root.name or "Folio Notes")

    st = get_git_status(repo_root)
    cfg = load_git_sync_config()
    if clean_url and st.get("is_repo") and st.get("remote_url"):
        cfg["github_repo_url"] = clean_url
        cfg["sync_local_path"] = str(repo_root)
        key = _normalize_sync_target_key(st["repo_root"], st["remote_url"])
        if key not in cfg["authorized_targets"]:
            cfg["authorized_targets"].append(key)
        cfg = save_git_sync_config(cfg)

    return {
        "ok": True,
        "action": "init",
        "summary": f"Initialized Git repository in {repo_root.name or repo_root}" + (f" ({clean_url})" if clean_url else ""),
        "output": "\n".join(outputs),
        "config": cfg,
        "status": st,
    }


def git_setup_workspace(
    target_dir_raw: str,
    repo_url_raw: str,
    switch_cb: Any = None,
    seed_readme: bool = True,
    convert_object_format: bool = False,
) -> dict[str, Any]:
    """Clone or bind a GitHub repository into target_dir (or auto-derived default folder), authorize it, and switch workspace."""
    if shutil.which("git") is None:
        raise GitCommandError("git executable not found in PATH")
    clean_url = validate_remote_url(repo_url_raw)
    raw_dir = (target_dir_raw or "").strip()
    if not raw_dir:
        repo_name = derive_repo_name_from_url(clean_url)
        target_dir = default_sync_base_dir() / repo_name
    else:
        target_dir = Path(raw_dir).expanduser()
        if not target_dir.is_absolute():
            raise ValueError("Local sync folder must be an absolute path")

    if target_dir.exists() and not target_dir.is_dir():
        raise ValueError(f"Target path is not a directory: {target_dir}")

    is_empty = (not target_dir.exists()) or (not any(target_dir.iterdir()))
    if is_empty:
        target_dir.parent.mkdir(parents=True, exist_ok=True)
        _, remote_fmt = _detect_remote_repo_info(clean_url, target_dir.parent)
        env = _git_subprocess_env(target_dir.parent)
        if remote_fmt in ("sha1", "sha256"):
            env["GIT_DEFAULT_HASH"] = remote_fmt
        clone_proc = _run_git(target_dir.parent, ["clone", clean_url, str(target_dir)], timeout=60, env=env)
        if clone_proc.returncode != 0:
            raise GitCommandError(_format_git_output(clone_proc) or "git clone failed")
        output = _format_git_output(clone_proc)
        if seed_readme:
            _seed_readme_if_empty(target_dir, derive_repo_name_from_url(clean_url))
    else:
        remote_branch, remote_fmt = _detect_remote_repo_info(clean_url, target_dir)
        st_before = get_git_status(target_dir)
        logs: list[str] = []
        if not st_before.get("is_repo"):
            _init_repo_with_format(target_dir, remote_branch, remote_fmt)
        else:
            local_fmt = get_local_object_format(target_dir)
            if local_fmt and remote_fmt and local_fmt != remote_fmt:
                if not convert_object_format:
                    raise GitHashMismatchError(
                        local_fmt,
                        remote_fmt,
                        f'Object format mismatch: local repository uses {local_fmt}, while remote "{clean_url}" uses {remote_fmt}.',
                    )
                conv_msg = convert_repo_object_format(target_dir, remote_fmt)
                if conv_msg:
                    logs.append(conv_msg)
        git_set_remote_workspace(target_dir, clean_url, init_if_needed=True)
        fetch_proc = _run_git(target_dir, ["fetch", "--prune", "origin"], timeout=60)
        if fetch_proc.returncode != 0:
            raise GitCommandError(_format_git_output(fetch_proc) or "git fetch failed after binding remote")
        _sync_empty_local_with_remote_head(target_dir, remote_branch)
        if _format_git_output(fetch_proc):
            logs.append(_format_git_output(fetch_proc))
        output = "\n".join(logs)

    resolved = target_dir.resolve()
    if switch_cb is not None:
        switch_cb(resolved)

    st = get_git_status(resolved)
    cfg = load_git_sync_config()
    cfg["github_repo_url"] = clean_url
    cfg["sync_local_path"] = str(resolved)
    if st.get("is_repo") and st.get("remote_url"):
        key = _normalize_sync_target_key(st["repo_root"], st["remote_url"])
        if key not in cfg["authorized_targets"]:
            cfg["authorized_targets"].append(key)
    saved_cfg = save_git_sync_config(cfg)

    return {
        "ok": True,
        "action": "setup",
        "root": str(resolved),
        "root_name": resolved.name or str(resolved),
        "summary": f"Connected {resolved.name or resolved} to {clean_url}",
        "output": output,
        "config": saved_cfg,
        "status": st,
    }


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
        elif isinstance(exc, GitHashMismatchError):
            self._send_json(
                HTTPStatus.CONFLICT,
                {
                    "error": str(exc),
                    "code": "OBJECT_FORMAT_MISMATCH",
                    "local_object_format": exc.local_object_format,
                    "remote_object_format": exc.remote_object_format,
                },
            )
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
            elif parsed.path == "/api/git/config":
                self._send_json(HTTPStatus.OK, load_git_sync_config())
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
            elif parsed.path == "/api/git/config":
                self._send_json(HTTPStatus.OK, update_git_sync_config(root, body))
            elif parsed.path == "/api/git/init":
                branch = str(body.get("branch", "main"))
                remote_url = str(body.get("remote_url", ""))
                seed_readme = bool(body.get("seed_readme", False))
                self._send_json(
                    HTTPStatus.OK,
                    git_init_local_workspace(root, branch=branch, remote_url=remote_url, seed_readme=seed_readme),
                )
            elif parsed.path == "/api/git/setup":
                target_dir = str(body.get("target_dir", ""))
                repo_url = str(body.get("repo_url", ""))
                should_switch = bool(body.get("switch_workspace", True))
                seed_readme = bool(body.get("seed_readme", True))
                convert_fmt = bool(body.get("convert_object_format", False))
                cb = srv.set_root if should_switch else None
                self._send_json(
                    HTTPStatus.OK,
                    git_setup_workspace(
                        target_dir,
                        repo_url,
                        switch_cb=cb,
                        seed_readme=seed_readme,
                        convert_object_format=convert_fmt,
                    ),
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
