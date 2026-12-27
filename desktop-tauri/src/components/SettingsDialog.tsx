import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import {
  getAppearanceSnapshot,
  resetAppearance,
  subscribeAppearance,
} from "../lib/appearance";
import { buildDiagnosticBundle } from "../lib/api/distribution";
import type {
  GuardianReviewRecord,
  WindowsSandboxSetupMode,
} from "../lib/api/security";
import type { ConfigRequirements } from "../lib/protocol/v2/ConfigRequirements";
import type { Model } from "../lib/protocol/v2/Model";
import type { PermissionProfileSummary } from "../lib/protocol/v2/PermissionProfileSummary";
import type { WindowsWorldWritableWarningNotification } from "../lib/protocol/v2/WindowsWorldWritableWarningNotification";
import type { EngineProvider } from "../lib/rpc";
import { reasoningEffortsFor } from "../lib/api/models";
import {
  DESKTOP_WORKSPACE_PERMISSION_DESCRIPTION,
  filterVisiblePermissionProfiles,
  toPermissionPickerOptions,
} from "../lib/api/permissions";
import { desktopUpdaterInfo, formatDesktopAppVersion } from "../lib/api/updater";
import {
  desktopPythonRuntimePrepare,
  desktopPythonRuntimeReset,
  desktopPythonRuntimeStatus,
  formatPythonRuntimeSummary,
  listenPythonRuntimeStatus,
  type PythonRuntimeStatus,
} from "../lib/api/pythonRuntime";
import { store, type EngineInfo } from "../store/appStore";
import { Icon } from "./icons";
import { ModelPicker } from "./panels/ModelPicker";
import { AccountPanel } from "./panels/AccountPanel";
import { PermissionPicker } from "./panels/PermissionPicker";
import { SettingsTabs } from "./panels/SettingsTabs";
import type { SettingsTabKey } from "./panels/SettingsTabs";
import { SettingsPluginsPanel } from "./plugins/SettingsPluginsPanel";
import { SettingsWebToolsPanel } from "./web-tools/SettingsWebToolsPanel";
import { SettingsComputerUsePanel } from "./computer-use/SettingsComputerUsePanel";
import {
  GeneralSettingsPanel,
  type ExternalImportStatusMap,
} from "./settings/GeneralSettingsPanel";
import {
  ConfigSettingsPanel,
  type ConfigWarningBanner,
} from "./settings/ConfigSettingsPanel";
import { ExperimentalSettingsPanel } from "./settings/ExperimentalSettingsPanel";
import {
  SecuritySettingsPanel,
  type ManagedRequirementEntry,
  type WindowsSandboxSetupState,
} from "./settings/SecuritySettingsPanel";
import "./settings.css";

const RELEASE_TARGETS = [
  "macOS arm64",
  "macOS x64",
  "Windows x64",
  "Linux x64",
] as const;

const SHA256_VERIFICATION_COMMANDS = [
  { id: "linux", label: "Linux", command: "sha256sum -c SHA256SUMS.txt" },
  { id: "macos", label: "macOS", command: "shasum -a 256 -c SHA256SUMS.txt" },
  {
    id: "windows",
    label: "Windows",
    command: "certutil -hashfile <installer> SHA256",
  },
] as const;

function formatRequirementToken(value: string): string {
  if (value === "read-only") return "Read only";
  if (value === "danger-full-access") return "Full access";
  const normalized = value.replace(/[-_]+/g, " ").trim();
  if (!normalized) return value;
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

function buildManagedRequirementEntries(
  requirements: ConfigRequirements | null | undefined,
): ManagedRequirementEntry[] | null {
  if (!requirements) return null;
  const entries: ManagedRequirementEntry[] = [];
  if (Array.isArray(requirements.allowedApprovalPolicies)) {
    entries.push({
      key: "Allowed approval policies",
      value:
        requirements.allowedApprovalPolicies.length === 0
          ? "None permitted (0)"
          : requirements.allowedApprovalPolicies
              .map((item) =>
                typeof item === "string" ? formatRequirementToken(item) : "Custom policy",
              )
              .join(", "),
      source: "managed",
    });
  }
  if (Array.isArray(requirements.allowedSandboxModes)) {
    entries.push({
      key: "Allowed sandbox modes",
      value:
        requirements.allowedSandboxModes.length === 0
          ? "None permitted (0)"
          : requirements.allowedSandboxModes
              .map((item) =>
                typeof item === "string" ? formatRequirementToken(item) : String(item),
              )
              .join(", "),
      source: "managed",
    });
  }
  if (Array.isArray(requirements.allowedApprovalsReviewers)) {
    entries.push({
      key: "Allowed approval reviewers",
      value:
        requirements.allowedApprovalsReviewers.length === 0
          ? "None permitted (0)"
          : requirements.allowedApprovalsReviewers
              .map((item) =>
                typeof item === "string" ? formatRequirementToken(item) : String(item),
              )
              .join(", "),
      source: "managed",
    });
  }
  if (Array.isArray(requirements.allowedWindowsSandboxImplementations)) {
    entries.push({
      key: "Allowed Windows sandbox modes",
      value:
        requirements.allowedWindowsSandboxImplementations.length === 0
          ? "None permitted (0)"
          : requirements.allowedWindowsSandboxImplementations
              .map((item) =>
                typeof item === "string" ? formatRequirementToken(item) : String(item),
              )
              .join(", "),
      source: "managed",
    });
  }
  const rawPermissionProfiles: unknown = requirements.allowedPermissionProfiles;
  if (Array.isArray(rawPermissionProfiles)) {
    entries.push({
      key: "Allowed permission profiles",
      value:
        rawPermissionProfiles.length === 0
          ? "None permitted (0)"
          : rawPermissionProfiles
              .map((item) =>
                typeof item === "string" ? formatRequirementToken(item) : String(item),
              )
              .join(", "),
      source: "managed",
    });
  } else if (rawPermissionProfiles != null && typeof rawPermissionProfiles === "object") {
    const profileEntries = Object.entries(
      rawPermissionProfiles as Record<string, unknown>,
    ).filter(([, allowed]) => typeof allowed === "boolean");
    if (profileEntries.length > 0 || Object.keys(rawPermissionProfiles).length === 0) {
      entries.push({
        key: "Allowed permission profiles",
        value:
          profileEntries.length === 0
            ? "None permitted (0)"
            : profileEntries
                .map(
                  ([id, allowed]) =>
                    `${formatRequirementToken(id)}: ${allowed ? "Allowed" : "Restricted"}`,
                )
                .join(", "),
        source: "managed",
      });
    }
  }
  if (typeof requirements.defaultPermissions === "string" && requirements.defaultPermissions.trim()) {
    entries.push({
      key: "Default permission profile",
      value: requirements.defaultPermissions.trim(),
      source: "managed",
    });
  }
  if (Array.isArray(requirements.allowedWebSearchModes)) {
    entries.push({
      key: "Allowed web search modes",
      value:
        requirements.allowedWebSearchModes.length === 0
          ? "None permitted (0)"
          : requirements.allowedWebSearchModes
              .map((item) =>
                typeof item === "string" ? formatRequirementToken(item) : String(item),
              )
              .join(", "),
      source: "managed",
    });
  }
  if (typeof requirements.allowRemoteControl === "boolean") {
    entries.push({
      key: "Remote control",
      value: requirements.allowRemoteControl ? "Allowed" : "Restricted",
      source: "managed",
    });
  }
  if (typeof requirements.allowManagedHooksOnly === "boolean") {
    entries.push({
      key: "Managed hooks only",
      value: requirements.allowManagedHooksOnly ? "Required" : "Optional",
      source: "managed",
    });
  }
  if (typeof requirements.allowAppshots === "boolean") {
    entries.push({
      key: "Appshots",
      value: requirements.allowAppshots ? "Allowed" : "Restricted",
      source: "managed",
    });
  }
  if (typeof requirements.enforceResidency === "string" && requirements.enforceResidency.trim()) {
    entries.push({
      key: "Residency requirement",
      value: requirements.enforceResidency.trim(),
      source: "managed",
    });
  }
  if (requirements.computerUse != null && typeof requirements.computerUse === "object") {
    if (typeof requirements.computerUse.allowLockedComputerUse === "boolean") {
      entries.push({
        key: "Locked computer use",
        value: requirements.computerUse.allowLockedComputerUse ? "Allowed" : "Restricted",
        source: "managed",
      });
    }
  }
  if (
    requirements.featureRequirements != null &&
    typeof requirements.featureRequirements === "object"
  ) {
    const featureEntries = Object.entries(requirements.featureRequirements).filter(
      ([, enabled]) => typeof enabled === "boolean",
    );
    if (featureEntries.length > 0) {
      entries.push({
        key: "Feature requirements",
        value: featureEntries
          .map(([name, enabled]) => `${name}: ${enabled ? "Enabled" : "Disabled"}`)
          .join(", "),
        source: "managed",
      });
    }
  }
  if (requirements.network != null && typeof requirements.network === "object") {
    const net = requirements.network;
    const parts: string[] = [];
    if (typeof net.enabled === "boolean") {
      parts.push(net.enabled ? "Enabled" : "Disabled");
    }
    if (net.managedAllowedDomainsOnly === true) {
      parts.push("Managed allowlist only");
    }
    if (Array.isArray(net.allowedDomains)) {
      parts.push(
        net.allowedDomains.length === 0
          ? "Allowed domains: None permitted (0)"
          : `Allowed domains: ${net.allowedDomains.join(", ")}`,
      );
    }
    if (Array.isArray(net.deniedDomains) && net.deniedDomains.length > 0) {
      parts.push(`Denied domains: ${net.deniedDomains.join(", ")}`);
    }
    if (
      net.domains != null &&
      typeof net.domains === "object" &&
      !Array.isArray(net.allowedDomains) &&
      !Array.isArray(net.deniedDomains)
    ) {
      const domainRules = Object.entries(net.domains).filter(
        ([, perm]) => perm === "allow" || perm === "deny",
      );
      if (domainRules.length > 0) {
        parts.push(
          `Domains: ${domainRules.map(([host, perm]) => `${host} (${perm})`).join(", ")}`,
        );
      }
    }
    if (typeof net.allowLocalBinding === "boolean") {
      parts.push(`Local binding: ${net.allowLocalBinding ? "Allowed" : "Restricted"}`);
    }
    if (typeof net.allowUpstreamProxy === "boolean") {
      parts.push(`Upstream proxy: ${net.allowUpstreamProxy ? "Allowed" : "Restricted"}`);
    }
    if (typeof net.httpPort === "number") {
      parts.push(`HTTP port ${net.httpPort}`);
    }
    if (typeof net.socksPort === "number") {
      parts.push(`SOCKS port ${net.socksPort}`);
    }
    if (parts.length > 0) {
      entries.push({
        key: "Network requirements",
        value: parts.join(" · "),
        source: "managed",
      });
    }
  }
  return entries;
}

export type SettingsDialogProps = {
  open: boolean;
  onClose(): void;
  connected: boolean;
  cwd: string;
  engine: EngineInfo | null;
  models: Model[];
  model: string | null;
  effort: string | null;
  onSelectModel(id: string): void;
  onSelectEffort(effort: string | null): void;
  profiles: PermissionProfileSummary[];
  permissionProfile: string | null;
  onSelectPermission(id: string): void;
  provider: EngineProvider | null;
  /** Tab to reveal on open (Help -> About asks for the About panel). */
  initialTab?: SettingsTabKey;
  tabRequestKey?: number;
  onBrowsePlugins?: () => void;
  onTryPluginPrompt?: (prompt: string) => void;
  threadId?: string | null;
  threadCount?: number;
  activeItemCount?: number;
  configWarnings?: ConfigWarningBanner[];
  onClearConfigWarnings?: (matcher: (warning: ConfigWarningBanner) => boolean) => void;
  externalImportStatus?: ExternalImportStatusMap;
  onOpenCommandPalette?: () => void;
  onOpenConfigFile?: (path: string) => void;
  guardianReviews?: GuardianReviewRecord[];
  worldWritableWarning?: WindowsWorldWritableWarningNotification | null;
  sandboxSetupState?: WindowsSandboxSetupState | null;
  onSandboxSetupStarted?: (mode: WindowsSandboxSetupMode) => void;
  onSandboxSetupFailed?: (errorMessage: string | null) => void;
  configRequirements?: ConfigRequirements | null;
  managedRequirements?: ManagedRequirementEntry[] | null;
  onInspectMcpServer?: (serverName: string) => void;
  onOpenAutoUpdate?: () => void;
  transportStatus?: string | null;
  appVersion?: string | null;
};

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

function formatFontScaleLabel(scale: string): string {
  if (scale === "sm") return "Small";
  if (scale === "lg") return "Large";
  return "Default";
}

function formatContentWidthLabel(width: string): string {
  if (width === "wide") return "Wide";
  if (width === "full") return "Full";
  return "Standard";
}

export function SettingsDialog({
  open,
  onClose,
  connected,
  cwd,
  engine,
  models,
  model,
  effort,
  onSelectModel,
  onSelectEffort,
  profiles,
  permissionProfile,
  onSelectPermission,
  provider,
  initialTab,
  tabRequestKey,
  onBrowsePlugins,
  onTryPluginPrompt,
  threadId = null,
  threadCount,
  activeItemCount,
  configWarnings,
  onClearConfigWarnings,
  externalImportStatus,
  onOpenCommandPalette,
  onOpenConfigFile,
  guardianReviews,
  worldWritableWarning = null,
  sandboxSetupState = null,
  onSandboxSetupStarted,
  onSandboxSetupFailed,
  configRequirements = null,
  managedRequirements,
  onInspectMcpServer,
  onOpenAutoUpdate,
  transportStatus = null,
  appVersion = null,
}: SettingsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const isWorkMode = appearance.interfaceMode === "work";
  const [activeTab, setActiveTab] = useState<SettingsTabKey>(() => {
    const base = initialTab ?? "general";
    return isWorkMode && (base === "config" || base === "experimental") ? "general" : base;
  });
  const [prevSync, setPrevSync] = useState({ initialTab, tabRequestKey });
  const [copiedChecksumId, setCopiedChecksumId] = useState<string | null>(null);
  const [fetchedVersion, setFetchedVersion] = useState<string | null>(null);
  const [pythonRuntime, setPythonRuntime] = useState<PythonRuntimeStatus | null>(null);
  const [pythonPreparing, setPythonPreparing] = useState(false);
  const [pythonResetting, setPythonResetting] = useState(false);
  const [pythonResetMode, setPythonResetMode] = useState<"repair" | "full" | null>(null);
  const [confirmFullReset, setConfirmFullReset] = useState(false);
  const [pythonPrepareError, setPythonPrepareError] = useState<string | null>(null);
  const [bundleStatus, setBundleStatus] = useState<{
    redactedCount: number;
    filename: string;
  } | null>(null);
  const [bundleError, setBundleError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  const prepareSeqRef = useRef(0);
  const pythonPreparingRef = useRef(false);
  if (prevSync.initialTab !== initialTab || prevSync.tabRequestKey !== tabRequestKey) {
    setPrevSync({ initialTab, tabRequestKey });
    const nextTab = initialTab ?? "general";
    setActiveTab(
      isWorkMode && (nextTab === "config" || nextTab === "experimental")
        ? "general"
        : nextTab,
    );
  }

  const effectiveTab: SettingsTabKey =
    isWorkMode && (activeTab === "config" || activeTab === "experimental")
      ? "general"
      : activeTab;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      prepareSeqRef.current += 1;
      pythonPreparingRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (isWorkMode && (activeTab === "config" || activeTab === "experimental")) {
      setActiveTab("general");
    }
  }, [isWorkMode, activeTab]);

  useEffect(() => {
    if (!open || appVersion || fetchedVersion) return;
    let cancelled = false;
    desktopUpdaterInfo()
      .then((info) => {
        if (!cancelled && info?.currentVersion) {
          setFetchedVersion(info.currentVersion);
        }
      })
      .catch(() => {
        // Running outside Tauri shell falls back to FALLBACK_DESKTOP_VERSION.
      });
    return () => {
      cancelled = true;
    };
  }, [open, appVersion, fetchedVersion]);

  const effectivePythonRuntime = pythonRuntime ?? engine?.pythonRuntime ?? null;

  useEffect(() => {
    openRef.current = open;
    if (!open) {
      prepareSeqRef.current += 1;
      pythonPreparingRef.current = false;
      setPythonPreparing(false);
      setPythonResetting(false);
      setPythonResetMode(null);
      setConfirmFullReset(false);
      setPythonRuntime(null);
      setPythonPrepareError(null);
    }
  }, [open]);

  useEffect(() => {
    if (effectiveTab !== "about") {
      setConfirmFullReset(false);
    }
  }, [effectiveTab]);

  useEffect(() => {
    if (!open || effectiveTab !== "about" || pythonPreparingRef.current) return;
    let cancelled = false;
    const seq = prepareSeqRef.current;
    desktopPythonRuntimeStatus()
      .then((next) => {
        if (
          cancelled ||
          !mountedRef.current ||
          !openRef.current ||
          pythonPreparingRef.current ||
          prepareSeqRef.current !== seq
        ) {
          return;
        }
        setPythonRuntime(next);
        setPythonPrepareError(null);
        store.setPythonRuntime(next);
      })
      .catch(() => {
        // Running outside Tauri shell or unavailable backend keeps existing fallback.
      });
    return () => {
      cancelled = true;
    };
  }, [open, effectiveTab]);

  useEffect(() => {
    if (!open || effectiveTab !== "about") return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void listenPythonRuntimeStatus((next) => {
      if (cancelled || !mountedRef.current || !openRef.current) return;
      store.setEnginePythonRuntime(next);
      if (pythonPreparingRef.current) return;
      setPythonRuntime(next);
      setPythonPrepareError(null);
    }).then((fn) => {
      if (cancelled) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [open, effectiveTab]);

  const shouldPollPythonRuntime =
    open &&
    effectiveTab === "about" &&
    !pythonPreparing &&
    !pythonResetting &&
    effectivePythonRuntime !== null &&
    (effectivePythonRuntime.state === "installing" ||
      (effectivePythonRuntime.ready &&
        !effectivePythonRuntime.docPackagesReady &&
        !effectivePythonRuntime.message));

  useEffect(() => {
    if (!shouldPollPythonRuntime) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      if (pythonPreparingRef.current) return;
      const seq = prepareSeqRef.current;
      void desktopPythonRuntimeStatus()
        .then((next) => {
          if (
            cancelled ||
            !mountedRef.current ||
            !openRef.current ||
            pythonPreparingRef.current ||
            prepareSeqRef.current !== seq
          ) {
            return;
          }
          setPythonRuntime(next);
          setPythonPrepareError(null);
          store.setPythonRuntime(next);
        })
        .catch(() => {
          // Ignore transient poll errors.
        });
    }, 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [shouldPollPythonRuntime]);

  useEffect(() => {
    if (!effectivePythonRuntime || effectivePythonRuntime.state === "installing") {
      setConfirmFullReset(false);
    }
  }, [effectivePythonRuntime]);

  const handlePreparePythonRuntime = async () => {
    if (pythonPreparingRef.current || effectivePythonRuntime?.state === "installing") return;
    const seq = (prepareSeqRef.current += 1);
    pythonPreparingRef.current = true;
    setConfirmFullReset(false);
    setPythonPreparing(true);
    setPythonPrepareError(null);
    try {
      const next = await desktopPythonRuntimePrepare();
      if (!mountedRef.current || !openRef.current || prepareSeqRef.current !== seq) return;
      setPythonRuntime(next);
      store.setPythonRuntime(next);
    } catch (err) {
      if (!mountedRef.current || !openRef.current || prepareSeqRef.current !== seq) return;
      setPythonRuntime(null);
      setPythonPrepareError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && prepareSeqRef.current === seq) {
        prepareSeqRef.current += 1;
        pythonPreparingRef.current = false;
        setPythonPreparing(false);
      }
    }
  };

  const handleResetPythonRuntime = async (fullReset = false) => {
    if (pythonPreparingRef.current || effectivePythonRuntime?.state === "installing") return;
    const seq = (prepareSeqRef.current += 1);
    pythonPreparingRef.current = true;
    setConfirmFullReset(false);
    setPythonResetting(true);
    setPythonResetMode(fullReset ? "full" : "repair");
    setPythonPrepareError(null);
    try {
      const next = await desktopPythonRuntimeReset(fullReset);
      if (!mountedRef.current || !openRef.current || prepareSeqRef.current !== seq) return;
      setPythonRuntime(next);
      store.setPythonRuntime(next);
    } catch (err) {
      if (!mountedRef.current || !openRef.current || prepareSeqRef.current !== seq) return;
      setPythonRuntime(null);
      setPythonPrepareError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && prepareSeqRef.current === seq) {
        prepareSeqRef.current += 1;
        pythonPreparingRef.current = false;
        setPythonResetting(false);
        setPythonResetMode(null);
      }
    }
  };

  const desktopAppLabel = formatDesktopAppVersion(appVersion ?? fetchedVersion);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Native <dialog> gives focus trapping, Escape handling and a top-layer
  // backdrop without a dependency.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  const resolvedManagedRequirements = useMemo(
    () => managedRequirements ?? buildManagedRequirementEntries(configRequirements),
    [managedRequirements, configRequirements],
  );

  const handleCopyChecksumCommand = async (id: string, command: string) => {
    try {
      await navigator.clipboard?.writeText(command);
    } catch {
      // Clipboard may be unavailable in restricted webviews; still confirm selection.
    }
    setCopiedChecksumId(id);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedChecksumId(null);
      copyTimerRef.current = null;
    }, 2000);
  };

  const handleExportDiagnosticBundle = () => {
    try {
      setBundleError(null);
      const result = buildDiagnosticBundle({
        appVersion: desktopAppLabel,
        osPlatform:
          engine?.platformOs ??
          (typeof navigator !== "undefined" ? navigator.platform : null),
        transportStatus: transportStatus ?? (connected ? "connected" : "disconnected"),
        activeThreadId: threadId ?? null,
        diagnostics: {
          engineUserAgent: engine?.userAgent ?? null,
          codexHome: engine?.codexHome ?? null,
          threadCount: threadCount ?? null,
          activeItemCount: activeItemCount ?? null,
          configWarnings: configWarnings ?? [],
          guardianReviewsCount: guardianReviews?.length ?? 0,
          worldWritableWarning: worldWritableWarning ?? null,
          sandboxSetupState: sandboxSetupState ?? null,
        },
        redact: true,
      });
      const blob = new Blob([result.content], {
        type: "application/json;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = result.suggestedFilename;
        link.style.display = "none";
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        window.setTimeout(() => {
          URL.revokeObjectURL(url);
        }, 1000);
      }
      setBundleStatus({
        redactedCount: result.redaction.count,
        filename: result.suggestedFilename,
      });
    } catch (error) {
      setBundleStatus(null);
      setBundleError(
        error instanceof Error ? error.message : "Failed to export diagnostic bundle",
      );
    }
  };

  const selectedModel = models.find((entry) => entry.id === model) ?? null;
  const efforts = selectedModel ? reasoningEffortsFor(selectedModel) : [];

  return (
    <dialog
      ref={dialogRef}
      className="settings-dialog"
      aria-labelledby="settings-title"
      onClose={onClose}
      onCancel={(event) => {
        // One close path: tell React, and let the [open] effect close the
        // element so the two never disagree.
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        // A click on the backdrop targets the dialog element itself; the inner
        // shell fills the dialog so content clicks never match.
        if (event.target === dialogRef.current) onClose();
      }}
    >
      <div className="settings-shell">
        <header className="settings-header">
          <h2 id="settings-title" className="settings-title">
            Settings
          </h2>
          <button
            type="button"
            className="settings-close"
            onClick={onClose}
            aria-label="Close settings"
            title="Close settings"
          >
            <Icon name="x" size={16} />
          </button>
        </header>

        <div className="settings-body">
          <SettingsTabs
            activeTab={effectiveTab}
            onTabChange={setActiveTab}
            general={
              <GeneralSettingsPanel
                connected={connected}
                cwd={cwd}
                engine={engine}
                provider={provider}
                externalImportStatus={externalImportStatus}
                onOpenCommandPalette={onOpenCommandPalette}
              />
            }
            model={
              <div className="settings-section">
                <h3 className="settings-section-title">
                  {provider ? "Provider model" : "Model and reasoning"}
                </h3>
                {provider ? (
                  <>
                    <p className="muted">
                      This build runs against the external provider{" "}
                      <code>{provider.name || provider.id}</code>. Pick the
                      model in the composer; the list comes from the router
                      itself, not the OpenAI catalogue.
                    </p>
                    <dl className="settings-grid">
                      <Field label="Model">
                        <code>{model ?? provider.model ?? "provider default"}</code>
                      </Field>
                      <Field label="Reasoning effort">
                        <code>{effort ?? "default"}</code>
                      </Field>
                    </dl>
                  </>
                ) : (
                  <>
                    <p className="muted">
                      Changes apply to subsequent turns of this thread.
                    </p>
                    <ModelPicker
                      models={models.map((entry) => ({
                        id: entry.id,
                        label: entry.displayName || entry.model || entry.id,
                        description: entry.description || undefined,
                      }))}
                      selectedModel={model}
                      effort={effort}
                      efforts={efforts}
                      onSelectModel={onSelectModel}
                      onSelectEffort={onSelectEffort}
                      disabled={!connected}
                    />
                  </>
                )}
              </div>
            }
            permissions={
              <div className="settings-stack">
                <div className="settings-section">
                  <h3 className="settings-section-title">Access profiles</h3>
                  <p className="muted">
                    Named profiles come from the engine and can be restricted by
                    managed requirements.
                  </p>
                  <PermissionPicker
                    profiles={toPermissionPickerOptions(profiles)}
                    selectedId={permissionProfile}
                    onSelect={onSelectPermission}
                    disabled={!connected}
                  />
                  <ul className="profile-list">
                    {filterVisiblePermissionProfiles(profiles).map((profile) => {
                      const fallbackDescription =
                        profile.id === ":read-only"
                          ? "Codex can read files but cannot edit them or run commands."
                          : profile.id === ":workspace"
                            ? "Codex can edit files in this workspace and asks before running commands."
                            : profile.id === "desktop-workspace"
                              ? DESKTOP_WORKSPACE_PERMISSION_DESCRIPTION
                              : profile.id === ":danger-full-access"
                                ? "Codex can edit any file and run commands without asking."
                                : "No description";
                      return (
                        <li key={profile.id} className="profile-item">
                          <code>{profile.id}</code>
                          <span className="muted">
                            {profile.description ?? fallbackDescription}
                            {profile.allowed ? "" : " · blocked by requirements"}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>

                <div className="settings-section settings-section--divided">
                  <SecuritySettingsPanel
                    guardianReviews={guardianReviews}
                    worldWritableWarning={worldWritableWarning}
                    sandboxSetupState={sandboxSetupState}
                    onSandboxSetupStarted={onSandboxSetupStarted}
                    onSandboxSetupFailed={onSandboxSetupFailed}
                    managedRequirements={resolvedManagedRequirements}
                    connected={connected}
                    cwd={cwd}
                    platformOs={engine?.platformOs ?? null}
                  />
                </div>
              </div>
            }
            account={<AccountPanel open={open} />}
            config={
              <ConfigSettingsPanel
                open={open}
                active={effectiveTab === "config"}
                connected={connected}
                cwd={cwd}
                codexHome={engine?.codexHome ?? null}
                configWarnings={configWarnings}
                onOpenConfigFile={onOpenConfigFile}
                onClearConfigWarnings={onClearConfigWarnings}
              />
            }
            experimental={
              <ExperimentalSettingsPanel
                open={open}
                active={effectiveTab === "experimental"}
                connected={connected}
                threadId={threadId}
                configWarnings={configWarnings}
                onClearConfigWarnings={onClearConfigWarnings}
              />
            }
            about={
              <div className="settings-stack">
                <section className="settings-section">
                  <h3 className="settings-section-title">Build information</h3>
                  <dl className="settings-grid">
                    <Field label="Codex Desktop">{desktopAppLabel}</Field>
                    <Field label="Engine">
                      {engine?.userAgent || "not connected"}
                    </Field>
                    <Field label="CODEX_HOME">
                      {engine?.codexHome || "unknown"}
                    </Field>
                    <Field label="Binary resolution">
                      <code>CODEX_BIN</code> if set, otherwise <code>codex</code> on{" "}
                      <code>PATH</code>.
                    </Field>
                    <Field label="Provider source">
                      {provider ? (
                        <>
                          <code>$CODEX_HOME/desktop-provider.json</code> or{" "}
                          <code>CODEX_DESKTOP_*</code> environment variables
                        </>
                      ) : (
                        "built-in OpenAI backend"
                      )}
                    </Field>
                    <Field label="Portable Python (uv)">
                      {(() => {
                        const summary = formatPythonRuntimeSummary(effectivePythonRuntime);
                        const runtimeMessage = effectivePythonRuntime?.message?.trim() || "";
                        const showRuntimeNote =
                          Boolean(runtimeMessage) &&
                          effectivePythonRuntime?.state !== "error" &&
                          summary !== runtimeMessage;
                        const needsPrepare =
                          !effectivePythonRuntime ||
                          !effectivePythonRuntime.ready ||
                          !effectivePythonRuntime.docPackagesReady;
                        const isPreparingNow =
                          pythonPreparing || effectivePythonRuntime?.state === "installing";
                        const isRetryState =
                          effectivePythonRuntime?.state === "error" ||
                          effectivePythonRuntime?.state === "unavailable";
                        const buttonLabel = isPreparingNow
                          ? "Preparing…"
                          : isRetryState
                            ? "Retry setup"
                            : "Prepare Python";
                        return (
                          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                            <div className="settings-actions">
                              <span>{summary}</span>
                              {needsPrepare ? (
                                <button
                                  type="button"
                                  className="settings-btn settings-btn--secondary"
                                  disabled={isPreparingNow || pythonResetting}
                                  onClick={() => void handlePreparePythonRuntime()}
                                >
                                  {buttonLabel}
                                </button>
                              ) : null}
                              {effectivePythonRuntime ? (
                                <>
                                  <button
                                    type="button"
                                    className="settings-btn settings-btn--secondary"
                                    disabled={isPreparingNow || pythonResetting}
                                    title="Rebuild the isolated Python virtualenv and document packages without touching your workspace files"
                                    onClick={() => void handleResetPythonRuntime(false)}
                                  >
                                    {pythonResetting && pythonResetMode === "repair"
                                      ? "Repairing…"
                                      : "Repair Python"}
                                  </button>
                                  <button
                                    type="button"
                                    className="settings-btn settings-btn--secondary"
                                    style={{
                                      color: "var(--danger)",
                                      borderColor: "var(--banner-error-border)",
                                    }}
                                    disabled={
                                      isPreparingNow || pythonResetting || confirmFullReset
                                    }
                                    title="Rebuild the isolated Python virtualenv and also delete downloaded Python archives and the uv cache without touching your workspace files"
                                    onClick={() => setConfirmFullReset(true)}
                                  >
                                    {pythonResetting && pythonResetMode === "full"
                                      ? "Resetting…"
                                      : "Full reset"}
                                  </button>
                                </>
                              ) : null}
                            </div>
                            {effectivePythonRuntime && confirmFullReset ? (
                              <div
                                className="settings-actions"
                                role="group"
                                aria-label="Confirm full Python reset"
                              >
                                <span className="muted">
                                  Clears the virtualenv, downloaded Python archives, and uv
                                  cache, then rebuilds.
                                </span>
                                <button
                                  type="button"
                                  className="settings-btn settings-btn--secondary"
                                  style={{
                                    color: "var(--danger)",
                                    borderColor: "var(--banner-error-border)",
                                  }}
                                  disabled={isPreparingNow || pythonResetting}
                                  onClick={() => {
                                    setConfirmFullReset(false);
                                    void handleResetPythonRuntime(true);
                                  }}
                                >
                                  Confirm full reset
                                </button>
                                <button
                                  type="button"
                                  className="settings-btn settings-btn--secondary"
                                  disabled={pythonResetting}
                                  onClick={() => setConfirmFullReset(false)}
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : null}
                            {showRuntimeNote ? (
                              <p className="muted">{runtimeMessage}</p>
                            ) : null}
                            {pythonPrepareError ? (
                              <p className="settings-error" role="alert">
                                {pythonPrepareError}
                              </p>
                            ) : null}
                          </div>
                        );
                      })()}
                    </Field>
                  </dl>
                </section>

                <section className="settings-section settings-section--divided">
                  <div className="settings-section-header">
                    <div>
                      <h3 className="settings-section-title">
                        Performance &amp; session diagnostics
                      </h3>
                      <p className="muted">
                        Runtime session metrics and active appearance configuration.
                      </p>
                    </div>
                    <div className="settings-actions">
                      <button
                        type="button"
                        className="settings-btn settings-btn--secondary"
                        disabled={!onOpenCommandPalette}
                        onClick={() => onOpenCommandPalette?.()}
                      >
                        Open Command Palette
                      </button>
                      <button
                        type="button"
                        className="settings-btn settings-btn--secondary"
                        onClick={() => resetAppearance()}
                      >
                        Reset appearance defaults
                      </button>
                    </div>
                  </div>

                  <div className="settings-diagnostics-grid">
                    <div className="settings-diagnostic-tile">
                      <span className="settings-diagnostic-tile__label">Loaded threads</span>
                      <span className="settings-diagnostic-tile__value">
                        {typeof threadCount === "number" ? threadCount : "—"}
                      </span>
                    </div>
                    <div className="settings-diagnostic-tile">
                      <span className="settings-diagnostic-tile__label">
                        Active transcript items
                      </span>
                      <span className="settings-diagnostic-tile__value">
                        {typeof activeItemCount === "number" ? activeItemCount : "—"}
                      </span>
                    </div>
                    <div className="settings-diagnostic-tile">
                      <span className="settings-diagnostic-tile__label">Interface mode</span>
                      <span className="settings-diagnostic-tile__value">
                        {isWorkMode ? "Work" : "Code"}
                      </span>
                    </div>
                    <div className="settings-diagnostic-tile">
                      <span className="settings-diagnostic-tile__label">Resolved theme</span>
                      <span className="settings-diagnostic-tile__value">
                        {appearance.resolvedTheme === "dark" ? "Dark" : "Light"} ({appearance.theme})
                      </span>
                    </div>
                    <div className="settings-diagnostic-tile">
                      <span className="settings-diagnostic-tile__label">Font scale</span>
                      <span className="settings-diagnostic-tile__value">
                        {formatFontScaleLabel(appearance.fontScale)}
                      </span>
                    </div>
                    <div className="settings-diagnostic-tile">
                      <span className="settings-diagnostic-tile__label">
                        Conversation width
                      </span>
                      <span className="settings-diagnostic-tile__value">
                        {formatContentWidthLabel(appearance.contentWidth)}
                      </span>
                    </div>
                    <div className="settings-diagnostic-tile">
                      <span className="settings-diagnostic-tile__label">Motion preference</span>
                      <span className="settings-diagnostic-tile__value">
                        {appearance.motion === "reduced" ? "Reduced motion" : "System"}
                      </span>
                    </div>
                    <div className="settings-diagnostic-tile">
                      <span className="settings-diagnostic-tile__label">Transcript window</span>
                      <span className="settings-diagnostic-tile__value">
                        {appearance.transcriptWindowLimit === 0
                          ? "All messages"
                          : `${appearance.transcriptWindowLimit} messages`}
                      </span>
                    </div>
                  </div>
                </section>

                <section className="settings-section settings-section--divided">
                  <h3 className="settings-section-title">
                    Distribution &amp; diagnostic bundle
                  </h3>
                  <p className="muted">
                    Verify release artifacts against SHA-256 checksums or export a
                    redacted diagnostic bundle for troubleshooting.
                  </p>

                  <div className="settings-badges" aria-label="Release target platforms">
                    {RELEASE_TARGETS.map((target) => (
                      <span key={target} className="settings-badge">
                        {target}
                      </span>
                    ))}
                  </div>

                  <div className="settings-checksum-list">
                    {SHA256_VERIFICATION_COMMANDS.map((entry) => {
                      const copied = copiedChecksumId === entry.id;
                      return (
                        <div key={entry.id} className="settings-checksum-row">
                          <div className="settings-checksum-row__meta">
                            <span className="settings-checksum-row__label">
                              {entry.label} SHA-256 verification
                            </span>
                            <code className="settings-checksum-row__cmd">
                              {entry.command}
                            </code>
                          </div>
                          <button
                            type="button"
                            className="settings-btn settings-btn--secondary"
                            aria-label={`Copy ${entry.label} verification command`}
                            onClick={() =>
                              void handleCopyChecksumCommand(entry.id, entry.command)
                            }
                          >
                            <Icon name={copied ? "check" : "copy"} size={12} />
                            <span>{copied ? "Copied" : "Copy"}</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>

                  <div className="settings-bundle-actions">
                    <button
                      type="button"
                      className="settings-btn settings-btn--primary"
                      onClick={handleExportDiagnosticBundle}
                    >
                      <Icon name="documents" size={13} />
                      <span>Export redacted diagnostic bundle</span>
                    </button>
                    {onOpenAutoUpdate ? (
                      <button
                        type="button"
                        className="settings-btn settings-btn--secondary"
                        onClick={onOpenAutoUpdate}
                      >
                        <Icon name="auto-update" size={13} />
                        <span>Check for updates…</span>
                      </button>
                    ) : null}
                    {bundleStatus && (
                      <span
                        className="settings-badge settings-badge--success"
                        role="status"
                        aria-live="polite"
                      >
                        {bundleStatus.redactedCount > 0
                          ? `Bundle downloaded · Redacted ${bundleStatus.redactedCount} secret(s)`
                          : "Bundle downloaded · 0 secrets redacted"}
                      </span>
                    )}
                  </div>
                  {bundleError && (
                    <p className="settings-error" role="alert">
                      {bundleError}
                    </p>
                  )}
                </section>
              </div>
            }
            plugins={
              <SettingsPluginsPanel
                open={open}
                active={effectiveTab === "plugins"}
                cwd={cwd}
                connected={connected}
                onBrowseDirectory={() => onBrowsePlugins?.()}
                onTryPrompt={(prompt) => onTryPluginPrompt?.(prompt)}
                onInspectMcpServer={onInspectMcpServer}
              />
            }
            webTools={
              <SettingsWebToolsPanel
                open={open}
                active={effectiveTab === "web-tools"}
                connected={connected}
                codexHome={engine?.codexHome ?? null}
                hasProvider={Boolean(provider)}
                providerName={provider?.name || provider?.id || null}
              />
            }
            computerUse={
              <SettingsComputerUsePanel
                open={open}
                active={effectiveTab === "computer-use"}
                connected={connected}
                codexHome={engine?.codexHome ?? null}
                platformOs={engine?.platformOs ?? null}
              />
            }
          />
        </div>
      </div>
    </dialog>
  );
}
