"""Stand-in for the router/provider Tauri commands (`src-tauri/src/{router,provider}.rs`).

`control-desktop` re-implements the Rust commands in Python so the React app can be
driven in headless Chrome. This module mirrors, line for line in behaviour:

* `provider_status`, `provider_list_models`, `provider_login`, `provider_logout`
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
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

DEFAULT_BASE_URL = "https://router.mesosfer.cloud/v1"
FAKE_VALID_KEY = "sk-fake-router-valid-0123456789"
FAKE_MODELS = [
    {"id": "auto", "object": "model", "owned_by": "combo", "context_length": 200000},
    {"id": "fake-large", "object": "model", "owned_by": "fake", "context_length": 1000000},
]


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


def fetch_models(base_url: str, api_key: str) -> list[dict[str, Any]]:
    """`GET {base}/models` through the system curl, key on stdin only."""
    base = validate_base_url(base_url)
    key = api_key.strip()
    if not key:
        raise BridgeError("invalid_input", "API key is empty")
    config = (
        f"url = {curl_quote(base + '/models')}\n"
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
        detail = (proc.stderr.splitlines() or ["request failed"])[0].strip()
        raise BridgeError("network", detail)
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
        ctx = entry.get("context_length")
        models.append(
            {
                "id": entry["id"].strip(),
                "ownedBy": entry.get("owned_by") if isinstance(entry.get("owned_by"), str) else None,
                "contextLength": ctx if isinstance(ctx, int) and not isinstance(ctx, bool) and ctx >= 0 else None,
            }
        )
    if not models:
        raise BridgeError("bad_response", "the router lists no models for this key")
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
                "name": None,
                "keyFile": None,
            }
        data = self._read()
        key = data.get("apiKey") if isinstance(data.get("apiKey"), str) else None
        return {
            "baseUrl": data.get("baseUrl") or self.base_url,
            "loggedIn": bool(key),
            "source": "file" if key else "none",
            "keyMasked": mask_key(key) if key else None,
            "model": data.get("model") if key else None,
            "name": data.get("name"),
            "keyFile": str(self.path) if key else None,
        }

    def stored_key(self) -> str | None:
        key = self._read().get("apiKey") if self.gate else None
        return key if isinstance(key, str) and key else None

    def provider_summary(self) -> dict[str, Any] | None:
        """What `app_start` reports as `provider` (None for legacy/no provider)."""
        if not self.gate or not self.stored_key():
            return None
        data = self._read()
        return {"id": data.get("provider") or "router", "name": data.get("name"), "model": data.get("model")}

    def engine_env(self) -> dict[str, str]:
        key = self.stored_key()
        if not key:
            return {}
        env = {"CODEX_PROVIDER_API_KEY": key}
        model = self._read().get("model")
        if isinstance(model, str) and model:
            env["CODEX_FAKE_DEFAULT_MODEL"] = model  # stands in for `-c model=...`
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
                return fetch_models(base, key)
            if cmd == "provider_login":
                base = validate_base_url(self.status()["baseUrl"])
                key = str(args.get("apiKey") or "").strip()
                models = fetch_models(base, key)
                data = self._read()
                data.update({"baseUrl": base, "apiKey": key, "model": models[0]["id"]})
                data.pop("envKey", None)
                data.setdefault("provider", "router")
                data.setdefault("name", "Mesosfer Router")
                self._write(data)
                return {"status": self.status(), "models": models}
            if cmd == "provider_logout":
                if self.status()["source"] == "environment":
                    raise BridgeError(
                        "invalid_input",
                        "the API key comes from the environment; unset CODEX_DESKTOP_API_KEY instead",
                    )
                data = self._read()
                data.pop("apiKey", None)
                data.pop("model", None)
                if self.path.exists():
                    self._write(data)
                return self.status()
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

        def do_GET(self) -> None:
            auth_ok = self.headers.get("Authorization") == f"Bearer {FAKE_VALID_KEY}"
            with log_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({"path": self.path, "auth_ok": auth_ok}) + "\n")
            if self.path.rstrip("/").endswith("/models"):
                if not auth_ok:
                    self._json(401, {"error": {"message": "invalid api key"}})
                else:
                    self._json(200, {"object": "list", "data": FAKE_MODELS})
            else:
                self._json(404, {"error": {"message": "not found"}})

    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server
