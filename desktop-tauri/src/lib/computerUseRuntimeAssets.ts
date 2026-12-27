export type BrowserRuntimeId = "chrome" | "edge";

export type ComputerUseSkillKind = "browser" | "excel" | "word" | "computer";

export interface BrowserExtensionAssets {
  manifestJson: string;
  backgroundJs: string;
  contentJs: string;
  tokenJson: string;
  readmeMd: string;
}

export const EXTENSION_VERSION = "0.2.0";
export const CHROME_BRIDGE_PORT = 18971;
export const EDGE_BRIDGE_PORT = 18972;
export const BROWSER_BRIDGE_PORT = CHROME_BRIDGE_PORT;

export function browserBridgePort(browser: "chrome" | "edge"): number {
  return browser === "edge" ? EDGE_BRIDGE_PORT : CHROME_BRIDGE_PORT;
}

export function buildBrowserExtensionAssets(
  browser: BrowserRuntimeId,
  bridgeToken: string,
): BrowserExtensionAssets {
  const browserLabel = browser === "chrome" ? "Google Chrome" : "Microsoft Edge";
  const port = browserBridgePort(browser);
  const manifestJson =
    JSON.stringify(
      {
        manifest_version: 3,
        name: `Codex Browser Bridge (${browserLabel})`,
        version: EXTENSION_VERSION,
        description:
          "Local browser automation bridge connecting Codex to open tabs over 127.0.0.1.",
        permissions: ["activeTab", "tabs", "scripting", "alarms"],
        host_permissions: ["http://127.0.0.1/*", "<all_urls>"],
        background: {
          service_worker: "background.js",
        },
        content_scripts: [
          {
            matches: ["<all_urls>"],
            js: ["content.js"],
            run_at: "document_idle",
          },
        ],
      },
      null,
      2,
    ) + "\n";

  const backgroundJs = [
    `const BRIDGE_BROWSER = ${JSON.stringify(browser)};`,
    `const BRIDGE_PORT = ${port};`,
    `const BRIDGE_URL = "http://127.0.0.1:${port}";`,
    `const BRIDGE_TOKEN = ${JSON.stringify(bridgeToken)};`,
    "const MIN_POLL_MS = 350;",
    "const IDLE_POLL_MS = 1000;",
    "const MAX_BACKOFF_MS = 1500;",
    'const KEEPALIVE_ALARM = "codex-bridge-keepalive";',
    "",
    "let pollTimer = null;",
    "let nextPollAt = 0;",
    "let backoffMs = IDLE_POLL_MS;",
    "let polling = false;",
    "let wakeupPending = false;",
    "",
    "function ensureKeepaliveAlarm(forceCreate) {",
    "  try {",
    "    if (!chrome.alarms || typeof chrome.alarms.create !== 'function') return;",
    "    if (forceCreate || typeof chrome.alarms.get !== 'function') {",
    '      chrome.alarms.create("codex-bridge-keepalive", { periodInMinutes: 0.4 });',
    "      return;",
    "    }",
    "    chrome.alarms.get(KEEPALIVE_ALARM, function (existing) {",
    "      if (!existing) {",
    '        chrome.alarms.create("codex-bridge-keepalive", { periodInMinutes: 0.4 });',
    "      }",
    "    });",
    "  } catch (_err) {",
    "    // Ignore alarm registration errors.",
    "  }",
    "}",
    "",
    "function mapTab(tab) {",
    "  return {",
    "    id: typeof tab.id === 'number' ? tab.id : null,",
    "    windowId: typeof tab.windowId === 'number' ? tab.windowId : null,",
    "    active: Boolean(tab.active),",
    "    title: typeof tab.title === 'string' ? tab.title : '',",
    "    url: typeof tab.url === 'string' ? tab.url : '',",
    "  };",
    "}",
    "",
    "async function getActiveTab() {",
    "  const focused = await chrome.tabs.query({ active: true, lastFocusedWindow: true });",
    "  if (focused.length > 0) return focused[0];",
    "  const anyActive = await chrome.tabs.query({ active: true });",
    "  if (anyActive.length > 0) return anyActive[0];",
    "  throw new Error('No active browser tab found');",
    "}",
    "",
    "async function resolveTargetTabId(params) {",
    "  if (params && typeof params.tabId === 'number') return params.tabId;",
    "  const active = await getActiveTab();",
    "  if (typeof active.id !== 'number') throw new Error('Active tab has no numeric id');",
    "  return active.id;",
    "}",
    "",
    "async function sendToContent(tabId, payload) {",
    "  try {",
    "    return await chrome.tabs.sendMessage(tabId, payload);",
    "  } catch (_firstErr) {",
    "    await chrome.scripting.executeScript({ target: { tabId: tabId }, files: ['content.js'] });",
    "    return await chrome.tabs.sendMessage(tabId, payload);",
    "  }",
    "}",
    "",
    "async function executeCommand(cmd) {",
    "  const action = cmd && typeof cmd.action === 'string' ? cmd.action : '';",
    "  const params = cmd && typeof cmd.params === 'object' && cmd.params !== null ? cmd.params : {};",
    "  switch (action) {",
    "    case 'ping': {",
    "      const tabs = await chrome.tabs.query({});",
    "      let active = null;",
    "      try {",
    "        active = await getActiveTab();",
    "      } catch (_err) {",
    "        active = null;",
    "      }",
    "      return {",
    "        ok: true,",
    "        browser: BRIDGE_BROWSER,",
    "        port: BRIDGE_PORT,",
    "        extensionVersion: chrome.runtime.getManifest().version,",
    "        tabCount: tabs.length,",
    "        activeTab: active",
    "          ? {",
    "              id: active.id ?? null,",
    "              title: active.title ?? '',",
    "              url: active.url ?? '',",
    "            }",
    "          : null,",
    "      };",
    "    }",
    "    case 'list_tabs': {",
    "      const tabs = await chrome.tabs.query({});",
    "      return { tabs: tabs.map(mapTab) };",
    "    }",
    "    case 'active_tab': {",
    "      const tab = await getActiveTab();",
    "      return { tab: mapTab(tab) };",
    "    }",
    "    case 'open_url': {",
    "      const url = typeof params.url === 'string' ? params.url.trim() : '';",
    "      if (!url) throw new Error('open_url requires params.url');",
    "      let parsedUrl;",
    "      try {",
    "        parsedUrl = new URL(url);",
    "      } catch (_urlErr) {",
    "        throw new Error('open_url received an invalid URL');",
    "      }",
    "      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {",
    "        throw new Error('open_url only allows http:// and https:// URLs (blocked ' + parsedUrl.protocol + ')');",
    "      }",
    "      if (typeof params.tabId === 'number') {",
    "        const updated = await chrome.tabs.update(params.tabId, { url: url, active: true });",
    "        return { tab: mapTab(updated) };",
    "      }",
    "      if (params.newTab === false) {",
    "        const active = await getActiveTab();",
    "        const updated = await chrome.tabs.update(active.id, { url: url, active: true });",
    "        return { tab: mapTab(updated) };",
    "      }",
    "      const created = await chrome.tabs.create({ url: url, active: true });",
    "      return { tab: mapTab(created) };",
    "    }",
    "    case 'extract_page': {",
    "      const tabId = await resolveTargetTabId(params);",
    "      const res = await sendToContent(tabId, {",
    "        type: 'extract_text',",
    "        selector: typeof params.selector === 'string' ? params.selector : null,",
    "        maxChars: typeof params.maxChars === 'number' ? params.maxChars : 20000,",
    "      });",
    "      if (!res || res.ok === false) throw new Error((res && res.error) || 'extract_page failed');",
    "      return res;",
    "    }",
    "    case 'click': {",
    "      const tabId = await resolveTargetTabId(params);",
    "      const res = await sendToContent(tabId, {",
    "        type: 'click_selector',",
    "        selector: typeof params.selector === 'string' ? params.selector : '',",
    "        text: typeof params.text === 'string' ? params.text : null,",
    "      });",
    "      if (!res || res.ok === false) throw new Error((res && res.error) || 'click failed');",
    "      return res;",
    "    }",
    "    case 'fill': {",
    "      const tabId = await resolveTargetTabId(params);",
    "      const res = await sendToContent(tabId, {",
    "        type: 'fill_selector',",
    "        selector: typeof params.selector === 'string' ? params.selector : '',",
    "        value: params.value !== undefined && params.value !== null ? String(params.value) : '',",
    "      });",
    "      if (!res || res.ok === false) throw new Error((res && res.error) || 'fill failed');",
    "      return res;",
    "    }",
    "    case 'capture_visible_tab': {",
    "      const active = await getActiveTab();",
    "      if (!active || typeof active.windowId !== 'number') {",
    "        throw new Error('No capturable active tab found');",
    "      }",
    "      const dataUrl = await chrome.tabs.captureVisibleTab(active.windowId, { format: 'png' });",
    "      if (typeof dataUrl !== 'string' || !dataUrl) {",
    "        throw new Error('No capturable active tab found');",
    "      }",
    "      return { ok: true, dataUrl: dataUrl };",
    "    }",
    "    default:",
    "      throw new Error('Unsupported bridge action: ' + action);",
    "  }",
    "}",
    "",
    "async function postResult(payload) {",
    "  await fetch(BRIDGE_URL + '/result', {",
    "    method: 'POST',",
    "    headers: {",
    "      'Content-Type': 'application/json',",
    "      'X-Codex-Bridge-Token': BRIDGE_TOKEN,",
    "    },",
    "    body: JSON.stringify(payload),",
    "  });",
    "}",
    "",
    "function schedulePoll(delayMs) {",
    "  const delay = Math.max(0, Number(delayMs) || 0);",
    "  const targetAt = Date.now() + delay;",
    "  if (pollTimer !== null) {",
    "    if (nextPollAt <= targetAt) return;",
    "    clearTimeout(pollTimer);",
    "    pollTimer = null;",
    "  }",
    "  nextPollAt = targetAt;",
    "  pollTimer = setTimeout(function () {",
    "    pollTimer = null;",
    "    nextPollAt = 0;",
    "    void pollOnce();",
    "  }, delay);",
    "}",
    "",
    "function wakeupPoll(resetBackoff, forceAlarm) {",
    "  ensureKeepaliveAlarm(Boolean(forceAlarm));",
    "  if (resetBackoff) {",
    "    backoffMs = MIN_POLL_MS;",
    "  } else if (backoffMs > IDLE_POLL_MS) {",
    "    backoffMs = IDLE_POLL_MS;",
    "  }",
    "  if (polling) {",
    "    wakeupPending = true;",
    "    return;",
    "  }",
    "  schedulePoll(50);",
    "}",
    "",
    "async function pollOnce() {",
    "  if (polling) return;",
    "  polling = true;",
    "  try {",
    "    const response = await fetch(BRIDGE_URL + '/next', {",
    "      method: 'GET',",
    "      headers: { 'X-Codex-Bridge-Token': BRIDGE_TOKEN },",
    "      cache: 'no-store',",
    "    });",
    "    if (response.status === 204) {",
    "      backoffMs = IDLE_POLL_MS;",
    "      return;",
    "    }",
    "    if (!response.ok) {",
    "      backoffMs = Math.min(MAX_BACKOFF_MS, Math.round(backoffMs * 1.5));",
    "      return;",
    "    }",
    "    const cmd = await response.json();",
    "    if (!cmd || !cmd.id) {",
    "      backoffMs = IDLE_POLL_MS;",
    "      return;",
    "    }",
    "    backoffMs = MIN_POLL_MS;",
    "    try {",
    "      const result = await executeCommand(cmd);",
    "      await postResult({ id: cmd.id, ok: true, result: result });",
    "    } catch (err) {",
    "      await postResult({",
    "        id: cmd.id,",
    "        ok: false,",
    "        error: err && err.message ? err.message : String(err),",
    "      });",
    "    }",
    "  } catch (_err) {",
    "    // Local bridge server is offline when no CLI command is active; back off silently.",
    "    backoffMs = Math.min(MAX_BACKOFF_MS, Math.round(backoffMs * 1.5));",
    "  } finally {",
    "    polling = false;",
    "    const nextDelay = wakeupPending ? 50 : backoffMs;",
    "    wakeupPending = false;",
    "    schedulePoll(nextDelay);",
    "  }",
    "}",
    "",
    "chrome.runtime.onInstalled.addListener(function () {",
    "  wakeupPoll(true, true);",
    "});",
    "",
    "chrome.runtime.onStartup.addListener(function () {",
    "  wakeupPoll(true, true);",
    "});",
    "",
    "if (chrome.alarms && chrome.alarms.onAlarm) {",
    "  chrome.alarms.onAlarm.addListener(function (alarm) {",
    "    if (!alarm || alarm.name === KEEPALIVE_ALARM) {",
    "      wakeupPoll(false, false);",
    "    }",
    "  });",
    "}",
    "",
    "if (chrome.tabs && chrome.tabs.onActivated) {",
    "  chrome.tabs.onActivated.addListener(function () {",
    "    wakeupPoll(false, false);",
    "  });",
    "}",
    "",
    "if (chrome.tabs && chrome.tabs.onCreated) {",
    "  chrome.tabs.onCreated.addListener(function () {",
    "    wakeupPoll(false, false);",
    "  });",
    "}",
    "",
    "if (chrome.tabs && chrome.tabs.onUpdated) {",
    "  chrome.tabs.onUpdated.addListener(function () {",
    "    wakeupPoll(false, false);",
    "  });",
    "}",
    "",
    "if (chrome.windows && chrome.windows.onFocusChanged) {",
    "  chrome.windows.onFocusChanged.addListener(function () {",
    "    wakeupPoll(false, false);",
    "  });",
    "}",
    "",
    "wakeupPoll(true, true);",
    "",
  ].join("\n");

  const contentJs = [
    "(function () {",
    "  if (globalThis.__codexBridgeContentLoaded) return;",
    "  globalThis.__codexBridgeContentLoaded = true;",
    "",
    "  function findClickableByText(text) {",
    "    const needle = String(text || '').trim().toLowerCase();",
    "    if (!needle) return null;",
    "    const nodes = document.querySelectorAll('a, button, [role=\"button\"], input[type=\"submit\"], input[type=\"button\"]');",
    "    for (const node of nodes) {",
    "      const label = (node.innerText || node.textContent || node.value || node.getAttribute('aria-label') || '').trim().toLowerCase();",
    "      if (label === needle || label.includes(needle)) return node;",
    "    }",
    "    return null;",
    "  }",
    "",
    "  function setInputValue(el, value) {",
    "    if (el.isContentEditable) {",
    "      el.textContent = value;",
    "      el.dispatchEvent(new Event('input', { bubbles: true }));",
    "      el.dispatchEvent(new Event('change', { bubbles: true }));",
    "      return;",
    "    }",
    "    const proto = el.tagName === 'TEXTAREA'",
    "      ? globalThis.HTMLTextAreaElement && globalThis.HTMLTextAreaElement.prototype",
    "      : el.tagName === 'SELECT'",
    "        ? globalThis.HTMLSelectElement && globalThis.HTMLSelectElement.prototype",
    "        : globalThis.HTMLInputElement && globalThis.HTMLInputElement.prototype;",
    "    const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;",
    "    if (descriptor && typeof descriptor.set === 'function') {",
    "      descriptor.set.call(el, value);",
    "    } else {",
    "      el.value = value;",
    "    }",
    "    el.dispatchEvent(new Event('input', { bubbles: true }));",
    "    el.dispatchEvent(new Event('change', { bubbles: true }));",
    "  }",
    "",
    "  chrome.runtime.onMessage.addListener(function (message, _sender, sendResponse) {",
    "    try {",
    "      const kind = message && message.type;",
    "      if (kind === 'extract_text') {",
    "        const selector = message.selector;",
    "        const root = selector ? document.querySelector(selector) : (document.body || document.documentElement);",
    "        if (!root) {",
    "          sendResponse({ ok: false, error: 'Selector not found: ' + selector });",
    "          return false;",
    "        }",
    "        const maxChars = typeof message.maxChars === 'number' && message.maxChars > 0 ? message.maxChars : 20000;",
    "        const raw = typeof root.innerText === 'string' ? root.innerText : (root.textContent || '');",
    "        const text = raw.trim().slice(0, maxChars);",
    "        sendResponse({",
    "          ok: true,",
    "          title: document.title || '',",
    "          url: location.href,",
    "          text: text,",
    "          truncated: raw.trim().length > maxChars,",
    "        });",
    "        return false;",
    "      }",
    "",
    "      if (kind === 'click_selector') {",
    "        let target = message.selector ? document.querySelector(message.selector) : null;",
    "        if (!target && message.text) target = findClickableByText(message.text);",
    "        if (!target) {",
    "          sendResponse({ ok: false, error: 'Element not found for click' });",
    "          return false;",
    "        }",
    "        if (typeof target.scrollIntoView === 'function') {",
    "          target.scrollIntoView({ block: 'center', inline: 'center' });",
    "        }",
    "        if (typeof target.focus === 'function') target.focus();",
    "        target.click();",
    "        sendResponse({",
    "          ok: true,",
    "          tagName: target.tagName,",
    "          text: (target.innerText || target.textContent || '').trim().slice(0, 120),",
    "        });",
    "        return false;",
    "      }",
    "",
    "      if (kind === 'fill_selector') {",
    "        const target = message.selector ? document.querySelector(message.selector) : null;",
    "        if (!target) {",
    "          sendResponse({ ok: false, error: 'Element not found: ' + (message.selector || '') });",
    "          return false;",
    "        }",
    "        if (typeof target.scrollIntoView === 'function') {",
    "          target.scrollIntoView({ block: 'center', inline: 'center' });",
    "        }",
    "        if (typeof target.focus === 'function') target.focus();",
    "        setInputValue(target, message.value !== undefined && message.value !== null ? String(message.value) : '');",
    "        sendResponse({ ok: true, tagName: target.tagName });",
    "        return false;",
    "      }",
    "",
    "      sendResponse({ ok: false, error: 'Unknown content message type: ' + String(kind) });",
    "    } catch (err) {",
    "      sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });",
    "    }",
    "    return false;",
    "  });",
    "})();",
    "",
  ].join("\n");

  const tokenJson =
    JSON.stringify(
      {
        browser,
        port,
        token: bridgeToken,
      },
      null,
      2,
    ) + "\n";

  const extensionsUrl = browser === "chrome" ? "chrome://extensions" : "edge://extensions";
  const readmeMd = [
    `# Codex Browser Bridge (${browserLabel}) v${EXTENSION_VERSION}`,
    "",
    "## Load the unpacked extension",
    "",
    `1. Open \`${extensionsUrl}\` in ${browserLabel}.`,
    "2. Enable **Developer mode**.",
    "3. Click **Load unpacked** and select this extension directory (if upgrading from an earlier version, click the extension's reload icon).",
    "4. Click **Test connection** in Codex Settings -> Integrations -> Computer use (Manage) to verify live bridge connectivity, and enable the browser toggle when ready.",
    "",
    "## Localhost Bridge Security",
    "",
    `- This ${browserLabel} bridge binds strictly to \`127.0.0.1:${port}\` (Google Chrome uses port \`${CHROME_BRIDGE_PORT}\`; Microsoft Edge uses port \`${EDGE_BRIDGE_PORT}\`).`,
    "- Every `/next` and `/result` request requires the shared secret in `bridge-token.json` via the `X-Codex-Bridge-Token` header.",
    "- Keep `bridge-token.json` private to your local machine and do not share it.",
    "",
  ].join("\n");

  return {
    manifestJson,
    backgroundJs,
    contentJs,
    tokenJson,
    readmeMd,
  };
}

export function buildBrowserHelperPy(): string {
  return String.raw`#!/usr/bin/env python3
"""Codex local browser bridge helper CLI (stdlib only)."""

import argparse
import errno
import hmac
import http.server
import ipaddress
import json
import math
import sys
import threading
import time
import urllib.parse
import uuid
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
POLICY_PATH = BASE_DIR / "policy.json"
EXTENSIONS_DIR = BASE_DIR / "extensions"
BROWSER_PORTS = {
    "chrome": 18971,
    "edge": 18972,
}
DEFAULT_PORT = BROWSER_PORTS["chrome"]
MAX_BODY_BYTES = 10 * 1024 * 1024
SUPPORTED_BROWSERS = ("chrome", "edge")


def _default_port_for_browser(browser):
    return BROWSER_PORTS.get(browser, DEFAULT_PORT)


def _emit_stdout(payload):
    print(json.dumps(payload, indent=2))


def _fail(message, code=2, extra=None):
    payload = {"ok": False, "error": message}
    if isinstance(extra, dict):
        payload.update(extra)
    sys.stderr.write(json.dumps(payload) + "\n")
    sys.exit(code)


def _load_policy():
    if not POLICY_PATH.is_file():
        return None, f"Policy file not found: {POLICY_PATH}"
    try:
        data = json.loads(POLICY_PATH.read_text(encoding="utf-8"))
    except Exception as exc:
        return None, f"Failed to parse policy.json: {exc}"
    if not isinstance(data, dict):
        return None, "policy.json root must be a JSON object"
    return data, None


def _browser_info(policy, browser):
    browsers = policy.get("browsers") if isinstance(policy, dict) else {}
    entry = browsers.get(browser) if isinstance(browsers, dict) else None
    if not isinstance(entry, dict):
        entry = {}
    ext_dir = str(entry.get("extensionDir") or (EXTENSIONS_DIR / browser))
    installed = bool(entry.get("installed"))
    enabled = bool(entry.get("enabled"))
    token_path = Path(ext_dir) / "bridge-token.json"
    if not token_path.is_file():
        token_path = EXTENSIONS_DIR / browser / "bridge-token.json"
    port = _default_port_for_browser(browser)
    if token_path.is_file():
        try:
            token_data = json.loads(token_path.read_text(encoding="utf-8"))
            raw_port = token_data.get("port") if isinstance(token_data, dict) else None
            if (
                isinstance(raw_port, int)
                and not isinstance(raw_port, bool)
                and 1 <= raw_port <= 65535
            ):
                port = raw_port
        except Exception:
            pass
    return {
        "installed": installed,
        "enabled": enabled,
        "ready": installed and enabled,
        "extensionDir": ext_dir,
        "port": port,
        "tokenFileExists": token_path.is_file(),
        "tokenPath": str(token_path),
    }


def _collect_browsers(policy):
    return {browser: _browser_info(policy, browser) for browser in SUPPORTED_BROWSERS}


def _require_ready(policy, target_browser=None, allow_disabled=False):
    if bool(policy.get("policyLocked")):
        _fail(
            "Browser automation is disabled by managed requirements.",
            code=2,
            extra={"policyLocked": True},
        )
    browsers = _collect_browsers(policy)
    if target_browser is not None:
        info = browsers.get(target_browser)
        if not info:
            _fail(
                f"Unsupported browser '{target_browser}'.",
                code=2,
                extra={"browser": target_browser, "browsers": browsers},
            )
        if allow_disabled:
            return target_browser, browsers
        if not info["installed"] or not info["enabled"]:
            _fail(
                f"Browser '{target_browser}' is not installed and enabled in policy.json.",
                code=2,
                extra={"browser": target_browser, "browsers": browsers},
            )
        return target_browser, browsers
    for browser in SUPPORTED_BROWSERS:
        info = browsers[browser]
        if info["installed"] and info["enabled"]:
            return browser, browsers
    if allow_disabled:
        for browser in SUPPORTED_BROWSERS:
            info = browsers[browser]
            if info["installed"] or info["tokenFileExists"]:
                return browser, browsers
    _fail(
        "No browser extension is installed and enabled in policy.json.",
        code=2,
        extra={"browsers": browsers},
    )


def _cmd_status(args):
    policy, err = _load_policy()
    if err:
        _fail(err, code=2)
    selected, browsers = _require_ready(policy, args.browser)
    _emit_stdout(
        {
            "ok": True,
            "policyLocked": bool(policy.get("policyLocked")),
            "activeBrowser": selected,
            "browsers": browsers,
        }
    )


def _cmd_check(args):
    policy, err = _load_policy()
    if err:
        _fail(err, code=2)
    selected, browsers = _require_ready(policy, args.browser)
    info = browsers[selected]
    _emit_stdout(
        {
            "ok": True,
            "browser": selected,
            "port": info["port"],
            "installed": info["installed"],
            "enabled": info["enabled"],
            "extensionDir": info["extensionDir"],
            "tokenFileExists": info["tokenFileExists"],
        }
    )


def _cmd_eval_hint(_args):
    policy, _ = _load_policy()
    browsers = _collect_browsers(policy) if policy else {}
    _emit_stdout(
        {
            "ok": True,
            "skill": "codex-browser-use",
            "version": "0.2.0",
            "bridgePort": DEFAULT_PORT,
            "bridgePorts": BROWSER_PORTS,
            "actions": [
                "ping",
                "list_tabs",
                "active_tab",
                "open_url",
                "extract_page",
                "click",
                "fill",
                "capture_visible_tab",
            ],
            "example": f'python3 "{Path(__file__).resolve()}" serve-once --browser chrome --action list_tabs',
            "browsers": browsers,
        }
    )


def _load_bridge_config(browser_info, browser):
    token_path = Path(browser_info["tokenPath"])
    if not token_path.is_file():
        _fail(f"Bridge token file missing: {token_path}", code=2)
    try:
        data = json.loads(token_path.read_text(encoding="utf-8"))
    except Exception as exc:
        _fail(f"Failed to read bridge token file: {exc}", code=2)
    if not isinstance(data, dict):
        _fail("bridge-token.json must be a JSON object", code=2)
    token = data.get("token")
    if not isinstance(token, str) or not token:
        _fail("bridge-token.json does not contain a valid token", code=2)
    raw_port = data.get("port")
    if (
        isinstance(raw_port, int)
        and not isinstance(raw_port, bool)
        and 1 <= raw_port <= 65535
    ):
        port = raw_port
    else:
        port = _default_port_for_browser(browser)
    return token, port


class _ReusableThreadingHTTPServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def handle_error(self, request, client_address):
        _, exc, _ = sys.exc_info()
        if isinstance(exc, (BrokenPipeError, ConnectionResetError)):
            return
        super().handle_error(request, client_address)


def _cmd_serve_once(args):
    if args.allow_disabled_probe and args.action != "ping":
        _fail(
            "--allow-disabled-probe is only permitted with --action ping.",
            code=2,
            extra={"action": args.action},
        )

    if not math.isfinite(args.timeout) or args.timeout <= 0:
        _fail("--timeout must be a finite number > 0", code=1)

    allow_disabled = bool(args.allow_disabled_probe and args.action == "ping")
    policy, err = _load_policy()
    if err:
        if allow_disabled and not POLICY_PATH.exists():
            policy = {}
        else:
            _fail(err, code=2)

    selected, browsers = _require_ready(
        policy, args.browser, allow_disabled=allow_disabled
    )
    expected_token, default_port = _load_bridge_config(browsers[selected], selected)
    port = args.port if args.port is not None else default_port
    if port < 1 or port > 65535:
        _fail(f"Invalid bridge port: {port}", code=1)

    raw_params = (
        args.payload_json
        if args.payload_json is not None
        else (args.params_json if args.params_json is not None else "{}")
    )
    try:
        params = json.loads(raw_params) if raw_params else {}
    except Exception as exc:
        _fail(f"Invalid payload JSON: {exc}", code=1)
    if not isinstance(params, dict):
        _fail("Payload JSON must decode to a JSON object", code=1)

    cmd_id = uuid.uuid4().hex
    lock = threading.Lock()
    done = threading.Event()
    state = {"dispatched": False, "result": None}

    class BridgeHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *msg_args):
            return

        def _send_json(self, status_code, payload, origin=None):
            raw = json.dumps(payload).encode("utf-8")
            try:
                self.send_response(status_code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                if origin:
                    self.send_header("Access-Control-Allow-Origin", origin)
                    self.send_header("Vary", "Origin")
                self.end_headers()
                self.wfile.write(raw)
            except (BrokenPipeError, ConnectionResetError):
                return

        def _has_valid_token(self):
            provided = self.headers.get("X-Codex-Bridge-Token") or ""
            return bool(provided) and hmac.compare_digest(
                provided.encode("utf-8"), expected_token.encode("utf-8")
            )

        def _is_loopback_origin(self, origin):
            try:
                parsed = urllib.parse.urlsplit(origin)
            except Exception:
                return False
            if parsed.scheme not in ("http", "https"):
                return False
            if (
                parsed.username is not None
                or parsed.password is not None
                or "@" in (parsed.netloc or "")
                or parsed.path
                or parsed.query
                or parsed.fragment
            ):
                return False
            host = (parsed.hostname or "").strip("[]").lower()
            if not host:
                return False
            if host == "localhost":
                return True
            try:
                return ipaddress.ip_address(host).is_loopback
            except ValueError:
                return False

        def _validate_origin(self):
            raw_origin = self.headers.get("Origin")
            if raw_origin is None or not raw_origin.strip():
                if self._has_valid_token():
                    return ""
                self._send_json(403, {"ok": False, "error": "Forbidden Origin"})
                return None
            origin = raw_origin.strip()
            if origin.lower().startswith(("chrome-extension://", "extension://")):
                try:
                    parsed = urllib.parse.urlsplit(origin)
                except Exception:
                    parsed = None
                if (
                    parsed is not None
                    and parsed.scheme in ("chrome-extension", "extension")
                    and parsed.netloc
                    and parsed.username is None
                    and parsed.password is None
                    and "@" not in parsed.netloc
                    and not parsed.path
                    and not parsed.query
                    and not parsed.fragment
                ):
                    return origin
                self._send_json(403, {"ok": False, "error": "Forbidden Origin"})
                return None
            if self._is_loopback_origin(origin):
                return origin
            self._send_json(403, {"ok": False, "error": "Forbidden Origin"})
            return None

        def _validate_token(self, origin):
            if not self._has_valid_token():
                self._send_json(
                    401,
                    {"ok": False, "error": "Invalid or missing X-Codex-Bridge-Token"},
                    origin=origin,
                )
                return False
            return True

        def do_OPTIONS(self):
            origin = self._validate_origin()
            if origin is None:
                return
            try:
                self.send_response(204)
                if origin:
                    self.send_header("Access-Control-Allow-Origin", origin)
                    self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
                self.send_header(
                    "Access-Control-Allow-Headers", "Content-Type, X-Codex-Bridge-Token"
                )
                self.send_header("Content-Length", "0")
                self.end_headers()
            except (BrokenPipeError, ConnectionResetError):
                return

        def _read_body(self):
            te = (self.headers.get("Transfer-Encoding") or "").lower()
            if "chunked" in te:
                chunks = []
                total = 0
                while True:
                    size_line = self.rfile.readline(64)
                    if not size_line:
                        raise ValueError("Unexpected EOF in chunked body")
                    size_str = size_line.split(b";", 1)[0].strip()
                    chunk_size = int(size_str, 16)
                    if chunk_size < 0 or total + chunk_size > MAX_BODY_BYTES:
                        raise OverflowError("Payload too large")
                    if chunk_size == 0:
                        # Consume trailing headers/CRLF
                        while True:
                            trailer = self.rfile.readline(1024)
                            if not trailer or trailer in (b"\r\n", b"\n"):
                                break
                        break
                    data = self.rfile.read(chunk_size)
                    if len(data) != chunk_size:
                        raise ValueError("Truncated chunk in request body")
                    chunks.append(data)
                    total += chunk_size
                    crlf = self.rfile.readline(4)
                    if crlf not in (b"\r\n", b"\n"):
                        raise ValueError("Malformed chunk terminator")
                return b"".join(chunks)

            raw_len = self.headers.get("Content-Length")
            if raw_len is None:
                raise ValueError("Missing Content-Length")
            content_len = int(raw_len)
            if content_len < 0 or content_len > MAX_BODY_BYTES:
                raise OverflowError("Payload too large")
            return self.rfile.read(content_len)

        def do_GET(self):
            origin = self._validate_origin()
            if origin is None:
                return
            if not self._validate_token(origin):
                return
            req_path = self.path.split("?", 1)[0]
            if req_path == "/health":
                self._send_json(
                    200,
                    {"ok": True, "browser": selected, "port": port, "version": "0.2.0"},
                    origin=origin,
                )
                return
            if req_path == "/next":
                with lock:
                    if state["dispatched"]:
                        payload = None
                    else:
                        state["dispatched"] = True
                        payload = {
                            "id": cmd_id,
                            "action": args.action,
                            "params": params,
                        }
                if payload is None:
                    try:
                        self.send_response(204)
                        if origin:
                            self.send_header("Access-Control-Allow-Origin", origin)
                            self.send_header("Vary", "Origin")
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                    except (BrokenPipeError, ConnectionResetError):
                        return
                else:
                    self._send_json(200, payload, origin=origin)
                return
            self._send_json(404, {"ok": False, "error": "Not found"}, origin=origin)

        def do_POST(self):
            origin = self._validate_origin()
            if origin is None:
                return
            if not self._validate_token(origin):
                return
            req_path = self.path.split("?", 1)[0]
            if req_path != "/result":
                self._send_json(404, {"ok": False, "error": "Not found"}, origin=origin)
                return
            try:
                body = self._read_body()
            except OverflowError:
                self._send_json(
                    413, {"ok": False, "error": "Payload too large"}, origin=origin
                )
                return
            except Exception as exc:
                self._send_json(
                    400, {"ok": False, "error": f"Invalid body: {exc}"}, origin=origin
                )
                return
            try:
                payload = json.loads(body.decode("utf-8"))
            except Exception as exc:
                self._send_json(
                    400, {"ok": False, "error": f"Invalid JSON: {exc}"}, origin=origin
                )
                return
            if not isinstance(payload, dict):
                self._send_json(
                    400, {"ok": False, "error": "Result body must be an object"}, origin=origin
                )
                return
            matched = payload.get("id") == cmd_id
            if matched:
                with lock:
                    state["result"] = payload
            try:
                self._send_json(200, {"ok": True}, origin=origin)
            finally:
                if matched:
                    done.set()

    try:
        server = _ReusableThreadingHTTPServer(("127.0.0.1", port), BridgeHandler)
    except OSError as exc:
        if exc.errno in (errno.EADDRINUSE, getattr(errno, "WSAEADDRINUSE", errno.EADDRINUSE)):
            _fail(
                f"Port 127.0.0.1:{port} is already in use: {exc}",
                code=4,
                extra={"port": port, "browser": selected, "errno": exc.errno},
            )
        _fail(
            f"Failed to bind 127.0.0.1:{port}: {exc}",
            code=1,
            extra={"port": port, "browser": selected},
        )

    started_at = time.monotonic()
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    try:
        done.wait(timeout=args.timeout)
    finally:
        server.shutdown()
        server.server_close()

    latency_ms = max(0, int(round((time.monotonic() - started_at) * 1000)))
    with lock:
        result = state["result"]
    if result is None:
        _fail(
            f"Timed out after {args.timeout}s waiting for extension result on 127.0.0.1:{port}",
            code=3,
            extra={
                "port": port,
                "browser": selected,
                "timeout": args.timeout,
                "latencyMs": latency_ms,
            },
        )
    output = dict(result)
    output["latencyMs"] = latency_ms
    if output.get("ok"):
        _emit_stdout(output)
        return
    sys.stderr.write(json.dumps(output) + "\n")
    sys.exit(1)


def main():
    parser = argparse.ArgumentParser(description="Codex Browser Bridge CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_status = sub.add_parser("status", help="Show browser extension policy and readiness")
    p_status.add_argument("--browser", choices=SUPPORTED_BROWSERS, default=None)

    p_check = sub.add_parser("check", help="Check whether a browser extension is enabled")
    p_check.add_argument("--browser", choices=SUPPORTED_BROWSERS, default=None)

    sub.add_parser("eval-hint", help="Print bridge capabilities and command examples")

    p_serve = sub.add_parser("serve-once", help="Serve a single browser bridge command")
    p_serve.add_argument("--browser", choices=SUPPORTED_BROWSERS, default=None)
    p_serve.add_argument("--action", default="list_tabs")
    p_serve.add_argument("--params-json", default=None)
    p_serve.add_argument("--payload-json", default=None)
    p_serve.add_argument("--timeout", type=float, default=15.0)
    p_serve.add_argument("--port", type=int, default=None)
    p_serve.add_argument(
        "--allow-disabled-probe",
        action="store_true",
        help="Allow ping probe even when the extension is disabled in policy",
    )

    args = parser.parse_args()
    if args.command == "status":
        _cmd_status(args)
    elif args.command == "check":
        _cmd_check(args)
    elif args.command == "eval-hint":
        _cmd_eval_hint(args)
    elif args.command == "serve-once":
        _cmd_serve_once(args)


if __name__ == "__main__":
    main()
`;
}

export function buildExcelHelperPy(): string {
  return String.raw`#!/usr/bin/env python3
"""Codex OpenXML (.xlsx) helper CLI (stdlib only)."""

import argparse
import json
import math
import os
import posixpath
import re
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape, quoteattr

BASE_DIR = Path(__file__).resolve().parent.parent
POLICY_PATH = BASE_DIR / "policy.json"

XML_INVALID_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")
CELL_COL_RE = re.compile(r"^([A-Za-z]+)")
SHEET_FORBIDDEN_RE = re.compile(r"[\\/?*\[\]:]")
SHEET_DATA_RE = re.compile(
    r"<(?:[A-Za-z0-9_]+:)?sheetData\b[^>]*>.*?</(?:[A-Za-z0-9_]+:)?sheetData>"
    r"|<(?:[A-Za-z0-9_]+:)?sheetData\b[^>]*/>",
    re.DOTALL,
)
SHEETS_TAG_RE = re.compile(
    r"</(?:[A-Za-z0-9_]+:)?sheets\s*>|<(?:[A-Za-z0-9_]+:)?sheets\b[^>]*/>",
    re.DOTALL,
)
RELS_CLOSE_RE = re.compile(
    r"</(?:[A-Za-z0-9_]+:)?Relationships\s*>|<(?:[A-Za-z0-9_]+:)?Relationships\b[^>]*/>",
    re.DOTALL,
)
TYPES_CLOSE_RE = re.compile(r"</(?:[A-Za-z0-9_]+:)?Types\s*>")
SST_OPEN_RE = re.compile(r"<(?:[A-Za-z0-9_]+:)?sst\b[^>]*>")
SST_CLOSE_RE = re.compile(r"</(?:[A-Za-z0-9_]+:)?sst\s*>")
SST_SELF_CLOSE_RE = re.compile(r"<(?:([A-Za-z0-9_]+):)?sst\b([^>]*?)/>")


def _emit_stdout(payload):
    print(json.dumps(payload, indent=2))


def _fail(message, code=1):
    sys.stderr.write(json.dumps({"ok": False, "error": message}) + "\n")
    sys.exit(code)


def _enforce_policy():
    if not POLICY_PATH.is_file():
        _fail(f"Policy file not found: {POLICY_PATH}", code=2)
    try:
        data = json.loads(POLICY_PATH.read_text(encoding="utf-8"))
    except Exception as exc:
        _fail(f"Failed to parse policy.json: {exc}", code=2)
    if not isinstance(data, dict):
        _fail("policy.json must be a JSON object", code=2)
    if bool(data.get("policyLocked")):
        _fail("Excel automation is disabled by managed requirements.", code=2)
    excel_cfg = data.get("excel")
    if not (isinstance(excel_cfg, dict) and excel_cfg.get("enabled") is True):
        _fail("Excel tool is disabled in Codex Computer use settings.", code=2)
    return data


def _local_name(tag):
    if "}" in tag:
        return tag.rsplit("}", 1)[-1]
    return tag


def _col_letters_to_index(letters):
    idx = 0
    for ch in letters.upper():
        idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return idx - 1


def _col_index_to_letters(idx):
    out = []
    n = idx + 1
    while n > 0:
        n, rem = divmod(n - 1, 26)
        out.append(chr(65 + rem))
    return "".join(reversed(out))


def _clean_xml_text(value):
    return XML_INVALID_RE.sub("", value)


def _resolve_zip_target(base_part, target, namelist_set):
    if not target:
        return None
    normalized = target.replace("\\", "/")
    if normalized.startswith("/"):
        candidate = normalized.lstrip("/")
        if candidate in namelist_set:
            return candidate
    base_dir = posixpath.dirname(base_part)
    joined = posixpath.normpath(posixpath.join(base_dir, normalized)) if base_dir else posixpath.normpath(normalized)
    if joined in namelist_set:
        return joined
    stripped = normalized.lstrip("/")
    if stripped in namelist_set:
        return stripped
    return joined


def _extract_si_text(si_el):
    parts = []
    for child in si_el:
        ln = _local_name(child.tag)
        if ln == "t":
            parts.append(child.text or "")
        elif ln == "r":
            for sub in child:
                if _local_name(sub.tag) == "t":
                    parts.append(sub.text or "")
    return "".join(parts)


def _extract_inline_str(is_el):
    parts = []
    for child in is_el:
        ln = _local_name(child.tag)
        if ln == "t":
            parts.append(child.text or "")
        elif ln == "r":
            for sub in child:
                if _local_name(sub.tag) == "t":
                    parts.append(sub.text or "")
    if parts:
        return "".join(parts)
    return is_el.text or ""


def _read_shared_strings(zf, ss_path):
    if not ss_path or ss_path not in zf.namelist():
        return []
    root = ET.fromstring(zf.read(ss_path))
    strings = []
    for child in root:
        if _local_name(child.tag) == "si":
            strings.append(_extract_si_text(child))
    return strings


def _load_workbook_structure(zf):
    names = set(zf.namelist())
    wb_part = "xl/workbook.xml"
    if "[Content_Types].xml" in names:
        ct_root = ET.fromstring(zf.read("[Content_Types].xml"))
        for child in ct_root:
            if _local_name(child.tag) == "Override":
                ctype = child.attrib.get("ContentType", "")
                pname = child.attrib.get("PartName", "").lstrip("/")
                if ctype.endswith("spreadsheetml.sheet.main+xml") and pname in names:
                    wb_part = pname
                    break
    if wb_part not in names:
        raise ValueError(f"Workbook part '{wb_part}' not found in archive")

    wb_dir = posixpath.dirname(wb_part)
    wb_file = posixpath.basename(wb_part)
    rels_part = posixpath.join(wb_dir, "_rels", f"{wb_file}.rels") if wb_dir else f"_rels/{wb_file}.rels"

    rel_targets = {}
    ss_part = "xl/sharedStrings.xml" if "xl/sharedStrings.xml" in names else None
    if rels_part in names:
        rels_root = ET.fromstring(zf.read(rels_part))
        for rel in rels_root:
            if _local_name(rel.tag) != "Relationship":
                continue
            rid = rel.attrib.get("Id", "")
            rtype = rel.attrib.get("Type", "")
            target = rel.attrib.get("Target", "")
            resolved = _resolve_zip_target(wb_part, target, names)
            if rid and resolved:
                rel_targets[rid] = resolved
            if rtype.endswith("/sharedStrings") and resolved in names:
                ss_part = resolved

    shared_strings = _read_shared_strings(zf, ss_part)
    wb_root = ET.fromstring(zf.read(wb_part))
    sheets = []
    for el in wb_root.iter():
        if _local_name(el.tag) == "sheet":
            name = el.attrib.get("name") or f"Sheet{len(sheets) + 1}"
            sheet_id = el.attrib.get("sheetId") or str(len(sheets) + 1)
            rid = None
            for k, v in el.attrib.items():
                if _local_name(k) == "id":
                    rid = v
                    break
            target = rel_targets.get(rid) if rid else None
            if not target:
                guess = f"xl/worksheets/sheet{len(sheets) + 1}.xml"
                if guess in names:
                    target = guess
            sheets.append({"name": name, "sheetId": sheet_id, "target": target})
    return sheets, shared_strings


def _parse_sheet_rows(zf, sheet_target, shared_strings, limit=None):
    if not sheet_target or sheet_target not in zf.namelist():
        raise ValueError(f"Worksheet part '{sheet_target}' not found")
    ws_root = ET.fromstring(zf.read(sheet_target))
    rows = []
    if limit is not None and limit <= 0:
        return []
    for row_el in ws_root.iter():
        if _local_name(row_el.tag) != "row":
            continue
        if limit is not None and len(rows) >= limit:
            break
        row_cells = {}
        next_col = 0
        has_cell = False
        for cell_el in row_el:
            if _local_name(cell_el.tag) != "c":
                continue
            has_cell = True
            ref = cell_el.attrib.get("r", "")
            m = CELL_COL_RE.match(ref) if ref else None
            col_idx = _col_letters_to_index(m.group(1)) if m else next_col
            next_col = col_idx + 1
            ctype = cell_el.attrib.get("t", "")

            v_el = None
            f_el = None
            is_el = None
            for sub in cell_el:
                ln = _local_name(sub.tag)
                if ln == "v":
                    v_el = sub
                elif ln == "f":
                    f_el = sub
                elif ln == "is":
                    is_el = sub

            value = ""
            if ctype == "s":
                if v_el is not None and v_el.text is not None:
                    try:
                        s_idx = int(v_el.text.strip())
                        value = shared_strings[s_idx] if 0 <= s_idx < len(shared_strings) else ""
                    except ValueError:
                        value = ""
            elif ctype == "inlineStr":
                if is_el is not None:
                    value = _extract_inline_str(is_el)
            elif ctype == "b":
                if v_el is not None and v_el.text is not None:
                    value = "TRUE" if v_el.text.strip() == "1" else "FALSE"
            else:
                if v_el is not None and v_el.text is not None:
                    value = v_el.text
                elif f_el is not None and f_el.text is not None:
                    value = f"={f_el.text}"
            row_cells[col_idx] = value

        if not has_cell:
            continue
        if limit is not None and len(rows) >= limit:
            break
        max_col = max(row_cells.keys()) if row_cells else -1
        row_vals = [row_cells.get(i, "") for i in range(max_col + 1)]
        rows.append(row_vals)
        if limit is not None and len(rows) >= limit:
            break
    return rows


def _cmd_status(_args):
    _emit_stdout({"ok": True, "enabled": True, "platform": sys.platform})


def _cmd_inspect(args):
    path = Path(args.xlsx_path)
    if not path.is_file():
        _fail(f"Workbook not found: {path}")
    try:
        with zipfile.ZipFile(path, "r") as zf:
            sheets, shared_strings = _load_workbook_structure(zf)
            details = []
            for sheet in sheets:
                rows = _parse_sheet_rows(zf, sheet["target"], shared_strings)
                max_cols = max((len(r) for r in rows), default=0)
                details.append(
                    {
                        "name": sheet["name"],
                        "sheetId": sheet["sheetId"],
                        "target": sheet["target"],
                        "rowCount": len(rows),
                        "columnCount": max_cols,
                        "previewRows": rows[:5],
                    }
                )
    except Exception as exc:
        _fail(f"Failed to inspect workbook: {exc}")
    _emit_stdout(
        {
            "ok": True,
            "path": str(path),
            "sharedStringCount": len(shared_strings),
            "sheets": details,
        }
    )


def _cmd_read(args):
    path = Path(args.xlsx_path)
    if not path.is_file():
        _fail(f"Workbook not found: {path}")
    if args.limit is not None and args.limit < 0:
        _fail("--limit must be >= 0")
    try:
        with zipfile.ZipFile(path, "r") as zf:
            sheets, shared_strings = _load_workbook_structure(zf)
            if not sheets:
                _fail("Workbook contains no sheets")
            target_sheet = None
            if args.sheet is not None:
                for sheet in sheets:
                    if sheet["name"] == args.sheet:
                        target_sheet = sheet
                        break
                if target_sheet is None:
                    _fail(f"Sheet '{args.sheet}' not found in workbook")
            else:
                target_sheet = sheets[0]
            rows = _parse_sheet_rows(zf, target_sheet["target"], shared_strings, limit=args.limit)
    except SystemExit:
        raise
    except Exception as exc:
        _fail(f"Failed to read workbook: {exc}")

    _emit_stdout(
        {
            "ok": True,
            "path": str(path),
            "sheet": target_sheet["name"],
            "sheets": [s["name"] for s in sheets],
            "rows": rows,
        }
    )


def _extract_cell_styles(sheet_bytes):
    styles = {}
    try:
        ws_root = ET.fromstring(sheet_bytes)
    except Exception:
        return styles
    for cell_el in ws_root.iter():
        if _local_name(cell_el.tag) != "c":
            continue
        ref = cell_el.attrib.get("r", "")
        style_id = cell_el.attrib.get("s")
        if ref and style_id is not None:
            styles[ref] = style_id
    return styles


def _build_sheet_data_xml(rows, intern_string, cell_styles=None, prefix=""):
    row_xml_parts = []
    style_map = cell_styles or {}
    p = f"{prefix}:" if prefix else ""
    for r_idx, row in enumerate(rows, start=1):
        cell_xml_parts = []
        for c_idx, cell in enumerate(row):
            ref = f"{_col_index_to_letters(c_idx)}{r_idx}"
            style_id = style_map.get(ref)
            style_attr = f" s={quoteattr(str(style_id))}" if style_id is not None else ""
            if cell is None:
                continue
            if isinstance(cell, bool):
                cell_xml_parts.append(
                    f'<{p}c r="{ref}"{style_attr} t="b"><{p}v>{"1" if cell else "0"}</{p}v></{p}c>'
                )
            elif isinstance(cell, (int, float)) and math.isfinite(cell):
                cell_xml_parts.append(
                    f'<{p}c r="{ref}"{style_attr} t="n"><{p}v>{cell}</{p}v></{p}c>'
                )
            elif isinstance(cell, str) and cell.startswith("=") and len(cell) > 1:
                formula = escape(_clean_xml_text(cell[1:]))
                cell_xml_parts.append(
                    f'<{p}c r="{ref}"{style_attr}><{p}f>{formula}</{p}f></{p}c>'
                )
            else:
                idx = intern_string(str(cell))
                cell_xml_parts.append(
                    f'<{p}c r="{ref}"{style_attr} t="s"><{p}v>{idx}</{p}v></{p}c>'
                )
        row_xml_parts.append(f'<{p}row r="{r_idx}">{"".join(cell_xml_parts)}</{p}row>')
    return f'<{p}sheetData>{"".join(row_xml_parts)}</{p}sheetData>'


def _next_rid(existing_rids):
    n = 1
    while f"rId{n}" in existing_rids:
        n += 1
    return f"rId{n}"


def _write_entries_atomically(out_path, entries):
    out_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(out_path.parent),
        prefix=f".{out_path.name}.",
        suffix=".tmp",
    )
    os.close(fd)
    try:
        with zipfile.ZipFile(tmp_name, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for name, data in entries.items():
                zf.writestr(name, data)
        os.replace(tmp_name, out_path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _update_content_types(ct_bytes, part_name, content_type):
    text = ct_bytes.decode("utf-8")
    normalized = "/" + part_name.lstrip("/")
    if f'PartName="{normalized}"' in text or f"PartName='{normalized}'" in text:
        return ct_bytes
    m_close = TYPES_CLOSE_RE.search(text)
    if m_close:
        m_pfx = re.match(r"</([A-Za-z0-9_]+):Types\s*>", m_close.group(0))
        p = f"{m_pfx.group(1)}:" if m_pfx else ""
        override = f'  <{p}Override PartName={quoteattr(normalized)} ContentType={quoteattr(content_type)}/>\n'
        updated = text[: m_close.start()] + override + m_close.group(0) + text[m_close.end() :]
        return updated.encode("utf-8")
    return ct_bytes


def _append_relationship(rels_text, rid, rel_type, target):
    def repl(match):
        token = match.group(0)
        m_pfx = re.match(r"</?([A-Za-z0-9_]+):Relationships\b", token)
        p = f"{m_pfx.group(1)}:" if m_pfx else ""
        rel_xml = (
            f'  <{p}Relationship Id={quoteattr(rid)} Type={quoteattr(rel_type)} '
            f'Target={quoteattr(target)}/>\n'
        )
        if token.startswith("</"):
            return rel_xml + token
        return token[:-2] + ">\n" + rel_xml + f"</{p}Relationships>"
    return RELS_CLOSE_RE.sub(repl, rels_text, count=1)


def _remove_calc_chain(entries, rels_text, wb_part, wb_dir):
    names = set(entries.keys())
    calc_parts = set()
    for name in list(names):
        if name.lower().endswith("/calcchain.xml") or name.lower() == "calcchain.xml":
            calc_parts.add(name)
            entries.pop(name, None)

    def drop_rel(match):
        tag = match.group(0)
        m_type = re.search(r'\bType=(["\'])(.*?)\1', tag)
        m_target = re.search(r'\bTarget=(["\'])(.*?)\1', tag)
        if m_type and m_type.group(2).endswith("/calcChain"):
            if m_target:
                resolved = _resolve_zip_target(wb_part, m_target.group(2), names)
                if resolved and resolved in entries:
                    calc_parts.add(resolved)
                    entries.pop(resolved, None)
            return ""
        return tag

    rels_text = re.sub(
        r"[ \t]*<(?:[A-Za-z0-9_]+:)?Relationship\b[^>]*/>\r?\n?"
        r"|[ \t]*<(?:[A-Za-z0-9_]+:)?Relationship\b[^>]*>.*?</(?:[A-Za-z0-9_]+:)?Relationship>\r?\n?",
        drop_rel,
        rels_text,
        flags=re.DOTALL,
    )
    if "[Content_Types].xml" in entries and calc_parts:
        ct_text = entries["[Content_Types].xml"].decode("utf-8")
        lower_targets = {"/" + p.lstrip("/").lower() for p in calc_parts}
        def drop_override(match):
            tag = match.group(0)
            m_part = re.search(r'\bPartName=(["\'])(.*?)\1', tag)
            if m_part and ("/" + m_part.group(2).lstrip("/")).lower() in lower_targets:
                return ""
            return tag
        ct_text = re.sub(
            r"[ \t]*<(?:[A-Za-z0-9_]+:)?Override\b[^>]*/>\r?\n?",
            drop_override,
            ct_text,
        )
        entries["[Content_Types].xml"] = ct_text.encode("utf-8")
    return rels_text


def _replace_or_add_int_attr(attrs, attr_name, value, increment=False):
    m = re.search(rf'\b({attr_name}=)(["\'])(\d+)\2', attrs)
    if m:
        next_val = (int(m.group(3)) + value) if increment else value
        return attrs[: m.start(3)] + str(next_val) + attrs[m.end(3) :]
    return attrs + f' {attr_name}="{value}"'


def _update_shared_strings_xml(existing_bytes, new_items, total_added):
    text = existing_bytes.decode("utf-8")
    if not new_items and total_added == 0:
        return existing_bytes
    m_open = SST_OPEN_RE.search(text)
    m_close = SST_CLOSE_RE.search(text)
    if m_open and m_close:
        m_pfx = re.match(r"<([A-Za-z0-9_]+):sst\b", m_open.group(0))
        p = f"{m_pfx.group(1)}:" if m_pfx else ""
        si_xml = "".join(
            f'<{p}si><{p}t xml:space="preserve">{escape(item)}</{p}t></{p}si>'
            for item in new_items
        )
        def bump_attrs(match):
            tag = match.group(0)
            inner = tag[:-1]
            inner = _replace_or_add_int_attr(inner, "count", total_added, increment=True)
            inner = _replace_or_add_int_attr(inner, "uniqueCount", len(new_items), increment=True)
            return inner + ">"
        text = SST_OPEN_RE.sub(bump_attrs, text, count=1)
        text = SST_CLOSE_RE.sub(lambda m: si_xml + m.group(0), text, count=1)
        return text.encode("utf-8")
    m = SST_SELF_CLOSE_RE.search(text)
    if m:
        prefix = m.group(1) or ""
        p = f"{prefix}:" if prefix else ""
        attrs = m.group(2)
        attrs = _replace_or_add_int_attr(attrs, "count", total_added, increment=False)
        attrs = _replace_or_add_int_attr(attrs, "uniqueCount", len(new_items), increment=False)
        prefixed_items = "".join(
            f'<{p}si><{p}t xml:space="preserve">{escape(item)}</{p}t></{p}si>'
            for item in new_items
        )
        replacement = f'<{p}sst{attrs}>{prefixed_items}</{p}sst>'
        return (text[: m.start()] + replacement + text[m.end() :]).encode("utf-8")
    return existing_bytes


def _write_with_openpyxl(out_path, sheet_name, rows):
    import openpyxl
    from openpyxl.cell.cell import MergedCell

    if out_path.is_file():
        wb = openpyxl.load_workbook(out_path)
        if sheet_name in wb.sheetnames:
            ws = wb[sheet_name]
            for rng in list(ws.merged_cells.ranges):
                ws.unmerge_cells(str(rng))
            for row in ws.iter_rows():
                for cell in row:
                    if not isinstance(cell, MergedCell):
                        cell.value = None
        else:
            ws = wb.create_sheet(title=sheet_name)
    else:
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = sheet_name

    for r_idx, row in enumerate(rows, start=1):
        for c_idx, cell_val in enumerate(row, start=1):
            if cell_val is None:
                continue
            target = ws.cell(row=r_idx, column=c_idx)
            if isinstance(target, MergedCell):
                continue
            if isinstance(cell_val, str):
                cleaned = _clean_xml_text(cell_val)
                target.value = cleaned
            elif isinstance(cell_val, (int, float)) and not isinstance(cell_val, bool) and not math.isfinite(cell_val):
                target.value = str(cell_val)
            else:
                target.value = cell_val

    out_path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(out_path)


def _write_existing_stdlib(out_path, sheet_name, rows):
    with zipfile.ZipFile(out_path, "r") as zf:
        entries = {name: zf.read(name) for name in zf.namelist()}

    names = set(entries.keys())
    wb_part = "xl/workbook.xml"
    if "[Content_Types].xml" in names:
        ct_root = ET.fromstring(entries["[Content_Types].xml"])
        for child in ct_root:
            if _local_name(child.tag) == "Override":
                ctype = child.attrib.get("ContentType", "")
                pname = child.attrib.get("PartName", "").lstrip("/")
                if ctype.endswith("spreadsheetml.sheet.main+xml") and pname in names:
                    wb_part = pname
                    break
    if wb_part not in names:
        raise ValueError(f"Workbook part '{wb_part}' not found in archive")

    wb_dir = posixpath.dirname(wb_part)
    wb_file = posixpath.basename(wb_part)
    rels_part = posixpath.join(wb_dir, "_rels", f"{wb_file}.rels") if wb_dir else f"_rels/{wb_file}.rels"

    rel_targets = {}
    existing_rids = set()
    ss_part = None
    if rels_part in names:
        rels_root = ET.fromstring(entries[rels_part])
        for rel in rels_root:
            if _local_name(rel.tag) != "Relationship":
                continue
            rid = rel.attrib.get("Id", "")
            rtype = rel.attrib.get("Type", "")
            target = rel.attrib.get("Target", "")
            if rid:
                existing_rids.add(rid)
            resolved = _resolve_zip_target(wb_part, target, names)
            if rid and resolved:
                rel_targets[rid] = resolved
            if rtype.endswith("/sharedStrings") and resolved:
                ss_part = resolved
    if ss_part is None:
        default_ss = posixpath.join(wb_dir, "sharedStrings.xml") if wb_dir else "sharedStrings.xml"
        if default_ss in names:
            ss_part = default_ss

    existing_ss = []
    if ss_part and ss_part in names:
        ss_root = ET.fromstring(entries[ss_part])
        for child in ss_root:
            if _local_name(child.tag) == "si":
                existing_ss.append(_extract_si_text(child))

    ss_map = {}
    for idx, text in enumerate(existing_ss):
        if text not in ss_map:
            ss_map[text] = idx
    new_ss = []
    ss_total_added = 0

    def intern_string(val):
        nonlocal ss_total_added
        cleaned = _clean_xml_text(val)
        ss_total_added += 1
        idx = ss_map.get(cleaned)
        if idx is None:
            idx = len(existing_ss) + len(new_ss)
            ss_map[cleaned] = idx
            new_ss.append(cleaned)
        return idx

    wb_root = ET.fromstring(entries[wb_part])
    existing_sheet_ids = []
    target_sheet_part = None
    for el in wb_root.iter():
        if _local_name(el.tag) != "sheet":
            continue
        raw_sid = el.attrib.get("sheetId", "")
        if raw_sid.isdigit():
            existing_sheet_ids.append(int(raw_sid))
        if el.attrib.get("name") == sheet_name:
            rid = None
            for k, v in el.attrib.items():
                if _local_name(k) == "id":
                    rid = v
                    break
            target_sheet_part = rel_targets.get(rid) if rid else None

    rels_text = (
        entries[rels_part].decode("utf-8")
        if rels_part in names
        else (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
            '</Relationships>\n'
        )
    )

    if target_sheet_part and target_sheet_part in entries:
        existing_ws_bytes = entries[target_sheet_part]
        cell_styles = _extract_cell_styles(existing_ws_bytes)
        ws_text = existing_ws_bytes.decode("utf-8")
        m_sd = SHEET_DATA_RE.search(ws_text)
        prefix = ""
        if m_sd:
            m_pfx = re.match(r"<([A-Za-z0-9_]+):sheetData\b", m_sd.group(0))
            if m_pfx:
                prefix = m_pfx.group(1)
        new_sd = _build_sheet_data_xml(rows, intern_string, cell_styles=cell_styles, prefix=prefix)
        if m_sd:
            ws_text = SHEET_DATA_RE.sub(lambda _m: new_sd, ws_text, count=1)
        else:
            ws_text = (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
                '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                f'{new_sd}</worksheet>\n'
            )
        entries[target_sheet_part] = ws_text.encode("utf-8")
        rels_text = _remove_calc_chain(entries, rels_text, wb_part, wb_dir)
    else:
        sheet_num = 1
        while True:
            rel_target = f"worksheets/sheet{sheet_num}.xml"
            part_candidate = posixpath.join(wb_dir, rel_target) if wb_dir else rel_target
            if part_candidate not in entries:
                break
            sheet_num += 1
        new_sheet_part = posixpath.join(wb_dir, f"worksheets/sheet{sheet_num}.xml") if wb_dir else f"worksheets/sheet{sheet_num}.xml"
        new_rid = _next_rid(existing_rids)
        existing_rids.add(new_rid)
        next_sheet_id = max(existing_sheet_ids, default=0) + 1

        new_sd = _build_sheet_data_xml(rows, intern_string)
        new_sheet_xml = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            f'{new_sd}</worksheet>\n'
        )
        entries[new_sheet_part] = new_sheet_xml.encode("utf-8")

        rels_text = _append_relationship(
            rels_text,
            new_rid,
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet",
            f"worksheets/sheet{sheet_num}.xml",
        )

        wb_text = entries[wb_part].decode("utf-8")
        m_r_ns = re.search(
            r'xmlns:([A-Za-z0-9_]+)=(["\'])http://schemas\.openxmlformats\.org/officeDocument/2006/relationships\2',
            wb_text,
        )
        r_prefix = m_r_ns.group(1) if m_r_ns else "r"
        def add_sheet_repl(match):
            token = match.group(0)
            m_p = re.match(r"</?([A-Za-z0-9_]+):sheets\b", token)
            p = f"{m_p.group(1)}:" if m_p else ""
            sheet_el_xml = (
                f'    <{p}sheet name={quoteattr(sheet_name)} sheetId="{next_sheet_id}" '
                f'{r_prefix}:id={quoteattr(new_rid)}/>\n'
            )
            if token.startswith("</"):
                return sheet_el_xml + token
            return token[:-2] + ">\n" + sheet_el_xml + f"</{p}sheets>"
        if SHEETS_TAG_RE.search(wb_text):
            wb_text = SHEETS_TAG_RE.sub(add_sheet_repl, wb_text, count=1)
        entries[wb_part] = wb_text.encode("utf-8")

        if "[Content_Types].xml" in entries:
            entries["[Content_Types].xml"] = _update_content_types(
                entries["[Content_Types].xml"],
                new_sheet_part,
                "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml",
            )

    if ss_part and ss_part in entries:
        entries[ss_part] = _update_shared_strings_xml(
            entries[ss_part], new_ss, ss_total_added
        )
    elif new_ss:
        target_ss_rel = "sharedStrings.xml"
        new_ss_part = posixpath.join(wb_dir, target_ss_rel) if wb_dir else target_ss_rel
        si_items = "".join(
            f'<si><t xml:space="preserve">{escape(text)}</t></si>' for text in new_ss
        )
        entries[new_ss_part] = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            f'<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            f'count="{ss_total_added}" uniqueCount="{len(new_ss)}">{si_items}</sst>\n'
        ).encode("utf-8")
        ss_rid = _next_rid(existing_rids)
        existing_rids.add(ss_rid)
        rels_text = _append_relationship(
            rels_text,
            ss_rid,
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings",
            target_ss_rel,
        )
        if "[Content_Types].xml" in entries:
            entries["[Content_Types].xml"] = _update_content_types(
                entries["[Content_Types].xml"],
                new_ss_part,
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml",
            )

    entries[rels_part] = rels_text.encode("utf-8")
    _write_entries_atomically(out_path, entries)


def _write_new_stdlib(out_path, sheet_name, rows):
    shared_strings = []
    ss_map = {}
    ss_total = 0

    def intern_string(val):
        nonlocal ss_total
        cleaned = _clean_xml_text(val)
        ss_total += 1
        idx = ss_map.get(cleaned)
        if idx is None:
            idx = len(shared_strings)
            ss_map[cleaned] = idx
            shared_strings.append(cleaned)
        return idx

    sheet_data_xml = _build_sheet_data_xml(rows, intern_string)

    content_types_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n'
        '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n'
        '  <Default Extension="xml" ContentType="application/xml"/>\n'
        '  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>\n'
        '  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>\n'
        '  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>\n'
        '  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>\n'
        '</Types>\n'
    )
    root_rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
        '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>\n'
        '</Relationships>\n'
    )
    workbook_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">\n'
        '  <sheets>\n'
        f'    <sheet name={quoteattr(sheet_name)} sheetId="1" r:id="rId1"/>\n'
        '  </sheets>\n'
        '</workbook>\n'
    )
    workbook_rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
        '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>\n'
        '  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>\n'
        '  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>\n'
        '</Relationships>\n'
    )
    styles_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">\n'
        '  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>\n'
        '  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>\n'
        '  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>\n'
        '  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>\n'
        '  <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>\n'
        '  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>\n'
        '</styleSheet>\n'
    )
    si_items = "".join(
        f'<si><t xml:space="preserve">{escape(text)}</t></si>' for text in shared_strings
    )
    shared_strings_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        f'<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="{ss_total}" uniqueCount="{len(shared_strings)}">'
        f'{si_items}</sst>\n'
    )
    sheet_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        f'{sheet_data_xml}</worksheet>\n'
    )

    _write_entries_atomically(
        out_path,
        {
            "[Content_Types].xml": content_types_xml.encode("utf-8"),
            "_rels/.rels": root_rels_xml.encode("utf-8"),
            "xl/workbook.xml": workbook_xml.encode("utf-8"),
            "xl/_rels/workbook.xml.rels": workbook_rels_xml.encode("utf-8"),
            "xl/styles.xml": styles_xml.encode("utf-8"),
            "xl/sharedStrings.xml": shared_strings_xml.encode("utf-8"),
            "xl/worksheets/sheet1.xml": sheet_xml.encode("utf-8"),
        },
    )


def _cmd_write(args):
    try:
        rows = json.loads(args.rows_json)
    except Exception as exc:
        _fail(f"Invalid --rows-json: {exc}")
    if not isinstance(rows, list) or any(not isinstance(r, list) for r in rows):
        _fail("--rows-json must be a JSON array of row arrays")

    raw_sheet = (args.sheet or "Sheet1").strip()
    sheet_name = SHEET_FORBIDDEN_RE.sub("_", raw_sheet)[:31] or "Sheet1"
    out_path = Path(args.xlsx_path)

    try:
        try:
            _write_with_openpyxl(out_path, sheet_name, rows)
        except ImportError:
            if out_path.is_file():
                _write_existing_stdlib(out_path, sheet_name, rows)
            else:
                _write_new_stdlib(out_path, sheet_name, rows)
    except Exception as exc:
        _fail(f"Failed to write workbook: {exc}")

    _emit_stdout(
        {
            "ok": True,
            "path": str(out_path),
            "sheet": sheet_name,
            "rowCount": len(rows),
        }
    )


def main():
    parser = argparse.ArgumentParser(description="Codex Excel (.xlsx) helper CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("status", help="Report Excel helper policy status")

    p_inspect = sub.add_parser("inspect", help="Inspect workbook sheets and dimensions")
    p_inspect.add_argument("xlsx_path")

    p_read = sub.add_parser("read", help="Read rows from an .xlsx worksheet")
    p_read.add_argument("xlsx_path")
    p_read.add_argument("--sheet", default=None)
    p_read.add_argument("--limit", type=int, default=None)

    p_write = sub.add_parser("write", help="Write or update rows in an .xlsx workbook")
    p_write.add_argument("xlsx_path")
    p_write.add_argument("--sheet", default="Sheet1")
    p_write.add_argument("--rows-json", required=True)

    args = parser.parse_args()
    _enforce_policy()

    if args.command == "status":
        _cmd_status(args)
    elif args.command == "inspect":
        _cmd_inspect(args)
    elif args.command == "read":
        _cmd_read(args)
    elif args.command == "write":
        _cmd_write(args)


if __name__ == "__main__":
    main()
`;
}

export function buildWordHelperPy(): string {
  return String.raw`#!/usr/bin/env python3
"""Codex OpenXML (.docx) helper CLI (stdlib only)."""

import argparse
import json
import re
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

BASE_DIR = Path(__file__).resolve().parent.parent
POLICY_PATH = BASE_DIR / "policy.json"

XML_INVALID_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")


def _emit_stdout(payload):
    print(json.dumps(payload, indent=2))


def _fail(message, code=1):
    sys.stderr.write(json.dumps({"ok": False, "error": message}) + "\n")
    sys.exit(code)


def _enforce_policy():
    if not POLICY_PATH.is_file():
        _fail(f"Policy file not found: {POLICY_PATH}", code=2)
    try:
        data = json.loads(POLICY_PATH.read_text(encoding="utf-8"))
    except Exception as exc:
        _fail(f"Failed to parse policy.json: {exc}", code=2)
    if not isinstance(data, dict):
        _fail("policy.json must be a JSON object", code=2)
    if bool(data.get("policyLocked")):
        _fail("Word automation is disabled by managed requirements.", code=2)
    word_cfg = data.get("word")
    if not (isinstance(word_cfg, dict) and word_cfg.get("enabled") is True):
        _fail("Word tool is disabled in Codex Computer use settings.", code=2)
    return data


def _local_name(tag):
    if "}" in tag:
        return tag.rsplit("}", 1)[-1]
    return tag


def _clean_xml_text(value):
    return XML_INVALID_RE.sub("", value)


def _extract_paragraph_text(p_el):
    parts = []

    def walk(node):
        ln = _local_name(node.tag)
        if ln == "delText":
            return
        if ln == "t":
            parts.append(node.text or "")
            return
        if ln == "tab":
            parts.append("\t")
            return
        if ln in ("br", "cr"):
            parts.append("\n")
            return
        for child in node:
            walk(child)

    for child in p_el:
        walk(child)
    return "".join(parts)


def _find_document_part(zf):
    names = set(zf.namelist())
    if "_rels/.rels" in names:
        rels_root = ET.fromstring(zf.read("_rels/.rels"))
        for rel in rels_root:
            if _local_name(rel.tag) != "Relationship":
                continue
            rtype = rel.attrib.get("Type", "")
            target = (rel.attrib.get("Target", "") or "").replace("\\", "/").lstrip("/")
            if rtype.endswith("/officeDocument") and target in names:
                return target
    if "word/document.xml" in names:
        return "word/document.xml"
    raise ValueError("word/document.xml not found in archive")


def _cmd_status(_args):
    _emit_stdout({"ok": True, "enabled": True, "platform": sys.platform})


def _cmd_read(args):
    path = Path(args.docx_path)
    if not path.is_file():
        _fail(f"Document not found: {path}")

    paragraphs = []
    tables = []
    text_blocks = []

    try:
        with zipfile.ZipFile(path, "r") as zf:
            doc_part = _find_document_part(zf)
            root = ET.fromstring(zf.read(doc_part))
            body = None
            for child in root:
                if _local_name(child.tag) == "body":
                    body = child
                    break
            if body is None:
                body = root

            for child in body:
                ln = _local_name(child.tag)
                if ln == "p":
                    text = _extract_paragraph_text(child)
                    paragraphs.append(text)
                    text_blocks.append(text)
                elif ln == "tbl":
                    table_rows = []
                    for tr in child:
                        if _local_name(tr.tag) != "tr":
                            continue
                        row_cells = []
                        for tc in tr:
                            if _local_name(tc.tag) != "tc":
                                continue
                            cell_paras = [
                                _extract_paragraph_text(p)
                                for p in tc
                                if _local_name(p.tag) == "p"
                            ]
                            cell_text = "\n".join(cell_paras)
                            row_cells.append(cell_text)
                        table_rows.append(row_cells)
                        text_blocks.append(" | ".join(row_cells))
                    tables.append(table_rows)
    except Exception as exc:
        _fail(f"Failed to read Word document: {exc}")

    _emit_stdout(
        {
            "ok": True,
            "path": str(path),
            "paragraphs": paragraphs,
            "tables": tables,
            "text": "\n".join(text_blocks),
        }
    )


def _build_paragraph_xml(text):
    cleaned = _clean_xml_text(text)
    lines = cleaned.split("\n")
    run_parts = []
    for idx, line in enumerate(lines):
        if idx > 0:
            run_parts.append("<w:br/>")
        run_parts.append(f'<w:t xml:space="preserve">{escape(line)}</w:t>')
    return f'<w:p><w:r>{"".join(run_parts)}</w:r></w:p>'


def _cmd_write(args):
    try:
        raw_paragraphs = json.loads(args.paragraphs_json)
    except Exception as exc:
        _fail(f"Invalid --paragraphs-json: {exc}")
    if not isinstance(raw_paragraphs, list):
        _fail("--paragraphs-json must be a JSON array of strings")

    paragraphs = [str(item) for item in raw_paragraphs]
    body_xml = "".join(_build_paragraph_xml(p) for p in paragraphs)

    content_types_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n'
        '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n'
        '  <Default Extension="xml" ContentType="application/xml"/>\n'
        '  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>\n'
        '</Types>\n'
    )
    root_rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
        '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>\n'
        '</Relationships>\n'
    )
    doc_rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>\n'
    )
    document_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">\n'
        '  <w:body>\n'
        f'    {body_xml}\n'
        '    <w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>\n'
        '  </w:body>\n'
        '</w:document>\n'
    )

    out_path = Path(args.docx_path)
    try:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("[Content_Types].xml", content_types_xml.encode("utf-8"))
            zf.writestr("_rels/.rels", root_rels_xml.encode("utf-8"))
            zf.writestr("word/_rels/document.xml.rels", doc_rels_xml.encode("utf-8"))
            zf.writestr("word/document.xml", document_xml.encode("utf-8"))
    except Exception as exc:
        _fail(f"Failed to write Word document: {exc}")

    _emit_stdout(
        {
            "ok": True,
            "path": str(out_path),
            "paragraphCount": len(paragraphs),
        }
    )


def main():
    parser = argparse.ArgumentParser(description="Codex Word (.docx) helper CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("status", help="Report Word helper policy status")

    p_read = sub.add_parser("read", help="Read paragraphs and tables from a .docx file")
    p_read.add_argument("docx_path")

    p_write = sub.add_parser("write", help="Write paragraphs to a new .docx file")
    p_write.add_argument("docx_path")
    p_write.add_argument("--paragraphs-json", required=True)

    args = parser.parse_args()
    _enforce_policy()

    if args.command == "status":
        _cmd_status(args)
    elif args.command == "read":
        _cmd_read(args)
    elif args.command == "write":
        _cmd_write(args)


if __name__ == "__main__":
    main()
`;
}

export function buildComputerUseHelperPy(): string {
  return String.raw`#!/usr/bin/env python3
"""Codex desktop computer-use helper CLI (stdlib only)."""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
POLICY_PATH = BASE_DIR / "policy.json"


def _emit_stdout(payload):
    print(json.dumps(payload, indent=2))


def _fail(message, code=1, extra=None):
    payload = {"ok": False, "error": message}
    if isinstance(extra, dict):
        payload.update(extra)
    sys.stderr.write(json.dumps(payload) + "\n")
    sys.exit(code)


def _load_policy():
    if not POLICY_PATH.is_file():
        _fail(f"Policy file not found: {POLICY_PATH}", code=2)
    try:
        data = json.loads(POLICY_PATH.read_text(encoding="utf-8"))
    except Exception as exc:
        _fail(f"Failed to parse policy.json: {exc}", code=2)
    if not isinstance(data, dict):
        _fail("policy.json must be a JSON object", code=2)
    if bool(data.get("policyLocked")):
        _fail("Computer use is disabled by managed requirements.", code=2)
    return data


def _strip_exe_suffix(value):
    if value.endswith(".exe") and len(value) > 4:
        return value[:-4]
    return value


def _norm_basename(value):
    cleaned = str(value or "").strip().replace("\\", "/").rstrip("/")
    if not cleaned:
        return ""
    return _strip_exe_suffix(cleaned.rsplit("/", 1)[-1].lower())


def is_app_allowed(target, policy=None):
    if policy is None:
        policy = _load_policy()
    if policy.get("policyLocked"):
        return False
    needle = str(target or "").strip().lower()
    if not needle:
        return False
    has_sep = ("/" in needle) or ("\\" in needle)
    parts = re.split(r"[/\\]+", needle)
    if ".." in parts:
        return False
    if bool((policy.get("anyApp") or {}).get("enabled")):
        return True
    needle_no_exe = _strip_exe_suffix(needle)
    needle_base = _norm_basename(needle) if not has_sep else ""
    entries = policy.get("alwaysAllowedApps") or []
    for entry in entries:
        if isinstance(entry, str):
            candidates = [entry]
        elif isinstance(entry, dict):
            candidates = [
                str(entry.get("name") or ""),
                str(entry.get("identifier") or ""),
            ]
        else:
            continue
        for raw in candidates:
            cand = raw.strip().lower()
            if not cand:
                continue
            cand_no_exe = _strip_exe_suffix(cand)
            if needle == cand or needle_no_exe == cand_no_exe:
                return True
            if not has_sep:
                cand_base = _norm_basename(cand)
                if needle_base and cand_base and needle_base == cand_base:
                    return True
    return False


def _is_wayland():
    session_type = (os.environ.get("XDG_SESSION_TYPE") or "").strip().lower()
    return session_type == "wayland" or bool((os.environ.get("WAYLAND_DISPLAY") or "").strip())


def _window_allowed(window, policy):
    if is_app_allowed(window.get("app") or "", policy):
        return True
    if is_app_allowed(window.get("bundleId") or "", policy):
        return True
    if "wmClass" in window:
        wm_class = str(window.get("wmClass") or "")
        if not wm_class:
            return False
        if is_app_allowed(wm_class, policy):
            return True
        for part in wm_class.split("."):
            if part and is_app_allowed(part, policy):
                return True
        return False
    if sys.platform != "win32" and sys.platform != "darwin":
        return False
    return is_app_allowed(window.get("title") or "", policy)


def _enforce_action_policy(policy, action, app_target):
    if app_target is not None and not str(app_target).strip():
        _fail("--app cannot be empty.", code=2)
    any_app = bool((policy.get("anyApp") or {}).get("enabled"))
    if any_app:
        if app_target is not None and not is_app_allowed(app_target, policy):
            _fail(f"App '{app_target}' is not allowed.", code=2)
        return
    if not app_target:
        _fail(
            f"Action '{action}' requires 'anyApp' enabled or an allowlisted --app target.",
            code=2,
        )
    if not is_app_allowed(app_target, policy):
        _fail(
            f"App '{app_target}' is not in alwaysAllowedApps.",
            code=2,
            extra={"target": app_target},
        )


def _run_ps(script, extra_env=None):
    env = os.environ.copy()
    if extra_env:
        env.update(extra_env)
    proc = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True,
        text=True,
        env=env,
        timeout=20,
    )
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "PowerShell command failed").strip()
        _fail(err, code=1)
    return proc.stdout.strip()


def _run_tool(cmd, missing_hint=None):
    exe = cmd[0]
    if shutil.which(exe) is None:
        _fail(
            missing_hint or f"Required OS automation tool '{exe}' is not installed.",
            code=1,
        )
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or f"{exe} failed").strip()
        _fail(err, code=1)
    return proc.stdout.strip()


def _list_windows_native():
    if sys.platform == "win32":
        raw = _run_ps(
            "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | "
            "Select-Object ProcessName, Id, MainWindowTitle | ConvertTo-Json -Compress"
        )
        if not raw:
            return []
        parsed = json.loads(raw)
        items = parsed if isinstance(parsed, list) else [parsed]
        return [
            {
                "app": item.get("ProcessName") or "",
                "pid": item.get("Id"),
                "title": item.get("MainWindowTitle") or "",
            }
            for item in items
            if isinstance(item, dict)
        ]
    if sys.platform == "darwin":
        out = _run_tool(
            [
                "osascript",
                "-l",
                "JavaScript",
                "-e",
                "const se = Application('System Events');"
                "const procs = se.applicationProcesses.whose({backgroundOnly: false})();"
                "JSON.stringify(procs.map(p => ({app: p.name(), bundleId: p.bundleIdentifier(), pid: p.unixId()})));",
            ]
        )
        return json.loads(out or "[]")
    if shutil.which("wmctrl"):
        out = _run_tool(["wmctrl", "-lpx"])
        windows = []
        for line in out.splitlines():
            parts = line.split(None, 5)
            if len(parts) >= 5:
                raw_cls = parts[3]
                wm_class = "" if raw_cls == "N/A" else raw_cls
                app_name = wm_class.split(".", 1)[0] if "." in wm_class else wm_class
                title = parts[5] if len(parts) >= 6 else ""
                windows.append(
                    {
                        "windowId": parts[0],
                        "pid": parts[2],
                        "wmClass": wm_class,
                        "app": app_name,
                        "title": title,
                    }
                )
        return windows
    if shutil.which("xdotool"):
        out = _run_tool(["xdotool", "search", "--onlyvisible", "--name", ".*"])
        windows = []
        for wid in out.splitlines():
            wid = wid.strip()
            if not wid:
                continue
            title = subprocess.run(
                ["xdotool", "getwindowname", wid],
                capture_output=True,
                text=True,
                timeout=5,
            ).stdout.strip()
            cls_proc = subprocess.run(
                ["xdotool", "getwindowclassname", wid],
                capture_output=True,
                text=True,
                timeout=5,
            )
            wm_class = cls_proc.stdout.strip() if cls_proc.returncode == 0 else ""
            windows.append(
                {
                    "windowId": wid,
                    "wmClass": wm_class,
                    "app": wm_class,
                    "title": title,
                }
            )
        return windows
    if _is_wayland():
        _fail(
            "No Linux window inspection tool found (install wmctrl or xdotool on X11; "
            "Wayland sessions may require compositor tools, and input requires wtype or ydotool).",
            code=1,
        )
    _fail(
        "No Linux window inspection tool found (install wmctrl or xdotool; "
        "on Wayland, use wtype or ydotool for input).",
        code=1,
    )


def _focus_app_native(app):
    if sys.platform == "win32":
        script = (
            "Add-Type -TypeDefinition @'\n"
            "using System;\n"
            "using System.Runtime.InteropServices;\n"
            "public class CodexWinFocus {\n"
            "  [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);\n"
            "  [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);\n"
            "}\n"
            "'@\n"
            "$target = $env:CODEX_CU_APP\n"
            "$targetBase = if ($target.Length -gt 4) { $target -replace '(?i)\\.exe$', '' } else { $target }\n"
            "$escaped = [System.Management.Automation.WildcardPattern]::Escape($target)\n"
            "$escapedBase = [System.Management.Automation.WildcardPattern]::Escape($targetBase)\n"
            "$proc = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and "
            "($_.ProcessName -ieq $target -or ($targetBase -and $_.ProcessName -ieq $targetBase) "
            "-or $_.MainWindowTitle -like ('*' + $escaped + '*') "
            "-or ($targetBase -and $_.MainWindowTitle -like ('*' + $escapedBase + '*'))) } | Select-Object -First 1\n"
            "if (-not $proc) { throw ('Window not found for app: ' + $target) }\n"
            "[CodexWinFocus]::ShowWindow($proc.MainWindowHandle, 9) | Out-Null\n"
            "[CodexWinFocus]::SetForegroundWindow($proc.MainWindowHandle) | Out-Null\n"
        )
        _run_ps(script, {"CODEX_CU_APP": app})
        return
    if sys.platform == "darwin":
        if "." in app and " " not in app and "/" not in app:
            proc = subprocess.run(["open", "-b", app], capture_output=True, text=True, timeout=10)
            if proc.returncode == 0:
                return
        _run_tool(
            [
                "osascript",
                "-e",
                "on run argv",
                "-e",
                "tell application (item 1 of argv) to activate",
                "-e",
                "end run",
                app,
            ]
        )
        return
    if shutil.which("wmctrl"):
        _run_tool(["wmctrl", "-a", "--", app])
        return
    if shutil.which("xdotool"):
        wids = _run_tool(["xdotool", "search", "--name", "--", app]).splitlines()
        if not wids:
            _fail(f"No matching window found for '{app}'", code=1)
        _run_tool(["xdotool", "windowactivate", "--sync", wids[0].strip()])
        return
    if _is_wayland():
        _fail(
            "No Linux window focus tool found (install wmctrl or xdotool on X11; "
            "Wayland sessions may require compositor focus commands alongside wtype/ydotool).",
            code=1,
        )
    _fail(
        "No Linux window focus tool found (install wmctrl or xdotool; "
        "on Wayland, use compositor tools with wtype/ydotool).",
        code=1,
    )


def _screenshot_native(out_png):
    out_path = Path(out_png).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    resolved_out = str(out_path)
    if sys.platform == "win32":
        script = (
            "Add-Type -TypeDefinition @'\n"
            "using System;\n"
            "using System.Runtime.InteropServices;\n"
            "public class CodexWinDpi {\n"
            "  [DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware();\n"
            "}\n"
            "'@\n"
            "[CodexWinDpi]::SetProcessDPIAware() | Out-Null\n"
            "Add-Type -AssemblyName System.Windows.Forms\n"
            "Add-Type -AssemblyName System.Drawing\n"
            "$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen\n"
            "$bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height\n"
            "$gfx = [System.Drawing.Graphics]::FromImage($bmp)\n"
            "$gfx.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)\n"
            "$bmp.Save($env:CODEX_CU_OUT, [System.Drawing.Imaging.ImageFormat]::Png)\n"
            "$gfx.Dispose()\n"
            "$bmp.Dispose()\n"
        )
        _run_ps(script, {"CODEX_CU_OUT": resolved_out})
        return
    if sys.platform == "darwin":
        _run_tool(["screencapture", "-x", resolved_out])
        return
    if shutil.which("scrot"):
        _run_tool(["scrot", "--", resolved_out])
        return
    if shutil.which("import"):
        _run_tool(["import", "-window", "root", resolved_out])
        return
    if shutil.which("gnome-screenshot"):
        _run_tool(["gnome-screenshot", "-f", resolved_out])
        return
    if shutil.which("grim"):
        _run_tool(["grim", resolved_out])
        return
    _fail(
        "No Linux screenshot tool found (install scrot, imagemagick import, gnome-screenshot, or grim).",
        code=1,
    )


def _click_native(x, y):
    xi = int(round(x))
    yi = int(round(y))
    if sys.platform == "win32":
        script = (
            "Add-Type -TypeDefinition @'\n"
            "using System;\n"
            "using System.Runtime.InteropServices;\n"
            "public class CodexWinMouse {\n"
            "  [DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware();\n"
            "  [DllImport(\"user32.dll\")] public static extern bool SetCursorPos(int X, int Y);\n"
            "  [DllImport(\"user32.dll\")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);\n"
            "}\n"
            "'@\n"
            "[CodexWinMouse]::SetProcessDPIAware() | Out-Null\n"
            "$x = [int]$env:CODEX_CU_X\n"
            "$y = [int]$env:CODEX_CU_Y\n"
            "[CodexWinMouse]::SetCursorPos($x, $y) | Out-Null\n"
            "[CodexWinMouse]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)\n"
            "[CodexWinMouse]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)\n"
        )
        _run_ps(script, {"CODEX_CU_X": str(xi), "CODEX_CU_Y": str(yi)})
        return
    if sys.platform == "darwin":
        jxa = (
            "ObjC.import('CoreGraphics');"
            f"const pt = {{x: {xi}, y: {yi}}};"
            "const down = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, pt, $.kCGMouseButtonLeft);"
            "const up = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, pt, $.kCGMouseButtonLeft);"
            "$.CGEventPost($.kCGHIDEventTap, down);"
            "$.CGEventPost($.kCGHIDEventTap, up);"
        )
        _run_tool(["osascript", "-l", "JavaScript", "-e", jxa])
        return
    hint = (
        "xdotool (X11/XWayland) is required for mouse clicks on Linux."
        if _is_wayland()
        else "xdotool (X11/XWayland) is required for mouse clicks on Linux."
    )
    _run_tool(
        ["xdotool", "mousemove", "--sync", str(xi), str(yi), "click", "1"],
        missing_hint=hint,
    )


def _type_native(text):
    if sys.platform == "win32":
        escaped = []
        for ch in text:
            if ch in "+^%~(){}[]":
                escaped.append("{" + ch + "}")
            elif ch == "\n":
                escaped.append("{ENTER}")
            elif ch == "\t":
                escaped.append("{TAB}")
            else:
                escaped.append(ch)
        script = (
            "Add-Type -AssemblyName System.Windows.Forms\n"
            "[System.Windows.Forms.SendKeys]::SendWait($env:CODEX_CU_TEXT)\n"
        )
        _run_ps(script, {"CODEX_CU_TEXT": "".join(escaped)})
        return
    if sys.platform == "darwin":
        _run_tool(
            [
                "osascript",
                "-e",
                "on run argv",
                "-e",
                'tell application "System Events" to keystroke (item 1 of argv)',
                "-e",
                "end run",
                text,
            ]
        )
        return
    hint = (
        "xdotool (X11/XWayland) is required for keyboard input on Linux."
        if _is_wayland()
        else "xdotool (X11/XWayland) is required for keyboard input on Linux."
    )
    _run_tool(
        ["xdotool", "type", "--clearmodifiers", "--", text],
        missing_hint=hint,
    )


def _key_native(combo):
    parts = [p.strip().lower() for p in combo.split("+") if p.strip()]
    if not parts:
        _fail("Key combo cannot be empty", code=1)
    if sys.platform == "win32":
        mod_map = {
            "ctrl": "^",
            "control": "^",
            "alt": "%",
            "shift": "+",
        }
        key_map = {
            "enter": "{ENTER}",
            "return": "{ENTER}",
            "tab": "{TAB}",
            "esc": "{ESC}",
            "escape": "{ESC}",
            "backspace": "{BACKSPACE}",
            "bs": "{BACKSPACE}",
            "delete": "{DELETE}",
            "del": "{DELETE}",
            "forwarddelete": "{DELETE}",
            "insert": "{INSERT}",
            "ins": "{INSERT}",
            "home": "{HOME}",
            "end": "{END}",
            "pgup": "{PGUP}",
            "pageup": "{PGUP}",
            "page_up": "{PGUP}",
            "page-up": "{PGUP}",
            "pgdn": "{PGDN}",
            "pagedown": "{PGDN}",
            "page_down": "{PGDN}",
            "page-down": "{PGDN}",
            "up": "{UP}",
            "down": "{DOWN}",
            "left": "{LEFT}",
            "right": "{RIGHT}",
            "capslock": "{CAPSLOCK}",
            "numlock": "{NUMLOCK}",
            "scrolllock": "{SCROLLLOCK}",
            "printscreen": "{PRTSC}",
            "prtsc": "{PRTSC}",
            "break": "{BREAK}",
            "help": "{HELP}",
            "space": " ",
            **{f"f{i}": f"{{F{i}}}" for i in range(1, 17)},
        }
        mods = ""
        for p in parts[:-1]:
            if p not in mod_map:
                _fail(f"Unsupported Windows modifier key '{p}' in combo '{combo}'.", code=1)
            mods += mod_map[p]
        main_part = parts[-1]
        if main_part in mod_map or main_part in ("super", "meta", "win", "cmd", "command", "option"):
            _fail(f"Bare modifier key '{main_part}' is not supported by Windows SendKeys.", code=1)
        if main_part in key_map:
            main_key = key_map[main_part]
        elif len(main_part) == 1 and main_part in "+^%~(){}[]":
            main_key = "{" + main_part + "}"
        elif len(main_part) == 1:
            main_key = main_part
        else:
            _fail(f"Unsupported Windows key '{main_part}' in combo '{combo}'.", code=1)
        script = (
            "Add-Type -AssemblyName System.Windows.Forms\n"
            "[System.Windows.Forms.SendKeys]::SendWait($env:CODEX_CU_KEYS)\n"
        )
        _run_ps(script, {"CODEX_CU_KEYS": f"{mods}{main_key}"})
        return
    if sys.platform == "darwin":
        mod_map = {
            "cmd": "command down",
            "command": "command down",
            "super": "command down",
            "meta": "command down",
            "win": "command down",
            "ctrl": "control down",
            "control": "control down",
            "alt": "option down",
            "option": "option down",
            "shift": "shift down",
        }
        mods = []
        for p in parts[:-1]:
            if p not in mod_map:
                _fail(f"Unsupported macOS modifier key '{p}' in combo '{combo}'.", code=1)
            mods.append(mod_map[p])
        key = parts[-1]
        if key in mod_map:
            _fail(f"Bare modifier key '{key}' is not supported by macOS key combos.", code=1)
        using_clause = f" using {{{', '.join(mods)}}}" if mods else ""
        code_map = {
            "enter": "36",
            "return": "36",
            "tab": "48",
            "space": "49",
            "backspace": "51",
            "bs": "51",
            "escape": "53",
            "esc": "53",
            "capslock": "57",
            "delete": "117",
            "del": "117",
            "forwarddelete": "117",
            "help": "114",
            "insert": "114",
            "ins": "114",
            "home": "115",
            "pageup": "116",
            "pgup": "116",
            "page_up": "116",
            "page-up": "116",
            "end": "119",
            "pagedown": "121",
            "pgdn": "121",
            "page_down": "121",
            "page-down": "121",
            "left": "123",
            "right": "124",
            "down": "125",
            "up": "126",
            "f1": "122",
            "f2": "120",
            "f3": "99",
            "f4": "118",
            "f5": "96",
            "f6": "97",
            "f7": "98",
            "f8": "100",
            "f9": "101",
            "f10": "109",
            "f11": "103",
            "f12": "111",
            "f13": "105",
            "f14": "107",
            "f15": "113",
            "f16": "106",
        }
        if key in code_map:
            stmt = f'tell application "System Events" to key code {code_map[key]}{using_clause}'
        elif len(key) == 1:
            stmt = f'tell application "System Events" to keystroke (item 1 of argv){using_clause}'
        else:
            _fail(f"Unsupported macOS key '{key}' in combo '{combo}'.", code=1)
        cmd = ["osascript", "-e", "on run argv", "-e", stmt, "-e", "end run"]
        if key not in code_map:
            cmd.append(key)
        _run_tool(cmd)
        return
    x11_mod_map = {
        "ctrl": "ctrl",
        "control": "ctrl",
        "alt": "alt",
        "option": "alt",
        "shift": "shift",
        "super": "super",
        "meta": "super",
        "win": "super",
        "cmd": "super",
        "command": "super",
    }
    x11_key_map = {
        "enter": "Return",
        "return": "Return",
        "esc": "Escape",
        "escape": "Escape",
        "backspace": "BackSpace",
        "bs": "BackSpace",
        "delete": "Delete",
        "del": "Delete",
        "forwarddelete": "Delete",
        "tab": "Tab",
        "space": "space",
        "up": "Up",
        "down": "Down",
        "left": "Left",
        "right": "Right",
        "home": "Home",
        "end": "End",
        "pgup": "Prior",
        "pageup": "Prior",
        "page_up": "Prior",
        "page-up": "Prior",
        "pgdn": "Next",
        "pagedown": "Next",
        "page_down": "Next",
        "page-down": "Next",
        "insert": "Insert",
        "ins": "Insert",
        "capslock": "Caps_Lock",
        "numlock": "Num_Lock",
        "scrolllock": "Scroll_Lock",
        "printscreen": "Print",
        "prtsc": "Print",
        **{f"f{i}": f"F{i}" for i in range(1, 17)},
    }
    x_mods = [x11_mod_map.get(p, p) for p in parts[:-1]]
    x_key = x11_key_map.get(parts[-1], parts[-1])
    x_combo = "+".join([*x_mods, x_key])
    hint = (
        "xdotool (X11/XWayland) is required for key chords on Linux."
        if _is_wayland()
        else "xdotool (X11/XWayland) is required for key chords on Linux."
    )
    _run_tool(
        ["xdotool", "key", "--clearmodifiers", "--", x_combo],
        missing_hint=hint,
    )


def main():
    parser = argparse.ArgumentParser(description="Codex Computer Use helper CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("status", help="Show computer-use policy status")

    p_check = sub.add_parser("check-app", help="Check whether an app is allowed by policy")
    p_check.add_argument("app")

    sub.add_parser("list-windows", help="List visible application windows")

    p_focus = sub.add_parser("focus-app", help="Focus an allowed application window")
    p_focus.add_argument("app")

    p_shot = sub.add_parser("screenshot", help="Capture a screenshot PNG")
    p_shot.add_argument("out_png")
    p_shot.add_argument("--app", default=None)

    p_click = sub.add_parser("click", help="Click at screen coordinates")
    p_click.add_argument("x", type=float)
    p_click.add_argument("y", type=float)
    p_click.add_argument("--app", default=None)

    p_type = sub.add_parser("type", help="Type text")
    p_type.add_argument("text")
    p_type.add_argument("--app", default=None)

    p_key = sub.add_parser("key", help="Send a key or modifier combo (e.g. ctrl+c)")
    p_key.add_argument("combo")
    p_key.add_argument("--app", default=None)

    args = parser.parse_args()
    policy = _load_policy()
    any_app_enabled = bool((policy.get("anyApp") or {}).get("enabled"))
    allowed_apps = policy.get("alwaysAllowedApps") or []

    if args.command == "status":
        _emit_stdout(
            {
                "ok": True,
                "policyLocked": False,
                "anyAppEnabled": any_app_enabled,
                "alwaysAllowedApps": allowed_apps,
                "enabled": any_app_enabled or len(allowed_apps) > 0,
                "platform": sys.platform,
            }
        )
        return

    if args.command == "check-app":
        allowed = is_app_allowed(args.app, policy)
        if not allowed:
            _fail(
                f"App '{args.app}' is not allowed by Codex Computer Use policy.",
                code=2,
                extra={"allowed": False, "target": args.app},
            )
        _emit_stdout({"ok": True, "allowed": True, "target": args.app})
        return

    if args.command == "list-windows":
        if not any_app_enabled and not allowed_apps:
            _fail("Computer use is disabled (no allowed apps and anyApp is off).", code=2)
        windows = _list_windows_native()
        if not any_app_enabled:
            windows = [w for w in windows if _window_allowed(w, policy)]
        _emit_stdout({"ok": True, "windows": windows})
        return

    if args.command == "focus-app":
        if not is_app_allowed(args.app, policy):
            _fail(
                f"App '{args.app}' is not allowed by Codex Computer Use policy.",
                code=2,
                extra={"target": args.app},
            )
        _focus_app_native(args.app)
        _emit_stdout({"ok": True, "focused": args.app})
        return

    if args.command == "screenshot":
        _enforce_action_policy(policy, "screenshot", args.app)
        if args.app:
            _focus_app_native(args.app)
        _screenshot_native(args.out_png)
        _emit_stdout({"ok": True, "path": args.out_png})
        return

    if args.command == "click":
        _enforce_action_policy(policy, "click", args.app)
        if args.app:
            _focus_app_native(args.app)
        _click_native(args.x, args.y)
        _emit_stdout({"ok": True, "x": args.x, "y": args.y})
        return

    if args.command == "type":
        _enforce_action_policy(policy, "type", args.app)
        if args.app:
            _focus_app_native(args.app)
        _type_native(args.text)
        _emit_stdout({"ok": True, "typedLength": len(args.text)})
        return

    if args.command == "key":
        _enforce_action_policy(policy, "key", args.app)
        if args.app:
            _focus_app_native(args.app)
        _key_native(args.combo)
        _emit_stdout({"ok": True, "combo": args.combo})
        return


if __name__ == "__main__":
    main()
`;
}

export function formatPythonHelperInvocation(
  scriptPath: string,
  safePath: string = scriptPath.replace(/"/g, '\\"'),
): string {
  const isWindows = /^[A-Za-z]:[\\/]/.test(scriptPath) || scriptPath.startsWith("\\\\");
  return isWindows
    ? `& $(if ($env:CODEX_PYTHON_BIN) { $env:CODEX_PYTHON_BIN } else { "python3" }) "${safePath}"`
    : `"\${CODEX_PYTHON_BIN:-python3}" "${safePath}"`;
}

export function buildSkillMarkdown(kind: ComputerUseSkillKind, helperPath: string): string {
  const safePath = helperPath.replace(/"/g, '\\"');
  const pythonInvocation = formatPythonHelperInvocation(helperPath, safePath);
  switch (kind) {
    case "browser":
      return [
        "---",
        "name: codex-browser-use",
        'description: "Control open Google Chrome or Microsoft Edge tabs through the local Codex Browser Bridge extension."',
        "metadata:",
        '  short-description: "Control Chrome or Edge tabs via local bridge"',
        "---",
        "",
        "# Codex Browser Use",
        "",
        `Use the local Python helper to verify policy readiness and drive the Chrome/Edge MV3 bridge (v${EXTENSION_VERSION}) over \`127.0.0.1:${CHROME_BRIDGE_PORT}\` (Google Chrome) or \`127.0.0.1:${EDGE_BRIDGE_PORT}\` (Microsoft Edge).`,
        "",
        "## Commands",
        "",
        `- Check policy and readiness: \`${pythonInvocation} status\``,
        `- Check a specific browser: \`${pythonInvocation} check --browser chrome\``,
        `- Ping / Test connection: \`${pythonInvocation} serve-once --browser chrome --action ping --timeout 3.5\``,
        `- List open tabs: \`${pythonInvocation} serve-once --browser chrome --action list_tabs\``,
        `- Read active tab text: \`${pythonInvocation} serve-once --browser chrome --action extract_page --payload-json '{}'\``,
        `- Open a URL: \`${pythonInvocation} serve-once --browser chrome --action open_url --payload-json '{"url":"https://example.com"}'\``,
        `- Click an element: \`${pythonInvocation} serve-once --browser chrome --action click --payload-json '{"selector":"button.submit"}'\``,
        `- Fill an input: \`${pythonInvocation} serve-once --browser chrome --action fill --payload-json '{"selector":"input[name=q]","value":"codex"}'\``,
        `- Capture visible tab PNG: \`${pythonInvocation} serve-once --browser chrome --action capture_visible_tab\``,
        "",
        "If `status` or `check` exits with code 2, ask the user to install and enable the browser extension in Settings -> Integrations -> Computer use (or run Test connection in Manage).",
        "",
      ].join("\n");

    case "excel":
      return [
        "---",
        "name: codex-excel-control",
        'description: "Inspect, read, and write Excel (.xlsx) files offline via the Codex OpenXML helper (not live COM control)."',
        "metadata:",
        '  short-description: "Read and write .xlsx files offline"',
        "---",
        "",
        "# Codex Excel Control",
        "",
        "Use the local Python OpenXML helper to inspect, read, and update `.xlsx` files offline (no live desktop Excel COM control). Existing sheets and styles are preserved when updating or adding a sheet (using `openpyxl` if installed, or stdlib ZIP preservation).",
        "",
        "## Commands",
        "",
        `- Check policy status: \`${pythonInvocation} status\``,
        `- Inspect workbook sheets: \`${pythonInvocation} inspect "/path/to/workbook.xlsx"\``,
        `- Read worksheet rows: \`${pythonInvocation} read "/path/to/workbook.xlsx" --sheet Sheet1 --limit 100\``,
        `- Write or update a worksheet: \`${pythonInvocation} write "/path/to/output.xlsx" --sheet Sheet1 --rows-json '[["Item","Qty"],["GPU",4]]'\``,
        "",
        "If the helper exits with code 2, Excel control is disabled in Settings -> Integrations -> Computer use.",
        "",
      ].join("\n");

    case "word":
      return [
        "---",
        "name: codex-word-control",
        'description: "Read and create Word (.docx) files offline via the Codex OpenXML helper (not live COM control)."',
        "metadata:",
        '  short-description: "Read and write .docx files offline"',
        "---",
        "",
        "# Codex Word Control",
        "",
        "Use the local Python OpenXML helper to extract paragraphs/tables from `.docx` files and write new `.docx` files offline (no live desktop Word COM control).",
        "",
        "## Commands",
        "",
        `- Check policy status: \`${pythonInvocation} status\``,
        `- Read paragraphs and tables: \`${pythonInvocation} read "/path/to/document.docx"\``,
        `- Write a document: \`${pythonInvocation} write "/path/to/output.docx" --paragraphs-json '["Title","Body paragraph"]'\``,
        "",
        "If the helper exits with code 2, Word control is disabled in Settings -> Integrations -> Computer use.",
        "",
      ].join("\n");

    case "computer":
      return [
        "---",
        "name: codex-computer-use",
        'description: "Focus allowed desktop applications, capture screenshots, and send mouse or keyboard input under Codex policy."',
        "metadata:",
        '  short-description: "Control allowed desktop apps and UI input"',
        "---",
        "",
        "# Codex Computer Use",
        "",
        "Use the local Python helper to enforce `policy.json` app allowlists and interact with desktop applications.",
        "",
        "## Commands",
        "",
        `- Check policy status: \`${pythonInvocation} status\``,
        `- Verify an app is permitted: \`${pythonInvocation} check-app "Slack"\``,
        `- List visible windows: \`${pythonInvocation} list-windows\``,
        `- Focus an allowed app: \`${pythonInvocation} focus-app "Slack"\``,
        `- Capture screenshot: \`${pythonInvocation} screenshot "/tmp/screen.png" --app "Slack"\``,
        `- Click coordinates: \`${pythonInvocation} click 400 300 --app "Slack"\``,
        `- Type text: \`${pythonInvocation} type "hello" --app "Slack"\``,
        `- Send key chord: \`${pythonInvocation} key "ctrl+c" --app "Slack"\``,
        "",
        "When `anyApp` is off, always pass `--app` matching an entry in `alwaysAllowedApps` (otherwise the helper exits with code 2).",
        "",
      ].join("\n");
  }
}
