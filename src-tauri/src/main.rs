#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod workspace;

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use workspace::{
    apply_git_sync_patch, build_tree, create_entry, delete_entry, default_sync_base_dir, display_path,
    git_fetch, git_init_local, git_pull, git_push, git_set_remote, git_setup_workspace, git_status,
    normalize_git_sync_config, normalize_sync_target_key, read_file, read_raw_asset, rename_entry, save_file,
    search_workspace_files, stat_file, to_posix_rel, upload_asset, ApiError, AssetUploadResponse,
    CreateResponse, DeleteResponse, FileReadResponse, FileStatResponse, GitActionResponse, GitSetupResponse,
    GitStatusResponse, GitSyncConfig, GitSyncConfigPatch, RenameResponse, SaveResponse, SearchHit, TreeNode,
};

struct AppState {
    root: Mutex<PathBuf>,
    initial_file: Mutex<Option<String>>,
    nano_file: Mutex<Option<String>>,
    hibernate_on_close: AtomicBool,
    allow_exit: AtomicBool,
    session_started: AtomicBool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct LauncherPrefs {
    last_workspace: Option<String>,
    #[serde(default)]
    recent_workspaces: Vec<String>,
    last_mode: Option<String>,
    #[serde(default)]
    git_sync: GitSyncConfig,
}

#[derive(Serialize)]
struct LauncherStateResponse {
    default_root: String,
    recent_workspaces: Vec<String>,
    last_mode: String,
}

#[derive(Serialize)]
struct InfoResponse {
    server_mode: bool,
    desktop_mode: bool,
    version: &'static str,
    root: String,
    root_name: String,
    initial_file: Option<String>,
    hibernate_on_close: bool,
}

#[derive(Serialize)]
struct NanoInfoResponse {
    server_mode: bool,
    desktop_mode: bool,
    version: &'static str,
    root: String,
    root_name: String,
    initial_file: Option<String>,
}

#[derive(Serialize)]
struct WorkspaceResponse {
    root: String,
    root_name: String,
}

#[derive(Serialize)]
struct TreeResponse {
    root: String,
    tree: Vec<TreeNode>,
}

#[derive(Serialize)]
struct SearchResponse {
    query: String,
    results: Vec<SearchHit>,
}

#[derive(Clone, Serialize)]
struct OpenTargetEvent {
    root: String,
    file: Option<String>,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct StartupTarget {
    root: Option<PathBuf>,
    file: Option<String>,
    start_in_tray: bool,
    start_nano: bool,
    force_launcher: bool,
    has_explicit_target: bool,
}

fn prefs_file_path(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(dir) = app.path().app_config_dir() {
        return Some(dir.join("prefs.json"));
    }
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .map(|d| d.join("Folio").join("prefs.json"))
}

fn same_dir_path(a: &str, b: &str) -> bool {
    #[cfg(windows)]
    {
        a.eq_ignore_ascii_case(b)
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

fn load_launcher_prefs(app: &AppHandle) -> LauncherPrefs {
    let Some(path) = prefs_file_path(app) else {
        return LauncherPrefs::default();
    };
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return LauncherPrefs::default();
    };
    let mut prefs: LauncherPrefs = serde_json::from_str(&raw).unwrap_or_default();
    prefs.recent_workspaces.retain(|p| Path::new(p).is_dir());
    if let Some(ref last) = prefs.last_workspace {
        if !Path::new(last).is_dir() {
            prefs.last_workspace = None;
        }
    }
    prefs
}

fn save_launcher_prefs(app: &AppHandle, prefs: &LauncherPrefs) {
    let Some(path) = prefs_file_path(app) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(prefs) {
        let _ = std::fs::write(&path, json);
    }
}

fn record_workspace_pref(app: &AppHandle, root: &Path, mode: Option<&str>) -> LauncherPrefs {
    let mut prefs = load_launcher_prefs(app);
    let canon = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let norm = display_path(&canon);

    let mut recents = vec![norm.clone()];
    for item in prefs.recent_workspaces.drain(..) {
        if !same_dir_path(&item, &norm) && Path::new(&item).is_dir() {
            recents.push(item);
        }
        if recents.len() >= 8 {
            break;
        }
    }
    prefs.last_workspace = Some(norm);
    prefs.recent_workspaces = recents;
    if let Some(m) = mode {
        prefs.last_mode = Some(if m == "slip" { "slip".to_string() } else { "main".to_string() });
    }
    save_launcher_prefs(app, &prefs);
    prefs
}

fn fallback_workspace_root(app: Option<&AppHandle>) -> PathBuf {
    if let Some(handle) = app {
        if let Ok(docs) = handle.path().document_dir() {
            if docs.is_dir() {
                return docs;
            }
        }
    }
    if let Ok(user_prof) = std::env::var("USERPROFILE") {
        let docs = PathBuf::from(&user_prof).join("Documents");
        if docs.is_dir() {
            return docs;
        }
        let prof = PathBuf::from(user_prof);
        if prof.is_dir() {
            return prof;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent();
        for _ in 0..5 {
            if let Some(dir) = cur {
                if dir.join("outline.md").is_file() {
                    return dir.to_path_buf();
                }
                cur = dir.parent();
            } else {
                break;
            }
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn default_workspace_for_prefs(app: &AppHandle, prefs: &LauncherPrefs) -> PathBuf {
    if let Some(ref last) = prefs.last_workspace {
        let p = PathBuf::from(last);
        if p.is_dir() {
            return p;
        }
    }
    for recent in &prefs.recent_workspaces {
        let p = PathBuf::from(recent);
        if p.is_dir() {
            return p;
        }
    }
    fallback_workspace_root(Some(app))
}

fn resolve_startup_target<I, S>(args: I) -> StartupTarget
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut out = StartupTarget::default();
    let mut iter = args.into_iter();

    while let Some(raw) = iter.next() {
        let s = raw.as_ref().trim();
        if s.is_empty() {
            continue;
        }
        if s == "--tray" || s == "--minimized" {
            out.start_in_tray = true;
            continue;
        }
        if s == "--slip" || s == "--nano" {
            out.start_nano = true;
            continue;
        }
        if s == "--launcher" {
            out.force_launcher = true;
            continue;
        }
        if s == "--root" || s == "--workspace" {
            if let Some(next_raw) = iter.next() {
                let candidate = PathBuf::from(next_raw.as_ref().trim());
                if candidate.is_dir() {
                    let canon = std::fs::canonicalize(&candidate).unwrap_or(candidate);
                    out.root = Some(canon);
                    out.has_explicit_target = true;
                }
            }
            continue;
        }
        if let Some(rest) = s.strip_prefix("--root=").or_else(|| s.strip_prefix("--workspace=")) {
            let candidate = PathBuf::from(rest.trim());
            if candidate.is_dir() {
                let canon = std::fs::canonicalize(&candidate).unwrap_or(candidate);
                out.root = Some(canon);
                out.has_explicit_target = true;
            }
            continue;
        }
        if s.starts_with('-') {
            continue;
        }

        let candidate = PathBuf::from(s);
        if candidate.is_file() {
            if let Some(parent) = candidate.parent() {
                let canon_root = std::fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
                let rel = to_posix_rel(&canon_root, &candidate).ok().or_else(|| {
                    candidate.file_name().map(|f| f.to_string_lossy().into_owned())
                });
                out.root = Some(canon_root);
                out.file = rel;
                out.has_explicit_target = true;
                break;
            }
        } else if candidate.is_dir() {
            let canon_root = std::fs::canonicalize(&candidate).unwrap_or(candidate);
            out.root = Some(canon_root);
            out.has_explicit_target = true;
            break;
        }
    }

    out
}

#[cfg(windows)]
fn trim_working_set() {
    extern "system" {
        fn GetCurrentProcess() -> isize;
        fn SetProcessWorkingSetSize(hProcess: isize, dwMinimumWorkingSetSize: usize, dwMaximumWorkingSetSize: usize) -> i32;
    }
    unsafe {
        let h = GetCurrentProcess();
        let _ = SetProcessWorkingSetSize(h, usize::MAX, usize::MAX);
    }
}

#[cfg(not(windows))]
fn trim_working_set() {}

fn root_name_of(root: &Path) -> String {
    root.file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| display_path(root))
}

fn schedule_dormant_trim(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(1200));
        if app.webview_windows().is_empty() {
            trim_working_set();
        }
    });
}

fn open_or_focus_main_window(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        state.session_started.store(true, Ordering::SeqCst);
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }

    let Ok(win) = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Folio")
        .inner_size(1280.0, 820.0)
        .min_inner_size(860.0, 560.0)
        .maximized(true)
        .build()
    else {
        return;
    };

    let app_clone = app.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::Destroyed = event {
            schedule_dormant_trim(app_clone.clone());
        }
    });
}

fn open_or_focus_nano_window(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        state.session_started.store(true, Ordering::SeqCst);
    }
    if let Some(win) = app.get_webview_window("nano") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }

    let Ok(win) = WebviewWindowBuilder::new(app, "nano", WebviewUrl::App("nano.html".into()))
        .title("Folio Slip")
        .inner_size(460.0, 580.0)
        .min_inner_size(320.0, 220.0)
        .always_on_top(true)
        .resizable(true)
        .build()
    else {
        return;
    };

    let app_clone = app.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::Destroyed = event {
            schedule_dormant_trim(app_clone.clone());
        }
    });
}

fn open_or_focus_launcher_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("launcher") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }

    let Ok(win) = WebviewWindowBuilder::new(app, "launcher", WebviewUrl::App("launcher.html".into()))
        .title("Folio — Workspace Launcher")
        .inner_size(560.0, 440.0)
        .min_inner_size(460.0, 380.0)
        .center()
        .resizable(true)
        .build()
    else {
        return;
    };

    let app_clone = app.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::Destroyed = event {
            if let Some(state) = app_clone.try_state::<AppState>() {
                let launched = state.session_started.load(Ordering::SeqCst);
                let any_open = app_clone.get_webview_window("main").is_some()
                    || app_clone.get_webview_window("nano").is_some();
                if !launched && !any_open {
                    state.allow_exit.store(true, Ordering::SeqCst);
                    app_clone.exit(0);
                    return;
                }
            }
            schedule_dormant_trim(app_clone.clone());
        }
    });
}

fn close_all_windows_to_hibernate(app: &AppHandle) {
    for label in ["main", "nano", "launcher"] {
        if let Some(win) = app.get_webview_window(label) {
            let _ = win.close();
        }
    }
}

#[tauri::command]
fn api_info(state: State<'_, AppState>) -> Result<InfoResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    let initial_file = state.initial_file.lock().ok().and_then(|mut g| g.take());
    Ok(InfoResponse {
        server_mode: true,
        desktop_mode: true,
        version: "2.0.0",
        root: display_path(&root),
        root_name: root_name_of(&root),
        initial_file,
        hibernate_on_close: state.hibernate_on_close.load(Ordering::SeqCst),
    })
}

#[tauri::command]
fn api_nano_info(state: State<'_, AppState>) -> Result<NanoInfoResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    let initial_file = state.nano_file.lock().ok().and_then(|mut g| g.take());
    Ok(NanoInfoResponse {
        server_mode: true,
        desktop_mode: true,
        version: "2.0.0",
        root: display_path(&root),
        root_name: root_name_of(&root),
        initial_file,
    })
}

#[tauri::command]
fn api_switch_workspace(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
) -> Result<WorkspaceResponse, String> {
    let trimmed = root_path.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request("Workspace path cannot be empty").into());
    }
    let candidate = PathBuf::from(trimmed);
    if !candidate.is_dir() {
        return Err(ApiError::bad_request(format!("Not a valid directory: {trimmed}")).into());
    }
    let canon = std::fs::canonicalize(&candidate).map_err(|e| ApiError::internal(e.to_string()).to_json_string())?;
    {
        let mut guard = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?;
        *guard = canon.clone();
    }
    if let Ok(mut init_guard) = state.initial_file.lock() {
        *init_guard = None;
    }
    if let Ok(mut nano_guard) = state.nano_file.lock() {
        *nano_guard = None;
    }
    record_workspace_pref(&app, &canon, None);
    Ok(WorkspaceResponse {
        root: display_path(&canon),
        root_name: root_name_of(&canon),
    })
}

#[tauri::command]
fn api_get_launcher_state(app: AppHandle, state: State<'_, AppState>) -> Result<LauncherStateResponse, String> {
    let prefs = load_launcher_prefs(&app);
    let default_root = if let Some(ref last) = prefs.last_workspace {
        PathBuf::from(last)
    } else if let Ok(guard) = state.root.lock() {
        if guard.is_dir() {
            guard.clone()
        } else {
            default_workspace_for_prefs(&app, &prefs)
        }
    } else {
        default_workspace_for_prefs(&app, &prefs)
    };
    let last_mode = if prefs.last_mode.as_deref() == Some("slip") {
        "slip".to_string()
    } else {
        "main".to_string()
    };
    Ok(LauncherStateResponse {
        default_root: display_path(&default_root),
        recent_workspaces: prefs.recent_workspaces,
        last_mode,
    })
}

#[tauri::command]
async fn api_pick_workspace_folder(initial_dir: Option<String>) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        let init_val = initial_dir.unwrap_or_default();
        let res = tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = 'Select Folio Workspace Folder'
$dlg.UseDescriptionForTitle = $true
$dlg.ShowNewFolderButton = $true
$init = $env:FOLIO_PICKER_INIT
if ($init -and (Test-Path -LiteralPath $init -PathType Container)) { $dlg.SelectedPath = $init }
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.Write($dlg.SelectedPath)
}
"#;
            let output = std::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-STA", "-Command", script])
                .env("FOLIO_PICKER_INIT", &init_val)
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .map_err(|e| ApiError::internal(e.to_string()).to_json_string())?;
            if !output.status.success() {
                return Ok(None);
            }
            let picked = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if picked.is_empty() {
                Ok(None)
            } else {
                Ok(Some(picked))
            }
        })
        .await
        .map_err(|e| ApiError::internal(e.to_string()).to_json_string())??;
        return Ok(res);
    }
    #[cfg(not(windows))]
    {
        let _ = initial_dir;
        Ok(None)
    }
}

#[tauri::command]
async fn api_launch_session(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    mode: String,
) -> Result<WorkspaceResponse, String> {
    let trimmed = root_path.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request("Workspace folder cannot be empty").into());
    }
    let candidate = PathBuf::from(trimmed);
    if !candidate.is_dir() {
        return Err(ApiError::bad_request(format!("Directory does not exist: {trimmed}")).into());
    }
    let canon = std::fs::canonicalize(&candidate).map_err(|e| ApiError::internal(e.to_string()).to_json_string())?;
    let root_changed = {
        let mut guard = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?;
        let changed = *guard != canon;
        *guard = canon.clone();
        changed
    };
    if root_changed {
        if let Ok(mut g) = state.initial_file.lock() {
            *g = None;
        }
        if let Ok(mut g) = state.nano_file.lock() {
            *g = None;
        }
    }
    let mode_norm = if mode.trim().eq_ignore_ascii_case("slip") {
        "slip"
    } else {
        "main"
    };
    state.session_started.store(true, Ordering::SeqCst);
    record_workspace_pref(&app, &canon, Some(mode_norm));

    let root_display = display_path(&canon);
    let root_name = root_name_of(&canon);
    let root_ev = root_display.clone();
    let app_for_main = app.clone();
    let launch_slip = mode_norm == "slip";

    let _ = app.run_on_main_thread(move || {
        if launch_slip {
            if let Some(win) = app_for_main.get_webview_window("nano") {
                let _ = win.emit(
                    "nano-open-target",
                    OpenTargetEvent {
                        root: root_ev,
                        file: None,
                    },
                );
            }
            open_or_focus_nano_window(&app_for_main);
        } else {
            if let Some(win) = app_for_main.get_webview_window("main") {
                let _ = win.emit(
                    "desktop-open-target",
                    OpenTargetEvent {
                        root: root_ev,
                        file: None,
                    },
                );
            }
            open_or_focus_main_window(&app_for_main);
        }
        if let Some(lw) = app_for_main.get_webview_window("launcher") {
            let _ = lw.close();
        }
    });

    Ok(WorkspaceResponse {
        root: root_display,
        root_name,
    })
}

#[tauri::command]
fn api_tree(state: State<'_, AppState>, show_all: Option<bool>) -> Result<TreeResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    let tree = build_tree(&root, &root, show_all.unwrap_or(false), true, 0, 8);
    Ok(TreeResponse {
        root: display_path(&root),
        tree,
    })
}

#[tauri::command]
fn api_read_file(state: State<'_, AppState>, rel_path: String) -> Result<FileReadResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    read_file(&root, &rel_path).map_err(Into::into)
}

#[tauri::command]
fn api_stat_file(state: State<'_, AppState>, rel_path: String) -> Result<FileStatResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    stat_file(&root, &rel_path).map_err(Into::into)
}

#[tauri::command]
fn api_save_file(
    state: State<'_, AppState>,
    rel_path: String,
    content: String,
    expected_mtime: Option<f64>,
    force: Option<bool>,
) -> Result<SaveResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    save_file(&root, &rel_path, &content, expected_mtime, force.unwrap_or(false)).map_err(Into::into)
}

#[tauri::command]
fn api_create_entry(
    state: State<'_, AppState>,
    rel_path: String,
    entry_type: String,
    content: Option<String>,
) -> Result<CreateResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    create_entry(&root, &rel_path, &entry_type, content.as_deref().unwrap_or("")).map_err(Into::into)
}

#[tauri::command]
fn api_rename_entry(
    state: State<'_, AppState>,
    old_path: String,
    new_path: String,
) -> Result<RenameResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    rename_entry(&root, &old_path, &new_path).map_err(Into::into)
}

#[tauri::command]
fn api_delete_entry(state: State<'_, AppState>, rel_path: String) -> Result<DeleteResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    delete_entry(&root, &rel_path).map_err(Into::into)
}

#[tauri::command]
fn api_upload_asset(
    state: State<'_, AppState>,
    doc_path: String,
    filename: String,
    data_base64: String,
) -> Result<AssetUploadResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    upload_asset(&root, &doc_path, &filename, &data_base64).map_err(Into::into)
}

#[tauri::command]
fn api_search_workspace(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> Result<SearchResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    let clamped = limit.unwrap_or(50).clamp(1, 200);
    let results = search_workspace_files(&root, &query, clamped);
    Ok(SearchResponse { query, results })
}

#[tauri::command]
async fn api_git_status(state: State<'_, AppState>) -> Result<GitStatusResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    tauri::async_runtime::spawn_blocking(move || git_status(&root).map_err(Into::into))
        .await
        .map_err(|e| ApiError::internal(e.to_string()).to_json_string())?
}

#[tauri::command]
async fn api_git_fetch(state: State<'_, AppState>) -> Result<GitActionResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    tauri::async_runtime::spawn_blocking(move || git_fetch(&root).map_err(Into::into))
        .await
        .map_err(|e| ApiError::internal(e.to_string()).to_json_string())?
}

#[tauri::command]
async fn api_git_pull(state: State<'_, AppState>) -> Result<GitActionResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    tauri::async_runtime::spawn_blocking(move || git_pull(&root).map_err(Into::into))
        .await
        .map_err(|e| ApiError::internal(e.to_string()).to_json_string())?
}

#[tauri::command]
async fn api_git_push(
    state: State<'_, AppState>,
    message: Option<String>,
    auto_commit: Option<bool>,
) -> Result<GitActionResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    let msg = message.unwrap_or_default();
    let commit = auto_commit.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || git_push(&root, &msg, commit).map_err(Into::into))
        .await
        .map_err(|e| ApiError::internal(e.to_string()).to_json_string())?
}

#[tauri::command]
async fn api_git_set_remote(
    state: State<'_, AppState>,
    url: String,
    init_if_needed: Option<bool>,
) -> Result<GitActionResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    let init = init_if_needed.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || git_set_remote(&root, &url, init).map_err(Into::into))
        .await
        .map_err(|e| ApiError::internal(e.to_string()).to_json_string())?
}

#[tauri::command]
fn api_git_get_config(app: AppHandle) -> Result<GitSyncConfig, String> {
    let mut prefs = load_launcher_prefs(&app);
    normalize_git_sync_config(&mut prefs.git_sync).map_err(String::from)?;
    let docs_hint = app.path().document_dir().ok();
    prefs.git_sync.default_sync_base_dir = display_path(&default_sync_base_dir(docs_hint.as_deref()));
    Ok(prefs.git_sync)
}

#[tauri::command]
async fn api_git_save_config(
    app: AppHandle,
    state: State<'_, AppState>,
    patch: GitSyncConfigPatch,
) -> Result<GitSyncConfig, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    let mut prefs = load_launcher_prefs(&app);
    let updated = tauri::async_runtime::spawn_blocking(move || -> Result<GitSyncConfig, ApiError> {
        apply_git_sync_patch(&mut prefs.git_sync, &root, patch)?;
        Ok(prefs.git_sync)
    })
    .await
    .map_err(|e| ApiError::internal(e.to_string()).to_json_string())?
    .map_err(String::from)?;

    let mut prefs_to_save = load_launcher_prefs(&app);
    prefs_to_save.git_sync = updated.clone();
    save_launcher_prefs(&app, &prefs_to_save);
    let mut resp = updated;
    let docs_hint = app.path().document_dir().ok();
    resp.default_sync_base_dir = display_path(&default_sync_base_dir(docs_hint.as_deref()));
    Ok(resp)
}

#[tauri::command]
async fn api_git_init(
    app: AppHandle,
    state: State<'_, AppState>,
    branch: Option<String>,
    remote_url: Option<String>,
    seed_readme: Option<bool>,
) -> Result<GitSetupResponse, String> {
    let root = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?.clone();
    let branch_val = branch.unwrap_or_else(|| "main".to_string());
    let url_val = remote_url.unwrap_or_default();
    let seed = seed_readme.unwrap_or(false);
    let url_for_cfg = url_val.clone();

    let (repo_root, output, st) =
        tauri::async_runtime::spawn_blocking(move || git_init_local(&root, &branch_val, &url_val, seed))
            .await
            .map_err(|e| ApiError::internal(e.to_string()).to_json_string())?
            .map_err(String::from)?;

    let mut prefs = load_launcher_prefs(&app);
    if !url_for_cfg.trim().is_empty() {
        prefs.git_sync.github_repo_url = st.remote_url.clone().unwrap_or_else(|| url_for_cfg.trim().to_string());
        prefs.git_sync.sync_local_path = display_path(&repo_root);
        if let (Some(ref rr), Some(ref ru)) = (st.repo_root.as_ref(), st.remote_url.as_ref()) {
            let key = normalize_sync_target_key(Path::new(rr), ru);
            if !prefs.git_sync.authorized_targets.contains(&key) {
                prefs.git_sync.authorized_targets.push(key);
            }
        }
        normalize_git_sync_config(&mut prefs.git_sync).map_err(String::from)?;
        save_launcher_prefs(&app, &prefs);
    }
    let docs_hint = app.path().document_dir().ok();
    prefs.git_sync.default_sync_base_dir = display_path(&default_sync_base_dir(docs_hint.as_deref()));

    let root_str = display_path(&repo_root);
    let rname = root_name_of(&repo_root);
    let summary = if url_for_cfg.trim().is_empty() {
        format!("Initialized local Git repository in {rname}")
    } else {
        format!("Initialized {rname} and connected {}", prefs.git_sync.github_repo_url)
    };
    Ok(GitSetupResponse {
        ok: true,
        action: "init".to_string(),
        root: root_str,
        root_name: rname,
        summary,
        output,
        config: prefs.git_sync,
        status: st,
    })
}

#[tauri::command]
async fn api_git_setup_workspace(
    app: AppHandle,
    state: State<'_, AppState>,
    target_dir: Option<String>,
    repo_url: String,
    switch_workspace: Option<bool>,
    seed_readme: Option<bool>,
    convert_object_format: Option<bool>,
) -> Result<GitSetupResponse, String> {
    let dir_clone = target_dir.unwrap_or_default();
    let url_clone = repo_url.clone();
    let docs_hint = app.path().document_dir().ok();
    let seed = seed_readme.unwrap_or(true);
    let convert_fmt = convert_object_format.unwrap_or(false);
    let (resolved, output, st) = tauri::async_runtime::spawn_blocking(move || {
        git_setup_workspace(&dir_clone, &url_clone, docs_hint.as_deref(), seed, convert_fmt)
    })
    .await
    .map_err(|e| ApiError::internal(e.to_string()).to_json_string())?
    .map_err(String::from)?;

    if switch_workspace.unwrap_or(true) {
        {
            let mut guard = state.root.lock().map_err(|e| ApiError::internal(e.to_string()).to_json_string())?;
            *guard = resolved.clone();
        }
        if let Ok(mut init_guard) = state.initial_file.lock() {
            *init_guard = None;
        }
        if let Ok(mut nano_guard) = state.nano_file.lock() {
            *nano_guard = None;
        }
        record_workspace_pref(&app, &resolved, None);
    }

    let mut prefs = load_launcher_prefs(&app);
    prefs.git_sync.github_repo_url = st.remote_url.clone().unwrap_or_else(|| repo_url.trim().to_string());
    prefs.git_sync.sync_local_path = display_path(&resolved);
    if let (Some(ref rr), Some(ref ru)) = (st.repo_root.as_ref(), st.remote_url.as_ref()) {
        let key = normalize_sync_target_key(Path::new(rr), ru);
        if !prefs.git_sync.authorized_targets.contains(&key) {
            prefs.git_sync.authorized_targets.push(key);
        }
    }
    normalize_git_sync_config(&mut prefs.git_sync).map_err(String::from)?;
    save_launcher_prefs(&app, &prefs);
    let docs_hint2 = app.path().document_dir().ok();
    prefs.git_sync.default_sync_base_dir = display_path(&default_sync_base_dir(docs_hint2.as_deref()));

    let root_str = display_path(&resolved);
    let rname = root_name_of(&resolved);
    Ok(GitSetupResponse {
        ok: true,
        action: "setup".to_string(),
        root: root_str,
        root_name: rname.clone(),
        summary: format!("Connected {rname} to {}", prefs.git_sync.github_repo_url),
        output,
        config: prefs.git_sync,
        status: st,
    })
}

#[tauri::command]
async fn api_hibernate(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.allow_exit.store(false, Ordering::SeqCst);
    close_all_windows_to_hibernate(&app);
    Ok(())
}

#[tauri::command]
async fn api_open_nano(app: AppHandle, state: State<'_, AppState>, file_path: Option<String>) -> Result<(), String> {
    if let Some(ref f) = file_path {
        if let Ok(mut guard) = state.nano_file.lock() {
            *guard = Some(f.clone());
        }
    }
    let root_now = state.root.lock().map(|g| display_path(&g)).unwrap_or_default();
    if let Some(win) = app.get_webview_window("nano") {
        let _ = win.emit(
            "nano-open-target",
            OpenTargetEvent {
                root: root_now,
                file: file_path,
            },
        );
    }
    let app_for_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        open_or_focus_nano_window(&app_for_main);
    });
    Ok(())
}

#[tauri::command]
async fn api_open_main_with_file(app: AppHandle, state: State<'_, AppState>, file_path: Option<String>) -> Result<(), String> {
    if let Some(ref f) = file_path {
        if let Ok(mut guard) = state.initial_file.lock() {
            *guard = Some(f.clone());
        }
    }
    let root_now = state.root.lock().map(|g| display_path(&g)).unwrap_or_default();
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.emit(
            "desktop-open-target",
            OpenTargetEvent {
                root: root_now,
                file: file_path,
            },
        );
    }
    let app_for_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        open_or_focus_main_window(&app_for_main);
    });
    Ok(())
}

#[tauri::command]
async fn api_nano_set_always_on_top(app: AppHandle, enabled: bool) -> Result<bool, String> {
    if let Some(win) = app.get_webview_window("nano") {
        win.set_always_on_top(enabled)
            .map_err(|e| ApiError::internal(e.to_string()).to_json_string())?;
    }
    Ok(enabled)
}

#[tauri::command]
async fn api_nano_set_size(app: AppHandle, width: f64, height: f64) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("nano") {
        let w = width.clamp(300.0, 1600.0);
        let h = height.clamp(200.0, 1200.0);
        win.set_size(tauri::LogicalSize::new(w, h))
            .map_err(|e| ApiError::internal(e.to_string()).to_json_string())?;
    }
    Ok(())
}

#[tauri::command]
fn api_set_hibernate_on_close(state: State<'_, AppState>, enabled: bool) -> Result<bool, String> {
    state.hibernate_on_close.store(enabled, Ordering::SeqCst);
    Ok(enabled)
}

#[tauri::command]
fn api_open_external(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err(ApiError::bad_request("Only http:// or https:// URLs are allowed").into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("cmd")
            .args(["/C", "start", "", trimmed])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| ApiError::internal(e.to_string()).to_json_string())?;
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| ApiError::internal(e.to_string()).to_json_string())?;
    }
    Ok(())
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = ((bytes[i + 1] as char).to_digit(16), (bytes[i + 2] as char).to_digit(16)) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn extract_query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == key {
            return Some(percent_decode(v));
        }
    }
    None
}

fn main() {
    let startup = resolve_startup_target(std::env::args().skip(1));
    let initial_root = startup
        .root
        .clone()
        .unwrap_or_else(|| fallback_workspace_root(None));
    let initial_root_canon = std::fs::canonicalize(&initial_root).unwrap_or(initial_root);

    let (main_init_file, nano_init_file) = if startup.start_nano {
        (None, startup.file.clone())
    } else {
        (startup.file.clone(), None)
    };

    let app_state = AppState {
        root: Mutex::new(initial_root_canon),
        initial_file: Mutex::new(main_init_file),
        nano_file: Mutex::new(nano_init_file),
        hibernate_on_close: AtomicBool::new(true),
        allow_exit: AtomicBool::new(false),
        session_started: AtomicBool::new(
            startup.start_in_tray || startup.start_nano || startup.has_explicit_target,
        ),
    };

    let startup_for_setup = startup;
    let app = tauri::Builder::default()
        .manage(app_state)
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let next = resolve_startup_target(argv.iter().skip(1));
            if let Some(state) = app.try_state::<AppState>() {
                if let Some(ref r) = next.root {
                    if let Ok(mut guard) = state.root.lock() {
                        *guard = r.clone();
                    }
                    record_workspace_pref(app, r, None);
                }
                let root_now = state.root.lock().map(|g| display_path(&g)).unwrap_or_default();
                if next.start_nano {
                    if next.file.is_some() {
                        if let Ok(mut guard) = state.nano_file.lock() {
                            *guard = next.file.clone();
                        }
                    }
                    if let Some(win) = app.get_webview_window("nano") {
                        let _ = win.emit(
                            "nano-open-target",
                            OpenTargetEvent {
                                root: root_now,
                                file: next.file,
                            },
                        );
                    }
                } else if next.has_explicit_target {
                    if next.file.is_some() {
                        if let Ok(mut guard) = state.initial_file.lock() {
                            *guard = next.file.clone();
                        }
                    }
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.emit(
                            "desktop-open-target",
                            OpenTargetEvent {
                                root: root_now,
                                file: next.file,
                            },
                        );
                    }
                }
            }
            if !next.start_in_tray {
                if next.force_launcher {
                    open_or_focus_launcher_window(app);
                } else if next.start_nano {
                    open_or_focus_nano_window(app);
                } else if next.has_explicit_target || app.get_webview_window("main").is_some() {
                    open_or_focus_main_window(app);
                } else if app.get_webview_window("nano").is_some() {
                    open_or_focus_nano_window(app);
                } else {
                    open_or_focus_launcher_window(app);
                }
            }
        }))
        .register_uri_scheme_protocol("mdraw", |ctx, req| {
            let state = ctx.app_handle().state::<AppState>();
            let root = state.root.lock().map(|g| g.clone()).unwrap_or_else(|_| PathBuf::from("."));
            let rel = req
                .uri()
                .query()
                .and_then(|q| extract_query_param(q, "path"))
                .unwrap_or_default();

            let resp = match read_raw_asset(&root, &rel) {
                Ok((bytes, mime)) => tauri::http::Response::builder()
                    .status(200)
                    .header("Content-Type", mime)
                    .header("Access-Control-Allow-Origin", "*")
                    .body(bytes),
                Err(err) => tauri::http::Response::builder()
                    .status(err.status)
                    .header("Content-Type", "text/plain; charset=utf-8")
                    .body(err.error.into_bytes()),
            };
            resp.unwrap_or_else(|_| {
                tauri::http::Response::builder()
                    .status(500)
                    .body(Vec::new())
                    .expect("valid fallback response")
            })
        })
        .setup(move |app| {
            let prefs = load_launcher_prefs(app.handle());
            let resolved_root = if let Some(ref explicit_root) = startup_for_setup.root {
                record_workspace_pref(app.handle(), explicit_root, None);
                explicit_root.clone()
            } else {
                default_workspace_for_prefs(app.handle(), &prefs)
            };
            if let Some(state) = app.try_state::<AppState>() {
                if let Ok(mut guard) = state.root.lock() {
                    *guard = resolved_root;
                }
            }

            let show_item = MenuItem::with_id(app, "show", "Open Folio", true, None::<&str>)?;
            let nano_item = MenuItem::with_id(app, "nano", "Open Slip", true, None::<&str>)?;
            let launcher_item = MenuItem::with_id(app, "launcher", "Switch Workspace…", true, None::<&str>)?;
            let hibernate_item = MenuItem::with_id(app, "hibernate", "Hibernate All (Free Memory)", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit Folio", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &nano_item, &launcher_item, &hibernate_item, &sep, &quit_item])?;

            let tray_icon = tauri::include_image!("icons/32x32.png");
            TrayIconBuilder::with_id("main-tray")
                .icon(tray_icon)
                .tooltip("Folio — Click to open")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let handle = tray.app_handle();
                        if handle.get_webview_window("main").is_some() {
                            open_or_focus_main_window(handle);
                        } else if handle.get_webview_window("nano").is_some() {
                            open_or_focus_nano_window(handle);
                        } else {
                            open_or_focus_launcher_window(handle);
                        }
                    }
                })
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => open_or_focus_main_window(app),
                    "nano" => open_or_focus_nano_window(app),
                    "launcher" => open_or_focus_launcher_window(app),
                    "hibernate" => close_all_windows_to_hibernate(app),
                    "quit" => {
                        if let Some(state) = app.try_state::<AppState>() {
                            state.allow_exit.store(true, Ordering::SeqCst);
                        }
                        app.exit(0);
                    }
                    _ => {}
                })
                .build(app)?;

            if startup_for_setup.start_in_tray {
                trim_working_set();
            } else if startup_for_setup.start_nano && !startup_for_setup.force_launcher {
                open_or_focus_nano_window(app.handle());
            } else if startup_for_setup.has_explicit_target && !startup_for_setup.force_launcher {
                open_or_focus_main_window(app.handle());
            } else {
                open_or_focus_launcher_window(app.handle());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            api_info,
            api_nano_info,
            api_switch_workspace,
            api_get_launcher_state,
            api_pick_workspace_folder,
            api_launch_session,
            api_tree,
            api_read_file,
            api_stat_file,
            api_save_file,
            api_create_entry,
            api_rename_entry,
            api_delete_entry,
            api_upload_asset,
            api_search_workspace,
            api_git_status,
            api_git_fetch,
            api_git_pull,
            api_git_push,
            api_git_set_remote,
            api_git_get_config,
            api_git_save_config,
            api_git_init,
            api_git_setup_workspace,
            api_hibernate,
            api_set_hibernate_on_close,
            api_open_external,
            api_open_nano,
            api_open_main_with_file,
            api_nano_set_always_on_top,
            api_nano_set_size,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Folio desktop application");

    app.run(|app_handle, event| {
        if let RunEvent::ExitRequested { api, .. } = event {
            if let Some(state) = app_handle.try_state::<AppState>() {
                if !state.allow_exit.load(Ordering::SeqCst) && state.hibernate_on_close.load(Ordering::SeqCst) {
                    api.prevent_exit();
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::resolve_startup_target;

    #[test]
    fn startup_no_args_prefers_launcher() {
        let parsed = resolve_startup_target(std::iter::empty::<&str>());
        assert!(!parsed.start_in_tray);
        assert!(!parsed.start_nano);
        assert!(!parsed.has_explicit_target);
        assert!(parsed.root.is_none());
    }

    #[test]
    fn startup_root_flag_sets_explicit_target() {
        let dir = std::env::temp_dir();
        let dir_str = dir.to_string_lossy().into_owned();
        let parsed = resolve_startup_target(["--root", &dir_str]);
        assert!(parsed.has_explicit_target);
        assert!(parsed.root.is_some());
        assert!(!parsed.start_nano);
    }

    #[test]
    fn startup_slip_and_tray_flags_parse() {
        let slip = resolve_startup_target(["--slip"]);
        assert!(slip.start_nano);
        assert!(!slip.start_in_tray);

        let tray = resolve_startup_target(["--tray"]);
        assert!(tray.start_in_tray);
    }
}
