import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
} from "react";
import {
  branchToWorktreeSlug,
  createGitWorktree,
  inspectGitRepo,
  normalizePathForEquality,
  pruneGitWorktrees,
  removeGitWorktree,
  resolveRelativeToRoot,
  suggestWorktreePath,
  unlockGitWorktree,
  validateBranchName,
  validateWorktreeTargetPath,
  type GitRepoInspection,
  type GitWorktreeInfo,
} from "../../lib/api/worktrees";
import { errorMessage } from "../../lib/plugins";
import type { Thread } from "../../lib/protocol/v2/Thread";
import { mergeWorkspaces, sameWorkspace, workspaceKey, workspaceName } from "../../lib/workspaces";
import { Icon } from "../icons";
import "./rail-pages.css";

export interface WorktreesPageProps {
  connected: boolean;
  cwd: string;
  activeWorkspace: string | null;
  workspaces: ReadonlyArray<string>;
  threads: ReadonlyArray<Thread>;
  onActivateWorkspace(path: string): void;
  onRemovedWorkspace?(removedPath: string, fallbackPath: string | null): void;
  onNewChatIn(path: string): void;
  onOpenTerminalIn(path: string): void;
  onBrowseWorkspace(): void;
  onPickFolder(): Promise<string | null>;
  onOpenThread(threadId: string): void;
  onExit(): void;
}

type BranchMode = "new" | "existing";

function threadLabel(thread: Thread): string {
  const name = thread.name?.trim();
  if (name) return name;
  const line = (thread.preview ?? "").trim().split(/\r?\n/, 1)[0] ?? "";
  if (line.length > 48) return `${line.slice(0, 48)}…`;
  return line || "Untitled chat";
}

function worktreeStatusBadge(wt: GitWorktreeInfo): {
  label: string;
  tone: "success" | "warning" | "danger" | "neutral";
  title?: string;
} {
  if (wt.prunableReason) {
    return { label: "Missing on disk", tone: "danger", title: wt.prunableReason };
  }
  if (wt.isBare) {
    return { label: "Bare", tone: "neutral" };
  }
  if (!wt.statusLoaded) {
    return { label: "Status unavailable", tone: "neutral" };
  }
  if (wt.changedCount > 0) {
    return { label: `${wt.changedCount} changed`, tone: "warning" };
  }
  return { label: "Clean", tone: "success" };
}

function appendChildFolder(dirPath: string, childName: string): string {
  const trimmed = dirPath.trim();
  const usesBackslash =
    trimmed.startsWith("\\\\") ||
    (trimmed.includes("\\") && !trimmed.startsWith("/"));
  const sep = usesBackslash ? "\\" : "/";
  const base =
    trimmed === "/" || trimmed === "\\" || /^[a-zA-Z]:[\\/]$/.test(trimmed)
      ? trimmed
      : trimmed.replace(/[\\/]+$/, "");
  const hasTrailing = base.endsWith("/") || base.endsWith("\\");
  return hasTrailing ? `${base}${childName}` : `${base}${sep}${childName}`;
}

export function WorktreesPage({
  connected,
  cwd,
  activeWorkspace,
  workspaces,
  threads,
  onActivateWorkspace,
  onRemovedWorkspace,
  onNewChatIn,
  onOpenTerminalIn,
  onBrowseWorkspace,
  onPickFolder,
  onOpenThread,
  onExit,
}: WorktreesPageProps): ReactElement {
  const [inspection, setInspection] = useState<GitRepoInspection | null>(null);
  const candidates = useMemo(
    () =>
      mergeWorkspaces([
        activeWorkspace,
        cwd,
        ...workspaces,
        inspection?.isGitRepo ? inspection.repoRoot : null,
      ]),
    [activeWorkspace, cwd, workspaces, inspection],
  );

  const preferredWorkspace = activeWorkspace || cwd || candidates[0] || "";
  const [selectedWorkspace, setSelectedWorkspace] = useState<string>(preferredWorkspace);
  const prevActiveRef = useRef<string | null>(activeWorkspace);

  // Follow external activeWorkspace changes (e.g., user picked a folder via Open folder…).
  useEffect(() => {
    if (prevActiveRef.current !== activeWorkspace) {
      prevActiveRef.current = activeWorkspace;
      if (activeWorkspace && activeWorkspace.trim()) {
        setSelectedWorkspace(activeWorkspace);
        return;
      }
    }
    if (!selectedWorkspace && preferredWorkspace) {
      setSelectedWorkspace(preferredWorkspace);
      return;
    }
    if (
      selectedWorkspace &&
      candidates.length > 0 &&
      !candidates.some((entry) => sameWorkspace(entry, selectedWorkspace))
    ) {
      setSelectedWorkspace(preferredWorkspace);
    }
  }, [activeWorkspace, candidates, preferredWorkspace, selectedWorkspace]);

  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [pruning, setPruning] = useState(false);
  const [removingPath, setRemovingPath] = useState<string | null>(null);
  const [unlockingPath, setUnlockingPath] = useState<string | null>(null);

  // Create worktree modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [branchMode, setBranchMode] = useState<BranchMode>("new");
  const [newBranch, setNewBranch] = useState("");
  const [selectedExistingBranch, setSelectedExistingBranch] = useState("");
  const [targetPath, setTargetPath] = useState("");
  const [browsedParentDir, setBrowsedParentDir] = useState<string | null>(null);
  const [folderManuallyEdited, setFolderManuallyEdited] = useState(false);
  const [baseRef, setBaseRef] = useState("");
  const [startNewChat, setStartNewChat] = useState(true);
  const [pickingFolder, setPickingFolder] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Force-remove confirm dialog state
  const [confirmRemove, setConfirmRemove] = useState<{
    wt: GitWorktreeInfo;
    reason: string;
    locked: boolean;
  } | null>(null);
  const [forceRemoving, setForceRemoving] = useState(false);
  const [forceRemoveError, setForceRemoveError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const inspectSeqRef = useRef(0);
  const modalSessionRef = useRef(0);
  const creatingRef = useRef(false);
  const pickingRef = useRef(false);
  const forceRemovingRef = useRef(false);
  const createBackdropDownRef = useRef(false);
  const removeBackdropDownRef = useRef(false);

  const createDialogRef = useRef<HTMLDialogElement | null>(null);
  const removeDialogRef = useRef<HTMLDialogElement | null>(null);
  const branchInputRef = useRef<HTMLInputElement | null>(null);

  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const selectedWorkspaceRef = useRef(selectedWorkspace);
  selectedWorkspaceRef.current = selectedWorkspace;
  const queryRef = useRef(query);
  queryRef.current = query;
  const createOpenRef = useRef(createOpen);
  createOpenRef.current = createOpen;
  const confirmRemoveRef = useRef(confirmRemove);
  confirmRemoveRef.current = confirmRemove;
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inspectSeqRef.current += 1;
      modalSessionRef.current += 1;
    };
  }, []);

  const refreshInspection = useCallback(async (overrideWorkspace?: string) => {
    const targetConnected = connectedRef.current;
    const overrideTrimmed =
      typeof overrideWorkspace === "string" ? overrideWorkspace.trim() : "";
    if (overrideTrimmed && overrideTrimmed !== selectedWorkspaceRef.current.trim()) {
      selectedWorkspaceRef.current = overrideTrimmed;
      setSelectedWorkspace(overrideTrimmed);
    }
    const workspace = (overrideTrimmed || selectedWorkspaceRef.current).trim();
    const seq = ++inspectSeqRef.current;

    if (!targetConnected) {
      setLoading(false);
      setLoadError(null);
      return;
    }
    if (!workspace) {
      setInspection({ isGitRepo: false, repoRoot: null, worktrees: [], branches: [] });
      setLoading(false);
      setLoadError(null);
      return;
    }

    setLoading(true);
    setLoadError(null);
    try {
      const next = await inspectGitRepo(workspace);
      if (
        !mountedRef.current ||
        seq !== inspectSeqRef.current ||
        !connectedRef.current ||
        selectedWorkspaceRef.current.trim() !== workspace
      ) {
        return;
      }
      setInspection(next);
      setLoadError(null);
    } catch (err) {
      if (
        !mountedRef.current ||
        seq !== inspectSeqRef.current ||
        !connectedRef.current ||
        selectedWorkspaceRef.current.trim() !== workspace
      ) {
        return;
      }
      setLoadError(errorMessage(err));
    } finally {
      if (mountedRef.current && seq === inspectSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void refreshInspection();
  }, [connected, selectedWorkspace, refreshInspection]);

  // Escape hierarchy: open dialog (handled by dialog onCancel) -> clear search -> exit page.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (createOpenRef.current || confirmRemoveRef.current !== null) return;
      if (document.querySelector("dialog[open], [aria-modal='true']")) return;
      if (queryRef.current) {
        event.preventDefault();
        setQuery("");
        return;
      }
      event.preventDefault();
      onExitRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const repoRoot = inspection?.isGitRepo ? inspection.repoRoot : null;
  const worktrees = inspection?.worktrees ?? [];
  const allBranches = inspection?.branches ?? [];

  const availableExistingBranches = useMemo(() => {
    const checkedOut = new Set(
      worktrees
        .map((wt) => wt.branch?.trim() ?? "")
        .filter((branch) => branch.length > 0),
    );
    return allBranches.filter((branch) => !checkedOut.has(branch));
  }, [allBranches, worktrees]);

  // Sync native <dialog> for Create worktree
  useEffect(() => {
    const dialog = createDialogRef.current;
    if (!dialog) return;
    if (createOpen && !dialog.open) {
      dialog.showModal();
      requestAnimationFrame(() => branchInputRef.current?.focus());
    } else if (!createOpen && dialog.open) {
      dialog.close();
    }
  }, [createOpen]);

  // Sync native <dialog> for Force-remove confirmation
  useEffect(() => {
    const dialog = removeDialogRef.current;
    if (!dialog) return;
    const shouldOpen = confirmRemove !== null;
    if (shouldOpen && !dialog.open) {
      dialog.showModal();
    } else if (!shouldOpen && dialog.open) {
      dialog.close();
    }
  }, [confirmRemove]);

  const activeBranchValue = branchMode === "new" ? newBranch : selectedExistingBranch;

  useEffect(() => {
    if (!createOpen || !repoRoot) return;
    if (browsedParentDir) {
      setTargetPath(appendChildFolder(browsedParentDir, branchToWorktreeSlug(activeBranchValue)));
      return;
    }
    if (folderManuallyEdited) return;
    setTargetPath(suggestWorktreePath(repoRoot, activeBranchValue));
  }, [activeBranchValue, browsedParentDir, createOpen, folderManuallyEdited, repoRoot]);

  const openCreateModal = () => {
    if (!repoRoot) return;
    modalSessionRef.current += 1;
    pickingRef.current = false;
    creatingRef.current = false;
    setPickingFolder(false);
    setCreating(false);
    setCreateError(null);
    setBranchMode("new");
    setNewBranch("");
    setSelectedExistingBranch(availableExistingBranches[0] ?? "");
    setBrowsedParentDir(null);
    setFolderManuallyEdited(false);
    setTargetPath(suggestWorktreePath(repoRoot, ""));
    setBaseRef("");
    setStartNewChat(true);
    setCreateOpen(true);
  };

  const closeCreateModal = () => {
    if (creatingRef.current) return;
    modalSessionRef.current += 1;
    pickingRef.current = false;
    setPickingFolder(false);
    setCreateOpen(false);
  };

  const handleBranchModeChange = (mode: BranchMode) => {
    setBranchMode(mode);
    setCreateError(null);
    if (mode === "existing" && !selectedExistingBranch && availableExistingBranches.length > 0) {
      setSelectedExistingBranch(availableExistingBranches[0] ?? "");
    }
  };

  const handleBrowseTargetFolder = async () => {
    if (pickingRef.current || creatingRef.current) return;
    const session = modalSessionRef.current;
    pickingRef.current = true;
    setPickingFolder(true);
    setCreateError(null);
    try {
      const picked = await onPickFolder();
      if (!mountedRef.current || session !== modalSessionRef.current) return;
      const trimmed = picked?.trim() ?? "";
      if (trimmed) {
        const slug = branchToWorktreeSlug(activeBranchValue);
        setBrowsedParentDir(trimmed);
        setFolderManuallyEdited(true);
        setTargetPath(appendChildFolder(trimmed, slug));
      }
    } catch (err) {
      if (mountedRef.current && session === modalSessionRef.current) {
        setCreateError(errorMessage(err));
      }
    } finally {
      if (session === modalSessionRef.current) {
        pickingRef.current = false;
        if (mountedRef.current) setPickingFolder(false);
      }
    }
  };

  const handleCreateSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creatingRef.current || !repoRoot) return;

    const session = modalSessionRef.current;
    const rawBranch = branchMode === "new" ? newBranch : selectedExistingBranch;

    let validBranch: string;
    let validTarget: string;
    try {
      validBranch = validateBranchName(rawBranch);
      validTarget = validateWorktreeTargetPath(targetPath);
    } catch (err) {
      setCreateError(errorMessage(err));
      return;
    }

    const resolvedTarget = resolveRelativeToRoot(repoRoot, validTarget);
    const trimmedBase = branchMode === "new" ? baseRef.trim() : "";

    creatingRef.current = true;
    setCreating(true);
    setCreateError(null);
    setActionError(null);
    setStatusNotice(null);

    try {
      await createGitWorktree({
        repoRoot,
        targetPath: validTarget,
        branch: validBranch,
        createNewBranch: branchMode === "new",
        ...(trimmedBase ? { baseRef: trimmedBase } : {}),
      });
      if (!mountedRef.current || session !== modalSessionRef.current) return;

      creatingRef.current = false;
      setCreating(false);
      setCreateOpen(false);
      setStatusNotice(`Created worktree at ${resolvedTarget}`);

      onActivateWorkspace(resolvedTarget);
      await refreshInspection();
      if (startNewChat) {
        onNewChatIn(resolvedTarget);
      }
    } catch (err) {
      if (mountedRef.current && session === modalSessionRef.current) {
        setCreateError(errorMessage(err));
      }
    } finally {
      if (session === modalSessionRef.current) {
        creatingRef.current = false;
        if (mountedRef.current) setCreating(false);
      }
    }
  };

  const handlePrune = async () => {
    if (!repoRoot || pruning) return;
    setPruning(true);
    setActionError(null);
    setStatusNotice(null);
    try {
      await pruneGitWorktrees(repoRoot);
      if (!mountedRef.current) return;
      setStatusNotice("Pruned stale worktree metadata.");
      await refreshInspection();
    } catch (err) {
      if (mountedRef.current) {
        setActionError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) {
        setPruning(false);
      }
    }
  };

  const handleUnlock = async (wt: GitWorktreeInfo) => {
    if (!repoRoot || !wt.lockedReason || unlockingPath || removingPath) return;
    setUnlockingPath(wt.path);
    setActionError(null);
    setStatusNotice(null);
    try {
      await unlockGitWorktree(repoRoot, wt.path);
      if (!mountedRef.current) return;
      setStatusNotice(`Unlocked worktree ${workspaceName(wt.path) || wt.path}.`);
      await refreshInspection();
    } catch (err) {
      if (mountedRef.current) {
        setActionError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) {
        setUnlockingPath(null);
      }
    }
  };

  const isSelectedWorkspaceRemoved = (removedPath: string): boolean => {
    const current = selectedWorkspaceRef.current.trim();
    if (!current) return false;
    if (sameWorkspace(removedPath, current)) return true;
    const normRemoved = normalizePathForEquality(removedPath);
    const normCurrent = normalizePathForEquality(current);
    return Boolean(
      normRemoved &&
        normCurrent &&
        (normCurrent === normRemoved || normCurrent.startsWith(`${normRemoved}/`)),
    );
  };

  const handleRequestRemove = async (wt: GitWorktreeInfo) => {
    if (!repoRoot || wt.isMain || removingPath) return;
    setActionError(null);
    setStatusNotice(null);

    if (wt.changedCount > 0) {
      setForceRemoveError(null);
      setConfirmRemove({
        wt,
        reason: `This worktree has ${wt.changedCount} uncommitted ${
          wt.changedCount === 1 ? "change" : "changes"
        }. Force removing will discard uncommitted modifications.`,
        locked: Boolean(wt.lockedReason),
      });
      return;
    }

    if (wt.lockedReason) {
      setForceRemoveError(null);
      setConfirmRemove({
        wt,
        reason: `This worktree is locked (${wt.lockedReason}). Force removing will delete it anyway.`,
        locked: true,
      });
      return;
    }

    setRemovingPath(wt.path);
    try {
      await removeGitWorktree({ repoRoot, worktreePath: wt.path });
      if (!mountedRef.current) return;
      const rawFallback = inspection?.worktrees[0]?.path ?? (cwd || null);
      const resolvedFallback = rawFallback
        ? (candidates.find((entry) => sameWorkspace(entry, rawFallback)) ?? rawFallback)
        : null;
      const removedSelected = isSelectedWorkspaceRemoved(wt.path);
      if (removedSelected && resolvedFallback) {
        selectedWorkspaceRef.current = resolvedFallback;
        setSelectedWorkspace(resolvedFallback);
      }
      setStatusNotice(`Removed worktree ${workspaceName(wt.path) || wt.path}.`);
      onRemovedWorkspace?.(wt.path, resolvedFallback);
      await refreshInspection(removedSelected ? (resolvedFallback ?? undefined) : undefined);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = errorMessage(err);
      const isLockedErr = /cannot remove a locked working tree|locked working tree/i.test(msg);
      if (/--force|modified|untracked/i.test(msg) || isLockedErr) {
        setForceRemoveError(null);
        setConfirmRemove({
          wt,
          reason: msg,
          locked: Boolean(wt.lockedReason) || isLockedErr,
        });
      } else {
        setActionError(msg);
      }
    } finally {
      if (mountedRef.current) {
        setRemovingPath(null);
      }
    }
  };

  const handleForceRemove = async () => {
    if (!repoRoot || !confirmRemove || forceRemovingRef.current) return;
    const target = confirmRemove.wt;
    const isLocked = confirmRemove.locked;
    forceRemovingRef.current = true;
    setForceRemoving(true);
    setForceRemoveError(null);
    try {
      await removeGitWorktree({
        repoRoot,
        worktreePath: target.path,
        force: true,
        forceLocked: isLocked,
      });
      if (!mountedRef.current) return;
      forceRemovingRef.current = false;
      setForceRemoving(false);
      setConfirmRemove(null);
      const rawFallback = inspection?.worktrees[0]?.path ?? (cwd || null);
      const resolvedFallback = rawFallback
        ? (candidates.find((entry) => sameWorkspace(entry, rawFallback)) ?? rawFallback)
        : null;
      const removedSelected = isSelectedWorkspaceRemoved(target.path);
      if (removedSelected && resolvedFallback) {
        selectedWorkspaceRef.current = resolvedFallback;
        setSelectedWorkspace(resolvedFallback);
      }
      setStatusNotice(`Removed worktree ${workspaceName(target.path) || target.path}.`);
      onRemovedWorkspace?.(target.path, resolvedFallback);
      await refreshInspection(removedSelected ? (resolvedFallback ?? undefined) : undefined);
    } catch (err) {
      if (mountedRef.current) {
        const msg = errorMessage(err);
        if (/cannot remove a locked working tree|locked working tree/i.test(msg)) {
          setConfirmRemove((prev) => (prev ? { ...prev, locked: true } : prev));
        }
        setForceRemoveError(msg);
      }
    } finally {
      forceRemovingRef.current = false;
      if (mountedRef.current) setForceRemoving(false);
    }
  };

  const threadsByWorkspace = useMemo(() => {
    const map = new Map<string, Thread[]>();
    for (const thread of threads) {
      const key = workspaceKey(thread.cwd);
      if (!key) continue;
      const list = map.get(key) ?? [];
      list.push(thread);
      map.set(key, list);
    }
    return map;
  }, [threads]);

  const trimmedQuery = query.trim().toLowerCase();
  const filteredWorktrees = useMemo(() => {
    if (!trimmedQuery) return worktrees;
    return worktrees.filter((wt) => {
      const folder = workspaceName(wt.path);
      const linked = threadsByWorkspace.get(workspaceKey(wt.path)) ?? [];
      const haystack = [
        folder,
        wt.path,
        wt.branch ?? "",
        wt.shortHead,
        wt.prunableReason ?? "",
        ...linked.map((t) => threadLabel(t)),
      ]
        .join("\n")
        .toLowerCase();
      return haystack.includes(trimmedQuery);
    });
  }, [threadsByWorkspace, trimmedQuery, worktrees]);

  const activeReferencePath = activeWorkspace || cwd;
  const workspaceSelectorDisabled = candidates.length === 0;

  return (
    <div className="rail-page">
      <div className="rail-scroll">
        <header className="rail-header">
          <div className="rail-header__heading">
            <h1 className="rail-title">Worktrees</h1>
            <p className="rail-subtitle">
              {repoRoot ? (
                <>
                  Repository root: <span className="rail-mono">{repoRoot}</span>
                </>
              ) : (
                "Inspect Git worktrees, branch checkouts, and isolated workspaces"
              )}
            </p>
          </div>

          <div className="rail-header__controls">
            <label className="rail-search">
              <Icon name="search" size={15} />
              <input
                type="search"
                role="searchbox"
                aria-label="Filter worktrees"
                placeholder="Filter worktrees"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <button
              type="button"
              className="rail-icon-button"
              aria-label="Refresh worktrees"
              title="Refresh worktrees"
              disabled={!connected || loading}
              onClick={() => void refreshInspection()}
            >
              {loading ? (
                <span className="rail-spinner" aria-hidden="true" />
              ) : (
                <Icon name="refresh" size={16} />
              )}
            </button>
            {inspection?.isGitRepo && (
              <>
                <button
                  type="button"
                  className="rail-button"
                  disabled={!connected || pruning || loading}
                  onClick={() => void handlePrune()}
                >
                  {pruning ? "Pruning…" : "Prune stale"}
                </button>
                <button
                  type="button"
                  className="rail-button rail-button--primary"
                  disabled={!connected || loading}
                  onClick={openCreateModal}
                >
                  <Icon name="plus" size={14} />
                  <span>New worktree</span>
                </button>
              </>
            )}
          </div>
        </header>

        <div className="rail-toolbar">
          <div className="rail-toolbar__group">
            <label className="rail-field__label" htmlFor="worktrees-workspace-select">
              Workspace
            </label>
            <select
              id="worktrees-workspace-select"
              aria-label="Repository workspace"
              className="rail-select rail-select--compact"
              disabled={workspaceSelectorDisabled}
              value={selectedWorkspace}
              onChange={(event) => {
                setActionError(null);
                setStatusNotice(null);
                setSelectedWorkspace(event.target.value);
              }}
            >
              {candidates.length === 0 ? (
                <option value="">No workspaces available</option>
              ) : (
                candidates.map((path) => (
                  <option key={path} value={path} title={path}>
                    {workspaceName(path) || path} ({path})
                  </option>
                ))
              )}
            </select>
          </div>
          <div className="rail-toolbar__group">
            <button
              type="button"
              className="rail-button rail-button--sm"
              onClick={onBrowseWorkspace}
            >
              <Icon name="folder" size={14} />
              <span>Open folder…</span>
            </button>
          </div>
        </div>

        <div className="rail-panel">
          {!connected && (
            <p className="rail-notice" role="status">
              Engine disconnected. Connect to inspect Git repositories and manage worktrees.
            </p>
          )}

          {statusNotice && (
            <p className="rail-notice" role="status">
              {statusNotice}
            </p>
          )}

          {loadError && (
            <p className="rail-error" role="alert">
              {loadError}
            </p>
          )}

          {actionError && (
            <p className="rail-error" role="alert">
              {actionError}
            </p>
          )}

          {connected && loading && !inspection ? (
            <div className="rail-empty">
              <span className="rail-spinner" aria-hidden="true" />
              <p className="rail-empty__title">Inspecting repository…</p>
            </div>
          ) : connected && inspection && !inspection.isGitRepo ? (
            <div className="rail-empty">
              <Icon name="git-branch" size={24} />
              <p className="rail-empty__title">Not a Git repository</p>
              <p className="rail-empty__helper">
                {selectedWorkspace
                  ? `${selectedWorkspace} is not inside a Git repository. Open a folder inside a Git repository to view and create worktrees.`
                  : "Open a folder inside a Git repository to view and create worktrees."}
              </p>
              <button
                type="button"
                className="rail-button rail-button--primary"
                onClick={onBrowseWorkspace}
              >
                Open folder…
              </button>
            </div>
          ) : connected && inspection?.isGitRepo ? (
            filteredWorktrees.length === 0 ? (
              <div className="rail-empty">
                <Icon name="git-branch" size={22} />
                <p className="rail-empty__title">
                  {trimmedQuery ? "No matching worktrees" : "No worktrees found"}
                </p>
                <p className="rail-empty__helper">
                  {trimmedQuery
                    ? "Try a different filter or clear the search box."
                    : "Create a worktree to work on another branch in parallel."}
                </p>
                {trimmedQuery ? (
                  <button
                    type="button"
                    className="rail-button rail-button--sm"
                    onClick={() => setQuery("")}
                  >
                    Clear filter
                  </button>
                ) : (
                  <button
                    type="button"
                    className="rail-button rail-button--primary"
                    onClick={openCreateModal}
                  >
                    New worktree
                  </button>
                )}
              </div>
            ) : (
              <section className="rail-section" aria-labelledby="worktrees-list-heading">
                <div className="rail-section__header">
                  <h2 id="worktrees-list-heading" className="rail-section__title">
                    Checked-out worktrees
                  </h2>
                  <span className="rail-section__meta">
                    {filteredWorktrees.length} of {worktrees.length}{" "}
                    {worktrees.length === 1 ? "worktree" : "worktrees"}
                  </span>
                </div>
                <ul className="rail-stack">
                  {filteredWorktrees.map((wt) => {
                    const folderName = workspaceName(wt.path) || wt.path;
                    const isActive = sameWorkspace(wt.path, activeReferencePath);
                    const branchText = wt.branch
                      ? wt.branch
                      : `Detached @ ${wt.shortHead || wt.head.slice(0, 7) || "HEAD"}`;
                    const statusBadge = worktreeStatusBadge(wt);
                    const linkedThreads = threadsByWorkspace.get(workspaceKey(wt.path)) ?? [];
                    const isRemoving = removingPath === wt.path;

                    return (
                      <li
                        key={wt.path}
                        className={`rail-card${isActive ? " rail-card--active" : ""}`}
                      >
                        <div className="rail-card__head">
                          <div className="rail-card__main">
                            <div className="rail-card__title-row">
                              <Icon name="git-branch" size={16} />
                              <h3 className="rail-card__title">{folderName}</h3>
                              <span className="rail-badge rail-badge--neutral">{branchText}</span>
                              {wt.isMain && (
                                <span className="rail-badge rail-badge--accent">Main</span>
                              )}
                              {isActive && (
                                <span className="rail-badge rail-badge--success">Active</span>
                              )}
                              <span
                                className={`rail-badge rail-badge--${statusBadge.tone}`}
                                title={statusBadge.title}
                              >
                                {statusBadge.label}
                              </span>
                              {wt.lockedReason && (
                                <span
                                  className="rail-badge rail-badge--warning"
                                  title={wt.lockedReason}
                                >
                                  Locked
                                </span>
                              )}
                            </div>
                            <p className="rail-card__desc rail-mono">{wt.path}</p>
                            <div className="rail-card__meta">
                              <span>
                                {linkedThreads.length}{" "}
                                {linkedThreads.length === 1 ? "thread" : "threads"}
                              </span>
                              {linkedThreads.slice(0, 2).map((thread) => (
                                <button
                                  key={thread.id}
                                  type="button"
                                  className="rail-button rail-button--sm"
                                  title={`Open thread: ${threadLabel(thread)}`}
                                  onClick={() => onOpenThread(thread.id)}
                                >
                                  <Icon name="chat" size={12} />
                                  <span>{threadLabel(thread)}</span>
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="rail-card__actions">
                            <button
                              type="button"
                              className="rail-button rail-button--sm rail-button--primary"
                              aria-label={`New chat in ${folderName}`}
                              onClick={() => onNewChatIn(wt.path)}
                            >
                              New chat here
                            </button>
                            {!isActive && (
                              <button
                                type="button"
                                className="rail-button rail-button--sm"
                                onClick={() => onActivateWorkspace(wt.path)}
                              >
                                Set active
                              </button>
                            )}
                            <button
                              type="button"
                              className="rail-button rail-button--sm"
                              aria-label={`Open terminal in ${folderName}`}
                              onClick={() => onOpenTerminalIn(wt.path)}
                            >
                              Open terminal
                            </button>
                            {wt.lockedReason && (
                              <button
                                type="button"
                                className="rail-button rail-button--sm"
                                aria-label={`Unlock worktree ${folderName}`}
                                disabled={
                                  unlockingPath === wt.path ||
                                  Boolean(unlockingPath) ||
                                  isRemoving
                                }
                                onClick={() => void handleUnlock(wt)}
                              >
                                {unlockingPath === wt.path ? "Unlocking…" : "Unlock"}
                              </button>
                            )}
                            {!wt.isMain && (
                              <button
                                type="button"
                                className="rail-button rail-button--sm rail-button--danger"
                                aria-label={`Remove worktree ${folderName}`}
                                disabled={
                                  isRemoving ||
                                  Boolean(removingPath) ||
                                  unlockingPath === wt.path
                                }
                                onClick={() => void handleRequestRemove(wt)}
                              >
                                {isRemoving ? "Removing…" : "Remove"}
                              </button>
                            )}
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )
          ) : null}
        </div>
      </div>

      <dialog
        ref={createDialogRef}
        className="rail-dialog"
        aria-modal="true"
        aria-label="Create worktree"
        onCancel={(event) => {
          event.preventDefault();
          event.stopPropagation();
          closeCreateModal();
        }}
        onClose={(event) => {
          event.stopPropagation();
          if (createOpenRef.current && !creatingRef.current) {
            closeCreateModal();
          }
        }}
        onPointerDown={(event) => {
          createBackdropDownRef.current =
            event.button === 0 && event.target === createDialogRef.current;
        }}
        onPointerCancel={() => {
          createBackdropDownRef.current = false;
        }}
        onClick={(event) => {
          const startedOnBackdrop = createBackdropDownRef.current;
          createBackdropDownRef.current = false;
          if (startedOnBackdrop && event.target === createDialogRef.current) {
            closeCreateModal();
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            if (creatingRef.current) event.preventDefault();
          }
        }}
      >
        <form
          className="rail-dialog__shell"
          method="dialog"
          onSubmit={(event) => void handleCreateSubmit(event)}
        >
          <div className="rail-dialog__head">
            <h2 className="rail-dialog__title">Create worktree</h2>
            <button
              type="button"
              className="rail-icon-button"
              aria-label="Close create worktree dialog"
              disabled={creating}
              onClick={closeCreateModal}
            >
              <Icon name="x" size={16} />
            </button>
          </div>

          <div className="rail-field" role="radiogroup" aria-label="Branch mode">
            <span className="rail-field__label">Branch mode</span>
            <div className="rail-toolbar__group">
              <label className="rail-checkbox">
                <input
                  type="radio"
                  name="worktree-branch-mode"
                  value="new"
                  checked={branchMode === "new"}
                  disabled={creating}
                  onChange={() => handleBranchModeChange("new")}
                />
                <span>New branch</span>
              </label>
              <label className="rail-checkbox">
                <input
                  type="radio"
                  name="worktree-branch-mode"
                  value="existing"
                  checked={branchMode === "existing"}
                  disabled={creating}
                  onChange={() => handleBranchModeChange("existing")}
                />
                <span>Existing branch</span>
              </label>
            </div>
          </div>

          {branchMode === "new" ? (
            <label className="rail-field">
              <span className="rail-field__label">Branch name</span>
              <input
                ref={branchInputRef}
                type="text"
                className="rail-input"
                aria-label="Branch name"
                placeholder="feat/worktree-topic"
                value={newBranch}
                disabled={creating}
                onChange={(event) => {
                  setCreateError(null);
                  setNewBranch(event.target.value);
                }}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
          ) : (
            <label className="rail-field">
              <span className="rail-field__label">Existing branch</span>
              <select
                className="rail-select"
                aria-label="Existing branch"
                value={selectedExistingBranch}
                disabled={creating || availableExistingBranches.length === 0}
                onChange={(event) => {
                  setCreateError(null);
                  setSelectedExistingBranch(event.target.value);
                }}
              >
                {availableExistingBranches.length === 0 ? (
                  <option value="">No available local branches</option>
                ) : (
                  availableExistingBranches.map((branch) => (
                    <option key={branch} value={branch}>
                      {branch}
                    </option>
                  ))
                )}
              </select>
            </label>
          )}

          <div className="rail-field">
            <label className="rail-field__label" htmlFor="worktree-target-folder">
              Worktree folder
            </label>
            <div className="rail-toolbar__group">
              <input
                id="worktree-target-folder"
                type="text"
                className="rail-input"
                aria-label="Worktree folder"
                value={targetPath}
                disabled={creating}
                onChange={(event) => {
                  setCreateError(null);
                  setBrowsedParentDir(null);
                  setFolderManuallyEdited(true);
                  setTargetPath(event.target.value);
                }}
                autoComplete="off"
                spellCheck={false}
              />
              <button
                type="button"
                className="rail-button"
                disabled={creating || pickingFolder}
                onClick={() => void handleBrowseTargetFolder()}
              >
                {pickingFolder ? "Browsing…" : "Browse…"}
              </button>
            </div>
          </div>

          <label className="rail-field">
            <span className="rail-field__label">Base branch or commit</span>
            <input
              type="text"
              className="rail-input"
              aria-label="Base branch or commit"
              placeholder="HEAD"
              value={baseRef}
              disabled={creating || branchMode === "existing"}
              onChange={(event) => {
                setCreateError(null);
                setBaseRef(event.target.value);
              }}
              autoComplete="off"
              spellCheck={false}
            />
          </label>

          <label className="rail-checkbox">
            <input
              type="checkbox"
              checked={startNewChat}
              disabled={creating}
              onChange={(event) => setStartNewChat(event.target.checked)}
            />
            <span>Start a new chat in this worktree</span>
          </label>

          {createError && (
            <p className="rail-error" role="alert">
              {createError}
            </p>
          )}

          <div className="rail-dialog__actions">
            <button
              type="button"
              className="rail-button"
              disabled={creating}
              onClick={closeCreateModal}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="rail-button rail-button--primary"
              disabled={
                creating ||
                (branchMode === "existing" && availableExistingBranches.length === 0)
              }
            >
              {creating ? "Creating…" : "Create worktree"}
            </button>
          </div>
        </form>
      </dialog>

      <dialog
        ref={removeDialogRef}
        className="rail-dialog"
        aria-modal="true"
        aria-label="Confirm worktree removal"
        onCancel={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!forceRemovingRef.current) setConfirmRemove(null);
        }}
        onClose={(event) => {
          event.stopPropagation();
          if (confirmRemoveRef.current !== null && !forceRemovingRef.current) {
            setConfirmRemove(null);
          }
        }}
        onPointerDown={(event) => {
          removeBackdropDownRef.current =
            event.button === 0 && event.target === removeDialogRef.current;
        }}
        onPointerCancel={() => {
          removeBackdropDownRef.current = false;
        }}
        onClick={(event) => {
          const startedOnBackdrop = removeBackdropDownRef.current;
          removeBackdropDownRef.current = false;
          if (
            startedOnBackdrop &&
            event.target === removeDialogRef.current &&
            !forceRemovingRef.current
          ) {
            setConfirmRemove(null);
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            if (forceRemovingRef.current) event.preventDefault();
          }
        }}
      >
        <div className="rail-dialog__shell">
          <div className="rail-dialog__head">
            <h2 className="rail-dialog__title">Remove worktree</h2>
            <button
              type="button"
              className="rail-icon-button"
              aria-label="Close remove confirmation"
              disabled={forceRemoving}
              onClick={() => setConfirmRemove(null)}
            >
              <Icon name="x" size={16} />
            </button>
          </div>

          {confirmRemove && (
            <>
              <p className="rail-card__desc">{confirmRemove.reason}</p>
              <p className="rail-card__desc rail-mono">{confirmRemove.wt.path}</p>
            </>
          )}

          {forceRemoveError && (
            <p className="rail-error" role="alert">
              {forceRemoveError}
            </p>
          )}

          <div className="rail-dialog__actions">
            <button
              type="button"
              className="rail-button"
              disabled={forceRemoving}
              onClick={() => setConfirmRemove(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="rail-button rail-button--danger"
              disabled={forceRemoving}
              onClick={() => void handleForceRemove()}
            >
              {forceRemoving ? "Removing…" : "Force remove"}
            </button>
          </div>
        </div>
      </dialog>
    </div>
  );
}
