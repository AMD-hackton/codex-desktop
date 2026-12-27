import { invoke } from "@tauri-apps/api/core";

export type PythonRuntimeState =
  | "ready"
  | "installing"
  | "bundled_only"
  | "unavailable"
  | "error";

export interface PythonRuntimeStatus {
  ready: boolean;
  state: PythonRuntimeState;
  uvBin: string | null;
  uvVersion: string | null;
  uvBundled: boolean;
  pythonBin: string | null;
  pythonVersion: string | null;
  pythonBundled: boolean;
  venvDir: string | null;
  docPackagesReady: boolean;
  docPackages: string[];
  wheelhouseBundled?: boolean;
  message: string | null;
}

export function desktopPythonRuntimeStatus(): Promise<PythonRuntimeStatus> {
  return invoke<PythonRuntimeStatus>("desktop_python_runtime_status");
}

export function desktopPythonRuntimePrepare(): Promise<PythonRuntimeStatus> {
  return invoke<PythonRuntimeStatus>("desktop_python_runtime_prepare");
}

export function desktopPythonRuntimeReset(
  fullReset = false,
): Promise<PythonRuntimeStatus> {
  return invoke<PythonRuntimeStatus>("desktop_python_runtime_reset", {
    fullReset,
  });
}

export async function listenPythonRuntimeStatus(
  onStatus: (status: PythonRuntimeStatus) => void,
): Promise<() => void> {
  try {
    const { listen } = await import("@tauri-apps/api/event");
    return await listen<PythonRuntimeStatus>(
      "desktop://python-runtime-status",
      (event) => {
        if (event.payload && typeof event.payload === "object") {
          onStatus(event.payload);
        }
      },
    );
  } catch {
    return () => {};
  }
}

export function formatPythonRuntimeSummary(status: PythonRuntimeStatus | null): string {
  if (!status) {
    return "Checking runtime…";
  }

  const pyVersion = status.pythonVersion?.trim();
  const pyLabel = pyVersion
    ? `Python ${pyVersion}`
    : status.pythonBin?.trim()
      ? "Python"
      : null;

  const uvVersion = status.uvVersion?.trim();
  const uvLabel = uvVersion
    ? `uv ${uvVersion}`
    : status.uvBin?.trim()
      ? "uv"
      : null;

  if (status.state === "installing") {
    if (status.ready) {
      return pyLabel
        ? `${pyLabel} · Installing document libraries…`
        : "Installing document libraries…";
    }
    return uvLabel
      ? `Installing portable Python via ${uvLabel}…`
      : "Installing portable Python…";
  }

  if (status.state === "error") {
    return status.message?.trim() || "Setup failed";
  }

  const runtimeMessage = status.message?.trim() ?? "";
  const isOfflineMessage = /offline/i.test(runtimeMessage);

  if (status.state === "bundled_only") {
    const stagedLabel = isOfflineMessage
      ? "Offline (archive staged · prepare required)"
      : "Archive staged (prepare required)";
    return [uvLabel, stagedLabel].filter(Boolean).join(" · ");
  }

  if (status.state === "ready" || status.ready) {
    const docStatus = status.docPackagesReady
      ? status.ready && status.wheelhouseBundled === true
        ? "Document libraries ready (offline)"
        : "Document libraries ready"
      : runtimeMessage
        ? isOfflineMessage
          ? "Offline (base runtime ready)"
          : "Base runtime ready · Document libraries pending"
        : "Preparing document libraries…";
    return [pyLabel, uvLabel, docStatus].filter(Boolean).join(" · ");
  }

  return "Unavailable (Python & uv not found)";
}
