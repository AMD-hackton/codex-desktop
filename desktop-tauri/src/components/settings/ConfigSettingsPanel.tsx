import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactElement } from "react";
import {
  batchWriteConfig,
  readConfig,
  readConfigRequirements,
  setExperimentalFeatureEnablement,
} from "../../lib/api/config";
import { isMultiAgentDeprecationWarning } from "../../lib/api/liveProgress";
import type { ReasoningSummary } from "../../lib/protocol/ReasoningSummary";
import type { Verbosity } from "../../lib/protocol/Verbosity";
import type { WebSearchMode } from "../../lib/protocol/WebSearchMode";
import type { JsonValue } from "../../lib/protocol/serde_json/JsonValue";
import type { AskForApproval } from "../../lib/protocol/v2/AskForApproval";
import type { ConfigEdit } from "../../lib/protocol/v2/ConfigEdit";
import type { ConfigLayer } from "../../lib/protocol/v2/ConfigLayer";
import type { ConfigLayerMetadata } from "../../lib/protocol/v2/ConfigLayerMetadata";
import type { ConfigLayerSource } from "../../lib/protocol/v2/ConfigLayerSource";
import type { ConfigReadResponse } from "../../lib/protocol/v2/ConfigReadResponse";
import type { ConfigRequirements } from "../../lib/protocol/v2/ConfigRequirements";
import type { MergeStrategy } from "../../lib/protocol/v2/MergeStrategy";
import type { SandboxMode } from "../../lib/protocol/v2/SandboxMode";
import { Icon } from "../icons";

export interface ConfigWarningBanner {
  summary: string;
  details?: string | null;
  path?: string | null;
}

export interface ConfigSettingsPanelProps {
  open: boolean;
  active: boolean;
  connected: boolean;
  cwd: string;
  codexHome?: string | null;
  configWarnings?: ConfigWarningBanner[];
  onOpenConfigFile?: (path: string) => void;
  onClearConfigWarnings?: (matcher: (warning: ConfigWarningBanner) => boolean) => void;
}

type QuickDraft = {
  approvalPolicy: string;
  sandboxMode: string;
  webSearch: string;
  reasoningSummary: string;
  modelVerbosity: string;
  reviewModel: string;
  developerInstructions: string;
};

const EMPTY_DRAFT: QuickDraft = {
  approvalPolicy: "",
  sandboxMode: "",
  webSearch: "",
  reasoningSummary: "",
  modelVerbosity: "",
  reviewModel: "",
  developerInstructions: "",
};

const APPROVAL_OPTIONS: ReadonlyArray<{ value: Exclude<AskForApproval, { granular: unknown }>; label: string }> = [
  { value: "on-request", label: "On request" },
  { value: "untrusted", label: "Untrusted" },
  { value: "on-failure", label: "On failure" },
  { value: "never", label: "Never" },
];

const SANDBOX_OPTIONS: ReadonlyArray<{ value: SandboxMode; label: string }> = [
  { value: "workspace-write", label: "Workspace write" },
  { value: "read-only", label: "Read only" },
  { value: "danger-full-access", label: "Full access" },
];

const WEB_SEARCH_OPTIONS: ReadonlyArray<{ value: WebSearchMode; label: string }> = [
  { value: "cached", label: "Cached" },
  { value: "live", label: "Live" },
  { value: "disabled", label: "Disabled" },
  { value: "indexed", label: "Indexed" },
];

const REASONING_SUMMARY_OPTIONS: ReadonlyArray<{ value: ReasoningSummary; label: string }> = [
  { value: "auto", label: "Auto" },
  { value: "concise", label: "Concise" },
  { value: "detailed", label: "Detailed" },
  { value: "none", label: "None" },
];

const VERBOSITY_OPTIONS: ReadonlyArray<{ value: Verbosity; label: string }> = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
];

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === "object" && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return msg;
  }
  return String(err);
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    return JSON.stringify(value, (_key, inner) =>
      typeof inner === "bigint" ? inner.toString() : inner,
    );
  } catch {
    return String(value);
  }
}

function formatLayerName(source: ConfigLayerSource): string {
  switch (source.type) {
    case "mdm":
      return `MDM (${source.domain})`;
    case "system":
      return "System";
    case "enterpriseManaged":
      return `Managed (${source.name})`;
    case "user":
      return source.profile ? `User (${source.profile})` : "User";
    case "project":
      return "Project";
    case "sessionFlags":
      return "Session flags";
    case "legacyManagedConfigTomlFromFile":
      return "Legacy managed";
    case "legacyManagedConfigTomlFromMdm":
      return "Legacy MDM";
  }
}

function formatLayerDetail(source: ConfigLayerSource): string | null {
  switch (source.type) {
    case "mdm":
      return `${source.domain} · ${source.key}`;
    case "system":
    case "user":
    case "legacyManagedConfigTomlFromFile":
      return source.file;
    case "project":
      return source.dotCodexFolder;
    case "enterpriseManaged":
      return `${source.name} (${source.id})`;
    case "sessionFlags":
    case "legacyManagedConfigTomlFromMdm":
      return null;
  }
}

function formatOriginBadge(origin: ConfigLayerMetadata | undefined): {
  label: string;
  title: string;
} {
  if (!origin) {
    return { label: "Default", title: "Built-in default or runtime setting" };
  }
  const label = formatLayerName(origin.name);
  const detail = formatLayerDetail(origin.name);
  const title = detail
    ? `${label} · ${detail} (v${origin.version})`
    : `${label} (v${origin.version})`;
  return { label, title };
}

function formatSandboxModeLabel(mode: SandboxMode): string {
  switch (mode) {
    case "workspace-write":
      return "Workspace write";
    case "read-only":
      return "Read only";
    case "danger-full-access":
      return "Full access";
  }
}

function draftFromConfig(res: ConfigReadResponse | null): QuickDraft {
  if (!res) return EMPTY_DRAFT;
  const cfg = res.config;
  return {
    approvalPolicy: typeof cfg.approval_policy === "string" ? cfg.approval_policy : "",
    sandboxMode: typeof cfg.sandbox_mode === "string" ? cfg.sandbox_mode : "",
    webSearch: typeof cfg.web_search === "string" ? cfg.web_search : "",
    reasoningSummary: typeof cfg.model_reasoning_summary === "string" ? cfg.model_reasoning_summary : "",
    modelVerbosity: typeof cfg.model_verbosity === "string" ? cfg.model_verbosity : "",
    reviewModel: typeof cfg.review_model === "string" ? cfg.review_model : "",
    developerInstructions:
      typeof cfg.developer_instructions === "string" ? cfg.developer_instructions : "",
  };
}

function mergeDraftPreservingDirty(
  currentDraft: QuickDraft,
  prevBase: QuickDraft,
  nextBase: QuickDraft,
): QuickDraft {
  return {
    approvalPolicy:
      currentDraft.approvalPolicy !== prevBase.approvalPolicy
        ? currentDraft.approvalPolicy
        : nextBase.approvalPolicy,
    sandboxMode:
      currentDraft.sandboxMode !== prevBase.sandboxMode
        ? currentDraft.sandboxMode
        : nextBase.sandboxMode,
    webSearch:
      currentDraft.webSearch !== prevBase.webSearch
        ? currentDraft.webSearch
        : nextBase.webSearch,
    reasoningSummary:
      currentDraft.reasoningSummary !== prevBase.reasoningSummary
        ? currentDraft.reasoningSummary
        : nextBase.reasoningSummary,
    modelVerbosity:
      currentDraft.modelVerbosity !== prevBase.modelVerbosity
        ? currentDraft.modelVerbosity
        : nextBase.modelVerbosity,
    reviewModel:
      currentDraft.reviewModel !== prevBase.reviewModel
        ? currentDraft.reviewModel
        : nextBase.reviewModel,
    developerInstructions:
      currentDraft.developerInstructions !== prevBase.developerInstructions
        ? currentDraft.developerInstructions
        : nextBase.developerInstructions,
  };
}

function normalizeHostPath(raw: string): string {
  if (/^\\\\\?\\unc\\/i.test(raw)) {
    return `\\\\${raw.slice(8)}`;
  }
  if (/^\\\\\?\\[A-Za-z]:\\/.test(raw)) {
    return raw.slice(4);
  }
  return raw;
}

function resolveUserConfigPath(
  config: ConfigReadResponse | null,
  codexHome?: string | null,
): string | null {
  const layers = config?.layers ?? [];
  for (const layer of layers) {
    if (layer.name.type === "user" && typeof layer.name.file === "string") {
      const normalized = normalizeHostPath(layer.name.file.trim());
      if (normalized) return normalized;
    }
  }
  const home = normalizeHostPath(typeof codexHome === "string" ? codexHome.trim() : "");
  if (!home || home === "unknown") return null;
  const sep = home.includes("\\") && !home.includes("/") ? "\\" : "/";
  return normalizeHostPath(`${home.replace(/[\\/]+$/, "")}${sep}config.toml`);
}

function findProjectMultiAgentLayerPath(layers: ConfigLayer[]): string | null {
  for (const layer of layers) {
    if (layer.name.type !== "project") continue;
    const cfg = layer.config;
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
    const features = (cfg as Record<string, unknown>).features;
    if (!features || typeof features !== "object" || Array.isArray(features)) continue;
    if (typeof (features as Record<string, unknown>).multi_agent !== "boolean") continue;
    const rawFolder = typeof layer.name.dotCodexFolder === "string" ? layer.name.dotCodexFolder.trim() : "";
    const normalizedFolder = normalizeHostPath(rawFolder);
    if (normalizedFolder) {
      const sep = normalizedFolder.includes("\\") && !normalizedFolder.includes("/") ? "\\" : "/";
      return normalizeHostPath(`${normalizedFolder.replace(/[\\/]+$/, "")}${sep}config.toml`);
    }
    return "project .codex/config.toml";
  }
  return null;
}

export function parseOverrideValue(
  raw: string,
): { ok: true; value: JsonValue } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      error: 'Value is required (use "" for an empty string).',
    };
  }
  if (trimmed === "null") return { ok: true, value: null };
  if (trimmed === "true") return { ok: true, value: true };
  if (trimmed === "false") return { ok: true, value: false };
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || (/^-?\d+$/.test(trimmed) && !Number.isSafeInteger(num))) {
      return {
        ok: false,
        error: "Number is out of safe range.",
      };
    }
    return { ok: true, value: num };
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith('"')) {
    try {
      return { ok: true, value: JSON.parse(trimmed) as JsonValue };
    } catch {
      return {
        ok: false,
        error: "Invalid JSON syntax. Fix the JSON or wrap string values in double quotes.",
      };
    }
  }
  return { ok: true, value: raw };
}

export function ConfigSettingsPanel({
  open,
  active,
  connected,
  cwd,
  codexHome = null,
  configWarnings = [],
  onOpenConfigFile,
  onClearConfigWarnings,
}: ConfigSettingsPanelProps): ReactElement {
  const [config, setConfig] = useState<ConfigReadResponse | null>(null);
  const [requirements, setRequirements] = useState<ConfigRequirements | null>(null);
  const [loading, setLoading] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);

  const [baseDraft, setBaseDraft] = useState<QuickDraft>(EMPTY_DRAFT);
  const [draft, setDraft] = useState<QuickDraft>(EMPTY_DRAFT);
  const [savingQuick, setSavingQuick] = useState(false);
  const [quickStatus, setQuickStatus] = useState<string | null>(null);
  const [quickError, setQuickError] = useState<string | null>(null);

  const [overrideKeyPath, setOverrideKeyPath] = useState("");
  const [overrideValue, setOverrideValue] = useState("");
  const [overrideStrategy, setOverrideStrategy] = useState<MergeStrategy>("upsert");
  const [savingOverride, setSavingOverride] = useState(false);
  const [overrideStatus, setOverrideStatus] = useState<string | null>(null);
  const [overrideError, setOverrideError] = useState<string | null>(null);

  const [migratingMultiAgent, setMigratingMultiAgent] = useState<"v2" | "removeLegacy" | null>(null);
  const [migrationStatus, setMigrationStatus] = useState<string | null>(null);
  const [migrationError, setMigrationError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const loadGenRef = useRef(0);
  const mutatingRef = useRef(false);
  const mutationGenRef = useRef(0);
  const loadedOnceRef = useRef(false);
  const prevCwdRef = useRef(cwd);
  const connectedRef = useRef(connected);
  const cwdRef = useRef(cwd);
  const baseDraftRef = useRef<QuickDraft>(EMPTY_DRAFT);

  connectedRef.current = connected;
  cwdRef.current = cwd;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadGenRef.current += 1;
      mutationGenRef.current += 1;
      mutatingRef.current = false;
    };
  }, []);

  const loadConfigState = useCallback(
    async ({ preserveDirtyDraft }: { preserveDirtyDraft: boolean }): Promise<boolean> => {
      if (!connectedRef.current) return false;
      const gen = ++loadGenRef.current;
      const startCwd = cwdRef.current;
      setLoading(true);
      setConfigError(null);

      try {
        const [configResult, reqResult] = await Promise.allSettled([
          readConfig({ cwd: startCwd || null, includeLayers: true }),
          readConfigRequirements(),
        ]);
        if (
          !mountedRef.current ||
          !connectedRef.current ||
          gen !== loadGenRef.current ||
          cwdRef.current !== startCwd
        ) {
          return false;
        }

        let readSucceeded = false;
        if (configResult.status === "fulfilled") {
          readSucceeded = true;
          loadedOnceRef.current = true;
          setConfig(configResult.value);
          const nextDraft = draftFromConfig(configResult.value);
          if (preserveDirtyDraft) {
            const prevBase = baseDraftRef.current;
            baseDraftRef.current = nextDraft;
            setBaseDraft(nextDraft);
            setDraft((prevDraft) => mergeDraftPreservingDirty(prevDraft, prevBase, nextDraft));
          } else {
            baseDraftRef.current = nextDraft;
            setBaseDraft(nextDraft);
            setDraft(nextDraft);
          }
        } else {
          setConfigError(errorMessage(configResult.reason));
        }

        if (reqResult.status === "fulfilled") {
          setRequirements(reqResult.value?.requirements ?? null);
        } else {
          setRequirements(null);
        }
        return readSucceeded;
      } finally {
        if (mountedRef.current && gen === loadGenRef.current) {
          setLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    const cwdChanged = prevCwdRef.current !== cwd;
    prevCwdRef.current = cwd;

    if (!connected) {
      loadGenRef.current += 1;
      mutationGenRef.current += 1;
      mutatingRef.current = false;
      loadedOnceRef.current = false;
      baseDraftRef.current = EMPTY_DRAFT;
      setConfig(null);
      setRequirements(null);
      setBaseDraft(EMPTY_DRAFT);
      setDraft(EMPTY_DRAFT);
      setConfigError(null);
      setQuickStatus(null);
      setQuickError(null);
      setOverrideStatus(null);
      setOverrideError(null);
      setLoading(false);
      setSavingQuick(false);
      setSavingOverride(false);
      setMigratingMultiAgent(null);
      setMigrationStatus(null);
      setMigrationError(null);
      return;
    }

    if (!open) {
      loadGenRef.current += 1;
      mutationGenRef.current += 1;
      mutatingRef.current = false;
      loadedOnceRef.current = false;
      baseDraftRef.current = EMPTY_DRAFT;
      setBaseDraft(EMPTY_DRAFT);
      setDraft(EMPTY_DRAFT);
      setLoading(false);
      setSavingQuick(false);
      setSavingOverride(false);
      setMigratingMultiAgent(null);
      setQuickStatus(null);
      setQuickError(null);
      setOverrideStatus(null);
      setOverrideError(null);
      setMigrationStatus(null);
      setMigrationError(null);
      return;
    }

    if (cwdChanged) {
      loadGenRef.current += 1;
      mutationGenRef.current += 1;
      mutatingRef.current = false;
      loadedOnceRef.current = false;
      baseDraftRef.current = EMPTY_DRAFT;
      setConfig(null);
      setRequirements(null);
      setBaseDraft(EMPTY_DRAFT);
      setDraft(EMPTY_DRAFT);
      setConfigError(null);
      setSavingQuick(false);
      setSavingOverride(false);
      setMigratingMultiAgent(null);
      setQuickStatus(null);
      setQuickError(null);
      setOverrideStatus(null);
      setOverrideError(null);
      setMigrationStatus(null);
      setMigrationError(null);
    }

    if (!active) {
      loadGenRef.current += 1;
      setLoading(false);
      return;
    }

    const preserveDirtyDraft = loadedOnceRef.current && !cwdChanged;
    void loadConfigState({ preserveDirtyDraft });

    return () => {
      loadGenRef.current += 1;
    };
  }, [open, active, connected, cwd, loadConfigState]);

  const operationBusy = loading || savingQuick || savingOverride || migratingMultiAgent !== null;

  const configFilePath = useMemo(
    () => resolveUserConfigPath(config, codexHome),
    [config, codexHome],
  );

  const configEntries = useMemo(() => {
    if (!config) return [];
    return Object.entries(config.config).filter(
      ([, value]) => value !== null && value !== undefined,
    );
  }, [config]);

  const allowedApprovalSet = useMemo(() => {
    const list = requirements?.allowedApprovalPolicies;
    if (!Array.isArray(list)) return null;
    const allowed = new Set<string>();
    for (const item of list) {
      if (typeof item === "string") allowed.add(item);
    }
    return allowed;
  }, [requirements]);

  const allowedSandboxSet = useMemo(() => {
    const list = requirements?.allowedSandboxModes;
    if (!Array.isArray(list)) return null;
    return new Set<string>(list);
  }, [requirements]);

  const allowedWebSearchSet = useMemo(() => {
    const list = requirements?.allowedWebSearchModes;
    if (!Array.isArray(list)) return null;
    return new Set<string>(list);
  }, [requirements]);

  const visibleWebSearchOptions = useMemo(() => {
    const showIndexed =
      draft.webSearch === "indexed" ||
      baseDraft.webSearch === "indexed" ||
      Boolean(allowedWebSearchSet?.has("indexed"));
    return WEB_SEARCH_OPTIONS.filter((opt) => opt.value !== "indexed" || showIndexed);
  }, [draft.webSearch, baseDraft.webSearch, allowedWebSearchSet]);

  const pendingQuickEdits = useMemo((): ConfigEdit[] => {
    const edits: ConfigEdit[] = [];
    const pushIfChanged = (keyPath: string, nextVal: string, prevVal: string, trimText = false) => {
      const normalizedNext = trimText ? nextVal.trim() : nextVal;
      const normalizedPrev = trimText ? prevVal.trim() : prevVal;
      if (normalizedNext === normalizedPrev) return;
      edits.push({
        keyPath,
        value: normalizedNext === "" ? null : normalizedNext,
        mergeStrategy: normalizedNext === "" ? "replace" : "upsert",
      });
    };

    pushIfChanged("approval_policy", draft.approvalPolicy, baseDraft.approvalPolicy);
    pushIfChanged("sandbox_mode", draft.sandboxMode, baseDraft.sandboxMode);
    pushIfChanged("web_search", draft.webSearch, baseDraft.webSearch);
    pushIfChanged("model_reasoning_summary", draft.reasoningSummary, baseDraft.reasoningSummary);
    pushIfChanged("model_verbosity", draft.modelVerbosity, baseDraft.modelVerbosity);
    pushIfChanged("review_model", draft.reviewModel, baseDraft.reviewModel, true);
    pushIfChanged(
      "developer_instructions",
      draft.developerInstructions,
      baseDraft.developerInstructions,
    );
    return edits;
  }, [draft, baseDraft]);

  const handleSaveQuick = async (event: FormEvent) => {
    event.preventDefault();
    if (!connected || mutatingRef.current || operationBusy) return;

    setQuickError(null);
    setQuickStatus(null);

    if (pendingQuickEdits.length === 0) {
      setQuickStatus("No configuration changes to save.");
      return;
    }

    const startGen = loadGenRef.current;
    const startCwd = cwd;
    const mutationGen = ++mutationGenRef.current;
    mutatingRef.current = true;
    setSavingQuick(true);
    try {
      const response = await batchWriteConfig({
        edits: pendingQuickEdits,
        reloadUserConfig: true,
      });
      if (
        !mountedRef.current ||
        !connectedRef.current ||
        startGen !== loadGenRef.current ||
        cwdRef.current !== startCwd
      ) {
        return;
      }
      const postWriteLoadGen = loadGenRef.current + 1;
      const reloaded = await loadConfigState({ preserveDirtyDraft: false });
      if (
        !mountedRef.current ||
        !connectedRef.current ||
        loadGenRef.current !== postWriteLoadGen ||
        cwdRef.current !== startCwd
      ) {
        return;
      }
      if (!reloaded) {
        setQuickError(
          "Changes were written to config.toml, but reloading the effective configuration failed. Click Reload config to refresh.",
        );
        return;
      }
      if (response.status === "okOverridden" && response.overriddenMetadata?.message) {
        setQuickStatus(`Configuration saved. ${response.overriddenMetadata.message}`);
      } else {
        setQuickStatus("Configuration saved.");
      }
    } catch (err) {
      if (
        mountedRef.current &&
        connectedRef.current &&
        startGen === loadGenRef.current &&
        cwdRef.current === startCwd
      ) {
        setQuickError(errorMessage(err));
      }
    } finally {
      if (mutationGen === mutationGenRef.current) {
        mutatingRef.current = false;
        if (mountedRef.current) {
          setSavingQuick(false);
        }
      }
    }
  };

  const handleWriteOverride = async (event: FormEvent) => {
    event.preventDefault();
    if (!connected || mutatingRef.current || operationBusy) return;

    setOverrideError(null);
    setOverrideStatus(null);

    const keyPath = overrideKeyPath.trim();
    if (!keyPath) {
      setOverrideError("Enter a config key path.");
      return;
    }

    const parsed = parseOverrideValue(overrideValue);
    if (!parsed.ok) {
      setOverrideError(parsed.error);
      return;
    }

    const startGen = loadGenRef.current;
    const startCwd = cwd;
    const mutationGen = ++mutationGenRef.current;
    mutatingRef.current = true;
    setSavingOverride(true);
    try {
      const response = await batchWriteConfig({
        edits: [
          {
            keyPath,
            value: parsed.value,
            mergeStrategy: overrideStrategy,
          },
        ],
        reloadUserConfig: true,
      });
      if (
        !mountedRef.current ||
        !connectedRef.current ||
        startGen !== loadGenRef.current ||
        cwdRef.current !== startCwd
      ) {
        return;
      }
      const postWriteLoadGen = loadGenRef.current + 1;
      const reloaded = await loadConfigState({ preserveDirtyDraft: true });
      if (
        !mountedRef.current ||
        !connectedRef.current ||
        loadGenRef.current !== postWriteLoadGen ||
        cwdRef.current !== startCwd
      ) {
        return;
      }
      if (!reloaded) {
        setOverrideError(
          `Saved ${keyPath}, but reloading the effective configuration failed. Click Reload config to refresh.`,
        );
        return;
      }
      setOverrideKeyPath("");
      setOverrideValue("");
      if (response.status === "okOverridden" && response.overriddenMetadata?.message) {
        setOverrideStatus(`Saved ${keyPath}. ${response.overriddenMetadata.message}`);
      } else {
        setOverrideStatus(`Saved ${keyPath}.`);
      }
    } catch (err) {
      if (
        mountedRef.current &&
        connectedRef.current &&
        startGen === loadGenRef.current &&
        cwdRef.current === startCwd
      ) {
        setOverrideError(errorMessage(err));
      }
    } finally {
      if (mutationGen === mutationGenRef.current) {
        mutatingRef.current = false;
        if (mountedRef.current) {
          setSavingOverride(false);
        }
      }
    }
  };

  const handleMultiAgentMigration = async (mode: "v2" | "removeLegacy") => {
    if (!connectedRef.current || mutatingRef.current || operationBusy) return;

    const startGen = loadGenRef.current;
    const startCwd = cwdRef.current;
    const mutationGen = ++mutationGenRef.current;
    mutatingRef.current = true;
    setMigratingMultiAgent(mode);
    setMigrationStatus(null);
    setMigrationError(null);
    try {
      const edits: ConfigEdit[] = [
        { keyPath: "features.multi_agent", value: null, mergeStrategy: "replace" },
      ];
      if (mode === "v2") {
        await setExperimentalFeatureEnablement({ enablement: { multi_agent_v2: true } }).catch(
          () => undefined,
        );
        edits.push({ keyPath: "features.multi_agent_v2", value: true, mergeStrategy: "upsert" });
      }
      await batchWriteConfig({ edits, reloadUserConfig: true });
      if (
        !mountedRef.current ||
        !connectedRef.current ||
        startGen !== loadGenRef.current ||
        cwdRef.current !== startCwd
      ) {
        return;
      }

      let nextConfig: ConfigReadResponse | null = null;
      try {
        nextConfig = await readConfig({ cwd: startCwd || null, includeLayers: true });
      } catch {
        nextConfig = null;
      }
      const postWriteLoadGen = loadGenRef.current + 1;
      await loadConfigState({ preserveDirtyDraft: true });
      if (
        !mountedRef.current ||
        !connectedRef.current ||
        loadGenRef.current !== postWriteLoadGen ||
        cwdRef.current !== startCwd ||
        mutationGen !== mutationGenRef.current
      ) {
        return;
      }

      const projectPath = nextConfig
        ? findProjectMultiAgentLayerPath(nextConfig.layers ?? [])
        : null;
      if (projectPath) {
        setMigrationStatus(
          mode === "v2"
            ? `Enabled Multi-Agent V2 in user config, but [features].multi_agent is still set in ${projectPath}.`
            : `Removed [features].multi_agent from user config, but it is still set in ${projectPath}.`,
        );
      } else {
        onClearConfigWarnings?.((warning) => isMultiAgentDeprecationWarning(warning.summary));
        setMigrationStatus(
          mode === "v2"
            ? "Migrated to Multi-Agent V2 and removed deprecated [features].multi_agent."
            : "Removed deprecated [features].multi_agent. Default sub-agents remain enabled.",
        );
      }
    } catch (err) {
      if (
        mountedRef.current &&
        connectedRef.current &&
        startGen === loadGenRef.current &&
        cwdRef.current === startCwd
      ) {
        setMigrationError(errorMessage(err));
      }
    } finally {
      if (mutationGen === mutationGenRef.current) {
        mutatingRef.current = false;
        if (mountedRef.current) {
          setMigratingMultiAgent(null);
        }
      }
    }
  };

  const layers: ConfigLayer[] = Array.isArray(config?.layers) ? config.layers : [];
  const projectMultiAgentPath = useMemo(() => findProjectMultiAgentLayerPath(layers), [layers]);
  const hasGranularPolicy =
    config?.config?.approval_policy !== null &&
    config?.config?.approval_policy !== undefined &&
    typeof config.config.approval_policy === "object";

  return (
    <div className="settings-stack">
      {(configWarnings.length > 0 || migrationStatus || migrationError) && (
        <div className="settings-warnings" aria-label="Configuration warnings">
          {configWarnings.map((warning, idx) => {
            const isMultiAgentWarn = isMultiAgentDeprecationWarning(warning.summary);
            return (
              <div
                key={`${warning.summary}-${idx}`}
                className="settings-banner settings-banner--warning"
                role="status"
              >
                <Icon name="alert" size={14} />
                <div className="settings-banner__content">
                  <span className="settings-banner__summary">{warning.summary}</span>
                  {warning.details && <span className="settings-banner__detail">{warning.details}</span>}
                  {warning.path && (
                    <div className="settings-banner__meta">
                      <code>{warning.path}</code>
                      {onOpenConfigFile && (
                        <button
                          type="button"
                          className="settings-link-btn"
                          onClick={() => onOpenConfigFile(warning.path!)}
                        >
                          Open file
                        </button>
                      )}
                    </div>
                  )}
                  {isMultiAgentWarn && (
                    <div className="settings-banner__actions">
                      <button
                        type="button"
                        className="settings-btn settings-btn--primary"
                        disabled={!connected || operationBusy}
                        onClick={() => void handleMultiAgentMigration("v2")}
                      >
                        {migratingMultiAgent === "v2"
                          ? "Migrating…"
                          : "Migrate to Multi-Agent V2"}
                      </button>
                      <button
                        type="button"
                        className="settings-btn settings-btn--secondary"
                        disabled={!connected || operationBusy}
                        onClick={() => void handleMultiAgentMigration("removeLegacy")}
                      >
                        {migratingMultiAgent === "removeLegacy"
                          ? "Removing…"
                          : "Remove legacy key (keep V1 default)"}
                      </button>
                      {projectMultiAgentPath && onOpenConfigFile && (
                        <button
                          type="button"
                          className="settings-link-btn"
                          onClick={() => onOpenConfigFile(projectMultiAgentPath)}
                        >
                          Open project config.toml
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
          {migrationStatus && (
            <p role="status" className="settings-status">
              {migrationStatus}
            </p>
          )}
          {migrationError && (
            <p role="alert" className="settings-error">
              {migrationError}
            </p>
          )}
        </div>
      )}

      <section className="settings-section">
        <div className="settings-section-header">
          <div>
            <h3 className="settings-section-title">Effective configuration</h3>
            <p className="muted">
              Resolved settings for the active workspace, including layer origins.
            </p>
          </div>
          <div className="settings-actions">
            <button
              type="button"
              className="settings-btn settings-btn--secondary"
              disabled={!connected || operationBusy}
              onClick={() => {
                setQuickStatus(null);
                setQuickError(null);
                void loadConfigState({ preserveDirtyDraft: false });
              }}
            >
              <Icon name="refresh" size={13} />
              <span>{loading ? "Reloading…" : "Reload config"}</span>
            </button>
            {configFilePath && onOpenConfigFile && (
              <button
                type="button"
                className="settings-btn settings-btn--secondary"
                onClick={() => onOpenConfigFile(configFilePath)}
              >
                <Icon name="file" size={13} />
                <span>Open config.toml in editor</span>
              </button>
            )}
          </div>
        </div>

        {!connected && <p className="muted">Connect to the engine to read config.</p>}
        {connected && loading && !config && <p className="muted">Reading config…</p>}
        {configError && (
          <p role="alert" className="settings-error">
            {configError}
          </p>
        )}
        {config && !loading && configEntries.length === 0 && (
          <p className="muted">No config values are set.</p>
        )}
        {configEntries.length > 0 && (
          <table className="config-table">
            <thead>
              <tr>
                <th scope="col">Key</th>
                <th scope="col">Effective value</th>
                <th scope="col">Origin</th>
              </tr>
            </thead>
            <tbody>
              {configEntries.map(([key, value]) => {
                const origin = formatOriginBadge(config?.origins?.[key]);
                return (
                  <tr key={key}>
                    <th scope="row">{key}</th>
                    <td>{formatValue(value)}</td>
                    <td className="config-table__origin">
                      <span className="settings-badge" title={origin.title}>
                        {origin.label}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <section className="settings-section settings-section--divided">
        <h3 className="settings-section-title">Quick configuration editor</h3>
        <p className="muted">
          Write common user defaults to <code>config.toml</code>. Changes apply to new threads (the{" "}
          <code>desktop-workspace</code> permission profile and router flags take precedence over
          legacy <code>sandbox_mode</code> and <code>web_search</code>).
        </p>

        {hasGranularPolicy && draft.approvalPolicy === "" && (
          <p className="muted">
            Current approval policy uses a granular rule object. Choosing a preset below replaces it.
          </p>
        )}

        <form className="settings-form" onSubmit={(event) => void handleSaveQuick(event)}>
          <div className="settings-form-grid">
            <label className="settings-field">
              <span className="settings-field__label">Approval policy</span>
              <select
                aria-label="Approval policy"
                value={draft.approvalPolicy}
                disabled={!connected || operationBusy}
                onChange={(event) => {
                  setDraft((prev) => ({ ...prev, approvalPolicy: event.target.value }));
                  setQuickStatus(null);
                  setQuickError(null);
                }}
              >
                <option value="">Engine default</option>
                {APPROVAL_OPTIONS.map((opt) => {
                  const restricted =
                    allowedApprovalSet !== null &&
                    !allowedApprovalSet.has(opt.value) &&
                    draft.approvalPolicy !== opt.value;
                  return (
                    <option key={opt.value} value={opt.value} disabled={restricted}>
                      {restricted ? `${opt.label} (restricted)` : opt.label}
                    </option>
                  );
                })}
              </select>
            </label>

            <label className="settings-field">
              <span className="settings-field__label">Sandbox mode</span>
              <select
                aria-label="Sandbox mode"
                value={draft.sandboxMode}
                disabled={!connected || operationBusy}
                onChange={(event) => {
                  setDraft((prev) => ({ ...prev, sandboxMode: event.target.value }));
                  setQuickStatus(null);
                  setQuickError(null);
                }}
              >
                <option value="">Engine default</option>
                {SANDBOX_OPTIONS.map((opt) => {
                  const restricted =
                    allowedSandboxSet !== null &&
                    !allowedSandboxSet.has(opt.value) &&
                    draft.sandboxMode !== opt.value;
                  return (
                    <option key={opt.value} value={opt.value} disabled={restricted}>
                      {restricted ? `${opt.label} (restricted)` : opt.label}
                    </option>
                  );
                })}
              </select>
            </label>

            <label className="settings-field">
              <span className="settings-field__label">Web search mode</span>
              <select
                aria-label="Web search mode"
                value={draft.webSearch}
                disabled={!connected || operationBusy}
                onChange={(event) => {
                  setDraft((prev) => ({ ...prev, webSearch: event.target.value }));
                  setQuickStatus(null);
                  setQuickError(null);
                }}
              >
                <option value="">Engine default</option>
                {visibleWebSearchOptions.map((opt) => {
                  const restricted =
                    allowedWebSearchSet !== null &&
                    !allowedWebSearchSet.has(opt.value) &&
                    draft.webSearch !== opt.value;
                  return (
                    <option key={opt.value} value={opt.value} disabled={restricted}>
                      {restricted ? `${opt.label} (restricted)` : opt.label}
                    </option>
                  );
                })}
              </select>
            </label>

            <label className="settings-field">
              <span className="settings-field__label">Reasoning summary</span>
              <select
                aria-label="Reasoning summary"
                value={draft.reasoningSummary}
                disabled={!connected || operationBusy}
                onChange={(event) => {
                  setDraft((prev) => ({ ...prev, reasoningSummary: event.target.value }));
                  setQuickStatus(null);
                  setQuickError(null);
                }}
              >
                <option value="">Engine default</option>
                {REASONING_SUMMARY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="settings-field">
              <span className="settings-field__label">Model verbosity</span>
              <select
                aria-label="Model verbosity"
                value={draft.modelVerbosity}
                disabled={!connected || operationBusy}
                onChange={(event) => {
                  setDraft((prev) => ({ ...prev, modelVerbosity: event.target.value }));
                  setQuickStatus(null);
                  setQuickError(null);
                }}
              >
                <option value="">Engine default</option>
                {VERBOSITY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="settings-field">
              <span className="settings-field__label">Review model</span>
              <input
                type="text"
                aria-label="Review model"
                placeholder="Default (use active model)"
                value={draft.reviewModel}
                disabled={!connected || operationBusy}
                onChange={(event) => {
                  setDraft((prev) => ({ ...prev, reviewModel: event.target.value }));
                  setQuickStatus(null);
                  setQuickError(null);
                }}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
          </div>

          <label className="settings-field">
            <span className="settings-field__label">
              Developer instructions (appended to turns)
            </span>
            <textarea
              aria-label="Developer instructions (appended to turns)"
              rows={3}
              placeholder="Optional developer instructions appended to turns…"
              value={draft.developerInstructions}
              disabled={!connected || operationBusy}
              onChange={(event) => {
                setDraft((prev) => ({ ...prev, developerInstructions: event.target.value }));
                setQuickStatus(null);
                setQuickError(null);
              }}
            />
          </label>

          <div className="settings-actions">
            <button
              type="submit"
              className="settings-btn settings-btn--primary"
              disabled={!connected || operationBusy || pendingQuickEdits.length === 0}
            >
              {savingQuick ? "Saving…" : "Save config changes"}
            </button>
          </div>

          {quickStatus && (
            <p role="status" className="settings-status">
              {quickStatus}
            </p>
          )}
          {quickError && (
            <p role="alert" className="settings-error">
              {quickError}
            </p>
          )}
        </form>
      </section>

      <section className="settings-section settings-section--divided">
        <h3 className="settings-section-title">Custom config override</h3>
        <p className="muted">
          Write any dotted key path (JSON literals like <code>true</code>, <code>120</code>,{" "}
          <code>null</code>, or arrays/objects are parsed automatically).
        </p>

        <form className="settings-form" onSubmit={(event) => void handleWriteOverride(event)}>
          <div className="settings-override-row">
            <label className="settings-field">
              <span className="settings-field__label">Key path</span>
              <input
                type="text"
                aria-label="Config key path"
                placeholder="e.g. model_reasoning_effort"
                value={overrideKeyPath}
                disabled={!connected || operationBusy}
                onChange={(event) => {
                  setOverrideKeyPath(event.target.value);
                  setOverrideStatus(null);
                  setOverrideError(null);
                }}
                autoComplete="off"
                spellCheck={false}
              />
            </label>

            <label className="settings-field">
              <span className="settings-field__label">Value</span>
              <input
                type="text"
                aria-label="Config key value"
                placeholder="e.g. high, true, or null"
                value={overrideValue}
                disabled={!connected || operationBusy}
                onChange={(event) => {
                  setOverrideValue(event.target.value);
                  setOverrideStatus(null);
                  setOverrideError(null);
                }}
                autoComplete="off"
                spellCheck={false}
              />
            </label>

            <label className="settings-field settings-override-row__strategy">
              <span className="settings-field__label">Merge strategy</span>
              <select
                aria-label="Merge strategy"
                value={overrideStrategy}
                disabled={!connected || operationBusy}
                onChange={(event) =>
                  setOverrideStrategy(event.target.value === "replace" ? "replace" : "upsert")
                }
              >
                <option value="upsert">Upsert</option>
                <option value="replace">Replace</option>
              </select>
            </label>

            <button
              type="submit"
              className="settings-btn settings-btn--secondary settings-override-row__submit"
              disabled={!connected || operationBusy || !overrideKeyPath.trim()}
            >
              {savingOverride ? "Writing…" : "Write config key"}
            </button>
          </div>

          {overrideStatus && (
            <p role="status" className="settings-status">
              {overrideStatus}
            </p>
          )}
          {overrideError && (
            <p role="alert" className="settings-error">
              {overrideError}
            </p>
          )}
        </form>
      </section>

      <section className="settings-section settings-section--divided">
        <details className="settings-details">
          <summary className="settings-details__summary">
            Configuration layers &amp; requirements
          </summary>

          <div className="settings-details__body">
            <div className="settings-subsection">
              <h4 className="settings-subsection-title">Loaded layers ({layers.length})</h4>
              {layers.length === 0 ? (
                <p className="muted">No configuration layers reported.</p>
              ) : (
                <ul className="settings-layer-list">
                  {layers.map((layer, idx) => {
                    const detail = formatLayerDetail(layer.name);
                    return (
                      <li key={`${layer.name.type}-${layer.version}-${idx}`} className="settings-layer-card">
                        <div className="settings-layer-card__top">
                          <span className="settings-layer-card__name">
                            {formatLayerName(layer.name)}
                          </span>
                          <div className="settings-badges">
                            <span className="settings-badge">v{layer.version}</span>
                            {layer.disabledReason && (
                              <span className="settings-badge settings-badge--warning">
                                Disabled: {layer.disabledReason}
                              </span>
                            )}
                          </div>
                        </div>
                        {detail && <code className="settings-layer-card__detail">{detail}</code>}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="settings-subsection">
              <h4 className="settings-subsection-title">Managed requirements</h4>
              {!requirements ? (
                <p className="muted">No managed configuration requirements are active.</p>
              ) : (
                <dl className="settings-grid">
                  <dt>Allowed approval policies</dt>
                  <dd>
                    {requirements.allowedApprovalPolicies
                      ? requirements.allowedApprovalPolicies.map((p) => formatValue(p)).join(", ")
                      : "Unrestricted"}
                  </dd>

                  <dt>Allowed sandbox modes</dt>
                  <dd>
                    {requirements.allowedSandboxModes
                      ? requirements.allowedSandboxModes.map(formatSandboxModeLabel).join(", ")
                      : "Unrestricted"}
                  </dd>

                  <dt>Allowed web search modes</dt>
                  <dd>
                    {requirements.allowedWebSearchModes
                      ? requirements.allowedWebSearchModes.join(", ")
                      : "Unrestricted"}
                  </dd>

                  <dt>Enforce residency</dt>
                  <dd>{requirements.enforceResidency ?? "None"}</dd>

                  <dt>Managed hooks only</dt>
                  <dd>
                    {requirements.allowManagedHooksOnly === null
                      ? "Not set"
                      : requirements.allowManagedHooksOnly
                        ? "Yes"
                        : "No"}
                  </dd>

                  <dt>Remote control</dt>
                  <dd>
                    {requirements.allowRemoteControl === null
                      ? "Not set"
                      : requirements.allowRemoteControl
                        ? "Allowed"
                        : "Blocked"}
                  </dd>

                  <dt>Appshots</dt>
                  <dd>
                    {requirements.allowAppshots === null
                      ? "Not set"
                      : requirements.allowAppshots
                        ? "Allowed"
                        : "Blocked"}
                  </dd>

                  {requirements.featureRequirements &&
                    Object.keys(requirements.featureRequirements).length > 0 && (
                      <>
                        <dt>Feature locks</dt>
                        <dd>
                          {Object.entries(requirements.featureRequirements)
                            .map(([k, v]) => `${k}=${String(v)}`)
                            .join(", ")}
                        </dd>
                      </>
                    )}
                </dl>
              )}
            </div>
          </div>
        </details>
      </section>
    </div>
  );
}
