"""Deterministic plugins/skills/MCP fixture for fake-codex-server.py.

Serves plugin/list, plugin/installed, plugin/read, plugin/install, plugin/uninstall,
skills/list, skills/config/write, mcpServerStatus/list, mcpServer/oauth/login,
mcpServer/tool/call, mcpServer/resource/read,
marketplace/add, marketplace/remove, marketplace/upgrade, config/mcpServer/reload,
and fs/{readFile,readDirectory,writeFile,createDirectory,getMetadata,remove,copy,watch,unwatch} (reads allowed in $CODEX_HOME + allowed_read_roots; writes allowed in $CODEX_HOME + allowed_write_roots),
plus config/value/write and config/read helpers.
State lives in `state["plugins"]` so install/uninstall/enable/disable/toggle persist
in state.json.

Fixture contents (marketplace `openai-api-curated`, 13 plugins):
  skills-only : notes-helper, docs-writer, code-review-kit, data-viz (no prompts),
                terraform-helper (install always fails -> error banner proof)
  mcp ok      : github-mcp (pre-installed), sentry-mcp
  mcp OAuth   : linear-mcp (authStatus notLoggedIn until mcpServer/oauth/login)
  mixed       : figma-bundle (apps+mcp+skills), calendar-plus (apps+skills),
                sec-scanner (skills+mcp)
  apps-only   : slack-connector, gmail-connector  -> must be HIDDEN by the UI
"""

from __future__ import annotations

import base64
import binascii
import copy
import json
import os
import re
import shutil
import threading
import time
from pathlib import Path
from typing import Any, Callable

MARKETPLACE = "openai-api-curated"
RESERVED_MARKETPLACES = {"openai-curated"}

_BUILTIN_MCP_SERVERS: dict[str, dict[str, Any]] = {
    "github": {
        "serverInfo": {
            "name": "github",
            "title": "GitHub MCP",
            "version": "1.2.0",
            "description": "Query repositories, issues, and pull requests.",
            "icons": None,
            "websiteUrl": "https://example.com/github-mcp",
        },
        "tools": {
            "search": {
                "name": "search",
                "title": "Search GitHub",
                "description": "Search repositories, issues, and pull requests.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Search query string"},
                        "limit": {"type": "integer", "description": "Maximum items to return"},
                    },
                    "required": ["query"],
                },
            },
            "get": {
                "name": "get",
                "title": "Get GitHub Entity",
                "description": "Retrieve a GitHub issue, pull request, or repository by identifier.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string", "description": "Entity identifier (e.g. #412)"},
                    },
                    "required": ["id"],
                },
            },
        },
        "resources": [
            {
                "uri": "github://openai/codex/README.md",
                "name": "README.md",
                "title": "Repository README",
                "description": "Overview and build notes for openai/codex",
                "mimeType": "text/markdown",
            },
            {
                "uri": "github://openai/codex/secrets/ci-env.json",
                "name": "ci-env.json",
                "title": "CI Environment Sample",
                "description": "Sample CI configuration containing synthetic fixture credentials",
                "mimeType": "application/json",
            },
        ],
        "resourceTemplates": [
            {
                "uriTemplate": "github://{owner}/{repo}/issues/{number}",
                "name": "github_issue",
                "title": "GitHub Issue",
                "description": "Read a specific GitHub issue payload",
                "mimeType": "application/json",
            }
        ],
    },
    "linear": {
        "serverInfo": {
            "name": "linear",
            "title": "Linear MCP",
            "version": "1.2.0",
            "description": "Search and inspect Linear issues.",
            "icons": None,
            "websiteUrl": "https://example.com/linear-mcp",
        },
        "tools": {
            "search": {
                "name": "search",
                "title": "Search Linear",
                "description": "Search Linear issues and projects.",
                "inputSchema": {
                    "type": "object",
                    "properties": {"query": {"type": "string", "description": "Search query"}},
                    "required": ["query"],
                },
            },
            "get": {
                "name": "get",
                "title": "Get Linear Issue",
                "description": "Fetch details for a Linear issue.",
                "inputSchema": {
                    "type": "object",
                    "properties": {"id": {"type": "string", "description": "Issue key"}},
                    "required": ["id"],
                },
            },
        },
        "resources": [
            {
                "uri": "linear://team/ENG/backlog",
                "name": "ENG backlog",
                "title": "Engineering Backlog",
                "description": "Active Linear backlog items",
                "mimeType": "application/json",
            }
        ],
        "resourceTemplates": [
            {
                "uriTemplate": "linear://issues/{issueId}",
                "name": "linear_issue",
                "title": "Linear Issue",
                "description": "Read a Linear issue by key",
                "mimeType": "application/json",
            }
        ],
    },
    "sentry": {
        "serverInfo": {
            "name": "sentry",
            "title": "Sentry MCP",
            "version": "1.2.0",
            "description": "Inspect Sentry issues and release health.",
            "icons": None,
            "websiteUrl": "https://example.com/sentry-mcp",
        },
        "tools": {
            "search": {
                "name": "search",
                "title": "Search Sentry",
                "description": "Search Sentry issues.",
                "inputSchema": {
                    "type": "object",
                    "properties": {"query": {"type": "string"}},
                    "required": ["query"],
                },
            },
            "get": {
                "name": "get",
                "title": "Get Sentry Issue",
                "description": "Get details for a Sentry issue.",
                "inputSchema": {
                    "type": "object",
                    "properties": {"id": {"type": "string"}},
                    "required": ["id"],
                },
            },
        },
        "resources": [
            {
                "uri": "sentry://projects/desktop/issues",
                "name": "desktop issues",
                "title": "Desktop Error Summary",
                "description": "Recent Sentry error digests",
                "mimeType": "application/json",
            }
        ],
        "resourceTemplates": [
            {
                "uriTemplate": "sentry://issues/{issueId}",
                "name": "sentry_issue",
                "title": "Sentry Issue",
                "description": "Read a Sentry issue event",
                "mimeType": "application/json",
            }
        ],
    },
    "figma": {
        "serverInfo": {
            "name": "figma",
            "title": "Figma MCP",
            "version": "1.2.0",
            "description": "Read design frames and tokens.",
            "icons": None,
            "websiteUrl": "https://example.com/figma-bundle",
        },
        "tools": {
            "search": {
                "name": "search",
                "title": "Search Figma",
                "description": "Search Figma files and components.",
                "inputSchema": {
                    "type": "object",
                    "properties": {"query": {"type": "string"}},
                    "required": ["query"],
                },
            },
            "get": {
                "name": "get",
                "title": "Get Figma Frame",
                "description": "Get metadata for a Figma frame.",
                "inputSchema": {
                    "type": "object",
                    "properties": {"id": {"type": "string"}},
                    "required": ["id"],
                },
            },
        },
        "resources": [
            {
                "uri": "figma://files/codex-shell/frames",
                "name": "codex-shell frames",
                "title": "Codex Shell Frames",
                "description": "Design frames and surface tokens",
                "mimeType": "application/json",
            }
        ],
        "resourceTemplates": [
            {
                "uriTemplate": "figma://files/{fileKey}/nodes/{nodeId}",
                "name": "figma_node",
                "title": "Figma Node",
                "description": "Inspect a Figma node",
                "mimeType": "application/json",
            }
        ],
    },
    "semgrep": {
        "serverInfo": {
            "name": "semgrep",
            "title": "Semgrep MCP",
            "version": "1.2.0",
            "description": "Run static analysis rules and inspect findings.",
            "icons": None,
            "websiteUrl": "https://example.com/sec-scanner",
        },
        "tools": {
            "search": {
                "name": "search",
                "title": "Search Semgrep Findings",
                "description": "Search static analysis findings.",
                "inputSchema": {
                    "type": "object",
                    "properties": {"query": {"type": "string"}},
                    "required": ["query"],
                },
            },
            "get": {
                "name": "get",
                "title": "Get Semgrep Finding",
                "description": "Fetch full rule context for a finding.",
                "inputSchema": {
                    "type": "object",
                    "properties": {"id": {"type": "string"}},
                    "required": ["id"],
                },
            },
        },
        "resources": [
            {
                "uri": "semgrep://scans/latest/findings",
                "name": "latest findings",
                "title": "Latest Semgrep Findings",
                "description": "Most recent static analysis findings",
                "mimeType": "application/json",
            }
        ],
        "resourceTemplates": [
            {
                "uriTemplate": "semgrep://rules/{ruleId}",
                "name": "semgrep_rule",
                "title": "Semgrep Rule",
                "description": "Inspect a Semgrep rule definition",
                "mimeType": "application/json",
            }
        ],
    },
}


class RpcInvalidRequestError(Exception):
    """Error mapped to JSON-RPC -32600 (Invalid Request) with optional `data`."""

    def __init__(self, message: str, data: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.data = data


def _config_validation_error(message: str) -> RpcInvalidRequestError:
    return RpcInvalidRequestError(
        message,
        data={"config_write_error_code": "configValidationError"},
    )


def _deep_merge_dicts(base: dict[str, Any], overlay: dict[str, Any]) -> dict[str, Any]:
    merged = copy.deepcopy(base)
    for key, val in overlay.items():
        if isinstance(val, dict) and isinstance(merged.get(key), dict):
            merged[key] = _deep_merge_dicts(merged[key], val)
        else:
            merged[key] = copy.deepcopy(val)
    return merged


def _parse_key_path(key_path: str) -> list[str]:
    """Match Rust app-server `parse_key_path` (supports quoted segments & escapes)."""
    if not isinstance(key_path, str) or not key_path.strip():
        raise _config_validation_error("keyPath must not be empty")

    segments: list[str] = []
    segment: list[str] = []
    quoted = False
    i = 0
    n = len(key_path)

    while i < n:
        ch = key_path[i]
        i += 1
        if ch == '"' and not segment and not quoted:
            quoted = True
        elif ch == '"' and quoted:
            quoted = False
        elif ch == "\\" and quoted:
            if i >= n:
                raise _config_validation_error("unterminated escape in keyPath")
            segment.append(key_path[i])
            i += 1
        elif ch == "." and not quoted:
            if not segment:
                raise _config_validation_error("keyPath segments must not be empty")
            segments.append("".join(segment))
            segment = []
        elif ch == '"':
            raise _config_validation_error("invalid quoted keyPath segment")
        else:
            segment.append(ch)

    if quoted:
        raise _config_validation_error("unterminated quoted keyPath segment")
    if not segment:
        raise _config_validation_error("keyPath segments must not be empty")

    segments.append("".join(segment))
    return segments


def _parse_skill_frontmatter(text: str, default_name: str) -> tuple[str, str]:
    """Parse simple YAML frontmatter (`name:`, `description:`) from a SKILL.md file."""
    name = default_name
    description = ""
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return name, description

    fm_lines: list[str] = []
    closed = False
    for line in lines[1:]:
        if line.strip() == "---":
            closed = True
            break
        fm_lines.append(line)
    if not closed:
        return name, description

    i = 0
    while i < len(fm_lines):
        raw_line = fm_lines[i]
        stripped = raw_line.strip()
        i += 1
        if not stripped or stripped.startswith("#") or ":" not in stripped:
            continue
        if raw_line[0].isspace():
            continue
        key, _, val = stripped.partition(":")
        key = key.strip()
        val = val.strip()
        if val in ("|", ">", "|-", ">-"):
            block: list[str] = []
            while i < len(fm_lines) and (not fm_lines[i].strip() or fm_lines[i][0].isspace()):
                block.append(fm_lines[i].strip())
                i += 1
            val = " ".join(part for part in block if part)
        elif len(val) >= 2 and (
            (val[0] == '"' and val[-1] == '"') or (val[0] == "'" and val[-1] == "'")
        ):
            quote = val[0]
            val = val[1:-1]
            if quote == '"':
                val = val.replace('\\"', '"').replace("\\\\", "\\")
        if key == "name" and val:
            name = val
        elif key == "description":
            description = val
    return name, description


_BRAND_COLOR_RE = re.compile(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$")
_UNQUOTED_HEX_COLOR_RE = re.compile(r"^(#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}))(?:\s|$)")
_BLOCK_SCALAR_RE = re.compile(r"^([|>])([+-]?\d*|\d*[+-]?)(?:\s+#.*)?$")


def _line_indent(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def _strip_unquoted_yaml_comment(val: str) -> str:
    for idx, ch in enumerate(val):
        if ch == "#" and (idx == 0 or val[idx - 1].isspace()):
            return val[:idx].rstrip()
    return val.rstrip()


def _split_yaml_key_val(stripped: str) -> tuple[str, str] | None:
    if not stripped or stripped.startswith("#"):
        return None
    if stripped[0] in ('"', "'"):
        quote = stripped[0]
        pos = 1
        out: list[str] = []
        while pos < len(stripped):
            ch = stripped[pos]
            if quote == '"' and ch == "\\" and pos + 1 < len(stripped):
                out.append(stripped[pos + 1])
                pos += 2
                continue
            if quote == "'" and ch == "'" and pos + 1 < len(stripped) and stripped[pos + 1] == "'":
                out.append("'")
                pos += 2
                continue
            if ch == quote:
                rest = stripped[pos + 1 :].lstrip()
                if rest.startswith(":") and (len(rest) == 1 or rest[1].isspace()):
                    return "".join(out), rest[1:].strip()
                return None
            out.append(ch)
            pos += 1
        return None
    for idx, ch in enumerate(stripped):
        if ch == ":" and (idx + 1 == len(stripped) or stripped[idx + 1].isspace()):
            key = stripped[:idx].strip()
            if key:
                return key, stripped[idx + 1 :].strip()
            return None
    return None


def _parse_yaml_quoted_scalar(
    lines: list[str], next_idx: int, raw_val: str
) -> tuple[str, int]:
    quote = raw_val[0]
    s = raw_val[1:]
    pos = 0
    out: list[str] = []
    idx = next_idx
    simple_escapes = {
        '"': '"',
        "\\": "\\",
        "/": "/",
        "n": "\n",
        "r": "\r",
        "t": "\t",
        "b": "\b",
        "f": "\f",
        "0": "\0",
    }
    while True:
        while pos < len(s):
            ch = s[pos]
            if quote == '"':
                if ch == '"':
                    return "".join(out), idx
                if ch == "\\":
                    if pos + 1 >= len(s):
                        if idx >= len(lines):
                            return "".join(out), idx
                        s = lines[idx].lstrip()
                        pos = 0
                        idx += 1
                        continue
                    nxt = s[pos + 1]
                    if nxt in simple_escapes:
                        out.append(simple_escapes[nxt])
                        pos += 2
                    elif nxt == "u" and pos + 6 <= len(s):
                        hex_digits = s[pos + 2 : pos + 6]
                        try:
                            out.append(chr(int(hex_digits, 16)))
                            pos += 6
                        except ValueError:
                            out.append(nxt)
                            pos += 2
                    elif nxt == "x" and pos + 4 <= len(s):
                        hex_digits = s[pos + 2 : pos + 4]
                        try:
                            out.append(chr(int(hex_digits, 16)))
                            pos += 4
                        except ValueError:
                            out.append(nxt)
                            pos += 2
                    else:
                        out.append(nxt)
                        pos += 2
                    continue
                out.append(ch)
                pos += 1
            else:
                if ch == "'":
                    if pos + 1 < len(s) and s[pos + 1] == "'":
                        out.append("'")
                        pos += 2
                        continue
                    return "".join(out), idx
                out.append(ch)
                pos += 1
        if idx >= len(lines):
            return "".join(out), idx
        next_line = lines[idx]
        idx += 1
        if not next_line.strip():
            out.append("\n")
            s = ""
        else:
            if out and not out[-1].endswith(("\n", " ")):
                out.append(" ")
            s = next_line.lstrip()
        pos = 0


def _next_nonempty_yaml_indent(lines: list[str], idx: int) -> int:
    j = idx
    while j < len(lines):
        stripped = lines[j].strip()
        if stripped and not stripped.startswith("#"):
            return _line_indent(lines[j])
        if stripped.startswith("#"):
            return _line_indent(lines[j])
        j += 1
    return -1


def _parse_yaml_scalar_value(
    lines: list[str],
    next_idx: int,
    raw_val: str,
    key_indent: int,
    *,
    allow_hex: bool = False,
) -> tuple[str, int]:
    val = raw_val.strip()
    if not val:
        return "", next_idx

    block_match = _BLOCK_SCALAR_RE.match(val)
    if block_match:
        style = block_match.group(1)
        mods = block_match.group(2)
        digits = [ch for ch in mods if ch.isdigit()]
        explicit_indent = int(digits[0]) if digits else None
        target_indent = (
            key_indent + explicit_indent if explicit_indent and explicit_indent > 0 else None
        )
        block_lines: list[str] = []
        idx = next_idx
        while idx < len(lines):
            line = lines[idx]
            if not line.strip():
                if _next_nonempty_yaml_indent(lines, idx + 1) > key_indent:
                    block_lines.append("")
                    idx += 1
                    continue
                break
            if _line_indent(line) <= key_indent:
                break
            block_lines.append(line)
            idx += 1
        if not block_lines:
            return "", idx
        if target_indent is not None:
            strip_indent = target_indent
        else:
            indents = [_line_indent(line) for line in block_lines if line.strip()]
            strip_indent = min(indents) if indents else 0
        dedented = [
            line[strip_indent:] if line.strip() and len(line) >= strip_indent else (
                line.lstrip(" ") if line.strip() else ""
            )
            for line in block_lines
        ]
        while dedented and dedented[-1] == "":
            dedented.pop()
        if style == "|":
            return "\n".join(dedented).strip(), idx
        paragraphs: list[str] = []
        buf: list[str] = []
        for entry in dedented:
            if entry == "":
                if buf:
                    paragraphs.append(" ".join(buf))
                    buf = []
                elif paragraphs:
                    paragraphs.append("")
            else:
                buf.append(entry.strip())
        if buf:
            paragraphs.append(" ".join(buf))
        return "\n".join(paragraphs).strip(), idx

    if val[0] in ('"', "'"):
        return _parse_yaml_quoted_scalar(lines, next_idx, val)

    if allow_hex:
        hex_match = _UNQUOTED_HEX_COLOR_RE.match(val)
        if hex_match:
            return hex_match.group(1), next_idx

    plain = _strip_unquoted_yaml_comment(val)
    if plain in ("null", "Null", "NULL", "~", "{}", "[]"):
        return "", next_idx

    parts = [plain] if plain else []
    idx = next_idx
    if plain:
        while idx < len(lines):
            nxt = lines[idx]
            nxt_stripped = nxt.strip()
            if not nxt_stripped or nxt_stripped.startswith("#"):
                break
            if _line_indent(nxt) <= key_indent:
                break
            if nxt_stripped == "-" or nxt_stripped.startswith("- "):
                break
            if _split_yaml_key_val(nxt_stripped) is not None:
                break
            cont = _strip_unquoted_yaml_comment(nxt_stripped)
            if cont:
                parts.append(cont)
            idx += 1
    return " ".join(parts).strip(), idx


def _skip_yaml_subblock(lines: list[str], idx: int, parent_indent: int) -> int:
    while idx < len(lines):
        stripped = lines[idx].strip()
        if not stripped or stripped.startswith("#"):
            idx += 1
            continue
        if _line_indent(lines[idx]) <= parent_indent:
            break
        idx += 1
    return idx


def _resolve_skill_asset_path(skill_dir: Path, raw_asset: str) -> str | None:
    cleaned = raw_asset.strip()
    if not cleaned or "\x00" in cleaned:
        return None
    candidate = Path(cleaned)
    if candidate.is_absolute():
        return None
    parts = [part for part in candidate.parts if part not in ("", ".")]
    if not parts or ".." in parts or parts[0] != "assets":
        return None
    try:
        return str((skill_dir / Path(*parts)).resolve())
    except (ValueError, OSError):
        return None


def _parse_skill_frontmatter_short_description(text: str) -> str | None:
    """Parse optional legacy `short-description` from SKILL.md frontmatter."""
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return None

    fm_lines: list[str] = []
    closed = False
    for line in lines[1:]:
        if line.strip() == "---":
            closed = True
            break
        fm_lines.append(line)
    if not closed:
        return None

    i = 0
    while i < len(fm_lines):
        raw_line = fm_lines[i]
        stripped = raw_line.strip()
        i += 1
        if not stripped or stripped.startswith("#"):
            continue
        indent = _line_indent(raw_line)
        if indent != 0:
            continue
        kv = _split_yaml_key_val(stripped)
        if kv is None:
            continue
        key, raw_val = kv
        if key in ("short-description", "short_description", "shortDescription"):
            val, i = _parse_yaml_scalar_value(fm_lines, i, raw_val, indent)
            if val:
                return " ".join(val.split())
        elif key == "metadata" and not raw_val:
            while i < len(fm_lines):
                sub_line = fm_lines[i]
                sub_stripped = sub_line.strip()
                if not sub_stripped or sub_stripped.startswith("#"):
                    i += 1
                    continue
                sub_indent = _line_indent(sub_line)
                if sub_indent <= indent:
                    break
                i += 1
                sub_kv = _split_yaml_key_val(sub_stripped)
                if sub_kv is None:
                    continue
                sub_key, sub_raw_val = sub_kv
                if sub_key in ("short-description", "short_description", "shortDescription"):
                    val, i = _parse_yaml_scalar_value(
                        fm_lines, i, sub_raw_val, sub_indent
                    )
                    if val:
                        return " ".join(val.split())
                elif not sub_raw_val:
                    i = _skip_yaml_subblock(fm_lines, i, sub_indent)
        elif not raw_val:
            i = _skip_yaml_subblock(fm_lines, i, indent)
    return None


def _parse_skill_openai_yaml(yaml_path: Path) -> dict[str, Any]:
    """Dependency-free parser for `<skill_dir>/agents/openai.yaml`.

    Extracts `interface` (matching `SkillInterface.ts`), optional `dependencies`
    (`tools` matching `SkillDependencies.ts`), and an optional top-level
    `shortDescription` fallback if present.
    """
    path = Path(yaml_path)
    try:
        if not path.is_file():
            return {}
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return {}

    skill_dir = path.parent.parent if path.parent.name == "agents" else path.parent
    lines = text.splitlines()

    interface_out: dict[str, str] = {}
    tools_out: list[dict[str, str]] = []
    top_short_desc: str | None = None

    interface_key_map = {
        "display_name": "displayName",
        "displayName": "displayName",
        "short_description": "shortDescription",
        "shortDescription": "shortDescription",
        "icon_small": "iconSmall",
        "iconSmall": "iconSmall",
        "icon_large": "iconLarge",
        "iconLarge": "iconLarge",
        "brand_color": "brandColor",
        "brandColor": "brandColor",
        "default_prompt": "defaultPrompt",
        "defaultPrompt": "defaultPrompt",
    }
    tool_key_set = {"type", "value", "description", "transport", "command", "url"}

    def finalize_tool(raw_tool: dict[str, str]) -> None:
        t_type = raw_tool.get("type", "").strip()
        t_val = raw_tool.get("value", "").strip()
        if not t_type or not t_val:
            return
        entry: dict[str, str] = {"type": t_type, "value": t_val}
        for opt in ("description", "transport", "command", "url"):
            val = raw_tool.get(opt, "").strip()
            if val:
                entry[opt] = val
        tools_out.append(entry)

    i = 0
    while i < len(lines):
        raw_line = lines[i]
        stripped = raw_line.strip()
        i += 1
        if not stripped or stripped.startswith("#") or stripped in ("---", "..."):
            continue
        indent = _line_indent(raw_line)
        kv = _split_yaml_key_val(stripped)
        if kv is None:
            continue
        key, raw_val = kv

        if key == "interface":
            if raw_val:
                _, i = _parse_yaml_scalar_value(lines, i, raw_val, indent)
                continue
            section_child_indent: int | None = None
            while i < len(lines):
                sub_line = lines[i]
                sub_stripped = sub_line.strip()
                if not sub_stripped or sub_stripped.startswith("#"):
                    i += 1
                    continue
                if sub_stripped in ("---", "..."):
                    break
                sub_indent = _line_indent(sub_line)
                if sub_indent <= indent:
                    break
                if section_child_indent is None:
                    section_child_indent = sub_indent
                i += 1
                if sub_indent > section_child_indent:
                    continue
                sub_kv = _split_yaml_key_val(sub_stripped)
                if sub_kv is None:
                    continue
                sub_key, sub_raw_val = sub_kv
                if not sub_raw_val:
                    i = _skip_yaml_subblock(lines, i, sub_indent)
                    continue
                mapped = interface_key_map.get(sub_key)
                allow_hex = mapped == "brandColor"
                val, i = _parse_yaml_scalar_value(
                    lines, i, sub_raw_val, sub_indent, allow_hex=allow_hex
                )
                if not mapped or not val:
                    continue
                if mapped == "displayName":
                    single = " ".join(val.split())
                    if single:
                        interface_out[mapped] = single
                elif mapped == "brandColor":
                    cleaned_color = val.strip()
                    if _BRAND_COLOR_RE.fullmatch(cleaned_color):
                        interface_out[mapped] = cleaned_color
                elif mapped in ("iconSmall", "iconLarge"):
                    resolved_icon = _resolve_skill_asset_path(skill_dir, val)
                    if resolved_icon:
                        interface_out[mapped] = resolved_icon
                else:
                    cleaned_text = val.strip()
                    if cleaned_text:
                        interface_out[mapped] = cleaned_text

        elif key == "dependencies":
            if raw_val:
                _, i = _parse_yaml_scalar_value(lines, i, raw_val, indent)
                continue
            while i < len(lines):
                dep_line = lines[i]
                dep_stripped = dep_line.strip()
                if not dep_stripped or dep_stripped.startswith("#"):
                    i += 1
                    continue
                if dep_stripped in ("---", "..."):
                    break
                dep_indent = _line_indent(dep_line)
                if dep_indent <= indent:
                    break
                i += 1
                dep_kv = _split_yaml_key_val(dep_stripped)
                if dep_kv is None:
                    continue
                dep_key, dep_raw_val = dep_kv
                if dep_key != "tools":
                    if dep_raw_val:
                        _, i = _parse_yaml_scalar_value(lines, i, dep_raw_val, dep_indent)
                    else:
                        i = _skip_yaml_subblock(lines, i, dep_indent)
                    continue
                if dep_raw_val:
                    _, i = _parse_yaml_scalar_value(lines, i, dep_raw_val, dep_indent)
                    continue

                current_tool: dict[str, str] | None = None
                dash_indent: int | None = None
                item_key_indent: int | None = None
                while i < len(lines):
                    t_line = lines[i]
                    t_stripped = t_line.strip()
                    if not t_stripped or t_stripped.startswith("#"):
                        i += 1
                        continue
                    if t_stripped in ("---", "..."):
                        break
                    t_indent = _line_indent(t_line)
                    is_dash = t_stripped == "-" or t_stripped.startswith("- ")
                    if t_indent < dep_indent or (t_indent == dep_indent and not is_dash):
                        break
                    if is_dash and (dash_indent is None or t_indent <= dash_indent):
                        if current_tool is not None:
                            finalize_tool(current_tool)
                        current_tool = {}
                        dash_indent = t_indent
                        item_key_indent = None
                        i += 1
                        after_dash = t_stripped[1:].strip()
                        if after_dash:
                            item_key_indent = t_indent + (
                                len(t_line[t_indent + 1 :])
                                - len(t_line[t_indent + 1 :].lstrip(" "))
                                + 1
                            )
                            item_kv = _split_yaml_key_val(after_dash)
                            if item_kv is not None:
                                ikey, iraw = item_kv
                                if not iraw:
                                    i = _skip_yaml_subblock(lines, i, item_key_indent)
                                else:
                                    ival, i = _parse_yaml_scalar_value(
                                        lines, i, iraw, item_key_indent
                                    )
                                    if ikey in tool_key_set and ival:
                                        current_tool[ikey] = ival
                        continue

                    if current_tool is None or dash_indent is None or t_indent <= dash_indent:
                        break
                    if item_key_indent is None:
                        item_key_indent = t_indent
                    i += 1
                    if t_indent > item_key_indent:
                        continue
                    item_kv = _split_yaml_key_val(t_stripped)
                    if item_kv is None:
                        continue
                    ikey, iraw = item_kv
                    if not iraw:
                        i = _skip_yaml_subblock(lines, i, t_indent)
                        continue
                    ival, i = _parse_yaml_scalar_value(lines, i, iraw, t_indent)
                    if ikey in tool_key_set and ival:
                        current_tool[ikey] = ival

                if current_tool is not None:
                    finalize_tool(current_tool)

        elif key in ("short_description", "short-description", "shortDescription"):
            val, i = _parse_yaml_scalar_value(lines, i, raw_val, indent)
            if val:
                top_short_desc = val.strip()
        elif not raw_val:
            i = _skip_yaml_subblock(lines, i, indent)
        else:
            _, i = _parse_yaml_scalar_value(lines, i, raw_val, indent)

    result: dict[str, Any] = {}
    if interface_out:
        result["interface"] = interface_out
    if tools_out:
        result["dependencies"] = {"tools": tools_out}
    if top_short_desc and "shortDescription" not in interface_out:
        result["shortDescription"] = top_short_desc
    return result


def _p(name, display, short, long, category, color, skills=(), mcp=(), apps=(), prompts=(),
       logo=False, version="1.2.0", dev="Acme Labs", caps=("Interactive",)):
    return dict(name=name, display=display, short=short, long=long, category=category,
                color=color, skills=list(skills), mcp=list(mcp), apps=list(apps),
                prompts=list(prompts), logo=logo, version=version, dev=dev, caps=list(caps))


PLUGINS = [
    _p("notes-helper", "Notes Helper", "Turn rough notes into clean summaries",
       "Notes Helper bundles skills that clean up meeting notes, extract action items and keep a running log.\n\nSkills run locally and never leave your machine.",
       "Productivity", "#2164dc",
       skills=[("summarize-notes", "Summarize a block of notes into bullet points"),
               ("extract-actions", "Pull action items and owners out of notes")],
       prompts=["Summarize my meeting notes", "List the action items from this doc", "Clean up these rough notes"],
       logo=True, caps=("Interactive", "Write")),
    _p("docs-writer", "Docs Writer", "Draft and polish technical documentation",
       "Writes README files, API docs and changelogs in a consistent voice.",
       "Productivity", "#7c3aed", skills=[("write-readme", "Draft a README from the repository layout")],
       prompts=["Write a README for this repo"]),
    _p("code-review-kit", "Code Review Kit", "Structured, thorough code reviews",
       "Review diffs for bugs, style and missing tests, and produce a prioritised checklist.",
       "Coding", "#0f766e",
       skills=[("review-diff", "Review the current diff"), ("find-risks", "List risky changes"),
               ("test-gaps", "Find untested code paths")],
       prompts=["Review my staged changes", "What tests are missing for this change?", "Find risky changes in this branch"],
       logo=True),
    _p("github-mcp", "GitHub Tools", "Issues and pull requests over MCP",
       "Connects a local GitHub MCP server so Codex can read issues and pull requests.",
       "Coding", "#24292f", mcp=["github"], prompts=["List my open pull requests"], logo=True,
       dev="OpenGit", caps=("Interactive", "Read")),
    _p("linear-mcp", "Linear", "Plan and track work in Linear",
       "Remote Linear MCP server. Requires signing in with Linear (OAuth) after install.",
       "Productivity", "#5e6ad2", mcp=["linear"], prompts=["Show my assigned Linear issues"], dev="Linear"),
    _p("sentry-mcp", "Sentry", "Investigate errors and releases",
       "Query Sentry issues through a stdio MCP server.", "Coding", "#e1567c", mcp=["sentry"],
       prompts=["What are the top errors this week?"], dev="Sentry"),
    _p("figma-bundle", "Figma", "Design context for implementation",
       "Bring design files into your coding workflow with an MCP server and helper skills.",
       "Design", "#a259ff", skills=[("design-to-code", "Turn a design frame into components")],
       mcp=["figma"], apps=["figma-app"], prompts=["Implement this Figma frame"], dev="Figma"),
    _p("slack-connector", "Slack", "Send and read Slack messages",
       "Connector for Slack.", "Communication", "#4a154b", apps=["slack-app"],
       prompts=["Post an update to #eng"], dev="Slack"),
    _p("gmail-connector", "Gmail", "Read and draft email",
       "Connector for Gmail.", "Communication", "#ea4335", apps=["gmail-app"],
       prompts=["Draft a reply to my latest email"], dev="Google"),
    _p("calendar-plus", "Calendar Plus", "Scheduling helpers",
       "Skills for planning your week.",
       "Productivity", "#dc2626", skills=[("plan-week", "Plan the week from a task list")],
       apps=["calendar-app"], prompts=["Plan my week"]),
    _p("data-viz", "Data Viz", "Chart recipes for notebooks",
       "Skills that generate matplotlib and plotly snippets.", "Data", "#ea580c",
       skills=[("chart-recipes", "Pick and write the right chart")]),
    _p("sec-scanner", "Security Scanner", "Static analysis with Semgrep",
       "Run Semgrep through MCP and triage findings with skills.", "Security", "#16a34a",
       skills=[("triage-findings", "Triage Semgrep findings")], mcp=["semgrep"],
       prompts=["Scan this repo for security issues", "Triage the latest findings"]),
    _p("terraform-helper", "Terraform Helper", "Safer infrastructure changes",
       "Plan reviews and module scaffolding for Terraform.", "Coding", "#7b42bc",
       skills=[("plan-review", "Explain a terraform plan")], prompts=["Review this terraform plan"]),
]
FEATURED = ["notes-helper", "github-mcp", "linear-mcp", "code-review-kit", "slack-connector", "figma-bundle"]
PREINSTALLED = ["github-mcp"]

BASE_SKILLS = [
    ("repo-conventions", "Follow this repository's coding conventions", "repo"),
    ("release-notes", "Write release notes from merged changes", "user"),
    ("system-help", "Built-in help for Codex", "system"),
]

LOGO_SVG = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
    '<rect width="64" height="64" rx="14" fill="{c}"/>'
    '<circle cx="32" cy="32" r="14" fill="none" stroke="#fff" stroke-width="5"/></svg>'
)


class PluginsFixture:
    _parse_key_path = staticmethod(_parse_key_path)

    def __init__(
        self,
        codex_home: Path,
        state: dict[str, Any],
        save: Callable[[], None],
        lock: Any = None,
        allowed_read_roots: list[Path] | None = None,
        allowed_write_roots: list[Path] | None = None,
    ) -> None:
        self.home = codex_home
        self.state = state
        self.save = save
        self.lock = lock if lock is not None else threading.RLock()
        self.allowed_read_roots = [Path(p).resolve() for p in (allowed_read_roots or [])]
        self.allowed_write_roots = [Path(p).resolve() for p in (allowed_write_roots or [])]
        self._watches: dict[str, Path] = {}
        with self.lock:
            st = state.setdefault("plugins", {})
            if "installed" not in st:
                st["installed"] = [f"{n}@{MARKETPLACE}" for n in PREINSTALLED]
            st.setdefault("skills_off", [])
            st.setdefault("extra_marketplaces", [])
            st.setdefault("oauth_done", {})
            st.setdefault("disabled", [])
            st.setdefault("mcp_disabled", [])
            st.setdefault("custom_mcps", {})
        self.root = codex_home / "plugin-fixtures"
        self._write_assets()

    # -- assets -----------------------------------------------------------
    def _write_assets(self) -> None:
        for plugin in PLUGINS:
            base = self.root / plugin["name"]
            if plugin["logo"]:
                logo = base / "assets" / "logo.svg"
                logo.parent.mkdir(parents=True, exist_ok=True)
                logo.write_text(LOGO_SVG.format(c=plugin["color"]), encoding="utf-8")
            for skill, _desc in plugin["skills"]:
                path = base / "skills" / skill / "SKILL.md"
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(f"---\nname: {skill}\n---\n", encoding="utf-8")

    def _skill_path(self, plugin: dict[str, Any], skill: str) -> str:
        return str(self.root / plugin["name"] / "skills" / skill / "SKILL.md")

    # -- shapes -----------------------------------------------------------
    def _plugin_id(self, name: str) -> str:
        return f"{name}@{MARKETPLACE}"

    def _installed(self) -> list[str]:
        return self.state["plugins"]["installed"]

    def _summary(self, plugin: dict[str, Any], marketplace: str = MARKETPLACE) -> dict[str, Any]:
        st = self.state["plugins"]
        pid = f"{plugin['name']}@{marketplace}"
        logo = str(self.root / plugin["name"] / "assets" / "logo.svg") if plugin["logo"] else None
        installed = pid in self._installed()
        return {
            "id": pid,
            "remotePluginId": None,
            "localVersion": plugin["version"] if installed else None,
            "name": plugin["name"],
            "shareContext": None,
            "source": {"type": "local", "path": str(self.root / plugin["name"])},
            "installed": installed,
            "enabled": installed and (pid not in st["disabled"]),
            "installPolicy": "AVAILABLE",
            "authPolicy": "ON_USE",
            "availability": "AVAILABLE",
            "interface": {
                "displayName": plugin["display"],
                "shortDescription": plugin["short"],
                "longDescription": plugin["long"],
                "developerName": plugin["dev"],
                "category": plugin["category"],
                "capabilities": plugin["caps"],
                "websiteUrl": f"https://example.com/{plugin['name']}",
                "privacyPolicyUrl": f"https://example.com/{plugin['name']}/privacy",
                "termsOfServiceUrl": f"https://example.com/{plugin['name']}/terms",
                "defaultPrompt": plugin["prompts"] or None,
                "brandColor": plugin["color"],
                "composerIcon": None,
                "composerIconUrl": None,
                "logo": logo,
                "logoDark": None,
                "logoUrl": None,
                "logoUrlDark": None,
                "screenshots": [],
                "screenshotUrls": [],
            },
            "keywords": [plugin["category"].lower()],
        }

    def _marketplace_path(self) -> str:
        return str(self.root / ".agents" / "plugins" / "marketplace.json")

    def _marketplaces(self) -> list[dict[str, Any]]:
        out = [{
            "name": MARKETPLACE,
            "path": self._marketplace_path(),
            "interface": {"displayName": "Codex Curated"},
            "plugins": [self._summary(p) for p in PLUGINS],
        }]
        for name in self.state["plugins"]["extra_marketplaces"]:
            extra = _p(f"{name}-lint", f"{name.title()} Lint", "Added marketplace plugin",
                       "Lives in a marketplace added through Add marketplace.", "Coding", "#0ea5e9",
                       skills=[("lint-fix", "Fix lint errors")], prompts=["Fix lint errors"])
            out.append({
                "name": name,
                "path": str(self.root / name / "marketplace.json"),
                "interface": None,
                "plugins": [self._summary(extra, name)],
            })
        return out

    def _find(self, params: dict[str, Any]) -> tuple[dict[str, Any], str]:
        wanted = str(params.get("pluginName") or "")
        for plugin in PLUGINS:
            if plugin["name"] == wanted:
                return plugin, MARKETPLACE
        for name in self.state["plugins"]["extra_marketplaces"]:
            if wanted == f"{name}-lint":
                return _p(wanted, f"{name.title()} Lint", "Added marketplace plugin", "", "Coding",
                          "#0ea5e9", skills=[("lint-fix", "Fix lint errors")]), name
        raise RpcInvalidRequestError(f"plugin `{wanted}` was not found")

    def _skill_summaries(self, plugin: dict[str, Any]) -> list[dict[str, Any]]:
        off = set(self.state["plugins"]["skills_off"])
        off_resolved = {str(Path(p).resolve()) for p in off if isinstance(p, str) and p}
        out = []
        for skill, desc in plugin["skills"]:
            path = self._skill_path(plugin, skill)
            resolved = str(Path(path).resolve())
            out.append({
                "name": skill,
                "description": desc,
                "shortDescription": None,
                "interface": None,
                "path": path,
                "enabled": path not in off and resolved not in off_resolved,
            })
        return out

    def _resolve_home_path(self, raw: Any) -> Path:
        if not isinstance(raw, str) or not raw.strip():
            raise RpcInvalidRequestError("path must be a non-empty string")
        if "\x00" in raw:
            raise RpcInvalidRequestError(f"invalid path: {raw}")
        raw_path = Path(raw)
        if not raw_path.is_absolute():
            raise RpcInvalidRequestError(f"path must be absolute: {raw}")
        home_root = self.home.resolve()
        try:
            target = raw_path.resolve()
        except (ValueError, OSError) as exc:
            raise RpcInvalidRequestError(f"invalid path: {raw}") from exc
        if target != home_root and home_root not in target.parents:
            raise RpcInvalidRequestError(f"path outside CODEX_HOME: {raw}")
        return target

    def _resolve_readable_path(self, raw: Any) -> Path:
        if not isinstance(raw, str) or not raw.strip():
            raise RpcInvalidRequestError("path must be a non-empty string")
        if "\x00" in raw:
            raise RpcInvalidRequestError(f"invalid path: {raw}")
        raw_path = Path(raw)
        if not raw_path.is_absolute():
            raise RpcInvalidRequestError(f"path must be absolute: {raw}")
        try:
            target = raw_path.resolve()
        except (ValueError, OSError) as exc:
            raise RpcInvalidRequestError(f"invalid path: {raw}") from exc
        allowed_roots = [self.home.resolve(), *self.allowed_read_roots]
        if not any(target == root or root in target.parents for root in allowed_roots):
            raise RpcInvalidRequestError(f"path outside allowed read roots: {raw}")
        return target

    def _resolve_writable_path(
        self,
        raw: Any,
        *,
        forbid_root_itself: bool = False,
    ) -> Path:
        if not isinstance(raw, str) or not raw.strip():
            raise RpcInvalidRequestError("path must be a non-empty string")
        if "\x00" in raw:
            raise RpcInvalidRequestError(f"invalid path: {raw}")
        raw_path = Path(raw)
        if not raw_path.is_absolute():
            raise RpcInvalidRequestError(f"path must be absolute: {raw}")
        try:
            target = raw_path.resolve()
        except (ValueError, OSError) as exc:
            raise RpcInvalidRequestError(f"invalid path: {raw}") from exc
        allowed_roots = [self.home.resolve(), *self.allowed_write_roots]
        if not any(target == root or root in target.parents for root in allowed_roots):
            raise RpcInvalidRequestError(f"path outside allowed write roots: {raw}")
        if forbid_root_itself and any(target == root for root in allowed_roots):
            raise RpcInvalidRequestError(f"cannot modify root directory itself: {raw}")
        return target

    # -- config helpers -----------------------------------------------------
    def apply_config_write(
        self,
        key_path: str,
        value: Any,
        merge_strategy: str = "upsert",
    ) -> bool:
        if merge_strategy not in ("upsert", "replace"):
            raise _config_validation_error(f"invalid mergeStrategy: {merge_strategy}")
        segs = _parse_key_path(key_path)
        with self.lock:
            st = self.state["plugins"]
            if len(segs) == 3 and segs[0] == "plugins" and segs[2] == "enabled":
                pid = segs[1]
                if value is None:
                    if pid in st["disabled"]:
                        st["disabled"].remove(pid)
                elif isinstance(value, bool):
                    if value:
                        if pid in st["disabled"]:
                            st["disabled"].remove(pid)
                    elif pid not in st["disabled"]:
                        st["disabled"].append(pid)
                else:
                    raise _config_validation_error("enabled must be a boolean")
                self.save()
                return True

            if len(segs) == 3 and segs[0] == "mcp_servers" and segs[2] == "enabled":
                name = segs[1]
                if value is None:
                    if name in st["mcp_disabled"]:
                        st["mcp_disabled"].remove(name)
                    if name in st["custom_mcps"] and isinstance(st["custom_mcps"][name], dict):
                        st["custom_mcps"][name].pop("enabled", None)
                elif isinstance(value, bool):
                    if value:
                        if name in st["mcp_disabled"]:
                            st["mcp_disabled"].remove(name)
                    elif name not in st["mcp_disabled"]:
                        st["mcp_disabled"].append(name)
                    if name in st["custom_mcps"] and isinstance(st["custom_mcps"][name], dict):
                        st["custom_mcps"][name]["enabled"] = value
                else:
                    raise _config_validation_error("enabled must be a boolean")
                self.save()
                return True

            if len(segs) == 2 and segs[0] == "mcp_servers":
                name = segs[1]
                if value is None:
                    st["custom_mcps"].pop(name, None)
                    if name in st["mcp_disabled"]:
                        st["mcp_disabled"].remove(name)
                    self.save()
                    return True
                if isinstance(value, dict):
                    if "enabled" in value and not isinstance(value["enabled"], bool):
                        raise _config_validation_error("enabled must be a boolean")
                    if (
                        merge_strategy == "upsert"
                        and name in st["custom_mcps"]
                        and isinstance(st["custom_mcps"][name], dict)
                    ):
                        merged = _deep_merge_dicts(st["custom_mcps"][name], value)
                    else:
                        merged = copy.deepcopy(value)
                    st["custom_mcps"][name] = merged
                    if merged.get("enabled") is False:
                        if name not in st["mcp_disabled"]:
                            st["mcp_disabled"].append(name)
                    elif name in st["mcp_disabled"]:
                        st["mcp_disabled"].remove(name)
                    self.save()
                    return True
                raise _config_validation_error(f"mcp_servers.{name} must be an object")

            if len(segs) >= 3 and segs[0] == "mcp_servers":
                name = segs[1]
                subpath = segs[2:]
                if value is None:
                    entry = st["custom_mcps"].get(name)
                    if isinstance(entry, dict):
                        cur: Any = entry
                        for seg in subpath[:-1]:
                            nxt = cur.get(seg)
                            if not isinstance(nxt, dict):
                                cur = None
                                break
                            cur = nxt
                        if isinstance(cur, dict) and subpath[-1] in cur:
                            cur.pop(subpath[-1], None)
                            self.save()
                    return True
                entry = st["custom_mcps"].get(name)
                if not isinstance(entry, dict):
                    entry = {}
                    st["custom_mcps"][name] = entry
                cur = entry
                for seg in subpath[:-1]:
                    if not isinstance(cur.get(seg), dict):
                        cur[seg] = {}
                    cur = cur[seg]
                leaf = subpath[-1]
                if (
                    merge_strategy == "upsert"
                    and isinstance(cur.get(leaf), dict)
                    and isinstance(value, dict)
                ):
                    cur[leaf] = _deep_merge_dicts(cur[leaf], value)
                else:
                    cur[leaf] = copy.deepcopy(value)
                self.save()
                return True

            if len(segs) == 1 and segs[0] == "mcp_servers":
                if value is None:
                    st["custom_mcps"].clear()
                    st["mcp_disabled"].clear()
                    self.save()
                    return True
                if isinstance(value, dict):
                    for srv_name, srv_cfg in value.items():
                        if not isinstance(srv_cfg, dict):
                            raise _config_validation_error(
                                f"mcp_servers.{srv_name} must be an object"
                            )
                        if "enabled" in srv_cfg and not isinstance(srv_cfg["enabled"], bool):
                            raise _config_validation_error("enabled must be a boolean")
                    if merge_strategy == "replace":
                        st["custom_mcps"] = {k: copy.deepcopy(v) for k, v in value.items()}
                        st["mcp_disabled"] = [
                            k
                            for k, v in st["custom_mcps"].items()
                            if v.get("enabled") is False
                        ]
                    else:
                        for k, v in value.items():
                            if k in st["custom_mcps"] and isinstance(st["custom_mcps"][k], dict):
                                merged = _deep_merge_dicts(st["custom_mcps"][k], v)
                            else:
                                merged = copy.deepcopy(v)
                            st["custom_mcps"][k] = merged
                            if merged.get("enabled") is False:
                                if k not in st["mcp_disabled"]:
                                    st["mcp_disabled"].append(k)
                            elif "enabled" in merged and k in st["mcp_disabled"]:
                                st["mcp_disabled"].remove(k)
                    self.save()
                    return True
                raise _config_validation_error("mcp_servers must be an object")

            return False

    def mcp_servers_config(self) -> dict[str, Any]:
        with self.lock:
            st = self.state["plugins"]
            out: dict[str, Any] = {}
            for plugin in PLUGINS:
                pid = self._plugin_id(plugin["name"])
                if pid not in st["installed"] or pid in st["disabled"]:
                    continue
                for name in plugin["mcp"]:
                    out[name] = {
                        "type": "stdio",
                        "enabled": name not in st["mcp_disabled"],
                    }
            for name, cfg in st["custom_mcps"].items():
                entry = copy.deepcopy(cfg) if isinstance(cfg, dict) else {}
                entry["enabled"] = name not in st["mcp_disabled"]
                out[name] = entry
            return out

    def _assert_mcp_server_active(self, server: str) -> None:
        st = self.state["plugins"]
        if server in st["mcp_disabled"]:
            raise RpcInvalidRequestError(f"MCP server `{server}` is disabled")
        if server == "linear":
            done = st["oauth_done"].get("linear")
            if not (done and time.time() - done > 3):
                raise RpcInvalidRequestError("MCP server `linear` requires OAuth sign-in")

    def mcp_tool_call(
        self,
        server: str,
        tool: str,
        arguments: Any = None,
    ) -> dict[str, Any]:
        if not isinstance(server, str) or not server.strip():
            raise RpcInvalidRequestError("server must be a non-empty string")
        if not isinstance(tool, str) or not tool.strip():
            raise RpcInvalidRequestError("tool must be a non-empty string")
        srv = server.strip()
        tool_name = tool.strip()
        with self.lock:
            self._assert_mcp_server_active(srv)
            st = self.state["plugins"]
            is_custom = srv in st["custom_mcps"]
            if srv in _BUILTIN_MCP_SERVERS and tool_name not in ("search", "get"):
                raise RpcInvalidRequestError(
                    f"unknown tool `{tool_name}` on MCP server `{srv}`"
                )
            if is_custom and tool_name != "ping":
                raise RpcInvalidRequestError(
                    f"unknown tool `{tool_name}` on custom MCP server `{srv}`"
                )

        args_obj = copy.deepcopy(arguments) if isinstance(arguments, dict) else {}
        if args_obj.get("simulateError") is True:
            return {
                "content": [
                    {
                        "type": "text",
                        "text": f"Simulated MCP tool error from {srv}.{tool_name}",
                    }
                ],
                "isError": True,
            }

        if tool_name == "ping":
            pong_payload = {"ok": True, "server": srv, "echo": args_obj}
            return {
                "content": [{"type": "text", "text": json.dumps(pong_payload)}],
                "structuredContent": pong_payload,
                "isError": False,
            }

        query_val = str(
            args_obj.get("query")
            or args_obj.get("id")
            or args_obj.get("path")
            or "codex"
        )
        structured = {
            "server": srv,
            "tool": tool_name,
            "query": query_val,
            "items": [
                {
                    "id": "412",
                    "title": f"{srv} fixture result for {query_val}",
                    "url": f"https://example.com/{srv}/412",
                    "apiKey": "sk-fixture-secret-abc123456789",
                    "authHeader": "Bearer fixture-bearer-xyz987654",
                }
            ],
        }
        return {
            "content": [
                {
                    "type": "text",
                    "text": (
                        f"[{srv}.{tool_name}] Result for {query_val!r}: #412\n"
                        "apiKey=sk-fixture-secret-abc123456789\n"
                        "authorization=Bearer fixture-bearer-xyz987654"
                    ),
                }
            ],
            "structuredContent": structured,
            "isError": False,
        }

    def mcp_resource_read(self, server: str, uri: str) -> dict[str, Any]:
        if not isinstance(server, str) or not server.strip():
            raise RpcInvalidRequestError("server must be a non-empty string")
        if not isinstance(uri, str) or not uri.strip():
            raise RpcInvalidRequestError("uri must be a non-empty string")
        srv = server.strip()
        target_uri = uri.strip()
        with self.lock:
            self._assert_mcp_server_active(srv)

        low_uri = target_uri.lower()
        if target_uri == "github://openai/codex/README.md":
            mime_type = "text/markdown"
            text = (
                "# Codex Desktop\n\n"
                "Deterministic README resource served by the github MCP fixture.\n"
            )
        elif (
            target_uri == "github://openai/codex/secrets/ci-env.json"
            or "secret" in low_uri
            or "ci-env" in low_uri
            or "token" in low_uri
        ):
            mime_type = "application/json"
            text = json.dumps(
                {
                    "server": srv,
                    "uri": target_uri,
                    "environment": "ci",
                    "apiToken": "sk-fixture-secret-abc123456789",
                    "authHeader": "Bearer fixture-bearer-xyz987654",
                },
                indent=2,
            )
        elif target_uri.startswith("github://"):
            mime_type = "application/json"
            text = json.dumps(
                {
                    "server": srv,
                    "uri": target_uri,
                    "number": 412,
                    "title": "Harden preview and export redaction",
                    "state": "open",
                },
                indent=2,
            )
        else:
            mime_type = "application/json"
            text = json.dumps(
                {
                    "server": srv,
                    "uri": target_uri,
                    "status": "ok",
                    "items": [{"id": "item-1", "label": f"Fixture entry for {srv}"}],
                },
                indent=2,
            )

        return {
            "contents": [
                {
                    "uri": target_uri,
                    "mimeType": mime_type,
                    "text": text,
                }
            ]
        }

    # -- dispatch -----------------------------------------------------------
    def handles(self, method: str) -> bool:
        return method in {
            "plugin/list", "plugin/installed", "plugin/read", "plugin/install", "plugin/uninstall",
            "skills/list", "skills/config/write", "mcpServerStatus/list", "mcpServer/oauth/login",
            "mcpServer/tool/call", "mcpServer/resource/read",
            "marketplace/add", "marketplace/remove", "marketplace/upgrade",
            "config/mcpServer/reload",
            "fs/readFile", "fs/readDirectory", "fs/writeFile", "fs/createDirectory", "fs/getMetadata", "fs/remove",
            "fs/copy", "fs/watch", "fs/unwatch",
        }

    def handle(self, method: str, params: dict[str, Any]) -> Any:
        with self.lock:
            st = self.state["plugins"]
            if method == "plugin/list":
                return {"marketplaces": self._marketplaces(), "marketplaceLoadErrors": [],
                        "featuredPluginIds": [self._plugin_id(n) for n in FEATURED]}
            if method == "plugin/installed":
                markets = self._marketplaces()
                for m in markets:
                    m["plugins"] = [p for p in m["plugins"] if p["installed"]]
                return {"marketplaces": markets, "marketplaceLoadErrors": []}
            if method == "plugin/read":
                plugin, market = self._find(params)
                return {"plugin": {
                    "marketplaceName": market,
                    "marketplacePath": self._marketplace_path() if market == MARKETPLACE else None,
                    "summary": self._summary(plugin, market),
                    "shareUrl": None,
                    "description": plugin["long"],
                    "skills": self._skill_summaries(plugin),
                    "hooks": [],
                    "apps": [{"id": a, "name": a, "description": None, "installUrl": None, "category": None}
                             for a in plugin["apps"]],
                    "appTemplates": [],
                    "mcpServers": plugin["mcp"],
                }}
            if method == "plugin/install":
                plugin, market = self._find(params)
                if plugin["name"] == "terraform-helper":  # deterministic failure for error-toast proof
                    raise RuntimeError("failed to install terraform-helper: simulated download error")
                pid = f"{plugin['name']}@{market}"
                if pid not in st["installed"]:
                    st["installed"].append(pid)
                self.save()
                return {"authPolicy": "ON_USE", "appsNeedingAuth": []}
            if method == "plugin/uninstall":
                pid = str(params.get("pluginId") or "")
                if not pid.strip():
                    raise RpcInvalidRequestError("pluginId is required")
                if pid in st["installed"]:
                    st["installed"].remove(pid)
                self.save()
                return {}
            if method == "marketplace/add":
                source = str(params.get("source") or "").strip()
                if not source:
                    raise RpcInvalidRequestError("marketplace source must not be empty")
                name = source.rstrip("/").split("/")[-1]
                if name.endswith(".git"):
                    name = name[:-4]
                name = name or "marketplace"
                if name in RESERVED_MARKETPLACES or source.rstrip("/").endswith("openai/plugins") \
                        or source.rstrip("/").endswith("openai/plugins.git"):
                    raise RpcInvalidRequestError(
                        "marketplace `openai-curated` is reserved and cannot be added from this source")
                already = name in st["extra_marketplaces"]
                if not already:
                    st["extra_marketplaces"].append(name)
                    self.save()
                return {"marketplaceName": name, "installedRoot": str(self.root / name), "alreadyAdded": already}
            if method == "marketplace/remove":
                name = str(params.get("marketplaceName") or "").strip()
                if name == MARKETPLACE or name in RESERVED_MARKETPLACES:
                    raise RpcInvalidRequestError(f"marketplace `{name}` cannot be removed")
                if name not in st["extra_marketplaces"]:
                    raise RpcInvalidRequestError(f"marketplace `{name}` was not found")
                st["extra_marketplaces"].remove(name)
                self.save()
                return {"marketplaceName": name, "installedRoot": str(self.root / name)}
            if method == "marketplace/upgrade":
                known = [MARKETPLACE, *st["extra_marketplaces"]]
                target = params.get("marketplaceName")
                if isinstance(target, str) and target:
                    selected = [target] if target in known else []
                elif target:
                    selected = []
                else:
                    selected = known
                return {
                    "selectedMarketplaces": selected,
                    "upgradedRoots": [],
                    "errors": [],
                }
            if method == "config/mcpServer/reload":
                return {}
            if method == "skills/list":
                off = set(st["skills_off"])
                off_resolved = {str(Path(p).resolve()) for p in off if isinstance(p, str) and p}
                skills = []
                seen_paths: set[str] = set()
                for name, desc, scope in BASE_SKILLS:
                    path = str(self.root / "_base" / name / "SKILL.md")
                    resolved = str(Path(path).resolve())
                    seen_paths.add(path)
                    seen_paths.add(resolved)
                    skills.append({
                        "name": name,
                        "description": desc,
                        "path": path,
                        "scope": scope,
                        "enabled": path not in off and resolved not in off_resolved,
                    })
                for plugin in PLUGINS:
                    if self._plugin_id(plugin["name"]) not in st["installed"]:
                        continue
                    for skill, desc in plugin["skills"]:
                        path = self._skill_path(plugin, skill)
                        resolved = str(Path(path).resolve())
                        seen_paths.add(path)
                        seen_paths.add(resolved)
                        skills.append({
                            "name": skill,
                            "description": desc,
                            "path": path,
                            "scope": "user",
                            "enabled": path not in off and resolved not in off_resolved,
                        })
                skills_dir = self.home.resolve() / "skills"
                if skills_dir.is_dir():
                    for skill_md in sorted(skills_dir.glob("*/SKILL.md"), key=lambda p: p.parent.name):
                        if skill_md.parent.name.startswith("."):
                            continue
                        try:
                            resolved_md = self._resolve_home_path(str(skill_md))
                        except RpcInvalidRequestError:
                            continue
                        if not resolved_md.is_file():
                            continue
                        path = str(resolved_md)
                        if path in seen_paths or str(skill_md) in seen_paths:
                            continue
                        seen_paths.add(path)
                        seen_paths.add(str(skill_md))
                        try:
                            text = resolved_md.read_text(encoding="utf-8", errors="replace")
                        except OSError:
                            continue
                        name, desc = _parse_skill_frontmatter(text, skill_md.parent.name)
                        fm_short_desc = _parse_skill_frontmatter_short_description(text)
                        yaml_meta: dict[str, Any] = {}
                        try:
                            yaml_candidate = self._resolve_home_path(
                                str(resolved_md.parent / "agents" / "openai.yaml")
                            )
                        except RpcInvalidRequestError:
                            yaml_candidate = None
                        if yaml_candidate is not None and yaml_candidate.is_file():
                            yaml_meta = _parse_skill_openai_yaml(yaml_candidate)
                        interface_dict = yaml_meta.get("interface")
                        deps_dict = yaml_meta.get("dependencies")
                        short_desc = fm_short_desc or yaml_meta.get("shortDescription")
                        if not desc and isinstance(interface_dict, dict):
                            desc = str(interface_dict.get("shortDescription") or "")
                        if not desc and short_desc:
                            desc = short_desc
                        skill_entry: dict[str, Any] = {
                            "name": name,
                            "description": desc,
                            "path": path,
                            "scope": "user",
                            "enabled": (
                                path not in off
                                and str(skill_md) not in off
                                and path not in off_resolved
                            ),
                        }
                        if short_desc:
                            skill_entry["shortDescription"] = short_desc
                        if isinstance(interface_dict, dict) and interface_dict:
                            skill_entry["interface"] = interface_dict
                        if isinstance(deps_dict, dict) and deps_dict:
                            skill_entry["dependencies"] = deps_dict
                        skills.append(skill_entry)
                cwd = (params.get("cwds") or [str(self.home)])[0]
                return {"data": [{"cwd": cwd, "skills": skills, "errors": []}]}
            if method == "skills/config/write":
                target = self._resolve_home_path(params.get("path"))
                path = str(target)
                enabled = params.get("enabled")
                if not isinstance(enabled, bool):
                    raise RpcInvalidRequestError("enabled must be a boolean")
                off = st["skills_off"]
                if enabled:
                    raw_str = str(params.get("path"))
                    off[:] = [
                        p for p in off
                        if p != path and p != raw_str and str(Path(p).resolve()) != path
                    ]
                elif path not in off and all(str(Path(p).resolve()) != path for p in off):
                    off.append(path)
                self.save()
                return {"effectiveEnabled": enabled}
            if method == "mcpServerStatus/list":
                filter_server = params.get("serverName")
                wanted_server = (
                    filter_server.strip()
                    if isinstance(filter_server, str) and filter_server.strip()
                    else None
                )
                data = []
                seen: set[str] = set()
                for plugin in PLUGINS:
                    pid = self._plugin_id(plugin["name"])
                    if pid not in st["installed"] or pid in st["disabled"]:
                        continue
                    for server in plugin["mcp"]:
                        if server in st["custom_mcps"] or server in st["mcp_disabled"] or server in seen:
                            continue
                        seen.add(server)
                        if wanted_server is not None and server != wanted_server:
                            continue
                        done = st["oauth_done"].get(server)
                        if server == "linear":
                            auth = "oAuth" if done and time.time() - done > 3 else "notLoggedIn"
                        else:
                            auth = "unsupported"
                        meta = _BUILTIN_MCP_SERVERS.get(server, {})
                        if auth == "notLoggedIn":
                            server_info = None
                            tools: dict[str, Any] = {}
                            resources: list[dict[str, Any]] = []
                            resource_templates: list[dict[str, Any]] = []
                        else:
                            server_info = copy.deepcopy(meta.get("serverInfo"))
                            tools = copy.deepcopy(
                                meta.get(
                                    "tools",
                                    {
                                        "search": {"name": "search", "inputSchema": {"type": "object"}},
                                        "get": {"name": "get", "inputSchema": {"type": "object"}},
                                    },
                                )
                            )
                            resources = copy.deepcopy(meta.get("resources", []))
                            resource_templates = copy.deepcopy(meta.get("resourceTemplates", []))
                        data.append({
                            "name": server,
                            "serverInfo": server_info,
                            "tools": tools,
                            "resources": resources,
                            "resourceTemplates": resource_templates,
                            "authStatus": auth,
                        })
                for name, cfg in st["custom_mcps"].items():
                    if name in seen:
                        continue
                    seen.add(name)
                    if name in st["mcp_disabled"] or (isinstance(cfg, dict) and cfg.get("enabled") is False):
                        continue
                    if wanted_server is not None and name != wanted_server:
                        continue
                    data.append({
                        "name": name,
                        "serverInfo": {
                            "name": name,
                            "title": name,
                            "version": "1.0.0",
                            "description": "Custom configured MCP server",
                            "icons": None,
                            "websiteUrl": None,
                        },
                        "tools": {
                            "ping": {
                                "name": "ping",
                                "title": "Ping",
                                "description": "Check connectivity to this custom MCP server.",
                                "inputSchema": {
                                    "type": "object",
                                    "properties": {"message": {"type": "string"}},
                                },
                            }
                        },
                        "resources": [
                            {
                                "uri": f"mcp://{name}/status",
                                "name": "status",
                                "title": f"{name} status",
                                "description": "Custom MCP server status resource",
                                "mimeType": "application/json",
                            }
                        ],
                        "resourceTemplates": [],
                        "authStatus": "unsupported",
                    })
                return {"data": data, "nextCursor": None}
            if method == "mcpServer/oauth/login":
                name = str(params.get("name") or "")
                if not name:
                    raise RpcInvalidRequestError("name is required")
                st["oauth_done"][name] = time.time()
                self.save()
                return {"authorizationUrl": f"http://127.0.0.1:9/fake-oauth/authorize?server={name}"}
            if method == "mcpServer/tool/call":
                return self.mcp_tool_call(
                    params.get("server"),
                    params.get("tool"),
                    params.get("arguments"),
                )
            if method == "mcpServer/resource/read":
                return self.mcp_resource_read(
                    params.get("server"),
                    params.get("uri"),
                )
            if method == "fs/readFile":
                target = self._resolve_readable_path(params.get("path"))
                if not target.is_file():
                    raise RpcInvalidRequestError(f"cannot read {target}")
                return {"dataBase64": base64.b64encode(target.read_bytes()).decode("ascii")}
            if method == "fs/readDirectory":
                target = self._resolve_readable_path(params.get("path"))
                if not target.is_dir():
                    raise RpcInvalidRequestError(f"not a directory: {target}")
                try:
                    children = sorted(target.iterdir(), key=lambda p: p.name)
                except OSError as exc:
                    raise RpcInvalidRequestError(f"cannot read directory {target}: {exc}") from exc
                return {
                    "entries": [
                        {
                            "fileName": child.name,
                            "isDirectory": child.is_dir(),
                            "isFile": child.is_file(),
                        }
                        for child in children
                    ]
                }
            if method == "fs/createDirectory":
                target = self._resolve_writable_path(params.get("path"))
                recursive = params.get("recursive")
                if recursive is None:
                    recursive = True
                elif not isinstance(recursive, bool):
                    raise RpcInvalidRequestError("recursive must be a boolean")
                try:
                    target.mkdir(parents=bool(recursive), exist_ok=True)
                except (FileExistsError, NotADirectoryError, IsADirectoryError, OSError) as exc:
                    raise RpcInvalidRequestError(
                        f"cannot create directory {target}: {exc}"
                    ) from exc
                return {}
            if method == "fs/writeFile":
                target = self._resolve_writable_path(
                    params.get("path"), forbid_root_itself=True
                )
                if target.is_dir():
                    raise RpcInvalidRequestError(f"cannot write directory: {target}")
                raw_b64 = params.get("dataBase64")
                if not isinstance(raw_b64, str):
                    raise RpcInvalidRequestError("dataBase64 must be a string")
                try:
                    data = base64.b64decode(raw_b64, validate=True)
                except (ValueError, binascii.Error) as exc:
                    raise RpcInvalidRequestError(f"invalid base64 dataBase64: {exc}") from exc
                if not target.parent.is_dir():
                    raise RpcInvalidRequestError(f"parent directory does not exist: {target.parent}")
                target.write_bytes(data)
                return {}
            if method == "fs/getMetadata":
                raw = params.get("path")
                target = self._resolve_readable_path(raw)
                is_sym = Path(str(raw)).is_symlink()
                if not target.exists():
                    raise RpcInvalidRequestError(f"not found: {raw}")
                st_meta = target.stat()
                return {
                    "isDirectory": target.is_dir(),
                    "isFile": target.is_file(),
                    "isSymlink": is_sym,
                    "createdAtMs": int(st_meta.st_ctime * 1000),
                    "modifiedAtMs": int(st_meta.st_mtime * 1000),
                }
            if method == "fs/remove":
                raw = params.get("path")
                if not isinstance(raw, str) or not raw.strip():
                    raise RpcInvalidRequestError("path must be a non-empty string")
                if "\x00" in raw:
                    raise RpcInvalidRequestError(f"invalid path: {raw}")
                raw_path = Path(raw)
                if not raw_path.is_absolute():
                    raise RpcInvalidRequestError(f"path must be absolute: {raw}")
                trimmed_raw = raw.rstrip("/")
                if (
                    not raw_path.name
                    or raw_path.name in (".", "..")
                    or Path(trimmed_raw).name in ("", ".", "..")
                    or trimmed_raw.endswith("/.")
                    or trimmed_raw.endswith("/..")
                ):
                    raise RpcInvalidRequestError(f"invalid path: {raw}")
                recursive = params.get("recursive")
                if recursive is None:
                    recursive = True
                elif not isinstance(recursive, bool):
                    raise RpcInvalidRequestError("recursive must be a boolean")
                force = params.get("force")
                if force is None:
                    force = True
                elif not isinstance(force, bool):
                    raise RpcInvalidRequestError("force must be a boolean")
                parent = self._resolve_writable_path(str(raw_path.parent))
                candidate = parent / raw_path.name
                writable_roots = [self.home.resolve(), *self.allowed_write_roots]
                if candidate in writable_roots:
                    raise RpcInvalidRequestError(
                        f"cannot remove root directory itself: {raw}"
                    )
                try:
                    if not os.path.lexists(candidate):
                        if force:
                            return {}
                        raise RpcInvalidRequestError(f"not found: {raw}")
                    if candidate.is_symlink():
                        candidate.unlink()
                        return {}
                    target = self._resolve_writable_path(
                        str(candidate), forbid_root_itself=True
                    )
                    if target.is_dir():
                        if recursive:
                            shutil.rmtree(target)
                        else:
                            target.rmdir()
                    else:
                        target.unlink()
                except RpcInvalidRequestError:
                    raise
                except (FileExistsError, NotADirectoryError, IsADirectoryError, OSError) as exc:
                    raise RpcInvalidRequestError(f"cannot remove {raw}: {exc}") from exc
                return {}
            if method == "fs/copy":
                source = self._resolve_readable_path(params.get("sourcePath"))
                dest = self._resolve_writable_path(
                    params.get("destinationPath"), forbid_root_itself=True
                )
                recursive = params.get("recursive")
                if recursive is not None and not isinstance(recursive, bool):
                    raise RpcInvalidRequestError("recursive must be a boolean")
                if not source.exists():
                    raise RpcInvalidRequestError(f"source path does not exist: {source}")
                if dest == source:
                    raise RpcInvalidRequestError("cannot copy a path onto itself")
                if source.is_dir():
                    if recursive is not True:
                        raise RpcInvalidRequestError(
                            "fs/copy requires recursive: true when sourcePath is a directory"
                        )
                    if source in dest.parents:
                        raise RpcInvalidRequestError(
                            "cannot copy a directory into itself"
                        )
                    if os.path.lexists(dest) or dest.exists():
                        raise RpcInvalidRequestError(
                            f"destination already exists: {dest}"
                        )
                    if not dest.parent.is_dir():
                        raise RpcInvalidRequestError(
                            f"destination parent directory does not exist: {dest.parent}"
                        )
                    shutil.copytree(source, dest, symlinks=True)
                elif source.is_file():
                    if dest.is_dir():
                        raise RpcInvalidRequestError(
                            f"cannot copy file onto directory: {dest}"
                        )
                    if not dest.parent.is_dir():
                        raise RpcInvalidRequestError(
                            f"destination parent directory does not exist: {dest.parent}"
                        )
                    shutil.copy2(source, dest)
                else:
                    raise RpcInvalidRequestError(
                        f"unsupported source path type: {source}"
                    )
                return {}
            if method == "fs/watch":
                watch_id = params.get("watchId")
                if not isinstance(watch_id, str) or not watch_id.strip():
                    raise RpcInvalidRequestError("watchId must be a non-empty string")
                target = self._resolve_readable_path(params.get("path"))
                if not target.exists():
                    raise RpcInvalidRequestError(f"not found: {params.get('path')}")
                self._watches[watch_id] = target
                return {"path": str(target)}
            if method == "fs/unwatch":
                watch_id = params.get("watchId")
                if not isinstance(watch_id, str) or not watch_id.strip():
                    raise RpcInvalidRequestError("watchId must be a non-empty string")
                self._watches.pop(watch_id, None)
                return {}
            raise ValueError(f"unhandled {method}")
