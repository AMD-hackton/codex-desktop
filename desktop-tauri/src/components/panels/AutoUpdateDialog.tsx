import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import {
  openUpdaterExternalUrl,
  type DownloadedUpdateInfo,
  type InstallUpdateResult,
  type UpdateCheckResult,
  type UpdaterLocalInfo,
  type UpdaterStatus,
} from "../../lib/api/updater";
import { Icon } from "../icons";
import "./auto-update-dialog.css";

export interface AutoUpdateDialogProps {
  open: boolean;
  onClose(): void;
  updaterInfo: UpdaterLocalInfo | null;
  status: UpdaterStatus;
  checkResult: UpdateCheckResult | null;
  downloadedUpdate: DownloadedUpdateInfo | null;
  installResult: InstallUpdateResult | null;
  error: string | null;
  autoCheckUpdates: boolean;
  onToggleAutoCheck(enabled: boolean): void;
  /** Re-runs the automatic check → download → install flow (shown only after an error). */
  onRetry(): void;
}

type StepState = "pending" | "active" | "done" | "error";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${bytes} B`;
}

function formatArch(arch: string): string {
  const lower = arch.trim().toLowerCase();
  if (lower === "aarch64" || lower === "arm64") return "arm64";
  if (lower === "x86_64" || lower === "x64" || lower === "amd64") return "x64";
  return arch || "unknown";
}

function formatPlatform(info: UpdaterLocalInfo | null): string {
  if (!info) return "Desktop";
  const archLabel = formatArch(info.arch);
  if (info.os === "macos") {
    return `macOS ${archLabel}`;
  }
  if (info.os === "windows") {
    return `Windows ${archLabel}`;
  }
  if (info.os === "linux") {
    return info.runningAppImage ? `Linux ${archLabel} (AppImage)` : `Linux ${archLabel}`;
  }
  return `${info.os} ${archLabel}`;
}

function formatPublishedAt(raw: string | null | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return "";
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return trimmed;
  return parsed.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function formatInstallStepDoneLabel(result: InstallUpdateResult | null): string {
  if (!result) return "Ready";
  switch (result.action) {
    case "mounted_dmg":
      return "Mounted DMG — drag app to Applications";
    case "opened_package":
    case "opened_installer":
    case "launched_installer":
      return result.launched
        ? "Installer opened — finish setup"
        : "Package downloaded — finish setup manually";
    case "replaced_appimage":
      return "Installed & relaunching";
    case "launched_appimage":
      return result.launched
        ? "AppImage launched"
        : "AppImage downloaded — run to launch";
    default:
      return result.launched ? "Update opened — finish setup" : "Update ready";
  }
}

function StepIcon({ state }: { state: StepState }): ReactElement {
  if (state === "done") return <Icon name="check" size={13} strokeWidth={2.2} />;
  if (state === "error") return <Icon name="x" size={13} strokeWidth={2.2} />;
  if (state === "active") {
    return <span className="auto-update-dialog__spinner" aria-hidden="true" />;
  }
  return <span className="auto-update-dialog__step-dot" aria-hidden="true" />;
}

export function AutoUpdateDialog({
  open,
  onClose,
  updaterInfo,
  status,
  checkResult,
  downloadedUpdate,
  installResult,
  error,
  autoCheckUpdates,
  onToggleAutoCheck,
  onRetry,
}: AutoUpdateDialogProps): ReactElement {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pointerDownOnBackdropRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);
  const [copied, setCopied] = useState(false);
  const titleId = useId();

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const asset = checkResult?.recommendedAsset ?? checkResult?.platformAssets[0] ?? null;
  const hasUpdate = Boolean(checkResult?.updateAvailable);
  const failed = status === "error";
  const finished = status === "downloaded" && installResult !== null;
  const upToDate = status === "up_to_date";
  const checking = status === "checking" || status === "idle" || status === "available";
  const busy = status === "downloading" || status === "installing" || checking;
  const downloaded = downloadedUpdate !== null;
  const publishedAtRaw = checkResult?.publishedAt?.trim() ?? "";
  const publishedLabel = formatPublishedAt(publishedAtRaw);
  const releaseNotes = checkResult?.releaseNotes?.trim() ?? "";

  const downloadState: StepState =
    status === "downloading"
      ? "active"
      : downloaded || status === "installing" || finished
        ? "done"
        : failed
          ? "error"
          : "pending";
  const installState: StepState =
    status === "installing"
      ? "active"
      : finished
        ? "done"
        : failed && downloaded
          ? "error"
          : "pending";

  const sizeLabel = asset ? formatBytes(asset.size) : "";
  const assetLabel = asset ? `${asset.name}${sizeLabel ? ` (${sizeLabel})` : ""}` : "";
  const fromVersion = checkResult?.currentVersion || updaterInfo?.currentVersion || "";
  const toVersion = checkResult?.tag || "";
  const releasesUrl =
    checkResult?.releaseUrl ||
    updaterInfo?.releasesUrl ||
    "https://github.com/AMD-hackton/codex-desktop/releases";

  let headline: string;
  if (failed) {
    headline = "Update failed";
  } else if (finished) {
    headline = installResult?.message || "Update ready";
  } else if (upToDate) {
    headline = "You're up to date";
  } else if (status === "installing") {
    headline = "Installing update…";
  } else if (status === "downloading") {
    headline = assetLabel ? `Downloading ${assetLabel}…` : "Downloading update…";
  } else {
    headline = "Checking for updates…";
  }

  const progressTone = failed ? "error" : finished || upToDate ? "done" : "busy";

  const handleCopy = async (value: string) => {
    try {
      await navigator.clipboard?.writeText(value);
    } catch {
      // Ignore clipboard failures in headless / restricted contexts.
    }
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1800);
  };

  return (
    <dialog
      ref={dialogRef}
      className="auto-update-dialog"
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => {
        pointerDownOnBackdropRef.current = event.target === dialogRef.current;
      }}
      onClick={(event) => {
        if (pointerDownOnBackdropRef.current && event.target === dialogRef.current) {
          onClose();
        }
        pointerDownOnBackdropRef.current = false;
      }}
    >
      <div className="auto-update-dialog__shell">
        <header className="auto-update-dialog__header">
          <div className="auto-update-dialog__header-main">
            <span className="auto-update-dialog__badge-icon" aria-hidden="true">
              <Icon name="auto-update" size={18} strokeWidth={1.85} />
            </span>
            <div className="auto-update-dialog__title-group">
              <h2 id={titleId} className="auto-update-dialog__title">
                Auto Update
              </h2>
              <p className="auto-update-dialog__subtitle">
                {fromVersion && toVersion && hasUpdate
                  ? `v${fromVersion.replace(/^v/i, "")} → ${toVersion}`
                  : `v${(fromVersion || "").replace(/^v/i, "")}`}
                {" · "}
                {formatPlatform(updaterInfo)}
              </p>
            </div>
          </div>

          <button
            type="button"
            className="auto-update-dialog__close"
            onClick={onClose}
            aria-label="Close auto update"
            title="Close auto update"
          >
            <Icon name="x" size={16} />
          </button>
        </header>

        <div className="auto-update-dialog__body">
          <p
            className="auto-update-dialog__headline"
            role="status"
            aria-live="polite"
            data-status={status}
          >
            {headline}
          </p>

          <div
            className={`auto-update-dialog__progress auto-update-dialog__progress--${progressTone}`}
            role="progressbar"
            aria-label="Update progress"
            aria-busy={busy}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={busy ? undefined : finished || upToDate ? 100 : 0}
            aria-valuetext={headline}
          >
            <span className="auto-update-dialog__progress-bar" />
          </div>

          {hasUpdate ? (
            <ol className="auto-update-dialog__steps" aria-label="Update steps">
              <li className="auto-update-dialog__step" data-state={downloadState}>
                <span className="auto-update-dialog__step-icon">
                  <StepIcon state={downloadState} />
                </span>
                <span className="auto-update-dialog__step-label">
                  {downloadState === "active"
                    ? "Downloading & verifying SHA-256…"
                    : downloadState === "done"
                      ? "Downloaded & SHA-256 verified"
                      : "Download"}
                </span>
              </li>
              <li className="auto-update-dialog__step" data-state={installState}>
                <span className="auto-update-dialog__step-icon">
                  <StepIcon state={installState} />
                </span>
                <span className="auto-update-dialog__step-label">
                  {installState === "active"
                    ? "Installing…"
                    : installState === "done"
                      ? formatInstallStepDoneLabel(installResult)
                      : "Install"}
                </span>
              </li>
            </ol>
          ) : null}

          {releaseNotes ? (
            <details
              style={{
                border: "1px solid var(--border)",
                borderRadius: "var(--radius-sm)",
                background: "var(--bg-inset)",
                padding: "7px 10px",
                fontSize: "12px",
                color: "var(--text-secondary)",
              }}
            >
              <summary style={{ cursor: "pointer", color: "var(--text)", fontWeight: 500 }}>
                Release notes{publishedLabel ? ` · Published ${publishedLabel}` : ""}
              </summary>
              <pre
                style={{
                  margin: "8px 0 0",
                  maxHeight: "160px",
                  overflowY: "auto",
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                  fontFamily: "var(--font-ui)",
                  fontSize: "12px",
                  lineHeight: 1.45,
                  color: "var(--text-secondary)",
                }}
              >
                {releaseNotes}
              </pre>
            </details>
          ) : publishedLabel ? (
            <p
              style={{
                margin: 0,
                fontSize: "11.5px",
                lineHeight: 1.4,
                color: "var(--text-muted)",
              }}
            >
              Published <time dateTime={publishedAtRaw} title={publishedAtRaw}>{publishedLabel}</time>
            </p>
          ) : null}

          <p
            style={{
              margin: 0,
              fontSize: "11.5px",
              lineHeight: 1.4,
              color: "var(--text-muted)",
            }}
          >
            Downloads are SHA-256 checksum-verified (no Ed25519 signature yet).
          </p>

          {error ? (
            <div className="auto-update-dialog__banner auto-update-dialog__banner--error" role="alert">
              <strong>Update check or verification failed</strong>
              <span>{error}</span>
            </div>
          ) : null}

          {finished && installResult?.commandHint ? (
            <div className="auto-update-dialog__sha-row">
              <code className="auto-update-dialog__sha-code">{installResult.commandHint}</code>
              <button
                type="button"
                className="auto-update-dialog__btn auto-update-dialog__btn--sm"
                aria-label="Copy install command"
                onClick={() => void handleCopy(installResult.commandHint ?? "")}
              >
                <Icon name={copied ? "check" : "copy"} size={12} />
                <span>{copied ? "Copied" : "Copy"}</span>
              </button>
            </div>
          ) : null}

          {!busy ? (
            <div className="auto-update-dialog__actions">
              {failed ? (
                <button
                  type="button"
                  className="auto-update-dialog__btn auto-update-dialog__btn--primary"
                  onClick={onRetry}
                >
                  <Icon name="refresh" size={14} />
                  <span>Try again</span>
                </button>
              ) : null}
              {failed ? (
                <button
                  type="button"
                  className="auto-update-dialog__btn"
                  onClick={() => void openUpdaterExternalUrl(releasesUrl)}
                >
                  <Icon name="external" size={14} />
                  <span>View releases on GitHub</span>
                </button>
              ) : null}
              <button type="button" className="auto-update-dialog__btn" onClick={onClose}>
                <span>Close</span>
              </button>
            </div>
          ) : null}

          <div className="auto-update-dialog__pref-row">
            <div>
              <div className="auto-update-dialog__pref-title">Automatically check for updates</div>
              <div className="auto-update-dialog__pref-desc">
                Checks latest GitHub releases on launch and periodically in the background.
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoCheckUpdates}
              aria-label="Automatically check for updates"
              className="auto-update-dialog__switch"
              onClick={() => onToggleAutoCheck(!autoCheckUpdates)}
            >
              <span className="auto-update-dialog__switch-thumb" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}
