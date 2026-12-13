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

use serde::Deserialize;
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

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProviderFile {
    provider: Option<String>,
    name: Option<String>,
    base_url: Option<String>,
    model: Option<String>,
    env_key: Option<String>,
    api_key: Option<String>,
}

impl ProviderConfig {
    /// Loads the override, returning `None` when no base URL is configured.
    ///
    /// Environment variables win over the file so a one-off run can point at a
    /// different router without editing anything on disk.
    pub fn load() -> Option<Self> {
        let file = read_file().unwrap_or_default();

        let pick = |env: &str, from_file: Option<String>| {
            std::env::var(env)
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .or(from_file)
                .filter(|value| !value.trim().is_empty())
        };

        let base_url = pick("CODEX_DESKTOP_BASE_URL", file.base_url)?;
        if !(base_url.starts_with("https://") || base_url.starts_with("http://")) {
            eprintln!("[provider] ignoring base URL without an http(s) scheme: {base_url}");
            return None;
        }

        let raw_id =
            pick("CODEX_DESKTOP_PROVIDER", file.provider).unwrap_or_else(|| "custom".to_string());
        let id = sanitize_id(&raw_id);
        let name = pick("CODEX_DESKTOP_PROVIDER_NAME", file.name).unwrap_or_else(|| id.clone());

        Some(Self {
            id,
            name,
            base_url: base_url.trim_end_matches('/').to_string(),
            model: pick("CODEX_DESKTOP_MODEL", file.model),
            env_key: pick("CODEX_DESKTOP_API_KEY_ENV", file.env_key),
            api_key: pick("CODEX_DESKTOP_API_KEY", file.api_key),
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
        let table = format!("model_providers.{}", self.id);
        let mut overrides = vec![
            format!("model_provider={}", toml_string(&self.id)),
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
    let escaped = value.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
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
    }
}
