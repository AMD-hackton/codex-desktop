import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { Icon } from "../icons";
import {
  getAppearanceSnapshot,
  subscribeAppearance,
} from "../../lib/appearance";
import { listThreads } from "../../lib/api/threads";
import type { Thread } from "../../lib/protocol/v2/Thread";
import type { ProjectRef } from "../../lib/projects";
import { store } from "../../store/appStore";
import {
  loadCollapsedProjects,
  loadSortOldestFirst,
  sameWorkspace,
  saveCollapsedProjects,
  saveSortOldestFirst,
  workspaceKey,
  workspaceName,
} from "../../lib/workspaces";
import {
  InterfaceModeMenu,
  type InterfaceModeMenuAnchor,
} from "./InterfaceModeMenu";
import "./thread-list.css";

export interface ThreadListProps {
  threads: Thread[];
  activeThreadId: string | null;
  loading?: boolean;
  onSelect(id: string): void;
  onNew(): void;
  onOpenInSideChat?(id: string): void;
  onRename?(id: string, name: string): void;
  onArchive?(id: string): void;
  onDelete?(id: string): void;
  onRenameProject?(projectKey: string, paths: string[], name: string): void;
  onArchiveProject?(projectKey: string, paths: string[]): void;
  onDeleteProject?(projectKey: string, paths: string[]): void;
  onArchiveWorkspace?(path: string): void;
  onDeleteWorkspace?(path: string): void;
  /** Workspace folders shown in the sidebar; threads are grouped by their cwd. */
  workspaces?: string[];
  /**
   * Project identity per workspace key: user-created projects first, then the
   * repository root resolved by Rust.
   */
  projectInfo?: Record<string, ProjectRef>;
  /** Workspace new chats start in; highlighted in the list. */
  activeWorkspace?: string | null;
  /** Selects the workspace new chats go to. */
  onActivateWorkspace?(path: string): void;
  /** Starts a chat inside one workspace. */
  onNewChatIn?(path: string): void;
  /** Opens the "Create project" dialog from the header's `+`. */
  onNewProject?(): void;
  /** Whether more chats are available to paginate in the sidebar. */
  hasMoreThreads?: boolean;
  /** Whether a pagination request for older chats is currently in flight. */
  loadingMoreThreads?: boolean;
  /** Loads the next page of threads into the sidebar. */
  onLoadMoreThreads?(): void;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const MENU_WIDTH = 172;
const MENU_ITEM_HEIGHT = 30;
const MENU_ITEM_GAP = 1;
const MENU_PADDING = 8;
const SEARCH_DEBOUNCE_MS = 180;
const EMPTY_THREADS: Thread[] = [];

function relativeTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const elapsed = Math.max(0, Date.now() - seconds * 1000);
  if (elapsed < MINUTE) return "just now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)}h ago`;
  if (elapsed < 7 * DAY) return `${Math.floor(elapsed / DAY)}d ago`;

  const date = new Date(seconds * 1000);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  const month = date.toLocaleString(undefined, { month: "short" });
  return sameYear
    ? `${month} ${date.getDate()}`
    : `${month} ${date.getDate()}, ${date.getFullYear()}`;
}

function shortCwd(path: string): string {
  const separator = path.includes("\\") ? "\\" : "/";
  const segments = path.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) return path;
  if (segments.length <= 3) {
    const keepRoot = segments.length === 1 && /[\\/]$/.test(path);
    return segments.join(separator) + (keepRoot ? separator : "");
  }
  const lead = path.startsWith("/") ? "…/" : "…\\";
  return `${lead}${segments.slice(-3).join(separator)}`;
}

function firstLine(text: string | null | undefined): string {
  const value = typeof text === "string" ? text : "";
  const line = value.trim().split(/\r?\n/, 1)[0] ?? "";
  return line.length > 140 ? `${line.slice(0, 140)}…` : line;
}

function titleOf(thread: Thread): string {
  const name = thread.name?.trim();
  if (name) return name;
  return firstLine(thread.preview) || "Untitled thread";
}

function lastActivityOf(thread: Thread): number {
  const candidates = [thread.recencyAt, thread.updatedAt, thread.createdAt];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  }
  return 0;
}

/** Secondary row metadata: kept from the previous list, shown as a tooltip. */
function metaOf(thread: Thread): string {
  const cwd = typeof thread.cwd === "string" && thread.cwd ? shortCwd(thread.cwd) : "";
  const time = relativeTime(lastActivityOf(thread));
  return [cwd, time].filter(Boolean).join(" · ");
}

type RowMenu =
  | {
      kind: "thread";
      threadId: string;
      top: number;
      left: number;
    }
  | {
      kind: "project";
      projectKey: string;
      label: string;
      paths: string[];
      newChatPath: string | null;
      top: number;
      left: number;
    }
  | {
      kind: "workspace";
      projectKey: string;
      path: string;
      label: string;
      top: number;
      left: number;
    };

type ProjectRenameDraft = {
  key: string;
  paths: string[];
  currentLabel: string;
};

/** One workspace row: a folder plus the chats that ran in it. */
type WorkspaceGroup = {
  path: string;
  label: string;
  threads: Thread[];
};

/**
 * One project section: a repository and every workspace folder inside it. A
 * folder outside any repository is its own project, so nothing is dropped.
 */
type ProjectGroup = {
  /** Comparison key: the project root, or "" for threads without a cwd. */
  key: string;
  path: string;
  label: string;
  workspaces: WorkspaceGroup[];
};

export function ThreadList({
  threads,
  activeThreadId,
  loading = false,
  onSelect,
  onNew,
  onOpenInSideChat,
  onRename,
  onArchive,
  onDelete,
  onRenameProject,
  onArchiveProject,
  onDeleteProject,
  onArchiveWorkspace,
  onDeleteWorkspace,
  workspaces = [],
  projectInfo = {},
  activeWorkspace = null,
  onActivateWorkspace,
  onNewChatIn,
  onNewProject,
  hasMoreThreads = false,
  loadingMoreThreads = false,
  onLoadMoreThreads,
}: ThreadListProps) {
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const interfaceMode = appearance.interfaceMode;

  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [renamingProject, setRenamingProject] = useState<ProjectRenameDraft | null>(null);
  const [draftProjectName, setDraftProjectName] = useState("");
  const [menu, setMenu] = useState<RowMenu | null>(null);
  const [focusRowId, setFocusRowId] = useState<string | null>(null);
  const [focusProjectKey, setFocusProjectKey] = useState<string | null>(null);
  const [modeMenuAnchor, setModeMenuAnchor] = useState<InterfaceModeMenuAnchor | null>(null);
  const [modeMenuTrigger, setModeMenuTrigger] = useState<HTMLElement | null>(null);
  const [modeMenuInitialFocus, setModeMenuInitialFocus] = useState<"checked" | "first" | "last">(
    "checked",
  );
  const [sortOpen, setSortOpen] = useState(false);
  // Chat order: newest first by default, oldest first when the user asked.
  const [oldestFirst, setOldestFirst] = useState(loadSortOldestFirst);
  // Folded projects; the keys are normalised so a project stays folded after a
  // restart and regardless of the path spelling the engine reports.
  const [collapsed, setCollapsed] = useState<Set<string>>(
    () => new Set(loadCollapsedProjects()),
  );

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchButtonRef = useRef<HTMLButtonElement | null>(null);
  const searchReturnRef = useRef<HTMLButtonElement | null>(null);
  const headerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const sortRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const projectButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const newChatRef = useRef<HTMLButtonElement | null>(null);
  // Return focus to the interface mode header trigger when the popover closes.
  const modeReturnRef = useRef<HTMLElement | null>(null);

  const isConnected = useSyncExternalStore(
    store.subscribeShell,
    () => store.isConnected,
    () => store.isConnected,
  );
  const [remoteSearchState, setRemoteSearchState] = useState<{
    query: string;
    threads: Thread[];
  } | null>(null);
  const [remoteSearching, setRemoteSearching] = useState(false);
  const searchSeqRef = useRef(0);

  const trimmedQuery = query.trim();
  const needle = trimmedQuery.toLowerCase();

  useEffect(
    () =>
      store.subscribeThreadRemoved((removedId) => {
        setRemoteSearchState((prev) => {
          if (!prev || !prev.threads.some((thread) => thread.id === removedId)) {
            return prev;
          }
          return {
            ...prev,
            threads: prev.threads.filter((thread) => thread.id !== removedId),
          };
        });
      }),
    [],
  );

  useEffect(() => {
    if (!trimmedQuery || !isConnected) {
      searchSeqRef.current += 1;
      setRemoteSearchState(null);
      setRemoteSearching(false);
      return;
    }

    const seq = ++searchSeqRef.current;
    let cancelled = false;
    setRemoteSearching(true);

    const timer = window.setTimeout(() => {
      if (cancelled || !store.isConnected) {
        if (!cancelled && seq === searchSeqRef.current) {
          setRemoteSearching(false);
        }
        return;
      }

      void listThreads({
        searchTerm: trimmedQuery,
        archived: false,
        limit: 50,
        modelProviders: [],
        sourceKinds: ["cli", "vscode", "appServer"],
      })
        .then((res) => {
          if (cancelled || seq !== searchSeqRef.current || !store.isConnected) {
            return;
          }
          setRemoteSearchState({
            query: trimmedQuery,
            threads: Array.isArray(res?.data) ? res.data : [],
          });
        })
        .catch(() => {
          if (cancelled || seq !== searchSeqRef.current) return;
          setRemoteSearchState(null);
        })
        .finally(() => {
          if (!cancelled && seq === searchSeqRef.current) {
            setRemoteSearching(false);
          }
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [trimmedQuery, isConnected]);

  const remoteSearchThreads =
    trimmedQuery && remoteSearchState?.query === trimmedQuery
      ? remoteSearchState.threads
      : EMPTY_THREADS;

  const remoteMatchIds = useMemo(
    () => new Set(remoteSearchThreads.map((thread) => thread.id)),
    [remoteSearchThreads],
  );

  const mergedThreads = useMemo(() => {
    if (!needle || remoteSearchThreads.length === 0) return threads;
    const seen = new Set(threads.map((thread) => thread.id));
    const extra = remoteSearchThreads.filter((thread) => !seen.has(thread.id));
    return extra.length > 0 ? [...threads, ...extra] : threads;
  }, [threads, needle, remoteSearchThreads]);

  // The engine has no project entity: a thread only records its `cwd`. The
  // sidebar groups that folder under a project: a user-created project when one
  // claims the folder, otherwise the nearest repository root (Rust
  // `workspace_projects`). Either way `repo/app` and `repo/server` can share one
  // project row while each folder keeps its own workspace row, and
  // known-but-empty folders still get a row — that is how a freshly opened
  // folder appears before its first chat.
  const projects = useMemo(() => {
    const projectByKey = new Map<string, ProjectGroup>();
    const workspaceByKey = new Map<string, WorkspaceGroup>();

    const projectFor = (ref: ProjectRef): ProjectGroup => {
      const key = ref.key || "";
      let project = projectByKey.get(key);
      if (!project) {
        project = {
          key,
          path: ref.path,
          label: ref.label || "No workspace",
          workspaces: [],
        };
        projectByKey.set(key, project);
      }
      return project;
    };

    // Same fallback as App: a folder with no resolved root is its own project.
    const refFor = (path: string): ProjectRef => {
      const key = path ? workspaceKey(path) : "";
      return (
        (key && projectInfo[key]) || {
          key,
          label: path ? workspaceName(path) || path : "No workspace",
          path,
        }
      );
    };

    const workspaceFor = (path: string): WorkspaceGroup => {
      const key = path ? workspaceKey(path) : "";
      let workspace = workspaceByKey.get(key);
      if (!workspace) {
        workspace = {
          path,
          label: path ? workspaceName(path) || path : "No workspace",
          threads: [],
        };
        workspaceByKey.set(key, workspace);
        projectFor(refFor(path)).workspaces.push(workspace);
      }
      return workspace;
    };

    for (const path of workspaces) {
      if (typeof path === "string" && path.trim()) workspaceFor(path);
    }
    for (const thread of mergedThreads) {
      const path = typeof thread.cwd === "string" ? thread.cwd : "";
      workspaceFor(path).threads.push(thread);
    }

    const newestOf = (workspace: WorkspaceGroup) =>
      workspace.threads.reduce((max, thread) => Math.max(max, lastActivityOf(thread)), 0);
    const newest = (project: ProjectGroup) =>
      project.workspaces.reduce((max, workspace) => Math.max(max, newestOf(workspace)), 0);
    const activeProjectKey = activeWorkspace
      ? refFor(activeWorkspace).key
      : "";

    const list = [...projectByKey.values()];
    const dir = oldestFirst ? -1 : 1;
    for (const project of list) {
      for (const workspace of project.workspaces) {
        workspace.threads.sort((a, b) => dir * (lastActivityOf(b) - lastActivityOf(a)));
      }
      // Inside a project the active workspace stays first (it is where New chat
      // lands and may have no chats yet), then the most recently used ones.
      project.workspaces.sort((a, b) => {
        const activeA = sameWorkspace(a.path, activeWorkspace) ? 1 : 0;
        const activeB = sameWorkspace(b.path, activeWorkspace) ? 1 : 0;
        if (activeA !== activeB) return activeB - activeA;
        const timeA = newestOf(a);
        const timeB = newestOf(b);
        if ((timeA === 0) !== (timeB === 0)) return timeA === 0 ? 1 : -1;
        const delta = dir * (timeB - timeA);
        return delta !== 0 ? delta : a.label.localeCompare(b.label);
      });
    }
    list.sort((a, b) => {
      const activeA = activeProjectKey && a.key === activeProjectKey ? 1 : 0;
      const activeB = activeProjectKey && b.key === activeProjectKey ? 1 : 0;
      if (activeA !== activeB) return activeB - activeA;
      const timeA = newest(a);
      const timeB = newest(b);
      if ((timeA === 0) !== (timeB === 0)) return timeA === 0 ? 1 : -1;
      const delta = dir * (timeB - timeA);
      return delta !== 0 ? delta : a.label.localeCompare(b.label);
    });
    return list;
  }, [mergedThreads, workspaces, projectInfo, activeWorkspace, oldestFirst]);

  // A search matches a project (all of its workspaces are kept), a workspace
  // (all of its chats are kept) or a chat. Empty branches are not results.
  const projectsShown = useMemo(() => {
    if (!needle) return projects;
    const matches = (text: string) => text.toLowerCase().includes(needle);
    return projects
      .map((project) => {
        if (matches(project.label) || matches(project.path)) return project;
        const workspaces = project.workspaces
          .map((workspace) => {
            if (matches(workspace.label) || matches(workspace.path)) return workspace;
            return {
              ...workspace,
              threads: workspace.threads.filter(
                (thread) =>
                  remoteMatchIds.has(thread.id) ||
                  `${thread.name ?? ""}\n${thread.preview ?? ""}`.toLowerCase().includes(needle),
              ),
            };
          })
          .filter((workspace) => workspace.threads.length > 0);
        return { ...project, workspaces };
      })
      .filter((project) => project.workspaces.length > 0);
  }, [projects, needle, remoteMatchIds]);

  const visible = useMemo(
    () =>
      projectsShown.flatMap((project) =>
        !needle && collapsed.has(project.key)
          ? []
          : project.workspaces.flatMap((workspace) => workspace.threads),
      ),
    [projectsShown, needle, collapsed],
  );

  const toggleProject = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      saveCollapsedProjects([...next]);
      return next;
    });
  };

  const removeCollapsedKey = (key: string) => {
    setCollapsed((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      saveCollapsedProjects([...next]);
      return next;
    });
  };

  const canOpenSide = Boolean(onOpenInSideChat);
  const canRename = Boolean(onRename);
  const canArchive = Boolean(onArchive);
  const canDelete = Boolean(onDelete);
  const hasRowMenu = canRename || canArchive || canDelete || canOpenSide;

  const canNewChatIn = Boolean(onNewChatIn);
  const canRenameProject = Boolean(onRenameProject);
  const canArchiveProject = Boolean(onArchiveProject);
  const canDeleteProject = Boolean(onDeleteProject);
  const hasProjectMenuFor = (project: ProjectGroup, newChatPath: string | null) =>
    (canNewChatIn && Boolean(newChatPath)) ||
    (canRenameProject &&
      Boolean(project.key) &&
      project.workspaces.some((workspace) => Boolean(workspace.path))) ||
    canArchiveProject ||
    canDeleteProject;

  const canArchiveWorkspace = Boolean(onArchiveWorkspace);
  const canDeleteWorkspace = Boolean(onDeleteWorkspace);
  const hasWorkspaceMenuFor = (workspace: WorkspaceGroup) =>
    Boolean(workspace.path) &&
    (canNewChatIn || canArchiveWorkspace || canDeleteWorkspace);

  const menuThread =
    menu?.kind === "thread"
      ? (mergedThreads.find((thread) => thread.id === menu.threadId) ?? null)
      : null;

  useEffect(() => {
    if (!menu) return;
    if (menu.kind === "thread") {
      if (!mergedThreads.some((thread) => thread.id === menu.threadId)) setMenu(null);
      return;
    }
    if (menu.kind === "project") {
      if (!projectsShown.some((project) => project.key === menu.projectKey)) {
        setMenu(null);
      }
      return;
    }
    const project = projectsShown.find((item) => item.key === menu.projectKey);
    if (!project || !project.workspaces.some((w) => sameWorkspace(w.path, menu.path))) {
      setMenu(null);
    }
  }, [menu, mergedThreads, projectsShown]);

  useEffect(() => {
    if (!renamingId) return;
    if (!mergedThreads.some((thread) => thread.id === renamingId)) {
      setRenamingId(null);
      setDraftName("");
    }
  }, [renamingId, mergedThreads]);

  useEffect(() => {
    if (!renamingProject) return;
    if (!projectsShown.some((project) => project.key === renamingProject.key)) {
      setRenamingProject(null);
      setDraftProjectName("");
    }
  }, [renamingProject, projectsShown]);

  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [menu]);

  useEffect(() => {
    if (!menu) return undefined;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (menuRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      setMenu(null);
      // The browser focuses the clicked control after pointerdown; only step in
      // when the click landed on something that cannot hold focus, so a
      // keyboard user is not dropped on <body>.
      const element = target instanceof Element ? target : null;
      if (!element?.closest("button, a[href], input, select, textarea, [tabindex]")) {
        triggerRef.current?.focus();
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setMenu(null);
      triggerRef.current?.focus();
    };
    const handleResize = () => setMenu(null);
    const handleScroll = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      setMenu(null);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleEscape, true);
    window.addEventListener("resize", handleResize);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleEscape, true);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [menu]);

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  const closeSort = (restoreFocus: boolean) => {
    setSortOpen(false);
    if (restoreFocus) headerRef.current?.focus();
  };

  useEffect(() => {
    if (!sortOpen) return;
    const node = sortRef.current;
    const target =
      node?.querySelector<HTMLElement>('[aria-checked="true"]') ??
      node?.querySelector<HTMLElement>('[role="menuitem"], [role="menuitemradio"]');
    target?.focus();
  }, [sortOpen]);

  // The sort menu hangs off the header, so a pointer anywhere else closes it.
  useEffect(() => {
    if (!sortOpen) return undefined;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (headerRef.current?.contains(target)) return;
      if (sortRef.current?.contains(target)) return;
      const focusInsideSort = sortRef.current?.contains(document.activeElement) ?? false;
      setSortOpen(false);
      // The browser focuses the clicked control after pointerdown; only step in
      // when the click landed on something that cannot hold focus while focus was
      // inside the menu, so a user is not dropped on <body>.
      const element = target instanceof Element ? target : target.parentElement;
      if (
        focusInsideSort &&
        !element?.closest("button, a[href], input, select, textarea, [tabindex]")
      ) {
        headerRef.current?.focus();
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeSort(true);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleEscape, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleEscape, true);
    };
  }, [sortOpen]);

  const chooseSort = (oldest: boolean) => {
    closeSort(true);
    setOldestFirst(oldest);
    saveSortOldestFirst(oldest);
  };

  const handleSortKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      closeSort(true);
      return;
    }

    const items = Array.from(
      sortRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]') ??
        [],
    );
    if (items.length === 0) return;
    const current = items.findIndex((item) => item === document.activeElement);

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (current < 0) {
        items[event.key === "ArrowUp" ? items.length - 1 : 0]?.focus();
        return;
      }
      const delta = event.key === "ArrowDown" ? 1 : -1;
      items[(current + delta + items.length) % items.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  useEffect(() => {
    if (!focusRowId) return;
    rowRefs.current.get(focusRowId)?.focus();
    setFocusRowId(null);
  }, [focusRowId]);

  useEffect(() => {
    if (!focusProjectKey) return;
    const button = projectButtonRefs.current.get(focusProjectKey);
    if (button) button.focus();
    else newChatRef.current?.focus();
    setFocusProjectKey(null);
  }, [focusProjectKey]);

  const cancelProjectRename = () => {
    setRenamingProject(null);
    setDraftProjectName("");
  };

  const startRename = (thread: Thread) => {
    cancelProjectRename();
    setMenu(null);
    setRenamingId(thread.id);
    setDraftName(thread.name?.trim() || firstLine(thread.preview));
  };

  const cancelRename = () => {
    setRenamingId(null);
    setDraftName("");
  };

  const commitRename = (id: string, currentName?: string | null) => {
    const name = draftName.trim();
    if (!name) return; // keep the editor open rather than silently dropping input
    if (name !== (currentName ?? "").trim()) onRename?.(id, name);
    cancelRename();
    setFocusRowId(id);
  };

  const startRenameProject = (
    key: string,
    paths: string[],
    currentLabel: string,
  ) => {
    cancelRename();
    setMenu(null);
    setRenamingProject({ key, paths, currentLabel });
    setDraftProjectName(currentLabel);
  };

  const commitProjectRename = () => {
    if (!renamingProject) return;
    const name = draftProjectName.trim();
    if (!name) return; // keep the editor open rather than silently dropping input
    const targetKey = renamingProject.key;
    if (name !== renamingProject.currentLabel.trim()) {
      onRenameProject?.(targetKey, renamingProject.paths, name);
    }
    cancelProjectRename();
    setFocusProjectKey(targetKey);
  };

  const closeMenu = (restoreFocus: boolean) => {
    setMenu(null);
    if (restoreFocus) triggerRef.current?.focus();
  };

  const positionMenu = (trigger: HTMLButtonElement, actionCount: number) => {
    cancelRename();
    cancelProjectRename();
    setModeMenuAnchor(null);
    setSortOpen(false);
    triggerRef.current = trigger;
    const rect = trigger.getBoundingClientRect();
    const height =
      actionCount * MENU_ITEM_HEIGHT + (actionCount - 1) * MENU_ITEM_GAP + MENU_PADDING;
    const below = rect.bottom + 4;
    const top =
      below + height > window.innerHeight - 8
        ? Math.max(8, rect.top - height - 4)
        : below;
    const left = Math.max(
      8,
      Math.min(rect.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - 8),
    );
    return { top, left };
  };

  const openRowMenu = (thread: Thread, trigger: HTMLButtonElement) => {
    const canOpenThreadInSide = canOpenSide && thread.id !== activeThreadId;
    const actionCount =
      (canOpenThreadInSide ? 1 : 0) +
      (canRename ? 1 : 0) +
      (canArchive ? 1 : 0) +
      (canDelete ? 1 : 0);
    if (actionCount === 0) return;
    const pos = positionMenu(trigger, actionCount);
    setMenu({ kind: "thread", threadId: thread.id, ...pos });
  };

  const openProjectMenu = (
    project: ProjectGroup,
    newChatPath: string | null,
    trigger: HTMLButtonElement,
  ) => {
    const paths = project.workspaces.map((w) => w.path).filter(Boolean);
    const canNewHere = canNewChatIn && Boolean(newChatPath);
    const canRenameHere = canRenameProject && Boolean(project.key) && paths.length > 0;
    const actionCount =
      (canNewHere ? 1 : 0) +
      (canRenameHere ? 1 : 0) +
      (canArchiveProject ? 1 : 0) +
      (canDeleteProject ? 1 : 0);
    if (actionCount === 0) return;
    const pos = positionMenu(trigger, actionCount);
    setMenu({
      kind: "project",
      projectKey: project.key,
      label: project.label,
      paths,
      newChatPath,
      ...pos,
    });
  };

  const openWorkspaceMenu = (
    projectKey: string,
    workspace: WorkspaceGroup,
    trigger: HTMLButtonElement,
  ) => {
    if (!workspace.path) return;
    const actionCount =
      (canNewChatIn ? 1 : 0) +
      (canArchiveWorkspace ? 1 : 0) +
      (canDeleteWorkspace ? 1 : 0);
    if (actionCount === 0) return;
    const pos = positionMenu(trigger, actionCount);
    setMenu({
      kind: "workspace",
      projectKey,
      path: workspace.path,
      label: workspace.label,
      ...pos,
    });
  };

  const runMenuAction = (action: () => void) => {
    setMenu(null);
    action();
  };

  /**
   * Archive/delete remove the row under the menu, so focus has to be handed to
   * a surviving neighbour (or the "New chat" row) after the action commits.
   */
  const runRowRemoval = (id: string, action: () => void) => {
    const index = visible.findIndex((thread) => thread.id === id);
    const neighbour =
      index >= 0 ? (visible[index + 1] ?? visible[index - 1] ?? null) : null;
    if (neighbour) setFocusRowId(neighbour.id);
    else newChatRef.current?.focus();
    runMenuAction(action);
  };

  const runGroupRemoval = (
    target:
      | { kind: "project"; projectKey: string }
      | { kind: "workspace"; projectKey: string },
    action: () => void,
  ) => {
    if (target.kind === "project") {
      removeCollapsedKey(target.projectKey);
      const index = projectsShown.findIndex(
        (project) => project.key === target.projectKey,
      );
      const neighbour =
        index >= 0
          ? (projectsShown[index + 1] ?? projectsShown[index - 1] ?? null)
          : null;
      if (neighbour) setFocusProjectKey(neighbour.key);
      else newChatRef.current?.focus();
    } else {
      setFocusProjectKey(target.projectKey);
    }
    runMenuAction(action);
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
    );
    if (items.length === 0) return;
    const current = items.findIndex((item) => item === document.activeElement);

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (current < 0) {
        items[event.key === "ArrowUp" ? items.length - 1 : 0]?.focus();
        return;
      }
      const delta = event.key === "ArrowDown" ? 1 : -1;
      items[(current + delta + items.length) % items.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    } else if (event.key === "Tab") {
      // Move focus back to the trigger before the row unmounts, then let the
      // browser continue the Tab move from there.
      closeMenu(true);
    }
  };

  const openSearch = () => {
    if (searchOpen) {
      searchInputRef.current?.focus();
      return;
    }
    setSearchOpen(true);
  };

  const openModeMenu = (
    trigger: HTMLButtonElement,
    initialFocus: "checked" | "first" | "last" = "checked",
  ) => {
    const rect = trigger.getBoundingClientRect();
    modeReturnRef.current = trigger;
    setModeMenuTrigger(trigger);
    setModeMenuInitialFocus(initialFocus);
    setMenu(null); // one popover at a time
    setSortOpen(false);
    setModeMenuAnchor({
      top: rect.bottom + 4,
      // Flipping above needs the trigger's top edge, not its bottom.
      bottom: rect.top - 4,
      left: rect.left,
      width: rect.width,
    });
  };

  const focusModeMenuEdge = (target: "first" | "last") => {
    const menuNode = document.getElementById("interface-mode-menu");
    const items = Array.from(
      menuNode?.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]') ?? [],
    );
    if (items.length === 0) {
      menuNode?.focus();
      return;
    }
    const item = target === "last" ? items[items.length - 1] : items[0];
    item?.focus();
  };

  const toggleModeMenu = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (modeMenuAnchor) {
      setModeMenuAnchor(null);
      return;
    }
    openModeMenu(event.currentTarget, "checked");
  };

  const handleModeTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (modeMenuAnchor) {
        focusModeMenuEdge("first");
      } else {
        openModeMenu(event.currentTarget, "first");
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (modeMenuAnchor) {
        focusModeMenuEdge("last");
      } else {
        openModeMenu(event.currentTarget, "last");
      }
    }
  };

  const closeModeMenu = (restoreFocus: boolean) => {
    setModeMenuAnchor(null);
    if (restoreFocus) modeReturnRef.current?.focus();
  };

  return (
    <div className="thread-list">
      <div className="thread-list-header">
        <button
          type="button"
          className="thread-list-workspace"
          onClick={toggleModeMenu}
          onKeyDown={handleModeTriggerKeyDown}
          aria-haspopup="menu"
          aria-expanded={modeMenuAnchor !== null}
          aria-controls={modeMenuAnchor ? "interface-mode-menu" : undefined}
          aria-label="Interface mode"
          title="Switch interface mode"
        >
          <span className="thread-list-workspace-name">
            {interfaceMode === "work" ? "Work" : "Codex"}
          </span>
          <Icon name="chevron-down" size={13} />
        </button>
        <div className="thread-list-header-actions">
          <button
            type="button"
            className="thread-list-icon-button"
            ref={headerRef}
            onClick={() => {
              if (sortOpen) {
                setSortOpen(false);
                return;
              }
              setMenu(null);
              setModeMenuAnchor(null);
              setSortOpen(true);
            }}
            aria-haspopup="menu"
            aria-expanded={sortOpen}
            aria-label="Sort chats"
            title="Sort chats"
          >
            <Icon name="filter" size={16} />
          </button>
          <button
            type="button"
            className="thread-list-icon-button"
            ref={searchButtonRef}
            onClick={() => {
              if (searchOpen) {
                setQuery("");
                setSearchOpen(false);
                return;
              }
              setMenu(null);
              setModeMenuAnchor(null);
              setSortOpen(false);
              searchReturnRef.current = searchButtonRef.current;
              openSearch();
            }}
            aria-pressed={searchOpen}
            aria-label="Search chats"
            title="Search chats"
          >
            <Icon name="search" size={16} />
          </button>
        </div>

        {sortOpen && (
          <div
            ref={sortRef}
            className="thread-list-sort"
            role="menu"
            aria-label="Sort chats"
            onKeyDown={handleSortKeyDown}
          >
            <button
              type="button"
              role="menuitem"
              className="thread-list-menu-item"
              onClick={() => {
                closeSort(false);
                searchReturnRef.current = headerRef.current;
                openSearch();
              }}
            >
              Search chats…
            </button>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={!oldestFirst}
              className="thread-list-menu-item"
              onClick={() => chooseSort(false)}
            >
              Newest first
            </button>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={oldestFirst}
              className="thread-list-menu-item"
              onClick={() => chooseSort(true)}
            >
              Oldest first
            </button>
          </div>
        )}
      </div>

      {searchOpen && (
        <div className="thread-list-search">
          <Icon name="search" size={14} />
          <input
            type="text"
            ref={searchInputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search threads…"
            aria-label="Search threads by name or preview"
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              setQuery("");
              setSearchOpen(false);
              (searchReturnRef.current ?? headerRef.current)?.focus();
            }}
          />
          {query.length > 0 && (
            <button
              type="button"
              className="thread-list-search-clear"
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus();
              }}
              aria-label="Clear search"
              title="Clear search"
            >
              <Icon name="x" size={12} />
            </button>
          )}
        </div>
      )}

      <div className="thread-list-nav">
        <button
          type="button"
          className="thread-list-nav-row"
          ref={newChatRef}
          onClick={() => {
            cancelRename();
            cancelProjectRename();
            setMenu(null);
            onNew();
          }}
        >
          <Icon name="new-chat" size={16} />
          <span className="thread-list-nav-label">New chat</span>
        </button>
      </div>

      <div className="thread-list-section-head">
        <span className="thread-list-section-label">Projects</span>
        <button
          type="button"
          className="thread-list-icon-button thread-list-section-add"
          onClick={onNewProject}
          disabled={!onNewProject}
          aria-label="New project"
          title="New project"
        >
          <Icon name="plus" size={14} />
        </button>
      </div>

      <div className="thread-list-scroll">
        {loading && (
          <div className="thread-list-empty" role="status">
            Loading threads…
          </div>
        )}

        {!loading && needle && projectsShown.length === 0 && (
          <div className="thread-list-empty" role="status">
            {remoteSearching
              ? `Searching chats for “${trimmedQuery}”…`
              : `No chats match “${trimmedQuery}”.`}
          </div>
        )}

        {!loading && !needle && projectsShown.length === 0 && (
          <div className="thread-list-empty" role="status">
            No chats yet. Start a new one.
          </div>
        )}

        {projectsShown.length > 0 && (
          <ul className="thread-list-groups" aria-label="Chats by project">
            {projectsShown.map((project) => {
              // Searching expands whatever the user folded, so a matching chat
              // can never hide behind a collapsed project.
              const projectCollapsed = !needle && collapsed.has(project.key);
              // One folder per project is the common case, and a workspace row
              // for the only destination just adds a layer. Such chats hang
              // straight under the project row, whose `+` starts a chat there.
              const soleWorkspace =
                project.workspaces.length === 1 ? project.workspaces[0] : undefined;
              const soleProjectActive =
                soleWorkspace !== undefined &&
                sameWorkspace(soleWorkspace.path, activeWorkspace) &&
                !soleWorkspace.threads.some((thread) => thread.id === activeThreadId);
              const projectTitle =
                (soleWorkspace?.path || project.path) || "Threads without a workspace";
              const projectNewChatPath =
                (soleWorkspace?.path ||
                  project.workspaces.find((w) => sameWorkspace(w.path, activeWorkspace))?.path ||
                  project.workspaces[0]?.path ||
                  project.path) ||
                null;
              const projectMenuOpen =
                menu?.kind === "project" && menu.projectKey === project.key;
              const projectRenaming = renamingProject?.key === project.key;
              const showProjectMenuButton = hasProjectMenuFor(project, projectNewChatPath);

              return (
                <li key={project.key || "no-project"} className="thread-list-project">
                  <div
                    className={[
                      "thread-list-project-row",
                      soleProjectActive ? "is-active" : "",
                      projectMenuOpen ? "is-menu-open" : "",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                  >
                    {projectRenaming ? (
                      <form
                        className="thread-list-rename thread-list-rename--project"
                        onSubmit={(event) => {
                          event.preventDefault();
                          commitProjectRename();
                        }}
                      >
                        <input
                          className="thread-list-rename-input"
                          autoFocus
                          value={draftProjectName}
                          onChange={(event) => setDraftProjectName(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key !== "Escape") return;
                            event.preventDefault();
                            const key = project.key;
                            cancelProjectRename();
                            setFocusProjectKey(key);
                          }}
                          onBlur={cancelProjectRename}
                          aria-label={`Rename project ${project.label}`}
                        />
                      </form>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="thread-list-project-button"
                          ref={(node) => {
                            if (node) projectButtonRefs.current.set(project.key, node);
                            else projectButtonRefs.current.delete(project.key);
                          }}
                          onClick={() => {
                            setMenu(null);
                            if (
                              soleWorkspace?.path &&
                              onActivateWorkspace &&
                              !sameWorkspace(soleWorkspace.path, activeWorkspace)
                            ) {
                              onActivateWorkspace(soleWorkspace.path);
                              if (projectCollapsed) toggleProject(project.key);
                            } else {
                              toggleProject(project.key);
                            }
                          }}
                          aria-expanded={!projectCollapsed}
                          title={projectTitle}
                        >
                          <Icon name="folder" size={15} />
                          <span className="thread-list-project-name">{project.label}</span>
                        </button>
                        {((soleWorkspace?.path && onNewChatIn) || showProjectMenuButton) && (
                          <div className="thread-list-group-actions">
                            {soleWorkspace?.path && onNewChatIn && (
                              <button
                                type="button"
                                className="thread-list-workspace-new"
                                onClick={() => {
                                  setMenu(null);
                                  onNewChatIn(soleWorkspace.path);
                                }}
                                aria-label={`New chat in ${soleWorkspace.label}`}
                                title={`New chat in ${soleWorkspace.label}`}
                              >
                                <Icon name="new-chat" size={14} />
                              </button>
                            )}
                            {showProjectMenuButton && (
                              <button
                                type="button"
                                className="thread-list-group-menu-button"
                                onClick={(event) => {
                                  if (projectMenuOpen) {
                                    closeMenu(true);
                                    return;
                                  }
                                  openProjectMenu(project, projectNewChatPath, event.currentTarget);
                                }}
                                aria-haspopup="menu"
                                aria-expanded={projectMenuOpen}
                                aria-label={`Project options for ${project.label}`}
                                title="Project options"
                              >
                                <Icon name="more" size={16} />
                              </button>
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  {!projectCollapsed && (
                    <ul
                      className={
                        soleWorkspace
                          ? "thread-list-workspaces is-sole"
                          : "thread-list-workspaces"
                      }
                    >
                      {project.workspaces.map((workspace) => {
                        const workspaceActive = sameWorkspace(
                          workspace.path,
                          activeWorkspace,
                        );
                        const workspaceTitle =
                          workspace.path || "Threads without a workspace";
                        const workspaceMenuOpen =
                          menu?.kind === "workspace" &&
                          menu.projectKey === project.key &&
                          sameWorkspace(menu.path, workspace.path);
                        const showWorkspaceMenuButton = hasWorkspaceMenuFor(workspace);

                        return (
                          <li
                            key={workspace.path || "no-workspace"}
                            className="thread-list-workspace-group"
                          >
                            {!soleWorkspace && (
                              <div
                                className={[
                                  "thread-list-workspace-row",
                                  workspaceActive ? "is-active" : "",
                                  workspaceMenuOpen ? "is-menu-open" : "",
                                ]
                                  .filter(Boolean)
                                  .join(" ")}
                              >
                                {workspace.path && onActivateWorkspace ? (
                                  <button
                                    type="button"
                                    className="thread-list-workspace-button"
                                    onClick={() => {
                                      setMenu(null);
                                      onActivateWorkspace(workspace.path);
                                    }}
                                    aria-current={workspaceActive ? "true" : undefined}
                                    title={`New chats start in ${workspaceTitle}`}
                                  >
                                    <Icon name="folder" size={15} />
                                    <span className="thread-list-workspace-label">
                                      {workspace.label}
                                    </span>
                                  </button>
                                ) : (
                                  <span
                                    className="thread-list-workspace-button"
                                    title={workspaceTitle}
                                  >
                                    <Icon name="folder" size={15} />
                                    <span className="thread-list-workspace-label">
                                      {workspace.label}
                                    </span>
                                  </span>
                                )}

                                {((workspace.path && onNewChatIn) || showWorkspaceMenuButton) && (
                                  <div className="thread-list-group-actions">
                                    {workspace.path && onNewChatIn && (
                                      <button
                                        type="button"
                                        className="thread-list-workspace-new"
                                        onClick={() => {
                                          setMenu(null);
                                          onNewChatIn(workspace.path);
                                        }}
                                        aria-label={`New chat in ${workspace.label}`}
                                        title={`New chat in ${workspace.label}`}
                                      >
                                        <Icon name="new-chat" size={14} />
                                      </button>
                                    )}
                                    {showWorkspaceMenuButton && (
                                      <button
                                        type="button"
                                        className="thread-list-group-menu-button"
                                        onClick={(event) => {
                                          if (workspaceMenuOpen) {
                                            closeMenu(true);
                                            return;
                                          }
                                          openWorkspaceMenu(
                                            project.key,
                                            workspace,
                                            event.currentTarget,
                                          );
                                        }}
                                        aria-haspopup="menu"
                                        aria-expanded={workspaceMenuOpen}
                                        aria-label={`Workspace options for ${workspace.label}`}
                                        title="Workspace options"
                                      >
                                        <Icon name="more" size={16} />
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}

                            {workspace.threads.length > 0 && (
                              <ul className="thread-list-items">
                                {workspace.threads.map((thread) => {
                                  const title = titleOf(thread);
                                  const active = thread.id === activeThreadId;
                                  const renaming = thread.id === renamingId;
                                  const meta = metaOf(thread);
                                  const menuOpen =
                                    menu?.kind === "thread" && menu.threadId === thread.id;

                                  return (
                                    <li
                                      key={thread.id}
                                      className={[
                                        "thread-list-row",
                                        active ? "is-active" : "",
                                        menuOpen ? "is-menu-open" : "",
                                      ]
                                        .filter(Boolean)
                                        .join(" ")}
                                    >
                                      {renaming ? (
                                        <form
                                          className="thread-list-rename"
                                          onSubmit={(event) => {
                                            event.preventDefault();
                                            commitRename(thread.id, thread.name);
                                          }}
                                        >
                                          <input
                                            className="thread-list-rename-input"
                                            autoFocus
                                            value={draftName}
                                            onChange={(event) => setDraftName(event.target.value)}
                                            onKeyDown={(event) => {
                                              if (event.key !== "Escape") return;
                                              event.preventDefault();
                                              cancelRename();
                                              setFocusRowId(thread.id);
                                            }}
                                            onBlur={cancelRename}
                                            aria-label={`Rename thread ${title}`}
                                          />
                                        </form>
                                      ) : (
                                        <>
                                          <button
                                            type="button"
                                            className="thread-list-select"
                                            ref={(node) => {
                                              if (node) rowRefs.current.set(thread.id, node);
                                              else rowRefs.current.delete(thread.id);
                                            }}
                                            onClick={() => {
                                              setMenu(null);
                                              onSelect(thread.id);
                                            }}
                                            aria-current={active ? "true" : undefined}
                                            title={meta ? `${title}\n${meta}` : title}
                                          >
                                            <span className="thread-list-row-title">{title}</span>
                                          </button>

                                          {hasRowMenu && (
                                            <button
                                              type="button"
                                              className="thread-list-row-menu-button"
                                              onClick={(event) => {
                                                if (menuOpen) {
                                                  closeMenu(true);
                                                  return;
                                                }
                                                openRowMenu(thread, event.currentTarget);
                                              }}
                                              aria-haspopup="menu"
                                              aria-expanded={menuOpen}
                                              aria-label={`Thread options for ${title}`}
                                              title="Thread options"
                                            >
                                              <Icon name="more" size={16} />
                                            </button>
                                          )}
                                        </>
                                      )}
                                    </li>
                                  );
                                })}
                              </ul>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {hasMoreThreads && (
          <div
            style={{
              display: "flex",
              justifyContent: "center",
              padding: "6px 8px 12px",
            }}
          >
            <button
              type="button"
              onClick={onLoadMoreThreads}
              disabled={loadingMoreThreads || !onLoadMoreThreads}
              style={{
                width: "100%",
                padding: "6px 10px",
                borderRadius: "8px",
                border: "1px solid var(--border-subtle, var(--border))",
                background: "transparent",
                color: "var(--text-secondary)",
                fontSize: "var(--text-xs, 12px)",
                fontWeight: 500,
                cursor: loadingMoreThreads ? "wait" : "pointer",
                opacity: loadingMoreThreads ? 0.65 : 1,
              }}
            >
              {loadingMoreThreads ? "Loading more chats…" : "Load more chats"}
            </button>
          </div>
        )}
      </div>

      {(menuThread || (menu && menu.kind !== "thread")) && menu && (
        <div
          ref={menuRef}
          className="thread-list-menu"
          role="menu"
          aria-label={
            menu.kind === "thread"
              ? menuThread
                ? `Actions for ${titleOf(menuThread)}`
                : "Actions"
              : `Actions for ${menu.label}`
          }
          style={{ top: menu.top, left: menu.left }}
          onKeyDown={handleMenuKeyDown}
        >
          {menu.kind === "thread" && menuThread && (
            <>
              {onOpenInSideChat && menuThread.id !== activeThreadId && (
                <button
                  type="button"
                  role="menuitem"
                  className="thread-list-menu-item"
                  onClick={() => runMenuAction(() => onOpenInSideChat(menuThread.id))}
                >
                  Open in side chat
                </button>
              )}
              {onRename && (
                <button
                  type="button"
                  role="menuitem"
                  className="thread-list-menu-item"
                  onClick={() => runMenuAction(() => startRename(menuThread))}
                >
                  Rename
                </button>
              )}
              {onArchive && (
                <button
                  type="button"
                  role="menuitem"
                  className="thread-list-menu-item"
                  onClick={() =>
                    runRowRemoval(menuThread.id, () => onArchive(menuThread.id))
                  }
                >
                  Archive
                </button>
              )}
              {onDelete && (
                <button
                  type="button"
                  role="menuitem"
                  className="thread-list-menu-item is-danger"
                  onClick={() =>
                    runRowRemoval(menuThread.id, () => onDelete(menuThread.id))
                  }
                >
                  Delete
                </button>
              )}
            </>
          )}

          {menu.kind === "project" && (
            <>
              {onNewChatIn && menu.newChatPath && (
                <button
                  type="button"
                  role="menuitem"
                  className="thread-list-menu-item"
                  onClick={() => {
                    const path = menu.newChatPath;
                    if (path) runMenuAction(() => onNewChatIn(path));
                  }}
                >
                  New chat
                </button>
              )}
              {onRenameProject && menu.projectKey && menu.paths.length > 0 && (
                <button
                  type="button"
                  role="menuitem"
                  className="thread-list-menu-item"
                  onClick={() =>
                    runMenuAction(() =>
                      startRenameProject(menu.projectKey, menu.paths, menu.label),
                    )
                  }
                >
                  Rename project
                </button>
              )}
              {onArchiveProject && (
                <button
                  type="button"
                  role="menuitem"
                  className="thread-list-menu-item"
                  onClick={() =>
                    runGroupRemoval({ kind: "project", projectKey: menu.projectKey }, () =>
                      onArchiveProject(menu.projectKey, menu.paths),
                    )
                  }
                >
                  Archive project
                </button>
              )}
              {onDeleteProject && (
                <button
                  type="button"
                  role="menuitem"
                  className="thread-list-menu-item is-danger"
                  onClick={() =>
                    runGroupRemoval({ kind: "project", projectKey: menu.projectKey }, () =>
                      onDeleteProject(menu.projectKey, menu.paths),
                    )
                  }
                >
                  Delete project
                </button>
              )}
            </>
          )}

          {menu.kind === "workspace" && (
            <>
              {onNewChatIn && (
                <button
                  type="button"
                  role="menuitem"
                  className="thread-list-menu-item"
                  onClick={() => runMenuAction(() => onNewChatIn(menu.path))}
                >
                  New chat
                </button>
              )}
              {onArchiveWorkspace && (
                <button
                  type="button"
                  role="menuitem"
                  className="thread-list-menu-item"
                  onClick={() =>
                    runGroupRemoval({ kind: "workspace", projectKey: menu.projectKey }, () =>
                      onArchiveWorkspace(menu.path),
                    )
                  }
                >
                  Archive workspace
                </button>
              )}
              {onDeleteWorkspace && (
                <button
                  type="button"
                  role="menuitem"
                  className="thread-list-menu-item is-danger"
                  onClick={() =>
                    runGroupRemoval({ kind: "workspace", projectKey: menu.projectKey }, () =>
                      onDeleteWorkspace(menu.path),
                    )
                  }
                >
                  Delete workspace
                </button>
              )}
            </>
          )}
        </div>
      )}

      {modeMenuAnchor && (
        <InterfaceModeMenu
          anchor={modeMenuAnchor}
          interfaceMode={interfaceMode}
          initialFocus={modeMenuInitialFocus}
          trigger={modeMenuTrigger}
          onDismiss={closeModeMenu}
        />
      )}
    </div>
  );
}
