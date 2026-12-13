import { invoke } from "@tauri-apps/api/core";

/**
 * Opens the OS folder picker (Rust `pick_folder`, tauri-plugin-dialog) and
 * resolves to the chosen folder, or null when the dialog is dismissed.
 */
export async function pickFolder(): Promise<string | null> {
  const picked = await invoke<string | null>("pick_folder");
  return typeof picked === "string" && picked.trim() ? picked : null;
}

/** One workspace resolved to the project (repository) that owns it. */
export interface WorkspaceProject {
  path: string;
  /** Repository root, or null when the folder is outside any repository. */
  project: string | null;
}

/**
 * Resolves workspace folders to their projects in one round trip. The engine
 * has no project entity, so the sidebar derives it from the nearest `.git`
 * ancestor (`workspace_projects` in Rust).
 */
export async function workspaceProjects(
  paths: readonly string[],
): Promise<WorkspaceProject[]> {
  if (paths.length === 0) return [];
  return invoke<WorkspaceProject[]>("workspace_projects", { paths });
}
