#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod workspace;

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use workspace::{
    build_tree, create_entry, delete_entry, display_path, read_file, read_raw_asset, rename_entry, save_file,
    search_workspace_files, stat_file, to_posix_rel, upload_asset, ApiError, AssetUploadResponse, CreateResponse,
    DeleteResponse, FileReadResponse, FileStatResponse, RenameResponse, SaveResponse, SearchHit, TreeNode,
};

struct AppState {
    root: Mutex<PathBuf>,
    initial_file: Mutex<Option<String>>,
    nano_file: Mutex<Option<String>>,
    hibernate_on_close: AtomicBool,
    allow_exit: AtomicBool,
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

fn default_workspace_root() -> PathBuf {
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
    let known = PathBuf::from(r"E:\EdgeAI_Learning");
    if known.join("outline.md").is_file() {
        return known;
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn resolve_startup_target<I, S>(args: I) -> (Option<PathBuf>, Option<String>, bool, bool)
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut start_in_tray = false;
    let mut start_nano = false;
    let mut picked_root: Option<PathBuf> = None;
    let mut picked_file: Option<String> = None;

    for raw in args {
        let s = raw.as_ref().trim();
        if s.is_empty() {
            continue;
        }
        if s == "--tray" || s == "--minimized" {
            start_in_tray = true;
            continue;
        }
        if s == "--nano" {
            start_nano = true;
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
                picked_root = Some(canon_root);
                picked_file = rel;
                break;
            }
        } else if candidate.is_dir() {
            let canon_root = std::fs::canonicalize(&candidate).unwrap_or(candidate);
            picked_root = Some(canon_root);
            break;
        }
    }

    (picked_root, picked_file, start_in_tray, start_nano)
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
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }

    let Ok(win) = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Markdown Work")
        .inner_size(1280.0, 820.0)
        .min_inner_size(860.0, 560.0)
        .center()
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
    if let Some(win) = app.get_webview_window("nano") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }

    let Ok(win) = WebviewWindowBuilder::new(app, "nano", WebviewUrl::App("nano.html".into()))
        .title("Nano Shorthand — Markdown Work")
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

fn close_all_windows_to_hibernate(app: &AppHandle) {
    for label in ["main", "nano"] {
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
fn api_switch_workspace(state: State<'_, AppState>, root_path: String) -> Result<WorkspaceResponse, String> {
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
    Ok(WorkspaceResponse {
        root: display_path(&canon),
        root_name: root_name_of(&canon),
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
    let (arg_root, arg_file, start_in_tray, start_nano) = resolve_startup_target(std::env::args().skip(1));
    let initial_root = arg_root.unwrap_or_else(default_workspace_root);
    let initial_root_canon = std::fs::canonicalize(&initial_root).unwrap_or(initial_root);

    let (main_init_file, nano_init_file) = if start_nano {
        (None, arg_file)
    } else {
        (arg_file, None)
    };

    let app_state = AppState {
        root: Mutex::new(initial_root_canon),
        initial_file: Mutex::new(main_init_file),
        nano_file: Mutex::new(nano_init_file),
        hibernate_on_close: AtomicBool::new(true),
        allow_exit: AtomicBool::new(false),
    };

    let app = tauri::Builder::default()
        .manage(app_state)
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let (new_root, new_file, wants_tray, wants_nano) = resolve_startup_target(argv.iter().skip(1));
            if let Some(state) = app.try_state::<AppState>() {
                if let Some(ref r) = new_root {
                    if let Ok(mut guard) = state.root.lock() {
                        *guard = r.clone();
                    }
                }
                let root_now = state.root.lock().map(|g| display_path(&g)).unwrap_or_default();
                if wants_nano {
                    if new_file.is_some() {
                        if let Ok(mut guard) = state.nano_file.lock() {
                            *guard = new_file.clone();
                        }
                    }
                    if let Some(win) = app.get_webview_window("nano") {
                        let _ = win.emit(
                            "nano-open-target",
                            OpenTargetEvent {
                                root: root_now,
                                file: new_file,
                            },
                        );
                    }
                } else {
                    if new_file.is_some() {
                        if let Ok(mut guard) = state.initial_file.lock() {
                            *guard = new_file.clone();
                        }
                    }
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.emit(
                            "desktop-open-target",
                            OpenTargetEvent {
                                root: root_now,
                                file: new_file,
                            },
                        );
                    }
                }
            }
            if !wants_tray {
                if wants_nano {
                    open_or_focus_nano_window(app);
                } else {
                    open_or_focus_main_window(app);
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
            let show_item = MenuItem::with_id(app, "show", "打开 Markdown Work 主窗口", true, None::<&str>)?;
            let nano_item = MenuItem::with_id(app, "nano", "打开 Nano 速记窗", true, None::<&str>)?;
            let hibernate_item = MenuItem::with_id(app, "hibernate", "休眠全部窗口（释放内存）", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "彻底退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &nano_item, &hibernate_item, &sep, &quit_item])?;

            let tray_icon = tauri::include_image!("icons/32x32.png");
            TrayIconBuilder::with_id("main-tray")
                .icon(tray_icon)
                .tooltip("Markdown Work（点击打开）")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        open_or_focus_main_window(tray.app_handle());
                    }
                })
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => open_or_focus_main_window(app),
                    "nano" => open_or_focus_nano_window(app),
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

            if start_in_tray {
                trim_working_set();
            } else if start_nano {
                open_or_focus_nano_window(app.handle());
            } else {
                open_or_focus_main_window(app.handle());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            api_info,
            api_nano_info,
            api_switch_workspace,
            api_tree,
            api_read_file,
            api_stat_file,
            api_save_file,
            api_create_entry,
            api_rename_entry,
            api_delete_entry,
            api_upload_asset,
            api_search_workspace,
            api_hibernate,
            api_set_hibernate_on_close,
            api_open_external,
            api_open_nano,
            api_open_main_with_file,
            api_nano_set_always_on_top,
            api_nano_set_size,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Markdown Work desktop application");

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
