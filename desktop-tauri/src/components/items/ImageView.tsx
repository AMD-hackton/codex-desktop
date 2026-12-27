import { useEffect, useState, useSyncExternalStore } from "react";
import type { ReactElement } from "react";
import {
  base64ToBytes,
  joinWorkspaceSubpath,
  readFile,
  validateRelativeWorkspaceSubpath,
} from "../../lib/api/files";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { store } from "../../store/appStore";
import { Icon } from "../icons";
import { openImageLightbox } from "./ImageLightbox";
import "./image-view.css";

type ImageViewItem = Extract<ThreadItem, { type: "imageView" }>;

const MAX_CAPTION_SEGMENTS = 2;
export const MAX_IMAGE_VIEW_BYTES = 24 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 36;
const MAX_CACHE_TOTAL_BYTES = 48 * 1024 * 1024;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const DIRECT_IMAGE_SCHEME_RE = /^(?:data:image\/|blob:|https?:\/\/)/i;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

export type CachedImageEntry = {
  bytes: Uint8Array;
  mimeType: string;
};

const imageCache = new Map<string, CachedImageEntry>();
let imageCacheBytes = 0;

export function readCachedImage(key: string): CachedImageEntry | undefined {
  const entry = imageCache.get(key);
  if (!entry) return undefined;
  // Refresh LRU order.
  imageCache.delete(key);
  imageCache.set(key, entry);
  return entry;
}

export function writeCachedImage(key: string, entry: CachedImageEntry): void {
  const existing = imageCache.get(key);
  if (existing) {
    imageCacheBytes -= existing.bytes.byteLength;
    imageCache.delete(key);
  }
  if (entry.bytes.byteLength > MAX_CACHE_TOTAL_BYTES) {
    return;
  }
  imageCache.set(key, entry);
  imageCacheBytes += entry.bytes.byteLength;
  while (
    imageCache.size > MAX_CACHE_ENTRIES ||
    imageCacheBytes > MAX_CACHE_TOTAL_BYTES
  ) {
    const oldestKey = imageCache.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = imageCache.get(oldestKey);
    imageCache.delete(oldestKey);
    if (evicted) {
      imageCacheBytes -= evicted.bytes.byteLength;
    }
  }
}

export function fileNameOf(path: string): string {
  const withoutTrailing = path.replace(/[\\/]+$/, "");
  const parts = withoutTrailing.split(/[\\/]/);
  const name = parts[parts.length - 1];
  return name && name.length > 0 ? name : path;
}

export function shortPath(path: string): string {
  const normalized = path.replace(/[\\/]+$/, "");
  const separator = normalized.includes("\\") ? "\\" : "/";
  const segments = normalized.split(/[\\/]+/).filter(Boolean);
  if (segments.length <= MAX_CAPTION_SEGMENTS) return normalized;

  const rooted =
    normalized.startsWith("/") || normalized.startsWith("\\") || /^[A-Za-z]:/.test(normalized);
  const lead = rooted ? `…${separator}` : "…/";
  return `${lead}${segments.slice(-MAX_CAPTION_SEGMENTS).join(separator)}`;
}

function safeDecodeFileUriPath(rawPath: string): string {
  try {
    return decodeURIComponent(rawPath);
  } catch {
    return rawPath;
  }
}

function parseFileUri(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol.toLowerCase() !== "file:") return null;
    if (parsed.host && parsed.host.toLowerCase() !== "localhost") {
      return null;
    }
    let decoded = safeDecodeFileUriPath(parsed.pathname);
    if (/^\/[A-Za-z]:\//.test(decoded)) {
      decoded = decoded.slice(1);
    }
    if (!decoded || decoded.startsWith("//") || decoded.startsWith("/\\") || decoded.startsWith("\\\\")) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function isAbsoluteFsPath(path: string): boolean {
  if (path.startsWith("//") || path.startsWith("/\\") || path.startsWith("\\\\")) {
    return false;
  }
  return path.startsWith("/") || WINDOWS_DRIVE_RE.test(path);
}

export type ResolvedImageTarget =
  | { kind: "direct"; url: string; displayPath: string }
  | { kind: "fs"; fsPath: string; displayPath: string }
  | { kind: "invalid"; displayPath: string };

export function resolveImageTarget(rawPath: string, cwd?: string | null): ResolvedImageTarget {
  const trimmed = rawPath.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) {
    return { kind: "invalid", displayPath: trimmed };
  }
  if (DIRECT_IMAGE_SCHEME_RE.test(trimmed)) {
    return { kind: "direct", url: trimmed, displayPath: trimmed };
  }

  let candidate = trimmed;
  if (/^file:/i.test(trimmed)) {
    const parsed = parseFileUri(trimmed);
    if (!parsed || CONTROL_CHARS_RE.test(parsed)) {
      return { kind: "invalid", displayPath: trimmed };
    }
    candidate = parsed;
  } else if (URI_SCHEME_RE.test(trimmed) && !WINDOWS_DRIVE_RE.test(trimmed)) {
    return { kind: "invalid", displayPath: trimmed };
  }

  if (isAbsoluteFsPath(candidate)) {
    if (candidate.split(/[\\/]/).includes("..")) {
      return { kind: "invalid", displayPath: trimmed };
    }
    return { kind: "fs", fsPath: candidate, displayPath: candidate };
  }

  const trimmedCwd = typeof cwd === "string" ? cwd.trim() : "";
  if (!trimmedCwd) {
    return { kind: "invalid", displayPath: trimmed };
  }
  try {
    const segments = validateRelativeWorkspaceSubpath(candidate);
    const joined = joinWorkspaceSubpath(trimmedCwd, segments);
    return { kind: "fs", fsPath: joined, displayPath: joined };
  } catch {
    return { kind: "invalid", displayPath: trimmed };
  }
}

const EXTENSION_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  svg: "image/svg+xml",
};

function asciiSlice(bytes: Uint8Array, start: number, end: number): string {
  if (bytes.byteLength < end) return "";
  let out = "";
  for (let i = start; i < end; i += 1) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

export function detectImageMimeType(path: string, bytes: Uint8Array): string {
  // Check magic bytes first.
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  const head6 = asciiSlice(bytes, 0, 6);
  if (head6 === "GIF87a" || head6 === "GIF89a") {
    return "image/gif";
  }
  if (asciiSlice(bytes, 0, 4) === "RIFF" && asciiSlice(bytes, 8, 12) === "WEBP") {
    return "image/webp";
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    bytes[2] === 0x01 &&
    bytes[3] === 0x00
  ) {
    return "image/x-icon";
  }
  const ftyp = asciiSlice(bytes, 4, 12);
  if (ftyp === "ftypavif" || ftyp === "ftypavis") {
    return "image/avif";
  }
  if (bytes.byteLength > 0) {
    const sample = new TextDecoder("utf-8", { fatal: false })
      .decode(bytes.subarray(0, Math.min(bytes.byteLength, 512)))
      .trimStart()
      .toLowerCase();
    if (sample.startsWith("<svg") || (sample.startsWith("<?xml") && sample.includes("<svg"))) {
      return "image/svg+xml";
    }
  }

  const clean = path.split(/[?#]/, 1)[0] ?? path;
  const base = clean.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot > 0 && dot < base.length - 1) {
    const ext = base.slice(dot + 1).toLowerCase();
    if (Object.prototype.hasOwnProperty.call(EXTENSION_MIME, ext)) {
      return EXTENSION_MIME[ext];
    }
  }
  return "image/png";
}

export async function fetchAndCacheImage(fsPath: string): Promise<CachedImageEntry> {
  const res = await readFile({ path: fsPath });
  const rawBase64 = typeof res?.dataBase64 === "string" ? res.dataBase64 : "";
  const maxEncodedLen = Math.ceil((MAX_IMAGE_VIEW_BYTES * 4) / 3) + 64;
  if (rawBase64.length > maxEncodedLen) {
    throw new Error("Image exceeds 24 MB preview limit");
  }
  const bytes = base64ToBytes(rawBase64);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_VIEW_BYTES) {
    throw new Error(
      bytes.byteLength === 0 ? "Empty image file" : "Image exceeds 24 MB preview limit",
    );
  }
  const mimeType = detectImageMimeType(fsPath, bytes);
  const entry: CachedImageEntry = { bytes, mimeType };
  writeCachedImage(fsPath, entry);
  return entry;
}

type LoadState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; bytes: Uint8Array; mimeType: string }
  | { status: "error"; message: string };

/**
 * Interactive thumbnail tile for a thread `imageView` item: reads local images
 * through `fs/readFile` (into a `Blob` object URL backed by a bounded LRU cache)
 * and opens the full-resolution lightbox modal on click.
 */
export function ImageView({
  item,
  cwd,
}: {
  item: ImageViewItem;
  cwd?: string | null;
}): ReactElement {
  const rawPath = typeof item.path === "string" ? item.path : "";
  const trimmedPath = rawPath.trim();
  const target = resolveImageTarget(rawPath, cwd);
  const connected = useSyncExternalStore(
    store.subscribeShell,
    () => store.isConnected,
    () => false,
  );

  const fsPath = target.kind === "fs" ? target.fsPath : null;
  const cacheKey = fsPath ? `${fsPath}` : null;

  const [loadState, setLoadState] = useState<LoadState>(() => {
    if (cacheKey) {
      const cached = readCachedImage(cacheKey);
      if (cached) {
        return { status: "ready", bytes: cached.bytes, mimeType: cached.mimeType };
      }
      return { status: "loading" };
    }
    return { status: "idle" };
  });
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [imgError, setImgError] = useState(false);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    setImgError(false);
    setDimensions(null);

    if (!fsPath || !cacheKey) {
      setLoadState({ status: "idle" });
      return;
    }

    const cached = readCachedImage(cacheKey);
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
  }, [fsPath, cacheKey, connected]);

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

  if (!trimmedPath) {
    return (
      <div className="image-view">
        <div className="image-view__empty">
          <Icon name="image" size={14} />
          <span>Image unavailable</span>
        </div>
      </div>
    );
  }

  const displayPath = target.displayPath || trimmedPath;
  const name = fileNameOf(displayPath);
  const activeSrc =
    target.kind === "direct"
      ? target.url
      : loadState.status === "ready"
        ? blobUrl
        : null;

  const isLoading = target.kind === "fs" && (loadState.status === "loading" || (loadState.status === "ready" && !blobUrl));
  const errorMessage =
    target.kind === "invalid"
      ? `Unsupported image path: ${displayPath}`
      : loadState.status === "error"
        ? `${displayPath} (${loadState.message})`
        : imgError
          ? `Could not decode image: ${displayPath}`
          : "";
  const shortErrorText =
    target.kind === "invalid"
      ? "Unsupported image path"
      : loadState.status === "error"
        ? loadState.message
        : imgError
          ? "Could not decode image"
          : "";

  const handleOpenLightbox = () => {
    if (!activeSrc || imgError) return;
    openImageLightbox({
      title: name || "Image",
      displayPath,
      fsPath,
      cwd,
      bytes: loadState.status === "ready" ? loadState.bytes : null,
      mimeType: loadState.status === "ready" ? loadState.mimeType : null,
      directSrc: target.kind === "direct" ? target.url : null,
      initialDimensions: dimensions,
    });
  };

  return (
    <div className="image-view">
      <figure className="image-view__thumb">
        {activeSrc && !imgError ? (
          <button
            type="button"
            className="image-view__frame image-view__frame--interactive"
            aria-label={`View image ${name || "Image"}`}
            title={`Click to view ${displayPath}`}
            onClick={handleOpenLightbox}
          >
            <img
              className="image-view__img"
              src={activeSrc}
              alt={name || "Image"}
              decoding="async"
              draggable={false}
              onLoad={(event) => {
                const img = event.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setDimensions({ width: img.naturalWidth, height: img.naturalHeight });
                }
              }}
              onError={() => setImgError(true)}
            />
            <span className="image-view__expand-badge" aria-hidden="true">
              <Icon name="expand" size={13} />
            </span>
          </button>
        ) : isLoading ? (
          <div
            className="image-view__frame image-view__frame--loading"
            role="status"
            aria-label={`Loading ${name || "Image"}`}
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
            title={errorMessage || displayPath}
          >
            <span className="image-view__placeholder" aria-hidden="true">
              <Icon name="image" size={18} />
            </span>
            {shortErrorText ? (
              <span className="image-view__error-text">{shortErrorText}</span>
            ) : null}
          </div>
        )}
        <figcaption className="image-view__caption" dir="ltr" title={displayPath}>
          {shortPath(displayPath)}
        </figcaption>
      </figure>
    </div>
  );
}
