"""Deterministic plugins/skills/MCP fixture for fake-codex-server.py.

Serves plugin/list, plugin/read, plugin/install, plugin/uninstall, skills/list,
skills/config/write, mcpServerStatus/list, mcpServer/oauth/login,
marketplace/add and fs/readFile (logo assets only). State lives in
`state["plugins"]` so install/uninstall/toggle persist in state.json.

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
import time
from pathlib import Path
from typing import Any, Callable

MARKETPLACE = "openai-api-curated"
RESERVED_MARKETPLACES = {"openai-curated"}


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
    def __init__(self, codex_home: Path, state: dict[str, Any], save: Callable[[], None]) -> None:
        self.home = codex_home
        self.state = state
        self.save = save
        st = state.setdefault("plugins", {})
        if "installed" not in st:
            st["installed"] = [f"{n}@{MARKETPLACE}" for n in PREINSTALLED]
        st.setdefault("skills_off", [])
        st.setdefault("extra_marketplaces", [])
        st.setdefault("oauth_done", {})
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
            "enabled": installed,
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
        raise ValueError(f"plugin `{wanted}` was not found")

    def _skill_summaries(self, plugin: dict[str, Any]) -> list[dict[str, Any]]:
        off = set(self.state["plugins"]["skills_off"])
        return [{
            "name": skill, "description": desc, "shortDescription": None, "interface": None,
            "path": self._skill_path(plugin, skill), "enabled": self._skill_path(plugin, skill) not in off,
        } for skill, desc in plugin["skills"]]

    # -- dispatch -----------------------------------------------------------
    def handles(self, method: str) -> bool:
        return method in {
            "plugin/list", "plugin/installed", "plugin/read", "plugin/install", "plugin/uninstall",
            "skills/list", "skills/config/write", "mcpServerStatus/list", "mcpServer/oauth/login",
            "marketplace/add", "fs/readFile",
        }

    def handle(self, method: str, params: dict[str, Any]) -> Any:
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
                raise ValueError("failed to install terraform-helper: simulated download error")
            pid = f"{plugin['name']}@{market}"
            if pid not in st["installed"]:
                st["installed"].append(pid)
            self.save()
            return {"authPolicy": "ON_USE", "appsNeedingAuth": []}
        if method == "plugin/uninstall":
            pid = str(params.get("pluginId") or "")
            if pid in st["installed"]:
                st["installed"].remove(pid)
            self.save()
            return {}
        if method == "marketplace/add":
            source = str(params.get("source") or "").strip()
            name = source.rstrip("/").split("/")[-1]
            if name.endswith(".git"):
                name = name[:-4]
            name = name or "marketplace"
            if name in RESERVED_MARKETPLACES or source.rstrip("/").endswith("openai/plugins") \
                    or source.rstrip("/").endswith("openai/plugins.git"):
                raise ValueError(
                    "marketplace `openai-curated` is reserved and cannot be added from this source")
            already = name in st["extra_marketplaces"]
            if not already:
                st["extra_marketplaces"].append(name)
                self.save()
            return {"marketplaceName": name, "installedRoot": str(self.root / name), "alreadyAdded": already}
        if method == "skills/list":
            off = set(st["skills_off"])
            skills = []
            for name, desc, scope in BASE_SKILLS:
                path = str(self.root / "_base" / name / "SKILL.md")
                skills.append({"name": name, "description": desc, "path": path, "scope": scope,
                               "enabled": path not in off})
            for plugin in PLUGINS:
                if self._plugin_id(plugin["name"]) not in st["installed"]:
                    continue
                for skill, desc in plugin["skills"]:
                    path = self._skill_path(plugin, skill)
                    skills.append({"name": skill, "description": desc, "path": path, "scope": "user",
                                   "enabled": path not in off})
            cwd = (params.get("cwds") or [str(self.home)])[0]
            return {"data": [{"cwd": cwd, "skills": skills, "errors": []}]}
        if method == "skills/config/write":
            path = params.get("path")
            if not path:
                raise ValueError("path is required")
            off = st["skills_off"]
            if params.get("enabled"):
                if path in off:
                    off.remove(path)
            elif path not in off:
                off.append(path)
            self.save()
            return {"effectiveEnabled": bool(params.get("enabled"))}
        if method == "mcpServerStatus/list":
            data = []
            for plugin in PLUGINS:
                if self._plugin_id(plugin["name"]) not in st["installed"]:
                    continue
                for server in plugin["mcp"]:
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
            return {"data": data, "nextCursor": None}
        if method == "mcpServer/oauth/login":
            name = str(params.get("name") or "")
            st["oauth_done"][name] = time.time()
            self.save()
            return {"authorizationUrl": f"http://127.0.0.1:9/fake-oauth/authorize?server={name}"}
        if method == "fs/readFile":
            target = Path(str(params.get("path") or "")).resolve()
            root = self.root.resolve()
            if root not in target.parents or not target.is_file():
                raise ValueError(f"cannot read {target}")
            return {"dataBase64": base64.b64encode(target.read_bytes()).decode("ascii")}
        raise ValueError(f"unhandled {method}")
