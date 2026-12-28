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

use crate::router::{
    auto_compact_limit_for_window, ensure_multi_agent_v2_default_in_toml, mask_key,
    normalize_auto_compact_percent, positive_context_window, resolve_model_context_window,
    validate_base_url, RouterError, RouterModel, DEFAULT_BASE_URL,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::process::Command;

const APP_IDENTIFIER: &str = "com.codex.desktop";
const FALLBACK_HOME_DIRNAME: &str = "codex-home";
const PROVIDER_FILENAME: &str = "desktop-provider.json";
const ROUTER_CATALOG_FILENAME: &str = "desktop-router-catalog.json";
const DEFAULT_ROUTER_CONTEXT_WINDOW: u64 = 200_000;
const MAX_SKILLS_CONTEXT_TOKENS: usize = 2_500;
pub const DESKTOP_WORKSPACE_PERMISSION_PROFILE: &str = "desktop-workspace";
pub const DESKTOP_WORKSPACE_PERMISSION_DESCRIPTION: &str =
    "Codex can edit files in this workspace, use network and local tool caches, and asks before running outside commands.";
const ROUTER_MODEL_BASE_INSTRUCTIONS: &str = include_str!("../../../codex-rs/models-manager/prompt.md");
const ROUTER_WEB_TOOLS_INSTRUCTIONS: &str = "# Router Web Search & Web Fetch\n\n\
OpenAI's hosted `web_search` tool is disabled on this router provider. When a task requires live web search, current news or documentation lookup, or reading an `http://` / `https://` URL, check `## Skills` for `codex-web-search` (router `/v1/search`) and `codex-web-fetch` (router `/v1/web/fetch`), read the matching `SKILL.md`, and run its command via the shell tool.";
const ROUTER_SUBAGENT_INSTRUCTIONS: &str = "# Sub-Agents (Multi-Agent Collaboration)\n\n\
When `spawn_agent` is available in your tools and the user asks to use sub-agents or a task benefits from parallel investigation/execution, spawn focused sub-agents via `spawn_agent` (omit `model` unless the user explicitly asks for a different model so sub-agents inherit the active router model; when `fork_turns` is supported, pass `fork_turns: \"none\"` for independent subtasks with a self-contained `message` and lowercase `task_name`). Coordinate with spawned sub-agents using the available collaboration tools (such as `wait_agent`, `send_input`, `send_message`, `followup_task`, `list_agents`, `interrupt_agent`, or `close_agent`) and summarize their findings clearly once finished.";
const ROUTER_WORKSPACE_AND_CONTEXT_INSTRUCTIONS: &str = "# Workspace Scoping & Context Discipline\n\n\
- Keep file reads, directory listings, and searches (`rg`, `find`, `ls`) strictly inside the active workspace (`cwd`) unless the user explicitly specifies an external path, a clearly relevant skill under `$CODEX_HOME/skills` requires reading its files, or temporary outputs in `/tmp` are needed.\n\
- Never scan parent directories or `$HOME` hunting for `AGENTS.md` or unrelated project files.\n\
- Open a skill's `SKILL.md` only when the user's request clearly matches that skill's description; read only the needed section/workflow once, and never repeatedly re-read `SKILL.md` or `WORKFLOW.md` in loops or after context compaction.";
const ROUTER_PYTHON_RUNTIME_INSTRUCTIONS: &str = "# Portable Python & Document Runtime\n\n\
- Portable Python 3.12 (`$CODEX_PYTHON_BIN`, or `python3` / `python`) and `uv` (`$CODEX_UV_BIN`, or `uv run --with <pkg>`) are bundled on `PATH` with pre-installed document packages (`reportlab`, `pypdf`, `python-docx`, `openpyxl`, `python-pptx`, `pillow`, `matplotlib`) and bundled Unicode DejaVu TrueType fonts (e.g. `matplotlib/mpl-data/fonts/ttf/DejaVuSans.ttf`).\n\
- Use them directly when generating PDF, DOCX, XLSX, PPTX, journals, or scripts instead of wasting turns searching for LibreOffice, Pandoc, LaTeX, or system Python.";

/// A provider the shell should select instead of the built-in OpenAI backend.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderConfig {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub model: Option<String>,
    pub context_length: Option<u64>,
    pub context_from_env: bool,
    pub auto_compact_percent: u8,
    pub env_key: Option<String>,
    pub api_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize, Serialize)]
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    auto_compact_percent: Option<u8>,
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

        let env_api_key = env.api_key.and_then(trim_non_empty);
        let env_api_key_env = env.api_key_env.and_then(trim_non_empty);
        let has_env_auth = env_api_key.as_deref().is_some_and(is_valid_api_key)
            || env_api_key_env.as_deref().is_some_and(is_valid_env_key);

        let base_url = env_base_url
            .or_else(|| file.base_url.and_then(trim_non_empty))
            .or_else(|| has_env_auth.then(|| DEFAULT_BASE_URL.to_string()))?;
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

        let normalized_file_ctx = match model.as_deref() {
            Some(m) => resolve_model_context_window(m, file_context_length),
            None => file_context_length,
        };
        let (context_length, context_from_env) = resolve_context_length(
            env.context_window,
            normalized_file_ctx,
            !(base_url_overridden || model_overridden),
        );

        let env_key = pick_value(env_api_key_env, file_env_key).filter(|value| {
            let valid = is_valid_env_key(value);
            if !valid {
                eprintln!("[provider] ignoring invalid env_key: {value:?}");
            }
            valid
        });
        let api_key = pick_value(env_api_key, file_api_key).filter(|value| {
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
            auto_compact_percent: normalize_auto_compact_percent(file.auto_compact_percent),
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
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn overrides(&self) -> Vec<String> {
        self.overrides_with_base_url(None)
    }

    /// `key=value` pairs for `codex -c`, optionally overriding the wire-level
    /// `model_providers.<id>.base_url` (e.g. a local `RouterNamespaceBridge`).
    pub fn overrides_with_base_url(&self, wire_base_url: Option<&str>) -> Vec<String> {
        let id = sanitize_id(&self.id);
        let table = format!("model_providers.{id}");
        let resolved_base_url = wire_base_url
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .unwrap_or(&self.base_url);
        let mut overrides = vec![
            format!("model_provider={}", toml_string(&id)),
            format!("{table}.name={}", toml_string(&self.name)),
            format!("{table}.base_url={}", toml_string(resolved_base_url)),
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
        // otherwise `desktop-router-catalog.json` resolves per-model limits
        // without locking active threads globally.
        if self.context_from_env {
            if let Some(ctx) = positive_context_window(self.context_length) {
                overrides.push(format!("model_context_window={ctx}"));
                let auto_limit = auto_compact_limit_for_window(ctx, self.auto_compact_percent);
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
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn apply(&self, command: &mut Command) {
        self.apply_with_base_url(command, None);
    }

    /// Applies the overrides (with an optional wire-level `base_url` override)
    /// and credentials to the child command, keeping `CODEX_PROVIDER_BASE_URL`
    /// pointed at the upstream router URL for web search/fetch skills.
    pub fn apply_with_base_url(&self, command: &mut Command, wire_base_url: Option<&str>) {
        for pair in self.overrides_with_base_url(wire_base_url) {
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

    /// Applies baseline provider overrides plus extended router catalog and
    /// skills metadata token budget flags for newer `codex` CLI builds.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn apply_extended(&self, command: &mut Command, catalog_path: Option<&Path>) {
        self.apply_extended_with_base_url(command, catalog_path, None);
    }

    /// Applies baseline provider overrides (with an optional wire-level `base_url`
    /// override) plus extended router catalog and skills metadata token budget flags
    /// for newer `codex` CLI builds.
    pub fn apply_extended_with_base_url(
        &self,
        command: &mut Command,
        catalog_path: Option<&Path>,
        wire_base_url: Option<&str>,
    ) {
        self.apply_with_base_url(command, wire_base_url);
        command
            .arg("-c")
            .arg(format!("skills.max_context_tokens={MAX_SKILLS_CONTEXT_TOKENS}"))
            .arg("-c")
            .arg("features.omit_skill_descriptions=false")
            .arg("-c")
            .arg("web_search=\"disabled\"")
            .arg("-c")
            .arg("sandbox_workspace_write.network_access=true");
        if let Some(path) = catalog_path.and_then(Path::to_str) {
            if !path.contains('\0') {
                command
                    .arg("-c")
                    .arg(format!("model_catalog_json={}", toml_string(path)));
            }
        }
    }

    /// Resolves the active API key from the stored config or the configured
    /// `env_key` environment variable (trimmed, non-empty).
    pub fn resolved_api_key(&self) -> Option<String> {
        if let Some(key) = self
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            return Some(key.to_string());
        }
        self.env_key
            .as_deref()
            .and_then(|name| std::env::var(name).ok())
            .and_then(trim_non_empty)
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
    pub auto_compact_percent: u8,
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

fn load_config_with_path() -> (Option<PathBuf>, Option<ProviderConfig>) {
    let (active_path, file) = match read_active_entry() {
        Some((path, file)) => (Some(path), file),
        None => (None, ProviderFile::default()),
    };
    (
        active_path,
        ProviderConfig::load_from(file, ProviderEnv::from_process()),
    )
}

pub fn status() -> ProviderStatus {
    let (active_path, config) = load_config_with_path();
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
    let auto_compact_percent = config.as_ref().map(|c| c.auto_compact_percent).unwrap_or_else(|| {
        normalize_auto_compact_percent(
            read_active_entry().and_then(|(_, file)| file.auto_compact_percent),
        )
    });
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
        auto_compact_percent,
        name: config.as_ref().map(|c| c.name.clone()),
        key_file: (source == "file")
            .then_some(active_path)
            .flatten()
            .map(|p| p.to_string_lossy().into_owned()),
    }
}

/// Key to use when the webview asks for models without sending one: the
/// stored/env key, falling back to the named `env_key` environment variable.
pub fn stored_api_key() -> Option<String> {
    ProviderConfig::load().and_then(|c| c.resolved_api_key())
}

/// Persists a successful login to `<CODEX_HOME>/desktop-provider.json` (or an
/// app-data fallback directory when the primary home is not writable),
/// preserving unrelated fields a user may have written by hand.
pub fn save_login(
    base_url: &str,
    api_key: &str,
    model: &str,
    context_length: Option<u64>,
) -> Result<(), String> {
    let _guard = lock_file();
    let (candidates, explicit_override) = candidate_codex_homes();
    save_login_in(
        &candidates,
        explicit_override,
        base_url,
        api_key,
        model,
        context_length,
    )
    .map(|_| ())
}

/// Resolves `base_url` (falling back to [`default_base_url`] when `None` or
/// blank) and validates it against the router base-URL policy.
pub fn validate_login_base_url(base_url: Option<&str>) -> Result<String, RouterError> {
    let raw_base = base_url
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .map(str::to_string)
        .unwrap_or_else(default_base_url);
    validate_base_url(&raw_base)
}

/// Validates `base_url` (falling back to `default_base_url()`), persists the
/// login credentials and default model from `models`, syncs the router catalog,
/// and returns the updated `ProviderStatus`.
pub fn save_login_with_base_url(
    api_key: &str,
    base_url: Option<&str>,
    models: &[RouterModel],
) -> Result<ProviderStatus, RouterError> {
    let key = api_key.trim();
    if !is_valid_api_key(key) {
        return Err(RouterError::new(
            "invalid_input",
            if key.is_empty() {
                "API key is empty"
            } else {
                "API key contains a NUL byte"
            },
        ));
    }
    let validated_base = validate_login_base_url(base_url)?;
    let (default_model, default_context_length) = models
        .first()
        .map(|first| (first.id.trim(), first.context_length))
        .filter(|(id, _)| !id.is_empty() && !id.contains('\0'))
        .ok_or_else(|| RouterError::new("bad_response", "the router lists no models"))?;
    save_login(&validated_base, key, default_model, default_context_length)
        .map_err(|message| RouterError::new("storage", message))?;
    let _ = sync_router_catalog(models);
    Ok(status())
}

fn save_login_in(
    candidates: &[PathBuf],
    explicit_override: bool,
    base_url: &str,
    api_key: &str,
    model: &str,
    context_length: Option<u64>,
) -> Result<PathBuf, String> {
    let mut file = select_active_read_path_in(candidates, explicit_override)
        .map(|(_, file)| file)
        .unwrap_or_default();
    file.base_url = Some(base_url.to_string());
    file.api_key = Some(api_key.to_string());
    file.env_key = None;
    file.model = Some(model.to_string());
    file.context_length = resolve_model_context_window(model, context_length);
    file.provider.get_or_insert_with(|| "router".to_string());
    file.name
        .get_or_insert_with(|| "Mesosfer Router".to_string());

    if explicit_override {
        let dir = candidates
            .first()
            .ok_or("cannot locate CODEX_HOME or the home directory")?;
        let target = dir.join(PROVIDER_FILENAME);
        write_private(&target, &file)?;
        return Ok(target);
    }

    let mut errors = Vec::new();
    for (idx, dir) in candidates.iter().enumerate() {
        let target = dir.join(PROVIDER_FILENAME);
        match write_private(&target, &file) {
            Ok(()) => {
                for (j, other) in candidates.iter().enumerate() {
                    if j == idx {
                        continue;
                    }
                    let stale = other.join(PROVIDER_FILENAME);
                    if stale.is_file() {
                        let _ = std::fs::remove_file(stale);
                    }
                }
                return Ok(target);
            }
            Err(err) => errors.push(err),
        }
    }

    if errors.is_empty() {
        Err("cannot locate CODEX_HOME or the home directory".to_string())
    } else {
        Err(errors.join("; "))
    }
}

#[cfg(test)]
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
    let _guard = lock_file();
    let (candidates, explicit_override) = candidate_codex_homes();
    save_selected_model_in(
        &candidates,
        explicit_override,
        model,
        context_length,
        has_blocking_env_override(),
    )
}

fn save_selected_model_in(
    candidates: &[PathBuf],
    explicit_override: bool,
    model: &str,
    context_length: Option<u64>,
    env_override: bool,
) -> Result<(), String> {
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
    let Some((active_path, mut file)) = select_active_read_path_in(candidates, explicit_override)
    else {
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
    file.context_length = resolve_model_context_window(trimmed, context_length);

    let mut errors = Vec::new();
    match write_private(&active_path, &file) {
        Ok(()) => return Ok(()),
        Err(err) => {
            if explicit_override {
                return Err(err);
            }
            errors.push(err);
        }
    }

    for dir in candidates.iter().skip(1) {
        let target = dir.join(PROVIDER_FILENAME);
        if target == active_path {
            continue;
        }
        match write_private(&target, &file) {
            Ok(()) => return Ok(()),
            Err(err) => errors.push(err),
        }
    }

    Err(errors.join("; "))
}

#[cfg(test)]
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
    file.context_length = resolve_model_context_window(trimmed, context_length);
    write_private(path, &file)
}

/// Forgets the stored key, model, and context length (everything else in the file stays).
pub fn clear_login() -> Result<(), String> {
    let _guard = lock_file();
    let (candidates, explicit_override) = candidate_codex_homes();
    clear_login_in(&candidates, explicit_override)
}

fn clear_login_in(candidates: &[PathBuf], explicit_override: bool) -> Result<(), String> {
    if explicit_override {
        if let Some(dir) = candidates.first() {
            let _ = std::fs::remove_file(dir.join(ROUTER_CATALOG_FILENAME));
            return clear_login_at_unlocked(&dir.join(PROVIDER_FILENAME));
        }
        return Ok(());
    }

    let Some(primary) = candidates.first() else {
        return Ok(());
    };
    let primary_path = primary.join(PROVIDER_FILENAME);
    let primary_file = if primary_path.exists() {
        read_file_at(&primary_path)
    } else {
        None
    };
    let primary_had_active_key = primary_file
        .as_ref()
        .and_then(|file| file.api_key.as_deref())
        .is_some_and(|key| !key.trim().is_empty());

    let mut errors = Vec::new();
    let mut primary_clear_failed = false;
    let mut fallback_cleared = false;

    for (idx, dir) in candidates.iter().enumerate() {
        let _ = std::fs::remove_file(dir.join(ROUTER_CATALOG_FILENAME));
        let path = dir.join(PROVIDER_FILENAME);
        if !path.exists() {
            continue;
        }
        match clear_login_at_unlocked(&path) {
            Ok(()) => {
                if idx > 0 {
                    fallback_cleared = true;
                }
            }
            Err(err) => {
                if idx == 0 {
                    primary_clear_failed = true;
                }
                errors.push(err);
            }
        }
    }

    if primary_had_active_key && primary_clear_failed && !fallback_cleared {
        let mut marker = primary_file.unwrap_or_default();
        marker.api_key = None;
        marker.env_key = None;
        marker.model = None;
        marker.context_length = None;
        for dir in candidates.iter().skip(1) {
            let path = dir.join(PROVIDER_FILENAME);
            match write_private(&path, &marker) {
                Ok(()) => {
                    break;
                }
                Err(err) => errors.push(err),
            }
        }
    }

    if errors.is_empty() {
        return Ok(());
    }

    let active_key_remains = select_active_read_path_in(candidates, false)
        .and_then(|(_, file)| file.api_key)
        .is_some_and(|key| !key.trim().is_empty());

    if active_key_remains {
        Err(errors.join("; "))
    } else {
        Ok(())
    }
}

fn clear_login_at_unlocked(path: &std::path::Path) -> Result<(), String> {
    if !path.exists() {
        return Ok(());
    }
    let mut file = read_file_at(path).unwrap_or_default();
    file.api_key = None;
    file.env_key = None;
    file.model = None;
    file.context_length = None;
    write_private(path, &file)
}

#[cfg(test)]
fn clear_login_at(path: &std::path::Path) -> Result<(), String> {
    let _guard = lock_file();
    clear_login_at_unlocked(path)
}

/// Returns an alternate `CODEX_HOME` directory for the spawned `codex app-server`
/// when the default `~/.codex` home is not writable or a fallback `CODEX_HOME`
/// already holds `desktop-provider.json`. Returns `None` when `CODEX_HOME` is
/// explicitly set or the default `~/.codex` should be used as-is.
pub fn resolve_engine_codex_home() -> Option<PathBuf> {
    let _guard = lock_file();
    let (candidates, explicit_override) = candidate_codex_homes();
    resolve_engine_codex_home_in(&candidates, explicit_override)
}

fn resolve_engine_codex_home_in(
    candidates: &[PathBuf],
    explicit_override: bool,
) -> Option<PathBuf> {
    if explicit_override || candidates.is_empty() {
        return None;
    }

    if read_file_at(&candidates[0].join(PROVIDER_FILENAME)).is_some()
        && is_existing_dir_writable(&candidates[0])
    {
        return None;
    }

    let mut has_fallback_file = false;
    let mut active_fallback = None;
    for dir in candidates.iter().skip(1) {
        if read_file_at(&dir.join(PROVIDER_FILENAME)).is_some() {
            has_fallback_file = true;
            if active_fallback.is_none() && ensure_dir_writable(dir).is_ok() {
                active_fallback = Some(dir.clone());
            }
        }
    }

    if !has_fallback_file && ensure_dir_writable(&candidates[0]).is_ok() {
        return None;
    }

    if active_fallback.is_some() {
        return active_fallback;
    }

    candidates
        .iter()
        .skip(1)
        .find(|dir| ensure_dir_writable(dir).is_ok())
        .cloned()
}

fn active_writable_codex_home_dir_in(
    candidates: &[PathBuf],
    explicit_override: bool,
) -> Option<PathBuf> {
    if explicit_override {
        let dir = candidates.first()?;
        return ensure_dir_writable(dir).ok().map(|()| dir.clone());
    }
    if let Some(fallback) = resolve_engine_codex_home_in(candidates, false) {
        return Some(fallback);
    }
    candidates
        .iter()
        .find(|dir| ensure_dir_writable(dir).is_ok())
        .cloned()
}

/// Returns the active writable `CODEX_HOME` directory (honoring explicit
/// `CODEX_HOME`, fallback homes holding `desktop-provider.json`, or `~/.codex`).
pub fn resolve_active_codex_home() -> Option<PathBuf> {
    let _guard = lock_file();
    let (candidates, explicit_override) = candidate_codex_homes();
    active_writable_codex_home_dir_in(&candidates, explicit_override)
}

/// Ensures `[features].multi_agent_v2 = true` is set by default in `config.toml`
/// before spawning `codex app-server`, without overriding explicit `false` opt-outs.
pub fn ensure_default_multi_agent_v2_config(codex_home_override: Option<&Path>) -> bool {
    let _guard = lock_file();
    let dir = match codex_home_override {
        Some(dir) if ensure_dir_writable(dir).is_ok() => dir.to_path_buf(),
        _ => {
            let (candidates, explicit_override) = candidate_codex_homes();
            match active_writable_codex_home_dir_in(&candidates, explicit_override) {
                Some(writable) => writable,
                None => return false,
            }
        }
    };

    let config_path = dir.join("config.toml");
    let existing = match read_to_string_resilient(&config_path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(_) => return false,
    };

    let Some(updated) = ensure_multi_agent_v2_default_in_toml(&existing) else {
        return true;
    };

    write_text_atomic(&config_path, "config", &updated).is_ok()
}

fn is_valid_permission_path_text(raw: &str) -> bool {
    !raw.is_empty()
        && !raw.contains('\0')
        && !raw.chars().any(|ch| matches!(ch, '*' | '?' | '[' | ']'))
}

fn collect_desktop_writable_cache_dirs(codex_home_override: Option<&Path>) -> Vec<PathBuf> {
    let case_insensitive = cfg!(target_os = "windows");
    let mut dirs = Vec::new();
    let mut push_checked = |path: PathBuf| {
        if !path.is_absolute() {
            return;
        }
        let Some(text) = path.to_str() else {
            return;
        };
        if !is_valid_permission_path_text(text) {
            return;
        }
        push_unique(&mut dirs, path, case_insensitive);
    };

    let effective_codex_home = codex_home_override
        .filter(|dir| dir.is_absolute())
        .map(Path::to_path_buf)
        .or_else(|| {
            let (candidates, explicit_override) = candidate_codex_homes();
            active_writable_codex_home_dir_in(&candidates, explicit_override)
                .filter(|dir| dir.is_absolute())
        });
    if let Some(codex_home) = effective_codex_home {
        let codex_tmp = codex_home.join("tmp");
        let _ = std::fs::create_dir_all(&codex_tmp);
        if codex_tmp.is_dir() {
            push_checked(codex_tmp);
        }
        let runtime_root = codex_home.join("runtime");
        for sub in ["uv-cache", "uv-tools", "python", "venv"] {
            let dir = runtime_root.join(sub);
            let _ = std::fs::create_dir_all(&dir);
            if dir.is_dir() {
                push_checked(dir);
            }
        }
    }

    let env_home = std::env::var("HOME")
        .ok()
        .and_then(trim_non_empty)
        .or_else(|| std::env::var("USERPROFILE").ok().and_then(trim_non_empty));
    if let Some(home_str) = env_home {
        let home = PathBuf::from(home_str);
        if home.is_absolute() {
            if !cfg!(target_os = "windows") {
                let dot_cache = home.join(".cache");
                let _ = std::fs::create_dir_all(&dot_cache);
                if dot_cache.is_dir() {
                    push_checked(dot_cache);
                }
                let library_caches = home.join("Library").join("Caches");
                if cfg!(target_os = "macos") || library_caches.is_dir() {
                    push_checked(library_caches);
                }
                for optional in [".npm", ".matplotlib", ".fontconfig"] {
                    let candidate = home.join(optional);
                    if candidate.is_dir() {
                        push_checked(candidate);
                    }
                }
            } else if let Some(local_app_data) = std::env::var("LOCALAPPDATA")
                .ok()
                .and_then(trim_non_empty)
            {
                let local = PathBuf::from(local_app_data);
                if local.is_absolute() {
                    let local_temp = local.join("Temp");
                    if local_temp.is_dir() {
                        push_checked(local_temp);
                    }
                    let pip_cache = local.join("pip").join("Cache");
                    let _ = std::fs::create_dir_all(&pip_cache);
                    if pip_cache.is_dir() {
                        push_checked(pip_cache);
                    }
                    let uv_cache = local.join("uv").join("cache");
                    if uv_cache.is_dir() {
                        push_checked(uv_cache);
                    }
                    let npm_cache = local.join("npm-cache");
                    if npm_cache.is_dir() {
                        push_checked(npm_cache);
                    }
                }
            }
        }
    }

    dirs
}

pub fn desktop_permission_profile_overrides_with_dirs(writable_cache_dirs: &[PathBuf]) -> Vec<String> {
    let mut overrides = vec![
        format!(
            "default_permissions={}",
            toml_string(DESKTOP_WORKSPACE_PERMISSION_PROFILE)
        ),
        format!(
            "permissions.{DESKTOP_WORKSPACE_PERMISSION_PROFILE}.description={}",
            toml_string(DESKTOP_WORKSPACE_PERMISSION_DESCRIPTION)
        ),
        format!(
            "permissions.{DESKTOP_WORKSPACE_PERMISSION_PROFILE}.extends=\":workspace\""
        ),
        format!(
            "permissions.{DESKTOP_WORKSPACE_PERMISSION_PROFILE}.network.enabled=true"
        ),
    ];

    let mut seen = Vec::<String>::new();
    let mut entries = Vec::<String>::new();
    for dir in writable_cache_dirs {
        let Some(raw) = dir.to_str() else {
            continue;
        };
        if !is_valid_permission_path_text(raw) {
            continue;
        }
        if seen.iter().any(|existing| existing == raw) {
            continue;
        }
        seen.push(raw.to_string());
        entries.push(format!("{} = \"write\"", toml_string(raw)));
    }

    if !entries.is_empty() {
        overrides.push(format!(
            "permissions.{DESKTOP_WORKSPACE_PERMISSION_PROFILE}.filesystem={{ {} }}",
            entries.join(", ")
        ));
    }

    overrides
}

/// Returns `-c` overrides defining the desktop's enhanced workspace profile
/// (`desktop-workspace`) with network access and safe local tool caches.
pub fn desktop_permission_profile_overrides(codex_home_override: Option<&Path>) -> Vec<String> {
    let cache_dirs = collect_desktop_writable_cache_dirs(codex_home_override);
    desktop_permission_profile_overrides_with_dirs(&cache_dirs)
}

/// Applies the `desktop-workspace` permission profile overrides to the child
/// `codex` command before the subcommand.
pub fn apply_desktop_permission_profile(command: &mut Command, codex_home_override: Option<&Path>) {
    for pair in desktop_permission_profile_overrides(codex_home_override) {
        command.arg("-c").arg(pair);
    }
}

fn build_router_model_instructions(slug: &str) -> String {
    let trimmed = slug.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("auto")
        || trimmed.eq_ignore_ascii_case("default")
    {
        return format!(
            "{ROUTER_MODEL_BASE_INSTRUCTIONS}\n\n{ROUTER_WEB_TOOLS_INSTRUCTIONS}\n\n{ROUTER_SUBAGENT_INSTRUCTIONS}\n\n{ROUTER_WORKSPACE_AND_CONTEXT_INSTRUCTIONS}\n\n{ROUTER_PYTHON_RUNTIME_INSTRUCTIONS}"
        );
    }
    format!(
        "{ROUTER_MODEL_BASE_INSTRUCTIONS}\n\n{ROUTER_WEB_TOOLS_INSTRUCTIONS}\n\n{ROUTER_SUBAGENT_INSTRUCTIONS}\n\n{ROUTER_WORKSPACE_AND_CONTEXT_INSTRUCTIONS}\n\n{ROUTER_PYTHON_RUNTIME_INSTRUCTIONS}\n\n# Runtime Model Identity\n\nYou are running as model `{trimmed}` via the configured router provider. When asked which model you are, report `{trimmed}` rather than guessing an older pretraining cutoff model name."
    )
}

fn build_catalog_model_entry(
    slug: &str,
    owned_by: Option<&str>,
    context_length: Option<u64>,
    priority: usize,
    auto_compact_percent: u8,
) -> Value {
    let resolved_ctx =
        resolve_model_context_window(slug, context_length).unwrap_or(DEFAULT_ROUTER_CONTEXT_WINDOW);
    let max_ctx = resolved_ctx.max(DEFAULT_ROUTER_CONTEXT_WINDOW);
    let auto_limit = auto_compact_limit_for_window(resolved_ctx, auto_compact_percent);
    let auto_limit_json = if auto_limit > 0 {
        json!(auto_limit)
    } else {
        Value::Null
    };
    let description = owned_by
        .map(str::trim)
        .filter(|owner| !owner.is_empty())
        .map(|owner| format!("Router model ({owner})"))
        .unwrap_or_else(|| "Router model".to_string());
    let capped_priority = i32::try_from(priority).unwrap_or(i32::MAX);
    let instructions = build_router_model_instructions(slug);
    json!({
        "slug": slug,
        "display_name": slug,
        "description": description,
        "default_reasoning_level": "medium",
        "supported_reasoning_levels": [
            { "effort": "low", "description": "Fast responses with lighter reasoning" },
            { "effort": "medium", "description": "Balances speed and reasoning depth for everyday tasks" },
            { "effort": "high", "description": "Greater reasoning depth for complex problems" }
        ],
        "shell_type": "shell_command",
        "visibility": "list",
        "supported_in_api": true,
        "priority": capped_priority,
        "additional_speed_tiers": [],
        "service_tiers": [],
        "default_service_tier": null,
        "available_access_programs": null,
        "availability_nux": null,
        "upgrade": null,
        "base_instructions": &instructions,
        "model_messages": {
            "instructions_template": &instructions,
            "approvals": null,
            "collaboration_modes": null,
            "auto_review": null,
            "permissions": null,
            "multi_agent": null
        },
        "skill_catalog_layout": null,
        "include_skills_usage_instructions": true,
        "include_plugin_usage_instructions": false,
        "include_apps_usage_instructions": true,
        "supports_reasoning_summary_parameter": true,
        "default_reasoning_summary": "auto",
        "support_verbosity": false,
        "default_verbosity": null,
        "apply_patch_tool_type": "freeform",
        "web_search_tool_type": "text",
        "truncation_policy": {
            "mode": "tokens",
            "limit": 6_000
        },
        "supports_image_detail_original": false,
        "context_window": resolved_ctx,
        "max_context_window": max_ctx,
        "auto_compact_token_limit": auto_limit_json,
        "effective_context_window_percent": 95,
        "experimental_supported_tools": [],
        "input_modalities": ["text", "image"],
        "supports_search_tool": false,
        "deferred_message_user_tools": false,
        "supports_experimental_context": false,
        "multi_agent_version": null,
        "use_responses_lite": false,
        "supports_reasoning_effort_updates": false,
        "compress_skill_paths": true
    })
}

fn refresh_catalog_entry_metadata(
    entry: &mut Value,
    slug: &str,
    context_override: Option<u64>,
    auto_compact_percent: u8,
) -> bool {
    let existing_ctx = entry.get("context_window").and_then(Value::as_u64);
    let desired_ctx = resolve_model_context_window(slug, context_override.or(existing_ctx))
        .unwrap_or(DEFAULT_ROUTER_CONTEXT_WINDOW);
    let desired_max_ctx = desired_ctx.max(DEFAULT_ROUTER_CONTEXT_WINDOW);
    let desired_auto_limit = auto_compact_limit_for_window(desired_ctx, auto_compact_percent);
    let desired_auto_limit_opt = (desired_auto_limit > 0).then_some(desired_auto_limit);
    let desired_instructions = build_router_model_instructions(slug);
    let desired_truncation_policy = json!({
        "mode": "tokens",
        "limit": 6_000
    });

    let Some(obj) = entry.as_object_mut() else {
        return false;
    };
    let mut changed = false;
    if obj.get("context_window").and_then(Value::as_u64) != Some(desired_ctx) {
        obj.insert("context_window".to_string(), json!(desired_ctx));
        changed = true;
    }
    if obj.get("max_context_window").and_then(Value::as_u64) != Some(desired_max_ctx) {
        obj.insert("max_context_window".to_string(), json!(desired_max_ctx));
        changed = true;
    }
    if obj.get("auto_compact_token_limit").and_then(Value::as_u64) != desired_auto_limit_opt {
        obj.insert(
            "auto_compact_token_limit".to_string(),
            desired_auto_limit_opt.map_or(Value::Null, |v| json!(v)),
        );
        changed = true;
    }
    if obj.get("base_instructions").and_then(Value::as_str) != Some(desired_instructions.as_str()) {
        obj.insert("base_instructions".to_string(), json!(&desired_instructions));
        changed = true;
    }
    if obj.get("truncation_policy") != Some(&desired_truncation_policy) {
        obj.insert("truncation_policy".to_string(), desired_truncation_policy);
        changed = true;
    }
    if obj.get("multi_agent_version").is_some_and(|v| !v.is_null()) {
        obj.insert("multi_agent_version".to_string(), Value::Null);
        changed = true;
    }
    match obj.get_mut("model_messages") {
        Some(Value::Object(messages)) => {
            if messages.get("instructions_template").and_then(Value::as_str)
                != Some(desired_instructions.as_str())
            {
                messages.insert(
                    "instructions_template".to_string(),
                    json!(&desired_instructions),
                );
                changed = true;
            }
        }
        _ => {
            obj.insert(
                "model_messages".to_string(),
                json!({
                    "instructions_template": &desired_instructions,
                    "approvals": null,
                    "collaboration_modes": null,
                    "auto_review": null,
                    "permissions": null,
                    "multi_agent": null
                }),
            );
            changed = true;
        }
    }
    changed
}

fn read_existing_catalog_entries(path: &Path) -> Vec<Value> {
    let Ok(raw) = read_to_string_resilient(path) else {
        return Vec::new();
    };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(Value::Array(items)) = map.get("models") else {
        return Vec::new();
    };
    items
        .iter()
        .filter(|entry| {
            entry
                .get("slug")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty())
        })
        .cloned()
        .collect()
}

fn write_catalog_entries(path: &Path, entries: &[Value]) -> Result<(), String> {
    let payload = json!({ "models": entries });
    let text = serde_json::to_string_pretty(&payload).map_err(|err| err.to_string())?;
    write_text_atomic(path, "desktop-router-catalog", &text)
}

/// Persists discovered router models as a local `ModelsResponse` catalog so
/// `codex` resolves router slugs (`auto`, third-party models) natively without
/// falling back to generic `ModelOrigin::Synthetic` metadata.
pub fn sync_router_catalog(models: &[RouterModel]) -> Option<PathBuf> {
    let _guard = lock_file();
    let (candidates, explicit_override) = candidate_codex_homes();
    let dir = active_writable_codex_home_dir_in(&candidates, explicit_override)?;
    let auto_compact_percent = normalize_auto_compact_percent(
        select_active_read_path_in(&candidates, explicit_override)
            .and_then(|(_, file)| file.auto_compact_percent),
    );

    let mut entries = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for model in models {
        let slug = model.id.trim();
        if slug.is_empty() || !seen.insert(slug.to_string()) {
            continue;
        }
        entries.push(build_catalog_model_entry(
            slug,
            model.owned_by.as_deref(),
            model.context_length,
            entries.len(),
            auto_compact_percent,
        ));
    }
    if entries.is_empty() {
        return None;
    }

    let target = dir.join(ROUTER_CATALOG_FILENAME);
    if let Err(err) = write_catalog_entries(&target, &entries) {
        eprintln!(
            "[provider] cannot write router model catalog {}: {err}",
            target.display()
        );
        return None;
    }
    Some(target)
}

/// Ensures `model` is present in `desktop-router-catalog.json` with an updated
/// context window when switched dynamically in the webview.
pub fn ensure_model_in_router_catalog(
    model: &str,
    context_length: Option<u64>,
) -> Option<PathBuf> {
    let slug = model.trim();
    if slug.is_empty() || slug.contains('\0') {
        return None;
    }
    let _guard = lock_file();
    let (candidates, explicit_override) = candidate_codex_homes();
    let dir = active_writable_codex_home_dir_in(&candidates, explicit_override)?;
    let auto_compact_percent = normalize_auto_compact_percent(
        select_active_read_path_in(&candidates, explicit_override)
            .and_then(|(_, file)| file.auto_compact_percent),
    );
    let target = dir.join(ROUTER_CATALOG_FILENAME);

    let mut entries = read_existing_catalog_entries(&target);
    let mut changed = false;
    if let Some(existing) = entries
        .iter_mut()
        .find(|entry| entry.get("slug").and_then(Value::as_str) == Some(slug))
    {
        if refresh_catalog_entry_metadata(existing, slug, context_length, auto_compact_percent) {
            changed = true;
        }
    } else {
        entries.push(build_catalog_model_entry(
            slug,
            None,
            context_length,
            entries.len(),
            auto_compact_percent,
        ));
        changed = true;
    }

    if !changed {
        return Some(target);
    }

    if let Err(err) = write_catalog_entries(&target, &entries) {
        eprintln!(
            "[provider] cannot update router model catalog {}: {err}",
            target.display()
        );
        return None;
    }
    Some(target)
}

/// Ensures `desktop-router-catalog.json` exists and covers the configured
/// startup model before `codex app-server` spawns.
pub fn ensure_router_catalog_for_spawn(config: &ProviderConfig) -> Option<PathBuf> {
    let slug = config
        .model
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("auto");
    let _guard = lock_file();
    let (candidates, explicit_override) = candidate_codex_homes();
    let dir = active_writable_codex_home_dir_in(&candidates, explicit_override)?;
    let target = dir.join(ROUTER_CATALOG_FILENAME);

    let mut entries = read_existing_catalog_entries(&target);
    let requested_ctx = resolve_model_context_window(slug, config.context_length);
    let auto_compact_percent = config.auto_compact_percent;
    let mut changed = false;
    let mut found = false;

    for entry in entries.iter_mut() {
        let Some(entry_slug) = entry
            .get("slug")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
        else {
            continue;
        };
        let ctx_override = if entry_slug == slug {
            found = true;
            requested_ctx
        } else {
            None
        };
        if refresh_catalog_entry_metadata(entry, &entry_slug, ctx_override, auto_compact_percent) {
            changed = true;
        }
    }

    if !found {
        entries.push(build_catalog_model_entry(
            slug,
            None,
            requested_ctx,
            entries.len(),
            auto_compact_percent,
        ));
        changed = true;
    }

    if !changed {
        return Some(target);
    }

    if let Err(err) = write_catalog_entries(&target, &entries) {
        eprintln!(
            "[provider] cannot write startup router catalog {}: {err}",
            target.display()
        );
        return None;
    }
    Some(target)
}

/// Persists `autoCompactPercent` (`50..=90`) to an existing `desktop-provider.json`
/// and refreshes per-model `auto_compact_token_limit` entries in `desktop-router-catalog.json`.
pub fn save_auto_compact_percent(percent: u8) -> Result<u8, String> {
    let normalized = normalize_auto_compact_percent(Some(percent));
    let _guard = lock_file();
    let (candidates, explicit_override) = candidate_codex_homes();
    save_auto_compact_percent_in(&candidates, explicit_override, normalized)?;
    Ok(normalized)
}

fn save_auto_compact_percent_in(
    candidates: &[PathBuf],
    explicit_override: bool,
    percent: u8,
) -> Result<(), String> {
    if let Some((active_path, mut file)) = select_active_read_path_in(candidates, explicit_override) {
        if file.auto_compact_percent != Some(percent) {
            file.auto_compact_percent = Some(percent);
            let mut errors = Vec::new();
            let mut wrote = false;
            match write_private(&active_path, &file) {
                Ok(()) => wrote = true,
                Err(err) => {
                    if explicit_override {
                        return Err(err);
                    }
                    errors.push(err);
                }
            }
            if !wrote {
                for dir in candidates.iter().skip(1) {
                    let target = dir.join(PROVIDER_FILENAME);
                    if target == active_path {
                        continue;
                    }
                    match write_private(&target, &file) {
                        Ok(()) => {
                            wrote = true;
                            break;
                        }
                        Err(err) => errors.push(err),
                    }
                }
                if !wrote {
                    return Err(errors.join("; "));
                }
            }
        }
    }

    if let Some(dir) = active_writable_codex_home_dir_in(candidates, explicit_override) {
        let target = dir.join(ROUTER_CATALOG_FILENAME);
        if target.is_file() {
            let mut entries = read_existing_catalog_entries(&target);
            let mut changed = false;
            for entry in entries.iter_mut() {
                let Some(entry_slug) = entry
                    .get("slug")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                else {
                    continue;
                };
                if refresh_catalog_entry_metadata(entry, &entry_slug, None, percent) {
                    changed = true;
                }
            }
            if changed {
                write_catalog_entries(&target, &entries)?;
            }
        }
    }

    Ok(())
}

fn router_catalog_path_in(candidates: &[PathBuf], explicit_override: bool) -> Option<PathBuf> {
    let dir = active_writable_codex_home_dir_in(candidates, explicit_override)?;
    Some(dir.join(ROUTER_CATALOG_FILENAME))
}

fn router_catalog_path() -> Option<PathBuf> {
    let (candidates, explicit_override) = candidate_codex_homes();
    router_catalog_path_in(&candidates, explicit_override)
}

fn router_catalog_contains_model_at(path: &Path, slug: &str) -> bool {
    let needle = slug.trim();
    if needle.is_empty() {
        return false;
    }
    let Ok(raw) = read_to_string_resilient(path) else {
        return false;
    };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    let Some(Value::Array(items)) = map.get("models") else {
        return false;
    };
    items.iter().any(|entry| {
        entry
            .as_object()
            .and_then(|obj| obj.get("slug"))
            .and_then(Value::as_str)
            .is_some_and(|s| s == needle)
    })
}

/// Returns `true` when `desktop-router-catalog.json` exists and lists an entry
/// whose `"slug"` matches `slug.trim()` (when non-empty).
pub fn router_catalog_contains_model(slug: &str) -> bool {
    let needle = slug.trim();
    if needle.is_empty() {
        return false;
    }
    let _guard = lock_file();
    let Some(target) = router_catalog_path() else {
        return false;
    };
    router_catalog_contains_model_at(&target, needle)
}

fn router_catalog_needs_bootstrap_at(target: &Path) -> bool {
    read_existing_catalog_entries(target).is_empty()
}

/// Returns `true` when `desktop-router-catalog.json` is missing or contains no
/// valid entries so startup can populate the full router catalog.
pub fn router_catalog_needs_bootstrap() -> bool {
    let _guard = lock_file();
    let Some(target) = router_catalog_path() else {
        return false;
    };
    router_catalog_needs_bootstrap_at(&target)
}

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn create_unique_temp(parent: &Path, prefix: &str) -> Result<(PathBuf, std::fs::File), String> {
    let pid = std::process::id();
    for _ in 0..128 {
        let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp = parent.join(format!(".{prefix}.{pid}.{seq}.tmp"));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&tmp) {
            Ok(handle) => return Ok((tmp, handle)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("cannot write {}: {err}", tmp.display())),
        }
    }
    Err(format!(
        "cannot write unique temporary file in {}",
        parent.display()
    ))
}

fn probe_dir_writable(dir: &Path) -> Result<(), String> {
    let (tmp, handle) = create_unique_temp(dir, "codex-probe")?;
    drop(handle);
    let _ = std::fs::remove_file(&tmp);
    Ok(())
}

fn is_existing_dir_writable(dir: &Path) -> bool {
    dir.is_dir() && probe_dir_writable(dir).is_ok()
}

fn ensure_dir_writable(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir)
        .map_err(|err| format!("cannot create {}: {err}", dir.display()))?;
    probe_dir_writable(dir)
}

pub(crate) fn clear_readonly_windows(path: &Path) {
    #[cfg(windows)]
    #[allow(clippy::permissions_set_readonly_false)]
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        let mut perms = meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = std::fs::set_permissions(path, perms);
        }
    }
    #[cfg(not(windows))]
    let _ = path;
}

pub(crate) fn replace_file(tmp: &Path, path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        let mut backoffs = [15_u64, 30, 60].into_iter();
        loop {
            match std::fs::rename(tmp, path) {
                Ok(()) => return Ok(()),
                Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                    if let Some(delay_ms) = backoffs.next() {
                        std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                        continue;
                    }
                    return Err(err);
                }
                Err(err) => return Err(err),
            }
        }
    }
    #[cfg(not(windows))]
    {
        std::fs::rename(tmp, path)
    }
}

fn write_text_atomic_with_acl(
    path: &std::path::Path,
    tmp_prefix: &str,
    text: &str,
    restrict_windows: bool,
) -> Result<(), String> {
    use std::io::Write;
    let parent = path.parent().ok_or("invalid provider file path")?;
    std::fs::create_dir_all(parent)
        .map_err(|err| format!("cannot create {}: {err}", parent.display()))?;
    let (tmp, mut handle) = create_unique_temp(parent, tmp_prefix)?;
    if let Err(err) = handle
        .write_all(text.as_bytes())
        .and_then(|_| handle.sync_all())
    {
        drop(handle);
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("cannot write {}: {err}", tmp.display()));
    }
    drop(handle);
    #[cfg(windows)]
    if restrict_windows {
        restrict_private_file_windows(&tmp);
    }
    #[cfg(not(windows))]
    let _ = restrict_windows;
    #[cfg(windows)]
    #[allow(clippy::permissions_set_readonly_false)]
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        let mut perms = meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = std::fs::set_permissions(path, perms);
        }
    }
    if let Err(err) = replace_file(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("cannot replace {}: {err}", path.display()));
    }
    Ok(())
}

fn write_text_atomic(path: &std::path::Path, tmp_prefix: &str, text: &str) -> Result<(), String> {
    write_text_atomic_with_acl(path, tmp_prefix, text, false)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn is_clean_windows_username(username: &str) -> bool {
    !username.is_empty()
        && !username.chars().any(|ch| {
            ch.is_control()
                || matches!(
                    ch,
                    ':' | '/' | '\\' | '*' | '?' | '"' | '<' | '>' | '|' | '(' | ')' | ',' | ';' | '='
                )
        })
}

#[cfg_attr(not(windows), allow(dead_code))]
fn resolve_windows_icacls_path() -> PathBuf {
    let system_root = std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("WINDIR"))
        .and_then(|raw| {
            let trimmed = raw.to_string_lossy().trim().to_string();
            (!trimmed.is_empty()).then(|| PathBuf::from(trimmed))
        })
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    system_root.join("System32").join("icacls.exe")
}

#[cfg_attr(not(windows), allow(dead_code))]
fn format_windows_icacls_grant(username: &str, domain: Option<&str>) -> Option<String> {
    let clean_user = username.trim();
    if !is_clean_windows_username(clean_user) {
        return None;
    }
    match domain {
        Some(raw_domain) => {
            let clean_domain = raw_domain.trim();
            if !is_clean_windows_username(clean_domain) {
                return None;
            }
            Some(format!("{clean_domain}\\{clean_user}:(F)"))
        }
        None => Some(format!("{clean_user}:(F)")),
    }
}

#[cfg(windows)]
fn restrict_private_file_windows(path: &Path) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let Some(username) = std::env::var("USERNAME")
        .ok()
        .and_then(trim_non_empty)
    else {
        return;
    };
    let domain = std::env::var("USERDOMAIN")
        .ok()
        .and_then(trim_non_empty);
    let Some(grant) = format_windows_icacls_grant(&username, domain.as_deref()) else {
        return;
    };
    let mut cmd = std::process::Command::new(resolve_windows_icacls_path());
    cmd.arg(path)
        .arg("/inheritance:r")
        .arg("/grant:r")
        .arg(grant)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    let _ = cmd.status();
}

/// Restricts an existing file to owner-only permissions (`0o600` on Unix;
/// best-effort owner-only ACL via `icacls` on Windows).
pub(crate) fn restrict_private_path(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::symlink_metadata(path) {
            if !meta.file_type().is_symlink() {
                let mut perms = meta.permissions();
                perms.set_mode(0o600);
                let _ = std::fs::set_permissions(path, perms);
            }
        }
    }
    #[cfg(windows)]
    {
        restrict_private_file_windows(path);
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
    }
}

/// Atomically writes the file with owner-only permissions (0600 on unix; on
/// Windows best-effort owner-only ACL via `icacls`). The key is **not encrypted**.
fn write_private(path: &std::path::Path, file: &ProviderFile) -> Result<(), String> {
    let text = serde_json::to_string_pretty(file).map_err(|err| err.to_string())?;
    write_text_atomic_with_acl(path, "desktop-provider", &text, true)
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

fn read_active_entry() -> Option<(PathBuf, ProviderFile)> {
    let _guard = lock_file();
    let (candidates, explicit_override) = candidate_codex_homes();
    select_active_read_path_in(&candidates, explicit_override)
}

fn select_active_read_path_in(
    candidates: &[PathBuf],
    explicit_override: bool,
) -> Option<(PathBuf, ProviderFile)> {
    if explicit_override {
        let dir = candidates.first()?;
        let path = dir.join(PROVIDER_FILENAME);
        return read_file_at(&path).map(|file| (path, file));
    }

    let primary = candidates.first()?;
    let primary_path = primary.join(PROVIDER_FILENAME);
    let primary_file = read_file_at(&primary_path);
    if let Some(file) = primary_file {
        if is_existing_dir_writable(primary) {
            return Some((primary_path, file));
        }
        for dir in candidates.iter().skip(1) {
            let path = dir.join(PROVIDER_FILENAME);
            if let Some(fallback_file) = read_file_at(&path) {
                return Some((path, fallback_file));
            }
        }
        return Some((primary_path, file));
    }

    for dir in candidates.iter().skip(1) {
        let path = dir.join(PROVIDER_FILENAME);
        if let Some(fallback_file) = read_file_at(&path) {
            return Some((path, fallback_file));
        }
    }

    None
}

fn read_file() -> Option<ProviderFile> {
    read_active_entry().map(|(_, file)| file)
}

fn read_to_string_resilient(path: &std::path::Path) -> std::io::Result<String> {
    #[cfg(windows)]
    {
        let mut backoffs = [10_u64, 20, 40].into_iter();
        loop {
            match std::fs::read_to_string(path) {
                Ok(text) => return Ok(text),
                Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                    if let Some(delay_ms) = backoffs.next() {
                        std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                        continue;
                    }
                    return Err(err);
                }
                Err(err) => return Err(err),
            }
        }
    }
    #[cfg(not(windows))]
    {
        std::fs::read_to_string(path)
    }
}

fn read_file_at(path: &std::path::Path) -> Option<ProviderFile> {
    let text = read_to_string_resilient(path).ok()?;
    match serde_json::from_str::<ProviderFile>(&text) {
        Ok(file) => Some(file),
        Err(err) => {
            eprintln!("[provider] cannot parse {}: {err}", path.display());
            None
        }
    }
}

#[derive(Clone, Copy)]
enum HostOs {
    Windows,
    Macos,
    Unix,
}

impl HostOs {
    const fn current() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else if cfg!(target_os = "macos") {
            Self::Macos
        } else {
            Self::Unix
        }
    }
}

fn env_val<F>(get_env: &mut F, name: &str) -> Option<String>
where
    F: FnMut(&str) -> Option<String>,
{
    get_env(name).and_then(trim_non_empty)
}

fn push_unique(candidates: &mut Vec<PathBuf>, path: PathBuf, case_insensitive: bool) {
    let already = if case_insensitive {
        let needle = path.to_string_lossy().to_ascii_lowercase();
        candidates
            .iter()
            .any(|existing| existing.to_string_lossy().to_ascii_lowercase() == needle)
    } else {
        candidates.iter().any(|existing| existing == &path)
    };
    if !already {
        candidates.push(path);
    }
}

fn candidate_codex_homes_for_os<F>(os: HostOs, mut get_env: F) -> (Vec<PathBuf>, bool)
where
    F: FnMut(&str) -> Option<String>,
{
    if let Some(codex_home) = env_val(&mut get_env, "CODEX_HOME") {
        return (vec![PathBuf::from(codex_home)], true);
    }

    let case_insensitive = matches!(os, HostOs::Windows);
    let mut candidates = Vec::new();
    let home = env_val(&mut get_env, "USERPROFILE").or_else(|| env_val(&mut get_env, "HOME"));

    // 1. Primary: `<home>/.codex`.
    if let Some(home) = home.as_deref() {
        push_unique(
            &mut candidates,
            PathBuf::from(home).join(".codex"),
            case_insensitive,
        );
    }

    // 2. OS App Config fallback.
    let app_config_base = match os {
        HostOs::Windows => env_val(&mut get_env, "APPDATA")
            .map(PathBuf::from)
            .or_else(|| {
                home.as_deref()
                    .map(|home| PathBuf::from(home).join("AppData").join("Roaming"))
            }),
        HostOs::Macos => home.as_deref().map(|home| {
            PathBuf::from(home)
                .join("Library")
                .join("Application Support")
        }),
        HostOs::Unix => env_val(&mut get_env, "XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| {
                home.as_deref()
                    .map(|home| PathBuf::from(home).join(".config"))
            }),
    };
    if let Some(base) = app_config_base {
        push_unique(
            &mut candidates,
            base.join(APP_IDENTIFIER).join(FALLBACK_HOME_DIRNAME),
            case_insensitive,
        );
    }

    // 3. OS Local AppData fallback.
    let local_data_base = match os {
        HostOs::Windows => env_val(&mut get_env, "LOCALAPPDATA")
            .map(PathBuf::from)
            .or_else(|| {
                home.as_deref()
                    .map(|home| PathBuf::from(home).join("AppData").join("Local"))
            }),
        HostOs::Macos => None,
        HostOs::Unix => env_val(&mut get_env, "XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(|| {
                home.as_deref()
                    .map(|home| PathBuf::from(home).join(".local").join("share"))
            }),
    };
    if let Some(base) = local_data_base {
        push_unique(
            &mut candidates,
            base.join(APP_IDENTIFIER).join(FALLBACK_HOME_DIRNAME),
            case_insensitive,
        );
    }

    (candidates, false)
}

fn candidate_codex_homes_with<F>(get_env: F) -> (Vec<PathBuf>, bool)
where
    F: FnMut(&str) -> Option<String>,
{
    candidate_codex_homes_for_os(HostOs::current(), get_env)
}

fn candidate_codex_homes() -> (Vec<PathBuf>, bool) {
    candidate_codex_homes_with(|name| std::env::var(name).ok())
}

pub(crate) fn candidate_homes() -> Vec<PathBuf> {
    candidate_codex_homes().0
}

fn is_valid_http_base_url(url: &str) -> bool {
    !url.chars().any(|ch| ch.is_whitespace() || ch.is_control())
        && validate_base_url(url).is_ok()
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
    use crate::router::DEFAULT_AUTO_COMPACT_PERCENT;

    fn sample() -> ProviderConfig {
        ProviderConfig {
            id: "router".to_string(),
            name: "Router".to_string(),
            base_url: "https://router.example/v1".to_string(),
            model: Some("auto".to_string()),
            context_length: None,
            context_from_env: false,
            auto_compact_percent: DEFAULT_AUTO_COMPACT_PERCENT,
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
            auto_compact_percent: None,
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
        assert!(overrides.contains(&"model_auto_compact_token_limit=170000".to_string()));

        config.context_length = Some(1);
        let tiny_overrides = config.overrides();
        assert!(tiny_overrides.contains(&"model_context_window=1".to_string()));
        assert!(!tiny_overrides
            .iter()
            .any(|entry| entry.starts_with("model_auto_compact_token_limit=")));

        let max_ctx = i64::MAX as u64;
        let expected_auto = ((max_ctx as u128 * 85) / 100) as u64;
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
        assert!(is_valid_http_base_url("http://127.0.0.1:4000/v1"));
        assert!(is_valid_http_base_url("http://[::1]:4000/v1"));
        assert!(is_valid_http_base_url("HTTPS://router.example/v1"));
        assert!(is_valid_http_base_url("HTTP://localhost:8080"));
        assert!(is_valid_http_base_url("HtTpS://router.example"));

        assert!(!is_valid_http_base_url("http://127.0.0.1:4000/v1?x=1#frag"));
        assert!(!is_valid_http_base_url("https://router.example/v1?x=1"));
        assert!(!is_valid_http_base_url("https://router.example/v1#frag"));
        assert!(!is_valid_http_base_url("https://user:pw@router.example/v1"));
        assert!(!is_valid_http_base_url("https://user@router.example/v1"));
        assert!(!is_valid_http_base_url("http://router.example/v1"));
        assert!(!is_valid_http_base_url("http://localhost.evil.example/v1"));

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
            auto_compact_percent: DEFAULT_AUTO_COMPACT_PERCENT,
            name: Some("Router".to_string()),
            key_file: None,
        };
        let value = serde_json::to_value(&status).unwrap();
        assert_eq!(value["contextLength"], 200_000);
        assert_eq!(value["contextFromEnv"], false);
        assert_eq!(value["autoCompactPercent"], 85);
        assert!(value.get("context_length").is_none());
        assert!(value.get("context_from_env").is_none());
        assert!(value.get("auto_compact_percent").is_none());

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
            auto_compact_percent: DEFAULT_AUTO_COMPACT_PERCENT,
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

    #[test]
    fn resolves_candidate_codex_homes_with_priority_and_deduplication() {
        fn env_from<'a>(pairs: &[(&'a str, &'a str)]) -> impl FnMut(&str) -> Option<String> + 'a {
            let map: std::collections::HashMap<&'a str, &'a str> = pairs.iter().copied().collect();
            move |name: &str| map.get(name).map(|value| (*value).to_string())
        }

        // Explicit CODEX_HOME wins over everything and marks explicit_override = true.
        let (explicit, is_explicit) = candidate_codex_homes_with(env_from(&[
            ("CODEX_HOME", "  /custom/codex-home  "),
            ("USERPROFILE", "/users/alice"),
            ("HOME", "/home/alice"),
            ("APPDATA", "/appdata"),
        ]));
        assert!(is_explicit);
        assert_eq!(explicit, vec![PathBuf::from("/custom/codex-home")]);

        // Whitespace-only CODEX_HOME is ignored across platforms.
        let (blank_override, is_explicit) = candidate_codex_homes_for_os(
            HostOs::Unix,
            env_from(&[
                ("CODEX_HOME", "   \t "),
                ("HOME", "/home/alice"),
                ("XDG_CONFIG_HOME", "/home/alice/.xdg-cfg"),
                ("XDG_DATA_HOME", "/home/alice/.xdg-data"),
            ]),
        );
        assert!(!is_explicit);
        assert_eq!(
            blank_override,
            vec![
                PathBuf::from("/home/alice").join(".codex"),
                PathBuf::from("/home/alice/.xdg-cfg")
                    .join(APP_IDENTIFIER)
                    .join(FALLBACK_HOME_DIRNAME),
                PathBuf::from("/home/alice/.xdg-data")
                    .join(APP_IDENTIFIER)
                    .join(FALLBACK_HOME_DIRNAME),
            ]
        );

        let (blank_win, is_explicit) = candidate_codex_homes_with(env_from(&[
            ("CODEX_HOME", "   \t "),
            ("USERPROFILE", "/home/alice"),
        ]));
        assert!(!is_explicit);
        assert_eq!(
            blank_win.first(),
            Some(&PathBuf::from("/home/alice").join(".codex"))
        );

        // Windows explicit env vars (USERPROFILE + APPDATA + LOCALAPPDATA).
        let (win_env, is_explicit) = candidate_codex_homes_for_os(
            HostOs::Windows,
            env_from(&[
                ("USERPROFILE", r"C:\Users\Alice"),
                ("APPDATA", r"C:\Users\Alice\AppData\Roaming"),
                ("LOCALAPPDATA", r"C:\Users\Alice\AppData\Local"),
            ]),
        );
        assert!(!is_explicit);
        assert_eq!(
            win_env,
            vec![
                PathBuf::from(r"C:\Users\Alice").join(".codex"),
                PathBuf::from(r"C:\Users\Alice\AppData\Roaming")
                    .join(APP_IDENTIFIER)
                    .join(FALLBACK_HOME_DIRNAME),
                PathBuf::from(r"C:\Users\Alice\AppData\Local")
                    .join(APP_IDENTIFIER)
                    .join(FALLBACK_HOME_DIRNAME),
            ]
        );

        // Windows defaults when APPDATA/LOCALAPPDATA are unset.
        let (win_default, is_explicit) = candidate_codex_homes_for_os(
            HostOs::Windows,
            env_from(&[("USERPROFILE", r"C:\Users\Alice")]),
        );
        assert!(!is_explicit);
        assert_eq!(
            win_default,
            vec![
                PathBuf::from(r"C:\Users\Alice").join(".codex"),
                PathBuf::from(r"C:\Users\Alice")
                    .join("AppData")
                    .join("Roaming")
                    .join(APP_IDENTIFIER)
                    .join(FALLBACK_HOME_DIRNAME),
                PathBuf::from(r"C:\Users\Alice")
                    .join("AppData")
                    .join("Local")
                    .join(APP_IDENTIFIER)
                    .join(FALLBACK_HOME_DIRNAME),
            ]
        );

        // Unix defaults when XDG_* are unset.
        let (unix_default, is_explicit) =
            candidate_codex_homes_for_os(HostOs::Unix, env_from(&[("HOME", "/home/alice")]));
        assert!(!is_explicit);
        assert_eq!(
            unix_default,
            vec![
                PathBuf::from("/home/alice").join(".codex"),
                PathBuf::from("/home/alice")
                    .join(".config")
                    .join(APP_IDENTIFIER)
                    .join(FALLBACK_HOME_DIRNAME),
                PathBuf::from("/home/alice")
                    .join(".local")
                    .join("share")
                    .join(APP_IDENTIFIER)
                    .join(FALLBACK_HOME_DIRNAME),
            ]
        );

        // macOS defaults (no .local/share fallback).
        let (macos_default, is_explicit) =
            candidate_codex_homes_for_os(HostOs::Macos, env_from(&[("HOME", "/Users/alice")]));
        assert!(!is_explicit);
        assert_eq!(
            macos_default,
            vec![
                PathBuf::from("/Users/alice").join(".codex"),
                PathBuf::from("/Users/alice")
                    .join("Library")
                    .join("Application Support")
                    .join(APP_IDENTIFIER)
                    .join(FALLBACK_HOME_DIRNAME),
            ]
        );

        // Deduplication when XDG_CONFIG_HOME == XDG_DATA_HOME, and Windows case-insensitive dedup.
        let (unix_dedup, _) = candidate_codex_homes_for_os(
            HostOs::Unix,
            env_from(&[
                ("HOME", "/home/alice"),
                ("XDG_CONFIG_HOME", "/shared/app-data"),
                ("XDG_DATA_HOME", "/shared/app-data"),
            ]),
        );
        assert_eq!(
            unix_dedup,
            vec![
                PathBuf::from("/home/alice").join(".codex"),
                PathBuf::from("/shared/app-data")
                    .join(APP_IDENTIFIER)
                    .join(FALLBACK_HOME_DIRNAME),
            ]
        );

        let (win_dedup, _) = candidate_codex_homes_for_os(
            HostOs::Windows,
            env_from(&[
                ("USERPROFILE", r"C:\Users\Alice"),
                ("APPDATA", r"C:\Users\Alice\SharedData"),
                ("LOCALAPPDATA", r"c:\users\alice\shareddata"),
            ]),
        );
        assert_eq!(
            win_dedup,
            vec![
                PathBuf::from(r"C:\Users\Alice").join(".codex"),
                PathBuf::from(r"C:\Users\Alice\SharedData")
                    .join(APP_IDENTIFIER)
                    .join(FALLBACK_HOME_DIRNAME),
            ]
        );

        let (empty, is_explicit) = candidate_codex_homes_with(env_from(&[]));
        assert!(!is_explicit);
        assert!(empty.is_empty());
    }

    #[test]
    fn falls_back_to_writable_candidate_when_primary_is_blocked() {
        let root = std::env::temp_dir().join(format!(
            "codex-provider-fallback-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();

        // A regular file at `primary` blocks create_dir_all/file creation cross-platform.
        let primary = root.join("primary-blocked");
        std::fs::write(&primary, "blocked").unwrap();
        let fallback1 = root.join("fallback-1");
        let fallback2 = root.join("fallback-2");
        let candidates = vec![primary.clone(), fallback1.clone(), fallback2.clone()];

        assert_eq!(select_active_read_path_in(&candidates, false), None);
        assert_eq!(
            resolve_engine_codex_home_in(&candidates, false),
            Some(fallback1.clone())
        );

        let written = save_login_in(
            &candidates,
            false,
            "https://router.example/v1",
            "sk-fallback-secret",
            "auto",
            Some(128_000),
        )
        .unwrap();
        assert_eq!(written, fallback1.join(PROVIDER_FILENAME));

        let (active_path, active_file) = select_active_read_path_in(&candidates, false).unwrap();
        assert_eq!(active_path, fallback1.join(PROVIDER_FILENAME));
        assert_eq!(active_file.api_key.as_deref(), Some("sk-fallback-secret"));
        assert_eq!(active_file.model.as_deref(), Some("auto"));
        assert_eq!(active_file.context_length, Some(128_000));

        save_selected_model_in(&candidates, false, "gpt-5", Some(200_000), false).unwrap();
        let (updated_path, updated_file) = select_active_read_path_in(&candidates, false).unwrap();
        assert_eq!(updated_path, fallback1.join(PROVIDER_FILENAME));
        assert_eq!(updated_file.model.as_deref(), Some("gpt-5"));
        assert_eq!(updated_file.context_length, Some(200_000));
        assert_eq!(updated_file.api_key.as_deref(), Some("sk-fallback-secret"));

        assert_eq!(
            resolve_engine_codex_home_in(&candidates, false),
            Some(fallback1.clone())
        );

        clear_login_in(&candidates, false).unwrap();
        let (cleared_path, cleared_file) = select_active_read_path_in(&candidates, false).unwrap();
        assert_eq!(cleared_path, fallback1.join(PROVIDER_FILENAME));
        assert_eq!(cleared_file.api_key, None);
        assert_eq!(cleared_file.model, None);
        assert_eq!(cleared_file.context_length, None);
        assert_eq!(
            cleared_file.base_url.as_deref(),
            Some("https://router.example/v1")
        );

        // When primary becomes writable again, login writes to primary and cleans stale fallback.
        let primary_writable = root.join("primary-writable");
        let writable_candidates = vec![primary_writable.clone(), fallback1.clone(), fallback2];
        let rewritten = save_login_in(
            &writable_candidates,
            false,
            "https://router.example/v1",
            "sk-primary-restored",
            "auto",
            Some(64_000),
        )
        .unwrap();
        assert_eq!(rewritten, primary_writable.join(PROVIDER_FILENAME));
        assert!(!fallback1.join(PROVIDER_FILENAME).exists());
        assert_eq!(
            resolve_engine_codex_home_in(&writable_candidates, false),
            None
        );

        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn handles_readonly_unix_primary_with_preexisting_key() {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!(
            "codex-provider-unix-ro-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let primary = root.join("primary");
        let fallback1 = root.join("fallback-1");
        let fallback2 = root.join("fallback-2");
        std::fs::create_dir_all(&primary).unwrap();

        let primary_file = primary.join(PROVIDER_FILENAME);
        save_login_at(
            &primary_file,
            "https://router.example/v1",
            "sk-preseeded-key",
            "auto",
            Some(64_000),
        )
        .unwrap();

        let mut ro_perms = std::fs::metadata(&primary).unwrap().permissions();
        ro_perms.set_mode(0o555);
        std::fs::set_permissions(&primary, ro_perms).unwrap();

        // Root ignores 0555 directory permissions; guard so tests never fail spuriously as root.
        if probe_dir_writable(&primary).is_ok() {
            let mut rw_perms = std::fs::metadata(&primary).unwrap().permissions();
            rw_perms.set_mode(0o755);
            let _ = std::fs::set_permissions(&primary, rw_perms);
            let _ = std::fs::remove_dir_all(&root);
            return;
        }

        let candidates = vec![primary.clone(), fallback1.clone(), fallback2.clone()];

        // Step 3: pre-seeded read-only primary is readable when no fallback file exists yet.
        let (initial_path, initial_file) = select_active_read_path_in(&candidates, false).unwrap();
        assert_eq!(initial_path, primary_file);
        assert_eq!(initial_file.api_key.as_deref(), Some("sk-preseeded-key"));

        // Model persistence spills over into fallback1 when primary is read-only.
        save_selected_model_in(&candidates, false, "claude-sonnet-4", Some(200_000), false)
            .unwrap();
        let (spilled_path, spilled_file) = select_active_read_path_in(&candidates, false).unwrap();
        assert_eq!(spilled_path, fallback1.join(PROVIDER_FILENAME));
        assert_eq!(spilled_file.model.as_deref(), Some("claude-sonnet-4"));
        assert_eq!(spilled_file.context_length, Some(200_000));
        assert_eq!(spilled_file.api_key.as_deref(), Some("sk-preseeded-key"));

        // Removing fallback1 and clearing login writes a logged-out marker to fallback1 so
        // the read-only primary key is no longer active.
        std::fs::remove_file(fallback1.join(PROVIDER_FILENAME)).unwrap();
        clear_login_in(&candidates, false).unwrap();
        let (logged_out_path, logged_out_file) =
            select_active_read_path_in(&candidates, false).unwrap();
        assert_eq!(logged_out_path, fallback1.join(PROVIDER_FILENAME));
        assert_eq!(logged_out_file.api_key, None);
        assert_eq!(logged_out_file.model, None);
        assert_eq!(logged_out_file.context_length, None);
        assert_eq!(
            logged_out_file.base_url.as_deref(),
            Some("https://router.example/v1")
        );
        assert_eq!(
            resolve_engine_codex_home_in(&candidates, false),
            Some(fallback1.clone())
        );

        // Fresh login when primary is read-only writes to fallback1 and resolves engine home there.
        std::fs::remove_file(fallback1.join(PROVIDER_FILENAME)).unwrap();
        let saved_path = save_login_in(
            &candidates,
            false,
            "https://router.example/v1",
            "sk-new-fallback",
            "gpt-5",
            Some(128_000),
        )
        .unwrap();
        assert_eq!(saved_path, fallback1.join(PROVIDER_FILENAME));
        let (read_path, read_file) = select_active_read_path_in(&candidates, false).unwrap();
        assert_eq!(read_path, fallback1.join(PROVIDER_FILENAME));
        assert_eq!(read_file.api_key.as_deref(), Some("sk-new-fallback"));
        assert_eq!(
            resolve_engine_codex_home_in(&candidates, false),
            Some(fallback1.clone())
        );

        // If every candidate is unwritable while primary still holds an active key, clear_login_in
        // fails honestly instead of falsely reporting logout.
        std::fs::remove_file(fallback1.join(PROVIDER_FILENAME)).unwrap();
        let mut ro_fb1 = std::fs::metadata(&fallback1).unwrap().permissions();
        ro_fb1.set_mode(0o555);
        std::fs::set_permissions(&fallback1, ro_fb1).unwrap();
        std::fs::write(&fallback2, "blocked").unwrap();
        assert!(clear_login_in(&candidates, false).is_err());

        for dir in [&primary, &fallback1] {
            if let Ok(meta) = std::fs::metadata(dir) {
                let mut perms = meta.permissions();
                perms.set_mode(0o755);
                let _ = std::fs::set_permissions(dir, perms);
            }
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn explicit_codex_home_never_silently_falls_back() {
        let root = std::env::temp_dir().join(format!(
            "codex-provider-explicit-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();

        let blocked_explicit = root.join("explicit-blocked");
        std::fs::write(&blocked_explicit, "not a directory").unwrap();
        let fallback = root.join("fallback-writable");
        let candidates = vec![blocked_explicit, fallback.clone()];

        assert!(save_login_in(
            &candidates,
            true,
            "https://router.example/v1",
            "sk-explicit",
            "auto",
            Some(128_000),
        )
        .is_err());
        assert!(!fallback.join(PROVIDER_FILENAME).exists());
        assert_eq!(resolve_engine_codex_home_in(&candidates, true), None);

        // Even if a fallback directory holds a provider file, explicit CODEX_HOME ignores it.
        save_login_at(
            &fallback.join(PROVIDER_FILENAME),
            "https://router.example/v1",
            "sk-fallback-only",
            "auto",
            None,
        )
        .unwrap();
        assert_eq!(select_active_read_path_in(&candidates, true), None);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let explicit_ro = root.join("explicit-ro");
            std::fs::create_dir_all(&explicit_ro).unwrap();
            save_login_at(
                &explicit_ro.join(PROVIDER_FILENAME),
                "https://router.example/v1",
                "sk-explicit-ro",
                "auto",
                Some(64_000),
            )
            .unwrap();
            let mut ro_perms = std::fs::metadata(&explicit_ro).unwrap().permissions();
            ro_perms.set_mode(0o555);
            std::fs::set_permissions(&explicit_ro, ro_perms).unwrap();

            if probe_dir_writable(&explicit_ro).is_err() {
                let ro_candidates = vec![explicit_ro.clone(), fallback.clone()];
                assert!(save_selected_model_in(
                    &ro_candidates,
                    true,
                    "gpt-5",
                    Some(200_000),
                    false
                )
                .is_err());
                assert!(clear_login_in(&ro_candidates, true).is_err());
                assert_eq!(
                    read_file_at(&fallback.join(PROVIDER_FILENAME))
                        .unwrap()
                        .api_key
                        .as_deref(),
                    Some("sk-fallback-only")
                );
            }

            let mut rw_perms = std::fs::metadata(&explicit_ro).unwrap().permissions();
            rw_perms.set_mode(0o755);
            let _ = std::fs::set_permissions(&explicit_ro, rw_perms);
        }

        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn write_private_replaces_readonly_target_and_leaves_no_unique_temp_files() {
        let dir = std::env::temp_dir().join(format!(
            "codex-provider-readonly-target-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let target = dir.join(PROVIDER_FILENAME);
        std::fs::write(&target, "{}").unwrap();
        let mut target_perms = std::fs::metadata(&target).unwrap().permissions();
        target_perms.set_readonly(true);
        std::fs::set_permissions(&target, target_perms).unwrap();

        let stale_tmp = dir.join("desktop-provider.json.tmp");
        std::fs::write(&stale_tmp, "stale").unwrap();
        let mut stale_perms = std::fs::metadata(&stale_tmp).unwrap().permissions();
        stale_perms.set_readonly(true);
        std::fs::set_permissions(&stale_tmp, stale_perms).unwrap();

        let file = ProviderFile {
            provider: Some("router".to_string()),
            name: Some("Mesosfer Router".to_string()),
            base_url: Some("https://router.example/v1".to_string()),
            model: Some("gpt-5".to_string()),
            context_length: Some(200_000),
            auto_compact_percent: None,
            env_key: None,
            api_key: Some("sk-replaced".to_string()),
        };
        write_private(&target, &file).unwrap();

        let parsed = read_file_at(&target).unwrap();
        assert_eq!(parsed.api_key.as_deref(), Some("sk-replaced"));
        assert_eq!(parsed.model.as_deref(), Some("gpt-5"));
        assert_eq!(parsed.context_length, Some(200_000));
        assert_eq!(std::fs::read_to_string(&stale_tmp).unwrap(), "stale");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&target).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        for entry in std::fs::read_dir(&dir).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            assert!(
                !(name.starts_with(".desktop-provider.") && name.ends_with(".tmp")),
                "unexpected leftover temp file: {name}"
            );
        }

        #[cfg(windows)]
        #[allow(clippy::permissions_set_readonly_false)]
        {
            let mut rw = std::fs::metadata(&stale_tmp).unwrap().permissions();
            rw.set_readonly(false);
            let _ = std::fs::set_permissions(&stale_tmp, rw);
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn apply_extended_does_not_lock_context_window_without_env_override() {
        assert_eq!(MAX_SKILLS_CONTEXT_TOKENS, 2_500);
        let mut cmd = Command::new("codex");
        let cfg = sample();
        let catalog = Path::new("/tmp/desktop-router-catalog.json");
        cfg.apply_extended(&mut cmd, Some(catalog));
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .filter_map(|arg| arg.to_str().map(str::to_string))
            .collect();
        assert!(!args.iter().any(|a| a.starts_with("model_context_window=")));
        assert!(!args
            .iter()
            .any(|a| a.starts_with("model_auto_compact_token_limit=")));
        assert!(args
            .iter()
            .any(|a| a == &format!("skills.max_context_tokens={MAX_SKILLS_CONTEXT_TOKENS}")));
        assert!(args.iter().any(|a| a == "skills.max_context_tokens=2500"));
        assert!(args.iter().any(|a| a == "web_search=\"disabled\""));
        assert!(args
            .iter()
            .any(|a| a == "sandbox_workspace_write.network_access=true"));
        assert!(args
            .iter()
            .any(|a| a.starts_with("model_catalog_json=")));
    }

    #[test]
    fn catalog_entry_infers_1m_context_and_injects_runtime_model_identity() {
        let luna = build_catalog_model_entry(
            "gpt-6-luna[1m]",
            Some("openai"),
            None,
            0,
            DEFAULT_AUTO_COMPACT_PERCENT,
        );
        assert_eq!(luna["context_window"].as_u64(), Some(1_000_000));
        assert_eq!(luna["max_context_window"].as_u64(), Some(1_000_000));
        assert_eq!(luna["auto_compact_token_limit"].as_u64(), Some(850_000));
        assert_eq!(
            luna["truncation_policy"],
            json!({ "mode": "tokens", "limit": 6_000 })
        );
        let luna_base = luna["base_instructions"].as_str().unwrap();
        let luna_tmpl = luna["model_messages"]["instructions_template"]
            .as_str()
            .unwrap();
        assert!(luna_base.contains("`gpt-6-luna[1m]`"));
        assert!(luna_tmpl.contains("`gpt-6-luna[1m]`"));
        assert!(luna_base.contains("codex-web-search"));
        assert!(luna_base.contains("codex-web-fetch"));
        assert!(luna_base.contains(ROUTER_WORKSPACE_AND_CONTEXT_INSTRUCTIONS));
        assert!(luna_tmpl.contains(ROUTER_WORKSPACE_AND_CONTEXT_INSTRUCTIONS));
        let ws_idx = luna_base
            .find(ROUTER_WORKSPACE_AND_CONTEXT_INSTRUCTIONS)
            .expect("workspace instructions present");
        let id_idx = luna_base
            .find("# Runtime Model Identity")
            .expect("runtime identity present");
        assert!(
            ws_idx < id_idx,
            "workspace instructions must appear before Runtime Model Identity"
        );
        assert_eq!(luna["multi_agent_version"], Value::Null);

        let auto = build_catalog_model_entry(
            "auto",
            Some("combo"),
            None,
            1,
            DEFAULT_AUTO_COMPACT_PERCENT,
        );
        assert_eq!(auto["context_window"].as_u64(), Some(200_000));
        assert_eq!(auto["auto_compact_token_limit"].as_u64(), Some(170_000));
        assert_eq!(
            auto["truncation_policy"],
            json!({ "mode": "tokens", "limit": 6_000 })
        );
        assert_eq!(auto["multi_agent_version"], Value::Null);
        let auto_base = auto["base_instructions"].as_str().unwrap();
        let auto_tmpl = auto["model_messages"]["instructions_template"]
            .as_str()
            .unwrap();
        assert!(auto_base.contains("codex-web-search"));
        assert!(auto_base.contains("codex-web-fetch"));
        assert!(auto_base.contains("spawn_agent"));
        assert!(auto_base.contains("fork_turns"));
        assert!(auto_base.contains(ROUTER_WORKSPACE_AND_CONTEXT_INSTRUCTIONS));
        assert!(!auto_base.contains("# Runtime Model Identity"));
        assert!(auto_tmpl.contains("codex-web-search"));
        assert!(auto_tmpl.contains("codex-web-fetch"));
        assert!(auto_tmpl.contains("spawn_agent"));
        assert!(auto_tmpl.contains(ROUTER_WORKSPACE_AND_CONTEXT_INSTRUCTIONS));
        assert!(!auto_tmpl.contains("# Runtime Model Identity"));

        // Stale catalog entry from an older version upgrades in-place cleanly.
        let mut stale = json!({
            "slug": "gpt-6-luna[1m]",
            "context_window": 200_000,
            "max_context_window": 200_000,
            "auto_compact_token_limit": null,
            "truncation_policy": { "mode": "tokens", "limit": 10_000 },
            "base_instructions": ROUTER_MODEL_BASE_INSTRUCTIONS,
            "model_messages": { "instructions_template": ROUTER_MODEL_BASE_INSTRUCTIONS }
        });
        assert!(refresh_catalog_entry_metadata(
            &mut stale,
            "gpt-6-luna[1m]",
            None,
            DEFAULT_AUTO_COMPACT_PERCENT
        ));
        assert_eq!(stale["context_window"].as_u64(), Some(1_000_000));
        assert_eq!(stale["auto_compact_token_limit"].as_u64(), Some(850_000));
        assert_eq!(
            stale["truncation_policy"],
            json!({ "mode": "tokens", "limit": 6_000 })
        );
        assert!(stale["multi_agent_version"].is_null());
        assert!(stale["base_instructions"]
            .as_str()
            .unwrap()
            .contains("`gpt-6-luna[1m]`"));
        assert!(stale["base_instructions"]
            .as_str()
            .unwrap()
            .contains("codex-web-search"));
        assert!(stale["base_instructions"]
            .as_str()
            .unwrap()
            .contains(ROUTER_WORKSPACE_AND_CONTEXT_INSTRUCTIONS));
        assert!(!refresh_catalog_entry_metadata(
            &mut stale,
            "gpt-6-luna[1m]",
            None,
            DEFAULT_AUTO_COMPACT_PERCENT
        ));

        // Previously stamped `"multi_agent_version": "v2"` migrates back to `null`.
        stale
            .as_object_mut()
            .unwrap()
            .insert("multi_agent_version".to_string(), json!("v2"));
        assert!(refresh_catalog_entry_metadata(
            &mut stale,
            "gpt-6-luna[1m]",
            None,
            DEFAULT_AUTO_COMPACT_PERCENT
        ));
        assert_eq!(stale.get("multi_agent_version"), Some(&Value::Null));
        assert!(!refresh_catalog_entry_metadata(
            &mut stale,
            "gpt-6-luna[1m]",
            None,
            DEFAULT_AUTO_COMPACT_PERCENT
        ));

        // Changing percent updates per-model auto_compact_token_limit in-place.
        assert!(refresh_catalog_entry_metadata(
            &mut stale,
            "gpt-6-luna[1m]",
            None,
            75
        ));
        assert_eq!(stale["auto_compact_token_limit"].as_u64(), Some(750_000));
        assert!(!refresh_catalog_entry_metadata(
            &mut stale,
            "gpt-6-luna[1m]",
            None,
            75
        ));
    }

    #[test]
    fn router_catalog_contains_model_matches_trimmed_non_empty_slugs() {
        assert!(!router_catalog_contains_model(""));
        assert!(!router_catalog_contains_model("   \t\n "));

        let dir = std::env::temp_dir().join(format!(
            "codex-provider-catalog-contains-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let catalog_path = router_catalog_path_in(std::slice::from_ref(&dir), true).unwrap();
        assert_eq!(catalog_path, dir.join(ROUTER_CATALOG_FILENAME));

        assert!(!router_catalog_contains_model_at(&catalog_path, "auto"));

        std::fs::write(&catalog_path, "{not-json").unwrap();
        assert!(!router_catalog_contains_model_at(&catalog_path, "auto"));

        std::fs::write(&catalog_path, r#"{"models":"invalid"}"#).unwrap();
        assert!(!router_catalog_contains_model_at(&catalog_path, "auto"));

        let payload = json!({
            "models": [
                "not-an-object",
                { "slug": "auto" },
                { "slug": "gpt-6-luna[1m]" },
                { "slug": "" }
            ]
        });
        std::fs::write(&catalog_path, serde_json::to_string_pretty(&payload).unwrap()).unwrap();

        assert!(router_catalog_contains_model_at(&catalog_path, "auto"));
        assert!(router_catalog_contains_model_at(&catalog_path, "  gpt-6-luna[1m]  "));
        assert!(!router_catalog_contains_model_at(&catalog_path, ""));
        assert!(!router_catalog_contains_model_at(&catalog_path, "   "));
        assert!(!router_catalog_contains_model_at(&catalog_path, "unknown-model"));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn save_auto_compact_percent_updates_existing_provider_and_catalog() {
        let dir = std::env::temp_dir().join(format!(
            "codex-provider-auto-compact-pct-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let candidates = vec![dir.clone()];

        // No provider or catalog yet: succeeds as a no-op without creating a stub file.
        save_auto_compact_percent_in(&candidates, true, 75).unwrap();
        assert!(!dir.join(PROVIDER_FILENAME).exists());
        assert!(!dir.join(ROUTER_CATALOG_FILENAME).exists());

        // Seed provider file and multi-model catalog.
        let provider_path = dir.join(PROVIDER_FILENAME);
        save_login_at(
            &provider_path,
            "https://router.example/v1",
            "sk-secret-pct",
            "gpt-6-luna[1m]",
            Some(1_000_000),
        )
        .unwrap();
        let catalog_path = dir.join(ROUTER_CATALOG_FILENAME);
        write_catalog_entries(
            &catalog_path,
            &[
                build_catalog_model_entry(
                    "auto",
                    Some("combo"),
                    Some(200_000),
                    0,
                    DEFAULT_AUTO_COMPACT_PERCENT,
                ),
                build_catalog_model_entry(
                    "gpt-6-luna[1m]",
                    Some("openai"),
                    Some(1_000_000),
                    1,
                    DEFAULT_AUTO_COMPACT_PERCENT,
                ),
            ],
        )
        .unwrap();

        save_auto_compact_percent_in(&candidates, true, 75).unwrap();

        let updated_file = read_file_at(&provider_path).unwrap();
        assert_eq!(updated_file.auto_compact_percent, Some(75));
        let updated_entries = read_existing_catalog_entries(&catalog_path);
        assert_eq!(updated_entries.len(), 2);
        assert_eq!(updated_entries[0]["auto_compact_token_limit"].as_u64(), Some(150_000));
        assert_eq!(updated_entries[1]["auto_compact_token_limit"].as_u64(), Some(750_000));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn overrides_with_base_url_redirects_wire_endpoint_while_keeping_upstream_env() {
        let cfg = sample();
        let loopback = "http://127.0.0.1:54321/v1";

        let wire_overrides = cfg.overrides_with_base_url(Some(loopback));
        assert!(wire_overrides.contains(&format!(
            "model_providers.router.base_url=\"{loopback}\""
        )));
        assert!(!wire_overrides.contains(
            &"model_providers.router.base_url=\"https://router.example/v1\"".to_string()
        ));

        let trimmed_overrides = cfg.overrides_with_base_url(Some("  http://127.0.0.1:54321/v1  "));
        assert!(trimmed_overrides.contains(&format!(
            "model_providers.router.base_url=\"{loopback}\""
        )));

        assert_eq!(cfg.overrides_with_base_url(None), cfg.overrides());
        assert_eq!(cfg.overrides_with_base_url(Some("   ")), cfg.overrides());

        let mut cmd = Command::new("codex");
        cfg.apply_with_base_url(&mut cmd, Some(loopback));
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .filter_map(|arg| arg.to_str().map(str::to_string))
            .collect();
        let envs: std::collections::HashMap<_, _> = cmd
            .as_std()
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_str()?.to_string(), v?.to_str()?.to_string())))
            .collect();
        assert!(args.contains(&format!("model_providers.router.base_url=\"{loopback}\"")));
        assert_eq!(
            envs.get("CODEX_PROVIDER_BASE_URL").map(String::as_str),
            Some("https://router.example/v1")
        );

        let mut ext_cmd = Command::new("codex");
        let catalog = Path::new("/tmp/desktop-router-catalog.json");
        cfg.apply_extended_with_base_url(&mut ext_cmd, Some(catalog), Some(loopback));
        let ext_args: Vec<String> = ext_cmd
            .as_std()
            .get_args()
            .filter_map(|arg| arg.to_str().map(str::to_string))
            .collect();
        let ext_envs: std::collections::HashMap<_, _> = ext_cmd
            .as_std()
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_str()?.to_string(), v?.to_str()?.to_string())))
            .collect();
        assert!(ext_args.contains(&format!("model_providers.router.base_url=\"{loopback}\"")));
        assert!(ext_args.iter().any(|a| a.starts_with("model_catalog_json=")));
        assert_eq!(
            ext_envs.get("CODEX_PROVIDER_BASE_URL").map(String::as_str),
            Some("https://router.example/v1")
        );
    }

    #[test]
    fn desktop_permission_profile_overrides_emit_valid_toml_inline_table() {
        let overrides = desktop_permission_profile_overrides_with_dirs(&[
            PathBuf::from("/home/alice/.codex/tmp"),
            PathBuf::from("/home/alice/.cache"),
            PathBuf::from("/Users/alice/Library/Caches"),
            PathBuf::from("/home/alice/.cache"),
            PathBuf::from("/tmp/with space"),
            PathBuf::from("/bad/glob*path"),
            PathBuf::from(r"C:\Users\Alice\AppData\Local\Temp"),
        ]);

        assert!(overrides.contains(&format!(
            "default_permissions={}",
            toml_string(DESKTOP_WORKSPACE_PERMISSION_PROFILE)
        )));
        assert!(overrides.contains(&format!(
            "permissions.{DESKTOP_WORKSPACE_PERMISSION_PROFILE}.description={}",
            toml_string(DESKTOP_WORKSPACE_PERMISSION_DESCRIPTION)
        )));
        assert!(overrides.contains(&format!(
            "permissions.{DESKTOP_WORKSPACE_PERMISSION_PROFILE}.extends=\":workspace\""
        )));
        assert!(overrides.contains(&format!(
            "permissions.{DESKTOP_WORKSPACE_PERMISSION_PROFILE}.network.enabled=true"
        )));

        let fs_override = overrides
            .iter()
            .find(|item| {
                item.starts_with(&format!(
                    "permissions.{DESKTOP_WORKSPACE_PERMISSION_PROFILE}.filesystem="
                ))
            })
            .expect("filesystem override must be emitted");
        assert!(fs_override.contains("\"/home/alice/.codex/tmp\" = \"write\""));
        assert!(fs_override.contains("\"/home/alice/.cache\" = \"write\""));
        assert!(fs_override.contains("\"/Users/alice/Library/Caches\" = \"write\""));
        assert!(fs_override.contains("\"/tmp/with space\" = \"write\""));
        assert!(fs_override.contains("\"C:\\\\Users\\\\Alice\\\\AppData\\\\Local\\\\Temp\" = \"write\""));
        assert!(!fs_override.contains("glob*path"));
        assert_eq!(fs_override.matches("\"/home/alice/.cache\"").count(), 1);
    }

    #[test]
    fn router_catalog_needs_bootstrap_only_when_empty_or_missing() {
        let dir = std::env::temp_dir().join(format!(
            "codex-provider-bootstrap-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let catalog_path = dir.join(ROUTER_CATALOG_FILENAME);

        // Missing catalog -> true.
        assert!(router_catalog_needs_bootstrap_at(&catalog_path));

        // Empty or invalid catalog -> true.
        std::fs::write(&catalog_path, r#"{"models":[]}"#).unwrap();
        assert!(router_catalog_needs_bootstrap_at(&catalog_path));
        std::fs::write(&catalog_path, "{broken").unwrap();
        assert!(router_catalog_needs_bootstrap_at(&catalog_path));

        // 1-model router catalog -> false (no unnecessary re-fetch on every boot).
        write_catalog_entries(
            &catalog_path,
            &[build_catalog_model_entry(
                "auto",
                Some("combo"),
                Some(200_000),
                0,
                DEFAULT_AUTO_COMPACT_PERCENT,
            )],
        )
        .unwrap();
        assert!(!router_catalog_needs_bootstrap_at(&catalog_path));

        // 2-model catalog -> false.
        write_catalog_entries(
            &catalog_path,
            &[
                build_catalog_model_entry("auto", None, None, 0, DEFAULT_AUTO_COMPACT_PERCENT),
                build_catalog_model_entry("gpt-5", None, None, 1, DEFAULT_AUTO_COMPACT_PERCENT),
            ],
        )
        .unwrap();
        assert!(!router_catalog_needs_bootstrap_at(&catalog_path));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn clear_login_in_removes_leftover_keys_across_all_writable_candidates() {
        let dir = std::env::temp_dir().join(format!(
            "codex-provider-clear-all-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let primary = dir.join("primary");
        let fb1 = dir.join("fb1");
        let fb2 = dir.join("fb2");
        std::fs::create_dir_all(&primary).unwrap();
        std::fs::create_dir_all(&fb1).unwrap();
        std::fs::create_dir_all(&fb2).unwrap();

        for (idx, cand) in [&primary, &fb1, &fb2].iter().enumerate() {
            save_login_at(
                &cand.join(PROVIDER_FILENAME),
                "https://router.example/v1",
                &format!("sk-leftover-{idx}"),
                "auto",
                Some(200_000),
            )
            .unwrap();
        }

        clear_login_in(&[primary.clone(), fb1.clone(), fb2.clone()], false).unwrap();

        for cand in [&primary, &fb1, &fb2] {
            let p = cand.join(PROVIDER_FILENAME);
            let raw = std::fs::read_to_string(&p).unwrap();
            assert!(!raw.contains("sk-leftover"), "leftover key in {p:?}: {raw}");
            let parsed = read_file_at(&p).unwrap();
            assert_eq!(parsed.api_key, None);
        }

        assert!(is_clean_windows_username("Alice"));
        assert!(is_clean_windows_username("Alice Smith"));
        assert!(!is_clean_windows_username(""));
        assert!(!is_clean_windows_username("Alice:Admin"));
        assert!(!is_clean_windows_username("Alice/Admin"));
        assert!(!is_clean_windows_username("Alice\nAdmin"));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn windows_acl_helpers_reject_icacls_metacharacters_and_format_domain_grants() {
        assert!(is_clean_windows_username("Alice"));
        assert!(is_clean_windows_username("Alice Smith"));
        assert!(is_clean_windows_username("alice.doe_1-2"));

        for bad in [
            "",
            "Alice:Admin",
            "Alice/Admin",
            r"CORP\Alice",
            "Alice*Admin",
            "Alice?Admin",
            "Alice\"Admin",
            "Alice<Admin",
            "Alice>Admin",
            "Alice|Admin",
            "Alice(F)",
            "Alice)Admin",
            "Alice,Admin",
            "Alice;Admin",
            "Alice=Admin",
            "Alice\nAdmin",
            "Alice\0Admin",
        ] {
            assert!(
                !is_clean_windows_username(bad),
                "expected rejection for {bad:?}"
            );
            assert_eq!(
                format_windows_icacls_grant(bad, None),
                None,
                "expected grant rejection for username {bad:?}"
            );
            assert_eq!(
                format_windows_icacls_grant("Alice", Some(bad)),
                None,
                "expected grant rejection for domain {bad:?}"
            );
        }

        assert_eq!(
            format_windows_icacls_grant("Alice", None).as_deref(),
            Some("Alice:(F)")
        );
        assert_eq!(
            format_windows_icacls_grant("  Alice Smith  ", None).as_deref(),
            Some("Alice Smith:(F)")
        );
        assert_eq!(
            format_windows_icacls_grant("   ", None),
            None
        );
        assert_eq!(
            format_windows_icacls_grant("Alice", Some("CORP")).as_deref(),
            Some(r"CORP\Alice:(F)")
        );
        assert_eq!(
            format_windows_icacls_grant("Alice", Some("   ")),
            None
        );

        let icacls_path = resolve_windows_icacls_path();
        assert!(icacls_path.ends_with(Path::new("System32").join("icacls.exe")));
    }

    #[test]
    fn collect_desktop_writable_cache_dirs_includes_runtime_dirs_and_excludes_bin() {
        let dir = std::env::temp_dir().join(format!(
            "codex-provider-runtime-cache-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let dirs = collect_desktop_writable_cache_dirs(Some(&dir));
        let runtime_root = dir.join("runtime");
        for sub in ["uv-cache", "uv-tools", "python", "venv"] {
            let expected = runtime_root.join(sub);
            assert!(expected.is_dir(), "expected {} to be created", expected.display());
            assert!(
                dirs.contains(&expected),
                "expected {} in writable cache dirs: {dirs:?}",
                expected.display()
            );
        }
        assert!(dirs.contains(&dir.join("tmp")));

        let bin_dir = runtime_root.join("bin");
        assert!(!bin_dir.exists(), "runtime/bin must not be created as writable");
        assert!(!dirs.contains(&bin_dir), "runtime/bin must stay read-only");

        let overrides = desktop_permission_profile_overrides(Some(&dir));
        let fs_override = overrides
            .iter()
            .find(|item| item.contains(".filesystem="))
            .expect("filesystem override emitted");
        assert!(fs_override.contains("uv-cache"));
        assert!(fs_override.contains("uv-tools"));
        assert!(fs_override.contains("python"));
        assert!(fs_override.contains("venv"));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn router_instructions_include_python_runtime_guidance() {
        let auto_instructions = build_router_model_instructions("auto");
        assert!(auto_instructions.contains(ROUTER_PYTHON_RUNTIME_INSTRUCTIONS));
        for token in [
            "$CODEX_PYTHON_BIN",
            "$CODEX_UV_BIN",
            "reportlab",
            "pypdf",
            "python-docx",
            "openpyxl",
            "python-pptx",
            "pillow",
            "matplotlib",
            "matplotlib/mpl-data/fonts/ttf/DejaVuSans.ttf",
        ] {
            assert!(
                auto_instructions.contains(token),
                "expected {token} in auto router instructions"
            );
        }
        assert!(!auto_instructions.contains("# Runtime Model Identity"));

        let explicit_instructions = build_router_model_instructions("gpt-5");
        assert!(explicit_instructions.contains(ROUTER_PYTHON_RUNTIME_INSTRUCTIONS));
        let py_idx = explicit_instructions
            .find(ROUTER_PYTHON_RUNTIME_INSTRUCTIONS)
            .expect("python instructions present");
        let id_idx = explicit_instructions
            .find("# Runtime Model Identity")
            .expect("runtime identity present");
        assert!(py_idx < id_idx);

        let entry = build_catalog_model_entry(
            "gpt-5",
            Some("openai"),
            None,
            0,
            DEFAULT_AUTO_COMPACT_PERCENT,
        );
        assert!(entry["base_instructions"]
            .as_str()
            .unwrap()
            .contains(ROUTER_PYTHON_RUNTIME_INSTRUCTIONS));
        assert!(entry["model_messages"]["instructions_template"]
            .as_str()
            .unwrap()
            .contains(ROUTER_PYTHON_RUNTIME_INSTRUCTIONS));
    }

    #[test]
    fn load_from_falls_back_to_default_base_url_for_env_credentials() {
        let with_api_key = ProviderConfig::load_from(
            ProviderFile::default(),
            ProviderEnv {
                api_key: Some("  sk-env-only  ".to_string()),
                ..ProviderEnv::default()
            },
        )
        .expect("env api_key should fall back to DEFAULT_BASE_URL");
        assert_eq!(with_api_key.base_url, DEFAULT_BASE_URL);
        assert_eq!(with_api_key.api_key.as_deref(), Some("sk-env-only"));
        assert_eq!(with_api_key.env_key, None);

        let with_env_key_name = ProviderConfig::load_from(
            ProviderFile::default(),
            ProviderEnv {
                api_key_env: Some("MY_ROUTER_API_KEY".to_string()),
                ..ProviderEnv::default()
            },
        )
        .expect("env api_key_env should fall back to DEFAULT_BASE_URL");
        assert_eq!(with_env_key_name.base_url, DEFAULT_BASE_URL);
        assert_eq!(with_env_key_name.env_key.as_deref(), Some("MY_ROUTER_API_KEY"));
        assert_eq!(with_env_key_name.api_key, None);

        assert_eq!(
            ProviderConfig::load_from(ProviderFile::default(), ProviderEnv::default()),
            None
        );
        assert_eq!(
            ProviderConfig::load_from(
                ProviderFile::default(),
                ProviderEnv {
                    api_key: Some("   ".to_string()),
                    api_key_env: Some("\t".to_string()),
                    ..ProviderEnv::default()
                },
            ),
            None
        );
        assert_eq!(
            ProviderConfig::load_from(
                ProviderFile::default(),
                ProviderEnv {
                    api_key: Some("sk-\0bad".to_string()),
                    api_key_env: Some("BAD=KEY".to_string()),
                    ..ProviderEnv::default()
                },
            ),
            None
        );
        let invalid_file_url = ProviderFile {
            base_url: Some("http://router.example/v1".to_string()),
            ..ProviderFile::default()
        };
        assert_eq!(
            ProviderConfig::load_from(
                invalid_file_url,
                ProviderEnv {
                    api_key: Some("sk-env-only".to_string()),
                    ..ProviderEnv::default()
                },
            ),
            None
        );
    }

    #[test]
    fn clear_login_at_clears_env_key_and_credentials() {
        let dir = std::env::temp_dir().join(format!(
            "codex-provider-clear-env-key-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(PROVIDER_FILENAME);

        write_private(
            &path,
            &ProviderFile {
                provider: Some("router".to_string()),
                name: Some("Mesosfer Router".to_string()),
                base_url: Some("https://router.example/v1".to_string()),
                model: Some("auto".to_string()),
                context_length: Some(200_000),
                auto_compact_percent: None,
                env_key: Some("CUSTOM_ROUTER_KEY".to_string()),
                api_key: Some("sk-stored".to_string()),
            },
        )
        .unwrap();

        clear_login_at(&path).unwrap();
        let cleared = read_file_at(&path).unwrap();
        assert_eq!(cleared.api_key, None);
        assert_eq!(cleared.env_key, None);
        assert_eq!(cleared.model, None);
        assert_eq!(cleared.context_length, None);
        assert_eq!(cleared.base_url.as_deref(), Some("https://router.example/v1"));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn save_login_with_base_url_validates_inputs_before_saving() {
        let models = vec![RouterModel {
            id: "auto".to_string(),
            owned_by: None,
            context_length: Some(200_000),
        }];
        assert_eq!(
            save_login_with_base_url("   ", Some("https://router.example/v1"), &models)
                .unwrap_err()
                .code,
            "invalid_input"
        );
        assert_eq!(
            save_login_with_base_url("sk-\0bad", Some("https://router.example/v1"), &models)
                .unwrap_err()
                .code,
            "invalid_input"
        );
        assert_eq!(
            save_login_with_base_url("sk-valid", Some("http://router.example/v1"), &models)
                .unwrap_err()
                .code,
            "invalid_input"
        );
        assert_eq!(
            save_login_with_base_url("sk-valid", Some("https://router.example/v1?q=1"), &models)
                .unwrap_err()
                .code,
            "invalid_input"
        );
        assert_eq!(
            save_login_with_base_url("sk-valid", Some("https://user@router.example/v1"), &models)
                .unwrap_err()
                .code,
            "invalid_input"
        );
        assert_eq!(
            save_login_with_base_url("sk-valid", Some("https://router.example/v1"), &[])
                .unwrap_err()
                .code,
            "bad_response"
        );
        assert_eq!(
            validate_login_base_url(Some(" https://router.example/v1/ ")).unwrap(),
            "https://router.example/v1"
        );
        assert_eq!(
            validate_login_base_url(Some("http://router.example/v1"))
                .unwrap_err()
                .code,
            "invalid_input"
        );
    }

    #[cfg(unix)]
    #[test]
    fn restrict_private_path_sets_owner_only_mode() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "codex-provider-restrict-mode-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("secret.bin");
        std::fs::write(&path, b"secret").unwrap();
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o644);
        std::fs::set_permissions(&path, perms).unwrap();

        restrict_private_path(&path);
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
