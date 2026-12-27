/**
 * Workspace helpers.
 *
 * The engine has no "project" entity: a thread simply records the folder it
 * runs in (`Thread.cwd`), and `thread/start` accepts a `cwd`. The sidebar calls
 * that folder a workspace, derives the project above it from the nearest
 * repository root (`workspace_projects` in Rust), and remembers the folders the
 * user picked.
 */

const STORE_KEY = "codex.desktop.workspaces";
const ACTIVE_KEY = "codex.desktop.workspace";
const COLLAPSED_KEY = "codex.desktop.collapsed-projects";
const HIDDEN_KEY = "codex.desktop.hidden-workspaces";
const SORT_KEY = "codex.desktop.sort-oldest-first";
/** Earlier builds stored the same choice as a Recents filter. */
const LEGACY_FILTER_KEY = "codex.desktop.workspace-filter";

/**
 * Comparison key. Windows drive and UNC paths are case-insensitive and accept
 * both separators, so `C:\Repo` and `c:/repo/` collapse into one workspace,
 * while POSIX Linux/macOS paths preserve case sensitivity.
 */
export function workspaceKey(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  const isWindows =
    /^[a-zA-Z]:(?:[/\\]|$)/.test(trimmed) ||
    /^(?:\\\\|\/\/[^/\\]+[/\\][^/\\]+)/.test(trimmed);
  const normalized = trimmed.replace(/[\\/]+/g, "/");
  const cased = isWindows ? normalized.toLowerCase() : normalized;
  return cased === "/" ? "/" : cased.replace(/\/+$/, "");
}

export function sameWorkspace(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const keyA = workspaceKey(a);
  const keyB = workspaceKey(b);
  return keyA.length > 0 && keyA === keyB;
}

/** Last path segment; a drive root keeps its `C:` form. */
export function workspaceName(path: string | null | undefined): string {
  const value = typeof path === "string" ? path.trim() : "";
  if (!value) return "";
  const parts = value
    .replace(/[\\/]+$/, "")
    .split(/[\\/]+/)
    .filter(Boolean);
  return parts.length > 0 ? (parts[parts.length - 1] as string) : value;
}

/** Parent folder, shown as the second line of a menu row. */
export function workspaceDetail(path: string | null | undefined): string {
  const value = typeof path === "string" ? path.trim().replace(/[\\/]+$/, "") : "";
  const index = Math.max(value.lastIndexOf("\\"), value.lastIndexOf("/"));
  return index > 0 ? value.slice(0, index) : "";
}

/** De-duplicates by `workspaceKey`, keeping the first spelling and order. */
export function mergeWorkspaces(
  paths: ReadonlyArray<string | null | undefined>,
  limit = Number.POSITIVE_INFINITY,
): string[] {
  const cap =
    limit === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : Number.isFinite(limit)
        ? Math.floor(limit)
        : 0;
  if (cap <= 0) return [];
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const entry of paths) {
    if (typeof entry !== "string") continue;
    const path = entry.trim();
    const key = workspaceKey(path);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(path);
    if (merged.length >= cap) break;
  }
  return merged;
}

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    // Storage can be unavailable (privacy mode, sandboxed webview). The
    // workspace list is convenience state, so losing it is not an error.
    return null;
  }
}

function writeStorage(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // See readStorage.
  }
}

export function loadWorkspaces(): string[] {
  const raw = readStorage(STORE_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return mergeWorkspaces(
      parsed.filter((entry): entry is string => typeof entry === "string"),
    );
  } catch {
    return [];
  }
}

export function saveWorkspaces(paths: ReadonlyArray<string>): void {
  writeStorage(STORE_KEY, JSON.stringify(mergeWorkspaces(paths)));
}

/** The project new chats are started in, or null before one is known. */
export function loadActiveWorkspace(): string | null {
  const raw = readStorage(ACTIVE_KEY) ?? readStorage(LEGACY_FILTER_KEY);
  return raw && raw.trim() ? raw : null;
}

export function saveActiveWorkspace(path: string | null): void {
  const value = path && path.trim() ? path : null;
  writeStorage(ACTIVE_KEY, value);
  // The legacy key held the same folder; keep it from resurrecting an old
  // choice once the new key exists.
  writeStorage(LEGACY_FILTER_KEY, null);
}

/**
 * Projects the user folded shut. Stored as normalised path keys so a project
 * stays collapsed regardless of the spelling the engine reports.
 */
export function loadCollapsedProjects(): string[] {
  const raw = readStorage(COLLAPSED_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const keys = new Set<string>();
    for (const entry of parsed) {
      if (typeof entry !== "string") continue;
      const key = workspaceKey(entry);
      if (key) keys.add(key);
    }
    return [...keys];
  } catch {
    return [];
  }
}

export function saveCollapsedProjects(keys: ReadonlyArray<string>): void {
  const unique = new Set<string>();
  for (const key of keys) {
    const normalised = workspaceKey(key);
    if (normalised) unique.add(normalised);
  }
  writeStorage(COLLAPSED_KEY, JSON.stringify([...unique]));
}

/**
 * Workspaces explicitly removed/archived from the sidebar so fallback `store.cwd`
 * or `pickedWorkspaces` do not immediately resurrect an empty folder row.
 */
export function loadHiddenWorkspaces(): string[] {
  const raw = readStorage(HIDDEN_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const keys = new Set<string>();
    for (const entry of parsed) {
      if (typeof entry !== "string") continue;
      const key = workspaceKey(entry);
      if (key) keys.add(key);
    }
    return [...keys];
  } catch {
    return [];
  }
}

export function saveHiddenWorkspaces(keys: ReadonlyArray<string>): void {
  const unique = new Set<string>();
  for (const key of keys) {
    const normalised = workspaceKey(key);
    if (normalised) unique.add(normalised);
  }
  writeStorage(HIDDEN_KEY, unique.size > 0 ? JSON.stringify([...unique]) : null);
}

/** Chat order chosen in the sidebar's sort menu; newest first by default. */
export function loadSortOldestFirst(): boolean {
  return readStorage(SORT_KEY) === "1";
}

export function saveSortOldestFirst(oldestFirst: boolean): void {
  writeStorage(SORT_KEY, oldestFirst ? "1" : null);
}
