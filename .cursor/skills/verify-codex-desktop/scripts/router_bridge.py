"""Stand-in for the router/provider Tauri commands (`src-tauri/src/{router,provider,proxy}.rs`).

`control-desktop` re-implements the Rust commands in Python so the React app can be
driven in headless Chrome. This module mirrors, line for line in behaviour:

* `provider_status`, `provider_list_models`, `provider_list_web_models`,
  `provider_login`, `provider_logout`, `provider_select_model`,
  `provider_set_auto_compact_percent`
* the local `RouterNamespaceBridge` loopback HTTP proxy for flattening
  Responses API `type: "namespace"` tools on outgoing requests and
  unflattening JSON / SSE responses back from OpenAI-compatible routers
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

import atexit
import copy
import io
import json
import os
import re
import subprocess
import tempfile
import threading
import weakref
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

DEFAULT_BASE_URL = "https://router.mesosfer.cloud/v1"
ROUTER_CATALOG_FILENAME = "desktop-router-catalog.json"
DEFAULT_ROUTER_CONTEXT_WINDOW = 200_000
MAX_SKILLS_CONTEXT_TOKENS = 2_500
DESKTOP_WORKSPACE_PERMISSION_PROFILE = "desktop-workspace"
DESKTOP_WORKSPACE_PERMISSION_DESCRIPTION = (
    "Codex can edit files in this workspace, use network and local tool caches, and asks before running outside commands."
)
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
    "When `spawn_agent` is available in your tools and the user asks to use sub-agents or a task benefits from parallel investigation/execution, spawn focused sub-agents via `spawn_agent` (omit `model` unless the user explicitly asks for a different model so sub-agents inherit the active router model; when `fork_turns` is supported, pass `fork_turns: \"none\"` for independent subtasks with a self-contained `message` and lowercase `task_name`). Coordinate with spawned sub-agents using the available collaboration tools (such as `wait_agent`, `send_input`, `send_message`, `followup_task`, `list_agents`, `interrupt_agent`, or `close_agent`) and summarize their findings clearly once finished."
)
ROUTER_WORKSPACE_AND_CONTEXT_INSTRUCTIONS = (
    "# Workspace Scoping & Context Discipline\n\n"
    "- Keep file reads, directory listings, and searches (`rg`, `find`, `ls`) strictly inside the active workspace (`cwd`) unless the user explicitly specifies an external path, a clearly relevant skill under `$CODEX_HOME/skills` requires reading its files, or temporary outputs in `/tmp` are needed.\n"
    "- Never scan parent directories or `$HOME` hunting for `AGENTS.md` or unrelated project files.\n"
    "- Open a skill's `SKILL.md` only when the user's request clearly matches that skill's description; read only the needed section/workflow once, and never repeatedly re-read `SKILL.md` or `WORKFLOW.md` in loops or after context compaction."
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
            f"{ROUTER_SUBAGENT_INSTRUCTIONS}\n\n"
            f"{ROUTER_WORKSPACE_AND_CONTEXT_INSTRUCTIONS}"
        )
    return (
        f"{ROUTER_MODEL_BASE_INSTRUCTIONS}\n\n"
        f"{ROUTER_WEB_TOOLS_INSTRUCTIONS}\n\n"
        f"{ROUTER_SUBAGENT_INSTRUCTIONS}\n\n"
        f"{ROUTER_WORKSPACE_AND_CONTEXT_INSTRUCTIONS}\n\n"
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
    resolved_ctx = _resolve_model_context_window(slug, context_length) or DEFAULT_ROUTER_CONTEXT_WINDOW
    max_ctx = max(resolved_ctx, DEFAULT_ROUTER_CONTEXT_WINDOW)
    pct = _normalize_auto_compact_percent(auto_compact_percent)
    auto_limit = (resolved_ctx * pct) // 100
    auto_limit_json = auto_limit if auto_limit > 0 else None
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
        "truncation_policy": {"mode": "tokens", "limit": 6_000},
        "supports_image_detail_original": False,
        "context_window": resolved_ctx,
        "max_context_window": max_ctx,
        "auto_compact_token_limit": auto_limit_json,
        "effective_context_window_percent": 95,
        "experimental_supported_tools": [],
        "input_modalities": ["text", "image"],
        "supports_search_tool": False,
        "deferred_message_user_tools": False,
        "supports_experimental_context": False,
        "multi_agent_version": None,
        "use_responses_lite": False,
        "supports_reasoning_effort_updates": False,
        "compress_skill_paths": True,
    }


def _refresh_catalog_entry_metadata(
    entry: dict[str, Any],
    slug: str,
    context_override: int | None,
    auto_compact_percent: int,
) -> bool:
    existing_ctx = _positive_context_window(entry.get("context_window"))
    desired_ctx = (
        _resolve_model_context_window(
            slug, context_override if context_override is not None else existing_ctx
        )
        or DEFAULT_ROUTER_CONTEXT_WINDOW
    )
    desired_max_ctx = max(desired_ctx, DEFAULT_ROUTER_CONTEXT_WINDOW)
    pct = _normalize_auto_compact_percent(auto_compact_percent)
    desired_auto_limit = (desired_ctx * pct) // 100
    desired_auto_limit_opt = desired_auto_limit if desired_auto_limit > 0 else None
    desired_instructions = _build_router_model_instructions(slug)
    desired_truncation_policy = {"mode": "tokens", "limit": 6_000}

    if not isinstance(entry, dict):
        return False
    changed = False
    if _positive_context_window(entry.get("context_window")) != desired_ctx:
        entry["context_window"] = desired_ctx
        changed = True
    if _positive_context_window(entry.get("max_context_window")) != desired_max_ctx:
        entry["max_context_window"] = desired_max_ctx
        changed = True
    if _positive_context_window(entry.get("auto_compact_token_limit")) != desired_auto_limit_opt:
        entry["auto_compact_token_limit"] = desired_auto_limit_opt
        changed = True
    if entry.get("base_instructions") != desired_instructions:
        entry["base_instructions"] = desired_instructions
        changed = True
    if entry.get("truncation_policy") != desired_truncation_policy:
        entry["truncation_policy"] = desired_truncation_policy
        changed = True
    if "multi_agent_version" in entry and entry.get("multi_agent_version") is not None:
        entry["multi_agent_version"] = None
        changed = True
    messages = entry.get("model_messages")
    if isinstance(messages, dict):
        if messages.get("instructions_template") != desired_instructions:
            messages["instructions_template"] = desired_instructions
            changed = True
    else:
        entry["model_messages"] = {
            "instructions_template": desired_instructions,
            "approvals": None,
            "collaboration_modes": None,
            "auto_review": None,
            "permissions": None,
            "multi_agent": None,
        }
        changed = True
    return changed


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


def _infer_context_window_from_model_id(model_id: str) -> int | None:
    trimmed = model_id.strip()
    if not trimmed.endswith("]"):
        return None
    without_close = trimmed[:-1]
    open_idx = without_close.rfind("[")
    if open_idx < 0 or not without_close[:open_idx].strip():
        return None
    inner = without_close[open_idx + 1 :].strip()
    if len(inner) < 2:
        return None
    unit_char = inner[-1]
    if unit_char in ("m", "M"):
        scale = 1_000_000
    elif unit_char in ("k", "K"):
        scale = 1_000
    else:
        return None
    num_str = inner[:-1].strip()
    if not num_str:
        return None
    if "." in num_str:
        whole_str, frac_str = num_str.split(".", 1)
        if (
            not whole_str
            or not frac_str
            or len(frac_str) > 6
            or not whole_str.isascii()
            or not frac_str.isascii()
            or not whole_str.isdigit()
            or not frac_str.isdigit()
        ):
            return None
        whole = int(whole_str, 10)
        frac = int(frac_str, 10)
        denom = 10 ** len(frac_str)
        tokens = whole * scale + (frac * scale) // denom
    else:
        if not num_str.isascii() or not num_str.isdigit():
            return None
        tokens = int(num_str, 10) * scale
    return _positive_context_window(tokens)


def _resolve_model_context_window(model_id: str, reported: int | None) -> int | None:
    rep = _positive_context_window(reported)
    inf = _infer_context_window_from_model_id(model_id)
    if rep is not None and inf is not None and inf >= 1_000_000 and rep <= 400_000:
        return inf
    if rep is not None:
        return rep
    return inf


def _strip_toml_comment(line: str) -> str:
    in_double = False
    in_single = False
    escaped = False
    for idx, ch in enumerate(line):
        if in_double:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_double = False
        elif in_single:
            if ch == "'":
                in_single = False
        elif ch == '"':
            in_double = True
        elif ch == "'":
            in_single = True
        elif ch == "#":
            return line[:idx]
    return line


def _split_toml_key_value(line: str) -> tuple[str, str] | None:
    in_double = False
    in_single = False
    escaped = False
    for idx, ch in enumerate(line):
        if in_double:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_double = False
        elif in_single:
            if ch == "'":
                in_single = False
        elif ch == '"':
            in_double = True
        elif ch == "'":
            in_single = True
        elif ch == "=":
            raw_key = line[:idx].strip()
            if not raw_key:
                return None
            norm_key = ".".join(seg.strip() for seg in raw_key.split("."))
            return norm_key, line[idx + 1 :].strip()
    return None


def _normalize_toml_section(header_inner: str) -> str:
    return ".".join(seg.strip() for seg in header_inner.split(".") if seg.strip())


def ensure_multi_agent_v2_default_in_toml(raw: str) -> str | None:
    """Mirror of `router.rs::ensure_multi_agent_v2_default_in_toml`."""
    if raw.startswith("\ufeff"):
        bom, body = "\ufeff", raw[1:]
    else:
        bom, body = "", raw
    eol = "\r\n" if "\r\n" in body else "\n"

    if not body.strip():
        return f"{bom}[features]{eol}multi_agent_v2 = true{eol}"

    raw_lines = body.split("\n")
    if raw_lines and raw_lines[-1] == "":
        raw_lines.pop()
    lines = [line.rstrip("\r") for line in raw_lines]

    section = ""
    features_header_idx: int | None = None
    features_indent: str | None = None
    legacy_multi_agent_true_idx: int | None = None
    root_multi_agent_true_idx: int | None = None
    root_features_dotted_last_idx: int | None = None

    for idx, line in enumerate(lines):
        uncommented = _strip_toml_comment(line).strip()
        if not uncommented:
            continue
        if uncommented.startswith("[[") and uncommented.endswith("]]"):
            section = _normalize_toml_section(uncommented[2:-2])
            continue
        if uncommented.startswith("[") and uncommented.endswith("]"):
            section = _normalize_toml_section(uncommented[1:-1])
            if section == "features" and features_header_idx is None:
                features_header_idx = idx
            elif section == "features.multi_agent_v2" or section.startswith(
                "features.multi_agent_v2."
            ):
                return None
            continue

        kv = _split_toml_key_value(uncommented)
        if kv is None:
            continue
        key, val = kv
        if section == "":
            if key in ("features", "features.multi_agent_v2"):
                return None
            if key == "features.multi_agent":
                root_features_dotted_last_idx = idx
                if val == "true" and root_multi_agent_true_idx is None:
                    root_multi_agent_true_idx = idx
            elif key.startswith("features."):
                root_features_dotted_last_idx = idx
        elif section == "features":
            if features_indent is None:
                features_indent = line[: len(line) - len(line.lstrip())]
            if key == "multi_agent_v2":
                return None
            if key == "multi_agent" and val == "true" and legacy_multi_agent_true_idx is None:
                legacy_multi_agent_true_idx = idx

    if legacy_multi_agent_true_idx is not None:
        indent = lines[legacy_multi_agent_true_idx][
            : len(lines[legacy_multi_agent_true_idx])
            - len(lines[legacy_multi_agent_true_idx].lstrip())
        ]
        lines[legacy_multi_agent_true_idx] = f"{indent}multi_agent_v2 = true"
    elif features_header_idx is not None:
        indent = features_indent or ""
        lines.insert(features_header_idx + 1, f"{indent}multi_agent_v2 = true")
    elif root_multi_agent_true_idx is not None:
        indent = lines[root_multi_agent_true_idx][
            : len(lines[root_multi_agent_true_idx])
            - len(lines[root_multi_agent_true_idx].lstrip())
        ]
        lines[root_multi_agent_true_idx] = f"{indent}features.multi_agent_v2 = true"
    elif root_features_dotted_last_idx is not None:
        indent = lines[root_features_dotted_last_idx][
            : len(lines[root_features_dotted_last_idx])
            - len(lines[root_features_dotted_last_idx].lstrip())
        ]
        lines.insert(root_features_dotted_last_idx + 1, f"{indent}features.multi_agent_v2 = true")
    else:
        while lines and not lines[-1].strip():
            lines.pop()
        if lines:
            lines.append("")
        lines.append("[features]")
        lines.append("multi_agent_v2 = true")

    return f"{bom}{eol.join(lines)}{eol}"


_CONFIG_LOCK = threading.Lock()


def ensure_default_multi_agent_v2_config(codex_home: Path | None) -> bool:
    """Mirror of `provider.rs::ensure_default_multi_agent_v2_config`."""
    if codex_home is None:
        return False
    with _CONFIG_LOCK:
        try:
            codex_home.mkdir(parents=True, exist_ok=True)
        except OSError:
            return False
        config_path = codex_home / "config.toml"
        try:
            existing = config_path.read_text(encoding="utf-8")
        except FileNotFoundError:
            existing = ""
        except OSError:
            return False

        updated = ensure_multi_agent_v2_default_in_toml(existing)
        if updated is None:
            return True

        tmp = config_path.with_name(f".config.{os.getpid()}.{threading.get_ident()}.tmp")
        try:
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                os.fchmod(fh.fileno(), 0o600)
                fh.write(updated)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, config_path)
            return True
        except OSError:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
            return False


def _toml_string(value: str) -> str:
    escaped = ['"']
    for ch in value:
        code = ord(ch)
        if ch == "\\":
            escaped.append("\\\\")
        elif ch == '"':
            escaped.append('\\"')
        elif ch == "\n":
            escaped.append("\\n")
        elif ch == "\r":
            escaped.append("\\r")
        elif ch == "\t":
            escaped.append("\\t")
        elif ch == "\b":
            escaped.append("\\b")
        elif ch == "\f":
            escaped.append("\\f")
        elif code < 0x20 or code == 0x7F:
            escaped.append(f"\\u{code:04X}")
        else:
            escaped.append(ch)
    escaped.append('"')
    return "".join(escaped)


def _is_valid_permission_path_text(raw: str) -> bool:
    return bool(raw) and "\0" not in raw and not any(ch in "*?[]" for ch in raw)


def _collect_desktop_writable_cache_dirs(codex_home: Path | None) -> list[Path]:
    dirs: list[Path] = []
    seen: set[str] = set()

    def push_checked(path: Path) -> None:
        if not path.is_absolute():
            return
        text = str(path)
        if not _is_valid_permission_path_text(text):
            return
        key = text.lower() if os.name == "nt" else text
        if key in seen:
            return
        seen.add(key)
        dirs.append(path)

    if codex_home is not None and codex_home.is_absolute():
        codex_tmp = codex_home / "tmp"
        try:
            codex_tmp.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
        if codex_tmp.is_dir():
            push_checked(codex_tmp)

    home_raw = (os.environ.get("HOME") or "").strip() or (os.environ.get("USERPROFILE") or "").strip()
    if home_raw:
        home = Path(home_raw)
        if home.is_absolute():
            if os.name != "nt":
                dot_cache = home / ".cache"
                try:
                    dot_cache.mkdir(parents=True, exist_ok=True)
                except OSError:
                    pass
                if dot_cache.is_dir():
                    push_checked(dot_cache)
                lib_caches = home / "Library" / "Caches"
                if sys.platform == "darwin" or lib_caches.is_dir():
                    push_checked(lib_caches)
                for optional in (".npm", ".matplotlib", ".fontconfig"):
                    candidate = home / optional
                    if candidate.is_dir():
                        push_checked(candidate)
            else:
                local_raw = (os.environ.get("LOCALAPPDATA") or "").strip()
                if local_raw:
                    local = Path(local_raw)
                    if local.is_absolute():
                        for candidate, create in (
                            (local / "Temp", False),
                            (local / "pip" / "Cache", True),
                            (local / "uv" / "cache", False),
                            (local / "npm-cache", False),
                        ):
                            if create:
                                try:
                                    candidate.mkdir(parents=True, exist_ok=True)
                                except OSError:
                                    pass
                            if candidate.is_dir():
                                push_checked(candidate)
    return dirs


def desktop_permission_profile_overrides(codex_home: Path | None) -> list[str]:
    """Mirror of `provider.rs::desktop_permission_profile_overrides`."""
    overrides = [
        "-c",
        f"default_permissions={_toml_string(DESKTOP_WORKSPACE_PERMISSION_PROFILE)}",
        "-c",
        f"permissions.{DESKTOP_WORKSPACE_PERMISSION_PROFILE}.description={_toml_string(DESKTOP_WORKSPACE_PERMISSION_DESCRIPTION)}",
        "-c",
        f'permissions.{DESKTOP_WORKSPACE_PERMISSION_PROFILE}.extends=":workspace"',
        "-c",
        f"permissions.{DESKTOP_WORKSPACE_PERMISSION_PROFILE}.network.enabled=true",
    ]
    entries: list[str] = []
    seen: set[str] = set()
    for cache_dir in _collect_desktop_writable_cache_dirs(codex_home):
        raw = str(cache_dir)
        if not _is_valid_permission_path_text(raw) or raw in seen:
            continue
        seen.add(raw)
        entries.append(f'{_toml_string(raw)} = "write"')
    if entries:
        overrides.extend(
            [
                "-c",
                f"permissions.{DESKTOP_WORKSPACE_PERMISSION_PROFILE}.filesystem={{ {', '.join(entries)} }}",
            ]
        )
    return overrides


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
        model_id = entry["id"].strip()
        ctx = None
        for key_name in _CONTEXT_LENGTH_KEYS:
            ctx = _positive_context_window(entry.get(key_name))
            if ctx is not None:
                break
        models.append(
            {
                "id": model_id,
                "ownedBy": entry.get("owned_by") if isinstance(entry.get("owned_by"), str) else None,
                "contextLength": _resolve_model_context_window(model_id, ctx),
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


_MAX_WIRE_TOOL_NAME_LEN = 64
_MAX_ERROR_NORMALIZE_BYTES = 256 * 1024
_MAX_BRIDGE_BODY_BYTES = 64 * 1024 * 1024
_MAX_SSE_EVENT_BYTES = 16 * 1024 * 1024
_CONTEXT_OVERFLOW_PATTERNS = (
    "context_length_exceeded",
    "prompt is too long",
    "maximum context length",
    "context window",
    "too many tokens",
    "input is too long",
    "exceeds context length",
    "exceeded model's maximum context",
)
_STRIPPED_PROXY_REQ_HEADERS = frozenset(
    {
        "host",
        "content-length",
        "transfer-encoding",
        "connection",
        "expect",
        "accept-encoding",
        "proxy-connection",
        "keep-alive",
        "upgrade",
        "te",
        "trailer",
        "trailers",
    }
)
_STRIPPED_PROXY_RESP_HEADERS = frozenset(
    {
        "transfer-encoding",
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "trailers",
        "upgrade",
        "content-length",
        "content-encoding",
    }
)


def _percent_decode_once(text: str) -> str:
    raw = text.encode("utf-8", errors="replace")
    out = bytearray()
    i = 0
    while i < len(raw):
        if raw[i] == 0x25 and i + 2 < len(raw):
            hex_pair = raw[i + 1 : i + 3]
            if all((0x30 <= b <= 0x39) or (0x41 <= b <= 0x46) or (0x61 <= b <= 0x66) for b in hex_pair):
                out.append(int(hex_pair.decode("ascii"), 16))
                i += 3
                continue
        out.append(raw[i])
        i += 1
    return out.decode("utf-8", errors="replace")


def _has_dot_dot_segment(path: str) -> bool:
    return any(seg == ".." for seg in re.split(r"[/\\]", path))


def _path_has_traversal(request_target: str) -> bool:
    path_part = request_target.split("?", 1)[0].split("#", 1)[0]
    if _has_dot_dot_segment(path_part):
        return True
    decoded_once = _percent_decode_once(path_part)
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in decoded_once) or _has_dot_dot_segment(
        decoded_once
    ):
        return True
    decoded_twice = _percent_decode_once(decoded_once)
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in decoded_twice) or _has_dot_dot_segment(
        decoded_twice
    )


def _is_responses_path(request_target: str) -> bool:
    path_only = request_target.split("?", 1)[0].split("#", 1)[0]
    return path_only.endswith("/responses") or path_only == "responses"


def _contains_disallowed_header_control(value: str) -> bool:
    return any((ord(ch) < 0x20 and ch != "\t") or ord(ch) >= 0x7F for ch in value)


def _sanitize_tool_ident(raw: str) -> str:
    chars = [ch if (ch.isascii() and (ch.isalnum() or ch in "_-")) else "_" for ch in raw]
    return "".join(chars) or "tool"


def _fnv1a_32_hex(ns: str, orig_name: str) -> str:
    h = 0x811C9DC5
    for b in ns.encode("utf-8"):
        h = ((h ^ b) * 0x01000193) & 0xFFFFFFFF
    h = ((h ^ 0) * 0x01000193) & 0xFFFFFFFF
    for b in orig_name.encode("utf-8"):
        h = ((h ^ b) * 0x01000193) & 0xFFFFFFFF
    return f"{h:08x}"


def _truncate_with_hash(sanitized: str, ns: str, orig_name: str) -> str:
    if len(sanitized) <= _MAX_WIRE_TOOL_NAME_LEN:
        return sanitized
    digest = _fnv1a_32_hex(ns, orig_name)
    return f"{sanitized[:55]}_{digest}"


class _NamespaceMap:
    def __init__(self) -> None:
        self.ns_to_flat: dict[tuple[str, str], str] = {}
        self.flat_to_ns: dict[str, tuple[str, str]] = {}
        self.alias_to_ns: dict[str, tuple[str, str]] = {}
        self.ambiguous_aliases: set[str] = set()

    def is_empty(self) -> bool:
        return not self.flat_to_ns and not self.alias_to_ns

    def register_alias(self, alias: str, pair: tuple[str, str]) -> None:
        if alias in self.ambiguous_aliases:
            return
        existing = self.alias_to_ns.get(alias)
        if existing is not None:
            if existing != pair:
                self.alias_to_ns.pop(alias, None)
                self.ambiguous_aliases.add(alias)
        else:
            self.alias_to_ns[alias] = pair

    def lookup(self, name: str) -> tuple[str, str] | None:
        return self.flat_to_ns.get(name) or self.alias_to_ns.get(name)

    def finalize_aliases(self, used_names: set[str]) -> None:
        for alias in list(self.alias_to_ns):
            if alias in used_names or alias in self.flat_to_ns:
                self.alias_to_ns.pop(alias, None)


def _allocate_flat_name(
    ns: str,
    orig_name: str,
    used_names: set[str],
    ns_map: _NamespaceMap,
) -> str:
    raw_alias = _sanitize_tool_ident(f"{ns}__{orig_name}")
    if not ns.startswith("mcp__"):
        bare = _truncate_with_hash(_sanitize_tool_ident(orig_name), ns, orig_name)
        if bare not in used_names:
            candidate = bare
        else:
            candidate = _truncate_with_hash(raw_alias, ns, orig_name)
    else:
        candidate = _truncate_with_hash(raw_alias, ns, orig_name)

    if candidate not in used_names:
        flat_name = candidate
    else:
        suffix_num = 2
        while True:
            suffix = f"_{suffix_num}"
            max_prefix = max(0, _MAX_WIRE_TOOL_NAME_LEN - len(suffix))
            next_name = f"{candidate[:max_prefix]}{suffix}"
            if next_name not in used_names:
                flat_name = next_name
                break
            suffix_num += 1

    used_names.add(flat_name)
    key = (ns, orig_name)
    ns_map.ns_to_flat.setdefault(key, flat_name)
    ns_map.flat_to_ns[flat_name] = key
    ns_map.register_alias(raw_alias, key)
    return flat_name


def _get_or_register_flat_name(
    ns: str,
    orig_name: str,
    used_names: set[str],
    ns_map: _NamespaceMap,
) -> str:
    existing = ns_map.ns_to_flat.get((ns, orig_name))
    if existing is not None:
        return existing
    return _allocate_flat_name(ns, orig_name, used_names, ns_map)


def _strip_encrypted_markers(schema: Any) -> None:
    if not isinstance(schema, dict):
        return
    if isinstance(schema.get("encrypted"), bool):
        schema.pop("encrypted", None)
    items = schema.get("items")
    if isinstance(items, list):
        for entry in items:
            _strip_encrypted_markers(entry)
    elif isinstance(items, dict):
        _strip_encrypted_markers(items)
    add_props = schema.get("additionalProperties")
    if isinstance(add_props, dict):
        _strip_encrypted_markers(add_props)
    for array_key in ("anyOf", "oneOf", "allOf", "prefixItems"):
        variants = schema.get(array_key)
        if isinstance(variants, list):
            for variant in variants:
                _strip_encrypted_markers(variant)
    for map_key in ("properties", "$defs", "definitions"):
        mapping = schema.get(map_key)
        if isinstance(mapping, dict):
            for subschema in mapping.values():
                _strip_encrypted_markers(subschema)


def _clean_tool_member(member: dict[str, Any]) -> None:
    member.pop("defer_loading", None)
    params = member.get("parameters")
    if isinstance(params, dict):
        _strip_encrypted_markers(params)


def _rewrite_tool_choice_node(
    node: Any,
    used_names: set[str],
    ns_map: _NamespaceMap,
) -> None:
    if not isinstance(node, dict):
        return
    tc_ns = node.pop("namespace", None)
    if isinstance(tc_ns, str) and tc_ns and tc_ns != "functions":
        orig_name = node.get("name")
        if isinstance(orig_name, str) and orig_name:
            node["name"] = _get_or_register_flat_name(tc_ns, orig_name, used_names, ns_map)
    if isinstance(node.get("function"), dict):
        _rewrite_tool_choice_node(node["function"], used_names, ns_map)
    if isinstance(node.get("tools"), list):
        for entry in node["tools"]:
            _rewrite_tool_choice_node(entry, used_names, ns_map)


def _flatten_request_payload(payload: dict[str, Any]) -> tuple[dict[str, Any], _NamespaceMap]:
    out = copy.deepcopy(payload)
    used_names: set[str] = set()
    ns_map = _NamespaceMap()

    tools = out.get("tools")
    if isinstance(tools, list):
        for tool in tools:
            if not isinstance(tool, dict):
                continue
            tool_type = tool.get("type") or ""
            if tool_type != "namespace":
                tname = tool.get("name")
                if isinstance(tname, str) and tname:
                    used_names.add(tname)
                if isinstance(tool.get("parameters"), dict):
                    _strip_encrypted_markers(tool["parameters"])
            elif tool.get("name") in ("functions", "", None):
                members = tool.get("tools")
                if isinstance(members, list):
                    for member in members:
                        if isinstance(member, dict):
                            mname = member.get("name")
                            if isinstance(mname, str) and mname:
                                used_names.add(mname)

        new_tools: list[Any] = []
        for tool in tools:
            if not isinstance(tool, dict) or tool.get("type") != "namespace":
                new_tools.append(tool)
                continue
            members = tool.get("tools")
            if not isinstance(members, list):
                new_tools.append(tool)
                continue
            ns = tool.get("name") if isinstance(tool.get("name"), str) else ""
            if ns in ("functions", ""):
                for member in members:
                    if isinstance(member, dict):
                        _clean_tool_member(member)
                    new_tools.append(member)
                continue
            for member in members:
                if isinstance(member, dict):
                    _clean_tool_member(member)
                    orig_name = member.get("name")
                    if isinstance(orig_name, str) and orig_name:
                        member["name"] = _allocate_flat_name(ns, orig_name, used_names, ns_map)
                new_tools.append(member)
        out["tools"] = new_tools

    if isinstance(out.get("input"), list):
        for item in out["input"]:
            if not isinstance(item, dict):
                continue
            if item.get("type") == "agent_message":
                parts: list[str] = []
                raw_content = item.get("content")
                if isinstance(raw_content, list):
                    for seg in raw_content:
                        if not isinstance(seg, dict):
                            continue
                        seg_type = seg.get("type")
                        if seg_type in ("input_text", "output_text"):
                            text = seg.get("text")
                            if isinstance(text, str) and text:
                                parts.append(text)
                        elif seg_type == "encrypted_content":
                            enc = seg.get("encrypted_content")
                            if isinstance(enc, str) and enc:
                                parts.append(enc)
                elif isinstance(raw_content, str) and raw_content:
                    parts.append(raw_content)
                merged_text = "\n".join(parts)
                if not merged_text.strip():
                    raw_author = item.get("author")
                    raw_recipient = item.get("recipient")
                    author = (
                        raw_author.strip()
                        if isinstance(raw_author, str) and raw_author.strip()
                        else "agent"
                    )
                    recipient = (
                        raw_recipient.strip()
                        if isinstance(raw_recipient, str) and raw_recipient.strip()
                        else "recipient"
                    )
                    merged_text = f"Message from {author} to {recipient}"
                item.clear()
                item.update(
                    {
                        "type": "message",
                        "role": "user",
                        "content": [{"type": "input_text", "text": merged_text}],
                    }
                )
                continue
            if item.get("type") not in (
                "function_call",
                "custom_tool_call",
                "function_call_output",
                "custom_tool_call_output",
            ):
                continue
            item.pop("encrypted_function_args", None)
            item.pop("internal_chat_message_metadata_passthrough", None)
            item_ns = item.pop("namespace", None)
            if isinstance(item_ns, str) and item_ns and item_ns != "functions":
                orig_name = item.get("name")
                if isinstance(orig_name, str) and orig_name:
                    item["name"] = _get_or_register_flat_name(
                        item_ns, orig_name, used_names, ns_map
                    )

    if isinstance(out.get("tool_choice"), dict):
        _rewrite_tool_choice_node(out["tool_choice"], used_names, ns_map)

    ns_map.finalize_aliases(used_names)
    return out, ns_map


def _namespace_missing_or_empty(obj: dict[str, Any]) -> bool:
    ns = obj.get("namespace")
    return not (isinstance(ns, str) and len(ns) > 0)


def _unflatten_call_item(item: Any, ns_map: _NamespaceMap) -> bool:
    if not isinstance(item, dict):
        return False
    if item.get("type") not in ("function_call", "custom_tool_call"):
        return False
    if not _namespace_missing_or_empty(item):
        return False
    wire_name = item.get("name")
    if not isinstance(wire_name, str):
        return False
    found = ns_map.lookup(wire_name)
    if found is None:
        return False
    orig_ns, orig_name = found
    item["name"] = orig_name
    item["namespace"] = orig_ns
    if (
        item.get("type") == "function_call"
        and orig_ns == "collaboration"
        and orig_name in ("spawn_agent", "send_message", "followup_task")
        and item.get("encrypted_function_args") is None
    ):
        item["encrypted_function_args"] = []
    return True


def _unflatten_response_payload(obj: dict[str, Any], ns_map: _NamespaceMap) -> bool:
    if ns_map.is_empty() or not isinstance(obj, dict):
        return False
    changed = False
    if _unflatten_call_item(obj, ns_map):
        changed = True
    if "item" in obj and _unflatten_call_item(obj["item"], ns_map):
        changed = True
    resp = obj.get("response")
    if isinstance(resp, dict) and isinstance(resp.get("output"), list):
        for entry in resp["output"]:
            if _unflatten_call_item(entry, ns_map):
                changed = True
    if isinstance(obj.get("output"), list):
        for entry in obj["output"]:
            if _unflatten_call_item(entry, ns_map):
                changed = True
    ev_type = obj.get("type")
    if (
        isinstance(ev_type, str)
        and (
            ev_type.startswith("response.function_call_arguments.")
            or ev_type.startswith("response.custom_tool_call_input.")
        )
        and _namespace_missing_or_empty(obj)
    ):
        wire_name = obj.get("name")
        if isinstance(wire_name, str):
            found = ns_map.lookup(wire_name)
            if found is not None:
                orig_ns, orig_name = found
                obj["name"] = orig_name
                obj["namespace"] = orig_ns
                changed = True
    return changed


def _non_neg_int(raw: Any) -> int | None:
    if isinstance(raw, int) and not isinstance(raw, bool):
        return min(_MAX_I64, max(0, raw))
    return None


def _normalize_usage_object(usage: dict[str, Any]) -> bool:
    cache_read = _non_neg_int(usage.get("cache_read_input_tokens"))
    cache_creation_opt = _non_neg_int(usage.get("cache_creation_input_tokens"))
    has_anthropic_cache_fields = (
        cache_read is not None or cache_creation_opt is not None
    )
    cache_creation = cache_creation_opt or 0

    changed = False

    raw_input = _non_neg_int(usage.get("input_tokens"))
    if raw_input is not None:
        input_tokens = raw_input
        if usage.get("input_tokens") != input_tokens or isinstance(usage.get("input_tokens"), bool):
            usage["input_tokens"] = input_tokens
            changed = True
    else:
        fallback_input = _non_neg_int(usage.get("prompt_tokens"))
        input_tokens = fallback_input if fallback_input is not None else 0
        usage["input_tokens"] = input_tokens
        changed = True

    raw_output = _non_neg_int(usage.get("output_tokens"))
    if raw_output is not None:
        output_tokens = raw_output
        if usage.get("output_tokens") != output_tokens or isinstance(
            usage.get("output_tokens"), bool
        ):
            usage["output_tokens"] = output_tokens
            changed = True
    else:
        fallback_output = _non_neg_int(usage.get("completion_tokens"))
        output_tokens = fallback_output if fallback_output is not None else 0
        usage["output_tokens"] = output_tokens
        changed = True

    in_details = usage.get("input_tokens_details")
    if cache_read is not None or isinstance(in_details, dict):
        if not isinstance(in_details, dict):
            in_details = {}
            usage["input_tokens_details"] = in_details
            changed = True
        raw_cached = _non_neg_int(in_details.get("cached_tokens"))
        if raw_cached == 0 and cache_read is not None and cache_read > 0:
            cached_tokens = cache_read
            in_details["cached_tokens"] = cached_tokens
            changed = True
        elif raw_cached is not None:
            cached_tokens = raw_cached
            if in_details.get("cached_tokens") != cached_tokens or isinstance(
                in_details.get("cached_tokens"), bool
            ):
                in_details["cached_tokens"] = cached_tokens
                changed = True
        else:
            cached_tokens = cache_read if cache_read is not None else 0
            in_details["cached_tokens"] = cached_tokens
            changed = True
    else:
        cached_tokens = 0

    out_details = usage.get("output_tokens_details")
    if isinstance(out_details, dict):
        raw_reasoning = _non_neg_int(out_details.get("reasoning_tokens"))
        reasoning_tokens = raw_reasoning if raw_reasoning is not None else 0
        if out_details.get("reasoning_tokens") != reasoning_tokens or isinstance(
            out_details.get("reasoning_tokens"), bool
        ):
            out_details["reasoning_tokens"] = reasoning_tokens
            changed = True

    folded_split_cache = False
    if has_anthropic_cache_fields:
        folded = min(_MAX_I64, input_tokens + cached_tokens + cache_creation)
        if folded != input_tokens:
            input_tokens = folded
            usage["input_tokens"] = input_tokens
            changed = True
        folded_split_cache = True
    elif cached_tokens > input_tokens:
        input_tokens = min(_MAX_I64, input_tokens + cached_tokens)
        usage["input_tokens"] = input_tokens
        changed = True
        folded_split_cache = True

    sum_io = min(_MAX_I64, input_tokens + output_tokens)
    raw_total = _non_neg_int(usage.get("total_tokens"))
    total_tokens = raw_total if raw_total is not None else 0
    if folded_split_cache:
        if (total_tokens <= 0 or total_tokens < sum_io) and sum_io > 0:
            total_tokens = sum_io
    elif total_tokens <= 0 and sum_io > 0:
        total_tokens = sum_io
    elif (
        cached_tokens > 0
        and input_tokens >= cached_tokens
        and total_tokens == min(_MAX_I64, sum_io + cached_tokens)
    ):
        total_tokens = sum_io

    if usage.get("total_tokens") != total_tokens or isinstance(usage.get("total_tokens"), bool):
        usage["total_tokens"] = total_tokens
        changed = True

    return changed


def normalize_response_usage(val: Any) -> bool:
    if not isinstance(val, dict) or val.get("type") not in (
        "response.completed",
        "response.incomplete",
    ):
        return False
    response = val.get("response")
    if isinstance(response, dict) and isinstance(response.get("usage"), dict):
        usage = response["usage"]
    elif isinstance(val.get("usage"), dict):
        usage = val["usage"]
    else:
        return False
    return _normalize_usage_object(usage)


def normalize_non_sse_response_usage(val: Any) -> bool:
    if not isinstance(val, dict):
        return False
    usage = val.get("usage")
    if isinstance(usage, dict):
        return _normalize_usage_object(usage)
    response = val.get("response")
    if isinstance(response, dict) and isinstance(response.get("usage"), dict):
        return _normalize_usage_object(response["usage"])
    return False


def _rewrite_sse_event_frame(
    event_lines: list[bytes],
    ns_map: _NamespaceMap,
    separator: bytes,
) -> bytes:
    raw_joined = b"".join(event_lines)
    if (
        ns_map.is_empty()
        and b'"response.completed"' not in raw_joined
        and b'"response.incomplete"' not in raw_joined
    ):
        return raw_joined + separator
    non_data_lines: list[bytes] = []
    data_parts: list[bytes] = []
    for raw_line in event_lines:
        stripped = raw_line.rstrip(b"\r\n")
        if stripped.startswith(b"data:"):
            val = stripped[5:]
            if val.startswith(b" "):
                val = val[1:]
            data_parts.append(val)
        else:
            non_data_lines.append(raw_line)
    if not data_parts:
        return raw_joined + separator
    data_text = b"\n".join(data_parts).decode("utf-8", errors="replace")
    if data_text.strip() == "[DONE]":
        return raw_joined + separator
    try:
        parsed = json.loads(data_text)
    except ValueError:
        return raw_joined + separator
    if isinstance(parsed, dict):
        unflattened = _unflatten_response_payload(parsed, ns_map)
        usage_normalized = normalize_response_usage(parsed)
        if unflattened or usage_normalized:
            eol = b"\r\n" if any(line.endswith(b"\r\n") for line in event_lines) else b"\n"
            encoded = json.dumps(parsed, separators=(",", ":")).encode("utf-8")
            return b"".join(non_data_lines) + b"data: " + encoded + eol + separator
    return raw_joined + separator


def _has_bounded_error_content_length(headers: list[tuple[str, str]]) -> bool:
    found: int | None = None
    for hk, hv in headers:
        lk = hk.lower()
        if lk == "content-length":
            val = hv.strip()
            if not val.isascii() or not val.isdigit():
                return False
            parsed = int(val, 10)
            if found is not None and found != parsed:
                return False
            found = parsed
        elif lk == "transfer-encoding":
            return False
    return found is not None and 0 < found <= _MAX_ERROR_NORMALIZE_BYTES


def _extract_error_message(parsed: Any, raw_text: str) -> str:
    if isinstance(parsed, dict):
        err = parsed.get("error")
        nested_err = err.get("error") if isinstance(err, dict) else None
        candidates = (
            err.get("message") if isinstance(err, dict) else None,
            nested_err.get("message") if isinstance(nested_err, dict) else None,
            err if isinstance(err, str) else None,
            parsed.get("message"),
            parsed.get("detail"),
        )
        for candidate in candidates:
            if isinstance(candidate, str):
                trimmed = candidate.strip()
                if trimmed:
                    return trimmed
    trimmed = raw_text.strip()
    return trimmed if trimmed else "context length exceeded"


def normalize_context_overflow_error(status: int, body: bytes) -> bytes | None:
    if status not in (400, 413) or not body or len(body) > _MAX_ERROR_NORMALIZE_BYTES:
        return None

    try:
        parsed = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        parsed = None

    err_obj = parsed.get("error") if isinstance(parsed, dict) else None
    has_context_length_code = (
        isinstance(err_obj, dict) and err_obj.get("code") == "context_length_exceeded"
    )
    if status == 400 and has_context_length_code:
        return None

    raw_text = body.decode("utf-8", errors="replace")
    lower = raw_text.lower()
    is_overflow = has_context_length_code or any(
        needle in lower for needle in _CONTEXT_OVERFLOW_PATTERNS
    )
    if not is_overflow:
        return None

    message = _extract_error_message(parsed, raw_text)
    payload = {
        "error": {
            "message": message,
            "type": "invalid_request_error",
            "code": "context_length_exceeded",
        }
    }
    return json.dumps(payload, separators=(",", ":")).encode("utf-8")


def normalize_sse_context_overflow_error(status: int, body: bytes) -> bytes | None:
    if status not in (400, 413) or not body or len(body) > _MAX_ERROR_NORMALIZE_BYTES:
        return None

    data_events: list[bytes] = []
    current_data: list[bytes] = []
    for raw_line in body.splitlines():
        stripped = raw_line.rstrip(b"\r\n")
        if not stripped:
            if current_data:
                joined = b"\n".join(current_data)
                if joined.strip() != b"[DONE]":
                    data_events.append(joined)
                current_data.clear()
            continue
        if stripped.startswith(b"data:"):
            val = stripped[5:]
            if val.startswith(b" "):
                val = val[1:]
            current_data.append(val)
    if current_data:
        joined = b"\n".join(current_data)
        if joined.strip() != b"[DONE]":
            data_events.append(joined)

    for event_bytes in data_events:
        normalized = normalize_context_overflow_error(status, event_bytes)
        if normalized is not None:
            return normalized
        if status == 400:
            try:
                parsed = json.loads(event_bytes.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                parsed = None
            err_obj = parsed.get("error") if isinstance(parsed, dict) else None
            if isinstance(err_obj, dict) and err_obj.get("code") == "context_length_exceeded":
                message = _extract_error_message(
                    parsed, event_bytes.decode("utf-8", errors="replace")
                )
                payload = {
                    "error": {
                        "message": message,
                        "type": "invalid_request_error",
                        "code": "context_length_exceeded",
                    }
                }
                return json.dumps(payload, separators=(",", ":")).encode("utf-8")

    return normalize_context_overflow_error(status, body)


def _iter_bounded_sse_chunks(
    stream: Any, max_line_bytes: int = _MAX_SSE_EVENT_BYTES
) -> Any:
    limit = max(1, max_line_bytes + 1)
    while True:
        chunk = stream.readline(limit)
        if not chunk:
            break
        yield chunk


def _iter_prefixed_lines(
    prefix: bytes,
    rest_stream: Any,
    max_line_bytes: int = _MAX_SSE_EVENT_BYTES,
) -> Any:
    limit = max(1, max_line_bytes + 1)
    if prefix:
        buf = io.BytesIO(prefix)
        prev: bytes | None = None
        while True:
            chunk = buf.readline(limit)
            if not chunk:
                break
            if prev is not None:
                yield prev
            prev = chunk
        if prev is not None:
            if not prev.endswith(b"\n") and len(prev) < limit:
                rest_first = rest_stream.readline(limit - len(prev))
                yield prev + rest_first
            else:
                yield prev
    yield from _iter_bounded_sse_chunks(rest_stream, max_line_bytes=max_line_bytes)


def _stream_sse_chunks(
    chunk_iter: Any,
    write_chunk: Any,
    is_responses_post: bool,
    ns_map: _NamespaceMap,
    max_event_bytes: int = _MAX_SSE_EVENT_BYTES,
) -> None:
    event_lines: list[bytes] = []
    event_bytes = 0
    oversized_event = False
    in_oversized_line = False

    for chunk in chunk_iter:
        if not chunk:
            continue
        ended_with_newline = chunk.endswith(b"\n")

        if in_oversized_line:
            write_chunk(chunk)
            if ended_with_newline:
                in_oversized_line = False
            continue

        if ended_with_newline and chunk in (b"\n", b"\r\n"):
            if oversized_event:
                if event_lines:
                    write_chunk(b"".join(event_lines))
                    event_lines.clear()
                write_chunk(chunk)
                event_bytes = 0
                oversized_event = False
            elif event_lines:
                if is_responses_post:
                    write_chunk(_rewrite_sse_event_frame(event_lines, ns_map, chunk))
                else:
                    write_chunk(b"".join(event_lines) + chunk)
                event_lines.clear()
                event_bytes = 0
            else:
                write_chunk(chunk)
            continue

        if oversized_event:
            write_chunk(chunk)
            if not ended_with_newline:
                in_oversized_line = True
            continue

        if not ended_with_newline or event_bytes + len(chunk) > max_event_bytes:
            if event_lines:
                write_chunk(b"".join(event_lines))
                event_lines.clear()
            write_chunk(chunk)
            event_bytes = 0
            oversized_event = True
            if not ended_with_newline:
                in_oversized_line = True
            continue

        event_lines.append(chunk)
        event_bytes += len(chunk)

    if oversized_event:
        if event_lines:
            write_chunk(b"".join(event_lines))
            event_lines.clear()
    elif event_lines:
        sep = b"\n" if event_lines[-1].endswith(b"\n") else b"\n\n"
        if is_responses_post:
            write_chunk(_rewrite_sse_event_frame(event_lines, ns_map, sep))
        else:
            write_chunk(b"".join(event_lines) + sep)
        event_lines.clear()


class _NamespaceBridgeHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: tuple[str, int], bridge: RouterNamespaceBridge) -> None:
        self.bridge = bridge
        super().__init__(server_address, _NamespaceBridgeHandler)


class _PayloadTooLargeError(Exception):
    pass


class _NamespaceBridgeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args: Any) -> None:
        return

    def _send_json_error(self, code: int, message: str) -> None:
        payload = json.dumps({"error": {"message": message, "type": "bridge_error"}}).encode(
            "utf-8"
        )
        self.close_connection = True
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(payload)
            self.wfile.flush()
        except OSError:
            pass

    def _read_request_body(self) -> bytes:
        te = self.headers.get("Transfer-Encoding", "").strip()
        raw_lengths = [v.strip() for v in (self.headers.get_all("Content-Length") or []) if v.strip()]
        if len(set(raw_lengths)) > 1:
            raise ValueError("conflicting Content-Length headers")
        if te:
            if te.lower() != "chunked":
                raise ValueError("unsupported Transfer-Encoding")
            if raw_lengths:
                raise ValueError("conflicting Transfer-Encoding and Content-Length headers")
            chunks: list[bytes] = []
            total = 0
            while True:
                line = self.rfile.readline(4097)
                if not line:
                    raise ValueError("unexpected EOF in chunked request body")
                if len(line) > 4096 or not line.endswith(b"\n"):
                    raise ValueError("chunk size line too large")
                size_hex = line.strip().split(b";", 1)[0]
                if not size_hex:
                    raise ValueError("empty chunk size")
                size = int(size_hex, 16)
                if size < 0:
                    raise ValueError("negative chunk size")
                if size == 0:
                    trailer_bytes = 0
                    while True:
                        trailer = self.rfile.readline(16 * 1024 + 1)
                        if not trailer or trailer in (b"\r\n", b"\n"):
                            break
                        trailer_bytes += len(trailer)
                        if trailer_bytes > 16 * 1024:
                            raise ValueError("chunked trailer section too large")
                    break
                if size > _MAX_BRIDGE_BODY_BYTES - total:
                    raise _PayloadTooLargeError("request body exceeds 64 MiB limit")
                data = self.rfile.read(size)
                if len(data) != size:
                    raise ValueError("truncated chunked request body")
                total += len(data)
                chunks.append(data)
                crlf = self.rfile.readline(3)
                if crlf not in (b"\r\n", b"\n"):
                    raise ValueError("invalid chunk terminator")
            return b"".join(chunks)

        if not raw_lengths:
            return b""
        length = int(raw_lengths[0], 10)
        if length < 0:
            raise ValueError("negative Content-Length")
        if length > _MAX_BRIDGE_BODY_BYTES:
            raise _PayloadTooLargeError("request body exceeds 64 MiB limit")
        if length == 0:
            return b""
        body = self.rfile.read(length)
        if len(body) != length:
            raise ValueError("truncated request body")
        return body

    def _proxy(self, method: str) -> None:
        bridge: RouterNamespaceBridge = self.server.bridge  # type: ignore[attr-defined]
        if (
            not self.path
            or any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in self.path)
            or "#" in self.path
        ):
            self._send_json_error(400, "invalid request target")
            return
        if _path_has_traversal(self.path):
            self._send_json_error(400, "path traversal segments are not allowed")
            return

        try:
            req_body = self._read_request_body()
        except _PayloadTooLargeError as exc:
            self._send_json_error(413, str(exc))
            return
        except (ValueError, OSError) as exc:
            self._send_json_error(400, f"invalid request body: {exc}")
            return

        is_responses_post = method.upper() == "POST" and _is_responses_path(self.path)
        ns_map = _NamespaceMap()
        out_body = req_body
        body_rewritten = False
        if is_responses_post and req_body:
            try:
                parsed = json.loads(req_body.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                parsed = None
            if isinstance(parsed, dict):
                rewritten, ns_map = _flatten_request_payload(parsed)
                out_body = json.dumps(rewritten, separators=(",", ":")).encode("utf-8")
                body_rewritten = True

        upstream_url = bridge._build_upstream_url(self.path)
        config_lines = [f"url = {curl_quote(upstream_url)}"]
        if method == "HEAD":
            config_lines.append("nobody")
        else:
            config_lines.append(f"request = {curl_quote(method)}")
        config_lines.append('header = "Expect:"')

        has_content_type = False
        secrets: list[str] = []
        for hk, hv in self.headers.items():
            lower_k = hk.lower()
            if lower_k in ("authorization", "x-api-key", "api-key", "proxy-authorization"):
                val_stripped = hv.strip()
                if val_stripped:
                    secrets.append(val_stripped)
                if lower_k == "authorization" and val_stripped.lower().startswith("bearer "):
                    tok = val_stripped[7:].strip()
                    if tok:
                        secrets.append(tok)
            if lower_k in _STRIPPED_PROXY_REQ_HEADERS:
                continue
            if _contains_disallowed_header_control(hk) or _contains_disallowed_header_control(hv):
                continue
            if lower_k == "content-type":
                has_content_type = True
            header_spec = f"{hk};" if hv == "" else f"{hk}: {hv}"
            try:
                config_lines.append(f"header = {curl_quote(header_spec)}")
            except BridgeError:
                continue

        if body_rewritten and not has_content_type:
            config_lines.append('header = "Content-Type: application/json"')

        tmp_path: str | None = None
        proc: subprocess.Popen[bytes] | None = None
        try:
            if out_body:
                fd, tmp_path = tempfile.mkstemp(prefix="codex-ns-bridge-", suffix=".bin")
                try:
                    os.fchmod(fd, 0o600)
                except (OSError, AttributeError):
                    pass
                with os.fdopen(fd, "wb") as fh:
                    fh.write(out_body)
                config_lines.append(f"data-binary = {curl_quote('@' + tmp_path)}")

            config_bytes = ("\n".join(config_lines) + "\n").encode("utf-8")
            proto = (
                "=https"
                if bridge.upstream_base_url.lower().startswith("https://")
                else "=http"
            )
            argv = [
                "curl",
                "-q",
                "-sS",
                "-N",
                "--proto",
                proto,
                "--connect-timeout",
                "20",
                "--max-time",
                "900",
                "-D",
                "-",
                "-K",
                "-",
            ]
            proc = subprocess.Popen(
                argv,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            bridge._register_proc(proc)

            assert proc.stdin is not None
            assert proc.stdout is not None
            assert proc.stderr is not None

            try:
                proc.stdin.write(config_bytes)
                proc.stdin.close()
            except OSError:
                pass

            def _scrub(stderr_text: str) -> str:
                msg = sanitize_curl_error(
                    stderr_text,
                    upstream_url,
                    bridge.upstream_base_url,
                    secrets[0] if secrets else "",
                )
                for secret in secrets[1:]:
                    if secret:
                        msg = msg.replace(secret, "[REDACTED]")
                return msg

            status_code: int | None = None
            resp_headers: list[tuple[str, str]] = []
            while True:
                status_line = proc.stdout.readline()
                if not status_line:
                    stderr_text = proc.stderr.read().decode("utf-8", errors="replace")
                    proc.wait()
                    self._send_json_error(502, _scrub(stderr_text))
                    return
                parts = status_line.decode("latin-1").strip().split(None, 2)
                if len(parts) < 2 or not parts[0].upper().startswith("HTTP/"):
                    proc.terminate()
                    proc.wait()
                    self._send_json_error(502, "the router returned malformed HTTP headers")
                    return
                try:
                    code = int(parts[1])
                except ValueError:
                    proc.terminate()
                    proc.wait()
                    self._send_json_error(502, "the router returned an invalid HTTP status")
                    return
                reason_text = parts[2].strip() if len(parts) >= 3 else ""

                block_headers: list[tuple[str, str]] = []
                while True:
                    hline = proc.stdout.readline()
                    if not hline or hline in (b"\r\n", b"\n"):
                        break
                    decoded = hline.decode("latin-1").rstrip("\r\n")
                    if ":" in decoded:
                        k, v = decoded.split(":", 1)
                        block_headers.append((k.strip(), v.strip()))

                if (100 <= code < 200) or (
                    code == 200 and reason_text.lower() == "connection established"
                ):
                    continue
                status_code = code
                resp_headers = block_headers
                break

            connection_nominated: set[str] = set()
            content_type = ""
            raw_content_length: str | None = None
            for hk, hv in resp_headers:
                lk = hk.lower()
                if lk == "connection":
                    for tok in hv.split(","):
                        tok_clean = tok.strip().lower()
                        if tok_clean:
                            connection_nominated.add(tok_clean)
                elif lk == "content-type":
                    content_type = hv
                elif lk == "content-length":
                    raw_content_length = hv

            filtered_headers: list[tuple[str, str]] = []
            for hk, hv in resp_headers:
                lk = hk.lower()
                if _contains_disallowed_header_control(hk) or _contains_disallowed_header_control(
                    hv
                ):
                    continue
                if lk in _STRIPPED_PROXY_RESP_HEADERS or lk in connection_nominated:
                    continue
                filtered_headers.append((hk, hv))

            self.close_connection = True
            is_sse = "text/event-stream" in content_type.lower()

            if method == "HEAD" or status_code in (204, 304):
                self.send_response(status_code)
                for hk, hv in filtered_headers:
                    self.send_header(hk, hv)
                if method == "HEAD":
                    self.send_header("Content-Length", raw_content_length or "0")
                self.send_header("Connection", "close")
                self.end_headers()
                proc.wait()
                return

            def stream_sse_lines(chunk_iter: Any) -> None:
                self.send_response(status_code)
                for hk, hv in filtered_headers:
                    self.send_header(hk, hv)
                self.send_header("Transfer-Encoding", "chunked")
                self.send_header("Connection", "close")
                self.end_headers()

                def write_chunk(chunk: bytes) -> None:
                    if not chunk:
                        return
                    self.wfile.write(f"{len(chunk):x}\r\n".encode("ascii") + chunk + b"\r\n")
                    self.wfile.flush()

                _stream_sse_chunks(
                    chunk_iter,
                    write_chunk,
                    is_responses_post,
                    ns_map,
                    max_event_bytes=_MAX_SSE_EVENT_BYTES,
                )

            should_buffer_sse_error = (
                is_sse
                and is_responses_post
                and status_code in (400, 413)
                and _has_bounded_error_content_length(resp_headers)
            )

            if is_sse and not should_buffer_sse_error:
                if is_responses_post and status_code in (400, 413):
                    prefix = proc.stdout.read(_MAX_ERROR_NORMALIZE_BYTES + 1)
                    if len(prefix) <= _MAX_ERROR_NORMALIZE_BYTES:
                        rc = proc.wait()
                        normalized_err = normalize_sse_context_overflow_error(status_code, prefix)
                        if normalized_err is not None:
                            self.send_response(400, "Bad Request")
                            self.send_header("Content-Type", "application/json")
                            self.send_header("Content-Length", str(len(normalized_err)))
                            self.send_header("Connection", "close")
                            self.end_headers()
                            self.wfile.write(normalized_err)
                            self.wfile.flush()
                            return
                        if rc != 0 and not prefix:
                            stderr_text = proc.stderr.read().decode("utf-8", errors="replace")
                            self._send_json_error(502, _scrub(stderr_text))
                            return
                        stream_sse_lines(_iter_bounded_sse_chunks(io.BytesIO(prefix)))
                        if rc == 0:
                            self.wfile.write(b"0\r\n\r\n")
                            self.wfile.flush()
                        return
                    stream_sse_lines(_iter_prefixed_lines(prefix, proc.stdout))
                    rc = proc.wait()
                    if rc == 0:
                        self.wfile.write(b"0\r\n\r\n")
                        self.wfile.flush()
                    return

                stream_sse_lines(_iter_bounded_sse_chunks(proc.stdout))
                rc = proc.wait()
                if rc == 0:
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                return

            resp_body = proc.stdout.read(_MAX_BRIDGE_BODY_BYTES + 1)
            rc = proc.wait()
            if len(resp_body) > _MAX_BRIDGE_BODY_BYTES:
                self._send_json_error(502, "upstream response body exceeded 64 MiB limit")
                return
            if rc != 0 and not resp_body:
                stderr_text = proc.stderr.read().decode("utf-8", errors="replace")
                self._send_json_error(502, _scrub(stderr_text))
                return

            if is_responses_post and status_code in (400, 413):
                normalized_err = (
                    normalize_sse_context_overflow_error(status_code, resp_body)
                    if is_sse
                    else normalize_context_overflow_error(status_code, resp_body)
                )
                if normalized_err is not None:
                    self.send_response(400, "Bad Request")
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(normalized_err)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(normalized_err)
                    self.wfile.flush()
                    return

            if is_sse:
                stream_sse_lines(_iter_bounded_sse_chunks(io.BytesIO(resp_body)))
                if rc == 0:
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                return

            if (
                is_responses_post
                and resp_body
                and ("json" in content_type.lower() or resp_body.lstrip().startswith(b"{"))
                and (not ns_map.is_empty() or 200 <= status_code < 300)
            ):
                try:
                    parsed_resp = json.loads(resp_body.decode("utf-8"))
                except (UnicodeDecodeError, ValueError):
                    parsed_resp = None
                if isinstance(parsed_resp, dict):
                    changed = False
                    if not ns_map.is_empty() and _unflatten_response_payload(parsed_resp, ns_map):
                        changed = True
                    if 200 <= status_code < 300 and normalize_non_sse_response_usage(parsed_resp):
                        changed = True
                    if changed:
                        resp_body = json.dumps(parsed_resp, separators=(",", ":")).encode("utf-8")

            self.send_response(status_code)
            for hk, hv in filtered_headers:
                self.send_header(hk, hv)
            self.send_header("Content-Length", str(len(resp_body)))
            self.send_header("Connection", "close")
            self.end_headers()
            if resp_body:
                self.wfile.write(resp_body)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            if proc is not None and proc.poll() is None:
                try:
                    proc.terminate()
                except OSError:
                    pass
        finally:
            if proc is not None:
                bridge._unregister_proc(proc)
                if proc.poll() is None:
                    try:
                        proc.kill()
                        proc.wait(timeout=1.0)
                    except (OSError, subprocess.SubprocessError):
                        pass
            if tmp_path is not None:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    def do_GET(self) -> None:
        self._proxy("GET")

    def do_POST(self) -> None:
        self._proxy("POST")

    def do_PUT(self) -> None:
        self._proxy("PUT")

    def do_PATCH(self) -> None:
        self._proxy("PATCH")

    def do_DELETE(self) -> None:
        self._proxy("DELETE")

    def do_OPTIONS(self) -> None:
        self._proxy("OPTIONS")

    def do_HEAD(self) -> None:
        self._proxy("HEAD")


class RouterNamespaceBridge:
    """Loopback HTTP proxy translating Responses API `type: \"namespace\"` tools for routers."""

    def __init__(self, upstream_base_url: str) -> None:
        self.upstream_base_url = validate_base_url(upstream_base_url)
        parts = urlsplit(self.upstream_base_url)
        self._upstream_origin = f"{parts.scheme}://{parts.netloc}"
        self._base_path = parts.path.rstrip("/")
        self._procs_lock = threading.Lock()
        self._active_procs: set[subprocess.Popen[bytes]] = set()
        self._closed = False
        self._server = _NamespaceBridgeHTTPServer(("127.0.0.1", 0), self)
        self.port = int(self._server.server_address[1])
        self.local_base_url = f"http://127.0.0.1:{self.port}{self._base_path}"
        self._thread = threading.Thread(
            target=self._server.serve_forever,
            name="codex-router-ns-bridge",
            daemon=True,
        )
        self._thread.start()

    @classmethod
    def start(cls, upstream_base_url: str) -> RouterNamespaceBridge:
        return cls(upstream_base_url)

    def _build_upstream_url(self, request_path: str) -> str:
        path_only, sep, query = request_path.partition("?")
        if not path_only.startswith("/"):
            path_only = "/" + path_only
        if self._base_path:
            if path_only == self._base_path or path_only.startswith(self._base_path + "/"):
                target_path = path_only
            else:
                target_path = self._base_path + path_only
        else:
            target_path = path_only
        return f"{self._upstream_origin}{target_path}{sep}{query}"

    def _register_proc(self, proc: subprocess.Popen[bytes]) -> None:
        with self._procs_lock:
            if self._closed:
                try:
                    proc.terminate()
                except OSError:
                    pass
                return
            self._active_procs.add(proc)

    def _unregister_proc(self, proc: subprocess.Popen[bytes]) -> None:
        with self._procs_lock:
            self._active_procs.discard(proc)

    def is_running(self) -> bool:
        return not self._closed and self._thread.is_alive()

    def shutdown(self) -> None:
        with self._procs_lock:
            if self._closed:
                return
            self._closed = True
            procs = list(self._active_procs)
            self._active_procs.clear()
        for proc in procs:
            if proc.poll() is None:
                try:
                    proc.terminate()
                except OSError:
                    pass
        try:
            self._server.shutdown()
        except Exception:
            pass
        try:
            self._server.server_close()
        except Exception:
            pass
        if self._thread.is_alive():
            self._thread.join(timeout=1.0)

    def close(self) -> None:
        self.shutdown()

    def __enter__(self) -> RouterNamespaceBridge:
        return self

    def __exit__(self, *_args: Any) -> None:
        self.shutdown()


def _cleanup_provider_bridge_ref(ref: weakref.ReferenceType[ProviderBridge]) -> None:
    inst = ref()
    if inst is not None:
        inst.shutdown_bridge()


def _normalize_base_url_for_compare(raw: str) -> str:
    trimmed = raw.strip()
    scheme_sep = trimmed.find("://")
    if scheme_sep < 0:
        return trimmed.rstrip("/")
    after_scheme = scheme_sep + 3
    authority_end = len(trimmed)
    for sep in ("/", "?", "#"):
        idx = trimmed.find(sep, after_scheme)
        if idx >= 0:
            authority_end = min(authority_end, idx)
    scheme_and_authority = trimmed[:authority_end].lower()
    path_and_tail = trimmed[authority_end:].rstrip("/")
    return f"{scheme_and_authority}{path_and_tail}"


def resolve_provider_query_credentials(
    configured_base: str,
    requested_base: str | None,
    explicit_key: str | None,
    stored_key: str | None,
) -> tuple[str, str]:
    supplied_base = requested_base.strip() if isinstance(requested_base, str) else ""
    base = supplied_base or configured_base.strip()
    key_override = explicit_key.strip() if isinstance(explicit_key, str) else ""
    if key_override:
        return base, key_override
    if supplied_base and (
        _normalize_base_url_for_compare(supplied_base)
        != _normalize_base_url_for_compare(configured_base)
    ):
        raise BridgeError("invalid_input", "custom base_url requires an explicit api_key")
    stored = stored_key.strip() if isinstance(stored_key, str) else ""
    if not stored:
        raise BridgeError("invalid_input", "no API key is stored")
    return base, stored


class ProviderBridge:
    """Python twin of the Rust provider commands, state kept in `desktop-provider.json`."""

    def __init__(self, codex_home: Path, gate: bool, base_url: str | None) -> None:
        self.path = codex_home / "desktop-provider.json"
        self.gate = gate
        self.base_url = (base_url or DEFAULT_BASE_URL).rstrip("/")
        self.lock = threading.Lock()
        self._bridge_lock = threading.Lock()
        self._bridge: RouterNamespaceBridge | None = None
        self._bridge_upstream: str | None = None
        atexit.register(_cleanup_provider_bridge_ref, weakref.ref(self))

    def _ensure_bridge(self, upstream_base_url: str) -> str:
        normalized = validate_base_url(upstream_base_url)
        with self._bridge_lock:
            if self._bridge is not None:
                if self._bridge_upstream == normalized and self._bridge.is_running():
                    return self._bridge.local_base_url
                stale = self._bridge
                self._bridge = None
                self._bridge_upstream = None
                stale.shutdown()
            bridge = RouterNamespaceBridge.start(normalized)
            self._bridge = bridge
            self._bridge_upstream = normalized
            return bridge.local_base_url

    def shutdown_bridge(self) -> None:
        with self._bridge_lock:
            bridge = self._bridge
            self._bridge = None
            self._bridge_upstream = None
        if bridge is not None:
            bridge.shutdown()

    def close(self) -> None:
        self.shutdown_bridge()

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
        raw_model = data.get("model")
        model = raw_model.strip() if isinstance(raw_model, str) and raw_model.strip() else None
        file_ctx = (
            _resolve_model_context_window(model, _positive_context_window(data.get("contextLength")))
            if model is not None
            else _positive_context_window(data.get("contextLength"))
        )
        ctx = (env_ctx if env_ctx is not None else file_ctx) if key else None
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
        raw_model = data.get("model")
        model = raw_model.strip() if isinstance(raw_model, str) and raw_model.strip() else None
        file_ctx = (
            _resolve_model_context_window(model, _positive_context_window(data.get("contextLength")))
            if model is not None
            else _positive_context_window(data.get("contextLength"))
        )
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

    def ensure_model_in_router_catalog(
        self, model: str, context_length: int | None
    ) -> Path | None:
        if not self.gate:
            return None
        slug = model.strip()
        if not slug or "\x00" in slug:
            return None
        data = self._read()
        auto_pct = _normalize_auto_compact_percent(data.get("autoCompactPercent"))
        target = self._catalog_path()
        entries = self._read_existing_catalog_entries(target)
        changed = False
        found = False
        for entry in entries:
            if str(entry.get("slug") or "").strip() == slug:
                found = True
                if _refresh_catalog_entry_metadata(entry, slug, context_length, auto_pct):
                    changed = True
                break
        if not found:
            entries.append(
                _build_catalog_model_entry(
                    slug=slug,
                    owned_by=None,
                    context_length=context_length,
                    priority=len(entries),
                    auto_compact_percent=auto_pct,
                )
            )
            changed = True
        if not changed and target.exists():
            return target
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
        requested_ctx = _resolve_model_context_window(
            slug, _positive_context_window(data.get("contextLength"))
        )
        target = self._catalog_path()
        entries = self._read_existing_catalog_entries(target)
        changed = not target.exists()
        found = False
        for entry in entries:
            entry_slug = str(entry.get("slug") or "").strip()
            if not entry_slug:
                continue
            if entry_slug == slug:
                found = True
                ctx_override = requested_ctx
            else:
                ctx_override = None
            if _refresh_catalog_entry_metadata(entry, entry_slug, ctx_override, auto_pct):
                changed = True
        if not found:
            entries.append(
                _build_catalog_model_entry(
                    slug=slug,
                    owned_by=None,
                    context_length=requested_ctx,
                    priority=len(entries),
                    auto_compact_percent=auto_pct,
                )
            )
            changed = True
        if changed:
            try:
                self._write_catalog_entries(target, entries)
            except OSError:
                return None
        return target

    def engine_args(self, extended: bool = True) -> list[str]:
        multi_agent_v2_configured = ensure_default_multi_agent_v2_config(self.path.parent)
        key = self.stored_key()
        if not self.gate or not key:
            if not extended:
                return []
            args = list(desktop_permission_profile_overrides(self.path.parent))
            if not multi_agent_v2_configured:
                args.extend(["-c", "features.multi_agent_v2=true"])
            return args
        data = self._read()
        raw_id = str(data.get("provider") or "router")
        pid = re.sub(r"[^A-Za-z0-9_-]", "_", raw_id) or "router"
        name = str(data.get("name") or "Mesosfer Router")
        base = (str(data.get("baseUrl") or self.base_url).strip() or self.base_url).rstrip("/")
        try:
            wire_base = self._ensure_bridge(base)
        except Exception as exc:
            sys.stderr.write(f"[router-bridge] failed to start RouterNamespaceBridge ({exc}); using direct base_url\n")
            wire_base = base
        model = str(data.get("model") or "").strip()
        args = [
            "-c",
            f"model_provider={json.dumps(pid)}",
            "-c",
            f"model_providers.{pid}.name={json.dumps(name)}",
            "-c",
            f"model_providers.{pid}.base_url={json.dumps(wire_base)}",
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
            args.extend(desktop_permission_profile_overrides(self.path.parent))
            catalog_path = self.ensure_router_catalog_for_spawn()
            if catalog_path is not None:
                args.extend(["-c", f"model_catalog_json={json.dumps(str(catalog_path))}"])
        if not multi_agent_v2_configured and extended:
            args.extend(["-c", "features.multi_agent_v2=true"])
        return args

    def engine_env(self) -> dict[str, str]:
        key = self.stored_key()
        if not self.gate or not key:
            return {}
        data = self._read()
        base = (str(data.get("baseUrl") or self.base_url).strip() or self.base_url).rstrip("/")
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
                raw_base = args.get("baseUrl")
                raw_key = args.get("apiKey")
                base, key = resolve_provider_query_credentials(
                    self.status()["baseUrl"],
                    str(raw_base) if raw_base is not None else None,
                    str(raw_key) if raw_key is not None else None,
                    self.stored_key(),
                )
                models = fetch_models(base, key)
                if self.gate:
                    self.sync_router_catalog(models)
                return models
            if cmd == "provider_list_web_models":
                raw_base = args.get("baseUrl")
                raw_key = args.get("apiKey")
                base, key = resolve_provider_query_credentials(
                    self.status()["baseUrl"],
                    str(raw_base) if raw_base is not None else None,
                    str(raw_key) if raw_key is not None else None,
                    self.stored_key(),
                )
                return fetch_web_models(base, key)
            if cmd == "provider_login":
                base = validate_base_url(self.status()["baseUrl"])
                with self._bridge_lock:
                    stale = (
                        self._bridge
                        if self._bridge is not None and self._bridge_upstream != base
                        else None
                    )
                    if stale is not None:
                        self._bridge = None
                        self._bridge_upstream = None
                if stale is not None:
                    stale.shutdown()
                key = str(args.get("apiKey") or "").strip()
                models = fetch_models(base, key)
                data = self._read()
                data.update({"baseUrl": base, "apiKey": key, "model": models[0]["id"]})
                ctx = _resolve_model_context_window(
                    models[0]["id"], _positive_context_window(models[0].get("contextLength"))
                )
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
                self.shutdown_bridge()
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
                ctx = _resolve_model_context_window(
                    model, _positive_context_window(args.get("contextLength"))
                )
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
                if self.gate:
                    self.ensure_model_in_router_catalog(model, ctx)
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
                if self.gate:
                    target = self._catalog_path()
                    if target.is_file():
                        entries = self._read_existing_catalog_entries(target)
                        changed = False
                        for entry in entries:
                            entry_slug = str(entry.get("slug") or "").strip()
                            if entry_slug and _refresh_catalog_entry_metadata(
                                entry, entry_slug, None, raw_pct
                            ):
                                changed = True
                        if changed:
                            try:
                                self._write_catalog_entries(target, entries)
                            except OSError:
                                pass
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
