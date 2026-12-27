import { useEffect, useState, useSyncExternalStore, type ReactElement } from "react";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { store } from "../../store/appStore";
import { Icon } from "../icons";
import { openImageLightbox } from "./ImageLightbox";
import {
  fetchAndCacheImage,
  fileNameOf,
  readCachedImage,
  resolveImageTarget,
  shortPath,
} from "./ImageView";
import { ToolRow } from "./ToolRow";
import "./image-view.css";

type RowStatus = "running" | "ok" | "error";

const MAX_DETAIL_CHARS = 500;
const MAX_LABEL_CHARS = 200;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const SAFE_DATA_IMAGE_RE = /^data:image\/[a-z0-9.+-]+(?:;[a-z0-9=.+-]+)*,/i;

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function safeDataImageUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null;
  return SAFE_DATA_IMAGE_RE.test(trimmed) ? trimmed : null;
}

function looksLikeEncodedPayload(value: string): boolean {
  const trimmed = value.trim();
  if (/^data:/i.test(trimmed)) return true;
  return trimmed.length > 128 && /^[A-Za-z0-9+/=\r\n]+$/.test(trimmed);
}

function rowStatusFor(status: string): RowStatus | undefined {
  const normalized = status.trim().toLowerCase();
  if (normalized === "failed" || normalized === "error") return "error";
  if (normalized === "completed" || normalized === "succeeded" || normalized === "success") {
    return "ok";
  }
  if (
    normalized === "inprogress" ||
    normalized === "running" ||
    normalized === "generating" ||
    normalized === "pending"
  ) {
    return "running";
  }
  return undefined;
}

type LoadState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; bytes: Uint8Array; mimeType: string }
  | { status: "error"; message: string };

export function ImageGenerationCard({
  item,
  cwd,
}: {
  item: Extract<ThreadItem, { type: "imageGeneration" }>;
  cwd?: string | null;
}): ReactElement {
  const revisedPrompt =
    typeof item?.revisedPrompt === "string"
      ? item.revisedPrompt.replace(/\s+/g, " ").trim()
      : "";
  const label = revisedPrompt ? clip(revisedPrompt, MAX_LABEL_CHARS) : "Image";

  const savedPath =
    typeof item?.savedPath === "string" && item.savedPath.trim()
      ? item.savedPath.trim()
      : "";
  const result = typeof item?.result === "string" ? item.result.trim() : "";
  const resultDataUrl = safeDataImageUrl(result);
  const target = savedPath ? resolveImageTarget(savedPath, cwd) : null;
  const fsPath = target?.kind === "fs" ? target.fsPath : null;
  const trimmedCwd = typeof cwd === "string" ? cwd.trim() : "";

  const connected = useSyncExternalStore(
    store.subscribeShell,
    () => store.isConnected,
    () => false,
  );

  const [loadState, setLoadState] = useState<LoadState>(() => {
    if (fsPath) {
      const cached = readCachedImage(fsPath);
      if (cached) {
        return { status: "ready", bytes: cached.bytes, mimeType: cached.mimeType };
      }
      return { status: "loading" };
    }
    return { status: "idle" };
  });
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [imgErrorSrc, setImgErrorSrc] = useState<string | null>(null);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    setImgErrorSrc(null);
    setDimensions(null);

    if (!fsPath) {
      setLoadState({ status: "idle" });
      return;
    }

    const cached = readCachedImage(fsPath);
    if (cached) {
      setLoadState({ status: "ready", bytes: cached.bytes, mimeType: cached.mimeType });
      return;
    }

    let cancelled = false;
    setLoadState({ status: "loading" });

    fetchAndCacheImage(fsPath)
      .then((entry) => {
        if (cancelled) return;
        setLoadState({ status: "ready", bytes: entry.bytes, mimeType: entry.mimeType });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadState({
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      });

    return () => {
      cancelled = true;
    };
  }, [fsPath, connected]);

  useEffect(() => {
    if (loadState.status !== "ready") {
      setBlobUrl(null);
      return;
    }
    const { bytes, mimeType } = loadState;
    const blobPart: BlobPart =
      bytes.buffer instanceof ArrayBuffer &&
      bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer
        : new Uint8Array(bytes);
    const blob = new Blob([blobPart], { type: mimeType });
    const url = URL.createObjectURL(blob);
    setBlobUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [loadState]);

  const status = typeof item?.status === "string" ? rowStatusFor(item.status) : undefined;
  const savedSrc =
    target?.kind === "direct"
      ? target.url
      : loadState.status === "ready"
        ? blobUrl
        : null;
  const validSavedSrc = savedSrc && imgErrorSrc !== savedSrc ? savedSrc : null;
  const validFallbackSrc = resultDataUrl && imgErrorSrc !== resultDataUrl ? resultDataUrl : null;
  const usingFallback = Boolean(!validSavedSrc && validFallbackSrc);
  const activeSrc = validSavedSrc ?? validFallbackSrc ?? savedSrc ?? resultDataUrl ?? null;
  const imgError = Boolean(activeSrc && imgErrorSrc === activeSrc);
  const fileStillLoading =
    Boolean(fsPath) &&
    (loadState.status === "loading" || (loadState.status === "ready" && !blobUrl));
  const isLoading = fileStillLoading && !validFallbackSrc;

  const displayPath = target?.displayPath || savedPath || label;
  const titleName = savedPath ? fileNameOf(displayPath) || label : label;
  const fileError =
    target?.kind === "invalid"
      ? "Unsupported image path"
      : loadState.status === "error"
        ? loadState.message
        : "";
  const showMedia = Boolean(savedPath || resultDataUrl);
  const errorText = imgError ? "Could not display image" : fileError;

  const detailLines: Array<string> = [];
  if (savedPath) detailLines.push(savedPath);
  if (fileError) detailLines.push(fileError);
  if (result && result !== savedPath && !resultDataUrl) {
    detailLines.push(
      looksLikeEncodedPayload(result)
        ? "[image data omitted]"
        : clip(result, MAX_DETAIL_CHARS),
    );
  }

  const handleOpenLightbox = () => {
    if (!activeSrc || imgError) return;
    const fromSavedBytes = !usingFallback && loadState.status === "ready";
    openImageLightbox({
      title: titleName,
      displayPath: usingFallback ? label : displayPath,
      fsPath,
      cwd,
      bytes: fromSavedBytes ? loadState.bytes : null,
      mimeType: fromSavedBytes ? loadState.mimeType : null,
      directSrc: usingFallback
        ? resultDataUrl
        : target?.kind === "direct"
          ? target.url
          : null,
      initialDimensions: dimensions,
    });
  };

  const handleOpenInSplitView = () => {
    if (!fsPath) return;
    window.dispatchEvent(
      new CustomEvent("codex:open-file", {
        detail: {
          path: fsPath,
          ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
        },
      }),
    );
  };

  return (
    <div className="image-gen">
      <ToolRow
        icon="image"
        verb="Generated"
        label={label}
        status={status}
        detail={detailLines.length > 0 ? <pre>{detailLines.join("\n")}</pre> : undefined}
      />

      {showMedia ? (
        <div className="image-gen__media">
          <figure className="image-view__thumb">
            {activeSrc && !imgError ? (
              <button
                type="button"
                className="image-view__frame image-view__frame--interactive"
                aria-label={`View image ${titleName}`}
                title={`Click to view ${usingFallback ? label : displayPath}`}
                onClick={handleOpenLightbox}
              >
                <img
                  className="image-view__img"
                  src={activeSrc}
                  alt={titleName}
                  decoding="async"
                  draggable={false}
                  onLoad={(event) => {
                    const img = event.currentTarget;
                    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                      setDimensions({ width: img.naturalWidth, height: img.naturalHeight });
                    }
                  }}
                  onError={() => setImgErrorSrc(activeSrc)}
                />
                <span className="image-view__expand-badge" aria-hidden="true">
                  <Icon name="expand" size={13} />
                </span>
              </button>
            ) : isLoading ? (
              <div
                className="image-view__frame image-view__frame--loading"
                role="status"
                aria-label={`Loading ${titleName}`}
                title={displayPath}
              >
                <span className="image-view__placeholder" aria-hidden="true">
                  <Icon name="image" size={18} />
                </span>
              </div>
            ) : (
              <div
                className="image-view__frame image-view__frame--error"
                role="status"
                title={errorText ? `${displayPath} (${errorText})` : displayPath}
              >
                <span className="image-view__placeholder" aria-hidden="true">
                  <Icon name="image" size={18} />
                </span>
                {errorText ? (
                  <span className="image-view__error-text">{errorText}</span>
                ) : null}
              </div>
            )}
            {savedPath ? (
              <figcaption className="image-view__caption" dir="ltr" title={displayPath}>
                {shortPath(displayPath)}
              </figcaption>
            ) : null}
          </figure>

          {fsPath || (usingFallback && fileError) ? (
            <div className="image-gen__actions">
              {fsPath ? (
                <button
                  type="button"
                  className="image-gen__split-btn"
                  onClick={handleOpenInSplitView}
                >
                  <Icon name="split" size={13} />
                  <span>Open in Split View</span>
                </button>
              ) : null}
              {usingFallback && fileError ? (
                <span className="image-gen__note" title={`${displayPath} (${fileError})`}>
                  {`Saved file unavailable: ${fileError}`}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
