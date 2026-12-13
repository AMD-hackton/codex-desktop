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
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err(RouterError::new(
            "invalid_input",
            "base URL needs a host and must not embed credentials",
        ));
    }
    // `host:port`, or `[v6]:port`.
    let host = if authority.starts_with('[') {
        match authority.find(']') {
            Some(end) => &authority[..=end],
            None => authority,
        }
    } else {
        authority.split(':').next().unwrap_or("")
    };
    if host.is_empty() {
        return Err(RouterError::new("invalid_input", "base URL needs a host"));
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

#[cfg(not(router_standalone))]
pub use remote::{fetch_models, parse_models, RouterModel};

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

    /// Parses `{ "object": "list", "data": [{ "id": ..., "owned_by": ...,
    /// "context_length": ... }] }` (a bare array is tolerated too).
    pub fn parse_models(body: &str) -> Result<Vec<RouterModel>, RouterError> {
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
                Some(RouterModel {
                    id: id.to_string(),
                    owned_by: entry
                        .get("owned_by")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    context_length: CONTEXT_LENGTH_KEYS.iter().find_map(|key| {
                        positive_context_window(entry.get(*key).and_then(Value::as_u64))
                    }),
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

    /// `GET {base_url}/models` through the system `curl`.
    pub async fn fetch_models(
        base_url: &str,
        api_key: &str,
    ) -> Result<Vec<RouterModel>, RouterError> {
        let base = validate_base_url(base_url)?;
        let config = curl_config(&models_url(&base), api_key)?;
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
            let detail = stderr.lines().next().unwrap_or("request failed").trim();
            return Err(RouterError::new("network", detail.to_string()));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        let (status, body) = split_status(&stdout)
            .ok_or_else(|| RouterError::new("bad_response", "curl returned no status"))?;
        check_status(status)?;
        parse_models(body)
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
}
