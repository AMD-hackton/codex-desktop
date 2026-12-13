//! Project resolution for the sidebar.
//!
//! The engine has no project entity: a thread only records the folder it runs
//! in (`Thread.cwd`). The desktop client still shows the two levels a user
//! expects — a project that owns many workspaces — by defining a project as the
//! nearest ancestor of a workspace that contains a `.git` entry. A workspace
//! that is not inside a repository is its own project, which is why a plain
//! folder still gets a section in the sidebar.

use serde::Serialize;
use std::path::{Path, PathBuf};

/// One workspace and the project it belongs to. `project` is `None` when the
/// folder is outside any repository (the sidebar then treats it as its own).
#[derive(Serialize)]
pub struct WorkspaceProject {
    pub path: String,
    pub project: Option<String>,
}

/// Nearest ancestor that holds a `.git` entry. `.git` is a directory in a
/// normal checkout and a file in a linked worktree or submodule, so the check
/// is `exists` rather than `is_dir`.
fn git_root(start: &Path) -> Option<PathBuf> {
    // `ancestors` walks up to the filesystem root and then stops.
    for dir in start.ancestors() {
        if dir.as_os_str().is_empty() {
            // A relative empty path would resolve `.git` against the process
            // working directory instead of the folder the user picked.
            continue;
        }
        if dir.join(".git").exists() {
            return Some(dir.to_path_buf());
        }
    }
    None
}

/// Resolves each workspace to its project. The walk is a handful of `exists`
/// calls per path, so the whole sidebar can be resolved in one round trip
/// instead of asking the frontend to call this once per folder.
#[tauri::command]
pub fn workspace_projects(paths: Vec<String>) -> Vec<WorkspaceProject> {
    paths
        .into_iter()
        .map(|path| {
            let trimmed = path.trim();
            let project = if trimmed.is_empty() {
                None
            } else {
                git_root(Path::new(trimmed)).map(|root| root.to_string_lossy().into_owned())
            };
            WorkspaceProject { path, project }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    /// Unique scratch folder per test; a pid alone would collide across the
    /// tests in this module because they run in parallel.
    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("codex-projects-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    #[test]
    fn finds_the_nearest_repository() {
        let root = scratch("nearest");
        fs::create_dir_all(root.join(".git")).unwrap();
        let workspace = root.join("apps").join("web");
        fs::create_dir_all(&workspace).unwrap();

        assert_eq!(git_root(&workspace), Some(root.clone()));
        assert_eq!(git_root(&root), Some(root.clone()));

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn folder_outside_a_repository_has_no_project() {
        let dir = scratch("plain");
        assert_eq!(git_root(&dir), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_git_file_counts_as_a_worktree() {
        let root = scratch("worktree");
        fs::write(root.join(".git"), "gitdir: elsewhere").unwrap();
        let workspace = root.join("nested");
        fs::create_dir_all(&workspace).unwrap();

        assert_eq!(git_root(&workspace), Some(root.clone()));

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn command_keeps_one_entry_per_path() {
        let root = scratch("command");
        fs::create_dir_all(root.join(".git")).unwrap();
        let workspace = root.join("crate");
        fs::create_dir_all(&workspace).unwrap();

        let rows = workspace_projects(vec![
            workspace.to_string_lossy().into_owned(),
            "  ".to_string(),
        ]);

        assert_eq!(rows.len(), 2);
        assert_eq!(
            rows[0].project.as_deref(),
            Some(root.to_string_lossy().as_ref())
        );
        assert_eq!(rows[1].project, None);

        fs::remove_dir_all(&root).unwrap();
    }
}
