//! Native child WebView management for the `BrowserPreviewPane` split tab.
//!
//! External `http://` and `https://` URLs loaded inside an `<iframe>` fail
//! whenever the remote site responds with `X-Frame-Options` or
//! `Content-Security-Policy: frame-ancestors` (such as YouTube, GitHub, or
//! Google). Hosting those sites inside a dedicated Tauri v2 child `Webview`
//! bypasses iframe framing restrictions while preserving strict isolation:
//!
//! - `capabilities/default.json` grants IPC capabilities only to `"webviews": ["main"]`,
//!   so external child webviews have zero access to desktop Tauri commands.
//! - Each embedded browser session shares an isolated profile identifier
//!   (`codexbrowserprev`), separate from `"main"`.
//! - Pure URL policy helpers sit above the `browser_standalone` gate so they
//!   can be unit-tested with plain `rustc --test --cfg browser_standalone`
//!   even on hosts without GTK/WebKit headers.

/// Validates and normalizes an external `http://` or `https://` URL for the
/// embedded browser preview. Rejects internal Tauri origins, embedded credentials,
/// control/whitespace characters, malformed hosts/ports, and all non-HTTP schemes.
pub fn validate_external_http_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Only external http:// and https:// URLs can be previewed.".to_string());
    }
    if trimmed.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return Err("Only external http:// and https:// URLs can be previewed.".to_string());
    }

    let (scheme, rest) = if trimmed
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"))
    {
        ("https://", &trimmed[8..])
    } else if trimmed
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("http://"))
    {
        ("http://", &trimmed[7..])
    } else {
        return Err("Only external http:// and https:// URLs can be previewed.".to_string());
    };

    let split_idx = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..split_idx];
    let tail = &rest[split_idx..];

    if authority.is_empty() || authority.contains('@') || authority.contains('\\') {
        if authority.contains('@') {
            return Err(
                "Preview URLs with embedded credentials (user:pass@host) are blocked for security."
                    .to_string(),
            );
        }
        return Err("Only external http:// and https:// URLs can be previewed.".to_string());
    }

    let host = if authority.starts_with('[') {
        let Some(end) = authority.find(']') else {
            return Err("Only external http:// and https:// URLs can be previewed.".to_string());
        };
        let inner = &authority[1..end];
        if inner.is_empty()
            || !inner.contains(':')
            || !inner
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, ':' | '.' | '%' | '-' | '_'))
        {
            return Err("Only external http:// and https:// URLs can be previewed.".to_string());
        }
        let after = &authority[end + 1..];
        if !after.is_empty() {
            let Some(port_str) = after.strip_prefix(':') else {
                return Err("Only external http:// and https:// URLs can be previewed.".to_string());
            };
            let Ok(port) = port_str.parse::<u16>() else {
                return Err("Only external http:// and https:// URLs can be previewed.".to_string());
            };
            if port == 0 {
                return Err("Only external http:// and https:// URLs can be previewed.".to_string());
            }
        }
        &authority[..=end]
    } else {
        let host = if let Some(colon) = authority.find(':') {
            let host = &authority[..colon];
            let port_str = &authority[colon + 1..];
            if port_str.is_empty() || port_str.contains(':') {
                return Err("Only external http:// and https:// URLs can be previewed.".to_string());
            }
            let Ok(port) = port_str.parse::<u16>() else {
                return Err("Only external http:// and https:// URLs can be previewed.".to_string());
            };
            if port == 0 {
                return Err("Only external http:// and https:// URLs can be previewed.".to_string());
            }
            host
        } else {
            authority
        };

        if host.is_empty()
            || host.trim_matches('.').is_empty()
            || host.contains("..")
            || host.contains(['/', '\\', '?', '#', '@', ':', '[', ']', '%'])
        {
            return Err("Only external http:// and https:// URLs can be previewed.".to_string());
        }
        host
    };

    if is_blocked_internal_host(host) {
        return Err("Only external http:// and https:// URLs can be previewed.".to_string());
    }

    let normalized_tail = if tail.is_empty() {
        "/".to_string()
    } else if tail.starts_with('?') || tail.starts_with('#') {
        format!("/{tail}")
    } else {
        tail.to_string()
    };

    Ok(format!("{scheme}{authority}{normalized_tail}"))
}

/// Post-parse guard ensuring WHATWG URL normalization (percent-decoding / IDNA /
/// UTS-46 fullwidth characters) did not produce a blocked internal origin,
/// non-HTTP scheme, or embedded credentials.
#[cfg(not(browser_standalone))]
pub fn is_valid_parsed_external_url(url: &tauri::Url) -> bool {
    let has_userinfo = !url.username().is_empty() || url.password().is_some();
    is_allowed_navigation_target(url.scheme(), url.host_str(), has_userinfo)
}

/// Returns true if `host` refers to one of Tauri's internal origin pseudo-hosts.
pub fn is_blocked_internal_host(host: &str) -> bool {
    let trimmed = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if trimmed.is_empty() {
        return false;
    }
    trimmed == "tauri.localhost"
        || trimmed.ends_with(".tauri.localhost")
        || trimmed == "ipc.localhost"
        || trimmed.ends_with(".ipc.localhost")
        || trimmed == "asset.localhost"
        || trimmed.ends_with(".asset.localhost")
}

/// Top-level navigation filter for embedded child webviews: permits `about:`,
/// `blob:`, `data:`, and `http:` / `https:` (excluding Tauri pseudo-hosts and
/// URLs with embedded userinfo credentials), while blocking `file:`, `tauri:`,
/// `ipc:`, `asset:`, `javascript:`, and external OS protocol launches.
pub fn is_allowed_navigation_target(
    scheme: &str,
    host: Option<&str>,
    has_userinfo: bool,
) -> bool {
    match scheme.to_ascii_lowercase().as_str() {
        "about" | "blob" | "data" => true,
        "http" | "https" => {
            !has_userinfo && host.is_some_and(|h| !h.is_empty() && !is_blocked_internal_host(h))
        }
        _ => false,
    }
}

#[cfg(not(browser_standalone))]
use serde::{Deserialize, Serialize};
#[cfg(not(browser_standalone))]
use std::collections::HashMap;
#[cfg(not(browser_standalone))]
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(not(browser_standalone))]
use std::sync::{Arc, Mutex};
#[cfg(not(browser_standalone))]
use tauri::{Emitter, Manager};

#[cfg(not(browser_standalone))]
const BROWSER_PROFILE_ID: [u8; 16] = *b"codexbrowserprev";
#[cfg(not(browser_standalone))]
const STATE_EVENT_NAME: &str = "desktop://browser-webview-state";

#[cfg(not(browser_standalone))]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserBoundsPayload {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub viewport_width: f64,
    pub viewport_height: f64,
}

#[cfg(not(browser_standalone))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserStateEvent {
    session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    loading: Option<bool>,
}

#[cfg(not(browser_standalone))]
struct BrowserSession {
    label: String,
    last_url: String,
    visible: bool,
    last_bounds: Option<(i32, i32, u32, u32)>,
    last_scale_bits: Option<u64>,
}

#[cfg(not(browser_standalone))]
pub struct BrowserWebviewManager {
    op_lock: tokio::sync::Mutex<()>,
    sessions: Arc<Mutex<HashMap<String, BrowserSession>>>,
    next_id: AtomicU64,
}

#[cfg(not(browser_standalone))]
impl BrowserWebviewManager {
    pub fn new() -> Self {
        Self {
            op_lock: tokio::sync::Mutex::new(()),
            sessions: Arc::new(Mutex::new(HashMap::new())),
            next_id: AtomicU64::new(1),
        }
    }

    pub async fn close_all(&self, app: &tauri::AppHandle) {
        let _op = self.op_lock.lock().await;
        let labels: Vec<String> = {
            let mut guard = self.sessions.lock()
            .unwrap_or_else(|err| err.into_inner());
            guard.drain().map(|(_, session)| session.label).collect()
        };
        for label in labels {
            if let Some(webview) = app.get_webview(&label) {
                let _ = tokio::task::spawn_blocking(move || webview.close()).await;
            }
        }
    }
}

#[cfg(not(browser_standalone))]
fn ensure_main_caller(caller: &tauri::Webview) -> Result<(), String> {
    if caller.label() != "main" {
        return Err("browser webview commands may only be invoked from main".to_string());
    }
    Ok(())
}

#[cfg(not(browser_standalone))]
fn normalize_session_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 || trimmed.contains('\0') {
        return Err("invalid browser session id".to_string());
    }
    Ok(trimmed.to_string())
}

#[cfg(not(browser_standalone))]
fn compute_child_bounds(
    caller: &tauri::Webview,
    main_window: &tauri::Window,
    bounds: &BrowserBoundsPayload,
) -> Result<Option<(i32, i32, u32, u32)>, String> {
    if !bounds.x.is_finite()
        || !bounds.y.is_finite()
        || !bounds.width.is_finite()
        || !bounds.height.is_finite()
    {
        return Ok(None);
    }
    if bounds.width < 2.0 || bounds.height < 2.0 {
        return Ok(None);
    }

    let raw_scale = main_window.scale_factor().unwrap_or(1.0);
    let scale = if raw_scale.is_finite() && raw_scale > 0.0 {
        raw_scale
    } else {
        1.0
    };

    let main_bounds = caller.bounds().map_err(|err| err.to_string())?;
    let main_pos = main_bounds.position.to_logical::<f64>(scale);
    let main_size = main_bounds.size.to_logical::<f64>(scale);

    if main_size.width < 2.0 || main_size.height < 2.0 {
        return Ok(None);
    }

    let sx = if bounds.viewport_width.is_finite() && bounds.viewport_width > 0.0 {
        main_size.width / bounds.viewport_width
    } else {
        1.0
    };
    let sy = if bounds.viewport_height.is_finite() && bounds.viewport_height > 0.0 {
        main_size.height / bounds.viewport_height
    } else {
        1.0
    };

    let min_x = main_pos.x.round();
    let min_y = main_pos.y.round();
    let max_x = (main_pos.x + main_size.width).round();
    let max_y = (main_pos.y + main_size.height).round();

    let raw_left = (main_pos.x + bounds.x * sx).round();
    let raw_top = (main_pos.y + bounds.y * sy).round();
    let raw_right = (main_pos.x + (bounds.x + bounds.width) * sx).round();
    let raw_bottom = (main_pos.y + (bounds.y + bounds.height) * sy).round();

    let left = raw_left.clamp(min_x, max_x);
    let top = raw_top.clamp(min_y, max_y);
    let right = raw_right.clamp(min_x, max_x);
    let bottom = raw_bottom.clamp(min_y, max_y);

    let width = right - left;
    let height = bottom - top;
    if width < 2.0 || height < 2.0 {
        return Ok(None);
    }

    Ok(Some((left as i32, top as i32, width as u32, height as u32)))
}

#[cfg(not(browser_standalone))]
fn filter_reported_url(webview: &tauri::Webview) -> Option<String> {
    webview
        .url()
        .ok()
        .map(|url| url.to_string())
        .filter(|raw| !raw.is_empty() && !raw.eq_ignore_ascii_case("about:blank"))
}

#[cfg(not(browser_standalone))]
#[tauri::command]
pub fn browser_webview_supported(caller: tauri::Webview) -> Result<bool, String> {
    ensure_main_caller(&caller)?;
    Ok(true)
}

#[cfg(not(browser_standalone))]
#[tauri::command]
pub async fn browser_webview_sync(
    caller: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<BrowserWebviewManager>>,
    session_id: String,
    url: String,
    bounds: BrowserBoundsPayload,
    visible: bool,
) -> Result<(), String> {
    ensure_main_caller(&caller)?;
    let session_id = normalize_session_id(&session_id)?;
    let validated_url = validate_external_http_url(&url)?;
    let parsed_url = tauri::Url::parse(&validated_url).map_err(|err| err.to_string())?;
    if !is_valid_parsed_external_url(&parsed_url) {
        return Err("Only external http:// and https:// URLs can be previewed.".to_string());
    }
    let normalized_url = parsed_url.to_string();

    let _op = state.op_lock.lock().await;

    let main_window = app
        .get_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
    let scale_bits = main_window.scale_factor().unwrap_or(1.0).to_bits();
    let target_rect = if visible {
        compute_child_bounds(&caller, &main_window, &bounds)?
    } else {
        None
    };

    let existing = {
        let mut guard = state.sessions.lock()
            .unwrap_or_else(|err| err.into_inner());
        if let Some(entry) = guard.get(&session_id) {
            if app.get_webview(&entry.label).is_some() {
                Some((
                    entry.label.clone(),
                    entry.last_url.clone(),
                    entry.visible,
                    entry.last_bounds,
                    entry.last_scale_bits,
                ))
            } else {
                guard.remove(&session_id);
                None
            }
        } else {
            None
        }
    };

    if let Some((label, last_url, was_visible, last_bounds, last_scale_bits)) = existing {
        let Some(child) = app.get_webview(&label) else {
            return Ok(());
        };

        let mut next_url = last_url;
        if next_url != normalized_url {
            let live_url = filter_reported_url(&child);
            if live_url.as_deref() != Some(normalized_url.as_str()) {
                child.navigate(parsed_url).map_err(|err| err.to_string())?;
            }
            next_url = normalized_url;
        }

        let mut next_visible = was_visible;
        let mut next_bounds = last_bounds;
        let mut next_scale_bits = last_scale_bits;

        if let Some((x, y, w, h)) = target_rect {
            if last_bounds != Some((x, y, w, h)) || last_scale_bits != Some(scale_bits) {
                child
                    .set_bounds(tauri::Rect {
                        position: tauri::LogicalPosition::new(f64::from(x), f64::from(y)).into(),
                        size: tauri::LogicalSize::new(f64::from(w), f64::from(h)).into(),
                    })
                    .map_err(|err| err.to_string())?;
                next_bounds = Some((x, y, w, h));
                next_scale_bits = Some(scale_bits);
            }
            if !was_visible {
                child.show().map_err(|err| err.to_string())?;
                next_visible = true;
            }
        } else if was_visible {
            child.hide().map_err(|err| err.to_string())?;
            next_visible = false;
        }

        let mut guard = state.sessions.lock()
            .unwrap_or_else(|err| err.into_inner());
        if let Some(entry) = guard.get_mut(&session_id) {
            entry.last_url = next_url;
            entry.visible = next_visible;
            entry.last_bounds = next_bounds;
            entry.last_scale_bits = next_scale_bits;
        }
        return Ok(());
    }

    let Some((x, y, w, h)) = target_rect else {
        return Ok(());
    };

    let seq = state.next_id.fetch_add(1, Ordering::Relaxed);
    let label = format!("browser-pane-{seq}");

    let app_for_new_win = app.clone();
    let label_for_new_win = label.clone();

    let app_for_title = app.clone();
    let sid_for_title = session_id.clone();
    let weak_sessions_for_title = Arc::downgrade(&state.sessions);

    let app_for_load = app.clone();
    let sid_for_load = session_id.clone();
    let weak_sessions = Arc::downgrade(&state.sessions);

    let builder = tauri::webview::WebviewBuilder::new(
        label.clone(),
        tauri::WebviewUrl::External(parsed_url),
    )
    .profile_identifier(BROWSER_PROFILE_ID)
    .focused(false)
    .enable_clipboard_access()
    .disable_drag_drop_handler()
    .on_navigation(|target_url| is_valid_parsed_external_url(target_url))
    .on_new_window(move |target_url, _features| {
        if let Ok(validated) = validate_external_http_url(target_url.as_str()) {
            if let Ok(parsed) = tauri::Url::parse(&validated) {
                if is_valid_parsed_external_url(&parsed) {
                    let app_inner = app_for_new_win.clone();
                    let target_label = label_for_new_win.clone();
                    let _ = app_for_new_win.run_on_main_thread(move || {
                        if let Some(wv) = app_inner.get_webview(&target_label) {
                            let _ = wv.navigate(parsed);
                        }
                    });
                }
            }
        }
        tauri::webview::NewWindowResponse::Deny
    })
    // Untrusted child webviews have zero Tauri IPC permissions, so we do not
    // inject an `initialization_script` that calls IPC or mutates
    // `document.title` (which would flicker/corrupt page titles or trigger
    // loops with page `<title>` observers). URL updates are observed safely
    // via `on_page_load` and `on_document_title_changed`.
    .on_document_title_changed(move |webview, title| {
        let reported_title = (!title.trim().is_empty()).then_some(title);
        let reported_url = filter_reported_url(&webview);
        if let Some(ref next_url) = reported_url {
            if let Some(sessions_arc) = weak_sessions_for_title.upgrade() {
                if let Ok(mut guard) = sessions_arc.lock() {
                    if let Some(entry) = guard.get_mut(&sid_for_title) {
                        entry.last_url = next_url.clone();
                    }
                }
            }
        }
        if reported_title.is_some() || reported_url.is_some() {
            let _ = app_for_title.emit(
                STATE_EVENT_NAME,
                BrowserStateEvent {
                    session_id: sid_for_title.clone(),
                    url: reported_url,
                    title: reported_title,
                    loading: None,
                },
            );
        }
    })
    .on_page_load(move |webview, payload| {
        let loading = matches!(payload.event(), tauri::webview::PageLoadEvent::Started);
        let reported_url = filter_reported_url(&webview);
        if let Some(ref next_url) = reported_url {
            if let Some(sessions_arc) = weak_sessions.upgrade() {
                if let Ok(mut guard) = sessions_arc.lock() {
                    if let Some(entry) = guard.get_mut(&sid_for_load) {
                        entry.last_url = next_url.clone();
                    }
                }
            }
        }
        let _ = app_for_load.emit(
            STATE_EVENT_NAME,
            BrowserStateEvent {
                session_id: sid_for_load.clone(),
                url: reported_url,
                title: None,
                loading: Some(loading),
            },
        );
    });

    {
        let mut guard = state.sessions.lock()
            .unwrap_or_else(|err| err.into_inner());
        guard.insert(
            session_id.clone(),
            BrowserSession {
                label: label.clone(),
                last_url: normalized_url,
                visible: true,
                last_bounds: Some((x, y, w, h)),
                last_scale_bits: Some(scale_bits),
            },
        );
    }

    let create_res = tokio::task::spawn_blocking(move || {
        main_window.add_child(
            builder,
            tauri::LogicalPosition::new(f64::from(x), f64::from(y)),
            tauri::LogicalSize::new(f64::from(w), f64::from(h)),
        )
    })
    .await
    .map_err(|err| err.to_string())?;

    match create_res {
        Ok(_webview) => Ok(()),
        Err(err) => {
            let mut guard = state.sessions.lock()
            .unwrap_or_else(|err| err.into_inner());
            guard.remove(&session_id);
            Err(err.to_string())
        }
    }
}

#[cfg(not(browser_standalone))]
#[tauri::command]
pub async fn browser_webview_reload(
    caller: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<BrowserWebviewManager>>,
    session_id: String,
) -> Result<(), String> {
    ensure_main_caller(&caller)?;
    let session_id = normalize_session_id(&session_id)?;
    let _op = state.op_lock.lock().await;

    let label = {
        let guard = state.sessions.lock()
            .unwrap_or_else(|err| err.into_inner());
        guard.get(&session_id).map(|entry| entry.label.clone())
    };
    let Some(label) = label else {
        return Ok(());
    };
    let Some(webview) = app.get_webview(&label) else {
        let mut guard = state.sessions.lock()
            .unwrap_or_else(|err| err.into_inner());
        guard.remove(&session_id);
        return Ok(());
    };
    webview.reload().map_err(|err| err.to_string())
}

#[cfg(not(browser_standalone))]
#[tauri::command]
pub async fn browser_webview_close(
    caller: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<BrowserWebviewManager>>,
    session_id: String,
) -> Result<(), String> {
    ensure_main_caller(&caller)?;
    let session_id = normalize_session_id(&session_id)?;
    let _op = state.op_lock.lock().await;

    let label = {
        let mut guard = state.sessions.lock()
            .unwrap_or_else(|err| err.into_inner());
        guard.remove(&session_id).map(|entry| entry.label)
    };
    let Some(label) = label else {
        return Ok(());
    };
    if let Some(webview) = app.get_webview(&label) {
        let _ = tokio::task::spawn_blocking(move || webview.close()).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_normalizes_external_http_urls() {
        assert_eq!(
            validate_external_http_url("https://youtube.com").unwrap(),
            "https://youtube.com/"
        );
        assert_eq!(
            validate_external_http_url("HTTPS://www.YouTube.com/watch?v=dQw4w9WgXcQ").unwrap(),
            "https://www.YouTube.com/watch?v=dQw4w9WgXcQ"
        );
        assert_eq!(
            validate_external_http_url("  https://youtube.com?v=1  ").unwrap(),
            "https://youtube.com/?v=1"
        );
        assert_eq!(
            validate_external_http_url("http://localhost:3000/app").unwrap(),
            "http://localhost:3000/app"
        );
        assert_eq!(
            validate_external_http_url("http://127.0.0.1:5173").unwrap(),
            "http://127.0.0.1:5173/"
        );
        assert_eq!(
            validate_external_http_url("http://[::1]:8080/health").unwrap(),
            "http://[::1]:8080/health"
        );
    }

    #[test]
    fn rejects_unsafe_schemes_credentials_control_chars_and_internal_hosts() {
        for bad in [
            "",
            "   ",
            "javascript:alert(1)",
            "data:text/html,<script>1</script>",
            "file:///etc/passwd",
            "tauri://localhost/index.html",
            "https://user:pass@example.com/",
            "https://user@example.com/",
            "https://tauri.localhost/",
            "http://sub.TAURI.localhost:8080/",
            "https://ipc.localhost/invoke",
            "http://asset.localhost/C%3A/foo",
            "https://tauri.localhost./",
            "https://example.com\n/foo",
            "https://foo bar.com/",
            "https://example.com:0/",
            "https://example.com:99999/",
            "https://",
            "https:///",
            "https://..",
            "https://[::1:8080/",
        ] {
            assert!(
                validate_external_http_url(bad).is_err(),
                "expected error for {bad:?}"
            );
        }
    }

    #[test]
    fn navigation_filter_allows_web_and_subframes_but_blocks_internal_and_local_schemes() {
        assert!(is_allowed_navigation_target(
            "https",
            Some("www.youtube.com"),
            false
        ));
        assert!(is_allowed_navigation_target(
            "http",
            Some("localhost"),
            false
        ));
        assert!(is_allowed_navigation_target("about", None, false));
        assert!(is_allowed_navigation_target("blob", None, false));
        assert!(is_allowed_navigation_target("data", None, false));

        assert!(!is_allowed_navigation_target(
            "https",
            Some("tauri.localhost"),
            false
        ));
        assert!(!is_allowed_navigation_target(
            "http",
            Some("asset.localhost"),
            false
        ));
        assert!(!is_allowed_navigation_target(
            "https",
            Some("ipc.localhost"),
            false
        ));
        assert!(!is_allowed_navigation_target("file", None, false));
        assert!(!is_allowed_navigation_target(
            "tauri",
            Some("localhost"),
            false
        ));
        assert!(!is_allowed_navigation_target(
            "ipc",
            Some("localhost"),
            false
        ));
        assert!(!is_allowed_navigation_target(
            "asset",
            Some("localhost"),
            false
        ));
        assert!(!is_allowed_navigation_target("javascript", None, false));
        assert!(!is_allowed_navigation_target("https", None, false));
    }

    #[test]
    fn navigation_filter_rejects_embedded_userinfo() {
        assert!(!is_allowed_navigation_target(
            "https",
            Some("example.com"),
            true
        ));
        assert!(!is_allowed_navigation_target(
            "http",
            Some("localhost"),
            true
        ));
        assert!(!is_allowed_navigation_target(
            "HTTPS",
            Some("www.example.com"),
            true
        ));
    }
}
