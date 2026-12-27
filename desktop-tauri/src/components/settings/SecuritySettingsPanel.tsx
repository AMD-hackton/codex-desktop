import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactElement } from "react";
import { absoluteTime, relativeTime } from "../../lib/format/relativeTime";
import { stripControlChars } from "../../lib/format/safeText";
import {
  formatGuardianAction,
  readWindowsSandboxReadiness,
  startWindowsSandboxSetup,
  type GuardianApprovalReviewStatus,
  type GuardianReviewRecord,
  type GuardianRiskLevel,
  type GuardianUserAuthorization,
  type WindowsSandboxReadiness,
  type WindowsSandboxSetupMode,
  type WindowsWorldWritableWarningNotification,
} from "../../lib/api/security";
import { Icon } from "../icons";
import "../panels/guardian-banner.css";

export type ManagedRequirementEntry = {
  key: string;
  value: string;
  source?: string;
};

export type WindowsSandboxSetupState = {
  inProgress: boolean;
  mode: WindowsSandboxSetupMode | null;
  success: boolean | null;
  error: string | null;
  completedSeq?: number;
};

export type SecuritySettingsPanelProps = {
  guardianReviews?: GuardianReviewRecord[];
  worldWritableWarning?: WindowsWorldWritableWarningNotification | null;
  sandboxSetupState?: WindowsSandboxSetupState | null;
  managedRequirements?: ManagedRequirementEntry[] | null;
  onSandboxStatusUpdate?: (readiness: WindowsSandboxReadiness) => void;
  onSandboxSetupStarted?: (mode: WindowsSandboxSetupMode) => void;
  onSandboxSetupFailed?: (errorMessage: string | null) => void;
  connected?: boolean;
  cwd?: string | null;
  platformOs?: string | null;
};

const PRODUCTION_CSP_SUMMARY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' asset: http://asset.localhost data: blob:; connect-src 'self' ipc: http://ipc.localhost; font-src 'self' data:; worker-src 'self' blob:; frame-src http: https:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

const DEV_CSP_SUMMARY =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' asset: http://asset.localhost data: blob:; connect-src 'self' ipc: http://ipc.localhost http://localhost:5173 ws://localhost:5173; worker-src 'self' blob:; frame-src http: https:";

function detectIsWindowsHost(platformOs?: string | null): boolean {
  const normalized = typeof platformOs === "string" ? platformOs.trim().toLowerCase() : "";
  if (normalized && normalized !== "unknown") {
    return normalized === "windows" || normalized.startsWith("win");
  }
  if (typeof navigator !== "undefined") {
    const ua = typeof navigator.userAgent === "string" ? navigator.userAgent : "";
    if (/\bwindows\b|\bwin(32|64|nt)\b/i.test(ua)) return true;
    const plat = typeof navigator.platform === "string" ? navigator.platform : "";
    if (!ua && /\bwin(32|64|nt)?\b/i.test(plat)) return true;
  }
  return false;
}

type CspRuntimeInfo = {
  badgeLabel: string;
  badgeClass: string;
  description: string;
  defaultSrc: string;
  scriptSrc: string;
  connectSrc: string;
  objectSrc: string;
  frameAncestors: string;
  frameSrc: string;
  detailsSummary: string;
  policyText: string;
};

function getCspRuntimeInfo(): CspRuntimeInfo {
  const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  const isDev = Boolean(import.meta.env?.DEV);

  if (!isTauri) {
    return {
      badgeLabel: "Browser mode (host CSP)",
      badgeClass: "settings-badge",
      description:
        "Running outside the Tauri desktop shell. Window-level CSP is governed by the hosting browser or dev server; preview URL hardening still applies.",
      defaultSrc: "Host / browser policy",
      scriptSrc: "Host / browser policy",
      connectSrc: "Host / browser policy",
      objectSrc: "Host / browser policy",
      frameAncestors: "Host / browser policy",
      frameSrc: "Host / browser policy",
      detailsSummary: "Inspect Tauri production CSP template",
      policyText: PRODUCTION_CSP_SUMMARY,
    };
  }

  if (isDev) {
    return {
      badgeLabel: "Dev CSP active",
      badgeClass: "settings-badge settings-badge--warning",
      description:
        "Running in a Tauri development build. Tauri applies devCsp (allowing inline/eval scripts and localhost dev-server connections); production builds enforce the stricter csp header.",
      defaultSrc: "default-src 'self'",
      scriptSrc: "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
      connectSrc: "connect-src 'self' ipc: http://ipc.localhost http://localhost:5173 ws://localhost:5173",
      objectSrc: "Not set in devCsp (inherits default-src 'self')",
      frameAncestors: "Not set in devCsp",
      frameSrc: "frame-src http: https:",
      detailsSummary: "Inspect active dev CSP header",
      policyText: DEV_CSP_SUMMARY,
    };
  }

  return {
    badgeLabel: "Enforced (production)",
    badgeClass: "settings-badge settings-badge--success",
    description:
      "Read-only desktop security boundaries enforced by Tauri production window CSP and the browser preview sandbox.",
    defaultSrc: "default-src 'self'",
    scriptSrc: "script-src 'self'",
    connectSrc: "connect-src 'self' ipc: http://ipc.localhost",
    objectSrc: "object-src 'none'",
    frameAncestors: "frame-ancestors 'none'",
    frameSrc: "frame-src http: https:",
    detailsSummary: "Inspect production CSP header",
    policyText: PRODUCTION_CSP_SUMMARY,
  };
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return stripControlChars(err.message);
  if (err && typeof err === "object" && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return stripControlChars(msg);
  }
  return stripControlChars(String(err));
}

function isUnsupportedReadinessError(message: string): boolean {
  return /not found|unsupported|not supported|unavailable|__TAURI__|windows only|not implemented/i.test(
    message,
  );
}

function readinessMeta(
  readiness: WindowsSandboxReadiness | null,
  loading: boolean,
  error: string | null,
): { label: string; badgeClass: string } {
  if (loading && !readiness) {
    return { label: "Checking...", badgeClass: "settings-badge" };
  }
  if (readiness === "ready") {
    return { label: "ready", badgeClass: "settings-badge settings-badge--success" };
  }
  if (readiness === "notConfigured") {
    return { label: "notConfigured", badgeClass: "settings-badge settings-badge--warning" };
  }
  if (readiness === "updateRequired") {
    return { label: "updateRequired", badgeClass: "settings-badge settings-badge--warning" };
  }
  if (error) {
    return {
      label: isUnsupportedReadinessError(error) ? "Unsupported on host" : "Unavailable",
      badgeClass: "settings-badge",
    };
  }
  return { label: "Unknown", badgeClass: "settings-badge" };
}

function reviewStatusLabel(status: GuardianApprovalReviewStatus): string {
  switch (status) {
    case "inProgress":
      return "Reviewing...";
    case "approved":
      return "Approved";
    case "denied":
      return "Blocked by Guardian";
    case "timedOut":
      return "Timed out";
    case "aborted":
      return "Aborted";
  }
}

function reviewStatusBadgeClass(
  status: GuardianApprovalReviewStatus,
  overridden?: boolean,
): string {
  if (status === "denied" && overridden) {
    return "settings-badge settings-badge--success";
  }
  switch (status) {
    case "inProgress":
      return "settings-badge settings-badge--accent";
    case "approved":
      return "settings-badge settings-badge--success";
    case "denied":
      return "settings-badge settings-badge--danger";
    case "timedOut":
    case "aborted":
      return "settings-badge settings-badge--warning";
  }
}

function riskBadgeClass(risk: GuardianRiskLevel): string {
  switch (risk) {
    case "low":
      return "settings-badge settings-badge--success";
    case "medium":
      return "settings-badge settings-badge--warning";
    case "high":
    case "critical":
      return "settings-badge settings-badge--danger";
  }
}

function authBadgeClass(auth: GuardianUserAuthorization): string {
  switch (auth) {
    case "high":
      return "settings-badge settings-badge--success";
    case "medium":
      return "settings-badge settings-badge--accent";
    case "low":
    case "unknown":
      return "settings-badge settings-badge--warning";
  }
}

export function SecuritySettingsPanel({
  guardianReviews = [],
  worldWritableWarning = null,
  sandboxSetupState = null,
  managedRequirements = null,
  onSandboxStatusUpdate,
  onSandboxSetupStarted,
  onSandboxSetupFailed,
  connected = true,
  cwd = null,
  platformOs = null,
}: SecuritySettingsPanelProps): ReactElement {
  const modeSelectId = useId();
  const isWindows = detectIsWindowsHost(platformOs);
  const cspInfo = useMemo(() => getCspRuntimeInfo(), []);

  const [readiness, setReadiness] = useState<WindowsSandboxReadiness | null>(null);
  const [readinessLoading, setReadinessLoading] = useState(false);
  const [readinessError, setReadinessError] = useState<string | null>(null);

  const [selectedMode, setSelectedMode] = useState<WindowsSandboxSetupMode>("unelevated");
  const [localSetupInFlight, setLocalSetupInFlight] = useState(false);
  const [localStartAborted, setLocalStartAborted] = useState(false);
  const [localSetupNotice, setLocalSetupNotice] = useState<string | null>(null);
  const [localSetupError, setLocalSetupError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const readinessSeqRef = useRef(0);
  const setupSeqRef = useRef(0);
  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const isWindowsRef = useRef(isWindows);
  isWindowsRef.current = isWindows;
  const onSandboxStatusUpdateRef = useRef(onSandboxStatusUpdate);
  onSandboxStatusUpdateRef.current = onSandboxStatusUpdate;
  const sandboxSetupStateRef = useRef(sandboxSetupState);
  sandboxSetupStateRef.current = sandboxSetupState;
  const expectingOwnInProgressEchoRef = useRef(false);
  const prevInProgressRef = useRef<boolean>(Boolean(sandboxSetupState?.inProgress));
  const prevExternalSuccessRef = useRef<boolean | null>(sandboxSetupState?.success ?? null);
  const prevCompletedSeqRef = useRef<number>(sandboxSetupState?.completedSeq ?? 0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      readinessSeqRef.current += 1;
      setupSeqRef.current += 1;
    };
  }, []);

  const refreshReadiness = useCallback(async () => {
    if (!connectedRef.current || !isWindowsRef.current) return;
    const seq = ++readinessSeqRef.current;
    setReadinessLoading(true);
    setReadinessError(null);

    try {
      const response = await readWindowsSandboxReadiness();
      if (!mountedRef.current || seq !== readinessSeqRef.current) return;
      const status = response?.status;
      if (
        status === "ready" ||
        status === "notConfigured" ||
        status === "updateRequired"
      ) {
        setReadiness(status);
        setReadinessError(null);
        onSandboxStatusUpdateRef.current?.(status);
      } else {
        setReadiness(null);
        setReadinessError("Unexpected Windows sandbox readiness response.");
      }
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== readinessSeqRef.current) return;
      setReadiness(null);
      setReadinessError(errorMessage(err) || "Windows sandbox readiness is unavailable.");
    } finally {
      if (mountedRef.current && seq === readinessSeqRef.current) {
        setReadinessLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!connected || !isWindows) {
      readinessSeqRef.current += 1;
      setReadiness(null);
      setReadinessLoading(false);
      setReadinessError(null);
      return;
    }

    void refreshReadiness();
    return () => {
      readinessSeqRef.current += 1;
    };
  }, [connected, isWindows, refreshReadiness]);

  const hasSandboxSetupState = sandboxSetupState != null;
  useEffect(() => {
    const nextInProgress = Boolean(sandboxSetupState?.inProgress);
    const nextSuccess = sandboxSetupState?.success ?? null;
    const nextError = sandboxSetupState?.error ?? null;
    const nextCompletedSeq = sandboxSetupState?.completedSeq ?? 0;
    const prevInProgress = prevInProgressRef.current;
    const prevSuccess = prevExternalSuccessRef.current;
    const prevCompletedSeq = prevCompletedSeqRef.current;
    prevInProgressRef.current = nextInProgress;
    prevExternalSuccessRef.current = nextSuccess;
    prevCompletedSeqRef.current = nextCompletedSeq;

    const seqAdvanced = nextCompletedSeq > prevCompletedSeq;
    const completedWithOutcome =
      !nextInProgress && (nextSuccess !== null || Boolean(nextError) || seqAdvanced);

    if (completedWithOutcome) {
      expectingOwnInProgressEchoRef.current = false;
      setLocalStartAborted(false);
      setLocalSetupNotice(null);
      if (nextSuccess === true) {
        setLocalSetupError(null);
      }
    } else if (!prevInProgress && nextInProgress) {
      if (expectingOwnInProgressEchoRef.current) {
        expectingOwnInProgressEchoRef.current = false;
      } else {
        setLocalStartAborted(false);
        setLocalSetupNotice(null);
        setLocalSetupError(null);
      }
    } else if (!hasSandboxSetupState && (prevCompletedSeq > 0 || prevInProgress || prevSuccess !== null)) {
      expectingOwnInProgressEchoRef.current = false;
      setLocalStartAborted(false);
      setLocalSetupNotice(null);
      setLocalSetupError(null);
    }

    const completedSuccessfully =
      !nextInProgress &&
      nextSuccess === true &&
      (seqAdvanced || prevInProgress || prevSuccess !== true);

    if (completedSuccessfully && connected && isWindows) {
      void refreshReadiness();
    }
  }, [
    hasSandboxSetupState,
    sandboxSetupState?.inProgress,
    sandboxSetupState?.success,
    sandboxSetupState?.error,
    sandboxSetupState?.completedSeq,
    connected,
    isWindows,
    refreshReadiness,
  ]);

  const handleRunSandboxSetup = async () => {
    const externalInProgress = Boolean(sandboxSetupState?.inProgress && !localStartAborted);
    if (!connected || !isWindows || localSetupInFlight || externalInProgress) return;

    const seq = ++setupSeqRef.current;
    const setupMode = selectedMode;
    const baselineSeq = sandboxSetupStateRef.current?.completedSeq ?? 0;
    setLocalSetupInFlight(true);
    setLocalStartAborted(false);
    setLocalSetupError(null);
    setLocalSetupNotice(null);

    expectingOwnInProgressEchoRef.current =
      Boolean(onSandboxSetupStarted) && !sandboxSetupState?.inProgress;
    onSandboxSetupStarted?.(setupMode);

    try {
      const response = await startWindowsSandboxSetup(setupMode, cwd);
      if (!mountedRef.current || seq !== setupSeqRef.current) return;
      if (response?.started) {
        const latestState = sandboxSetupStateRef.current;
        const alreadyCompleted =
          (latestState?.completedSeq ?? 0) > baselineSeq &&
          latestState?.inProgress === false;
        if (!alreadyCompleted) {
          setLocalSetupNotice(`Started ${setupMode} Windows sandbox setup.`);
        }
      } else {
        expectingOwnInProgressEchoRef.current = false;
        setLocalStartAborted(true);
        setLocalSetupNotice(`Windows sandbox setup (${setupMode}) did not report as started.`);
        onSandboxSetupFailed?.(null);
      }
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== setupSeqRef.current) return;
      const errMsg = errorMessage(err) || "Failed to start Windows sandbox setup.";
      expectingOwnInProgressEchoRef.current = false;
      setLocalStartAborted(true);
      setLocalSetupError(errMsg);
      onSandboxSetupFailed?.(errMsg);
    } finally {
      if (mountedRef.current && seq === setupSeqRef.current) {
        setLocalSetupInFlight(false);
      }
    }
  };

  const readinessInfo = readinessMeta(readiness, readinessLoading, readinessError);
  const externalSetupInProgress = Boolean(sandboxSetupState?.inProgress && !localStartAborted);
  const setupInProgress = Boolean(localSetupInFlight || externalSetupInProgress);
  const activeSetupMode = sandboxSetupState?.mode ?? selectedMode;
  const externalSetupErrorText =
    sandboxSetupState &&
    !sandboxSetupState.inProgress &&
    (sandboxSetupState.success === false || sandboxSetupState.error)
      ? sandboxSetupState.error
        ? stripControlChars(sandboxSetupState.error)
        : `Windows sandbox setup (${activeSetupMode}) failed.`
      : null;

  const sortedReviews = useMemo(() => {
    return [...guardianReviews].sort((a, b) => {
      const aTime = a.completedAtMs ?? a.startedAtMs;
      const bTime = b.completedAtMs ?? b.startedAtMs;
      return bTime - aTime;
    });
  }, [guardianReviews]);

  const normalizedRequirements = useMemo(() => {
    if (!Array.isArray(managedRequirements)) return [];
    return managedRequirements
      .filter((entry) => entry && typeof entry.key === "string" && entry.key.trim().length > 0)
      .map((entry) => ({
        key: stripControlChars(entry.key).trim(),
        value: stripControlChars(String(entry.value ?? "")).trim(),
        source: entry.source ? stripControlChars(entry.source).trim() : undefined,
      }));
  }, [managedRequirements]);

  const warningSamplePaths = useMemo(() => {
    if (!worldWritableWarning || !Array.isArray(worldWritableWarning.samplePaths)) return [];
    return worldWritableWarning.samplePaths
      .map((entry) => stripControlChars(entry).trim())
      .filter(Boolean);
  }, [worldWritableWarning]);

  return (
    <div className="security-settings">
      {/* 1. Windows Sandbox Readiness & Setup */}
      {isWindows ? (
      <section className="settings-section settings-section--divided" aria-label="Windows Sandbox Readiness and Setup">
        <div className="settings-section-header">
          <div>
            <h3 className="settings-section-title">Windows Sandbox Readiness &amp; Setup</h3>
            <p className="muted">
              Check Windows sandbox provisioning status, run elevated or unelevated setup, and
              review world-writable directory warnings.
            </p>
          </div>
          <div className="settings-actions">
            <span className={readinessInfo.badgeClass} data-readiness={readiness ?? "unavailable"}>
              {readinessInfo.label}
            </span>
            <button
              type="button"
              className="settings-btn settings-btn--secondary"
              disabled={!connected || readinessLoading}
              onClick={() => void refreshReadiness()}
            >
              <Icon name="refresh" size={13} />
              <span>{readinessLoading ? "Checking..." : "Refresh"}</span>
            </button>
          </div>
        </div>

        {!connected ? (
          <p className="muted">Connect to the engine to check sandbox readiness.</p>
        ) : readinessError ? (
          <p className="muted" role="status">
            {isUnsupportedReadinessError(readinessError)
              ? `Windows sandbox setup is not active on this host or server (${readinessError}).`
              : `Could not read sandbox readiness: ${readinessError}`}
          </p>
        ) : null}

        <div className="security-card">
          <div className="security-sandbox-controls">
            <label className="security-sandbox-mode" htmlFor={modeSelectId}>
              <span className="security-sandbox-mode__label">Setup mode</span>
              <select
                id={modeSelectId}
                className="security-sandbox-mode__select"
                value={selectedMode}
                disabled={!connected || setupInProgress}
                onChange={(event) => {
                  const nextMode = event.target.value;
                  if (nextMode === "elevated" || nextMode === "unelevated") {
                    setSelectedMode(nextMode);
                  }
                }}
              >
                <option value="unelevated">unelevated (restricted token)</option>
                <option value="elevated">elevated (admin helper)</option>
              </select>
            </label>

            <button
              type="button"
              className="settings-btn settings-btn--primary"
              disabled={!connected || setupInProgress}
              onClick={() => void handleRunSandboxSetup()}
            >
              <Icon name="shield" size={13} />
              <span>{setupInProgress ? "Running setup..." : "Run sandbox setup"}</span>
            </button>
          </div>

          {externalSetupInProgress ? (
            <p className="muted" role="status">
              {`Sandbox setup (${activeSetupMode}) is in progress...`}
            </p>
          ) : null}

          {sandboxSetupState && !sandboxSetupState.inProgress && sandboxSetupState.success === true ? (
            <p className="settings-status" role="status">
              {`Windows sandbox setup (${activeSetupMode}) completed successfully.`}
            </p>
          ) : null}

          {externalSetupErrorText ? (
            <p className="settings-error" role="alert">
              {externalSetupErrorText}
            </p>
          ) : null}

          {!externalSetupInProgress &&
          ((sandboxSetupState?.success == null && !sandboxSetupState?.error) || localStartAborted) &&
          localSetupNotice ? (
            <p className="settings-status" role="status">
              {localSetupNotice}
            </p>
          ) : null}

          {localSetupError && localSetupError !== externalSetupErrorText ? (
            <p className="settings-error" role="alert">
              {localSetupError}
            </p>
          ) : null}
        </div>

        {worldWritableWarning ? (
          <div className="security-warning-box" role="status" aria-label="World-writable directory warning">
            <div className="security-warning-box__head">
              <Icon name="alert" size={14} />
              <span>
                {worldWritableWarning.failedScan
                  ? "World-writable directory scan failed"
                  : "World-writable directories detected"}
              </span>
              {worldWritableWarning.failedScan ? (
                <span className="settings-badge settings-badge--warning">failedScan</span>
              ) : null}
              {worldWritableWarning.extraCount > 0 ? (
                <span className="settings-badge settings-badge--warning">
                  {`+${worldWritableWarning.extraCount} extra`}
                </span>
              ) : null}
            </div>

            <p className="security-warning-box__desc">
              {worldWritableWarning.failedScan
                ? "The scan for world-writable locations did not complete; sandbox isolation may not cover every path."
                : "World-writable paths cannot be fully restricted by the Windows sandbox."}
              {worldWritableWarning.extraCount > 0
                ? ` (${worldWritableWarning.extraCount} additional paths omitted.)`
                : ""}
            </p>

            {warningSamplePaths.length > 0 ? (
              <ul className="security-path-list">
                {warningSamplePaths.map((samplePath, idx) => (
                  <li key={`${samplePath}-${idx}`}>
                    <code>{samplePath}</code>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </section>
      ) : null}

      {/* 2. Webview CSP & Preview Isolation */}
      <section className="settings-section settings-section--divided" aria-label="Webview CSP and Preview Isolation">
        <div className="settings-section-header">
          <div>
            <h3 className="settings-section-title">Webview CSP &amp; Preview Isolation</h3>
            <p className="muted">{cspInfo.description}</p>
          </div>
          <span className={cspInfo.badgeClass}>{cspInfo.badgeLabel}</span>
        </div>

        <div className="security-card">
          <dl className="security-csp-grid">
            <dt>Default source</dt>
            <dd>
              <code>{cspInfo.defaultSrc}</code>
            </dd>

            <dt>Script source</dt>
            <dd>
              <code>{cspInfo.scriptSrc}</code>
            </dd>

            <dt>Connect source</dt>
            <dd>
              <code>{cspInfo.connectSrc}</code>
            </dd>

            <dt>Plugin / object policy</dt>
            <dd>
              <code>{cspInfo.objectSrc}</code>
            </dd>

            <dt>Ancestor framing</dt>
            <dd>
              <code>{cspInfo.frameAncestors}</code>
            </dd>

            <dt>Preview frame sources</dt>
            <dd>
              <code>{cspInfo.frameSrc}</code>
            </dd>

            <dt>Preview URL hardening</dt>
            <dd>
              Credential-URL blocking (<code>user:pass@host</code> rejected) and{" "}
              <code>no-referrer</code> preview isolation (<code>referrerPolicy=&quot;no-referrer&quot;</code>)
            </dd>
          </dl>

          <details className="security-details">
            <summary>{cspInfo.detailsSummary}</summary>
            <pre className="security-details__pre">{cspInfo.policyText}</pre>
          </details>
        </div>
      </section>

      {/* 3. Managed Requirements & Guardian Audit Log */}
      <section className="settings-section settings-section--divided" aria-label="Managed Requirements and Guardian Audit Log">
        <div>
          <h3 className="settings-section-title">Managed Requirements &amp; Guardian Audit Log</h3>
          <p className="muted">
            Policy constraints enforced by enterprise/system configuration and recent Guardian
            auto-review decisions.
          </p>
        </div>

        <div className="settings-subsection">
          <h4 className="settings-subsection-title">Managed requirements</h4>
          {normalizedRequirements.length === 0 ? (
            <div className="security-card">
              <p className="muted">No managed enforcement rules detected</p>
            </div>
          ) : (
            <ul className="security-rule-list">
              {normalizedRequirements.map((rule, idx) => (
                <li key={`${rule.key}-${idx}`} className="security-rule-item">
                  <div className="security-rule-item__top">
                    <span className="security-rule-item__key">{rule.key}</span>
                    {rule.source ? (
                      <span className="settings-badge">{rule.source}</span>
                    ) : null}
                  </div>
                  <span className="security-rule-item__value">{rule.value || "—"}</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="settings-subsection">
          <h4 className="settings-subsection-title">Guardian audit log</h4>
          {sortedReviews.length === 0 ? (
            <div className="security-card">
              <p className="muted">No Guardian reviews recorded in this session.</p>
            </div>
          ) : (
            <ul className="security-audit-list">
              {sortedReviews.map((review) => {
                const timestampMs = review.completedAtMs ?? review.startedAtMs;
                const relTime = relativeTime(timestampMs);
                const absTime = absoluteTime(timestampMs);
                const actionText = formatGuardianAction(review.action);
                const rationaleText = review.rationale
                  ? stripControlChars(review.rationale).trim()
                  : "";

                return (
                  <li key={review.reviewId} className="security-audit-item">
                    <div className="security-audit-item__top">
                      <div className="settings-badges">
                        <span className={reviewStatusBadgeClass(review.status, review.overridden)}>
                          {reviewStatusLabel(review.status)}
                        </span>
                        {review.overridden ? (
                          <span className="settings-badge settings-badge--success">Overridden</span>
                        ) : null}
                        {review.riskLevel ? (
                          <span className={riskBadgeClass(review.riskLevel)}>
                            {`Risk: ${review.riskLevel}`}
                          </span>
                        ) : null}
                        {review.userAuthorization ? (
                          <span className={authBadgeClass(review.userAuthorization)}>
                            {`Auth: ${review.userAuthorization}`}
                          </span>
                        ) : null}
                        {review.decisionSource ? (
                          <span className="settings-badge">
                            {`Source: ${review.decisionSource}`}
                          </span>
                        ) : null}
                      </div>
                      {relTime ? (
                        <span className="security-audit-item__time" title={absTime || undefined}>
                          {relTime}
                        </span>
                      ) : null}
                    </div>

                    <p className="security-audit-item__action">{actionText}</p>
                    {rationaleText ? (
                      <p className="security-audit-item__rationale">{rationaleText}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}
