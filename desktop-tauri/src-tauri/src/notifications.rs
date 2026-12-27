//! Cross-platform native desktop notifications for Codex Desktop.
//!
//! Pure-`std` text sanitization, XML escaping, rate limiting, OS command argument
//! construction, OS dispatch helpers, and unit tests live above
//! `#[cfg(not(notifications_standalone))]` so
//! `rustc --edition 2021 --test --cfg notifications_standalone src/notifications.rs`
//! verifies them without Tauri or WebKit headers.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const TITLE_MAX_CHARS: usize = 100;
pub const BODY_MAX_CHARS: usize = 280;
pub const DEDUP_COOLDOWN_MS: u64 = 1500;
pub const MAX_RATE_LIMIT_ENTRIES: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(notifications_standalone), derive(serde::Deserialize))]
#[cfg_attr(not(notifications_standalone), serde(rename_all = "camelCase"))]
pub struct DesktopNotificationRequest {
    pub title: String,
    pub body: String,
    pub only_when_unfocused: Option<bool>,
    pub tag: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(notifications_standalone), derive(serde::Serialize))]
#[cfg_attr(not(notifications_standalone), serde(rename_all = "camelCase"))]
pub struct DesktopNotificationResult {
    pub delivered: bool,
    pub skipped_reason: Option<String>,
    pub backend: String,
}

fn is_bidi_control(c: char) -> bool {
    matches!(
        c,
        '\u{202A}'..='\u{202E}'
            | '\u{2066}'..='\u{2069}'
            | '\u{200E}'
            | '\u{200F}'
            | '\u{061C}'
    )
}

/// Sanitizes notification text by replacing `\r`/`\n`/`\t` with spaces,
/// stripping C0/C1/DEL and Unicode bidi control characters, collapsing
/// consecutive whitespace, trimming ends, and truncating at UTF-8 char
/// boundaries with a trailing ellipsis (`…`).
pub fn sanitize_notification_text(raw: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }

    let mut normalized = String::with_capacity(raw.len().min(max_chars.saturating_mul(4).saturating_add(4)));
    let mut prev_space = false;

    for c in raw.chars() {
        if matches!(c, '\r' | '\n' | '\t') {
            if !normalized.is_empty() && !prev_space {
                normalized.push(' ');
                prev_space = true;
            }
            continue;
        }
        if c.is_control() || is_bidi_control(c) {
            continue;
        }
        if c.is_whitespace() {
            if !normalized.is_empty() && !prev_space {
                normalized.push(' ');
                prev_space = true;
            }
            continue;
        }
        normalized.push(c);
        prev_space = false;
    }

    if prev_space {
        normalized.pop();
    }

    if normalized.chars().count() <= max_chars {
        return normalized;
    }

    let keep = max_chars.saturating_sub(1);
    let mut truncated: String = normalized.chars().take(keep).collect();
    let trimmed_len = truncated.trim_end().len();
    truncated.truncate(trimmed_len);
    truncated.push('…');
    truncated
}

/// Escapes XML special characters for Windows toast payload templates.
#[allow(dead_code)]
pub fn xml_escape_for_toast(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(c),
        }
    }
    out
}

/// Thread-safe bounded cooldown limiter that suppresses duplicate notifications.
pub struct NotificationRateLimiter {
    cooldown: Duration,
    max_entries: usize,
    seen: Mutex<HashMap<String, Instant>>,
}

impl NotificationRateLimiter {
    pub fn new() -> Self {
        Self::with_config(
            Duration::from_millis(DEDUP_COOLDOWN_MS),
            MAX_RATE_LIMIT_ENTRIES,
        )
    }

    pub fn with_config(cooldown: Duration, max_entries: usize) -> Self {
        Self {
            cooldown,
            max_entries,
            seen: Mutex::new(HashMap::new()),
        }
    }

    /// Returns `true` if `key` may be delivered at `now` and records it;
    /// returns `false` if `key` was allowed within `cooldown`.
    pub fn should_allow(&self, key: &str, now: Instant) -> bool {
        if self.max_entries == 0 {
            return true;
        }

        let mut seen = self.seen.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(&prev) = seen.get(key) {
            if now.saturating_duration_since(prev) < self.cooldown {
                return false;
            }
            seen.insert(key.to_string(), now);
            return true;
        }

        if seen.len() >= self.max_entries {
            seen.retain(|_, &mut ts| now.saturating_duration_since(ts) < self.cooldown);
            while seen.len() >= self.max_entries {
                let oldest_key = seen
                    .iter()
                    .min_by_key(|(_, &ts)| ts)
                    .map(|(k, _)| k.clone());
                match oldest_key {
                    Some(k) => {
                        seen.remove(&k);
                    }
                    None => break,
                }
            }
        }

        seen.insert(key.to_string(), now);
        true
    }
}

impl Default for NotificationRateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

/// Builds a collision-resistant deduplication key from an optional tag or the
/// length-prefixed title and body pair.
pub fn build_dedup_key(tag: Option<&str>, title: &str, body: &str) -> String {
    if let Some(clean_tag) = tag.map(str::trim).filter(|t| !t.is_empty()) {
        format!("tag:{clean_tag}")
    } else {
        format!("msg:{}:{title}\0{body}", title.len())
    }
}

/// Builds `osascript` arguments so title and body are passed via `argv` and
/// never interpolated into AppleScript source.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn macos_osascript_args(title: &str, body: &str) -> Vec<String> {
    vec![
        "-e".to_string(),
        "on run argv".to_string(),
        "-e".to_string(),
        "display notification (item 2 of argv) with title (item 1 of argv)".to_string(),
        "-e".to_string(),
        "end run".to_string(),
        "--".to_string(),
        title.to_string(),
        body.to_string(),
    ]
}

/// Builds `notify-send` arguments for Linux desktop notifications.
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
pub fn linux_notify_send_args<'a>(title: &'a str, body: &'a str) -> [&'a str; 4] {
    ["--app-name=Codex Desktop", "--", title, body]
}

#[cfg(any(unix, target_os = "windows"))]
#[cfg_attr(notifications_standalone, allow(dead_code))]
fn spawn_and_reap(command: &mut std::process::Command) -> std::io::Result<()> {
    use std::process::Stdio;

    let child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    std::thread::spawn(move || {
        let mut child = child;
        let _ = child.wait();
    });
    Ok(())
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const WINDOWS_TOAST_SCRIPT: &str = concat!(
    "$ErrorActionPreference = 'Stop'; ",
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; ",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null; ",
    "$title = [System.Security.SecurityElement]::Escape([string]$env:CODEX_NOTIFY_TITLE); ",
    "$body = [System.Security.SecurityElement]::Escape([string]$env:CODEX_NOTIFY_BODY); ",
    "$xml = [Windows.Data.Xml.Dom.XmlDocument]::new(); ",
    "$xml.LoadXml('<toast><visual><binding template=\"ToastText02\"><text id=\"1\">' + $title + '</text><text id=\"2\">' + $body + '</text></binding></visual></toast>'); ",
    "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml); ",
    "try { ",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('com.codex.desktop').Show($toast); ",
    "} catch { ",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($toast); ",
    "}"
);

/// Dispatches an OS-native notification asynchronously without blocking on UI
/// dismissal, reaping the helper process on a detached thread.
#[cfg_attr(notifications_standalone, allow(dead_code))]
pub fn dispatch_os_notification(title: &str, body: &str) -> DesktopNotificationResult {
    #[cfg(target_os = "macos")]
    {
        let mut command = std::process::Command::new("osascript");
        command.args(macos_osascript_args(title, body));
        return match spawn_and_reap(&mut command) {
            Ok(()) => DesktopNotificationResult {
                delivered: true,
                skipped_reason: None,
                backend: "osascript".to_string(),
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => DesktopNotificationResult {
                delivered: false,
                skipped_reason: Some("osascript_unavailable".to_string()),
                backend: "osascript".to_string(),
            },
            Err(_) => DesktopNotificationResult {
                delivered: false,
                skipped_reason: Some("spawn_failed".to_string()),
                backend: "osascript".to_string(),
            },
        };
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut command = std::process::Command::new("notify-send");
        command.args(linux_notify_send_args(title, body));
        return match spawn_and_reap(&mut command) {
            Ok(()) => DesktopNotificationResult {
                delivered: true,
                skipped_reason: None,
                backend: "notify-send".to_string(),
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => DesktopNotificationResult {
                delivered: false,
                skipped_reason: Some("notify_send_unavailable".to_string()),
                backend: "notify-send".to_string(),
            },
            Err(_) => DesktopNotificationResult {
                delivered: false,
                skipped_reason: Some("spawn_failed".to_string()),
                backend: "notify-send".to_string(),
            },
        };
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;

        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut command = std::process::Command::new("powershell.exe");
        command
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                WINDOWS_TOAST_SCRIPT,
            ])
            .env("CODEX_NOTIFY_TITLE", title)
            .env("CODEX_NOTIFY_BODY", body)
            .creation_flags(CREATE_NO_WINDOW);
        return match spawn_and_reap(&mut command) {
            Ok(()) => DesktopNotificationResult {
                delivered: true,
                skipped_reason: None,
                backend: "windows-toast".to_string(),
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => DesktopNotificationResult {
                delivered: false,
                skipped_reason: Some("powershell_unavailable".to_string()),
                backend: "windows-toast".to_string(),
            },
            Err(_) => DesktopNotificationResult {
                delivered: false,
                skipped_reason: Some("spawn_failed".to_string()),
                backend: "windows-toast".to_string(),
            },
        };
    }

    #[cfg(not(any(target_os = "macos", unix, target_os = "windows")))]
    {
        let _ = (title, body);
        DesktopNotificationResult {
            delivered: false,
            skipped_reason: Some("unsupported_platform".to_string()),
            backend: "none".to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_collapses_whitespace_and_strips_control_and_bidi_chars() {
        assert_eq!(
            sanitize_notification_text("  hello\r\n\t  world\t\n ", 100),
            "hello world"
        );
        // C0, DEL, C1, and vertical tab/form feed control chars are stripped.
        assert_eq!(
            sanitize_notification_text("a\x00\x07\x0b\x0c\x1fb\x7fc\u{0080}\u{0085}\u{009f}d", 100),
            "abcd"
        );
        // Spaces surrounding stripped control chars still collapse cleanly.
        assert_eq!(
            sanitize_notification_text(" \x00 alpha \x1b[ \u{202E} beta \u{2066} ", 100),
            "alpha [ beta"
        );
        // All Unicode bidi controls covered by the policy are removed.
        let bidi = "\u{202A}\u{202B}\u{202C}\u{202D}\u{202E}\u{2066}\u{2067}\u{2068}\u{2069}\u{200E}\u{200F}\u{061C}";
        assert_eq!(
            sanitize_notification_text(&format!("ok{bidi}done"), 100),
            "okdone"
        );
    }

    #[test]
    fn sanitize_truncates_utf8_safely_and_handles_zero_max() {
        assert_eq!(sanitize_notification_text("hello", 0), "");
        assert_eq!(sanitize_notification_text("hello", 1), "…");
        assert_eq!(sanitize_notification_text("a", 1), "a");
        assert_eq!(sanitize_notification_text("ab cd ef", 5), "ab c…");
        assert_eq!(sanitize_notification_text("ab ef", 4), "ab…");

        // Multi-byte emoji and Indonesian text stay on valid UTF-8 char boundaries.
        let emoji_input = "🚀✅ Selesai membangun proyek!";
        let truncated_emoji = sanitize_notification_text(emoji_input, 10);
        assert_eq!(truncated_emoji, "🚀✅ Selesa…");
        assert_eq!(truncated_emoji.chars().count(), 10);

        let id_text = "Pembaruan berhasil — tidak ada kesalahan pada berkas";
        let truncated_id = sanitize_notification_text(id_text, 19);
        assert_eq!(truncated_id, "Pembaruan berhasil…");
        assert_eq!(truncated_id.chars().count(), 19);
        let truncated_id_trim = sanitize_notification_text(id_text, 20);
        assert_eq!(truncated_id_trim, "Pembaruan berhasil…");
        assert!(truncated_id_trim.chars().count() <= 20);
    }

    #[test]
    fn xml_escape_escapes_all_toast_special_chars_once() {
        assert_eq!(
            xml_escape_for_toast(r#"<text a="1" b='2'>A & B</text>"#),
            "&lt;text a=&quot;1&quot; b=&apos;2&apos;&gt;A &amp; B&lt;/text&gt;"
        );
        assert_eq!(xml_escape_for_toast("plain 123"), "plain 123");
        assert_eq!(xml_escape_for_toast("&amp;"), "&amp;amp;");
    }

    #[test]
    fn rate_limiter_dedups_expires_and_evicts_at_capacity() {
        let base = Instant::now();
        let limiter = NotificationRateLimiter::with_config(Duration::from_millis(1500), 2);

        assert!(limiter.should_allow("a", base));
        assert!(!limiter.should_allow("a", base + Duration::from_millis(1499)));
        assert!(limiter.should_allow("a", base + Duration::from_millis(1500)));

        // Re-check within new cooldown after refresh.
        assert!(!limiter.should_allow("a", base + Duration::from_millis(2000)));
        assert!(limiter.should_allow("b", base + Duration::from_millis(2100)));

        // At capacity (2 entries: a@1500, b@2100); inserting "c" evicts oldest ("a").
        assert!(limiter.should_allow("c", base + Duration::from_millis(2200)));
        {
            let map = limiter.seen.lock().unwrap();
            assert_eq!(map.len(), 2);
            assert!(!map.contains_key("a"));
            assert!(map.contains_key("b"));
            assert!(map.contains_key("c"));
        }

        // Expired entries are pruned before inserting once past cooldown.
        assert!(limiter.should_allow("d", base + Duration::from_millis(3650)));
        {
            let map = limiter.seen.lock().unwrap();
            assert_eq!(map.len(), 2);
            assert!(!map.contains_key("b"));
            assert!(map.contains_key("c"));
            assert!(map.contains_key("d"));
        }

        // Default constructor uses configured constants.
        let default_limiter = NotificationRateLimiter::new();
        assert_eq!(
            default_limiter.cooldown,
            Duration::from_millis(DEDUP_COOLDOWN_MS)
        );
        assert_eq!(default_limiter.max_entries, MAX_RATE_LIMIT_ENTRIES);
        assert_eq!(TITLE_MAX_CHARS, 100);
        assert_eq!(BODY_MAX_CHARS, 280);

        // Zero capacity never stores entries or panics.
        let zero_limiter = NotificationRateLimiter::with_config(Duration::from_secs(10), 0);
        assert!(zero_limiter.should_allow("x", base));
        assert!(zero_limiter.seen.lock().unwrap().is_empty());
    }

    #[test]
    fn build_dedup_key_prefers_tag_and_prevents_collisions() {
        assert_eq!(build_dedup_key(Some("job-1"), "T", "B"), "tag:job-1");
        assert_eq!(build_dedup_key(Some("  "), "T", "B"), build_dedup_key(None, "T", "B"));
        assert_ne!(
            build_dedup_key(None, "A\0B", "C"),
            build_dedup_key(None, "A", "B\0C")
        );
        assert_ne!(
            build_dedup_key(Some("msg:1:A\0B"), "X", "Y"),
            build_dedup_key(None, "A", "B")
        );
    }

    #[test]
    fn macos_osascript_args_keeps_payloads_strictly_in_argv() {
        let title = "Done \"now\" \\ $(whoami)\nline2";
        let body = "Body 'quoted' & end run; do shell script \"id\"";
        let args = macos_osascript_args(title, body);

        assert_eq!(
            args,
            vec![
                "-e",
                "on run argv",
                "-e",
                "display notification (item 2 of argv) with title (item 1 of argv)",
                "-e",
                "end run",
                "--",
                title,
                body,
            ]
        );
        // Script source itself never contains attacker-controlled title/body text.
        assert!(!args[3].contains("whoami"));
        assert!(!args[3].contains("do shell script"));
        // Exercise struct definitions in standalone tests to keep types checked.
        let req = DesktopNotificationRequest {
            title: title.to_string(),
            body: body.to_string(),
            only_when_unfocused: Some(true),
            tag: Some("t".to_string()),
        };
        assert_eq!(req.only_when_unfocused, Some(true));
        let res = DesktopNotificationResult {
            delivered: false,
            skipped_reason: Some("test".to_string()),
            backend: "none".to_string(),
        };
        assert!(!res.delivered);
    }

    #[test]
    fn windows_toast_and_linux_notify_send_use_expected_app_ids() {
        assert!(WINDOWS_TOAST_SCRIPT.contains("CreateToastNotifier('com.codex.desktop')"));
        assert!(WINDOWS_TOAST_SCRIPT.contains(
            r"CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe')"
        ));
        assert!(WINDOWS_TOAST_SCRIPT.contains("try {"));
        assert!(WINDOWS_TOAST_SCRIPT.contains("} catch {"));

        assert_eq!(
            linux_notify_send_args("Title", "Body"),
            ["--app-name=Codex Desktop", "--", "Title", "Body"]
        );
    }
}

#[cfg(not(notifications_standalone))]
use std::sync::Arc;
#[cfg(not(notifications_standalone))]
use tauri::Manager;

#[cfg(not(notifications_standalone))]
pub struct NotificationManager {
    limiter: NotificationRateLimiter,
}

#[cfg(not(notifications_standalone))]
impl NotificationManager {
    pub fn new() -> Self {
        Self {
            limiter: NotificationRateLimiter::new(),
        }
    }
}

#[cfg(not(notifications_standalone))]
impl Default for NotificationManager {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(not(notifications_standalone))]
#[tauri::command]
pub async fn desktop_notify(
    caller: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<NotificationManager>>,
    request: DesktopNotificationRequest,
) -> Result<DesktopNotificationResult, String> {
    if caller.label() != "main" {
        return Err("desktop_notify may only be invoked from main".to_string());
    }

    if request.only_when_unfocused.unwrap_or(true) {
        if let Some(win) = app.get_window("main") {
            if win.is_visible().unwrap_or(false) && win.is_focused().unwrap_or(false) {
                return Ok(DesktopNotificationResult {
                    delivered: false,
                    skipped_reason: Some("window_focused".to_string()),
                    backend: "none".to_string(),
                });
            }
        }
    }

    let raw_title = sanitize_notification_text(&request.title, TITLE_MAX_CHARS);
    let body = sanitize_notification_text(&request.body, BODY_MAX_CHARS);
    if raw_title.is_empty() && body.is_empty() {
        return Ok(DesktopNotificationResult {
            delivered: false,
            skipped_reason: Some("empty".to_string()),
            backend: "none".to_string(),
        });
    }
    let title = if raw_title.is_empty() {
        "Codex Desktop".to_string()
    } else {
        raw_title
    };

    let clean_tag = request
        .tag
        .as_deref()
        .map(|raw| sanitize_notification_text(raw, TITLE_MAX_CHARS))
        .filter(|t| !t.is_empty());
    let key = build_dedup_key(clean_tag.as_deref(), &title, &body);
    if !state.limiter.should_allow(&key, Instant::now()) {
        return Ok(DesktopNotificationResult {
            delivered: false,
            skipped_reason: Some("deduped".to_string()),
            backend: "none".to_string(),
        });
    }

    tokio::task::spawn_blocking(move || dispatch_os_notification(&title, &body))
        .await
        .map_err(|err| format!("notification task failed: {err}"))
}
