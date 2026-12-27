import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Icon } from "../icons";
import "./message-actions.css";

export type UserPromptActionsProps = {
  promptText: string;
  turnId?: string | null;
  turnsFromEnd?: number;
  busy?: boolean;
  onReusePrompt?(promptText: string): void;
  onRollbackTurn?(info: { turnId: string; turnsFromEnd: number }): void | Promise<void>;
};

const COPY_FEEDBACK_MS = 1200;
const ERROR_FEEDBACK_MS = 3000;

/**
 * Compact action bar rendered beneath completed user messages.
 * Uses `aria-label="Prompt actions"` so assistant `Message actions` groups remain unique.
 */
export function UserPromptActions({
  promptText,
  turnId = null,
  turnsFromEnd,
  busy = false,
  onReusePrompt,
  onRollbackTurn,
}: UserPromptActionsProps): ReactElement | null {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [confirmingRollback, setConfirmingRollback] = useState(false);

  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);
  const copyErrorTimerRef = useRef<number | null>(null);
  const rollbackTriggerRef = useRef<HTMLButtonElement | null>(null);
  const confirmButtonRef = useRef<HTMLButtonElement | null>(null);
  const transitionRef = useRef<"to-confirm" | "to-normal" | null>(null);

  const hasPromptText = promptText.trim().length > 0;
  const hasReuseTarget = Boolean(onReusePrompt && hasPromptText);
  const canReuse = !busy && Boolean(onReusePrompt && hasPromptText);
  const hasRollbackTarget = Boolean(turnId && turnsFromEnd && turnsFromEnd >= 1 && onRollbackTurn);
  const canRollback = Boolean(hasRollbackTarget && !busy);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (copyErrorTimerRef.current !== null) {
        window.clearTimeout(copyErrorTimerRef.current);
      }
    };
  }, []);

  const prevTargetRef = useRef({ turnId, turnsFromEnd });
  useEffect(() => {
    const targetChanged =
      prevTargetRef.current.turnId !== turnId ||
      prevTargetRef.current.turnsFromEnd !== turnsFromEnd;
    prevTargetRef.current = { turnId, turnsFromEnd };
    if (targetChanged || !canRollback) {
      transitionRef.current = null;
      setConfirmingRollback(false);
    }
  }, [canRollback, turnId, turnsFromEnd]);

  useEffect(() => {
    if (transitionRef.current === "to-confirm" && confirmingRollback) {
      transitionRef.current = null;
      confirmButtonRef.current?.focus({ preventScroll: true });
    } else if (transitionRef.current === "to-normal" && !confirmingRollback) {
      transitionRef.current = null;
      rollbackTriggerRef.current?.focus({ preventScroll: true });
    }
  }, [confirmingRollback]);

  if (!hasPromptText && !hasReuseTarget && !hasRollbackTarget) {
    return null;
  }

  function showBriefCopyError(message: string): void {
    setCopied(false);
    setCopyError(message);
    if (copyErrorTimerRef.current !== null) {
      window.clearTimeout(copyErrorTimerRef.current);
    }
    copyErrorTimerRef.current = window.setTimeout(() => {
      copyErrorTimerRef.current = null;
      if (mountedRef.current) {
        setCopyError(null);
      }
    }, ERROR_FEEDBACK_MS);
  }

  function handleCopy(): void {
    if (!hasPromptText) return;
    const seq = ++copySeqRef.current;
    if (copyErrorTimerRef.current !== null) {
      window.clearTimeout(copyErrorTimerRef.current);
      copyErrorTimerRef.current = null;
    }
    setCopyError(null);

    try {
      const clipboard = navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== "function") {
        showBriefCopyError("Clipboard unavailable.");
        return;
      }

      void clipboard.writeText(promptText).then(
        () => {
          if (!mountedRef.current || copySeqRef.current !== seq) return;
          setCopyError(null);
          setCopied(true);
          if (copyTimerRef.current !== null) {
            window.clearTimeout(copyTimerRef.current);
          }
          copyTimerRef.current = window.setTimeout(() => {
            copyTimerRef.current = null;
            if (mountedRef.current) {
              setCopied(false);
            }
          }, COPY_FEEDBACK_MS);
        },
        () => {
          if (!mountedRef.current || copySeqRef.current !== seq) return;
          showBriefCopyError("Failed to copy to clipboard.");
        },
      );
    } catch {
      showBriefCopyError("Failed to copy to clipboard.");
    }
  }

  function handleCancelRollback(): void {
    transitionRef.current = "to-normal";
    setConfirmingRollback(false);
  }

  function handleConfirmRollback(): void {
    if (!canRollback || !turnId || !turnsFromEnd || !onRollbackTurn) return;
    setConfirmingRollback(false);
    void Promise.resolve(onRollbackTurn({ turnId, turnsFromEnd })).catch(() => undefined);
  }

  return (
    <div
      className={`prompt-actions${confirmingRollback ? " prompt-actions--confirming" : ""}`}
      role="group"
      aria-label="Prompt actions"
      onKeyDown={(event) => {
        if (confirmingRollback && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          handleCancelRollback();
        }
      }}
    >
      {hasPromptText ? (
        <button
          type="button"
          className={`prompt-actions__button${copied ? " prompt-actions__button--copied" : ""}`}
          aria-label="Copy prompt"
          title="Copy prompt"
          onClick={handleCopy}
        >
          <Icon name={copied ? "check" : "copy"} size={13} />
        </button>
      ) : null}

      {hasReuseTarget && onReusePrompt ? (
        <button
          type="button"
          className="prompt-actions__button"
          aria-label="Reuse prompt"
          title="Reuse prompt"
          disabled={busy || !canReuse}
          onClick={() => {
            if (!canReuse) return;
            onReusePrompt(promptText);
          }}
        >
          <Icon name="new-chat" size={13} />
        </button>
      ) : null}

      {hasRollbackTarget ? (
        confirmingRollback && canRollback ? (
          <div className="prompt-actions__confirm">
            <button
              ref={confirmButtonRef}
              type="button"
              className="prompt-actions__confirm-btn prompt-actions__confirm-btn--danger"
              disabled={!canRollback}
              onClick={handleConfirmRollback}
            >
              Confirm rollback
            </button>
            <button
              type="button"
              className="prompt-actions__confirm-btn"
              onClick={handleCancelRollback}
            >
              Cancel
            </button>
          </div>
        ) : (
          <button
            ref={rollbackTriggerRef}
            type="button"
            className="prompt-actions__button"
            aria-label="Rollback from here"
            title="Rollback from here"
            disabled={!canRollback}
            onClick={() => {
              if (!canRollback) return;
              transitionRef.current = "to-confirm";
              setConfirmingRollback(true);
            }}
          >
            <Icon name="history-cycle" size={13} />
          </button>
        )
      ) : null}

      {copyError ? (
        <span className="message-actions__error" role="status" aria-live="polite">
          {copyError}
        </span>
      ) : null}

      <span className="visually-hidden" role="status" aria-live="polite">
        {copied ? "Copied" : ""}
      </span>
    </div>
  );
}
