/**
 * Projects the user creates by hand.
 *
 * The engine has no project entity and the sidebar otherwise derives a project
 * from the nearest repository root. "Create project" lets the user group one or
 * more folders under a name of their own, so a project can span folders that do
 * not share a git root — and two folders in the same repository can be split
 * apart. User projects win over the derived root; everything else still derives
 * one project per repository.
 */

import { isUnsupportedMethodError } from "./api/tasks";
import { rpcRequest } from "./rpc";
import { workspaceKey, workspaceName } from "./workspaces";

export type UserProject = {
  id: string;
  name: string;
  /** Folders that belong to this project, in the order they were added. */
  folders: string[];
};

/** Sidebar identity of one workspace: which project row it hangs under. */
export type ProjectRef = {
  /** Stable grouping key (a normalised root, or `project:<id>`). */
  key: string;
  label: string;
  /** A folder that names the project; used for the row's tooltip. */
  path: string;
};

const PROJECTS_KEY = "codex.desktop.projects";
export const MAX_FOLDERS = 24;

function readRaw(): string | null {
  try {
    return window.localStorage.getItem(PROJECTS_KEY);
  } catch {
    // Storage can be unavailable (privacy mode, sandboxed webview). Projects
    // are convenience state, so losing them is not an error.
    return null;
  }
}

function writeRaw(value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(PROJECTS_KEY);
    else window.localStorage.setItem(PROJECTS_KEY, value);
  } catch {
    // See readRaw.
  }
}

/** Normalises one stored project, or returns null when it cannot be used. */
function sanitiseProject(value: unknown): UserProject | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (!id || !name) return null;

  const folders: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(record.folders)) {
    for (const entry of record.folders) {
      if (typeof entry !== "string") continue;
      const path = entry.trim();
      const key = workspaceKey(path);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      folders.push(path);
      if (folders.length >= MAX_FOLDERS) break;
    }
  }

  return { id, name, folders };
}

export function loadProjects(): UserProject[] {
  const raw = readRaw();
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const projects: UserProject[] = [];
    const ids = new Set<string>();
    for (const entry of parsed) {
      const project = sanitiseProject(entry);
      if (!project || ids.has(project.id)) continue;
      ids.add(project.id);
      projects.push(project);
    }
    return projects;
  } catch {
    return [];
  }
}

export function saveProjects(projects: ReadonlyArray<UserProject>): void {
  const clean: UserProject[] = [];
  const ids = new Set<string>();
  for (const entry of projects) {
    const project = sanitiseProject(entry);
    if (!project || ids.has(project.id)) continue;
    ids.add(project.id);
    clean.push(project);
  }
  writeRaw(clean.length > 0 ? JSON.stringify(clean) : null);
}

export function newProjectId(): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `project-${Date.now().toString(36)}-${random}`;
}

/** User projects win over the derived root, so their rows keep their own name. */
export function projectRefsFor(
  paths: ReadonlyArray<string>,
  roots: Record<string, string>,
  projects: ReadonlyArray<UserProject>,
): Record<string, ProjectRef> {
  const owned = new Map<string, UserProject>();
  for (const project of projects) {
    for (const folder of project.folders) {
      const key = workspaceKey(folder);
      // First project that claims a folder keeps it; creation prevents overlap,
      // and a stale file should still resolve deterministically.
      if (key && !owned.has(key)) owned.set(key, project);
    }
  }

  const refs: Record<string, ProjectRef> = {};
  for (const path of paths) {
    const key = workspaceKey(path);
    if (!key) continue;
    const owner = owned.get(key);
    if (owner) {
      refs[key] = {
        key: `project:${owner.id}`,
        label: owner.name,
        path: owner.folders[0] ?? path,
      };
      continue;
    }
    const root = roots[key] || path;
    refs[key] = {
      key: workspaceKey(root) || key,
      label: workspaceName(root) || root,
      path: root,
    };
  }
  return refs;
}

/** First user-created project that claims `path`, or null when none does. */
export function findUserProjectForWorkspace(
  path: string | null | undefined,
  projects: ReadonlyArray<UserProject>,
): UserProject | null {
  if (typeof path !== "string") return null;
  const key = workspaceKey(path);
  if (!key) return null;
  for (const project of projects) {
    for (const folder of project.folders) {
      if (workspaceKey(folder) === key) return project;
    }
  }
  return null;
}

type EngineProjectRoot = { path: string };
type EngineProjectListResponse = { data?: unknown[]; nextCursor?: string | null };
type EngineProjectResponse = { project?: unknown };

function toEngineRoots(folders: ReadonlyArray<string>): EngineProjectRoot[] {
  const roots: EngineProjectRoot[] = [];
  const seen = new Set<string>();
  for (const entry of folders) {
    if (typeof entry !== "string") continue;
    const path = entry.trim();
    const key = workspaceKey(path);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    roots.push({ path });
    if (roots.length >= MAX_FOLDERS) break;
  }
  return roots;
}

function fromEngineProject(raw: unknown): UserProject | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const folders: string[] = [];
  if (Array.isArray(record.roots)) {
    for (const root of record.roots) {
      if (typeof root === "string") {
        folders.push(root);
      } else if (
        root &&
        typeof root === "object" &&
        typeof (root as Record<string, unknown>).path === "string"
      ) {
        folders.push((root as Record<string, unknown>).path as string);
      }
    }
  } else if (Array.isArray(record.folders)) {
    for (const entry of record.folders) {
      if (typeof entry === "string") folders.push(entry);
    }
  }
  return sanitiseProject({
    id: record.id,
    name: record.name,
    folders,
  });
}

/**
 * Loads projects from the engine (`project/list`) and mirrors them into
 * `localStorage`, falling back cleanly to `localStorage` when the method is
 * unsupported (`-32601`).
 */
export async function syncProjectsFromEngine(): Promise<UserProject[]> {
  const collected: UserProject[] = [];
  const ids = new Set<string>();
  let cursor: string | null = null;
  try {
    for (let page = 0; page < 10; page += 1) {
      const res: EngineProjectListResponse =
        await rpcRequest<EngineProjectListResponse>("project/list", {
          ...(cursor ? { cursor } : {}),
          limit: 100,
        });
      const rows = Array.isArray(res?.data) ? res.data : [];
      for (const row of rows) {
        const project = fromEngineProject(row);
        if (!project || ids.has(project.id)) continue;
        ids.add(project.id);
        collected.push(project);
      }
      const nextCursor: string | null =
        typeof res?.nextCursor === "string" && res.nextCursor.trim()
          ? res.nextCursor
          : null;
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }
  } catch (err) {
    if (isUnsupportedMethodError(err)) {
      return loadProjects();
    }
    throw err;
  }
  saveProjects(collected);
  return collected;
}

/**
 * Creates a project on the engine (`project/create`) and persists it locally,
 * falling back cleanly to `localStorage` when the method is unsupported (`-32601`).
 */
export async function createEngineProject(
  name: string,
  folders: ReadonlyArray<string>,
  idempotencyKey?: string,
): Promise<UserProject | null> {
  const trimmedName = name.trim();
  const roots = toEngineRoots(folders);
  if (!trimmedName || roots.length === 0) return null;
  const cleanFolders = roots.map((root) => root.path);
  const fallbackId = newProjectId();
  const key = idempotencyKey?.trim() || fallbackId;
  const saveLocal = (project: UserProject): UserProject => {
    const existing = loadProjects().filter((entry) => entry.id !== project.id);
    saveProjects([...existing, project]);
    return project;
  };
  try {
    const res = await rpcRequest<EngineProjectResponse>("project/create", {
      name: trimmedName,
      roots,
      idempotencyKey: key,
    });
    const project = fromEngineProject(res?.project);
    return saveLocal(
      project ?? { id: fallbackId, name: trimmedName, folders: cleanFolders },
    );
  } catch (err) {
    if (isUnsupportedMethodError(err)) {
      return saveLocal({ id: fallbackId, name: trimmedName, folders: cleanFolders });
    }
    throw err;
  }
}

/**
 * Renames (and optionally updates folders for) a project on the engine
 * (`project/update`) and mirrors the change locally, falling back cleanly to
 * `localStorage` when the method is unsupported (`-32601`).
 */
export async function renameEngineProject(
  projectId: string,
  name: string,
  folders?: ReadonlyArray<string>,
): Promise<UserProject | null> {
  const id = projectId.trim();
  const trimmedName = name.trim();
  if (!id || !trimmedName) return null;
  const roots = folders ? toEngineRoots(folders) : undefined;
  const updateLocal = (): UserProject | null => {
    const current = loadProjects();
    const idx = current.findIndex((entry) => entry.id === id);
    if (idx < 0) return null;
    const existing = current[idx] as UserProject;
    const updated: UserProject = {
      ...existing,
      name: trimmedName,
      ...(roots ? { folders: roots.map((root) => root.path) } : {}),
    };
    const next = current.map((entry, i) => (i === idx ? updated : entry));
    saveProjects(next);
    return updated;
  };
  try {
    const params: Record<string, unknown> = {
      projectId: id,
      name: trimmedName,
    };
    if (roots) params.roots = roots;
    const res = await rpcRequest<EngineProjectResponse>("project/update", params);
    const project = fromEngineProject(res?.project);
    if (project) {
      const current = loadProjects();
      const idx = current.findIndex((entry) => entry.id === project.id);
      const next =
        idx >= 0
          ? current.map((entry, i) => (i === idx ? project : entry))
          : [...current, project];
      saveProjects(next);
      return project;
    }
    return updateLocal();
  } catch (err) {
    if (isUnsupportedMethodError(err)) {
      return updateLocal();
    }
    throw err;
  }
}

/**
 * Deletes a project on the engine (`project/delete`) and removes it locally,
 * falling back cleanly to `localStorage` when the method is unsupported (`-32601`).
 */
export async function deleteEngineProject(projectId: string): Promise<boolean> {
  const id = projectId.trim();
  if (!id) return false;
  const removeLocal = (): boolean => {
    const current = loadProjects();
    const next = current.filter((entry) => entry.id !== id);
    if (next.length === current.length) return false;
    saveProjects(next);
    return true;
  };
  try {
    await rpcRequest<Record<string, never>>("project/delete", { projectId: id });
    removeLocal();
    return true;
  } catch (err) {
    if (isUnsupportedMethodError(err)) {
      return removeLocal();
    }
    throw err;
  }
}
