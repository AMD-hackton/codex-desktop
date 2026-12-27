import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type { ComposerAttachment, ComposerAttachmentKind } from "../../lib/api/attachments";
import type { QueuedTurnMessage } from "../../lib/turnQueue";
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
  skill: "sparkle",
};

export interface ComposerInputProps {
  disabled?: boolean;
  running?: boolean;
  busy?: boolean;
  readOnly?: boolean;
  placeholder?: string;
  value?: string;
  onChange?(value: string): void;
  onSubmit(value: string): void;
  onStop?(): void;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  onSelectionChange?(caret: number): void;
  canSteer?: boolean;
  onSteer?(value: string): void;
  onQueue?(value: string): void;
  queuedMessages?: ReadonlyArray<QueuedTurnMessage>;
  onSteerQueued?(id: string): void;
  onSendQueuedNow?(id: string): void;
  onEditQueued?(id: string): void;
  onRemoveQueued?(id: string): void;
  /** Collaboration mode badge (e.g. Plan mode), mounted after permissionSlot. */
  modePillSlot?: ReactNode;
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
  externalDragOver?: boolean;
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
  readOnly = false,
  placeholder = "Work with Codex",
  value,
  onChange,
  onSubmit,
  onStop,
  textareaRef: externalTextareaRef,
  onSelectionChange,
  canSteer = false,
  onSteer,
  onQueue,
  queuedMessages,
  onSteerQueued,
  onSendQueuedNow,
  onEditQueued,
  onRemoveQueued,
  modePillSlot,
  permissionSlot,
  modelSlot,
  statusSlot,
  popup,
  attachments,
  onRemoveAttachment,
  onAttachFiles,
  externalDragOver = false,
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
  const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const setTextareaRef = useCallback(
    (node: HTMLTextAreaElement | null) => {
      internalTextareaRef.current = node;
      if (externalTextareaRef) {
        (externalTextareaRef as { current: HTMLTextAreaElement | null }).current = node;
      }
    },
    [externalTextareaRef],
  );
  // WKWebView reports `isComposing === false` on the Enter that commits a
  // composition, so track the lifecycle explicitly as well.
  const composing = useRef(false);
  const composedAt = useRef(0);

  useLayoutEffect(() => {
    const textarea = internalTextareaRef.current;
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
    if (readOnly) return;
    if (!isControlled) setInternalValue(next);
    onChange?.(next);
  };

  const hasAttachments = (attachments?.length ?? 0) > 0;
  const hasSubmittableContent = text.trim().length > 0 || hasAttachments;

  const submit = () => {
    const trimmed = text.trim();
    if ((!trimmed && !hasAttachments) || disabled || busy || readOnly || running) return;
    onSubmit(trimmed);
    if (!isControlled) setInternalValue("");
  };

  const steer = () => {
    const trimmed = text.trim();
    if ((!trimmed && !hasAttachments) || disabled || busy || readOnly || !running || !canSteer || !onSteer) {
      return;
    }
    onSteer(trimmed);
    if (!isControlled) setInternalValue("");
  };

  const queue = () => {
    const trimmed = text.trim();
    if ((!trimmed && !hasAttachments) || disabled || busy || readOnly || !running || !onQueue) {
      return;
    }
    onQueue(trimmed);
    if (!isControlled) setInternalValue("");
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (disabled || busy || readOnly || !onAttachFiles) return;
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
    if (disabled || busy || readOnly || !onAttachFiles) return;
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
    if (disabled || busy || readOnly || !onAttachFiles) return;
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    event.preventDefault();
    onAttachFiles(Array.from(files));
  };

  const sendDisabled = disabled || busy || readOnly || running || !hasSubmittableContent;
  const attachDisabled = disabled || busy || readOnly || !onToggleAttachMenu;
  const micDisabled = disabled || busy || readOnly || !onToggleDictation;

  return (
    <div
      className={`composer${(dragOver || externalDragOver) && !disabled && !busy && !readOnly ? " composer--dragover" : ""}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {attachMenuSlot}

      {queuedMessages && queuedMessages.length > 0 ? (
        <div className="composer-queue">
          <div className="composer-queue__header">
            <span>Queued ({queuedMessages.length})</span>
          </div>
          <div
            className="composer-queue__list"
            role="list"
            aria-label="Queued follow-up messages"
          >
            {queuedMessages.map((item) => {
              const previewText = item.text.trim();
              const attachmentCount = item.attachments.length;
              return (
                <div key={item.id} className="composer-queue__item" role="listitem">
                  <div className="composer-queue__body">
                    <span
                      className={`composer-queue__text${previewText ? "" : " composer-queue__text--muted"}`}
                      title={previewText || undefined}
                    >
                      {previewText || "(Attachment only)"}
                    </span>
                    {attachmentCount > 0 ? (
                      <span className="composer-queue__meta">
                        {attachmentCount === 1
                          ? "1 attachment"
                          : `${attachmentCount} attachments`}
                      </span>
                    ) : null}
                  </div>
                  <div className="composer-queue__actions">
                    {running && canSteer && onSteerQueued ? (
                      <button
                        type="button"
                        className="composer-queue__btn composer-queue__btn--accent"
                        aria-label="Steer queued message"
                        title="Steer active turn with this message"
                        disabled={disabled || busy || readOnly}
                        onClick={() => onSteerQueued(item.id)}
                      >
                        Steer
                      </button>
                    ) : null}
                    {!running && onSendQueuedNow ? (
                      <button
                        type="button"
                        className="composer-queue__btn composer-queue__btn--accent"
                        aria-label="Send queued message"
                        title="Send now"
                        disabled={disabled || busy || readOnly}
                        onClick={() => onSendQueuedNow(item.id)}
                      >
                        Send
                      </button>
                    ) : null}
                    {onEditQueued ? (
                      <button
                        type="button"
                        className="composer-queue__btn"
                        aria-label="Edit queued message"
                        title="Edit queued message"
                        disabled={disabled || busy || readOnly}
                        onClick={() => onEditQueued(item.id)}
                      >
                        Edit
                      </button>
                    ) : null}
                    {onRemoveQueued ? (
                      <button
                        type="button"
                        className="composer-queue__btn composer-queue__btn--remove"
                        aria-label="Remove queued message"
                        title="Remove queued message"
                        onClick={() => onRemoveQueued(item.id)}
                      >
                        <Icon name="x" size={12} />
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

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
                  disabled={disabled || busy || readOnly}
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
        ref={setTextareaRef}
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
        readOnly={readOnly}
        aria-readonly={readOnly || undefined}
        rows={1}
        onChange={(event) => {
          updateText(event.target.value);
          onSelectionChange?.(event.target.selectionStart ?? event.target.value.length);
        }}
        onSelect={(event) => {
          onSelectionChange?.(
            event.currentTarget.selectionStart ?? event.currentTarget.value.length,
          );
        }}
        onKeyUp={(event) => {
          onSelectionChange?.(
            event.currentTarget.selectionStart ?? event.currentTarget.value.length,
          );
        }}
        onClick={(event) => {
          onSelectionChange?.(
            event.currentTarget.selectionStart ?? event.currentTarget.value.length,
          );
        }}
        onPaste={handlePaste}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
          composedAt.current = performance.now();
        }}
        onBlur={() => {
          composing.current = false;
        }}
        onKeyDown={(event) => {
          if (event.defaultPrevented) return;
          if (event.key !== "Enter" || event.shiftKey) return;
          if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
          // WebKit fires compositionend before keydown, so a timestamp is the
          // only reliable signal that this Enter committed a composition.
          if (performance.now() - composedAt.current < IME_ENTER_GRACE_MS) return;
          if (disabled || busy || readOnly || !hasSubmittableContent) return;
          if (running) {
            if ((event.ctrlKey || event.metaKey || event.altKey) && onQueue) {
              event.preventDefault();
              queue();
            } else if (canSteer && onSteer) {
              event.preventDefault();
              steer();
            } else if (onQueue) {
              event.preventDefault();
              queue();
            }
            return;
          }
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

        {modePillSlot}

        <span className="composer-spacer" aria-hidden="true" />

        {statusSlot}
        {modelSlot}

        <div className="composer-actions">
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

          {running && hasSubmittableContent && canSteer && onSteer ? (
            <button
              type="button"
              className="composer-action-pill composer-steer-btn"
              aria-label="Steer active turn"
              title="Steer active turn (Enter)"
              disabled={disabled || busy || readOnly}
              onClick={steer}
            >
              Steer
            </button>
          ) : null}

          {running && hasSubmittableContent && onQueue ? (
            <button
              type="button"
              className="composer-action-pill composer-queue-btn"
              aria-label="Queue follow-up"
              title="Queue follow-up (Ctrl/Cmd+Enter)"
              disabled={disabled || busy || readOnly}
              onClick={queue}
            >
              Queue
            </button>
          ) : null}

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
    </div>
  );
}
