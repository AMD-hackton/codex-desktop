mod menu;
mod projects;
mod provider;
mod rpc;

use provider::ProviderConfig;
use rpc::Hub;
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::Manager;

#[tauri::command]
async fn app_start(
    state: tauri::State<'_, Arc<Hub>>,
    channel: Channel<String>,
) -> Result<Value, String> {
    let bin = std::env::var("CODEX_BIN").unwrap_or_else(|_| "codex".to_string());
    let cwd = std::env::var("CODEX_CWD").unwrap_or_else(|_| {
        std::env::current_dir()
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_else(|_| ".".to_string())
    });
    // A configured router/provider is applied as CLI overrides at spawn time;
    // the webview learns about it so it can stop offering the OpenAI catalog.
    let provider = ProviderConfig::load();
    let provider_summary = provider.as_ref().map(|config| {
        json!({
            "id": config.id,
            "name": config.name,
            "model": config.model,
        })
    });

    let init = state.start(&bin, &cwd, provider, channel).await?;
    Ok(json!({ "cwd": cwd, "init": init, "provider": provider_summary }))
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

/// Hands a workspace file to the OS default handler. The split-view browser
/// lists real files but has no editor of its own, so a click must not be inert.
#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    let target = std::path::Path::new(&path);
    if !target.exists() {
        return Err(format!("not found: {path}"));
    }
    // Resolve first so a relative or `..`-laden path cannot smuggle a target
    // past the existence check.
    let resolved = target
        .canonicalize()
        .map_err(|err| format!("cannot resolve {path}: {err}"))?
        .to_string_lossy()
        .into_owned();

    #[cfg(target_os = "windows")]
    let mut command = {
        // `start` is a cmd builtin; the empty argument is the window title.
        let mut command = std::process::Command::new("cmd");
        command.arg("/C").arg("start").arg("").arg(&resolved);
        command
    };

    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = std::process::Command::new("open");
        command.arg(&resolved);
        command
    };

    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = {
        let mut command = std::process::Command::new("xdg-open");
        command.arg(&resolved);
        command
    };

    command
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("cannot open {path}: {err}"))
}

pub fn run() {
    tauri::Builder::default()
        // The menu is the desktop app's own File/Edit/View/Help bar. Every
        // custom item emits a `desktop://…` event that the webview listens for;
        // the predefined Edit items work without any JS involvement.
        .menu(menu::build_menu)
        .plugin(tauri_plugin_dialog::init())
        .manage(Arc::new(Hub::new()))
        .invoke_handler(tauri::generate_handler![
            app_start,
            rpc_request,
            rpc_respond,
            rpc_respond_error,
            open_path,
            pick_folder,
            projects::workspace_projects
        ])
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                let hub = window.state::<Arc<Hub>>().inner().clone();
                tauri::async_runtime::spawn(async move {
                    hub.shutdown().await;
                });
            }
        })
        .run(tauri::generate_context!())
        .expect("failed to run Codex Desktop");
}
