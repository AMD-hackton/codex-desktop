import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  readMemoryStatus,
  readThreadMemory,
  resetMemory,
  setThreadMemoryMode,
} from "../../lib/api/interactions";
import { isUnsupportedMethodError } from "../../lib/api/tasks";
import type { ThreadMemoryMode } from "../../lib/protocol/ThreadMemoryMode";
import { Icon } from "../icons";
import "./interaction-dialogs.css";

const MEMORY_MODE_STORAGE_KEY = "codex.desktop.memoryMode.v1";

// Tracks threads whose memory mode has been explicitly confirmed with the
// engine during this app session so restarts never treat default "enabled"
// UI state as confirmed.
const confirmedMemoryThreads = new Map<string, ThreadMemoryMode>();

interface MemoryStatusView {
  v2ConsolidatedThreads: number | null;
  v2Ready: boolean | null;
}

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

function isThreadMemoryMode(value: unknown): value is ThreadMemoryMode {
  return value === "enabled" || value === "disabled";
}

function readStoredMemoryModes(): Record<string, ThreadMemoryMode> {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {};
    const raw = window.localStorage.getItem(MEMORY_MODE_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, ThreadMemoryMode> = Object.create(null) as Record<
      string,
      ThreadMemoryMode
    >;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (isThreadMemoryMode(value)) {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function readStoredMemoryMode(threadId: string | null): ThreadMemoryMode | null {
  if (!threadId) return null;
  const map = readStoredMemoryModes();
  return Object.prototype.hasOwnProperty.call(map, threadId) ? map[threadId] : null;
}

function writeStoredMemoryMode(threadId: string, mode: ThreadMemoryMode): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    const map = readStoredMemoryModes();
    map[threadId] = mode;
    window.localStorage.setItem(MEMORY_MODE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or private-mode failures; UI hint is best-effort.
  }
}

function extractMemorySummary(response: unknown): string | null {
  if (!response || typeof response !== "object") return null;
  const record = response as Record<string, unknown>;
  const raw =
    typeof record.memorySummary === "string"
      ? record.memorySummary
      : typeof record.summary === "string"
        ? record.summary
        : null;
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractMemoryStatus(response: unknown): MemoryStatusView | null {
  if (!response || typeof response !== "object") return null;
  const record = response as Record<string, unknown>;
  const count =
    typeof record.v2ConsolidatedThreads === "number" &&
    Number.isFinite(record.v2ConsolidatedThreads)
      ? record.v2ConsolidatedThreads
      : null;
  const ready = typeof record.v2Ready === "boolean" ? record.v2Ready : null;
  if (count === null && ready === null) return null;
  return { v2ConsolidatedThreads: count, v2Ready: ready };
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
  const summarySeqRef = useRef(0);
  const statusSeqRef = useRef(0);
  const savingModeRef = useRef(false);
  const resettingRef = useRef(false);
  const pointerDownOnBackdropRef = useRef(false);

  const [hintedMode, setHintedMode] = useState<ThreadMemoryMode | null>(() =>
    readStoredMemoryMode(threadId),
  );
  const [confirmedMode, setConfirmedMode] = useState<ThreadMemoryMode | null>(null);
  const [modeConfirmed, setModeConfirmed] = useState<boolean>(false);
  const [savingMode, setSavingMode] = useState(false);

  const [memorySummary, setMemorySummary] = useState<string | null>(null);
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [summaryUnsupported, setSummaryUnsupported] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const [memoryStatus, setMemoryStatus] = useState<MemoryStatusView | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [statusUnsupported, setStatusUnsupported] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [confirmingReset, setConfirmingReset] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const titleId = useId();
  const modeSectionId = useId();
  const summarySectionId = useId();
  const statusSectionId = useId();
  const resetSectionId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadMemorySummary = useCallback(async (targetThreadId: string, session: number) => {
    const seq = ++summarySeqRef.current;
    setLoadingSummary(true);
    setSummaryError(null);
    setSummaryUnsupported(false);

    try {
      const response = await readThreadMemory({ threadId: targetThreadId });
      if (
        !mountedRef.current ||
        session !== sessionRef.current ||
        seq !== summarySeqRef.current ||
        activeThreadIdRef.current !== targetThreadId
      ) {
        return;
      }
      setMemorySummary(extractMemorySummary(response));
    } catch (err) {
      if (
        !mountedRef.current ||
        session !== sessionRef.current ||
        seq !== summarySeqRef.current ||
        activeThreadIdRef.current !== targetThreadId
      ) {
        return;
      }
      setMemorySummary(null);
      if (isUnsupportedMethodError(err)) {
        setSummaryUnsupported(true);
      } else {
        setSummaryError(errorMessage(err) || "Failed to read thread memory summary.");
      }
    } finally {
      if (
        mountedRef.current &&
        session === sessionRef.current &&
        seq === summarySeqRef.current &&
        activeThreadIdRef.current === targetThreadId
      ) {
        setLoadingSummary(false);
      }
    }
  }, []);

  const loadMemoryStatus = useCallback(async (session: number) => {
    const seq = ++statusSeqRef.current;
    setLoadingStatus(true);
    setStatusError(null);
    setStatusUnsupported(false);

    try {
      const response = await readMemoryStatus();
      if (
        !mountedRef.current ||
        session !== sessionRef.current ||
        seq !== statusSeqRef.current
      ) {
        return;
      }
      setMemoryStatus(extractMemoryStatus(response));
    } catch (err) {
      if (
        !mountedRef.current ||
        session !== sessionRef.current ||
        seq !== statusSeqRef.current
      ) {
        return;
      }
      setMemoryStatus(null);
      if (isUnsupportedMethodError(err)) {
        setStatusUnsupported(true);
      } else {
        setStatusError(errorMessage(err) || "Failed to read memory status.");
      }
    } finally {
      if (
        mountedRef.current &&
        session === sessionRef.current &&
        seq === statusSeqRef.current
      ) {
        setLoadingStatus(false);
      }
    }
  }, []);

  useEffect(() => {
    sessionRef.current += 1;
    summarySeqRef.current += 1;
    statusSeqRef.current += 1;
    const session = sessionRef.current;
    savingModeRef.current = false;
    resettingRef.current = false;
    setSavingMode(false);
    setConfirmingReset(false);
    setResetting(false);
    pointerDownOnBackdropRef.current = false;

    const dialog = dialogRef.current;
    if (dialog) {
      if (open && !dialog.open) {
        dialog.showModal();
      } else if (!open && dialog.open) {
        dialog.close();
      }
    }

    if (!open) {
      setLoadingSummary(false);
      setLoadingStatus(false);
      return () => {
        sessionRef.current += 1;
        summarySeqRef.current += 1;
        statusSeqRef.current += 1;
      };
    }

    if (!connected) {
      confirmedMemoryThreads.clear();
    }

    const stored = readStoredMemoryMode(threadId);
    const sessionConfirmedMode = threadId
      ? (confirmedMemoryThreads.get(threadId) ?? null)
      : null;
    setHintedMode(stored);
    setConfirmedMode(sessionConfirmedMode);
    setModeConfirmed(sessionConfirmedMode !== null);
    setMemorySummary(null);
    setSummaryUnsupported(false);
    setSummaryError(null);
    setLoadingSummary(false);
    setMemoryStatus(null);
    setStatusUnsupported(false);
    setStatusError(null);
    setLoadingStatus(false);
    setStatusMessage(null);
    setError(null);

    if (connected) {
      void loadMemoryStatus(session);
      if (threadId) {
        void loadMemorySummary(threadId, session);
      }
    }

    return () => {
      sessionRef.current += 1;
      summarySeqRef.current += 1;
      statusSeqRef.current += 1;
    };
  }, [open, threadId, connected, loadMemoryStatus, loadMemorySummary]);

  useEffect(() => {
    if (open) {
      closeButtonRef.current?.focus();
    }
  }, [open]);

  const effectiveMode: ThreadMemoryMode =
    modeConfirmed && confirmedMode ? confirmedMode : (hintedMode ?? memoryMode);

  const handleSelectMode = async (nextMode: ThreadMemoryMode) => {
    if (!connected || !threadId || savingMode || savingModeRef.current) return;
    if (modeConfirmed && nextMode === effectiveMode) return;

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
      writeStoredMemoryMode(targetThreadId, nextMode);
      confirmedMemoryThreads.set(targetThreadId, nextMode);
      setHintedMode(nextMode);
      setConfirmedMode(nextMode);
      setModeConfirmed(true);
      onMemoryModeChanged(targetThreadId, nextMode);
      setStatusMessage(
        nextMode === "enabled"
          ? "Memory enabled for this chat."
          : "Memory disabled for this chat.",
      );
      void loadMemorySummary(targetThreadId, session);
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
      void loadMemoryStatus(session);
      if (originThreadId) {
        void loadMemorySummary(originThreadId, session);
      }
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
                  effectiveMode === "enabled" ? " interaction-dialog__segment--active" : ""
                }`}
                aria-pressed={effectiveMode === "enabled"}
                disabled={modeToggleDisabled}
                onClick={() => void handleSelectMode("enabled")}
              >
                Enabled
              </button>
              <button
                type="button"
                className={`interaction-dialog__segment${
                  effectiveMode === "disabled" ? " interaction-dialog__segment--active" : ""
                }`}
                aria-pressed={effectiveMode === "disabled"}
                disabled={modeToggleDisabled}
                onClick={() => void handleSelectMode("disabled")}
              >
                Disabled
              </button>
            </div>

            {!threadId ? (
              <p className="interaction-dialog__muted">
                Start or select a chat to configure its memory mode.
              </p>
            ) : !modeConfirmed ? (
              <p className="interaction-dialog__muted">
                {hintedMode
                  ? `Showing last confirmed UI hint (${hintedMode}). Select a mode to confirm it with the engine.`
                  : "Select Enabled or Disabled to confirm this chat's memory mode with the engine."}
              </p>
            ) : null}
          </section>

          <section className="interaction-dialog__section" aria-labelledby={summarySectionId}>
            <div className="interaction-dialog__section-header">
              <h3 id={summarySectionId} className="interaction-dialog__section-title">
                Thread memory summary
              </h3>
            </div>
            {!connected ? (
              <p className="interaction-dialog__muted">
                Connect to the engine to load this chat&apos;s memory summary.
              </p>
            ) : !threadId ? (
              <p className="interaction-dialog__muted">
                Start or select a chat to inspect its memory summary.
              </p>
            ) : loadingSummary ? (
              <p className="interaction-dialog__muted" role="status" aria-live="polite">
                Loading memory summary…
              </p>
            ) : summaryUnsupported ? (
              <p className="interaction-dialog__muted">
                Memory summary reading is not supported by this engine version.
              </p>
            ) : summaryError ? (
              <div className="interaction-dialog__alert interaction-dialog__alert--warning" role="status">
                <Icon name="alert" size={14} />
                <div className="interaction-dialog__alert-content">{summaryError}</div>
              </div>
            ) : memorySummary ? (
              <div
                className="interaction-dialog__hook-card"
                style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontSize: "12.5px", lineHeight: 1.5 }}
              >
                {memorySummary}
              </div>
            ) : (
              <p className="interaction-dialog__muted">
                No memory summary is available for this chat.
              </p>
            )}
          </section>

          <section className="interaction-dialog__section" aria-labelledby={statusSectionId}>
            <div className="interaction-dialog__section-header">
              <h3 id={statusSectionId} className="interaction-dialog__section-title">
                Memory status
              </h3>
            </div>
            {!connected ? (
              <p className="interaction-dialog__muted">
                Connect to the engine to inspect memory consolidation status.
              </p>
            ) : loadingStatus ? (
              <p className="interaction-dialog__muted" role="status" aria-live="polite">
                Loading memory status…
              </p>
            ) : statusUnsupported ? (
              <p className="interaction-dialog__muted">
                Memory status reporting is not supported by this engine version.
              </p>
            ) : statusError ? (
              <div className="interaction-dialog__alert interaction-dialog__alert--warning" role="status">
                <Icon name="alert" size={14} />
                <div className="interaction-dialog__alert-content">{statusError}</div>
              </div>
            ) : memoryStatus ? (
              <div className="interaction-dialog__hook-card">
                <dl className="interaction-dialog__hook-meta">
                  <dt>Consolidated threads</dt>
                  <dd>
                    {memoryStatus.v2ConsolidatedThreads !== null
                      ? memoryStatus.v2ConsolidatedThreads
                      : "—"}
                  </dd>
                  <dt>V2 ready</dt>
                  <dd>
                    {memoryStatus.v2Ready === null ? (
                      "—"
                    ) : (
                      <span
                        className={`interaction-dialog__badge ${
                          memoryStatus.v2Ready
                            ? "interaction-dialog__badge--success"
                            : "interaction-dialog__badge--muted"
                        }`}
                      >
                        {memoryStatus.v2Ready ? "Ready" : "Not ready"}
                      </span>
                    )}
                  </dd>
                </dl>
              </div>
            ) : (
              <p className="interaction-dialog__muted">
                No memory status information available.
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
