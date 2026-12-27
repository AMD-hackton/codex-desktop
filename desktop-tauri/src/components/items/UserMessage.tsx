import type { ReactElement } from "react";
import { classifyAttachmentKind } from "../../lib/api/attachments";
import { decodeFileUrl } from "../../lib/format/documentFiles";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { store } from "../../store/appStore";
import {
  AttachmentCard,
  type Attachment,
  type AttachmentKind,
} from "./AttachmentCard";
import { openImageLightbox } from "./ImageLightbox";
import {
  fetchAndCacheImage,
  readCachedImage,
  resolveImageTarget,
} from "./ImageView";
import "./user-message.css";

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

const CONTROL_CHAR_ANY_RE = /[\u0000-\u001f\u007f-\u009f]/;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const SAFE_DATA_IMAGE_RE = /^data:image\/[a-z0-9.+-]+(?:;[a-z0-9=.+-]+)*,/i;
let userImageLightboxSeq = 0;

function previewablePath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_ANY_RE.test(trimmed)) return undefined;
  const candidate = /^file:/i.test(trimmed) ? decodeFileUrl(trimmed) : trimmed;
  if (!candidate) return undefined;
  if (
    candidate.startsWith("//") ||
    candidate.startsWith("/\\") ||
    candidate.startsWith("\\\\") ||
    candidate.split(/[\\/]/).includes("..")
  ) {
    return undefined;
  }
  if (/^file:/i.test(trimmed)) {
    return candidate;
  }
  if (URI_SCHEME_RE.test(candidate) && !WINDOWS_DRIVE_RE.test(candidate)) {
    return undefined;
  }
  return candidate;
}

type ImagePreviewSource =
  | { kind: "direct"; url: string; displayPath: string }
  | { kind: "fs"; fsPath: string; displayPath: string };

function resolveSafeImagePreview(
  rawUrl: unknown,
  name: string,
  cwd?: string | null,
): ImagePreviewSource | undefined {
  if (typeof rawUrl !== "string") return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_ANY_RE.test(trimmed)) return undefined;

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return { kind: "direct", url: parsed.href, displayPath: parsed.href };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  if (/^data:/i.test(trimmed)) {
    if (SAFE_DATA_IMAGE_RE.test(trimmed)) {
      return { kind: "direct", url: trimmed, displayPath: name };
    }
    return undefined;
  }

  const localPath = previewablePath(trimmed);
  if (!localPath) return undefined;
  const target = resolveImageTarget(localPath, cwd);
  if (target.kind === "fs") {
    return { kind: "fs", fsPath: target.fsPath, displayPath: target.displayPath };
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Last path segment of a file path or URL; never returns the raw input. */
function basename(value: string): string {
  // Drop query/hash first so signed URLs still yield a readable file name.
  const path = value.split(/[?#]/, 1)[0] ?? "";
  const segments = path.split(/[\\/]/).filter(Boolean);
  const last = segments.length > 0 ? segments[segments.length - 1] : "";
  return last ? safeDecode(last) : "";
}

function imageName(url: string): string {
  if (!url || /^data:/i.test(url.trim())) return "Image";
  return basename(url) || "Image";
}

type DescribedAttachment = {
  attachment: Attachment;
  imagePreview?: ImagePreviewSource;
};

/**
 * Turns one non-text user input into an AttachmentCard descriptor. The id is
 * derived from the part type plus its position so duplicate attachments stay
 * distinct without depending on any server-side id.
 */
function describePart(
  part: Record<string, unknown>,
  type: string,
  index: number,
  cwd?: string | null,
): DescribedAttachment {
  const id = `${type}-${index}`;

  switch (type) {
    case "image": {
      const url = asString(part.url);
      const name = imageName(url);
      const kind: AttachmentKind = "image";
      const imagePreview = resolveSafeImagePreview(url, name, cwd);
      return {
        attachment: { id, kind, name },
        ...(imagePreview ? { imagePreview } : {}),
      };
    }
    case "localImage": {
      const path = previewablePath(part.path);
      const kind: AttachmentKind = "image";
      return {
        attachment: {
          id,
          kind,
          name: imageName(asString(part.path)),
          ...(path ? { path } : {}),
        },
      };
    }
    case "skill": {
      const rawPath = asString(part.path);
      const path = previewablePath(rawPath);
      const name = asString(part.name) || basename(rawPath);
      const kind: AttachmentKind = "doc";
      return {
        attachment: {
          id,
          kind,
          name: name || "Skill",
          subtitle: "Skill",
          ...(path ? { path } : {}),
        },
      };
    }
    case "mention": {
      const rawPath = asString(part.path);
      const path = previewablePath(part.path);
      const name = asString(part.name) || basename(rawPath);
      const kind: AttachmentKind = classifyAttachmentKind(name || rawPath);
      return {
        attachment: {
          id,
          kind,
          name: name || "Mention",
          subtitle: "Mention",
          ...(path ? { path } : {}),
        },
      };
    }
    default: {
      const kind: AttachmentKind = "other";
      return {
        attachment: { id, kind, name: type || "Attachment" },
      };
    }
  }
}

export function UserMessage({
  item,
  cwd,
}: {
  item: Extract<ThreadItem, { type: "userMessage" }>;
  cwd?: string | null;
}): ReactElement {
  // Protocol data is untrusted at runtime: `content` may be missing, and its
  // entries may not match the generated union.
  const rawParts: unknown[] = Array.isArray(item.content) ? item.content : [];
  const texts: string[] = [];
  const attachments: DescribedAttachment[] = [];

  rawParts.forEach((raw, index) => {
    if (!isRecord(raw)) return;

    const type = asString(raw.type);
    if (type === "text") {
      const text = asString(raw.text);
      if (text) texts.push(text);
      return;
    }

    if (!type) return;
    attachments.push(describePart(raw, type, index, cwd));
  });

  const text = texts.join("\n");
  const hasText = text.trim().length > 0;
  const trimmedCwd = typeof cwd === "string" ? cwd.trim() : "";

  const openImagePreview = (name: string, preview: ImagePreviewSource) => {
    if (preview.kind === "direct") {
      openImageLightbox({
        title: name,
        displayPath: preview.displayPath,
        directSrc: preview.url,
      });
      return;
    }
    const cached = readCachedImage(preview.fsPath);
    if (cached) {
      openImageLightbox({
        title: name,
        displayPath: preview.displayPath,
        fsPath: preview.fsPath,
        cwd,
        bytes: cached.bytes,
        mimeType: cached.mimeType,
      });
      return;
    }
    const reqId = ++userImageLightboxSeq;
    void fetchAndCacheImage(preview.fsPath)
      .then((entry) => {
        if (reqId !== userImageLightboxSeq) return;
        openImageLightbox({
          title: name,
          displayPath: preview.displayPath,
          fsPath: preview.fsPath,
          cwd,
          bytes: entry.bytes,
          mimeType: entry.mimeType,
        });
      })
      .catch((err: unknown) => {
        if (reqId !== userImageLightboxSeq) return;
        const message = err instanceof Error ? err.message : String(err);
        store.pushError(`Could not open image ${preview.displayPath}: ${message}`);
      });
  };

  return (
    <div className="user-message">
      {attachments.length > 0 ? (
        <div className="user-message-attachments">
          {attachments.map(({ attachment, imagePreview }) => {
            const previewPath = attachment.path;
            const onPreview = imagePreview
              ? () => openImagePreview(attachment.name, imagePreview)
              : previewPath
                ? () => {
                    window.dispatchEvent(
                      new CustomEvent("codex:open-file", {
                        detail: {
                          path: previewPath,
                          ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
                        },
                      }),
                    );
                  }
                : undefined;
            return (
              <AttachmentCard
                key={attachment.id}
                attachment={attachment}
                onPreview={onPreview}
              />
            );
          })}
        </div>
      ) : null}
      {hasText ? (
        <div className="user-message-bubble" dir="auto">
          {text}
        </div>
      ) : null}
    </div>
  );
}
