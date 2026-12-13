import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Icon } from "../icons";
import "./message-actions.css";

export type MessageActionsProps = {
  text: string;
};

/** How long the copy button keeps its confirmation icon before reverting. */
const COPY_FEEDBACK_MS = 1200;

/**
 * The quiet row of icon buttons under a finished agent answer. Copy is wired to
 * the clipboard; the other actions are deliberately inert and only mirror the
 * reference UI (like/dislike keep a pressed state, read-aloud/more do nothing).
 */
export function MessageActions({ text }: MessageActionsProps): ReactElement {
  const [copied, setCopied] = useState(false);
  const [vote, setVote] = useState<"up" | "down" | null>(null);
  const copyTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimer.current !== null) {
        window.clearTimeout(copyTimer.current);
      }
    },
    [],
  );

  function handleCopy(): void {
    try {
      const clipboard = navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== "function") return;

      void clipboard.writeText(text).then(
        () => {
          setCopied(true);
          if (copyTimer.current !== null) {
            window.clearTimeout(copyTimer.current);
          }
          copyTimer.current = window.setTimeout(() => {
            copyTimer.current = null;
            setCopied(false);
          }, COPY_FEEDBACK_MS);
        },
        () => {
          // Clipboard permission can be denied; stay quiet and keep the icon.
        },
      );
    } catch {
      // Accessing the clipboard can throw in restricted contexts; never surface it.
    }
  }

  return (
    <div className="message-actions" role="group" aria-label="Message actions">
      <button
        type="button"
        className={`message-actions__button${copied ? " message-actions__button--copied" : ""}`}
        aria-label="Copy"
        title="Copy"
        onClick={handleCopy}
      >
        <Icon name={copied ? "check" : "copy"} size={15} />
      </button>

      <button
        type="button"
        className="message-actions__button"
        aria-label="Good response"
        aria-pressed={vote === "up"}
        title="Good response"
        onClick={() => setVote((current) => (current === "up" ? null : "up"))}
      >
        <Icon name="thumb-up" size={15} />
      </button>

      <button
        type="button"
        className="message-actions__button"
        aria-label="Bad response"
        aria-pressed={vote === "down"}
        title="Bad response"
        onClick={() => setVote((current) => (current === "down" ? null : "down"))}
      >
        <Icon name="thumb-down" size={15} />
      </button>

      <button
        type="button"
        className="message-actions__button"
        aria-label="Read aloud"
        title="Read aloud (coming soon)"
        aria-disabled="true"
      >
        <Icon name="speaker" size={15} />
      </button>

      <button
        type="button"
        className="message-actions__button"
        aria-label="More actions"
        title="More actions (coming soon)"
        aria-disabled="true"
      >
        <Icon name="more" size={15} />
      </button>

      <span className="visually-hidden" role="status">
        {copied ? "Copied to clipboard" : ""}
      </span>
    </div>
  );
}
