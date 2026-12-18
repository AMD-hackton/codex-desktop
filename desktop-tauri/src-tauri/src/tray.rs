//! Native System Tray / Menu Bar lifecycle & background execution control.
//!
//! When **"Keep in menu bar"** (`keepInMenuBar`, default `true`) is enabled and
//! a system tray host is available, closing the `"main"` window hides it instead
//! of terminating the process, keeping scheduled automations and running agent
//! turns active in the background until explicitly exited via the tray menu
//! (**Exit Codex Desktop**) or **File → Quit** (`CmdOrCtrl+Q`).
//!
//! Pure-`std` flags, JSON persistence helpers, and unit tests live above the
//! `#[cfg(not(tray_standalone))]` gate so `rustc --edition 2021 --test --cfg tray_standalone`
//! can verify them without GTK/WebKit headers or Tauri crates.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

pub const DEFAULT_KEEP_IN_MENU_BAR: bool = true;
pub const SHELL_SETTINGS_FILENAME: &str = "desktop-shell.json";
pub const TRAY_ICON_ID: &str = "main-tray";
static SHELL_TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Shared runtime flags governing window-close interception, tray visibility,
/// and implicit-exit prevention across window/app event handlers.
pub struct TrayRuntimeFlags {
    keep_in_menu_bar: AtomicBool,
    tray_available: AtomicBool,
    quitting: AtomicBool,
}

impl TrayRuntimeFlags {
    pub fn new(keep_in_menu_bar: bool) -> Self {
        Self {
            keep_in_menu_bar: AtomicBool::new(keep_in_menu_bar),
            tray_available: AtomicBool::new(false),
            quitting: AtomicBool::new(false),
        }
    }

    pub fn keep_in_menu_bar(&self) -> bool {
        self.keep_in_menu_bar.load(Ordering::Acquire)
    }

    pub fn set_keep_in_menu_bar(&self, enabled: bool) {
        self.keep_in_menu_bar.store(enabled, Ordering::Release);
    }

    pub fn tray_available(&self) -> bool {
        self.tray_available.load(Ordering::Acquire)
    }

    pub fn set_tray_available(&self, available: bool) {
        self.tray_available.store(available, Ordering::Release);
    }

    pub fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::Acquire)
    }

    pub fn begin_quit(&self) {
        self.quitting.store(true, Ordering::Release);
    }

    /// Returns `true` when closing `"main"` should hide to the tray rather than
    /// destroying the window and shutting down the sidecar.
    pub fn should_hide_on_close(&self) -> bool {
        self.keep_in_menu_bar() && self.tray_available() && !self.is_quitting()
    }

    /// Returns `true` when an implicit exit (`code == None`) should be prevented
    /// so the tray keeps the application alive with zero open windows.
    pub fn should_prevent_implicit_exit(&self, code: Option<i32>) -> bool {
        code.is_none() && self.should_hide_on_close()
    }
}

fn decode_json_string_at(bytes: &[u8], start_quote_idx: usize) -> Option<(String, usize)> {
    if bytes.get(start_quote_idx) != Some(&b'"') {
        return None;
    }
    let mut out = String::new();
    let mut i = start_quote_idx + 1;
    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b'"' {
            return Some((out, i + 1));
        }
        if ch == b'\\' {
            i += 1;
            let esc = *bytes.get(i)?;
            match esc {
                b'"' => out.push('"'),
                b'\\' => out.push('\\'),
                b'/' => out.push('/'),
                b'b' => out.push('\x08'),
                b'f' => out.push('\x0c'),
                b'n' => out.push('\n'),
                b'r' => out.push('\r'),
                b't' => out.push('\t'),
                _ => out.push(esc as char),
            }
            i += 1;
            continue;
        }
        if let Ok(rest) = std::str::from_utf8(&bytes[i..]) {
            if let Some(c) = rest.chars().next() {
                out.push(c);
                i += c.len_utf8();
                continue;
            }
        }
        return None;
    }
    None
}

/// Parses `"keepInMenuBar": <true|false>` from `desktop-shell.json` without
/// external JSON dependencies so standalone tests stay dependency-free.
pub fn parse_keep_in_menu_bar_json(raw: &str) -> Option<bool> {
    let bytes = raw.as_bytes();
    let mut i = 0;
    let mut brace_depth: usize = 0;

    while i < bytes.len() {
        match bytes[i] {
            b'{' => {
                brace_depth += 1;
                i += 1;
            }
            b'}' => {
                brace_depth = brace_depth.saturating_sub(1);
                i += 1;
            }
            b'"' => {
                let (key, after_key) = decode_json_string_at(bytes, i)?;
                let mut cursor = after_key;
                while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                    cursor += 1;
                }
                if brace_depth == 1 && key == "keepInMenuBar" && bytes.get(cursor) == Some(&b':') {
                    cursor += 1;
                    while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                        cursor += 1;
                    }
                    let rest = raw.get(cursor..)?;
                    if let Some(after_true) = rest.strip_prefix("true") {
                        let boundary = after_true
                            .chars()
                            .next()
                            .is_none_or(|c| c.is_ascii_whitespace() || c == ',' || c == '}');
                        if boundary {
                            return Some(true);
                        }
                    } else if let Some(after_false) = rest.strip_prefix("false") {
                        let boundary = after_false
                            .chars()
                            .next()
                            .is_none_or(|c| c.is_ascii_whitespace() || c == ',' || c == '}');
                        if boundary {
                            return Some(false);
                        }
                    }
                    return None;
                }
                i = after_key;
            }
            _ => i += 1,
        }
    }
    None
}

pub fn format_shell_settings_json(keep_in_menu_bar: bool) -> String {
    format!("{{\n  \"keepInMenuBar\": {keep_in_menu_bar}\n}}\n")
}

fn skip_json_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

fn skip_json_string(bytes: &[u8], start: usize) -> Option<usize> {
    if bytes.get(start) != Some(&b'"') {
        return None;
    }
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => return Some(i + 1),
            b'\\' => {
                i += 1;
                if i >= bytes.len() {
                    return None;
                }
                i += 1;
            }
            b if b < 0x20 => return None,
            _ => i += 1,
        }
    }
    None
}

fn skip_json_value(bytes: &[u8], start: usize) -> Option<usize> {
    let i = skip_json_ws(bytes, start);
    let first = *bytes.get(i)?;
    match first {
        b'"' => skip_json_string(bytes, i),
        b'{' | b'[' => {
            let mut depth = 0usize;
            let mut cur = i;
            while cur < bytes.len() {
                match bytes[cur] {
                    b'"' => {
                        cur = skip_json_string(bytes, cur)?;
                    }
                    b'{' | b'[' => {
                        depth += 1;
                        cur += 1;
                    }
                    b'}' | b']' => {
                        depth = depth.checked_sub(1)?;
                        cur += 1;
                        if depth == 0 {
                            return Some(cur);
                        }
                    }
                    _ => cur += 1,
                }
            }
            None
        }
        _ => {
            let mut cur = i;
            while cur < bytes.len() {
                let b = bytes[cur];
                if b.is_ascii_whitespace() || matches!(b, b',' | b'}' | b']') {
                    break;
                }
                cur += 1;
            }
            (cur > i).then_some(cur)
        }
    }
}

pub fn upsert_keep_in_menu_bar_json(raw: &str, enabled: bool) -> String {
    let bytes = raw.as_bytes();
    let mut cur = skip_json_ws(bytes, 0);
    if bytes.get(cur) != Some(&b'{') {
        return format_shell_settings_json(enabled);
    }
    cur = skip_json_ws(bytes, cur + 1);

    let mut value_span: Option<(usize, usize)> = None;
    let mut has_entries = false;
    let close_brace: usize;

    loop {
        if bytes.get(cur) == Some(&b'}') {
            close_brace = cur;
            cur = skip_json_ws(bytes, cur + 1);
            if cur != bytes.len() {
                return format_shell_settings_json(enabled);
            }
            break;
        }
        let Some((key, after_key)) = decode_json_string_at(bytes, cur) else {
            return format_shell_settings_json(enabled);
        };
        cur = skip_json_ws(bytes, after_key);
        if bytes.get(cur) != Some(&b':') {
            return format_shell_settings_json(enabled);
        }
        let val_start = skip_json_ws(bytes, cur + 1);
        let Some(val_end) = skip_json_value(bytes, val_start) else {
            return format_shell_settings_json(enabled);
        };
        has_entries = true;
        if key == "keepInMenuBar" && value_span.is_none() {
            value_span = Some((val_start, val_end));
        }
        cur = skip_json_ws(bytes, val_end);
        match bytes.get(cur) {
            Some(&b',') => {
                cur = skip_json_ws(bytes, cur + 1);
                if bytes.get(cur) == Some(&b'}') {
                    return format_shell_settings_json(enabled);
                }
            }
            Some(&b'}') => {}
            _ => return format_shell_settings_json(enabled),
        }
    }

    if let Some((start, end)) = value_span {
        return format!("{}{enabled}{}", &raw[..start], &raw[end..]);
    }
    if !has_entries {
        return format_shell_settings_json(enabled);
    }
    let prefix = raw[..close_brace].trim_end();
    format!("{prefix},\n  \"keepInMenuBar\": {enabled}\n}}\n")
}

pub fn load_keep_in_menu_bar_from_dirs(dirs: &[PathBuf]) -> bool {
    for dir in dirs {
        let path = dir.join(SHELL_SETTINGS_FILENAME);
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Some(val) = parse_keep_in_menu_bar_json(&raw) {
                return val;
            }
        }
    }
    DEFAULT_KEEP_IN_MENU_BAR
}

fn write_shell_settings_at(path: &Path, enabled: bool) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("invalid shell settings path {}", path.display()))?;
    fs::create_dir_all(parent)
        .map_err(|err| format!("failed to create {}: {err}", parent.display()))?;

    let body = match fs::read_to_string(path) {
        Ok(existing) => upsert_keep_in_menu_bar_json(&existing, enabled),
        Err(err)
            if matches!(
                err.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::InvalidData
            ) =>
        {
            format_shell_settings_json(enabled)
        }
        Err(err) => return Err(format!("failed to read {}: {err}", path.display())),
    };

    let pid = std::process::id();
    let mut created: Option<(PathBuf, fs::File)> = None;
    for _ in 0..128 {
        let seq = SHELL_TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp = parent.join(format!(".desktop-shell.{pid}.{seq}.tmp"));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&tmp) {
            Ok(file) => {
                created = Some((tmp, file));
                break;
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("failed to create {}: {err}", tmp.display())),
        }
    }
    let Some((tmp, mut file)) = created else {
        return Err(format!(
            "failed to allocate temporary shell settings file in {}",
            parent.display()
        ));
    };

    if let Err(err) = file
        .write_all(body.as_bytes())
        .and_then(|()| file.sync_all())
    {
        drop(file);
        let _ = fs::remove_file(&tmp);
        return Err(format!("failed to write {}: {err}", tmp.display()));
    }
    drop(file);

    #[cfg(windows)]
    #[allow(clippy::permissions_set_readonly_false)]
    if let Ok(meta) = fs::symlink_metadata(path) {
        let mut perms = meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = fs::set_permissions(path, perms);
        }
    }

    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("failed to write {}: {err}", path.display()));
    }
    Ok(())
}

pub fn save_keep_in_menu_bar_to_dirs(dirs: &[PathBuf], enabled: bool) -> Result<(), String> {
    if dirs.is_empty() {
        return Ok(());
    }
    for dir in dirs {
        let existing = dir.join(SHELL_SETTINGS_FILENAME);
        if existing.is_file() {
            if write_shell_settings_at(&existing, enabled).is_ok() {
                return Ok(());
            }
        }
    }
    let mut last_err: Option<String> = None;
    for dir in dirs {
        let target = dir.join(SHELL_SETTINGS_FILENAME);
        match write_shell_settings_at(&target, enabled) {
            Ok(()) => return Ok(()),
            Err(err) => last_err = Some(err),
        }
    }
    Err(last_err.unwrap_or_else(|| "no writable shell settings directory".to_string()))
}

#[cfg(not(tray_standalone))]
use crate::browser::BrowserWebviewManager;
#[cfg(not(tray_standalone))]
use crate::rpc::Hub;
#[cfg(not(tray_standalone))]
use serde::Serialize;
#[cfg(not(tray_standalone))]
use std::sync::Arc;
#[cfg(not(tray_standalone))]
use tauri::menu::{MenuBuilder, MenuEvent, MenuItem, MenuItemBuilder};
#[cfg(not(tray_standalone))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
#[cfg(not(tray_standalone))]
use tauri::{AppHandle, Emitter, Manager, Wry};

#[cfg(not(tray_standalone))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopTrayStatus {
    pub keep_in_menu_bar: bool,
    pub tray_available: bool,
}

#[cfg(not(tray_standalone))]
pub fn load_initial_flags() -> Arc<TrayRuntimeFlags> {
    let dirs = crate::provider::candidate_homes();
    let keep = load_keep_in_menu_bar_from_dirs(&dirs);
    Arc::new(TrayRuntimeFlags::new(keep))
}

#[cfg(not(tray_standalone))]
pub fn restore_main_window(app: &AppHandle) {
    if let Some(win) = app.get_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

#[cfg(not(tray_standalone))]
pub fn request_app_exit(app: &AppHandle) {
    if let Some(flags) = app.try_state::<Arc<TrayRuntimeFlags>>() {
        flags.begin_quit();
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(browser_state) = handle.try_state::<Arc<BrowserWebviewManager>>() {
            browser_state.inner().close_all(&handle).await;
        }
        if let Some(hub) = handle.try_state::<Arc<Hub>>() {
            hub.inner().shutdown().await;
        }
        handle.exit(0);
    });
}

#[cfg(not(tray_standalone))]
fn tray_emitting_item(
    app: &AppHandle,
    id: &str,
    label: &str,
    event_name: Option<&'static str>,
) -> tauri::Result<MenuItem<Wry>> {
    let handle = app.clone();
    MenuItemBuilder::with_id(id, label)
        .handler(move |_item: &MenuItem<Wry>, _event: MenuEvent| {
            restore_main_window(&handle);
            if let Some(ev) = event_name {
                let _ = handle.emit(ev, ());
            }
        })
        .build(app)
}

#[cfg(not(tray_standalone))]
pub fn install_tray(app: &AppHandle, flags: &Arc<TrayRuntimeFlags>) {
    let build_result: tauri::Result<()> = (|| {
        let open_item = tray_emitting_item(app, "tray-open", "Open Codex Desktop", None)?;
        let new_chat_item = tray_emitting_item(
            app,
            "tray-new-chat",
            "New Chat",
            Some("desktop://new-chat"),
        )?;
        let tasks_item = tray_emitting_item(
            app,
            "tray-tasks",
            "Tasks & Automations",
            Some("desktop://open-tasks"),
        )?;
        let settings_item = tray_emitting_item(
            app,
            "tray-settings",
            "Settings…",
            Some("desktop://settings"),
        )?;

        let quit_handle = app.clone();
        let exit_item = MenuItemBuilder::with_id("tray-exit", "Exit Codex Desktop")
            .handler(move |_item: &MenuItem<Wry>, _event: MenuEvent| {
                request_app_exit(&quit_handle);
            })
            .build(app)?;

        let menu = MenuBuilder::new(app)
            .item(&open_item)
            .item(&new_chat_item)
            .item(&tasks_item)
            .item(&settings_item)
            .separator()
            .item(&exit_item)
            .build()?;

        let mut builder = TrayIconBuilder::with_id(TRAY_ICON_ID)
            .menu(&menu)
            .tooltip("Codex Desktop")
            .autosave_name("com.codex.desktop.tray")
            .show_menu_on_left_click(false)
            .on_tray_icon_event(|tray, event| match event {
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
                | TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                } => {
                    restore_main_window(tray.app_handle());
                }
                _ => {}
            });

        if let Some(icon) = app.default_window_icon() {
            builder = builder.icon(icon.clone());
        }

        let tray = builder.build(app)?;
        flags.set_tray_available(true);
        let _ = tray.set_visible(flags.keep_in_menu_bar());
        Ok(())
    })();

    if let Err(err) = build_result {
        eprintln!("[tray] failed to initialize system tray: {err}");
    }
}

#[cfg(not(tray_standalone))]
#[tauri::command]
pub fn desktop_tray_status(flags: tauri::State<'_, Arc<TrayRuntimeFlags>>) -> DesktopTrayStatus {
    DesktopTrayStatus {
        keep_in_menu_bar: flags.keep_in_menu_bar(),
        tray_available: flags.tray_available(),
    }
}

#[cfg(not(tray_standalone))]
#[tauri::command]
pub fn desktop_set_keep_in_menu_bar(
    app: AppHandle,
    flags: tauri::State<'_, Arc<TrayRuntimeFlags>>,
    enabled: bool,
) -> Result<DesktopTrayStatus, String> {
    let dirs = crate::provider::candidate_homes();
    if !dirs.is_empty() {
        save_keep_in_menu_bar_to_dirs(&dirs, enabled)?;
    }
    flags.set_keep_in_menu_bar(enabled);
    if let Some(tray) = app.tray_by_id(TRAY_ICON_ID) {
        let _ = tray.set_visible(enabled);
    }
    if !enabled {
        if let Some(win) = app.get_window("main") {
            if !win.is_visible().unwrap_or(true) {
                restore_main_window(&app);
            }
        }
    }
    Ok(DesktopTrayStatus {
        keep_in_menu_bar: flags.keep_in_menu_bar(),
        tray_available: flags.tray_available(),
    })
}

#[cfg(not(tray_standalone))]
#[tauri::command]
pub fn desktop_close_window(
    app: AppHandle,
    flags: tauri::State<'_, Arc<TrayRuntimeFlags>>,
) -> Result<bool, String> {
    let Some(win) = app.get_window("main") else {
        return Ok(false);
    };
    if flags.should_hide_on_close() {
        win.hide().map_err(|err| err.to_string())?;
        Ok(true)
    } else {
        win.close().map_err(|err| err.to_string())?;
        Ok(false)
    }
}

#[cfg(not(tray_standalone))]
#[tauri::command]
pub fn desktop_quit(app: AppHandle) {
    request_app_exit(&app);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("codex-tray-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    #[test]
    fn parses_and_formats_shell_settings_json() {
        assert_eq!(parse_keep_in_menu_bar_json(r#"{"keepInMenuBar":true}"#), Some(true));
        assert_eq!(parse_keep_in_menu_bar_json("{\n  \"other\": 123,\n  \"keepInMenuBar\"\t:\n  false\n}\n"), Some(false));
        assert_eq!(parse_keep_in_menu_bar_json(r#"{"notkeepInMenuBar":false}"#), None);
        assert_eq!(parse_keep_in_menu_bar_json(r#"{"keepInMenuBar":"false"}"#), None);
        assert_eq!(parse_keep_in_menu_bar_json(r#"{"nested":{"keepInMenuBar":false}}"#), None);
        assert_eq!(parse_keep_in_menu_bar_json("{}"), None);
        assert_eq!(parse_keep_in_menu_bar_json("not json"), None);

        for val in [true, false] {
            let encoded = format_shell_settings_json(val);
            assert_eq!(parse_keep_in_menu_bar_json(&encoded), Some(val));
        }
    }

    #[test]
    fn write_shell_settings_preserves_existing_keys_and_writes_atomically() {
        let root = scratch_dir("preserve");
        let path = root.join(SHELL_SETTINGS_FILENAME);

        // Existing object without keepInMenuBar retains all existing keys (including nested braces/strings).
        fs::write(
            &path,
            "{\n  \"customFlag\": true,\n  \"note\": \"hello}\",\n  \"nested\": { \"keepInMenuBar\": true }\n}\n",
        )
        .unwrap();
        write_shell_settings_at(&path, false).unwrap();
        let after_insert = fs::read_to_string(&path).unwrap();
        assert_eq!(parse_keep_in_menu_bar_json(&after_insert), Some(false));
        assert!(after_insert.contains("\"customFlag\": true"), "{after_insert}");
        assert!(after_insert.contains("\"note\": \"hello}\""), "{after_insert}");
        assert!(
            after_insert.contains("\"nested\": { \"keepInMenuBar\": true }"),
            "{after_insert}"
        );

        // Updating existing keepInMenuBar replaces only its top-level value and keeps unrelated keys.
        write_shell_settings_at(&path, true).unwrap();
        let after_update = fs::read_to_string(&path).unwrap();
        assert_eq!(parse_keep_in_menu_bar_json(&after_update), Some(true));
        assert!(after_update.contains("\"customFlag\": true"), "{after_update}");
        assert!(after_update.contains("\"note\": \"hello}\""), "{after_update}");

        // Malformed or non-object files fall back cleanly to valid settings JSON.
        fs::write(&path, "not valid json").unwrap();
        write_shell_settings_at(&path, false).unwrap();
        let after_corrupt = fs::read_to_string(&path).unwrap();
        assert_eq!(parse_keep_in_menu_bar_json(&after_corrupt), Some(false));

        // Atomic write leaves no stray temporary files.
        for entry in fs::read_dir(&root).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            assert!(!name.ends_with(".tmp"), "unexpected temp file: {name}");
        }

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn loads_and_saves_keep_in_menu_bar_across_candidate_dirs() {
        assert!(load_keep_in_menu_bar_from_dirs(&[]));

        let root = scratch_dir("dirs");
        let primary = root.join("primary");
        let secondary = root.join("secondary");
        fs::create_dir_all(&primary).unwrap();
        fs::create_dir_all(&secondary).unwrap();

        // Missing file defaults to true.
        assert!(load_keep_in_menu_bar_from_dirs(&[primary.clone(), secondary.clone()]));

        // Falls back to secondary when primary has no file.
        write_shell_settings_at(&secondary.join(SHELL_SETTINGS_FILENAME), false).unwrap();
        assert!(!load_keep_in_menu_bar_from_dirs(&[primary.clone(), secondary.clone()]));

        // Primary overrides secondary once present.
        write_shell_settings_at(&primary.join(SHELL_SETTINGS_FILENAME), true).unwrap();
        assert!(load_keep_in_menu_bar_from_dirs(&[primary.clone(), secondary.clone()]));

        // Saving updates primary when existing file sits there.
        save_keep_in_menu_bar_to_dirs(&[primary.clone(), secondary.clone()], false).unwrap();
        assert!(!load_keep_in_menu_bar_from_dirs(&[primary.clone()]));

        // Empty dirs is a benign no-op.
        save_keep_in_menu_bar_to_dirs(&[], true).unwrap();

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn runtime_flags_gate_hide_on_close_and_implicit_exit() {
        let flags = TrayRuntimeFlags::new(true);
        assert!(!flags.should_hide_on_close());
        assert!(!flags.should_prevent_implicit_exit(None));

        flags.set_tray_available(true);
        assert!(flags.should_hide_on_close());
        assert!(flags.should_prevent_implicit_exit(None));
        assert!(!flags.should_prevent_implicit_exit(Some(0)));

        flags.set_keep_in_menu_bar(false);
        assert!(!flags.should_hide_on_close());
        assert!(!flags.should_prevent_implicit_exit(None));

        flags.set_keep_in_menu_bar(true);
        assert!(flags.should_hide_on_close());

        flags.begin_quit();
        assert!(!flags.should_hide_on_close());
        assert!(!flags.should_prevent_implicit_exit(None));
    }
}
