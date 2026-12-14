import type { ReactElement } from "react";
import { classifyAttachmentKind } from "../../lib/api/attachments";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { AttachmentCard } from "./AttachmentCard";
import "./user-message.css";

/**
 * Structural mirror of the `Attachment` descriptor consumed by
 * AttachmentCard. It is declared locally so this component only depends on the
 * card's component contract, not on whatever types that module chooses to
 * export.
 */
type AttachmentKind = "pdf" | "image" | "doc" | "code" | "other";

type Attachment = {
  id: string;
  name: string;
  kind: AttachmentKind;
  subtitle?: string;
};

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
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
  if (!url || url.startsWith("data:")) return "Image";
  return basename(url) || "Image";
}

/**
 * Turns one non-text user input into an AttachmentCard descriptor. The id is
 * derived from the part type plus its position so duplicate attachments stay
 * distinct without depending on any server-side id.
 */
function describePart(
  part: Record<string, unknown>,
  type: string,
  index: number,
): Attachment {
  const id = `${type}-${index}`;

  switch (type) {
    case "image":
      return { id, kind: "image", name: imageName(asString(part.url)) };
    case "localImage":
      return { id, kind: "image", name: imageName(asString(part.path)) };
    case "skill": {
      const name = asString(part.name) || basename(asString(part.path));
      return { id, kind: "doc", name: name || "Skill", subtitle: "Skill" };
    }
    case "mention": {
      const path = asString(part.path);
      const name = asString(part.name) || basename(path);
      return {
        id,
        kind: classifyAttachmentKind(name || path),
        name: name || "Mention",
        subtitle: "Mention",
      };
    }
    default:
      return { id, kind: "other", name: type || "Attachment" };
  }
}

export function UserMessage({
  item,
}: {
  item: Extract<ThreadItem, { type: "userMessage" }>;
}): ReactElement {
  // Protocol data is untrusted at runtime: `content` may be missing, and its
  // entries may not match the generated union.
  const rawParts: unknown[] = Array.isArray(item.content) ? item.content : [];
  const texts: string[] = [];
  const attachments: Attachment[] = [];

  rawParts.forEach((raw, index) => {
    if (!isRecord(raw)) return;

    const type = asString(raw.type);
    if (type === "text") {
      const text = asString(raw.text);
      if (text) texts.push(text);
      return;
    }

    if (!type) return;
    attachments.push(describePart(raw, type, index));
  });

  const text = texts.join("\n");
  const hasText = text.trim().length > 0;

  return (
    <div className="user-message">
      {attachments.length > 0 ? (
        <div className="user-message-attachments">
          {attachments.map((attachment) => (
            <AttachmentCard key={attachment.id} attachment={attachment} />
          ))}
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
