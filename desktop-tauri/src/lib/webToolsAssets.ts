export const WEB_TOOLS_VERSION = "0.2.0";
export const WEB_TOOLS_HELPER_FILENAME = "web_tools.py";
export const WEB_TOOLS_PS1_FILENAME = "web_tools.ps1";
export const WEB_SEARCH_SKILL_NAME = "codex-web-search";
export const WEB_FETCH_SKILL_NAME = "codex-web-fetch";

/**
 * Generates the self-contained Python 3 CLI helper (`web_tools.py`) for
 * router-backed Web Search (`/v1/search`), Web Fetch (`/v1/web/fetch`), and
 * provider discovery (`/v1/models/web`).
 *
 * Security invariants:
 * - Uses only Python 3 stdlib + system `curl -q -sS -m 25 -K -` (falling back to
 *   stdlib `urllib.request` if `curl` is not installed).
 * - API key is passed ONLY via curl stdin config (`-K -`) or in-process HTTP
 *   request header, NEVER in argv, and is scrubbed from any error output.
 */
export function buildWebToolsHelperPy(): string {
  return String.raw`#!/usr/bin/env python3
# codex-web-tools-version: ${WEB_TOOLS_VERSION}
"""Router-backed Web Search and Web Fetch CLI helper for Codex Desktop."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any


def _emit(payload: dict[str, Any], exit_code: int = 0) -> int:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return exit_code


def _redact(text: str, secret: str) -> str:
    if not text or not secret:
        return text
    return text.replace(secret, "[REDACTED]")


def _has_control_chars(value: str) -> bool:
    return any(ord(ch) < 32 or (0x7F <= ord(ch) <= 0x9F) for ch in value)


def _is_valid_env_key(value: str) -> bool:
    return (
        bool(value)
        and not any(ch == "=" or ch.isspace() for ch in value)
        and not _has_control_chars(value)
    )


def _is_loopback_host(host: str) -> bool:
    lower = host.lower()
    return lower == "localhost" or lower == "127.0.0.1" or lower == "[::1]"


def _validate_base_url(raw: str) -> str:
    url = (raw or "").strip()
    if not url:
        raise ValueError("Router base URL is not configured.")
    if any(ch.isspace() for ch in url) or _has_control_chars(url):
        raise ValueError("Router base URL contains whitespace or control characters.")
    if "?" in url or "#" in url:
        raise ValueError("Router base URL must not contain a query or fragment.")
    lower = url.lower()
    if lower.startswith("https://"):
        secure = True
        rest = url[8:]
    elif lower.startswith("http://"):
        secure = False
        rest = url[7:]
    else:
        raise ValueError("Router base URL must use https://.")
    authority = rest.split("/", 1)[0]
    if not authority or "@" in authority:
        raise ValueError("Router base URL needs a host and must not embed credentials.")
    if authority.startswith("["):
        end = authority.find("]")
        host = authority[: end + 1] if end != -1 else authority
    else:
        host = authority.split(":", 1)[0]
    if not host:
        raise ValueError("Router base URL needs a host.")
    if not secure and not _is_loopback_host(host):
        raise ValueError(
            "Router base URL must use https:// (http:// is only allowed for localhost)."
        )
    base = url.rstrip("/")
    return base if base.endswith("/v1") else f"{base}/v1"


def _validate_target_url(raw: str) -> str:
    url = (raw or "").strip()
    if not url:
        raise ValueError("Target URL is required.")
    if _has_control_chars(url):
        raise ValueError("Target URL contains control characters.")
    lower = url.lower()
    if not (lower.startswith("http://") or lower.startswith("https://")):
        raise ValueError("Target URL must start with http:// or https://.")
    return url


def _codex_home_candidates() -> list[Path]:
    candidates: list[Path] = []

    def _add_candidate(cand: Path) -> None:
        if cand not in candidates:
            candidates.append(cand)

    codex_home = (os.environ.get("CODEX_HOME") or "").strip()
    if codex_home:
        _add_candidate(Path(codex_home))

    try:
        resolved_self = Path(__file__).resolve()
        if len(resolved_self.parents) > 2:
            _add_candidate(resolved_self.parents[2])
    except OSError:
        pass

    try:
        home_dir = Path.home()
    except Exception:
        home_dir = None

    if home_dir is not None:
        _add_candidate(home_dir / ".codex")

    appdata = (os.environ.get("APPDATA") or "").strip()
    if appdata:
        _add_candidate(Path(appdata) / "com.codex.desktop" / "codex-home")

    localappdata = (os.environ.get("LOCALAPPDATA") or "").strip()
    if localappdata:
        _add_candidate(Path(localappdata) / "com.codex.desktop" / "codex-home")

    if sys.platform == "darwin":
        if home_dir is not None:
            _add_candidate(
                home_dir
                / "Library"
                / "Application Support"
                / "com.codex.desktop"
                / "codex-home"
            )
    elif os.name != "nt":
        xdg_config = (os.environ.get("XDG_CONFIG_HOME") or "").strip()
        config_base = (
            Path(xdg_config)
            if xdg_config
            else (home_dir / ".config" if home_dir is not None else None)
        )
        if config_base is not None:
            _add_candidate(config_base / "com.codex.desktop" / "codex-home")
        xdg_data = (os.environ.get("XDG_DATA_HOME") or "").strip()
        data_base = (
            Path(xdg_data)
            if xdg_data
            else (home_dir / ".local" / "share" if home_dir is not None else None)
        )
        if data_base is not None:
            _add_candidate(data_base / "com.codex.desktop" / "codex-home")

    return candidates


def _policy_home_candidates() -> list[Path]:
    candidates: list[Path] = []

    def _add_candidate(cand: Path) -> None:
        if cand not in candidates:
            candidates.append(cand)

    codex_home = (os.environ.get("CODEX_HOME") or "").strip()
    if codex_home:
        _add_candidate(Path(codex_home))

    try:
        resolved_self = Path(__file__).resolve()
        if len(resolved_self.parents) > 2:
            _add_candidate(resolved_self.parents[2])
    except OSError:
        pass

    return candidates


def _load_policy_json() -> dict[str, Any]:
    candidates: list[Path] = []
    for home in _policy_home_candidates():
        cand = home / "skills" / "web-tools" / "policy.json"
        if cand not in candidates:
            candidates.append(cand)
    try:
        local_policy = Path(__file__).resolve().parent / "policy.json"
        if local_policy not in candidates:
            candidates.append(local_policy)
    except OSError:
        pass

    for path in candidates:
        try:
            if not path.is_file():
                continue
        except OSError:
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            raise ValueError(f"Failed to parse web-tools policy.json: {exc}") from exc
        if not isinstance(data, dict):
            raise ValueError("web-tools policy.json must be a JSON object.")
        return data

    raise ValueError(
        "Web tools policy.json not found. Configure Web search and Web fetch in "
        "Codex Settings > Integrations > Web tools."
    )


def _enforce_policy(command: str, kind: str | None = None) -> None:
    policy = _load_policy_json()
    search_enabled = policy.get("searchEnabled") is True
    fetch_enabled = policy.get("fetchEnabled") is True
    if command == "search" and not search_enabled:
        raise ValueError(
            "Web search is disabled in Codex Settings > Integrations > Web tools."
        )
    if command == "fetch" and not fetch_enabled:
        raise ValueError(
            "Web fetch is disabled in Codex Settings > Integrations > Web tools."
        )
    if command == "models":
        if kind == "webSearch" and not search_enabled:
            raise ValueError(
                "Web search is disabled in Codex Settings > Integrations > Web tools."
            )
        if kind == "webFetch" and not fetch_enabled:
            raise ValueError(
                "Web fetch is disabled in Codex Settings > Integrations > Web tools."
            )
        if kind is None and not (search_enabled or fetch_enabled):
            raise ValueError(
                "Web tools are disabled in Codex Settings > Integrations > Web tools."
            )


def _load_provider_json() -> dict[str, Any]:
    for home in _codex_home_candidates():
        path = home / "desktop-provider.json"
        try:
            if path.is_file():
                data = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    return data
        except Exception:
            continue
    return {}


def _resolve_credentials() -> tuple[str, str]:
    provider_json = _load_provider_json()

    env_base = (
        (os.environ.get("NINEROUTER_URL") or "").strip()
        or (os.environ.get("CODEX_PROVIDER_BASE_URL") or "").strip()
        or (os.environ.get("CODEX_DESKTOP_BASE_URL") or "").strip()
    )
    file_base = str(provider_json.get("baseUrl") or "").strip()

    base_overridden = False
    if env_base:
        v1_base = _validate_base_url(env_base)
        if not file_base:
            base_overridden = True
        else:
            try:
                base_overridden = _validate_base_url(file_base) != v1_base
            except ValueError:
                base_overridden = True
    elif file_base:
        v1_base = _validate_base_url(file_base)
    else:
        raise ValueError(
            "Router base URL not found. Sign in with a router provider in Codex Desktop "
            "or set NINEROUTER_URL."
        )

    def _env_value(name: str) -> str:
        if not _is_valid_env_key(name):
            return ""
        return (os.environ.get(name) or "").strip()

    provider_env_name = (os.environ.get("CODEX_PROVIDER_API_KEY_ENV") or "").strip()
    desktop_env_name = (os.environ.get("CODEX_DESKTOP_API_KEY_ENV") or "").strip()

    api_key = (
        (os.environ.get("NINEROUTER_KEY") or "").strip()
        or _env_value(provider_env_name)
        or _env_value(desktop_env_name)
        or (os.environ.get("CODEX_PROVIDER_API_KEY") or "").strip()
        or (os.environ.get("CODEX_DESKTOP_API_KEY") or "").strip()
    )

    if not api_key and not base_overridden:
        file_env_name = str(provider_json.get("envKey") or "").strip()
        api_key = _env_value(file_env_name) or str(
            provider_json.get("apiKey") or ""
        ).strip()

    if not api_key:
        raise ValueError(
            "Router API key not found. Sign in with a router provider in Codex Desktop "
            "or set NINEROUTER_KEY."
        )
    if _has_control_chars(api_key):
        raise ValueError("Router API key contains control characters.")

    return v1_base, api_key


def _escape_curl_value(value: str) -> str:
    if _has_control_chars(value):
        raise ValueError("Configuration value contains control characters.")
    return value.replace("\\", "\\\\").replace('"', '\\"')


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new_lower = newurl.lower()
        orig_lower = req.full_url.lower()
        if not (new_lower.startswith("https://") or new_lower.startswith("http://")):
            raise urllib.error.URLError(f"Refusing redirect to unsupported scheme: {newurl}")
        if orig_lower.startswith("https://") and new_lower.startswith("http://"):
            raise urllib.error.URLError("Refusing insecure HTTPS-to-HTTP redirect.")
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is None:
            return None
        orig_origin = urllib.parse.urlsplit(req.full_url)[:2]
        new_origin = urllib.parse.urlsplit(redirected.full_url)[:2]
        if orig_origin != new_origin:
            redirected.remove_header("Authorization")
        return redirected


def _parse_json_response(body_text: str, api_key: str) -> tuple[Any, str]:
    parsed: Any = None
    body_stripped = body_text.strip()
    if body_stripped:
        try:
            parsed = json.loads(body_stripped)
        except json.JSONDecodeError:
            parsed = None
    return parsed, _redact(body_stripped, api_key)


def _urllib_json(
    method: str,
    url: str,
    api_key: str,
    body: dict[str, Any] | None = None,
) -> tuple[int, Any, str]:
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Accept": "application/json",
    }
    data: bytes | None = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(_SafeRedirectHandler())
    try:
        with opener.open(req, timeout=25) as resp:
            status_code = int(resp.getcode())
            body_text = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        status_code = int(exc.code)
        try:
            body_text = exc.read().decode("utf-8", errors="replace")
        except Exception:
            body_text = ""
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Request failed: {_redact(str(exc.reason), api_key)}") from exc
    except (TimeoutError, OSError) as exc:
        raise RuntimeError(f"Request failed: {_redact(str(exc), api_key)}") from exc

    parsed, redacted_body = _parse_json_response(body_text, api_key)
    return status_code, parsed, redacted_body


def _curl_json(
    method: str,
    url: str,
    api_key: str,
    body: dict[str, Any] | None = None,
) -> tuple[int, Any, str]:
    if shutil.which("curl") is None:
        return _urllib_json(method, url, api_key, body)

    proto = "=https" if url.lower().startswith("https://") else "=http"
    config_lines = [
        f'request = "{_escape_curl_value(method)}"',
        f'url = "{_escape_curl_value(url)}"',
        f'header = "Authorization: Bearer {_escape_curl_value(api_key)}"',
        'header = "Accept: application/json"',
        'write-out = "\\n%{http_code}"',
    ]

    tmp_path: str | None = None
    try:
        if body is not None:
            encoded = json.dumps(body, ensure_ascii=False).encode("utf-8")
            fd, tmp_path = tempfile.mkstemp(prefix="codex-web-tools-", suffix=".json")
            try:
                os.chmod(tmp_path, 0o600)
            except OSError:
                pass
            with os.fdopen(fd, "wb") as handle:
                handle.write(encoded)
            config_lines.append('header = "Content-Type: application/json"')
            config_lines.append(f'data-binary = "@{_escape_curl_value(tmp_path)}"')

        config_text = "\n".join(config_lines) + "\n"
        try:
            proc = subprocess.run(
                ["curl", "-q", "-sS", "-m", "25", "--proto", proto, "-K", "-"],
                input=config_text.encode("utf-8"),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                check=False,
            )
        except FileNotFoundError:
            return _urllib_json(method, url, api_key, body)
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    stdout_text = proc.stdout.decode("utf-8", errors="replace")
    stderr_text = _redact(proc.stderr.decode("utf-8", errors="replace").strip(), api_key)

    if proc.returncode != 0:
        msg = stderr_text or f"curl exited with status {proc.returncode}"
        raise RuntimeError(f"Request failed: {msg}")

    if "\n" in stdout_text:
        body_text, status_str = stdout_text.rsplit("\n", 1)
    else:
        body_text, status_str = "", stdout_text.strip()

    try:
        status_code = int(status_str.strip())
    except ValueError as exc:
        raise RuntimeError("Router returned an unreadable HTTP status.") from exc

    parsed, redacted_body = _parse_json_response(body_text, api_key)
    return status_code, parsed, redacted_body


def _extract_error_message(
    status: int, parsed: Any, raw_body: str, api_key: str = ""
) -> str:
    message: str
    if isinstance(parsed, dict):
        err = parsed.get("error")
        if isinstance(err, dict) and err.get("message"):
            message = f"HTTP {status}: {err['message']}"
        elif isinstance(err, str) and err.strip():
            message = f"HTTP {status}: {err.strip()}"
        elif isinstance(parsed.get("message"), str) and parsed["message"].strip():
            message = f"HTTP {status}: {parsed['message'].strip()}"
        else:
            snippet = raw_body[:300] if raw_body else "Empty error response"
            message = f"HTTP {status}: {snippet}"
    else:
        snippet = raw_body[:300] if raw_body else "Empty error response"
        message = f"HTTP {status}: {snippet}"
    return _redact(message, api_key)


def _fetch_web_models(v1_base: str, api_key: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    status, parsed, raw_body = _curl_json("GET", f"{v1_base}/models/web", api_key)
    if not (200 <= status < 300):
        raise RuntimeError(_extract_error_message(status, parsed, raw_body, api_key))

    entries: list[Any] = []
    if isinstance(parsed, list):
        entries = parsed
    elif isinstance(parsed, dict):
        if isinstance(parsed.get("data"), list):
            entries = parsed["data"]
        elif isinstance(parsed.get("models"), list):
            entries = parsed["models"]

    web_search: list[dict[str, Any]] = []
    web_fetch: list[dict[str, Any]] = []
    for item in entries:
        if not isinstance(item, dict):
            continue
        model_id = str(item.get("id") or "").strip()
        if not model_id:
            continue
        raw_kind = str(item.get("kind") or item.get("type") or "").strip()
        owned_by = item.get("owned_by")
        if owned_by is None:
            owned_by = item.get("ownedBy")
        normalized = {
            "id": model_id,
            "kind": raw_kind,
            "owned_by": str(owned_by) if owned_by is not None else None,
        }
        kind_lower = raw_kind.lower()
        if kind_lower in ("websearch", "web_search", "search"):
            normalized["kind"] = "webSearch"
            web_search.append(normalized)
        elif kind_lower in ("webfetch", "web_fetch", "fetch"):
            normalized["kind"] = "webFetch"
            web_fetch.append(normalized)
    return web_search, web_fetch


def _pick_default_model(
    models: list[dict[str, Any]], preferred_id: str = ""
) -> str | None:
    if not models:
        return None
    preferred_lower = preferred_id.strip().lower()
    if preferred_lower:
        for entry in models:
            model_id = str(entry.get("id") or "")
            if model_id.lower() == preferred_lower:
                return model_id
    for entry in models:
        owned_by = str(entry.get("owned_by") or "").lower()
        model_id = str(entry.get("id") or "")
        if "/" not in model_id and (owned_by == "combo" or "combo" in model_id.lower()):
            return model_id
    for entry in models:
        model_id = str(entry.get("id") or "")
        if "/" not in model_id:
            return model_id
    for entry in models:
        owned_by = str(entry.get("owned_by") or "").lower()
        model_id = str(entry.get("id") or "")
        if owned_by == "combo" or "combo" in model_id.lower():
            return model_id
    return str(models[0]["id"])


def _parse_domain_filter(raw: str) -> Any:
    text = raw.strip()
    if not text:
        return []
    if text.startswith("[") or text.startswith("{"):
        try:
            return json.loads(text)
        except json.JSONDecodeError as exc:
            raise ValueError(f"Invalid --domain-filter JSON: {exc}") from exc
    return [part.strip() for part in text.split(",") if part.strip()]


def _parse_json_object(raw: str, flag_name: str) -> dict[str, Any]:
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid {flag_name} JSON: {exc}") from exc
    if not isinstance(parsed, dict):
        raise ValueError(f"{flag_name} must be a JSON object.")
    return parsed


def _cmd_models(args: argparse.Namespace) -> int:
    v1_base, api_key = _resolve_credentials()
    web_search, web_fetch = _fetch_web_models(v1_base, api_key)
    if args.kind == "webSearch":
        return _emit({"ok": True, "webSearch": web_search, "webFetch": []})
    if args.kind == "webFetch":
        return _emit({"ok": True, "webSearch": [], "webFetch": web_fetch})
    return _emit({"ok": True, "webSearch": web_search, "webFetch": web_fetch})


def _cmd_search(args: argparse.Namespace) -> int:
    v1_base, api_key = _resolve_credentials()
    query = (args.query or "").strip()
    if not query:
        return _emit({"ok": False, "error": "Query must not be empty."}, 2)

    model = (args.model or "").strip()
    if not model:
        web_search, _ = _fetch_web_models(v1_base, api_key)
        picked = _pick_default_model(web_search, "search-combo")
        if not picked:
            return _emit(
                {
                    "ok": False,
                    "error": (
                        "No web search provider is enabled on the router. Enable a search "
                        "provider (e.g. Tavily, Brave, Exa, or search-combo) in router settings."
                    ),
                },
                2,
            )
        model = picked

    payload: dict[str, Any] = {
        "query": query,
        "model": model,
    }
    if args.max_results is not None:
        payload["max_results"] = args.max_results
    if args.search_type:
        payload["search_type"] = args.search_type
    if args.country:
        payload["country"] = args.country
    if args.language:
        payload["language"] = args.language
    if args.time_range:
        payload["time_range"] = args.time_range
    if args.domain_filter:
        payload["domain_filter"] = _parse_domain_filter(args.domain_filter)
    if args.provider_options:
        payload["provider_options"] = _parse_json_object(
            args.provider_options, "--provider-options"
        )

    status, parsed, raw_body = _curl_json("POST", f"{v1_base}/search", api_key, payload)
    if not (200 <= status < 300):
        return _emit(
            {
                "ok": False,
                "status": status,
                "error": _extract_error_message(status, parsed, raw_body, api_key),
            },
            1,
        )
    if isinstance(parsed, dict):
        return _emit(parsed, 0)
    return _emit({"ok": True, "model": model, "data": parsed if parsed is not None else raw_body}, 0)


def _cmd_fetch(args: argparse.Namespace) -> int:
    v1_base, api_key = _resolve_credentials()
    target_url = _validate_target_url(args.url)

    model = (args.model or "").strip()
    if not model:
        _, web_fetch = _fetch_web_models(v1_base, api_key)
        picked = _pick_default_model(web_fetch, "fetch-combo")
        if not picked:
            return _emit(
                {
                    "ok": False,
                    "error": (
                        "No web fetch provider is enabled on the router. Enable a fetch "
                        "provider (e.g. Jina Reader, Firecrawl, or fetch-combo) in router settings."
                    ),
                },
                2,
            )
        model = picked

    payload: dict[str, Any] = {
        "url": target_url,
        "model": model,
    }
    if args.format:
        payload["format"] = args.format
    if args.max_characters is not None:
        payload["max_characters"] = args.max_characters

    status, parsed, raw_body = _curl_json("POST", f"{v1_base}/web/fetch", api_key, payload)
    if not (200 <= status < 300):
        return _emit(
            {
                "ok": False,
                "status": status,
                "error": _extract_error_message(status, parsed, raw_body, api_key),
            },
            1,
        )
    if isinstance(parsed, dict):
        return _emit(parsed, 0)
    return _emit({"ok": True, "model": model, "data": parsed if parsed is not None else raw_body}, 0)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="web_tools.py",
        description="Router-backed Web Search and Web Fetch CLI.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_models = sub.add_parser("models", help="List enabled web search and fetch models.")
    p_models.add_argument(
        "--kind",
        choices=["webSearch", "webFetch"],
        default=None,
        help="Optional kind filter.",
    )
    p_models.set_defaults(func=_cmd_models)

    p_search = sub.add_parser("search", help="Search the web via /v1/search.")
    p_search.add_argument("--query", required=True, help="Search query text.")
    p_search.add_argument("--model", default=None, help="Explicit search model or combo id.")
    p_search.add_argument("--max-results", type=int, default=None, help="Maximum result count.")
    p_search.add_argument(
        "--search-type",
        choices=["web", "news", "x"],
        default=None,
        help="Search vertical.",
    )
    p_search.add_argument("--country", default=None, help="Optional country code.")
    p_search.add_argument("--language", default=None, help="Optional language code.")
    p_search.add_argument("--time-range", default=None, help="Optional time range filter.")
    p_search.add_argument(
        "--domain-filter",
        default=None,
        help="Optional comma-separated domains or JSON array.",
    )
    p_search.add_argument(
        "--provider-options",
        default=None,
        help="Optional JSON object of provider-specific search options.",
    )
    p_search.set_defaults(func=_cmd_search)

    p_fetch = sub.add_parser("fetch", help="Fetch and extract a web page via /v1/web/fetch.")
    p_fetch.add_argument("--url", required=True, help="Target http:// or https:// URL.")
    p_fetch.add_argument("--model", default=None, help="Explicit fetch model or combo id.")
    p_fetch.add_argument(
        "--format",
        choices=["markdown", "text", "html"],
        default=None,
        help="Desired extraction format.",
    )
    p_fetch.add_argument(
        "--max-characters",
        type=int,
        default=None,
        help="Maximum character length of extracted content.",
    )
    p_fetch.set_defaults(func=_cmd_fetch)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    try:
        _enforce_policy(args.command, getattr(args, "kind", None))
        return int(args.func(args))
    except ValueError as exc:
        return _emit({"ok": False, "error": str(exc)}, 2)
    except Exception as exc:
        return _emit({"ok": False, "error": str(exc)}, 1)


if __name__ == "__main__":
    raise SystemExit(main())
`;
}

/**
 * Generates a self-contained Windows PowerShell 5.1+ CLI helper (`web_tools.ps1`)
 * so Web Search and Web Fetch work on Windows machines without Python installed.
 *
 * Security invariants match `web_tools.py`:
 * - Uses `curl.exe -q -sS -m 25 --proto =https -K -` with stdin config (fallback
 *   to .NET `HttpWebRequest` only if `curl.exe` is missing); API key never enters argv.
 * - Redacts the API key in all errors and outputs.
 */
export function buildWebToolsHelperPs1(): string {
  return String.raw`# codex-web-tools-version: ${WEB_TOOLS_VERSION}
$ErrorActionPreference = "Stop"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8NoBom
try {
    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor [System.Net.SecurityProtocolType]::Tls12
} catch {
}

function Emit-Json {
    param(
        $Payload,
        [int]$ExitCode = 0
    )
    $json = $Payload | ConvertTo-Json -Depth 16 -Compress
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
    exit $ExitCode
}

function Redact-Text {
    param(
        [string]$Text,
        [string]$Secret
    )
    if ([string]::IsNullOrEmpty($Text) -or [string]::IsNullOrEmpty($Secret)) {
        return $Text
    }
    return $Text.Replace($Secret, "[REDACTED]")
}

function Test-HasControlChars {
    param([string]$Value)
    if ([string]::IsNullOrEmpty($Value)) {
        return $false
    }
    foreach ($ch in $Value.ToCharArray()) {
        $code = [int]$ch
        if ($code -lt 32 -or ($code -ge 127 -and $code -le 159)) {
            return $true
        }
    }
    return $false
}

function Test-ValidEnvKey {
    param([string]$Value)
    if ([string]::IsNullOrWhiteSpace($Value)) {
        return $false
    }
    if ($Value.Contains("=") -or [regex]::IsMatch($Value, "\s") -or (Test-HasControlChars $Value)) {
        return $false
    }
    return $true
}

function Test-LoopbackHost {
    param([string]$HostName)
    $lower = $HostName.ToLowerInvariant()
    return ($lower -eq "localhost" -or $lower -eq "127.0.0.1" -or $lower -eq "[::1]")
}

function Resolve-ValidatedBaseUrl {
    param([string]$Raw)
    $url = if ($null -eq $Raw) { "" } else { $Raw.Trim() }
    if ([string]::IsNullOrEmpty($url)) {
        throw "Router base URL is not configured."
    }
    if ([regex]::IsMatch($url, "\s") -or (Test-HasControlChars $url)) {
        throw "Router base URL contains whitespace or control characters."
    }
    if ($url.Contains("?") -or $url.Contains("#")) {
        throw "Router base URL must not contain a query or fragment."
    }
    $lower = $url.ToLowerInvariant()
    if ($lower.StartsWith("https://")) {
        $secure = $true
        $rest = $url.Substring(8)
    } elseif ($lower.StartsWith("http://")) {
        $secure = $false
        $rest = $url.Substring(7)
    } else {
        throw "Router base URL must use https://."
    }
    $authority = ($rest -split "/", 2)[0]
    if ([string]::IsNullOrEmpty($authority) -or $authority.Contains("@")) {
        throw "Router base URL needs a host and must not embed credentials."
    }
    if ($authority.StartsWith("[")) {
        $endIdx = $authority.IndexOf("]")
        $hostName = if ($endIdx -ge 0) { $authority.Substring(0, $endIdx + 1) } else { $authority }
    } else {
        $hostName = ($authority -split ":", 2)[0]
    }
    if ([string]::IsNullOrEmpty($hostName)) {
        throw "Router base URL needs a host."
    }
    if (-not $secure -and -not (Test-LoopbackHost $hostName)) {
        throw "Router base URL must use https:// (http:// is only allowed for localhost)."
    }
    $base = $url.TrimEnd("/")
    if ($base.EndsWith("/v1")) {
        return $base
    }
    return "$base/v1"
}

function Resolve-ValidatedTargetUrl {
    param([string]$Raw)
    $url = if ($null -eq $Raw) { "" } else { $Raw.Trim() }
    if ([string]::IsNullOrEmpty($url)) {
        throw "Target URL is required."
    }
    if (Test-HasControlChars $url) {
        throw "Target URL contains control characters."
    }
    $lower = $url.ToLowerInvariant()
    if (-not ($lower.StartsWith("http://") -or $lower.StartsWith("https://"))) {
        throw "Target URL must start with http:// or https://."
    }
    return $url
}

function Get-EnvVar {
    param([string]$Name)
    if (-not (Test-ValidEnvKey $Name)) {
        return ""
    }
    $val = [Environment]::GetEnvironmentVariable($Name)
    if ($null -eq $val) {
        return ""
    }
    return $val.Trim()
}

function Get-CodexHomeCandidates {
    $candidates = New-Object System.Collections.Generic.List[string]
    $seen = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)

    $addCandidate = {
        param([string]$Candidate)
        if (-not [string]::IsNullOrWhiteSpace($Candidate)) {
            if ($seen.Add($Candidate)) {
                $candidates.Add($Candidate)
            }
        }
    }

    $codexHome = Get-EnvVar "CODEX_HOME"
    if (-not [string]::IsNullOrEmpty($codexHome)) {
        & $addCandidate $codexHome
    }

    if (-not [string]::IsNullOrEmpty($PSCommandPath)) {
        try {
            $binDir = Split-Path -Parent $PSCommandPath
            $webToolsDir = Split-Path -Parent $binDir
            $homeFromScript = Split-Path -Parent $webToolsDir
            if (-not [string]::IsNullOrEmpty($homeFromScript)) {
                & $addCandidate $homeFromScript
            }
        } catch {
        }
    }

    $userHome = [Environment]::GetFolderPath("UserProfile")
    if ([string]::IsNullOrEmpty($userHome)) {
        $userHome = $HOME
    }
    if (-not [string]::IsNullOrEmpty($userHome)) {
        & $addCandidate (Join-Path $userHome ".codex")
    }

    $appData = Get-EnvVar "APPDATA"
    if (-not [string]::IsNullOrEmpty($appData)) {
        & $addCandidate (Join-Path (Join-Path $appData "com.codex.desktop") "codex-home")
    }

    $localAppData = Get-EnvVar "LOCALAPPDATA"
    if (-not [string]::IsNullOrEmpty($localAppData)) {
        & $addCandidate (Join-Path (Join-Path $localAppData "com.codex.desktop") "codex-home")
    }

    return $candidates
}

function Get-PolicyHomeCandidates {
    $candidates = New-Object System.Collections.Generic.List[string]
    $seen = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)

    $addCandidate = {
        param([string]$Candidate)
        if (-not [string]::IsNullOrWhiteSpace($Candidate)) {
            if ($seen.Add($Candidate)) {
                $candidates.Add($Candidate)
            }
        }
    }

    $codexHome = Get-EnvVar "CODEX_HOME"
    if (-not [string]::IsNullOrEmpty($codexHome)) {
        & $addCandidate $codexHome
    }

    if (-not [string]::IsNullOrEmpty($PSCommandPath)) {
        try {
            $binDir = Split-Path -Parent $PSCommandPath
            $webToolsDir = Split-Path -Parent $binDir
            $homeFromScript = Split-Path -Parent $webToolsDir
            if (-not [string]::IsNullOrEmpty($homeFromScript)) {
                & $addCandidate $homeFromScript
            }
        } catch {
        }
    }

    return $candidates
}

function Get-WebToolsPolicy {
    $candidates = New-Object System.Collections.Generic.List[string]
    $seen = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)

    foreach ($homeCand in (Get-PolicyHomeCandidates)) {
        $cand = Join-Path (Join-Path (Join-Path $homeCand "skills") "web-tools") "policy.json"
        if ($seen.Add($cand)) {
            $candidates.Add($cand)
        }
    }
    if (-not [string]::IsNullOrEmpty($PSCommandPath)) {
        try {
            $localPolicy = Join-Path (Split-Path -Parent $PSCommandPath) "policy.json"
            if ($seen.Add($localPolicy)) {
                $candidates.Add($localPolicy)
            }
        } catch {
        }
    }

    foreach ($cand in $candidates) {
        if (-not (Test-Path -LiteralPath $cand -PathType Leaf)) {
            continue
        }
        try {
            $raw = [System.IO.File]::ReadAllText($cand, $utf8NoBom)
            $parsed = $raw | ConvertFrom-Json
        } catch {
            Emit-Json ([ordered]@{ ok = $false; error = "Failed to parse web-tools policy.json: $($_.Exception.Message)" }) 2
        }
        if ($null -eq $parsed -or $parsed -is [System.Array] -or $parsed -is [string] -or $parsed -is [ValueType]) {
            Emit-Json ([ordered]@{ ok = $false; error = "web-tools policy.json must be a JSON object." }) 2
        }
        return $parsed
    }

    Emit-Json ([ordered]@{ ok = $false; error = "Web tools policy.json not found. Configure Web search and Web fetch in Codex Settings > Integrations > Web tools." }) 2
}

function Assert-WebToolsPolicy {
    param(
        [string]$Subcommand,
        [string]$Kind = ""
    )
    $policy = Get-WebToolsPolicy
    $searchProp = $policy.PSObject.Properties["searchEnabled"]
    $fetchProp = $policy.PSObject.Properties["fetchEnabled"]
    $searchEnabled = ($null -ne $searchProp -and $searchProp.Value -is [bool] -and $searchProp.Value -eq $true)
    $fetchEnabled = ($null -ne $fetchProp -and $fetchProp.Value -is [bool] -and $fetchProp.Value -eq $true)

    if ($Subcommand -eq "search" -and -not $searchEnabled) {
        Emit-Json ([ordered]@{ ok = $false; error = "Web search is disabled in Codex Settings > Integrations > Web tools." }) 2
    }
    if ($Subcommand -eq "fetch" -and -not $fetchEnabled) {
        Emit-Json ([ordered]@{ ok = $false; error = "Web fetch is disabled in Codex Settings > Integrations > Web tools." }) 2
    }
    if ($Subcommand -eq "models") {
        if ($Kind -eq "webSearch" -and -not $searchEnabled) {
            Emit-Json ([ordered]@{ ok = $false; error = "Web search is disabled in Codex Settings > Integrations > Web tools." }) 2
        }
        if ($Kind -eq "webFetch" -and -not $fetchEnabled) {
            Emit-Json ([ordered]@{ ok = $false; error = "Web fetch is disabled in Codex Settings > Integrations > Web tools." }) 2
        }
        if ([string]::IsNullOrEmpty($Kind) -and -not ($searchEnabled -or $fetchEnabled)) {
            Emit-Json ([ordered]@{ ok = $false; error = "Web tools are disabled in Codex Settings > Integrations > Web tools." }) 2
        }
    }
}

function Get-ProviderJson {
    foreach ($homeCand in (Get-CodexHomeCandidates)) {
        $cand = Join-Path $homeCand "desktop-provider.json"
        try {
            if (Test-Path -LiteralPath $cand -PathType Leaf) {
                $raw = [System.IO.File]::ReadAllText($cand, $utf8NoBom)
                $parsed = $raw | ConvertFrom-Json
                if ($null -ne $parsed) {
                    return $parsed
                }
            }
        } catch {
        }
    }
    return $null
}

function Resolve-RouterCredentials {
    $providerJson = Get-ProviderJson
    $envBase = Get-EnvVar "NINEROUTER_URL"
    if ([string]::IsNullOrEmpty($envBase)) { $envBase = Get-EnvVar "CODEX_PROVIDER_BASE_URL" }
    if ([string]::IsNullOrEmpty($envBase)) { $envBase = Get-EnvVar "CODEX_DESKTOP_BASE_URL" }

    $fileBase = ""
    if ($null -ne $providerJson -and $null -ne $providerJson.PSObject.Properties["baseUrl"] -and $null -ne $providerJson.baseUrl) {
        $fileBase = ([string]$providerJson.baseUrl).Trim()
    }

    $baseOverridden = $false
    if (-not [string]::IsNullOrEmpty($envBase)) {
        $v1Base = Resolve-ValidatedBaseUrl $envBase
        if ([string]::IsNullOrEmpty($fileBase)) {
            $baseOverridden = $true
        } else {
            try {
                $baseOverridden = ((Resolve-ValidatedBaseUrl $fileBase) -ne $v1Base)
            } catch {
                $baseOverridden = $true
            }
        }
    } elseif (-not [string]::IsNullOrEmpty($fileBase)) {
        $v1Base = Resolve-ValidatedBaseUrl $fileBase
    } else {
        throw "Router base URL not found. Sign in with a router provider in Codex Desktop or set NINEROUTER_URL."
    }

    $apiKey = Get-EnvVar "NINEROUTER_KEY"
    if ([string]::IsNullOrEmpty($apiKey)) {
        $providerEnvName = Get-EnvVar "CODEX_PROVIDER_API_KEY_ENV"
        if (-not [string]::IsNullOrEmpty($providerEnvName)) { $apiKey = Get-EnvVar $providerEnvName }
    }
    if ([string]::IsNullOrEmpty($apiKey)) {
        $desktopEnvName = Get-EnvVar "CODEX_DESKTOP_API_KEY_ENV"
        if (-not [string]::IsNullOrEmpty($desktopEnvName)) { $apiKey = Get-EnvVar $desktopEnvName }
    }
    if ([string]::IsNullOrEmpty($apiKey)) { $apiKey = Get-EnvVar "CODEX_PROVIDER_API_KEY" }
    if ([string]::IsNullOrEmpty($apiKey)) { $apiKey = Get-EnvVar "CODEX_DESKTOP_API_KEY" }

    if ([string]::IsNullOrEmpty($apiKey) -and -not $baseOverridden -and $null -ne $providerJson) {
        $fileEnvName = ""
        if ($null -ne $providerJson.PSObject.Properties["envKey"] -and $null -ne $providerJson.envKey) {
            $fileEnvName = ([string]$providerJson.envKey).Trim()
        }
        if (-not [string]::IsNullOrEmpty($fileEnvName)) {
            $apiKey = Get-EnvVar $fileEnvName
        }
        if ([string]::IsNullOrEmpty($apiKey) -and $null -ne $providerJson.PSObject.Properties["apiKey"] -and $null -ne $providerJson.apiKey) {
            $apiKey = ([string]$providerJson.apiKey).Trim()
        }
    }

    if ([string]::IsNullOrEmpty($apiKey)) {
        throw "Router API key not found. Sign in with a router provider in Codex Desktop or set NINEROUTER_KEY."
    }
    if (Test-HasControlChars $apiKey) {
        throw "Router API key contains control characters."
    }

    return @{
        BaseUrl = $v1Base
        ApiKey  = $apiKey
    }
}

function Format-CurlValue {
    param([string]$Value)
    if (Test-HasControlChars $Value) {
        throw "Configuration value contains control characters."
    }
    return $Value.Replace("\", "\\").Replace('"', '\"')
}

function Find-CurlExe {
    if (-not [string]::IsNullOrEmpty($env:SystemRoot)) {
        $sysCurl = Join-Path (Join-Path $env:SystemRoot "System32") "curl.exe"
        if (Test-Path -LiteralPath $sysCurl -PathType Leaf) {
            return $sysCurl
        }
    }
    $cmd = Get-Command "curl.exe" -ErrorAction SilentlyContinue
    if ($null -ne $cmd -and -not [string]::IsNullOrEmpty($cmd.Source)) {
        return $cmd.Source
    }
    return $null
}

function Invoke-RouterJson {
    param(
        [string]$Method,
        [string]$Url,
        [string]$ApiKey,
        $Body = $null
    )

    $bodyBytes = $null
    if ($null -ne $Body) {
        $jsonBody = $Body | ConvertTo-Json -Depth 16 -Compress
        $bodyBytes = $utf8NoBom.GetBytes($jsonBody)
    }

    $curlExe = Find-CurlExe
    if (-not [string]::IsNullOrEmpty($curlExe)) {
        $proto = if ($Url.ToLowerInvariant().StartsWith("https://")) { "=https" } else { "=http" }
        $lines = New-Object System.Collections.Generic.List[string]
        $lines.Add(('request = "{0}"' -f (Format-CurlValue $Method)))
        $lines.Add(('url = "{0}"' -f (Format-CurlValue $Url)))
        $lines.Add(('header = "Authorization: Bearer {0}"' -f (Format-CurlValue $ApiKey)))
        $lines.Add('header = "Accept: application/json"')
        $lines.Add('write-out = "\n%{http_code}"')

        $tmpPath = $null
        try {
            if ($null -ne $bodyBytes) {
                $tmpPath = Join-Path ([System.IO.Path]::GetTempPath()) ("codex-web-tools-" + [System.Guid]::NewGuid().ToString("N") + ".json")
                [System.IO.File]::WriteAllBytes($tmpPath, $bodyBytes)
                $lines.Add('header = "Content-Type: application/json"')
                $lines.Add(('data-binary = "@{0}"' -f (Format-CurlValue $tmpPath)))
            }

            $configText = ([string]::Join([char]10, $lines)) + ([char]10)
            $configBytes = $utf8NoBom.GetBytes($configText)

            $psi = New-Object System.Diagnostics.ProcessStartInfo
            $psi.FileName = $curlExe
            $psi.Arguments = "-q -sS -m 25 --proto $proto -K -"
            $psi.UseShellExecute = $false
            $psi.RedirectStandardInput = $true
            $psi.RedirectStandardOutput = $true
            $psi.RedirectStandardError = $true
            $psi.StandardOutputEncoding = $utf8NoBom
            $psi.StandardErrorEncoding = $utf8NoBom
            $psi.CreateNoWindow = $true

            $proc = New-Object System.Diagnostics.Process
            $proc.StartInfo = $psi
            [void]$proc.Start()
            $proc.StandardInput.BaseStream.Write($configBytes, 0, $configBytes.Length)
            $proc.StandardInput.BaseStream.Flush()
            $proc.StandardInput.Close()

            $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
            $stderrTask = $proc.StandardError.ReadToEndAsync()
            $proc.WaitForExit()
            $stdoutText = $stdoutTask.GetAwaiter().GetResult()
            $stderrText = (Redact-Text $stderrTask.GetAwaiter().GetResult() $ApiKey).Trim()

            if ($proc.ExitCode -ne 0) {
                $msg = if ([string]::IsNullOrEmpty($stderrText)) { "curl exited with status $($proc.ExitCode)" } else { $stderrText }
                throw "Request failed: $msg"
            }

            $lf = [char]10
            $lastLf = $stdoutText.LastIndexOf($lf)
            if ($lastLf -ge 0) {
                $bodyText = $stdoutText.Substring(0, $lastLf)
                $statusStr = $stdoutText.Substring($lastLf + 1).Trim()
            } else {
                $bodyText = ""
                $statusStr = $stdoutText.Trim()
            }

            [int]$statusCode = 0
            if (-not [int]::TryParse($statusStr, [ref]$statusCode)) {
                throw "Router returned an unreadable HTTP status."
            }

            $bodyTrimmed = if ($null -eq $bodyText) { "" } else { $bodyText.Trim() }
            $parsed = $null
            if (-not [string]::IsNullOrEmpty($bodyTrimmed)) {
                try {
                    $parsed = $bodyTrimmed | ConvertFrom-Json
                } catch {
                    $parsed = $null
                }
            }
            return @{
                Status  = $statusCode
                Parsed  = $parsed
                RawBody = (Redact-Text $bodyTrimmed $ApiKey)
            }
        } finally {
            if (-not [string]::IsNullOrEmpty($tmpPath)) {
                try { Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue } catch {}
            }
        }
    }

    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.Method = $Method
    $req.AllowAutoRedirect = $false
    $req.Timeout = 25000
    $req.ReadWriteTimeout = 25000
    $req.Accept = "application/json"
    $req.Headers.Add("Authorization", "Bearer $ApiKey")
    if ($null -ne $bodyBytes) {
        $req.ContentType = "application/json"
        $req.ContentLength = $bodyBytes.Length
        $reqStream = $req.GetRequestStream()
        try {
            $reqStream.Write($bodyBytes, 0, $bodyBytes.Length)
        } finally {
            $reqStream.Dispose()
        }
    }

    [int]$statusCode = 0
    $bodyText = ""
    try {
        $resp = [System.Net.HttpWebResponse]$req.GetResponse()
        try {
            $statusCode = [int]$resp.StatusCode
            $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), $utf8NoBom)
            try { $bodyText = $reader.ReadToEnd() } finally { $reader.Dispose() }
        } finally {
            $resp.Dispose()
        }
    } catch [System.Net.WebException] {
        $errResp = $_.Exception.Response
        if ($null -eq $errResp) {
            throw (Redact-Text $_.Exception.Message $ApiKey)
        }
        $httpErr = [System.Net.HttpWebResponse]$errResp
        try {
            $statusCode = [int]$httpErr.StatusCode
            $reader = New-Object System.IO.StreamReader($httpErr.GetResponseStream(), $utf8NoBom)
            try { $bodyText = $reader.ReadToEnd() } finally { $reader.Dispose() }
        } finally {
            $httpErr.Dispose()
        }
    }

    $bodyTrimmed = if ($null -eq $bodyText) { "" } else { $bodyText.Trim() }
    $parsed = $null
    if (-not [string]::IsNullOrEmpty($bodyTrimmed)) {
        try {
            $parsed = $bodyTrimmed | ConvertFrom-Json
        } catch {
            $parsed = $null
        }
    }
    return @{
        Status  = $statusCode
        Parsed  = $parsed
        RawBody = (Redact-Text $bodyTrimmed $ApiKey)
    }
}

function Format-RouterErrorMessage {
    param(
        [int]$Status,
        $Parsed,
        [string]$RawBody,
        [string]$ApiKey
    )
    $message = ""
    if ($null -ne $Parsed) {
        $errProp = $Parsed.PSObject.Properties["error"]
        if ($null -ne $errProp -and $null -ne $errProp.Value) {
            if ($errProp.Value -is [string] -and -not [string]::IsNullOrWhiteSpace($errProp.Value)) {
                $message = "HTTP $($Status): $($errProp.Value.Trim())"
            } elseif ($null -ne $errProp.Value.PSObject.Properties["message"] -and -not [string]::IsNullOrWhiteSpace([string]$errProp.Value.message)) {
                $message = "HTTP $($Status): $([string]$errProp.Value.message)"
            }
        }
        if ([string]::IsNullOrEmpty($message) -and $null -ne $Parsed.PSObject.Properties["message"] -and -not [string]::IsNullOrWhiteSpace([string]$Parsed.message)) {
            $message = "HTTP $($Status): $($Parsed.message.Trim())"
        }
    }
    if ([string]::IsNullOrEmpty($message)) {
        $snippet = if ([string]::IsNullOrEmpty($RawBody)) {
            "Empty error response"
        } elseif ($RawBody.Length -gt 300) {
            $RawBody.Substring(0, 300)
        } else {
            $RawBody
        }
        $message = "HTTP $($Status): $snippet"
    }
    return Redact-Text $message $ApiKey
}

function Get-WebModels {
    param(
        [string]$V1Base,
        [string]$ApiKey
    )
    $resp = Invoke-RouterJson -Method "GET" -Url "$V1Base/models/web" -ApiKey $ApiKey
    if ($resp.Status -lt 200 -or $resp.Status -ge 300) {
        throw (Format-RouterErrorMessage -Status $resp.Status -Parsed $resp.Parsed -RawBody $resp.RawBody -ApiKey $ApiKey)
    }

    $entries = @()
    if ($resp.Parsed -is [System.Array]) {
        $entries = $resp.Parsed
    } elseif ($null -ne $resp.Parsed) {
        if ($null -ne $resp.Parsed.PSObject.Properties["data"] -and $null -ne $resp.Parsed.data) {
            $entries = @($resp.Parsed.data)
        } elseif ($null -ne $resp.Parsed.PSObject.Properties["models"] -and $null -ne $resp.Parsed.models) {
            $entries = @($resp.Parsed.models)
        }
    }

    $webSearch = New-Object System.Collections.Generic.List[object]
    $webFetch = New-Object System.Collections.Generic.List[object]
    foreach ($item in $entries) {
        if ($null -eq $item) { continue }
        $modelId = if ($null -ne $item.PSObject.Properties["id"] -and $null -ne $item.id) { ([string]$item.id).Trim() } else { "" }
        if ([string]::IsNullOrEmpty($modelId)) { continue }

        $rawKind = ""
        if ($null -ne $item.PSObject.Properties["kind"] -and $null -ne $item.kind) {
            $rawKind = ([string]$item.kind).Trim()
        } elseif ($null -ne $item.PSObject.Properties["type"] -and $null -ne $item.type) {
            $rawKind = ([string]$item.type).Trim()
        }

        $ownedBy = $null
        if ($null -ne $item.PSObject.Properties["owned_by"] -and $null -ne $item.owned_by) {
            $ownedBy = [string]$item.owned_by
        } elseif ($null -ne $item.PSObject.Properties["ownedBy"] -and $null -ne $item.ownedBy) {
            $ownedBy = [string]$item.ownedBy
        }

        $kindLower = $rawKind.ToLowerInvariant()
        if ($kindLower -in @("websearch", "web_search", "search")) {
            $webSearch.Add([ordered]@{ id = $modelId; kind = "webSearch"; owned_by = $ownedBy })
        } elseif ($kindLower -in @("webfetch", "web_fetch", "fetch")) {
            $webFetch.Add([ordered]@{ id = $modelId; kind = "webFetch"; owned_by = $ownedBy })
        }
    }

    return @{
        WebSearch = $webSearch
        WebFetch  = $webFetch
    }
}

function Pick-DefaultWebModel {
    param(
        $Models,
        [string]$PreferredId = ""
    )
    if ($null -eq $Models -or $Models.Count -eq 0) {
        return $null
    }
    $prefLower = if ($null -eq $PreferredId) { "" } else { $PreferredId.Trim().ToLowerInvariant() }
    if (-not [string]::IsNullOrEmpty($prefLower)) {
        foreach ($entry in $Models) {
            if (([string]$entry.id).ToLowerInvariant() -eq $prefLower) {
                return [string]$entry.id
            }
        }
    }
    foreach ($entry in $Models) {
        $owned = if ($null -eq $entry.owned_by) { "" } else { ([string]$entry.owned_by).ToLowerInvariant() }
        $mid = [string]$entry.id
        if (-not $mid.Contains("/") -and ($owned -eq "combo" -or $mid.ToLowerInvariant().Contains("combo"))) {
            return $mid
        }
    }
    foreach ($entry in $Models) {
        $mid = [string]$entry.id
        if (-not $mid.Contains("/")) {
            return $mid
        }
    }
    foreach ($entry in $Models) {
        $owned = if ($null -eq $entry.owned_by) { "" } else { ([string]$entry.owned_by).ToLowerInvariant() }
        $mid = [string]$entry.id
        if ($owned -eq "combo" -or $mid.ToLowerInvariant().Contains("combo")) {
            return $mid
        }
    }
    return [string]$Models[0].id
}

function Parse-DomainFilter {
    param([string]$Raw)
    $text = if ($null -eq $Raw) { "" } else { $Raw.Trim() }
    if ([string]::IsNullOrEmpty($text)) {
        return @()
    }
    if ($text.StartsWith("[") -or $text.StartsWith("{")) {
        try {
            return ($text | ConvertFrom-Json)
        } catch {
            throw "Invalid --domain-filter JSON: $($_.Exception.Message)"
        }
    }
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($part in ($text -split ",")) {
        $trimmed = $part.Trim()
        if (-not [string]::IsNullOrEmpty($trimmed)) {
            $parts.Add($trimmed)
        }
    }
    return ,$parts.ToArray()
}

function Parse-Flags {
    param([string[]]$Tail)
    $flags = @{}
    $i = 0
    while ($i -lt $Tail.Count) {
        $token = [string]$Tail[$i]
        if (-not $token.StartsWith("--")) {
            throw "Unexpected argument: $token"
        }
        $eq = $token.IndexOf("=")
        if ($eq -gt 2) {
            $name = $token.Substring(2, $eq - 2)
            $value = $token.Substring($eq + 1)
            $flags[$name] = $value
            $i += 1
        } else {
            $name = $token.Substring(2)
            if (($i + 1) -ge $Tail.Count) {
                throw "Missing value for flag --$name"
            }
            $flags[$name] = [string]$Tail[$i + 1]
            $i += 2
        }
    }
    return $flags
}

try {
    if ($args.Count -lt 1) {
        throw "Subcommand is required (models | search | fetch)."
    }
    $subcmd = [string]$args[0]
    if ($subcmd -notin @("models", "search", "fetch")) {
        throw "Unknown subcommand '$subcmd' (expected models | search | fetch)."
    }
    $tail = if ($args.Count -gt 1) { [string[]]$args[1..($args.Count - 1)] } else { [string[]]@() }
    $flags = Parse-Flags $tail

    $requestedKind = if ($subcmd -eq "models" -and $flags.ContainsKey("kind")) { [string]$flags["kind"] } else { "" }
    if ($subcmd -eq "models" -and $requestedKind -and $requestedKind -notin @("webSearch", "webFetch")) {
        throw "Invalid --kind value: $requestedKind (expected webSearch or webFetch)."
    }
    Assert-WebToolsPolicy -Subcommand $subcmd -Kind $requestedKind

    $creds = Resolve-RouterCredentials
    $v1Base = $creds.BaseUrl
    $apiKey = $creds.ApiKey

    if ($subcmd -eq "models") {
        $kind = if ($flags.ContainsKey("kind")) { [string]$flags["kind"] } else { "" }
        if ($kind -and $kind -notin @("webSearch", "webFetch")) {
            throw "Invalid --kind value: $kind (expected webSearch or webFetch)."
        }
        $discovered = Get-WebModels -V1Base $v1Base -ApiKey $apiKey
        if ($kind -eq "webSearch") {
            Emit-Json ([ordered]@{ ok = $true; webSearch = @($discovered.WebSearch.ToArray()); webFetch = @() }) 0
        }
        if ($kind -eq "webFetch") {
            Emit-Json ([ordered]@{ ok = $true; webSearch = @(); webFetch = @($discovered.WebFetch.ToArray()) }) 0
        }
        Emit-Json ([ordered]@{ ok = $true; webSearch = @($discovered.WebSearch.ToArray()); webFetch = @($discovered.WebFetch.ToArray()) }) 0
    } elseif ($subcmd -eq "search") {
        $query = if ($flags.ContainsKey("query")) { ([string]$flags["query"]).Trim() } else { "" }
        if ([string]::IsNullOrEmpty($query)) {
            Emit-Json ([ordered]@{ ok = $false; error = "Query must not be empty." }) 2
        }

        $model = if ($flags.ContainsKey("model")) { ([string]$flags["model"]).Trim() } else { "" }
        if ([string]::IsNullOrEmpty($model)) {
            $discovered = Get-WebModels -V1Base $v1Base -ApiKey $apiKey
            $picked = Pick-DefaultWebModel -Models $discovered.WebSearch -PreferredId "search-combo"
            if ([string]::IsNullOrEmpty($picked)) {
                Emit-Json ([ordered]@{ ok = $false; error = "No web search provider is enabled on the router. Enable a search provider (e.g. Tavily, Brave, Exa, or search-combo) in router settings." }) 2
            }
            $model = $picked
        }

        $payload = [ordered]@{
            query = $query
            model = $model
        }
        if ($flags.ContainsKey("max-results") -and -not [string]::IsNullOrWhiteSpace($flags["max-results"])) {
            $payload["max_results"] = [int]$flags["max-results"]
        }
        if ($flags.ContainsKey("search-type") -and -not [string]::IsNullOrWhiteSpace($flags["search-type"])) {
            $st = [string]$flags["search-type"]
            if ($st -notin @("web", "news", "x")) { throw "Invalid --search-type value: $st" }
            $payload["search_type"] = $st
        }
        if ($flags.ContainsKey("country") -and -not [string]::IsNullOrWhiteSpace($flags["country"])) {
            $payload["country"] = [string]$flags["country"]
        }
        if ($flags.ContainsKey("language") -and -not [string]::IsNullOrWhiteSpace($flags["language"])) {
            $payload["language"] = [string]$flags["language"]
        }
        if ($flags.ContainsKey("time-range") -and -not [string]::IsNullOrWhiteSpace($flags["time-range"])) {
            $payload["time_range"] = [string]$flags["time-range"]
        }
        if ($flags.ContainsKey("domain-filter") -and -not [string]::IsNullOrWhiteSpace($flags["domain-filter"])) {
            $payload["domain_filter"] = (Parse-DomainFilter $flags["domain-filter"])
        }
        if ($flags.ContainsKey("provider-options") -and -not [string]::IsNullOrWhiteSpace($flags["provider-options"])) {
            $payload["provider_options"] = ($flags["provider-options"] | ConvertFrom-Json)
        }

        $resp = Invoke-RouterJson -Method "POST" -Url "$v1Base/search" -ApiKey $apiKey -Body $payload
        if ($resp.Status -lt 200 -or $resp.Status -ge 300) {
            $errMsg = Format-RouterErrorMessage -Status $resp.Status -Parsed $resp.Parsed -RawBody $resp.RawBody -ApiKey $apiKey
            Emit-Json ([ordered]@{ ok = $false; status = $resp.Status; error = $errMsg }) 1
        }
        if ($null -ne $resp.Parsed -and $resp.RawBody.TrimStart().StartsWith("{")) {
            [Console]::Out.WriteLine($resp.RawBody)
            [Console]::Out.Flush()
            exit 0
        }
        $dataVal = if ($null -ne $resp.Parsed) { $resp.Parsed } else { $resp.RawBody }
        Emit-Json ([ordered]@{ ok = $true; model = $model; data = $dataVal }) 0
    } elseif ($subcmd -eq "fetch") {
        $rawUrl = if ($flags.ContainsKey("url")) { [string]$flags["url"] } else { "" }
        $targetUrl = Resolve-ValidatedTargetUrl $rawUrl

        $model = if ($flags.ContainsKey("model")) { ([string]$flags["model"]).Trim() } else { "" }
        if ([string]::IsNullOrEmpty($model)) {
            $discovered = Get-WebModels -V1Base $v1Base -ApiKey $apiKey
            $picked = Pick-DefaultWebModel -Models $discovered.WebFetch -PreferredId "fetch-combo"
            if ([string]::IsNullOrEmpty($picked)) {
                Emit-Json ([ordered]@{ ok = $false; error = "No web fetch provider is enabled on the router. Enable a fetch provider (e.g. Jina Reader, Firecrawl, or fetch-combo) in router settings." }) 2
            }
            $model = $picked
        }

        $payload = [ordered]@{
            url   = $targetUrl
            model = $model
        }
        if ($flags.ContainsKey("format") -and -not [string]::IsNullOrWhiteSpace($flags["format"])) {
            $fmt = [string]$flags["format"]
            if ($fmt -notin @("markdown", "text", "html")) { throw "Invalid --format value: $fmt" }
            $payload["format"] = $fmt
        }
        if ($flags.ContainsKey("max-characters") -and -not [string]::IsNullOrWhiteSpace($flags["max-characters"])) {
            $payload["max_characters"] = [int]$flags["max-characters"]
        }

        $resp = Invoke-RouterJson -Method "POST" -Url "$v1Base/web/fetch" -ApiKey $apiKey -Body $payload
        if ($resp.Status -lt 200 -or $resp.Status -ge 300) {
            $errMsg = Format-RouterErrorMessage -Status $resp.Status -Parsed $resp.Parsed -RawBody $resp.RawBody -ApiKey $apiKey
            Emit-Json ([ordered]@{ ok = $false; status = $resp.Status; error = $errMsg }) 1
        }
        if ($null -ne $resp.Parsed -and $resp.RawBody.TrimStart().StartsWith("{")) {
            [Console]::Out.WriteLine($resp.RawBody)
            [Console]::Out.Flush()
            exit 0
        }
        $dataVal = if ($null -ne $resp.Parsed) { $resp.Parsed } else { $resp.RawBody }
        Emit-Json ([ordered]@{ ok = $true; model = $model; data = $dataVal }) 0
    } else {
        throw "Unknown subcommand '$subcmd' (expected models | search | fetch)."
    }
} catch {
    Emit-Json ([ordered]@{ ok = $false; error = $_.Exception.Message }) 1
}
`;
}

function isWindowsHostPath(helperPath: string): boolean {
  return /^[A-Za-z]:/.test(helperPath) || helperPath.includes("\\");
}

function escapeDoubleQuotedArg(value: string): string {
  return value.replace(/"/g, '\\"');
}

/**
 * Generates the `SKILL.md` for `codex-web-search`.
 */
export function buildWebSearchSkillMd(helperPath: string, ps1HelperPath?: string): string {
  const escapedPy = escapeDoubleQuotedArg(helperPath);
  const windows = isWindowsHostPath(helperPath);
  const ps1Path = ps1HelperPath || helperPath.replace(/\.py$/i, ".ps1");
  const escapedPs1 = escapeDoubleQuotedArg(ps1Path);
  const searchCmd = windows
    ? `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${escapedPs1}" search --query "your search query"`
    : `"\${CODEX_PYTHON_BIN:-python3}" -B "${escapedPy}" search --query "your search query"`;
  const modelsCmd = windows
    ? `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${escapedPs1}" models --kind webSearch`
    : `"\${CODEX_PYTHON_BIN:-python3}" -B "${escapedPy}" models --kind webSearch`;

  return [
    "---",
    `name: ${WEB_SEARCH_SKILL_NAME}`,
    'description: "Search the web, news, and public posts through the connected router (/v1/search)."',
    "---",
    "",
    "# Web Search",
    "",
    "Use this skill to look up live information, documentation, news, or public posts through the connected router.",
    "Router credentials are loaded automatically from the logged-in Codex Desktop provider—no manual setup or API key flags are required.",
    "",
    "## Commands",
    "",
    windows ? "Run via Windows PowerShell:" : "Run with Python (`$CODEX_PYTHON_BIN` or `python3 -B`):",
    "",
    "```bash",
    searchCmd,
    "```",
    "",
    "List available router search providers:",
    "",
    "```bash",
    modelsCmd,
    "```",
    ...(windows
      ? [
          "",
          `(Python fallback if installed: \`& $(if ($env:CODEX_PYTHON_BIN) { $env:CODEX_PYTHON_BIN } else { "python3" }) -B "${escapedPy}" search --query "..."\` or \`python -B "${escapedPy}" search --query "..."\`)`,
        ]
      : []),
    "",
    "## Optional Flags",
    "",
    "- `--model <id>`: Explicit router search model or combo (auto-selects a combo or first enabled provider when omitted).",
    "- `--max-results <n>`: Limit the number of returned results.",
    "- `--search-type <web|news|x>`: Target general web, news, or X/public posts.",
    "- `--country <code>`, `--language <code>`, `--time-range <range>`: Optional locale and recency filters.",
    "- `--domain-filter <csv-or-json>`: Restrict or filter domains.",
    "- `--provider-options <json>`: Pass provider-specific options as a JSON object.",
    "",
  ].join("\n");
}

/**
 * Generates the `SKILL.md` for `codex-web-fetch`.
 */
export function buildWebFetchSkillMd(helperPath: string, ps1HelperPath?: string): string {
  const escapedPy = escapeDoubleQuotedArg(helperPath);
  const windows = isWindowsHostPath(helperPath);
  const ps1Path = ps1HelperPath || helperPath.replace(/\.py$/i, ".ps1");
  const escapedPs1 = escapeDoubleQuotedArg(ps1Path);
  const fetchCmd = windows
    ? `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${escapedPs1}" fetch --url "https://example.com"`
    : `"\${CODEX_PYTHON_BIN:-python3}" -B "${escapedPy}" fetch --url "https://example.com"`;
  const modelsCmd = windows
    ? `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${escapedPs1}" models --kind webFetch`
    : `"\${CODEX_PYTHON_BIN:-python3}" -B "${escapedPy}" models --kind webFetch`;

  return [
    "---",
    `name: ${WEB_FETCH_SKILL_NAME}`,
    'description: "Fetch and extract web page content as markdown, text, or HTML through the connected router (/v1/web/fetch)."',
    "---",
    "",
    "# Web Fetch",
    "",
    "Use this skill to read and extract clean page content from an `http://` or `https://` URL through the connected router.",
    "Router credentials are loaded automatically from the logged-in Codex Desktop provider—no manual setup or API key flags are required.",
    "",
    "## Commands",
    "",
    windows ? "Run via Windows PowerShell:" : "Run with Python (`$CODEX_PYTHON_BIN` or `python3 -B`):",
    "",
    "```bash",
    fetchCmd,
    "```",
    "",
    "List available router fetch providers:",
    "",
    "```bash",
    modelsCmd,
    "```",
    ...(windows
      ? [
          "",
          `(Python fallback if installed: \`& $(if ($env:CODEX_PYTHON_BIN) { $env:CODEX_PYTHON_BIN } else { "python3" }) -B "${escapedPy}" fetch --url "https://example.com"\` or \`python -B "${escapedPy}" fetch --url "https://example.com"\`)`,
        ]
      : []),
    "",
    "## Optional Flags",
    "",
    "- `--model <id>`: Explicit router fetch model or combo (auto-selects a combo or first enabled provider when omitted).",
    "- `--format <markdown|text|html>`: Output format for extracted page content.",
    "- `--max-characters <n>`: Truncate extracted content to a character budget.",
    "",
  ].join("\n");
}
