//! Optional third-party Responses-compatible provider for the sidecar.
//!
//! The engine already has a first-class provider concept (`model_provider` plus a
//! `[model_providers.<id>]` table), so the shell does not need a parallel
//! abstraction: it only injects `-c` overrides when spawning `codex app-server`.
//! Nothing in the app-server protocol changes, and the default path (no config)
//! is byte-for-byte the old command line.
//!
//! Settings are read from two sources, environment first:
//!
//! | environment                 | file (`<CODEX_HOME>/desktop-provider.json`) |
//! | --------------------------- | ------------------------------------------ |
//! | `CODEX_DESKTOP_BASE_URL`    | `baseUrl`                                  |
//! | `CODEX_DESKTOP_PROVIDER`    | `provider` (default `custom`)              |
//! | `CODEX_DESKTOP_PROVIDER_NAME` | `name` (default: provider id)            |
//! | `CODEX_DESKTOP_MODEL`       | `model` (optional)                         |
//! | `CODEX_DESKTOP_API_KEY_ENV` | `envKey` (name of the variable to read)    |
//! | `CODEX_DESKTOP_API_KEY`     | `apiKey` (handed to the child's env only)  |
//!
//! An API key supplied here is passed to the child through the environment — it
//! never appears in the command line or in the engine's config file.

use crate::router::{mask_key, DEFAULT_BASE_URL};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tokio::process::Command;

/// A provider the shell should select instead of the built-in OpenAI backend.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderConfig {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub model: Option<String>,
    pub env_key: Option<String>,
    pub api_key: Option<String>,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProviderFile {
    #[serde(skip_serializing_if = "Option::is_none")]
    provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    base_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    env_key: Option<String>,
    /// Stored in **plaintext** (see `write_private`): the file is the only
    /// place the desktop shell keeps the key between launches.
    #[serde(skip_serializing_if = "Option::is_none")]
    api_key: Option<String>,
}

impl ProviderConfig {
    /// Loads the override, returning `None` when no base URL is configured.
    ///
    /// Environment variables win over the file so a one-off run can point at a
    /// different router without editing anything on disk.
    pub fn load() -> Option<Self> {
        let file = read_file().unwrap_or_default();

        let pick =
            |env: &str, from_file: Option<String>| pick_value(std::env::var(env).ok(), from_file);

        let base_url = pick("CODEX_DESKTOP_BASE_URL", file.base_url)?;
        if !is_valid_http_base_url(&base_url) {
            eprintln!("[provider] ignoring invalid http(s) base URL: {base_url:?}");
            return None;
        }

        let raw_id =
            pick("CODEX_DESKTOP_PROVIDER", file.provider).unwrap_or_else(|| "custom".to_string());
        let id = sanitize_id(&raw_id);
        let name = pick("CODEX_DESKTOP_PROVIDER_NAME", file.name).unwrap_or_else(|| id.clone());
        let env_key = pick("CODEX_DESKTOP_API_KEY_ENV", file.env_key).filter(|value| {
            let valid = is_valid_env_key(value);
            if !valid {
                eprintln!("[provider] ignoring invalid env_key: {value:?}");
            }
            valid
        });
        let api_key = pick("CODEX_DESKTOP_API_KEY", file.api_key).filter(|value| {
            let valid = is_valid_api_key(value);
            if !valid {
                eprintln!("[provider] ignoring invalid api_key containing a NUL byte");
            }
            valid
        });

        Some(Self {
            id,
            name,
            base_url: base_url.trim_end_matches('/').to_string(),
            model: pick("CODEX_DESKTOP_MODEL", file.model),
            env_key,
            api_key,
        })
    }

    /// Environment variable the provider should read its key from.
    ///
    /// A key stored in the desktop config is exported under a shell-owned name
    /// so the provider table itself stays free of secrets.
    pub fn key_env(&self) -> Option<String> {
        match (&self.env_key, &self.api_key) {
            (Some(name), _) => Some(name.clone()),
            (None, Some(_)) => Some("CODEX_PROVIDER_API_KEY".to_string()),
            (None, None) => None,
        }
    }

    /// `key=value` pairs for `codex -c`, in the engine's TOML override syntax.
    pub fn overrides(&self) -> Vec<String> {
        let id = sanitize_id(&self.id);
        let table = format!("model_providers.{id}");
        let mut overrides = vec![
            format!("model_provider={}", toml_string(&id)),
            format!("{table}.name={}", toml_string(&self.name)),
            format!("{table}.base_url={}", toml_string(&self.base_url)),
            // The engine only speaks the Responses wire protocol, but state it
            // explicitly so a future default change cannot silently break this.
            format!("{table}.wire_api=\"responses\""),
            // Skip the OpenAI login screen: credentials come from the key env.
            format!("{table}.requires_openai_auth=false"),
        ];
        if let Some(model) = &self.model {
            overrides.push(format!("model={}", toml_string(model)));
        }
        if let Some(env_key) = self.key_env() {
            overrides.push(format!("{table}.env_key={}", toml_string(&env_key)));
        }
        overrides
    }

    /// Applies the overrides and credentials to the child command.
    pub fn apply(&self, command: &mut Command) {
        for pair in self.overrides() {
            // Globals must precede the subcommand for `codex`'s clap parser.
            command.arg("-c").arg(pair);
        }
        if let (Some(env_key), Some(api_key)) = (self.key_env(), self.api_key.as_ref()) {
            command.env(env_key, api_key);
        }
    }
}

/// What the login gate and Settings > Account need to know.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderStatus {
    /// Router base URL the app talks to (read-only in the UI).
    pub base_url: String,
    pub logged_in: bool,
    /// `none`, `file` (`desktop-provider.json`, removable by Log out) or
    /// `environment` (`CODEX_DESKTOP_API_KEY*`, which the app cannot clear).
    pub source: &'static str,
    pub key_masked: Option<String>,
    pub model: Option<String>,
    pub name: Option<String>,
    /// Absolute path of the plaintext key file, shown so the user knows where
    /// the key lives.
    pub key_file: Option<String>,
}

/// Base URL for a fresh login: environment override, else the stored one,
/// else the built-in router.
pub fn default_base_url() -> String {
    let file = read_file().unwrap_or_default();
    pick_value(std::env::var("CODEX_DESKTOP_BASE_URL").ok(), file.base_url)
        .map(|url| url.trim_end_matches('/').to_string())
        .unwrap_or_else(|| DEFAULT_BASE_URL.to_string())
}

fn env_nonempty(name: &str) -> bool {
    std::env::var(name).ok().and_then(trim_non_empty).is_some()
}

pub fn status() -> ProviderStatus {
    let config = ProviderConfig::load();
    let key_from_env_name = config
        .as_ref()
        .and_then(|c| c.env_key.as_ref())
        .is_some_and(|name| env_nonempty(name));
    let key_from_env_var = env_nonempty("CODEX_DESKTOP_API_KEY");
    let has_key = config.as_ref().is_some_and(|c| c.api_key.is_some()) || key_from_env_name;
    let source = if !has_key {
        "none"
    } else if key_from_env_var || key_from_env_name {
        "environment"
    } else {
        "file"
    };
    ProviderStatus {
        base_url: config
            .as_ref()
            .map(|c| c.base_url.clone())
            .unwrap_or_else(default_base_url),
        logged_in: has_key,
        source,
        key_masked: config
            .as_ref()
            .and_then(|c| c.api_key.as_deref())
            .map(mask_key),
        model: config.as_ref().and_then(|c| c.model.clone()),
        name: config.as_ref().map(|c| c.name.clone()),
        key_file: (source == "file")
            .then(config_path)
            .flatten()
            .map(|p| p.to_string_lossy().into_owned()),
    }
}

/// Key to use when the webview asks for models without sending one: the
/// stored/env key, never one that only exists as a named env variable.
pub fn stored_api_key() -> Option<String> {
    ProviderConfig::load().and_then(|c| c.api_key)
}

/// Persists a successful login to `<CODEX_HOME>/desktop-provider.json`,
/// preserving unrelated fields a user may have written by hand.
pub fn save_login(base_url: &str, api_key: &str, model: &str) -> Result<(), String> {
    let path = config_path().ok_or("cannot locate CODEX_HOME or the home directory")?;
    let mut file = read_file().unwrap_or_default();
    file.base_url = Some(base_url.to_string());
    file.api_key = Some(api_key.to_string());
    file.env_key = None;
    file.model = Some(model.to_string());
    file.provider.get_or_insert_with(|| "router".to_string());
    file.name
        .get_or_insert_with(|| "Mesosfer Router".to_string());
    write_private(&path, &file)
}

/// Forgets the stored key and model (everything else in the file stays).
pub fn clear_login() -> Result<(), String> {
    let Some(path) = config_path() else {
        return Ok(());
    };
    if !path.exists() {
        return Ok(());
    }
    let mut file = read_file().unwrap_or_default();
    file.api_key = None;
    file.model = None;
    write_private(&path, &file)
}

/// Atomically writes the file with owner-only permissions (0600 on unix; on
/// Windows the user profile's ACL applies). The key is **not encrypted**.
fn write_private(path: &std::path::Path, file: &ProviderFile) -> Result<(), String> {
    use std::io::Write;
    let parent = path.parent().ok_or("invalid provider file path")?;
    std::fs::create_dir_all(parent)
        .map_err(|err| format!("cannot create {}: {err}", parent.display()))?;
    let text = serde_json::to_string_pretty(file).map_err(|err| err.to_string())?;
    let tmp = path.with_extension("json.tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut handle = options
        .open(&tmp)
        .map_err(|err| format!("cannot write {}: {err}", tmp.display()))?;
    #[cfg(unix)]
    {
        // A pre-existing temp file keeps its old mode; force 0600 regardless.
        use std::os::unix::fs::PermissionsExt;
        handle
            .set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|err| err.to_string())?;
    }
    handle
        .write_all(text.as_bytes())
        .and_then(|_| handle.sync_all())
        .map_err(|err| format!("cannot write {}: {err}", tmp.display()))?;
    drop(handle);
    std::fs::rename(&tmp, path).map_err(|err| format!("cannot replace {}: {err}", path.display()))
}

fn trim_non_empty(value: String) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn pick_value(env_value: Option<String>, file_value: Option<String>) -> Option<String> {
    env_value
        .and_then(trim_non_empty)
        .or_else(|| file_value.and_then(trim_non_empty))
}

fn read_file() -> Option<ProviderFile> {
    let path = config_path()?;
    let text = std::fs::read_to_string(&path).ok()?;
    match serde_json::from_str::<ProviderFile>(&text) {
        Ok(file) => Some(file),
        Err(err) => {
            eprintln!("[provider] cannot parse {}: {err}", path.display());
            None
        }
    }
}

/// `<CODEX_HOME>/desktop-provider.json`, next to the engine's own `config.toml`.
fn config_path() -> Option<PathBuf> {
    if let Ok(home) = std::env::var("CODEX_HOME") {
        if !home.trim().is_empty() {
            return Some(PathBuf::from(home).join("desktop-provider.json"));
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()?;
    Some(
        PathBuf::from(home)
            .join(".codex")
            .join("desktop-provider.json"),
    )
}

fn is_valid_http_base_url(url: &str) -> bool {
    if url.chars().any(|ch| ch.is_whitespace() || ch.is_control()) {
        return false;
    }
    let rest = if url
        .get(..8)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https://"))
    {
        &url[8..]
    } else if url
        .get(..7)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("http://"))
    {
        &url[7..]
    } else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    !authority.is_empty()
}

fn is_valid_env_key(value: &str) -> bool {
    !value.is_empty()
        && !value
            .chars()
            .any(|ch| ch == '=' || ch.is_whitespace() || ch.is_control())
}

fn is_valid_api_key(value: &str) -> bool {
    !value.is_empty() && !value.contains('\0')
}

/// Provider ids become TOML table keys, so keep them to a conservative set.
fn sanitize_id(raw: &str) -> String {
    let sanitized: String = raw
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if sanitized.is_empty() {
        "custom".to_string()
    } else {
        sanitized
    }
}

fn toml_string(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len() + 2);
    escaped.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            '\u{0008}' => escaped.push_str("\\b"),
            '\u{000C}' => escaped.push_str("\\f"),
            ch if ch < '\u{0020}' || ch == '\u{007F}' => {
                escaped.push_str(&format!("\\u{:04X}", ch as u32));
            }
            ch => escaped.push(ch),
        }
    }
    escaped.push('"');
    escaped
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> ProviderConfig {
        ProviderConfig {
            id: "router".to_string(),
            name: "Router".to_string(),
            base_url: "https://router.example/v1".to_string(),
            model: Some("auto".to_string()),
            env_key: None,
            api_key: Some("sk-test".to_string()),
        }
    }

    #[test]
    fn publishes_provider_table_and_model() {
        let overrides = sample().overrides();
        assert!(overrides.contains(&"model_provider=\"router\"".to_string()));
        assert!(overrides.contains(
            &"model_providers.router.base_url=\"https://router.example/v1\"".to_string()
        ));
        assert!(overrides.contains(&"model_providers.router.wire_api=\"responses\"".to_string()));
        assert!(
            overrides.contains(&"model_providers.router.requires_openai_auth=false".to_string())
        );
        assert!(overrides.contains(&"model=\"auto\"".to_string()));
        // A key from the config file is exported under a shell-owned name; the
        // secret itself must never reach the command line.
        assert!(overrides
            .contains(&"model_providers.router.env_key=\"CODEX_PROVIDER_API_KEY\"".to_string()));
        assert!(!overrides.iter().any(|entry| entry.contains("sk-test")));
    }

    #[test]
    fn explicit_env_key_wins_over_managed_name() {
        let mut config = sample();
        config.api_key = None;
        config.env_key = Some("MESOSFER_API_KEY".to_string());
        assert_eq!(config.key_env().as_deref(), Some("MESOSFER_API_KEY"));
        assert!(config
            .overrides()
            .contains(&"model_providers.router.env_key=\"MESOSFER_API_KEY\"".to_string()));
    }

    #[test]
    fn sanitizes_ids_and_escapes_strings() {
        assert_eq!(sanitize_id("my.router:1"), "my_router_1");
        assert_eq!(sanitize_id(""), "custom");
        assert_eq!(toml_string(r#"a"b\c"#), r#""a\"b\\c""#);
        assert_eq!(
            toml_string("line1\nline2\r\t\u{0008}\u{000C}\u{0000}\u{007F}"),
            r#""line1\nline2\r\t\b\f\u0000\u007F""#
        );
        assert_eq!(
            toml_string("café\n日本語\u{0001}\u{001F}\u{007F}🚀"),
            r#""café\n日本語\u0001\u001F\u007F🚀""#
        );
    }

    #[test]
    fn validates_http_base_urls() {
        assert!(is_valid_http_base_url("https://router.example/v1"));
        assert!(is_valid_http_base_url("http://localhost:8080"));
        assert!(is_valid_http_base_url("http://127.0.0.1:4000/v1?x=1#frag"));
        assert!(is_valid_http_base_url("HTTPS://router.example/v1"));
        assert!(is_valid_http_base_url("HTTP://localhost:8080"));
        assert!(is_valid_http_base_url("HtTpS://router.example"));

        assert!(!is_valid_http_base_url("https://router.example /v1"));
        assert!(!is_valid_http_base_url(" https://router.example/v1"));
        assert!(!is_valid_http_base_url("https://router.example/v1\n"));
        assert!(!is_valid_http_base_url("https://router.example/v1\r"));
        assert!(!is_valid_http_base_url("https://router.example/v1\t"));
        assert!(!is_valid_http_base_url("https://router.example/\u{0000}"));
        assert!(!is_valid_http_base_url(
            "https://router.example/\u{001B}[31m"
        ));
        assert!(!is_valid_http_base_url("https://router.example/\u{007F}"));
        assert!(!is_valid_http_base_url("https://router.example/\u{00A0}"));

        assert!(!is_valid_http_base_url("https://"));
        assert!(!is_valid_http_base_url("http://"));
        assert!(!is_valid_http_base_url("https:///path"));
        assert!(!is_valid_http_base_url("http:///path"));
        assert!(!is_valid_http_base_url("https://?query=1"));
        assert!(!is_valid_http_base_url("https://#frag"));
        assert!(!is_valid_http_base_url(""));
        assert!(!is_valid_http_base_url("ftp://router.example"));
        assert!(!is_valid_http_base_url("https:router.example"));
        assert!(!is_valid_http_base_url("€€€"));
    }

    #[test]
    fn validates_env_and_api_keys() {
        assert!(is_valid_env_key("MESOSFER_API_KEY"));
        assert!(!is_valid_env_key(""));
        assert!(!is_valid_env_key("BAD=KEY"));
        assert!(!is_valid_env_key("BAD KEY"));
        assert!(!is_valid_env_key("BAD\nKEY"));
        assert!(!is_valid_env_key("BAD\tKEY"));
        assert!(!is_valid_env_key("BAD\0KEY"));
        assert!(!is_valid_env_key("BAD\u{001B}KEY"));
        assert!(!is_valid_env_key("BAD\u{007F}KEY"));

        assert!(is_valid_api_key("sk-test=123"));
        assert!(!is_valid_api_key(""));
        assert!(!is_valid_api_key("sk-test\0bad"));
        assert!(!is_valid_api_key("\0"));
    }

    #[test]
    fn overrides_sanitizes_unsanitized_id() {
        let mut config = sample();
        config.id = "my.router:1\n[evil]".to_string();
        let overrides = config.overrides();
        assert!(overrides.contains(&"model_provider=\"my_router_1__evil_\"".to_string()));
        assert!(overrides.contains(
            &"model_providers.my_router_1__evil_.base_url=\"https://router.example/v1\""
                .to_string()
        ));
        assert!(overrides.contains(
            &"model_providers.my_router_1__evil_.env_key=\"CODEX_PROVIDER_API_KEY\"".to_string()
        ));
        assert!(overrides
            .iter()
            .all(|entry| !entry.contains("my.router:1") && !entry.contains('\n')));

        config.id = String::new();
        let empty_id_overrides = config.overrides();
        assert!(empty_id_overrides.contains(&"model_provider=\"custom\"".to_string()));
        assert!(empty_id_overrides.contains(&"model_providers.custom.name=\"Router\"".to_string()));
    }

    #[test]
    fn picks_trimmed_env_and_falls_back_when_env_is_empty() {
        assert_eq!(
            pick_value(
                Some("  https://env.example/v1  ".to_string()),
                Some("https://file.example/v1".to_string()),
            )
            .as_deref(),
            Some("https://env.example/v1")
        );
        assert_eq!(
            pick_value(
                Some(String::new()),
                Some("  https://file.example/v1\n".to_string()),
            )
            .as_deref(),
            Some("https://file.example/v1")
        );
        assert_eq!(
            pick_value(
                Some(" \t\r\n ".to_string()),
                Some("  custom-provider  ".to_string()),
            )
            .as_deref(),
            Some("custom-provider")
        );
        assert_eq!(
            pick_value(None, Some("  gpt-5  ".to_string())).as_deref(),
            Some("gpt-5")
        );
        assert_eq!(
            pick_value(Some("   ".to_string()), Some(" \t ".to_string())),
            None
        );
        assert_eq!(pick_value(Some(String::new()), None), None);
        assert_eq!(pick_value(None, Some("   ".to_string())), None);
        assert_eq!(pick_value(None, None), None);
    }
}
