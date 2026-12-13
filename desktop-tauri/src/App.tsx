import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { connect, resetConnection } from "./lib/rpc";
import {
  archiveThread,
  deleteThread,
  listThreads,
  readThread,
  renameThread,
  resumeThread,
  startThread,
  updateThreadSettings,
} from "./lib/api/threads";
import { listModels, reasoningEffortsFor } from "./lib/api/models";
import { DEFAULT_PERMISSION_ID, listPermissionProfiles } from "./lib/api/permissions";
import { openPath } from "./lib/api/files";
import { pickFolder, workspaceProjects } from "./lib/api/workspaces";
import {
  loadActiveWorkspace,
  loadWorkspaces,
  mergeWorkspaces,
  sameWorkspace,
  saveActiveWorkspace,
  saveWorkspaces,
  workspaceKey,
} from "./lib/workspaces";
import {
  loadProjects,
  newProjectId,
  projectRefsFor,
  saveProjects,
  type UserProject,
} from "./lib/projects";
import { store } from "./store/appStore";
import type { EngineInfo, ThreadMeta, UiItem } from "./store/appStore";
import { Transcript } from "./components/Transcript";
import { Composer } from "./components/Composer";
import { ProjectBar } from "./components/composer/ProjectBar";
import { CreateProjectDialog } from "./components/CreateProjectDialog";
import { ApprovalStack } from "./components/ApprovalStack";
import { SettingsDialog } from "./components/SettingsDialog";
import { ErrorBanner } from "./components/panels/ErrorBanner";
import { ThreadList } from "./components/panels/ThreadList";
import { ModelPicker } from "./components/panels/ModelPicker";
import { PermissionPicker } from "./components/panels/PermissionPicker";
import { IconRail } from "./components/chrome/IconRail";
import { TopBar } from "./components/chrome/TopBar";
import { TabBar } from "./components/chrome/TabBar";
import { FileBrowser } from "./components/panels/FileBrowser";
import { RightPanel } from "./components/panels/RightPanel";
import { UsageLimitCard } from "./components/panels/UsageLimitCard";
import type { PanelEntry } from "./components/panels/RightPanel";
import type { SettingsTabKey } from "./components/panels/SettingsTabs";

// Guards the one-time boot against React StrictMode double-invoking effects in
// dev. A failed boot resets it so the Restart button can try again.
let bootStarted = false;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function engineInfo(init: unknown): EngineInfo | null {
  if (!init || typeof init !== "object") return null;
  const record = init as Record<string, unknown>;
  const text = (value: unknown): string =>
    typeof value === "string" && value ? value : "unknown";
  return {
    userAgent: text(record.userAgent),
    codexHome: text(record.codexHome),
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
async function refreshThreads(): Promise<void> {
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
    store.setThreads(page?.data ?? []);
  } catch (err) {
    store.clearThreadsStale();
    store.setThreadsLoading(false);
    console.warn("thread/list failed:", err);
  }
}

async function refreshModels(): Promise<void> {
  try {
    const page = await listModels();
    store.setModels(page?.data ?? []);
  } catch (err) {
    console.warn("model/list failed:", err);
  }
}

async function refreshPermissionProfiles(): Promise<void> {
  try {
    const page = await listPermissionProfiles({ cwd: store.cwd || undefined });
    store.setPermissionProfiles(page?.data ?? []);
  } catch (err) {
    console.warn("permissionProfile/list failed:", err);
  }
}

/**
 * New chats start in "Approve for me" (`:workspace`). The engine's own default
 * is read-only, and a managed requirement can forbid this profile, so a failed
 * update leaves the engine's choice in place rather than failing the chat.
 */
async function applyDefaultPermission(threadId?: string): Promise<void> {
  if (!threadId) return;
  try {
    await updateThreadSettings({ threadId, permissions: DEFAULT_PERMISSION_ID });
    store.setThreadMeta({ permissionProfile: DEFAULT_PERMISSION_ID });
  } catch (err) {
    console.warn("default permission profile failed:", err);
  }
}

async function boot(workspace: string | null): Promise<string | null> {
  const { cwd, init, provider } = await connect(store.handleMessage);
  store.setEngine(engineInfo(init));
  store.setProvider(provider ?? null);
  // `ephemeral` stays false: the desktop client must persist and resume
  // threads, not create a throwaway one per launch.
  let used = workspace;
  let result;
  try {
    result = await startThread({ cwd: workspace ?? cwd, ephemeral: false });
  } catch (err) {
    if (!workspace) throw err;
    // The remembered project can be renamed or deleted between launches; a
    // stale choice must not turn into a boot failure. Fall back to the folder
    // the engine was started in and forget it.
    used = null;
    saveActiveWorkspace(null);
    result = await startThread({ cwd, ephemeral: false });
  }
  // The first chat also seeds the active project, so an unset workspace still
  // shows the folder the session is actually running in.
  used = result?.cwd ?? used ?? cwd;
  store.attachThread(result?.thread, result?.cwd ?? cwd, metaOf(result));
  await applyDefaultPermission(result?.thread?.id);
  // Catalogue calls are independent of the chat surface: a failure here must
  // never fail the boot.
  void refreshThreads();
  // With a pinned provider the engine still reports the OpenAI catalogue,
  // which that backend does not serve; the picker is locked instead.
  if (!provider) void refreshModels();
  void refreshPermissionProfiles();
  return used;
}

export default function App() {
  const revision = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [bootError, setBootError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabKey>("general");
  const [switching, setSwitching] = useState(false);

  // Shell chrome. The reference layout keeps the rail always visible and lets
  // the sidebar, the second pane and the inspector collapse independently.
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const [splitOpen, setSplitOpen] = useState(false);

  // Projects shown in the sidebar. The active project is where the next chat
  // starts; every project's chats are listed under it, so this is a choice of
  // destination, not a filter. The engine has no project entity, so a project
  // is the repository root above the `cwd` its threads were started with.
  const [activeWorkspace, setActiveWorkspace] = useState<string | null>(loadActiveWorkspace);
  const [pickedWorkspaces, setPickedWorkspaces] = useState<string[]>(loadWorkspaces);
  // Project root per workspace key, resolved by Rust (`workspace_projects`).
  const [projectRoots, setProjectRoots] = useState<Record<string, string>>({});
  // Projects the user created by hand, which win over the derived git root.
  const [userProjects, setUserProjects] = useState<UserProject[]>(loadProjects);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);

  const runBoot = () => {
    bootStarted = true;
    // Boot creates the first thread, so it has to honour the remembered
    // project; `boot` reports back the one it actually used.
    void boot(loadActiveWorkspace())
      .then((used) => {
        setBootError(null);
        setActiveWorkspace(used);
      })
      .catch((err: unknown) => {
        const message = errorMessage(err);
        setBootError(message);
        store.markDead(message);
      });
  };

  useEffect(() => {
    if (bootStarted) return;
    runBoot();
    // `runBoot` only touches setters and module-level helpers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Notifications such as `thread/unarchived` invalidate the sidebar; refetch
  // once per invalidation rather than after every store revision.
  useEffect(() => {
    if (store.connection !== "ready" || !store.threadsStale) return;
    void refreshThreads();
  }, [revision]);

  const restart = () => {
    bootStarted = false;
    setBootError(null);
    resetConnection();
    store.markStarting();
    runBoot();
  };

  const connected = store.connection === "ready";
  const canEditThread = connected && !!store.threadId;

  /** Starts a thread in `folder` (or the engine's folder) and makes it active. */
  const startChatIn = async (folder: string | null | undefined) => {
    if (!connected || switching) return;
    setSwitching(true);
    try {
      const result = await startThread({ cwd: folder || undefined, ephemeral: false });
      store.attachThread(result?.thread, result?.cwd ?? folder ?? store.cwd, metaOf(result));
      await applyDefaultPermission(result?.thread?.id);
      void refreshThreads();
      setSplitOpen(false);
    } catch (err) {
      store.pushError(errorMessage(err));
    } finally {
      setSwitching(false);
    }
  };

  /** Remembers a folder in the sidebar and makes it the destination for new chats. */
  const rememberWorkspace = (path: string | null) => {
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
  const newThread = () => startChatIn(activeWorkspace ?? store.cwd);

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

  const openNewProject = () => setCreateProjectOpen(true);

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
    setCreateProjectOpen(false);
    setPickedWorkspaces((prev) => {
      const next = mergeWorkspaces([...folders, ...prev]);
      saveWorkspaces(next);
      return next;
    });
    rememberWorkspace(folders[0]);
  };

  const selectThread = async (id: string) => {
    if (!connected || switching || id === store.threadId) return;
    setSwitching(true);
    try {
      const result = await resumeThread({ threadId: id, excludeTurns: true });
      store.attachThread(result?.thread, result?.cwd ?? store.cwd, metaOf(result));
      // Opening a chat also selects its project, so the next new chat stays
      // next to the conversation the user is looking at.
      if (result?.cwd && !sameWorkspace(result.cwd, activeWorkspace)) {
        rememberWorkspace(result.cwd);
      }

      // Hydration source: on this engine version the paginated
      // `initialTurnsPage` comes back empty even for threads that do have
      // history, while `thread/read` replays the rollout reliably.
      let turns: unknown[] = result?.initialTurnsPage?.data ?? [];
      if (turns.length === 0) {
        try {
          const read = await readThread({ threadId: id, includeTurns: true });
          turns = read?.thread?.turns ?? [];
        } catch (err) {
          console.warn("thread/read failed:", err);
        }
      }
      store.hydrateItems(turns);
      setSplitOpen(false);

      // A thread resumes with the model it was created under. Under a pinned
      // provider that model may not exist, so carry the provider's model over.
      const pinned = store.provider?.model;
      if (pinned && result?.model !== pinned) {
        try {
          await updateThreadSettings({ threadId: id, model: pinned });
          store.setThreadMeta({ model: pinned });
        } catch (err) {
          store.pushError(errorMessage(err));
        }
      }
    } catch (err) {
      store.pushError(errorMessage(err));
    } finally {
      setSwitching(false);
    }
  };

  const rename = async (id: string, name: string) => {
    try {
      await renameThread({ threadId: id, name });
      store.setThreadName(id, name);
    } catch (err) {
      store.pushError(errorMessage(err));
    }
  };

  const archive = async (id: string) => {
    try {
      await archiveThread({ threadId: id });
      store.removeThread(id);
      // Archiving the open thread would leave the composer pointed at a
      // thread the sidebar no longer offers; move to a fresh one.
      if (id === store.threadId) await newThread();
    } catch (err) {
      store.pushError(errorMessage(err));
    }
  };

  const remove = async (id: string) => {
    try {
      await deleteThread({ threadId: id });
      store.removeThread(id);
      // Deleting the open thread leaves the engine pointing at a thread that
      // no longer exists; move the UI to a fresh one.
      if (id === store.threadId) await newThread();
    } catch (err) {
      store.pushError(errorMessage(err));
    }
  };

  const selectModel = async (id: string) => {
    const threadId = store.threadId;
    if (!threadId || !connected || store.provider) return;
    try {
      await updateThreadSettings({ threadId, model: id });
      store.setThreadMeta({ model: id });
    } catch (err) {
      store.pushError(errorMessage(err));
    }
  };

  const selectEffort = async (next: string | null) => {
    const threadId = store.threadId;
    if (!threadId || !connected || store.provider) return;
    try {
      await updateThreadSettings({ threadId, effort: next });
      store.setThreadMeta({ effort: next });
    } catch (err) {
      store.pushError(errorMessage(err));
    }
  };

  const selectPermission = async (id: string) => {
    const threadId = store.threadId;
    if (!threadId || !connected) return;
    try {
      await updateThreadSettings({ threadId, permissions: id });
      store.setThreadMeta({ permissionProfile: id });
    } catch (err) {
      store.pushError(errorMessage(err));
    }
  };

  // Opens the settings sheet on a specific tab. The Help -> About item and the
  // rail's gear both land here, so the About panel is reachable.
  const openSettings = (tab: SettingsTabKey = "general") => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  };

  // Native menu events (see src-tauri/src/menu.rs). The listener is optional:
  // in a plain browser the import fails and the app keeps working.
  const actions = useRef({
    newThread,
    openSettings: () => openSettings(),
    toggleSidebar: () => setSidebarOpen((open) => !open),
    togglePanel: () => setRightPanelOpen((open) => !open),
    reload: () => window.location.reload(),
  });
  actions.current = {
    newThread,
    openSettings: () => openSettings(),
    toggleSidebar: () => setSidebarOpen((open) => !open),
    togglePanel: () => setRightPanelOpen((open) => !open),
    reload: () => window.location.reload(),
  };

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
          openSettings("model");
          break;
        case "approvals":
          openSettings("permissions");
          break;
        case "status":
          openSettings("general");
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
          const off = await listen(event, () => run());
          if (cancelled) off();
          else offs.push(off);
        };
        await bind("desktop://new-chat", () => void actions.current.newThread());
        await bind("desktop://settings", () => actions.current.openSettings());
        await bind("desktop://about", () => openSettings("about"));
        await bind("desktop://toggle-sidebar", () => actions.current.toggleSidebar());
        await bind("desktop://toggle-panel", () => actions.current.togglePanel());
        await bind("desktop://reload", () => actions.current.reload());
      } catch {
        // Not running inside Tauri (or the menu plugin is unavailable).
      }
    })();
    return () => {
      cancelled = true;
      for (const off of offs) off();
    };
  }, []);

  // The newest error wins: a stale boot error must not mask a live failure.
  const error = store.errorText || bootError;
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
  const modelOptions = provider
    ? [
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
      disabled={!canEditThread || !!provider}
    />
  );

  const permissionPicker = (
    <PermissionPicker
      profiles={profileOptions}
      selectedId={store.permissionProfile}
      onSelect={(id) => void selectPermission(id)}
      disabled={!canEditThread}
    />
  );

  return (
    <div className="app-shell">
      <IconRail
        active="chat"
        onNewChat={() => void newThread()}
        onSelect={() => setSidebarOpen(true)}
        onOpenSettings={() => openSettings()}
      />

      {sidebarOpen && (
        <aside className="app-sidebar">
          <ThreadList
            threads={store.threads}
            activeThreadId={store.threadId}
            loading={store.threadsLoading || switching}
            onSelect={(id) => void selectThread(id)}
            onNew={() => void newThread()}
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

      <main className="app-main">
        <TopBar
          title={title}
          connected={connected}
          providerName={provider?.name ?? null}
          rightPanelOpen={rightPanelOpen}
          splitOpen={splitOpen}
          onToggleRightPanel={() => setRightPanelOpen((open) => !open)}
          onToggleSplit={() => {
            const next = !splitOpen;
            setSplitOpen(next);
            // Below ~1280px the chat column cannot hold split panes and the
            // 300px inspector at once, so the inspector steps aside.
            if (next && window.innerWidth < 1280) setRightPanelOpen(false);
          }}
          onOpenSettings={() => openSettings()}
          onRestart={restart}
          onShare={() => {
            void navigator.clipboard?.writeText(title).catch(() => undefined);
          }}
        />

        {error && (
          <ErrorBanner
            message={error}
            severity={isDead ? "fatal" : "error"}
            // A fatal banner must not leave the app in a dead, unexplainable
            // state, so dismissal is only offered for recoverable errors.
            onDismiss={
              isDead
                ? undefined
                : () => {
                    setBootError(null);
                    store.clearError();
                  }
            }
            onRestart={isDead ? restart : undefined}
          />
        )}

        <div className="app-workspace">
          <div className="app-center">
            {splitOpen && (
              <TabBar
                tabs={[{ id: store.threadId ?? "new", title }]}
                activeTabId={store.threadId ?? "new"}
                onSelect={() => undefined}
                onNewTab={() => void newThread()}
              />
            )}

            <div className="app-panes">
              <section className="app-chat" aria-label="Conversation">
                <Transcript />
                {store.quotaExhausted && (
                  <div className="app-usage">
                    <UsageLimitCard />
                  </div>
                )}
                <div className="app-composer-slot">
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
                <aside className="app-browser" aria-label="New tab">
                  <FileBrowser
                    cwd={store.cwd}
                    suggested={outputs.map((entry) => ({
                      id: entry.id,
                      name: entry.title,
                      path: entry.path ?? "",
                      kind: "file",
                    }))}
                    onOpenFile={(path) => {
                      void openPath(path).catch((err) => store.pushError(errorMessage(err)));
                    }}
                  />
                </aside>
              )}
            </div>
          </div>

          {rightPanelOpen && (
            <RightPanel
              outputs={outputs}
              sources={sources}
              onClose={() => setRightPanelOpen(false)}
            />
          )}
        </div>
      </main>

      <ApprovalStack />
      <SettingsDialog
        // A modal dialog lives in the browser's top layer, which would hide the
        // approval card and make every control behind it inert. Step aside while
        // a request is waiting for an answer.
        open={settingsOpen && store.serverRequests.length === 0}
        onClose={() => setSettingsOpen(false)}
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
      />
      <CreateProjectDialog
        open={createProjectOpen}
        onClose={() => setCreateProjectOpen(false)}
        onCreate={createProject}
        onPickFolder={pickFolder}
      />
    </div>
  );
}
