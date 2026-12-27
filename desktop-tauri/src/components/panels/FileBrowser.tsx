import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, FormEvent, ReactElement } from "react";

import {
  getAppearanceSnapshot,
  subscribeAppearance,
  type InterfaceMode,
} from "../../lib/appearance";
import {
  copyPath,
  createDirectory,
  fuzzyFileSearch,
  fuzzyPaths,
  getMetadata,
  joinWorkspaceSubpath,
  readDirectory,
  removePath,
  revealPath,
  unwatchPath,
  validateRelativeWorkspaceSubpath,
  validateSingleEntryName,
  watchPath,
  writeTextFile,
} from "../../lib/api/files";
import type { FsReadDirectoryEntry } from "../../lib/protocol/v2/FsReadDirectoryEntry";
import { classifyPreviewFile } from "../../lib/preview/fileTypes";
import { Icon, type IconName } from "../icons";
import "./file-browser.css";

export type FileBrowserKind = "file" | "image" | "pdf";

export type FileBrowserSuggestion = {
  id: string;
  name: string;
  path: string;
  kind?: FileBrowserKind;
};

export type FileBrowserProps = {
  cwd: string;
  suggested: FileBrowserSuggestion[];
  connected?: boolean;
  refreshNonce?: number;
  isPathDirty?: (path: string) => boolean;
  onOpenFile?(path: string, options?: { edit?: boolean }): void;
  onOpenTerminal?(): void;
  onOpenSideChat?(): void;
  onOpenBrowser?(): void;
  onOpenGitDiff?(): void;
  onPathRenamed?(oldPath: string, newPath: string): void;
  onPathRemoved?(removedPath: string): void;
  interfaceMode?: InterfaceMode;
};

const SEARCH_DEBOUNCE_MS = 180;
const FS_REFRESH_DEBOUNCE_MS = 250;
const MAX_ACTIVE_WATCHES = 16;
const MIN_QUERY_LENGTH = 2;
const MAX_RESULTS = 40;
const MAX_TREE_DEPTH = 32;
const ROOT_HIDDEN_DIRS = new Set([".git", "node_modules", "target", "dist", "__pycache__"]);
const NOT_FOUND_ERROR_RE =
  /not found|no such file|enoent|cannot find the (?:file|path)|does not exist/i;

type SearchStatus = "idle" | "searching" | "ready" | "error";
type DirStatus = "loading" | "ready" | "error";
type CreateKind = "file" | "folder";
type FsChangedEventDetail = {
  changedPaths?: unknown;
};

function toForwardSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function normalizeWatchPath(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "";
  let normalized = toForwardSlashes(trimmed);
  if (/^[A-Za-z]:/.test(normalized)) {
    normalized = `${normalized.charAt(0).toLowerCase()}${normalized.slice(1)}`;
  }
  if (/^\/+$/.test(normalized)) {
    return "/";
  }
  if (/^[a-z]:\/+$/.test(normalized)) {
    return `${normalized.slice(0, 2)}/`;
  }
  return normalized.replace(/\/+$/, "");
}

function isPathWithin(candidate: string, root: string): boolean {
  const normCandidate = normalizeWatchPath(candidate);
  const normRoot = normalizeWatchPath(root);
  if (!normCandidate || !normRoot) return false;
  if (normCandidate === normRoot) return true;
  const prefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;
  return normCandidate.startsWith(prefix);
}

function parentDirectoryPath(normalizedPath: string): string {
  if (!normalizedPath || normalizedPath === "/" || /^[a-z]:\/$/.test(normalizedPath)) {
    return "";
  }
  const index = normalizedPath.lastIndexOf("/");
  if (index < 0) return "";
  if (index === 0) return "/";
  if (index === 2 && /^[a-z]:\//.test(normalizedPath)) {
    return normalizedPath.slice(0, 3);
  }
  return normalizedPath.slice(0, index);
}

function watchPathDepth(normalizedPath: string): number {
  if (!normalizedPath || normalizedPath === "/" || /^[a-z]:\/$/.test(normalizedPath)) {
    return 0;
  }
  return normalizedPath.split("/").filter(Boolean).length;
}

function startFsWatch(watchId: string, dirPath: string): void {
  try {
    if (typeof watchPath === "function") {
      Promise.resolve(watchPath({ watchId, path: dirPath })).catch(() => {});
    }
  } catch {
    // Best-effort: unit/mock environments without fs/watch must not break browsing.
  }
}

function stopFsWatch(watchId: string): void {
  try {
    if (typeof unwatchPath === "function") {
      Promise.resolve(unwatchPath({ watchId })).catch(() => {});
    }
  } catch {
    // Best-effort cleanup.
  }
}

function normalizeRootPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 1) return trimmed;
  if (/^[A-Za-z]:[\\/]$/.test(trimmed)) return trimmed;
  return trimmed.replace(/[\\/]+$/, "") || trimmed;
}

function joinChildPath(dir: string, name: string): string {
  const separator = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  if (dir.endsWith("/") || dir.endsWith("\\")) {
    return `${dir}${name}`;
  }
  return `${dir}${separator}${name}`;
}

function isExactOrDescendantPath(candidate: string, target: string): boolean {
  if (candidate === target) return true;
  if (target.endsWith("/") || target.endsWith("\\")) {
    return candidate.startsWith(target);
  }
  return candidate.startsWith(`${target}/`) || candidate.startsWith(`${target}\\`);
}

function rebasePathPrefix(candidate: string, oldPrefix: string, newPrefix: string): string {
  if (candidate === oldPrefix) return newPrefix;
  if (candidate.startsWith(`${oldPrefix}/`) || candidate.startsWith(`${oldPrefix}\\`)) {
    return `${newPrefix}${candidate.slice(oldPrefix.length)}`;
  }
  return candidate;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function ensureTargetPathAvailable(targetPath: string): Promise<void> {
  let exists = false;
  try {
    await getMetadata({ path: targetPath });
    exists = true;
  } catch (err) {
    if (!NOT_FOUND_ERROR_RE.test(errorMessage(err))) {
      throw err;
    }
  }
  if (exists) {
    throw new Error("An item already exists at that path");
  }
}

function sortDirectoryEntries(
  entries: FsReadDirectoryEntry[],
  isRoot: boolean,
  showHiddenDirs: boolean,
): FsReadDirectoryEntry[] {
  const filtered = entries.filter((entry) => {
    if (!entry || typeof entry.fileName !== "string" || entry.fileName.length === 0) {
      return false;
    }
    if (!entry.isDirectory && !entry.isFile) {
      return false;
    }
    if (
      !showHiddenDirs &&
      isRoot &&
      entry.isDirectory &&
      ROOT_HIDDEN_DIRS.has(entry.fileName)
    ) {
      return false;
    }
    return true;
  });

  return [...filtered].sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) {
      return a.isDirectory ? -1 : 1;
    }
    return (
      a.fileName.localeCompare(b.fileName, undefined, { sensitivity: "base" }) ||
      a.fileName.localeCompare(b.fileName)
    );
  });
}

/**
 * Strip a leading `cwd` plus its separator from a result path, so the browser
 * shows `src/App.tsx` instead of the whole absolute path. The comparison is
 * boundary-aware (a sibling `cwd-extra` folder is not stripped) and
 * case-insensitive to match Windows drive-letter casing.
 */
function relativeToCwd(path: string, cwd: string): string {
  if (typeof path !== "string" || path.length === 0) return "";

  const normalisedPath = toForwardSlashes(path);
  const rawRoot = typeof cwd === "string" ? cwd.trim() : "";
  if (rawRoot.length === 0) return normalisedPath;

  let root = toForwardSlashes(rawRoot);
  while (root.length > 1 && root.endsWith("/")) root = root.slice(0, -1);
  if (root.length === 0) return normalisedPath;

  const prefix = root.endsWith("/") ? root : `${root}/`;
  if (normalisedPath.startsWith(prefix)) {
    return normalisedPath.slice(prefix.length) || normalisedPath;
  }

  const lowerPath = normalisedPath.toLowerCase();
  const lowerPrefix = prefix.toLowerCase();
  if (lowerPath.startsWith(lowerPrefix)) {
    return normalisedPath.slice(prefix.length) || normalisedPath;
  }

  return normalisedPath;
}

function baseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (trimmed.length === 0) return path;
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

function iconForKind(kind: FileBrowserKind | undefined): IconName {
  return kind === "image" ? "image" : "file";
}

type FileRowProps = {
  icon: IconName;
  name: string;
  detail: string;
  onOpen?: () => void;
};

/** One 38px result row. Renders a button only when a handler exists. */
function FileRow({ icon, name, detail, onOpen }: FileRowProps): ReactElement {
  const label = detail.length > 0 ? detail : name;
  const content = (
    <>
      <span className="file-browser__row-icon">
        <Icon name={icon} size={15} />
      </span>
      <span className="file-browser__row-text">
        <span className="file-browser__row-name">{name}</span>
        {detail.length > 0 && detail !== name ? (
          <span className="file-browser__row-path">{detail}</span>
        ) : null}
      </span>
    </>
  );

  return (
    <li className="file-browser__row-item">
      {onOpen ? (
        <button
          type="button"
          className="file-browser__row"
          title={label}
          onClick={onOpen}
        >
          {content}
        </button>
      ) : (
        <div className="file-browser__row" title={label}>
          {content}
        </div>
      )}
    </li>
  );
}

/**
 * The surface a "new tab" opens: a file search over the workspace root, the
 * Open launcher tiles, recent files, and a lazy workspace directory explorer.
 * Search is debounced and stale responses are dropped via a monotonically
 * increasing sequence token.
 */
export function FileBrowser({
  cwd,
  suggested,
  connected,
  refreshNonce,
  isPathDirty,
  onOpenFile,
  onOpenTerminal,
  onOpenSideChat,
  onOpenBrowser,
  onOpenGitDiff,
  onPathRenamed,
  onPathRemoved,
  interfaceMode,
}: FileBrowserProps): ReactElement {
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const isWorkMode = (interfaceMode ?? appearance.interfaceMode) === "work";
  const instanceId = useId();
  const sequenceRef = useRef(0);
  const treeSeqRef = useRef(0);
  const aliveRef = useRef(true);
  const createInputRef = useRef<HTMLInputElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const expandedDirsRef = useRef<Record<string, boolean>>({});
  const dirEntriesRef = useRef<Record<string, FsReadDirectoryEntry[]>>({});
  const dirStatusRef = useRef<Record<string, DirStatus>>({});
  const normalizedRootRef = useRef("");
  const queryRef = useRef("");
  const connectedRef = useRef(connected);
  const activeWatchesRef = useRef<Map<string, string>>(new Map());
  const watchSeqRef = useRef(0);
  const fsRefreshTimerRef = useRef<number | null>(null);
  const pendingDirsRef = useRef<Set<string>>(new Set());
  const refreshDirectoriesRef = useRef<
    (targetDirs: string[], expandedSnapshot?: Record<string, boolean>) => Promise<void>
  >(async () => {});
  const lastRefreshNonceRef = useRef<number | undefined>(refreshNonce);

  const [query, setQuery] = useState("");
  const [searchRefreshTick, setSearchRefreshTick] = useState(0);
  const [status, setStatus] = useState<SearchStatus>("idle");
  const [results, setResults] = useState<string[]>([]);
  const [dirEntries, setDirEntries] = useState<Record<string, FsReadDirectoryEntry[]>>({});
  const [dirStatus, setDirStatus] = useState<Record<string, DirStatus>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [showHiddenDirs, setShowHiddenDirs] = useState(false);
  const [refreshingTree, setRefreshingTree] = useState(false);
  const [revealError, setRevealError] = useState<string | null>(null);

  const [creatingKind, setCreatingKind] = useState<CreateKind | null>(null);
  const [createInput, setCreateInput] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [createSubmitting, setCreateSubmitting] = useState(false);

  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameInput, setRenameInput] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renameSubmitting, setRenameSubmitting] = useState(false);

  const [deletingPath, setDeletingPath] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteSubmitting, setDeleteSubmitting] = useState(false);

  const showHiddenDirsRef = useRef(showHiddenDirs);

  expandedDirsRef.current = expandedDirs;
  dirEntriesRef.current = dirEntries;
  dirStatusRef.current = dirStatus;
  queryRef.current = query;
  connectedRef.current = connected;
  showHiddenDirsRef.current = showHiddenDirs;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      // Invalidate anything still in flight for this instance.
      sequenceRef.current += 1;
      treeSeqRef.current += 1;
      if (fsRefreshTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(fsRefreshTimerRef.current);
      }
      fsRefreshTimerRef.current = null;
      pendingDirsRef.current.clear();
      for (const watchId of activeWatchesRef.current.values()) {
        stopFsWatch(watchId);
      }
      activeWatchesRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    const root = typeof cwd === "string" ? cwd.trim() : "";

    // Every change bumps the sequence, so a response for an older query can
    // never overwrite newer state.
    const sequence = sequenceRef.current + 1;
    sequenceRef.current = sequence;

    if (trimmed.length < MIN_QUERY_LENGTH || root.length === 0) {
      setStatus("idle");
      setResults([]);
      return;
    }

    setStatus("searching");

    // One token per browser instance: the engine only cancels a search that
    // reused the same token, so a stable id makes each new query abort the last.
    const token = instanceId;
    const timer = window.setTimeout(() => {
      fuzzyFileSearch({ query: trimmed, roots: [root], cancellationToken: token })
        .then((response) => {
          if (!aliveRef.current || sequenceRef.current !== sequence) return;
          setResults(fuzzyPaths(response).slice(0, MAX_RESULTS));
          setStatus("ready");
        })
        .catch(() => {
          if (!aliveRef.current || sequenceRef.current !== sequence) return;
          setResults([]);
          setStatus("error");
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
    };
  }, [query, cwd, instanceId, searchRefreshTick]);

  const normalizedRoot = typeof cwd === "string" ? normalizeRootPath(cwd) : "";
  normalizedRootRef.current = normalizedRoot;

  useEffect(() => {
    const seq = treeSeqRef.current + 1;
    treeSeqRef.current = seq;
    if (fsRefreshTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(fsRefreshTimerRef.current);
    }
    fsRefreshTimerRef.current = null;
    pendingDirsRef.current.clear();

    setExpandedDirs({});
    setDirEntries({});
    setRevealError(null);
    setCreatingKind(null);
    setCreateInput("");
    setCreateError(null);
    setCreateSubmitting(false);
    setRenamingPath(null);
    setRenameInput("");
    setRenameError(null);
    setRenameSubmitting(false);
    setDeletingPath(null);
    setDeleteError(null);
    setDeleteSubmitting(false);

    if (normalizedRoot.length === 0) {
      setDirStatus({});
      return;
    }

    setDirStatus({ [normalizedRoot]: "loading" });

    readDirectory({ path: normalizedRoot })
      .then((response) => {
        if (!aliveRef.current || treeSeqRef.current !== seq) return;
        const entries = sortDirectoryEntries(
          response?.entries ?? [],
          true,
          showHiddenDirsRef.current,
        );
        setDirEntries({ [normalizedRoot]: entries });
        setDirStatus({ [normalizedRoot]: "ready" });
      })
      .catch(() => {
        if (!aliveRef.current || treeSeqRef.current !== seq) return;
        setDirEntries({});
        setDirStatus({ [normalizedRoot]: "error" });
      });
  }, [normalizedRoot]);

  useEffect(() => {
    if (creatingKind !== null) {
      createInputRef.current?.focus();
    }
  }, [creatingKind]);

  useEffect(() => {
    if (renamingPath !== null) {
      const input = renameInputRef.current;
      if (input) {
        input.focus();
        input.select();
      }
    }
  }, [renamingPath]);

  const refreshDirectories = async (
    targetDirs: string[],
    expandedSnapshot?: Record<string, boolean>,
  ): Promise<void> => {
    if (!normalizedRoot) return;
    const seq = treeSeqRef.current;
    const uniqueDirs = Array.from(
      new Set(
        targetDirs.filter((dir) => typeof dir === "string" && dir.length > 0),
      ),
    );
    if (uniqueDirs.length === 0) return;

    const resultsList = await Promise.all(
      uniqueDirs.map(async (dirPath) => {
        const isRoot = dirPath === normalizedRoot;
        try {
          const response = await readDirectory({ path: dirPath });
          return {
            dirPath,
            ok: true as const,
            missing: false,
            entries: sortDirectoryEntries(
              response?.entries ?? [],
              isRoot,
              showHiddenDirsRef.current,
            ),
          };
        } catch (err) {
          const missing = !isRoot && NOT_FOUND_ERROR_RE.test(errorMessage(err));
          return {
            dirPath,
            ok: false as const,
            missing,
            entries: [] as FsReadDirectoryEntry[],
          };
        }
      }),
    );

    if (!aliveRef.current || treeSeqRef.current !== seq) return;

    const missingDirs = resultsList
      .filter((item) => item.missing)
      .map((item) => item.dirPath);

    setDirEntries((prev) => {
      const next = { ...prev };
      for (const item of resultsList) {
        if (item.ok) {
          next[item.dirPath] = item.entries;
        } else if (item.missing) {
          delete next[item.dirPath];
        }
      }
      if (missingDirs.length > 0) {
        for (const key of Object.keys(next)) {
          if (missingDirs.some((missing) => isExactOrDescendantPath(key, missing))) {
            delete next[key];
          }
        }
      }
      return next;
    });

    setDirStatus((prev) => {
      const next = { ...prev };
      for (const item of resultsList) {
        if (item.ok) {
          next[item.dirPath] = "ready";
        } else if (item.missing) {
          delete next[item.dirPath];
        } else {
          next[item.dirPath] = "error";
        }
      }
      if (missingDirs.length > 0) {
        for (const key of Object.keys(next)) {
          if (missingDirs.some((missing) => isExactOrDescendantPath(key, missing))) {
            delete next[key];
          }
        }
      }
      return next;
    });

    if (missingDirs.length > 0) {
      setExpandedDirs((prev) => {
        const next = { ...prev };
        for (const key of Object.keys(next)) {
          if (missingDirs.some((missing) => isExactOrDescendantPath(key, missing))) {
            delete next[key];
          }
        }
        return next;
      });
    } else if (expandedSnapshot !== undefined) {
      setExpandedDirs((prev) => ({ ...prev, ...expandedSnapshot }));
    }
  };
  refreshDirectoriesRef.current = refreshDirectories;

  useEffect(() => {
    const activeWatches = activeWatchesRef.current;
    const normalizedRootKey = normalizedRoot ? normalizeWatchPath(normalizedRoot) : "";

    if (connected === false || !normalizedRootKey) {
      if (fsRefreshTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(fsRefreshTimerRef.current);
      }
      fsRefreshTimerRef.current = null;
      pendingDirsRef.current.clear();
      for (const watchId of activeWatches.values()) {
        stopFsWatch(watchId);
      }
      activeWatches.clear();
      return;
    }

    const expandedCandidates: Array<{ dirPath: string; normPath: string; depth: number }> = [];
    const seenNorm = new Set<string>([normalizedRootKey]);

    for (const [dirPath, isOpen] of Object.entries(expandedDirs)) {
      if (!isOpen) continue;
      const normPath = normalizeWatchPath(dirPath);
      if (!normPath || seenNorm.has(normPath)) continue;
      if (!isPathWithin(normPath, normalizedRootKey)) continue;
      seenNorm.add(normPath);
      expandedCandidates.push({
        dirPath,
        normPath,
        depth: watchPathDepth(normPath),
      });
    }

    expandedCandidates.sort(
      (a, b) => a.depth - b.depth || a.normPath.localeCompare(b.normPath),
    );

    const desired = new Map<string, string>([[normalizedRootKey, normalizedRoot]]);
    for (const candidate of expandedCandidates) {
      if (desired.size >= MAX_ACTIVE_WATCHES) break;
      desired.set(candidate.normPath, candidate.dirPath);
    }

    // Stop obsolete watches first so we do not transiently exceed MAX_ACTIVE_WATCHES.
    for (const [normPath, watchId] of Array.from(activeWatches.entries())) {
      if (!desired.has(normPath)) {
        stopFsWatch(watchId);
        activeWatches.delete(normPath);
      }
    }

    for (const [normPath, dirPath] of desired.entries()) {
      if (!activeWatches.has(normPath)) {
        const watchId = `file-browser-${instanceId}-${++watchSeqRef.current}`;
        activeWatches.set(normPath, watchId);
        startFsWatch(watchId, dirPath);
      }
    }
  }, [connected, normalizedRoot, expandedDirs, instanceId]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const onFsChanged = (event: Event) => {
      if (connectedRef.current === false) return;
      const currentRoot = normalizedRootRef.current;
      if (!currentRoot) return;
      const normRoot = normalizeWatchPath(currentRoot);
      if (!normRoot) return;

      const detail = (event as CustomEvent<FsChangedEventDetail | undefined>).detail;
      if (!detail || typeof detail !== "object") return;

      const candidatePaths: string[] = [];
      if (Array.isArray(detail.changedPaths)) {
        for (const item of detail.changedPaths) {
          if (typeof item === "string" && item.trim().length > 0) {
            candidatePaths.push(item);
          }
        }
      }
      if (candidatePaths.length === 0) return;

      // Map normalized directory paths back to their exact stored state keys
      // so Windows drive-letter casing or separator style stays consistent.
      const knownDirs = new Map<string, string>([[normRoot, currentRoot]]);
      for (const [dirPath, isOpen] of Object.entries(expandedDirsRef.current)) {
        if (!isOpen) continue;
        const normDir = normalizeWatchPath(dirPath);
        if (normDir && isPathWithin(normDir, normRoot) && !knownDirs.has(normDir)) {
          knownDirs.set(normDir, dirPath);
        }
      }
      for (const dirPath of Object.keys(dirEntriesRef.current)) {
        const normDir = normalizeWatchPath(dirPath);
        if (normDir && isPathWithin(normDir, normRoot) && !knownDirs.has(normDir)) {
          knownDirs.set(normDir, dirPath);
        }
      }
      for (const [dirPath, dirState] of Object.entries(dirStatusRef.current)) {
        if (dirState !== "ready") continue;
        const normDir = normalizeWatchPath(dirPath);
        if (normDir && isPathWithin(normDir, normRoot) && !knownDirs.has(normDir)) {
          knownDirs.set(normDir, dirPath);
        }
      }

      let matchedAny = false;
      for (const candidate of candidatePaths) {
        const normCandidate = normalizeWatchPath(candidate);
        if (!normCandidate || !isPathWithin(normCandidate, normRoot)) continue;
        matchedAny = true;

        if (normCandidate === normRoot) {
          pendingDirsRef.current.add(currentRoot);
          continue;
        }

        if (knownDirs.has(normCandidate)) {
          pendingDirsRef.current.add(knownDirs.get(normCandidate)!);
        }

        let targetDir = currentRoot;
        let cursor = parentDirectoryPath(normCandidate);
        while (cursor && isPathWithin(cursor, normRoot)) {
          const existing = knownDirs.get(cursor);
          if (existing) {
            targetDir = existing;
            break;
          }
          if (cursor === normRoot) break;
          cursor = parentDirectoryPath(cursor);
        }
        pendingDirsRef.current.add(targetDir);
      }

      if (!matchedAny) return;

      if (fsRefreshTimerRef.current !== null) {
        window.clearTimeout(fsRefreshTimerRef.current);
      }
      fsRefreshTimerRef.current = window.setTimeout(() => {
        fsRefreshTimerRef.current = null;
        if (!aliveRef.current || connectedRef.current === false) {
          pendingDirsRef.current.clear();
          return;
        }
        const dirsToRefresh = Array.from(pendingDirsRef.current);
        pendingDirsRef.current.clear();
        if (dirsToRefresh.length > 0) {
          void refreshDirectoriesRef.current(dirsToRefresh);
        }
        if (queryRef.current.trim().length >= MIN_QUERY_LENGTH) {
          setSearchRefreshTick((n) => n + 1);
        }
      }, FS_REFRESH_DEBOUNCE_MS);
    };

    window.addEventListener("codex:fs-changed", onFsChanged);
    return () => {
      window.removeEventListener("codex:fs-changed", onFsChanged);
    };
  }, []);

  useEffect(() => {
    const prev = lastRefreshNonceRef.current;
    if (refreshNonce === prev) return;
    if (
      typeof refreshNonce !== "number" ||
      !Number.isFinite(refreshNonce) ||
      refreshNonce <= 0
    ) {
      lastRefreshNonceRef.current = refreshNonce;
      return;
    }
    if (connected === false) return;
    lastRefreshNonceRef.current = refreshNonce;
    if (!normalizedRoot) return;

    const currentlyExpanded = Object.keys(expandedDirsRef.current).filter(
      (dir) => expandedDirsRef.current[dir] && isPathWithin(dir, normalizedRoot),
    );
    void refreshDirectoriesRef.current([normalizedRoot, ...currentlyExpanded]);
    if (queryRef.current.trim().length >= MIN_QUERY_LENGTH) {
      setSearchRefreshTick((n) => n + 1);
    }
  }, [refreshNonce, connected, normalizedRoot]);

  const refreshWorkspaceTree = async (extraDirs: string[] = []): Promise<void> => {
    if (!normalizedRoot) return;
    setRefreshingTree(true);
    try {
      const currentlyExpanded = Object.keys(expandedDirsRef.current).filter(
        (dir) => expandedDirsRef.current[dir],
      );
      await refreshDirectories([normalizedRoot, ...currentlyExpanded, ...extraDirs]);
      if (query.trim().length >= MIN_QUERY_LENGTH) {
        setSearchRefreshTick((n) => n + 1);
      }
    } finally {
      if (aliveRef.current) {
        setRefreshingTree(false);
      }
    }
  };

  const toggleDirectory = (dirPath: string) => {
    const currentlyExpanded = Boolean(expandedDirs[dirPath]);
    if (currentlyExpanded) {
      setExpandedDirs((prev) => ({ ...prev, [dirPath]: false }));
      return;
    }

    setExpandedDirs((prev) => ({ ...prev, [dirPath]: true }));

    const currentStatus = dirStatus[dirPath];
    if (currentStatus === "loading" || currentStatus === "ready") {
      return;
    }

    const seq = treeSeqRef.current;
    setDirStatus((prev) => ({ ...prev, [dirPath]: "loading" }));

    readDirectory({ path: dirPath })
      .then((response) => {
        if (!aliveRef.current || treeSeqRef.current !== seq) return;
        const entries = sortDirectoryEntries(
          response?.entries ?? [],
          false,
          showHiddenDirsRef.current,
        );
        setDirEntries((prev) => ({ ...prev, [dirPath]: entries }));
        setDirStatus((prev) => ({ ...prev, [dirPath]: "ready" }));
      })
      .catch(() => {
        if (!aliveRef.current || treeSeqRef.current !== seq) return;
        setDirStatus((prev) => ({ ...prev, [dirPath]: "error" }));
      });
  };

  const toggleShowHiddenDirs = () => {
    const next = !showHiddenDirsRef.current;
    showHiddenDirsRef.current = next;
    setShowHiddenDirs(next);
    if (normalizedRoot) {
      void refreshDirectories([normalizedRoot]);
    }
  };

  const handleRevealPath = (targetPath: string) => {
    setRevealError(null);
    void revealPath(targetPath, normalizedRoot).catch((err: unknown) => {
      if (!aliveRef.current) return;
      setRevealError(errorMessage(err));
    });
  };

  const openCreateBar = (kind: CreateKind) => {
    setDeletingPath(null);
    setDeleteError(null);
    setRenamingPath(null);
    setRenameError(null);
    setCreateError(null);
    if (creatingKind === kind) {
      createInputRef.current?.focus();
      return;
    }
    setCreatingKind(kind);
    setCreateInput("");
  };

  const closeCreateBar = () => {
    if (createSubmitting) return;
    setCreatingKind(null);
    setCreateInput("");
    setCreateError(null);
  };

  const handleCreateSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!creatingKind || !normalizedRoot || createSubmitting) return;

    const kind = creatingKind;
    setCreateSubmitting(true);
    setCreateError(null);
    try {
      const segments = validateRelativeWorkspaceSubpath(createInput);
      const targetPath = joinWorkspaceSubpath(normalizedRoot, segments);
      await ensureTargetPathAvailable(targetPath);

      if (kind === "file") {
        if (segments.length > 1) {
          const parentDir = joinWorkspaceSubpath(normalizedRoot, segments.slice(0, -1));
          await createDirectory({ path: parentDir, recursive: true });
        }
        await writeTextFile(targetPath, "");
      } else {
        await createDirectory({ path: targetPath, recursive: true });
      }

      const ancestorDirs: string[] = [];
      for (let i = 1; i < segments.length; i += 1) {
        ancestorDirs.push(joinWorkspaceSubpath(normalizedRoot, segments.slice(0, i)));
      }

      const nextExpanded: Record<string, boolean> = { ...expandedDirsRef.current };
      for (const dir of ancestorDirs) {
        nextExpanded[dir] = true;
      }
      expandedDirsRef.current = nextExpanded;
      setExpandedDirs(nextExpanded);

      await refreshDirectories([
        normalizedRoot,
        ...Object.keys(nextExpanded).filter((dir) => nextExpanded[dir]),
        ...ancestorDirs,
      ]);

      if (!aliveRef.current) return;
      if (query.trim().length >= MIN_QUERY_LENGTH) {
        setSearchRefreshTick((n) => n + 1);
      }

      setCreatingKind(null);
      setCreateInput("");
      setCreateError(null);

      if (kind === "file") {
        onOpenFile?.(targetPath, { edit: true });
      }
    } catch (err) {
      if (!aliveRef.current) return;
      setCreateError(errorMessage(err));
    } finally {
      if (aliveRef.current) {
        setCreateSubmitting(false);
      }
    }
  };

  const startRename = (entryFullPath: string, entry: FsReadDirectoryEntry) => {
    if (renameSubmitting || deleteSubmitting) return;
    setCreatingKind(null);
    setCreateError(null);
    setDeletingPath(null);
    setDeleteError(null);
    setRenameError(null);
    setRenamingPath(entryFullPath);
    setRenameInput(entry.fileName);
  };

  const cancelRename = () => {
    if (renameSubmitting) return;
    setRenamingPath(null);
    setRenameInput("");
    setRenameError(null);
  };

  const submitRename = async (
    entryFullPath: string,
    parentDirPath: string,
    entry: FsReadDirectoryEntry,
  ) => {
    if (renameSubmitting) return;

    setRenameSubmitting(true);
    setRenameError(null);
    try {
      const nextName = validateSingleEntryName(renameInput);
      if (nextName === entry.fileName) {
        setRenamingPath(null);
        setRenameInput("");
        return;
      }

      const destPath = joinChildPath(parentDirPath, nextName);
      const isCaseOnlyRename =
        entryFullPath.toLowerCase() === destPath.toLowerCase() &&
        entryFullPath !== destPath;

      if (isCaseOnlyRename) {
        let tempPath = "";
        const baseTimestamp = Date.now();
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const suffix =
            attempt === 0 ? `${baseTimestamp}` : `${baseTimestamp}-${attempt}`;
          const candidateName = `${entry.fileName}.codex-tmp-${suffix}`;
          const candidatePath = joinChildPath(parentDirPath, candidateName);
          try {
            await ensureTargetPathAvailable(candidatePath);
            tempPath = candidatePath;
            break;
          } catch (err) {
            if (attempt === 4 || !/already exists/i.test(errorMessage(err))) {
              throw err;
            }
          }
        }
        if (!tempPath) {
          throw new Error("Could not allocate a temporary name for rename.");
        }

        // Step 1: copy original -> temp sibling, then remove original.
        await copyPath({
          sourcePath: entryFullPath,
          destinationPath: tempPath,
          recursive: entry.isDirectory,
        });
        try {
          await removePath({
            path: entryFullPath,
            recursive: entry.isDirectory,
            force: false,
          });
        } catch (removeErr) {
          await removePath({
            path: tempPath,
            recursive: entry.isDirectory,
            force: true,
          }).catch(() => {});
          await refreshDirectories([parentDirPath]);
          throw removeErr;
        }

        // Step 2: verify destPath is free (protects case-sensitive FS) and copy temp -> destPath.
        try {
          await ensureTargetPathAvailable(destPath);
          await copyPath({
            sourcePath: tempPath,
            destinationPath: destPath,
            recursive: entry.isDirectory,
          });
        } catch (copyDestErr) {
          let restored = false;
          try {
            await copyPath({
              sourcePath: tempPath,
              destinationPath: entryFullPath,
              recursive: entry.isDirectory,
            });
            restored = true;
          } catch {
            restored = false;
          }
          if (restored) {
            await removePath({
              path: tempPath,
              recursive: entry.isDirectory,
              force: true,
            }).catch(() => {});
          }
          await refreshDirectories([parentDirPath]);
          throw copyDestErr;
        }

        let tempCleanupErr: unknown = null;
        try {
          await removePath({
            path: tempPath,
            recursive: entry.isDirectory,
            force: false,
          });
        } catch (removeTempErr) {
          tempCleanupErr = removeTempErr;
        }
        if (tempCleanupErr !== null) {
          setRenameError(
            `Renamed to ${nextName}, but could not remove temporary copy: ${errorMessage(tempCleanupErr)}`,
          );
        }
      } else {
        await ensureTargetPathAvailable(destPath);

        await copyPath({
          sourcePath: entryFullPath,
          destinationPath: destPath,
          recursive: entry.isDirectory,
        });

        try {
          await removePath({
            path: entryFullPath,
            recursive: entry.isDirectory,
            force: false,
          });
        } catch (removeErr) {
          await refreshDirectories([parentDirPath]);
          throw removeErr;
        }
      }

      if (!aliveRef.current) return;

      const rebasedExpandedDirs: string[] = [];
      if (entry.isDirectory) {
        const nextExpanded: Record<string, boolean> = {};
        for (const [key, isOpen] of Object.entries(expandedDirsRef.current)) {
          const nextKey = rebasePathPrefix(key, entryFullPath, destPath);
          nextExpanded[nextKey] = isOpen;
          if (isOpen && nextKey !== key) {
            rebasedExpandedDirs.push(nextKey);
          }
        }
        expandedDirsRef.current = nextExpanded;
        setExpandedDirs(nextExpanded);

        setDirEntries((prev) => {
          const next: Record<string, FsReadDirectoryEntry[]> = {};
          for (const [key, entries] of Object.entries(prev)) {
            next[rebasePathPrefix(key, entryFullPath, destPath)] = entries;
          }
          return next;
        });

        setDirStatus((prev) => {
          const next: Record<string, DirStatus> = {};
          for (const [key, value] of Object.entries(prev)) {
            next[rebasePathPrefix(key, entryFullPath, destPath)] = value;
          }
          return next;
        });
      }

      await refreshDirectories([parentDirPath, ...rebasedExpandedDirs]);
      if (!aliveRef.current) return;

      if (query.trim().length >= MIN_QUERY_LENGTH) {
        setSearchRefreshTick((n) => n + 1);
      }

      setRenamingPath(null);
      setRenameInput("");
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("codex:path-renamed", {
            detail: { oldPath: entryFullPath, newPath: destPath },
          }),
        );
      }
      onPathRenamed?.(entryFullPath, destPath);
    } catch (err) {
      if (!aliveRef.current) return;
      setRenameError(errorMessage(err));
    } finally {
      if (aliveRef.current) {
        setRenameSubmitting(false);
      }
    }
  };

  const toggleDeleteConfirm = (entryFullPath: string) => {
    if (deleteSubmitting || renameSubmitting) return;
    setCreatingKind(null);
    setCreateError(null);
    setRenamingPath(null);
    setRenameError(null);
    setDeleteError(null);
    setDeletingPath((current) => (current === entryFullPath ? null : entryFullPath));
  };

  const confirmDelete = async (
    entryFullPath: string,
    parentDirPath: string,
    entry: FsReadDirectoryEntry,
  ) => {
    if (deleteSubmitting) return;
    setDeleteSubmitting(true);
    setDeleteError(null);
    try {
      await removePath({
        path: entryFullPath,
        recursive: entry.isDirectory,
        force: false,
      });

      if (!aliveRef.current) return;

      if (entry.isDirectory) {
        const nextExpanded: Record<string, boolean> = {};
        for (const [key, isOpen] of Object.entries(expandedDirsRef.current)) {
          if (!isExactOrDescendantPath(key, entryFullPath)) {
            nextExpanded[key] = isOpen;
          }
        }
        expandedDirsRef.current = nextExpanded;
        setExpandedDirs(nextExpanded);

        setDirEntries((prev) => {
          const next: Record<string, FsReadDirectoryEntry[]> = {};
          for (const [key, entries] of Object.entries(prev)) {
            if (!isExactOrDescendantPath(key, entryFullPath)) {
              next[key] = entries;
            }
          }
          return next;
        });

        setDirStatus((prev) => {
          const next: Record<string, DirStatus> = {};
          for (const [key, value] of Object.entries(prev)) {
            if (!isExactOrDescendantPath(key, entryFullPath)) {
              next[key] = value;
            }
          }
          return next;
        });
      }

      const remainingExpanded = Object.keys(expandedDirsRef.current).filter(
        (dir) => expandedDirsRef.current[dir],
      );
      await refreshDirectories([parentDirPath, ...remainingExpanded]);
      if (!aliveRef.current) return;

      if (query.trim().length >= MIN_QUERY_LENGTH) {
        setSearchRefreshTick((n) => n + 1);
      }

      setDeletingPath(null);
      setDeleteError(null);
      onPathRemoved?.(entryFullPath);
    } catch (err) {
      if (!aliveRef.current) return;
      setDeleteError(errorMessage(err));
    } finally {
      if (aliveRef.current) {
        setDeleteSubmitting(false);
      }
    }
  };

  const renderTreeNodes = (dirPath: string, depth: number): ReactElement | null => {
    if (depth > MAX_TREE_DEPTH) return null;
    const statusForDir = dirStatus[dirPath];
    const depthStyle = { "--file-tree-depth": depth } as CSSProperties;

    if (statusForDir === "loading" || !statusForDir) {
      return (
        <p
          className="file-browser__message file-browser__tree-status"
          role="status"
          style={depthStyle}
        >
          Loading…
        </p>
      );
    }

    if (statusForDir === "error") {
      return (
        <p
          className="file-browser__message file-browser__tree-status"
          role="status"
          data-tone="error"
          style={depthStyle}
        >
          Failed to load folder
        </p>
      );
    }

    const entries = dirEntries[dirPath] ?? [];
    if (entries.length === 0) {
      return (
        <p className="file-browser__message file-browser__tree-status" style={depthStyle}>
          {depth === 0 ? "No files in this workspace" : "Empty folder"}
        </p>
      );
    }

    return (
      <ul
        className={
          depth === 0
            ? "file-browser__rows file-browser__tree"
            : "file-browser__rows file-browser__tree-children"
        }
        role="list"
      >
        {entries.map((entry) => {
          const entryFullPath = joinChildPath(dirPath, entry.fileName);
          const relative = relativeToCwd(entryFullPath, normalizedRoot) || entry.fileName;
          const isRenaming = renamingPath === entryFullPath;
          const isDeleting = deletingPath === entryFullPath;
          const targetDirty =
            (isRenaming || isDeleting) && Boolean(isPathDirty?.(entryFullPath));

          const rowActions = (
            <div className="file-browser__row-actions">
              <button
                type="button"
                className="file-browser__row-action-btn"
                aria-label={`Reveal ${relative} in folder`}
                title={`Reveal ${relative} in folder`}
                onClick={() => handleRevealPath(entryFullPath)}
              >
                <Icon name="folder" size={13} />
              </button>
              <button
                type="button"
                className="file-browser__row-action-btn"
                aria-label={`Rename ${relative}`}
                title={`Rename ${relative}`}
                disabled={renameSubmitting || deleteSubmitting}
                onClick={() => startRename(entryFullPath, entry)}
              >
                <Icon name="new-chat" size={13} />
              </button>
              <button
                type="button"
                className="file-browser__row-action-btn file-browser__row-action-btn--danger"
                aria-label={`Delete ${relative}`}
                title={`Delete ${relative}`}
                aria-expanded={isDeleting}
                disabled={renameSubmitting || deleteSubmitting}
                onClick={() => toggleDeleteConfirm(entryFullPath)}
              >
                <Icon name="trash" size={13} />
              </button>
            </div>
          );

          const inlineControls = (
            <>
              {isRenaming ? (
                <form
                  className="file-browser__inline-bar file-browser__inline-bar--nested"
                  style={depthStyle}
                  onSubmit={(event) => {
                    event.preventDefault();
                    void submitRename(entryFullPath, dirPath, entry);
                  }}
                >
                  <div className="file-browser__inline-controls">
                    <input
                      ref={renameInputRef}
                      type="text"
                      className="file-browser__inline-input"
                      aria-label={`Rename ${relative} to`}
                      value={renameInput}
                      autoComplete="off"
                      autoCorrect="off"
                      spellCheck={false}
                      disabled={renameSubmitting}
                      onChange={(event) => setRenameInput(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          cancelRename();
                        }
                      }}
                    />
                    <button
                      type="submit"
                      className="file-browser__inline-btn file-browser__inline-btn--primary"
                      disabled={renameSubmitting}
                    >
                      Save rename
                    </button>
                    <button
                      type="button"
                      className="file-browser__inline-btn"
                      disabled={renameSubmitting}
                      onClick={cancelRename}
                    >
                      Cancel rename
                    </button>
                  </div>
                  {targetDirty ? (
                    <div className="file-browser__inline-warning" role="status">
                      <Icon name="alert" size={13} />
                      <span>
                        Unsaved editor changes in this file/folder will be lost or discarded.
                      </span>
                    </div>
                  ) : null}
                  {renameError ? (
                    <p className="file-browser__inline-error" role="alert">
                      {renameError}
                    </p>
                  ) : null}
                </form>
              ) : null}

              {isDeleting ? (
                <div
                  className="file-browser__inline-bar file-browser__inline-bar--danger file-browser__inline-bar--nested"
                  style={depthStyle}
                  role="region"
                  aria-label={`Confirm delete ${entry.fileName}`}
                >
                  <div className="file-browser__inline-controls">
                    <span className="file-browser__inline-prompt">
                      Delete {entry.isDirectory ? "folder" : "file"} &ldquo;{entry.fileName}&rdquo;?
                    </span>
                    <button
                      type="button"
                      className="file-browser__inline-btn file-browser__inline-btn--danger"
                      aria-label={`Confirm delete ${entry.fileName}`}
                      disabled={deleteSubmitting}
                      onClick={() => void confirmDelete(entryFullPath, dirPath, entry)}
                    >
                      Confirm delete {entry.fileName}
                    </button>
                    <button
                      type="button"
                      className="file-browser__inline-btn"
                      aria-label="Cancel delete"
                      disabled={deleteSubmitting}
                      onClick={() => {
                        setDeletingPath(null);
                        setDeleteError(null);
                      }}
                    >
                      Cancel delete
                    </button>
                  </div>
                  {targetDirty ? (
                    <div className="file-browser__inline-warning" role="status">
                      <Icon name="alert" size={13} />
                      <span>
                        Unsaved editor changes in this file/folder will be lost or discarded.
                      </span>
                    </div>
                  ) : null}
                  {deleteError ? (
                    <p className="file-browser__inline-error" role="alert">
                      {deleteError}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </>
          );

          if (entry.isDirectory) {
            const expanded = Boolean(expandedDirs[entryFullPath]);
            return (
              <li key={entryFullPath} className="file-browser__row-item">
                <div className="file-browser__tree-item-row">
                  <button
                    type="button"
                    className="file-browser__row file-browser__dir-row"
                    aria-expanded={expanded}
                    title={relative}
                    style={depthStyle}
                    onClick={() => toggleDirectory(entryFullPath)}
                  >
                    <span className="file-browser__dir-chevron" aria-hidden="true">
                      <Icon name={expanded ? "chevron-down" : "chevron-right"} size={12} />
                    </span>
                    <span className="file-browser__row-icon" aria-hidden="true">
                      <Icon name="folder" size={15} />
                    </span>
                    <span className="file-browser__row-text">
                      <span className="file-browser__row-name">{entry.fileName}</span>
                    </span>
                  </button>
                  {rowActions}
                </div>
                {inlineControls}
                {expanded ? renderTreeNodes(entryFullPath, depth + 1) : null}
              </li>
            );
          }

          const badge = classifyPreviewFile(entryFullPath).badge;
          const rowContent = (
            <>
              <span className="file-browser__row-icon" aria-hidden="true">
                <Icon name="file" size={15} />
              </span>
              <span className="file-browser__row-text">
                <span className="file-browser__row-name">{entry.fileName}</span>
              </span>
              {badge ? (
                <span className="file-browser__badge" aria-hidden="true">
                  {badge}
                </span>
              ) : null}
            </>
          );

          return (
            <li key={entryFullPath} className="file-browser__row-item">
              <div className="file-browser__tree-item-row">
                {onOpenFile ? (
                  <button
                    type="button"
                    className="file-browser__row file-browser__tree-file"
                    title={relative}
                    aria-label={relative}
                    style={depthStyle}
                    onClick={() => onOpenFile(entryFullPath)}
                  >
                    {rowContent}
                  </button>
                ) : (
                  <div
                    className="file-browser__row file-browser__tree-file"
                    title={relative}
                    style={depthStyle}
                  >
                    {rowContent}
                  </div>
                )}
                {rowActions}
              </div>
              {inlineControls}
            </li>
          );
        })}
      </ul>
    );
  };

  const suggestions = Array.isArray(suggested) ? suggested : [];
  const trimmedQuery = query.trim();
  const root = typeof cwd === "string" ? cwd.trim() : "";
  const showResults = trimmedQuery.length >= MIN_QUERY_LENGTH && root.length > 0;
  const needsRoot = trimmedQuery.length >= MIN_QUERY_LENGTH && root.length === 0;

  return (
    <section className="file-browser" aria-label="File browser">
      <div className="file-browser__search">
        <Icon name="search" size={16} className="file-browser__search-icon" />
        <input
          type="text"
          className="file-browser__input"
          value={query}
          placeholder="Search files in this workspace"
          aria-label="Search files in this workspace"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>

      <div className="file-browser__section">
        <h3 className="file-browser__label">Open</h3>
        <div className="file-browser__tiles">
          {!isWorkMode ? (
            <button
              type="button"
              className="file-browser__tile"
              title={
                onOpenTerminal
                  ? "Open integrated terminal in this workspace"
                  : "The terminal is not wired to this tab yet."
              }
              disabled={!onOpenTerminal}
              onClick={onOpenTerminal}
            >
              <Icon name="terminal" size={20} />
              <span className="file-browser__tile-label">Terminal</span>
            </button>
          ) : null}
          <button
            type="button"
            className="file-browser__tile"
            title={
              onOpenSideChat
                ? "Open a parallel conversation in this workspace"
                : "Side chat is not wired to this tab yet."
            }
            disabled={!onOpenSideChat}
            onClick={onOpenSideChat}
          >
            <Icon name="chat" size={20} />
            <span className="file-browser__tile-label">Side chat</span>
          </button>
          <button
            type="button"
            className="file-browser__tile"
            title={
              onOpenBrowser
                ? "Open web or local dev preview"
                : "Opening a page is not wired to this tab yet."
            }
            disabled={!onOpenBrowser}
            onClick={onOpenBrowser}
          >
            <Icon name="globe" size={20} />
            <span className="file-browser__tile-label">Page</span>
          </button>
          {!isWorkMode ? (
            <button
              type="button"
              className="file-browser__tile"
              title={
                onOpenGitDiff
                  ? "Inspect workspace git diff and changes"
                  : "Git diff is not wired to this tab yet."
              }
              disabled={!onOpenGitDiff}
              onClick={onOpenGitDiff}
            >
              <Icon name="git-branch" size={20} />
              <span className="file-browser__tile-label">Git diff</span>
            </button>
          ) : null}
        </div>
      </div>

      {needsRoot ? (
        <div className="file-browser__section">
          <p className="file-browser__message" role="status">
            No workspace folder yet
          </p>
        </div>
      ) : showResults ? (
        <div className="file-browser__section">
          <h3 className="file-browser__label">Results</h3>
          {status === "searching" || status === "idle" ? (
            <p className="file-browser__message" role="status">
              Searching…
            </p>
          ) : status === "error" ? (
            <p className="file-browser__message" role="status" data-tone="error">
              Search failed
            </p>
          ) : results.length === 0 ? (
            <p className="file-browser__message" role="status">
              No matches
            </p>
          ) : (
            <ul className="file-browser__rows" role="list">
              {results.map((path, index) => {
                const relative = relativeToCwd(path, cwd);
                const name = baseName(relative) || relative;
                return (
                  <FileRow
                    key={`${path}:${index}`}
                    icon="file"
                    name={name}
                    detail={relative}
                    onOpen={onOpenFile ? () => onOpenFile(path) : undefined}
                  />
                );
              })}
            </ul>
          )}
        </div>
      ) : null}

      <div className="file-browser__section">
        <h3 className="file-browser__label">Suggested</h3>
        {suggestions.length === 0 ? (
          <p className="file-browser__message">No recent files yet</p>
        ) : (
          <ul className="file-browser__rows" role="list">
            {suggestions.map((entry, index) => {
              const name =
                typeof entry.name === "string" && entry.name.length > 0
                  ? entry.name
                  : baseName(entry.path ?? "") || "Untitled";
              // Only a real path can be handed to the OS; the title alone is
              // not a file, so such a row stays inert.
              const path =
                typeof entry.path === "string" && entry.path.length > 0 ? entry.path : "";
              return (
                <FileRow
                  key={`${entry.id}:${index}`}
                  icon={iconForKind(entry.kind)}
                  name={name}
                  detail={path || name}
                  onOpen={onOpenFile && path ? () => onOpenFile(path) : undefined}
                />
              );
            })}
          </ul>
        )}
      </div>

      {normalizedRoot.length > 0 ? (
        <div className="file-browser__section">
          <div className="file-browser__section-header">
            <h3 className="file-browser__label">Workspace files</h3>
            <div className="file-browser__section-actions">
              <button
                type="button"
                className="file-browser__toolbar-btn"
                aria-label={showHiddenDirs ? "Hide hidden folders" : "Show hidden folders"}
                title={
                  showHiddenDirs
                    ? "Hide .git, node_modules, target, dist, __pycache__"
                    : "Show .git, node_modules, target, dist, __pycache__"
                }
                aria-pressed={showHiddenDirs}
                style={
                  showHiddenDirs
                    ? {
                        background: "var(--bg-selected)",
                        borderColor: "var(--border-input)",
                        color: "var(--text)",
                      }
                    : undefined
                }
                onClick={toggleShowHiddenDirs}
              >
                <Icon name="eye" size={14} />
              </button>
              <button
                type="button"
                className="file-browser__toolbar-btn"
                aria-label="New file"
                title="New file"
                disabled={createSubmitting}
                onClick={() => openCreateBar("file")}
              >
                <Icon name="file-plus" size={14} />
              </button>
              <button
                type="button"
                className="file-browser__toolbar-btn"
                aria-label="New folder"
                title="New folder"
                disabled={createSubmitting}
                onClick={() => openCreateBar("folder")}
              >
                <Icon name="folder-plus" size={14} />
              </button>
              <button
                type="button"
                className="file-browser__toolbar-btn"
                aria-label="Refresh workspace files"
                title="Refresh workspace files"
                disabled={refreshingTree}
                onClick={() => void refreshWorkspaceTree()}
              >
                <Icon name="refresh" size={14} />
              </button>
            </div>
          </div>

          {revealError ? (
            <p className="file-browser__inline-error" role="alert">
              Could not reveal in folder: {revealError}
            </p>
          ) : null}

          {renameError && !renamingPath ? (
            <p className="file-browser__inline-error" role="alert">
              {renameError}
            </p>
          ) : null}

          {creatingKind !== null ? (
            <form
              className="file-browser__inline-bar"
              onSubmit={(event) => void handleCreateSubmit(event)}
            >
              <div className="file-browser__inline-controls">
                <input
                  ref={createInputRef}
                  type="text"
                  className="file-browser__inline-input"
                  aria-label={creatingKind === "file" ? "New file path" : "New folder path"}
                  placeholder={creatingKind === "file" ? "src/notes.ts" : "src/utils"}
                  value={createInput}
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={createSubmitting}
                  onChange={(event) => setCreateInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      closeCreateBar();
                    }
                  }}
                />
                <button
                  type="submit"
                  className="file-browser__inline-btn file-browser__inline-btn--primary"
                  disabled={createSubmitting}
                >
                  Create
                </button>
                <button
                  type="button"
                  className="file-browser__inline-btn"
                  disabled={createSubmitting}
                  onClick={closeCreateBar}
                >
                  Cancel
                </button>
              </div>
              {createError ? (
                <p className="file-browser__inline-error" role="alert">
                  {createError}
                </p>
              ) : null}
            </form>
          ) : null}

          {renderTreeNodes(normalizedRoot, 0)}
        </div>
      ) : null}
    </section>
  );
}
