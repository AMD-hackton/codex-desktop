import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { connect, resetConnection, type EngineProvider, type JsonRpcMessage } from "./lib/rpc";
import { readAccount } from "./lib/api/account";
import {
  desktopPythonRuntimeStatus,
  listenPythonRuntimeStatus,
} from "./lib/api/pythonRuntime";
import {
  providerListModels,
  providerSelectModel,
  providerSetAutoCompactPercent,
  type RouterModel,
} from "./lib/api/provider";
import { desktopSetKeepInMenuBar, desktopTrayStatus } from "./lib/api/tray";
import { batchWriteConfig, readConfig, readConfigRequirements } from "./lib/api/config";
import { isMultiAgentDeprecationWarning } from "./lib/api/liveProgress";
import {
  formatApprovalNotification,
  formatTurnCompletedNotification,
  sendDesktopNotification,
} from "./lib/api/notifications";
import { listMcpServerStatus, listSkills } from "./lib/api/plugins";
import {
  basename,
  engineInfo,
  errorMessage,
  findClosestHistoryIndex,
  isMacPlatform,
  isSameOrSubpath,
  metaOf,
  outputsOf,
  rebaseFilePath,
  sourcesOf,
} from "./lib/app/appHelpers";
import { buildCommandPaletteItems } from "./lib/app/commandPaletteItems";
import { buildRetryCollaborationMode } from "./lib/app/workMode";
import {
  getAppearance,
  getAppearanceSnapshot,
  getResolvedTheme,
  hasLocalAppearanceOverride,
  stepFontScale,
  subscribeAppearance,
  syncAppearanceFromDesktopConfig,
  updateAppearance,
} from "./lib/appearance";
import {
  formatTokens,
  normalizeAutoCompactPercent,
  resolveRouterModelContextWindow,
  validContextWindow,
} from "./lib/format/tokens";
import {
  archiveThread,
  deleteThread,
  forkThread,
  listThreads,
  readThread,
  renameThread,
  resumeThread,
  startThread,
  unarchiveThread,
  updateThreadSettings,
} from "./lib/api/threads";
import {
  createClientUserMessageId,
  interruptTurn,
  startTurn,
  textInput,
} from "./lib/api/turns";
import { listModels, reasoningEffortsFor } from "./lib/api/models";
import {
  applyPermissionToThread,
  applyPreferredPermissionToThread,
  listPermissionProfiles,
  savePermissionPreference,
  toPermissionPickerOptions,
} from "./lib/api/permissions";
import { openExternalUrl } from "./lib/api/browserWebview";
import { openPath } from "./lib/api/files";
import { resolveRepoFilePath, type GitDiffScope } from "./lib/api/git";
import { pickFolder, workspaceProjects } from "./lib/api/workspaces";
import { normalizePathForEquality } from "./lib/api/worktrees";
import {
  desktopUpdaterCheck,
  desktopUpdaterDownload,
  desktopUpdaterInfo,
  desktopUpdaterInstall,
  formatUpdaterError,
  readUpdaterPrefs,
  writeUpdaterPrefs,
  type DownloadedUpdateInfo,
  type InstallUpdateResult,
  type UpdateCheckResult,
  type UpdaterLocalInfo,
  type UpdaterStatus,
} from "./lib/api/updater";
import {
  loadActiveWorkspace,
  loadHiddenWorkspaces,
  loadWorkspaces,
  mergeWorkspaces,
  sameWorkspace,
  saveActiveWorkspace,
  saveHiddenWorkspaces,
  saveWorkspaces,
  workspaceKey,
  workspaceName,
} from "./lib/workspaces";
import {
  loadProjects,
  newProjectId,
  projectRefsFor,
  saveProjects,
  type UserProject,
} from "./lib/projects";
import {
  computeNextRunAt,
  createScheduledTask,
  dueScheduledTasks,
  hasSavedScheduledTasksInStorage,
  loadScheduledTasks,
  persistScheduledTasksToConfig,
  saveScheduledTasks,
  syncScheduledTasksFromConfig,
  type ScheduleInterval,
  type ScheduledTask,
} from "./lib/scheduledTasks";
import { store } from "./store/appStore";
import { sideChatRegistry } from "./store/sideChatStore";
import { Transcript } from "./components/Transcript";
import { Composer, type ComposerDraftSignal } from "./components/Composer";
import { ProjectBar } from "./components/composer/ProjectBar";
import { CreateProjectDialog } from "./components/CreateProjectDialog";
import { ApprovalStack } from "./components/ApprovalStack";
import { ImageLightboxHost } from "./components/items/ImageLightbox";
import { ErrorBanner } from "./components/panels/ErrorBanner";
import { GuardianReviewBanner } from "./components/panels/GuardianReviewBanner";
import { GoalTrackerStrip, LiveProgressDock } from "./components/panels/LiveProgressDock";
import { ThreadList } from "./components/panels/ThreadList";
import { ModelPicker } from "./components/panels/ModelPicker";
import { PermissionPicker } from "./components/panels/PermissionPicker";
import type { CommandPaletteItem } from "./components/panels/CommandPalette";
import { WindowBar } from "./components/chrome/WindowBar";
import { IconRail, type RailSectionId } from "./components/chrome/IconRail";
import type { RailMoreActions } from "./components/chrome/RailMoreMenu";
import { TopBar } from "./components/chrome/TopBar";
import { TabBar } from "./components/chrome/TabBar";
import { FileBrowser } from "./components/panels/FileBrowser";
import { RightPanel } from "./components/panels/RightPanel";
import { UsageLimitCard } from "./components/panels/UsageLimitCard";
import type { SettingsTabKey } from "./components/panels/SettingsTabs";
import type { ModeKind } from "./lib/protocol/ModeKind";
import type { McpServerStatus } from "./lib/protocol/v2/McpServerStatus";
import type { ReviewDelivery } from "./lib/protocol/v2/ReviewDelivery";
import type { ReviewStartResponse } from "./lib/protocol/v2/ReviewStartResponse";
import type { Thread } from "./lib/protocol/v2/Thread";
import type { UserInput } from "./lib/protocol/v2/UserInput";

const SettingsDialog = lazy(() =>
  import("./components/SettingsDialog").then((m) => ({ default: m.SettingsDialog })),
);
const CommandPalette = lazy(() =>
  import("./components/panels/CommandPalette").then((m) => ({ default: m.CommandPalette })),
);
const ReviewDialog = lazy(() =>
  import("./components/panels/ReviewDialog").then((m) => ({ default: m.ReviewDialog })),
);
const HooksDialog = lazy(() =>
  import("./components/panels/HooksDialog").then((m) => ({ default: m.HooksDialog })),
);
const MemoriesDialog = lazy(() =>
  import("./components/panels/MemoriesDialog").then((m) => ({ default: m.MemoriesDialog })),
);
const ShareConversationDialog = lazy(() =>
  import("./components/panels/ShareConversationDialog").then((m) => ({
    default: m.ShareConversationDialog,
  })),
);
const RemoteControlDialog = lazy(() =>
  import("./components/panels/RemoteControlDialog").then((m) => ({
    default: m.RemoteControlDialog,
  })),
);
const McpInspectorDialog = lazy(() =>
  import("./components/panels/McpInspectorDialog").then((m) => ({
    default: m.McpInspectorDialog,
  })),
);
const AutoUpdateDialog = lazy(() =>
  import("./components/panels/AutoUpdateDialog").then((m) => ({
    default: m.AutoUpdateDialog,
  })),
);
const PluginsPage = lazy(() =>
  import("./components/plugins/PluginsPage").then((m) => ({ default: m.PluginsPage })),
);
const TasksPage = lazy(() =>
  import("./components/rail/TasksPage").then((m) => ({ default: m.TasksPage })),
);
const HistoryPage = lazy(() =>
  import("./components/rail/HistoryPage").then((m) => ({ default: m.HistoryPage })),
);
const WorktreesPage = lazy(() =>
  import("./components/rail/WorktreesPage").then((m) => ({ default: m.WorktreesPage })),
);
const AppsPage = lazy(() =>
  import("./components/rail/AppsPage").then((m) => ({ default: m.AppsPage })),
);
const FilePreviewPane = lazy(() =>
  import("./components/preview/FilePreviewPane").then((m) => ({ default: m.FilePreviewPane })),
);
const BrowserPreviewPane = lazy(() =>
  import("./components/preview/BrowserPreviewPane").then((m) => ({
    default: m.BrowserPreviewPane,
  })),
);
const GitDiffPane = lazy(() =>
  import("./components/preview/GitDiffPane").then((m) => ({ default: m.GitDiffPane })),
);
const TerminalPane = lazy(() =>
  import("./components/preview/TerminalPane").then((m) => ({ default: m.TerminalPane })),
);
const SideChatPane = lazy(() =>
  import("./components/preview/SideChatPane").then((m) => ({ default: m.SideChatPane })),
);

type SplitTab =
  | { id: string; kind: "launcher"; title: string }
  | {
      id: string;
      kind: "file";
      title: string;
      path: string;
      initialEditMode?: boolean;
      editRequestNonce?: number;
    }
  | {
      id: string;
      kind: "gitDiff";
      title: string;
      cwd: string;
      threadId?: string | null;
      initialScope?: GitDiffScope;
      scopeRequestNonce?: number;
    }
  | {
      id: string;
      kind: "browser";
      title: string;
      initialUrl?: string;
      htmlPath?: string | null;
    }
  | { id: string; kind: "terminal"; title: string; cwd: string }
  | {
      id: string;
      kind: "sideChat";
      title: string;
      cwd: string;
      initialThreadId?: string | null;
    };

type PendingTurnCompletion = {
  resolve: (result: { status: string; error?: string | null }) => void;
  reject: (err: Error) => void;
};

// Guards the one-time boot against React StrictMode double-invoking effects in
// dev. Restart increments `bootGeneration` and re-runs `runBoot` directly.
let bootStarted = false;
let bootGeneration = 0;
let threadsSeq = 0;
let threadsListGen = 0;
let modelsSeq = 0;
let contextWindowSyncSeq = 0;
let engineLimitsSyncSeq = 0;
let modelSelectSeq = 0;
let activeContextSyncPromise: Promise<void> | null = null;
let activeEngineLimitsSyncPromise: Promise<void> | null = null;
let threadsRefreshInFlight = false;
let threadsNextCursorValue: string | null = null;
let onThreadsCursorChange: ((cursor: string | null) => void) | null = null;
function setThreadsNextCursorValue(next: string | null): void {
  threadsNextCursorValue = next;
  onThreadsCursorChange?.(next);
}
const MAX_CONCURRENT_AUTOMATION_RUNS = 2;
const automationTurnWaiters = new Map<string, PendingTurnCompletion>();

function deriveInitialsFromText(raw: string | null | undefined): string | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return null;
  const local = text.includes("@") ? (text.split("@")[0] ?? "") : text;
  const parts = local
    .split(/[\s._-]+/)
    .map((part) => part.replace(/[^A-Za-z0-9]/g, ""))
    .filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  if (parts.length === 1) {
    return parts[0].slice(0, 2).toUpperCase();
  }
  return null;
}

function rejectAutomationTurnWaiters(reason: string): void {
  for (const [threadId, waiter] of automationTurnWaiters) {
    automationTurnWaiters.delete(threadId);
    waiter.reject(new Error(reason));
  }
}

function handleEngineMessage(msg: JsonRpcMessage): void {
  store.handleMessage(msg);
  sideChatRegistry.handleMessage(msg);
  if (msg.method === "__engine/exited") {
    rejectAutomationTurnWaiters("Engine disconnected before automation finished.");
    return;
  }
  if (msg.method === "turn/completed") {
    const params = (msg.params ?? {}) as {
      threadId?: unknown;
      turn?: {
        status?: unknown;
        error?: { message?: unknown; additionalDetails?: unknown };
      };
    };
    const threadId = typeof params.threadId === "string" ? params.threadId : "";
    if (!threadId) return;
    const waiter = automationTurnWaiters.get(threadId);
    if (!waiter) return;
    automationTurnWaiters.delete(threadId);
    const status = typeof params.turn?.status === "string" ? params.turn.status : "completed";
    const errMsg =
      typeof params.turn?.error?.message === "string" && params.turn.error.message
        ? params.turn.error.message
        : null;
    const details =
      typeof params.turn?.error?.additionalDetails === "string" &&
      params.turn.error.additionalDetails
        ? ` ${params.turn.error.additionalDetails}`
        : "";
    waiter.resolve({ status, error: errMsg ? `${errMsg}${details}` : null });
  }
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/**
 * Loads the sidebar. A failure keeps the previous list and clears the "stale"
 * flag so the notification that triggered the refresh cannot loop forever.
 */
async function refreshThreads(generation: number = bootGeneration): Promise<void> {
  if (generation !== bootGeneration) return;
  const seq = ++threadsSeq;
  threadsListGen += 1;
  threadsRefreshInFlight = true;
  store.clearThreadsStale();
  try {
    // `thread/list` defaults to filtering by the *current* model provider, so a
    // pinned router would hide every thread created under another backend. An
    // empty array is the documented "all providers" value.
    const page = await listThreads({
      modelProviders: [],
      // The default source filter is interactive-only, which drops threads
      // created by this app-server client. Sub-agent threads stay out.
      sourceKinds: ["cli", "vscode", "appServer"],
      limit: 100,
    });
    if (generation !== bootGeneration || seq !== threadsSeq) return;
    const staleDuringFlight = store.threadsStale;
    threadsListGen += 1;
    store.setThreads(page?.data ?? []);
    setThreadsNextCursorValue(page?.nextCursor ?? null);
    if (staleDuringFlight) store.markThreadsStale();
  } catch (err) {
    if (generation !== bootGeneration || seq !== threadsSeq) return;
    store.clearThreadsStale();
    store.setThreadsLoading(false);
    console.warn("thread/list failed:", err);
  } finally {
    if (seq === threadsSeq) threadsRefreshInFlight = false;
  }
}

async function refreshModels(generation: number = bootGeneration): Promise<void> {
  if (generation !== bootGeneration) return;
  const seq = ++modelsSeq;
  try {
    const page = await listModels();
    if (generation !== bootGeneration || seq !== modelsSeq) return;
    store.setModels(page?.data ?? []);
  } catch (err) {
    if (generation !== bootGeneration || seq !== modelsSeq) return;
    console.warn("model/list failed:", err);
  }
}

const DEFAULT_ROUTER_CONTEXT_WINDOW = 200_000;
const MAX_SKILLS_CONTEXT_TOKENS = 2_500;
const ROUTER_REASONING_EFFORTS = ["low", "medium", "high"];

async function reloadEngineRouterCatalogConfig(options?: {
  provider?: EngineProvider | null;
  generation?: number;
}): Promise<void> {
  const generation = options?.generation ?? bootGeneration;
  if (generation !== bootGeneration) return;
  const provider = options?.provider ?? store.provider;
  if (!provider || provider.contextFromEnv) return;

  const syncSeq = ++engineLimitsSyncSeq;
  const prev = activeEngineLimitsSyncPromise;
  let p!: Promise<void>;
  p = (async () => {
    try {
      await prev;
      if (generation !== bootGeneration || syncSeq !== engineLimitsSyncSeq) return;
      const clearEdits = [
        {
          keyPath: "model_context_window",
          value: null,
          mergeStrategy: "replace" as const,
        },
        {
          keyPath: "model_auto_compact_token_limit",
          value: null,
          mergeStrategy: "replace" as const,
        },
      ];
      await batchWriteConfig({
        reloadUserConfig: true,
        edits: [
          {
            keyPath: "skills.max_context_tokens",
            value: MAX_SKILLS_CONTEXT_TOKENS,
            mergeStrategy: "replace",
          },
          ...clearEdits,
        ],
      }).catch(() =>
        batchWriteConfig({
          reloadUserConfig: true,
          edits: clearEdits,
        }),
      );
    } catch (err) {
      console.warn("batchWriteConfig router catalog reload failed:", err);
    } finally {
      if (activeEngineLimitsSyncPromise === p) {
        activeEngineLimitsSyncPromise = null;
      }
    }
  })();
  activeEngineLimitsSyncPromise = p;
  return p;
}

async function syncProviderContextWindow(
  modelId: string | null | undefined,
  models: RouterModel[],
  generation: number = bootGeneration,
): Promise<void> {
  if (generation !== bootGeneration) return;
  const provider = store.provider;
  if (!provider || !modelId) return;

  if (provider.contextFromEnv) {
    store.setProvider({ ...provider, model: modelId });
    return;
  }

  const entry = models.length > 0 ? (models.find((m) => m.id === modelId) ?? null) : null;
  const rawReportedCtx =
    models.length > 0
      ? entry
        ? validContextWindow(entry.contextLength)
        : null
      : validContextWindow(provider.contextLength);
  const resolvedModelCtx = resolveRouterModelContextWindow(modelId, rawReportedCtx);
  const effectiveEngineCtx = resolvedModelCtx ?? DEFAULT_ROUTER_CONTEXT_WINDOW;

  const syncSeq = ++contextWindowSyncSeq;
  store.setProvider({ ...provider, model: modelId, contextLength: effectiveEngineCtx });

  const prev = activeContextSyncPromise;
  let p!: Promise<void>;
  p = (async () => {
    try {
      await prev;
      if (generation !== bootGeneration || syncSeq !== contextWindowSyncSeq) return;
      await providerSelectModel(modelId, resolvedModelCtx).catch((err) => {
        console.warn("provider_select_model failed:", err);
      });
      if (generation !== bootGeneration || syncSeq !== contextWindowSyncSeq) return;
      await reloadEngineRouterCatalogConfig({
        provider: store.provider ?? provider,
        generation,
      });
    } catch (err) {
      console.warn("provider_select_model sync failed:", err);
    } finally {
      if (activeContextSyncPromise === p) {
        activeContextSyncPromise = null;
      }
    }
  })();
  activeContextSyncPromise = p;
  return p;
}

/** Router-backed providers: ask Rust (curl) for the router's own model list. */
async function refreshRouterModels(generation: number = bootGeneration): Promise<void> {
  if (generation !== bootGeneration) return;
  const seq = ++modelsSeq;
  try {
    const models = await providerListModels();
    if (generation !== bootGeneration || seq !== modelsSeq) return;
    store.setRouterModels(models);
    const targetModel = store.provider?.model?.trim() || store.model?.trim() || null;
    if (targetModel) {
      await syncProviderContextWindow(targetModel, models, generation);
    } else {
      await reloadEngineRouterCatalogConfig({ generation });
    }
  } catch (err) {
    if (generation !== bootGeneration || seq !== modelsSeq) return;
    console.warn("provider_list_models failed:", err);
  }
}

/**
 * Applies the user's saved permission preference (or "Approve for me" on first
 * run), resolving against engine profiles and falling back safely if managed
 * requirements disallow the saved profile.
 */
async function applyDefaultPermission(
  threadId?: string,
  isCurrent: () => boolean = () => true,
  cwd?: string | null,
): Promise<void> {
  if (!threadId || !isCurrent()) return;
  const appliedId = await applyPreferredPermissionToThread({
    threadId,
    profiles: store.permissionProfiles,
    cwd,
    onProfilesLoaded: (loaded) => {
      if (isCurrent() && store.permissionProfiles.length === 0) {
        store.setPermissionProfiles(loaded);
      }
    },
  });
  if (appliedId && isCurrent() && store.threadId === threadId) {
    store.setThreadMeta({ permissionProfile: appliedId });
  }
}

async function syncDesktopAppearanceFromConfig(
  cwd: string | null | undefined,
  generation: number = bootGeneration,
  onAutomationsLoaded?: (tasks: ScheduledTask[]) => void,
): Promise<void> {
  if (generation !== bootGeneration) return;
  try {
    const cfg = await readConfig({ cwd: cwd || null, includeLayers: false });
    if (generation !== bootGeneration) return;
    syncAppearanceFromDesktopConfig(cfg?.config?.desktop);
    const hadLocalAutomations = hasSavedScheduledTasksInStorage();
    const syncedTasks = syncScheduledTasksFromConfig(
      cfg?.config as Record<string, unknown> | null | undefined,
    );
    if (syncedTasks !== null && !hadLocalAutomations) {
      onAutomationsLoaded?.(syncedTasks);
    }
  } catch (err) {
    if (generation !== bootGeneration) return;
    console.warn("config/read appearance sync failed:", err);
  }
}

async function ensureDefaultMultiAgentV2(
  cwd: string | null | undefined,
  generation: number = bootGeneration,
): Promise<void> {
  if (generation !== bootGeneration) return;
  try {
    const cfg = await readConfig({ cwd: cwd || null, includeLayers: true });
    if (generation !== bootGeneration) return;

    const layers = Array.isArray(cfg?.layers) ? cfg.layers : [];
    let hasExplicitV2 = false;
    let userHasLegacyV1 = false;
    let projectHasLegacyV1 = false;
    for (const layer of layers) {
      const layerCfg = layer?.config;
      if (!layerCfg || typeof layerCfg !== "object" || Array.isArray(layerCfg)) continue;
      const features = (layerCfg as Record<string, unknown>).features;
      if (!features || typeof features !== "object" || Array.isArray(features)) continue;
      const featuresRec = features as Record<string, unknown>;
      if (featuresRec.multi_agent_v2 !== undefined && featuresRec.multi_agent_v2 !== null) {
        hasExplicitV2 = true;
      }
      if (layer.name?.type === "user" && typeof featuresRec.multi_agent === "boolean") {
        userHasLegacyV1 = true;
      } else if (layer.name?.type === "project" && typeof featuresRec.multi_agent === "boolean") {
        projectHasLegacyV1 = true;
      }
    }

    const rawFeatures = cfg?.config?.features;
    const effectiveV2 =
      rawFeatures && typeof rawFeatures === "object" && !Array.isArray(rawFeatures)
        ? (rawFeatures as Record<string, unknown>).multi_agent_v2 === true
        : false;

    if (!hasExplicitV2 && !effectiveV2) {
      const edits: Array<{
        keyPath: string;
        value: boolean | null;
        mergeStrategy: "upsert" | "replace";
      }> = [{ keyPath: "features.multi_agent_v2", value: true, mergeStrategy: "upsert" }];
      if (userHasLegacyV1) {
        edits.push({ keyPath: "features.multi_agent", value: null, mergeStrategy: "replace" });
      }
      await batchWriteConfig({
        reloadUserConfig: true,
        edits,
      }).catch(() => {});
      if (generation !== bootGeneration) return;
      if (userHasLegacyV1 && !projectHasLegacyV1) {
        store.clearConfigWarningsMatching((w) => isMultiAgentDeprecationWarning(w.summary));
      }
    }
  } catch (err) {
    if (generation !== bootGeneration) return;
    console.warn("ensureDefaultMultiAgentV2 failed:", err);
  }
}

async function boot(
  workspace: string | null,
  generation: number,
  onThreadAttached?: (threadId: string) => void,
  shouldClearSavedWorkspace: () => boolean = () => true,
  onConnectedCwd?: (cwd: string) => void,
  getTargetWorkspace?: () => { changed: boolean; workspace: string | null },
  onAutomationsLoaded?: (tasks: ScheduledTask[]) => void,
): Promise<string | null> {
  const { cwd, init, provider, pythonRuntime } = await connect(handleEngineMessage);
  if (generation !== bootGeneration) return null;
  onConnectedCwd?.(cwd);
  const engine = engineInfo(init, pythonRuntime);
  store.setEngine(engine);
  let activeProvider = provider ?? null;
  if (activeProvider) {
    if (hasLocalAppearanceOverride()) {
      const localPercent = getAppearance().autoCompactPercent;
      activeProvider = { ...activeProvider, autoCompactPercent: localPercent };
      await providerSetAutoCompactPercent(localPercent).catch(() => {});
      if (generation !== bootGeneration) return null;
    } else if (typeof activeProvider.autoCompactPercent === "number") {
      const syncedPercent = normalizeAutoCompactPercent(activeProvider.autoCompactPercent);
      updateAppearance(
        { autoCompactPercent: syncedPercent },
        { persistRemote: false, localOverride: false },
      );
    }
  }
  store.setProvider(activeProvider);
  const codexHome = engine?.codexHome?.trim() ?? "";
  if (codexHome) {
    void import("./lib/computerUse")
      .then(({ syncComputerUseOnBoot }) => {
        if (generation !== bootGeneration) return;
        return syncComputerUseOnBoot(codexHome);
      })
      .catch(() => undefined);
    if (!activeProvider) {
      void import("./lib/curatedSkills")
        .then(({ syncRouterSkillsAgentsIndex }) => {
          if (generation !== bootGeneration) return;
          return syncRouterSkillsAgentsIndex(codexHome, []);
        })
        .catch(() => undefined);
    } else {
      const [curatedSkillsMod, webToolsMod] = await Promise.all([
        import("./lib/curatedSkills").catch((err) => {
          console.warn("built-in skills module load failed:", err);
          return null;
        }),
        import("./lib/webTools").catch((err) => {
          console.warn("web-tools module load failed:", err);
          return null;
        }),
      ]);
      if (generation !== bootGeneration) return null;
      if (curatedSkillsMod) {
        void curatedSkillsMod.syncRouterSkillsAgentsIndex(codexHome, []).catch(() => undefined);
      }
      let shouldReloadSkills = false;
      if (webToolsMod) {
        await webToolsMod
          .ensureWebToolsInstalled(codexHome)
          .then((installed) => {
            if (installed.updated) shouldReloadSkills = true;
          })
          .catch((err) => {
            console.warn("web-tools install failed:", err);
          });
        if (generation !== bootGeneration) return null;
      }
      if (curatedSkillsMod) {
        await curatedSkillsMod
          .ensureBuiltInSkillsInstalled(codexHome)
          .then((installed) => {
            if (installed.updated) shouldReloadSkills = true;
          })
          .catch((err) => {
            console.warn("built-in skills install failed:", err);
          });
        if (generation !== bootGeneration) return null;
      }
      if (shouldReloadSkills) {
        await listSkills({ cwds: [codexHome], forceReload: true }).catch(() => null);
        if (generation !== bootGeneration) return null;
      }
    }
  }
  if (activeProvider && !activeProvider.contextFromEnv) {
    if (activeProvider.model?.trim()) {
      await syncProviderContextWindow(activeProvider.model, [], generation);
      if (generation !== bootGeneration) return null;
    } else {
      await reloadEngineRouterCatalogConfig({
        provider: store.provider ?? activeProvider,
        generation,
      });
      if (generation !== bootGeneration) return null;
    }
  }
  if (activeProvider && activeProvider.contextFromEnv) {
    await batchWriteConfig({
      reloadUserConfig: true,
      edits: [
        {
          keyPath: "skills.max_context_tokens",
          value: MAX_SKILLS_CONTEXT_TOKENS,
          mergeStrategy: "replace",
        },
      ],
    }).catch(() => {});
    if (generation !== bootGeneration) return null;
  }
  const latestForConfig = getTargetWorkspace?.();
  const configWorkspace = latestForConfig?.changed ? latestForConfig.workspace : workspace;
  await ensureDefaultMultiAgentV2(configWorkspace ?? cwd, generation);
  if (generation !== bootGeneration) return null;
  // `ephemeral` stays false: the desktop client must persist and resume
  // threads, not create a throwaway one per launch.
  const latest = getTargetWorkspace?.();
  const targetWorkspace = latest?.changed ? latest.workspace : workspace;
  let used = targetWorkspace;
  let result;
  try {
    result = await startThread({
      cwd: targetWorkspace ?? cwd,
      ephemeral: false,
      model: provider?.model ?? undefined,
    });
  } catch (err) {
    if (generation !== bootGeneration) return null;
    if (!targetWorkspace) throw err;
    // The remembered project can be renamed or deleted between launches; a
    // stale choice must not turn into a boot failure. Fall back to the folder
    // the engine was started in and forget it.
    used = null;
    result = await startThread({
      cwd,
      ephemeral: false,
      model: provider?.model ?? undefined,
    });
    if (generation !== bootGeneration) return null;
    if (shouldClearSavedWorkspace()) {
      saveActiveWorkspace(null);
    }
  }
  if (generation !== bootGeneration) return null;
  // The first chat also seeds the active project, so an unset workspace still
  // shows the folder the session is actually running in.
  used = result?.cwd ?? used ?? cwd;
  store.attachThread(result?.thread, result?.cwd ?? cwd, metaOf(result));
  if (typeof result?.thread?.id === "string") {
    onThreadAttached?.(result.thread.id);
  }
  await applyDefaultPermission(result?.thread?.id, () => generation === bootGeneration, used);
  if (generation !== bootGeneration) return null;
  // Catalogue calls are independent of the chat surface: a failure here must
  // never fail the boot.
  void refreshThreads(generation);
  void syncDesktopAppearanceFromConfig(used, generation, onAutomationsLoaded);
  // With a pinned provider the engine still reports the OpenAI catalogue,
  // which that backend does not serve; the picker is locked instead.
  if (!provider) void refreshModels(generation);
  else void refreshRouterModels(generation);
  return used;
}

export default function App() {
  const revision = useSyncExternalStore(store.subscribeShell, store.getShellSnapshot);
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const isWorkMode = appearance.interfaceMode === "work";
  const [bootError, setBootError] = useState<string | null>(null);
  const [bootSeq, setBootSeq] = useState(0);
  const [settingsMounted, setSettingsMounted] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsOpenRef = useRef(settingsOpen);
  useLayoutEffect(() => {
    settingsOpenRef.current = settingsOpen;
  }, [settingsOpen]);
  const [commandPaletteMounted, setCommandPaletteMounted] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const commandPaletteOpenRef = useRef(commandPaletteOpen);
  useLayoutEffect(() => {
    commandPaletteOpenRef.current = commandPaletteOpen;
  }, [commandPaletteOpen]);
  const [transcriptSearchOpen, setTranscriptSearchOpen] = useState(false);
  const transcriptSearchOpenRef = useRef(transcriptSearchOpen);
  useLayoutEffect(() => {
    transcriptSearchOpenRef.current = transcriptSearchOpen;
  }, [transcriptSearchOpen]);
  const [transcriptSearchNonce, setTranscriptSearchNonce] = useState(0);
  const openTranscriptSearch = () => {
    if (!store.threadId) return;
    if (splitExpanded) setSplitExpanded(false);
    transcriptSearchOpenRef.current = true;
    setTranscriptSearchOpen(true);
    setTranscriptSearchNonce((n) => n + 1);
  };
  const closeTranscriptSearch = useCallback(() => {
    transcriptSearchOpenRef.current = false;
    setTranscriptSearchOpen(false);
  }, []);
  const lastNotifiedTurnSeqRef = useRef<number>(store.lastCompletedTurn?.seq ?? 0);
  const notifiedApprovalIdsRef = useRef<Set<string>>(new Set());
  const notifSeededRef = useRef(false);
  const lastCompletedTurnSeq = store.lastCompletedTurn?.seq ?? 0;
  useEffect(() => {
    const completed = store.lastCompletedTurn;
    if (!completed || completed.seq <= lastNotifiedTurnSeqRef.current) return;
    lastNotifiedTurnSeqRef.current = completed.seq;
    if (completed.status !== "completed" && completed.status !== "failed") return;
    const completedThread = completed.threadId
      ? (store.threads.find((entry) => entry.id === completed.threadId) ?? null)
      : null;
    const threadTitle =
      (typeof completedThread?.name === "string" && completedThread.name.trim()) ||
      (typeof completedThread?.preview === "string" && completedThread.preview.trim()) ||
      null;
    let summary: string | null = null;
    if (completed.threadId === store.threadId) {
      for (let i = store.items.length - 1; i >= 0; i -= 1) {
        const item = store.items[i];
        if (item.type !== "agentMessage" || !item.completed) continue;
        const text =
          (typeof item.agentText === "string" && item.agentText.trim()) ||
          (typeof item.raw?.text === "string" && item.raw.text.trim()) ||
          "";
        if (text) {
          summary = text.slice(0, 200);
          break;
        }
      }
    }
    void sendDesktopNotification({
      ...formatTurnCompletedNotification({
        status: completed.status,
        threadTitle,
        summary,
      }),
      onlyWhenUnfocused: true,
    });
  }, [lastCompletedTurnSeq]);
  useEffect(() => {
    const reqKey = (id: string | number) => `${typeof id}:${String(id)}`;
    const currentIds = new Set(store.serverRequests.map((req) => reqKey(req.id)));
    if (!notifSeededRef.current) {
      notifSeededRef.current = true;
      notifiedApprovalIdsRef.current = currentIds;
      return;
    }
    for (const id of notifiedApprovalIdsRef.current) {
      if (!currentIds.has(id)) {
        notifiedApprovalIdsRef.current.delete(id);
      }
    }
    for (const req of store.serverRequests) {
      const id = reqKey(req.id);
      if (notifiedApprovalIdsRef.current.has(id)) continue;
      notifiedApprovalIdsRef.current.add(id);
      const params =
        req.params && typeof req.params === "object"
          ? (req.params as Record<string, unknown>)
          : null;
      const detail =
        (typeof params?.command === "string" && params.command.trim()) ||
        (typeof params?.reason === "string" && params.reason.trim()) ||
        (typeof params?.message === "string" && params.message.trim()) ||
        null;
      void sendDesktopNotification({
        ...formatApprovalNotification({ method: req.method, detail }),
        onlyWhenUnfocused: true,
      });
    }
  }, [store.serverRequests]);
  const [settingsTab, setSettingsTab] = useState<SettingsTabKey>("general");
  const [settingsTabNonce, setSettingsTabNonce] = useState(0);
  const [switching, setSwitching] = useState(false);
  const switchSeqRef = useRef(0);
  const startChatSeqRef = useRef(0);
  const workspaceSeqRef = useRef(0);
  const forkInFlightRef = useRef(false);
  const [forkBusy, setForkBusy] = useState(false);
  const [transcriptActionBusy, setTranscriptActionBusy] = useState(false);
  const transcriptActionBusyRef = useRef(false);
  const workModeRetryThreadsRef = useRef<Set<string>>(new Set());
  const isStoreDead = () => store.connection === "dead";
  const draftSeqRef = useRef(0);
  const [composerDraftSignal, setComposerDraftSignal] = useState<ComposerDraftSignal | null>(null);
  const [dirtyTabFiles, setDirtyTabFiles] = useState<Record<string, boolean>>({});
  const dirtyTabFilesRef = useRef(dirtyTabFiles);
  useLayoutEffect(() => {
    dirtyTabFilesRef.current = dirtyTabFiles;
  }, [dirtyTabFiles]);
  const setTabDirty = (tabId: string, dirty: boolean) => {
    setDirtyTabFiles((prev) => {
      if (Boolean(prev[tabId]) === dirty) return prev;
      if (!dirty) {
        const next = { ...prev };
        delete next[tabId];
        dirtyTabFilesRef.current = next;
        return next;
      }
      const next = { ...prev, [tabId]: true };
      dirtyTabFilesRef.current = next;
      return next;
    });
  };
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (Object.values(dirtyTabFilesRef.current).some(Boolean)) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);
  const reviewOriginSwitchSeqRef = useRef(0);
  const pendingThreadIdRef = useRef<string | null>(null);
  const engineDefaultCwdRef = useRef("");
  const chatSectionRef = useRef<HTMLElement | null>(null);
  const usageCardRef = useRef<HTMLDivElement | null>(null);
  const composerSlotRef = useRef<HTMLDivElement | null>(null);
  const errorBannerRef = useRef<HTMLDivElement | null>(null);
  const browserRef = useRef<HTMLElement | null>(null);
  const isModalOpenRef = useRef<() => boolean>(() => false);
  const mountedRef = useRef(true);

  const isStartChatInFlight = () =>
    startChatSeqRef.current !== 0 && startChatSeqRef.current === switchSeqRef.current;

  const focusComposerOrChatNow = () => {
    const target =
      composerSlotRef.current?.querySelector<HTMLElement>("textarea:not(:disabled)") ??
      composerSlotRef.current?.querySelector<HTMLElement>(".composer button:not(:disabled)") ??
      chatSectionRef.current;
    target?.focus();
  };

  const focusComposerOrChat = () => {
    requestAnimationFrame(focusComposerOrChatNow);
  };

  const isFocusInsideBrowser = (): boolean => {
    if (typeof document === "undefined") return false;
    const active = document.activeElement;
    if (!(active instanceof Node)) return false;
    const browserEl = browserRef.current ?? document.querySelector(".app-browser");
    return Boolean(browserEl?.contains(active));
  };

  const restoreFocusAfterSplitClose = () => {
    if (typeof requestAnimationFrame !== "function") return;
    requestAnimationFrame(() => {
      if (splitOpenRef.current || isModalOpenRef.current()) return;
      const active = document.activeElement;
      const browserEl = browserRef.current ?? document.querySelector(".app-browser");
      if (
        active instanceof HTMLElement &&
        active.isConnected &&
        active !== document.body &&
        active !== document.documentElement &&
        !browserEl?.contains(active)
      ) {
        return;
      }
      const splitButton = document.querySelector<HTMLButtonElement>(
        '.top-bar__btn[aria-label="Split view"]:not(:disabled)',
      );
      if (
        splitButton &&
        !splitButton.closest("[hidden], [inert]") &&
        (typeof window === "undefined" ||
          typeof window.getComputedStyle !== "function" ||
          (window.getComputedStyle(splitButton).display !== "none" &&
            window.getComputedStyle(splitButton).visibility !== "hidden"))
      ) {
        splitButton.focus();
        return;
      }
      focusComposerOrChatNow();
    });
  };

  // Shell chrome. The reference layout keeps the rail always visible and lets
  // the sidebar, the second pane and the inspector collapse independently.
  const [sidebarOpen, setSidebarOpen] = useState(true);
  // Which page fills the main column; the chat stays mounted (hidden) so the
  // composer draft and scroll position survive a visit to rail pages.
  const [view, setView] = useState<RailSectionId>("chat");
  const effectiveView: RailSectionId =
    isWorkMode && view === "worktrees" ? "chat" : view;
  const effectiveViewRef = useRef(effectiveView);
  useLayoutEffect(() => {
    effectiveViewRef.current = effectiveView;
  }, [effectiveView]);
  useEffect(() => {
    if (effectiveView !== "chat") {
      transcriptSearchOpenRef.current = false;
      setTranscriptSearchOpen(false);
    }
  }, [effectiveView]);
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const [splitOpen, setSplitOpen] = useState(false);
  const [splitExpanded, setSplitExpanded] = useState(false);
  const splitOpenRef = useRef(splitOpen);
  useLayoutEffect(() => {
    splitOpenRef.current = splitOpen;
  }, [splitOpen]);

  useEffect(() => {
    if (!splitOpen) setSplitExpanded(false);
  }, [splitOpen]);

  const splitTabSeqRef = useRef(0);
  const editRequestSeqRef = useRef(0);
  const diffScopeRequestSeqRef = useRef(0);
  const nextSplitTabId = (prefix: string) => {
    splitTabSeqRef.current += 1;
    return `${prefix}-${splitTabSeqRef.current}`;
  };

  const [splitTabs, setSplitTabs] = useState<SplitTab[]>([]);
  const splitTabsRef = useRef(splitTabs);
  useLayoutEffect(() => {
    splitTabsRef.current = splitTabs;
  }, [splitTabs]);

  const [activeSplitTabId, setActiveSplitTabId] = useState("");
  const activeSplitTabIdRef = useRef(activeSplitTabId);
  useLayoutEffect(() => {
    activeSplitTabIdRef.current = activeSplitTabId;
  }, [activeSplitTabId]);

  const commitSplitState = (nextTabs: SplitTab[], nextActiveId: string) => {
    splitTabsRef.current = nextTabs;
    activeSplitTabIdRef.current = nextActiveId;
    setSplitTabs(nextTabs);
    setActiveSplitTabId(nextActiveId);
  };

  const ensureSplitOpen = () => {
    if (!splitOpenRef.current) {
      splitOpenRef.current = true;
      setSplitOpen(true);
      // Below ~1280px the chat column cannot hold split panes and the
      // 300px inspector at once, so the inspector steps aside.
      if (window.innerWidth < 1280) setRightPanelOpen(false);
    }
  };

  useEffect(() => {
    if (!splitOpen || splitTabs.length > 0) return;
    const id = nextSplitTabId("launcher");
    commitSplitState([{ id, kind: "launcher", title: "New tab" }], id);
  }, [splitOpen, splitTabs.length]);

  const selectSplitTab = (id: string) => {
    activeSplitTabIdRef.current = id;
    setActiveSplitTabId(id);
  };

  const openLauncherTab = () => {
    const id = nextSplitTabId("launcher");
    commitSplitState([...splitTabsRef.current, { id, kind: "launcher", title: "New tab" }], id);
    ensureSplitOpen();
  };

  const openFilePreviewTab = (rawPath: string, opts?: { edit?: boolean }) => {
    const path = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!path) return;
    setView("chat");
    const wantEdit = Boolean(opts?.edit) && getAppearanceSnapshot().interfaceMode !== "work";
    const currentTabs = splitTabsRef.current;
    const activeIndex = currentTabs.findIndex((tab) => tab.id === activeSplitTabIdRef.current);
    const activeTab = activeIndex >= 0 ? currentTabs[activeIndex] : null;
    const existing = currentTabs.find((tab) => tab.kind === "file" && tab.path === path);

    if (existing && existing.kind === "file") {
      let nextTabs = currentTabs;
      if (wantEdit || Boolean(existing.initialEditMode) !== wantEdit) {
        const nextNonce = wantEdit ? ++editRequestSeqRef.current : existing.editRequestNonce;
        nextTabs = nextTabs.map((tab) =>
          tab.id === existing.id && tab.kind === "file"
            ? {
                ...tab,
                initialEditMode: wantEdit,
                ...(nextNonce !== undefined ? { editRequestNonce: nextNonce } : {}),
              }
            : tab,
        );
      }
      if (activeTab?.kind === "launcher" && activeTab.id !== existing.id) {
        nextTabs = nextTabs.filter((tab) => tab.id !== activeTab.id);
      }
      if (nextTabs !== currentTabs) {
        commitSplitState(nextTabs, existing.id);
      } else {
        selectSplitTab(existing.id);
      }
      ensureSplitOpen();
      return;
    }

    const newTab: SplitTab = {
      id: nextSplitTabId("file"),
      kind: "file",
      title: basename(path) || path,
      path,
      initialEditMode: wantEdit,
      ...(wantEdit ? { editRequestNonce: ++editRequestSeqRef.current } : {}),
    };
    if (activeTab?.kind === "launcher") {
      const nextTabs = currentTabs.map((tab, index) => (index === activeIndex ? newTab : tab));
      commitSplitState(nextTabs, newTab.id);
    } else {
      commitSplitState([...currentTabs, newTab], newTab.id);
    }
    ensureSplitOpen();
  };

  const openGitDiffTab = (opts?: {
    cwd?: string;
    scope?: GitDiffScope;
    threadId?: string | null;
  }) => {
    if (getAppearanceSnapshot().interfaceMode === "work") return;
    setView("chat");
    const resolvedCwd =
      (typeof opts?.cwd === "string" ? opts.cwd.trim() : "") ||
      store.cwd ||
      activeWorkspaceRef.current ||
      "";
    const hasExplicitThreadId = Boolean(opts && Object.hasOwn(opts, "threadId"));
    const nextThreadId = hasExplicitThreadId ? (opts?.threadId ?? null) : undefined;
    const currentTabs = splitTabsRef.current;
    const activeIndex = currentTabs.findIndex((tab) => tab.id === activeSplitTabIdRef.current);
    const activeTab = activeIndex >= 0 ? currentTabs[activeIndex] : null;
    const existing = currentTabs.find(
      (tab) =>
        tab.kind === "gitDiff" &&
        ((resolvedCwd && sameWorkspace(tab.cwd, resolvedCwd)) || (!resolvedCwd && !tab.cwd)),
    );

    if (existing && existing.kind === "gitDiff") {
      let nextTabs = currentTabs;
      const scopeChanged = Boolean(opts?.scope);
      const threadChanged = existing.threadId !== nextThreadId;
      if (scopeChanged || threadChanged) {
        const nextScopeNonce = opts?.scope
          ? ++diffScopeRequestSeqRef.current
          : existing.scopeRequestNonce;
        nextTabs = nextTabs.map((tab) =>
          tab.id === existing.id && tab.kind === "gitDiff"
            ? {
                ...tab,
                threadId: nextThreadId,
                ...(opts?.scope ? { initialScope: opts.scope } : {}),
                ...(nextScopeNonce !== undefined ? { scopeRequestNonce: nextScopeNonce } : {}),
              }
            : tab,
        );
      }
      if (activeTab?.kind === "launcher" && activeTab.id !== existing.id) {
        nextTabs = nextTabs.filter((tab) => tab.id !== activeTab.id);
      }
      if (nextTabs !== currentTabs) {
        commitSplitState(nextTabs, existing.id);
      } else {
        selectSplitTab(existing.id);
      }
      ensureSplitOpen();
      return;
    }

    const newTab: SplitTab = {
      id: nextSplitTabId("gitdiff"),
      kind: "gitDiff",
      title: "Git diff",
      cwd: resolvedCwd,
      ...(hasExplicitThreadId ? { threadId: nextThreadId } : {}),
      ...(opts?.scope
        ? {
            initialScope: opts.scope,
            scopeRequestNonce: ++diffScopeRequestSeqRef.current,
          }
        : {}),
    };
    if (activeTab?.kind === "launcher") {
      const nextTabs = currentTabs.map((tab, index) => (index === activeIndex ? newTab : tab));
      commitSplitState(nextTabs, newTab.id);
    } else {
      commitSplitState([...currentTabs, newTab], newTab.id);
    }
    ensureSplitOpen();
  };

  const openBrowserPreviewTab = (opts?: {
    title?: string;
    initialUrl?: string;
    htmlPath?: string | null;
  }) => {
    const currentTabs = splitTabsRef.current;
    const activeIndex = currentTabs.findIndex((tab) => tab.id === activeSplitTabIdRef.current);
    const activeTab = activeIndex >= 0 ? currentTabs[activeIndex] : null;
    const title =
      opts?.title?.trim() || (opts?.htmlPath ? basename(opts.htmlPath) : "Browser");
    const newTab: SplitTab = {
      id: nextSplitTabId("browser"),
      kind: "browser",
      title,
      initialUrl: opts?.initialUrl,
      htmlPath: opts?.htmlPath ?? null,
    };
    if (activeTab?.kind === "launcher") {
      const nextTabs = currentTabs.map((tab, index) => (index === activeIndex ? newTab : tab));
      commitSplitState(nextTabs, newTab.id);
    } else {
      commitSplitState([...currentTabs, newTab], newTab.id);
    }
    ensureSplitOpen();
  };

  const openTerminalTab = (customCwd?: string) => {
    if (getAppearanceSnapshot().interfaceMode === "work") return;
    const resolvedCwd = typeof customCwd === "string" ? customCwd.trim() : "";
    const currentTabs = splitTabsRef.current;
    const activeIndex = currentTabs.findIndex((tab) => tab.id === activeSplitTabIdRef.current);
    const activeTab = activeIndex >= 0 ? currentTabs[activeIndex] : null;
    const newTab: SplitTab = {
      id: nextSplitTabId("terminal"),
      kind: "terminal",
      title: "Terminal",
      cwd: resolvedCwd || store.cwd || activeWorkspaceRef.current || "",
    };
    if (activeTab?.kind === "launcher") {
      const nextTabs = currentTabs.map((tab, index) => (index === activeIndex ? newTab : tab));
      commitSplitState(nextTabs, newTab.id);
    } else {
      commitSplitState([...currentTabs, newTab], newTab.id);
    }
    ensureSplitOpen();
  };

  const openSideChatTab = (opts?: {
    threadId?: string | null;
    title?: string;
    cwd?: string;
  }) => {
    setView("chat");
    const targetThreadId = typeof opts?.threadId === "string" ? opts.threadId.trim() : "";
    const currentTabs = splitTabsRef.current;
    const activeIndex = currentTabs.findIndex((tab) => tab.id === activeSplitTabIdRef.current);
    const activeTab = activeIndex >= 0 ? currentTabs[activeIndex] : null;

    if (targetThreadId) {
      if (targetThreadId === store.threadId) {
        focusComposerOrChat();
        return;
      }
      const existingSessionId = sideChatRegistry.findSessionByThreadId(targetThreadId);
      const existingTab =
        (existingSessionId
          ? currentTabs.find((tab) => tab.kind === "sideChat" && tab.id === existingSessionId)
          : undefined) ??
        currentTabs.find(
          (tab) =>
            tab.kind === "sideChat" &&
            tab.initialThreadId === targetThreadId &&
            !sideChatRegistry.getSession(tab.id)?.threadId,
        );
      if (existingTab) {
        if (activeTab?.kind === "launcher" && activeTab.id !== existingTab.id) {
          const nextTabs = currentTabs.filter((tab) => tab.id !== activeTab.id);
          commitSplitState(nextTabs, existingTab.id);
        } else {
          selectSplitTab(existingTab.id);
        }
        ensureSplitOpen();
        return;
      }
      if (existingSessionId) {
        sideChatRegistry.destroySession(existingSessionId);
      }
    }

    const newTab: SplitTab = {
      id: nextSplitTabId("sidechat"),
      kind: "sideChat",
      title: opts?.title?.trim() || "Side chat",
      cwd: opts?.cwd?.trim() || store.cwd || activeWorkspaceRef.current || "",
      initialThreadId: targetThreadId || null,
    };
    if (activeTab?.kind === "launcher") {
      const nextTabs = currentTabs.map((tab, index) => (index === activeIndex ? newTab : tab));
      commitSplitState(nextTabs, newTab.id);
    } else {
      commitSplitState([...currentTabs, newTab], newTab.id);
    }
    ensureSplitOpen();
  };

  const updateSplitTabTitle = (id: string, nextTitle: string) => {
    const trimmed = typeof nextTitle === "string" ? nextTitle.trim() : "";
    if (!trimmed) return;
    const currentTabs = splitTabsRef.current;
    const index = currentTabs.findIndex((tab) => tab.id === id);
    if (index < 0 || currentTabs[index].title === trimmed) return;
    const nextTabs = currentTabs.map((tab, i) =>
      i === index ? { ...tab, title: trimmed } : tab,
    );
    splitTabsRef.current = nextTabs;
    setSplitTabs(nextTabs);
  };

  const closeSplitTab = (id: string) => {
    const currentTabs = splitTabsRef.current;
    const closedIndex = currentTabs.findIndex((tab) => tab.id === id);
    if (closedIndex < 0) return;

    if (
      dirtyTabFilesRef.current[id] &&
      !window.confirm("Discard unsaved changes in this file?")
    ) {
      return;
    }

    const closedTab = currentTabs[closedIndex];
    if (closedTab.kind === "sideChat") {
      sideChatRegistry.destroySession(closedTab.id);
    }
    setTabDirty(id, false);
    const remaining = currentTabs.filter((tab) => tab.id !== id);
    if (remaining.length > 0) {
      let nextActiveId = activeSplitTabIdRef.current;
      if (nextActiveId === id || !remaining.some((tab) => tab.id === nextActiveId)) {
        const neighbor =
          remaining[Math.min(closedIndex, remaining.length - 1)] ?? remaining[0];
        nextActiveId = neighbor.id;
      }
      commitSplitState(remaining, nextActiveId);
      return;
    }

    if (closedTab.kind !== "launcher") {
      const launcherId = nextSplitTabId("launcher");
      commitSplitState([{ id: launcherId, kind: "launcher", title: "New tab" }], launcherId);
      return;
    }

    const shouldRestoreFocus = isFocusInsideBrowser();
    commitSplitState([], "");
    splitOpenRef.current = false;
    setSplitOpen(false);
    if (shouldRestoreFocus) restoreFocusAfterSplitClose();
  };

  const closeSideChatTabsForThread = (targetThreadId: string) => {
    const normalizedId = typeof targetThreadId === "string" ? targetThreadId.trim() : "";
    if (!normalizedId) return;

    const dupSessionId = sideChatRegistry.findSessionByThreadId(normalizedId);
    const currentTabs = splitTabsRef.current;
    const matchingTabIds = new Set<string>();
    if (dupSessionId) {
      matchingTabIds.add(dupSessionId);
    }
    for (const tab of currentTabs) {
      if (
        tab.kind === "sideChat" &&
        tab.initialThreadId === normalizedId &&
        !sideChatRegistry.getSession(tab.id)?.threadId
      ) {
        matchingTabIds.add(tab.id);
      }
    }
    if (matchingTabIds.size === 0) return;

    for (const dupId of matchingTabIds) {
      sideChatRegistry.detachSessionThread(dupId);
      sideChatRegistry.destroySession(dupId);
    }

    const remaining = currentTabs.filter((tab) => !matchingTabIds.has(tab.id));
    if (remaining.length === currentTabs.length) return;
    if (remaining.length > 0) {
      let nextActiveId = activeSplitTabIdRef.current;
      if (!remaining.some((tab) => tab.id === nextActiveId)) {
        const activeIndex = currentTabs.findIndex((tab) => tab.id === nextActiveId);
        const fallbackIndex = activeIndex >= 0 ? activeIndex : 0;
        const neighbor =
          remaining[Math.min(fallbackIndex, remaining.length - 1)] ?? remaining[0];
        nextActiveId = neighbor.id;
      }
      commitSplitState(remaining, nextActiveId);
      return;
    }

    const shouldRestoreFocus = isFocusInsideBrowser();
    commitSplitState([], "");
    splitOpenRef.current = false;
    setSplitOpen(false);
    if (shouldRestoreFocus) restoreFocusAfterSplitClose();
  };

  const promoteSideChatTab = (_tabId: string, threadId: string) => {
    const resolvedThreadId = typeof threadId === "string" ? threadId.trim() : "";
    if (!resolvedThreadId) return;

    setView("chat");
    setSplitExpanded(false);
    if (resolvedThreadId === store.threadId) {
      void selectThread(resolvedThreadId, { preserveSplitIfRemaining: true });
      focusComposerOrChat();
      return;
    }

    void selectThread(resolvedThreadId, { preserveSplitIfRemaining: true });
  };

  const handleFileBrowserPathRenamed = (oldPath: string, newPath: string) => {
    const cleanOld = typeof oldPath === "string" ? oldPath.trim() : "";
    const cleanNew = typeof newPath === "string" ? newPath.trim() : "";
    if (!cleanOld || !cleanNew) return;
    const currentTabs = splitTabsRef.current;
    if (currentTabs.length === 0) return;

    let changed = false;
    const rebasedTabIds: string[] = [];
    const nextTabs = currentTabs.map((tab) => {
      if (tab.kind === "file") {
        const rebased = rebaseFilePath(tab.path, cleanOld, cleanNew);
        if (!rebased || rebased === tab.path) return tab;
        changed = true;
        rebasedTabIds.push(tab.id);
        return {
          ...tab,
          path: rebased,
          title: basename(rebased) || rebased,
        };
      }
      if (tab.kind === "gitDiff" || tab.kind === "terminal" || tab.kind === "sideChat") {
        const rebasedCwd = tab.cwd ? rebaseFilePath(tab.cwd, cleanOld, cleanNew) : null;
        if (!rebasedCwd || rebasedCwd === tab.cwd) return tab;
        changed = true;
        return { ...tab, cwd: rebasedCwd };
      }
      if (tab.kind === "browser" && tab.htmlPath) {
        const rebasedHtml = rebaseFilePath(tab.htmlPath, cleanOld, cleanNew);
        if (!rebasedHtml || rebasedHtml === tab.htmlPath) return tab;
        changed = true;
        return {
          ...tab,
          htmlPath: rebasedHtml,
          title: basename(rebasedHtml) || tab.title,
        };
      }
      return tab;
    });

    if (rebasedTabIds.length > 0) {
      setDirtyTabFiles((prev) => {
        let nextDirty: Record<string, boolean> | null = null;
        for (const tabId of rebasedTabIds) {
          if (tabId in prev) {
            if (!nextDirty) nextDirty = { ...prev };
            nextDirty[tabId] = prev[tabId];
          }
        }
        if (nextDirty) {
          dirtyTabFilesRef.current = nextDirty;
          return nextDirty;
        }
        return prev;
      });
    }

    if (changed) {
      commitSplitState(nextTabs, activeSplitTabIdRef.current);
    }
  };

  const pruneSplitTabsInPath = (removedPath: string) => {
    const currentTabs = splitTabsRef.current;
    if (currentTabs.length === 0) return;

    const removedIds: string[] = [];
    const remaining = currentTabs.filter((tab) => {
      let keep = true;
      if (tab.kind === "terminal" || tab.kind === "gitDiff") {
        keep = !isSameOrSubpath(tab.cwd, removedPath);
      } else if (tab.kind === "file") {
        keep = !isSameOrSubpath(tab.path, removedPath);
      } else if (tab.kind === "browser" && tab.htmlPath) {
        keep = !isSameOrSubpath(tab.htmlPath, removedPath);
      }
      if (!keep) removedIds.push(tab.id);
      return keep;
    });

    if (remaining.length === currentTabs.length) return;

    if (removedIds.length > 0) {
      setDirtyTabFiles((prev) => {
        let dirtyChanged = false;
        const next = { ...prev };
        for (const tabId of removedIds) {
          if (tabId in next) {
            delete next[tabId];
            dirtyChanged = true;
          }
        }
        if (dirtyChanged) {
          dirtyTabFilesRef.current = next;
          return next;
        }
        return prev;
      });
    }

    if (remaining.length > 0) {
      let nextActiveId = activeSplitTabIdRef.current;
      if (!remaining.some((tab) => tab.id === nextActiveId)) {
        const activeIndex = currentTabs.findIndex((tab) => tab.id === nextActiveId);
        const fallbackIndex = activeIndex >= 0 ? activeIndex : 0;
        const neighbor =
          remaining[Math.min(fallbackIndex, remaining.length - 1)] ?? remaining[0];
        nextActiveId = neighbor.id;
      }
      commitSplitState(remaining, nextActiveId);
      return;
    }

    const shouldRestoreFocus = isFocusInsideBrowser();
    commitSplitState([], "");
    splitOpenRef.current = false;
    setSplitOpen(false);
    if (shouldRestoreFocus) restoreFocusAfterSplitClose();
  };

  const toggleRightPanel = () => {
    if (effectiveViewRef.current !== "chat") {
      setView("chat");
      setRightPanelOpen(true);
      return;
    }
    setRightPanelOpen((open) => !open);
  };

  const toggleSplit = () => {
    if (effectiveViewRef.current !== "chat") {
      setView("chat");
      ensureSplitOpen();
      return;
    }
    const next = !splitOpenRef.current;
    const shouldRestoreFocus = !next && isFocusInsideBrowser();
    splitOpenRef.current = next;
    setSplitOpen(next);
    if (!next) {
      setSplitExpanded(false);
      if (shouldRestoreFocus) restoreFocusAfterSplitClose();
    }
    // Below ~1280px the chat column cannot hold split panes and the
    // 300px inspector at once, so the inspector steps aside.
    if (next && window.innerWidth < 1280) setRightPanelOpen(false);
  };

  // Visited-thread navigation history for WindowBar Back/Forward controls.
  const historyRef = useRef<{ stack: string[]; index: number }>({ stack: [], index: -1 });
  const historyNavSeqRef = useRef(0);
  const pendingHistoryTargetRef = useRef<string | null>(null);
  const pendingHistoryOriginIndexRef = useRef(-1);
  const [historyNav, setHistoryNav] = useState({ stack: [] as string[], index: -1 });

  const setHistoryState = (stack: string[], index: number) => {
    historyRef.current = { stack, index };
    if (mountedRef.current) {
      setHistoryNav({ stack, index });
    }
  };

  const reconcileHistoryToAttached = (preferredIndex = -1) => {
    const current = historyRef.current;
    const attachedId = store.threadId;
    if (!attachedId || current.stack.length === 0) return;
    const preferred = preferredIndex >= 0 ? preferredIndex : current.index;
    const matchIndex = findClosestHistoryIndex(current.stack, attachedId, preferred);
    if (matchIndex !== -1 && matchIndex !== current.index) {
      setHistoryState(current.stack, matchIndex);
    }
  };

  const supersedeHistoryNavigation = () => {
    if (pendingHistoryTargetRef.current === null) return;
    const originIndex = pendingHistoryOriginIndexRef.current;
    historyNavSeqRef.current += 1;
    pendingHistoryTargetRef.current = null;
    pendingHistoryOriginIndexRef.current = -1;
    reconcileHistoryToAttached(originIndex);
  };

  const cancelPendingTarget = (id: string) => {
    if (pendingHistoryTargetRef.current === id) {
      const originIndex = pendingHistoryOriginIndexRef.current;
      historyNavSeqRef.current += 1;
      pendingHistoryTargetRef.current = null;
      pendingHistoryOriginIndexRef.current = -1;
      reconcileHistoryToAttached(originIndex);
    }
    if (pendingThreadIdRef.current === id) {
      switchSeqRef.current += 1;
      pendingThreadIdRef.current = null;
      setSwitching(false);
      if (!store.threadId && !isStartChatInFlight() && store.isConnected) {
        if (activeWorkspaceRef.current) {
          void startChatIn(activeWorkspaceRef.current);
        } else {
          void startChatIn(engineDefaultCwdRef.current || store.cwd, { remember: false });
        }
      }
    }
  };

  const recordHistoryThread = (threadId: string | null | undefined) => {
    if (typeof threadId !== "string" || !threadId.trim()) return;
    const { stack, index } = historyRef.current;
    if (index >= 0 && stack[index] === threadId) return;
    const head = index >= 0 ? stack.slice(0, index + 1) : [];
    const combined = [...head, threadId];
    const next = combined.length > 100 ? combined.slice(-100) : combined;
    setHistoryState(next, next.length - 1);
  };

  const pruneHistoryThread = (threadId: string) => {
    if (!threadId) return;
    const originBeforePrune = pendingHistoryOriginIndexRef.current;
    let invalidatedNav = false;
    if (pendingHistoryTargetRef.current === threadId) {
      historyNavSeqRef.current += 1;
      pendingHistoryTargetRef.current = null;
      pendingHistoryOriginIndexRef.current = -1;
      invalidatedNav = true;
    }
    if (pendingThreadIdRef.current === threadId) {
      switchSeqRef.current += 1;
      pendingThreadIdRef.current = null;
      setSwitching(false);
    }

    const { stack, index } = historyRef.current;
    if (stack.length === 0) return;

    const next: string[] = [];
    let droppedBeforeOrAtIndex = 0;
    let droppedBeforeOrAtOrigin = 0;
    let changed = false;

    for (let i = 0; i < stack.length; i += 1) {
      const entry = stack[i];
      if (entry === threadId || (next.length > 0 && next[next.length - 1] === entry)) {
        if (i <= index) droppedBeforeOrAtIndex += 1;
        if (originBeforePrune >= 0 && i <= originBeforePrune) droppedBeforeOrAtOrigin += 1;
        changed = true;
        continue;
      }
      next.push(entry);
    }

    if (next.length === 0) {
      pendingHistoryOriginIndexRef.current = -1;
      setHistoryState([], -1);
      return;
    }

    const adjustedOrigin =
      originBeforePrune >= 0
        ? Math.min(next.length - 1, Math.max(0, originBeforePrune - droppedBeforeOrAtOrigin))
        : -1;
    if (!invalidatedNav && originBeforePrune >= 0) {
      pendingHistoryOriginIndexRef.current = adjustedOrigin;
    }

    let nextIndex = -1;
    if (index >= 0) {
      nextIndex = Math.min(next.length - 1, Math.max(-1, index - droppedBeforeOrAtIndex));
    }

    const pendingTarget = pendingHistoryTargetRef.current;
    const preferredId =
      pendingTarget && pendingTarget !== threadId ? pendingTarget : store.threadId;
    if (preferredId && preferredId !== threadId) {
      const currentAtNext = nextIndex >= 0 ? next[nextIndex] : null;
      if (currentAtNext !== preferredId) {
        const searchFrom =
          pendingTarget && pendingTarget !== threadId
            ? nextIndex
            : adjustedOrigin >= 0
              ? adjustedOrigin
              : nextIndex;
        const matchIndex = findClosestHistoryIndex(next, preferredId, searchFrom);
        if (matchIndex !== -1) {
          nextIndex = matchIndex;
        }
      }
    }

    if (!changed && nextIndex === index) return;
    setHistoryState(next, nextIndex);
  };

  const clearHistory = () => {
    historyNavSeqRef.current += 1;
    pendingHistoryTargetRef.current = null;
    pendingHistoryOriginIndexRef.current = -1;
    setHistoryState([], -1);
  };

  // Projects shown in the sidebar. The active project is where the next chat
  // starts; every project's chats are listed under it, so this is a choice of
  // destination, not a filter. The engine has no project entity, so a project
  // is the repository root above the `cwd` its threads were started with.
  const [activeWorkspace, setActiveWorkspace] = useState<string | null>(loadActiveWorkspace);
  const activeWorkspaceRef = useRef(activeWorkspace);
  useLayoutEffect(() => {
    activeWorkspaceRef.current = activeWorkspace;
  }, [activeWorkspace]);
  const [pickedWorkspaces, setPickedWorkspaces] = useState<string[]>(loadWorkspaces);
  const pickedWorkspacesRef = useRef(pickedWorkspaces);
  useLayoutEffect(() => {
    pickedWorkspacesRef.current = pickedWorkspaces;
  }, [pickedWorkspaces]);
  const [hiddenWorkspaces, setHiddenWorkspaces] = useState<string[]>(loadHiddenWorkspaces);
  const hiddenWorkspacesRef = useRef(hiddenWorkspaces);
  useLayoutEffect(() => {
    hiddenWorkspacesRef.current = hiddenWorkspaces;
  }, [hiddenWorkspaces]);
  const suppressAutoThreadRecoveryRef = useRef(false);

  const unhideWorkspacePaths = (paths: ReadonlyArray<string | null | undefined>) => {
    const toUnhide = new Set(
      paths.map((p) => (typeof p === "string" ? workspaceKey(p) : "")).filter(Boolean),
    );
    if (toUnhide.size === 0) return;
    if (!hiddenWorkspacesRef.current.some((key) => toUnhide.has(key))) return;
    const next = hiddenWorkspacesRef.current.filter((key) => !toUnhide.has(key));
    hiddenWorkspacesRef.current = next;
    saveHiddenWorkspaces(next);
    setHiddenWorkspaces(next);
  };

  // Project root per workspace key, resolved by Rust (`workspace_projects`).
  const [projectRoots, setProjectRoots] = useState<Record<string, string>>({});
  // Projects the user created by hand, which win over the derived git root.
  const [userProjects, setUserProjects] = useState<UserProject[]>(loadProjects);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const createProjectOpenRef = useRef(createProjectOpen);
  useLayoutEffect(() => {
    createProjectOpenRef.current = createProjectOpen;
  }, [createProjectOpen]);

  const [reviewMounted, setReviewMounted] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const reviewOpenRef = useRef(reviewOpen);
  useLayoutEffect(() => {
    reviewOpenRef.current = reviewOpen;
  }, [reviewOpen]);

  const [hooksMounted, setHooksMounted] = useState(false);
  const [hooksOpen, setHooksOpen] = useState(false);
  const hooksOpenRef = useRef(hooksOpen);
  useLayoutEffect(() => {
    hooksOpenRef.current = hooksOpen;
  }, [hooksOpen]);

  const [memoriesMounted, setMemoriesMounted] = useState(false);
  const [memoriesOpen, setMemoriesOpen] = useState(false);
  const memoriesOpenRef = useRef(memoriesOpen);
  useLayoutEffect(() => {
    memoriesOpenRef.current = memoriesOpen;
  }, [memoriesOpen]);

  const [shareMounted, setShareMounted] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const shareOpenRef = useRef(shareOpen);
  useLayoutEffect(() => {
    shareOpenRef.current = shareOpen;
  }, [shareOpen]);
  const [shareTargetThreadId, setShareTargetThreadId] = useState<string | null>(null);

  const [remoteControlMounted, setRemoteControlMounted] = useState(false);
  const [remoteControlOpen, setRemoteControlOpen] = useState(false);
  const remoteControlOpenRef = useRef(remoteControlOpen);
  useLayoutEffect(() => {
    remoteControlOpenRef.current = remoteControlOpen;
  }, [remoteControlOpen]);

  const [mcpInspectorMounted, setMcpInspectorMounted] = useState(false);
  const [mcpInspectorOpen, setMcpInspectorOpen] = useState(false);
  const mcpInspectorOpenRef = useRef(mcpInspectorOpen);
  useLayoutEffect(() => {
    mcpInspectorOpenRef.current = mcpInspectorOpen;
  }, [mcpInspectorOpen]);
  const [mcpInspectorServer, setMcpInspectorServer] = useState<string | null>(null);
  const [mcpServers, setMcpServers] = useState<McpServerStatus[]>([]);
  const mcpLoadSeqRef = useRef(0);

  const [workModeUndoSnapshot, setWorkModeUndoSnapshot] = useState<{
    tabs: SplitTab[];
    activeTabId: string;
    splitOpen: boolean;
  } | null>(null);
  const [skipToComposerFocused, setSkipToComposerFocused] = useState(false);
  const [isOffline, setIsOffline] = useState(() =>
    typeof navigator !== "undefined" ? !navigator.onLine : false,
  );
  useEffect(() => {
    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  const [threadsNextCursor, setThreadsNextCursor] = useState<string | null>(
    () => threadsNextCursorValue,
  );
  const [loadingMoreThreads, setLoadingMoreThreads] = useState(false);
  const loadingMoreThreadsRef = useRef(false);
  const loadMoreSeqRef = useRef(0);
  useEffect(() => {
    onThreadsCursorChange = setThreadsNextCursor;
    setThreadsNextCursor(threadsNextCursorValue);
    return () => {
      if (onThreadsCursorChange === setThreadsNextCursor) {
        onThreadsCursorChange = null;
      }
    };
  }, []);

  const loadMoreThreads = async () => {
    const cursor = threadsNextCursor;
    if (!cursor || loadingMoreThreadsRef.current || !store.isConnected) return;
    const gen = bootGeneration;
    const listGenAtStart = threadsListGen;
    const loadSeq = ++loadMoreSeqRef.current;
    loadingMoreThreadsRef.current = true;
    setLoadingMoreThreads(true);
    try {
      const page = await listThreads({
        modelProviders: [],
        sourceKinds: ["cli", "vscode", "appServer"],
        limit: 100,
        cursor,
      });
      if (gen !== bootGeneration || listGenAtStart !== threadsListGen) return;
      const existingIds = new Set(store.threads.map((t) => t.id));
      const deduped = (page?.data ?? []).filter((t) => !existingIds.has(t.id));
      if (deduped.length > 0) {
        store.setThreads([...store.threads, ...deduped]);
      }
      setThreadsNextCursorValue(page?.nextCursor ?? null);
    } catch (err) {
      if (gen !== bootGeneration || listGenAtStart !== threadsListGen) return;
      console.warn("thread/list loadMore failed:", err);
    } finally {
      if (loadMoreSeqRef.current === loadSeq) {
        loadingMoreThreadsRef.current = false;
        if (mountedRef.current) {
          setLoadingMoreThreads(false);
        }
      }
    }
  };

  useEffect(() => {
    if (!isWorkMode) {
      setWorkModeUndoSnapshot(null);
      return;
    }
    if (view === "worktrees") {
      setView("chat");
    }
    if (reviewOpenRef.current || reviewOpen) {
      reviewOpenRef.current = false;
      setReviewOpen(false);
    }
    if (hooksOpenRef.current || hooksOpen) {
      hooksOpenRef.current = false;
      setHooksOpen(false);
    }
    if (remoteControlOpenRef.current || remoteControlOpen) {
      remoteControlOpenRef.current = false;
      setRemoteControlOpen(false);
    }
    if (mcpInspectorOpenRef.current || mcpInspectorOpen) {
      mcpInspectorOpenRef.current = false;
      setMcpInspectorOpen(false);
    }
    const currentTabs = splitTabsRef.current;
    if (currentTabs.length > 0) {
      const remaining = currentTabs.filter(
        (tab) => tab.kind !== "gitDiff" && tab.kind !== "terminal",
      );
      if (remaining.length !== currentTabs.length) {
        setWorkModeUndoSnapshot({
          tabs: [...currentTabs],
          activeTabId: activeSplitTabIdRef.current,
          splitOpen: splitOpenRef.current,
        });
        if (remaining.length > 0) {
          let nextActiveId = activeSplitTabIdRef.current;
          if (!remaining.some((tab) => tab.id === nextActiveId)) {
            const activeIndex = currentTabs.findIndex((tab) => tab.id === nextActiveId);
            const fallbackIndex = activeIndex >= 0 ? activeIndex : 0;
            const neighbor =
              remaining[Math.min(fallbackIndex, remaining.length - 1)] ?? remaining[0];
            nextActiveId = neighbor.id;
          }
          commitSplitState(remaining, nextActiveId);
        } else {
          const shouldRestoreFocus = isFocusInsideBrowser();
          commitSplitState([], "");
          splitOpenRef.current = false;
          setSplitOpen(false);
          if (shouldRestoreFocus) restoreFocusAfterSplitClose();
        }
      }
    }
  }, [isWorkMode, view, reviewOpen, hooksOpen, remoteControlOpen, mcpInspectorOpen, splitTabs]);

  const [autoUpdateMounted, setAutoUpdateMounted] = useState(false);
  const [autoUpdateOpen, setAutoUpdateOpen] = useState(false);
  const autoUpdateOpenRef = useRef(autoUpdateOpen);
  useLayoutEffect(() => {
    autoUpdateOpenRef.current = autoUpdateOpen;
  }, [autoUpdateOpen]);

  const [updaterInfo, setUpdaterInfo] = useState<UpdaterLocalInfo | null>(null);
  const [updateStatus, setUpdateStatus] = useState<UpdaterStatus>("idle");
  const updateStatusRef = useRef(updateStatus);
  updateStatusRef.current = updateStatus;
  const [updateCheckResult, setUpdateCheckResult] = useState<UpdateCheckResult | null>(null);
  const [downloadedUpdate, setDownloadedUpdate] = useState<DownloadedUpdateInfo | null>(null);
  const [installResult, setInstallResult] = useState<InstallUpdateResult | null>(null);
  const installResultRef = useRef(installResult);
  installResultRef.current = installResult;
  const [updaterError, setUpdaterError] = useState<string | null>(null);
  const [autoCheckUpdates, setAutoCheckUpdates] = useState<boolean>(() => readUpdaterPrefs().autoCheck);
  const updaterReqSeqRef = useRef(0);
  const autoUpdateRunningRef = useRef(false);

  const runUpdaterCheck = async (options?: { silent?: boolean }) => {
    if (
      autoUpdateRunningRef.current ||
      updateStatusRef.current === "downloading" ||
      updateStatusRef.current === "installing"
    ) {
      return;
    }
    const seq = ++updaterReqSeqRef.current;
    const prevResult = updateCheckResult;
    const prevStatus = updateStatusRef.current;
    setUpdaterError(null);
    if (!options?.silent || prevStatus === "idle") {
      setUpdateStatus("checking");
    }
    try {
      const result = await desktopUpdaterCheck();
      if (!mountedRef.current || seq !== updaterReqSeqRef.current) return;
      setUpdateCheckResult(result);
      if (result.updateAvailable) {
        const preservedDownload =
          downloadedUpdate &&
          result.platformAssets.some(
            (a) =>
              a.name === downloadedUpdate.fileName &&
              a.sha256.toLowerCase() === downloadedUpdate.sha256.toLowerCase(),
          )
            ? downloadedUpdate
            : null;
        setDownloadedUpdate(preservedDownload);
        setInstallResult((prev) =>
          prevResult?.tag === result.tag && preservedDownload ? prev : null,
        );
        setUpdateStatus(preservedDownload ? "downloaded" : "available");
      } else {
        setDownloadedUpdate(null);
        setInstallResult(null);
        setUpdateStatus("up_to_date");
      }
    } catch (err) {
      if (!mountedRef.current || seq !== updaterReqSeqRef.current) return;
      if (options?.silent) {
        if (prevStatus === "downloaded" && prevResult?.updateAvailable) {
          setUpdateStatus("downloaded");
        } else if (prevResult?.updateAvailable) {
          setUpdateStatus("available");
        } else {
          setUpdateStatus("idle");
        }
        return;
      }
      setUpdaterError(formatUpdaterError(err));
      setUpdateStatus("error");
    }
  };

  const handleToggleAutoCheckUpdates = (enabled: boolean) => {
    setAutoCheckUpdates(enabled);
    writeUpdaterPrefs({ autoCheck: enabled });
  };

  // Fully automatic update: (re)check when needed -> download the installer that
  // matches this machine (`recommendedAsset`, chosen by OS/arch in the backend) ->
  // SHA-256 verify -> install. The dialog only renders progress for these steps.
  const runAutoUpdateFlow = async () => {
    if (autoUpdateRunningRef.current) return;
    autoUpdateRunningRef.current = true;
    ++updaterReqSeqRef.current;
    setUpdaterError(null);
    setInstallResult(null);
    try {
      let result = updateCheckResult;
      if (!result?.updateAvailable) {
        setUpdateStatus("checking");
        result = await desktopUpdaterCheck();
        if (!mountedRef.current) return;
        setUpdateCheckResult(result);
        if (!result.updateAvailable) {
          setDownloadedUpdate(null);
          setUpdateStatus("up_to_date");
          return;
        }
      }
      const asset = result.recommendedAsset ?? result.platformAssets[0] ?? null;
      if (!asset) {
        setUpdaterError("No installer for this platform was listed in this release.");
        setUpdateStatus("error");
        return;
      }
      let downloaded =
        downloadedUpdate &&
        downloadedUpdate.fileName === asset.name &&
        downloadedUpdate.sha256.toLowerCase() === asset.sha256.toLowerCase()
          ? downloadedUpdate
          : null;
      if (!downloaded) {
        setDownloadedUpdate(null);
        setUpdateStatus("downloading");
        downloaded = await desktopUpdaterDownload({
          assetName: asset.name,
          downloadUrl: asset.downloadUrl,
          expectedSha256: asset.sha256,
          tag: result.tag,
        });
        if (!mountedRef.current) return;
        setDownloadedUpdate(downloaded);
      }
      setUpdateStatus("installing");
      const installed = await desktopUpdaterInstall({
        filePath: downloaded.filePath,
        expectedSha256: downloaded.sha256,
      });
      if (!mountedRef.current) return;
      setInstallResult(installed);
      setUpdateStatus("downloaded");
    } catch (err) {
      if (!mountedRef.current) return;
      setUpdaterError(formatUpdaterError(err));
      setUpdateStatus("error");
    } finally {
      autoUpdateRunningRef.current = false;
    }
  };

  const runUpdaterCheckRef = useRef(runUpdaterCheck);
  runUpdaterCheckRef.current = runUpdaterCheck;

  useEffect(() => {
    let cancelled = false;
    void desktopUpdaterInfo()
      .then((info) => {
        if (!cancelled && mountedRef.current) {
          setUpdaterInfo(info);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!autoCheckUpdates) return undefined;
    const startupTimer = window.setTimeout(() => {
      if (mountedRef.current) {
        void runUpdaterCheckRef.current({ silent: true });
      }
    }, 600);
    const intervalId = window.setInterval(
      () => {
        if (mountedRef.current) {
          void runUpdaterCheckRef.current({ silent: true });
        }
      },
      4 * 60 * 60 * 1000,
    );
    return () => {
      window.clearTimeout(startupTimer);
      window.clearInterval(intervalId);
    };
  }, [autoCheckUpdates]);

  const runBoot = () => {
    bootStarted = true;
    const generation = ++bootGeneration;
    threadsSeq += 1;
    threadsListGen += 1;
    modelsSeq += 1;
    contextWindowSyncSeq += 1;
    engineLimitsSyncSeq += 1;
    modelSelectSeq += 1;
    activeContextSyncPromise = null;
    activeEngineLimitsSyncPromise = null;
    threadsRefreshInFlight = false;
    const switchSeqAtStart = switchSeqRef.current;
    const workspaceSeqAtStart = workspaceSeqRef.current;
    // Boot creates the first thread, so it has to honour the remembered
    // project; `boot` reports back the one it actually used.
    void boot(
      loadActiveWorkspace(),
      generation,
      (threadId) => {
        if (generation !== bootGeneration) return;
        if (!mountedRef.current) return;
        if (switchSeqAtStart === switchSeqRef.current) {
          recordHistoryThread(threadId);
        }
      },
      () => generation === bootGeneration && workspaceSeqAtStart === workspaceSeqRef.current,
      (connectedCwd) => {
        if (generation === bootGeneration) {
          engineDefaultCwdRef.current = connectedCwd;
        }
      },
      () => ({
        changed: workspaceSeqAtStart !== workspaceSeqRef.current,
        workspace: activeWorkspaceRef.current,
      }),
      (syncedTasks) => {
        if (generation !== bootGeneration) return;
        if (
          !automationsMutatedRef.current &&
          automationsRef.current.length === 0 &&
          syncedTasks.length > 0
        ) {
          automationsRef.current = syncedTasks;
          saveScheduledTasks(syncedTasks);
          if (mountedRef.current) setAutomations(syncedTasks);
        }
      },
    )
      .then((used) => {
        if (generation !== bootGeneration) return;
        if (!mountedRef.current) return;
        setBootError(null);
        if (
          generation === bootGeneration &&
          switchSeqAtStart === switchSeqRef.current &&
          workspaceSeqAtStart === workspaceSeqRef.current
        ) {
          activeWorkspaceRef.current = used;
          setActiveWorkspace(used);
        } else if (
          switchSeqAtStart === switchSeqRef.current &&
          store.items.length === 0 &&
          !store.isThreadRunning(store.threadId) &&
          !isStartChatInFlight()
        ) {
          const desired = activeWorkspaceRef.current;
          if (desired && !sameWorkspace(store.cwd, desired)) {
            void startChatIn(desired);
          } else if (
            !desired &&
            engineDefaultCwdRef.current &&
            !sameWorkspace(store.cwd, engineDefaultCwdRef.current)
          ) {
            void startChatIn(engineDefaultCwdRef.current, { remember: false });
          }
        }
      })
      .catch((err: unknown) => {
        if (generation !== bootGeneration) return;
        const message = errorMessage(err);
        if (mountedRef.current) setBootError(message);
        store.markDead(message);
      });
  };

  useEffect(() => {
    mountedRef.current = true;
    if (!bootStarted) runBoot();
    return () => {
      mountedRef.current = false;
    };
    // `runBoot` only touches setters and module-level helpers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let cancelled = false;
    let off: (() => void) | null = null;
    void listenPythonRuntimeStatus((status) => {
      if (!cancelled) store.setEnginePythonRuntime(status);
    }).then((unlisten) => {
      if (cancelled) {
        unlisten();
        return;
      }
      off = unlisten;
      if (store.engine?.pythonRuntime?.state === "installing") {
        void desktopPythonRuntimeStatus()
          .then((status) => {
            if (!cancelled && status && typeof status === "object") {
              store.setEnginePythonRuntime(status);
            }
          })
          .catch(() => undefined);
      }
    });
    return () => {
      cancelled = true;
      off?.();
    };
  }, []);

  useEffect(() => {
    const onThreadReverted = (event: Event) => {
      const detail = (event as CustomEvent<{ threadId?: unknown } | null>).detail;
      const revertedThreadId =
        typeof detail?.threadId === "string" ? detail.threadId.trim() : "";
      if (!revertedThreadId || revertedThreadId !== store.threadId) return;
      if (!store.isConnected) return;
      const gen = bootGeneration;
      const switchSeq = switchSeqRef.current;
      void readThread({ threadId: revertedThreadId, includeTurns: true })
        .then((read) => {
          if (
            gen !== bootGeneration ||
            switchSeq !== switchSeqRef.current ||
            store.threadId !== revertedThreadId
          ) {
            return;
          }
          store.hydrateItems(read?.thread?.turns ?? []);
        })
        .catch((err) => {
          if (gen === bootGeneration) {
            console.warn("thread/read after revert failed:", err);
          }
        });
    };
    window.addEventListener("codex:thread-reverted", onThreadReverted);
    return () => window.removeEventListener("codex:thread-reverted", onThreadReverted);
  }, []);

  // Notifications such as `thread/unarchived` invalidate the sidebar; refetch
  // once per invalidation rather than after every store revision.
  useEffect(() => {
    if (!store.isConnected || !store.threadsStale || threadsRefreshInFlight) return;
    void refreshThreads();
  }, [revision]);

  const restart = () => {
    if (
      Object.values(dirtyTabFilesRef.current).some(Boolean) &&
      !window.confirm("You have unsaved file edits in Split View. Restart the engine anyway?")
    ) {
      return;
    }
    activeAutomationRunsRef.current.clear();
    rejectAutomationTurnWaiters("Engine restarted before automation finished.");
    commitSplitState([], "");
    dirtyTabFilesRef.current = {};
    setDirtyTabFiles({});
    setWorkModeUndoSnapshot(null);
    threadsListGen += 1;
    loadMoreSeqRef.current += 1;
    workModeRetryThreadsRef.current.clear();
    activeAutomationRunsRef.current.clear();
    rejectAutomationTurnWaiters("Engine restarted.");
    runningTaskIdsRef.current = new Set();
    setRunningTaskIds(new Set());
    setThreadsNextCursorValue(null);
    loadingMoreThreadsRef.current = false;
    setLoadingMoreThreads(false);
    setComposerDraftSignal(null);
    switchSeqRef.current += 1;
    startChatSeqRef.current = 0;
    forkInFlightRef.current = false;
    setForkBusy(false);
    transcriptActionBusyRef.current = false;
    setTranscriptActionBusy(false);
    reviewOriginSwitchSeqRef.current = switchSeqRef.current;
    pendingThreadIdRef.current = null;
    engineDefaultCwdRef.current = "";
    setSwitching(false);
    setBootError(null);
    setBootSeq((n) => n + 1);
    clearHistory();
    resetConnection();
    sideChatRegistry.resetAll();
    store.markStarting();
    runBoot();
  };

  const connected = store.isConnected;
  const pythonRuntimeState = store.engine?.pythonRuntime?.state ?? null;
  useEffect(() => {
    if (!connected || pythonRuntimeState !== "installing") {
      return undefined;
    }
    let cancelled = false;
    const poll = () => {
      void desktopPythonRuntimeStatus()
        .then((status) => {
          if (!cancelled && status && typeof status === "object") {
            store.setEnginePythonRuntime(status);
          }
        })
        .catch(() => undefined);
    };
    const timer = window.setInterval(poll, 3_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connected, pythonRuntimeState]);
  const [accountInitials, setAccountInitials] = useState<string | null>(null);
  useEffect(() => {
    if (!connected) {
      setAccountInitials(null);
      return undefined;
    }
    let cancelled = false;
    void readAccount({ refreshToken: false })
      .then((res) => {
        if (cancelled) return;
        const acct = res?.account as
          | { email?: string | null; name?: string | null }
          | null
          | undefined;
        const fromEmail = deriveInitialsFromText(acct?.email);
        const fromName = deriveInitialsFromText(acct?.name);
        setAccountInitials(fromEmail ?? fromName ?? null);
      })
      .catch(() => {
        if (!cancelled) setAccountInitials(null);
      });
    return () => {
      cancelled = true;
    };
  }, [connected, bootSeq]);
  const hasMutableRouterProvider = Boolean(store.provider && !store.provider.contextFromEnv);
  const prevAutoCompactPercentRef = useRef<number | null>(null);
  useEffect(() => {
    if (!connected) {
      prevAutoCompactPercentRef.current = null;
      return undefined;
    }
    const provider = store.provider;
    if (!hasMutableRouterProvider || !provider) {
      prevAutoCompactPercentRef.current = appearance.autoCompactPercent;
      return undefined;
    }
    if (prevAutoCompactPercentRef.current === null) {
      prevAutoCompactPercentRef.current = appearance.autoCompactPercent;
      return undefined;
    }
    if (prevAutoCompactPercentRef.current === appearance.autoCompactPercent) {
      return undefined;
    }
    prevAutoCompactPercentRef.current = appearance.autoCompactPercent;
    const gen = bootGeneration;
    let cancelled = false;
    void (async () => {
      await providerSetAutoCompactPercent(appearance.autoCompactPercent).catch(() => {});
      if (cancelled || gen !== bootGeneration) return;
      await reloadEngineRouterCatalogConfig({
        provider: store.provider ?? provider,
        generation: gen,
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [connected, appearance.autoCompactPercent, hasMutableRouterProvider]);
  const canEditThread = connected && !!store.threadId;
  const canGoBack = connected && historyNav.index > 0;
  const canGoForward =
    connected && historyNav.index >= 0 && historyNav.index < historyNav.stack.length - 1;

  const currentCwd = store.cwd;
  useEffect(() => {
    if (!connected) {
      store.setPermissionProfiles([]);
      return undefined;
    }
    let cancelled = false;
    void listPermissionProfiles({ cwd: currentCwd || undefined })
      .then((page) => {
        if (!cancelled) store.setPermissionProfiles(page?.data ?? []);
      })
      .catch((err: unknown) => {
        console.warn("permissionProfile/list failed:", err);
        if (!cancelled) store.setPermissionProfiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [connected, currentCwd, bootSeq]);

  const refreshMcpServers = async () => {
    if (!store.isConnected) return;
    const seq = ++mcpLoadSeqRef.current;
    try {
      const collected: McpServerStatus[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | null = null;
      for (let page = 0; page < 20; page += 1) {
        const response = await listMcpServerStatus({
          detail: "full",
          ...(cursor ? { cursor } : {}),
        });
        if (!mountedRef.current || seq !== mcpLoadSeqRef.current) return;
        if (Array.isArray(response?.data)) {
          collected.push(...response.data);
        }
        const nextCursor =
          typeof response?.nextCursor === "string" && response.nextCursor.length > 0
            ? response.nextCursor
            : null;
        if (!nextCursor || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      if (mountedRef.current && seq === mcpLoadSeqRef.current) {
        setMcpServers(collected);
      }
    } catch {
      // Optional MCP inventory call; preserve existing list if unsupported.
    }
  };

  useEffect(() => {
    if (!connected) {
      store.setConfigRequirements(null);
      setMcpServers([]);
      return undefined;
    }
    let cancelled = false;
    void readConfigRequirements()
      .then((res) => {
        if (!cancelled) {
          store.setConfigRequirements(res?.requirements ?? null);
        }
      })
      .catch(() => {
        if (!cancelled) {
          store.setConfigRequirements(null);
        }
      });
    void refreshMcpServers();
    return () => {
      cancelled = true;
    };
  }, [connected, bootSeq]);

  const activeGoalThreadId = store.threadId;
  const goalsSupported = store.goalsSupported;
  useEffect(() => {
    if (!connected || !activeGoalThreadId || !goalsSupported) return;
    void store.refreshThreadGoal(activeGoalThreadId);
  }, [connected, activeGoalThreadId, goalsSupported, bootSeq]);

  /** Starts a thread in `folder` (or the engine's folder) and makes it active. */
  const startChatIn = async (
    folder: string | null | undefined,
    options: { preserveError?: boolean; remember?: boolean } = {},
  ) => {
    if (!store.isConnected) return;
    const gen = bootGeneration;
    supersedeHistoryNavigation();
    const seq = ++switchSeqRef.current;
    startChatSeqRef.current = seq;
    pendingThreadIdRef.current = null;
    setSwitching(true);
    try {
      while (activeContextSyncPromise || activeEngineLimitsSyncPromise) {
        await (activeContextSyncPromise ?? activeEngineLimitsSyncPromise);
        if (gen !== bootGeneration || seq !== switchSeqRef.current) return;
      }
      const result = await startThread({
        cwd: folder || undefined,
        ephemeral: false,
        model: store.provider?.model ?? undefined,
      });
      if (gen !== bootGeneration || seq !== switchSeqRef.current) return;
      if (startChatSeqRef.current === seq) startChatSeqRef.current = 0;
      const preservedError = options.preserveError ? store.errorText : "";
      const attachedCwd = result?.cwd ?? folder ?? store.cwd;
      if (options.remember !== false) {
        unhideWorkspacePaths([attachedCwd]);
      }
      store.attachThread(result?.thread, attachedCwd, metaOf(result));
      if (preservedError) store.pushError(preservedError);
      recordHistoryThread(result?.thread?.id);
      await applyDefaultPermission(
        result?.thread?.id,
        () => gen === bootGeneration && seq === switchSeqRef.current,
        attachedCwd,
      );
      if (gen !== bootGeneration || seq !== switchSeqRef.current) return;
      void refreshThreads(gen);
      setSplitExpanded(false);
      if (
        splitTabsRef.current.length === 0 ||
        !splitTabsRef.current.some((tab) => tab.kind === "sideChat")
      ) {
        const shouldRestoreFocus = isFocusInsideBrowser();
        splitOpenRef.current = false;
        setSplitOpen(false);
        if (shouldRestoreFocus) restoreFocusAfterSplitClose();
      }
    } catch (err) {
      if (gen === bootGeneration && seq === switchSeqRef.current) {
        store.pushError(errorMessage(err));
      }
    } finally {
      if (startChatSeqRef.current === seq) startChatSeqRef.current = 0;
      if (gen === bootGeneration && seq === switchSeqRef.current) setSwitching(false);
    }
  };

  /** Remembers a folder in the sidebar and makes it the destination for new chats. */
  const rememberWorkspace = (path: string | null) => {
    workspaceSeqRef.current += 1;
    activeWorkspaceRef.current = path;
    setActiveWorkspace(path);
    saveActiveWorkspace(path);
    if (!path) return;
    unhideWorkspacePaths([path]);
    const next = mergeWorkspaces([path, ...pickedWorkspacesRef.current]);
    pickedWorkspacesRef.current = next;
    saveWorkspaces(next);
    setPickedWorkspaces(next);
  };

  // New chats land in the active project, or fall back to the engine's default folder.
  const newThread = () =>
    activeWorkspaceRef.current
      ? startChatIn(activeWorkspaceRef.current)
      : startChatIn(engineDefaultCwdRef.current || store.cwd, { remember: false });

  /**
   * Points new chats at a folder and remembers it. Non-empty open transcripts are
   * left alone so picking a project does not destroy work in progress; an empty
   * "New chat" switches its engine cwd immediately.
   */
  const chooseWorkspace = (path: string) => {
    rememberWorkspace(path);
    const emptyOrStarting = store.items.length === 0 || isStartChatInFlight();
    if (
      emptyOrStarting &&
      !store.isThreadRunning(store.threadId) &&
      (!sameWorkspace(store.cwd, path) || isStartChatInFlight())
    ) {
      void startChatIn(path);
    }
  };

  const newChatIn = (path: string) => {
    setView("chat");
    setSplitExpanded(false);
    rememberWorkspace(path);
    void startChatIn(path);
  };

  const browseWorkspace = async () => {
    try {
      const folder = await pickFolder();
      if (folder) chooseWorkspace(folder);
    } catch (err) {
      store.pushError(errorMessage(err));
    }
  };

  /** "Don't work in a project": new chats fall back to the engine folder. */
  const clearWorkspace = () => {
    rememberWorkspace(null);
    const emptyOrStarting = store.items.length === 0 || isStartChatInFlight();
    if (
      emptyOrStarting &&
      !store.isThreadRunning(store.threadId) &&
      engineDefaultCwdRef.current &&
      (!sameWorkspace(store.cwd, engineDefaultCwdRef.current) || isStartChatInFlight())
    ) {
      void startChatIn(engineDefaultCwdRef.current, { remember: false });
    }
  };

  const openNewProject = () => {
    createProjectOpenRef.current = true;
    setCreateProjectOpen(true);
  };

  /**
   * Saves a user-created project and makes its first folder the destination.
   * Every added folder also lands in the sidebar, so a project is visible
   * before its first chat.
   */
  const createProject = (name: string, folders: string[]) => {
    if (folders.length === 0) return;
    const project: UserProject = { id: newProjectId(), name, folders };
    setUserProjects((prev) => {
      const next = [...prev, project];
      saveProjects(next);
      return next;
    });
    createProjectOpenRef.current = false;
    setCreateProjectOpen(false);
    unhideWorkspacePaths(folders);
    const nextPicked = mergeWorkspaces([...folders, ...pickedWorkspacesRef.current]);
    pickedWorkspacesRef.current = nextPicked;
    saveWorkspaces(nextPicked);
    setPickedWorkspaces(nextPicked);
    chooseWorkspace(folders[0]);
  };

  const renameProject = (projectKey: string, paths: string[], name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setUserProjects((prev) => {
      const idx = prev.findIndex(
        (project) =>
          project.id === projectKey || projectKey.endsWith(`:${project.id}`),
      );
      let next: UserProject[];
      if (idx >= 0) {
        const existing = prev[idx];
        const mergedFolders = mergeWorkspaces([...existing.folders, ...paths]);
        next = prev.map((project, i) =>
          i === idx
            ? { ...project, name: trimmed, folders: mergedFolders }
            : project,
        );
      } else {
        const folders = mergeWorkspaces(paths);
        if (folders.length === 0) return prev;
        next = [...prev, { id: newProjectId(), name: trimmed, folders }];
      }
      saveProjects(next);
      return next;
    });
  };

  const settleWorkspaceGroupRemoval = async ({
    mode,
    projectKey,
    paths,
  }: {
    mode: "archive" | "delete";
    projectKey: string;
    paths: string[];
  }) => {
    const gen = bootGeneration;
    const targetKeys = new Set(
      paths.map((p) => workspaceKey(p)).filter(Boolean),
    );
    const matchesTarget = (cwd: string | null | undefined) => {
      const key = typeof cwd === "string" ? workspaceKey(cwd) : "";
      if (key) return targetKeys.has(key);
      return projectKey === "" && targetKeys.size === 0;
    };

    const matchingThreadMap = new Map<string, Thread>();
    for (const thread of store.threads) {
      if (matchesTarget(thread.cwd)) {
        matchingThreadMap.set(thread.id, thread);
      }
    }
    if (store.isConnected) {
      const MAX_PAGES = 20;
      for (const rawPath of paths) {
        const cwd = typeof rawPath === "string" ? rawPath.trim() : "";
        if (!cwd) continue;
        let cursor: string | null = null;
        const seenCursors = new Set<string>();
        for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
          if (gen !== bootGeneration) return;
          let page;
          try {
            page = await listThreads({
              cwd,
              archived: false,
              modelProviders: [],
              sourceKinds: ["cli", "vscode", "appServer"],
              limit: 100,
              ...(cursor ? { cursor } : {}),
            });
          } catch (err) {
            console.warn("thread/list during workspace removal failed:", err);
            break;
          }
          for (const thread of page?.data ?? []) {
            if (
              thread?.id &&
              matchesTarget(thread.cwd) &&
              !matchingThreadMap.has(thread.id)
            ) {
              matchingThreadMap.set(thread.id, thread);
            }
          }
          const nextCursor =
            typeof page?.nextCursor === "string" && page.nextCursor.length > 0
              ? page.nextCursor
              : null;
          if (!nextCursor || seenCursors.has(nextCursor)) break;
          seenCursors.add(nextCursor);
          cursor = nextCursor;
        }
      }
    }
    if (gen !== bootGeneration) return;
    const matchingThreads = Array.from(matchingThreadMap.values());
    const unlistedActiveId =
      store.threadId &&
      !matchingThreads.some((thread) => thread.id === store.threadId) &&
      matchesTarget(store.cwd)
        ? store.threadId
        : null;
    const activeMatched =
      (Boolean(store.threadId) &&
        matchingThreads.some((thread) => thread.id === store.threadId)) ||
      unlistedActiveId !== null;
    const activeWorkspaceMatched =
      activeWorkspaceRef.current !== null &&
      matchesTarget(activeWorkspaceRef.current);

    let removalFailed = false;
    suppressAutoThreadRecoveryRef.current = true;
    try {
      for (const thread of matchingThreads) {
        if (gen !== bootGeneration) return;
        try {
          if (mode === "archive") {
            await archive(thread.id, true);
          } else {
            await remove(thread.id, true);
          }
        } catch (err) {
          removalFailed = true;
          if (!isStoreDead()) {
            store.pushError(errorMessage(err));
          }
          break;
        }
      }
      if (!removalFailed && unlistedActiveId && gen === bootGeneration) {
        void (
          mode === "archive"
            ? archiveThread({ threadId: unlistedActiveId })
            : deleteThread({ threadId: unlistedActiveId })
        ).catch(() => {});
        store.removeThread(unlistedActiveId);
      }
    } finally {
      suppressAutoThreadRecoveryRef.current = false;
    }
    if (gen !== bootGeneration) return;

    if (removalFailed) {
      if (!store.threadId && store.isConnected) {
        const survivingThreads = store.threads.filter((thread) => !matchesTarget(thread.cwd));
        const fallbackThread = survivingThreads[0] ?? store.threads[0] ?? null;
        if (fallbackThread) {
          void selectThread(fallbackThread.id);
        } else if (activeWorkspaceRef.current && !isStartChatInFlight()) {
          void startChatIn(activeWorkspaceRef.current);
        }
      }
      return;
    }

    if (targetKeys.size > 0) {
      const nextHidden = Array.from(
        new Set([...hiddenWorkspacesRef.current, ...targetKeys]),
      );
      hiddenWorkspacesRef.current = nextHidden;
      saveHiddenWorkspaces(nextHidden);
      setHiddenWorkspaces(nextHidden);

      const nextPicked = pickedWorkspacesRef.current.filter(
        (p) => !targetKeys.has(workspaceKey(p)),
      );
      pickedWorkspacesRef.current = nextPicked;
      saveWorkspaces(nextPicked);
      setPickedWorkspaces(nextPicked);
    }

    if (mode === "delete" && (projectKey !== "" || targetKeys.size > 0)) {
      setUserProjects((prev) => {
        let changed = false;
        const next: UserProject[] = [];
        for (const project of prev) {
          const remainingFolders = project.folders.filter(
            (folder) => !targetKeys.has(workspaceKey(folder)),
          );
          const sameUserProject =
            projectKey !== "" &&
            (project.id === projectKey || projectKey.endsWith(`:${project.id}`));
          if (sameUserProject && remainingFolders.length === 0) {
            changed = true;
            continue;
          }
          if (remainingFolders.length !== project.folders.length) {
            changed = true;
            if (remainingFolders.length > 0) {
              next.push({ ...project, folders: remainingFolders });
            }
            continue;
          }
          if (sameUserProject) {
            changed = true;
            continue;
          }
          next.push(project);
        }
        if (changed) saveProjects(next);
        return changed ? next : prev;
      });
    }

    const hiddenSetAfter = new Set(hiddenWorkspacesRef.current);
    const isSurviving = (p: string | null | undefined): p is string => {
      if (typeof p !== "string" || !p) return false;
      const key = workspaceKey(p);
      return Boolean(key) && !hiddenSetAfter.has(key);
    };

    const survivingThreads = store.threads.filter(
      (thread) => thread.id !== unlistedActiveId && !matchesTarget(thread.cwd),
    );
    const nextFallbackWorkspace =
      pickedWorkspacesRef.current.find(isSurviving) ??
      survivingThreads.map((t) => t.cwd).find(isSurviving) ??
      null;

    if (activeWorkspaceMatched || !isSurviving(activeWorkspaceRef.current)) {
      const nextActive = nextFallbackWorkspace;
      workspaceSeqRef.current += 1;
      activeWorkspaceRef.current = nextActive;
      setActiveWorkspace(nextActive);
      saveActiveWorkspace(nextActive);
    }

    if (activeMatched || (activeWorkspaceMatched && !store.threadId)) {
      const activityOf = (t: (typeof survivingThreads)[number]) =>
        Math.max(t.recencyAt ?? 0, t.updatedAt ?? 0, t.createdAt ?? 0);
      const sortedSurviving = [...survivingThreads].sort(
        (a, b) => activityOf(b) - activityOf(a),
      );
      const nextThread =
        sortedSurviving.find((t) =>
          nextFallbackWorkspace ? sameWorkspace(t.cwd, nextFallbackWorkspace) : false,
        ) ??
        sortedSurviving[0] ??
        null;
      if (nextThread && store.isConnected) {
        void selectThread(nextThread.id);
      } else if (nextFallbackWorkspace && store.isConnected) {
        if (!isStartChatInFlight()) {
          void startChatIn(nextFallbackWorkspace);
        }
      } else if (survivingThreads.length === 0 && !nextFallbackWorkspace) {
        store.clearDetachedCwd();
      }
    } else if (
      !activeWorkspaceRef.current &&
      survivingThreads.length === 0 &&
      !nextFallbackWorkspace
    ) {
      store.clearDetachedCwd();
    }
  };

  const selectThread = async (
    id: string,
    options: { recordHistory?: boolean; preserveSplitIfRemaining?: boolean } = {},
  ): Promise<"ok" | "aborted" | "error"> => {
    const recordHistory = options.recordHistory !== false;
    if (!store.isConnected) return "aborted";
    if (id === store.threadId) {
      setSplitExpanded(false);
      if (recordHistory) supersedeHistoryNavigation();
      if (pendingThreadIdRef.current !== null && pendingThreadIdRef.current !== id) {
        switchSeqRef.current += 1;
        pendingThreadIdRef.current = null;
        setSwitching(false);
      }
      if (recordHistory) recordHistoryThread(id);
      return "ok";
    }
    if (pendingThreadIdRef.current === id) return "aborted";
    if (recordHistory) supersedeHistoryNavigation();
    const gen = bootGeneration;
    const seq = ++switchSeqRef.current;
    pendingThreadIdRef.current = id;
    setSwitching(true);
    let shouldRecoverEmptyThread = false;
    try {
      const result = await resumeThread({ threadId: id, excludeTurns: true });
      if (gen !== bootGeneration || seq !== switchSeqRef.current) return "aborted";

      // Hydration source: on this engine version the paginated
      // `initialTurnsPage` comes back empty even for threads that do have
      // history, while `thread/read` replays the rollout reliably.
      let turns: unknown[] = result?.initialTurnsPage?.data ?? [];
      if (turns.length === 0) {
        try {
          const read = await readThread({ threadId: id, includeTurns: true });
          if (gen !== bootGeneration || seq !== switchSeqRef.current) return "aborted";
          turns = read?.thread?.turns ?? [];
        } catch (err) {
          if (gen !== bootGeneration || seq !== switchSeqRef.current) return "aborted";
          console.warn("thread/read failed:", err);
        }
      }
      if (gen !== bootGeneration || seq !== switchSeqRef.current) return "aborted";

      closeSideChatTabsForThread(id);
      if (typeof result?.thread?.id === "string" && result.thread.id && result.thread.id !== id) {
        closeSideChatTabsForThread(result.thread.id);
      }
      unhideWorkspacePaths([result?.cwd ?? result?.thread?.cwd]);
      store.attachThread(result?.thread, result?.cwd ?? store.cwd, metaOf(result));
      if (recordHistory) {
        recordHistoryThread(result?.thread?.id ?? id);
      }
      // Opening a chat also selects its project, so the next new chat stays
      // next to the conversation the user is looking at.
      if (result?.cwd && !sameWorkspace(result.cwd, activeWorkspaceRef.current)) {
        rememberWorkspace(result.cwd);
      }
      store.hydrateItems(turns);
      setSplitExpanded(false);
      const hasSideChat = splitTabsRef.current.some((tab) => tab.kind === "sideChat");
      const keepSplit =
        hasSideChat ||
        (Boolean(options.preserveSplitIfRemaining) && splitTabsRef.current.length > 0);
      if (!keepSplit) {
        const shouldRestoreFocus = isFocusInsideBrowser();
        splitOpenRef.current = false;
        setSplitOpen(false);
        if (shouldRestoreFocus) restoreFocusAfterSplitClose();
      }

      // A thread resumes with the model it was created under. Under a pinned
      // provider that model may not exist, so carry the provider's model over.
      const pinned = store.provider?.model;
      if (pinned && result?.model !== pinned) {
        try {
          await updateThreadSettings({ threadId: id, model: pinned });
          if (gen !== bootGeneration || seq !== switchSeqRef.current) return "aborted";
          store.setThreadMeta({ model: pinned });
        } catch (err) {
          if (gen === bootGeneration && seq === switchSeqRef.current) {
            store.pushError(errorMessage(err));
          }
        }
      }
      return "ok";
    } catch (err) {
      if (gen === bootGeneration && seq === switchSeqRef.current) {
        if (recordHistory && pendingHistoryTargetRef.current === null) {
          reconcileHistoryToAttached();
        }
        store.pushError(errorMessage(err));
        shouldRecoverEmptyThread = !store.threadId && store.isConnected;
        return "error";
      }
      return "aborted";
    } finally {
      if (gen === bootGeneration && seq === switchSeqRef.current) {
        pendingThreadIdRef.current = null;
        setSwitching(false);
        if (shouldRecoverEmptyThread && !isStartChatInFlight()) {
          if (activeWorkspaceRef.current) {
            void startChatIn(activeWorkspaceRef.current, { preserveError: true });
          } else {
            void startChatIn(engineDefaultCwdRef.current || store.cwd, {
              preserveError: true,
              remember: false,
            });
          }
        }
      }
    }
  };

  const navigateHistory = async (delta: -1 | 1) => {
    if (!store.isConnected) return;
    const { stack, index } = historyRef.current;
    const nextIndex = delta < 0 ? index - 1 : index + 1;
    if (nextIndex < 0 || nextIndex >= stack.length) return;
    const targetId = stack[nextIndex];
    if (!targetId) return;

    if (pendingHistoryTargetRef.current === null) {
      pendingHistoryOriginIndexRef.current = index;
    }
    const navSeq = ++historyNavSeqRef.current;
    pendingHistoryTargetRef.current = targetId;
    setHistoryState(stack, nextIndex);

    if (targetId === store.threadId) {
      setSplitExpanded(false);
      if (pendingThreadIdRef.current !== null && pendingThreadIdRef.current !== targetId) {
        switchSeqRef.current += 1;
        pendingThreadIdRef.current = null;
        setSwitching(false);
      }
      pendingHistoryTargetRef.current = null;
      pendingHistoryOriginIndexRef.current = -1;
      return;
    }

    const outcome = await selectThread(targetId, { recordHistory: false });
    if (navSeq !== historyNavSeqRef.current) return;

    const originIndex = pendingHistoryOriginIndexRef.current;
    pendingHistoryTargetRef.current = null;
    pendingHistoryOriginIndexRef.current = -1;

    if (outcome === "error") {
      const current = historyRef.current;
      const attachedId = store.threadId;
      if (attachedId && attachedId !== targetId) {
        const preferred = originIndex >= 0 ? originIndex : current.index;
        const matchIndex = findClosestHistoryIndex(current.stack, attachedId, preferred);
        if (matchIndex !== -1) {
          setHistoryState(current.stack, matchIndex);
          return;
        }
      }
      if (
        current.stack.length > 0 &&
        originIndex >= 0 &&
        originIndex < current.stack.length &&
        current.stack[originIndex] !== targetId &&
        current.index !== originIndex
      ) {
        setHistoryState(current.stack, originIndex);
      }
    }
  };

  const goBack = () => navigateHistory(-1);
  const goForward = () => navigateHistory(1);

  const rename = async (id: string, name: string) => {
    const gen = bootGeneration;
    try {
      await renameThread({ threadId: id, name });
      if (gen !== bootGeneration) return;
      store.setThreadName(id, name);
    } catch (err) {
      if (gen === bootGeneration) store.pushError(errorMessage(err));
    }
  };

  const archive = async (id: string, throwOnError = false) => {
    const gen = bootGeneration;
    cancelPendingTarget(id);
    try {
      await archiveThread({ threadId: id });
      if (gen !== bootGeneration) return;
      store.removeThread(id);
    } catch (err) {
      if (gen === bootGeneration) store.pushError(errorMessage(err));
      if (throwOnError) throw err;
    }
  };

  const unarchive = async (id: string, throwOnError = false) => {
    const gen = bootGeneration;
    try {
      const result = await unarchiveThread({ threadId: id });
      if (gen !== bootGeneration) return;
      const restored = result?.thread;
      unhideWorkspacePaths([restored?.cwd]);
      await refreshThreads(gen);
    } catch (err) {
      if (gen === bootGeneration) store.pushError(errorMessage(err));
      if (throwOnError) throw err;
    }
  };

  const fork = async (
    id: string,
    switchToChat = true,
    throwOnError = !switchToChat,
    lastTurnId?: string | null,
  ) => {
    if (switchToChat && (forkInFlightRef.current || transcriptActionBusyRef.current || switching)) {
      return;
    }
    if (!store.isConnected) {
      if (throwOnError) {
        throw new Error("Engine is not connected.");
      }
      return;
    }
    if (
      store.isThreadRunning(id) ||
      store.isTurnDispatchPending(id) ||
      store.isRollbackInFlight(id)
    ) {
      const msg = store.isRollbackInFlight(id)
        ? "Wait for the current rollback to finish before forking."
        : "Finish or stop the active turn before forking.";
      if (throwOnError) {
        throw new Error(msg);
      }
      store.pushError(msg);
      return;
    }
    const gen = bootGeneration;
    const switchSeq = switchSeqRef.current;
    const trimmedLastTurnId =
      typeof lastTurnId === "string" && lastTurnId.trim()
        ? lastTurnId.trim()
        : null;
    const forkParams = trimmedLastTurnId
      ? { threadId: id, lastTurnId: trimmedLastTurnId }
      : { threadId: id };
    if (switchToChat) {
      forkInFlightRef.current = true;
      setForkBusy(true);
    }
    try {
      let res;
      if (!switchToChat) {
        store.beginBackgroundThreadStart();
        try {
          res = await forkThread(forkParams);
        } finally {
          store.endBackgroundThreadStart();
        }
      } else {
        res = await forkThread(forkParams);
      }
      if (gen !== bootGeneration) return;
      if (res?.cwd) {
        setPickedWorkspaces((prev) => {
          const next = mergeWorkspaces([res.cwd, ...prev]);
          saveWorkspaces(next);
          return next;
        });
      }
      await refreshThreads(gen);
      if (
        gen !== bootGeneration ||
        (switchToChat &&
          (switchSeq !== switchSeqRef.current || transcriptActionBusyRef.current))
      ) {
        return;
      }
      if (switchToChat) {
        if (!res?.thread?.id) {
          throw new Error("Engine did not return a forked thread id.");
        }
        await selectThread(res.thread.id);
      }
    } catch (err) {
      if (gen === bootGeneration && !isStoreDead()) {
        store.pushError(errorMessage(err));
      }
      if (throwOnError) throw err;
    } finally {
      if (switchToChat && gen === bootGeneration) {
        forkInFlightRef.current = false;
        setForkBusy(false);
      }
    }
  };

  const remove = async (id: string, throwOnError = false) => {
    const gen = bootGeneration;
    cancelPendingTarget(id);
    try {
      await deleteThread({ threadId: id });
      if (gen !== bootGeneration) return;
      store.removeThread(id);
    } catch (err) {
      if (gen === bootGeneration) store.pushError(errorMessage(err));
      if (throwOnError) throw err;
    }
  };

  const [automations, setAutomations] = useState<ScheduledTask[]>(loadScheduledTasks);
  const automationsRef = useRef(automations);
  const automationsMutatedRef = useRef(false);
  const activeAutomationRunsRef = useRef<
    Map<string, { threadId: string; turnId: string | null }>
  >(new Map());
  useLayoutEffect(() => {
    automationsRef.current = automations;
  }, [automations]);

  const updateAutomations = (updater: (prev: ScheduledTask[]) => ScheduledTask[]) => {
    automationsMutatedRef.current = true;
    const next = updater(automationsRef.current);
    automationsRef.current = next;
    saveScheduledTasks(next);
    void persistScheduledTasksToConfig(next);
    if (mountedRef.current) setAutomations(next);
  };

  const [runningTaskIds, setRunningTaskIds] = useState<Set<string>>(() => new Set());
  const runningTaskIdsRef = useRef(runningTaskIds);
  useLayoutEffect(() => {
    runningTaskIdsRef.current = runningTaskIds;
  }, [runningTaskIds]);

  const setTaskRunning = (id: string, running: boolean) => {
    const next = new Set(runningTaskIdsRef.current);
    if (running) next.add(id);
    else next.delete(id);
    runningTaskIdsRef.current = next;
    if (mountedRef.current) setRunningTaskIds(next);
  };

  const createAutomation = (input: {
    name: string;
    prompt: string;
    workspace: string | null;
    schedule: ScheduleInterval;
    enabled: boolean;
  }) => {
    try {
      const task = createScheduledTask(input);
      updateAutomations((prev) => [task, ...prev]);
    } catch (err) {
      store.pushError(errorMessage(err));
    }
  };

  const updateAutomation = (
    id: string,
    patch: {
      name: string;
      prompt: string;
      workspace: string | null;
      schedule: ScheduleInterval;
      enabled: boolean;
    },
  ) => {
    const name = patch.name.trim();
    if (!name) {
      store.pushError("Task name cannot be empty.");
      return;
    }
    const prompt = patch.prompt.trim();
    if (!prompt) {
      store.pushError("Task prompt cannot be empty.");
      return;
    }
    const workspace =
      typeof patch.workspace === "string" && patch.workspace.trim()
        ? patch.workspace.trim()
        : null;
    const now = Date.now();
    updateAutomations((prev) =>
      prev.map((task) => {
        if (task.id !== id) return task;
        const scheduleChanged = task.schedule !== patch.schedule;
        const enabledChanged = task.enabled !== patch.enabled;
        const nextRunAt =
          !patch.enabled || patch.schedule === "manual"
            ? null
            : scheduleChanged || enabledChanged || task.nextRunAt === null
              ? computeNextRunAt(patch.schedule, patch.enabled, now)
              : task.nextRunAt;
        return {
          ...task,
          name,
          prompt,
          workspace,
          schedule: patch.schedule,
          enabled: patch.enabled,
          nextRunAt,
        };
      }),
    );
  };

  const toggleAutomation = (id: string, enabled: boolean) => {
    const now = Date.now();
    updateAutomations((prev) =>
      prev.map((task) =>
        task.id === id
          ? {
              ...task,
              enabled,
              nextRunAt: computeNextRunAt(task.schedule, enabled, now),
            }
          : task,
      ),
    );
  };

  const deleteAutomation = (id: string) => {
    const activeRun = activeAutomationRunsRef.current.get(id);
    if (activeRun) {
      activeAutomationRunsRef.current.delete(id);
      automationTurnWaiters.delete(activeRun.threadId);
      if (activeRun.turnId && store.isConnected) {
        void interruptTurn({
          threadId: activeRun.threadId,
          turnId: activeRun.turnId,
        }).catch(() => undefined);
      }
      store.unregisterBackgroundThread(activeRun.threadId);
      setTaskRunning(id, false);
    }
    updateAutomations((prev) => prev.filter((task) => task.id !== id));
  };

  const runAutomationTask = async (id: string) => {
    if (!store.isConnected) return;
    if (runningTaskIdsRef.current.has(id)) return;
    if (runningTaskIdsRef.current.size >= MAX_CONCURRENT_AUTOMATION_RUNS) return;
    const task = automationsRef.current.find((entry) => entry.id === id);
    if (!task || task.lastStatus === "running") return;

    const gen = bootGeneration;
    let createdThreadId: string | null = null;
    const isTaskDeleted = () => !automationsRef.current.some((entry) => entry.id === id);
    const resetAbortedByRestart = () => {
      updateAutomations((prev) =>
        prev.map((entry) =>
          entry.id === id && entry.lastStatus === "running"
            ? { ...entry, lastStatus: "idle", lastError: null }
            : entry,
        ),
      );
    };

    setTaskRunning(id, true);
    updateAutomations((prev) =>
      prev.map((entry) =>
        entry.id === id
          ? { ...entry, lastStatus: "running", lastError: null }
          : entry,
      ),
    );

    try {
      while (activeContextSyncPromise || activeEngineLimitsSyncPromise) {
        await (activeContextSyncPromise ?? activeEngineLimitsSyncPromise);
        if (gen !== bootGeneration) {
          resetAbortedByRestart();
          return;
        }
        if (isTaskDeleted()) return;
      }

      const targetCwd =
        task.workspace || activeWorkspaceRef.current || store.cwd || undefined;
      const sendingMode: ModeKind = store.collaborationMode;
      const automationIsWorkMode = getAppearanceSnapshot().interfaceMode === "work";
      const needExplicitMode = automationIsWorkMode || sendingMode === "plan";
      const effectiveModelId = store.model ?? store.provider?.model ?? null;
      const fallbackModelId = store.provider
        ? (store.routerModels[0]?.id ?? null)
        : (store.models.find((entry) => entry.isDefault)?.id ?? store.models[0]?.id ?? null);
      const collaborationModePayload = needExplicitMode
        ? buildRetryCollaborationMode(
            sendingMode,
            store.collaborationModes,
            effectiveModelId,
            store.effort,
            fallbackModelId,
            automationIsWorkMode,
          )
        : undefined;

      store.beginBackgroundThreadStart();
      let started;
      try {
        started = await startThread({
          cwd: targetCwd,
          ephemeral: false,
          model: effectiveModelId ?? undefined,
        });
      } finally {
        store.endBackgroundThreadStart();
      }
      const newThreadId = started?.thread?.id;
      if (!newThreadId) {
        if (gen !== bootGeneration) {
          resetAbortedByRestart();
          return;
        }
        throw new Error("Engine did not return a thread id for automation run.");
      }
      createdThreadId = newThreadId;
      if (gen !== bootGeneration) {
        resetAbortedByRestart();
        return;
      }
      store.registerBackgroundThread(newThreadId);
      activeAutomationRunsRef.current.set(id, { threadId: newThreadId, turnId: null });
      if (isTaskDeleted()) return;

      await applyDefaultPermission(newThreadId, () => gen === bootGeneration, targetCwd);
      if (gen !== bootGeneration) {
        resetAbortedByRestart();
        return;
      }
      if (isTaskDeleted()) return;

      const taskTitle = `[Task] ${task.name}`;
      await renameThread({ threadId: newThreadId, name: taskTitle }).catch(() => undefined);
      if (gen !== bootGeneration) {
        resetAbortedByRestart();
        return;
      }
      if (isTaskDeleted()) return;
      store.setThreadName(newThreadId, taskTitle);

      const turnCompletion = new Promise<{ status: string; error?: string | null }>(
        (resolve, reject) => {
          automationTurnWaiters.set(newThreadId, { resolve, reject });
        },
      );
      let startedTurnId: string | null = null;
      try {
        const turnRes = await startTurn({
          threadId: newThreadId,
          cwd: targetCwd,
          input: [textInput(task.prompt)],
          ...(collaborationModePayload
            ? { collaborationMode: collaborationModePayload }
            : {
                ...(effectiveModelId ? { model: effectiveModelId } : {}),
                ...(store.effort ? { effort: store.effort } : {}),
              }),
        });
        startedTurnId =
          typeof turnRes?.turn?.id === "string" && turnRes.turn.id ? turnRes.turn.id : null;
      } catch (err) {
        automationTurnWaiters.delete(newThreadId);
        if (gen !== bootGeneration) {
          resetAbortedByRestart();
          return;
        }
        throw err;
      }

      if (gen !== bootGeneration) {
        automationTurnWaiters.delete(newThreadId);
        resetAbortedByRestart();
        return;
      }
      if (isTaskDeleted()) {
        automationTurnWaiters.delete(newThreadId);
        if (startedTurnId && store.isConnected) {
          void interruptTurn({
            threadId: newThreadId,
            turnId: startedTurnId,
          }).catch(() => undefined);
        }
        return;
      }
      activeAutomationRunsRef.current.set(id, {
        threadId: newThreadId,
        turnId: startedTurnId,
      });

      const completion = await turnCompletion;
      if (gen !== bootGeneration) {
        resetAbortedByRestart();
        return;
      }
      if (isTaskDeleted()) return;

      const finishedAt = Date.now();
      const failed =
        completion.status === "failed" || completion.status === "interrupted";
      const failureMessage = failed
        ? completion.error ||
          (completion.status === "interrupted"
            ? "Automation run was interrupted."
            : "Automation turn failed.")
        : null;

      updateAutomations((prev) =>
        prev.map((entry) =>
          entry.id === id
            ? {
                ...entry,
                lastRunAt: finishedAt,
                nextRunAt: computeNextRunAt(entry.schedule, entry.enabled, finishedAt),
                lastThreadId: newThreadId,
                lastStatus: failed ? "failed" : "succeeded",
                lastError: failureMessage,
              }
            : entry,
        ),
      );
      void refreshThreads(gen);
    } catch (err) {
      if (createdThreadId) {
        automationTurnWaiters.delete(createdThreadId);
      }
      if (gen !== bootGeneration) {
        resetAbortedByRestart();
        return;
      }
      if (isTaskDeleted()) return;
      const failedAt = Date.now();
      const message = errorMessage(err);
      updateAutomations((prev) =>
        prev.map((entry) =>
          entry.id === id
            ? {
                ...entry,
                lastRunAt: failedAt,
                nextRunAt: computeNextRunAt(entry.schedule, entry.enabled, failedAt),
                ...(createdThreadId ? { lastThreadId: createdThreadId } : {}),
                lastStatus: "failed",
                lastError: message,
              }
            : entry,
        ),
      );
      if (createdThreadId) {
        void refreshThreads(gen);
      }
    } finally {
      if (createdThreadId) {
        const activeRun = activeAutomationRunsRef.current.get(id);
        if (activeRun?.threadId === createdThreadId) {
          activeAutomationRunsRef.current.delete(id);
          store.unregisterBackgroundThread(createdThreadId);
          setTaskRunning(id, false);
        }
      } else {
        setTaskRunning(id, false);
      }
    }
  };

  const runAutomationTaskRef = useRef(runAutomationTask);
  useLayoutEffect(() => {
    runAutomationTaskRef.current = runAutomationTask;
  });

  useEffect(() => {
    if (!connected) return undefined;
    const checkDue = () => {
      if (!store.isConnected) return;
      const due = dueScheduledTasks(automationsRef.current, Date.now());
      for (const task of due) {
        if (runningTaskIdsRef.current.size >= MAX_CONCURRENT_AUTOMATION_RUNS) break;
        if (!runningTaskIdsRef.current.has(task.id)) {
          void runAutomationTaskRef.current(task.id);
        }
      }
    };
    const handleVisibilityChange = () => {
      if (!document.hidden) checkDue();
    };
    checkDue();
    const timer = window.setInterval(checkDue, 15_000);
    window.addEventListener("focus", checkDue);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", checkDue);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [connected]);

  const selectModel = async (id: string) => {
    const gen = bootGeneration;
    const threadId = store.threadId;
    // A provider may offer several models (`routerModels`); only ids it
    // lists are selectable, because the picker is built from that list.
    if (!threadId || !store.isConnected) return;
    if (store.provider && !store.routerModels.some((entry) => entry.id === id)) return;
    const selectSeq = ++modelSelectSeq;
    try {
      if (store.provider) {
        await syncProviderContextWindow(id, store.routerModels, gen);
        if (
          gen !== bootGeneration ||
          selectSeq !== modelSelectSeq ||
          store.threadId !== threadId
        ) {
          return;
        }
      }
      await updateThreadSettings({ threadId, model: id });
      if (
        gen === bootGeneration &&
        selectSeq === modelSelectSeq &&
        store.threadId === threadId
      ) {
        store.setThreadMeta({ model: id });
      }
    } catch (err) {
      if (gen === bootGeneration && selectSeq === modelSelectSeq) {
        store.pushError(errorMessage(err));
      }
    }
  };

  const selectEffort = async (next: string | null) => {
    const gen = bootGeneration;
    const threadId = store.threadId;
    if (!threadId || !store.isConnected) return;
    try {
      await updateThreadSettings({ threadId, effort: next });
      if (gen === bootGeneration && store.threadId === threadId) {
        store.setThreadMeta({ effort: next });
      }
    } catch (err) {
      if (gen === bootGeneration) store.pushError(errorMessage(err));
    }
  };

  const selectPermission = async (id: string) => {
    const gen = bootGeneration;
    const threadId = store.threadId;
    if (!store.isConnected) return;
    if (!threadId) {
      savePermissionPreference(id);
      store.setThreadMeta({ permissionProfile: id });
      return;
    }
    try {
      await applyPermissionToThread(threadId, id);
      savePermissionPreference(id);
      if (gen === bootGeneration && store.threadId === threadId) {
        store.setThreadMeta({ permissionProfile: id });
      }
    } catch (err) {
      if (gen === bootGeneration) store.pushError(errorMessage(err));
    }
  };

  // Opens the settings sheet on a specific tab. The Help -> About item and the
  // rail's gear both land here, so the About panel is reachable.
  const openSettings = (tab: SettingsTabKey = "general") => {
    commandPaletteOpenRef.current = false;
    setCommandPaletteOpen(false);
    autoUpdateOpenRef.current = false;
    setAutoUpdateOpen(false);
    settingsOpenRef.current = true;
    setSettingsMounted(true);
    setSettingsTab(tab);
    setSettingsTabNonce((n) => n + 1);
    setSettingsOpen(true);
  };

  const handleToggleDarkMode = () => {
    updateAppearance({
      theme: getResolvedTheme() === "dark" ? "light" : "dark",
    });
  };

  const closeCommandPalette = () => {
    commandPaletteOpenRef.current = false;
    setCommandPaletteOpen(false);
  };

  const dismissModalsForNavigation = () => {
    settingsOpenRef.current = false;
    setSettingsOpen(false);
    commandPaletteOpenRef.current = false;
    setCommandPaletteOpen(false);
    createProjectOpenRef.current = false;
    setCreateProjectOpen(false);
    reviewOpenRef.current = false;
    setReviewOpen(false);
    hooksOpenRef.current = false;
    setHooksOpen(false);
    memoriesOpenRef.current = false;
    setMemoriesOpen(false);
    shareOpenRef.current = false;
    setShareOpen(false);
    remoteControlOpenRef.current = false;
    setRemoteControlOpen(false);
    mcpInspectorOpenRef.current = false;
    setMcpInspectorOpen(false);
    autoUpdateOpenRef.current = false;
    setAutoUpdateOpen(false);
  };

  const openCommandPalette = () => {
    if (store.serverRequests.length > 0) return;
    dismissModalsForNavigation();
    commandPaletteOpenRef.current = true;
    setCommandPaletteMounted(true);
    setCommandPaletteOpen(true);
  };

  const openReviewDialog = () => {
    if (getAppearanceSnapshot().interfaceMode === "work") return;
    reviewOriginSwitchSeqRef.current = switchSeqRef.current;
    reviewOpenRef.current = true;
    setReviewMounted(true);
    setReviewOpen(true);
  };

  const openHooksDialog = () => {
    if (getAppearanceSnapshot().interfaceMode === "work") return;
    hooksOpenRef.current = true;
    setHooksMounted(true);
    setHooksOpen(true);
  };

  const openMemoriesDialog = () => {
    memoriesOpenRef.current = true;
    setMemoriesMounted(true);
    setMemoriesOpen(true);
  };

  const openShareDialog = (explicitThreadId?: string | null) => {
    commandPaletteOpenRef.current = false;
    setCommandPaletteOpen(false);
    setShareTargetThreadId(explicitThreadId ?? null);
    shareOpenRef.current = true;
    setShareMounted(true);
    setShareOpen(true);
  };

  const openRemoteControlDialog = () => {
    if (getAppearanceSnapshot().interfaceMode === "work") return;
    commandPaletteOpenRef.current = false;
    setCommandPaletteOpen(false);
    remoteControlOpenRef.current = true;
    setRemoteControlMounted(true);
    setRemoteControlOpen(true);
  };

  const openMcpInspectorDialog = (serverName?: string | null) => {
    if (getAppearanceSnapshot().interfaceMode === "work") return;
    commandPaletteOpenRef.current = false;
    setCommandPaletteOpen(false);
    setMcpInspectorServer(serverName ?? null);
    mcpInspectorOpenRef.current = true;
    setMcpInspectorMounted(true);
    setMcpInspectorOpen(true);
    void refreshMcpServers();
  };

  const openAutoUpdateDialog = () => {
    commandPaletteOpenRef.current = false;
    setCommandPaletteOpen(false);
    settingsOpenRef.current = false;
    setSettingsOpen(false);
    autoUpdateOpenRef.current = true;
    setAutoUpdateMounted(true);
    setAutoUpdateOpen(true);
    const status = updateStatusRef.current;
    const alreadyInstalled = status === "downloaded" && installResultRef.current !== null;
    if (!alreadyInstalled && status !== "downloading" && status !== "installing") {
      void runAutoUpdateFlow();
    }
  };

  const forkCurrentThread = (lastTurnId?: string | null) => {
    if (getAppearanceSnapshot().interfaceMode === "work") return undefined;
    if (forkInFlightRef.current || transcriptActionBusyRef.current) return undefined;
    if (!store.isConnected || switching || !store.threadId) return undefined;
    if (store.isRollbackInFlight(store.threadId)) {
      store.pushError("Wait for the current rollback to finish before forking.");
      return undefined;
    }
    if (store.isThreadRunning(store.threadId) || store.isTurnDispatchPending(store.threadId)) {
      store.pushError("Finish or stop the active turn before forking.");
      return undefined;
    }
    return fork(store.threadId, true, false, lastTurnId);
  };

  const populateComposerDraft = (text: string, focus = true) => {
    draftSeqRef.current += 1;
    setView("chat");
    setComposerDraftSignal({ id: draftSeqRef.current, text, focus });
    if (focus) focusComposerOrChat();
  };

  const handleRollbackTurn = async ({
    turnId,
    turnsFromEnd,
  }: {
    turnId: string;
    turnsFromEnd: number;
  }) => {
    if (transcriptActionBusyRef.current || forkInFlightRef.current || switching) return;
    const targetThreadId = store.threadId;
    if (!targetThreadId || !store.isConnected) return;
    if (store.isRollbackInFlight(targetThreadId)) {
      store.pushError("A rollback is already in progress for this thread.");
      return;
    }
    if (store.isThreadRunning(targetThreadId) || store.isTurnDispatchPending(targetThreadId)) {
      store.pushError("Finish or stop the active turn before rolling back.");
      return;
    }
    const gen = bootGeneration;
    const switchSeq = switchSeqRef.current;

    transcriptActionBusyRef.current = true;
    setTranscriptActionBusy(true);
    try {
      const updated = await store.applyThreadRollback(targetThreadId, turnsFromEnd, turnId);
      if (updated.id !== targetThreadId && workModeRetryThreadsRef.current.has(targetThreadId)) {
        workModeRetryThreadsRef.current.delete(targetThreadId);
        workModeRetryThreadsRef.current.add(updated.id);
      }
      if (gen !== bootGeneration || switchSeq !== switchSeqRef.current) return;
      sideChatRegistry.syncReplacedThread(targetThreadId, updated);
      void refreshThreads(gen);
    } catch (err) {
      if (gen === bootGeneration && !isStoreDead()) {
        store.pushError(errorMessage(err));
      }
    } finally {
      if (gen === bootGeneration) {
        transcriptActionBusyRef.current = false;
        setTranscriptActionBusy(false);
      }
    }
  };

  const handleEditTurn = async ({
    turnId,
    turnsFromEnd,
    promptText,
    promptInputs,
  }: {
    turnId: string;
    turnsFromEnd: number;
    promptText: string;
    promptInputs?: UserInput[];
  }) => {
    const trimmed = promptText.trim();
    const forwardedInputs =
      Array.isArray(promptInputs) && promptInputs.length > 0 ? promptInputs : null;
    const hasNonTextInputs = Boolean(
      forwardedInputs?.some((part) => part.type !== "text"),
    );
    if (!trimmed && !forwardedInputs) return;
    if (!trimmed && hasNonTextInputs) {
      store.pushError(
        "Attachment-only messages cannot be edited as text; use Retry or re-attach the files in a new message.",
      );
      return;
    }
    if (transcriptActionBusyRef.current || forkInFlightRef.current || switching) return;
    const targetThreadId = store.threadId;
    if (!targetThreadId || !store.isConnected) return;
    if (store.isRollbackInFlight(targetThreadId)) {
      store.pushError("A rollback is already in progress for this thread.");
      return;
    }
    if (store.isThreadRunning(targetThreadId) || store.isTurnDispatchPending(targetThreadId)) {
      store.pushError("Finish or stop the active turn before editing a message.");
      return;
    }
    const gen = bootGeneration;
    const switchSeq = switchSeqRef.current;

    transcriptActionBusyRef.current = true;
    setTranscriptActionBusy(true);
    try {
      const updated = await store.applyThreadRollback(targetThreadId, turnsFromEnd, turnId);
      if (updated.id !== targetThreadId && workModeRetryThreadsRef.current.has(targetThreadId)) {
        workModeRetryThreadsRef.current.delete(targetThreadId);
        workModeRetryThreadsRef.current.add(updated.id);
      }
      if (gen !== bootGeneration || switchSeq !== switchSeqRef.current) return;
      sideChatRegistry.syncReplacedThread(targetThreadId, updated);
      if (store.threadId !== updated.id) return;
      void refreshThreads(gen);
      transcriptActionBusyRef.current = false;
      setTranscriptActionBusy(false);
      const draftText =
        promptText ||
        (forwardedInputs
          ? forwardedInputs
              .map((part) => (part.type === "text" ? part.text : ""))
              .filter(Boolean)
              .join("\n")
          : "");
      populateComposerDraft(draftText, true);
      if (hasNonTextInputs) {
        store.pushError(
          "Your text was restored, but attached files or images must be re-attached before sending.",
        );
      }
    } catch (err) {
      if (gen === bootGeneration && !isStoreDead()) {
        store.pushError(errorMessage(err));
      }
    } finally {
      if (gen === bootGeneration) {
        transcriptActionBusyRef.current = false;
        setTranscriptActionBusy(false);
      }
    }
  };

  const handleRetryTurn = async ({
    turnId,
    turnsFromEnd,
    promptText,
    promptInputs,
  }: {
    turnId: string;
    turnsFromEnd: number;
    promptText: string;
    promptInputs?: UserInput[];
  }) => {
    const trimmed = promptText.trim();
    const forwardedInputs =
      Array.isArray(promptInputs) && promptInputs.length > 0 ? promptInputs : null;
    if (!trimmed && !forwardedInputs) return;
    if (transcriptActionBusyRef.current || forkInFlightRef.current || switching) return;
    const targetThreadId = store.threadId;
    if (!targetThreadId || !store.isConnected) return;
    if (store.isRollbackInFlight(targetThreadId)) {
      store.pushError("A rollback is already in progress for this thread.");
      return;
    }
    if (store.isThreadRunning(targetThreadId) || store.isTurnDispatchPending(targetThreadId)) {
      store.pushError("Finish or stop the active turn before retrying.");
      return;
    }
    const gen = bootGeneration;
    const switchSeq = switchSeqRef.current;

    transcriptActionBusyRef.current = true;
    setTranscriptActionBusy(true);
    let rollbackSucceeded = false;
    let dispatchPendingSet = false;
    let effectiveThreadId = targetThreadId;
    try {
      const updated = await store.applyThreadRollback(targetThreadId, turnsFromEnd, turnId);
      effectiveThreadId = updated.id;
      if (
        effectiveThreadId !== targetThreadId &&
        workModeRetryThreadsRef.current.has(targetThreadId)
      ) {
        workModeRetryThreadsRef.current.delete(targetThreadId);
        workModeRetryThreadsRef.current.add(effectiveThreadId);
      }
      rollbackSucceeded = true;
      sideChatRegistry.syncReplacedThread(targetThreadId, updated);
      if (
        gen !== bootGeneration ||
        switchSeq !== switchSeqRef.current ||
        store.threadId !== effectiveThreadId ||
        !store.isConnected
      ) {
        return;
      }

      const sendingMode: ModeKind = store.collaborationMode;
      const retryIsWorkMode = getAppearanceSnapshot().interfaceMode === "work";
      const needExplicitMode =
        retryIsWorkMode ||
        sendingMode === "plan" ||
        store.needsDefaultCollaborationModeReset(effectiveThreadId) ||
        workModeRetryThreadsRef.current.has(effectiveThreadId);
      const effectiveModelId = store.model ?? store.provider?.model ?? null;
      const fallbackModelId = store.provider
        ? (store.routerModels[0]?.id ?? null)
        : (store.models.find((entry) => entry.isDefault)?.id ?? store.models[0]?.id ?? null);
      const collaborationModePayload = needExplicitMode
        ? buildRetryCollaborationMode(
            sendingMode,
            store.collaborationModes,
            effectiveModelId,
            store.effort,
            fallbackModelId,
            retryIsWorkMode,
          )
        : undefined;

      const completionSeqAtStart = store.getThreadCompletionSeq(effectiveThreadId);
      store.setTurnDispatchPending(effectiveThreadId, true);
      dispatchPendingSet = true;
      const clientUserMessageId = createClientUserMessageId();
      const retryInput: UserInput[] = forwardedInputs
        ? [...forwardedInputs]
        : [textInput(trimmed)];
      store.addOptimisticUserMessage({
        threadId: effectiveThreadId,
        clientId: clientUserMessageId,
        content: retryInput,
        turnId: null,
      });

      try {
        await startTurn({
          threadId: effectiveThreadId,
          clientUserMessageId,
          cwd: store.cwd.trim() || undefined,
          input: retryInput,
          ...(collaborationModePayload
            ? { collaborationMode: collaborationModePayload }
            : {
                ...(effectiveModelId ? { model: effectiveModelId } : {}),
                ...(store.effort ? { effort: store.effort } : {}),
              }),
        });
      } catch (startErr) {
        store.removeOptimisticUserMessage(clientUserMessageId, effectiveThreadId);
        throw startErr;
      }
      if (
        gen === bootGeneration &&
        (store.threadId === effectiveThreadId ||
          store.threads.some((entry) => entry.id === effectiveThreadId))
      ) {
        if (retryIsWorkMode) {
          workModeRetryThreadsRef.current.add(effectiveThreadId);
        } else {
          workModeRetryThreadsRef.current.delete(effectiveThreadId);
        }
        if (needExplicitMode) {
          store.markCollaborationModeSent(effectiveThreadId, sendingMode, retryIsWorkMode);
        }
      }

      const alreadyCompleted =
        store.getThreadCompletionSeq(effectiveThreadId) > completionSeqAtStart;
      if (alreadyCompleted || store.isThreadRunning(effectiveThreadId)) {
        store.setTurnDispatchPending(effectiveThreadId, false);
        dispatchPendingSet = false;
      } else if (gen === bootGeneration) {
        window.setTimeout(() => {
          if (
            gen === bootGeneration &&
            !store.isThreadRunning(effectiveThreadId) &&
            store.getThreadCompletionSeq(effectiveThreadId) === completionSeqAtStart
          ) {
            store.setTurnDispatchPending(effectiveThreadId, false);
          }
        }, 2500);
      }

      if (gen === bootGeneration && switchSeq === switchSeqRef.current) {
        void refreshThreads(gen);
      }
    } catch (err) {
      if (dispatchPendingSet && gen === bootGeneration) {
        store.setTurnDispatchPending(effectiveThreadId, false);
      }
      if (gen === bootGeneration) {
        if (rollbackSucceeded && store.threadId === effectiveThreadId) {
          transcriptActionBusyRef.current = false;
          setTranscriptActionBusy(false);
          const hasNonTextInputs = Boolean(
            forwardedInputs?.some((part) => part.type !== "text"),
          );
          const draftText =
            promptText ||
            (forwardedInputs
              ? forwardedInputs
                  .map((part) => (part.type === "text" ? part.text : ""))
                  .filter(Boolean)
                  .join("\n")
              : "");
          populateComposerDraft(draftText, true);
          if (hasNonTextInputs) {
            store.pushError(
              draftText
                ? "Your prompt text was restored, but attached files or images must be re-attached before retrying."
                : "Retry failed; attached files or images must be re-attached before retrying.",
            );
          }
        }
        if (!isStoreDead()) {
          store.pushError(errorMessage(err));
        }
      }
    } finally {
      if (gen === bootGeneration) {
        transcriptActionBusyRef.current = false;
        setTranscriptActionBusy(false);
      }
    }
  };

  const handleOpenFileEvent = (
    rawPath: unknown,
    options?: { edit?: unknown; cwd?: unknown },
  ) => {
    if (typeof rawPath !== "string") return;
    if (rawPath.includes("\0") || CONTROL_CHARS_RE.test(rawPath)) {
      store.pushError("File path cannot contain NUL bytes or control characters.");
      return;
    }
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    try {
      const isAbsolute =
        trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(trimmed);
      let resolvedPath = trimmed;
      if (isAbsolute) {
        if (trimmed.split(/[\\/]/).includes("..")) {
          throw new Error("Refusing to open file path with '..' traversal segments.");
        }
      } else {
        const detailCwd =
          typeof options?.cwd === "string" ? options.cwd.trim() : "";
        const root =
          detailCwd || store.cwd.trim() || activeWorkspaceRef.current?.trim() || "";
        if (!root) {
          throw new Error("Open a workspace before opening relative file paths.");
        }
        resolvedPath = resolveRepoFilePath(root, trimmed);
      }
      openFilePreviewTab(resolvedPath, {
        edit: options?.edit === true && getAppearanceSnapshot().interfaceMode !== "work",
      });
    } catch (err) {
      store.pushError(errorMessage(err));
    }
  };

  const isModalOpen = () =>
    settingsOpenRef.current ||
    commandPaletteOpenRef.current ||
    createProjectOpenRef.current ||
    reviewOpenRef.current ||
    hooksOpenRef.current ||
    memoriesOpenRef.current ||
    shareOpenRef.current ||
    remoteControlOpenRef.current ||
    mcpInspectorOpenRef.current ||
    autoUpdateOpenRef.current ||
    store.serverRequests.length > 0 ||
    document.querySelector("dialog[open], :not(dialog)[aria-modal='true']") !== null;

  const isInlineRenameFocused = (target?: EventTarget | null) => {
    const renameSelector = ".thread-list-rename-input, .thread-list__rename-input";
    const targetEl = target instanceof Element ? target : null;
    const activeEl =
      document.activeElement instanceof Element ? document.activeElement : null;
    return Boolean(
      targetEl?.closest(renameSelector) || activeEl?.closest(renameSelector),
    );
  };

  const handleThreadRemoved = (id: string, wasActive: boolean) => {
    workModeRetryThreadsRef.current.delete(id);
    closeSideChatTabsForThread(id);
    const cancelledPendingSwitch = pendingThreadIdRef.current === id;
    pruneHistoryThread(id);
    // Removing the open thread (or the only pending switch after the active
    // thread was already cleared) must move the UI to a fresh chat once.
    if (
      !suppressAutoThreadRecoveryRef.current &&
      (wasActive || cancelledPendingSwitch) &&
      !store.threadId &&
      pendingThreadIdRef.current === null &&
      !isStartChatInFlight() &&
      store.isConnected
    ) {
      if (activeWorkspaceRef.current) {
        void startChatIn(activeWorkspaceRef.current);
      } else {
        void startChatIn(engineDefaultCwdRef.current || store.cwd, { remember: false });
      }
    }
  };

  const openNewChat = () => {
    setView("chat");
    setSplitExpanded(false);
    return newThread();
  };

  // Native menu events (see src-tauri/src/menu.rs). The listener is optional:
  // in a plain browser the import fails and the app keeps working.
  const actions = useRef({
    newThread: openNewChat,
    openTasks: () => {
      setSplitExpanded(false);
      setView("tasks");
    },
    openSettings: (tab?: SettingsTabKey) => openSettings(tab),
    openReview: openReviewDialog,
    openDiff: () => openGitDiffTab({ scope: "head" }),
    openHooks: openHooksDialog,
    openMemories: openMemoriesDialog,
    openShare: openShareDialog,
    openRemoteControl: openRemoteControlDialog,
    openMcpInspector: openMcpInspectorDialog,
    openAutoUpdate: openAutoUpdateDialog,
    openCommandPalette,
    closeCommandPalette,
    openTranscriptSearch,
    toggleDarkMode: handleToggleDarkMode,
    forkCurrentThread,
    dismissModalsForNavigation,
    toggleSidebar: () => setSidebarOpen((open) => !open),
    togglePanel: toggleRightPanel,
    reload: () => window.location.reload(),
  });
  const onThreadRemovedRef = useRef(handleThreadRemoved);
  const openExternalFileEventRef = useRef(handleOpenFileEvent);
  useLayoutEffect(() => {
    actions.current = {
      newThread: openNewChat,
      openTasks: () => {
        setSplitExpanded(false);
        setView("tasks");
      },
      openSettings: (tab?: SettingsTabKey) => openSettings(tab),
      openReview: openReviewDialog,
      openDiff: () => openGitDiffTab({ scope: "head" }),
      openHooks: openHooksDialog,
      openMemories: openMemoriesDialog,
      openShare: openShareDialog,
      openRemoteControl: openRemoteControlDialog,
      openMcpInspector: openMcpInspectorDialog,
      openAutoUpdate: openAutoUpdateDialog,
      openCommandPalette,
      closeCommandPalette,
      openTranscriptSearch,
      toggleDarkMode: handleToggleDarkMode,
      forkCurrentThread,
      dismissModalsForNavigation,
      toggleSidebar: () => setSidebarOpen((open) => !open),
      togglePanel: toggleRightPanel,
      reload: () => window.location.reload(),
    };
    isModalOpenRef.current = isModalOpen;
    onThreadRemovedRef.current = handleThreadRemoved;
    openExternalFileEventRef.current = handleOpenFileEvent;
  });

  useEffect(
    () =>
      store.subscribeThreadRemoved((id, wasActive) =>
        onThreadRemovedRef.current(id, wasActive),
      ),
    [],
  );

  // Slash commands dispatch a DOM event instead of importing shell state, so
  // the palette stays a dumb presentational list.
  useEffect(() => {
    const onCommand = (event: Event) => {
      const name = (event as CustomEvent<{ name?: unknown }>).detail?.name;
      switch (name) {
        case "new":
          void actions.current.newThread();
          break;
        case "fork":
          if (getAppearanceSnapshot().interfaceMode === "work") break;
          actions.current.forkCurrentThread();
          break;
        case "review":
          if (getAppearanceSnapshot().interfaceMode === "work") break;
          actions.current.openReview();
          break;
        case "diff":
          if (getAppearanceSnapshot().interfaceMode === "work") break;
          actions.current.openDiff();
          break;
        case "memories":
          actions.current.openMemories();
          break;
        case "hooks":
          if (getAppearanceSnapshot().interfaceMode === "work") break;
          actions.current.openHooks();
          break;
        case "share":
          actions.current.openShare();
          break;
        case "remote":
          if (getAppearanceSnapshot().interfaceMode === "work") break;
          actions.current.openRemoteControl();
          break;
        case "mcp":
          if (getAppearanceSnapshot().interfaceMode === "work") break;
          actions.current.openMcpInspector();
          break;
        case "skills-settings":
          // Dispatched by InlineMentionPalette's "Browse all skills…" action.
          actions.current.openSettings("plugins");
          break;
        case "model":
          actions.current.openSettings("model");
          break;
        case "approvals":
        case "security":
          actions.current.openSettings("permissions");
          break;
        case "status":
        case "settings":
          actions.current.openSettings("general");
          break;
        case "config":
          if (getAppearanceSnapshot().interfaceMode === "work") break;
          actions.current.openSettings("config");
          break;
        case "experimental":
          if (getAppearanceSnapshot().interfaceMode === "work") break;
          actions.current.openSettings("experimental");
          break;
        case "theme":
          actions.current.toggleDarkMode();
          break;
        case "command-palette":
          actions.current.openCommandPalette();
          break;
        case "update":
        case "check-updates":
          actions.current.openAutoUpdate();
          break;
        default:
          break;
      }
    };
    window.addEventListener("codex:command", onCommand);
    return () => window.removeEventListener("codex:command", onCommand);
  }, []);

  useEffect(() => {
    const onOpenFile = (event: Event) => {
      const detail = (
        event as CustomEvent<{ path?: unknown; edit?: unknown; cwd?: unknown } | null>
      ).detail;
      openExternalFileEventRef.current(detail?.path, {
        edit: detail?.edit,
        cwd: detail?.cwd,
      });
    };
    window.addEventListener("codex:open-file", onOpenFile);
    return () => window.removeEventListener("codex:open-file", onOpenFile);
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (hasLocalAppearanceOverride()) {
      void desktopSetKeepInMenuBar(getAppearance().keepInMenuBar).catch(() => {});
      return undefined;
    }
    void desktopTrayStatus()
      .then((status) => {
        if (cancelled) return;
        if (typeof status?.keepInMenuBar === "boolean") {
          updateAppearance(
            { keepInMenuBar: status.keepInMenuBar },
            { persistRemote: false, localOverride: false },
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const offs: Array<() => void> = [];
    void (async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        const bind = async (event: string, run: () => void) => {
          if (cancelled) return;
          const off = await listen(event, () => run());
          if (cancelled) off();
          else offs.push(off);
        };
        await bind("desktop://new-chat", () => {
          if (store.serverRequests.length > 0) return;
          actions.current.dismissModalsForNavigation();
          void actions.current.newThread();
        });
        await bind("desktop://open-tasks", () => {
          if (store.serverRequests.length > 0) return;
          actions.current.dismissModalsForNavigation();
          actions.current.openTasks();
        });
        await bind("desktop://settings", () => {
          if (store.serverRequests.length > 0) return;
          actions.current.dismissModalsForNavigation();
          actions.current.openSettings();
        });
        await bind("desktop://check-updates", () => {
          if (store.serverRequests.length > 0) return;
          actions.current.dismissModalsForNavigation();
          actions.current.openAutoUpdate();
        });
        await bind("desktop://about", () => {
          if (store.serverRequests.length > 0) return;
          actions.current.dismissModalsForNavigation();
          actions.current.openSettings("about");
        });
        await bind("desktop://toggle-sidebar", () => {
          if (isModalOpen() || isInlineRenameFocused()) return;
          actions.current.toggleSidebar();
        });
        await bind("desktop://toggle-panel", () => {
          if (isModalOpen()) return;
          actions.current.togglePanel();
        });
        await bind("desktop://reload", () => {
          if (isModalOpen()) return;
          actions.current.reload();
        });
      } catch {
        // Not running inside Tauri (or the menu plugin is unavailable).
      }
    })();
    return () => {
      cancelled = true;
      for (const off of offs) off();
    };
  }, []);

  // Global webview shortcuts matching src-tauri/src/menu.rs accelerators so
  // plain browser/Playwright runs and custom-chrome windows work identically.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const key = event.key.toLowerCase();
      const isMac = isMacPlatform();
      const cmdOrCtrl = isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
      if (!cmdOrCtrl || event.altKey || event.repeat) return;
      if (key === "e" && event.shiftKey) {
        if (isModalOpen() || !store.threadId) return;
        event.preventDefault();
        actions.current.openShare();
        return;
      }
      if (key === "k" && !event.shiftKey) {
        if (commandPaletteOpenRef.current) {
          if (store.serverRequests.length > 0) return;
          event.preventDefault();
          actions.current.closeCommandPalette();
          return;
        }
        if (isModalOpen()) return;
        event.preventDefault();
        actions.current.openCommandPalette();
        return;
      }

      if (isModalOpen()) return;

      const inThreadRenameInput = isInlineRenameFocused(event.target);

      if (key === "n" && !event.shiftKey) {
        event.preventDefault();
        void actions.current.newThread();
      } else if (key === "f" && !event.shiftKey) {
        if (
          effectiveViewRef.current !== "chat" ||
          !store.threadId ||
          chatSectionRef.current?.hidden
        ) {
          return;
        }
        const targetEl = event.target instanceof Element ? event.target : null;
        const activeEl =
          document.activeElement instanceof Element ? document.activeElement : null;
        const nativeFindSelector =
          ".cm-editor, .xterm, [data-native-find], .preview-editor, .preview-editor__textarea, .file-editor, .code-editor, .side-chat, .app-browser";
        if (
          targetEl?.closest(nativeFindSelector) ||
          activeEl?.closest(nativeFindSelector)
        ) {
          return;
        }
        event.preventDefault();
        actions.current.openTranscriptSearch();
      } else if (key === "b" && event.shiftKey) {
        event.preventDefault();
        actions.current.togglePanel();
      } else if (key === "b" && !event.shiftKey) {
        if (inThreadRenameInput) return;
        event.preventDefault();
        actions.current.toggleSidebar();
      } else if (key === "d" && event.shiftKey) {
        event.preventDefault();
        actions.current.toggleDarkMode();
      } else if ((event.key === "=" && !event.shiftKey) || event.key === "+") {
        event.preventDefault();
        stepFontScale(1);
      } else if (event.key === "-" && !event.shiftKey) {
        event.preventDefault();
        stepFontScale(-1);
      } else if (event.key === "0" && !event.shiftKey) {
        event.preventDefault();
        stepFontScale(0);
      } else if (event.key === "," && !event.shiftKey) {
        event.preventDefault();
        actions.current.openSettings();
      } else if (key === "r" && !event.shiftKey) {
        event.preventDefault();
        actions.current.reload();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // The newest error wins: a stale boot error must not mask a live failure.
  // A quota failure is already explained by UsageLimitCard; a second red banner is redundant.
  const error = (store.quotaExhausted && !(store.connection === "dead") ? "" : store.errorText) || bootError;
  const isDead = store.connection === "dead";

  const activeThread = store.threads.find((thread) => thread.id === store.threadId) ?? null;
  const title =
    activeThread?.name?.trim() || activeThread?.preview?.trim() || "New chat";

  const selectedModel = store.models.find((entry) => entry.id === store.model) ?? null;
  const efforts = store.provider
    ? ROUTER_REASONING_EFFORTS
    : selectedModel
      ? reasoningEffortsFor(selectedModel)
      : [];

  // Under a pinned provider the engine's catalogue is meaningless, so the
  // picker shows the one model that provider actually runs and stays locked.
  const provider = store.provider;
  // The locked option must be the same id the trigger receives, otherwise the
  // picker shows "Select model" with nothing checked under a pinned provider.
  const pinnedModelId = store.model ?? provider?.model ?? "default";
  const routerOptions = useMemo(
    () =>
      store.routerModels.map((entry) => {
        const ctx = resolveRouterModelContextWindow(entry.id, entry.contextLength);
        return {
          id: entry.id,
          label: entry.id,
          provider: provider?.name || provider?.id,
          description:
            [
              entry.ownedBy ? `by ${entry.ownedBy}` : null,
              ctx ? `${formatTokens(ctx)} context` : null,
            ]
              .filter(Boolean)
              .join(" · ") || undefined,
        };
      }),
    [store.routerModels, provider?.name, provider?.id],
  );
  const modelOptions = useMemo(
    () =>
      provider
        ? routerOptions.length > 0
          ? routerOptions
          : [
              {
                id: pinnedModelId,
                label: store.model ?? provider.model ?? "provider default",
                provider: provider.name || provider.id,
                description: "Pinned by the desktop provider config",
              },
            ]
        : store.models.map((entry) => ({
            id: entry.id,
            label: entry.displayName || entry.model || entry.id,
            description: entry.description || undefined,
          })),
    [provider, routerOptions, pinnedModelId, store.model, store.models],
  );

  const profileOptions = useMemo(
    () => toPermissionPickerOptions(store.permissionProfiles),
    [store.permissionProfiles],
  );

  const outputs = useMemo(() => outputsOf(store.items), [store.items]);
  const sources = useMemo(() => sourcesOf(store.items), [store.items]);
  // Workspaces that earn a row in the sidebar: the active one, the folders the
  // user picked (a folder with no chats yet would otherwise vanish), the
  // engine's folder, and every folder that already has chats. The joined form
  // is the identity the project lookup keys on, so streaming deltas — which bump
  // `revision` on every token — do not re-run the resolution.
  const hiddenSet = useMemo(
    () => new Set(hiddenWorkspaces),
    [hiddenWorkspaces],
  );
  const workspaceSignature = useMemo(() => {
    const liveKeys = new Set(
      store.threads
        .map((t) => (typeof t.cwd === "string" ? workspaceKey(t.cwd) : ""))
        .filter(Boolean),
    );
    return mergeWorkspaces([
      activeWorkspace,
      ...pickedWorkspaces,
      store.cwd,
      ...store.threads.map((thread) => thread.cwd),
    ])
      .filter((path) => {
        const key = workspaceKey(path);
        return !key || liveKeys.has(key) || !hiddenSet.has(key);
      })
      .join("\n");
  }, [activeWorkspace, pickedWorkspaces, revision, hiddenSet]);
  const workspaces = useMemo(
    () => (workspaceSignature ? workspaceSignature.split("\n") : []),
    [workspaceSignature],
  );

  useEffect(() => {
    if (workspaces.length === 0) return undefined;
    let cancelled = false;
    void workspaceProjects(workspaces)
      .then((rows) => {
        if (cancelled) return;
        const next: Record<string, string> = {};
        for (const row of rows) {
          if (!row.project) continue;
          const key = workspaceKey(row.path);
          if (key) next[key] = row.project;
        }
        setProjectRoots(next);
      })
      .catch((err: unknown) => {
        // Plain `vite` (outside the Tauri shell) has no such command; the
        // sidebar then falls back to one project per workspace.
        console.warn("workspace_projects failed:", err);
      });
    return () => {
      cancelled = true;
    };
  }, [workspaces]);

  // Sidebar identity per workspace: a user project when one claims the folder,
  // otherwise the repository root Rust resolved.
  const projectInfo = useMemo(
    () => projectRefsFor(workspaces, projectRoots, userProjects),
    [workspaces, projectRoots, userProjects],
  );

  const modelPicker = (
    <ModelPicker
      models={modelOptions}
      selectedModel={provider ? pinnedModelId : store.model}
      effort={store.effort}
      efforts={efforts}
      onSelectModel={(id) => void selectModel(id)}
      onSelectEffort={(next) => void selectEffort(next)}
      // A pinned provider serves exactly one model; switching would send
      // an id that backend does not know.
      disabled={!canEditThread || switching || (!!provider && store.routerModels.length < 2)}
    />
  );

  const permissionPicker = (
    <PermissionPicker
      profiles={profileOptions}
      selectedId={store.permissionProfile}
      onSelect={(id) => void selectPermission(id)}
      disabled={!canEditThread || switching}
    />
  );

  const selectRailSection = (id: RailSectionId) => {
    if (id === "chat") {
      setView("chat");
      setSidebarOpen(true);
      return;
    }
    if (id === "worktrees" && getAppearanceSnapshot().interfaceMode === "work") {
      setView("chat");
      return;
    }
    setView((current) => (current === id ? "chat" : id));
  };

  const tryPromptInChat = (prompt: string) => {
    store.seedComposer(prompt);
    setView("chat");
    setSplitExpanded(false);
    focusComposerOrChat();
  };

  const moreMenuActions: RailMoreActions = {
    onNewChat: () => {
      void openNewChat();
    },
    onNewProject: openNewProject,
    onBrowseWorkspace: () => void browseWorkspace(),
    onOpenSideChat: () => openSideChatTab(),
    onOpenGitDiff: isWorkMode ? undefined : () => openGitDiffTab({ scope: "head" }),
    onOpenTerminal: () => {
      if (getAppearanceSnapshot().interfaceMode === "work") return;
      setView("chat");
      openTerminalTab();
    },
    onOpenBrowser: () => {
      setView("chat");
      openBrowserPreviewTab();
    },
    onToggleRightPanel: toggleRightPanel,
    onOpenSettings: (tab) => openSettings(tab),
    onRestart: restart,
  };

  const dismissError = () => {
    const shouldRestoreFocus = Boolean(
      effectiveView === "chat" &&
        document.activeElement &&
        errorBannerRef.current?.contains(document.activeElement),
    );
    setBootError(null);
    store.clearError();
    if (shouldRestoreFocus) focusComposerOrChat();
  };

  const railPageLabel: Record<Exclude<RailSectionId, "chat">, string> = {
    plugins: "Plugins",
    tasks: "Tasks",
    history: "History",
    worktrees: "Worktrees",
    apps: "Apps",
  };

  const effectiveShareThreadId = shareTargetThreadId ?? store.threadId;
  const shareThread: Thread | null = useMemo(() => {
    if (!effectiveShareThreadId) return null;
    const fromList =
      store.threads.find((entry) => entry.id === effectiveShareThreadId) ?? null;
    if (fromList) return fromList;
    const nowSec = Math.floor(Date.now() / 1000);
    return {
      id: effectiveShareThreadId,
      sessionId: effectiveShareThreadId,
      forkedFromId: null,
      parentThreadId: null,
      preview: "",
      ephemeral: false,
      modelProvider: store.provider?.id ?? "",
      createdAt: nowSec,
      updatedAt: nowSec,
      recencyAt: null,
      status: { type: "idle" },
      path: null,
      cwd: store.cwd,
      cliVersion: "",
      source: "appServer",
      threadSource: null,
      agentNickname: null,
      agentRole: null,
      gitInfo: null,
      name:
        effectiveShareThreadId === activeThread?.id && title !== "New chat"
          ? title
          : null,
      turns: [],
    };
  }, [
    effectiveShareThreadId,
    activeThread?.id,
    store.threads,
    store.provider?.id,
    store.cwd,
    title,
  ]);

  const shortcutMod = isMacPlatform() ? "Cmd" : "Ctrl";
  const paletteActionsRef = useRef({
    openNewChat,
    toggleRightPanel,
    toggleSplit,
    openGitDiffTab,
    openSideChatTab,
    openTerminalTab,
    openBrowserPreviewTab,
    openTranscriptSearch,
    openSettings,
    openAutoUpdateDialog,
    handleToggleDarkMode,
    openReviewDialog,
    openHooksDialog,
    openMemoriesDialog,
    openShareDialog,
    openRemoteControlDialog,
    openMcpInspectorDialog,
    restart,
  });
  paletteActionsRef.current = {
    openNewChat,
    toggleRightPanel,
    toggleSplit,
    openGitDiffTab,
    openSideChatTab,
    openTerminalTab,
    openBrowserPreviewTab,
    openTranscriptSearch,
    openSettings,
    openAutoUpdateDialog,
    handleToggleDarkMode,
    openReviewDialog,
    openHooksDialog,
    openMemoriesDialog,
    openShareDialog,
    openRemoteControlDialog,
    openMcpInspectorDialog,
    restart,
  };
  const commandPaletteItems: CommandPaletteItem[] = useMemo(
    () =>
      buildCommandPaletteItems({
        shortcutMod,
        connected,
        sidebarOpen,
        rightPanelOpen,
        splitOpen,
        isWorkMode,
        threadId: store.threadId,
        appearance: {
          resolvedTheme: appearance.resolvedTheme,
          theme: appearance.theme,
          fontScale: appearance.fontScale,
        },
        actions: {
          openNewChat: () => paletteActionsRef.current.openNewChat(),
          toggleSidebar: () => setSidebarOpen((open) => !open),
          toggleRightPanel: () => paletteActionsRef.current.toggleRightPanel(),
          setChatView: () => setView("chat"),
          toggleSplit: () => paletteActionsRef.current.toggleSplit(),
          openGitDiffTab: (opts) => paletteActionsRef.current.openGitDiffTab(opts),
          openSideChatTab: () => paletteActionsRef.current.openSideChatTab(),
          openTerminalTab: () => paletteActionsRef.current.openTerminalTab(),
          openBrowserPreviewTab: () => paletteActionsRef.current.openBrowserPreviewTab(),
          openTranscriptSearch: () => paletteActionsRef.current.openTranscriptSearch(),
          openSettings: (tab) => paletteActionsRef.current.openSettings(tab),
          openAutoUpdateDialog: () => paletteActionsRef.current.openAutoUpdateDialog(),
          handleToggleDarkMode: () => paletteActionsRef.current.handleToggleDarkMode(),
          setInterfaceMode: (mode) => updateAppearance({ interfaceMode: mode }),
          stepFontScale: (delta) => stepFontScale(delta),
          openReviewDialog: () => paletteActionsRef.current.openReviewDialog(),
          openHooksDialog: () => paletteActionsRef.current.openHooksDialog(),
          openMemoriesDialog: () => paletteActionsRef.current.openMemoriesDialog(),
          openShareDialog: () => paletteActionsRef.current.openShareDialog(),
          openRemoteControlDialog: () => paletteActionsRef.current.openRemoteControlDialog(),
          openMcpInspectorDialog: () => paletteActionsRef.current.openMcpInspectorDialog(),
          restart: () => paletteActionsRef.current.restart(),
        },
      }),
    [
      shortcutMod,
      connected,
      sidebarOpen,
      rightPanelOpen,
      splitOpen,
      isWorkMode,
      appearance.resolvedTheme,
      appearance.theme,
      appearance.fontScale,
      store.threadId,
    ],
  );

  const activeSplitTab = splitTabs.find((tab) => tab.id === activeSplitTabId) ?? null;
  const railInitials =
    accountInitials ??
    deriveInitialsFromText(provider?.name || provider?.id) ??
    "CD";

  return (
    <div className="app-shell">
      <button
        type="button"
        className="skip-to-composer"
        onFocus={() => setSkipToComposerFocused(true)}
        onBlur={() => setSkipToComposerFocused(false)}
        onClick={() => {
          setView("chat");
          setSplitExpanded(false);
          requestAnimationFrame(() => {
            const input = document.getElementById("composer-input");
            if (input instanceof HTMLElement) {
              input.focus();
            } else {
              focusComposerOrChat();
            }
          });
        }}
        style={
          skipToComposerFocused
            ? {
                position: "fixed",
                left: "12px",
                top: "10px",
                zIndex: 1000,
                padding: "6px 12px",
                borderRadius: "8px",
                border: "1px solid var(--accent, var(--border))",
                background: "var(--surface-elevated, var(--bg))",
                color: "var(--text-primary)",
                fontSize: "var(--text-sm, 13px)",
                fontWeight: 500,
                boxShadow: "0 4px 14px rgba(0, 0, 0, 0.22)",
                cursor: "pointer",
              }
            : {
                position: "fixed",
                left: "-9999px",
                top: "8px",
                width: "1px",
                height: "1px",
                overflow: "hidden",
                opacity: 0,
              }
        }
      >
        Skip to message input
      </button>
      <WindowBar
        sidebarOpen={sidebarOpen}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        rightPanelOpen={rightPanelOpen}
        splitOpen={splitOpen}
        darkMode={appearance.resolvedTheme === "dark"}
        isWorkMode={isWorkMode}
        onToggleSidebar={() => setSidebarOpen((open) => !open)}
        onGoBack={() => void goBack()}
        onGoForward={() => void goForward()}
        onNewChat={() => {
          void openNewChat();
        }}
        onExportConversation={() => openShareDialog()}
        canExportConversation={Boolean(store.threadId)}
        onOpenSettings={() => openSettings()}
        onCheckForUpdates={openAutoUpdateDialog}
        onOpenAbout={() => openSettings("about")}
        onRestart={restart}
        onToggleRightPanel={toggleRightPanel}
        onToggleSplit={toggleSplit}
        onReload={() => window.location.reload()}
        onOpenCommandPalette={openCommandPalette}
        onToggleDarkMode={handleToggleDarkMode}
        onZoomIn={() => stepFontScale(1)}
        onZoomOut={() => stepFontScale(-1)}
        onResetZoom={() => stepFontScale(0)}
      />

      <div className="app-body">
        <IconRail
          active={effectiveView}
          splitOpen={splitOpen}
          tasksBadgeCount={runningTaskIds.size}
          moreMenuActions={moreMenuActions}
          interfaceMode={appearance.interfaceMode}
          initials={railInitials}
          onSelect={selectRailSection}
          onToggleSplit={toggleSplit}
          onOpenSettings={() => openSettings()}
          onOpenAutoUpdate={openAutoUpdateDialog}
          updateAvailable={Boolean(updateCheckResult?.updateAvailable)}
          updateStatus={updateStatus}
          updateVersion={updateCheckResult?.tag ?? null}
        />

        {sidebarOpen && (
          <aside className="app-sidebar">
            <ThreadList
              threads={store.threads}
              activeThreadId={store.threadId}
              loading={store.threadsLoading || switching}
              onSelect={(id) => {
                setView("chat");
                setSplitExpanded(false);
                void selectThread(id);
              }}
              onNew={() => {
                void openNewChat();
              }}
              onOpenInSideChat={(id) => {
                const entry = store.threads.find((t) => t.id === id);
                openSideChatTab({
                  threadId: id,
                  title: entry?.name?.trim() || entry?.preview?.trim() || "Side chat",
                  cwd: entry?.cwd,
                });
              }}
              onRename={(id, name) => void rename(id, name)}
              onArchive={(id) => void archive(id)}
              onDelete={(id) => void remove(id)}
              onRenameProject={renameProject}
              onArchiveProject={(projectKey, paths) => {
                void settleWorkspaceGroupRemoval({
                  mode: "archive",
                  projectKey,
                  paths,
                });
              }}
              onDeleteProject={(projectKey, paths) => {
                void settleWorkspaceGroupRemoval({
                  mode: "delete",
                  projectKey,
                  paths,
                });
              }}
              onArchiveWorkspace={(path) => {
                void settleWorkspaceGroupRemoval({
                  mode: "archive",
                  projectKey: "",
                  paths: [path],
                });
              }}
              onDeleteWorkspace={(path) => {
                void settleWorkspaceGroupRemoval({
                  mode: "delete",
                  projectKey: "",
                  paths: [path],
                });
              }}
              workspaces={workspaces}
              projectInfo={projectInfo}
              activeWorkspace={activeWorkspace}
              onActivateWorkspace={chooseWorkspace}
              onNewChatIn={newChatIn}
              onNewProject={openNewProject}
              hasMoreThreads={Boolean(threadsNextCursor)}
              loadingMoreThreads={loadingMoreThreads}
              onLoadMoreThreads={() => void loadMoreThreads()}
            />
          </aside>
        )}

        {effectiveView !== "chat" && (
          <main
            className={`app-main app-main--${effectiveView}`}
            aria-label={railPageLabel[effectiveView]}
          >
            {error && (
              <ErrorBanner
                message={error}
                severity={isDead ? "fatal" : "error"}
                onDismiss={isDead ? undefined : dismissError}
                onRestart={isDead ? restart : undefined}
              />
            )}
            <Suspense fallback={<div className="lazy-pane-fallback" role="status">Loading…</div>}>
              {effectiveView === "plugins" ? (
                <PluginsPage
                  cwd={store.cwd}
                  onExit={() => setView("chat")}
                  onTryPrompt={tryPromptInChat}
                />
              ) : effectiveView === "tasks" ? (
                <TasksPage
                  connected={connected}
                  cwd={store.cwd}
                  activeThreadId={store.threadId}
                  threads={store.threads}
                  workspaces={workspaces}
                  automations={automations}
                  runningTaskIds={runningTaskIds}
                  onCreateAutomation={createAutomation}
                  onUpdateAutomation={updateAutomation}
                  onToggleAutomation={toggleAutomation}
                  onRunAutomation={(id) => void runAutomationTask(id)}
                  onDeleteAutomation={deleteAutomation}
                  onOpenThread={(threadId) => {
                    setView("chat");
                    setSplitExpanded(false);
                    void selectThread(threadId);
                  }}
                  onExit={() => setView("chat")}
                />
              ) : effectiveView === "history" ? (
                <HistoryPage
                  connected={connected}
                  activeThreadId={store.threadId}
                  workspaces={workspaces}
                  onOpenThread={async (threadId) => {
                    const outcome = await selectThread(threadId);
                    if (outcome === "ok") setView("chat");
                  }}
                  onOpenInSideChat={(id) => {
                    const entry = store.threads.find((t) => t.id === id);
                    openSideChatTab({
                      threadId: id,
                      title: entry?.name?.trim() || entry?.preview?.trim() || "Side chat",
                      cwd: entry?.cwd,
                    });
                  }}
                  onArchiveThread={(id) => archive(id, true)}
                  onUnarchiveThread={(id) => unarchive(id, true)}
                  onForkThread={(id) => fork(id, false)}
                  onDeleteThread={(id) => remove(id, true)}
                  onExit={() => setView("chat")}
                />
              ) : effectiveView === "worktrees" ? (
                <WorktreesPage
                  connected={connected}
                  cwd={store.cwd}
                  activeWorkspace={activeWorkspace}
                  workspaces={workspaces}
                  threads={store.threads}
                  onActivateWorkspace={chooseWorkspace}
                  onRemovedWorkspace={(removedPath, fallbackPath) => {
                    const wasActive = isSameOrSubpath(activeWorkspaceRef.current, removedPath);
                    setPickedWorkspaces((prev) => {
                      const filtered = prev.filter((p) => !isSameOrSubpath(p, removedPath));
                      const next =
                        wasActive && fallbackPath
                          ? mergeWorkspaces([fallbackPath, ...filtered])
                          : filtered;
                      saveWorkspaces(next);
                      return next;
                    });
                    if (wasActive) {
                      workspaceSeqRef.current += 1;
                      activeWorkspaceRef.current = fallbackPath;
                      setActiveWorkspace(fallbackPath);
                      saveActiveWorkspace(fallbackPath);
                    }
                    if (isSameOrSubpath(store.cwd, removedPath) && fallbackPath) {
                      store.setCwd(fallbackPath);
                    }
                    sideChatRegistry.updateCwdForRemovedPath(
                      removedPath,
                      fallbackPath,
                      isSameOrSubpath,
                    );
                    if (fallbackPath) {
                      const currentTabs = splitTabsRef.current;
                      let sideChatCwdChanged = false;
                      const updatedTabs = currentTabs.map((tab) => {
                        if (
                          tab.kind === "sideChat" &&
                          isSameOrSubpath(tab.cwd, removedPath) &&
                          tab.cwd !== fallbackPath
                        ) {
                          sideChatCwdChanged = true;
                          return { ...tab, cwd: fallbackPath };
                        }
                        return tab;
                      });
                      if (sideChatCwdChanged) {
                        splitTabsRef.current = updatedTabs;
                        setSplitTabs(updatedTabs);
                      }
                    }
                    pruneSplitTabsInPath(removedPath);
                  }}
                  onNewChatIn={(path) => {
                    setView("chat");
                    newChatIn(path);
                  }}
                  onOpenTerminalIn={(path) => {
                    setView("chat");
                    openTerminalTab(path);
                  }}
                  onBrowseWorkspace={() => void browseWorkspace()}
                  onPickFolder={pickFolder}
                  onOpenThread={(threadId) => {
                    setView("chat");
                    setSplitExpanded(false);
                    void selectThread(threadId);
                  }}
                  onExit={() => setView("chat")}
                />
              ) : (
                <AppsPage
                  connected={connected}
                  codexHome={store.engine?.codexHome?.trim() ?? ""}
                  hasProvider={Boolean(store.provider)}
                  interfaceMode={appearance.interfaceMode}
                  onTryPrompt={tryPromptInChat}
                  onOpenSettings={(tab) => openSettings(tab)}
                  onLaunchSideChat={() => openSideChatTab()}
                  onLaunchGitDiff={
                    isWorkMode ? undefined : () => openGitDiffTab({ scope: "head" })
                  }
                  onOpenRemoteControl={isWorkMode ? undefined : openRemoteControlDialog}
                  onLaunchTerminal={() => {
                    if (getAppearanceSnapshot().interfaceMode === "work") return;
                    setView("chat");
                    openTerminalTab();
                  }}
                  onLaunchBrowser={() => {
                    setView("chat");
                    openBrowserPreviewTab();
                  }}
                  onLaunchFiles={() => {
                    setView("chat");
                    openLauncherTab();
                  }}
                  onExit={() => setView("chat")}
                />
              )}
            </Suspense>
          </main>
        )}

        <main className="app-main" hidden={effectiveView !== "chat"}>
          {isOffline && effectiveView === "chat" && (
            <div
              role="status"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "12px",
                padding: "8px 14px",
                margin: "8px 16px 0",
                borderRadius: "8px",
                border: "1px solid var(--border)",
                background: "var(--surface-elevated, var(--surface))",
                color: "var(--text-primary)",
                fontSize: "var(--text-sm, 13px)",
              }}
            >
              <span>Network offline — router requests may fail until connection returns.</span>
            </div>
          )}
          {workModeUndoSnapshot && isWorkMode && effectiveView === "chat" && (() => {
            const closedCount = workModeUndoSnapshot.tabs.filter(
              (t) => t.kind === "gitDiff" || t.kind === "terminal",
            ).length;
            return (
              <div
                role="status"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: "10px",
                  padding: "8px 14px",
                  margin: "8px 16px 0",
                  borderRadius: "8px",
                  border: "1px solid var(--border)",
                  background: "var(--surface-elevated, var(--surface))",
                  color: "var(--text-primary)",
                  fontSize: "var(--text-sm, 13px)",
                }}
              >
                <span>
                  {`Closed ${closedCount} developer tab${closedCount === 1 ? "" : "s"} (Terminal / Git diff) in Work mode.`}
                </span>
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <button
                    type="button"
                    onClick={() => {
                      const snap = workModeUndoSnapshot;
                      setWorkModeUndoSnapshot(null);
                      updateAppearance({ interfaceMode: "code" });
                      const snapIds = new Set(snap.tabs.map((t) => t.id));
                      const restoredTabs = [
                        ...snap.tabs,
                        ...splitTabsRef.current.filter((t) => !snapIds.has(t.id)),
                      ];
                      const targetActiveId = restoredTabs.some((t) => t.id === snap.activeTabId)
                        ? snap.activeTabId
                        : restoredTabs.some((t) => t.id === activeSplitTabIdRef.current)
                          ? activeSplitTabIdRef.current
                          : (restoredTabs[0]?.id ?? "");
                      commitSplitState(restoredTabs, targetActiveId);
                      if (snap.splitOpen || restoredTabs.length > 0) {
                        splitOpenRef.current = true;
                        setSplitOpen(true);
                      }
                    }}
                    style={{
                      padding: "4px 10px",
                      borderRadius: "6px",
                      border: "1px solid var(--border)",
                      background: "var(--bg)",
                      color: "var(--text-primary)",
                      fontSize: "var(--text-xs, 12px)",
                      fontWeight: 500,
                      cursor: "pointer",
                    }}
                  >
                    Undo
                  </button>
                  <button
                    type="button"
                    onClick={() => setWorkModeUndoSnapshot(null)}
                    style={{
                      padding: "4px 8px",
                      borderRadius: "6px",
                      border: "1px solid transparent",
                      background: "transparent",
                      color: "var(--text-secondary)",
                      fontSize: "var(--text-xs, 12px)",
                      cursor: "pointer",
                    }}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            );
          })()}
          {error && effectiveView === "chat" && (
            <div ref={errorBannerRef}>
              <ErrorBanner
                message={error}
                severity={isDead ? "fatal" : "error"}
                // A fatal banner must not leave the app in a dead, unexplainable
                // state, so dismissal is only offered for recoverable errors.
                onDismiss={isDead ? undefined : dismissError}
                onRestart={isDead ? restart : undefined}
              />
            </div>
          )}

          <div className="app-workspace">
            <div className="app-center">
              <div className="app-panes">
                <section
                  className="app-chat"
                  aria-label="Conversation"
                  tabIndex={-1}
                  ref={chatSectionRef}
                  hidden={Boolean(splitOpen && splitExpanded)}
                >
                  <TopBar
                    title={title}
                    quietTitle={store.items.length === 0 && title === "New chat"}
                    connected={connected}
                    providerName={provider?.name ?? null}
                    rightPanelOpen={rightPanelOpen}
                    splitOpen={splitOpen}
                    hideSplitButton={splitOpen}
                    isWorkMode={isWorkMode}
                    onToggleRightPanel={toggleRightPanel}
                    onToggleSplit={toggleSplit}
                    onOpenSettings={() => openSettings()}
                    onOpenAbout={() => openSettings("about")}
                    onRestart={restart}
                    onShare={store.threadId ? () => openShareDialog() : undefined}
                  />
                  <GoalTrackerStrip
                    goal={
                      store.threadId ? (store.goalsByThread[store.threadId] ?? null) : null
                    }
                    onToggleStatus={
                      store.threadId
                        ? () => {
                            const tid = store.threadId;
                            if (!tid) return;
                            return store.toggleThreadGoalStatus(tid);
                          }
                        : undefined
                    }
                    onClear={
                      store.threadId
                        ? () => {
                            const tid = store.threadId;
                            if (!tid) return;
                            return store.clearThreadGoal(tid);
                          }
                        : undefined
                    }
                    onOpenTasks={() => setView("tasks")}
                  />
                  <Transcript
                    active={effectiveView === "chat"}
                    workspaceName={activeWorkspace ? workspaceName(activeWorkspace) : null}
                    searchOpen={transcriptSearchOpen}
                    searchOpenNonce={transcriptSearchNonce}
                    onCloseSearch={closeTranscriptSearch}
                    actionBusy={
                      !connected ||
                      !store.threadId ||
                      switching ||
                      transcriptActionBusy ||
                      forkBusy ||
                      store.isTurnDispatchPending(store.threadId) ||
                      store.isRollbackInFlight(store.threadId)
                    }
                    onRetryTurn={(info) => handleRetryTurn(info)}
                    onEditTurn={(info) => handleEditTurn(info)}
                    onRollbackTurn={(info) => handleRollbackTurn(info)}
                    onReusePrompt={(promptText) => {
                      if (
                        !connected ||
                        !store.threadId ||
                        switching ||
                        transcriptActionBusyRef.current ||
                        forkInFlightRef.current ||
                        store.isTurnDispatchPending(store.threadId) ||
                        store.isRollbackInFlight(store.threadId)
                      ) {
                        return;
                      }
                      populateComposerDraft(promptText, true);
                    }}
                    onPickStarterPrompt={(text) => populateComposerDraft(text, true)}
                    onForkThread={
                      isWorkMode
                        ? undefined
                        : (lastTurnId) => forkCurrentThread(lastTurnId)
                    }
                  />
                  {store.quotaExhausted && (
                    <div className="app-usage" ref={usageCardRef}>
                      <UsageLimitCard
                        resetsAt={store.rateLimitResetAt}
                        onDismiss={() => {
                          const shouldRestoreFocus = Boolean(
                            document.activeElement &&
                              usageCardRef.current?.contains(document.activeElement),
                          );
                          store.dismissQuota();
                          if (shouldRestoreFocus) focusComposerOrChat();
                        }}
                        onOpenSettings={() => openSettings("account")}
                      />
                    </div>
                  )}
                  <LiveProgressDock
                    turnPlan={
                      store.threadId
                        ? (store.turnPlanByThread[store.threadId] ?? null)
                        : null
                    }
                    hookRuns={
                      store.threadId
                        ? (store.hookRunsByThread[store.threadId] ?? [])
                        : []
                    }
                    signals={store.realtimeSignals.filter(
                      (sig) => sig.threadId === null || sig.threadId === store.threadId,
                    )}
                    mcpStartup={Object.values(store.mcpStartupByName).filter(
                      (rec) => rec.threadId === null || rec.threadId === store.threadId,
                    )}
                    onDismissPlan={
                      store.threadId
                        ? () => {
                            if (store.threadId) store.dismissTurnPlan(store.threadId);
                          }
                        : undefined
                    }
                    onDismissHook={
                      store.threadId
                        ? (runId) => {
                            if (store.threadId) store.dismissHookRun(store.threadId, runId);
                          }
                        : undefined
                    }
                    onDismissSignal={(signalId) => store.dismissRealtimeSignal(signalId)}
                    onDismissMcpStartup={(name) => store.dismissMcpStartupStatus(name)}
                  />
                  <GuardianReviewBanner
                    threadId={store.threadId}
                    reviews={
                      store.threadId
                        ? (store.guardianReviewsByThread[store.threadId] ?? [])
                        : []
                    }
                    warnings={
                      store.threadId
                        ? (store.guardianWarningsByThread[store.threadId] ?? [])
                        : []
                    }
                    onApproveDenied={async (record) => {
                      const targetThreadId = record.threadId || store.threadId;
                      if (!targetThreadId) return;
                      await store.approveGuardianReview(targetThreadId, record);
                    }}
                    onDismissWarning={(id) => {
                      if (store.threadId) {
                        store.dismissGuardianWarning(store.threadId, id);
                      }
                    }}
                    onDismissReview={(reviewId) => {
                      if (store.threadId) {
                        store.dismissGuardianReview(store.threadId, reviewId);
                      }
                    }}
                  />
                  <div className="app-composer-slot" ref={composerSlotRef}>
                    <Composer
                      permissionSlot={permissionPicker}
                      modelSlot={modelPicker}
                      contextSlot={
                        <ProjectBar
                          workspace={activeWorkspace}
                          workspaces={workspaces}
                          userProjects={userProjects}
                          onActivate={chooseWorkspace}
                          onClear={clearWorkspace}
                          onBrowseFolder={() => void browseWorkspace()}
                          onNewProject={openNewProject}
                        />
                      }
                      busy={
                        switching ||
                        transcriptActionBusy ||
                        forkBusy ||
                        store.isRollbackInFlight(store.threadId)
                      }
                      draftLocked={
                        transcriptActionBusy || store.isRollbackInFlight(store.threadId)
                      }
                      onOpenDiff={
                        isWorkMode ? undefined : () => openGitDiffTab({ scope: "head" })
                      }
                      onOpenShare={() => openShareDialog()}
                      onOpenRemoteControl={isWorkMode ? undefined : openRemoteControlDialog}
                      onOpenMcpInspector={
                        isWorkMode ? undefined : () => openMcpInspectorDialog()
                      }
                      onOpenSecuritySettings={() => openSettings("permissions")}
                      draftSignal={composerDraftSignal}
                      onDraftApplied={(id) => {
                        setComposerDraftSignal((prev) =>
                          prev && prev.id === id ? null : prev,
                        );
                      }}
                    />
                  </div>
                </section>

                {splitOpen && (
                  <aside
                    ref={browserRef}
                    className={
                      splitExpanded ? "app-browser app-browser--expanded" : "app-browser"
                    }
                    aria-label="Workspace preview"
                  >
                    <TabBar
                      tabs={splitTabs.map((tab) => ({
                        id: tab.id,
                        title:
                          tab.kind === "file" && dirtyTabFiles[tab.id]
                            ? `* ${tab.title}`
                            : tab.title,
                      }))}
                      activeTabId={activeSplitTabId}
                      onSelect={selectSplitTab}
                      onClose={closeSplitTab}
                      onNewTab={openLauncherTab}
                      splitOpen={splitOpen}
                      onToggleSplit={toggleSplit}
                      splitExpanded={splitExpanded}
                      onToggleExpand={() => setSplitExpanded((prev) => !prev)}
                    />
                    {splitTabs.map((tab) => (
                      <div
                        key={tab.id}
                        className="app-browser__pane"
                        hidden={tab.id !== activeSplitTabId}
                      >
                        {tab.kind === "launcher" ? (
                          <FileBrowser
                            cwd={store.connection === "starting" ? "" : store.cwd}
                            connected={connected}
                            refreshNonce={store.lastCompletedTurn?.seq ?? 0}
                            interfaceMode={appearance.interfaceMode}
                            suggested={outputs.map((entry) => ({
                              id: entry.id,
                              name: entry.title,
                              path: entry.path ?? "",
                              kind: entry.kind === "image" ? "image" : "file",
                            }))}
                            isPathDirty={(checkPath) =>
                              Object.entries(dirtyTabFilesRef.current).some(([tabId, isDirty]) => {
                                if (!isDirty) return false;
                                const matchTab = splitTabsRef.current.find(
                                  (entry) => entry.id === tabId,
                                );
                                return (
                                  matchTab?.kind === "file" &&
                                  isSameOrSubpath(matchTab.path, checkPath)
                                );
                              })
                            }
                            onOpenFile={(path, opts) => openFilePreviewTab(path, opts)}
                            onOpenSideChat={() => openSideChatTab()}
                            onOpenTerminal={isWorkMode ? undefined : () => openTerminalTab()}
                            onOpenBrowser={() => openBrowserPreviewTab()}
                            onOpenGitDiff={
                              isWorkMode ? undefined : () => openGitDiffTab({ scope: "head" })
                            }
                            onPathRenamed={handleFileBrowserPathRenamed}
                            onPathRemoved={pruneSplitTabsInPath}
                          />
                        ) : tab.kind === "file" ? (
                          <Suspense fallback={<div className="lazy-pane-fallback" role="status">Loading…</div>}>
                            <FilePreviewPane
                              path={tab.path}
                              cwd={store.cwd}
                              connected={connected}
                              initialEditMode={tab.initialEditMode}
                              editRequestNonce={tab.editRequestNonce}
                              onDirtyChange={(dirty) => setTabDirty(tab.id, dirty)}
                              onOpenExternal={(path) => {
                                void openPath(path, store.cwd).catch((err) =>
                                  store.pushError(errorMessage(err)),
                                );
                              }}
                              onOpenInBrowser={({ title: htmlTitle, htmlPath }) =>
                                openBrowserPreviewTab({ title: htmlTitle, htmlPath })
                              }
                            />
                          </Suspense>
                        ) : tab.kind === "gitDiff" ? (
                          isWorkMode ? null : (() => {
                            const latestTurnDiff =
                              tab.threadId !== undefined
                                ? tab.threadId
                                  ? (store.lastTurnDiffByThread[tab.threadId]?.diff ??
                                    sideChatRegistry.getThreadDiff(tab.threadId) ??
                                    undefined)
                                  : undefined
                                : store.threadId &&
                                    normalizePathForEquality(store.cwd) ===
                                      normalizePathForEquality(tab.cwd)
                                  ? store.lastTurnDiffByThread[store.threadId]?.diff
                                  : undefined;
                            return (
                              <Suspense fallback={<div className="lazy-pane-fallback" role="status">Loading…</div>}>
                                <GitDiffPane
                                  cwd={tab.cwd || store.cwd}
                                  connected={connected}
                                  initialScope={tab.initialScope}
                                  scopeRequestNonce={tab.scopeRequestNonce}
                                  latestTurnDiff={latestTurnDiff}
                                  onOpenFile={(absPath, opts) => openFilePreviewTab(absPath, opts)}
                                  onReviewChanges={openReviewDialog}
                                />
                              </Suspense>
                            );
                          })()
                        ) : tab.kind === "browser" ? (
                          <Suspense fallback={<div className="lazy-pane-fallback" role="status">Loading…</div>}>
                            <BrowserPreviewPane
                              sessionKey={tab.id}
                              active={
                                splitOpen && effectiveView === "chat" && tab.id === activeSplitTabId
                              }
                              initialUrl={tab.initialUrl}
                              htmlPath={tab.htmlPath}
                              cwd={store.cwd}
                              onTitleChange={(nextTitle) => updateSplitTabTitle(tab.id, nextTitle)}
                              onOpenExternal={(target) => {
                                const trimmed = typeof target === "string" ? target.trim() : "";
                                if (!trimmed) return;
                                if (/^https?:/i.test(trimmed)) {
                                  void openExternalUrl(trimmed).catch(() =>
                                    navigator.clipboard?.writeText(trimmed).catch(() => undefined),
                                  );
                                  return;
                                }
                                void openPath(trimmed, store.cwd).catch((err) =>
                                  store.pushError(errorMessage(err)),
                                );
                              }}
                            />
                          </Suspense>
                        ) : tab.kind === "sideChat" ? (
                          <Suspense fallback={<div className="lazy-pane-fallback" role="status">Loading…</div>}>
                            <SideChatPane
                              sessionId={tab.id}
                              initialThreadId={tab.initialThreadId}
                              initialCwd={tab.cwd || store.cwd}
                              active={
                                splitOpen && effectiveView === "chat" && tab.id === activeSplitTabId
                              }
                              connected={connected}
                              onTitleChange={(nextTitle) => updateSplitTabTitle(tab.id, nextTitle)}
                              onPromoteToMain={(promotedThreadId) =>
                                promoteSideChatTab(tab.id, promotedThreadId)
                              }
                              onOpenSettings={(settingsTarget) => openSettings(settingsTarget)}
                              onOpenDiff={
                                isWorkMode
                                  ? undefined
                                  : (diffCwd, sideThreadId) =>
                                      openGitDiffTab({
                                        cwd: diffCwd,
                                        threadId: sideThreadId,
                                        scope: "head",
                                      })
                              }
                              onForkToThread={
                                isWorkMode
                                  ? undefined
                                  : (sourceThreadId) => {
                                      setView("chat");
                                      setSplitExpanded(false);
                                      return fork(sourceThreadId, true);
                                    }
                              }
                              onOpenShare={(sideThreadId) => openShareDialog(sideThreadId)}
                              onOpenRemoteControl={
                                isWorkMode ? undefined : openRemoteControlDialog
                              }
                              onOpenMcpInspector={
                                isWorkMode ? undefined : () => openMcpInspectorDialog()
                              }
                            />
                          </Suspense>
                        ) : isWorkMode ? null : (
                          <Suspense fallback={<div className="lazy-pane-fallback" role="status">Loading…</div>}>
                            <TerminalPane
                              sessionKey={tab.id}
                              active={
                                splitOpen && effectiveView === "chat" && tab.id === activeSplitTabId
                              }
                              connected={connected}
                              cwd={tab.cwd || store.cwd}
                              platformOs={store.engine?.platformOs ?? null}
                            />
                          </Suspense>
                        )}
                      </div>
                    ))}
                  </aside>
                )}
              </div>
            </div>

            {rightPanelOpen && (
              <RightPanel
                outputs={outputs}
                sources={sources}
                onClose={() => setRightPanelOpen(false)}
                onOpen={(entry) => {
                  if (!entry.path) return;
                  void openPath(entry.path, store.cwd).catch((err) =>
                    store.pushError(errorMessage(err)),
                  );
                }}
                onPreview={(entry) => {
                  if (entry.path) openFilePreviewTab(entry.path);
                }}
                onOpenUrl={(url) => {
                  setView("chat");
                  openBrowserPreviewTab({ initialUrl: url });
                }}
              />
            )}
          </div>
        </main>
      </div>

      <ApprovalStack />
      {settingsMounted ? (
        <Suspense fallback={null}>
          <SettingsDialog
            // A modal dialog lives in the browser's top layer, which would hide the
            // approval card and make every control behind it inert. Step aside while
            // a request is waiting for an answer.
            open={settingsOpen && store.serverRequests.length === 0}
            onClose={() => {
              settingsOpenRef.current = false;
              setSettingsOpen(false);
            }}
            connected={connected}
            cwd={store.cwd}
            engine={store.engine}
            models={store.models}
            model={store.model}
            effort={store.effort}
            onSelectModel={(id) => void selectModel(id)}
            onSelectEffort={(next) => void selectEffort(next)}
            profiles={store.permissionProfiles}
            permissionProfile={store.permissionProfile}
            onSelectPermission={(id) => void selectPermission(id)}
            provider={store.provider}
            initialTab={settingsTab}
            tabRequestKey={settingsTabNonce}
            onBrowsePlugins={() => {
              settingsOpenRef.current = false;
              setSettingsOpen(false);
              setView("plugins");
            }}
            onTryPluginPrompt={(prompt) => {
              settingsOpenRef.current = false;
              setSettingsOpen(false);
              tryPromptInChat(prompt);
            }}
            threadId={store.threadId}
            threadCount={store.threads.length}
            activeItemCount={store.items.length}
            configWarnings={store.configWarnings}
            onClearConfigWarnings={(matcher) => store.clearConfigWarningsMatching(matcher)}
            externalImportStatus={store.externalImportStatus}
            onOpenCommandPalette={openCommandPalette}
            onOpenConfigFile={(filePath) => {
              settingsOpenRef.current = false;
              setSettingsOpen(false);
              setView("chat");
              openFilePreviewTab(filePath, {
                edit: getAppearanceSnapshot().interfaceMode !== "work",
              });
            }}
            guardianReviews={store.guardianAuditLog}
            worldWritableWarning={store.worldWritableWarning}
            sandboxSetupState={store.sandboxSetupState}
            onSandboxSetupStarted={(mode) => store.setSandboxSetupInProgress(mode)}
            onSandboxSetupFailed={(err) => store.clearSandboxSetupInProgress(err)}
            configRequirements={store.configRequirements}
            transportStatus={store.connection}
            onInspectMcpServer={
              isWorkMode
                ? undefined
                : (serverName) => {
                    settingsOpenRef.current = false;
                    setSettingsOpen(false);
                    openMcpInspectorDialog(serverName);
                  }
            }
            onOpenAutoUpdate={() => {
              settingsOpenRef.current = false;
              setSettingsOpen(false);
              openAutoUpdateDialog();
            }}
            appVersion={updaterInfo?.currentVersion ?? updateCheckResult?.currentVersion ?? null}
          />
        </Suspense>
      ) : null}
      {commandPaletteMounted ? (
        <Suspense fallback={null}>
          <CommandPalette
            open={commandPaletteOpen && store.serverRequests.length === 0}
            onClose={closeCommandPalette}
            items={commandPaletteItems}
          />
        </Suspense>
      ) : null}
      <CreateProjectDialog
        open={createProjectOpen}
        onClose={() => {
          createProjectOpenRef.current = false;
          setCreateProjectOpen(false);
        }}
        onCreate={createProject}
        onPickFolder={pickFolder}
      />
      {reviewMounted ? (
        <Suspense fallback={null}>
          <ReviewDialog
            open={reviewOpen && !isWorkMode && store.serverRequests.length === 0}
            threadId={store.threadId}
            cwd={
              splitOpen && activeSplitTab?.kind === "gitDiff"
                ? activeSplitTab.cwd || store.cwd
                : store.cwd
            }
            running={store.turnStatus === "inProgress"}
            onClose={() => {
              reviewOpenRef.current = false;
              setReviewOpen(false);
            }}
            onStarted={(result: ReviewStartResponse, delivery: ReviewDelivery) => {
              if (
                delivery === "detached" &&
                result.reviewThreadId &&
                result.reviewThreadId !== store.threadId
              ) {
                const gen = bootGeneration;
                const originSwitchSeq = reviewOriginSwitchSeqRef.current;
                void refreshThreads(gen).then(() => {
                  if (
                    gen === bootGeneration &&
                    originSwitchSeq === switchSeqRef.current &&
                    result.reviewThreadId !== store.threadId
                  ) {
                    void selectThread(result.reviewThreadId);
                  }
                });
              }
            }}
          />
        </Suspense>
      ) : null}
      {hooksMounted ? (
        <Suspense fallback={null}>
          <HooksDialog
            open={hooksOpen && !isWorkMode && store.serverRequests.length === 0}
            cwd={store.cwd}
            connected={connected}
            onClose={() => {
              hooksOpenRef.current = false;
              setHooksOpen(false);
            }}
          />
        </Suspense>
      ) : null}
      {memoriesMounted ? (
        <Suspense fallback={null}>
          <MemoriesDialog
            open={memoriesOpen && store.serverRequests.length === 0}
            threadId={store.threadId}
            memoryMode={store.getThreadMemoryMode(store.threadId)}
            connected={connected}
            onMemoryModeChanged={(tid, mode) => store.setThreadMemoryModeState(tid, mode)}
            onClose={() => {
              memoriesOpenRef.current = false;
              setMemoriesOpen(false);
            }}
          />
        </Suspense>
      ) : null}
      {shareMounted ? (
        <Suspense fallback={null}>
          <ShareConversationDialog
            open={shareOpen && store.serverRequests.length === 0}
            onClose={() => {
              shareOpenRef.current = false;
              setShareOpen(false);
            }}
            thread={shareThread}
            workspaceRoot={activeWorkspace ?? (store.cwd || null)}
            appVersion={updaterInfo?.currentVersion ?? updateCheckResult?.currentVersion ?? null}
          />
        </Suspense>
      ) : null}
      {remoteControlMounted ? (
        <Suspense fallback={null}>
          <RemoteControlDialog
            open={remoteControlOpen && !isWorkMode && store.serverRequests.length === 0}
            onClose={() => {
              remoteControlOpenRef.current = false;
              setRemoteControlOpen(false);
            }}
            statusOverride={store.remoteControlStatus}
            onStatusChange={store.setRemoteControlStatus}
            allowRemoteControl={store.configRequirements?.allowRemoteControl ?? null}
          />
        </Suspense>
      ) : null}
      {mcpInspectorMounted ? (
        <Suspense fallback={null}>
          <McpInspectorDialog
            open={mcpInspectorOpen && !isWorkMode && store.serverRequests.length === 0}
            onClose={() => {
              mcpInspectorOpenRef.current = false;
              setMcpInspectorOpen(false);
            }}
            threadId={store.threadId}
            servers={mcpServers}
            initialServerName={mcpInspectorServer}
          />
        </Suspense>
      ) : null}
      {autoUpdateMounted ? (
        <Suspense fallback={null}>
          <AutoUpdateDialog
            open={autoUpdateOpen && store.serverRequests.length === 0}
            onClose={() => {
              autoUpdateOpenRef.current = false;
              setAutoUpdateOpen(false);
            }}
            updaterInfo={updaterInfo}
            status={updateStatus}
            checkResult={updateCheckResult}
            downloadedUpdate={downloadedUpdate}
            installResult={installResult}
            error={updaterError}
            autoCheckUpdates={autoCheckUpdates}
            onToggleAutoCheck={handleToggleAutoCheckUpdates}
            onRetry={() => void runAutoUpdateFlow()}
          />
        </Suspense>
      ) : null}
      <ImageLightboxHost />
    </div>
  );
}
