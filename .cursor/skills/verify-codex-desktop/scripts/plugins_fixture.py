"""Deterministic plugins/skills/MCP fixture for fake-codex-server.py.

Serves plugin/list, plugin/installed, plugin/read, plugin/install, plugin/uninstall,
skills/list, skills/config/write, mcpServerStatus/list, mcpServer/oauth/login,
marketplace/add, marketplace/remove, marketplace/upgrade, config/mcpServer/reload,
and fs/{readFile,readDirectory,writeFile,createDirectory,getMetadata,remove} (reads allowed in $CODEX_HOME + allowed_read_roots; writes confined to $CODEX_HOME),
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
import os
import shutil
import threading
import time
from pathlib import Path
from typing import Any, Callable

MARKETPLACE = "openai-api-curated"
RESERVED_MARKETPLACES = {"openai-curated"}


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
    ) -> None:
        self.home = codex_home
        self.state = state
        self.save = save
        self.lock = lock if lock is not None else threading.RLock()
        self.allowed_read_roots = [Path(p).resolve() for p in (allowed_read_roots or [])]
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

    # -- dispatch -----------------------------------------------------------
    def handles(self, method: str) -> bool:
        return method in {
            "plugin/list", "plugin/installed", "plugin/read", "plugin/install", "plugin/uninstall",
            "skills/list", "skills/config/write", "mcpServerStatus/list", "mcpServer/oauth/login",
            "marketplace/add", "marketplace/remove", "marketplace/upgrade",
            "config/mcpServer/reload",
            "fs/readFile", "fs/readDirectory", "fs/writeFile", "fs/createDirectory", "fs/getMetadata", "fs/remove",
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
                        skills.append({
                            "name": name,
                            "description": desc,
                            "path": path,
                            "scope": "user",
                            "enabled": path not in off and path not in off_resolved,
                        })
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
                        done = st["oauth_done"].get(server)
                        if server == "linear":
                            auth = "oAuth" if done and time.time() - done > 3 else "notLoggedIn"
                        else:
                            auth = "unsupported"
                        tools = {} if auth == "notLoggedIn" else {
                            "search": {"name": "search", "inputSchema": {"type": "object"}},
                            "get": {"name": "get", "inputSchema": {"type": "object"}},
                        }
                        data.append({"name": server, "serverInfo": None, "tools": tools, "resources": [],
                                     "resourceTemplates": [], "authStatus": auth})
                for name, cfg in st["custom_mcps"].items():
                    if name in seen:
                        continue
                    seen.add(name)
                    if name in st["mcp_disabled"] or (isinstance(cfg, dict) and cfg.get("enabled") is False):
                        continue
                    data.append({
                        "name": name,
                        "serverInfo": None,
                        "tools": {"ping": {"name": "ping", "inputSchema": {"type": "object"}}},
                        "resources": [],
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
                target = self._resolve_home_path(params.get("path"))
                recursive = params.get("recursive")
                if recursive is None:
                    recursive = True
                elif not isinstance(recursive, bool):
                    raise RpcInvalidRequestError("recursive must be a boolean")
                target.mkdir(parents=bool(recursive), exist_ok=True)
                return {}
            if method == "fs/writeFile":
                target = self._resolve_home_path(params.get("path"))
                if target == self.home.resolve() or target.is_dir():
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
                parent = self._resolve_home_path(str(raw_path.parent))
                candidate = parent / raw_path.name
                home_root = self.home.resolve()
                if not os.path.lexists(candidate):
                    if force:
                        return {}
                    raise RpcInvalidRequestError(f"not found: {raw}")
                if candidate.is_symlink():
                    candidate.unlink()
                    return {}
                target = self._resolve_home_path(str(candidate))
                if target == home_root:
                    raise RpcInvalidRequestError(f"path outside CODEX_HOME: {raw}")
                if target.is_dir():
                    if recursive:
                        shutil.rmtree(target)
                    else:
                        target.rmdir()
                else:
                    target.unlink()
                return {}
            raise ValueError(f"unhandled {method}")
