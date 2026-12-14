import {
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type { ComposerAttachment, ComposerAttachmentKind } from "../../lib/api/attachments";
import { Icon, type IconName } from "../icons";
import "./composer.css";

const MAX_HEIGHT = 200;

/** Window after `compositionend` during which Enter still belongs to the IME. */
const IME_ENTER_GRACE_MS = 60;

const ATTACHMENT_KIND_ICONS: Record<ComposerAttachmentKind, IconName> = {
  image: "image",
  pdf: "file",
  doc: "file",
  code: "code",
  other: "file",
};

export interface ComposerInputProps {
  disabled?: boolean;
  running?: boolean;
  busy?: boolean;
  placeholder?: string;
  value?: string;
  onChange?(value: string): void;
  onSubmit(value: string): void;
  onStop?(): void;
  /** Permission picker ("Approve for me"), mounted on the toolbar. */
  permissionSlot?: ReactNode;
  /** Model + effort trigger, mounted at the right of the toolbar. */
  modelSlot?: ReactNode;
  /** Small status indicator (e.g. a spinner), rendered before the model slot. */
  statusSlot?: ReactNode;
  /** ARIA wiring for an autocomplete popover anchored to the textarea. */
  popup?: {
    role?: string;
    expanded?: boolean;
    controls?: string;
    activeDescendant?: string;
  };
  attachments?: readonly ComposerAttachment[];
  onRemoveAttachment?(id: string): void;
  onAttachFiles?(files: File[]): void;
  attachButtonRef?: RefObject<HTMLButtonElement | null>;
  attachMenuOpen?: boolean;
  onToggleAttachMenu?(): void;
  attachMenuSlot?: ReactNode;
  dictating?: boolean;
  dictationInterim?: string;
  dictationError?: string | null;
  onDismissDictationError?(): void;
  onToggleDictation?(): void;
  inputLabel?: string;
  sendLabel?: string;
  stopLabel?: string;
  attachLabel?: string;
  dictateLabel?: string;
  stopDictateLabel?: string;
  attachedListLabel?: string;
}

export function ComposerInput({
  disabled = false,
  running = false,
  busy = false,
  placeholder = "Work with Codex",
  value,
  onChange,
  onSubmit,
  onStop,
  permissionSlot,
  modelSlot,
  statusSlot,
  popup,
  attachments,
  onRemoveAttachment,
  onAttachFiles,
  attachButtonRef,
  attachMenuOpen = false,
  onToggleAttachMenu,
  attachMenuSlot,
  dictating = false,
  dictationInterim = "",
  dictationError = null,
  onDismissDictationError,
  onToggleDictation,
  inputLabel = "Message input",
  sendLabel = "Send message",
  stopLabel = "Stop generating",
  attachLabel = "Attach",
  dictateLabel = "Dictate",
  stopDictateLabel = "Stop dictation",
  attachedListLabel = "Attached files",
}: ComposerInputProps) {
  const isControlled = value !== undefined;
  const [internalValue, setInternalValue] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const text = isControlled ? value : internalValue;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  // WKWebView reports `isComposing === false` on the Enter that commits a
  // composition, so track the lifecycle explicitly as well.
  const composing = useRef(false);
  const composedAt = useRef(0);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    const resize = () => {
      textarea.style.height = "auto";
      const nextHeight = Math.min(textarea.scrollHeight, MAX_HEIGHT);
      textarea.style.height = `${nextHeight}px`;
      textarea.style.overflowY = textarea.scrollHeight > MAX_HEIGHT ? "auto" : "hidden";
    };

    resize();
    // The composer also changes width when a panel opens, which fires no window
    // resize event; observe the box itself.
    const observer = new ResizeObserver(resize);
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [text]);

  const updateText = (next: string) => {
    if (!isControlled) setInternalValue(next);
    onChange?.(next);
  };

  const hasAttachments = (attachments?.length ?? 0) > 0;
  const hasSubmittableContent = text.trim().length > 0 || hasAttachments;

  const submit = () => {
    const trimmed = text.trim();
    if ((!trimmed && !hasAttachments) || disabled || busy || running) return;
    onSubmit(trimmed);
    if (!isControlled) setInternalValue("");
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (disabled || busy || !onAttachFiles) return;
    const items = event.clipboardData?.items;
    if (!items || items.length === 0) return;

    const imageFiles: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item && item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }

    if (imageFiles.length > 0) {
      event.preventDefault();
      onAttachFiles(imageFiles);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (disabled || busy || !onAttachFiles) return;
    const types = event.dataTransfer?.types;
    if (!types || !Array.from(types).includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!dragOver) setDragOver(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    setDragOver(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    setDragOver(false);
    if (disabled || busy || !onAttachFiles) return;
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    event.preventDefault();
    onAttachFiles(Array.from(files));
  };

  const sendDisabled = disabled || busy || running || !hasSubmittableContent;
  const attachDisabled = disabled || busy || !onToggleAttachMenu;
  const micDisabled = disabled || busy || !onToggleDictation;

  return (
    <div
      className={`composer${dragOver && !disabled && !busy ? " composer--dragover" : ""}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {attachMenuSlot}

      {attachments && attachments.length > 0 ? (
        <div className="composer-attachments" role="list" aria-label={attachedListLabel}>
          {attachments.map((attachment) => (
            <div key={attachment.id} className="composer-attachment-chip" role="listitem">
              {attachment.previewUrl ? (
                <img
                  className="composer-attachment-chip__thumb"
                  src={attachment.previewUrl}
                  alt=""
                />
              ) : (
                <span className="composer-attachment-chip__icon" aria-hidden="true">
                  <Icon name={ATTACHMENT_KIND_ICONS[attachment.kind] ?? "file"} size={14} />
                </span>
              )}
              <span className="composer-attachment-chip__meta">
                <span className="composer-attachment-chip__name" title={attachment.name}>
                  {attachment.name}
                </span>
                {attachment.subtitle ? (
                  <span
                    className="composer-attachment-chip__subtitle"
                    title={attachment.subtitle}
                  >
                    {attachment.subtitle}
                  </span>
                ) : null}
              </span>
              {onRemoveAttachment ? (
                <button
                  type="button"
                  className="composer-attachment-chip__remove"
                  aria-label={`Remove ${attachment.name}`}
                  title={`Remove ${attachment.name}`}
                  onClick={() => onRemoveAttachment(attachment.id)}
                >
                  <Icon name="x" size={12} />
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      <textarea
        ref={textareaRef}
        className="composer-textarea"
        value={text}
        placeholder={placeholder}
        aria-label={inputLabel}
        aria-keyshortcuts="Enter"
        role={popup?.role}
        aria-expanded={popup?.role ? popup.expanded : undefined}
        aria-controls={popup?.controls}
        aria-activedescendant={popup?.activeDescendant}
        aria-autocomplete={popup?.role === "combobox" ? "list" : undefined}
        disabled={disabled}
        rows={1}
        onChange={(event) => updateText(event.target.value)}
        onPaste={handlePaste}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
          composedAt.current = performance.now();
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey) return;
          if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
          // WebKit fires compositionend before keydown, so a timestamp is the
          // only reliable signal that this Enter committed a composition.
          if (performance.now() - composedAt.current < IME_ENTER_GRACE_MS) return;
          // While a turn is running Enter must stay a newline, not a second send.
          if (running || busy || disabled) return;
          if (!hasSubmittableContent) return;
          event.preventDefault();
          submit();
        }}
      />

      {dictating ? (
        <div className="composer-dictation-bar" role="status" aria-live="polite">
          <span className="composer-dictation-dot" aria-hidden="true" />
          <span className="composer-dictation-bar__text">
            Listening…
            {dictationInterim ? (
              <span className="composer-dictation-bar__interim">{dictationInterim}</span>
            ) : null}
          </span>
        </div>
      ) : dictationError ? (
        <div className="composer-dictation-bar composer-dictation-bar--error" role="alert">
          <Icon name="alert" size={14} />
          <span className="composer-dictation-bar__text">{dictationError}</span>
          {onDismissDictationError ? (
            <button
              type="button"
              className="composer-dictation-bar__dismiss"
              aria-label="Dismiss dictation error"
              title="Dismiss dictation error"
              onClick={onDismissDictationError}
            >
              <Icon name="x" size={12} />
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="composer-toolbar">
        <button
          ref={attachButtonRef}
          type="button"
          className="composer-icon composer-attach"
          aria-label={attachLabel}
          aria-haspopup="dialog"
          aria-expanded={Boolean(attachMenuOpen)}
          title="Attach files"
          disabled={attachDisabled}
          onClick={onToggleAttachMenu}
        >
          <Icon name="plus" size={17} />
        </button>

        {permissionSlot ?? (
          <button
            type="button"
            className="composer-permission"
            disabled
          >
            Approve for me
          </button>
        )}

        <span className="composer-spacer" aria-hidden="true" />

        {statusSlot}
        {modelSlot}

        <button
          type="button"
          className={`composer-icon composer-mic${dictating ? " composer-mic--recording" : ""}`}
          aria-label={dictating ? stopDictateLabel : dictateLabel}
          aria-pressed={Boolean(dictating)}
          title={dictating ? stopDictateLabel : dictateLabel}
          disabled={micDisabled}
          onClick={onToggleDictation}
        >
          <Icon name="mic" size={15} />
        </button>

        {running && onStop ? (
          <button
            type="button"
            className="composer-send composer-send-stop"
            aria-label={stopLabel}
            title={stopLabel}
            onClick={() => onStop()}
          >
            <Icon name="stop" size={13} />
          </button>
        ) : (
          <button
            type="button"
            className="composer-send"
            aria-label={sendLabel}
            title={sendLabel}
            disabled={sendDisabled}
            onClick={submit}
          >
            <Icon name="arrow-up" size={16} />
          </button>
        )}
      </div>
    </div>
  );
}
