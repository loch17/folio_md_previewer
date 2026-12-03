use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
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
    pub disk_mtime: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_content: Option<String>,
}

impl ApiError {
    pub fn forbidden(msg: impl Into<String>) -> Self {
        Self { status: 403, error: msg.into(), disk_mtime: None, disk_content: None }
    }
    pub fn not_found(msg: impl Into<String>) -> Self {
        Self { status: 404, error: msg.into(), disk_mtime: None, disk_content: None }
    }
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self { status: 400, error: msg.into(), disk_mtime: None, disk_content: None }
    }
    pub fn conflict(msg: impl Into<String>, disk_mtime: Option<f64>, disk_content: Option<String>) -> Self {
        Self { status: 409, error: msg.into(), disk_mtime, disk_content }
    }
    pub fn internal(msg: impl Into<String>) -> Self {
        Self { status: 500, error: msg.into(), disk_mtime: None, disk_content: None }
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
}
