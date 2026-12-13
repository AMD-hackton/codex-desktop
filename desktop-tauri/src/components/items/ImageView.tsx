import { useState } from "react";
import type { ReactElement } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { Icon } from "../icons";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import "./image-view.css";

type ImageViewItem = Extract<ThreadItem, { type: "imageView" }>;

/**
 * Anything that already carries a scheme is used verbatim; everything else is a
 * filesystem path and goes through the Tauri asset protocol. Note that a Windows
 * drive letter (`C:`) must not match, hence the named schemes instead of a
 * generic `scheme:` pattern.
 */
const EXTERNAL_SCHEME = /^(?:https?|data|blob|asset|file|ipc):/i;

const MAX_CAPTION_SEGMENTS = 2;

function fileNameOf(path: string): string {
  const withoutTrailing = path.replace(/[\\/]+$/, "");
  const parts = withoutTrailing.split(/[\\/]/);
  const name = parts[parts.length - 1];
  return name && name.length > 0 ? name : path;
}

/**
 * The caption sits under a 132px thumbnail, so deep paths are reduced to their
 * last two segments. The full path stays available through `title`.
 */
function shortPath(path: string): string {
  const normalized = path.replace(/[\\/]+$/, "");
  const separator = normalized.includes("\\") ? "\\" : "/";
  const segments = normalized.split(/[\\/]+/).filter(Boolean);
  if (segments.length <= MAX_CAPTION_SEGMENTS) return normalized;

  const rooted =
    normalized.startsWith("/") || normalized.startsWith("\\") || /^[A-Za-z]:/.test(normalized);
  const lead = rooted ? `…${separator}` : "…/";
  return `${lead}${segments.slice(-MAX_CAPTION_SEGMENTS).join(separator)}`;
}

/**
 * Resolve a thumbnail source. Outside the Tauri webview (a plain `vite` browser
 * session) there is no asset protocol, so this returns null and the tile falls
 * back to a plain path caption instead of a broken image.
 */
function resolveSource(path: string): string | null {
  if (!path) return null;
  if (EXTERNAL_SCHEME.test(path)) return path;
  try {
    return convertFileSrc(path);
  } catch {
    return null;
  }
}

/**
 * A bare thumbnail strip for a thread `imageView` item: no card chrome, just a
 * 132×88 tile with the truncated path underneath. Nothing is clickable — there
 * is no viewer wired up yet — so the frame must not pretend to be a button.
 */
export function ImageView({ item }: { item: ImageViewItem }): ReactElement {
  const path = typeof item.path === "string" ? item.path.trim() : "";
  const source = resolveSource(path);
  const [failedSource, setFailedSource] = useState<string | null>(null);
  const name = fileNameOf(path);

  if (!path) {
    return (
      <div className="image-view">
        <div className="image-view__empty">
          <Icon name="image" size={14} />
          <span>Image unavailable</span>
        </div>
      </div>
    );
  }

  return (
    <div className="image-view">
      <figure className="image-view__thumb">
        <div className="image-view__frame">
          {source !== null && source !== failedSource ? (
            <img
              className="image-view__img"
              src={source}
              alt={name || "Image"}
              title={path}
              loading="lazy"
              decoding="async"
              draggable={false}
              onError={() => setFailedSource(source)}
            />
          ) : (
            <span className="image-view__placeholder" aria-hidden="true">
              <Icon name="image" size={18} />
            </span>
          )}
        </div>
        <figcaption className="image-view__caption" dir="ltr" title={path}>
          {shortPath(path)}
        </figcaption>
      </figure>
    </div>
  );
}
