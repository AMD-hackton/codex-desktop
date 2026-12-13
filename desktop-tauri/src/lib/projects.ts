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
const MAX_FOLDERS = 24;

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
