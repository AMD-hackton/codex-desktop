//! Model discovery for an OpenAI-compatible router (`GET {base}/models`).
//!
//! The webview cannot do this itself: the router answers CORS preflights with
//! a 401 and no CORS headers. The engine's `model/list` cannot decode the
//! OpenAI-style list either. So the shell asks, and it does so with the system
//! `curl` driven through `tokio::process` — no HTTP crate, no new dependency.
//!
//! The API key never appears in argv (which other local users can read from
//! `/proc` or `ps`): the request is described to curl as a *config file fed on
//! stdin* (`curl -K -`), so the URL and the `Authorization` header only ever
//! travel over a pipe.
//!
//! The pure helpers at the top (URL policy, curl-config escaping, status
//! classification) do not depend on any crate, so they can be unit-tested with
//! plain `rustc --test --cfg router_standalone src/router.rs` on a machine that
//! cannot build the Tauri shell. Everything that needs `serde`/`tokio` lives
//! below the `router_standalone` gate.

/// Router the desktop build is branded for. `CODEX_DESKTOP_BASE_URL` overrides
/// it (used by tests and by anyone pointing the shell at another router).
pub const DEFAULT_BASE_URL: &str = "https://router.mesosfer.cloud/v1";

/// Failure of a router call, reported to the webview as `{ code, message }`.
///
/// `code` is one of `invalid_input`, `invalid_key` (HTTP 401/403), `network`
/// (curl missing, DNS/TLS/timeout) or `bad_response` (non-2xx, not JSON, no
/// models). `message` never contains the API key.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(router_standalone), derive(serde::Serialize))]
pub struct RouterError {
    pub code: &'static str,
    pub message: String,
}

impl RouterError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for RouterError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

fn is_loopback_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "[::1]"
}

/// Normalizes a router base URL, or says why it is unacceptable.
///
/// Policy: `https://` only. Plain `http://` is accepted solely for loopback
/// hosts so a local fake router can be used in tests; the key never crosses a
/// network in cleartext. No whitespace/control characters, no userinfo, no
/// query or fragment. A trailing `/` is dropped.
pub fn validate_base_url(raw: &str) -> Result<String, RouterError> {
    let url = raw.trim();
    if url.is_empty() {
        return Err(RouterError::new("invalid_input", "base URL is empty"));
    }
    if url.chars().any(|ch| ch.is_whitespace() || ch.is_control()) {
        return Err(RouterError::new(
            "invalid_input",
            "base URL contains whitespace or control characters",
        ));
    }
    if url.contains('?') || url.contains('#') {
        return Err(RouterError::new(
            "invalid_input",
            "base URL must not contain a query or fragment",
        ));
    }
    let lower = url.to_ascii_lowercase();
    let (secure, rest) = if lower.starts_with("https://") {
        (true, &url[8..])
    } else if lower.starts_with("http://") {
        (false, &url[7..])
    } else {
        return Err(RouterError::new(
            "invalid_input",
            "base URL must use https://",
        ));
    };
    let (authority, base_path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if authority.is_empty() || authority.contains('@') || authority.contains('\\') {
        return Err(RouterError::new(
            "invalid_input",
            "base URL needs a host and must not embed credentials",
        ));
    }
    // `host:port`, or `[v6]:port`.
    let host = if authority.starts_with('[') {
        let Some(end) = authority.find(']') else {
            return Err(RouterError::new(
                "invalid_input",
                "base URL has malformed IPv6 host",
            ));
        };
        let after = &authority[end + 1..];
        if !after.is_empty() {
            let Some(port_str) = after.strip_prefix(':') else {
                return Err(RouterError::new(
                    "invalid_input",
                    "base URL has malformed authority after IPv6 host",
                ));
            };
            if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
                return Err(RouterError::new(
                    "invalid_input",
                    "base URL has invalid port",
                ));
            }
        }
        &authority[..=end]
    } else if let Some((h, port_str)) = authority.split_once(':') {
        if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
            return Err(RouterError::new(
                "invalid_input",
                "base URL has invalid port",
            ));
        }
        h
    } else {
        authority
    };
    if host.is_empty() {
        return Err(RouterError::new("invalid_input", "base URL needs a host"));
    }
    if base_path.split('/').any(|seg| seg == "..") {
        return Err(RouterError::new(
            "invalid_input",
            "base URL must not contain path traversal segments",
        ));
    }
    if !secure && !is_loopback_host(host) {
        return Err(RouterError::new(
            "invalid_input",
            "base URL must use https:// (http:// is only allowed for localhost)",
        ));
    }
    Ok(url.trim_end_matches('/').to_string())
}

/// `{base}/models` for an already validated base URL.
pub fn models_url(base_url: &str) -> String {
    format!("{}/models", base_url.trim_end_matches('/'))
}

/// `{base}/models/web` for an already validated base URL.
pub fn web_models_url(base_url: &str) -> String {
    format!("{}/models/web", base_url.trim_end_matches('/'))
}

/// Quotes a value for a curl config file (`-K`). Inside double quotes curl
/// understands `\\`, `\"`, `\t`, `\n`, `\r`, `\v`; control characters are
/// refused outright rather than escaped, so a pasted key with a stray newline
/// can never smuggle an extra config line (for example a second `url`).
pub fn curl_quote(value: &str) -> Result<String, RouterError> {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            ch if ch.is_control() => {
                return Err(RouterError::new(
                    "invalid_input",
                    "value contains a control character",
                ));
            }
            ch => quoted.push(ch),
        }
    }
    quoted.push('"');
    Ok(quoted)
}

/// The curl config handed to `curl -K -` on stdin.
pub fn curl_config(url: &str, api_key: &str) -> Result<String, RouterError> {
    if api_key.trim().is_empty() {
        return Err(RouterError::new("invalid_input", "API key is empty"));
    }
    let bearer = format!("Authorization: Bearer {}", api_key.trim());
    Ok(format!(
        "url = {}\nheader = {}\nheader = \"Accept: application/json\"\n",
        curl_quote(url)?,
        curl_quote(&bearer)?
    ))
}

/// Splits curl's stdout (`<body>\n<http_code>`, produced by
/// `-w "\n%{http_code}"`) into the status code and the body.
pub fn split_status(output: &str) -> Option<(u16, &str)> {
    let cut = output.rfind('\n')?;
    let status = output[cut + 1..].trim().parse::<u16>().ok()?;
    Some((status, &output[..cut]))
}

/// Maps an HTTP status to the typed error the UI understands.
pub fn check_status(status: u16) -> Result<(), RouterError> {
    match status {
        200..=299 => Ok(()),
        401 | 403 => Err(RouterError::new(
            "invalid_key",
            format!("the router rejected the API key (HTTP {status})"),
        )),
        _ => Err(RouterError::new(
            "bad_response",
            format!("the router answered HTTP {status}"),
        )),
    }
}

/// Masks a key for display: `sk-7…cdef`. Short keys are fully hidden.
pub fn mask_key(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() < 12 {
        return "••••••••".to_string();
    }
    let head: String = chars[..3].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}…{tail}")
}

/// Accepts only positive context window sizes that fit in `i64` (matching the
/// engine's `model_context_window: Option<i64>` setting).
pub fn positive_context_window(raw: Option<u64>) -> Option<u64> {
    raw.filter(|&n| n > 0 && n <= i64::MAX as u64)
}

/// Infers an extended context window from a trailing `[<N>m]` or `[<N>k]` slug
/// suffix (e.g. `gpt-6-luna[1m]` -> `1_000_000`, `model[200k]` -> `200_000`).
pub fn infer_context_window_from_model_id(id: &str) -> Option<u64> {
    let trimmed = id.trim();
    let without_close = trimmed.strip_suffix(']')?;
    let open_idx = without_close.rfind('[')?;
    if without_close[..open_idx].trim().is_empty() {
        return None;
    }
    let inner = without_close[open_idx + 1..].trim();
    if inner.len() < 2 {
        return None;
    }
    let mut chars = inner.char_indices();
    let (unit_idx, unit_char) = chars.next_back()?;
    let scale: u128 = match unit_char {
        'm' | 'M' => 1_000_000,
        'k' | 'K' => 1_000,
        _ => return None,
    };
    let num_str = inner[..unit_idx].trim();
    if num_str.is_empty() {
        return None;
    }

    let tokens: u128 = if let Some((whole_str, frac_str)) = num_str.split_once('.') {
        if whole_str.is_empty()
            || frac_str.is_empty()
            || frac_str.len() > 6
            || !whole_str.bytes().all(|b| b.is_ascii_digit())
            || !frac_str.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        let whole: u128 = whole_str.parse().ok()?;
        let frac: u128 = frac_str.parse().ok()?;
        let denom = 10_u128.pow(frac_str.len() as u32);
        let frac_tokens = frac.checked_mul(scale)? / denom;
        whole.checked_mul(scale)?.checked_add(frac_tokens)?
    } else {
        if !num_str.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let whole: u128 = num_str.parse().ok()?;
        whole.checked_mul(scale)?
    };

    positive_context_window(u64::try_from(tokens).ok())
}

/// Resolves a model's context window from `/models` metadata and slug suffix.
pub fn resolve_model_context_window(id: &str, reported: Option<u64>) -> Option<u64> {
    let reported = positive_context_window(reported);
    let inferred = infer_context_window_from_model_id(id);
    match (reported, inferred) {
        // 9router `/models` often reports the base model's un-extended 128k/200k/272k
        // window on `[1m]`+ slugs (`gpt-6-luna[1m]`), whereas real 1M-tier reports
        // are > 400k (e.g. `872_000` input window or `1_000_000` total window).
        (Some(rep), Some(inf)) if inf >= 1_000_000 && rep <= 400_000 => Some(inf),
        (Some(rep), _) => Some(rep),
        (None, inf) => inf,
    }
}

pub const DEFAULT_AUTO_COMPACT_PERCENT: u8 = 85;
pub const MIN_AUTO_COMPACT_PERCENT: u8 = 50;
pub const MAX_AUTO_COMPACT_PERCENT: u8 = 90;

/// Normalizes an optional auto-compact percentage to `50..=90`, defaulting to `85`.
pub fn normalize_auto_compact_percent(raw: Option<u8>) -> u8 {
    match raw {
        Some(pct) => pct.clamp(MIN_AUTO_COMPACT_PERCENT, MAX_AUTO_COMPACT_PERCENT),
        None => DEFAULT_AUTO_COMPACT_PERCENT,
    }
}

/// Computes the auto-compact token limit for `context_window` at `percent` (clamped `50..=90`).
pub fn auto_compact_limit_for_window(context_window: u64, percent: u8) -> u64 {
    let pct = normalize_auto_compact_percent(Some(percent)) as u128;
    ((context_window as u128 * pct) / 100) as u64
}

fn starts_with_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
    haystack
        .get(..needle.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(needle))
}

fn parse_base_authority(base: &str) -> (&str, &str, Option<&str>) {
    let trimmed = base.trim();
    let lower = trimmed.to_ascii_lowercase();
    let rest = if lower.starts_with("https://") {
        &trimmed[8..]
    } else if lower.starts_with("http://") {
        &trimmed[7..]
    } else {
        trimmed
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return ("", "", None);
    }
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
    let (host, port_part) = if host_port.starts_with('[') {
        match host_port.find(']') {
            Some(end) => (&host_port[..=end], host_port[end + 1..].strip_prefix(':')),
            None => (host_port, None),
        }
    } else if host_port.matches(':').count() == 1 {
        match host_port.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (host_port, None),
        }
    } else {
        (host_port, None)
    };
    let port = port_part.filter(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    (authority, host, port)
}

fn match_http_url_len(rest: &str) -> Option<usize> {
    let scheme_len = if starts_with_ignore_ascii_case(rest, "https://") {
        8
    } else if starts_with_ignore_ascii_case(rest, "http://") {
        7
    } else {
        return None;
    };
    let mut end = rest.len();
    for (idx, ch) in rest[scheme_len..].char_indices() {
        if ch.is_whitespace() || matches!(ch, '\'' | '"' | '<' | '>') {
            end = scheme_len + idx;
            break;
        }
    }
    while end > scheme_len {
        let last = rest[..end].chars().next_back()?;
        let trim_paren = last == ')' && !rest[scheme_len..end].contains('(');
        if trim_paren || matches!(last, '.' | ',' | ';' | ':') {
            end -= last.len_utf8();
        } else {
            break;
        }
    }
    Some(end)
}

/// Scrubs sensitive or disclosing values (the API key and router URL/host/port)
/// from curl's stderr before surfacing a `network` error.
pub fn sanitize_curl_error(stderr: &str, url: &str, base: &str, api_key: &str) -> String {
    let first_line = stderr
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("request failed");

    let mut redacted = first_line.to_string();
    let trimmed_key = api_key.trim();
    if !trimmed_key.is_empty() {
        redacted = redacted.replace(trimmed_key, "[REDACTED]");
    }

    let url_trimmed = url.trim();
    let base_trimmed = base.trim();
    let base_no_slash = base_trimmed.trim_end_matches('/');
    let (authority, host, port) = parse_base_authority(base_trimmed);
    let unbracketed_v6 = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .filter(|h| !h.is_empty());
    let unbracketed_v6_authority = unbracketed_v6.and_then(|h| port.map(|p| format!("{h}:{p}")));
    let port_phrase = port.map(|p| format!(" port {p}"));
    let bare_port_phrase = port.map(|p| format!("port {p}"));

    let router_targets: Vec<&str> = [url_trimmed, base_trimmed, base_no_slash, authority, host]
        .into_iter()
        .chain(unbracketed_v6)
        .chain(unbracketed_v6_authority.as_deref())
        .filter(|s| !s.is_empty())
        .collect();

    let mut out = String::with_capacity(redacted.len());
    let mut i = 0;
    while i < redacted.len() {
        let rest = &redacted[i..];
        let mut best_router_len = match_http_url_len(rest).unwrap_or(0);
        for target in &router_targets {
            if target.len() > best_router_len && starts_with_ignore_ascii_case(rest, target) {
                best_router_len = target.len();
            }
        }
        if best_router_len > 0 {
            out.push_str("the router");
            i += best_router_len;
            continue;
        }
        if let Some(ref phrase) = port_phrase {
            if starts_with_ignore_ascii_case(rest, phrase)
                && !rest
                    .as_bytes()
                    .get(phrase.len())
                    .is_some_and(u8::is_ascii_digit)
            {
                if !out.ends_with("the router") {
                    out.push_str(" the router");
                }
                i += phrase.len();
                continue;
            }
        }
        if let Some(ref phrase) = bare_port_phrase {
            let at_boundary = i == 0
                || !redacted[..i]
                    .chars()
                    .next_back()
                    .is_some_and(|c| c.is_ascii_alphanumeric());
            if at_boundary
                && starts_with_ignore_ascii_case(rest, phrase)
                && !rest
                    .as_bytes()
                    .get(phrase.len())
                    .is_some_and(u8::is_ascii_digit)
            {
                out.push_str("the router");
                i += phrase.len();
                continue;
            }
        }
        let ch = rest.chars().next().expect("non-empty rest");
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn strip_toml_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if in_double {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_double = false;
            }
        } else if in_single {
            if b == b'\'' {
                in_single = false;
            }
        } else if b == b'"' {
            in_double = true;
        } else if b == b'\'' {
            in_single = true;
        } else if b == b'#' {
            return &line[..i];
        }
        i += 1;
    }
    line
}

fn split_toml_key_value(line: &str) -> Option<(String, &str)> {
    let bytes = line.as_bytes();
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if in_double {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_double = false;
            }
        } else if in_single {
            if b == b'\'' {
                in_single = false;
            }
        } else if b == b'"' {
            in_double = true;
        } else if b == b'\'' {
            in_single = true;
        } else if b == b'=' {
            let raw_key = line[..i].trim();
            if raw_key.is_empty() {
                return None;
            }
            let norm_key = raw_key
                .split('.')
                .map(str::trim)
                .collect::<Vec<_>>()
                .join(".");
            return Some((norm_key, line[i + 1..].trim()));
        }
        i += 1;
    }
    None
}

fn normalize_toml_section(header_inner: &str) -> String {
    header_inner
        .split('.')
        .map(str::trim)
        .filter(|seg| !seg.is_empty())
        .collect::<Vec<_>>()
        .join(".")
}

/// Ensures `[features].multi_agent_v2 = true` is enabled by default in `config.toml`
/// while preserving line endings, upgrading a legacy `multi_agent = true` flag inside
/// `[features]`, and respecting explicit opt-outs (`multi_agent_v2 = false`).
pub fn ensure_multi_agent_v2_default_in_toml(raw: &str) -> Option<String> {
    let (bom, body) = match raw.strip_prefix('\u{feff}') {
        Some(rest) => ("\u{feff}", rest),
        None => ("", raw),
    };
    let eol = if body.contains("\r\n") { "\r\n" } else { "\n" };

    if body.trim().is_empty() {
        return Some(format!("{bom}[features]{eol}multi_agent_v2 = true{eol}"));
    }

    let mut lines: Vec<String> = body
        .lines()
        .map(|l| l.trim_end_matches('\r').to_string())
        .collect();

    let mut section = String::new();
    let mut features_header_idx: Option<usize> = None;
    let mut features_indent: Option<String> = None;
    let mut legacy_multi_agent_true_idx: Option<usize> = None;
    let mut root_multi_agent_true_idx: Option<usize> = None;
    let mut root_features_dotted_last_idx: Option<usize> = None;

    for (idx, line) in lines.iter().enumerate() {
        let uncommented = strip_toml_comment(line).trim();
        if uncommented.is_empty() {
            continue;
        }
        if uncommented.starts_with("[[") && uncommented.ends_with("]]") {
            let inner = &uncommented[2..uncommented.len() - 2];
            section = normalize_toml_section(inner);
            continue;
        }
        if uncommented.starts_with('[') && uncommented.ends_with(']') {
            let inner = &uncommented[1..uncommented.len() - 1];
            section = normalize_toml_section(inner);
            if section == "features" && features_header_idx.is_none() {
                features_header_idx = Some(idx);
            } else if section == "features.multi_agent_v2"
                || section.starts_with("features.multi_agent_v2.")
            {
                return None;
            }
            continue;
        }

        if let Some((key, val)) = split_toml_key_value(uncommented) {
            if section.is_empty() {
                if key == "features" || key == "features.multi_agent_v2" {
                    return None;
                }
                if key == "features.multi_agent" {
                    root_features_dotted_last_idx = Some(idx);
                    if val == "true" && root_multi_agent_true_idx.is_none() {
                        root_multi_agent_true_idx = Some(idx);
                    }
                } else if key.starts_with("features.") {
                    root_features_dotted_last_idx = Some(idx);
                }
            } else if section == "features" {
                if features_indent.is_none() {
                    let indent: String =
                        line.chars().take_while(|c| c.is_whitespace()).collect();
                    features_indent = Some(indent);
                }
                if key == "multi_agent_v2" {
                    return None;
                }
                if key == "multi_agent" && val == "true" && legacy_multi_agent_true_idx.is_none() {
                    legacy_multi_agent_true_idx = Some(idx);
                }
            }
        }
    }

    if let Some(idx) = legacy_multi_agent_true_idx {
        let indent: String = lines[idx].chars().take_while(|c| c.is_whitespace()).collect();
        lines[idx] = format!("{indent}multi_agent_v2 = true");
    } else if let Some(header_idx) = features_header_idx {
        let indent = features_indent.unwrap_or_default();
        lines.insert(header_idx + 1, format!("{indent}multi_agent_v2 = true"));
    } else if let Some(idx) = root_multi_agent_true_idx {
        let indent: String = lines[idx].chars().take_while(|c| c.is_whitespace()).collect();
        lines[idx] = format!("{indent}features.multi_agent_v2 = true");
    } else if let Some(idx) = root_features_dotted_last_idx {
        let indent: String = lines[idx].chars().take_while(|c| c.is_whitespace()).collect();
        lines.insert(idx + 1, format!("{indent}features.multi_agent_v2 = true"));
    } else {
        while lines.last().is_some_and(|l| l.trim().is_empty()) {
            lines.pop();
        }
        if !lines.is_empty() {
            lines.push(String::new());
        }
        lines.push("[features]".to_string());
        lines.push("multi_agent_v2 = true".to_string());
    }

    Some(format!("{bom}{}{eol}", lines.join(eol)))
}

#[cfg(not(router_standalone))]
pub use remote::{fetch_models, fetch_web_models, RouterModel, RouterWebModel};

#[cfg(not(router_standalone))]
mod remote {
    use super::*;
    use serde::Serialize;
    use serde_json::Value;
    use std::process::Stdio;
    use std::time::Duration;
    use tokio::io::AsyncWriteExt;
    use tokio::process::Command;

    const CONTEXT_LENGTH_KEYS: &[&str] = &[
        "context_length",
        "context_window",
        "max_context_length",
        "max_model_len",
        "input_token_limit",
    ];

    /// One entry of the router's OpenAI-style `/models` list.
    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RouterModel {
        pub id: String,
        pub owned_by: Option<String>,
        pub context_length: Option<u64>,
    }

    /// One entry of the router's `/models/web` list (`webSearch` or `webFetch`).
    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RouterWebModel {
        pub id: String,
        pub kind: String,
        pub owned_by: Option<String>,
    }

    /// Parses `{ "object": "list", "data": [{ "id": ..., "owned_by": ...,
    /// "context_length": ... }] }` (a bare array is tolerated too).
    fn parse_models(body: &str) -> Result<Vec<RouterModel>, RouterError> {
        let value: Value = serde_json::from_str(body)
            .map_err(|_| RouterError::new("bad_response", "the router did not return JSON"))?;
        let entries = match &value {
            Value::Array(items) => items.as_slice(),
            Value::Object(map) => match map.get("data") {
                Some(Value::Array(items)) => items.as_slice(),
                _ => {
                    return Err(RouterError::new(
                        "bad_response",
                        "the router's model list has no `data` array",
                    ))
                }
            },
            _ => {
                return Err(RouterError::new(
                    "bad_response",
                    "unexpected model list shape",
                ))
            }
        };
        let models: Vec<RouterModel> = entries
            .iter()
            .filter_map(|entry| {
                let id = entry.get("id")?.as_str()?.trim();
                if id.is_empty() {
                    return None;
                }
                let reported_ctx = CONTEXT_LENGTH_KEYS.iter().find_map(|key| {
                    positive_context_window(entry.get(*key).and_then(Value::as_u64))
                });
                Some(RouterModel {
                    id: id.to_string(),
                    owned_by: entry
                        .get("owned_by")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    context_length: resolve_model_context_window(id, reported_ctx),
                })
            })
            .collect();
        if models.is_empty() {
            return Err(RouterError::new(
                "bad_response",
                "the router lists no models for this key",
            ));
        }
        Ok(models)
    }

    /// Parses `{ "object": "list", "data": [{ "id": ..., "kind": "webSearch" | "webFetch",
    /// "owned_by": ... }] }` (a bare array is tolerated too). An empty list is valid.
    fn parse_web_models(body: &str) -> Result<Vec<RouterWebModel>, RouterError> {
        let value: Value = serde_json::from_str(body)
            .map_err(|_| RouterError::new("bad_response", "the router did not return JSON"))?;
        let entries = match &value {
            Value::Array(items) => items.as_slice(),
            Value::Object(map) => match map.get("data") {
                Some(Value::Array(items)) => items.as_slice(),
                _ => {
                    return Err(RouterError::new(
                        "bad_response",
                        "the router's web model list has no `data` array",
                    ))
                }
            },
            _ => {
                return Err(RouterError::new(
                    "bad_response",
                    "unexpected web model list shape",
                ))
            }
        };
        let models: Vec<RouterWebModel> = entries
            .iter()
            .filter_map(|entry| {
                let id = entry.get("id")?.as_str()?.trim();
                if id.is_empty() {
                    return None;
                }
                let kind = entry.get("kind")?.as_str()?;
                if !matches!(kind, "webSearch" | "webFetch") {
                    return None;
                }
                Some(RouterWebModel {
                    id: id.to_string(),
                    kind: kind.to_string(),
                    owned_by: entry
                        .get("owned_by")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                })
            })
            .collect();
        Ok(models)
    }

    async fn fetch_json_body(url: &str, base: &str, api_key: &str) -> Result<String, RouterError> {
        let config = curl_config(url, api_key)?;
        let proto = if base.to_ascii_lowercase().starts_with("https://") {
            "=https"
        } else {
            "=http"
        };

        let mut command = Command::new("curl");
        // `-q` must come first: ignore ~/.curlrc so nothing can add a URL,
        // proxy credentials or `--insecure` behind our back.
        command
            .args(["-q", "-sS", "-m", "15", "--proto", proto, "-K", "-"])
            .args(["-w", "\n%{http_code}"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            command.creation_flags(0x0800_0000);
        }

        let mut child = command
            .spawn()
            .map_err(|err| RouterError::new("network", format!("cannot run curl: {err}")))?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| RouterError::new("network", "curl stdin unavailable"))?;
        stdin
            .write_all(config.as_bytes())
            .await
            .map_err(|err| RouterError::new("network", format!("cannot feed curl: {err}")))?;
        // EOF tells `-K -` the config is complete.
        drop(stdin);

        let output = tokio::time::timeout(Duration::from_secs(20), child.wait_with_output())
            .await
            .map_err(|_| RouterError::new("network", "the router did not answer in time"))?
            .map_err(|err| RouterError::new("network", format!("curl failed: {err}")))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(RouterError::new(
                "network",
                sanitize_curl_error(&stderr, url, base, api_key),
            ));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        let (status, body) = split_status(&stdout)
            .ok_or_else(|| RouterError::new("bad_response", "curl returned no status"))?;
        check_status(status)?;
        Ok(body.to_string())
    }

    /// `GET {base_url}/models` through the system `curl`.
    pub async fn fetch_models(
        base_url: &str,
        api_key: &str,
    ) -> Result<Vec<RouterModel>, RouterError> {
        let base = validate_base_url(base_url)?;
        let body = fetch_json_body(&models_url(&base), &base, api_key).await?;
        parse_models(&body)
    }

    /// `GET {base_url}/models/web` through the system `curl`.
    pub async fn fetch_web_models(
        base_url: &str,
        api_key: &str,
    ) -> Result<Vec<RouterWebModel>, RouterError> {
        let base = validate_base_url(base_url)?;
        let body = fetch_json_body(&web_models_url(&base), &base, api_key).await?;
        parse_web_models(&body)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn parses_openai_model_list() {
            let body = r#"{"object":"list","data":[
                {"id":"auto","owned_by":"combo","context_length":200000},
                {"id":"  "},{"nope":1},{"id":"b"}]}"#;
            let models = parse_models(body).unwrap();
            assert_eq!(models.len(), 2);
            assert_eq!(models[0].id, "auto");
            assert_eq!(models[0].owned_by.as_deref(), Some("combo"));
            assert_eq!(models[0].context_length, Some(200000));
            assert_eq!(models[1].owned_by, None);
        }

        #[test]
        fn rejects_non_lists() {
            assert_eq!(parse_models("<html>").unwrap_err().code, "bad_response");
            assert_eq!(parse_models("{}").unwrap_err().code, "bad_response");
            assert_eq!(
                parse_models(r#"{"data":[]}"#).unwrap_err().code,
                "bad_response"
            );
        }

        #[test]
        fn parses_context_length_aliases_and_rejects_invalid_values() {
            let max_i64 = i64::MAX as u64;
            let over_i64 = max_i64 + 1;
            let body = format!(
                r#"{{"data":[
                    {{"id":"primary","context_length":200000,"context_window":100000}},
                    {{"id":"alias-window","context_window":128000,"max_context_length":64000}},
                    {{"id":"alias-max-ctx","max_context_length":64000,"max_model_len":32000}},
                    {{"id":"alias-max-len","max_model_len":32000,"input_token_limit":16000}},
                    {{"id":"alias-input","input_token_limit":16000}},
                    {{"id":"fallback-after-zero","context_length":0,"context_window":8192}},
                    {{"id":"fallback-after-overflow","context_length":{u64_max},"max_model_len":4096}},
                    {{"id":"max-i64","context_length":{max_i64}}},
                    {{"id":"zero","context_length":0}},
                    {{"id":"negative","context_length":-1024}},
                    {{"id":"over-i64","context_length":{over_i64}}},
                    {{"id":"u64-max","context_length":{u64_max}}},
                    {{"id":"string","context_length":"200000"}}
                ]}}"#,
                u64_max = u64::MAX
            );
            let models = parse_models(&body).unwrap();
            let by_id = |id: &str| models.iter().find(|m| m.id == id).unwrap().context_length;

            assert_eq!(by_id("primary"), Some(200_000));
            assert_eq!(by_id("alias-window"), Some(128_000));
            assert_eq!(by_id("alias-max-ctx"), Some(64_000));
            assert_eq!(by_id("alias-max-len"), Some(32_000));
            assert_eq!(by_id("alias-input"), Some(16_000));
            assert_eq!(by_id("fallback-after-zero"), Some(8_192));
            assert_eq!(by_id("fallback-after-overflow"), Some(4_096));
            assert_eq!(by_id("max-i64"), Some(max_i64));
            assert_eq!(by_id("zero"), None);
            assert_eq!(by_id("negative"), None);
            assert_eq!(by_id("over-i64"), None);
            assert_eq!(by_id("u64-max"), None);
            assert_eq!(by_id("string"), None);

            assert_eq!(positive_context_window(None), None);
            assert_eq!(positive_context_window(Some(0)), None);
            assert_eq!(positive_context_window(Some(200_000)), Some(200_000));
            assert_eq!(positive_context_window(Some(max_i64)), Some(max_i64));
            assert_eq!(positive_context_window(Some(u64::MAX)), None);

            let suffix_body = r#"{"data":[
                {"id":"gpt-6-luna[1m]"},
                {"id":"gpt-6-luna-base[1m]","context_length":200000},
                {"id":"gpt-6-luna-input[1m]","context_length":872000}
            ]}"#;
            let suffix_models = parse_models(suffix_body).unwrap();
            let suffix_ctx = |id: &str| {
                suffix_models
                    .iter()
                    .find(|m| m.id == id)
                    .unwrap()
                    .context_length
            };
            assert_eq!(suffix_ctx("gpt-6-luna[1m]"), Some(1_000_000));
            assert_eq!(suffix_ctx("gpt-6-luna-base[1m]"), Some(1_000_000));
            assert_eq!(suffix_ctx("gpt-6-luna-input[1m]"), Some(872_000));
        }

        #[test]
        fn parses_web_model_list_and_filters_kinds() {
            let body = r#"{"object":"list","data":[
                {"id":" tavily/search ","kind":"webSearch","owned_by":"tavily"},
                {"id":"firecrawl/scrape","kind":"webFetch"},
                {"id":"ignored/chat","kind":"chat","owned_by":"openai"},
                {"id":"missing-kind","owned_by":"other"},
                {"id":"   ","kind":"webSearch"},
                {"nope":1}
            ]}"#;
            let models = parse_web_models(body).unwrap();
            assert_eq!(
                models,
                vec![
                    RouterWebModel {
                        id: "tavily/search".to_string(),
                        kind: "webSearch".to_string(),
                        owned_by: Some("tavily".to_string()),
                    },
                    RouterWebModel {
                        id: "firecrawl/scrape".to_string(),
                        kind: "webFetch".to_string(),
                        owned_by: None,
                    },
                ]
            );

            let bare = r#"[{"id":"exa/search","kind":"webSearch","owned_by":"exa"}]"#;
            assert_eq!(parse_web_models(bare).unwrap().len(), 1);
        }

        #[test]
        fn allows_empty_web_model_list() {
            assert_eq!(
                parse_web_models(r#"{"object":"list","data":[]}"#).unwrap(),
                vec![]
            );
            assert_eq!(parse_web_models("[]").unwrap(), vec![]);
        }

        #[test]
        fn rejects_invalid_web_model_responses() {
            assert_eq!(parse_web_models("<html>").unwrap_err().code, "bad_response");
            assert_eq!(parse_web_models("{}").unwrap_err().code, "bad_response");
            assert_eq!(
                parse_web_models(r#"{"data":"not-an-array"}"#)
                    .unwrap_err()
                    .code,
                "bad_response"
            );
            assert_eq!(parse_web_models("42").unwrap_err().code, "bad_response");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_url_policy() {
        assert_eq!(
            validate_base_url(" https://router.example/v1/ ").unwrap(),
            "https://router.example/v1"
        );
        assert!(validate_base_url("http://localhost:8080/v1").is_ok());
        assert!(validate_base_url("http://127.0.0.1:4000").is_ok());
        assert!(validate_base_url("http://[::1]:4000/v1").is_ok());
        for bad in [
            "",
            "http://router.example/v1",
            "http://localhost.evil.example/v1",
            "ftp://router.example",
            "https://",
            "https://user:pw@router.example/v1",
            "https://router.example/v1?x=1",
            "https://router.example/#f",
            "https://router .example",
            "https://router.example/\nx",
            "router.example/v1",
        ] {
            assert_eq!(
                validate_base_url(bad).unwrap_err().code,
                "invalid_input",
                "{bad:?}"
            );
        }
    }

    #[test]
    fn config_escapes_and_refuses_injection() {
        assert_eq!(curl_quote(r#"a"b\c"#).unwrap(), r#""a\"b\\c""#);
        assert!(curl_quote("k\nurl = \"http://evil\"").is_err());
        assert!(curl_quote("k\r").is_err());
        assert!(curl_quote("k\0").is_err());

        let config = curl_config("https://r.example/v1/models", " sk-abc\"def ").unwrap();
        assert_eq!(
            config,
            "url = \"https://r.example/v1/models\"\n\
             header = \"Authorization: Bearer sk-abc\\\"def\"\n\
             header = \"Accept: application/json\"\n"
        );
        assert_eq!(config.lines().count(), 3);
        assert!(curl_config("https://r.example", "  ").is_err());
        assert!(curl_config("https://r.example", "bad\nkey").is_err());
    }

    #[test]
    fn splits_and_classifies_status() {
        assert_eq!(split_status("{\"a\":1}\n200"), Some((200, "{\"a\":1}")));
        assert_eq!(
            split_status("line1\nline2\n401"),
            Some((401, "line1\nline2"))
        );
        assert_eq!(split_status("\n200"), Some((200, "")));
        assert_eq!(split_status("no status"), None);
        assert_eq!(split_status("body\nabc"), None);
        assert!(check_status(200).is_ok());
        assert_eq!(check_status(401).unwrap_err().code, "invalid_key");
        assert_eq!(check_status(403).unwrap_err().code, "invalid_key");
        assert_eq!(check_status(500).unwrap_err().code, "bad_response");
        assert_eq!(check_status(404).unwrap_err().code, "bad_response");
    }

    #[test]
    fn builds_models_url_and_masks_keys() {
        assert_eq!(
            models_url("https://r.example/v1/"),
            "https://r.example/v1/models"
        );
        assert_eq!(
            web_models_url("https://r.example/v1/"),
            "https://r.example/v1/models/web"
        );
        assert_eq!(
            web_models_url("https://r.example/v1"),
            "https://r.example/v1/models/web"
        );
        assert_eq!(mask_key("sk-abcdefghijklmnop"), "sk-…mnop");
        assert_eq!(mask_key("short"), "••••••••");
        assert!(!mask_key("sk-abcdefghijklmnop").contains("defgh"));
    }

    #[test]
    fn normalizes_positive_context_window() {
        assert_eq!(positive_context_window(None), None);
        assert_eq!(positive_context_window(Some(0)), None);
        assert_eq!(positive_context_window(Some(1)), Some(1));
        assert_eq!(positive_context_window(Some(200_000)), Some(200_000));
        assert_eq!(
            positive_context_window(Some(i64::MAX as u64)),
            Some(i64::MAX as u64)
        );
        assert_eq!(positive_context_window(Some((i64::MAX as u64) + 1)), None);
        assert_eq!(positive_context_window(Some(u64::MAX)), None);
    }

    #[test]
    fn sanitizes_curl_errors_for_keys_urls_hosts_and_ports() {
        let https_base = "https://router.mesosfer.cloud/v1";
        let https_url = models_url(https_base);
        let local_base = "http://127.0.0.1:45678/v1";
        let local_web_url = web_models_url(local_base);

        // Empty / whitespace-only stderr falls back to "request failed",
        // and leading blank lines / trailing lines are ignored.
        assert_eq!(
            sanitize_curl_error("", &https_url, https_base, "sk-secret-key"),
            "request failed"
        );
        assert_eq!(
            sanitize_curl_error("  \n\t\n ", &https_url, https_base, "sk-secret-key"),
            "request failed"
        );
        assert_eq!(
            sanitize_curl_error(
                "\n  \n  curl: (6) Could not resolve host: router.mesosfer.cloud  \nignored second line sk-secret-key",
                &https_url,
                https_base,
                "sk-secret-key",
            ),
            "curl: (6) Could not resolve host: the router"
        );

        // Raw and whitespace-padded API keys are redacted.
        let raw_key_err = sanitize_curl_error(
            "curl: (22) Authorization: Bearer sk-secret-key-999 rejected",
            &https_url,
            https_base,
            "sk-secret-key-999",
        );
        assert!(!raw_key_err.contains("sk-secret-key-999"), "{raw_key_err}");
        assert!(raw_key_err.contains("[REDACTED]"), "{raw_key_err}");

        let padded_key_err = sanitize_curl_error(
            "curl: (22) Authorization: Bearer sk-padded-key-777 rejected",
            &https_url,
            https_base,
            "  sk-padded-key-777  ",
        );
        assert!(
            !padded_key_err.contains("sk-padded-key-777"),
            "{padded_key_err}"
        );
        assert_eq!(
            padded_key_err,
            "curl: (22) Authorization: Bearer [REDACTED] rejected"
        );

        // Full https:// and http://127.0.0.1:45678/v1/models/web URLs and arbitrary
        // http(s):// tokens become "the router" with no scheme/host/port remaining.
        let full_https_err = sanitize_curl_error(
            "curl: (35) SSL error for https://router.mesosfer.cloud/v1/models using key sk-secret-key",
            &https_url,
            https_base,
            "sk-secret-key",
        );
        assert_eq!(
            full_https_err,
            "curl: (35) SSL error for the router using key [REDACTED]"
        );
        assert!(!full_https_err.contains("https://"));
        assert!(!full_https_err.contains("router.mesosfer.cloud"));

        let full_local_err = sanitize_curl_error(
            "curl: (22) The requested URL returned error: 502 from http://127.0.0.1:45678/v1/models/web",
            &local_web_url,
            local_base,
            "sk-local",
        );
        assert_eq!(
            full_local_err,
            "curl: (22) The requested URL returned error: 502 from the router"
        );
        assert!(!full_local_err.contains("http://"));
        assert!(!full_local_err.contains("127.0.0.1"));
        assert!(!full_local_err.contains("45678"));

        let extra_url_err = sanitize_curl_error(
            "curl: (47) Redirected to <https://other.internal:8443/login?next=1> from http://127.0.0.1:45678/v1/",
            &local_web_url,
            local_base,
            "sk-local",
        );
        assert_eq!(
            extra_url_err,
            "curl: (47) Redirected to <the router> from the router"
        );
        assert!(!extra_url_err.contains("https://"));
        assert!(!extra_url_err.contains("http://"));
        assert!(!extra_url_err.contains("other.internal"));
        assert!(!extra_url_err.contains("8443"));

        // Bare hostnames and host+port forms scrub hostname, port, and scheme.
        let dns_err = sanitize_curl_error(
            "curl: (6) Could not resolve host: router.mesosfer.cloud",
            &https_url,
            https_base,
            "sk-secret-key",
        );
        assert_eq!(dns_err, "curl: (6) Could not resolve host: the router");
        assert!(!dns_err.contains("router.mesosfer.cloud"));
        assert!(!dns_err.contains("http://"));
        assert!(!dns_err.contains("https://"));

        let connect_err = sanitize_curl_error(
            "curl: (7) Failed to connect to 127.0.0.1 port 45678",
            &local_web_url,
            local_base,
            "sk-local",
        );
        assert_eq!(connect_err, "curl: (7) Failed to connect to the router");
        assert!(!connect_err.contains("127.0.0.1"));
        assert!(!connect_err.contains("45678"));
        assert!(!connect_err.contains("http://"));
        assert!(!connect_err.contains("https://"));

        let connect_timed_err = sanitize_curl_error(
            "curl: (7) Failed to connect to 127.0.0.1 port 45678 after 0 ms: Couldn't connect to server",
            &local_web_url,
            local_base,
            "sk-local",
        );
        assert_eq!(
            connect_timed_err,
            "curl: (7) Failed to connect to the router after 0 ms: Couldn't connect to server"
        );
        assert!(!connect_timed_err.contains("127.0.0.1"));
        assert!(!connect_timed_err.contains("45678"));

        let authority_err = sanitize_curl_error(
            "curl: (7) Failed to connect to 127.0.0.1:45678",
            &local_web_url,
            local_base,
            "sk-local",
        );
        assert_eq!(authority_err, "curl: (7) Failed to connect to the router");
        assert!(!authority_err.contains("127.0.0.1"));
        assert!(!authority_err.contains("45678"));

        // IPv6 host+port (both bracketed and curl's unbracketed format).
        let v6_base = "http://[::1]:45678/v1";
        let v6_url = web_models_url(v6_base);
        let v6_err = sanitize_curl_error(
            "curl: (7) Failed to connect to ::1 port 45678 after 1 ms: Couldn't connect to server",
            &v6_url,
            v6_base,
            "sk-local",
        );
        assert_eq!(
            v6_err,
            "curl: (7) Failed to connect to the router after 1 ms: Couldn't connect to server"
        );
        assert!(!v6_err.contains("::1"));
        assert!(!v6_err.contains("45678"));

        // Hostname containing "router" does not double-replace emitted "the router",
        // and numeric port matching respects digit boundaries.
        let router_host_base = "https://router:80/v1";
        let router_host_url = models_url(router_host_base);
        let no_double = sanitize_curl_error(
            "curl: (7) Failed on https://router:80/v1/models (port 8080 unrelated) at router",
            &router_host_url,
            router_host_base,
            "sk-local",
        );
        assert_eq!(
            no_double,
            "curl: (7) Failed on the router (port 8080 unrelated) at the router"
        );
    }

    #[test]
    fn infers_and_resolves_bracketed_context_window_suffixes() {
        assert_eq!(
            infer_context_window_from_model_id("gpt-6-luna[1m]"),
            Some(1_000_000)
        );
        assert_eq!(
            infer_context_window_from_model_id("claude-sonnet-4-6[1M]"),
            Some(1_000_000)
        );
        assert_eq!(
            infer_context_window_from_model_id("model[1.5m]"),
            Some(1_500_000)
        );
        assert_eq!(
            infer_context_window_from_model_id("model[200k]"),
            Some(200_000)
        );
        assert_eq!(infer_context_window_from_model_id("auto"), None);
        assert_eq!(infer_context_window_from_model_id("fake-large"), None);
        assert_eq!(infer_context_window_from_model_id("b"), None);
        assert_eq!(infer_context_window_from_model_id("[1m]"), None);
        assert_eq!(infer_context_window_from_model_id("model[]"), None);
        assert_eq!(infer_context_window_from_model_id("model[0m]"), None);
        assert_eq!(infer_context_window_from_model_id("model[1.2.3m]"), None);

        assert_eq!(
            resolve_model_context_window("gpt-6-luna[1m]", None),
            Some(1_000_000)
        );
        assert_eq!(
            resolve_model_context_window("gpt-6-luna[1m]", Some(200_000)),
            Some(1_000_000)
        );
        assert_eq!(
            resolve_model_context_window("gpt-6-luna[1m]", Some(272_000)),
            Some(1_000_000)
        );
        assert_eq!(
            resolve_model_context_window("gpt-6-luna[1m]", Some(872_000)),
            Some(872_000)
        );
        assert_eq!(
            resolve_model_context_window("gpt-6-luna[1m]", Some(1_000_000)),
            Some(1_000_000)
        );
        assert_eq!(
            resolve_model_context_window("auto", Some(200_000)),
            Some(200_000)
        );
        assert_eq!(resolve_model_context_window("auto", None), None);
    }

    #[test]
    fn normalizes_and_computes_auto_compact_percent_limits() {
        assert_eq!(normalize_auto_compact_percent(None), 85);
        assert_eq!(normalize_auto_compact_percent(Some(10)), 50);
        assert_eq!(normalize_auto_compact_percent(Some(50)), 50);
        assert_eq!(normalize_auto_compact_percent(Some(85)), 85);
        assert_eq!(normalize_auto_compact_percent(Some(99)), 90);

        assert_eq!(auto_compact_limit_for_window(1_000_000, 85), 850_000);
        assert_eq!(auto_compact_limit_for_window(200_000, 85), 170_000);
        assert_eq!(auto_compact_limit_for_window(1_000_000, 75), 750_000);
        assert_eq!(auto_compact_limit_for_window(1, 85), 0);

        let max_ctx = i64::MAX as u64;
        assert_eq!(
            auto_compact_limit_for_window(max_ctx, 85),
            ((max_ctx as u128 * 85) / 100) as u64
        );
    }

    #[test]
    fn ensures_multi_agent_v2_default_in_config_toml() {
        assert_eq!(
            ensure_multi_agent_v2_default_in_toml(""),
            Some("[features]\nmulti_agent_v2 = true\n".to_string())
        );
        assert_eq!(
            ensure_multi_agent_v2_default_in_toml("approval_policy = \"on-request\"\n"),
            Some(
                "approval_policy = \"on-request\"\n\n[features]\nmulti_agent_v2 = true\n"
                    .to_string()
            )
        );
        assert_eq!(
            ensure_multi_agent_v2_default_in_toml(
                "model = \"gpt-5.3-codex\"\n\n[features]\nmemories = true\n"
            ),
            Some(
                "model = \"gpt-5.3-codex\"\n\n[features]\nmulti_agent_v2 = true\nmemories = true\n"
                    .to_string()
            )
        );
        assert_eq!(
            ensure_multi_agent_v2_default_in_toml(
                "[features]\nmulti_agent = true # deprecated\nmemories = true\n"
            ),
            Some("[features]\nmulti_agent_v2 = true\nmemories = true\n".to_string())
        );
        assert_eq!(
            ensure_multi_agent_v2_default_in_toml("[features]\nmulti_agent = false\n"),
            Some("[features]\nmulti_agent_v2 = true\nmulti_agent = false\n".to_string())
        );
        assert_eq!(
            ensure_multi_agent_v2_default_in_toml("[features]\nmulti_agent_v2 = false\n"),
            None
        );
        assert_eq!(
            ensure_multi_agent_v2_default_in_toml("[features]\nmulti_agent_v2 = true\n"),
            None
        );
        assert_eq!(
            ensure_multi_agent_v2_default_in_toml("[features.multi_agent_v2]\nenabled = false\n"),
            None
        );
        assert_eq!(
            ensure_multi_agent_v2_default_in_toml("features.multi_agent_v2 = false\n"),
            None
        );
        assert_eq!(
            ensure_multi_agent_v2_default_in_toml("features = { memories = true }\n"),
            None
        );
        assert_eq!(
            ensure_multi_agent_v2_default_in_toml("features.multi_agent = true\r\n"),
            Some("features.multi_agent_v2 = true\r\n".to_string())
        );
        assert_eq!(
            ensure_multi_agent_v2_default_in_toml(
                "model = \"x\"\r\n\r\n[features]\r\n  memories = true\r\n"
            ),
            Some(
                "model = \"x\"\r\n\r\n[features]\r\n  multi_agent_v2 = true\r\n  memories = true\r\n"
                    .to_string()
            )
        );
    }

    #[test]
    fn validate_base_url_rejects_malformed_and_traversal_inputs() {
        assert!(validate_base_url("https://example.com:abc").is_err());
        assert!(validate_base_url("https://[::1]garbage/v1").is_err());
        assert!(validate_base_url("https://evil.com\\@good.com").is_err());
        assert!(validate_base_url("https://example.com/a/../v1").is_err());
    }
}
