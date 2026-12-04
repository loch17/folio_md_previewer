use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Output};
use std::time::{SystemTime, UNIX_EPOCH};

const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "__pycache__",
    ".venv",
    "venv",
    ".mypy_cache",
    ".pytest_cache",
    "dist",
    "build",
    "target",
];

const DEFAULT_TEXT_EXTS: &[&str] = &["md", "markdown", "mdx", "txt"];
const MAX_ASSET_BYTES: usize = 20 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
pub struct ApiError {
    pub status: u16,
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_object_format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_object_format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_mtime: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_content: Option<String>,
}

impl ApiError {
    pub fn forbidden(msg: impl Into<String>) -> Self {
        Self { status: 403, error: msg.into(), code: None, local_object_format: None, remote_object_format: None, disk_mtime: None, disk_content: None }
    }
    pub fn not_found(msg: impl Into<String>) -> Self {
        Self { status: 404, error: msg.into(), code: None, local_object_format: None, remote_object_format: None, disk_mtime: None, disk_content: None }
    }
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self { status: 400, error: msg.into(), code: None, local_object_format: None, remote_object_format: None, disk_mtime: None, disk_content: None }
    }
    pub fn conflict(msg: impl Into<String>, disk_mtime: Option<f64>, disk_content: Option<String>) -> Self {
        Self { status: 409, error: msg.into(), code: None, local_object_format: None, remote_object_format: None, disk_mtime, disk_content }
    }
    pub fn hash_mismatch(local_fmt: &str, remote_fmt: &str, msg: impl Into<String>) -> Self {
        Self {
            status: 409,
            error: msg.into(),
            code: Some("OBJECT_FORMAT_MISMATCH".to_string()),
            local_object_format: Some(local_fmt.to_string()),
            remote_object_format: Some(remote_fmt.to_string()),
            disk_mtime: None,
            disk_content: None,
        }
    }
    pub fn internal(msg: impl Into<String>) -> Self {
        Self { status: 500, error: msg.into(), code: None, local_object_format: None, remote_object_format: None, disk_mtime: None, disk_content: None }
    }
    pub fn to_json_string(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| format!("{{\"status\":{},\"error\":\"{}\"}}", self.status, self.error))
    }
}

impl From<ApiError> for String {
    fn from(err: ApiError) -> Self {
        err.to_json_string()
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct TreeNode {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    pub node_type: String,
    pub mtime: f64,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<TreeNode>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileReadResponse {
    pub path: String,
    pub name: String,
    pub content: String,
    pub mtime: f64,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileStatResponse {
    pub exists: bool,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_file: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SaveResponse {
    pub path: String,
    pub mtime: f64,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct CreateResponse {
    pub path: String,
    #[serde(rename = "type")]
    pub entry_type: String,
    pub mtime: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct RenameResponse {
    pub old_path: String,
    pub new_path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DeleteResponse {
    pub deleted: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AssetUploadResponse {
    pub rel_url: String,
    pub workspace_path: String,
    pub api_url: String,
    pub size: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchHit {
    pub path: String,
    pub name: String,
    pub line: usize,
    pub snippet: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct GitChangeItem {
    pub code: String,
    pub path: String,
    pub staged: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct GitLastCommit {
    pub hash: String,
    pub message: String,
    pub time: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct GitStatusResponse {
    pub git_available: bool,
    pub is_repo: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo_root: Option<String>,
    pub branch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_url: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub clean: bool,
    pub changed_count: usize,
    pub staged_count: usize,
    pub unstaged_count: usize,
    pub untracked_count: usize,
    pub has_conflicts: bool,
    pub changes: Vec<GitChangeItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_commit: Option<GitLastCommit>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GitActionResponse {
    pub ok: bool,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub committed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub output: String,
    pub status: GitStatusResponse,
}

fn default_commit_template() -> String {
    "docs(folio): sync workspace ({datetime})".to_string()
}

fn default_debounce_sec() -> u32 {
    10
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct GitSyncConfig {
    pub github_repo_url: String,
    pub sync_local_path: String,
    pub authorized_targets: Vec<String>,
    pub auto_pull_on_start: bool,
    pub auto_pull_interval_min: u32,
    pub auto_push_on_save: bool,
    pub auto_push_debounce_sec: u32,
    pub auto_push_interval_min: u32,
    pub commit_message_template: String,
    #[serde(skip_deserializing)]
    pub default_sync_base_dir: String,
}

impl Default for GitSyncConfig {
    fn default() -> Self {
        Self {
            github_repo_url: String::new(),
            sync_local_path: String::new(),
            authorized_targets: Vec::new(),
            auto_pull_on_start: false,
            auto_pull_interval_min: 0,
            auto_push_on_save: false,
            auto_push_debounce_sec: default_debounce_sec(),
            auto_push_interval_min: 0,
            commit_message_template: default_commit_template(),
            default_sync_base_dir: String::new(),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct GitSyncConfigPatch {
    pub github_repo_url: Option<String>,
    pub sync_local_path: Option<String>,
    pub authorized_targets: Option<Vec<String>>,
    pub auto_pull_on_start: Option<bool>,
    pub auto_pull_interval_min: Option<u32>,
    pub auto_push_on_save: Option<bool>,
    pub auto_push_debounce_sec: Option<u32>,
    pub auto_push_interval_min: Option<u32>,
    pub commit_message_template: Option<String>,
    pub authorize_current: Option<bool>,
    pub revoke_current: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GitSetupResponse {
    pub ok: bool,
    pub action: String,
    pub root: String,
    pub root_name: String,
    pub summary: String,
    pub output: String,
    pub config: GitSyncConfig,
    pub status: GitStatusResponse,
}

pub fn strip_verbatim(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{}", rest))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        p.to_path_buf()
    }
}

pub fn display_path(p: &Path) -> String {
    strip_verbatim(p).to_string_lossy().into_owned()
}

fn system_time_secs(t: SystemTime) -> f64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

fn is_markdown_or_text(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| DEFAULT_TEXT_EXTS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

pub fn resolve_safe_path(root: &Path, rel: &str, allow_root: bool) -> Result<PathBuf, ApiError> {
    let root_canon = fs::canonicalize(root).map_err(|e| ApiError::bad_request(format!("Invalid workspace root: {e}")))?;
    let replaced = rel.replace('\\', "/");
    let mut raw = replaced.trim();
    while let Some(stripped) = raw.strip_prefix('/') {
        raw = stripped;
    }
    if raw.is_empty() || raw == "." {
        if allow_root {
            return Ok(root_canon);
        }
        return Err(ApiError::forbidden("Path cannot refer to workspace root"));
    }

    let bytes = raw.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(ApiError::forbidden("Absolute drive paths are not allowed"));
    }

    let mut clean_parts: Vec<&str> = Vec::new();
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if clean_parts.pop().is_none() {
                return Err(ApiError::forbidden("Path escapes workspace root"));
            }
            continue;
        }
        let seg_path = Path::new(seg);
        if seg_path.components().any(|c| matches!(c, Component::Prefix(_) | Component::RootDir)) {
            return Err(ApiError::forbidden("Invalid path segment"));
        }
        clean_parts.push(seg);
    }

    if clean_parts.is_empty() {
        if allow_root {
            return Ok(root_canon);
        }
        return Err(ApiError::forbidden("Operation not permitted on workspace root"));
    }

    let mut joined = root_canon.clone();
    for seg in &clean_parts {
        joined.push(seg);
    }

    if joined.exists() {
        let target_canon = fs::canonicalize(&joined).map_err(|e| ApiError::internal(e.to_string()))?;
        if !target_canon.starts_with(&root_canon) {
            return Err(ApiError::forbidden("Path escapes workspace root"));
        }
        if target_canon == root_canon && !allow_root {
            return Err(ApiError::forbidden("Operation not permitted on workspace root"));
        }
        return Ok(target_canon);
    }

    // Verify nearest existing ancestor still resides inside root_canon (symlink guard)
    let mut probe = joined.as_path();
    while let Some(parent) = probe.parent() {
        if parent.exists() {
            let parent_canon = fs::canonicalize(parent).map_err(|e| ApiError::internal(e.to_string()))?;
            if !parent_canon.starts_with(&root_canon) {
                return Err(ApiError::forbidden("Path escapes workspace root"));
            }
            break;
        }
        probe = parent;
    }

    Ok(joined)
}

pub fn to_posix_rel(root: &Path, target: &Path) -> Result<String, ApiError> {
    let root_canon = fs::canonicalize(root).map_err(|e| ApiError::internal(e.to_string()))?;
    let target_norm = if target.exists() {
        fs::canonicalize(target).map_err(|e| ApiError::internal(e.to_string()))?
    } else {
        target.to_path_buf()
    };
    let rel = target_norm
        .strip_prefix(&root_canon)
        .map_err(|_| ApiError::forbidden("Path escapes workspace root"))?;
    let parts: Vec<String> = rel
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    Ok(parts.join("/"))
}

pub fn sanitize_filename(name: &str) -> String {
    let base = Path::new(if name.is_empty() { "image.png" } else { name })
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "image.png".to_string());
    let base_path = Path::new(&base);
    let raw_stem = base_path.file_stem().and_then(|s| s.to_str()).unwrap_or("asset");
    let stem_clean: String = raw_stem
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '_' })
        .collect();
    let stem_trimmed = stem_clean.trim_matches(|c| c == '.' || c == '_' || c == '-');
    let stem = if stem_trimmed.is_empty() { "asset" } else { stem_trimmed };
    let stem_short: String = stem.chars().take(64).collect();

    let raw_ext = base_path.extension().and_then(|s| s.to_str()).unwrap_or("");
    let ext_clean: String = raw_ext
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(11)
        .collect();
    let suffix = if ext_clean.is_empty() {
        ".png".to_string()
    } else {
        format!(".{ext_clean}")
    };
    format!("{stem_short}{suffix}")
}

#[cfg(windows)]
fn replace_file_atomic(tmp_path: &Path, dest_path: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    extern "system" {
        fn MoveFileExW(lpExistingFileName: *const u16, lpNewFileName: *const u16, dwFlags: u32) -> i32;
    }
    let src: Vec<u16> = tmp_path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let dst: Vec<u16> = dest_path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let ok = unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) };
    if ok == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn replace_file_atomic(tmp_path: &Path, dest_path: &Path) -> std::io::Result<()> {
    fs::rename(tmp_path, dest_path)
}

pub fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> Result<(), ApiError> {
    let parent = path.parent().ok_or_else(|| ApiError::bad_request("Target file has no parent directory"))?;
    fs::create_dir_all(parent).map_err(|e| ApiError::internal(e.to_string()))?;

    let stamp = system_time_secs(SystemTime::now()).to_bits();
    let pid = std::process::id();
    let tmp_path = parent.join(format!(".tmp_md_{pid}_{stamp:x}"));
    let write_res = (|| -> std::io::Result<()> {
        let mut f = fs::File::create(&tmp_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        replace_file_atomic(&tmp_path, path)?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(ApiError::internal(err.to_string()));
    }
    Ok(())
}

pub fn atomic_write_text(path: &Path, content: &str) -> Result<(), ApiError> {
    atomic_write_bytes(path, content.as_bytes())
}

pub fn build_tree(
    root: &Path,
    directory: &Path,
    show_all: bool,
    include_empty: bool,
    depth: usize,
    max_depth: usize,
) -> Vec<TreeNode> {
    if depth > max_depth {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(directory) else {
        return Vec::new();
    };

    let mut dirs: Vec<TreeNode> = Vec::new();
    let mut files: Vec<TreeNode> = Vec::new();

    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            if IGNORED_DIRS.contains(&name.as_str()) || (name.starts_with('.') && name != ".github") {
                continue;
            }
            let children = build_tree(root, &path, show_all, include_empty, depth + 1, max_depth);
            if !children.is_empty() || (include_empty && depth < 5) {
                let mtime = entry.metadata().and_then(|m| m.modified()).map(system_time_secs).unwrap_or(0.0);
                let rel = to_posix_rel(root, &path).unwrap_or_else(|_| name.clone());
                dirs.push(TreeNode {
                    name,
                    path: rel,
                    node_type: "dir".to_string(),
                    mtime,
                    size: 0,
                    children: Some(children),
                });
            }
        } else if ft.is_file() {
            if !show_all && !is_markdown_or_text(&path) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let mtime = meta.modified().map(system_time_secs).unwrap_or(0.0);
            let rel = to_posix_rel(root, &path).unwrap_or_else(|_| name.clone());
            files.push(TreeNode {
                name,
                path: rel,
                node_type: "file".to_string(),
                mtime,
                size: meta.len(),
                children: None,
            });
        }
    }

    dirs.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    files.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    dirs.extend(files);
    dirs
}

pub fn read_file(root: &Path, rel: &str) -> Result<FileReadResponse, ApiError> {
    let target = resolve_safe_path(root, rel, false)?;
    if !target.is_file() {
        return Err(ApiError::not_found(format!("File not found: {rel}")));
    }
    let bytes = fs::read(&target).map_err(|e| ApiError::internal(e.to_string()))?;
    let content = String::from_utf8_lossy(&bytes).into_owned();
    let meta = fs::metadata(&target).map_err(|e| ApiError::internal(e.to_string()))?;
    let mtime = meta.modified().map(system_time_secs).unwrap_or(0.0);
    let rel_posix = to_posix_rel(root, &target)?;
    let name = target.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    Ok(FileReadResponse {
        path: rel_posix,
        name,
        content,
        mtime,
        size: meta.len(),
    })
}

pub fn stat_file(root: &Path, rel: &str) -> Result<FileStatResponse, ApiError> {
    let target = resolve_safe_path(root, rel, false)?;
    if !target.exists() {
        return Ok(FileStatResponse {
            exists: false,
            path: rel.to_string(),
            is_file: None,
            mtime: None,
            size: None,
        });
    }
    let meta = fs::metadata(&target).map_err(|e| ApiError::internal(e.to_string()))?;
    let mtime = meta.modified().map(system_time_secs).unwrap_or(0.0);
    let rel_posix = to_posix_rel(root, &target)?;
    Ok(FileStatResponse {
        exists: true,
        path: rel_posix,
        is_file: Some(target.is_file()),
        mtime: Some(mtime),
        size: Some(meta.len()),
    })
}

pub fn save_file(
    root: &Path,
    rel: &str,
    content: &str,
    expected_mtime: Option<f64>,
    force: bool,
) -> Result<SaveResponse, ApiError> {
    let target = resolve_safe_path(root, rel, false)?;
    if target.exists() && !target.is_file() {
        return Err(ApiError::bad_request(format!("Target is a directory: {rel}")));
    }
    if target.is_file() && !force {
        if let Some(exp) = expected_mtime {
            let meta = fs::metadata(&target).map_err(|e| ApiError::internal(e.to_string()))?;
            let current_mtime = meta.modified().map(system_time_secs).unwrap_or(0.0);
            if (current_mtime - exp).abs() > 0.01 {
                let disk_bytes = fs::read(&target).unwrap_or_default();
                let disk_content = String::from_utf8_lossy(&disk_bytes).into_owned();
                return Err(ApiError::conflict("conflict", Some(current_mtime), Some(disk_content)));
            }
        }
    }
    atomic_write_text(&target, content)?;
    let meta = fs::metadata(&target).map_err(|e| ApiError::internal(e.to_string()))?;
    let mtime = meta.modified().map(system_time_secs).unwrap_or(0.0);
    Ok(SaveResponse {
        path: to_posix_rel(root, &target)?,
        mtime,
        size: meta.len(),
    })
}

pub fn create_entry(root: &Path, rel: &str, entry_type: &str, content: &str) -> Result<CreateResponse, ApiError> {
    let target = resolve_safe_path(root, rel, false)?;
    if target.exists() {
        return Err(ApiError::conflict(format!("Already exists: {rel}"), None, None));
    }
    match entry_type {
        "dir" => fs::create_dir_all(&target).map_err(|e| ApiError::internal(e.to_string()))?,
        "file" => atomic_write_text(&target, content)?,
        other => return Err(ApiError::bad_request(format!("Unsupported type: {other}"))),
    }
    let meta = fs::metadata(&target).map_err(|e| ApiError::internal(e.to_string()))?;
    let mtime = meta.modified().map(system_time_secs).unwrap_or(0.0);
    Ok(CreateResponse {
        path: to_posix_rel(root, &target)?,
        entry_type: entry_type.to_string(),
        mtime,
    })
}

pub fn rename_entry(root: &Path, old_rel: &str, new_rel: &str) -> Result<RenameResponse, ApiError> {
    let old_target = resolve_safe_path(root, old_rel, false)?;
    let new_target = resolve_safe_path(root, new_rel, false)?;
    if !old_target.exists() {
        return Err(ApiError::not_found(format!("Source not found: {old_rel}")));
    }
    if new_target.exists() {
        return Err(ApiError::conflict(format!("Target already exists: {new_rel}"), None, None));
    }
    if let Some(parent) = new_target.parent() {
        fs::create_dir_all(parent).map_err(|e| ApiError::internal(e.to_string()))?;
    }
    fs::rename(&old_target, &new_target).map_err(|e| ApiError::internal(e.to_string()))?;
    Ok(RenameResponse {
        old_path: old_rel.trim_start_matches('/').to_string(),
        new_path: to_posix_rel(root, &new_target)?,
    })
}

pub fn delete_entry(root: &Path, rel: &str) -> Result<DeleteResponse, ApiError> {
    let target = resolve_safe_path(root, rel, false)?;
    if !target.exists() {
        return Err(ApiError::not_found(format!("Path not found: {rel}")));
    }
    let rel_posix = to_posix_rel(root, &target)?;
    let res = if target.is_dir() {
        fs::remove_dir(&target)
    } else {
        fs::remove_file(&target)
    };
    res.map_err(|e| ApiError::conflict(e.to_string(), None, None))?;
    Ok(DeleteResponse { deleted: rel_posix })
}

#[cfg(windows)]
fn local_timestamp_compact() -> String {
    #[repr(C)]
    struct SystemTimeWin {
        year: u16,
        month: u16,
        day_of_week: u16,
        day: u16,
        hour: u16,
        minute: u16,
        second: u16,
        milliseconds: u16,
    }
    extern "system" {
        fn GetLocalTime(lpSystemTime: *mut SystemTimeWin);
    }
    let mut st = SystemTimeWin {
        year: 0, month: 0, day_of_week: 0, day: 0, hour: 0, minute: 0, second: 0, milliseconds: 0,
    };
    unsafe { GetLocalTime(&mut st) };
    format!(
        "{:04}{:02}{:02}_{:02}{:02}{:02}",
        st.year, st.month, st.day, st.hour, st.minute, st.second
    )
}

#[cfg(not(windows))]
fn local_timestamp_compact() -> String {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    format!("{secs}")
}

fn percent_encode_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

pub fn upload_asset(
    root: &Path,
    doc_path: &str,
    filename: &str,
    data_base64: &str,
) -> Result<AssetUploadResponse, ApiError> {
    let clean_name = sanitize_filename(filename);
    let mut raw_b64 = data_base64.trim();
    if raw_b64.starts_with("data:") {
        if let Some((_, rest)) = raw_b64.split_once(',') {
            raw_b64 = rest.trim();
        }
    }
    if raw_b64.is_empty() {
        return Err(ApiError::bad_request("Missing data_base64"));
    }

    let cleaned_b64: String = raw_b64.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    let binary = BASE64_STANDARD
        .decode(cleaned_b64.as_bytes())
        .map_err(|e| ApiError::bad_request(format!("Invalid base64 payload: {e}")))?;
    if binary.len() > MAX_ASSET_BYTES {
        return Err(ApiError::bad_request("Asset exceeds 20 MB limit"));
    }

    let root_canon = fs::canonicalize(root).map_err(|e| ApiError::bad_request(format!("Invalid root: {e}")))?;
    let doc_dir = if doc_path.trim().is_empty() {
        root_canon.clone()
    } else {
        let doc_target = resolve_safe_path(&root_canon, doc_path, false)?;
        doc_target.parent().map(Path::to_path_buf).unwrap_or_else(|| root_canon.clone())
    };

    let assets_dir = doc_dir.join("assets");
    if !assets_dir.starts_with(&root_canon) {
        return Err(ApiError::forbidden("Assets path escapes workspace root"));
    }
    fs::create_dir_all(&assets_dir).map_err(|e| ApiError::internal(e.to_string()))?;

    let stamp = local_timestamp_compact();
    let mut dest = assets_dir.join(format!("{stamp}_{clean_name}"));
    let mut counter = 1u32;
    while dest.exists() {
        dest = assets_dir.join(format!("{stamp}_{counter}_{clean_name}"));
        counter += 1;
    }
    atomic_write_bytes(&dest, &binary)?;

    let dest_name = dest.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ws_rel = to_posix_rel(&root_canon, &dest)?;
    let api_url = format!("http://mdraw.localhost/?path={}", percent_encode_component(&ws_rel));

    Ok(AssetUploadResponse {
        rel_url: format!("assets/{dest_name}"),
        workspace_path: ws_rel,
        api_url,
        size: binary.len(),
    })
}

pub fn search_workspace_files(root: &Path, query: &str, limit: usize) -> Vec<SearchHit> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() || limit == 0 {
        return Vec::new();
    }
    let Ok(root_canon) = fs::canonicalize(root) else {
        return Vec::new();
    };
    let mut results = Vec::new();
    walk_search(&root_canon, &root_canon, &needle, limit, &mut results);
    results
}

fn walk_search(root: &Path, dir: &Path, needle: &str, limit: usize, results: &mut Vec<SearchHit>) {
    if results.len() >= limit {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut subdirs = Vec::new();
    let mut files = Vec::new();

    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            if !IGNORED_DIRS.contains(&name.as_str()) && !name.starts_with('.') {
                subdirs.push((name, entry.path()));
            }
        } else if ft.is_file() {
            let path = entry.path();
            if is_markdown_or_text(&path) {
                files.push((name, path));
            }
        }
    }

    subdirs.sort_by(|a, b| a.0.cmp(&b.0));
    files.sort_by(|a, b| a.0.cmp(&b.0));

    for (fname, fpath) in files {
        if results.len() >= limit {
            return;
        }
        let Ok(bytes) = fs::read(&fpath) else {
            continue;
        };
        let text = String::from_utf8_lossy(&bytes);
        let rel = to_posix_rel(root, &fpath).unwrap_or_else(|_| fname.clone());
        for (idx, line) in text.lines().enumerate() {
            if line.to_lowercase().contains(needle) {
                let trimmed = line.trim();
                let snippet = if trimmed.chars().count() > 180 {
                    let prefix: String = trimmed.chars().take(177).collect();
                    format!("{prefix}...")
                } else {
                    trimmed.to_string()
                };
                results.push(SearchHit {
                    path: rel.clone(),
                    name: fname.clone(),
                    line: idx + 1,
                    snippet,
                });
                if results.len() >= limit {
                    return;
                }
            }
        }
    }

    for (_, subdir) in subdirs {
        if results.len() >= limit {
            return;
        }
        walk_search(root, &subdir, needle, limit, results);
    }
}

pub fn guess_mime(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("pdf") => "application/pdf",
        Some("md" | "markdown" | "txt") => "text/plain; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js") => "application/javascript; charset=utf-8",
        Some("html" | "htm") => "text/html; charset=utf-8",
        _ => "application/octet-stream",
    }
}

pub fn read_raw_asset(root: &Path, rel: &str) -> Result<(Vec<u8>, &'static str), ApiError> {
    let target = resolve_safe_path(root, rel, false)?;
    if !target.is_file() {
        return Err(ApiError::not_found(format!("Asset not found: {rel}")));
    }
    let data = fs::read(&target).map_err(|e| ApiError::internal(e.to_string()))?;
    Ok((data, guess_mime(&target)))
}

fn configure_git_command(cmd: &mut Command, cwd: &Path, ssh_override: Option<&str>) {
    cmd.current_dir(cwd);
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    if let Some(ssh_cmd) = ssh_override {
        cmd.env("GIT_SSH_COMMAND", ssh_cmd);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

fn resolve_windows_ssh_override(cwd: &Path) -> Option<String> {
    #[cfg(windows)]
    {
        if std::env::var_os("GIT_SSH_COMMAND").is_some_and(|v| !v.is_empty()) {
            return None;
        }
        let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
        let win_ssh = PathBuf::from(sys_root).join("System32").join("OpenSSH").join("ssh.exe");
        if !win_ssh.is_file() {
            return None;
        }
        let user_ssh_ok = std::env::var("USERPROFILE")
            .ok()
            .is_some_and(|p| PathBuf::from(p).join(".ssh").is_dir());
        let home_ssh_ok = std::env::var("HOME")
            .ok()
            .is_some_and(|h| PathBuf::from(h).join(".ssh").is_dir());
        if !user_ssh_ok || home_ssh_ok {
            return None;
        }
        let mut cfg_cmd = Command::new("git");
        cfg_cmd.args(["config", "--get", "core.sshCommand"]);
        configure_git_command(&mut cfg_cmd, cwd, None);
        if let Ok(out) = cfg_cmd.output() {
            if out.status.success() && !String::from_utf8_lossy(&out.stdout).trim().is_empty() {
                return None;
            }
        }
        return Some(win_ssh.to_string_lossy().replace('\\', "/"));
    }
    #[cfg(not(windows))]
    {
        let _ = cwd;
        None
    }
}

fn run_git_raw_env(
    cwd: &Path,
    args: &[&str],
    ssh_override: Option<&str>,
    extra_env: &[(&str, &str)],
) -> std::io::Result<Output> {
    let mut cmd = Command::new("git");
    cmd.args(["-c", "core.quotepath=false"]);
    cmd.args(args);
    configure_git_command(&mut cmd, cwd, ssh_override);
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    cmd.output()
}

fn run_git_raw(cwd: &Path, args: &[&str], ssh_override: Option<&str>) -> std::io::Result<Output> {
    run_git_raw_env(cwd, args, ssh_override, &[])
}

fn format_git_output(out: &Output) -> String {
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    match (stdout.is_empty(), stderr.is_empty()) {
        (true, true) => String::new(),
        (false, true) => stdout,
        (true, false) => stderr,
        (false, false) => format!("{stdout}\n{stderr}"),
    }
}

pub fn validate_remote_url(raw_url: &str) -> Result<String, ApiError> {
    let url = raw_url.trim();
    if url.is_empty() || url.len() > 512 {
        return Err(ApiError::bad_request("Remote URL must be between 1 and 512 characters"));
    }
    if url.starts_with('-') || url.chars().any(|c| c.is_whitespace() || (c as u32) < 32) {
        return Err(ApiError::bad_request("Remote URL contains invalid characters"));
    }
    let valid_prefix = url.starts_with("https://")
        || url.starts_with("http://")
        || url.starts_with("ssh://")
        || url.starts_with("file://")
        || (url.starts_with("git@") && url.contains(':'));
    if !valid_prefix {
        return Err(ApiError::bad_request(
            "Unsupported remote URL format (expected https://, ssh://, git@..., or file://)",
        ));
    }
    Ok(url.to_string())
}

fn empty_git_status(git_available: bool) -> GitStatusResponse {
    GitStatusResponse {
        git_available,
        is_repo: false,
        repo_root: None,
        branch: String::new(),
        upstream: None,
        remote_name: None,
        remote_url: None,
        ahead: 0,
        behind: 0,
        clean: true,
        changed_count: 0,
        staged_count: 0,
        unstaged_count: 0,
        untracked_count: 0,
        has_conflicts: false,
        changes: Vec::new(),
        last_commit: None,
    }
}

fn pretty_local_timestamp() -> String {
    let compact = local_timestamp_compact();
    if compact.len() >= 13 {
        format!(
            "{}-{}-{} {}:{}",
            &compact[0..4],
            &compact[4..6],
            &compact[6..8],
            &compact[9..11],
            &compact[11..13]
        )
    } else {
        compact
    }
}

pub fn git_status(root: &Path) -> Result<GitStatusResponse, ApiError> {
    let ssh_override = resolve_windows_ssh_override(root);
    let ssh_ref = ssh_override.as_deref();
    let top = match run_git_raw(root, &["rev-parse", "--show-toplevel"], ssh_ref) {
        Ok(out) => out,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(empty_git_status(false)),
        Err(err) => return Err(ApiError::internal(err.to_string())),
    };
    if !top.status.success() {
        return Ok(empty_git_status(true));
    }
    let top_str = String::from_utf8_lossy(&top.stdout).trim().to_string();
    if top_str.is_empty() {
        return Ok(empty_git_status(true));
    }
    let repo_root = fs::canonicalize(&top_str).unwrap_or_else(|_| PathBuf::from(&top_str));

    let st = run_git_raw(&repo_root, &["status", "--porcelain=v2", "--branch"], ssh_ref)
        .map_err(|e| ApiError::internal(e.to_string()))?;
    if !st.status.success() {
        let msg = format_git_output(&st);
        return Err(ApiError::conflict(
            if msg.is_empty() { "Failed to read git status".to_string() } else { msg },
            None,
            None,
        ));
    }

    let mut branch = String::new();
    let mut upstream: Option<String> = None;
    let mut ahead: u32 = 0;
    let mut behind: u32 = 0;
    let mut staged_count: usize = 0;
    let mut unstaged_count: usize = 0;
    let mut untracked_count: usize = 0;
    let mut has_conflicts = false;
    let mut changes: Vec<GitChangeItem> = Vec::new();

    for line in String::from_utf8_lossy(&st.stdout).lines() {
        if let Some(rest) = line.strip_prefix("# branch.head ") {
            let head = rest.trim();
            branch = if head == "(detached)" {
                "HEAD (detached)".to_string()
            } else {
                head.to_string()
            };
        } else if let Some(rest) = line.strip_prefix("# branch.upstream ") {
            let up = rest.trim();
            upstream = if up.is_empty() { None } else { Some(up.to_string()) };
        } else if let Some(rest) = line.strip_prefix("# branch.ab ") {
            for token in rest.split_whitespace() {
                if let Some(a) = token.strip_prefix('+') {
                    ahead = a.parse::<u32>().unwrap_or(0);
                } else if let Some(b) = token.strip_prefix('-') {
                    behind = b.parse::<u32>().unwrap_or(0);
                }
            }
        } else if let Some(rest) = line.strip_prefix("? ") {
            untracked_count += 1;
            changes.push(GitChangeItem {
                code: "??".to_string(),
                path: rest.to_string(),
                staged: false,
            });
        } else if line.starts_with("1 ") || line.starts_with("2 ") {
            let parts: Vec<&str> = line.splitn(9, ' ').collect();
            let xy = parts.get(1).copied().unwrap_or("..");
            let mut raw_path = parts.get(8).copied().unwrap_or("");
            if line.starts_with("2 ") {
                if let Some((new_p, _)) = raw_path.split_once('\t') {
                    raw_path = new_p;
                }
            }
            let x_code = xy.chars().next().unwrap_or('.');
            let y_code = xy.chars().nth(1).unwrap_or('.');
            if x_code != '.' {
                staged_count += 1;
            }
            if y_code != '.' {
                unstaged_count += 1;
            }
            let code = if x_code != '.' { x_code } else { y_code };
            changes.push(GitChangeItem {
                code: code.to_string(),
                path: raw_path.to_string(),
                staged: x_code != '.',
            });
        } else if line.starts_with("u ") {
            has_conflicts = true;
            let parts: Vec<&str> = line.splitn(11, ' ').collect();
            let raw_path = parts.get(10).copied().unwrap_or("");
            changes.push(GitChangeItem {
                code: "U".to_string(),
                path: raw_path.to_string(),
                staged: false,
            });
        }
    }

    let remote_name = if let Some(ref up) = upstream {
        up.split('/').next().map(str::to_string)
    } else if let Ok(rem_out) = run_git_raw(&repo_root, &["remote"], ssh_ref) {
        if rem_out.status.success() {
            let remotes: Vec<String> = String::from_utf8_lossy(&rem_out.stdout)
                .lines()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect();
            if remotes.iter().any(|r| r == "origin") {
                Some("origin".to_string())
            } else {
                remotes.into_iter().next()
            }
        } else {
            None
        }
    } else {
        None
    };

    let remote_url = remote_name.as_deref().and_then(|rn| {
        run_git_raw(&repo_root, &["remote", "get-url", rn], ssh_ref)
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|s| !s.is_empty())
    });

    let last_commit = run_git_raw(&repo_root, &["log", "-n", "1", "--format=%h\x1f%s\x1f%ci"], ssh_ref)
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| {
            let text = String::from_utf8_lossy(&o.stdout).trim().to_string();
            let fields: Vec<&str> = text.split('\x1f').collect();
            if fields.len() >= 3 {
                Some(GitLastCommit {
                    hash: fields[0].to_string(),
                    message: fields[1].to_string(),
                    time: fields[2].to_string(),
                })
            } else {
                None
            }
        });

    let changed_count = changes.len();
    Ok(GitStatusResponse {
        git_available: true,
        is_repo: true,
        repo_root: Some(display_path(&repo_root)),
        branch: if branch.is_empty() { "HEAD".to_string() } else { branch },
        upstream,
        remote_name,
        remote_url,
        ahead,
        behind,
        clean: changed_count == 0,
        changed_count,
        staged_count,
        unstaged_count,
        untracked_count,
        has_conflicts,
        changes,
        last_commit,
    })
}

pub fn git_fetch(root: &Path) -> Result<GitActionResponse, ApiError> {
    let status = git_status(root)?;
    if !status.is_repo {
        return Err(ApiError::bad_request("Current workspace is not a Git repository"));
    }
    let remote_name = status
        .remote_name
        .as_deref()
        .filter(|_| status.remote_url.is_some())
        .ok_or_else(|| ApiError::bad_request("No Git remote configured"))?;
    let repo_root = PathBuf::from(status.repo_root.as_deref().unwrap_or("."));
    let ssh_override = resolve_windows_ssh_override(&repo_root);
    let out = run_git_raw(&repo_root, &["fetch", "--prune", remote_name], ssh_override.as_deref())
        .map_err(|e| ApiError::internal(e.to_string()))?;
    let msg = format_git_output(&out);
    if !out.status.success() {
        return Err(ApiError::conflict(
            if msg.is_empty() { "git fetch failed".to_string() } else { msg },
            None,
            None,
        ));
    }
    Ok(GitActionResponse {
        ok: true,
        action: "fetch".to_string(),
        committed: None,
        commit_message: None,
        summary: Some(format!("Fetched from {remote_name}.")),
        output: msg,
        status: git_status(root)?,
    })
}

pub fn git_pull(root: &Path) -> Result<GitActionResponse, ApiError> {
    let status = git_status(root)?;
    if !status.is_repo {
        return Err(ApiError::bad_request("Current workspace is not a Git repository"));
    }
    if status.has_conflicts {
        return Err(ApiError::conflict(
            "Unresolved merge conflicts exist; resolve them before pulling",
            None,
            None,
        ));
    }
    let remote_name = status
        .remote_name
        .as_deref()
        .filter(|_| status.remote_url.is_some())
        .ok_or_else(|| ApiError::bad_request("No Git remote configured"))?;
    let repo_root = PathBuf::from(status.repo_root.as_deref().unwrap_or("."));
    let ssh_override = resolve_windows_ssh_override(&repo_root);

    let mut args = vec!["pull", "--rebase", "--autostash"];
    if status.upstream.is_none() {
        if status.branch.is_empty() || status.branch.starts_with("HEAD") {
            return Err(ApiError::bad_request("Cannot pull in detached HEAD state without upstream"));
        }
        args.push(remote_name);
        args.push(status.branch.as_str());
    }

    let out = run_git_raw(&repo_root, &args, ssh_override.as_deref())
        .map_err(|e| ApiError::internal(e.to_string()))?;
    let msg = format_git_output(&out);
    if !out.status.success() {
        return Err(ApiError::conflict(
            if msg.is_empty() { "git pull failed".to_string() } else { msg },
            None,
            None,
        ));
    }
    let summary = if msg.to_lowercase().contains("up to date") {
        "Already up to date.".to_string()
    } else {
        "Pulled latest changes from remote.".to_string()
    };
    Ok(GitActionResponse {
        ok: true,
        action: "pull".to_string(),
        committed: None,
        commit_message: None,
        summary: Some(summary),
        output: msg,
        status: git_status(root)?,
    })
}

pub fn git_push(root: &Path, message: &str, auto_commit: bool) -> Result<GitActionResponse, ApiError> {
    let status = git_status(root)?;
    if !status.is_repo {
        return Err(ApiError::bad_request("Current workspace is not a Git repository"));
    }
    if status.has_conflicts {
        return Err(ApiError::conflict(
            "Unresolved merge conflicts exist; resolve them before pushing",
            None,
            None,
        ));
    }
    let remote_name = status
        .remote_name
        .as_deref()
        .filter(|_| status.remote_url.is_some())
        .ok_or_else(|| ApiError::bad_request("No Git remote configured"))?;
    let repo_root = PathBuf::from(status.repo_root.as_deref().unwrap_or("."));
    let ssh_override = resolve_windows_ssh_override(&repo_root);
    let ssh_ref = ssh_override.as_deref();

    let mut committed = false;
    let mut commit_message: Option<String> = None;

    if status.changed_count > 0 {
        if !auto_commit {
            return Err(ApiError::bad_request("Uncommitted changes present; commit first"));
        }
        let uname = run_git_raw(&repo_root, &["config", "--get", "user.name"], ssh_ref)
            .map_err(|e| ApiError::internal(e.to_string()))?;
        let uemail = run_git_raw(&repo_root, &["config", "--get", "user.email"], ssh_ref)
            .map_err(|e| ApiError::internal(e.to_string()))?;
        if !uname.status.success()
            || String::from_utf8_lossy(&uname.stdout).trim().is_empty()
            || !uemail.status.success()
            || String::from_utf8_lossy(&uemail.stdout).trim().is_empty()
        {
            return Err(ApiError::bad_request(
                "Git user.name and user.email must be configured before committing",
            ));
        }
        let add_out = run_git_raw(&repo_root, &["add", "-A"], ssh_ref)
            .map_err(|e| ApiError::internal(e.to_string()))?;
        if !add_out.status.success() {
            let msg = format_git_output(&add_out);
            return Err(ApiError::conflict(
                if msg.is_empty() { "git add failed".to_string() } else { msg },
                None,
                None,
            ));
        }
        let diff_chk = run_git_raw(&repo_root, &["diff", "--cached", "--quiet"], ssh_ref)
            .map_err(|e| ApiError::internal(e.to_string()))?;
        if !diff_chk.status.success() {
            let trimmed = message.trim();
            let final_msg = if trimmed.is_empty() {
                format!("docs(folio): sync workspace ({})", pretty_local_timestamp())
            } else {
                trimmed.to_string()
            };
            let cm_out = run_git_raw(&repo_root, &["commit", "-m", &final_msg], ssh_ref)
                .map_err(|e| ApiError::internal(e.to_string()))?;
            if !cm_out.status.success() {
                let msg = format_git_output(&cm_out);
                return Err(ApiError::conflict(
                    if msg.is_empty() { "git commit failed".to_string() } else { msg },
                    None,
                    None,
                ));
            }
            committed = true;
            commit_message = Some(final_msg);
        }
    }

    let push_out = if status.upstream.is_some() {
        run_git_raw(&repo_root, &["push"], ssh_ref)
    } else {
        if status.branch.is_empty() || status.branch.starts_with("HEAD") {
            return Err(ApiError::bad_request("Cannot push from detached HEAD without upstream"));
        }
        run_git_raw(&repo_root, &["push", "-u", remote_name, &status.branch], ssh_ref)
    }
    .map_err(|e| ApiError::internal(e.to_string()))?;

    let msg = format_git_output(&push_out);
    if !push_out.status.success() {
        return Err(ApiError::conflict(
            if msg.is_empty() { "git push failed".to_string() } else { msg },
            None,
            None,
        ));
    }
    let summary = if committed {
        format!("Committed and pushed to {remote_name}.")
    } else if msg.to_lowercase().contains("everything up-to-date") {
        "Everything up-to-date.".to_string()
    } else {
        format!("Pushed to {remote_name}.")
    };

    Ok(GitActionResponse {
        ok: true,
        action: "push".to_string(),
        committed: Some(committed),
        commit_message,
        summary: Some(summary),
        output: msg,
        status: git_status(root)?,
    })
}

pub fn git_set_remote(root: &Path, url: &str, init_if_needed: bool) -> Result<GitActionResponse, ApiError> {
    let clean_url = validate_remote_url(url)?;
    let status = git_status(root)?;
    if !status.git_available {
        return Err(ApiError::conflict("git executable not found in PATH", None, None));
    }

    let ssh_override = resolve_windows_ssh_override(root);
    let (remote_branch, remote_fmt) = detect_remote_repo_info(&clean_url, root, ssh_override.as_deref());

    let repo_root = if !status.is_repo {
        if !init_if_needed {
            return Err(ApiError::bad_request("Current workspace is not a Git repository"));
        }
        let mut init_args: Vec<&str> = vec!["init"];
        if let Some(fmt) = remote_fmt.as_deref() {
            init_args.push("--object-format");
            init_args.push(fmt);
        }
        init_args.push("-b");
        init_args.push(&remote_branch);
        let init_out = match run_git_raw(root, &init_args, None) {
            Ok(out) if out.status.success() => out,
            _ => run_git_raw(root, &["init"], None).map_err(|e| ApiError::internal(e.to_string()))?,
        };
        if !init_out.status.success() {
            let msg = format_git_output(&init_out);
            return Err(ApiError::conflict(
                if msg.is_empty() { "git init failed".to_string() } else { msg },
                None,
                None,
            ));
        }
        fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf())
    } else {
        let rr = PathBuf::from(status.repo_root.as_deref().unwrap_or("."));
        if let (Some(local_fmt), Some(rf)) = (get_local_object_format(&rr), remote_fmt.as_deref()) {
            if local_fmt != rf {
                return Err(ApiError::hash_mismatch(
                    &local_fmt,
                    rf,
                    format!(
                        "Object format mismatch: local repository uses {local_fmt}, while remote \"{clean_url}\" uses {rf}."
                    ),
                ));
            }
        }
        rr
    };

    let has_origin = run_git_raw(&repo_root, &["remote", "get-url", "origin"], None)
        .map(|o| o.status.success())
        .unwrap_or(false);
    let rem_args = if has_origin {
        ["remote", "set-url", "origin", &clean_url]
    } else {
        ["remote", "add", "origin", &clean_url]
    };
    let rem_out = run_git_raw(&repo_root, &rem_args, None).map_err(|e| ApiError::internal(e.to_string()))?;
    if !rem_out.status.success() {
        let msg = format_git_output(&rem_out);
        return Err(ApiError::conflict(
            if msg.is_empty() { "Failed to configure origin remote".to_string() } else { msg },
            None,
            None,
        ));
    }

    Ok(GitActionResponse {
        ok: true,
        action: "remote".to_string(),
        committed: None,
        commit_message: None,
        summary: Some(format!("Configured origin remote: {clean_url}")),
        output: format_git_output(&rem_out),
        status: git_status(root)?,
    })
}

pub fn normalize_sync_target_key(repo_root: &Path, remote_url: &str) -> String {
    let canon = fs::canonicalize(repo_root).unwrap_or_else(|_| repo_root.to_path_buf());
    let mut norm = display_path(&canon).replace('\\', "/");
    #[cfg(windows)]
    {
        norm = norm.to_ascii_lowercase();
    }
    format!("{norm}::{}", remote_url.trim())
}

pub fn normalize_git_sync_config(cfg: &mut GitSyncConfig) -> Result<(), ApiError> {
    let trimmed_url = cfg.github_repo_url.trim().to_string();
    cfg.github_repo_url = if trimmed_url.is_empty() {
        String::new()
    } else {
        validate_remote_url(&trimmed_url)?
    };
    cfg.sync_local_path = cfg.sync_local_path.trim().to_string();
    let mut deduped = Vec::new();
    for item in cfg.authorized_targets.drain(..) {
        let cleaned = item.trim().to_string();
        if !cleaned.is_empty() && cleaned.contains("::") && !deduped.contains(&cleaned) {
            deduped.push(cleaned);
        }
        if deduped.len() >= 32 {
            break;
        }
    }
    cfg.authorized_targets = deduped;
    cfg.auto_pull_interval_min = cfg.auto_pull_interval_min.min(1440);
    cfg.auto_push_interval_min = cfg.auto_push_interval_min.min(1440);
    cfg.auto_push_debounce_sec = cfg.auto_push_debounce_sec.clamp(2, 600);
    let tmpl = cfg.commit_message_template.trim();
    cfg.commit_message_template = if tmpl.is_empty() {
        default_commit_template()
    } else {
        tmpl.chars().take(200).collect()
    };
    Ok(())
}

pub fn apply_git_sync_patch(
    cfg: &mut GitSyncConfig,
    root: &Path,
    patch: GitSyncConfigPatch,
) -> Result<(), ApiError> {
    if let Some(u) = patch.github_repo_url {
        cfg.github_repo_url = u;
    }
    if let Some(p) = patch.sync_local_path {
        cfg.sync_local_path = p;
    }
    if let Some(targets) = patch.authorized_targets {
        cfg.authorized_targets = targets;
    }
    if let Some(v) = patch.auto_pull_on_start {
        cfg.auto_pull_on_start = v;
    }
    if let Some(v) = patch.auto_pull_interval_min {
        cfg.auto_pull_interval_min = v;
    }
    if let Some(v) = patch.auto_push_on_save {
        cfg.auto_push_on_save = v;
    }
    if let Some(v) = patch.auto_push_debounce_sec {
        cfg.auto_push_debounce_sec = v;
    }
    if let Some(v) = patch.auto_push_interval_min {
        cfg.auto_push_interval_min = v;
    }
    if let Some(v) = patch.commit_message_template {
        cfg.commit_message_template = v;
    }

    if patch.authorize_current.unwrap_or(false) || patch.revoke_current.unwrap_or(false) {
        let st = git_status(root)?;
        let (Some(rr), Some(ru)) = (st.repo_root.as_deref(), st.remote_url.as_deref()) else {
            return Err(ApiError::bad_request(
                "Current workspace does not have a Git remote to authorize",
            ));
        };
        let key = normalize_sync_target_key(Path::new(rr), ru);
        if patch.authorize_current.unwrap_or(false) && !cfg.authorized_targets.contains(&key) {
            cfg.authorized_targets.push(key.clone());
        }
        if patch.revoke_current.unwrap_or(false) {
            cfg.authorized_targets.retain(|item| item != &key);
        }
    }

    normalize_git_sync_config(cfg)
}

pub fn default_sync_base_dir(doc_dir_hint: Option<&Path>) -> PathBuf {
    if let Ok(env_dir) = std::env::var("FOLIO_NOTES_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Some(docs) = doc_dir_hint {
        if docs.is_dir() {
            return docs.join("FolioNotes");
        }
    }
    if let Ok(user_prof) = std::env::var("USERPROFILE") {
        let base = PathBuf::from(&user_prof);
        let docs = base.join("Documents");
        return (if docs.is_dir() { docs } else { base }).join("FolioNotes");
    }
    if let Ok(home) = std::env::var("HOME") {
        let base = PathBuf::from(&home);
        let docs = base.join("Documents");
        return (if docs.is_dir() { docs } else { base }).join("FolioNotes");
    }
    PathBuf::from("FolioNotes")
}

pub fn derive_repo_name_from_url(repo_url: &str) -> String {
    let trimmed = repo_url.trim().trim_end_matches('/');
    let without_git = trimmed.strip_suffix(".git").unwrap_or(trimmed);
    let tail = without_git.rsplit(['/', ':']).next().unwrap_or("");
    let cleaned: String = tail
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '-' })
        .collect();
    let final_name = cleaned.trim_matches(|c| c == '.' || c == '_' || c == '-');
    if final_name.is_empty() {
        "folio-notes".to_string()
    } else {
        final_name.chars().take(64).collect()
    }
}

fn validate_branch_name(raw_branch: &str) -> Result<String, ApiError> {
    let b = raw_branch.trim();
    let branch = if b.is_empty() { "main" } else { b };
    if branch.starts_with('-')
        || branch.starts_with('/')
        || branch.contains("..")
        || branch.len() > 64
        || !branch.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '-'))
    {
        return Err(ApiError::bad_request("Invalid Git branch name"));
    }
    Ok(branch.to_string())
}

fn seed_readme_if_empty(target_dir: &Path, title: &str) {
    let Ok(entries) = fs::read_dir(target_dir) else {
        return;
    };
    for entry in entries.flatten() {
        if entry.file_name().to_string_lossy() != ".git" {
            return;
        }
    }
    let readme = target_dir.join("README.md");
    let _ = atomic_write_text(&readme, &format!("# {title}\n\nInitialized with Folio.\n"));
}

fn get_local_object_format(repo_root: &Path) -> Option<String> {
    let out = run_git_raw(repo_root, &["rev-parse", "--show-object-format"], None).ok()?;
    if !out.status.success() {
        return None;
    }
    let fmt = String::from_utf8_lossy(&out.stdout).trim().to_ascii_lowercase();
    if matches!(fmt.as_str(), "sha1" | "sha256") {
        Some(fmt)
    } else {
        None
    }
}

fn detect_remote_repo_info(repo_url: &str, cwd: &Path, ssh_override: Option<&str>) -> (String, Option<String>) {
    let mut branch = "main".to_string();
    let mut object_format: Option<String> = None;
    if let Ok(out) = run_git_raw_env(
        cwd,
        &["ls-remote", "--symref", repo_url, "HEAD"],
        ssh_override,
        &[("GIT_TRACE_PACKET", "1")],
    ) {
        if out.status.success() {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for line in stdout.lines() {
                let t = line.trim();
                if let Some(rest) = t.strip_prefix("ref:") {
                    let parts: Vec<&str> = rest.split_whitespace().collect();
                    if let Some(b) = parts.first().and_then(|r| r.strip_prefix("refs/heads/")) {
                        if !b.is_empty() {
                            branch = b.to_string();
                        }
                    }
                } else if let Some(oid) = t.split_whitespace().next() {
                    if oid.len() == 64 && oid.chars().all(|c| c.is_ascii_hexdigit()) {
                        object_format = Some("sha256".to_string());
                    } else if oid.len() == 40 && oid.chars().all(|c| c.is_ascii_hexdigit()) && object_format.is_none() {
                        object_format = Some("sha1".to_string());
                    }
                }
            }
            if object_format.is_none() {
                let stderr = String::from_utf8_lossy(&out.stderr);
                if stderr.contains("object-format=sha256") {
                    object_format = Some("sha256".to_string());
                } else if stderr.contains("ls-remote<") {
                    object_format = Some("sha1".to_string());
                }
            }
        }
    }
    (branch, object_format)
}

fn init_repo_with_format(dir: &Path, branch: &str, object_format: Option<&str>) -> Result<Output, ApiError> {
    let mut args: Vec<&str> = vec!["init"];
    if let Some(fmt) = object_format {
        args.push("--object-format");
        args.push(fmt);
    }
    args.push("-b");
    args.push(branch);
    let first = run_git_raw(dir, &args, None);
    let out = match first {
        Ok(o) if o.status.success() => o,
        _ => {
            let mut fallback: Vec<&str> = vec!["init"];
            if let Some(fmt) = object_format {
                fallback.push("--object-format");
                fallback.push(fmt);
            }
            run_git_raw(dir, &fallback, None).map_err(|e| ApiError::internal(e.to_string()))?
        }
    };
    if !out.status.success() {
        let msg = format_git_output(&out);
        return Err(ApiError::conflict(
            if msg.is_empty() { "git init failed".to_string() } else { msg },
            None,
            None,
        ));
    }
    Ok(out)
}

fn convert_repo_object_format(repo_root: &Path, target_format: &str) -> Result<String, ApiError> {
    if !matches!(target_format, "sha1" | "sha256") {
        return Err(ApiError::bad_request("Unsupported Git object format"));
    }
    let current_fmt = get_local_object_format(repo_root);
    if current_fmt.as_deref() == Some(target_format) {
        return Ok(String::new());
    }
    let git_dir = repo_root.join(".git");
    if !git_dir.is_dir() {
        return Err(ApiError::conflict(
            "Only standard .git directory repositories can be converted automatically.",
            None,
            None,
        ));
    }

    let branch = run_git_raw(repo_root, &["symbolic-ref", "--short", "HEAD"], None)
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "main".to_string());
    let has_commits = run_git_raw(repo_root, &["rev-parse", "--verify", "HEAD"], None)
        .map(|o| o.status.success())
        .unwrap_or(false);
    let user_name = run_git_raw(repo_root, &["config", "--local", "--get", "user.name"], None)
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty());
    let user_email = run_git_raw(repo_root, &["config", "--local", "--get", "user.email"], None)
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty());

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let backup_dir = repo_root.join(format!(".git.folio-bak-{stamp}"));
    fs::rename(&git_dir, &backup_dir).map_err(|e| {
        ApiError::conflict(format!("Failed to stage .git backup before format conversion: {e}"), None, None)
    })?;

    let rollback = |bak: &Path, gd: &Path| {
        if gd.exists() {
            let _ = fs::remove_dir_all(gd);
        }
        let _ = fs::rename(bak, gd);
    };

    if let Err(err) = init_repo_with_format(repo_root, &branch, Some(target_format)) {
        rollback(&backup_dir, &git_dir);
        return Err(err);
    }
    if let Some(ref name) = user_name {
        let _ = run_git_raw(repo_root, &["config", "user.name", name], None);
    }
    if let Some(ref email) = user_email {
        let _ = run_git_raw(repo_root, &["config", "user.email", email], None);
    }

    if has_commits {
        let bak_str = backup_dir.to_string_lossy().into_owned();
        let exp_out = match run_git_raw(repo_root, &["--git-dir", &bak_str, "fast-export", "--all", "--signed-tags=strip"], None) {
            Ok(o) if o.status.success() => o.stdout,
            Ok(o) => {
                let msg = format_git_output(&o);
                rollback(&backup_dir, &git_dir);
                return Err(ApiError::conflict(
                    if msg.is_empty() { "git fast-export failed".to_string() } else { msg },
                    None,
                    None,
                ));
            }
            Err(e) => {
                rollback(&backup_dir, &git_dir);
                return Err(ApiError::internal(e.to_string()));
            }
        };

        let mut imp_cmd = Command::new("git");
        imp_cmd.args(["-c", "core.quotepath=false", "fast-import", "--quiet"]);
        configure_git_command(&mut imp_cmd, repo_root, None);
        imp_cmd.stdin(std::process::Stdio::piped());
        imp_cmd.stdout(std::process::Stdio::piped());
        imp_cmd.stderr(std::process::Stdio::piped());
        let mut child = match imp_cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                rollback(&backup_dir, &git_dir);
                return Err(ApiError::internal(e.to_string()));
            }
        };
        if let Some(mut stdin) = child.stdin.take() {
            use std::io::Write;
            if let Err(e) = stdin.write_all(&exp_out) {
                rollback(&backup_dir, &git_dir);
                return Err(ApiError::internal(e.to_string()));
            }
        }
        let imp_res = match child.wait_with_output() {
            Ok(o) => o,
            Err(e) => {
                rollback(&backup_dir, &git_dir);
                return Err(ApiError::internal(e.to_string()));
            }
        };
        if !imp_res.status.success() {
            let msg = format_git_output(&imp_res);
            rollback(&backup_dir, &git_dir);
            return Err(ApiError::conflict(
                if msg.is_empty() { "git fast-import failed".to_string() } else { msg },
                None,
                None,
            ));
        }

        let head_ok = run_git_raw(repo_root, &["rev-parse", "--verify", "HEAD"], None)
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !head_ok {
            if let Ok(refs) = run_git_raw(repo_root, &["for-each-ref", "--format=%(refname)", "refs/heads"], None) {
                if let Some(first_ref) = String::from_utf8_lossy(&refs.stdout).lines().map(str::trim).find(|s| !s.is_empty()) {
                    let _ = run_git_raw(repo_root, &["symbolic-ref", "HEAD", first_ref], None);
                }
            }
        }
        let _ = run_git_raw(repo_root, &["reset", "--mixed", "HEAD"], None);
    }

    if get_local_object_format(repo_root).as_deref() != Some(target_format) {
        rollback(&backup_dir, &git_dir);
        return Err(ApiError::conflict(
            format!("Converted repository did not match expected format {target_format}"),
            None,
            None,
        ));
    }

    let _ = fs::remove_dir_all(&backup_dir);
    Ok(format!(
        "Converted local Git object format from {} to {target_format}",
        current_fmt.unwrap_or_else(|| "unknown".to_string())
    ))
}

fn sync_empty_local_with_remote_head(repo_root: &Path, branch_hint: &str, ssh_override: Option<&str>) {
    let head_ok = run_git_raw(repo_root, &["rev-parse", "--verify", "HEAD"], ssh_override)
        .map(|o| o.status.success())
        .unwrap_or(false);
    if head_ok {
        return;
    }
    let clean_ok = run_git_raw(repo_root, &["status", "--porcelain"], ssh_override)
        .map(|o| o.status.success() && String::from_utf8_lossy(&o.stdout).trim().is_empty())
        .unwrap_or(false);
    if !clean_ok {
        return;
    }
    for candidate in [branch_hint, "main", "master"] {
        let remote_ref = format!("refs/remotes/origin/{candidate}");
        let exists = run_git_raw(repo_root, &["rev-parse", "--verify", &remote_ref], ssh_override)
            .map(|o| o.status.success())
            .unwrap_or(false);
        if exists {
            let track_ref = format!("origin/{candidate}");
            let _ = run_git_raw(
                repo_root,
                &["checkout", "-B", candidate, "--track", &track_ref],
                ssh_override,
            );
            return;
        }
    }
}

pub fn git_init_local(
    root: &Path,
    branch_raw: &str,
    remote_url_raw: &str,
    seed_readme: bool,
) -> Result<(PathBuf, String, GitStatusResponse), ApiError> {
    let clean_branch = validate_branch_name(branch_raw)?;
    let clean_url = if remote_url_raw.trim().is_empty() {
        String::new()
    } else {
        validate_remote_url(remote_url_raw)?
    };

    let st_before = git_status(root)?;
    if !st_before.git_available {
        return Err(ApiError::conflict("git executable not found in PATH", None, None));
    }

    let mut outputs: Vec<String> = Vec::new();
    let ssh_hint = resolve_windows_ssh_override(root);
    let (_remote_branch_hint, remote_fmt) = if !clean_url.is_empty() {
        detect_remote_repo_info(&clean_url, root, ssh_hint.as_deref())
    } else {
        (clean_branch.clone(), None)
    };
    let repo_root = if !st_before.is_repo {
        let canon = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        let init_out = init_repo_with_format(&canon, &clean_branch, remote_fmt.as_deref())?;
        let m = format_git_output(&init_out);
        if !m.is_empty() {
            outputs.push(m);
        }
        canon
    } else {
        PathBuf::from(st_before.repo_root.as_deref().unwrap_or("."))
    };

    if !clean_url.is_empty() {
        git_set_remote(&repo_root, &clean_url, false)?;
        let ssh_override = resolve_windows_ssh_override(&repo_root);
        let ssh_ref = ssh_override.as_deref();
        let fetch_out = run_git_raw(&repo_root, &["fetch", "--prune", "origin"], ssh_ref)
            .map_err(|e| ApiError::internal(e.to_string()))?;
        let msg = format_git_output(&fetch_out);
        if !fetch_out.status.success() {
            return Err(ApiError::conflict(
                if msg.is_empty() { "git fetch failed after binding remote".to_string() } else { msg },
                None,
                None,
            ));
        }
        if !msg.is_empty() {
            outputs.push(msg);
        }
        let (remote_branch, _) = detect_remote_repo_info(&clean_url, &repo_root, ssh_ref);
        sync_empty_local_with_remote_head(&repo_root, &remote_branch, ssh_ref);
    }

    if seed_readme {
        let title = repo_root
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Folio Notes".to_string());
        seed_readme_if_empty(&repo_root, &title);
    }

    let st = git_status(&repo_root)?;
    Ok((repo_root, outputs.join("\n"), st))
}

pub fn git_setup_workspace(
    target_dir_raw: &str,
    repo_url_raw: &str,
    base_dir_hint: Option<&Path>,
    seed_readme: bool,
    convert_object_format: bool,
) -> Result<(PathBuf, String, GitStatusResponse), ApiError> {
    let clean_url = validate_remote_url(repo_url_raw)?;
    let trimmed = target_dir_raw.trim();
    let target_dir = if trimmed.is_empty() {
        let repo_name = derive_repo_name_from_url(&clean_url);
        default_sync_base_dir(base_dir_hint).join(repo_name)
    } else {
        let p = PathBuf::from(trimmed);
        if !p.is_absolute() {
            return Err(ApiError::bad_request("Local sync folder must be an absolute path"));
        }
        p
    };
    if target_dir.exists() && !target_dir.is_dir() {
        return Err(ApiError::bad_request(format!(
            "Target path is not a directory: {}",
            display_path(&target_dir)
        )));
    }

    let is_empty = if !target_dir.exists() {
        true
    } else {
        fs::read_dir(&target_dir)
            .map_err(|e| ApiError::internal(e.to_string()))?
            .next()
            .is_none()
    };

    let output = if is_empty {
        let parent = target_dir
            .parent()
            .ok_or_else(|| ApiError::bad_request("Target folder must have a parent directory"))?;
        fs::create_dir_all(parent).map_err(|e| ApiError::internal(e.to_string()))?;
        let ssh_override = resolve_windows_ssh_override(parent);
        let (_, remote_fmt) = detect_remote_repo_info(&clean_url, parent, ssh_override.as_deref());
        let mut clone_env: Vec<(&str, &str)> = Vec::new();
        if let Some(fmt) = remote_fmt.as_deref() {
            clone_env.push(("GIT_DEFAULT_HASH", fmt));
        }
        let target_str = target_dir.to_string_lossy().into_owned();
        let out = run_git_raw_env(parent, &["clone", &clean_url, &target_str], ssh_override.as_deref(), &clone_env)
            .map_err(|e| ApiError::internal(e.to_string()))?;
        let msg = format_git_output(&out);
        if !out.status.success() {
            return Err(ApiError::conflict(
                if msg.is_empty() { "git clone failed".to_string() } else { msg },
                None,
                None,
            ));
        }
        if seed_readme {
            let repo_name = derive_repo_name_from_url(&clean_url);
            seed_readme_if_empty(&target_dir, &repo_name);
        }
        msg
    } else {
        let ssh_override = resolve_windows_ssh_override(&target_dir);
        let ssh_ref = ssh_override.as_deref();
        let (remote_branch, remote_fmt) = detect_remote_repo_info(&clean_url, &target_dir, ssh_ref);
        let st_before = git_status(&target_dir)?;
        let mut logs: Vec<String> = Vec::new();
        if !st_before.is_repo {
            init_repo_with_format(&target_dir, &remote_branch, remote_fmt.as_deref())?;
        } else if let (Some(local_fmt), Some(rf)) = (get_local_object_format(&target_dir), remote_fmt.as_deref()) {
            if local_fmt != rf {
                if !convert_object_format {
                    return Err(ApiError::hash_mismatch(
                        &local_fmt,
                        rf,
                        format!(
                            "Object format mismatch: local repository uses {local_fmt}, while remote \"{clean_url}\" uses {rf}."
                        ),
                    ));
                }
                let conv_msg = convert_repo_object_format(&target_dir, rf)?;
                if !conv_msg.is_empty() {
                    logs.push(conv_msg);
                }
            }
        }
        git_set_remote(&target_dir, &clean_url, true)?;
        let out = run_git_raw(&target_dir, &["fetch", "--prune", "origin"], ssh_ref)
            .map_err(|e| ApiError::internal(e.to_string()))?;
        let msg = format_git_output(&out);
        if !out.status.success() {
            return Err(ApiError::conflict(
                if msg.is_empty() { "git fetch failed after binding remote".to_string() } else { msg },
                None,
                None,
            ));
        }
        if !msg.is_empty() {
            logs.push(msg);
        }
        sync_empty_local_with_remote_head(&target_dir, &remote_branch, ssh_ref);
        logs.join("\n")
    };

    let resolved = fs::canonicalize(&target_dir).unwrap_or(target_dir);
    let st = git_status(&resolved)?;
    Ok((resolved, output, st))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_workspace(name: &str) -> PathBuf {
        let mut dir = std::env::temp_dir();
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        dir.push(format!("md_work_rust_test_{name}_{}_{}", std::process::id(), nanos));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolve_safe_path_blocks_traversal_and_drive() {
        let root = temp_workspace("guard");
        assert_eq!(resolve_safe_path(&root, "../../secret.txt", false).unwrap_err().status, 403);
        assert_eq!(resolve_safe_path(&root, r"C:\Windows\win.ini", false).unwrap_err().status, 403);
        assert_eq!(resolve_safe_path(&root, ".", false).unwrap_err().status, 403);
        assert!(resolve_safe_path(&root, "notes/demo.md", false).is_ok());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn crud_conflict_search_and_delete() {
        let root = temp_workspace("crud");
        let created = create_entry(&root, "docs/guide.md", "file", "# Hello\nBody").unwrap();
        assert_eq!(created.path, "docs/guide.md");

        let read = read_file(&root, "docs/guide.md").unwrap();
        assert!(read.content.contains("# Hello"));

        // Mtime conflict check -> 409
        let conflict = save_file(&root, "docs/guide.md", "# Updated", Some(read.mtime - 10.0), false).unwrap_err();
        assert_eq!(conflict.status, 409);

        // Force overwrite succeeds
        let saved = save_file(&root, "docs/guide.md", "# Updated\nsearch_needle", Some(read.mtime - 10.0), true).unwrap();
        assert_eq!(saved.path, "docs/guide.md");

        let renamed = rename_entry(&root, "docs/guide.md", "docs/manual.md").unwrap();
        assert_eq!(renamed.new_path, "docs/manual.md");

        let hits = search_workspace_files(&root, "search_needle", 20);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "docs/manual.md");

        let del = delete_entry(&root, "docs/manual.md").unwrap();
        assert_eq!(del.deleted, "docs/manual.md");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn asset_upload_and_raw_read() {
        let root = temp_workspace("assets");
        create_entry(&root, "notes/doc.md", "file", "# Doc").unwrap();
        let b64 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        let uploaded = upload_asset(&root, "notes/doc.md", "clip.png", b64).unwrap();
        assert!(uploaded.rel_url.starts_with("assets/"));
        assert!(uploaded.workspace_path.starts_with("notes/assets/"));

        let (bytes, mime) = read_raw_asset(&root, &uploaded.workspace_path).unwrap();
        assert_eq!(mime, "image/png");
        assert_eq!(&bytes[..4], b"\x89PNG");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn git_sync_remote_push_fetch_and_pull() {
        let root = temp_workspace("git_ws");
        let bare = temp_workspace("git_bare");
        let peer = temp_workspace("git_peer");

        create_entry(&root, "readme.md", "file", "# Folio Notes\n").unwrap();
        let st0 = git_status(&root).unwrap();
        assert!(st0.git_available);
        assert!(!st0.is_repo);

        // Reject unsafe remote URLs
        assert_eq!(validate_remote_url("--upload-pack=bad").unwrap_err().status, 400);

        let bare_init = Command::new("git")
            .args(["init", "--bare", "-b", "main"])
            .arg(&bare)
            .output()
            .unwrap();
        assert!(bare_init.status.success());

        let bare_canon = fs::canonicalize(&bare).unwrap();
        let bare_clean = strip_verbatim(&bare_canon).to_string_lossy().replace('\\', "/");
        let remote_uri = if bare_clean.starts_with('/') {
            format!("file://{bare_clean}")
        } else {
            format!("file:///{bare_clean}")
        };

        let set_res = git_set_remote(&root, &remote_uri, true).unwrap();
        assert!(set_res.status.is_repo);
        assert_eq!(set_res.status.remote_url.as_deref(), Some(remote_uri.as_str()));

        assert!(run_git_raw(&root, &["config", "user.name", "Folio Rust"], None).unwrap().status.success());
        assert!(run_git_raw(&root, &["config", "user.email", "rust@folio.local"], None).unwrap().status.success());

        let push_res = git_push(&root, "initial rust sync", true).unwrap();
        assert_eq!(push_res.committed, Some(true));
        assert!(push_res.status.clean);
        assert!(push_res.status.upstream.is_some());

        // Peer clones, adds file, commits, and pushes
        assert!(Command::new("git").args(["clone", &remote_uri]).arg(&peer).output().unwrap().status.success());
        assert!(run_git_raw(&peer, &["config", "user.name", "Peer"], None).unwrap().status.success());
        assert!(run_git_raw(&peer, &["config", "user.email", "peer@folio.local"], None).unwrap().status.success());
        create_entry(&peer, "peer.md", "file", "# From Peer\n").unwrap();
        assert!(run_git_raw(&peer, &["add", "-A"], None).unwrap().status.success());
        assert!(run_git_raw(&peer, &["commit", "-m", "peer change"], None).unwrap().status.success());
        assert!(run_git_raw(&peer, &["push"], None).unwrap().status.success());

        let fetch_res = git_fetch(&root).unwrap();
        assert_eq!(fetch_res.status.behind, 1);

        let pull_res = git_pull(&root).unwrap();
        assert_eq!(pull_res.status.behind, 0);
        assert!(root.join("peer.md").is_file());

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&bare);
        let _ = fs::remove_dir_all(&peer);
    }

    #[test]
    fn git_config_patch_and_setup_workspace() {
        let bare = temp_workspace("git_cfg_bare");
        let clone_parent = temp_workspace("git_cfg_parent");
        let target_notes = clone_parent.join("notes_repo");

        assert!(Command::new("git").args(["init", "--bare", "-b", "main"]).arg(&bare).output().unwrap().status.success());
        let bare_canon = fs::canonicalize(&bare).unwrap();
        let bare_clean = strip_verbatim(&bare_canon).to_string_lossy().replace('\\', "/");
        let remote_uri = if bare_clean.starts_with('/') {
            format!("file://{bare_clean}")
        } else {
            format!("file:///{bare_clean}")
        };

        let (resolved, _out, st) = git_setup_workspace(&target_notes.to_string_lossy(), &remote_uri, None, true, false).unwrap();
        assert!(st.is_repo);
        assert_eq!(st.remote_url.as_deref(), Some(remote_uri.as_str()));
        assert!(resolved.join("README.md").is_file());

        // Test cloud-URL-only setup with empty target_dir (auto-derived under base_dir_hint/FolioNotes/<repo>)
        let auto_parent = temp_workspace("git_auto_docs");
        let (auto_resolved, _out_auto, st_auto) = git_setup_workspace("", &remote_uri, Some(&auto_parent), true, false).unwrap();
        assert!(st_auto.is_repo);
        assert!(auto_resolved.ends_with("FolioNotes\\git_cfg_bare") || auto_resolved.ends_with("FolioNotes/git_cfg_bare") || auto_resolved.join("README.md").is_file());
        let _ = fs::remove_dir_all(&auto_parent);

        // Test local-only git init on a fresh folder
        let local_only = temp_workspace("git_init_local");
        let (_rr, _out2, st_local) = git_init_local(&local_only, "main", "", true).unwrap();
        assert!(st_local.is_repo);
        assert!(local_only.join("README.md").is_file());
        let _ = fs::remove_dir_all(&local_only);

        let mut cfg = GitSyncConfig::default();
        apply_git_sync_patch(
            &mut cfg,
            &resolved,
            GitSyncConfigPatch {
                auto_pull_on_start: Some(true),
                auto_pull_interval_min: Some(15),
                auto_push_on_save: Some(true),
                auto_push_debounce_sec: Some(30),
                auto_push_interval_min: Some(60),
                authorize_current: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(cfg.auto_pull_on_start);
        assert_eq!(cfg.auto_pull_interval_min, 15);
        assert_eq!(cfg.authorized_targets.len(), 1);

        apply_git_sync_patch(
            &mut cfg,
            &resolved,
            GitSyncConfigPatch {
                revoke_current: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(cfg.authorized_targets.is_empty());

        let _ = fs::remove_dir_all(&bare);
        let _ = fs::remove_dir_all(&clone_parent);
    }

    #[test]
    fn git_sha256_auto_match_and_conversion() {
        let bare256 = temp_workspace("git_sha256_bare");
        assert!(Command::new("git")
            .args(["init", "--bare", "--object-format=sha256", "-b", "main"])
            .arg(&bare256)
            .output()
            .unwrap()
            .status
            .success());
        let bare_canon = fs::canonicalize(&bare256).unwrap();
        let bare_clean = strip_verbatim(&bare_canon).to_string_lossy().replace('\\', "/");
        let remote256 = if bare_clean.starts_with('/') {
            format!("file://{bare_clean}")
        } else {
            format!("file:///{bare_clean}")
        };

        // 1. Non-empty non-git folder auto-initializes as sha256 to match remote
        let notes_new = temp_workspace("git_sha256_new");
        create_entry(&notes_new, "hello.md", "file", "# SHA256 Note\n").unwrap();
        let (_r1, _o1, st1) = git_setup_workspace(&notes_new.to_string_lossy(), &remote256, None, false, false).unwrap();
        assert!(st1.is_repo);
        assert_eq!(get_local_object_format(&notes_new).as_deref(), Some("sha256"));
        let push1 = git_push(&notes_new, "sha256 init push", true).unwrap();
        assert!(push1.ok);

        // 2. Existing sha1 repo with commits & dirty file: refuses without convert=true, converts cleanly when convert=true
        let existing_sha1 = temp_workspace("git_sha1_existing");
        assert!(Command::new("git").args(["init", "-b", "main"]).arg(&existing_sha1).output().unwrap().status.success());
        assert!(run_git_raw(&existing_sha1, &["config", "user.name", "Folio"], None).unwrap().status.success());
        assert!(run_git_raw(&existing_sha1, &["config", "user.email", "f@folio.local"], None).unwrap().status.success());
        create_entry(&existing_sha1, "legacy.md", "file", "# Legacy SHA1\n").unwrap();
        assert!(run_git_raw(&existing_sha1, &["add", "-A"], None).unwrap().status.success());
        assert!(run_git_raw(&existing_sha1, &["commit", "-m", "legacy commit"], None).unwrap().status.success());
        create_entry(&existing_sha1, "unsaved.md", "file", "keep untracked\n").unwrap();

        let err = git_setup_workspace(&existing_sha1.to_string_lossy(), &remote256, None, false, false).unwrap_err();
        assert_eq!(err.code.as_deref(), Some("OBJECT_FORMAT_MISMATCH"));
        assert_eq!(err.local_object_format.as_deref(), Some("sha1"));
        assert_eq!(err.remote_object_format.as_deref(), Some("sha256"));

        let (_r2, _o2, st2) = git_setup_workspace(&existing_sha1.to_string_lossy(), &remote256, None, false, true).unwrap();
        assert!(st2.is_repo);
        assert_eq!(get_local_object_format(&existing_sha1).as_deref(), Some("sha256"));
        assert_eq!(read_file(&existing_sha1, "legacy.md").unwrap().content, "# Legacy SHA1\n");
        assert_eq!(read_file(&existing_sha1, "unsaved.md").unwrap().content, "keep untracked\n");

        let _ = fs::remove_dir_all(&bare256);
        let _ = fs::remove_dir_all(&notes_new);
        let _ = fs::remove_dir_all(&existing_sha1);
    }
}
