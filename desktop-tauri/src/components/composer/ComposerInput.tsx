import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "../icons";
import "./composer.css";

const MAX_HEIGHT = 200;

/** Window after `compositionend` during which Enter still belongs to the IME. */
const IME_ENTER_GRACE_MS = 60;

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
}: ComposerInputProps) {
  const isControlled = value !== undefined;
  const [internalValue, setInternalValue] = useState("");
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

  const submit = () => {
    const trimmed = text.trim();
    if (!trimmed || disabled || busy || running) return;
    onSubmit(trimmed);
    if (!isControlled) setInternalValue("");
  };

  const sendDisabled = disabled || busy || running || !text.trim();

  return (
    <div className="composer">
      <textarea
        ref={textareaRef}
        className="composer-textarea"
        value={text}
        placeholder={placeholder}
        aria-label="Message input"
        aria-keyshortcuts="Enter"
        role={popup?.role}
        aria-expanded={popup?.role ? popup.expanded : undefined}
        aria-controls={popup?.controls}
        aria-activedescendant={popup?.activeDescendant}
        aria-autocomplete={popup?.role === "combobox" ? "list" : undefined}
        disabled={disabled}
        rows={1}
        onChange={(event) => updateText(event.target.value)}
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
          if (!text.trim()) return;
          event.preventDefault();
          submit();
        }}
      />
      <div className="composer-toolbar">
        <button
          type="button"
          className="composer-icon composer-attach"
          aria-label="Attach"
          title="Attachments are not wired yet"
          disabled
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
          className="composer-icon composer-mic"
          aria-label="Dictate"
          title="Dictation is not wired yet"
          disabled
        >
          <Icon name="mic" size={15} />
        </button>

        {running && onStop ? (
          <button
            type="button"
            className="composer-send composer-send-stop"
            aria-label="Stop generating"
            title="Stop generating"
            onClick={() => onStop()}
          >
            <Icon name="stop" size={13} />
          </button>
        ) : (
          <button
            type="button"
            className="composer-send"
            aria-label="Send message"
            title="Send message"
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
