import { useEffect, useId, useRef, useState } from "react";
import { resetMemory, setThreadMemoryMode } from "../../lib/api/interactions";
import type { ThreadMemoryMode } from "../../lib/protocol/ThreadMemoryMode";
import { Icon } from "../icons";
import "./interaction-dialogs.css";

export interface MemoriesDialogProps {
  open: boolean;
  threadId: string | null;
  memoryMode: ThreadMemoryMode;
  connected: boolean;
  onMemoryModeChanged(threadId: string, mode: ThreadMemoryMode): void;
  onClose(): void;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return msg;
  }
  return String(err);
}

export function MemoriesDialog({
  open,
  threadId,
  memoryMode,
  connected,
  onMemoryModeChanged,
  onClose,
}: MemoriesDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const activeThreadIdRef = useRef(threadId);
  activeThreadIdRef.current = threadId;
  const mountedRef = useRef(true);
  const sessionRef = useRef(0);
  const savingModeRef = useRef(false);
  const resettingRef = useRef(false);
  const pointerDownOnBackdropRef = useRef(false);

  const [savingMode, setSavingMode] = useState(false);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const titleId = useId();
  const modeSectionId = useId();
  const resetSectionId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    sessionRef.current += 1;
    savingModeRef.current = false;
    resettingRef.current = false;
    setSavingMode(false);
    setConfirmingReset(false);
    setResetting(false);
    pointerDownOnBackdropRef.current = false;

    if (open) {
      setStatusMessage(null);
      setError(null);
    }

    const dialog = dialogRef.current;
    if (dialog) {
      if (open && !dialog.open) {
        dialog.showModal();
      } else if (!open && dialog.open) {
        dialog.close();
      }
    }

    return () => {
      sessionRef.current += 1;
    };
  }, [open, threadId]);

  useEffect(() => {
    if (open) {
      closeButtonRef.current?.focus();
    }
  }, [open]);

  const handleSelectMode = async (nextMode: ThreadMemoryMode) => {
    if (!connected || !threadId || savingMode || savingModeRef.current) return;
    if (nextMode === memoryMode) return;

    const session = sessionRef.current;
    const targetThreadId = threadId;
    savingModeRef.current = true;
    setSavingMode(true);
    setError(null);
    setStatusMessage(null);

    try {
      await setThreadMemoryMode({ threadId: targetThreadId, mode: nextMode });
      if (
        !mountedRef.current ||
        session !== sessionRef.current ||
        activeThreadIdRef.current !== targetThreadId
      ) {
        return;
      }
      onMemoryModeChanged(targetThreadId, nextMode);
    } catch (err) {
      if (
        !mountedRef.current ||
        session !== sessionRef.current ||
        activeThreadIdRef.current !== targetThreadId
      ) {
        return;
      }
      setError(errorMessage(err) || "Failed to update chat memory mode.");
    } finally {
      if (
        mountedRef.current &&
        session === sessionRef.current &&
        activeThreadIdRef.current === targetThreadId
      ) {
        savingModeRef.current = false;
        setSavingMode(false);
      }
    }
  };

  const handleConfirmReset = async () => {
    if (!connected || resetting || resettingRef.current) return;

    const session = sessionRef.current;
    const originThreadId = activeThreadIdRef.current;
    resettingRef.current = true;
    setResetting(true);
    setError(null);
    setStatusMessage(null);

    try {
      await resetMemory();
      if (
        !mountedRef.current ||
        session !== sessionRef.current ||
        activeThreadIdRef.current !== originThreadId
      ) {
        return;
      }
      setConfirmingReset(false);
      setStatusMessage("All memories have been reset.");
    } catch (err) {
      if (
        !mountedRef.current ||
        session !== sessionRef.current ||
        activeThreadIdRef.current !== originThreadId
      ) {
        return;
      }
      setError(errorMessage(err) || "Failed to reset stored memories.");
    } finally {
      if (
        mountedRef.current &&
        session === sessionRef.current &&
        activeThreadIdRef.current === originThreadId
      ) {
        resettingRef.current = false;
        setResetting(false);
      }
    }
  };

  const modeToggleDisabled = !connected || !threadId || savingMode;

  return (
    <dialog
      ref={dialogRef}
      className="interaction-dialog"
      aria-labelledby={titleId}
      onClose={() => {
        if (openRef.current) onClose();
      }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => {
        pointerDownOnBackdropRef.current =
          event.button === 0 && event.target === dialogRef.current;
      }}
      onPointerCancel={() => {
        pointerDownOnBackdropRef.current = false;
      }}
      onClick={(event) => {
        const startedOnBackdrop = pointerDownOnBackdropRef.current;
        pointerDownOnBackdropRef.current = false;
        if (startedOnBackdrop && event.target === dialogRef.current) onClose();
      }}
    >
      <div className="interaction-dialog__shell">
        <header className="interaction-dialog__header">
          <div className="interaction-dialog__header-main">
            <h2 id={titleId} className="interaction-dialog__title">
              Memories
            </h2>
          </div>
          <div className="interaction-dialog__header-actions">
            <button
              ref={closeButtonRef}
              type="button"
              className="interaction-dialog__close"
              onClick={onClose}
              aria-label="Close memories dialog"
              title="Close"
            >
              <Icon name="x" size={16} />
            </button>
          </div>
        </header>

        <div className="interaction-dialog__body">
          {!connected && (
            <div className="interaction-dialog__alert interaction-dialog__alert--warning" role="status">
              <Icon name="info" size={14} />
              <div className="interaction-dialog__alert-content">
                Connect to the engine to manage chat memory settings.
              </div>
            </div>
          )}

          <section className="interaction-dialog__section" aria-labelledby={modeSectionId}>
            <div className="interaction-dialog__section-header">
              <h3 id={modeSectionId} className="interaction-dialog__section-title">
                Current chat memory mode
              </h3>
              <p className="interaction-dialog__muted">
                Choose whether Codex reads and saves memories during this conversation.
              </p>
            </div>

            <div
              className="interaction-dialog__segmented"
              role="group"
              aria-labelledby={modeSectionId}
            >
              <button
                type="button"
                className={`interaction-dialog__segment${
                  memoryMode === "enabled" ? " interaction-dialog__segment--active" : ""
                }`}
                aria-pressed={memoryMode === "enabled"}
                disabled={modeToggleDisabled}
                onClick={() => void handleSelectMode("enabled")}
              >
                Enabled
              </button>
              <button
                type="button"
                className={`interaction-dialog__segment${
                  memoryMode === "disabled" ? " interaction-dialog__segment--active" : ""
                }`}
                aria-pressed={memoryMode === "disabled"}
                disabled={modeToggleDisabled}
                onClick={() => void handleSelectMode("disabled")}
              >
                Disabled
              </button>
            </div>

            {!threadId && (
              <p className="interaction-dialog__muted">
                Start or select a chat to configure its memory mode.
              </p>
            )}
          </section>

          <section className="interaction-dialog__section" aria-labelledby={resetSectionId}>
            <div className="interaction-dialog__section-header">
              <h3 id={resetSectionId} className="interaction-dialog__section-title">
                Reset stored memories
              </h3>
              <p className="interaction-dialog__muted">
                Permanently clear learned memories saved across all conversations.
              </p>
            </div>

            {!confirmingReset ? (
              <button
                type="button"
                className="interaction-dialog__btn interaction-dialog__btn--danger"
                disabled={!connected || resetting}
                onClick={() => {
                  setConfirmingReset(true);
                  setError(null);
                  setStatusMessage(null);
                }}
              >
                Reset all memories
              </button>
            ) : (
              <div className="interaction-dialog__confirm" role="region" aria-label="Confirm memory reset">
                <p className="interaction-dialog__confirm-text">
                  Are you sure? This clears learned memories across conversations.
                </p>
                <div className="interaction-dialog__confirm-actions">
                  <button
                    type="button"
                    className="interaction-dialog__btn interaction-dialog__btn--secondary interaction-dialog__btn--compact"
                    disabled={resetting}
                    onClick={() => setConfirmingReset(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="interaction-dialog__btn interaction-dialog__btn--danger-solid interaction-dialog__btn--compact"
                    disabled={!connected || resetting}
                    onClick={() => void handleConfirmReset()}
                  >
                    {resetting ? "Resetting…" : "Confirm reset"}
                  </button>
                </div>
              </div>
            )}
          </section>

          {statusMessage && (
            <div className="interaction-dialog__alert interaction-dialog__alert--success" role="status">
              <Icon name="check" size={14} />
              <div className="interaction-dialog__alert-content">{statusMessage}</div>
            </div>
          )}

          {error && (
            <div className="interaction-dialog__alert interaction-dialog__alert--error" role="alert">
              <Icon name="alert" size={14} />
              <div className="interaction-dialog__alert-content">{error}</div>
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}
