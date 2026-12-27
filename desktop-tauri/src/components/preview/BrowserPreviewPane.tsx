import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { FormEvent, ReactElement } from "react";

import {
  closeBrowserWebview,
  isBrowserWebviewSupported,
  listenBrowserWebviewState,
  reloadBrowserWebview,
  syncBrowserWebview,
  type BrowserBounds,
} from "../../lib/api/browserWebview";
import { base64ToBytes, readFile } from "../../lib/api/files";
import { baseName } from "../../lib/format/paths";
import { formatByteSize } from "../../lib/preview/fileTypes";
import { Icon } from "../icons";
import "./preview.css";

export type BrowserPreviewPaneProps = {
  sessionKey?: string;
  active?: boolean;
  initialUrl?: string;
  htmlPath?: string | null;
  cwd?: string;
  onTitleChange?(title: string): void;
  onOpenExternal?(target: string): void;
};

type HistoryEntry =
  | { kind: "url"; url: string; display: string; title?: string }
  | { kind: "html"; htmlPath: string; display: string };

type UrlValidationResult =
  | { ok: true; url: string }
  | { ok: false; error: string | null };

type RenderMode = "checking" | "native" | "iframe";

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
const FLOATING_OVERLAY_SELECTOR =
  '[role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"]';

function toDisplayPath(path: string, cwd?: string): string {
  const cleanPath = path.replace(/\\/g, "/");
  const cleanCwd =
    typeof cwd === "string" ? cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "") : "";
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

  const normalizedHost = parsed.hostname.replace(/\.+$/, "").toLowerCase();
  if (
    normalizedHost === "tauri.localhost" ||
    normalizedHost.endsWith(".tauri.localhost") ||
    normalizedHost === "ipc.localhost" ||
    normalizedHost.endsWith(".ipc.localhost") ||
    normalizedHost === "asset.localhost" ||
    normalizedHost.endsWith(".asset.localhost")
  ) {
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

function isViewportOccluded(viewportEl: HTMLElement | null): boolean {
  if (!viewportEl || typeof document === "undefined") return false;
  if (document.querySelector('dialog[open], :not(dialog)[aria-modal="true"]')) {
    return true;
  }
  const vp = viewportEl.getBoundingClientRect();
  if (vp.width <= 0 || vp.height <= 0) return false;
  const overlays = document.querySelectorAll(FLOATING_OVERLAY_SELECTOR);
  for (const node of overlays) {
    if (!(node instanceof HTMLElement) || !node.isConnected) continue;
    if (viewportEl.contains(node)) continue;
    if (node.hasAttribute("hidden") || node.style.display === "none") continue;
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const style = window.getComputedStyle(node);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.pointerEvents === "none" ||
        parseFloat(style.opacity || "1") <= 0
      ) {
        continue;
      }
    }
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const overlaps =
      rect.right > vp.left &&
      rect.left < vp.right &&
      rect.bottom > vp.top &&
      rect.top < vp.bottom;
    if (overlaps) return true;
  }
  return false;
}

type NavState = {
  entries: HistoryEntry[];
  index: number;
};

export function BrowserPreviewPane({
  sessionKey,
  active = true,
  initialUrl,
  htmlPath,
  cwd,
  onTitleChange,
  onOpenExternal,
}: BrowserPreviewPaneProps): ReactElement {
  const generatedId = useId();
  const effectiveSessionId = (sessionKey && sessionKey.trim()) || `browser-${generatedId}`;

  const [navState, setNavState] = useState<NavState>({ entries: [], index: -1 });
  const [inputValue, setInputValue] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [htmlText, setHtmlText] = useState("");
  const [htmlLoading, setHtmlLoading] = useState(false);
  const [htmlError, setHtmlError] = useState<string | null>(null);

  const [renderMode, setRenderMode] = useState<RenderMode>("checking");
  const [nativeLoading, setNativeLoading] = useState(false);
  const [occluded, setOccluded] = useState(false);
  const [iframeNotice, setIframeNotice] = useState<"default" | "reloaded" | "error">("default");

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const htmlSeqRef = useRef(0);
  const urlInputFocusedRef = useRef(false);
  const awaitingExplicitNavRef = useRef(false);
  const nativeSessionStartedRef = useRef(false);
  const lastSyncKeyRef = useRef<string | null>(null);
  const onTitleChangeRef = useRef(onTitleChange);

  useEffect(() => {
    onTitleChangeRef.current = onTitleChange;
  }, [onTitleChange]);

  useEffect(() => {
    let cancelled = false;
    void isBrowserWebviewSupported().then((supported) => {
      if (!cancelled) {
        setRenderMode(supported ? "native" : "iframe");
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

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
      awaitingExplicitNavRef.current = true;
      setNativeLoading(renderMode === "native");
      pushEntry({ kind: "url", url: checked.url, display: checked.url });
      onTitleChangeRef.current?.(title);
    },
    [pushEntry, renderMode],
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
    if (!urlInputFocusedRef.current) {
      setInputValue(activeEntry.display);
    }
    setErrorText(null);
    setIframeNotice("default");
    if (activeEntry.kind === "url") {
      if (activeEntry.title && activeEntry.title.trim()) {
        onTitleChangeRef.current?.(activeEntry.title);
      } else {
        try {
          onTitleChangeRef.current?.(new URL(activeEntry.url).host || activeEntry.url);
        } catch {
          onTitleChangeRef.current?.(activeEntry.url);
        }
      }
    }
  }, [activeEntry]);

  // Listen to native child webview title/URL/loading events when running in Tauri.
  useEffect(() => {
    if (renderMode !== "native") return;
    let activeListener = true;
    let unlisten: (() => void) | null = null;

    void listenBrowserWebviewState((event) => {
      if (!activeListener || event.sessionId !== effectiveSessionId) return;

      if (typeof event.loading === "boolean") {
        setNativeLoading(event.loading);
        if (!event.loading) {
          awaitingExplicitNavRef.current = false;
        }
      }

      const trimmedTitle = typeof event.title === "string" ? event.title.trim() : "";
      if (trimmedTitle) {
        onTitleChangeRef.current?.(trimmedTitle);
      }

      let resolvedNextUrl: string | null = null;
      if (typeof event.url === "string" && event.url.trim()) {
        const checked = validatePreviewUrl(event.url);
        if (checked.ok) {
          resolvedNextUrl = checked.url;
          if (!urlInputFocusedRef.current) {
            setInputValue(resolvedNextUrl);
          }
        }
      }

      if (!resolvedNextUrl && !trimmedTitle) return;

      const isRedirectPhase = awaitingExplicitNavRef.current;
      setNavState((prev) => {
        if (prev.index < 0) return prev;
        const current = prev.entries[prev.index];
        if (!current || current.kind !== "url") return prev;

        if (resolvedNextUrl && current.url !== resolvedNextUrl) {
          const nextEntry: HistoryEntry = {
            kind: "url",
            url: resolvedNextUrl,
            display: resolvedNextUrl,
            ...(trimmedTitle ? { title: trimmedTitle } : {}),
          };
          if (isRedirectPhase) {
            const nextEntries = prev.entries.map((entry, idx) =>
              idx === prev.index ? nextEntry : entry,
            );
            return { ...prev, entries: nextEntries };
          }
          const head = prev.entries.slice(0, prev.index + 1);
          const nextEntries = [...head, nextEntry];
          return { entries: nextEntries, index: nextEntries.length - 1 };
        }

        if (trimmedTitle && current.title !== trimmedTitle) {
          const nextEntries = prev.entries.map((entry, idx) =>
            idx === prev.index && entry.kind === "url"
              ? { ...entry, title: trimmedTitle }
              : entry,
          );
          return { ...prev, entries: nextEntries };
        }

        return prev;
      });
    }).then((fn) => {
      if (!activeListener) {
        fn();
      } else {
        unlisten = fn;
      }
    });

    return () => {
      activeListener = false;
      if (unlisten) unlisten();
    };
  }, [renderMode, effectiveSessionId]);

  // Hide the native child webview HWND whenever a DOM dialog, modal, or menu overlaps.
  useEffect(() => {
    if (renderMode !== "native" || !active || activeEntry?.kind !== "url") {
      setOccluded(false);
      return;
    }

    const updateOcclusion = () => {
      setOccluded(isViewportOccluded(viewportRef.current));
    };

    updateOcclusion();
    if (typeof document === "undefined" || !document.body) return;

    let rafId = 0;
    const schedule = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        updateOcclusion();
      });
    };

    const observer = new MutationObserver(schedule);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["open", "aria-modal", "hidden", "class", "style"],
    });
    window.addEventListener("resize", schedule);

    return () => {
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [renderMode, active, activeEntry?.kind]);

  // Synchronize native child webview position, size, visibility, and URL.
  useEffect(() => {
    if (renderMode !== "native") return;

    if (!activeEntry || activeEntry.kind !== "url") {
      lastSyncKeyRef.current = null;
      if (nativeSessionStartedRef.current) {
        nativeSessionStartedRef.current = false;
        void closeBrowserWebview(effectiveSessionId).catch(() => undefined);
      }
      setNativeLoading(false);
      return;
    }

    const targetUrl = activeEntry.url;
    let cancelled = false;
    let rafId = 0;

    const pushSync = () => {
      if (cancelled) return;
      const el = viewportRef.current;
      const rect = el?.getBoundingClientRect() ?? null;
      const visible = Boolean(
        active && !occluded && rect && rect.width >= 2 && rect.height >= 2,
      );
      if (!visible && !nativeSessionStartedRef.current) {
        return;
      }

      const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
      const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
      const bounds: BrowserBounds = rect
        ? {
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            viewportWidth,
            viewportHeight,
          }
        : {
            x: 0,
            y: 0,
            width: 0,
            height: 0,
            viewportWidth,
            viewportHeight,
          };

      const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      const syncKey = `${effectiveSessionId}|${targetUrl}|${visible ? 1 : 0}|${bounds.x},${bounds.y},${bounds.width},${bounds.height}|${bounds.viewportWidth}x${bounds.viewportHeight}|${dpr}`;
      if (lastSyncKeyRef.current === syncKey) return;
      lastSyncKeyRef.current = syncKey;

      if (visible) {
        nativeSessionStartedRef.current = true;
      }

      void syncBrowserWebview({
        sessionId: effectiveSessionId,
        url: targetUrl,
        bounds,
        visible,
      }).catch((err: unknown) => {
        if (cancelled) return;
        lastSyncKeyRef.current = null;
        if (err instanceof Error && err.message.trim()) {
          setErrorText(err.message);
        } else if (typeof err === "string" && err.trim()) {
          setErrorText(err);
        }
      });
    };

    const scheduleSync = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        pushSync();
      });
    };

    pushSync();

    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleSync) : null;
    if (resizeObserver && viewportRef.current) {
      resizeObserver.observe(viewportRef.current);
      resizeObserver.observe(document.documentElement);
    }

    let dprQuery: MediaQueryList | null = null;
    const handleDprChange = () => {
      if (cancelled) return;
      watchDpr();
      scheduleSync();
    };
    const watchDpr = () => {
      if (cancelled) return;
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
      if (dprQuery && typeof dprQuery.removeEventListener === "function") {
        dprQuery.removeEventListener("change", handleDprChange);
      }
      const currentDpr = window.devicePixelRatio || 1;
      const nextQuery = window.matchMedia(`(resolution: ${currentDpr}dppx)`);
      if (nextQuery && typeof nextQuery.addEventListener === "function") {
        nextQuery.addEventListener("change", handleDprChange);
        dprQuery = nextQuery;
      } else {
        dprQuery = null;
      }
    };
    watchDpr();

    window.addEventListener("resize", scheduleSync);
    window.addEventListener("scroll", scheduleSync, true);

    return () => {
      cancelled = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      if (dprQuery && typeof dprQuery.removeEventListener === "function") {
        dprQuery.removeEventListener("change", handleDprChange);
      }
      window.removeEventListener("resize", scheduleSync);
      window.removeEventListener("scroll", scheduleSync, true);
    };
  }, [renderMode, effectiveSessionId, active, occluded, activeEntry]);

  // Destroy child webview when this tab/pane closes.
  useEffect(() => {
    return () => {
      lastSyncKeyRef.current = null;
      if (nativeSessionStartedRef.current) {
        nativeSessionStartedRef.current = false;
        void closeBrowserWebview(effectiveSessionId).catch(() => undefined);
      }
    };
  }, [effectiveSessionId]);

  const canGoBack = navState.index > 0;
  const canGoForward =
    navState.index >= 0 && navState.index < navState.entries.length - 1;

  const handleBack = () => {
    awaitingExplicitNavRef.current = true;
    setNavState((prev) =>
      prev.index > 0 ? { ...prev, index: prev.index - 1 } : prev,
    );
  };

  const handleForward = () => {
    awaitingExplicitNavRef.current = true;
    setNavState((prev) =>
      prev.index >= 0 && prev.index < prev.entries.length - 1
        ? { ...prev, index: prev.index + 1 }
        : prev,
    );
  };

  const isIframeUrlFallback = renderMode === "iframe" && activeEntry?.kind === "url";

  const handleReload = () => {
    if (!activeEntry) return;
    if (renderMode === "native" && activeEntry.kind === "url") {
      setNativeLoading(true);
      void reloadBrowserWebview(effectiveSessionId).catch(() => undefined);
      return;
    }
    if (isIframeUrlFallback) {
      setIframeNotice("reloaded");
    }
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
            title={
              isIframeUrlFallback
                ? "Reload entered URL (iframe fallback cannot track or reload cross-origin navigations)"
                : "Reload page"
            }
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
            onFocus={() => {
              urlInputFocusedRef.current = true;
            }}
            onBlur={() => {
              urlInputFocusedRef.current = false;
            }}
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

      <div ref={viewportRef} className="browser-preview__viewport">
        {renderMode === "native" && nativeLoading && activeEntry?.kind === "url" ? (
          <div className="browser-preview__loading-bar" aria-label="Loading page" />
        ) : null}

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
        ) : renderMode === "iframe" ? (
          <>
            <div
              className="preview-banner preview-banner--warning preview-banner--actions"
              role="note"
            >
              <Icon name="alert" size={14} />
              <span className="preview-banner__message">
                {iframeNotice === "reloaded"
                  ? "Iframe fallback reloaded to the entered URL (in-frame cross-origin navigation cannot be tracked). Sites that block embedding may appear blank."
                  : "Iframe fallback mode: sites that block embedding (X-Frame-Options or CSP frame-ancestors) may appear blank, and in-frame navigation cannot be tracked here."}
              </span>
              {onOpenExternal ? (
                <div className="preview-banner__controls">
                  <button
                    type="button"
                    className="preview-toolbar__btn"
                    onClick={() => onOpenExternal(activeEntry.url)}
                  >
                    <Icon name="external" size={13} />
                    <span>Open externally</span>
                  </button>
                </div>
              ) : null}
            </div>
            <iframe
              key={`url-${activeEntry.url}-${reloadNonce}`}
              className="browser-preview__frame"
              title="Browser preview frame"
              src={activeEntry.url}
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
              referrerPolicy="no-referrer"
            />
          </>
        ) : (
          <div className="browser-preview__native-host">
            <span className="browser-preview__empty-icon">
              <Icon name="globe" size={18} />
            </span>
            <p className="browser-preview__native-host-url">{activeEntry.url}</p>
            <p className="browser-preview__native-host-hint">
              {occluded
                ? "Browser preview paused while dialog is open."
                : "Embedded native browser view"}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
