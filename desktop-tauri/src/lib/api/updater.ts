import { invoke } from "@tauri-apps/api/core";

export type UpdaterStatus =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "downloaded"
  | "installing"
  | "error";

export interface UpdaterLocalInfo {
  currentVersion: string;
  os: string;
  arch: string;
  runningAppImage: string | null;
  releaseRepo: string;
  releasesUrl: string;
}

export interface ReleaseAssetInfo {
  name: string;
  size: number;
  sha256: string;
  downloadUrl: string;
  platformLabel: string;
  packageKind: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  tag: string;
  updateAvailable: boolean;
  prerelease: boolean;
  publishedAt: string | null;
  codexEngineTag: string | null;
  releaseUrl: string;
  releaseNotes: string | null;
  recommendedAsset: ReleaseAssetInfo | null;
  platformAssets: ReleaseAssetInfo[];
}

export interface DownloadedUpdateInfo {
  filePath: string;
  fileName: string;
  sha256: string;
  sizeBytes: number;
  verified: boolean;
  cached: boolean;
}

export interface InstallUpdateResult {
  action: string;
  launched: boolean;
  filePath: string;
  message: string;
  commandHint: string | null;
}

export interface UpdaterPrefs {
  autoCheck: boolean;
}

export const FALLBACK_DESKTOP_VERSION = "0.2.10";

export function normalizeDesktopVersion(version?: string | null): string {
  const trimmed = typeof version === "string" ? version.trim().replace(/^v/i, "") : "";
  return trimmed || FALLBACK_DESKTOP_VERSION;
}

export function formatDesktopAppVersion(version?: string | null): string {
  return `Desktop app v${normalizeDesktopVersion(version)}`;
}

const UPDATER_PREFS_STORAGE_KEY = "codex.desktop.updater.v1";

export function readUpdaterPrefs(): UpdaterPrefs {
  if (typeof window === "undefined") {
    return { autoCheck: true };
  }
  try {
    const raw = window.localStorage.getItem(UPDATER_PREFS_STORAGE_KEY);
    if (!raw) return { autoCheck: true };
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as { autoCheck?: unknown }).autoCheck === "boolean"
    ) {
      return { autoCheck: (parsed as { autoCheck: boolean }).autoCheck };
    }
  } catch {
    // Ignore storage read failures in restricted webviews.
  }
  return { autoCheck: true };
}

export function writeUpdaterPrefs(next: UpdaterPrefs): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      UPDATER_PREFS_STORAGE_KEY,
      JSON.stringify({ autoCheck: Boolean(next.autoCheck) }),
    );
  } catch {
    // Ignore storage write failures in restricted webviews.
  }
}

export function formatUpdaterError(err: unknown): string {
  if (err && typeof err === "object") {
    const rec = err as { code?: unknown; message?: unknown };
    const msg = typeof rec.message === "string" && rec.message.trim() ? rec.message.trim() : "";
    const code = typeof rec.code === "string" && rec.code.trim() ? rec.code.trim() : "";
    if (msg && code) return `${msg} (${code})`;
    if (msg) return msg;
  }
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err.trim()) return err.trim();
  return "Unknown auto-update error";
}

export function desktopUpdaterInfo(): Promise<UpdaterLocalInfo> {
  return invoke<UpdaterLocalInfo>("desktop_updater_info");
}

export function desktopUpdaterCheck(
  manifestUrl?: string | null,
): Promise<UpdateCheckResult> {
  return invoke<UpdateCheckResult>("desktop_updater_check", {
    manifestUrl: manifestUrl?.trim() || null,
  });
}

export function desktopUpdaterDownload(params: {
  assetName: string;
  downloadUrl: string;
  expectedSha256: string;
  tag: string;
}): Promise<DownloadedUpdateInfo> {
  return invoke<DownloadedUpdateInfo>("desktop_updater_download", {
    assetName: params.assetName,
    downloadUrl: params.downloadUrl,
    expectedSha256: params.expectedSha256,
    tag: params.tag,
  });
}

export function desktopUpdaterInstall(params: {
  filePath: string;
  expectedSha256: string;
}): Promise<InstallUpdateResult> {
  return invoke<InstallUpdateResult>("desktop_updater_install", {
    filePath: params.filePath,
    expectedSha256: params.expectedSha256,
  });
}

export async function openUpdaterExternalUrl(url: string): Promise<void> {
  try {
    await invoke<void>("open_external_url", { url });
  } catch {
    if (typeof window !== "undefined") {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }
}
