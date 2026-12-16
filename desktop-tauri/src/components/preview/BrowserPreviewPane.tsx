import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent, ReactElement } from "react";

import { base64ToBytes, readFile } from "../../lib/api/files";
import { baseName } from "../../lib/format/paths";
import { formatByteSize } from "../../lib/preview/fileTypes";
import { Icon } from "../icons";
import "./preview.css";

export type BrowserPreviewPaneProps = {
  initialUrl?: string;
  htmlPath?: string | null;
  cwd?: string;
  onTitleChange?(title: string): void;
  onOpenExternal?(target: string): void;
};

type HistoryEntry =
  | { kind: "url"; url: string; display: string }
  | { kind: "html"; htmlPath: string; display: string };

type UrlValidationResult =
  | { ok: true; url: string }
  | { ok: false; error: string | null };

const MAX_HTML_PREVIEW_BYTES = 2 * 1024 * 1024;
const SAFE_URL_ERROR = "Only external http:// and https:// URLs can be previewed.";
const QUICK_URLS = [
  "http://localhost:3000",
  "http://localhost:5173",
  "http://localhost:8080",
] as const;

const DISALLOWED_SCHEME_RE =
  /^(javascript|data|vbscript|file|blob|about|mailto|tel|ftp|chrome|edge|tauri|asset|ipc):/i;
const LOCAL_BARE_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?([/?#].*)?$/i;
const GENERIC_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(?:[/?#]|$))/;

function toDisplayPath(path: string, cwd?: string): string {
  const cleanPath = path.replace(/\\/g, "/");
  const cleanCwd = typeof cwd === "string" ? cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "") : "";
  if (!cleanCwd) return cleanPath;
  const prefix = `${cleanCwd}/`;
  if (cleanPath.toLowerCase().startsWith(prefix.toLowerCase())) {
    return cleanPath.slice(prefix.length) || cleanPath;
  }
  return cleanPath;
}

function validatePreviewUrl(raw: string): UrlValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: null };
  }
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    return { ok: false, error: SAFE_URL_ERROR };
  }
  if (DISALLOWED_SCHEME_RE.test(trimmed)) {
    return { ok: false, error: SAFE_URL_ERROR };
  }

  let candidate: string;
  if (/^https?:\/\//i.test(trimmed)) {
    candidate = trimmed;
  } else if (/^https?:/i.test(trimmed)) {
    // Reject scheme-relative / malformed `http:example.com` without `//`.
    return { ok: false, error: SAFE_URL_ERROR };
  } else if (LOCAL_BARE_HOST_RE.test(trimmed)) {
    candidate = `http://${trimmed}`;
  } else if (GENERIC_SCHEME_RE.test(trimmed)) {
    return { ok: false, error: SAFE_URL_ERROR };
  } else if (/^\/\//.test(trimmed)) {
    return { ok: false, error: SAFE_URL_ERROR };
  } else {
    candidate = `https://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: SAFE_URL_ERROR };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: "Preview URLs with embedded credentials (user:pass@host) are blocked for security.",
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: SAFE_URL_ERROR };
  }
  if (!parsed.hostname) {
    return { ok: false, error: SAFE_URL_ERROR };
  }

  if (typeof window !== "undefined") {
    const currentOrigin = window.location?.origin;
    if (currentOrigin && currentOrigin !== "null" && parsed.origin === currentOrigin) {
      return { ok: false, error: SAFE_URL_ERROR };
    }
  }

  return { ok: true, url: parsed.toString() };
}

function extractHtmlTitle(html: string, fallback: string): string {
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const title = doc.title?.trim();
    if (title) return title;
  } catch {
    // Fall back to regex below.
  }
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const rawTitle = match?.[1]?.trim();
  return rawTitle && rawTitle.length > 0 ? rawTitle : fallback;
}

type NavState = {
  entries: HistoryEntry[];
  index: number;
};

export function BrowserPreviewPane({
  initialUrl,
  htmlPath,
  cwd,
  onTitleChange,
  onOpenExternal,
}: BrowserPreviewPaneProps): ReactElement {
  const [navState, setNavState] = useState<NavState>({ entries: [], index: -1 });
  const [inputValue, setInputValue] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [htmlText, setHtmlText] = useState("");
  const [htmlLoading, setHtmlLoading] = useState(false);
  const [htmlError, setHtmlError] = useState<string | null>(null);

  const htmlSeqRef = useRef(0);
  const onTitleChangeRef = useRef(onTitleChange);
  useEffect(() => {
    onTitleChangeRef.current = onTitleChange;
  }, [onTitleChange]);

  const activeEntry =
    navState.index >= 0 ? (navState.entries[navState.index] ?? null) : null;

  const pushEntry = useCallback((entry: HistoryEntry) => {
    setNavState((prev) => {
      const head = prev.index >= 0 ? prev.entries.slice(0, prev.index + 1) : [];
      const last = head[head.length - 1];
      if (
        last &&
        last.kind === entry.kind &&
        ((last.kind === "url" && entry.kind === "url" && last.url === entry.url) ||
          (last.kind === "html" && entry.kind === "html" && last.htmlPath === entry.htmlPath))
      ) {
        return prev;
      }
      const next = [...head, entry];
      return { entries: next, index: next.length - 1 };
    });
    setInputValue(entry.display);
    setErrorText(null);
  }, []);

  const navigateUrl = useCallback(
    (rawUrl: string) => {
      setInputValue(rawUrl);
      const checked = validatePreviewUrl(rawUrl);
      if (!checked.ok) {
        setErrorText(checked.error);
        return;
      }
      let title = checked.url;
      try {
        title = new URL(checked.url).host || checked.url;
      } catch {
        title = checked.url;
      }
      pushEntry({ kind: "url", url: checked.url, display: checked.url });
      onTitleChangeRef.current?.(title);
    },
    [pushEntry],
  );

  // Sync incoming `htmlPath` prop.
  useEffect(() => {
    const trimmed = typeof htmlPath === "string" ? htmlPath.trim() : "";
    if (!trimmed) return;
    const display = toDisplayPath(trimmed, cwd);
    pushEntry({ kind: "html", htmlPath: trimmed, display });
  }, [htmlPath, cwd, pushEntry]);

  // Sync incoming `initialUrl` prop when no `htmlPath` overrides it.
  useEffect(() => {
    if (typeof htmlPath === "string" && htmlPath.trim().length > 0) return;
    const trimmed = typeof initialUrl === "string" ? initialUrl.trim() : "";
    if (!trimmed) return;
    navigateUrl(trimmed);
  }, [initialUrl, htmlPath, navigateUrl]);

  // Load local HTML text whenever the active history entry is an HTML file.
  useEffect(() => {
    if (!activeEntry || activeEntry.kind !== "html") {
      setHtmlLoading(false);
      setHtmlError(null);
      return;
    }

    const seq = ++htmlSeqRef.current;
    let cancelled = false;
    const targetPath = activeEntry.htmlPath;
    setHtmlLoading(true);
    setHtmlError(null);

    readFile({ path: targetPath })
      .then((res) => {
        if (cancelled || seq !== htmlSeqRef.current) return;
        const cleanedBase64 = res.dataBase64.replace(/\s+/g, "");
        const padding = cleanedBase64.endsWith("==") ? 2 : cleanedBase64.endsWith("=") ? 1 : 0;
        const estimatedBytes = Math.max(0, Math.floor((cleanedBase64.length * 3) / 4) - padding);
        const displayFileName = baseName(targetPath) || "HTML file";
        if (estimatedBytes > MAX_HTML_PREVIEW_BYTES) {
          setHtmlText("");
          setHtmlError(
            `${displayFileName} (${formatByteSize(estimatedBytes)}) exceeds the 2 MB inline HTML preview limit.`,
          );
          setHtmlLoading(false);
          return;
        }
        const bytes = base64ToBytes(res.dataBase64);
        if (bytes.byteLength > MAX_HTML_PREVIEW_BYTES) {
          setHtmlText("");
          setHtmlError(
            `${displayFileName} (${formatByteSize(bytes.byteLength)}) exceeds the 2 MB inline HTML preview limit.`,
          );
          setHtmlLoading(false);
          return;
        }
        const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        setHtmlText(decoded);
        setHtmlLoading(false);
        const fallbackTitle = baseName(targetPath) || "HTML Preview";
        onTitleChangeRef.current?.(extractHtmlTitle(decoded, fallbackTitle));
      })
      .catch((err: unknown) => {
        if (cancelled || seq !== htmlSeqRef.current) return;
        setHtmlError(err instanceof Error ? err.message : String(err));
        setHtmlLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeEntry, reloadNonce]);

  // Sync URL input and title when stepping through Back/Forward history.
  useEffect(() => {
    if (!activeEntry) return;
    setInputValue(activeEntry.display);
    setErrorText(null);
    if (activeEntry.kind === "url") {
      try {
        onTitleChangeRef.current?.(new URL(activeEntry.url).host || activeEntry.url);
      } catch {
        onTitleChangeRef.current?.(activeEntry.url);
      }
    }
  }, [activeEntry]);

  const canGoBack = navState.index > 0;
  const canGoForward =
    navState.index >= 0 && navState.index < navState.entries.length - 1;

  const handleBack = () => {
    setNavState((prev) =>
      prev.index > 0 ? { ...prev, index: prev.index - 1 } : prev,
    );
  };

  const handleForward = () => {
    setNavState((prev) =>
      prev.index >= 0 && prev.index < prev.entries.length - 1
        ? { ...prev, index: prev.index + 1 }
        : prev,
    );
  };

  const handleReload = () => {
    if (!activeEntry) return;
    setReloadNonce((n) => n + 1);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    navigateUrl(inputValue);
  };

  const externalTarget =
    activeEntry?.kind === "html"
      ? activeEntry.htmlPath
      : activeEntry?.kind === "url"
        ? activeEntry.url
        : "";

  return (
    <section className="browser-preview" aria-label="Browser preview">
      <div className="browser-preview__bar">
        <div className="browser-preview__nav">
          <button
            type="button"
            className="browser-preview__btn"
            aria-label="Browser back"
            title="Browser back"
            disabled={!canGoBack}
            onClick={handleBack}
          >
            <Icon name="chevron-left" size={14} />
          </button>
          <button
            type="button"
            className="browser-preview__btn"
            aria-label="Browser forward"
            title="Browser forward"
            disabled={!canGoForward}
            onClick={handleForward}
          >
            <Icon name="chevron-right" size={14} />
          </button>
          <button
            type="button"
            className="browser-preview__btn"
            aria-label="Reload page"
            title="Reload page"
            disabled={!activeEntry}
            onClick={handleReload}
          >
            <Icon name="refresh" size={14} />
          </button>
        </div>

        <form className="browser-preview__form" onSubmit={handleSubmit}>
          <input
            type="text"
            className="browser-preview__url"
            aria-label="Page URL"
            placeholder="Enter http:// or https:// URL"
            value={inputValue}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            onChange={(event) => {
              setInputValue(event.target.value);
              if (errorText) setErrorText(null);
            }}
          />
          <button type="submit" className="browser-preview__go" aria-label="Navigate">
            Go
          </button>
        </form>

        {onOpenExternal ? (
          <button
            type="button"
            className="browser-preview__btn"
            aria-label="Open externally"
            title="Open externally"
            disabled={!externalTarget}
            onClick={() => {
              if (externalTarget) onOpenExternal(externalTarget);
            }}
          >
            <Icon name="external" size={14} />
          </button>
        ) : null}
      </div>

      {errorText ? (
        <p className="browser-preview__error" role="alert">
          {errorText}
        </p>
      ) : null}

      <div className="browser-preview__viewport">
        {!activeEntry ? (
          <div className="browser-preview__empty">
            <span className="browser-preview__empty-icon">
              <Icon name="globe" size={20} />
            </span>
            <h3 className="browser-preview__empty-title">Browser preview</h3>
            <p className="browser-preview__empty-hint">
              Enter a local dev server or external web URL above to preview it side by side.
            </p>
            <div className="browser-preview__suggestions">
              {QUICK_URLS.map((url) => (
                <button
                  key={url}
                  type="button"
                  className="browser-preview__pill"
                  onClick={() => navigateUrl(url)}
                >
                  {url}
                </button>
              ))}
            </div>
          </div>
        ) : activeEntry.kind === "html" ? (
          htmlLoading ? (
            <div className="preview-state" role="status">
              <p className="preview-state__meta">Loading HTML preview…</p>
            </div>
          ) : htmlError ? (
            <div className="preview-state">
              <div className="preview-state__card" role="alert">
                <span className="preview-state__icon">
                  <Icon name="alert" size={18} />
                </span>
                <h3 className="preview-state__title">Could not load HTML file</h3>
                <p className="preview-state__meta">{htmlError}</p>
              </div>
            </div>
          ) : (
            <iframe
              key={`html-${activeEntry.htmlPath}-${reloadNonce}`}
              className="browser-preview__frame"
              title="Browser preview frame"
              sandbox="allow-scripts allow-forms"
              referrerPolicy="no-referrer"
              srcDoc={htmlText}
            />
          )
        ) : (
          <iframe
            key={`url-${activeEntry.url}-${reloadNonce}`}
            className="browser-preview__frame"
            title="Browser preview frame"
            src={activeEntry.url}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
            referrerPolicy="no-referrer"
          />
        )}
      </div>
    </section>
  );
}
