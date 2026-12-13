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
//! | `CODEX_DESKTOP_BASE_URL`       | `baseUrl`                                  |
//! | `CODEX_DESKTOP_PROVIDER`       | `provider` (default `custom`)              |
//! | `CODEX_DESKTOP_PROVIDER_NAME`  | `name` (default: provider id)              |
//! | `CODEX_DESKTOP_MODEL`          | `model` (optional)                         |
//! | `CODEX_DESKTOP_CONTEXT_WINDOW` | `contextLength` (optional)                 |
//! | `CODEX_DESKTOP_API_KEY_ENV`    | `envKey` (name of the variable to read)    |
//! | `CODEX_DESKTOP_API_KEY`        | `apiKey` (handed to the child's env only)  |
//!
//! An API key supplied here is passed to the child through the environment — it
//! never appears in the command line or in the engine's config file.

use crate::router::{mask_key, positive_context_window, DEFAULT_BASE_URL};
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
    pub context_length: Option<u64>,
    pub context_from_env: bool,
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
    context_length: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    env_key: Option<String>,
    /// Stored in **plaintext** (see `write_private`): the file is the only
    /// place the desktop shell keeps the key between launches.
    #[serde(skip_serializing_if = "Option::is_none")]
    api_key: Option<String>,
}

#[derive(Debug, Default)]
struct ProviderEnv {
    base_url: Option<String>,
    provider: Option<String>,
    provider_name: Option<String>,
    model: Option<String>,
    context_window: Option<String>,
    api_key_env: Option<String>,
    api_key: Option<String>,
}

impl ProviderEnv {
    fn from_process() -> Self {
        let var = |name: &str| std::env::var(name).ok();
        Self {
            base_url: var("CODEX_DESKTOP_BASE_URL"),
            provider: var("CODEX_DESKTOP_PROVIDER"),
            provider_name: var("CODEX_DESKTOP_PROVIDER_NAME"),
            model: var("CODEX_DESKTOP_MODEL"),
            context_window: var("CODEX_DESKTOP_CONTEXT_WINDOW"),
            api_key_env: var("CODEX_DESKTOP_API_KEY_ENV"),
            api_key: var("CODEX_DESKTOP_API_KEY"),
        }
    }
}

impl ProviderConfig {
    /// Loads the override, returning `None` when no base URL is configured.
    ///
    /// Environment variables win over the file so a one-off run can point at a
    /// different router without editing anything on disk.
    pub fn load() -> Option<Self> {
        let file = read_file().unwrap_or_default();
        Self::load_from(file, ProviderEnv::from_process())
    }

    fn load_from(file: ProviderFile, env: ProviderEnv) -> Option<Self> {
        let env_base_url = env.base_url.and_then(trim_non_empty);
        let base_url_overridden = env_base_url.as_ref().is_some_and(|env_url| {
            file.base_url
                .as_deref()
                .map(str::trim)
                .map(|f| f.trim_end_matches('/'))
                != Some(env_url.trim_end_matches('/'))
        });

        let base_url = env_base_url.or_else(|| file.base_url.and_then(trim_non_empty))?;
        if !is_valid_http_base_url(&base_url) {
            eprintln!("[provider] ignoring invalid http(s) base URL: {base_url:?}");
            return None;
        }

        // Never inherit credentials, model, or context window from a stored
        // router file when the environment points at a different base URL.
        let (file_model, file_context_length, file_env_key, file_api_key) = if base_url_overridden {
            (None, None, None, None)
        } else {
            (file.model, file.context_length, file.env_key, file.api_key)
        };

        let raw_id =
            pick_value(env.provider, file.provider).unwrap_or_else(|| "custom".to_string());
        let id = sanitize_id(&raw_id);
        let name = pick_value(env.provider_name, file.name).unwrap_or_else(|| id.clone());

        let env_model = env.model.and_then(trim_non_empty);
        let trimmed_file_model = file_model.and_then(trim_non_empty);
        let model_overridden = env_model.as_ref().is_some_and(|m| {
            base_url_overridden || trimmed_file_model.as_deref() != Some(m.as_str())
        });
        let model = env_model.or(trimmed_file_model);

        let (context_length, context_from_env) = resolve_context_length(
            env.context_window,
            file_context_length,
            !(base_url_overridden || model_overridden),
        );

        let env_key = pick_value(env.api_key_env, file_env_key).filter(|value| {
            let valid = is_valid_env_key(value);
            if !valid {
                eprintln!("[provider] ignoring invalid env_key: {value:?}");
            }
            valid
        });
        let api_key = pick_value(env.api_key, file_api_key).filter(|value| {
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
            model,
            context_length,
            context_from_env,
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
        // Only pin context limits on the CLI when forced from the environment;
        // otherwise `config/batchWrite` (`reloadUserConfig: true`) updates and
        // clears `model_context_window` dynamically on model switches.
        if self.context_from_env {
            if let Some(ctx) = positive_context_window(self.context_length) {
                overrides.push(format!("model_context_window={ctx}"));
                let auto_limit = ((ctx as u128 * 9) / 10) as u64;
                if auto_limit > 0 {
                    overrides.push(format!("model_auto_compact_token_limit={auto_limit}"));
                }
            }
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
        command.env("CODEX_PROVIDER_BASE_URL", &self.base_url);
        if let Some(env_key) = self.key_env() {
            command.env("CODEX_PROVIDER_API_KEY_ENV", &env_key);
            if let Some(api_key) = self.api_key.as_ref() {
                command.env(env_key, api_key);
            }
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
    pub context_length: Option<u64>,
    pub context_from_env: bool,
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
        context_length: config.as_ref().and_then(|c| c.context_length),
        context_from_env: config.as_ref().is_some_and(|c| c.context_from_env),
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
pub fn save_login(
    base_url: &str,
    api_key: &str,
    model: &str,
    context_length: Option<u64>,
) -> Result<(), String> {
    let path = config_path().ok_or("cannot locate CODEX_HOME or the home directory")?;
    save_login_at(&path, base_url, api_key, model, context_length)
}

fn save_login_at(
    path: &std::path::Path,
    base_url: &str,
    api_key: &str,
    model: &str,
    context_length: Option<u64>,
) -> Result<(), String> {
    let _guard = lock_file();
    let mut file = read_file_at(path).unwrap_or_default();
    file.base_url = Some(base_url.to_string());
    file.api_key = Some(api_key.to_string());
    file.env_key = None;
    file.model = Some(model.to_string());
    file.context_length = positive_context_window(context_length);
    file.provider.get_or_insert_with(|| "router".to_string());
    file.name
        .get_or_insert_with(|| "Mesosfer Router".to_string());
    write_private(path, &file)
}

const MODEL_PERSIST_BLOCKING_ENV_VARS: &[&str] = &[
    "CODEX_DESKTOP_BASE_URL",
    "CODEX_DESKTOP_API_KEY",
    "CODEX_DESKTOP_API_KEY_ENV",
    "CODEX_DESKTOP_MODEL",
    "CODEX_DESKTOP_CONTEXT_WINDOW",
];

fn has_blocking_env_override_with<F>(mut get_env: F) -> bool
where
    F: FnMut(&str) -> Option<String>,
{
    MODEL_PERSIST_BLOCKING_ENV_VARS
        .iter()
        .any(|name| get_env(name).and_then(trim_non_empty).is_some())
}

fn has_blocking_env_override() -> bool {
    has_blocking_env_override_with(|name| std::env::var(name).ok())
}

/// Updates the selected model and context length in `<CODEX_HOME>/desktop-provider.json`
/// when that file already exists and has a stored key (no-op for env overrides or logged-out files).
pub fn save_selected_model(model: &str, context_length: Option<u64>) -> Result<(), String> {
    save_selected_model_at(config_path().as_deref(), model, context_length)
}

fn save_selected_model_at(
    path: Option<&std::path::Path>,
    model: &str,
    context_length: Option<u64>,
) -> Result<(), String> {
    save_selected_model_at_with_env(path, model, context_length, has_blocking_env_override())
}

fn save_selected_model_at_with_env(
    path: Option<&std::path::Path>,
    model: &str,
    context_length: Option<u64>,
    env_override: bool,
) -> Result<(), String> {
    let _guard = lock_file();
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return Err("model cannot be empty".to_string());
    }
    if model.contains('\0') {
        return Err("model contains a NUL byte".to_string());
    }
    if env_override {
        return Ok(());
    }
    let Some(path) = path else {
        return Ok(());
    };
    if !path.exists() {
        return Ok(());
    }
    let Some(mut file) = read_file_at(path) else {
        return Ok(());
    };
    if file
        .api_key
        .as_deref()
        .is_none_or(|key| key.trim().is_empty())
    {
        return Ok(());
    }
    file.model = Some(trimmed.to_string());
    file.context_length = positive_context_window(context_length);
    write_private(path, &file)
}

/// Forgets the stored key, model, and context length (everything else in the file stays).
pub fn clear_login() -> Result<(), String> {
    let Some(path) = config_path() else {
        return Ok(());
    };
    clear_login_at(&path)
}

fn clear_login_at(path: &std::path::Path) -> Result<(), String> {
    let _guard = lock_file();
    if !path.exists() {
        return Ok(());
    }
    let mut file = read_file_at(path).unwrap_or_default();
    file.api_key = None;
    file.model = None;
    file.context_length = None;
    write_private(path, &file)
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

fn parse_env_context_window(env_value: Option<String>) -> Option<u64> {
    env_value.and_then(trim_non_empty).and_then(|raw| {
        match raw
            .parse::<u64>()
            .ok()
            .and_then(|n| positive_context_window(Some(n)))
        {
            Some(n) => Some(n),
            None => {
                eprintln!("[provider] ignoring invalid CODEX_DESKTOP_CONTEXT_WINDOW: {raw:?}");
                None
            }
        }
    })
}

fn resolve_context_length(
    env_value: Option<String>,
    file_value: Option<u64>,
    allow_file_fallback: bool,
) -> (Option<u64>, bool) {
    if let Some(ctx) = parse_env_context_window(env_value) {
        (Some(ctx), true)
    } else if allow_file_fallback {
        (positive_context_window(file_value), false)
    } else {
        (None, false)
    }
}

static FILE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn lock_file() -> std::sync::MutexGuard<'static, ()> {
    FILE_LOCK.lock().unwrap_or_else(|err| err.into_inner())
}

fn read_file() -> Option<ProviderFile> {
    let _guard = lock_file();
    let path = config_path()?;
    read_file_at(&path)
}

fn read_file_at(path: &std::path::Path) -> Option<ProviderFile> {
    let text = std::fs::read_to_string(path).ok()?;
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
            context_length: None,
            context_from_env: false,
            env_key: None,
            api_key: Some("sk-test".to_string()),
        }
    }

    fn stored_file() -> ProviderFile {
        ProviderFile {
            provider: Some("router".to_string()),
            name: Some("Mesosfer Router".to_string()),
            base_url: Some("https://router.example/v1".to_string()),
            model: Some("auto".to_string()),
            context_length: Some(128_000),
            env_key: Some("STORED_ENV_KEY".to_string()),
            api_key: Some("sk-stored".to_string()),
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
        assert!(!overrides
            .iter()
            .any(|entry| entry.starts_with("model_context_window=")
                || entry.starts_with("model_auto_compact_token_limit=")));
    }

    #[test]
    fn publishes_context_window_and_auto_compact_limit_overrides_only_when_from_env() {
        let mut file_ctx_config = sample();
        file_ctx_config.context_length = Some(200_000);
        file_ctx_config.context_from_env = false;
        let file_overrides = file_ctx_config.overrides();
        assert!(!file_overrides.iter().any(|entry| {
            entry.starts_with("model_context_window=")
                || entry.starts_with("model_auto_compact_token_limit=")
        }));

        let mut config = sample();
        config.context_from_env = true;
        config.context_length = Some(200_000);
        let overrides = config.overrides();
        assert!(overrides.contains(&"model_context_window=200000".to_string()));
        assert!(overrides.contains(&"model_auto_compact_token_limit=180000".to_string()));

        config.context_length = Some(1);
        let tiny_overrides = config.overrides();
        assert!(tiny_overrides.contains(&"model_context_window=1".to_string()));
        assert!(!tiny_overrides
            .iter()
            .any(|entry| entry.starts_with("model_auto_compact_token_limit=")));

        let max_ctx = i64::MAX as u64;
        let expected_auto = ((max_ctx as u128 * 9) / 10) as u64;
        config.context_length = Some(max_ctx);
        let max_overrides = config.overrides();
        assert!(max_overrides.contains(&format!("model_context_window={max_ctx}")));
        assert!(max_overrides.contains(&format!("model_auto_compact_token_limit={expected_auto}")));
    }

    #[test]
    fn clamps_zero_and_overflow_context_length_in_overrides_and_resolver() {
        for invalid in [None, Some(0), Some((i64::MAX as u64) + 1), Some(u64::MAX)] {
            let mut config = sample();
            config.context_from_env = true;
            config.context_length = invalid;
            let overrides = config.overrides();
            assert!(
                !overrides.iter().any(|entry| {
                    entry.starts_with("model_context_window=")
                        || entry.starts_with("model_auto_compact_token_limit=")
                }),
                "unexpected context override for {invalid:?}: {overrides:?}"
            );
        }

        assert_eq!(
            resolve_context_length(Some(" 256000 ".to_string()), Some(128_000), true),
            (Some(256_000), true)
        );
        assert_eq!(
            resolve_context_length(Some(" 256000 ".to_string()), Some(128_000), false),
            (Some(256_000), true)
        );
        assert_eq!(
            resolve_context_length(Some("   ".to_string()), Some(128_000), true),
            (Some(128_000), false)
        );
        assert_eq!(
            resolve_context_length(Some("   ".to_string()), Some(128_000), false),
            (None, false)
        );
        assert_eq!(
            resolve_context_length(Some("0".to_string()), Some(128_000), true),
            (Some(128_000), false)
        );
        assert_eq!(
            resolve_context_length(Some("not-a-number".to_string()), Some(128_000), true),
            (Some(128_000), false)
        );
        assert_eq!(
            resolve_context_length(
                Some(u64::MAX.to_string()),
                Some((i64::MAX as u64) + 1),
                true
            ),
            (None, false)
        );
        assert_eq!(
            resolve_context_length(Some((i64::MAX as u64).to_string()), None, false),
            (Some(i64::MAX as u64), true)
        );
        assert_eq!(resolve_context_length(None, Some(0), true), (None, false));
    }

    #[test]
    fn load_from_isolates_overridden_base_url_and_model() {
        // Pure stored file keeps model/context/keys with context_from_env == false.
        let file_only = ProviderConfig::load_from(stored_file(), ProviderEnv::default()).unwrap();
        assert_eq!(file_only.base_url, "https://router.example/v1");
        assert_eq!(file_only.model.as_deref(), Some("auto"));
        assert_eq!(file_only.context_length, Some(128_000));
        assert!(!file_only.context_from_env);
        assert_eq!(file_only.env_key.as_deref(), Some("STORED_ENV_KEY"));
        assert_eq!(file_only.api_key.as_deref(), Some("sk-stored"));

        // Matching trimmed/slash-trimmed base_url and model in env is not an override.
        let same_env = ProviderConfig::load_from(
            stored_file(),
            ProviderEnv {
                base_url: Some("  https://router.example/v1/ ".to_string()),
                model: Some(" auto ".to_string()),
                ..ProviderEnv::default()
            },
        )
        .unwrap();
        assert_eq!(same_env.model.as_deref(), Some("auto"));
        assert_eq!(same_env.context_length, Some(128_000));
        assert!(!same_env.context_from_env);
        assert_eq!(same_env.env_key.as_deref(), Some("STORED_ENV_KEY"));
        assert_eq!(same_env.api_key.as_deref(), Some("sk-stored"));

        // Overriding only the model keeps the same router's credentials, but drops the
        // previous model's stored context length unless CODEX_DESKTOP_CONTEXT_WINDOW is set.
        let model_override = ProviderConfig::load_from(
            stored_file(),
            ProviderEnv {
                model: Some("gpt-5".to_string()),
                ..ProviderEnv::default()
            },
        )
        .unwrap();
        assert_eq!(model_override.model.as_deref(), Some("gpt-5"));
        assert_eq!(model_override.context_length, None);
        assert!(!model_override.context_from_env);
        assert_eq!(model_override.env_key.as_deref(), Some("STORED_ENV_KEY"));
        assert_eq!(model_override.api_key.as_deref(), Some("sk-stored"));

        let model_and_ctx_override = ProviderConfig::load_from(
            stored_file(),
            ProviderEnv {
                model: Some("gpt-5".to_string()),
                context_window: Some("256000".to_string()),
                ..ProviderEnv::default()
            },
        )
        .unwrap();
        assert_eq!(model_and_ctx_override.model.as_deref(), Some("gpt-5"));
        assert_eq!(model_and_ctx_override.context_length, Some(256_000));
        assert!(model_and_ctx_override.context_from_env);

        // Overriding base_url isolates away stored model, context_length, api_key, and env_key.
        let base_override = ProviderConfig::load_from(
            stored_file(),
            ProviderEnv {
                base_url: Some("https://other-router.example/v1/".to_string()),
                ..ProviderEnv::default()
            },
        )
        .unwrap();
        assert_eq!(base_override.base_url, "https://other-router.example/v1");
        assert_eq!(base_override.model, None);
        assert_eq!(base_override.context_length, None);
        assert!(!base_override.context_from_env);
        assert_eq!(base_override.env_key, None);
        assert_eq!(base_override.api_key, None);

        // Overriding base_url when file.base_url is None also ignores stored fields.
        let mut no_base_file = stored_file();
        no_base_file.base_url = None;
        let base_override_no_file_base = ProviderConfig::load_from(
            no_base_file,
            ProviderEnv {
                base_url: Some("https://other-router.example/v1".to_string()),
                context_window: Some("invalid".to_string()),
                ..ProviderEnv::default()
            },
        )
        .unwrap();
        assert_eq!(base_override_no_file_base.model, None);
        assert_eq!(base_override_no_file_base.context_length, None);
        assert!(!base_override_no_file_base.context_from_env);
        assert_eq!(base_override_no_file_base.env_key, None);
        assert_eq!(base_override_no_file_base.api_key, None);

        // Overriding base_url with explicit env model/credentials/context uses only env values.
        let full_base_override = ProviderConfig::load_from(
            stored_file(),
            ProviderEnv {
                base_url: Some("https://other-router.example/v1".to_string()),
                model: Some("claude-sonnet-4".to_string()),
                context_window: Some("200000".to_string()),
                api_key_env: Some("OTHER_KEY".to_string()),
                api_key: Some("sk-other".to_string()),
                ..ProviderEnv::default()
            },
        )
        .unwrap();
        assert_eq!(full_base_override.model.as_deref(), Some("claude-sonnet-4"));
        assert_eq!(full_base_override.context_length, Some(200_000));
        assert!(full_base_override.context_from_env);
        assert_eq!(full_base_override.env_key.as_deref(), Some("OTHER_KEY"));
        assert_eq!(full_base_override.api_key.as_deref(), Some("sk-other"));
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

    #[test]
    fn save_selected_model_validates_and_updates_existing_file_only() {
        assert!(save_selected_model("", Some(200_000)).is_err());
        assert!(save_selected_model("   \t\n ", None).is_err());
        assert!(save_selected_model("gpt\0-5", Some(200_000)).is_err());

        let dir = std::env::temp_dir().join(format!("codex-provider-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file_path = dir.join("desktop-provider.json");

        // Validation still errors even when an environment override is active.
        assert!(
            save_selected_model_at_with_env(Some(&file_path), "", Some(200_000), true).is_err()
        );
        assert!(
            save_selected_model_at_with_env(Some(&file_path), "gpt\0-5", Some(200_000), true)
                .is_err()
        );

        // Missing file (e.g. env-only configuration) succeeds without creating a keyless file.
        save_selected_model_at_with_env(Some(&file_path), "gpt-5", Some(200_000), false).unwrap();
        assert!(!file_path.exists());
        save_selected_model_at_with_env(None, "gpt-5", Some(200_000), false).unwrap();

        save_login_at(
            &file_path,
            "https://router.example/v1",
            "sk-secret-123456",
            "auto",
            Some(128_000),
        )
        .unwrap();
        let saved = read_file_at(&file_path).unwrap();
        assert_eq!(saved.model.as_deref(), Some("auto"));
        assert_eq!(saved.context_length, Some(128_000));

        save_selected_model_at_with_env(
            Some(&file_path),
            "  claude-sonnet-4  ",
            Some(200_000),
            false,
        )
        .unwrap();
        let updated = read_file_at(&file_path).unwrap();
        assert_eq!(updated.model.as_deref(), Some("claude-sonnet-4"));
        assert_eq!(updated.context_length, Some(200_000));
        assert_eq!(updated.api_key.as_deref(), Some("sk-secret-123456"));
        assert_eq!(
            updated.base_url.as_deref(),
            Some("https://router.example/v1")
        );

        // Active environment override skips writing to the stored file.
        save_selected_model_at_with_env(Some(&file_path), "gpt-5", Some(512_000), true).unwrap();
        let after_env_skip = read_file_at(&file_path).unwrap();
        assert_eq!(after_env_skip.model.as_deref(), Some("claude-sonnet-4"));
        assert_eq!(after_env_skip.context_length, Some(200_000));

        // Verify all blocking env vars and non-blocking whitespace/unrelated vars.
        for var in MODEL_PERSIST_BLOCKING_ENV_VARS {
            assert!(
                has_blocking_env_override_with(|name| {
                    (name == *var).then(|| " value ".to_string())
                }),
                "expected {var} to block model persistence"
            );
            assert!(
                !has_blocking_env_override_with(|name| (name == *var).then(|| "   ".to_string())),
                "whitespace-only {var} should not block"
            );
        }
        assert!(!has_blocking_env_override_with(|name| {
            (name == "CODEX_DESKTOP_PROVIDER").then(|| "custom".to_string())
        }));

        // Invalid/zero context length clears stale contextLength cleanly.
        save_selected_model_at_with_env(Some(&file_path), "gpt-4.1", Some(0), false).unwrap();
        let cleared_ctx = read_file_at(&file_path).unwrap();
        assert_eq!(cleared_ctx.model.as_deref(), Some("gpt-4.1"));
        assert_eq!(cleared_ctx.context_length, None);

        // Logged-out file (`api_key: None`) is not modified.
        clear_login_at(&file_path).unwrap();
        let after_logout = read_file_at(&file_path).unwrap();
        assert_eq!(after_logout.api_key, None);
        assert_eq!(after_logout.model, None);
        assert_eq!(after_logout.context_length, None);
        assert_eq!(
            after_logout.base_url.as_deref(),
            Some("https://router.example/v1")
        );

        save_selected_model_at_with_env(Some(&file_path), "gpt-5", Some(200_000), false).unwrap();
        let still_logged_out = read_file_at(&file_path).unwrap();
        assert_eq!(still_logged_out.api_key, None);
        assert_eq!(still_logged_out.model, None);
        assert_eq!(still_logged_out.context_length, None);
        assert_eq!(
            still_logged_out.base_url.as_deref(),
            Some("https://router.example/v1")
        );

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn provider_status_serializes_context_length_and_context_from_env_as_camel_case() {
        let status = ProviderStatus {
            base_url: "https://router.example/v1".to_string(),
            logged_in: true,
            source: "file",
            key_masked: Some("sk-…cdef".to_string()),
            model: Some("auto".to_string()),
            context_length: Some(200_000),
            context_from_env: false,
            name: Some("Router".to_string()),
            key_file: None,
        };
        let value = serde_json::to_value(&status).unwrap();
        assert_eq!(value["contextLength"], 200_000);
        assert_eq!(value["contextFromEnv"], false);
        assert!(value.get("context_length").is_none());
        assert!(value.get("context_from_env").is_none());

        let env_status = ProviderStatus {
            context_from_env: true,
            ..status
        };
        let env_value = serde_json::to_value(&env_status).unwrap();
        assert_eq!(env_value["contextFromEnv"], true);
    }

    #[test]
    fn concurrent_model_saves_reads_and_logout_do_not_race_or_corrupt_file() {
        let dir = std::env::temp_dir().join(format!(
            "codex-provider-concurrent-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file_path = dir.join("desktop-provider.json");

        save_login_at(
            &file_path,
            "https://router.example/v1",
            "sk-secret-123456",
            "auto",
            Some(128_000),
        )
        .unwrap();

        let writer_count = 4;
        let reader_count = 2;
        let phase1_barrier =
            std::sync::Arc::new(std::sync::Barrier::new(writer_count + reader_count));
        std::thread::scope(|scope| {
            for writer_id in 0..writer_count {
                let barrier = std::sync::Arc::clone(&phase1_barrier);
                let path = &file_path;
                scope.spawn(move || {
                    barrier.wait();
                    for iter in 0..15 {
                        let model = format!("model-{writer_id}-{iter}");
                        save_selected_model_at_with_env(
                            Some(path),
                            &model,
                            Some(128_000 + iter as u64),
                            false,
                        )
                        .unwrap();
                    }
                });
            }
            for _ in 0..reader_count {
                let barrier = std::sync::Arc::clone(&phase1_barrier);
                let path = &file_path;
                scope.spawn(move || {
                    barrier.wait();
                    for _ in 0..40 {
                        let parsed = read_file_at(path).expect("provider file should remain valid");
                        assert_eq!(
                            parsed.base_url.as_deref(),
                            Some("https://router.example/v1")
                        );
                        assert_eq!(parsed.api_key.as_deref(), Some("sk-secret-123456"));
                        assert!(parsed.model.as_deref().is_some_and(|m| !m.is_empty()));
                    }
                });
            }
        });

        let after_writes_raw = std::fs::read_to_string(&file_path).unwrap();
        let after_writes: ProviderFile = serde_json::from_str(&after_writes_raw).unwrap();
        assert_eq!(after_writes.api_key.as_deref(), Some("sk-secret-123456"));
        assert!(!file_path.with_extension("json.tmp").exists());

        let clearer_count = 2;
        let phase2_barrier = std::sync::Arc::new(std::sync::Barrier::new(
            writer_count + clearer_count + reader_count,
        ));
        std::thread::scope(|scope| {
            for writer_id in 0..writer_count {
                let barrier = std::sync::Arc::clone(&phase2_barrier);
                let path = &file_path;
                scope.spawn(move || {
                    barrier.wait();
                    for iter in 0..15 {
                        let model = format!("post-clear-model-{writer_id}-{iter}");
                        save_selected_model_at_with_env(Some(path), &model, Some(200_000), false)
                            .unwrap();
                    }
                });
            }
            for _ in 0..clearer_count {
                let barrier = std::sync::Arc::clone(&phase2_barrier);
                let path = &file_path;
                scope.spawn(move || {
                    barrier.wait();
                    for _ in 0..5 {
                        clear_login_at(path).unwrap();
                    }
                });
            }
            for _ in 0..reader_count {
                let barrier = std::sync::Arc::clone(&phase2_barrier);
                let path = &file_path;
                scope.spawn(move || {
                    barrier.wait();
                    for _ in 0..40 {
                        let parsed = read_file_at(path).expect("provider file should remain valid");
                        assert_eq!(
                            parsed.base_url.as_deref(),
                            Some("https://router.example/v1")
                        );
                    }
                });
            }
        });

        let final_raw = std::fs::read_to_string(&file_path).unwrap();
        let final_file: ProviderFile = serde_json::from_str(&final_raw).unwrap();
        assert_eq!(final_file.api_key, None);
        assert_eq!(final_file.model, None);
        assert_eq!(final_file.context_length, None);
        assert_eq!(
            final_file.base_url.as_deref(),
            Some("https://router.example/v1")
        );
        assert!(!file_path.with_extension("json.tmp").exists());

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn apply_exports_provider_base_url_and_key_env_contract() {
        let with_stored_key = ProviderConfig {
            id: "router".to_string(),
            name: "Mesosfer Router".to_string(),
            base_url: "https://router.example/v1".to_string(),
            model: Some("auto".to_string()),
            context_length: None,
            context_from_env: false,
            env_key: None,
            api_key: Some("sk-secret-key".to_string()),
        };
        let mut cmd = Command::new("codex");
        with_stored_key.apply(&mut cmd);
        let envs: std::collections::HashMap<_, _> = cmd
            .as_std()
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_str()?.to_string(), v?.to_str()?.to_string())))
            .collect();
        assert_eq!(
            envs.get("CODEX_PROVIDER_BASE_URL").map(String::as_str),
            Some("https://router.example/v1")
        );
        assert_eq!(
            envs.get("CODEX_PROVIDER_API_KEY_ENV").map(String::as_str),
            Some("CODEX_PROVIDER_API_KEY")
        );
        assert_eq!(
            envs.get("CODEX_PROVIDER_API_KEY").map(String::as_str),
            Some("sk-secret-key")
        );

        let with_named_env = ProviderConfig {
            env_key: Some("MY_ROUTER_TOKEN".to_string()),
            api_key: None,
            ..with_stored_key.clone()
        };
        let mut cmd = Command::new("codex");
        with_named_env.apply(&mut cmd);
        let envs: std::collections::HashMap<_, _> = cmd
            .as_std()
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_str()?.to_string(), v?.to_str()?.to_string())))
            .collect();
        assert_eq!(
            envs.get("CODEX_PROVIDER_BASE_URL").map(String::as_str),
            Some("https://router.example/v1")
        );
        assert_eq!(
            envs.get("CODEX_PROVIDER_API_KEY_ENV").map(String::as_str),
            Some("MY_ROUTER_TOKEN")
        );
        assert!(!envs.contains_key("MY_ROUTER_TOKEN"));

        let without_key = ProviderConfig {
            env_key: None,
            api_key: None,
            ..with_stored_key
        };
        let mut cmd = Command::new("codex");
        without_key.apply(&mut cmd);
        let envs: std::collections::HashMap<_, _> = cmd
            .as_std()
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_str()?.to_string(), v?.to_str()?.to_string())))
            .collect();
        assert_eq!(
            envs.get("CODEX_PROVIDER_BASE_URL").map(String::as_str),
            Some("https://router.example/v1")
        );
        assert!(!envs.contains_key("CODEX_PROVIDER_API_KEY_ENV"));
    }
}
