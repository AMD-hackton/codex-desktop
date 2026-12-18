import { useEffect, useId, useMemo, useRef, useState, type ReactElement } from "react";
import {
  openUpdaterExternalUrl,
  type DownloadedUpdateInfo,
  type InstallUpdateResult,
  type ReleaseAssetInfo,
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
  onCheckForUpdates(): void;
  onDownloadAsset(asset: ReleaseAssetInfo): void;
  onInstallUpdate(downloaded: DownloadedUpdateInfo): void;
  onClearError?(): void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "Size unknown";
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${bytes} B`;
}

function formatPlatform(info: UpdaterLocalInfo | null): string {
  if (!info) return "Desktop";
  if (info.os === "macos") {
    return info.arch === "aarch64" ? "macOS arm64" : "macOS x64";
  }
  if (info.os === "windows") {
    return "Windows x64";
  }
  if (info.os === "linux") {
    return info.runningAppImage ? "Linux x64 (AppImage)" : "Linux x64";
  }
  return `${info.os} ${info.arch}`;
}

function statusPillInfo(
  status: UpdaterStatus,
  checkResult: UpdateCheckResult | null,
): { label: string; tone: string } {
  switch (status) {
    case "checking":
      return { label: "Checking…", tone: "neutral" };
    case "downloading":
      return { label: "Downloading & verifying SHA-256…", tone: "available" };
    case "downloaded":
      return { label: "Verified & ready to install", tone: "verified" };
    case "installing":
      return { label: "Launching installer…", tone: "available" };
    case "available":
      return {
        label: checkResult?.tag ? `Update ${checkResult.tag} available` : "Update available",
        tone: "available",
      };
    case "up_to_date":
      return { label: "Up to date", tone: "up_to_date" };
    case "error":
      return { label: "Update error", tone: "error" };
    case "idle":
    default:
      return { label: "Ready to check", tone: "neutral" };
  }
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
  onCheckForUpdates,
  onDownloadAsset,
  onInstallUpdate,
  onClearError,
}: AutoUpdateDialogProps): ReactElement {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pointerDownOnBackdropRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  const [selectedAssetName, setSelectedAssetName] = useState<string>("");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const titleId = useId();
  const selectId = useId();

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

  const platformAssets = useMemo(
    () => checkResult?.platformAssets ?? [],
    [checkResult],
  );

  useEffect(() => {
    if (platformAssets.length === 0) {
      setSelectedAssetName("");
      return;
    }
    const stillExists = platformAssets.some((a) => a.name === selectedAssetName);
    if (!stillExists) {
      setSelectedAssetName(
        checkResult?.recommendedAsset?.name ?? platformAssets[0]?.name ?? "",
      );
    }
  }, [platformAssets, selectedAssetName, checkResult?.recommendedAsset?.name]);

  const selectedAsset = useMemo(
    () =>
      platformAssets.find((a) => a.name === selectedAssetName) ??
      checkResult?.recommendedAsset ??
      platformAssets[0] ??
      null,
    [platformAssets, selectedAssetName, checkResult?.recommendedAsset],
  );

  const activeDownload =
    downloadedUpdate &&
    selectedAsset &&
    downloadedUpdate.fileName === selectedAsset.name &&
    downloadedUpdate.sha256.toLowerCase() === selectedAsset.sha256.toLowerCase()
      ? downloadedUpdate
      : null;

  const activeInstall =
    installResult && activeDownload && installResult.filePath === activeDownload.filePath
      ? installResult
      : installResult && !activeDownload
        ? installResult
        : null;

  const pill = statusPillInfo(status, checkResult);
  const busy = status === "checking" || status === "downloading" || status === "installing";
  const currentVersionLabel = checkResult?.currentVersion
    ? `v${checkResult.currentVersion}`
    : updaterInfo?.currentVersion
      ? `v${updaterInfo.currentVersion}`
      : "v0.2.5";
  const latestVersionLabel = checkResult?.tag
    ? checkResult.tag
    : status === "checking"
      ? "Checking…"
      : "Not checked";
  const releasesUrl =
    checkResult?.releaseUrl ||
    updaterInfo?.releasesUrl ||
    "https://github.com/AMD-hackton/codex-desktop/releases";

  const handleCopy = async (id: string, value: string) => {
    try {
      await navigator.clipboard?.writeText(value);
    } catch {
      // Ignore clipboard failures in headless / restricted contexts.
    }
    setCopiedId(id);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedId(null);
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
                {updaterInfo?.releaseRepo ?? "AMD-hackton/codex-desktop"} · SHA-256 verified releases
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
          <div className="auto-update-dialog__summary">
            <div className="auto-update-dialog__stat">
              <span className="auto-update-dialog__stat-label">Current version</span>
              <span className="auto-update-dialog__stat-value">{currentVersionLabel}</span>
            </div>
            <div className="auto-update-dialog__stat">
              <span className="auto-update-dialog__stat-label">Platform</span>
              <span className="auto-update-dialog__stat-value">{formatPlatform(updaterInfo)}</span>
            </div>
            <div className="auto-update-dialog__stat">
              <span className="auto-update-dialog__stat-label">Latest release</span>
              <span className="auto-update-dialog__stat-value">
                {latestVersionLabel}
                {checkResult?.codexEngineTag ? ` · ${checkResult.codexEngineTag}` : ""}
              </span>
            </div>
            <div className="auto-update-dialog__stat">
              <span className="auto-update-dialog__stat-label">Status</span>
              <span
                className={`auto-update-dialog__pill auto-update-dialog__pill--${pill.tone}`}
                role="status"
                aria-live="polite"
              >
                {pill.label}
              </span>
            </div>
          </div>

          {error ? (
            <div className="auto-update-dialog__banner auto-update-dialog__banner--error" role="alert">
              <strong>Update check or verification failed</strong>
              <span>{error}</span>
            </div>
          ) : null}

          {checkResult?.updateAvailable ? (
            <div className="auto-update-dialog__package">
              {selectedAsset ? (
                <>
                  <label htmlFor={selectId} className="auto-update-dialog__field-label">
                    Installer package
                  </label>
                  <select
                    id={selectId}
                    aria-label="Installer package"
                    className="auto-update-dialog__select"
                    value={selectedAsset.name}
                    disabled={busy}
                    onChange={(event) => {
                      setSelectedAssetName(event.target.value);
                      onClearError?.();
                    }}
                  >
                    {platformAssets.map((asset) => (
                      <option key={asset.name} value={asset.name}>
                        {asset.name} ({asset.packageKind} · {formatBytes(asset.size)})
                      </option>
                    ))}
                  </select>

                  <div className="auto-update-dialog__meta-row">
                    <span>{selectedAsset.platformLabel}</span>
                    <span>{selectedAsset.packageKind}</span>
                    <span>{formatBytes(selectedAsset.size)}</span>
                  </div>

                  <div className="auto-update-dialog__sha-row">
                    <code className="auto-update-dialog__sha-code" title={selectedAsset.sha256}>
                      SHA-256: {selectedAsset.sha256}
                    </code>
                    <button
                      type="button"
                      className="auto-update-dialog__btn auto-update-dialog__btn--sm"
                      aria-label="Copy SHA-256 checksum"
                      onClick={() => void handleCopy("sha256", selectedAsset.sha256)}
                    >
                      <Icon name={copiedId === "sha256" ? "check" : "copy"} size={12} />
                      <span>{copiedId === "sha256" ? "Copied" : "Copy SHA-256"}</span>
                    </button>
                  </div>
                </>
              ) : (
                <p className="auto-update-dialog__subtitle">
                  No prebuilt installer for this platform was listed in this release.
                </p>
              )}

              {activeDownload ? (
                <div
                  className="auto-update-dialog__banner auto-update-dialog__banner--status"
                  role="status"
                  aria-live="polite"
                >
                  <strong>
                    SHA-256 checksum verified ({formatBytes(activeDownload.sizeBytes)})
                  </strong>
                  <span className="auto-update-dialog__banner-path">{activeDownload.filePath}</span>
                </div>
              ) : null}

              {activeInstall ? (
                <div
                  className="auto-update-dialog__banner auto-update-dialog__banner--status"
                  role="status"
                  aria-live="polite"
                >
                  <strong>{activeInstall.message}</strong>
                  {activeInstall.commandHint ? (
                    <div className="auto-update-dialog__sha-row">
                      <code className="auto-update-dialog__sha-code">
                        {activeInstall.commandHint}
                      </code>
                      <button
                        type="button"
                        className="auto-update-dialog__btn auto-update-dialog__btn--sm"
                        aria-label="Copy install command"
                        onClick={() => void handleCopy("install-cmd", activeInstall.commandHint ?? "")}
                      >
                        <Icon name={copiedId === "install-cmd" ? "check" : "copy"} size={12} />
                        <span>{copiedId === "install-cmd" ? "Copied" : "Copy"}</span>
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {selectedAsset ? (
                <div className="auto-update-dialog__actions">
                  {!activeDownload ? (
                    <button
                      type="button"
                      className="auto-update-dialog__btn auto-update-dialog__btn--primary"
                      disabled={busy}
                      onClick={() => onDownloadAsset(selectedAsset)}
                    >
                      <Icon name="auto-update" size={14} />
                      <span>
                        {status === "downloading"
                          ? "Downloading & verifying…"
                          : "Download & verify update"}
                      </span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="auto-update-dialog__btn auto-update-dialog__btn--primary"
                      disabled={busy}
                      onClick={() => onInstallUpdate(activeDownload)}
                    >
                      <Icon name="check" size={14} />
                      <span>
                        {status === "installing" ? "Installing…" : "Install update"}
                      </span>
                    </button>
                  )}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="auto-update-dialog__pref-row">
            <div>
              <div className="auto-update-dialog__pref-title">
                Automatically check for updates
              </div>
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

          {checkResult?.releaseNotes ? (
            <section className="auto-update-dialog__notes" aria-label="Release notes">
              <span className="auto-update-dialog__field-label">Release notes</span>
              <pre className="auto-update-dialog__notes-body">{checkResult.releaseNotes}</pre>
            </section>
          ) : null}

          <div className="auto-update-dialog__actions">
            <button
              type="button"
              className="auto-update-dialog__btn"
              aria-label="Check for updates"
              disabled={busy}
              onClick={onCheckForUpdates}
            >
              <Icon name="refresh" size={14} />
              <span>{status === "checking" ? "Checking…" : "Check for updates"}</span>
            </button>

            <button
              type="button"
              className="auto-update-dialog__btn"
              onClick={() => void openUpdaterExternalUrl(releasesUrl)}
            >
              <Icon name="external" size={14} />
              <span>View releases on GitHub</span>
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}
