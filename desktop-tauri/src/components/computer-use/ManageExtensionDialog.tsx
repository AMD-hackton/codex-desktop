import { useCallback, useEffect, useId, useRef, useState, type ReactElement } from "react";
import { openPath } from "../../lib/api/files";
import { joinHostPath, type BrowserConnectionTestResult } from "../../lib/computerUse";
import { browserBridgePort } from "../../lib/computerUseRuntimeAssets";
import { errorMessage } from "../../lib/plugins";
import { store } from "../../store/appStore";

export interface ManageExtensionDialogProps {
  open: boolean;
  browserLabel: string;
  extensionUrl: string;
  extensionDir: string;
  connectionResult: BrowserConnectionTestResult | null;
  testingConnection: boolean;
  onTestConnection: () => void | Promise<void>;
  policyLocked?: boolean;
  bridgePort?: number;
  codexHome?: string | null;
  onUninstall(): Promise<void>;
  onClose(): void;
}

type ConnectionStatusTone = "neutral" | "testing" | "connected" | "warning";

const COPY_FEEDBACK_MS = 1600;

/** Native modal dialog showing unpacked browser extension path, guide, live connection test, and uninstall action. */
export function ManageExtensionDialog({
  open,
  browserLabel,
  extensionUrl,
  extensionDir,
  connectionResult,
  testingConnection,
  onTestConnection,
  policyLocked = false,
  bridgePort,
  codexHome = null,
  onUninstall,
  onClose,
}: ManageExtensionDialogProps): ReactElement {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const busyRef = useRef(false);
  const openingGuideRef = useRef(false);
  const testingPropRef = useRef(testingConnection);
  const testingInFlightRef = useRef(false);
  const testingConnectionRef = useRef(testingConnection);
  if (testingPropRef.current && !testingConnection) {
    testingInFlightRef.current = false;
  }
  testingPropRef.current = testingConnection;
  testingConnectionRef.current = testingConnection || testingInFlightRef.current;
  const attemptRef = useRef(0);
  const guideAttemptRef = useRef(0);
  const testAttemptRef = useRef(0);
  const pathTimerRef = useRef<number | null>(null);
  const urlTimerRef = useRef<number | null>(null);

  const [busy, setBusy] = useState(false);
  const [openingGuide, setOpeningGuide] = useState(false);
  const [error, setError] = useState("");
  const [copiedPath, setCopiedPath] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const titleId = useId();
  const pathLabelId = useId();
  const guideLabelId = useId();
  const connectionLabelId = useId();

  const clearTimers = useCallback(() => {
    if (pathTimerRef.current !== null) {
      window.clearTimeout(pathTimerRef.current);
      pathTimerRef.current = null;
    }
    if (urlTimerRef.current !== null) {
      window.clearTimeout(urlTimerRef.current);
      urlTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      attemptRef.current += 1;
      guideAttemptRef.current += 1;
      testAttemptRef.current += 1;
      busyRef.current = false;
      openingGuideRef.current = false;
      testingInFlightRef.current = false;
      testingConnectionRef.current = false;
      clearTimers();
    };
  }, [clearTimers]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      attemptRef.current += 1;
      guideAttemptRef.current += 1;
      testAttemptRef.current += 1;
      busyRef.current = false;
      openingGuideRef.current = false;
      testingInFlightRef.current = false;
      testingConnectionRef.current = testingPropRef.current;
      clearTimers();
      setBusy(false);
      setOpeningGuide(false);
      setError("");
      setCopiedPath(false);
      setCopiedUrl(false);
      dialog.showModal();
      requestAnimationFrame(() => {
        if (mounted.current && openRef.current) {
          doneRef.current?.focus();
        }
      });
    } else if (!open) {
      testAttemptRef.current += 1;
      testingInFlightRef.current = false;
      testingConnectionRef.current = false;
      if (dialog.open) {
        attemptRef.current += 1;
        guideAttemptRef.current += 1;
        busyRef.current = false;
        openingGuideRef.current = false;
        clearTimers();
        setBusy(false);
        setOpeningGuide(false);
        setError("");
        setCopiedPath(false);
        setCopiedUrl(false);
        dialog.close();
      }
    }
  }, [clearTimers, open]);

  const copyText = async (
    text: string,
    target: "path" | "url",
  ) => {
    const clipboard = navigator.clipboard;
    if (!clipboard?.writeText) {
      setError("Clipboard access is unavailable.");
      return;
    }
    const attempt = attemptRef.current;
    try {
      await clipboard.writeText(text);
      if (!mounted.current || attempt !== attemptRef.current || !openRef.current) return;
      setError("");
      if (target === "path") {
        if (pathTimerRef.current !== null) window.clearTimeout(pathTimerRef.current);
        setCopiedPath(true);
        pathTimerRef.current = window.setTimeout(() => {
          pathTimerRef.current = null;
          if (mounted.current && openRef.current) setCopiedPath(false);
        }, COPY_FEEDBACK_MS);
      } else {
        if (urlTimerRef.current !== null) window.clearTimeout(urlTimerRef.current);
        setCopiedUrl(true);
        urlTimerRef.current = window.setTimeout(() => {
          urlTimerRef.current = null;
          if (mounted.current && openRef.current) setCopiedUrl(false);
        }, COPY_FEEDBACK_MS);
      }
    } catch (err) {
      if (mounted.current && attempt === attemptRef.current && openRef.current) {
        setError(errorMessage(err));
      }
    }
  };

  const handleOpenGuide = async () => {
    if (busyRef.current || busy || openingGuideRef.current) return;
    const dir = extensionDir.trim();
    if (!dir) {
      setError("Extension folder path is unavailable.");
      return;
    }
    const guideAttempt = ++guideAttemptRef.current;
    const dialogAttempt = attemptRef.current;
    openingGuideRef.current = true;
    setOpeningGuide(true);
    setError("");
    try {
      const guidePath = joinHostPath(dir, "README.md");
      const explicitHome = codexHome?.trim() || store.engine?.codexHome?.trim() || "";
      const normalizedHome = explicitHome.replace(/\\/g, "/").replace(/\/+$/, "");
      const normalizedDir = dir.replace(/\\/g, "/").replace(/\/+$/, "");
      const root =
        normalizedHome &&
        (normalizedDir === normalizedHome || normalizedDir.startsWith(`${normalizedHome}/`))
          ? explicitHome
          : dir;
      await openPath(guidePath, root);
    } catch (err) {
      const msg = errorMessage(err);
      if (mounted.current && dialogAttempt === attemptRef.current && openRef.current) {
        setError(msg);
      } else {
        store.pushError(msg);
      }
    } finally {
      if (guideAttempt === guideAttemptRef.current) {
        openingGuideRef.current = false;
        if (mounted.current) setOpeningGuide(false);
      }
    }
  };

  const handleTestConnection = async () => {
    if (
      testingConnectionRef.current ||
      testingConnection ||
      busyRef.current ||
      busy ||
      policyLocked
    ) {
      return;
    }
    const testAttempt = ++testAttemptRef.current;
    const dialogAttempt = attemptRef.current;
    testingInFlightRef.current = true;
    testingConnectionRef.current = true;
    setError("");
    try {
      await onTestConnection();
    } catch (err) {
      if (
        mounted.current &&
        dialogAttempt === attemptRef.current &&
        testAttempt === testAttemptRef.current &&
        openRef.current
      ) {
        setError(errorMessage(err));
      }
    } finally {
      if (testAttempt === testAttemptRef.current) {
        testingInFlightRef.current = false;
        testingConnectionRef.current = testingPropRef.current;
      }
    }
  };

  const handleUninstall = async () => {
    if (busyRef.current || busy) return;
    const attempt = ++attemptRef.current;
    testAttemptRef.current += 1;
    testingInFlightRef.current = false;
    testingConnectionRef.current = testingPropRef.current;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await onUninstall();
      if (!mounted.current || attempt !== attemptRef.current || !openRef.current) return;
      onClose();
    } catch (err) {
      const msg = errorMessage(err);
      if (mounted.current && attempt === attemptRef.current && openRef.current) {
        setError(msg);
      } else {
        store.pushError(msg);
      }
    } finally {
      if (attempt === attemptRef.current) {
        busyRef.current = false;
        if (mounted.current) setBusy(false);
      }
    }
  };

  const inferredBrowser = extensionUrl.trim().toLowerCase().startsWith("edge:")
    ? "edge"
    : "chrome";
  const port = bridgePort ?? connectionResult?.port ?? browserBridgePort(inferredBrowser);

  let statusTone: ConnectionStatusTone = "neutral";
  let badgeLabel = "Not tested";
  if (testingConnection) {
    statusTone = "testing";
    badgeLabel = "Testing";
  } else if (policyLocked) {
    statusTone = "warning";
    badgeLabel = "Disabled";
  } else if (connectionResult?.connected) {
    statusTone = "connected";
    badgeLabel = "Bridge connected";
  } else if (connectionResult) {
    statusTone = "warning";
    badgeLabel = "Not connected";
  }

  const connectedDetails: string[] = [];
  if (connectionResult?.connected) {
    if (typeof connectionResult.tabCount === "number") {
      connectedDetails.push(
        `${connectionResult.tabCount} open ${
          connectionResult.tabCount === 1 ? "tab" : "tabs"
        }`,
      );
    }
    const rawVersion = connectionResult.extensionVersion?.trim();
    if (rawVersion) {
      connectedDetails.push(`v${rawVersion.replace(/^v/i, "")}`);
    }
    if (typeof connectionResult.latencyMs === "number") {
      connectedDetails.push(`${Math.max(0, Math.round(connectionResult.latencyMs))}ms`);
    }
  }

  const activeTabTitle = connectionResult?.activeTabTitle?.trim() || null;
  const activeTabUrl = connectionResult?.activeTabUrl?.trim() || null;

  return (
    <dialog
      ref={dialogRef}
      className="plugins-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!busyRef.current) onClose();
      }}
      onClose={(event) => {
        event.stopPropagation();
        if (openRef.current && !busyRef.current) onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) {
          event.stopPropagation();
          if (!busyRef.current) onClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          if (busyRef.current) event.preventDefault();
        }
      }}
    >
      <div className="plugins-dialog__shell">
        <h2 id={titleId} className="plugins-dialog__title">
          {browserLabel} extension
        </h2>

        <div className="computer-use-dialog__section">
          <span id={pathLabelId} className="plugins-dialog__label">
            Extension folder
          </span>
          <div className="computer-use-dialog__path-wrap" role="group" aria-labelledby={pathLabelId}>
            <code className="computer-use-dialog__path">{extensionDir}</code>
            <div className="computer-use-dialog__path-actions">
              <button
                type="button"
                className="plugins-button computer-use-dialog__inline-btn"
                disabled={busy}
                onClick={() => void copyText(extensionDir, "path")}
              >
                {copiedPath ? "Copied" : "Copy path"}
              </button>
              <button
                type="button"
                className="plugins-button computer-use-dialog__inline-btn"
                aria-disabled={busy || openingGuide || undefined}
                aria-busy={openingGuide || undefined}
                onClick={() => void handleOpenGuide()}
              >
                {openingGuide ? "Opening…" : "Open guide"}
              </button>
            </div>
          </div>
        </div>

        <div className="computer-use-dialog__section">
          <span id={guideLabelId} className="plugins-dialog__label">
            Load unpacked
          </span>
          <ol className="computer-use-dialog__steps" aria-labelledby={guideLabelId}>
            <li>
              <span className="computer-use-dialog__step-url">
                <span>Open</span>
                <code>{extensionUrl}</code>
                <span>in {browserLabel}</span>
                <button
                  type="button"
                  className="plugins-button computer-use-dialog__inline-btn"
                  disabled={busy}
                  onClick={() => void copyText(extensionUrl, "url")}
                >
                  {copiedUrl ? "Copied" : "Copy URL"}
                </button>
              </span>
            </li>
            <li>
              Enable <strong>Developer mode</strong> in the extensions page.
            </li>
            <li>
              Click <strong>Load unpacked</strong> and select the extension folder above (use{" "}
              <strong>Copy path</strong> to copy the folder path, or{" "}
              <strong>Open guide</strong> to open the <code>README.md</code> setup guide).
            </li>
          </ol>
        </div>

        <div className="computer-use-dialog__section">
          <div className="computer-use-dialog__connection-header">
            <span id={connectionLabelId} className="plugins-dialog__label">
              Browser connection
            </span>
            <button
              type="button"
              className="plugins-button computer-use-dialog__inline-btn computer-use-dialog__test-btn"
              aria-disabled={testingConnection || busy || Boolean(policyLocked) || undefined}
              aria-busy={testingConnection || undefined}
              onClick={() => void handleTestConnection()}
            >
              {testingConnection ? "Testing…" : "Test connection"}
            </button>
          </div>

          <div
            className={`computer-use-dialog__connection computer-use-dialog__connection--${statusTone}`}
            role="status"
            aria-live="polite"
            aria-atomic="true"
            aria-labelledby={connectionLabelId}
          >
            <div className="computer-use-dialog__connection-top">
              <span
                className={`computer-use-dialog__status-badge computer-use-dialog__status-badge--${statusTone}`}
              >
                {testingConnection ? (
                  <span className="computer-use-dialog__spinner" aria-hidden="true" />
                ) : (
                  <span className="computer-use-dialog__badge-dot" aria-hidden="true" />
                )}
                <span>{badgeLabel}</span>
              </span>
              <span className="computer-use-dialog__port">
                127.0.0.1:{port}
              </span>
            </div>

            {testingConnection ? (
              <p className="computer-use-dialog__status-message">
                Testing connection… Checking {browserLabel} bridge on 127.0.0.1:{port}.
              </p>
            ) : policyLocked ? (
              <p className="computer-use-dialog__status-message">
                Computer use is disabled by managed requirements.
              </p>
            ) : connectionResult?.connected ? (
              <>
                <p className="computer-use-dialog__status-message">
                  Connected to {browserLabel}
                  {connectedDetails.length > 0 ? ` · ${connectedDetails.join(" · ")}` : ""}
                </p>
                {(activeTabTitle || activeTabUrl) && (
                  <div className="computer-use-dialog__active-tab">
                    <span className="computer-use-dialog__active-tab-label">Active tab</span>
                    {activeTabTitle && (
                      <span
                        className="computer-use-dialog__active-tab-title"
                        title={activeTabTitle}
                      >
                        {activeTabTitle}
                      </span>
                    )}
                    {activeTabUrl && (
                      <span
                        className="computer-use-dialog__active-tab-url"
                        title={activeTabUrl}
                      >
                        {activeTabUrl}
                      </span>
                    )}
                  </div>
                )}
              </>
            ) : connectionResult ? (
              <p className="computer-use-dialog__status-message">
                {connectionResult.message}
              </p>
            ) : (
              <p className="computer-use-dialog__status-message">
                Load or reload the unpacked extension in {browserLabel}, then click{" "}
                <strong>Test connection</strong> to verify <code>127.0.0.1:{port}</code>.
              </p>
            )}
          </div>
        </div>

        {error && (
          <p className="plugins-dialog__error" role="alert">
            {error}
          </p>
        )}

        <div className="computer-use-dialog__actions">
          <button
            type="button"
            className="plugins-button plugins-button--danger computer-use-dialog__uninstall computer-use-dialog__danger-btn"
            aria-disabled={busy || undefined}
            aria-busy={busy || undefined}
            onClick={() => void handleUninstall()}
          >
            {busy ? "Uninstalling…" : "Uninstall extension"}
          </button>
          <button
            ref={doneRef}
            type="button"
            className="plugins-button plugins-button--primary"
            disabled={busy}
            onClick={() => {
              if (!busyRef.current && !busy) onClose();
            }}
          >
            Done
          </button>
        </div>
      </div>
    </dialog>
  );
}
