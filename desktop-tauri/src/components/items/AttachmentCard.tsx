import type { ReactElement } from "react";
import { classifyDocumentKind } from "../../lib/format/documentFiles";
import { Icon } from "../icons";
import type { IconName } from "../icons";
import "./attachment-card.css";

export type AttachmentKind = "pdf" | "image" | "doc" | "code" | "other";

export type Attachment = {
  id: string;
  name: string;
  kind: AttachmentKind;
  subtitle?: string;
  path?: string;
};

export type AttachmentCardProps = {
  attachment: Attachment;
  onOpen?(): void;
  onPreview?(): void;
  onRemove?(): void;
  compact?: boolean;
};

/** Kind → glyph. `pdf`, `doc` and unknown kinds all read as a generic file. */
const KIND_ICONS: Record<AttachmentKind, IconName> = {
  pdf: "file",
  image: "image",
  doc: "file",
  code: "code",
  other: "file",
};

/** Longer "extensions" are almost certainly part of the name, not a type. */
const MAX_EXTENSION_LENGTH = 8;

/** Attachment names come from protocol data, so never trust them to be set. */
function safeName(name: string): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  return trimmed || "Attachment";
}

/** Uppercase extension used as the fallback subtitle, e.g. `PDF`. */
function extensionOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  const extension = base.slice(dot + 1);
  return extension.length <= MAX_EXTENSION_LENGTH
    ? extension.toUpperCase()
    : "";
}

/**
 * One attached file shown above a user message or inside a side panel: a
 * rounded chip with a kind icon plate, a single-line ellipsized file name and
 * an optional subtitle. `onOpen` adds the trailing "Open" pill, `onRemove`
 * adds a close button, and `onPreview` (when neither `onOpen` nor `onRemove`
 * is present) makes the whole chip a preview button.
 */
export function AttachmentCard({
  attachment,
  onOpen,
  onPreview,
  onRemove,
  compact = false,
}: AttachmentCardProps): ReactElement {
  const name = safeName(attachment.name);
  const icon = KIND_ICONS[attachment.kind] ?? "file";
  const subtitle = (attachment.subtitle?.trim() || extensionOf(name)).trim();
  const docKind = classifyDocumentKind(name);

  const cardBody = (
    <>
      <span className="attachment-card__plate" aria-hidden="true">
        <Icon name={icon} size={compact ? 14 : 17} />
      </span>

      <span className="attachment-card__body">
        <span className="attachment-card__name" dir="auto" title={name}>
          {name}
        </span>
        {!compact && subtitle ? (
          <span className="attachment-card__subtitle" title={subtitle}>
            {subtitle}
          </span>
        ) : null}
      </span>
    </>
  );

  if (onPreview && !onOpen && !onRemove) {
    return (
      <button
        type="button"
        className={`attachment-card attachment-card--clickable${compact ? " attachment-card--compact" : ""}`}
        data-attachment-id={attachment.id}
        data-doc-kind={docKind?.kind}
        aria-label={`Preview ${name}`}
        title={`Preview ${name}`}
        onClick={onPreview}
      >
        {cardBody}
      </button>
    );
  }

  return (
    <div
      className={`attachment-card${compact ? " attachment-card--compact" : ""}`}
      data-attachment-id={attachment.id}
      data-doc-kind={docKind?.kind}
    >
      {cardBody}

      {onOpen ? (
        <button
          type="button"
          className="attachment-card__open"
          aria-label={`Open ${name}`}
          title={`Open ${name}`}
          onClick={onOpen}
        >
          Open
          <Icon name="chevron-down" size={12} />
        </button>
      ) : null}

      {onRemove ? (
        <button
          type="button"
          className="attachment-card__remove"
          aria-label={`Remove ${name}`}
          title={`Remove ${name}`}
          onClick={onRemove}
        >
          <Icon name="x" size={14} />
        </button>
      ) : null}
    </div>
  );
}
