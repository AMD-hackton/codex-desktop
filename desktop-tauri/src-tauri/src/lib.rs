#![recursion_limit = "256"]

mod browser;
mod menu;
mod projects;
mod proxy;
mod provider;
mod router;
mod rpc;
mod tray;
mod updater;

use provider::{ProviderConfig, ProviderStatus};
use router::{RouterError, RouterModel, RouterWebModel};
use rpc::Hub;
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::Manager;

const SIDECAR_BIN_NAME: &str = if cfg!(windows) { "codex.exe" } else { "codex" };

fn resolve_codex_bin_with(env_bin: Option<&str>, current_exe: Option<&std::path::Path>) -> String {
    if let Some(explicit) = env_bin.map(str::trim).filter(|value| !value.is_empty()) {
        return explicit.to_string();
    }
    if let Some(exe_dir) = current_exe.and_then(std::path::Path::parent) {
        let bundled = exe_dir.join(SIDECAR_BIN_NAME);
        if bundled.is_file() {
            return bundled.to_string_lossy().into_owned();
        }
    }
    "codex".to_string()
}

fn resolve_codex_bin() -> String {
    let env_bin = std::env::var("CODEX_BIN").ok();
    let current_exe = std::env::current_exe().ok();
    resolve_codex_bin_with(env_bin.as_deref(), current_exe.as_deref())
}

fn resolve_default_cwd_with(
    env_cwd: Option<&str>,
    current_dir: Option<&std::path::Path>,
    home_dir: Option<&str>,
) -> String {
    if let Some(explicit) = env_cwd.map(str::trim).filter(|value| !value.is_empty()) {
        return explicit.to_string();
    }
    if let Some(dir) = current_dir {
        if dir == std::path::Path::new("/") {
            if let Some(home) = home_dir
                .map(str::trim)
                .filter(|value| !value.is_empty() && std::path::Path::new(value).is_dir())
            {
                return home.to_string();
            }
        }
        return dir.to_string_lossy().into_owned();
    }
    ".".to_string()
}

fn resolve_default_cwd() -> String {
    let env_cwd = std::env::var("CODEX_CWD").ok();
    let current_dir = std::env::current_dir().ok();
    let home_dir = std::env::var("USERPROFILE")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| {
            std::env::var("HOME")
                .ok()
                .filter(|value| !value.trim().is_empty())
        });
    resolve_default_cwd_with(
        env_cwd.as_deref(),
        current_dir.as_deref(),
        home_dir.as_deref(),
    )
}

#[tauri::command]
async fn app_start(
    state: tauri::State<'_, Arc<Hub>>,
    channel: Channel<String>,
) -> Result<Value, String> {
    let bin = resolve_codex_bin();
    let cwd = resolve_default_cwd();
    // A configured router/provider is applied as CLI overrides at spawn time;
    // the webview learns about it so it can stop offering the OpenAI catalog.
    let provider = ProviderConfig::load();
    if let Some(ref config) = provider {
        let needs_fetch = provider::router_catalog_needs_bootstrap()
            || config
                .model
                .as_deref()
                .is_some_and(|m| !provider::router_catalog_contains_model(m));
        if needs_fetch {
            if let Some(key) = config.resolved_api_key() {
                if let Ok(models) = router::fetch_models(&config.base_url, &key).await {
                    let _ = provider::sync_router_catalog(&models);
                }
            }
        }
        if let Some(ref model) = config.model {
            let _ = provider::ensure_model_in_router_catalog(model, config.context_length);
        }
    }
    let provider_summary = provider.as_ref().map(|config| {
        json!({
            "id": config.id,
            "name": config.name,
            "model": config.model,
            "contextLength": config.context_length,
            "contextFromEnv": config.context_from_env,
            "autoCompactPercent": config.auto_compact_percent,
        })
    });

    let init = state.start(&bin, &cwd, provider, channel).await?;
    Ok(json!({ "cwd": cwd, "init": init, "provider": provider_summary }))
}

/// Login state for the gate and Settings > Account.
#[tauri::command]
fn provider_status() -> ProviderStatus {
    provider::status()
}

/// `GET {base}/models` against the router, through the system `curl` (the
/// webview cannot: the router's CORS preflight answers 401). Without
/// arguments it uses the configured base URL and the stored key.
#[tauri::command]
async fn provider_list_models(
    base_url: Option<String>,
    api_key: Option<String>,
) -> Result<Vec<RouterModel>, RouterError> {
    let base = base_url
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(provider::default_base_url);
    let key = api_key
        .filter(|value| !value.trim().is_empty())
        .or_else(provider::stored_api_key)
        .ok_or_else(|| RouterError::new("invalid_input", "no API key is stored"))?;
    let models = router::fetch_models(&base, &key).await?;
    let _ = provider::sync_router_catalog(&models);
    Ok(models)
}

/// `GET {base}/models/web` against the router to discover enabled webSearch and webFetch models.
#[tauri::command]
async fn provider_list_web_models(
    base_url: Option<String>,
    api_key: Option<String>,
) -> Result<Vec<RouterWebModel>, RouterError> {
    let base = base_url
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(provider::default_base_url);
    let key = api_key
        .filter(|value| !value.trim().is_empty())
        .or_else(provider::stored_api_key)
        .ok_or_else(|| RouterError::new("invalid_input", "no API key is stored"))?;
    router::fetch_web_models(&base, &key).await
}

/// Validates the key against the router, then stores it (plaintext, mode 0600)
/// together with the default model (the first the router lists). The webview
/// boots the engine afterwards, and `app_start` picks the provider up.
#[tauri::command]
async fn provider_login(api_key: String) -> Result<Value, RouterError> {
    let base = provider::default_base_url();
    let key = api_key.trim().to_string();
    let models = router::fetch_models(&base, &key).await?;
    let (default_model, default_context_length) = models
        .first()
        .map(|first| (first.id.clone(), first.context_length))
        .ok_or_else(|| RouterError::new("bad_response", "the router lists no models"))?;
    let base = router::validate_base_url(&base)?;
    provider::save_login(&base, &key, &default_model, default_context_length)
        .map_err(|message| RouterError::new("storage", message))?;
    let _ = provider::sync_router_catalog(&models);
    Ok(json!({ "status": provider::status(), "models": models }))
}

/// Persists the selected model and its context length so subsequent engine
/// boots apply matching `model` overrides and per-model catalog entries.
#[tauri::command]
fn provider_select_model(
    model: String,
    context_length: Option<u64>,
) -> Result<ProviderStatus, RouterError> {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return Err(RouterError::new("invalid_input", "model cannot be empty"));
    }
    if model.contains('\0') {
        return Err(RouterError::new(
            "invalid_input",
            "model contains a NUL byte",
        ));
    }
    provider::save_selected_model(trimmed, context_length)
        .map_err(|message| RouterError::new("storage", message))?;
    let _ = provider::ensure_model_in_router_catalog(trimmed, context_length);
    Ok(provider::status())
}

/// Persists the user's auto-compact percentage threshold (`50..=90`) and
/// refreshes per-model limits in `desktop-router-catalog.json`.
#[tauri::command]
fn provider_set_auto_compact_percent(percent: u8) -> Result<ProviderStatus, RouterError> {
    if !(50..=90).contains(&percent) {
        return Err(RouterError::new(
            "invalid_input",
            "auto-compact percent must be between 50 and 90",
        ));
    }
    provider::save_auto_compact_percent(percent)
        .map_err(|message| RouterError::new("storage", message))?;
    Ok(provider::status())
}

/// Forgets the stored key and stops the engine. A key supplied through the
/// environment cannot be removed from here.
#[tauri::command]
async fn provider_logout(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<Hub>>,
    browser_state: tauri::State<'_, Arc<browser::BrowserWebviewManager>>,
) -> Result<ProviderStatus, RouterError> {
    if provider::status().source == "environment" {
        return Err(RouterError::new(
            "invalid_input",
            "the API key comes from the environment; unset CODEX_DESKTOP_API_KEY instead",
        ));
    }
    provider::clear_login().map_err(|message| RouterError::new("storage", message))?;
    browser_state.close_all(&app).await;
    state.shutdown().await;
    Ok(provider::status())
}

#[tauri::command]
async fn rpc_request(
    state: tauri::State<'_, Arc<Hub>>,
    method: String,
    params: Option<Value>,
) -> Result<Value, String> {
    // No params member for unit-typed methods (`account/logout`, ...).
    state.request(&method, params).await
}

#[tauri::command]
async fn rpc_respond(
    state: tauri::State<'_, Arc<Hub>>,
    id: Value,
    result: Value,
) -> Result<(), String> {
    state.respond(id, result).await
}

#[tauri::command]
async fn rpc_respond_error(
    state: tauri::State<'_, Arc<Hub>>,
    id: Value,
    code: i64,
    message: String,
) -> Result<(), String> {
    state.respond_error(id, code, &message).await
}

/// Opens the OS folder picker so the user can choose the workspace new chats
/// start in. Resolves to `None` when the dialog is dismissed.
#[tauri::command]
async fn pick_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    // The plugin marshals the dialog onto the main thread and always calls the
    // callback (with `None` on cancel), so the channel cannot be left dangling.
    app.dialog().file().pick_folder(move |folder| {
        let _ = tx.send(folder.map(|entry| entry.to_string()));
    });
    rx.await
        .map_err(|_| "folder picker closed without a result".to_string())
}

/// Opens the OS multi-file picker so the user can attach files to a composer
/// turn. Resolves to an empty list when the dialog is dismissed.
#[tauri::command]
async fn pick_files(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_files(move |files| {
        let paths = files
            .map(|entries| entries.into_iter().map(|entry| entry.to_string()).collect())
            .unwrap_or_default();
        let _ = tx.send(paths);
    });
    rx.await
        .map_err(|_| "file picker closed without a result".to_string())
}

const BLOCKED_OPEN_EXTENSIONS: &[&str] = &[
    "app",
    "appimage",
    "applescript",
    "application",
    "appx",
    "appxbundle",
    "bash",
    "bat",
    "chm",
    "cmd",
    "com",
    "command",
    "cpl",
    "csh",
    "desktop",
    "diagcab",
    "dmg",
    "exe",
    "gadget",
    "hta",
    "img",
    "inetloc",
    "inf",
    "iso",
    "jar",
    "js",
    "jse",
    "ksh",
    "library-ms",
    "lnk",
    "mpkg",
    "msc",
    "msi",
    "msix",
    "msixbundle",
    "msp",
    "pif",
    "pkg",
    "ps1",
    "psd1",
    "psm1",
    "py",
    "pyw",
    "reg",
    "scf",
    "scpt",
    "scptd",
    "scr",
    "searchconnector-ms",
    "settingcontent-ms",
    "sh",
    "terminal",
    "tool",
    "url",
    "vbe",
    "vbs",
    "vhd",
    "vhdx",
    "vsto",
    "webloc",
    "workflow",
    "wsf",
    "wsh",
    "zsh",
];

fn validate_open_path(path: &str, root: Option<&str>) -> Result<std::path::PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("path cannot be empty".to_string());
    }

    let resolved_root = match root {
        Some(raw) => {
            let trimmed_root = raw.trim();
            if trimmed_root.is_empty() {
                return Err("workspace root cannot be empty".to_string());
            }
            Some(
                std::path::Path::new(trimmed_root)
                    .canonicalize()
                    .map_err(|err| {
                        if err.kind() == std::io::ErrorKind::NotFound {
                            format!("workspace root not found: {trimmed_root}")
                        } else {
                            format!("cannot resolve workspace root {trimmed_root}: {err}")
                        }
                    })?,
            )
        }
        None => None,
    };

    let target = std::path::Path::new(trimmed);
    let candidate = match &resolved_root {
        Some(root_path) if target.is_relative() => root_path.join(target),
        _ => target.to_path_buf(),
    };

    // Resolve first so a relative or `..`-laden path (or symlink) cannot
    // smuggle a target past the containment or file-type check.
    let resolved = candidate.canonicalize().map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            format!("not found: {path}")
        } else {
            format!("cannot resolve {path}: {err}")
        }
    })?;

    if let Some(root_path) = &resolved_root {
        if !resolved.starts_with(root_path) {
            return Err("path is outside the active workspace".to_string());
        }
    }

    if !resolved.is_file() {
        return Err(format!("not a regular file: {path}"));
    }

    if let Some(ext) = resolved.extension().and_then(|value| value.to_str()) {
        let lower = ext.to_ascii_lowercase();
        if BLOCKED_OPEN_EXTENSIONS.contains(&lower.as_str()) {
            return Err(format!("refusing to open executable file type .{lower}"));
        }
    }

    Ok(resolved)
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn strip_windows_verbatim_prefix(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("path cannot be empty".to_string());
    }
    if raw.contains('\0') {
        return Err("path contains null byte".to_string());
    }

    let candidate = if raw
        .as_bytes()
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(br"\\?\unc\"))
    {
        let rest = &raw[8..];
        let mut parts = rest.split(['\\', '/']);
        let valid_unc = matches!(
            (parts.next(), parts.next(), parts.next()),
            (Some(server), Some(share), Some(subpath))
                if !server.is_empty() && !share.is_empty() && !subpath.is_empty()
        );
        if !valid_unc {
            return Err(format!("invalid verbatim UNC path: {raw}"));
        }
        format!(r"\\{rest}")
    } else if let Some(after) = raw.strip_prefix(r"\\?\") {
        let bytes = after.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'\\'
        {
            if bytes.len() == 3 {
                return Err(format!("path has no file name: {raw}"));
            }
            after.to_string()
        } else if after.is_empty() {
            return Err(format!("invalid verbatim path: {raw}"));
        } else {
            // Keep other `\\?\` shapes (such as volume GUID paths) verbatim.
            raw.to_string()
        }
    } else {
        raw.to_string()
    };

    let mut parts = candidate.split(['\\', '/']).peekable();
    while let Some(part) = parts.next() {
        let is_last = parts.peek().is_none();
        if is_last {
            if part.is_empty() {
                return Err(format!("path has no file name: {raw}"));
            }
            if part.ends_with('.') || part.ends_with(' ') {
                return Err(format!(
                    "refusing to open path with trailing dot or space in file name: {raw}"
                ));
            }
        } else if !part.is_empty()
            && part != "."
            && part != ".."
            && (part.ends_with('.') || part.ends_with(' '))
        {
            return Err(format!(
                "refusing to open path with trailing dot or space in component: {raw}"
            ));
        }
    }

    Ok(candidate)
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn shell_friendly_path(resolved: &std::path::Path) -> Result<std::ffi::OsString, String> {
    let Some(raw_name) = resolved.file_name() else {
        return Err(format!("path has no file name: {}", resolved.display()));
    };
    let file_name = raw_name.to_str().ok_or_else(|| {
        format!(
            "cannot represent file name as UTF-8: {}",
            resolved.display()
        )
    })?;
    if file_name.ends_with('.') || file_name.ends_with(' ') {
        return Err(format!(
            "refusing to open path with trailing dot or space in file name: {}",
            resolved.display()
        ));
    }
    let raw = resolved
        .to_str()
        .ok_or_else(|| format!("cannot represent path as UTF-8: {}", resolved.display()))?;
    strip_windows_verbatim_prefix(raw).map(std::ffi::OsString::from)
}

#[cfg(target_os = "windows")]
fn shell_execute_open_wide(target: &std::ffi::OsStr) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut core::ffi::c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    let operation: Vec<u16> = "open\0".encode_utf16().collect();
    let mut file: Vec<u16> = target.encode_wide().collect();
    file.push(0);

    // SW_SHOWNORMAL = 1; Win32 returns an HINSTANCE > 32 on success.
    let code = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            operation.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if (code as usize) <= 32 {
        return Err(format!(
            "cannot open {} (ShellExecuteW code {code})",
            target.to_string_lossy()
        ));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
pub(crate) fn open_resolved_windows(resolved: &std::path::Path) -> Result<(), String> {
    let shell_path = shell_friendly_path(resolved)?;
    shell_execute_open_wide(&shell_path)
}

/// Hands a validated external `http://` or `https://` URL to the OS default browser.
#[tauri::command]
fn open_external_url(caller: tauri::Webview, url: String) -> Result<(), String> {
    if caller.label() != "main" {
        return Err("open_external_url may only be invoked from main".to_string());
    }
    let validated = browser::validate_external_http_url(&url)?;
    let parsed = tauri::Url::parse(&validated).map_err(|err| err.to_string())?;
    let final_url = parsed.to_string();

    #[cfg(target_os = "windows")]
    {
        shell_execute_open_wide(std::ffi::OsStr::new(&final_url))
    }

    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = std::process::Command::new("open");
        command.arg(&final_url);
        command
    };

    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = {
        let mut command = std::process::Command::new("xdg-open");
        command.arg(&final_url);
        command
    };

    #[cfg(not(target_os = "windows"))]
    {
        command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        let child = command
            .spawn()
            .map_err(|err| format!("cannot open {final_url}: {err}"))?;
        std::thread::spawn(move || {
            let mut child = child;
            let _ = child.wait();
        });
        Ok(())
    }
}

/// Hands a workspace file to the OS default handler. The split-view browser
/// lists real files but has no editor of its own, so a click must not be inert.
#[tauri::command]
fn open_path(path: String, root: Option<String>) -> Result<(), String> {
    let resolved = validate_open_path(&path, root.as_deref())?;

    #[cfg(target_os = "windows")]
    {
        open_resolved_windows(&resolved)
    }

    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = std::process::Command::new("open");
        command.arg("--").arg(&resolved);
        command
    };

    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = {
        let mut command = std::process::Command::new("xdg-open");
        command.arg(&resolved);
        command
    };

    #[cfg(not(target_os = "windows"))]
    {
        command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        let child = command
            .spawn()
            .map_err(|err| format!("cannot open {path}: {err}"))?;
        std::thread::spawn(move || {
            let mut child = child;
            let _ = child.wait();
        });
        Ok(())
    }
}

pub fn run() {
    let tray_flags = tray::load_initial_flags();
    let setup_tray_flags = tray_flags.clone();

    tauri::Builder::default()
        .setup(move |app| {
            // Under `feature = "unstable"`, Tauri builds the main window with
            // `WebviewKind::WindowChild`, which skips initial undecorated
            // resize-border attachment until `SetResizable(true)` fires.
            if let Some(win) = app.get_window("main") {
                let _ = win.set_resizable(true);
            }
            tray::install_tray(app.handle(), &setup_tray_flags);
            Ok(())
        })
        // The menu is the desktop app's own File/Edit/View/Help bar. Every
        // custom item emits a `desktop://…` event that the webview listens for;
        // the predefined Edit items work without any JS involvement.
        .menu(menu::build_menu)
        .plugin(tauri_plugin_dialog::init())
        .manage(Arc::new(Hub::new()))
        .manage(Arc::new(browser::BrowserWebviewManager::new()))
        .manage(tray_flags)
        .invoke_handler(tauri::generate_handler![
            app_start,
            rpc_request,
            rpc_respond,
            rpc_respond_error,
            open_path,
            open_external_url,
            pick_folder,
            pick_files,
            projects::workspace_projects,
            provider_status,
            provider_list_models,
            provider_list_web_models,
            provider_login,
            provider_logout,
            provider_select_model,
            provider_set_auto_compact_percent,
            tray::desktop_tray_status,
            tray::desktop_set_keep_in_menu_bar,
            tray::desktop_close_window,
            tray::desktop_quit,
            updater::desktop_updater_info,
            updater::desktop_updater_check,
            updater::desktop_updater_download,
            updater::desktop_updater_install,
            browser::browser_webview_supported,
            browser::browser_webview_sync,
            browser::browser_webview_reload,
            browser::browser_webview_close
        ])
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if window
                        .state::<Arc<tray::TrayRuntimeFlags>>()
                        .should_hide_on_close()
                    {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
                tauri::WindowEvent::Destroyed => {
                    let hub = window.state::<Arc<Hub>>().inner().clone();
                    let browser_state = window
                        .state::<Arc<browser::BrowserWebviewManager>>()
                        .inner()
                        .clone();
                    let app = window.app_handle().clone();
                    tauri::async_runtime::spawn(async move {
                        browser_state.close_all(&app).await;
                        hub.shutdown().await;
                    });
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build Codex Desktop")
        .run(|app, event| match event {
            tauri::RunEvent::ExitRequested { api, code, .. } => {
                if app
                    .state::<Arc<tray::TrayRuntimeFlags>>()
                    .should_prevent_implicit_exit(code)
                {
                    api.prevent_exit();
                }
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                tray::restore_main_window(app);
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn scratch_dir(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("codex-open-path-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    #[test]
    fn allows_regular_file_inside_workspace_root() {
        let root = scratch_dir("allow");
        let file = root.join("notes.md");
        fs::write(&file, "# hi\n").unwrap();

        let resolved = validate_open_path(file.to_str().unwrap(), Some(root.to_str().unwrap()))
            .expect("regular file inside workspace should pass");
        assert_eq!(resolved, file.canonicalize().unwrap());

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn rejects_empty_and_whitespace_paths() {
        for empty in ["", "   ", "\t\n"] {
            let err = validate_open_path(empty, None).unwrap_err();
            assert!(
                err.contains("empty"),
                "expected empty error for {empty:?}: {err}"
            );
        }
    }

    #[test]
    fn rejects_empty_and_whitespace_workspace_roots() {
        let root = scratch_dir("empty-root");
        let file = root.join("notes.md");
        fs::write(&file, "# hi\n").unwrap();

        for empty_root in ["", "   ", "\t\n"] {
            let err = validate_open_path(file.to_str().unwrap(), Some(empty_root)).unwrap_err();
            assert!(
                err.contains("workspace root cannot be empty"),
                "expected empty workspace root error for {empty_root:?}: {err}"
            );
        }

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn resolves_relative_path_against_workspace_root() {
        let root = scratch_dir("relative");
        let subdir = root.join("src");
        fs::create_dir_all(&subdir).unwrap();
        let file = subdir.join("notes.md");
        fs::write(&file, "# relative\n").unwrap();

        let resolved = validate_open_path("src/notes.md", Some(root.to_str().unwrap()))
            .expect("relative path should resolve against workspace root");
        assert_eq!(resolved, file.canonicalize().unwrap());

        let missing_root = root.join("nonexistent-root");
        let root_err =
            validate_open_path("notes.md", Some(missing_root.to_str().unwrap())).unwrap_err();
        assert!(
            root_err.contains("workspace root not found"),
            "unexpected missing root error: {root_err}"
        );

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn rejects_outside_workspace_and_traversal() {
        let base = scratch_dir("outside");
        let ws = base.join("ws");
        let outside = base.join("secret.txt");
        fs::create_dir_all(&ws).unwrap();
        fs::write(&outside, "secret").unwrap();

        let traversal = ws.join("..").join("secret.txt");
        let err = validate_open_path(traversal.to_str().unwrap(), Some(ws.to_str().unwrap()))
            .unwrap_err();
        assert!(err.contains("outside"), "unexpected error: {err}");

        let rel_err = validate_open_path("../secret.txt", Some(ws.to_str().unwrap())).unwrap_err();
        assert!(rel_err.contains("outside"), "unexpected error: {rel_err}");

        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn rejects_executable_extensions_and_directories() {
        assert!(
            BLOCKED_OPEN_EXTENSIONS.windows(2).all(|w| w[0] < w[1]),
            "BLOCKED_OPEN_EXTENSIONS must remain sorted and deduplicated"
        );

        let root = scratch_dir("blocked");
        for name in [
            "run.bat",
            "run.exe",
            "run.EXE",
            "foo.png.exe",
            "run.ps1",
            "run.sh",
            "app.appimage",
            "shortcut.desktop",
            "disk.dmg",
            "pkg.msix",
            "tool.py",
            "link.url",
            "drive.vhd",
            "clip.webloc",
        ] {
            let file = root.join(name);
            fs::write(&file, "echo hi").unwrap();
            let err = validate_open_path(file.to_str().unwrap(), Some(root.to_str().unwrap()))
                .unwrap_err();
            assert!(
                err.contains("executable"),
                "expected executable error for {name}: {err}"
            );
        }

        let dir_err =
            validate_open_path(root.to_str().unwrap(), Some(root.to_str().unwrap())).unwrap_err();
        assert!(
            dir_err.contains("regular file"),
            "unexpected dir error: {dir_err}"
        );

        let missing_err = validate_open_path(
            root.join("missing.txt").to_str().unwrap(),
            Some(root.to_str().unwrap()),
        )
        .unwrap_err();
        assert!(
            missing_err.contains("not found"),
            "unexpected missing error: {missing_err}"
        );

        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_escaping_workspace_root() {
        let base = scratch_dir("symlink-outside");
        let ws = base.join("ws");
        let outside = base.join("secret.txt");
        fs::create_dir_all(&ws).unwrap();
        fs::write(&outside, "secret").unwrap();

        let link = ws.join("escape.txt");
        std::os::unix::fs::symlink(&outside, &link).unwrap();

        let err = validate_open_path("escape.txt", Some(ws.to_str().unwrap())).unwrap_err();
        assert!(err.contains("outside"), "unexpected error: {err}");

        fs::remove_dir_all(&base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_targeting_blocked_extension() {
        let root = scratch_dir("symlink-exec");
        let script = root.join("payload.sh");
        fs::write(&script, "#!/bin/sh\necho hi\n").unwrap();

        let link = root.join("readme.txt");
        std::os::unix::fs::symlink(&script, &link).unwrap();

        let err = validate_open_path("readme.txt", Some(root.to_str().unwrap())).unwrap_err();
        assert!(err.contains("executable"), "unexpected error: {err}");

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn strips_windows_verbatim_prefixes_and_rejects_trailing_dot_or_space() {
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\C:\ws\file.txt").unwrap(),
            r"C:\ws\file.txt"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\c:\ws\file.txt").unwrap(),
            r"c:\ws\file.txt"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\UNC\srv\sh\f.txt").unwrap(),
            r"\\srv\sh\f.txt"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\Volume{1234}\ws\file.txt").unwrap(),
            r"\\?\Volume{1234}\ws\file.txt"
        );
        assert_eq!(
            shell_friendly_path(std::path::Path::new(r"\\?\C:\ws\file.txt")).unwrap(),
            std::ffi::OsString::from(r"C:\ws\file.txt")
        );

        for invalid in [
            "",
            r"\\?\",
            r"\\?\C:\",
            r"\\?\UNC\",
            r"\\?\UNC\srv",
            r"\\?\UNC\srv\sh",
            r"\\?\UNC\srv\sh\",
            r"\\?\C:\ws\evil.exe.",
            r"\\?\C:\ws\evil.exe ",
            r"\\?\UNC\srv\sh\evil.exe.",
            r"\\?\UNC\srv\sh\evil.exe ",
            r"C:\ws\evil.exe.",
            r"C:\ws\evil.exe ",
            r"\\?\C:\ws\dir.\file.txt",
            "C:\\ws\\bad\0.txt",
        ] {
            assert!(
                strip_windows_verbatim_prefix(invalid).is_err(),
                "expected error for {invalid:?}"
            );
        }

        assert!(shell_friendly_path(std::path::Path::new(r"\\?\C:\ws\evil.exe.")).is_err());
        assert!(shell_friendly_path(std::path::Path::new(r"\\?\C:\ws\evil.exe ")).is_err());
    }

    #[test]
    fn provider_select_model_rejects_invalid_model_names() {
        for bad in ["", "   ", "\t\n", "gpt\0-5", " bad\0 "] {
            let err = provider_select_model(bad.to_string(), Some(128_000)).unwrap_err();
            assert_eq!(err.code, "invalid_input", "for {bad:?}: {err}");
        }
    }

    #[test]
    fn provider_set_auto_compact_percent_rejects_out_of_range_values() {
        for bad in [0_u8, 10, 49, 91, 100, 255] {
            let err = provider_set_auto_compact_percent(bad).unwrap_err();
            assert_eq!(err.code, "invalid_input", "for {bad}: {err}");
        }
    }

    #[test]
    fn resolve_codex_bin_prefers_non_empty_env_override() {
        let root = scratch_dir("codex-bin-override");
        let exe = root.join("codex-desktop");
        let sibling = root.join(SIDECAR_BIN_NAME);
        fs::write(&sibling, "").unwrap();

        assert_eq!(
            resolve_codex_bin_with(Some("/custom/codex"), Some(&exe)),
            "/custom/codex"
        );
        assert_eq!(
            resolve_codex_bin_with(Some("  /custom/codex  "), Some(&exe)),
            "/custom/codex"
        );

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn resolve_codex_bin_uses_sibling_sidecar_when_env_missing_or_blank() {
        let root = scratch_dir("codex-bin-sibling");
        let exe = root.join("codex-desktop");
        let sibling = root.join(SIDECAR_BIN_NAME);
        fs::write(&sibling, "").unwrap();
        let expected = sibling.to_string_lossy().into_owned();

        for env_bin in [None, Some(""), Some("   \t\n")] {
            assert_eq!(
                resolve_codex_bin_with(env_bin, Some(&exe)),
                expected,
                "for env_bin={env_bin:?}"
            );
        }

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn resolve_codex_bin_falls_back_to_path_when_sibling_missing() {
        let root = scratch_dir("codex-bin-missing");
        let exe = root.join("codex-desktop");

        assert_eq!(resolve_codex_bin_with(None, Some(&exe)), "codex");
        assert_eq!(resolve_codex_bin_with(Some("  "), Some(&exe)), "codex");
        assert_eq!(resolve_codex_bin_with(None, None), "codex");

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn resolve_default_cwd_prefers_override_preserves_dir_and_falls_back_from_root() {
        let home = scratch_dir("default-cwd-home");
        let work = scratch_dir("default-cwd-work");
        let home_str = home.to_str().unwrap();
        let missing_home = home.join("missing");

        assert_eq!(
            resolve_default_cwd_with(
                Some("  /custom/workspace  "),
                Some(std::path::Path::new("/")),
                Some(home_str),
            ),
            "/custom/workspace"
        );

        for empty_env in [None, Some(""), Some("  \t\n")] {
            assert_eq!(
                resolve_default_cwd_with(empty_env, Some(&work), Some(home_str)),
                work.to_string_lossy().into_owned()
            );
        }

        assert_eq!(
            resolve_default_cwd_with(None, Some(std::path::Path::new("/")), Some(home_str)),
            home_str
        );
        assert_eq!(
            resolve_default_cwd_with(
                None,
                Some(std::path::Path::new("/")),
                Some(missing_home.to_str().unwrap()),
            ),
            "/"
        );
        assert_eq!(
            resolve_default_cwd_with(None, Some(std::path::Path::new("/")), Some("   ")),
            "/"
        );
        assert_eq!(
            resolve_default_cwd_with(None, Some(std::path::Path::new("/")), None),
            "/"
        );
        assert_eq!(resolve_default_cwd_with(None, None, Some(home_str)), ".");

        fs::remove_dir_all(&home).unwrap();
        fs::remove_dir_all(&work).unwrap();
    }
}
