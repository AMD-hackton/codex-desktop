//! Native application menu for Codex Desktop.
//!
//! `lib.rs` installs this with `tauri::Builder::menu(menu::build_menu)`.
//! Activation is handled here:
//! every custom item emits a `desktop://…` event that the webview listens for
//! (for example with `listen` from `@tauri-apps/api/event`), so no
//! `on_menu_event` handler is required on the Rust side. The only exception is
//! **Quit**, which calls `AppHandle::exit` directly — the app has no webview
//! state to hand the decision to.
//!
//! Item ids are stable and documented; submenu ids are `file`, `edit`, `view`
//! and `help` (with `app` prepended on macOS so macOS does not swallow `File`).
//!
//! | item id          | label          | accelerator         | effect                     |
//! | ---------------- | -------------- | ------------------- | -------------------------- |
//! | `new-chat`       | New Chat       | `CmdOrCtrl+N`       | emit `desktop://new-chat`  |
//! | `settings`       | Settings…      | `CmdOrCtrl+,`       | emit `desktop://settings`  |
//! | `quit`           | Quit           | `CmdOrCtrl+Q`       | `AppHandle::exit(0)`       |
//! | `toggle-sidebar` | Toggle Sidebar | `CmdOrCtrl+B`       | emit `desktop://toggle-sidebar` |
//! | `toggle-panel`   | Toggle Panel   | `CmdOrCtrl+Shift+B` | emit `desktop://toggle-panel`   |
//! | `reload`         | Reload         | `CmdOrCtrl+R`       | emit `desktop://reload`    |
//! | `check-updates`  | Check for Updates… | —               | emit `desktop://check-updates` |
//! | `about`          | About Codex    | —                   | emit `desktop://about`     |
//!
//! The Edit menu uses `PredefinedMenuItem`, so the standard editing shortcuts
//! and the webview's native undo/redo/cut/copy/paste behaviour are wired by the
//! platform. Note that Tauri marks predefined Undo/Redo as unsupported on
//! Windows and Linux; the items are still valid menu entries there.

use tauri::menu::{
    Menu, MenuBuilder, MenuEvent, MenuItem, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder,
};
use tauri::{AppHandle, Emitter, Wry};

/// Submenu ids in display order for the native application menu bar.
///
/// macOS promotes the first submenu to the Application menu, so `"app"`
/// precedes `"file"` there.
#[cfg_attr(not(test), allow(dead_code))]
pub fn menu_submenu_ids(is_macos: bool) -> &'static [&'static str] {
    if is_macos {
        &["app", "file", "edit", "view", "help"]
    } else {
        &["file", "edit", "view", "help"]
    }
}

/// Build a custom item that emits `event` to every webview when activated.
///
/// Ids and event names are passed by the caller so each item in [`build_menu`]
/// reads as one line of the spec table.
fn emitting_item(
    app: &AppHandle,
    id: &str,
    text: &str,
    accelerator: Option<&str>,
    event: &'static str,
) -> tauri::Result<MenuItem<Wry>> {
    let mut builder = MenuItemBuilder::with_id(id, text);
    if let Some(accelerator) = accelerator {
        builder = builder.accelerator(accelerator);
    }

    let handle = app.clone();
    builder
        .handler(move |_item: &MenuItem<Wry>, _event: MenuEvent| {
            // The only realistic failure is a webview that is already gone while
            // the app is shutting down, and a native menu callback has no UI
            // surface to report it from.
            let _ = handle.emit(event, ());
        })
        .build(app)
}

/// Build the full application menu bar.
///
/// The caller owns the returned menu; this function performs no side effects
/// beyond registering item handlers with the app's menu manager.
pub fn build_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let new_chat = emitting_item(
        app,
        "new-chat",
        "New Chat",
        Some("CmdOrCtrl+N"),
        "desktop://new-chat",
    )?;
    let settings = emitting_item(
        app,
        "settings",
        "Settings…",
        Some("CmdOrCtrl+,"),
        "desktop://settings",
    )?;

    // A custom item rather than `PredefinedMenuItem::quit` so the accelerator
    // can be set (predefined items take no accelerator). Calling
    // `request_app_exit` marks quitting, shuts down the browser/engine cleanly,
    // and exits even when "Keep in menu bar" is active.
    let quit = {
        let handle = app.clone();
        MenuItemBuilder::with_id("quit", "Quit")
            .accelerator("CmdOrCtrl+Q")
            .handler(move |_item: &MenuItem<Wry>, _event: MenuEvent| {
                crate::tray::request_app_exit(&handle);
            })
            .build(app)?
    };

    #[cfg(target_os = "macos")]
    let file = SubmenuBuilder::with_id(app, "file", "File")
        .item(&new_chat)
        .build()?;
    #[cfg(not(target_os = "macos"))]
    let file = SubmenuBuilder::with_id(app, "file", "File")
        .item(&new_chat)
        .item(&settings)
        .separator()
        .item(&quit)
        .build()?;

    let edit = SubmenuBuilder::with_id(app, "edit", "Edit")
        .item(&PredefinedMenuItem::undo(app, None)?)
        .item(&PredefinedMenuItem::redo(app, None)?)
        .item(&PredefinedMenuItem::separator(app)?)
        .item(&PredefinedMenuItem::cut(app, None)?)
        .item(&PredefinedMenuItem::copy(app, None)?)
        .item(&PredefinedMenuItem::paste(app, None)?)
        .item(&PredefinedMenuItem::select_all(app, None)?)
        .build()?;

    let toggle_sidebar = emitting_item(
        app,
        "toggle-sidebar",
        "Toggle Sidebar",
        Some("CmdOrCtrl+B"),
        "desktop://toggle-sidebar",
    )?;
    let toggle_panel = emitting_item(
        app,
        "toggle-panel",
        "Toggle Panel",
        Some("CmdOrCtrl+Shift+B"),
        "desktop://toggle-panel",
    )?;
    let reload = emitting_item(
        app,
        "reload",
        "Reload",
        Some("CmdOrCtrl+R"),
        "desktop://reload",
    )?;

    let view = SubmenuBuilder::with_id(app, "view", "View")
        .item(&toggle_sidebar)
        .item(&toggle_panel)
        .separator()
        .item(&reload)
        .build()?;

    let check_updates = emitting_item(
        app,
        "check-updates",
        "Check for Updates…",
        None,
        "desktop://check-updates",
    )?;
    let about = emitting_item(app, "about", "About Codex", None, "desktop://about")?;

    #[cfg(target_os = "macos")]
    let help = SubmenuBuilder::with_id(app, "help", "Help")
        .item(&check_updates)
        .build()?;
    #[cfg(not(target_os = "macos"))]
    let help = SubmenuBuilder::with_id(app, "help", "Help")
        .item(&check_updates)
        .separator()
        .item(&about)
        .build()?;

    #[cfg(target_os = "macos")]
    {
        let app_menu = SubmenuBuilder::with_id(app, "app", "Codex Desktop")
            .item(&about)
            .separator()
            .item(&settings)
            .separator()
            .item(&PredefinedMenuItem::hide(app, None)?)
            .item(&PredefinedMenuItem::hide_others(app, None)?)
            .item(&PredefinedMenuItem::show_all(app, None)?)
            .separator()
            .item(&quit)
            .build()?;

        MenuBuilder::new(app)
            .item(&app_menu)
            .item(&file)
            .item(&edit)
            .item(&view)
            .item(&help)
            .build()
    }

    #[cfg(not(target_os = "macos"))]
    {
        MenuBuilder::new(app)
            .item(&file)
            .item(&edit)
            .item(&view)
            .item(&help)
            .build()
    }
}

#[cfg(test)]
mod tests {
    use super::menu_submenu_ids;

    #[test]
    fn macos_menu_prepends_app_submenu_before_file() {
        assert_eq!(
            menu_submenu_ids(true),
            &["app", "file", "edit", "view", "help"]
        );
    }

    #[test]
    fn non_macos_menu_starts_with_file_submenu() {
        assert_eq!(menu_submenu_ids(false), &["file", "edit", "view", "help"]);
    }
}
