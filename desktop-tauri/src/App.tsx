import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { connect, resetConnection, type JsonRpcMessage } from "./lib/rpc";
import { providerListModels, providerSelectModel, type RouterModel } from "./lib/api/provider";
import { ensureWebToolsInstalled } from "./lib/webTools";
import { batchWriteConfig } from "./lib/api/config";
import { formatTokens, validContextWindow } from "./lib/format/tokens";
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
import { startTurn, textInput } from "./lib/api/turns";
import { listModels, reasoningEffortsFor } from "./lib/api/models";
import { DEFAULT_PERMISSION_ID, listPermissionProfiles } from "./lib/api/permissions";
import { openPath } from "./lib/api/files";
import { pickFolder, workspaceProjects } from "./lib/api/workspaces";
import { normalizePathForEquality } from "./lib/api/worktrees";
import {
  loadActiveWorkspace,
  loadWorkspaces,
  mergeWorkspaces,
  sameWorkspace,
  saveActiveWorkspace,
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
  loadScheduledTasks,
  saveScheduledTasks,
  type ScheduleInterval,
  type ScheduledTask,
} from "./lib/scheduledTasks";
import { store } from "./store/appStore";
import { sideChatRegistry } from "./store/sideChatStore";
import type { EngineInfo, ThreadMeta, UiItem } from "./store/appStore";
import { Transcript } from "./components/Transcript";
import { Composer } from "./components/Composer";
import { ProjectBar } from "./components/composer/ProjectBar";
import { CreateProjectDialog } from "./components/CreateProjectDialog";
import { ApprovalStack } from "./components/ApprovalStack";
import { SettingsDialog } from "./components/SettingsDialog";
import { PluginsPage } from "./components/plugins/PluginsPage";
import { TasksPage } from "./components/rail/TasksPage";
import { HistoryPage } from "./components/rail/HistoryPage";
import { WorktreesPage } from "./components/rail/WorktreesPage";
import { AppsPage } from "./components/rail/AppsPage";
import { ErrorBanner } from "./components/panels/ErrorBanner";
import { ThreadList } from "./components/panels/ThreadList";
import { ModelPicker } from "./components/panels/ModelPicker";
import { PermissionPicker } from "./components/panels/PermissionPicker";
import { WindowBar } from "./components/chrome/WindowBar";
import { IconRail, type RailSectionId } from "./components/chrome/IconRail";
import type { RailMoreActions } from "./components/chrome/RailMoreMenu";
import { TopBar } from "./components/chrome/TopBar";
import { TabBar } from "./components/chrome/TabBar";
import { FileBrowser } from "./components/panels/FileBrowser";
import { RightPanel } from "./components/panels/RightPanel";
import { UsageLimitCard } from "./components/panels/UsageLimitCard";
import { FilePreviewPane } from "./components/preview/FilePreviewPane";
import { BrowserPreviewPane } from "./components/preview/BrowserPreviewPane";
import { TerminalPane } from "./components/preview/TerminalPane";
import { SideChatPane } from "./components/preview/SideChatPane";
import type { PanelEntry } from "./components/panels/RightPanel";
import type { SettingsTabKey } from "./components/panels/SettingsTabs";

type SplitTab =
  | { id: string; kind: "launcher"; title: string }
  | { id: string; kind: "file"; title: string; path: string }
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
let modelsSeq = 0;
let contextWindowSyncSeq = 0;
let modelSelectSeq = 0;
let activeContextSyncPromise: Promise<void> | null = null;
let threadsRefreshInFlight = false;
const automationTurnWaiters = new Map<string, PendingTurnCompletion>();

function rejectAutomationTurnWaiters(reason: string): void {
  for (const [threadId, waiter] of automationTurnWaiters) {
    automationTurnWaiters.delete(threadId);
    waiter.reject(new Error(reason));
  }
}

function handleEngineMessage(msg: JsonRpcMessage): void {
  store.handleMessage(msg);
  sideChatRegistry.handleMessage(msg);
  if (msg.method === "__engine/exited" || msg.method === "__codex_rpc_eof__") {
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

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const uaDataPlatform = (
    navigator as Navigator & { userAgentData?: { platform?: string } }
  ).userAgentData?.platform;
  const platform = uaDataPlatform || navigator.platform;
  if (platform) return /mac/i.test(platform);
  return /Macintosh|Mac OS/i.test(navigator.userAgent);
}

function findClosestHistoryIndex(
  stack: string[],
  targetId: string,
  preferredIndex: number,
): number {
  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i < stack.length; i += 1) {
    if (stack[i] !== targetId) continue;
    const distance =
      preferredIndex >= 0 ? Math.abs(i - preferredIndex) : stack.length - 1 - i;
    if (distance < bestDistance || (distance === bestDistance && i > bestIndex)) {
      bestDistance = distance;
      bestIndex = i;
    }
  }
  return bestIndex;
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

function engineInfo(init: unknown): EngineInfo | null {
  if (!init || typeof init !== "object") return null;
  const record = init as Record<string, unknown>;
  const text = (value: unknown): string =>
    typeof value === "string" && value ? value : "unknown";
  return {
    userAgent: text(record.userAgent),
    codexHome: normalizeHostPath(text(record.codexHome)),
    platformOs: text(record.platformOs),
    platformFamily: text(record.platformFamily),
  };
}

function metaOf(result: {
  model?: string;
  reasoningEffort?: string | null;
  activePermissionProfile?: { id?: string } | null;
}): ThreadMeta {
  return {
    model: result?.model,
    effort: result?.reasoningEffort ?? null,
    permissionProfile: result?.activePermissionProfile?.id ?? null,
  };
}

function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : path;
}

function dirname(path: string): string {
  const normalized = path.replace(/[\\/]+$/, "");
  const index = Math.max(normalized.lastIndexOf("\\"), normalized.lastIndexOf("/"));
  return index > 0 ? normalized.slice(0, index) : "";
}

function isSameOrSubpath(
  candidate: string | null | undefined,
  root: string,
): boolean {
  if (typeof candidate !== "string") return false;
  const normR = normalizePathForEquality(root);
  if (!normR) return false;
  const normC = normalizePathForEquality(candidate);
  if (!normC) return false;
  const prefix = normR.endsWith("/") ? normR : `${normR}/`;
  return normC === normR || normC.startsWith(prefix);
}

/** Files the agent wrote, newest last, deduplicated by path. */
function outputsOf(items: UiItem[]): PanelEntry[] {
  const seen = new Map<string, PanelEntry>();
  for (const item of items) {
    if (item.type !== "fileChange") continue;
    const changes = item.raw?.changes;
    if (!Array.isArray(changes)) continue;
    for (const change of changes) {
      const path = typeof change?.path === "string" ? change.path : "";
      if (!path || seen.has(path)) continue;
      seen.set(path, {
        id: `out:${path}`,
        title: basename(path),
        detail: dirname(path),
        path,
        kind: "file",
      });
    }
  }
  return [...seen.values()];
}

/** The search text a `webSearch` item actually carries, whichever shape it used. */
function searchTextOf(item: UiItem): string {
  const raw = item.raw;
  const direct = typeof raw?.query === "string" ? raw.query.trim() : "";
  if (direct) return direct;

  const action = raw?.action;
  if (!action || typeof action !== "object") return "";
  const record = action as Record<string, unknown>;
  for (const key of ["query", "url", "pattern"] as const) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const queries = record.queries;
  if (Array.isArray(queries)) {
    for (const entry of queries) {
      if (typeof entry === "string" && entry.trim()) return entry.trim();
    }
  }
  return "";
}

/** Pages and searches the agent looked at, deduplicated by text. */
function sourcesOf(items: UiItem[]): PanelEntry[] {
  const seen = new Map<string, PanelEntry>();
  for (const item of items) {
    if (item.type !== "webSearch") continue;
    const query = searchTextOf(item);
    if (!query) continue;
    const key = query.toLowerCase();
    if (seen.has(key)) continue;
    seen.set(key, { id: `src:${key}`, title: query, detail: "Web search", kind: "web" });
  }
  return [...seen.values()].reverse();
}

/**
 * Loads the sidebar. A failure keeps the previous list and clears the "stale"
 * flag so the notification that triggered the refresh cannot loop forever.
 */
async function refreshThreads(generation: number = bootGeneration): Promise<void> {
  if (generation !== bootGeneration) return;
  const seq = ++threadsSeq;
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
    });
    if (generation !== bootGeneration || seq !== threadsSeq) return;
    const staleDuringFlight = store.threadsStale;
    store.setThreads(page?.data ?? []);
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
  const ctx =
    models.length > 0
      ? entry
        ? validContextWindow(entry.contextLength)
        : null
      : validContextWindow(provider.contextLength);
  const autoLimit = ctx !== null && ctx >= 2 ? Math.floor((ctx * 9) / 10) : null;

  const syncSeq = ++contextWindowSyncSeq;
  store.setProvider({ ...provider, model: modelId, contextLength: ctx });

  const prev = activeContextSyncPromise;
  let p!: Promise<void>;
  p = (async () => {
    try {
      await prev;
      if (generation !== bootGeneration || syncSeq !== contextWindowSyncSeq) return;
      await providerSelectModel(modelId, ctx).catch((err) => {
        console.warn("provider_select_model failed:", err);
      });
      if (generation !== bootGeneration || syncSeq !== contextWindowSyncSeq) return;
      await batchWriteConfig({
        reloadUserConfig: true,
        edits: [
          { keyPath: "model_context_window", value: ctx, mergeStrategy: "replace" },
          { keyPath: "model_auto_compact_token_limit", value: autoLimit, mergeStrategy: "replace" },
        ],
      });
    } catch (err) {
      console.warn("config/batchWrite context window failed:", err);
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
    await syncProviderContextWindow(store.provider?.model ?? store.model, models, generation);
  } catch (err) {
    if (generation !== bootGeneration || seq !== modelsSeq) return;
    console.warn("provider_list_models failed:", err);
  }
}

/**
 * New chats start in "Approve for me" (`:workspace`). The engine's own default
 * is read-only, and a managed requirement can forbid this profile, so a failed
 * update leaves the engine's choice in place rather than failing the chat.
 */
async function applyDefaultPermission(
  threadId?: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  if (!threadId || !isCurrent()) return;
  try {
    await updateThreadSettings({ threadId, permissions: DEFAULT_PERMISSION_ID });
    if (isCurrent() && store.threadId === threadId) {
      store.setThreadMeta({ permissionProfile: DEFAULT_PERMISSION_ID });
    }
  } catch (err) {
    console.warn("default permission profile failed:", err);
  }
}

async function boot(
  workspace: string | null,
  generation: number,
  onThreadAttached?: (threadId: string) => void,
  shouldClearSavedWorkspace: () => boolean = () => true,
): Promise<string | null> {
  const { cwd, init, provider } = await connect(handleEngineMessage);
  if (generation !== bootGeneration) return null;
  const engine = engineInfo(init);
  store.setEngine(engine);
  store.setProvider(provider ?? null);
  const codexHome = engine?.codexHome?.trim() ?? "";
  if (provider && codexHome) {
    await ensureWebToolsInstalled(codexHome).catch((err) => {
      console.warn("web-tools install failed:", err);
    });
    if (generation !== bootGeneration) return null;
  }
  if (provider && !provider.contextFromEnv) {
    if (provider.model) {
      await syncProviderContextWindow(provider.model, [], generation);
    } else {
      await batchWriteConfig({
        reloadUserConfig: true,
        edits: [
          { keyPath: "model_context_window", value: null, mergeStrategy: "replace" },
          { keyPath: "model_auto_compact_token_limit", value: null, mergeStrategy: "replace" },
        ],
      }).catch((err) => {
        console.warn("batchWriteConfig failed:", err);
      });
    }
    if (generation !== bootGeneration) return null;
  }
  // `ephemeral` stays false: the desktop client must persist and resume
  // threads, not create a throwaway one per launch.
  let used = workspace;
  let result;
  try {
    result = await startThread({
      cwd: workspace ?? cwd,
      ephemeral: false,
      model: provider?.model ?? undefined,
    });
  } catch (err) {
    if (generation !== bootGeneration) return null;
    if (!workspace) throw err;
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
  await applyDefaultPermission(result?.thread?.id, () => generation === bootGeneration);
  if (generation !== bootGeneration) return null;
  // Catalogue calls are independent of the chat surface: a failure here must
  // never fail the boot.
  void refreshThreads(generation);
  // With a pinned provider the engine still reports the OpenAI catalogue,
  // which that backend does not serve; the picker is locked instead.
  if (!provider) void refreshModels(generation);
  else void refreshRouterModels(generation);
  return used;
}

export default function App() {
  const revision = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [bootError, setBootError] = useState<string | null>(null);
  const [bootSeq, setBootSeq] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsOpenRef = useRef(settingsOpen);
  useLayoutEffect(() => {
    settingsOpenRef.current = settingsOpen;
  }, [settingsOpen]);
  const [settingsTab, setSettingsTab] = useState<SettingsTabKey>("general");
  const [settingsTabNonce, setSettingsTabNonce] = useState(0);
  const [switching, setSwitching] = useState(false);
  const switchSeqRef = useRef(0);
  const startChatSeqRef = useRef(0);
  const workspaceSeqRef = useRef(0);
  const pendingThreadIdRef = useRef<string | null>(null);
  const chatSectionRef = useRef<HTMLElement | null>(null);
  const usageCardRef = useRef<HTMLDivElement | null>(null);
  const composerSlotRef = useRef<HTMLDivElement | null>(null);
  const errorBannerRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);

  const isStartChatInFlight = () =>
    startChatSeqRef.current !== 0 && startChatSeqRef.current === switchSeqRef.current;

  const focusComposerOrChat = () => {
    requestAnimationFrame(() => {
      const target =
        composerSlotRef.current?.querySelector<HTMLElement>("textarea:not(:disabled)") ??
        composerSlotRef.current?.querySelector<HTMLElement>(".composer button:not(:disabled)") ??
        chatSectionRef.current;
      target?.focus();
    });
  };

  // Shell chrome. The reference layout keeps the rail always visible and lets
  // the sidebar, the second pane and the inspector collapse independently.
  const [sidebarOpen, setSidebarOpen] = useState(true);
  // Which page fills the main column; the chat stays mounted (hidden) so the
  // composer draft and scroll position survive a visit to rail pages.
  const [view, setView] = useState<RailSectionId>("chat");
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const [splitOpen, setSplitOpen] = useState(false);
  const splitOpenRef = useRef(splitOpen);
  useLayoutEffect(() => {
    splitOpenRef.current = splitOpen;
  }, [splitOpen]);

  const splitTabSeqRef = useRef(0);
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

  const openFilePreviewTab = (rawPath: string) => {
    const path = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!path) return;
    const currentTabs = splitTabsRef.current;
    const activeIndex = currentTabs.findIndex((tab) => tab.id === activeSplitTabIdRef.current);
    const activeTab = activeIndex >= 0 ? currentTabs[activeIndex] : null;
    const existing = currentTabs.find((tab) => tab.kind === "file" && tab.path === path);

    if (existing) {
      if (activeTab?.kind === "launcher" && activeTab.id !== existing.id) {
        const nextTabs = currentTabs.filter((tab) => tab.id !== activeTab.id);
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

    const closedTab = currentTabs[closedIndex];
    if (closedTab.kind === "sideChat") {
      sideChatRegistry.destroySession(closedTab.id);
    }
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

    commitSplitState([], "");
    splitOpenRef.current = false;
    setSplitOpen(false);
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

    commitSplitState([], "");
    splitOpenRef.current = false;
    setSplitOpen(false);
  };

  const promoteSideChatTab = (_tabId: string, threadId: string) => {
    const resolvedThreadId = typeof threadId === "string" ? threadId.trim() : "";
    if (!resolvedThreadId) return;

    setView("chat");
    if (resolvedThreadId === store.threadId) {
      void selectThread(resolvedThreadId, { preserveSplitIfRemaining: true });
      focusComposerOrChat();
      return;
    }

    void selectThread(resolvedThreadId, { preserveSplitIfRemaining: true });
  };

  const pruneSplitTabsInPath = (removedPath: string) => {
    const currentTabs = splitTabsRef.current;
    if (currentTabs.length === 0) return;

    const remaining = currentTabs.filter((tab) => {
      if (tab.kind === "terminal") return !isSameOrSubpath(tab.cwd, removedPath);
      if (tab.kind === "file") return !isSameOrSubpath(tab.path, removedPath);
      if (tab.kind === "browser" && tab.htmlPath) {
        return !isSameOrSubpath(tab.htmlPath, removedPath);
      }
      return true;
    });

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

    commitSplitState([], "");
    splitOpenRef.current = false;
    setSplitOpen(false);
  };

  const toggleSplit = () => {
    const next = !splitOpenRef.current;
    splitOpenRef.current = next;
    setSplitOpen(next);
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
      if (!store.threadId && !isStartChatInFlight() && store.connection === "ready") {
        void startChatIn(activeWorkspaceRef.current ?? store.cwd);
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
  // Project root per workspace key, resolved by Rust (`workspace_projects`).
  const [projectRoots, setProjectRoots] = useState<Record<string, string>>({});
  // Projects the user created by hand, which win over the derived git root.
  const [userProjects, setUserProjects] = useState<UserProject[]>(loadProjects);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const createProjectOpenRef = useRef(createProjectOpen);
  useLayoutEffect(() => {
    createProjectOpenRef.current = createProjectOpen;
  }, [createProjectOpen]);

  const runBoot = () => {
    bootStarted = true;
    const generation = ++bootGeneration;
    threadsSeq += 1;
    modelsSeq += 1;
    contextWindowSyncSeq += 1;
    modelSelectSeq += 1;
    activeContextSyncPromise = null;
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

  // Notifications such as `thread/unarchived` invalidate the sidebar; refetch
  // once per invalidation rather than after every store revision.
  useEffect(() => {
    if (store.connection !== "ready" || !store.threadsStale || threadsRefreshInFlight) return;
    void refreshThreads();
  }, [revision]);

  const restart = () => {
    rejectAutomationTurnWaiters("Engine restarted before automation finished.");
    commitSplitState([], "");
    switchSeqRef.current += 1;
    startChatSeqRef.current = 0;
    pendingThreadIdRef.current = null;
    setSwitching(false);
    setBootError(null);
    setBootSeq((n) => n + 1);
    clearHistory();
    resetConnection();
    sideChatRegistry.resetAll();
    store.markStarting();
    runBoot();
  };

  const connected = store.connection === "ready";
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

  /** Starts a thread in `folder` (or the engine's folder) and makes it active. */
  const startChatIn = async (
    folder: string | null | undefined,
    options: { preserveError?: boolean } = {},
  ) => {
    if (store.connection !== "ready") return;
    const gen = bootGeneration;
    supersedeHistoryNavigation();
    const seq = ++switchSeqRef.current;
    startChatSeqRef.current = seq;
    pendingThreadIdRef.current = null;
    setSwitching(true);
    try {
      while (activeContextSyncPromise) {
        await activeContextSyncPromise;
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
      store.attachThread(result?.thread, result?.cwd ?? folder ?? store.cwd, metaOf(result));
      if (preservedError) store.pushError(preservedError);
      recordHistoryThread(result?.thread?.id);
      await applyDefaultPermission(
        result?.thread?.id,
        () => gen === bootGeneration && seq === switchSeqRef.current,
      );
      if (gen !== bootGeneration || seq !== switchSeqRef.current) return;
      void refreshThreads(gen);
      if (
        splitTabsRef.current.length === 0 ||
        !splitTabsRef.current.some((tab) => tab.kind === "sideChat")
      ) {
        splitOpenRef.current = false;
        setSplitOpen(false);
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
    setPickedWorkspaces((prev) => {
      const next = mergeWorkspaces([path, ...prev]);
      saveWorkspaces(next);
      return next;
    });
  };

  // New chats land in the active project.
  const newThread = () => startChatIn(activeWorkspaceRef.current ?? store.cwd);

  /**
   * Points new chats at a folder and remembers it. The open transcript is left
   * alone: picking a project must not destroy work in progress. Starting a chat
   * in a project is the explicit version (`newChatIn`) and does switch threads.
   */
  const chooseWorkspace = (path: string) => rememberWorkspace(path);

  const newChatIn = (path: string) => {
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
  const clearWorkspace = () => rememberWorkspace(null);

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
    setPickedWorkspaces((prev) => {
      const next = mergeWorkspaces([...folders, ...prev]);
      saveWorkspaces(next);
      return next;
    });
    rememberWorkspace(folders[0]);
  };

  const selectThread = async (
    id: string,
    options: { recordHistory?: boolean; preserveSplitIfRemaining?: boolean } = {},
  ): Promise<"ok" | "aborted" | "error"> => {
    const recordHistory = options.recordHistory !== false;
    if (store.connection !== "ready") return "aborted";
    if (id === store.threadId) {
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
      const hasSideChat = splitTabsRef.current.some((tab) => tab.kind === "sideChat");
      const keepSplit =
        hasSideChat ||
        (Boolean(options.preserveSplitIfRemaining) && splitTabsRef.current.length > 0);
      if (!keepSplit) {
        splitOpenRef.current = false;
        setSplitOpen(false);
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
        shouldRecoverEmptyThread = !store.threadId && store.connection === "ready";
        return "error";
      }
      return "aborted";
    } finally {
      if (gen === bootGeneration && seq === switchSeqRef.current) {
        pendingThreadIdRef.current = null;
        setSwitching(false);
        if (shouldRecoverEmptyThread && !isStartChatInFlight()) {
          void startChatIn(activeWorkspaceRef.current ?? store.cwd, { preserveError: true });
        }
      }
    }
  };

  const navigateHistory = async (delta: -1 | 1) => {
    if (store.connection !== "ready") return;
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
      await unarchiveThread({ threadId: id });
      if (gen !== bootGeneration) return;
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
  ) => {
    const gen = bootGeneration;
    try {
      let res;
      if (!switchToChat) {
        store.beginBackgroundThreadStart();
        try {
          res = await forkThread({ threadId: id });
        } finally {
          store.endBackgroundThreadStart();
        }
      } else {
        res = await forkThread({ threadId: id });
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
      if (gen !== bootGeneration) return;
      if (switchToChat) {
        await selectThread(res.thread.id);
      }
    } catch (err) {
      if (gen === bootGeneration) store.pushError(errorMessage(err));
      if (throwOnError) throw err;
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
  useLayoutEffect(() => {
    automationsRef.current = automations;
  }, [automations]);

  const updateAutomations = (updater: (prev: ScheduledTask[]) => ScheduledTask[]) => {
    const next = updater(automationsRef.current);
    automationsRef.current = next;
    saveScheduledTasks(next);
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
    updateAutomations((prev) => prev.filter((task) => task.id !== id));
  };

  const runAutomationTask = async (id: string) => {
    if (store.connection !== "ready") return;
    if (runningTaskIdsRef.current.has(id)) return;
    const task = automationsRef.current.find((entry) => entry.id === id);
    if (!task || task.lastStatus === "running") return;

    const gen = bootGeneration;
    let createdThreadId: string | null = null;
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
      while (activeContextSyncPromise) {
        await activeContextSyncPromise;
        if (gen !== bootGeneration) {
          resetAbortedByRestart();
          return;
        }
      }

      const targetCwd =
        task.workspace || activeWorkspaceRef.current || store.cwd || undefined;
      store.beginBackgroundThreadStart();
      let started;
      try {
        started = await startThread({
          cwd: targetCwd,
          ephemeral: false,
          model: store.provider?.model ?? undefined,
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
      store.registerBackgroundThread(newThreadId);
      if (gen !== bootGeneration) {
        resetAbortedByRestart();
        return;
      }

      await applyDefaultPermission(newThreadId, () => gen === bootGeneration);
      if (gen !== bootGeneration) {
        resetAbortedByRestart();
        return;
      }

      const taskTitle = `[Task] ${task.name}`;
      await renameThread({ threadId: newThreadId, name: taskTitle }).catch(() => undefined);
      if (gen !== bootGeneration) {
        resetAbortedByRestart();
        return;
      }
      store.setThreadName(newThreadId, taskTitle);

      const turnCompletion = new Promise<{ status: string; error?: string | null }>(
        (resolve, reject) => {
          automationTurnWaiters.set(newThreadId, { resolve, reject });
        },
      );
      try {
        await startTurn({
          threadId: newThreadId,
          input: [textInput(task.prompt)],
        });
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

      const completion = await turnCompletion;
      if (gen !== bootGeneration) {
        resetAbortedByRestart();
        return;
      }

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
        store.unregisterBackgroundThread(createdThreadId);
      }
      setTaskRunning(id, false);
    }
  };

  const runAutomationTaskRef = useRef(runAutomationTask);
  useLayoutEffect(() => {
    runAutomationTaskRef.current = runAutomationTask;
  });

  useEffect(() => {
    if (!connected) return undefined;
    const checkDue = () => {
      if (store.connection !== "ready") return;
      const due = dueScheduledTasks(automationsRef.current, Date.now());
      for (const task of due) {
        if (!runningTaskIdsRef.current.has(task.id)) {
          void runAutomationTaskRef.current(task.id);
        }
      }
    };
    checkDue();
    const timer = window.setInterval(checkDue, 15_000);
    return () => window.clearInterval(timer);
  }, [connected]);

  const selectModel = async (id: string) => {
    const gen = bootGeneration;
    const threadId = store.threadId;
    // A provider may offer several models (`routerModels`); only ids it
    // lists are selectable, because the picker is built from that list.
    if (!threadId || store.connection !== "ready") return;
    if (store.provider && !store.routerModels.some((entry) => entry.id === id)) return;
    const selectSeq = ++modelSelectSeq;
    try {
      await updateThreadSettings({ threadId, model: id });
      if (
        gen === bootGeneration &&
        selectSeq === modelSelectSeq &&
        store.threadId === threadId
      ) {
        store.setThreadMeta({ model: id });
        if (store.provider) {
          await syncProviderContextWindow(id, store.routerModels, gen);
        }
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
    if (!threadId || store.connection !== "ready" || store.provider) return;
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
    if (!threadId || store.connection !== "ready") return;
    try {
      await updateThreadSettings({ threadId, permissions: id });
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
    settingsOpenRef.current = true;
    setSettingsTab(tab);
    setSettingsTabNonce((n) => n + 1);
    setSettingsOpen(true);
  };

  const isModalOpen = () =>
    settingsOpenRef.current ||
    createProjectOpenRef.current ||
    store.serverRequests.length > 0 ||
    document.querySelector("dialog[open], [aria-modal='true']") !== null;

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
    closeSideChatTabsForThread(id);
    const cancelledPendingSwitch = pendingThreadIdRef.current === id;
    pruneHistoryThread(id);
    // Removing the open thread (or the only pending switch after the active
    // thread was already cleared) must move the UI to a fresh chat once.
    if (
      (wasActive || cancelledPendingSwitch) &&
      !store.threadId &&
      pendingThreadIdRef.current === null &&
      !isStartChatInFlight() &&
      store.connection === "ready"
    ) {
      void startChatIn(activeWorkspaceRef.current ?? store.cwd);
    }
  };

  const openNewChat = () => {
    setView("chat");
    return newThread();
  };

  // Native menu events (see src-tauri/src/menu.rs). The listener is optional:
  // in a plain browser the import fails and the app keeps working.
  const actions = useRef({
    newThread: openNewChat,
    openSettings: (tab?: SettingsTabKey) => openSettings(tab),
    toggleSidebar: () => setSidebarOpen((open) => !open),
    togglePanel: () => setRightPanelOpen((open) => !open),
    reload: () => window.location.reload(),
  });
  const onThreadRemovedRef = useRef(handleThreadRemoved);
  useLayoutEffect(() => {
    actions.current = {
      newThread: openNewChat,
      openSettings: (tab?: SettingsTabKey) => openSettings(tab),
      toggleSidebar: () => setSidebarOpen((open) => !open),
      togglePanel: () => setRightPanelOpen((open) => !open),
      reload: () => window.location.reload(),
    };
    onThreadRemovedRef.current = handleThreadRemoved;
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
        case "model":
          actions.current.openSettings("model");
          break;
        case "approvals":
          actions.current.openSettings("permissions");
          break;
        case "status":
          actions.current.openSettings("general");
          break;
        default:
          break;
      }
    };
    window.addEventListener("codex:command", onCommand);
    return () => window.removeEventListener("codex:command", onCommand);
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
          if (isModalOpen()) return;
          void actions.current.newThread();
        });
        await bind("desktop://settings", () => {
          if (isModalOpen()) return;
          actions.current.openSettings();
        });
        await bind("desktop://about", () => {
          if (isModalOpen()) return;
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
      if (isModalOpen()) return;
      const isMac = isMacPlatform();
      const cmdOrCtrl = isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
      if (!cmdOrCtrl || event.altKey || event.repeat) return;

      const inThreadRenameInput = isInlineRenameFocused(event.target);

      const key = event.key.toLowerCase();
      if (key === "n" && !event.shiftKey) {
        event.preventDefault();
        void actions.current.newThread();
      } else if (key === "b" && event.shiftKey) {
        event.preventDefault();
        actions.current.togglePanel();
      } else if (key === "b" && !event.shiftKey) {
        if (inThreadRenameInput) return;
        event.preventDefault();
        actions.current.toggleSidebar();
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
  const efforts = selectedModel ? reasoningEffortsFor(selectedModel) : [];

  // Under a pinned provider the engine's catalogue is meaningless, so the
  // picker shows the one model that provider actually runs and stays locked.
  const provider = store.provider;
  // The locked option must be the same id the trigger receives, otherwise the
  // picker shows "Select model" with nothing checked under a pinned provider.
  const pinnedModelId = store.model ?? provider?.model ?? "default";
  const routerOptions = store.routerModels.map((entry) => {
    const ctx = validContextWindow(entry.contextLength);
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
  });
  const modelOptions = provider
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
      }));

  const profileOptions = store.permissionProfiles
    .filter((profile) => profile.allowed)
    .map((profile) => ({
      id: profile.id,
      label: profile.id,
      description: profile.description ?? undefined,
    }));

  const outputs = useMemo(() => outputsOf(store.items), [revision]);
  const sources = useMemo(() => sourcesOf(store.items), [revision]);
  // Workspaces that earn a row in the sidebar: the active one, the folders the
  // user picked (a folder with no chats yet would otherwise vanish), the
  // engine's folder, and every folder that already has chats. The joined form
  // is the identity the project lookup keys on, so streaming deltas — which bump
  // `revision` on every token — do not re-run the resolution.
  const workspaceSignature = useMemo(
    () =>
      mergeWorkspaces([
        activeWorkspace,
        ...pickedWorkspaces,
        store.cwd,
        ...store.threads.map((thread) => thread.cwd),
      ]).join("\n"),
    [activeWorkspace, pickedWorkspaces, revision],
  );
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
    setView((current) => (current === id ? "chat" : id));
  };

  const tryPromptInChat = (prompt: string) => {
    store.seedComposer(prompt);
    setView("chat");
    focusComposerOrChat();
  };

  const moreMenuActions: RailMoreActions = {
    onNewChat: () => {
      setView("chat");
      void newThread();
    },
    onNewProject: openNewProject,
    onBrowseWorkspace: () => void browseWorkspace(),
    onOpenSideChat: () => openSideChatTab(),
    onOpenTerminal: () => {
      setView("chat");
      openTerminalTab();
    },
    onOpenBrowser: () => {
      setView("chat");
      openBrowserPreviewTab();
    },
    onToggleRightPanel: () => {
      setView("chat");
      setRightPanelOpen((open) => !open);
    },
    onOpenSettings: (tab) => openSettings(tab),
    onRestart: restart,
  };

  const dismissError = () => {
    const shouldRestoreFocus = Boolean(
      view === "chat" &&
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

  return (
    <div className="app-shell">
      <WindowBar
        sidebarOpen={sidebarOpen}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        rightPanelOpen={rightPanelOpen}
        splitOpen={splitOpen}
        onToggleSidebar={() => setSidebarOpen((open) => !open)}
        onGoBack={() => void goBack()}
        onGoForward={() => void goForward()}
        onNewChat={() => {
          setView("chat");
          void newThread();
        }}
        onOpenSettings={() => openSettings()}
        onOpenAbout={() => openSettings("about")}
        onRestart={restart}
        onToggleRightPanel={() => setRightPanelOpen((open) => !open)}
        onToggleSplit={toggleSplit}
        onReload={() => window.location.reload()}
      />

      <div className="app-body">
        <IconRail
          active={view}
          splitOpen={splitOpen}
          tasksBadgeCount={runningTaskIds.size}
          moreMenuActions={moreMenuActions}
          onNewChat={() => {
            setView("chat");
            void newThread();
          }}
          onSelect={selectRailSection}
          onToggleSplit={toggleSplit}
          onOpenSettings={() => openSettings()}
        />

        {sidebarOpen && (
          <aside className="app-sidebar">
            <ThreadList
              threads={store.threads}
              activeThreadId={store.threadId}
              loading={store.threadsLoading || switching}
              onSelect={(id) => {
                setView("chat");
                void selectThread(id);
              }}
              onNew={() => {
                setView("chat");
                void newThread();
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
              workspaces={workspaces}
              projectInfo={projectInfo}
              activeWorkspace={activeWorkspace}
              onActivateWorkspace={chooseWorkspace}
              onNewChatIn={newChatIn}
              onBrowseWorkspace={() => void browseWorkspace()}
              onNewProject={openNewProject}
            />
          </aside>
        )}

        {view !== "chat" && (
          <main
            className={`app-main app-main--${view}`}
            aria-label={railPageLabel[view]}
          >
            {error && (
              <ErrorBanner
                message={error}
                severity={isDead ? "fatal" : "error"}
                onDismiss={isDead ? undefined : dismissError}
                onRestart={isDead ? restart : undefined}
              />
            )}
            {view === "plugins" ? (
              <PluginsPage
                cwd={store.cwd}
                onExit={() => setView("chat")}
                onTryPrompt={tryPromptInChat}
              />
            ) : view === "tasks" ? (
              <TasksPage
                connected={connected}
                cwd={store.cwd}
                activeThreadId={store.threadId}
                threads={store.threads}
                workspaces={workspaces}
                automations={automations}
                runningTaskIds={runningTaskIds}
                onCreateAutomation={createAutomation}
                onToggleAutomation={toggleAutomation}
                onRunAutomation={(id) => void runAutomationTask(id)}
                onDeleteAutomation={deleteAutomation}
                onOpenThread={(threadId) => {
                  setView("chat");
                  void selectThread(threadId);
                }}
                onExit={() => setView("chat")}
              />
            ) : view === "history" ? (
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
            ) : view === "worktrees" ? (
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
                  void selectThread(threadId);
                }}
                onExit={() => setView("chat")}
              />
            ) : (
              <AppsPage
                connected={connected}
                codexHome={store.engine?.codexHome?.trim() ?? ""}
                hasProvider={Boolean(store.provider)}
                onTryPrompt={tryPromptInChat}
                onOpenSettings={(tab) => openSettings(tab)}
                onLaunchSideChat={() => openSideChatTab()}
                onLaunchTerminal={() => {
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
          </main>
        )}

        <main className="app-main" hidden={view !== "chat"}>
          <TopBar
            title={title}
            quietTitle={store.items.length === 0 && title === "New chat"}
            connected={connected}
            providerName={provider?.name ?? null}
            rightPanelOpen={rightPanelOpen}
            splitOpen={splitOpen}
            onToggleRightPanel={() => setRightPanelOpen((open) => !open)}
            onToggleSplit={toggleSplit}
            onOpenSettings={() => openSettings()}
            onOpenAbout={() => openSettings("about")}
            onRestart={restart}
            onShare={() => {
              void navigator.clipboard?.writeText(title).catch(() => undefined);
            }}
          />

          {error && view === "chat" && (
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
              {splitOpen && (
                <TabBar
                  tabs={splitTabs.map((tab) => ({ id: tab.id, title: tab.title }))}
                  activeTabId={activeSplitTabId}
                  onSelect={selectSplitTab}
                  onClose={closeSplitTab}
                  onNewTab={openLauncherTab}
                />
              )}

              <div className="app-panes">
                <section
                  className="app-chat"
                  aria-label="Conversation"
                  tabIndex={-1}
                  ref={chatSectionRef}
                >
                  <Transcript workspaceName={activeWorkspace ? workspaceName(activeWorkspace) : null} />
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
                        onOpenSettings={() => openSettings("general")}
                      />
                    </div>
                  )}
                  <div className="app-composer-slot" ref={composerSlotRef}>
                    <Composer
                      permissionSlot={permissionPicker}
                      modelSlot={modelPicker}
                      contextSlot={
                        <ProjectBar
                          workspace={activeWorkspace}
                          workspaces={workspaces}
                          onActivate={chooseWorkspace}
                          onClear={clearWorkspace}
                          onBrowseFolder={() => void browseWorkspace()}
                          onNewProject={openNewProject}
                        />
                      }
                      busy={switching}
                    />
                  </div>
                </section>

                {splitOpen && (
                  <aside className="app-browser" aria-label="Workspace preview">
                    {splitTabs.map((tab) => (
                      <div
                        key={tab.id}
                        className="app-browser__pane"
                        hidden={tab.id !== activeSplitTabId}
                      >
                        {tab.kind === "launcher" ? (
                          <FileBrowser
                            cwd={store.connection === "starting" ? "" : store.cwd}
                            suggested={outputs.map((entry) => ({
                              id: entry.id,
                              name: entry.title,
                              path: entry.path ?? "",
                              kind: entry.kind === "image" ? "image" : "file",
                            }))}
                            onOpenFile={(path) => openFilePreviewTab(path)}
                            onOpenSideChat={() => openSideChatTab()}
                            onOpenTerminal={() => openTerminalTab()}
                            onOpenBrowser={() => openBrowserPreviewTab()}
                          />
                        ) : tab.kind === "file" ? (
                          <FilePreviewPane
                            path={tab.path}
                            cwd={store.cwd}
                            onOpenExternal={(path) => {
                              void openPath(path, store.cwd).catch((err) =>
                                store.pushError(errorMessage(err)),
                              );
                            }}
                            onOpenInBrowser={({ title: htmlTitle, htmlPath }) =>
                              openBrowserPreviewTab({ title: htmlTitle, htmlPath })
                            }
                          />
                        ) : tab.kind === "browser" ? (
                          <BrowserPreviewPane
                            initialUrl={tab.initialUrl}
                            htmlPath={tab.htmlPath}
                            cwd={store.cwd}
                            onTitleChange={(nextTitle) => updateSplitTabTitle(tab.id, nextTitle)}
                            onOpenExternal={(target) => {
                              const trimmed = typeof target === "string" ? target.trim() : "";
                              if (!trimmed) return;
                              if (/^https?:/i.test(trimmed)) {
                                void navigator.clipboard?.writeText(trimmed).catch(() => undefined);
                                return;
                              }
                              void openPath(trimmed, store.cwd).catch((err) =>
                                store.pushError(errorMessage(err)),
                              );
                            }}
                          />
                        ) : tab.kind === "sideChat" ? (
                          <SideChatPane
                            sessionId={tab.id}
                            initialThreadId={tab.initialThreadId}
                            initialCwd={tab.cwd || store.cwd}
                            active={splitOpen && view === "chat" && tab.id === activeSplitTabId}
                            connected={connected}
                            onTitleChange={(nextTitle) => updateSplitTabTitle(tab.id, nextTitle)}
                            onPromoteToMain={(promotedThreadId) =>
                              promoteSideChatTab(tab.id, promotedThreadId)
                            }
                            onOpenSettings={(settingsTarget) => openSettings(settingsTarget)}
                          />
                        ) : (
                          <TerminalPane
                            sessionKey={tab.id}
                            active={splitOpen && view === "chat" && tab.id === activeSplitTabId}
                            connected={connected}
                            cwd={tab.cwd || store.cwd}
                            platformOs={store.engine?.platformOs ?? null}
                          />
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
              />
            )}
          </div>
        </main>
      </div>

      <ApprovalStack />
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
      />
      <CreateProjectDialog
        open={createProjectOpen}
        onClose={() => {
          createProjectOpenRef.current = false;
          setCreateProjectOpen(false);
        }}
        onCreate={createProject}
        onPickFolder={pickFolder}
      />
    </div>
  );
}
