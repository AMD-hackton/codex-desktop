"""Stand-in for the router/provider Tauri commands (`src-tauri/src/{router,provider}.rs`).

`control-desktop` re-implements the Rust commands in Python so the React app can be
driven in headless Chrome. This module mirrors, line for line in behaviour:

* `provider_status`, `provider_list_models`, `provider_list_web_models`,
  `provider_login`, `provider_logout`, `provider_select_model`,
  `provider_set_auto_compact_percent`
* the base-URL policy (https only; http only for loopback hosts)
* the curl invocation: the key reaches `curl` through a config file on **stdin**
  (`-K -`), never through argv
* persistence in `<CODEX_HOME>/desktop-provider.json` (plaintext key, mode 0600)

It also hosts a tiny fake OpenAI-style router for CI-style recipes. Nothing here
ever prints or logs an API key.
"""

from __future__ import annotations

import sys

sys.dont_write_bytecode = True

import json
import os
import re
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

DEFAULT_BASE_URL = "https://router.mesosfer.cloud/v1"
ROUTER_CATALOG_FILENAME = "desktop-router-catalog.json"
DEFAULT_ROUTER_CONTEXT_WINDOW = 200_000
MAX_SKILLS_CONTEXT_TOKENS = 10_000
_BASE_PROMPT_PATH = (
    Path(__file__).resolve().parents[4] / "codex-rs" / "models-manager" / "prompt.md"
)
ROUTER_MODEL_BASE_INSTRUCTIONS = (
    _BASE_PROMPT_PATH.read_text(encoding="utf-8")
    if _BASE_PROMPT_PATH.is_file()
    else ""
)
ROUTER_WEB_TOOLS_INSTRUCTIONS = (
    "# Router Web Search & Web Fetch\n\n"
    "OpenAI's hosted `web_search` tool is disabled on this router provider. When a task requires live web search, current news or documentation lookup, or reading an `http://` / `https://` URL, check `## Skills` for `codex-web-search` (router `/v1/search`) and `codex-web-fetch` (router `/v1/web/fetch`), read the matching `SKILL.md`, and run its command via the shell tool."
)
ROUTER_SUBAGENT_INSTRUCTIONS = (
    "# Sub-Agents (Multi-Agent Collaboration)\n\n"
    "When `spawn_agent` and `wait_agent` are available in your tools and the user asks to use sub-agents or a task benefits from parallel investigation/execution, spawn focused sub-agents via `spawn_agent` (omit `model` unless the user explicitly asks for a different model so sub-agents inherit the active router model), wait for their results with `wait_agent`, use `send_input` for follow-ups when needed, and call `close_agent` once each sub-agent's work is complete."
)
FAKE_VALID_KEY = "sk-fake-router-valid-0123456789"
FAKE_MODELS = [
    {"id": "auto", "object": "model", "owned_by": "combo", "context_length": 200000},
    {"id": "fake-large", "object": "model", "owned_by": "fake", "context_length": 1000000},
]
FAKE_WEB_MODELS = [
    {"id": "search-combo", "object": "model", "kind": "webSearch", "owned_by": "combo"},
    {"id": "tavily/search", "object": "model", "kind": "webSearch", "owned_by": "tavily"},
    {"id": "fetch-combo", "object": "model", "kind": "webFetch", "owned_by": "combo"},
    {"id": "jina-reader/fetch", "object": "model", "kind": "webFetch", "owned_by": "jina-reader"},
]


def _build_router_model_instructions(slug: str) -> str:
    trimmed = slug.strip()
    if not trimmed or trimmed.lower() in ("auto", "default"):
        return (
            f"{ROUTER_MODEL_BASE_INSTRUCTIONS}\n\n"
            f"{ROUTER_WEB_TOOLS_INSTRUCTIONS}\n\n"
            f"{ROUTER_SUBAGENT_INSTRUCTIONS}"
        )
    return (
        f"{ROUTER_MODEL_BASE_INSTRUCTIONS}\n\n"
        f"{ROUTER_WEB_TOOLS_INSTRUCTIONS}\n\n"
        f"{ROUTER_SUBAGENT_INSTRUCTIONS}\n\n"
        "# Runtime Model Identity\n\n"
        f"You are running as model `{trimmed}` via the configured router provider. "
        f"When asked which model you are, report `{trimmed}` rather than guessing an older pretraining cutoff model name."
    )


def _build_catalog_model_entry(
    slug: str,
    owned_by: str | None,
    context_length: int | None,
    priority: int,
    auto_compact_percent: int,
) -> dict[str, Any]:
    resolved_ctx = _positive_context_window(context_length) or DEFAULT_ROUTER_CONTEXT_WINDOW
    max_ctx = max(resolved_ctx, DEFAULT_ROUTER_CONTEXT_WINDOW)
    pct = _normalize_auto_compact_percent(auto_compact_percent)
    auto_limit = max(1, (resolved_ctx * pct) // 100) if resolved_ctx > 0 else None
    owner = owned_by.strip() if isinstance(owned_by, str) and owned_by.strip() else None
    description = f"Router model ({owner})" if owner else "Router model"
    instructions = _build_router_model_instructions(slug)
    return {
        "slug": slug,
        "display_name": slug,
        "description": description,
        "default_reasoning_level": "medium",
        "supported_reasoning_levels": [
            {"effort": "low", "description": "Fast responses with lighter reasoning"},
            {
                "effort": "medium",
                "description": "Balances speed and reasoning depth for everyday tasks",
            },
            {"effort": "high", "description": "Greater reasoning depth for complex problems"},
        ],
        "shell_type": "shell_command",
        "visibility": "list",
        "supported_in_api": True,
        "priority": min(priority, 2**31 - 1),
        "additional_speed_tiers": [],
        "service_tiers": [],
        "default_service_tier": None,
        "available_access_programs": None,
        "availability_nux": None,
        "upgrade": None,
        "base_instructions": instructions,
        "model_messages": {
            "instructions_template": instructions,
            "approvals": None,
            "collaboration_modes": None,
            "auto_review": None,
            "permissions": None,
            "multi_agent": None,
        },
        "skill_catalog_layout": None,
        "include_skills_usage_instructions": True,
        "include_plugin_usage_instructions": False,
        "include_apps_usage_instructions": True,
        "supports_reasoning_summary_parameter": True,
        "default_reasoning_summary": "auto",
        "support_verbosity": False,
        "default_verbosity": None,
        "apply_patch_tool_type": "freeform",
        "web_search_tool_type": "text",
        "truncation_policy": {"mode": "tokens", "limit": 10_000},
        "supports_image_detail_original": False,
        "context_window": resolved_ctx,
        "max_context_window": max_ctx,
        "auto_compact_token_limit": auto_limit,
        "effective_context_window_percent": 95,
        "experimental_supported_tools": [],
        "input_modalities": ["text", "image"],
        "supports_search_tool": False,
        "deferred_message_user_tools": False,
        "supports_experimental_context": False,
        "use_responses_lite": False,
        "supports_reasoning_effort_updates": False,
        "compress_skill_paths": True,
    }


class BridgeError(Exception):
    """Mirrors Rust's `RouterError { code, message }`; serialised as an object."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message

    def as_json(self) -> dict[str, str]:
        return {"code": self.code, "message": self.message}


def mask_key(key: str) -> str:
    if len(key) < 12:
        return "\u2022" * 8
    return f"{key[:3]}\u2026{key[-4:]}"


def validate_base_url(raw: str) -> str:
    url = raw.strip()
    if not url:
        raise BridgeError("invalid_input", "base URL is empty")
    if any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in url):
        raise BridgeError("invalid_input", "base URL contains whitespace or control characters")
    if "?" in url or "#" in url:
        raise BridgeError("invalid_input", "base URL must not contain a query or fragment")
    lower = url.lower()
    if lower.startswith("https://"):
        secure, rest = True, url[8:]
    elif lower.startswith("http://"):
        secure, rest = False, url[7:]
    else:
        raise BridgeError("invalid_input", "base URL must use https://")
    authority = rest.split("/", 1)[0]
    if not authority or "@" in authority:
        raise BridgeError("invalid_input", "base URL needs a host and must not embed credentials")
    if authority.startswith("["):
        end = authority.find("]")
        host = authority[: end + 1] if end >= 0 else authority
    else:
        host = authority.split(":", 1)[0]
    if not host:
        raise BridgeError("invalid_input", "base URL needs a host")
    if not secure and host.lower() != "localhost" and host not in ("127.0.0.1", "[::1]"):
        raise BridgeError(
            "invalid_input", "base URL must use https:// (http:// is only allowed for localhost)"
        )
    return url.rstrip("/")


def curl_quote(value: str) -> str:
    out = ['"']
    for ch in value:
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ord(ch) < 32 or ord(ch) == 127:
            raise BridgeError("invalid_input", "value contains a control character")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _extract_url_parts(raw_url: str) -> tuple[str | None, str | None, str | None]:
    trimmed = raw_url.strip()
    lower = trimmed.lower()
    if lower.startswith("https://"):
        default_port = "443"
        rest = trimmed[8:]
    elif lower.startswith("http://"):
        default_port = "80"
        rest = trimmed[7:]
    else:
        return None, None, None
    authority = rest.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
    if "@" in authority:
        authority = authority.split("@", 1)[1]
    if not authority:
        return None, None, None
    if authority.startswith("["):
        end = authority.find("]")
        if end >= 0:
            host = authority[: end + 1]
            after = authority[end + 1 :]
            port = after[1:] if after.startswith(":") and len(after) > 1 else None
        else:
            host = authority
            port = None
    elif ":" in authority:
        host, port_part = authority.split(":", 1)
        port = port_part or None
    else:
        host = authority
        port = None
    return authority or None, host or None, port or default_port


def sanitize_curl_error(stderr: str, url: str, base: str, key: str) -> str:
    first_line = next((line.strip() for line in stderr.splitlines() if line.strip()), "")
    if not first_line:
        return "request failed"
    detail = first_line
    trimmed_key = key.strip()
    if trimmed_key:
        detail = detail.replace(trimmed_key, "[REDACTED]")
        if key != trimmed_key:
            detail = detail.replace(key, "[REDACTED]")
    for exact_url in sorted({u for u in (url, base, base.rstrip("/")) if u}, key=len, reverse=True):
        detail = re.sub(
            rf"{re.escape(exact_url)}(?:[/?#][^\s'\"<>()]*)?",
            "the router",
            detail,
            flags=re.IGNORECASE,
        )
    detail = re.sub(r"https?://\S+", "the router", detail, flags=re.IGNORECASE)
    authorities: list[str] = []
    host_ports: list[tuple[str, str | None]] = []
    ports: list[str] = []
    for raw in (base, url):
        authority, host, port = _extract_url_parts(raw)
        if authority and authority not in authorities:
            authorities.append(authority)
        if host:
            if (host, port) not in host_ports:
                host_ports.append((host, port))
            if host.startswith("[") and host.endswith("]") and len(host) > 2:
                bare_host = host[1:-1]
                if (bare_host, port) not in host_ports:
                    host_ports.append((bare_host, port))
        if port and port not in ports:
            ports.append(port)
    for authority in sorted(authorities, key=len, reverse=True):
        detail = re.sub(re.escape(authority), "the router", detail, flags=re.IGNORECASE)
    for host, port in sorted(host_ports, key=lambda item: len(item[0]), reverse=True):
        if port:
            detail = re.sub(
                rf"{re.escape(host)}(?::\d+|\s+port\s+{re.escape(port)}(?!\d))?",
                "the router",
                detail,
                flags=re.IGNORECASE,
            )
        else:
            detail = re.sub(
                rf"{re.escape(host)}(?::\d+)?",
                "the router",
                detail,
                flags=re.IGNORECASE,
            )
    for port in sorted(ports, key=len, reverse=True):
        detail = re.sub(rf"\bport\s+{re.escape(port)}(?!\d)", "the router", detail, flags=re.IGNORECASE)
    return detail


_MAX_I64 = 2**63 - 1
_CONTEXT_LENGTH_KEYS = (
    "context_length",
    "context_window",
    "max_context_length",
    "max_model_len",
    "input_token_limit",
)


DEFAULT_AUTO_COMPACT_PERCENT = 85
MIN_AUTO_COMPACT_PERCENT = 50
MAX_AUTO_COMPACT_PERCENT = 90


def _normalize_auto_compact_percent(raw: Any) -> int:
    if isinstance(raw, int) and not isinstance(raw, bool):
        return max(MIN_AUTO_COMPACT_PERCENT, min(MAX_AUTO_COMPACT_PERCENT, raw))
    return DEFAULT_AUTO_COMPACT_PERCENT


def _positive_context_window(raw: Any) -> int | None:
    if isinstance(raw, int) and not isinstance(raw, bool) and 0 < raw <= _MAX_I64:
        return raw
    return None


def _env_context_window() -> int | None:
    raw = os.environ.get("CODEX_DESKTOP_CONTEXT_WINDOW", "").strip()
    if not raw or "_" in raw or not raw.isascii():
        return None
    try:
        raw_int = int(raw, 10)
    except ValueError:
        return None
    return _positive_context_window(raw_int)


def fetch_models(base_url: str, api_key: str) -> list[dict[str, Any]]:
    """`GET {base}/models` through the system curl, key on stdin only."""
    base = validate_base_url(base_url)
    key = api_key.strip()
    if not key:
        raise BridgeError("invalid_input", "API key is empty")
    url = base + "/models"
    config = (
        f"url = {curl_quote(url)}\n"
        f"header = {curl_quote('Authorization: Bearer ' + key)}\n"
        'header = "Accept: application/json"\n'
    )
    proto = "=https" if base.lower().startswith("https://") else "=http"
    argv = ["curl", "-q", "-sS", "-m", "15", "--proto", proto, "-K", "-", "-w", "\n%{http_code}"]
    try:
        proc = subprocess.run(argv, input=config, capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise BridgeError("network", f"cannot run curl: {type(exc).__name__}") from None
    if proc.returncode != 0:
        raise BridgeError("network", sanitize_curl_error(proc.stderr, url, base, key))
    cut = proc.stdout.rfind("\n")
    try:
        status = int(proc.stdout[cut + 1 :].strip())
    except ValueError:
        raise BridgeError("bad_response", "curl returned no status") from None
    body = proc.stdout[:cut]
    if status in (401, 403):
        raise BridgeError("invalid_key", f"the router rejected the API key (HTTP {status})")
    if not 200 <= status < 300:
        raise BridgeError("bad_response", f"the router answered HTTP {status}")
    try:
        value = json.loads(body)
    except ValueError:
        raise BridgeError("bad_response", "the router did not return JSON") from None
    entries = value if isinstance(value, list) else value.get("data") if isinstance(value, dict) else None
    if not isinstance(entries, list):
        raise BridgeError("bad_response", "the router's model list has no `data` array")
    models = []
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get("id"), str) or not entry["id"].strip():
            continue
        ctx = None
        for key_name in _CONTEXT_LENGTH_KEYS:
            ctx = _positive_context_window(entry.get(key_name))
            if ctx is not None:
                break
        models.append(
            {
                "id": entry["id"].strip(),
                "ownedBy": entry.get("owned_by") if isinstance(entry.get("owned_by"), str) else None,
                "contextLength": ctx,
            }
        )
    if not models:
        raise BridgeError("bad_response", "the router lists no models for this key")
    return models


def fetch_web_models(base_url: str, api_key: str) -> list[dict[str, Any]]:
    """`GET {base}/models/web` through the system curl, key on stdin only."""
    base = validate_base_url(base_url)
    key = api_key.strip()
    if not key:
        raise BridgeError("invalid_input", "API key is empty")
    url = base + "/models/web"
    config = (
        f"url = {curl_quote(url)}\n"
        f"header = {curl_quote('Authorization: Bearer ' + key)}\n"
        'header = "Accept: application/json"\n'
    )
    proto = "=https" if base.lower().startswith("https://") else "=http"
    argv = ["curl", "-q", "-sS", "-m", "15", "--proto", proto, "-K", "-", "-w", "\n%{http_code}"]
    try:
        proc = subprocess.run(argv, input=config, capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise BridgeError("network", f"cannot run curl: {type(exc).__name__}") from None
    if proc.returncode != 0:
        raise BridgeError("network", sanitize_curl_error(proc.stderr, url, base, key))
    cut = proc.stdout.rfind("\n")
    try:
        status = int(proc.stdout[cut + 1 :].strip())
    except ValueError:
        raise BridgeError("bad_response", "curl returned no status") from None
    body = proc.stdout[:cut]
    if status in (401, 403):
        raise BridgeError("invalid_key", f"the router rejected the API key (HTTP {status})")
    if not 200 <= status < 300:
        raise BridgeError("bad_response", f"the router answered HTTP {status}")
    try:
        value = json.loads(body)
    except ValueError:
        raise BridgeError("bad_response", "the router did not return JSON") from None
    entries = value if isinstance(value, list) else value.get("data") if isinstance(value, dict) else None
    if not isinstance(entries, list):
        raise BridgeError("bad_response", "the router's web model list has no `data` array")
    models = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        raw_id = entry.get("id")
        kind = entry.get("kind")
        if not isinstance(raw_id, str) or not raw_id.strip():
            continue
        if not isinstance(kind, str) or kind not in ("webSearch", "webFetch"):
            continue
        models.append(
            {
                "id": raw_id.strip(),
                "kind": kind,
                "ownedBy": entry.get("owned_by") if isinstance(entry.get("owned_by"), str) else None,
            }
        )
    return models


class ProviderBridge:
    """Python twin of the Rust provider commands, state kept in `desktop-provider.json`."""

    def __init__(self, codex_home: Path, gate: bool, base_url: str | None) -> None:
        self.path = codex_home / "desktop-provider.json"
        self.gate = gate
        self.base_url = (base_url or DEFAULT_BASE_URL).rstrip("/")
        self.lock = threading.Lock()

    # -- file ---------------------------------------------------------------
    def _read(self) -> dict[str, Any]:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _write(self, data: dict[str, Any]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".json.tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            os.fchmod(fh.fileno(), 0o600)
            json.dump(data, fh, indent=2)
        os.replace(tmp, self.path)

    # -- commands -----------------------------------------------------------
    def status(self) -> dict[str, Any]:
        if not self.gate:
            # Legacy recipes: behaves like a key supplied by the environment.
            return {
                "baseUrl": self.base_url,
                "loggedIn": True,
                "source": "environment",
                "keyMasked": None,
                "model": None,
                "contextLength": None,
                "contextFromEnv": False,
                "autoCompactPercent": DEFAULT_AUTO_COMPACT_PERCENT,
                "name": None,
                "keyFile": None,
            }
        env_ctx = _env_context_window()
        data = self._read()
        raw_key = data.get("apiKey")
        key = raw_key.strip() if isinstance(raw_key, str) and bool(raw_key.strip()) else None
        ctx = (
            env_ctx if env_ctx is not None else _positive_context_window(data.get("contextLength"))
        ) if key else None
        return {
            "baseUrl": data.get("baseUrl") or self.base_url,
            "loggedIn": bool(key),
            "source": "file" if key else "none",
            "keyMasked": mask_key(key) if key else None,
            "model": data.get("model") if key else None,
            "contextLength": ctx,
            "contextFromEnv": bool(key) and env_ctx is not None,
            "autoCompactPercent": _normalize_auto_compact_percent(data.get("autoCompactPercent")),
            "name": data.get("name"),
            "keyFile": str(self.path) if key else None,
        }

    def stored_key(self) -> str | None:
        key = self._read().get("apiKey") if self.gate else None
        return key.strip() if isinstance(key, str) and bool(key.strip()) else None

    def provider_summary(self) -> dict[str, Any] | None:
        """What `app_start` reports as `provider` (None for legacy/no provider)."""
        key = self.stored_key()
        if not self.gate or not key:
            return None
        data = self._read()
        env_ctx = _env_context_window()
        file_ctx = _positive_context_window(data.get("contextLength"))
        return {
            "id": data.get("provider") or "router",
            "name": data.get("name"),
            "model": data.get("model"),
            "contextLength": env_ctx if env_ctx is not None else file_ctx,
            "contextFromEnv": bool(key) and env_ctx is not None,
            "autoCompactPercent": _normalize_auto_compact_percent(data.get("autoCompactPercent")),
        }

    def _catalog_path(self) -> Path:
        return self.path.parent / ROUTER_CATALOG_FILENAME

    def _read_existing_catalog_entries(self, target: Path) -> list[dict[str, Any]]:
        try:
            loaded = json.loads(target.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
        if not isinstance(loaded, dict) or not isinstance(loaded.get("models"), list):
            return []
        return [
            entry
            for entry in loaded["models"]
            if isinstance(entry, dict)
            and isinstance(entry.get("slug"), str)
            and bool(entry["slug"].strip())
        ]

    def _write_catalog_entries(self, target: Path, entries: list[dict[str, Any]]) -> None:
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(".json.tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            os.fchmod(fh.fileno(), 0o600)
            json.dump({"models": entries}, fh, indent=2)
        os.replace(tmp, target)

    def sync_router_catalog(self, models: list[dict[str, Any]]) -> Path | None:
        if not self.gate:
            return None
        data = self._read()
        auto_pct = _normalize_auto_compact_percent(data.get("autoCompactPercent"))
        entries: list[dict[str, Any]] = []
        seen: set[str] = set()
        for model in models:
            slug = str(model.get("id") or "").strip()
            if not slug or slug in seen:
                continue
            seen.add(slug)
            entries.append(
                _build_catalog_model_entry(
                    slug=slug,
                    owned_by=model.get("ownedBy"),
                    context_length=_positive_context_window(model.get("contextLength")),
                    priority=len(entries),
                    auto_compact_percent=auto_pct,
                )
            )
        if not entries:
            return None
        target = self._catalog_path()
        try:
            self._write_catalog_entries(target, entries)
            return target
        except OSError:
            return None

    def ensure_router_catalog_for_spawn(self) -> Path | None:
        if not self.gate:
            return None
        data = self._read()
        slug = str(data.get("model") or "").strip() or "auto"
        auto_pct = _normalize_auto_compact_percent(data.get("autoCompactPercent"))
        ctx = _positive_context_window(data.get("contextLength"))
        target = self._catalog_path()
        entries = self._read_existing_catalog_entries(target)
        found = any(str(entry.get("slug") or "").strip() == slug for entry in entries)
        if not found or not target.exists():
            if not found:
                entries.append(
                    _build_catalog_model_entry(
                        slug=slug,
                        owned_by=None,
                        context_length=ctx,
                        priority=len(entries),
                        auto_compact_percent=auto_pct,
                    )
                )
            try:
                self._write_catalog_entries(target, entries)
            except OSError:
                return None
        return target

    def engine_args(self, extended: bool = True) -> list[str]:
        key = self.stored_key()
        if not self.gate or not key:
            return []
        data = self._read()
        raw_id = str(data.get("provider") or "router")
        pid = re.sub(r"[^A-Za-z0-9_-]", "_", raw_id) or "router"
        name = str(data.get("name") or "Mesosfer Router")
        base = (str(data.get("baseUrl") or self.base_url).strip() or self.base_url).rstrip("/")
        model = str(data.get("model") or "").strip()
        args = [
            "-c",
            f"model_provider={json.dumps(pid)}",
            "-c",
            f"model_providers.{pid}.name={json.dumps(name)}",
            "-c",
            f"model_providers.{pid}.base_url={json.dumps(base)}",
            "-c",
            f'model_providers.{pid}.wire_api="responses"',
            "-c",
            f"model_providers.{pid}.requires_openai_auth=false",
        ]
        if model:
            args.extend(["-c", f"model={json.dumps(model)}"])
        env_ctx = _env_context_window()
        if env_ctx is not None:
            args.extend(["-c", f"model_context_window={env_ctx}"])
            pct = _normalize_auto_compact_percent(data.get("autoCompactPercent"))
            auto_limit = max(1, (env_ctx * pct) // 100)
            args.extend(["-c", f"model_auto_compact_token_limit={auto_limit}"])
        args.extend(["-c", f'model_providers.{pid}.env_key="CODEX_PROVIDER_API_KEY"'])
        if extended:
            args.extend(
                [
                    "-c",
                    f"skills.max_context_tokens={MAX_SKILLS_CONTEXT_TOKENS}",
                    "-c",
                    "features.omit_skill_descriptions=false",
                    "-c",
                    'web_search="disabled"',
                    "-c",
                    "sandbox_workspace_write.network_access=true",
                ]
            )
            catalog_path = self.ensure_router_catalog_for_spawn()
            if catalog_path is not None:
                args.extend(["-c", f"model_catalog_json={json.dumps(str(catalog_path))}"])
        return args

    def engine_env(self) -> dict[str, str]:
        key = self.stored_key()
        if not self.gate or not key:
            return {}
        data = self._read()
        base = str(data.get("baseUrl") or self.base_url).strip() or self.base_url
        env = {
            "CODEX_PROVIDER_API_KEY": key,
            "CODEX_PROVIDER_BASE_URL": base,
            "CODEX_PROVIDER_API_KEY_ENV": "CODEX_PROVIDER_API_KEY",
        }
        model = data.get("model")
        if isinstance(model, str) and model:
            env["CODEX_FAKE_DEFAULT_MODEL"] = model  # stands in for `-c model=...`
        env_ctx = _env_context_window()
        if env_ctx is not None:
            env["CODEX_FAKE_CONTEXT_WINDOW"] = str(env_ctx)
            pct = _normalize_auto_compact_percent(data.get("autoCompactPercent"))
            auto_limit = max(1, (env_ctx * pct) // 100)
            env["CODEX_FAKE_AUTO_COMPACT_TOKEN_LIMIT"] = str(auto_limit)
        return env

    def handle(self, cmd: str, args: dict[str, Any]) -> Any:
        with self.lock:
            if cmd == "provider_status":
                return self.status()
            if cmd == "provider_list_models":
                base = str(args.get("baseUrl") or "").strip() or self.status()["baseUrl"]
                key = str(args.get("apiKey") or "").strip() or self.stored_key()
                if not key:
                    raise BridgeError("invalid_input", "no API key is stored")
                models = fetch_models(base, key)
                if self.gate:
                    self.sync_router_catalog(models)
                return models
            if cmd == "provider_list_web_models":
                base = str(args.get("baseUrl") or "").strip() or self.status()["baseUrl"]
                key = str(args.get("apiKey") or "").strip() or self.stored_key()
                if not key:
                    raise BridgeError("invalid_input", "no API key is stored")
                return fetch_web_models(base, key)
            if cmd == "provider_login":
                base = validate_base_url(self.status()["baseUrl"])
                key = str(args.get("apiKey") or "").strip()
                models = fetch_models(base, key)
                data = self._read()
                data.update({"baseUrl": base, "apiKey": key, "model": models[0]["id"]})
                ctx = _positive_context_window(models[0].get("contextLength"))
                if ctx is not None:
                    data["contextLength"] = ctx
                else:
                    data.pop("contextLength", None)
                data.pop("envKey", None)
                data.setdefault("provider", "router")
                data.setdefault("name", "Mesosfer Router")
                self._write(data)
                if self.gate:
                    self.sync_router_catalog(models)
                return {"status": self.status(), "models": models}
            if cmd == "provider_logout":
                if self.status()["source"] == "environment":
                    raise BridgeError(
                        "invalid_input",
                        "the API key comes from the environment; unset CODEX_DESKTOP_API_KEY instead",
                    )
                try:
                    self._catalog_path().unlink(missing_ok=True)
                except OSError:
                    pass
                data = self._read()
                data.pop("apiKey", None)
                data.pop("model", None)
                data.pop("contextLength", None)
                if self.path.exists():
                    self._write(data)
                return self.status()
            if cmd == "provider_select_model":
                model = str(args.get("model") or "").strip()
                if not model:
                    raise BridgeError("invalid_input", "model is required")
                if "\x00" in model:
                    raise BridgeError("invalid_input", "model contains an invalid character")
                ctx = _positive_context_window(args.get("contextLength"))
                env_pinned = any(
                    os.environ.get(k, "").strip()
                    for k in (
                        "CODEX_DESKTOP_BASE_URL",
                        "CODEX_DESKTOP_API_KEY",
                        "CODEX_DESKTOP_API_KEY_ENV",
                        "CODEX_DESKTOP_MODEL",
                        "CODEX_DESKTOP_CONTEXT_WINDOW",
                    )
                )
                if (
                    self.gate
                    and self.stored_key()
                    and not env_pinned
                    and self.path.exists()
                ):
                    data = self._read()
                    data["model"] = model
                    if ctx is not None:
                        data["contextLength"] = ctx
                    else:
                        data.pop("contextLength", None)
                    self._write(data)
                return self.status()
            if cmd == "provider_set_auto_compact_percent":
                raw_pct = args.get("percent")
                if (
                    not isinstance(raw_pct, int)
                    or isinstance(raw_pct, bool)
                    or not (MIN_AUTO_COMPACT_PERCENT <= raw_pct <= MAX_AUTO_COMPACT_PERCENT)
                ):
                    raise BridgeError(
                        "invalid_input",
                        f"auto-compact percent must be between {MIN_AUTO_COMPACT_PERCENT} and {MAX_AUTO_COMPACT_PERCENT}",
                    )
                if self.gate and self.path.exists():
                    data = self._read()
                    data["autoCompactPercent"] = raw_pct
                    self._write(data)
                status = self.status()
                status["autoCompactPercent"] = raw_pct
                return status
        raise BridgeError("invalid_input", f"unknown provider command {cmd}")


def start_fake_router(port: int, log_path: Path) -> ThreadingHTTPServer:
    """Fake OpenAI-style router. Logs *whether* the bearer matched, never the key."""

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args: Any) -> None:
            return

        def _json(self, code: int, payload: Any) -> None:
            raw = json.dumps(payload).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _read_json_body(self) -> dict[str, Any] | None:
            try:
                length = int(self.headers.get("Content-Length") or "0")
            except ValueError:
                return None
            if length < 0 or length > 1_048_576:
                return None
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                parsed = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                return None
            return parsed if isinstance(parsed, dict) else None

        def do_GET(self) -> None:
            auth_ok = self.headers.get("Authorization") == f"Bearer {FAKE_VALID_KEY}"
            with log_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({"path": self.path, "auth_ok": auth_ok}) + "\n")
            path = self.path.split("?", 1)[0].rstrip("/")
            if path.endswith("/models/web"):
                if not auth_ok:
                    self._json(401, {"error": {"message": "invalid api key"}})
                else:
                    self._json(200, {"object": "list", "data": FAKE_WEB_MODELS})
            elif path.endswith("/models"):
                if not auth_ok:
                    self._json(401, {"error": {"message": "invalid api key"}})
                else:
                    self._json(200, {"object": "list", "data": FAKE_MODELS})
            else:
                self._json(404, {"error": {"message": "not found"}})

        def do_POST(self) -> None:
            auth_ok = self.headers.get("Authorization") == f"Bearer {FAKE_VALID_KEY}"
            with log_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({"method": "POST", "path": self.path, "auth_ok": auth_ok}) + "\n")
            path = self.path.split("?", 1)[0].rstrip("/")
            if path.endswith("/search"):
                if not auth_ok:
                    self._json(401, {"error": {"message": "invalid api key"}})
                    return
                body = self._read_json_body()
                if body is None:
                    self._json(400, {"error": {"message": "invalid JSON body"}})
                    return
                model = str(body.get("model") or body.get("provider") or "search-combo")
                query = str(body.get("query") or "")
                self._json(
                    200,
                    {
                        "provider": model,
                        "query": query,
                        "results": [
                            {
                                "title": f"Result for {query}",
                                "url": "https://example.com/result-1",
                                "display_url": "example.com/result-1",
                                "snippet": f"Verified snippet for {query}",
                                "position": 1,
                                "score": 0.95,
                            }
                        ],
                        "answer": None,
                        "usage": {"queries_used": 1, "search_cost_usd": 0.0},
                        "errors": [],
                    },
                )
            elif path.endswith("/web/fetch"):
                if not auth_ok:
                    self._json(401, {"error": {"message": "invalid api key"}})
                    return
                body = self._read_json_body()
                if body is None:
                    self._json(400, {"error": {"message": "invalid JSON body"}})
                    return
                model = str(body.get("model") or body.get("provider") or "fetch-combo")
                url = str(body.get("url") or "")
                fmt = str(body.get("format") or "markdown")
                text = f"# Example Domain\n\nFetched content from {url}"
                max_chars = body.get("max_characters")
                if isinstance(max_chars, int) and not isinstance(max_chars, bool) and max_chars > 0:
                    text = text[:max_chars]
                self._json(
                    200,
                    {
                        "provider": model,
                        "url": url,
                        "title": "Example Domain",
                        "content": {
                            "format": fmt,
                            "text": text,
                            "length": len(text),
                        },
                        "links": ["https://example.com/more"],
                        "usage": {"fetch_cost_usd": 0},
                    },
                )
            else:
                self._json(404, {"error": {"message": "not found"}})

    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server
