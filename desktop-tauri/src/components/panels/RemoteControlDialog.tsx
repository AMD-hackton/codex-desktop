import { useCallback, useEffect, useId, useRef, useState, type ReactElement } from "react";
import {
  disableRemoteControl,
  enableRemoteControl,
  formatTimestampMsOrSec,
  listRemoteControlClients,
  readRemoteControlPairingStatus,
  readRemoteControlStatus,
  revokeRemoteControlClient,
  startRemoteControlPairing,
} from "../../lib/api/advanced";
import type { RemoteControlClient } from "../../lib/protocol/v2/RemoteControlClient";
import type { RemoteControlConnectionStatus } from "../../lib/protocol/v2/RemoteControlConnectionStatus";
import type { RemoteControlPairingStartResponse } from "../../lib/protocol/v2/RemoteControlPairingStartResponse";
import type { RemoteControlStatusReadResponse } from "../../lib/protocol/v2/RemoteControlStatusReadResponse";
import { Icon } from "../icons";
import "./advanced-dialogs.css";

export interface RemoteControlDialogProps {
  open: boolean;
  onClose: () => void;
  statusOverride?: RemoteControlStatusReadResponse | null;
  onStatusChange?: (status: RemoteControlStatusReadResponse) => void;
  allowRemoteControl?: boolean | null;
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

function statusBadgeClass(status: RemoteControlConnectionStatus | undefined): string {
  switch (status) {
    case "connected":
      return "advanced-dialog__badge advanced-dialog__badge--capitalize advanced-dialog__badge--success";
    case "connecting":
      return "advanced-dialog__badge advanced-dialog__badge--capitalize advanced-dialog__badge--warning";
    case "errored":
      return "advanced-dialog__badge advanced-dialog__badge--capitalize advanced-dialog__badge--danger";
    case "disabled":
    default:
      return "advanced-dialog__badge advanced-dialog__badge--capitalize advanced-dialog__badge--neutral";
  }
}

function formatOptionalField(value: string | null | undefined): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || "—";
}

function maskPairingCode(code: string): string {
  return code.replace(/[^\s-]/g, "•");
}

export function RemoteControlDialog({
  open,
  onClose,
  statusOverride = null,
  onStatusChange,
  allowRemoteControl = null,
}: RemoteControlDialogProps): ReactElement | null {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  const sessionRef = useRef(0);
  const statusSeqRef = useRef(0);
  const clientsSeqRef = useRef(0);
  const pairingSeqRef = useRef(0);
  const actionSeqRef = useRef(0);
  const lastClientsEnvIdRef = useRef<string | null>(null);
  const prevStatusOverrideRef = useRef<RemoteControlStatusReadResponse | null>(statusOverride);

  const pointerDownOnBackdropRef = useRef(false);
  const escapeClosingRef = useRef(false);
  const programmaticCloseRef = useRef(false);
  const escapeResetTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const [status, setStatus] = useState<RemoteControlStatusReadResponse | null>(
    statusOverride ?? null,
  );
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [confirmEnable, setConfirmEnable] = useState(false);
  const [togglingStatus, setTogglingStatus] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [pairing, setPairing] = useState<RemoteControlPairingStartResponse | null>(null);
  const [startingPairing, setStartingPairing] = useState(false);
  const [checkingPairing, setCheckingPairing] = useState(false);
  const [pairingClaimed, setPairingClaimed] = useState<boolean | null>(null);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<"pairing" | "manual" | null>(null);
  const [showCodes, setShowCodes] = useState(false);

  const [clients, setClients] = useState<RemoteControlClient[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingClients, setLoadingClients] = useState(false);
  const [loadingMoreClients, setLoadingMoreClients] = useState(false);
  const [clientsError, setClientsError] = useState<string | null>(null);
  const [confirmingClientId, setConfirmingClientId] = useState<string | null>(null);
  const [revokingClientId, setRevokingClientId] = useState<string | null>(null);

  const titleId = useId();
  const statusSectionId = useId();
  const pairingSectionId = useId();
  const clientsSectionId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionRef.current += 1;
      statusSeqRef.current += 1;
      clientsSeqRef.current += 1;
      pairingSeqRef.current += 1;
      actionSeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (escapeResetTimerRef.current !== null) {
        window.clearTimeout(escapeResetTimerRef.current);
        escapeResetTimerRef.current = null;
      }
    };
  }, []);

  const fetchClients = useCallback(async (environmentId: string, cursor?: string | null) => {
    const trimmedEnv = environmentId.trim();
    if (!trimmedEnv) {
      lastClientsEnvIdRef.current = null;
      setClients([]);
      setNextCursor(null);
      setClientsError(null);
      return;
    }

    const session = sessionRef.current;
    const seq = ++clientsSeqRef.current;
    lastClientsEnvIdRef.current = trimmedEnv;
    const appending = Boolean(cursor);

    if (appending) {
      setLoadingMoreClients(true);
    } else {
      setLoadingClients(true);
    }
    setClientsError(null);

    try {
      const response = await listRemoteControlClients({
        environmentId: trimmedEnv,
        cursor: cursor ?? undefined,
      });
      if (!mountedRef.current || session !== sessionRef.current || seq !== clientsSeqRef.current) {
        return;
      }
      const incoming = Array.isArray(response?.data) ? response.data : [];
      setClients((prev) => (appending ? [...prev, ...incoming] : incoming));
      setNextCursor(response?.nextCursor ?? null);
    } catch (err) {
      if (!mountedRef.current || session !== sessionRef.current || seq !== clientsSeqRef.current) {
        return;
      }
      setClientsError(errorMessage(err) || "Failed to load paired clients.");
    } finally {
      if (mountedRef.current && session === sessionRef.current && seq === clientsSeqRef.current) {
        setLoadingClients(false);
        setLoadingMoreClients(false);
      }
    }
  }, []);

  const refreshAll = useCallback(
    async (fallbackStatus: RemoteControlStatusReadResponse | null) => {
      const session = sessionRef.current;
      const seq = ++statusSeqRef.current;
      setLoadingStatus(true);
      setStatusError(null);

      let resolvedStatus: RemoteControlStatusReadResponse | null = fallbackStatus;
      try {
        const nextStatus = await readRemoteControlStatus();
        if (!mountedRef.current || session !== sessionRef.current || seq !== statusSeqRef.current) {
          return;
        }
        resolvedStatus = nextStatus;
        setStatus(nextStatus);
        onStatusChangeRef.current?.(nextStatus);
      } catch (err) {
        if (!mountedRef.current || session !== sessionRef.current || seq !== statusSeqRef.current) {
          return;
        }
        setStatusError(errorMessage(err) || "Failed to read remote control status.");
      } finally {
        if (mountedRef.current && session === sessionRef.current && seq === statusSeqRef.current) {
          setLoadingStatus(false);
        }
      }

      if (!mountedRef.current || session !== sessionRef.current) return;

      const envId = resolvedStatus?.environmentId?.trim() ?? "";
      if (envId) {
        await fetchClients(envId);
      } else {
        lastClientsEnvIdRef.current = null;
        setClients([]);
        setNextCursor(null);
        setClientsError(null);
      }
    },
    [fetchClients],
  );

  // Lifecycle effect: manage <dialog> modal state, reset transient state, and load status/clients.
  useEffect(() => {
    sessionRef.current += 1;
    statusSeqRef.current += 1;
    clientsSeqRef.current += 1;
    pairingSeqRef.current += 1;
    actionSeqRef.current += 1;
    pointerDownOnBackdropRef.current = false;
    escapeClosingRef.current = false;

    const dialog = dialogRef.current;

    if (!open) {
      if (dialog) {
        if (typeof dialog.close === "function") {
          if (dialog.open) {
            programmaticCloseRef.current = true;
            dialog.close();
          }
        } else {
          dialog.removeAttribute("open");
        }
      }
      return () => {
        sessionRef.current += 1;
      };
    }

    if (dialog) {
      programmaticCloseRef.current = false;
      if (typeof dialog.showModal === "function") {
        if (!dialog.open) dialog.showModal();
      } else {
        dialog.setAttribute("open", "");
      }
    }

    const initial = prevStatusOverrideRef.current ?? null;
    setStatus(initial);
    setLoadingStatus(false);
    setConfirmEnable(false);
    setTogglingStatus(false);
    setStatusError(null);
    setPairing(null);
    setStartingPairing(false);
    setCheckingPairing(false);
    setPairingClaimed(null);
    setPairingError(null);
    setCopiedKey(null);
    setShowCodes(false);
    setClients([]);
    setNextCursor(null);
    setLoadingClients(false);
    setLoadingMoreClients(false);
    setClientsError(null);
    setConfirmingClientId(null);
    setRevokingClientId(null);
    lastClientsEnvIdRef.current = null;

    void refreshAll(initial);
    closeButtonRef.current?.focus();

    return () => {
      sessionRef.current += 1;
      statusSeqRef.current += 1;
      clientsSeqRef.current += 1;
      pairingSeqRef.current += 1;
      actionSeqRef.current += 1;
      if (dialog) {
        if (typeof dialog.close === "function") {
          if (dialog.open) {
            programmaticCloseRef.current = true;
            dialog.close();
          }
        } else {
          dialog.removeAttribute("open");
        }
      }
    };
  }, [open, refreshAll]);

  // Sync live status updates pushed from server notifications via `statusOverride`.
  useEffect(() => {
    const prev = prevStatusOverrideRef.current;
    prevStatusOverrideRef.current = statusOverride;
    if (!open || !statusOverride || prev === statusOverride) return;

    setStatus(statusOverride);
    if (statusOverride.status !== "disabled" && statusOverride.status !== "errored") {
      setConfirmEnable(false);
    }
    if (statusOverride.status === "disabled") {
      setPairing(null);
      setPairingClaimed(null);
      setPairingError(null);
      setShowCodes(false);
      setConfirmingClientId(null);
    }
    const nextEnvId = statusOverride.environmentId?.trim() ?? "";
    if (nextEnvId && nextEnvId !== lastClientsEnvIdRef.current) {
      void fetchClients(nextEnvId);
    } else if (!nextEnvId) {
      lastClientsEnvIdRef.current = null;
      setClients([]);
      setNextCursor(null);
    }
  }, [open, statusOverride, fetchClients]);

  // Reliable Escape handling across both native <dialog> browsers and jsdom.
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      escapeClosingRef.current = true;
      if (escapeResetTimerRef.current !== null) {
        window.clearTimeout(escapeResetTimerRef.current);
      }
      escapeResetTimerRef.current = window.setTimeout(() => {
        escapeClosingRef.current = false;
        escapeResetTimerRef.current = null;
      }, 50);
      onCloseRef.current();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open]);

  if (!open) {
    return null;
  }

  const policyBlocked = allowRemoteControl === false;
  const activeEnvId = status?.environmentId?.trim() || pairing?.environmentId?.trim() || "";
  const currentState = status?.status ?? "disabled";
  const isDisabledState = currentState === "disabled";
  const isErroredState = currentState === "errored";
  const canPair = Boolean(status) && !isDisabledState && !policyBlocked;

  const handleToggleRemoteControl = async (enable: boolean) => {
    if (togglingStatus || (enable && policyBlocked)) return;
    const session = sessionRef.current;
    const seq = ++actionSeqRef.current;
    setTogglingStatus(true);
    setStatusError(null);

    try {
      const nextStatus = enable
        ? await enableRemoteControl({})
        : await disableRemoteControl();
      if (!mountedRef.current || session !== sessionRef.current || seq !== actionSeqRef.current) {
        return;
      }
      setStatus(nextStatus);
      setConfirmEnable(false);
      onStatusChangeRef.current?.(nextStatus);
      if (nextStatus.status === "disabled") {
        setPairing(null);
        setPairingClaimed(null);
        setPairingError(null);
        setShowCodes(false);
        setConfirmingClientId(null);
      }
      const nextEnv = nextStatus.environmentId?.trim() ?? "";
      if (nextEnv) {
        void fetchClients(nextEnv);
      } else {
        lastClientsEnvIdRef.current = null;
        setClients([]);
        setNextCursor(null);
      }
    } catch (err) {
      if (!mountedRef.current || session !== sessionRef.current || seq !== actionSeqRef.current) {
        return;
      }
      setConfirmEnable(false);
      setStatusError(
        errorMessage(err) ||
          (enable ? "Failed to enable remote control." : "Failed to disable remote control."),
      );
    } finally {
      if (mountedRef.current && session === sessionRef.current && seq === actionSeqRef.current) {
        setTogglingStatus(false);
      }
    }
  };

  const handleStartPairing = async () => {
    if (startingPairing || !canPair) return;
    const session = sessionRef.current;
    const seq = ++pairingSeqRef.current;
    setStartingPairing(true);
    setPairingError(null);
    setPairingClaimed(null);
    setCopiedKey(null);
    setShowCodes(false);

    try {
      const res = await startRemoteControlPairing({ manualCode: true });
      if (!mountedRef.current || session !== sessionRef.current || seq !== pairingSeqRef.current) {
        return;
      }
      setPairing(res);
    } catch (err) {
      if (!mountedRef.current || session !== sessionRef.current || seq !== pairingSeqRef.current) {
        return;
      }
      setPairingError(errorMessage(err) || "Failed to start remote control pairing.");
    } finally {
      if (mountedRef.current && session === sessionRef.current && seq === pairingSeqRef.current) {
        setStartingPairing(false);
      }
    }
  };

  const handleRefreshPairingStatus = async () => {
    if (!pairing || checkingPairing) return;
    const session = sessionRef.current;
    const seq = ++pairingSeqRef.current;
    setCheckingPairing(true);
    setPairingError(null);

    try {
      // Backend accepts strictly one of pairingCode or manualPairingCode.
      const res = await readRemoteControlPairingStatus({ pairingCode: pairing.pairingCode });
      if (!mountedRef.current || session !== sessionRef.current || seq !== pairingSeqRef.current) {
        return;
      }
      setPairingClaimed(res.claimed);
      if (res.claimed && activeEnvId) {
        void fetchClients(activeEnvId);
      }
    } catch (err) {
      if (!mountedRef.current || session !== sessionRef.current || seq !== pairingSeqRef.current) {
        return;
      }
      setPairingError(errorMessage(err) || "Failed to check pairing status.");
    } finally {
      if (mountedRef.current && session === sessionRef.current && seq === pairingSeqRef.current) {
        setCheckingPairing(false);
      }
    }
  };

  const handleCopyCode = async (kind: "pairing" | "manual", value: string) => {
    try {
      await navigator.clipboard?.writeText(value);
      if (!mountedRef.current) return;
      setCopiedKey(kind);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) {
          setCopiedKey(null);
        }
        copyTimerRef.current = null;
      }, 2000);
    } catch {
      // Ignore clipboard failures in environments without clipboard permissions.
    }
  };

  const handleConfirmRevoke = async (clientId: string) => {
    if (!activeEnvId || revokingClientId) return;
    const session = sessionRef.current;
    const seq = ++actionSeqRef.current;
    setRevokingClientId(clientId);
    setClientsError(null);

    try {
      await revokeRemoteControlClient({
        environmentId: activeEnvId,
        clientId,
      });
      if (!mountedRef.current || session !== sessionRef.current || seq !== actionSeqRef.current) {
        return;
      }
      setConfirmingClientId(null);
      await fetchClients(activeEnvId);
    } catch (err) {
      if (!mountedRef.current || session !== sessionRef.current || seq !== actionSeqRef.current) {
        return;
      }
      setClientsError(errorMessage(err) || "Failed to revoke paired client.");
    } finally {
      if (mountedRef.current && session === sessionRef.current && seq === actionSeqRef.current) {
        setRevokingClientId(null);
      }
    }
  };

  return (
    <dialog
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="advanced-dialog"
      onClose={() => {
        if (dialogRef.current?.open) return;
        if (programmaticCloseRef.current) {
          programmaticCloseRef.current = false;
          return;
        }
        if (openRef.current) onCloseRef.current();
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (escapeClosingRef.current) {
          escapeClosingRef.current = false;
          return;
        }
        onCloseRef.current();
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
        if (startedOnBackdrop && event.target === dialogRef.current) {
          onCloseRef.current();
        }
      }}
    >
      <div className="advanced-dialog__shell">
        <header className="advanced-dialog__header">
          <div className="advanced-dialog__header-main">
            <Icon name="link" size={16} />
            <h2 id={titleId} className="advanced-dialog__title">
              Remote Control
            </h2>
            <span className={statusBadgeClass(status?.status)} data-status={currentState}>
              {currentState}
            </span>
          </div>
          <div className="advanced-dialog__header-actions">
            <button
              type="button"
              className="advanced-dialog__btn advanced-dialog__btn--secondary advanced-dialog__btn--compact"
              onClick={() => void refreshAll(status)}
              disabled={loadingStatus || togglingStatus}
            >
              <Icon name="refresh" size={13} />
              <span>{loadingStatus ? "Refreshing…" : "Refresh"}</span>
            </button>
            <button
              ref={closeButtonRef}
              type="button"
              className="advanced-dialog__close"
              onClick={onClose}
              aria-label="Close remote control dialog"
              title="Close"
            >
              <Icon name="x" size={16} />
            </button>
          </div>
        </header>

        <div className="advanced-dialog__body">
          {policyBlocked && (
            <div
              className="advanced-dialog__alert advanced-dialog__alert--warning"
              role="status"
            >
              <Icon name="shield" size={14} />
              <div className="advanced-dialog__alert-content">
                Remote control is disabled by managed organization policy.
              </div>
            </div>
          )}

          <section className="advanced-dialog__section" aria-labelledby={statusSectionId}>
            <div className="advanced-dialog__section-header">
              <div className="advanced-dialog__section-title-group">
                <h3 id={statusSectionId} className="advanced-dialog__section-title">
                  Connection Status
                </h3>
              </div>
              <div className="advanced-dialog__section-actions">
                {isDisabledState ? (
                  !confirmEnable && (
                    <button
                      type="button"
                      className="advanced-dialog__btn advanced-dialog__btn--primary advanced-dialog__btn--compact"
                      disabled={togglingStatus || policyBlocked}
                      title={
                        policyBlocked
                          ? "Remote control is disabled by managed organization policy."
                          : undefined
                      }
                      onClick={() => {
                        setConfirmEnable(true);
                        setStatusError(null);
                      }}
                    >
                      {togglingStatus ? "Enabling…" : "Enable remote control"}
                    </button>
                  )
                ) : (
                  <>
                    {isErroredState && !confirmEnable && (
                      <button
                        type="button"
                        className="advanced-dialog__btn advanced-dialog__btn--primary advanced-dialog__btn--compact"
                        disabled={togglingStatus || policyBlocked}
                        title={
                          policyBlocked
                            ? "Remote control is disabled by managed organization policy."
                            : undefined
                        }
                        onClick={() => {
                          setConfirmEnable(true);
                          setStatusError(null);
                        }}
                      >
                        {togglingStatus ? "Connecting…" : "Retry enable"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="advanced-dialog__btn advanced-dialog__btn--danger advanced-dialog__btn--compact"
                      disabled={togglingStatus}
                      onClick={() => void handleToggleRemoteControl(false)}
                    >
                      {togglingStatus ? "Disabling…" : "Disable remote control"}
                    </button>
                  </>
                )}
              </div>
            </div>

            {confirmEnable && !policyBlocked && (isDisabledState || isErroredState) && (
              <div
                className="advanced-dialog__alert advanced-dialog__alert--warning"
                role="region"
                aria-label="Confirm enabling remote control"
              >
                <Icon name="shield" size={14} />
                <div className="advanced-dialog__alert-content">
                  <p className="advanced-dialog__confirm-text">
                    Paired remote devices can send prompts and act in your workspace on this
                    computer.
                  </p>
                  <div className="advanced-dialog__confirm-actions">
                    <button
                      type="button"
                      className="advanced-dialog__btn advanced-dialog__btn--secondary advanced-dialog__btn--compact"
                      disabled={togglingStatus}
                      onClick={() => setConfirmEnable(false)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="advanced-dialog__btn advanced-dialog__btn--primary advanced-dialog__btn--compact"
                      disabled={togglingStatus || policyBlocked}
                      onClick={() => void handleToggleRemoteControl(true)}
                    >
                      {togglingStatus ? "Enabling…" : "Confirm enable"}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {statusError && (
              <div className="advanced-dialog__alert advanced-dialog__alert--error" role="alert">
                <Icon name="alert" size={14} />
                <div className="advanced-dialog__alert-content">{statusError}</div>
              </div>
            )}

            <div className="advanced-dialog__card">
              <dl className="advanced-dialog__kv">
                <dt>Status</dt>
                <dd>
                  <span className={statusBadgeClass(status?.status)}>{currentState}</span>
                </dd>
                <dt>Server name</dt>
                <dd>{formatOptionalField(status?.serverName)}</dd>
                <dt>Installation ID</dt>
                <dd>
                  <code className="advanced-dialog__code">
                    {formatOptionalField(status?.installationId)}
                  </code>
                </dd>
                <dt>Environment ID</dt>
                <dd>
                  <code className="advanced-dialog__code">
                    {formatOptionalField(status?.environmentId)}
                  </code>
                </dd>
              </dl>
            </div>
          </section>

          <section className="advanced-dialog__section" aria-labelledby={pairingSectionId}>
            <div className="advanced-dialog__section-header">
              <div className="advanced-dialog__section-title-group">
                <h3 id={pairingSectionId} className="advanced-dialog__section-title">
                  Device Pairing
                </h3>
              </div>
              <div className="advanced-dialog__section-actions">
                <button
                  type="button"
                  className="advanced-dialog__btn advanced-dialog__btn--primary advanced-dialog__btn--compact"
                  disabled={!canPair || startingPairing || togglingStatus}
                  title={
                    policyBlocked
                      ? "Remote control is disabled by managed organization policy."
                      : undefined
                  }
                  onClick={() => void handleStartPairing()}
                >
                  {startingPairing ? "Starting pairing…" : "Start pairing"}
                </button>
              </div>
            </div>

            {!canPair && (
              <p className="advanced-dialog__muted">
                {policyBlocked
                  ? "Device pairing is unavailable while remote control is disabled by policy."
                  : "Enable remote control to generate a pairing code for another device."}
              </p>
            )}

            {pairingError && (
              <div className="advanced-dialog__alert advanced-dialog__alert--error" role="alert">
                <Icon name="alert" size={14} />
                <div className="advanced-dialog__alert-content">{pairingError}</div>
              </div>
            )}

            {pairing && (
              <div className="advanced-dialog__card advanced-dialog__card--highlighted">
                <div className="advanced-dialog__card-header">
                  <h4 className="advanced-dialog__card-title">Active Pairing Session</h4>
                  <div className="advanced-dialog__section-actions">
                    {pairingClaimed !== null && (
                      <span
                        className={`advanced-dialog__badge ${
                          pairingClaimed
                            ? "advanced-dialog__badge--success"
                            : "advanced-dialog__badge--warning"
                        }`}
                      >
                        {pairingClaimed ? "Claimed" : "Pending claim"}
                      </span>
                    )}
                    <button
                      type="button"
                      className="advanced-dialog__btn advanced-dialog__btn--secondary advanced-dialog__btn--compact"
                      aria-label={showCodes ? "Hide code" : "Show code"}
                      aria-pressed={showCodes}
                      onClick={() => setShowCodes((prev) => !prev)}
                    >
                      {showCodes ? "Hide code" : "Show code"}
                    </button>
                    <button
                      type="button"
                      className="advanced-dialog__btn advanced-dialog__btn--secondary advanced-dialog__btn--compact"
                      disabled={checkingPairing}
                      onClick={() => void handleRefreshPairingStatus()}
                    >
                      <Icon name="refresh" size={12} />
                      <span>
                        {checkingPairing ? "Checking…" : "Refresh pairing status"}
                      </span>
                    </button>
                  </div>
                </div>

                <dl className="advanced-dialog__kv">
                  <dt>Pairing code</dt>
                  <dd>
                    <code className="advanced-dialog__pairing-code">
                      {showCodes ? pairing.pairingCode : maskPairingCode(pairing.pairingCode)}
                    </code>
                    <button
                      type="button"
                      className="advanced-dialog__btn advanced-dialog__btn--secondary advanced-dialog__btn--compact"
                      aria-label="Copy pairing code"
                      title="Copy pairing code"
                      onClick={() => void handleCopyCode("pairing", pairing.pairingCode)}
                    >
                      <Icon name={copiedKey === "pairing" ? "check" : "copy"} size={12} />
                      <span>{copiedKey === "pairing" ? "Copied" : "Copy"}</span>
                    </button>
                  </dd>

                  {pairing.manualPairingCode && (
                    <>
                      <dt>Manual code</dt>
                      <dd>
                        <code className="advanced-dialog__pairing-code">
                          {showCodes
                            ? pairing.manualPairingCode
                            : maskPairingCode(pairing.manualPairingCode)}
                        </code>
                        <button
                          type="button"
                          className="advanced-dialog__btn advanced-dialog__btn--secondary advanced-dialog__btn--compact"
                          aria-label="Copy manual pairing code"
                          title="Copy manual pairing code"
                          onClick={() =>
                            void handleCopyCode("manual", pairing.manualPairingCode ?? "")
                          }
                        >
                          <Icon name={copiedKey === "manual" ? "check" : "copy"} size={12} />
                          <span>{copiedKey === "manual" ? "Copied" : "Copy"}</span>
                        </button>
                      </dd>
                    </>
                  )}

                  <dt>Environment ID</dt>
                  <dd>
                    <code className="advanced-dialog__code">{pairing.environmentId}</code>
                  </dd>

                  <dt>Expires at</dt>
                  <dd>{formatTimestampMsOrSec(pairing.expiresAt)}</dd>
                </dl>
              </div>
            )}
          </section>

          <section className="advanced-dialog__section" aria-labelledby={clientsSectionId}>
            <div className="advanced-dialog__section-header">
              <div className="advanced-dialog__section-title-group">
                <h3 id={clientsSectionId} className="advanced-dialog__section-title">
                  Paired Clients
                </h3>
                <span className="advanced-dialog__badge advanced-dialog__badge--neutral">
                  {clients.length}
                </span>
              </div>
              <div className="advanced-dialog__section-actions">
                <button
                  type="button"
                  className="advanced-dialog__btn advanced-dialog__btn--secondary advanced-dialog__btn--compact"
                  disabled={!activeEnvId || loadingClients}
                  onClick={() => void fetchClients(activeEnvId)}
                >
                  <Icon name="refresh" size={12} />
                  <span>{loadingClients ? "Loading…" : "Refresh clients"}</span>
                </button>
              </div>
            </div>

            {status?.status === "disabled" && (
              <p className="advanced-dialog__muted">Remote control is currently disabled.</p>
            )}

            {clientsError && (
              <div className="advanced-dialog__alert advanced-dialog__alert--error" role="alert">
                <Icon name="alert" size={14} />
                <div className="advanced-dialog__alert-content">{clientsError}</div>
              </div>
            )}

            {!activeEnvId ? (
              <div className="advanced-dialog__empty">
                <Icon name="monitor" size={18} />
                <p className="advanced-dialog__empty-title">No environment assigned</p>
                <p className="advanced-dialog__muted">
                  {policyBlocked
                    ? "Managed organization policy prevents enabling remote control."
                    : "Enable remote control to assign an environment ID and inspect paired devices."}
                </p>
              </div>
            ) : loadingClients && clients.length === 0 ? (
              <p className="advanced-dialog__muted" role="status" aria-live="polite">
                Loading paired clients…
              </p>
            ) : clients.length === 0 ? (
              <div className="advanced-dialog__empty">
                <Icon name="shield" size={18} />
                <p className="advanced-dialog__empty-title">No paired clients</p>
                <p className="advanced-dialog__muted">
                  Start a pairing session above to connect a remote client.
                </p>
              </div>
            ) : (
              <>
                <ul className="advanced-dialog__client-list">
                  {clients.map((client) => {
                    const clientName = client.displayName?.trim() || client.clientId;
                    const isConfirming = confirmingClientId === client.clientId;
                    const isRevoking = revokingClientId === client.clientId;

                    return (
                      <li key={client.clientId} className="advanced-dialog__client-card">
                        <div className="advanced-dialog__client-top">
                          <h4 className="advanced-dialog__client-name">{clientName}</h4>
                          {!isConfirming && (
                            <button
                              type="button"
                              className="advanced-dialog__btn advanced-dialog__btn--danger advanced-dialog__btn--compact"
                              aria-label={`Revoke ${clientName}`}
                              disabled={Boolean(revokingClientId)}
                              onClick={() => {
                                setConfirmingClientId(client.clientId);
                                setClientsError(null);
                              }}
                            >
                              <span>Revoke</span>
                            </button>
                          )}
                        </div>

                        <dl className="advanced-dialog__kv">
                          <dt>Client ID</dt>
                          <dd>
                            <code className="advanced-dialog__code">{client.clientId}</code>
                          </dd>
                          <dt>Device type</dt>
                          <dd>{formatOptionalField(client.deviceType)}</dd>
                          <dt>Platform</dt>
                          <dd>{formatOptionalField(client.platform)}</dd>
                          <dt>OS version</dt>
                          <dd>{formatOptionalField(client.osVersion)}</dd>
                          <dt>Device model</dt>
                          <dd>{formatOptionalField(client.deviceModel)}</dd>
                          <dt>App version</dt>
                          <dd>{formatOptionalField(client.appVersion)}</dd>
                          <dt>Last seen</dt>
                          <dd>{formatTimestampMsOrSec(client.lastSeenAt)}</dd>
                        </dl>

                        {isConfirming && (
                          <div
                            className="advanced-dialog__confirm"
                            role="region"
                            aria-label={`Confirm revoking ${clientName}`}
                          >
                            <p className="advanced-dialog__confirm-text">
                              Revoke access for <strong>{clientName}</strong>? This client will
                              need to pair again to reconnect.
                            </p>
                            <div className="advanced-dialog__confirm-actions">
                              <button
                                type="button"
                                className="advanced-dialog__btn advanced-dialog__btn--secondary advanced-dialog__btn--compact"
                                disabled={isRevoking}
                                onClick={() => setConfirmingClientId(null)}
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                className="advanced-dialog__btn advanced-dialog__btn--danger-solid advanced-dialog__btn--compact"
                                disabled={isRevoking}
                                onClick={() => void handleConfirmRevoke(client.clientId)}
                              >
                                {isRevoking ? "Revoking…" : "Confirm revoke"}
                              </button>
                            </div>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>

                {nextCursor && (
                  <div className="advanced-dialog__section-actions">
                    <button
                      type="button"
                      className="advanced-dialog__btn advanced-dialog__btn--secondary advanced-dialog__btn--compact"
                      disabled={loadingMoreClients}
                      onClick={() => void fetchClients(activeEnvId, nextCursor)}
                    >
                      {loadingMoreClients ? "Loading more…" : "Load more clients"}
                    </button>
                  </div>
                )}
              </>
            )}
          </section>
        </div>

        <footer className="advanced-dialog__footer">
          <button
            type="button"
            className="advanced-dialog__btn advanced-dialog__btn--secondary"
            onClick={onClose}
          >
            Close
          </button>
        </footer>
      </div>
    </dialog>
  );
}
