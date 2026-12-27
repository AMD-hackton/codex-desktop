import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from "react";
import {
  commitGitChanges,
  discardGitFile,
  inspectGitStatus,
  loadGitDiff,
  resolveRepoFilePath,
  stageAllGitFiles,
  stageGitFile,
  unstageAllGitFiles,
  unstageGitFile,
  type GitDiffScope,
  type GitStatusFileEntry,
  type GitStatusSnapshot,
} from "../../lib/api/git";
import { errorMessage } from "../../lib/plugins";
import {
  buildSplitRows,
  parseUnifiedDiff,
  type DiffLineKind,
  type ParsedFileDiff,
} from "../../lib/preview/diffParser";
import { Icon } from "../icons";
import "./git-diff.css";

export type GitDiffPaneProps = {
  cwd: string;
  connected: boolean;
  latestTurnDiff?: string;
  initialScope?: GitDiffScope;
  scopeRequestNonce?: number;
  onOpenFile?(absolutePath: string, options?: { edit?: boolean }): void;
  onReviewChanges?(): void;
};

type ViewMode = "unified" | "split";

type ScopeTab = {
  id: GitDiffScope;
  label: string;
};

type SidebarItem = {
  key: string;
  path: string;
  label: string;
  badge: string;
  badgeTone: "modified" | "added" | "deleted" | "renamed" | "untracked" | "binary";
  deleted: boolean;
  openPath: string | null;
  statusEntry: GitStatusFileEntry | null;
  parsedFile: ParsedFileDiff | null;
};

type DiffErrorView = {
  title: string;
  detail: string;
  tone: "warning" | "error";
};

const SCOPE_TABS: ReadonlyArray<ScopeTab> = [
  { id: "head", label: "Working tree" },
  { id: "unstaged", label: "Unstaged" },
  { id: "staged", label: "Staged" },
  { id: "remote", label: "Remote" },
  { id: "turn", label: "Last turn" },
];

const COPY_FEEDBACK_MS = 1_800;

function resolveRequestedScope(
  requested: GitDiffScope | undefined,
  hasTurnDiff: boolean,
): GitDiffScope {
  if (!requested) return "head";
  if (requested === "turn" && !hasTurnDiff) return "head";
  return requested;
}

function describeDiffError(scope: GitDiffScope, errorText: string): DiffErrorView {
  if (scope === "remote") {
    if (/no remote|no upstream|tracking/i.test(errorText)) {
      return {
        title: "No remote tracking branch",
        detail:
          "Remote comparison unavailable — configure and fetch a remote tracking branch to compare changes.",
        tone: "warning",
      };
    }
    if (
      /failed to compute git diff to remote|unborn|no commits|common ancestor|merge-base|ambiguous argument 'HEAD'|unknown revision|couldn't find remote/i.test(
        errorText,
      )
    ) {
      return {
        title: "Remote comparison unavailable",
        detail:
          "No remote tracking branch, initial commit, or common ancestor was found for this repository.",
        tone: "warning",
      };
    }
    return {
      title: "Remote comparison unavailable",
      detail: errorText,
      tone: "error",
    };
  }

  return {
    title: "Could not load diff",
    detail: errorText,
    tone: "error",
  };
}

function normalizeMatchKey(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function safeResolveOpenPath(root: string, relPath: string): string | null {
  try {
    return resolveRepoFilePath(root, relPath);
  } catch {
    return null;
  }
}

function statusBadgeFromEntry(entry: GitStatusFileEntry): {
  badge: string;
  tone: SidebarItem["badgeTone"];
} {
  if (entry.unmerged) {
    return { badge: "U", tone: "deleted" };
  }
  if (entry.untracked) {
    return { badge: "?", tone: "untracked" };
  }
  if (entry.indexStatus === "R" || entry.workTreeStatus === "R") {
    return { badge: "R", tone: "renamed" };
  }
  if (entry.deleted) {
    return { badge: "D", tone: "deleted" };
  }
  if (entry.indexStatus === "A") {
    return { badge: "A", tone: "added" };
  }
  return { badge: "M", tone: "modified" };
}

function statusBadgeFromParsed(file: ParsedFileDiff): {
  badge: string;
  tone: SidebarItem["badgeTone"];
} {
  switch (file.status) {
    case "added":
      return { badge: "A", tone: "added" };
    case "deleted":
      return { badge: "D", tone: "deleted" };
    case "renamed":
      return { badge: "R", tone: "renamed" };
    case "binary":
      return { badge: "B", tone: "binary" };
    default:
      return { badge: "M", tone: "modified" };
  }
}

function viewerStatusLabel(file: ParsedFileDiff): string {
  switch (file.status) {
    case "added":
      return "Added";
    case "deleted":
      return "Deleted";
    case "renamed":
      return "Renamed";
    case "binary":
      return "Binary";
    default:
      return "Modified";
  }
}

function isParsedFileDeleted(file: ParsedFileDiff): boolean {
  if (file.status === "deleted") return true;
  if (file.status === "binary" && !file.newPath) return true;
  return false;
}

function lineSign(kind: DiffLineKind): string {
  switch (kind) {
    case "add":
      return "+";
    case "del":
      return "-";
    case "meta":
      return "\\";
    default:
      return " ";
  }
}

function emptyHunkMessage(file: ParsedFileDiff): string {
  switch (file.status) {
    case "added":
      return "Empty file added.";
    case "deleted":
      return "Empty file deleted.";
    case "renamed":
      return "File renamed with no content changes.";
    default:
      return "No line changes in this diff.";
  }
}

function emptyScopeTitle(scope: GitDiffScope): string {
  switch (scope) {
    case "head":
      return "Working tree is clean";
    case "unstaged":
      return "No unstaged changes";
    case "staged":
      return "No staged changes";
    case "remote":
      return "No changes vs remote";
    case "turn":
      return "No diff from the last turn";
  }
}

export function GitDiffPane({
  cwd,
  connected,
  latestTurnDiff,
  initialScope,
  scopeRequestNonce,
  onOpenFile,
  onReviewChanges,
}: GitDiffPaneProps): ReactElement {
  const hasTurnDiff = Boolean(latestTurnDiff?.trim());
  const [scope, setScope] = useState<GitDiffScope>(() =>
    resolveRequestedScope(initialScope, hasTurnDiff),
  );
  const [viewMode, setViewMode] = useState<ViewMode>("unified");
  const [snapshot, setSnapshot] = useState<GitStatusSnapshot | null>(null);
  const [rawDiff, setRawDiff] = useState("");
  const [baseSha, setBaseSha] = useState<string | null>(null);
  const [omittedUntrackedCount, setOmittedUntrackedCount] = useState(0);
  const [commitMessage, setCommitMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filterQuery, setFilterQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;

  const fileArticleRefs = useRef<Map<string, HTMLElement>>(new Map());
  const tabButtonRefs = useRef<Map<GitDiffScope, HTMLButtonElement>>(new Map());
  const discardButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const cancelDiscardButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingDiscardFocusRef = useRef<{
    path: string;
    target: "cancel" | "discard";
  } | null>(null);
  const prevScopeRequestRef = useRef<{
    initialScope: GitDiffScope | undefined;
    scopeRequestNonce: number | undefined;
  }>({ initialScope, scopeRequestNonce });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Switch scope when caller explicitly changes initialScope or bumps scopeRequestNonce.
  useEffect(() => {
    const prev = prevScopeRequestRef.current;
    if (
      prev.initialScope === initialScope &&
      prev.scopeRequestNonce === scopeRequestNonce
    ) {
      return;
    }
    prevScopeRequestRef.current = { initialScope, scopeRequestNonce };
    setScope(resolveRequestedScope(initialScope, hasTurnDiff));
  }, [hasTurnDiff, initialScope, scopeRequestNonce]);

  // Clear per-scope/workspace diff state immediately whenever cwd or scope changes.
  useEffect(() => {
    pendingDiscardFocusRef.current = null;
    setConfirmDiscardPath(null);
    setSelectedKey(null);
    setRawDiff("");
    setBaseSha(null);
    setOmittedUntrackedCount(0);
    setError(null);
  }, [cwd, scope]);

  // Clear repository snapshot and draft commit message immediately when workspace changes.
  useEffect(() => {
    setSnapshot(null);
    setCommitMessage("");
  }, [cwd]);

  // Move focus cleanly between Discard and Cancel during 2-step confirmation.
  useEffect(() => {
    const pending = pendingDiscardFocusRef.current;
    if (!pending) return;
    pendingDiscardFocusRef.current = null;
    if (pending.target === "cancel" && confirmDiscardPath === pending.path) {
      cancelDiscardButtonRefs.current.get(pending.path)?.focus();
    } else if (pending.target === "discard" && confirmDiscardPath === null) {
      discardButtonRefs.current.get(pending.path)?.focus();
    }
  }, [confirmDiscardPath]);

  // If currently on "turn" and latestTurnDiff disappears, return to "head".
  useEffect(() => {
    if (scope === "turn" && !hasTurnDiff) {
      setScope("head");
    }
  }, [hasTurnDiff, scope]);

  useEffect(() => {
    const seq = ++loadSeqRef.current;
    const trimmedCwd = typeof cwd === "string" ? cwd.trim() : "";

    if (scope === "turn") {
      setError(null);
      setBaseSha(null);
      setOmittedUntrackedCount(0);
      if (!connected || !trimmedCwd) {
        setLoading(false);
        return;
      }
      setLoading(true);
      inspectGitStatus(trimmedCwd)
        .then((nextSnapshot) => {
          if (!mountedRef.current || seq !== loadSeqRef.current) return;
          setSnapshot(nextSnapshot);
        })
        .catch(() => {
          // Non-fatal in turn scope: clear stale snapshot, keep turn diff visible.
          if (!mountedRef.current || seq !== loadSeqRef.current) return;
          setSnapshot(null);
        })
        .finally(() => {
          if (mountedRef.current && seq === loadSeqRef.current) {
            setLoading(false);
          }
        });
      return;
    }

    if (!connected) {
      setLoading(false);
      setError(null);
      return;
    }

    if (!trimmedCwd) {
      setSnapshot({
        isGitRepo: false,
        repoRoot: null,
        branch: null,
        upstream: null,
        ahead: 0,
        behind: 0,
        files: [],
      });
      setRawDiff("");
      setBaseSha(null);
      setOmittedUntrackedCount(0);
      setError(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);

    void (async () => {
      try {
        let nextSnapshot: GitStatusSnapshot;
        try {
          nextSnapshot = await inspectGitStatus(trimmedCwd);
        } catch (statusErr) {
          if (!mountedRef.current || seq !== loadSeqRef.current) return;
          setSnapshot(null);
          throw statusErr;
        }

        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setSnapshot(nextSnapshot);

        if (!nextSnapshot.isGitRepo) {
          setRawDiff("");
          setBaseSha(null);
          setOmittedUntrackedCount(0);
          return;
        }

        const effectiveRoot = nextSnapshot.repoRoot || trimmedCwd;
        const loaded = await loadGitDiff(
          scope === "remote" ? trimmedCwd : effectiveRoot,
          scope,
          nextSnapshot.files,
          nextSnapshot.repoRoot,
        );
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setRawDiff(loaded.diff);
        setBaseSha(loaded.baseSha);
        setOmittedUntrackedCount(loaded.omittedUntrackedCount ?? 0);
      } catch (err) {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setRawDiff("");
        setBaseSha(null);
        setOmittedUntrackedCount(0);
        setError(errorMessage(err));
      } finally {
        if (mountedRef.current && seq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    })();
  }, [connected, cwd, reloadTick, scope]);

  const activeDiff = scope === "turn" ? (latestTurnDiff ?? "") : rawDiff;

  const parsed = useMemo(() => parseUnifiedDiff(activeDiff), [activeDiff]);

  const effectiveRoot = useMemo(() => {
    const root = snapshot?.repoRoot?.trim();
    if (root) return root;
    return typeof cwd === "string" ? cwd.trim() : "";
  }, [cwd, snapshot?.repoRoot]);

  const sidebarItems = useMemo<SidebarItem[]>(() => {
    const statusFiles = snapshot?.isGitRepo ? snapshot.files : [];
    const statusByKey = new Map<string, GitStatusFileEntry>();
    for (const entry of statusFiles) {
      statusByKey.set(normalizeMatchKey(entry.path), entry);
    }

    const parsedByKey = new Map<string, ParsedFileDiff>();
    for (const file of parsed.files) {
      const primaryKey = normalizeMatchKey(file.newPath || file.displayPath || file.oldPath);
      if (primaryKey && !parsedByKey.has(primaryKey)) {
        parsedByKey.set(primaryKey, file);
      }
      if (file.displayPath) {
        const dispKey = normalizeMatchKey(file.displayPath);
        if (!parsedByKey.has(dispKey)) {
          parsedByKey.set(dispKey, file);
        }
      }
    }

    const items: SidebarItem[] = [];
    const seenKeys = new Set<string>();

    const relevantStatusEntries =
      scope === "head"
        ? statusFiles
        : scope === "unstaged"
          ? statusFiles.filter((entry) => entry.unstaged)
          : scope === "staged"
            ? statusFiles.filter((entry) => entry.staged)
            : [];

    for (const entry of relevantStatusEntries) {
      const norm = normalizeMatchKey(entry.path);
      seenKeys.add(norm);
      const parsedFile = parsedByKey.get(norm) ?? null;
      const badgeInfo = statusBadgeFromEntry(entry);
      const label =
        entry.origPath && entry.origPath !== entry.path
          ? `${entry.origPath} → ${entry.path}`
          : entry.path;
      const isDirectoryEntry = entry.path.endsWith("/");

      items.push({
        key: parsedFile?.key ?? `status:${entry.path}`,
        path: entry.path,
        label,
        badge: badgeInfo.badge,
        badgeTone: badgeInfo.tone,
        deleted: entry.deleted,
        openPath: !entry.deleted && !isDirectoryEntry && effectiveRoot ? entry.path : null,
        statusEntry: entry,
        parsedFile,
      });
    }

    for (const file of parsed.files) {
      const matchPath = file.newPath || file.displayPath || file.oldPath;
      const norm = normalizeMatchKey(matchPath);
      if (seenKeys.has(norm)) continue;
      seenKeys.add(norm);

      const statusEntry = statusByKey.get(norm) ?? null;
      const deleted = isParsedFileDeleted(file);
      const badgeInfo = statusEntry
        ? statusBadgeFromEntry(statusEntry)
        : statusBadgeFromParsed(file);
      const label =
        file.status === "renamed" && file.oldPath && file.newPath && file.oldPath !== file.newPath
          ? `${file.oldPath} → ${file.newPath}`
          : file.displayPath;
      const targetPath = file.newPath || file.displayPath;
      const isDirectoryEntry = targetPath.endsWith("/");

      items.push({
        key: file.key,
        path: matchPath,
        label,
        badge: badgeInfo.badge,
        badgeTone: badgeInfo.tone,
        deleted,
        openPath: !deleted && !isDirectoryEntry && effectiveRoot ? targetPath : null,
        statusEntry,
        parsedFile: file,
      });
    }

    return items;
  }, [effectiveRoot, parsed.files, scope, snapshot]);

  const normalizedFilter = filterQuery.trim().toLowerCase();

  const filteredSidebarItems = useMemo(() => {
    if (!normalizedFilter) return sidebarItems;
    return sidebarItems.filter(
      (item) =>
        item.label.toLowerCase().includes(normalizedFilter) ||
        item.path.toLowerCase().includes(normalizedFilter),
    );
  }, [normalizedFilter, sidebarItems]);

  const filteredParsedFiles = useMemo(() => {
    if (!normalizedFilter) return parsed.files;
    return parsed.files.filter((file) => {
      const hay = `${file.oldPath}\n${file.newPath}\n${file.displayPath}`.toLowerCase();
      return hay.includes(normalizedFilter);
    });
  }, [normalizedFilter, parsed.files]);

  const hasStageableFiles = Boolean(
    snapshot?.isGitRepo && snapshot.files.some((entry) => entry.unstaged || entry.untracked),
  );
  const hasStagedFiles = Boolean(
    snapshot?.isGitRepo && snapshot.files.some((entry) => entry.staged),
  );

  const handleRefresh = useCallback(() => {
    pendingDiscardFocusRef.current = null;
    setConfirmDiscardPath(null);
    setReloadTick((n) => n + 1);
  }, []);

  const runMutation = useCallback(async (op: () => Promise<void>) => {
    const startCwd = cwdRef.current;
    setMutating(true);
    setError(null);
    try {
      await op();
      if (!mountedRef.current || cwdRef.current !== startCwd) return;
      pendingDiscardFocusRef.current = null;
      setConfirmDiscardPath(null);
      setReloadTick((n) => n + 1);
    } catch (err) {
      if (!mountedRef.current || cwdRef.current !== startCwd) return;
      setError(errorMessage(err));
    } finally {
      if (mountedRef.current) {
        setMutating(false);
      }
    }
  }, []);

  const requestDiscardConfirm = useCallback((path: string) => {
    pendingDiscardFocusRef.current = { path, target: "cancel" };
    setConfirmDiscardPath(path);
  }, []);

  const cancelDiscardConfirm = useCallback((path: string) => {
    pendingDiscardFocusRef.current = { path, target: "discard" };
    setConfirmDiscardPath(null);
  }, []);

  const handleStage = (relPath: string) =>
    runMutation(async () => {
      if (!effectiveRoot) return;
      await stageGitFile(effectiveRoot, relPath);
    });

  const handleUnstage = (entry: GitStatusFileEntry) =>
    runMutation(async () => {
      if (!effectiveRoot) return;
      await unstageGitFile(effectiveRoot, entry.path, entry.origPath);
    });

  const handleStageAll = () =>
    runMutation(async () => {
      if (!effectiveRoot) return;
      await stageAllGitFiles(effectiveRoot);
    });

  const handleUnstageAll = () =>
    runMutation(async () => {
      if (!effectiveRoot) return;
      await unstageAllGitFiles(effectiveRoot);
    });

  const handleCommit = () => {
    const trimmed = commitMessage.trim();
    if (!trimmed || !hasStagedFiles || !effectiveRoot || mutating) return;
    const startCwd = cwdRef.current;
    return runMutation(async () => {
      await commitGitChanges(effectiveRoot, trimmed);
      if (mountedRef.current && cwdRef.current === startCwd) {
        setCommitMessage("");
      }
    });
  };

  const handleDiscard = (entry: GitStatusFileEntry) =>
    runMutation(async () => {
      if (!effectiveRoot || entry.unmerged) return;
      await discardGitFile(effectiveRoot, entry, snapshot?.repoRoot ?? effectiveRoot);
    });

  const handleOpenFile = (relPath: string, options?: { edit?: boolean }) => {
    if (!onOpenFile || !effectiveRoot || relPath.endsWith("/")) return;
    const absPath = safeResolveOpenPath(effectiveRoot, relPath);
    if (!absPath) {
      setError(`Refusing to open unsafe path: ${relPath}`);
      return;
    }
    onOpenFile(absPath, options);
  };

  const handleCopyDiff = () => {
    if (!activeDiff) return;
    const clipboard = navigator.clipboard;
    if (!clipboard?.writeText) return;
    void clipboard
      .writeText(activeDiff)
      .then(() => {
        if (!mountedRef.current) return;
        setCopied(true);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          if (mountedRef.current) setCopied(false);
          copyTimerRef.current = null;
        }, COPY_FEEDBACK_MS);
      })
      .catch(() => undefined);
  };

  const handleSelectSidebarItem = (item: SidebarItem) => {
    setSelectedKey(item.key);
    const article = fileArticleRefs.current.get(item.key);
    if (article && typeof article.scrollIntoView === "function") {
      article.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const enabledTabs = SCOPE_TABS.filter((tab) => !(tab.id === "turn" && !hasTurnDiff));
    const currentIndex = enabledTabs.findIndex((tab) => tab.id === scope);
    if (currentIndex === -1 || enabledTabs.length === 0) return;

    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % enabledTabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + enabledTabs.length) % enabledTabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = enabledTabs.length - 1;
    }

    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = enabledTabs[nextIndex];
    setScope(nextTab.id);
    tabButtonRefs.current.get(nextTab.id)?.focus();
  };

  const changedCount =
    scope === "remote" || scope === "turn"
      ? parsed.files.length
      : (snapshot?.isGitRepo ? snapshot.files.length : parsed.files.length);

  const showNotGitRepo =
    !error &&
    scope !== "turn" &&
    connected &&
    snapshot !== null &&
    !snapshot.isGitRepo &&
    !loading;
  const showDisconnected = scope !== "turn" && !connected;
  const showEmptyWorkspace =
    !error &&
    !showDisconnected &&
    !showNotGitRepo &&
    !loading &&
    sidebarItems.length === 0 &&
    parsed.files.length === 0;
  const showErrorFallback =
    Boolean(error) &&
    !showDisconnected &&
    !showNotGitRepo &&
    !loading &&
    sidebarItems.length === 0 &&
    parsed.files.length === 0;

  return (
    <section className="git-diff" aria-label="Git diff viewer">
      <header className="git-diff__toolbar">
        <div className="git-diff__toolbar-row">
          <div className="git-diff__meta-group">
            {snapshot?.isGitRepo ? (
              <span
                className="git-diff__badge git-diff__badge--branch"
                title={snapshot.upstream ? `Upstream: ${snapshot.upstream}` : undefined}
              >
                <Icon name="git-branch" size={12} />
                <span>{snapshot.branch ?? "Detached HEAD"}</span>
              </span>
            ) : null}

            {snapshot?.isGitRepo && (snapshot.ahead > 0 || snapshot.behind > 0) ? (
              <span
                className="git-diff__badge git-diff__badge--ahead-behind"
                aria-label={`${snapshot.ahead} ahead, ${snapshot.behind} behind`}
                title={`Ahead ${snapshot.ahead}, behind ${snapshot.behind}`}
              >
                {snapshot.ahead > 0 ? `↑${snapshot.ahead}` : ""}
                {snapshot.ahead > 0 && snapshot.behind > 0 ? " " : ""}
                {snapshot.behind > 0 ? `↓${snapshot.behind}` : ""}
              </span>
            ) : null}

            {snapshot?.isGitRepo || parsed.files.length > 0 ? (
              <span className="git-diff__badge">
                {changedCount} {changedCount === 1 ? "file" : "files"}
              </span>
            ) : null}

            {parsed.files.length > 0 ? (
              <span
                className="git-diff__stats"
                aria-label={`${parsed.totalAdditions} additions, ${parsed.totalDeletions} deletions`}
              >
                <span className="git-diff__stat git-diff__stat--add">
                  +{parsed.totalAdditions}
                </span>
                <span className="git-diff__stat git-diff__stat--del">
                  -{parsed.totalDeletions}
                </span>
              </span>
            ) : null}

            {scope === "remote" && baseSha ? (
              <span
                className="git-diff__badge git-diff__badge--mono"
                title={`Base commit ${baseSha}`}
              >
                base {baseSha.slice(0, 7)}
              </span>
            ) : null}
          </div>

          <div className="git-diff__actions-group">
            <div className="git-diff__segmented" role="group" aria-label="Diff view mode">
              <button
                type="button"
                className="git-diff__btn"
                aria-pressed={viewMode === "unified"}
                onClick={() => setViewMode("unified")}
              >
                Unified
              </button>
              <button
                type="button"
                className="git-diff__btn"
                aria-pressed={viewMode === "split"}
                onClick={() => setViewMode("split")}
              >
                Split
              </button>
            </div>

            <button
              type="button"
              className="git-diff__btn"
              disabled={!connected || !snapshot?.isGitRepo || !hasStageableFiles || mutating}
              onClick={() => void handleStageAll()}
            >
              Stage all
            </button>

            {scope === "staged" || hasStagedFiles ? (
              <button
                type="button"
                className="git-diff__btn"
                disabled={!connected || !snapshot?.isGitRepo || !hasStagedFiles || mutating}
                onClick={() => void handleUnstageAll()}
              >
                Unstage all
              </button>
            ) : null}

            <button
              type="button"
              className="git-diff__btn"
              disabled={activeDiff.length === 0}
              onClick={handleCopyDiff}
            >
              <Icon name={copied ? "check" : "copy"} size={13} />
              <span>{copied ? "Copied" : "Copy diff"}</span>
            </button>

            {onReviewChanges ? (
              <button
                type="button"
                className="git-diff__btn git-diff__btn--primary"
                disabled={!connected}
                onClick={onReviewChanges}
              >
                Review
              </button>
            ) : null}

            <button
              type="button"
              className="git-diff__btn git-diff__btn--icon"
              aria-label="Refresh git diff"
              title="Refresh git diff"
              disabled={!connected || loading || mutating}
              onClick={handleRefresh}
            >
              <Icon name="refresh" size={14} />
            </button>
          </div>
        </div>

        <div
          className="git-diff__tabs"
          role="tablist"
          aria-label="Diff scope"
          onKeyDown={handleTabKeyDown}
        >
          {SCOPE_TABS.map((tab) => {
            const disabled = tab.id === "turn" && !hasTurnDiff;
            const selected = scope === tab.id;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  if (el) tabButtonRefs.current.set(tab.id, el);
                  else tabButtonRefs.current.delete(tab.id);
                }}
                type="button"
                role="tab"
                className="git-diff__tab"
                aria-selected={selected}
                disabled={disabled}
                tabIndex={selected ? 0 : -1}
                onClick={() => setScope(tab.id)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {connected && snapshot?.isGitRepo && hasStagedFiles ? (
          <form
            className="git-diff__toolbar-row"
            onSubmit={(event) => {
              event.preventDefault();
              void handleCommit();
            }}
          >
            <input
              type="text"
              className="git-diff__search"
              style={{ flex: "1 1 200px", paddingLeft: "10px" }}
              aria-label="Commit message"
              placeholder="Commit message…"
              value={commitMessage}
              disabled={mutating}
              onChange={(event) => setCommitMessage(event.target.value)}
            />
            <button
              type="submit"
              className="git-diff__btn git-diff__btn--primary"
              disabled={
                !connected ||
                !snapshot?.isGitRepo ||
                !hasStagedFiles ||
                !commitMessage.trim() ||
                mutating
              }
            >
              Commit
            </button>
          </form>
        ) : null}
      </header>

      {error ? (
        <div className="git-diff__banner git-diff__banner--error" role="alert">
          <Icon name="alert" size={14} />
          <span>{error}</span>
        </div>
      ) : null}

      {parsed.truncated ? (
        <div className="git-diff__banner git-diff__banner--warning" role="status">
          <Icon name="alert" size={14} />
          <span>
            Diff preview truncated at 25,000 lines to keep the viewer responsive.
          </span>
        </div>
      ) : null}

      {omittedUntrackedCount > 0 ? (
        <div className="git-diff__banner git-diff__banner--warning" role="status">
          <Icon name="alert" size={14} />
          <span>
            {omittedUntrackedCount} untracked{" "}
            {omittedUntrackedCount === 1 ? "file was" : "files were"} omitted from the
            inline diff (limit: 15 files, 64 KiB each, text only).
          </span>
        </div>
      ) : null}

      <div className="git-diff__body">
        {showDisconnected ? (
          <div className="git-diff__state">
            <div className="git-diff__state-card" role="status">
              <span className="git-diff__state-icon">
                <Icon name="git-branch" size={18} />
              </span>
              <h3 className="git-diff__state-title">Engine disconnected</h3>
              <p className="git-diff__state-meta">
                Connect to inspect Git status and repository diffs.
              </p>
            </div>
          </div>
        ) : showNotGitRepo ? (
          <div className="git-diff__state">
            <div className="git-diff__state-card">
              <span className="git-diff__state-icon">
                <Icon name="git-branch" size={18} />
              </span>
              <h3 className="git-diff__state-title">Not a Git repository</h3>
              <p className="git-diff__state-meta">
                {cwd
                  ? `${cwd} is not inside a Git repository.`
                  : "Open a folder inside a Git repository to view diffs."}
              </p>
            </div>
          </div>
        ) : loading && sidebarItems.length === 0 && parsed.files.length === 0 ? (
          <div className="git-diff__state" role="status">
            <p className="git-diff__state-meta">Loading diff…</p>
          </div>
        ) : showErrorFallback && error ? (
          <DiffErrorState scope={scope} error={error} />
        ) : showEmptyWorkspace ? (
          <div className="git-diff__state">
            <div className="git-diff__state-card">
              <span className="git-diff__state-icon">
                <Icon name="check" size={18} />
              </span>
              <h3 className="git-diff__state-title">{emptyScopeTitle(scope)}</h3>
              <p className="git-diff__state-meta">
                {scope === "head" && snapshot?.branch
                  ? `No uncommitted changes on ${snapshot.branch}.`
                  : scope === "remote" && baseSha
                    ? `Matches remote base ${baseSha.slice(0, 7)}.`
                    : "There are no file changes in this scope."}
              </p>
            </div>
          </div>
        ) : (
          <div className="git-diff__layout">
            <aside className="git-diff__sidebar" aria-label="Changed files">
              <div className="git-diff__search-wrap">
                <Icon name="search" size={13} className="git-diff__search-icon" />
                <input
                  type="search"
                  role="searchbox"
                  className="git-diff__search"
                  aria-label="Search changed files"
                  placeholder="Filter changed files…"
                  value={filterQuery}
                  onChange={(event) => setFilterQuery(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>

              {filteredSidebarItems.length === 0 ? (
                <div className="git-diff__sidebar-empty">
                  <p>No matching files</p>
                  {filterQuery ? (
                    <button
                      type="button"
                      className="git-diff__action"
                      onClick={() => setFilterQuery("")}
                    >
                      Clear filter
                    </button>
                  ) : null}
                </div>
              ) : (
                <ul className="git-diff__file-list">
                  {filteredSidebarItems.map((item) => {
                    const entry = item.statusEntry;
                    const isSelected = selectedKey === item.key;
                    const isUnmerged = Boolean(entry?.unmerged);
                    const canStage = Boolean(entry && (entry.unstaged || entry.untracked));
                    const canUnstage = Boolean(entry && entry.staged);
                    const canDiscard = Boolean(entry && (entry.unstaged || entry.untracked));
                    const isConfirmingDiscard =
                      Boolean(entry) && !isUnmerged && confirmDiscardPath === entry?.path;

                    return (
                      <li
                        key={item.key}
                        className="git-diff__file-item"
                        data-selected={isSelected ? "true" : undefined}
                      >
                        <button
                          type="button"
                          className="git-diff__file-select"
                          onClick={() => handleSelectSidebarItem(item)}
                          title={isUnmerged ? `${item.label} (unmerged conflict)` : item.label}
                        >
                          <span
                            className="git-diff__status-pill"
                            data-tone={item.badgeTone}
                            aria-hidden="true"
                            title={isUnmerged ? "Unmerged conflict" : undefined}
                          >
                            {item.badge}
                          </span>
                          <span className="git-diff__file-path">{item.label}</span>
                          {item.parsedFile && !item.parsedFile.isBinary ? (
                            <span className="git-diff__file-stats">
                              <span className="git-diff__stat git-diff__stat--add">
                                +{item.parsedFile.additions}
                              </span>
                              <span className="git-diff__stat git-diff__stat--del">
                                -{item.parsedFile.deletions}
                              </span>
                            </span>
                          ) : null}
                        </button>

                        {canStage || canUnstage || (item.openPath && onOpenFile) || canDiscard ? (
                          <div className="git-diff__file-actions">
                            {canStage && entry ? (
                              <button
                                type="button"
                                className="git-diff__action"
                                aria-label={`Stage ${entry.path}`}
                                disabled={mutating}
                                onClick={() => void handleStage(entry.path)}
                              >
                                Stage
                              </button>
                            ) : null}

                            {canUnstage && entry ? (
                              <button
                                type="button"
                                className="git-diff__action"
                                aria-label={`Unstage ${entry.path}`}
                                disabled={mutating}
                                onClick={() => void handleUnstage(entry)}
                              >
                                Unstage
                              </button>
                            ) : null}

                            {item.openPath && onOpenFile ? (
                              <button
                                type="button"
                                className="git-diff__action"
                                aria-label={`Open ${item.path}`}
                                onClick={() => handleOpenFile(item.openPath!)}
                              >
                                Open file
                              </button>
                            ) : null}

                            {canDiscard && entry ? (
                              isConfirmingDiscard ? (
                                <>
                                  <button
                                    type="button"
                                    className="git-diff__action git-diff__action--danger"
                                    aria-label={`Confirm discard ${entry.path}`}
                                    disabled={mutating}
                                    onClick={() => void handleDiscard(entry)}
                                    onKeyDown={(event) => {
                                      if (event.key === "Escape") {
                                        event.preventDefault();
                                        cancelDiscardConfirm(entry.path);
                                      }
                                    }}
                                  >
                                    Confirm discard
                                  </button>
                                  <button
                                    ref={(el) => {
                                      if (el) cancelDiscardButtonRefs.current.set(entry.path, el);
                                      else cancelDiscardButtonRefs.current.delete(entry.path);
                                    }}
                                    type="button"
                                    className="git-diff__action"
                                    aria-label={`Cancel discard ${entry.path}`}
                                    disabled={mutating}
                                    onClick={() => cancelDiscardConfirm(entry.path)}
                                    onKeyDown={(event) => {
                                      if (event.key === "Escape") {
                                        event.preventDefault();
                                        cancelDiscardConfirm(entry.path);
                                      }
                                    }}
                                  >
                                    Cancel
                                  </button>
                                </>
                              ) : (
                                <button
                                  ref={(el) => {
                                    if (el) discardButtonRefs.current.set(entry.path, el);
                                    else discardButtonRefs.current.delete(entry.path);
                                  }}
                                  type="button"
                                  className="git-diff__action git-diff__action--danger-subtle"
                                  aria-label={`Discard ${entry.path}`}
                                  title={
                                    isUnmerged
                                      ? "Cannot discard an unmerged conflict file — resolve the conflict and stage it instead."
                                      : undefined
                                  }
                                  disabled={mutating || isUnmerged}
                                  onClick={() => requestDiscardConfirm(entry.path)}
                                >
                                  Discard
                                </button>
                              )
                            ) : null}
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </aside>

            <div className="git-diff__viewer">
              {filteredParsedFiles.length === 0 ? (
                error ? (
                  <DiffErrorState scope={scope} error={error} />
                ) : (
                  <div className="git-diff__state">
                    <div className="git-diff__state-card">
                      <p className="git-diff__state-meta">
                        {normalizedFilter
                          ? "No parsed diffs match the current filter."
                          : "Inline diff unavailable for these changes (binary or oversized untracked files)."}
                      </p>
                    </div>
                  </div>
                )
              ) : (
                filteredParsedFiles.map((file) => {
                  const deleted = isParsedFileDeleted(file);
                  const openTarget = file.newPath || file.displayPath;
                  const headerLabel =
                    file.status === "renamed" &&
                    file.oldPath &&
                    file.newPath &&
                    file.oldPath !== file.newPath
                      ? `${file.oldPath} → ${file.newPath}`
                      : file.displayPath;
                  const badgeInfo = statusBadgeFromParsed(file);

                  return (
                    <article
                      key={file.key}
                      ref={(el) => {
                        if (el) fileArticleRefs.current.set(file.key, el);
                        else fileArticleRefs.current.delete(file.key);
                      }}
                      className="git-diff__file"
                      data-selected={selectedKey === file.key ? "true" : undefined}
                    >
                      <header className="git-diff__file-header">
                        <div className="git-diff__file-title-group">
                          <span
                            className="git-diff__status-pill"
                            data-tone={badgeInfo.tone}
                          >
                            {viewerStatusLabel(file)}
                          </span>
                          <span className="git-diff__file-header-path" title={headerLabel}>
                            {headerLabel}
                          </span>
                        </div>

                        <div className="git-diff__file-header-meta">
                          {!file.isBinary ? (
                            <span className="git-diff__stats">
                              <span className="git-diff__stat git-diff__stat--add">
                                +{file.additions}
                              </span>
                              <span className="git-diff__stat git-diff__stat--del">
                                -{file.deletions}
                              </span>
                            </span>
                          ) : null}

                          {!deleted && openTarget && !openTarget.endsWith("/") && onOpenFile ? (
                            <button
                              type="button"
                              className="git-diff__btn git-diff__btn--sm"
                              aria-label={`Open ${openTarget} in editor`}
                              onClick={() => handleOpenFile(openTarget, { edit: true })}
                            >
                              Open in editor
                            </button>
                          ) : null}
                        </div>
                      </header>

                      {file.isBinary ? (
                        <div className="git-diff__empty-file">
                          Binary file changed — inline diff unavailable.
                        </div>
                      ) : file.hunks.length === 0 ? (
                        <div className="git-diff__empty-file">{emptyHunkMessage(file)}</div>
                      ) : viewMode === "unified" ? (
                        <div className="git-diff__table-wrap">
                          <table className="git-diff__table git-diff__table--unified">
                            <tbody>
                              {file.hunks.map((hunk, hunkIdx) => (
                                <UnifiedHunkRows key={hunkIdx} hunk={hunk} />
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : (
                        <div className="git-diff__table-wrap">
                          <table className="git-diff__table git-diff__table--split">
                            <colgroup>
                              <col className="git-diff__col-gutter" />
                              <col className="git-diff__col-code" />
                              <col className="git-diff__col-gutter" />
                              <col className="git-diff__col-code" />
                            </colgroup>
                            <tbody>
                              {file.hunks.map((hunk, hunkIdx) => (
                                <SplitHunkRows key={hunkIdx} hunk={hunk} />
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </article>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function UnifiedHunkRows({
  hunk,
}: {
  hunk: ParsedFileDiff["hunks"][number];
}): ReactElement {
  return (
    <>
      {hunk.header ? (
        <tr className="git-diff__hunk-row">
          <td className="git-diff__gutter git-diff__hunk-gutter" colSpan={2} aria-hidden="true">
            …
          </td>
          <td className="git-diff__sign" aria-hidden="true" />
          <td className="git-diff__code git-diff__hunk-header">{hunk.header}</td>
        </tr>
      ) : null}
      {hunk.lines.map((line, lineIdx) => (
        <tr key={lineIdx} className="git-diff__line" data-kind={line.kind}>
          <td className="git-diff__gutter" aria-hidden="true">
            {line.oldLine ?? ""}
          </td>
          <td className="git-diff__gutter" aria-hidden="true">
            {line.newLine ?? ""}
          </td>
          <td className="git-diff__sign" aria-hidden="true">
            {lineSign(line.kind)}
          </td>
          <td className="git-diff__code">
            <span className="git-diff__code-text">{line.content}</span>
          </td>
        </tr>
      ))}
    </>
  );
}

function SplitHunkRows({
  hunk,
}: {
  hunk: ParsedFileDiff["hunks"][number];
}): ReactElement {
  const splitRows = useMemo(() => buildSplitRows(hunk), [hunk]);

  return (
    <>
      {hunk.header ? (
        <tr className="git-diff__hunk-row">
          <td className="git-diff__gutter git-diff__hunk-gutter" aria-hidden="true">
            …
          </td>
          <td className="git-diff__code git-diff__hunk-header" colSpan={3}>
            {hunk.header}
          </td>
        </tr>
      ) : null}
      {splitRows.map((row, rowIdx) => {
        const leftKind = row.left?.kind ?? "empty";
        const rightKind = row.right?.kind ?? "empty";
        return (
          <tr key={rowIdx} className="git-diff__split-row">
            <td
              className="git-diff__gutter git-diff__split-gutter"
              data-kind={leftKind}
              aria-hidden="true"
            >
              {row.left?.oldLine ?? ""}
            </td>
            <td className="git-diff__code git-diff__split-code" data-kind={leftKind}>
              {row.left ? (
                <span className="git-diff__code-text">
                  <span className="git-diff__inline-sign" aria-hidden="true">
                    {lineSign(row.left.kind)}
                  </span>
                  {row.left.content}
                </span>
              ) : null}
            </td>
            <td
              className="git-diff__gutter git-diff__split-gutter"
              data-kind={rightKind}
              aria-hidden="true"
            >
              {row.right?.newLine ?? ""}
            </td>
            <td className="git-diff__code git-diff__split-code" data-kind={rightKind}>
              {row.right ? (
                <span className="git-diff__code-text">
                  <span className="git-diff__inline-sign" aria-hidden="true">
                    {lineSign(row.right.kind)}
                  </span>
                  {row.right.content}
                </span>
              ) : null}
            </td>
          </tr>
        );
      })}
    </>
  );
}

function DiffErrorState({
  scope,
  error,
}: {
  scope: GitDiffScope;
  error: string;
}): ReactElement {
  const view = describeDiffError(scope, error);
  return (
    <div className="git-diff__state">
      <div className="git-diff__state-card">
        <span className={`git-diff__state-icon git-diff__state-icon--${view.tone}`}>
          <Icon name={view.tone === "warning" ? "git-branch" : "alert"} size={18} />
        </span>
        <h3 className="git-diff__state-title">{view.title}</h3>
        <p className="git-diff__state-meta">{view.detail}</p>
      </div>
    </div>
  );
}

