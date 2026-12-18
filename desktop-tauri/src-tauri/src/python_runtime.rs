//! Portable Python (`uv`) runtime manager for Codex Desktop.
//!
//! Ensures every desktop install has an isolated Python 3.12 interpreter and
//! `uv` toolchain under `<CODEX_HOME>/runtime/` without relying on system Python
//! or global package caches:
//!
//! - Stage 1 (boot-time, bounded 15s blocking step): locates bundled or PATH
//!   `uv`, links/syncs `<CODEX_HOME>/runtime/bin/uv`, extracts a bundled
//!   `python-runtime.tar.gz` archive (when present) into
//!   `<CODEX_HOME>/runtime/python/<release>`, creates `<CODEX_HOME>/runtime/venv`,
//!   and creates `python`/`python3` aliases inside the venv bin directory.
//! - Stage 2 (background async step, `op_lock`-deduplicated): if the venv or
//!   pre-installed document kit (`DOC_KIT_PACKAGES`) is incomplete, installs
//!   CPython 3.12 and packages in the background via `uv` without blocking boot,
//!   recording completion in `<CODEX_HOME>/runtime/runtime-state.json`.
//!
//! Pure-`std` path resolution, atomic extraction, PATH prepending, and state
//! stamp helpers sit above `#[cfg(not(python_runtime_standalone))]` so
//! `rustc --edition 2021 -D warnings --test --cfg python_runtime_standalone src/python_runtime.rs`
//! verifies them with zero external crate dependencies.

use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command as StdCommand, Stdio as StdStdio};
use std::sync::atomic::{AtomicU64, Ordering};

pub const UV_BIN_NAME: &str = if cfg!(windows) { "uv.exe" } else { "uv" };
pub const BUNDLED_UV_BIN_NAME: &str = if cfg!(windows) {
    "codex-uv.exe"
} else {
    "codex-uv"
};
pub const PYTHON_BIN_NAME: &str = if cfg!(windows) { "python.exe" } else { "python3" };
pub const PYTHON_ARCHIVE_FILENAME: &str = "python-runtime.tar.gz";
pub const BUNDLED_PYTHON_RELEASE: &str = "cpython-3.12.16+20261215";
pub const BUNDLED_PYTHON_VERSION: &str = "3.12.16";
pub const BUNDLED_UV_VERSION: &str = "0.14.0";
pub const DOC_KIT_VERSION: &str = "2026-12-18-v1";
pub const DOC_KIT_PACKAGES: &[&str] = &[
    "reportlab",
    "pypdf",
    "python-docx",
    "openpyxl",
    "python-pptx",
    "pillow",
];
const RUNTIME_STATE_FILENAME: &str = "runtime-state.json";

static TMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);
static EXTRACT_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Returns the bundled Python release identifier scoped to the current OS and
/// CPU architecture (e.g. `cpython-3.12.16+20261215-linux-x86_64`), ensuring
/// shared or migrated `CODEX_HOME` directories never reuse foreign binaries.
pub fn bundled_python_release_id() -> String {
    format!(
        "{BUNDLED_PYTHON_RELEASE}-{}-{}",
        std::env::consts::OS,
        std::env::consts::ARCH
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimePaths {
    pub runtime_root: PathBuf,
    pub python_install_dir: PathBuf,
    pub bundled_python_dir: PathBuf,
    pub venv_dir: PathBuf,
    pub venv_bin_dir: PathBuf,
    pub venv_python: PathBuf,
    pub runtime_bin_dir: PathBuf,
    pub runtime_uv_bin: PathBuf,
    pub uv_cache_dir: PathBuf,
    pub uv_tool_dir: PathBuf,
    pub state_file: PathBuf,
}

impl RuntimePaths {
    pub fn for_codex_home(codex_home: &Path) -> Self {
        let codex_home = strip_windows_verbatim_prefix(codex_home);
        let runtime_root = codex_home.join("runtime");
        let python_install_dir = runtime_root.join("python");
        let bundled_python_dir = python_install_dir.join(bundled_python_release_id());
        let venv_dir = runtime_root.join("venv");
        let venv_bin_dir = if cfg!(windows) {
            venv_dir.join("Scripts")
        } else {
            venv_dir.join("bin")
        };
        let venv_python = venv_bin_dir.join(PYTHON_BIN_NAME);
        let runtime_bin_dir = runtime_root.join("bin");
        let runtime_uv_bin = runtime_bin_dir.join(UV_BIN_NAME);
        let uv_cache_dir = runtime_root.join("uv-cache");
        let uv_tool_dir = runtime_root.join("uv-tools");
        let state_file = runtime_root.join(RUNTIME_STATE_FILENAME);
        Self {
            runtime_root,
            python_install_dir,
            bundled_python_dir,
            venv_dir,
            venv_bin_dir,
            venv_python,
            runtime_bin_dir,
            runtime_uv_bin,
            uv_cache_dir,
            uv_tool_dir,
            state_file,
        }
    }
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn strip_windows_verbatim_prefix_str(raw: &str) -> Option<String> {
    if raw
        .as_bytes()
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(br"\\?\unc\"))
    {
        let rest = &raw[8..];
        let mut parts = rest.split(['\\', '/']);
        let valid_unc = matches!(
            (parts.next(), parts.next()),
            (Some(server), Some(share)) if !server.is_empty() && !share.is_empty()
        );
        return valid_unc.then(|| format!(r"\\{rest}"));
    }
    if let Some(after) = raw.strip_prefix(r"\\?\") {
        let bytes = after.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/')
        {
            return Some(after.to_string());
        }
    }
    None
}

/// Strips Windows verbatim (`\\?\` and `\\?\UNC\`) path prefixes on Windows
/// so external tools such as `bsdtar` (`tar.exe`) and `uv` receive standard
/// Win32/UNC paths. On non-Windows platforms, returns `path` unchanged.
pub fn strip_windows_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(raw) = path.to_str() {
            if let Some(stripped) = strip_windows_verbatim_prefix_str(raw) {
                return PathBuf::from(stripped);
            }
        }
        path.to_path_buf()
    }
    #[cfg(not(windows))]
    {
        path.to_path_buf()
    }
}

fn first_nonempty_env(names: &[&str]) -> Option<String> {
    for name in names {
        if let Ok(value) = std::env::var(name) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Resolves an explicit `CODEX_DESKTOP_PYTHON_BIN` / `CODEX_PYTHON_BIN`
/// override when it points to an existing regular file.
pub fn resolve_python_override_with(
    desktop_python_bin: Option<&str>,
    python_bin: Option<&str>,
) -> Option<PathBuf> {
    for raw in [desktop_python_bin, python_bin].into_iter().flatten() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let candidate = PathBuf::from(trimmed);
        if candidate.is_file() {
            let resolved = if candidate.is_relative() {
                std::env::current_dir()
                    .map(|cwd| cwd.join(&candidate))
                    .unwrap_or(candidate)
            } else {
                candidate
            };
            return Some(strip_windows_verbatim_prefix(&resolved));
        }
    }
    None
}

#[cfg_attr(python_runtime_standalone, allow(dead_code))]
pub fn resolve_python_override() -> Option<PathBuf> {
    let desktop_py = std::env::var("CODEX_DESKTOP_PYTHON_BIN").ok();
    let py = std::env::var("CODEX_PYTHON_BIN").ok();
    resolve_python_override_with(desktop_py.as_deref(), py.as_deref())
}

/// Resolves the `uv` executable path and whether it came from the desktop app
/// bundle (`true`) or an external override / `PATH` (`false`).
pub fn resolve_uv_bin_with(
    env_uv: Option<&str>,
    current_exe: Option<&Path>,
    path_var: Option<&OsStr>,
) -> Option<(PathBuf, bool)> {
    if let Some(explicit) = env_uv.map(str::trim).filter(|value| !value.is_empty()) {
        let candidate = PathBuf::from(explicit);
        if candidate.is_file() {
            return Some((strip_windows_verbatim_prefix(&candidate), false));
        }
    }

    if let Some(exe_dir) = current_exe.and_then(Path::parent) {
        for candidate_dir in [exe_dir.to_path_buf(), exe_dir.join("..").join("MacOS")] {
            for bin_name in [BUNDLED_UV_BIN_NAME, UV_BIN_NAME] {
                let bundled = candidate_dir.join(bin_name);
                if bundled.is_file() {
                    return Some((strip_windows_verbatim_prefix(&bundled), true));
                }
            }
        }
    }

    if let Some(path_str) = path_var {
        for dir in std::env::split_paths(path_str) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let candidate = dir.join(UV_BIN_NAME);
            if candidate.is_file() {
                return Some((strip_windows_verbatim_prefix(&candidate), false));
            }
        }
    }

    None
}

pub fn resolve_uv_bin() -> Option<(PathBuf, bool)> {
    let env_uv = first_nonempty_env(&["CODEX_DESKTOP_UV_BIN", "CODEX_UV_BIN"]);
    let current_exe = std::env::current_exe().ok();
    let path_var = std::env::var_os("PATH");
    resolve_uv_bin_with(
        env_uv.as_deref(),
        current_exe.as_deref(),
        path_var.as_deref(),
    )
    .map(|(path, bundled)| (strip_windows_verbatim_prefix(&path), bundled))
}

fn check_archive_dir(dir: &Path) -> Option<PathBuf> {
    let direct = dir.join(PYTHON_ARCHIVE_FILENAME);
    if direct.is_file() {
        return Some(strip_windows_verbatim_prefix(&direct));
    }
    let nested = dir.join("resources").join(PYTHON_ARCHIVE_FILENAME);
    if nested.is_file() {
        return Some(strip_windows_verbatim_prefix(&nested));
    }
    None
}

/// Resolves the bundled `python-runtime.tar.gz` archive across explicit env
/// overrides, Tauri `resource_dir`, executable-relative locations (Windows,
/// macOS `.app/Contents/Resources`, Linux `.deb`/`.rpm`), and Linux AppImage `APPDIR`.
pub fn resolve_bundled_python_archive_with_appdir(
    env_archive: Option<&str>,
    resource_dir: Option<&Path>,
    current_exe: Option<&Path>,
    appdir: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(explicit) = env_archive
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let candidate = PathBuf::from(explicit);
        if candidate.is_file() {
            return Some(strip_windows_verbatim_prefix(&candidate));
        }
    }

    if let Some(res_dir) = resource_dir {
        let base_res_dir = strip_windows_verbatim_prefix(res_dir);
        for candidate_dir in [base_res_dir.as_path(), res_dir] {
            if let Some(found) = check_archive_dir(candidate_dir) {
                return Some(found);
            }
        }
    }

    if let Some(exe_dir) = current_exe.and_then(Path::parent) {
        if let Some(found) = check_archive_dir(exe_dir) {
            return Some(found);
        }
        let macos_res_dir = exe_dir.join("..").join("Resources");
        if let Some(found) = check_archive_dir(&macos_res_dir) {
            return Some(found);
        }
        // Linux `.deb` / `.rpm`: `/usr/bin/codex-desktop` -> `/usr/lib/{Codex Desktop,codex-desktop}`
        // or `/usr/share/codex-desktop`.
        let linux_prefix = exe_dir
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| exe_dir.join(".."));
        for rel_dir in [
            linux_prefix.join("lib").join("Codex Desktop"),
            linux_prefix.join("lib").join("codex-desktop"),
            linux_prefix.join("share").join("codex-desktop"),
        ] {
            if let Some(found) = check_archive_dir(&rel_dir) {
                return Some(found);
            }
        }
    }

    if let Some(dir) = appdir.filter(|d| !d.as_os_str().is_empty()) {
        for rel_dir in [
            dir.join("usr").join("lib").join("Codex Desktop"),
            dir.join("usr").join("lib").join("codex-desktop"),
            dir.join("usr").join("share").join("codex-desktop"),
        ] {
            if let Some(found) = check_archive_dir(&rel_dir) {
                return Some(found);
            }
        }
    }

    None
}

pub fn resolve_bundled_python_archive_with(
    env_archive: Option<&str>,
    resource_dir: Option<&Path>,
    current_exe: Option<&Path>,
) -> Option<PathBuf> {
    resolve_bundled_python_archive_with_appdir(env_archive, resource_dir, current_exe, None)
}

pub fn resolve_bundled_python_archive(resource_dir: Option<&Path>) -> Option<PathBuf> {
    let env_archive = first_nonempty_env(&["CODEX_DESKTOP_PYTHON_ARCHIVE", "CODEX_PYTHON_ARCHIVE"]);
    let current_exe = std::env::current_exe().ok();
    let appdir = std::env::var_os("APPDIR").filter(|val| !val.to_string_lossy().trim().is_empty());
    resolve_bundled_python_archive_with_appdir(
        env_archive.as_deref(),
        resource_dir,
        current_exe.as_deref(),
        appdir.as_deref().map(Path::new),
    )
}

fn join_components(base: &Path, components: &[&str]) -> PathBuf {
    let mut out = base.to_path_buf();
    for part in components {
        out.push(part);
    }
    out
}

fn match_python_candidates_in(dir: &Path) -> Option<PathBuf> {
    const DIRECT_CANDIDATES: &[&[&str]] = if cfg!(windows) {
        &[
            &["python", "python.exe"],
            &["python.exe"],
            &["install", "python.exe"],
            &["Scripts", "python.exe"],
        ]
    } else {
        &[
            &["python", "bin", "python3"],
            &["bin", "python3"],
            &["install", "bin", "python3"],
            &["python", "bin", "python"],
            &["bin", "python"],
        ]
    };

    for candidate in DIRECT_CANDIDATES {
        let full = join_components(dir, candidate);
        if full.is_file() {
            return Some(full);
        }
    }
    None
}

/// Locates a Python interpreter directly inside `dir` or 1 subdirectory level
/// deep (sorted deterministically for reproducible resolution).
pub fn find_python_in_dir(dir: &Path) -> Option<PathBuf> {
    if !dir.is_dir() {
        return None;
    }

    if let Some(found) = match_python_candidates_in(dir) {
        return Some(found);
    }

    let entries = fs::read_dir(dir).ok()?;
    let mut subdirs: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok().map(|item| item.path()))
        .filter(|path| path.is_dir())
        .collect();
    subdirs.sort_by(|a, b| a.file_name().cmp(&b.file_name()).then_with(|| a.cmp(b)));

    for subdir in subdirs {
        if let Some(found) = match_python_candidates_in(&subdir) {
            return Some(found);
        }
    }

    None
}

#[cfg(windows)]
fn normalize_path_key(path: &Path) -> String {
    path.to_string_lossy().to_ascii_lowercase()
}

#[cfg(not(windows))]
fn normalize_path_key(path: &Path) -> OsString {
    path.as_os_str().to_os_string()
}

/// Prepends `prepend_dirs` before `existing_path` entries while deduplicating
/// repeated directories so the portable venv and runtime `bin` stay first.
pub fn build_prepended_path(
    prepend_dirs: &[PathBuf],
    existing_path: Option<&OsStr>,
) -> Option<OsString> {
    let mut seen = HashSet::new();
    let mut ordered = Vec::new();

    for dir in prepend_dirs {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let key = normalize_path_key(dir);
        if seen.insert(key) {
            ordered.push(dir.clone());
        }
    }

    if let Some(raw_existing) = existing_path {
        for dir in std::env::split_paths(raw_existing) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let key = normalize_path_key(&dir);
            if seen.insert(key) {
                ordered.push(dir);
            }
        }
    }

    if ordered.is_empty() {
        return None;
    }

    std::env::join_paths(&ordered).ok()
}

#[cfg_attr(not(windows), allow(dead_code))]
fn resolve_tar_bin_with(system_root: Option<&str>, windir: Option<&str>) -> PathBuf {
    for base in [system_root, windir].into_iter().flatten() {
        let trimmed = base.trim();
        if trimmed.is_empty() {
            continue;
        }
        let candidate = PathBuf::from(trimmed).join("System32").join("tar.exe");
        if candidate.is_file() {
            return strip_windows_verbatim_prefix(&candidate);
        }
    }
    PathBuf::from(r"C:\Windows\System32\tar.exe")
}

#[cfg_attr(windows, allow(dead_code))]
fn find_in_path_list(bin_name: &str, path_var: Option<&OsStr>) -> Option<PathBuf> {
    let raw = path_var?;
    for dir in std::env::split_paths(raw) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(bin_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub fn resolve_tar_bin() -> PathBuf {
    #[cfg(windows)]
    {
        let system_root = std::env::var("SystemRoot").ok();
        let windir = std::env::var("WINDIR").ok();
        resolve_tar_bin_with(system_root.as_deref(), windir.as_deref())
    }
    #[cfg(target_os = "macos")]
    {
        let mac_tar = Path::new("/usr/bin/tar");
        if mac_tar.is_file() {
            return mac_tar.to_path_buf();
        }
        if let Some(found) = find_in_path_list("tar", std::env::var_os("PATH").as_deref()) {
            return found;
        }
        let bin_tar = Path::new("/bin/tar");
        if bin_tar.is_file() {
            return bin_tar.to_path_buf();
        }
        PathBuf::from("tar")
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        if let Some(found) = find_in_path_list("tar", std::env::var_os("PATH").as_deref()) {
            return found;
        }
        for fallback in ["/usr/bin/tar", "/bin/tar"] {
            let candidate = Path::new(fallback);
            if candidate.is_file() {
                return candidate.to_path_buf();
            }
        }
        PathBuf::from("tar")
    }
}

fn trim_trailing_slashes(path: &Path) -> String {
    let mut s = path.to_string_lossy().replace('\\', "/");
    while s.len() > 1 && s.ends_with('/') {
        s.pop();
    }
    s
}

/// Removes empty entries and entries inside a Linux AppImage `$APPDIR` from
/// `LD_LIBRARY_PATH` so system tools and the standalone Python runtime do not
/// dynamically link against AppImage-private shared libraries.
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub fn strip_appdir_from_ld_library_path(ld_path: &OsStr, appdir: &Path) -> Option<OsString> {
    let appdir_trimmed = trim_trailing_slashes(appdir);
    let has_appdir = !appdir.as_os_str().is_empty() && !appdir_trimmed.is_empty();
    let mut kept = Vec::new();
    for entry in std::env::split_paths(ld_path) {
        if entry.as_os_str().is_empty() {
            continue;
        }
        if has_appdir {
            if entry.starts_with(appdir) {
                continue;
            }
            let entry_trimmed = trim_trailing_slashes(&entry);
            if entry_trimmed == appdir_trimmed
                || entry_trimmed
                    .strip_prefix(&appdir_trimmed)
                    .is_some_and(|rest| rest.starts_with('/'))
            {
                continue;
            }
        }
        kept.push(entry);
    }
    if kept.is_empty() {
        None
    } else {
        std::env::join_paths(&kept).ok()
    }
}

/// Returns `true` when `path` resides inside a temporary or mounted bundle
/// location (Linux AppImage FUSE `$APPDIR` / `.mount_*` or macOS
/// App Translocation / mounted `/Volumes/...` disk image) that vanishes on exit.
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
pub fn is_ephemeral_bundle_path_with(path: &Path, appdir: Option<&Path>) -> bool {
    if let Some(dir) = appdir.filter(|d| !d.as_os_str().is_empty()) {
        if path.starts_with(dir) {
            return true;
        }
        let dir_norm = trim_trailing_slashes(dir);
        let path_norm = trim_trailing_slashes(path);
        if !dir_norm.is_empty()
            && (path_norm == dir_norm
                || path_norm
                    .strip_prefix(&dir_norm)
                    .is_some_and(|rest| rest.starts_with('/')))
        {
            return true;
        }
    }
    let lower = path.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    lower.contains("/.mount_")
        || lower.contains("/appimage_extracted")
        || lower.contains("/apptranslocation/")
        || lower.starts_with("/volumes/")
}

#[cfg_attr(python_runtime_standalone, allow(dead_code))]
fn sanitize_child_python_env_std(cmd: &mut StdCommand) {
    cmd.env_remove("PYTHONHOME")
        .env_remove("PYTHONPATH")
        .env_remove("VIRTUAL_ENV");
    #[cfg(target_os = "linux")]
    if let Some(appdir) = std::env::var_os("APPDIR").filter(|val| !val.is_empty()) {
        if let Some(ld_path) = std::env::var_os("LD_LIBRARY_PATH") {
            match strip_appdir_from_ld_library_path(&ld_path, Path::new(&appdir)) {
                Some(filtered) => {
                    cmd.env("LD_LIBRARY_PATH", filtered);
                }
                None => {
                    cmd.env_remove("LD_LIBRARY_PATH");
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn macos_xattr_delete(attr: &str, path: &Path, recursive: bool) {
    let mut cmd = StdCommand::new("/usr/bin/xattr");
    if recursive {
        cmd.arg("-dr");
    } else {
        cmd.arg("-d");
    }
    let _ = cmd
        .arg(attr)
        .arg(path)
        .stdin(StdStdio::null())
        .stdout(StdStdio::null())
        .stderr(StdStdio::null())
        .status();
}

#[cfg(target_os = "macos")]
fn macos_adhoc_codesign(path: &Path) {
    let _ = StdCommand::new("/usr/bin/codesign")
        .args(["--force", "--sign", "-"])
        .arg(path)
        .stdin(StdStdio::null())
        .stdout(StdStdio::null())
        .stderr(StdStdio::null())
        .status();
}

#[cfg(target_os = "macos")]
fn macos_probe_exec_ok(bin: &Path) -> bool {
    let mut cmd = StdCommand::new(bin);
    cmd.arg("--version")
        .stdin(StdStdio::null())
        .stdout(StdStdio::null())
        .stderr(StdStdio::null());
    sanitize_child_python_env_std(&mut cmd);
    cmd.status().is_ok_and(|s| s.success())
}

#[cfg(target_os = "macos")]
fn sanitize_macos_single_binary(bin: &Path) {
    macos_xattr_delete("com.apple.quarantine", bin, false);
    if !macos_probe_exec_ok(bin) {
        macos_xattr_delete("com.apple.provenance", bin, false);
        macos_adhoc_codesign(bin);
    }
}

#[cfg(target_os = "macos")]
fn collect_macos_sign_targets(dir: &Path, depth: usize, libs: &mut Vec<PathBuf>, bins: &mut Vec<PathBuf>) {
    if depth > 8 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let in_bin_dir = dir.file_name().is_some_and(|name| name == "bin");
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            collect_macos_sign_targets(&path, depth + 1, libs, bins);
            continue;
        }
        if !meta.is_file() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.ends_with(".dylib") || name_str.ends_with(".so") {
            libs.push(path);
        } else if in_bin_dir {
            bins.push(path);
        }
    }
}

#[cfg(target_os = "macos")]
fn sanitize_macos_extracted_runtime(root: &Path, found_python: &Path) {
    macos_xattr_delete("com.apple.quarantine", root, true);
    if macos_probe_exec_ok(found_python) {
        return;
    }
    macos_xattr_delete("com.apple.provenance", root, true);
    let mut libs = Vec::new();
    let mut bins = Vec::new();
    collect_macos_sign_targets(root, 0, &mut libs, &mut bins);
    if let Ok(canon) = fs::canonicalize(found_python) {
        if canon.is_file() && !bins.contains(&canon) && !libs.contains(&canon) {
            bins.push(canon);
        }
    }
    if found_python.is_file() && !bins.contains(&found_python.to_path_buf()) {
        let is_sym = fs::symlink_metadata(found_python)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false);
        if !is_sym {
            bins.push(found_python.to_path_buf());
        }
    }
    for path in libs.into_iter().chain(bins.into_iter()) {
        macos_adhoc_codesign(&path);
    }
}

fn create_unique_temp_file_io(
    parent: &Path,
    prefix: &str,
) -> Result<(PathBuf, fs::File), (String, Option<std::io::ErrorKind>)> {
    let pid = std::process::id();
    for _ in 0..128 {
        let seq = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp = parent.join(format!(".{prefix}.{pid}.{seq}.tmp"));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        match options.open(&tmp) {
            Ok(file) => return Ok((tmp, file)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => {
                return Err((
                    format!("cannot create {}: {err}", tmp.display()),
                    Some(err.kind()),
                ));
            }
        }
    }
    Err((
        format!("failed to allocate temporary file in {}", parent.display()),
        None,
    ))
}

fn create_unique_temp_file(parent: &Path, prefix: &str) -> Result<(PathBuf, fs::File), String> {
    create_unique_temp_file_io(parent, prefix).map_err(|(msg, _)| msg)
}

#[cfg(windows)]
#[allow(clippy::permissions_set_readonly_false)]
fn clear_readonly_windows(path: &Path) {
    if let Ok(meta) = fs::symlink_metadata(path) {
        let mut perms = meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = fs::set_permissions(path, perms);
        }
    }
}

fn rename_with_windows_backoff(from: &Path, to: &Path, delays_ms: &[u64]) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        clear_readonly_windows(to);
        let mut idx = 0;
        loop {
            match fs::rename(from, to) {
                Ok(()) => return Ok(()),
                Err(err)
                    if err.kind() == std::io::ErrorKind::PermissionDenied
                        && idx < delays_ms.len() =>
                {
                    std::thread::sleep(std::time::Duration::from_millis(delays_ms[idx]));
                    idx += 1;
                }
                Err(err) => return Err(err),
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = delays_ms;
        fs::rename(from, to)
    }
}

fn mtimes_compatible(src_meta: &fs::Metadata, dst_meta: &fs::Metadata) -> bool {
    matches!(
        (src_meta.modified().ok(), dst_meta.modified().ok()),
        (Some(src_mtime), Some(dst_mtime)) if src_mtime == dst_mtime
    )
}

fn copy_file_atomically_io(
    src: &Path,
    target: &Path,
    executable: bool,
) -> Result<(), (String, Option<std::io::ErrorKind>)> {
    let parent = target
        .parent()
        .ok_or_else(|| (format!("invalid target path {}", target.display()), None))?;
    let mut reader = fs::File::open(src)
        .map_err(|err| (format!("cannot open {}: {err}", src.display()), None))?;
    let src_mtime = reader.metadata().ok().and_then(|m| m.modified().ok());
    let (tmp, mut writer) = create_unique_temp_file_io(parent, "uv-bin")?;

    let copy_res = (|| -> std::io::Result<()> {
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = reader.read(&mut buf)?;
            if n == 0 {
                break;
            }
            writer.write_all(&buf[..n])?;
        }
        writer.sync_all()?;
        if let Some(mtime) = src_mtime {
            let _ = writer.set_modified(mtime);
        }
        Ok(())
    })();

    drop(writer);
    if let Err(err) = copy_res {
        let kind = err.kind();
        let _ = fs::remove_file(&tmp);
        return Err((
            format!("cannot copy {} to {}: {err}", src.display(), target.display()),
            Some(kind),
        ));
    }

    #[cfg(unix)]
    if executable {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o755)) {
            let kind = err.kind();
            let _ = fs::remove_file(&tmp);
            return Err((format!("cannot chmod {}: {err}", tmp.display()), Some(kind)));
        }
    }
    #[cfg(not(unix))]
    let _ = executable;

    if let Err(err) = rename_with_windows_backoff(&tmp, target, &[15, 30, 60]) {
        let kind = err.kind();
        let _ = fs::remove_file(&tmp);
        return Err((
            format!("cannot install {}: {err}", target.display()),
            Some(kind),
        ));
    }

    Ok(())
}

fn ensure_runtime_bin_uv_copy(uv_source: &Path, target: &Path) -> Result<(), String> {
    let target_is_symlink = fs::symlink_metadata(target)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false);
    if !target_is_symlink {
        if let (Ok(src_meta), Ok(dst_meta)) = (fs::metadata(uv_source), fs::metadata(target)) {
            if src_meta.is_file()
                && dst_meta.is_file()
                && src_meta.len() == dst_meta.len()
                && mtimes_compatible(&src_meta, &dst_meta)
            {
                return Ok(());
            }
        }
    }
    match copy_file_atomically_io(uv_source, target, true) {
        Ok(()) => {
            #[cfg(target_os = "macos")]
            sanitize_macos_single_binary(target);
            Ok(())
        }
        Err((msg, Some(std::io::ErrorKind::PermissionDenied))) => {
            if !target_is_symlink {
                if let (Ok(src_meta), Ok(dst_meta)) =
                    (fs::metadata(uv_source), fs::metadata(target))
                {
                    if src_meta.is_file() && dst_meta.is_file() && src_meta.len() == dst_meta.len()
                    {
                        return Ok(());
                    }
                }
            }
            Err(msg)
        }
        Err((msg, _)) => Err(msg),
    }
}

/// Ensures `target` (typically `<CODEX_HOME>/runtime/bin/uv`) points to or
/// mirrors `uv_source`, copying when `uv_source` resides in an ephemeral bundle
/// mount (AppImage `$APPDIR` / `/.mount_*` or macOS `/Volumes/` / `AppTranslocation`).
pub fn ensure_runtime_bin_uv_with(
    uv_source: &Path,
    target: &Path,
    appdir: Option<&Path>,
) -> Result<(), String> {
    if target == uv_source {
        return Ok(());
    }
    let parent = target
        .parent()
        .ok_or_else(|| format!("invalid uv target path {}", target.display()))?;
    fs::create_dir_all(parent)
        .map_err(|err| format!("cannot create {}: {err}", parent.display()))?;

    #[cfg(unix)]
    {
        let link_source = if uv_source.is_relative() {
            fs::canonicalize(uv_source)
                .or_else(|_| std::env::current_dir().map(|cwd| cwd.join(uv_source)))
                .unwrap_or_else(|_| uv_source.to_path_buf())
        } else {
            uv_source.to_path_buf()
        };
        if target == link_source {
            return Ok(());
        }
        if is_ephemeral_bundle_path_with(&link_source, appdir)
            || is_ephemeral_bundle_path_with(uv_source, appdir)
        {
            return ensure_runtime_bin_uv_copy(&link_source, target);
        }
        if fs::read_link(target).ok().as_deref() == Some(link_source.as_path()) && target.is_file()
        {
            return Ok(());
        }
        if let Ok(meta) = fs::symlink_metadata(target) {
            if meta.is_dir() {
                fs::remove_dir_all(target)
                    .map_err(|err| format!("cannot remove {}: {err}", target.display()))?;
            } else {
                fs::remove_file(target)
                    .map_err(|err| format!("cannot remove {}: {err}", target.display()))?;
            }
        }
        if std::os::unix::fs::symlink(&link_source, target).is_ok() {
            return Ok(());
        }
        ensure_runtime_bin_uv_copy(&link_source, target)
    }

    #[cfg(not(unix))]
    {
        let _ = appdir;
        ensure_runtime_bin_uv_copy(uv_source, target)
    }
}

/// Ensures `target` (typically `<CODEX_HOME>/runtime/bin/uv`) points to or
/// mirrors `uv_source`.
pub fn ensure_runtime_bin_uv(uv_source: &Path, target: &Path) -> Result<(), String> {
    let appdir = std::env::var_os("APPDIR").filter(|val| !val.to_string_lossy().trim().is_empty());
    ensure_runtime_bin_uv_with(uv_source, target, appdir.as_deref().map(Path::new))
}

/// Ensures both `python` and `python3` exist in the managed venv bin dir so
/// scripts calling either name resolve consistently across Windows and Unix.
pub fn ensure_venv_python_aliases(venv_bin_dir: &Path) {
    if !venv_bin_dir.is_dir() {
        return;
    }

    #[cfg(windows)]
    {
        let py = venv_bin_dir.join("python.exe");
        let py3 = venv_bin_dir.join("python3.exe");
        if py.is_file() && fs::symlink_metadata(&py3).is_err() {
            if fs::hard_link(&py, &py3).is_err() {
                let _ = fs::copy(&py, &py3);
            }
        }
    }

    #[cfg(unix)]
    {
        let py = venv_bin_dir.join("python");
        let py3 = venv_bin_dir.join("python3");
        let py_exists = fs::symlink_metadata(&py).is_ok();
        let py3_exists = fs::symlink_metadata(&py3).is_ok();

        if py3.is_file() && !py_exists {
            let _ = std::os::unix::fs::symlink("python3", &py);
        } else if py.is_file() && !py3_exists {
            let _ = std::os::unix::fs::symlink("python", &py3);
        }
    }
}

/// Extracts a bundled `.tar.gz` Python distribution atomically into
/// `target_dir` and returns the located Python interpreter path.
pub fn extract_bundled_python_archive(archive: &Path, target_dir: &Path) -> Result<PathBuf, String> {
    if let Some(py) = find_python_in_dir(target_dir) {
        return Ok(py);
    }

    let parent = target_dir
        .parent()
        .ok_or_else(|| format!("invalid extraction target {}", target_dir.display()))?;
    fs::create_dir_all(parent)
        .map_err(|err| format!("cannot create {}: {err}", parent.display()))?;

    let pid = std::process::id();
    let mut allocated_dir: Option<PathBuf> = None;
    for _ in 0..128 {
        let seq = EXTRACT_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(".extract-{pid}-{seq}"));
        match fs::create_dir(&candidate) {
            Ok(()) => {
                allocated_dir = Some(candidate);
                break;
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => {
                return Err(format!(
                    "cannot create temporary extraction dir {}: {err}",
                    candidate.display()
                ));
            }
        }
    }
    let temp_dir = allocated_dir.ok_or_else(|| {
        format!(
            "failed to allocate temporary extraction dir in {}",
            parent.display()
        )
    })?;

    let archive_arg = strip_windows_verbatim_prefix(archive);
    let temp_dir_arg = strip_windows_verbatim_prefix(&temp_dir);
    let mut command = StdCommand::new(resolve_tar_bin());
    command
        .arg("-xzf")
        .arg(&archive_arg)
        .arg("-C")
        .arg(&temp_dir_arg)
        .stdin(StdStdio::null())
        .stdout(StdStdio::null())
        .stderr(StdStdio::piped());
    sanitize_child_python_env_std(&mut command);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }

    let output = match command.output() {
        Ok(output) => output,
        Err(err) => {
            let _ = fs::remove_dir_all(&temp_dir);
            return Err(format!(
                "failed to run tar extracting {}: {err}",
                archive.display()
            ));
        }
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let _ = fs::remove_dir_all(&temp_dir);
        return Err(if stderr.is_empty() {
            format!(
                "tar failed extracting {} with status {}",
                archive.display(),
                output.status
            )
        } else {
            format!("tar failed extracting {}: {stderr}", archive.display())
        });
    }

    let Some(found_py) = find_python_in_dir(&temp_dir) else {
        let _ = fs::remove_dir_all(&temp_dir);
        return Err(format!(
            "extracted archive {} did not contain a Python interpreter",
            archive.display()
        ));
    };

    #[cfg(target_os = "macos")]
    sanitize_macos_extracted_runtime(&temp_dir, &found_py);
    #[cfg(not(target_os = "macos"))]
    let _ = found_py;

    if let Err(err) = rename_with_windows_backoff(&temp_dir, target_dir, &[20, 50, 100]) {
        if let Some(py) = find_python_in_dir(target_dir) {
            let _ = fs::remove_dir_all(&temp_dir);
            return Ok(py);
        }
        // Clean up a stale or corrupt leftover target directory (without a valid
        // Python interpreter) from an earlier interrupted attempt.
        let removed_stale = match fs::symlink_metadata(target_dir) {
            Ok(meta) if meta.is_dir() => fs::remove_dir_all(target_dir).is_ok(),
            Ok(_) => fs::remove_file(target_dir).is_ok(),
            Err(_) => false,
        };
        if removed_stale
            && rename_with_windows_backoff(&temp_dir, target_dir, &[20, 50, 100]).is_ok()
        {
            return find_python_in_dir(target_dir).ok_or_else(|| {
                format!(
                    "Python interpreter missing in {} after extraction",
                    target_dir.display()
                )
            });
        }
        let _ = fs::remove_dir_all(&temp_dir);
        return Err(format!(
            "cannot finalize extracted Python runtime at {}: {err}",
            target_dir.display()
        ));
    }

    find_python_in_dir(target_dir).ok_or_else(|| {
        format!(
            "Python interpreter missing in {} after extraction",
            target_dir.display()
        )
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeStamp {
    pub doc_kit_version: String,
    pub python_release: String,
    pub doc_packages_ready: bool,
}

fn skip_json_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

fn parse_hex4(bytes: &[u8], start: usize) -> Option<u16> {
    let slice = bytes.get(start..start + 4)?;
    let s = std::str::from_utf8(slice).ok()?;
    u16::from_str_radix(s, 16).ok()
}

fn decode_json_string_at(bytes: &[u8], start_quote_idx: usize) -> Option<(String, usize)> {
    if bytes.get(start_quote_idx) != Some(&b'"') {
        return None;
    }
    let mut out = String::new();
    let mut i = start_quote_idx + 1;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' {
            return Some((out, i + 1));
        }
        if b < 0x20 {
            return None;
        }
        if b == b'\\' {
            i += 1;
            let esc = *bytes.get(i)?;
            match esc {
                b'"' => out.push('"'),
                b'\\' => out.push('\\'),
                b'/' => out.push('/'),
                b'b' => out.push('\x08'),
                b'f' => out.push('\x0c'),
                b'n' => out.push('\n'),
                b'r' => out.push('\r'),
                b't' => out.push('\t'),
                b'u' => {
                    let code = parse_hex4(bytes, i + 1)?;
                    i += 5;
                    if (0xD800..=0xDBFF).contains(&code) {
                        if bytes.get(i) == Some(&b'\\') && bytes.get(i + 1) == Some(&b'u') {
                            let low = parse_hex4(bytes, i + 2)?;
                            if (0xDC00..=0xDFFF).contains(&low) {
                                let cp = 0x10000
                                    + (((u32::from(code) - 0xD800) << 10)
                                        | (u32::from(low) - 0xDC00));
                                out.push(char::from_u32(cp)?);
                                i += 6;
                                continue;
                            }
                        }
                        return None;
                    }
                    if (0xDC00..=0xDFFF).contains(&code) {
                        return None;
                    }
                    out.push(char::from_u32(u32::from(code))?);
                    continue;
                }
                _ => return None,
            }
            i += 1;
            continue;
        }
        let rest = std::str::from_utf8(&bytes[i..]).ok()?;
        let ch = rest.chars().next()?;
        out.push(ch);
        i += ch.len_utf8();
    }
    None
}

fn skip_json_value(bytes: &[u8], start: usize) -> Option<usize> {
    let i = skip_json_ws(bytes, start);
    let first = *bytes.get(i)?;
    match first {
        b'"' => decode_json_string_at(bytes, i).map(|(_, next)| next),
        b'{' | b'[' => {
            let mut depth = 0usize;
            let mut cur = i;
            while cur < bytes.len() {
                match bytes[cur] {
                    b'"' => {
                        let (_, next) = decode_json_string_at(bytes, cur)?;
                        cur = next;
                    }
                    b'{' | b'[' => {
                        depth += 1;
                        cur += 1;
                    }
                    b'}' | b']' => {
                        depth = depth.checked_sub(1)?;
                        cur += 1;
                        if depth == 0 {
                            return Some(cur);
                        }
                    }
                    _ => cur += 1,
                }
            }
            None
        }
        _ => {
            let mut cur = i;
            while cur < bytes.len() {
                let b = bytes[cur];
                if b.is_ascii_whitespace() || matches!(b, b',' | b'}' | b']') {
                    break;
                }
                cur += 1;
            }
            (cur > i).then_some(cur)
        }
    }
}

fn parse_json_bool(raw: &str, start: usize) -> Option<(bool, usize)> {
    let tail = raw.get(start..)?;
    if let Some(rest) = tail.strip_prefix("true") {
        let boundary = rest
            .chars()
            .next()
            .is_none_or(|c| c.is_ascii_whitespace() || c == ',' || c == '}');
        if boundary {
            return Some((true, start + 4));
        }
    } else if let Some(rest) = tail.strip_prefix("false") {
        let boundary = rest
            .chars()
            .next()
            .is_none_or(|c| c.is_ascii_whitespace() || c == ',' || c == '}');
        if boundary {
            return Some((false, start + 5));
        }
    }
    None
}

fn parse_runtime_stamp_json(raw: &str) -> Option<RuntimeStamp> {
    let bytes = raw.as_bytes();
    let mut cur = skip_json_ws(bytes, 0);
    if bytes.get(cur) != Some(&b'{') {
        return None;
    }
    cur = skip_json_ws(bytes, cur + 1);

    let mut doc_kit_version: Option<String> = None;
    let mut python_release: Option<String> = None;
    let mut doc_packages_ready: Option<bool> = None;

    loop {
        if bytes.get(cur) == Some(&b'}') {
            cur = skip_json_ws(bytes, cur + 1);
            if cur != bytes.len() {
                return None;
            }
            break;
        }
        let (key, after_key) = decode_json_string_at(bytes, cur)?;
        cur = skip_json_ws(bytes, after_key);
        if bytes.get(cur) != Some(&b':') {
            return None;
        }
        let val_start = skip_json_ws(bytes, cur + 1);

        let val_end = match key.as_str() {
            "docKitVersion" | "doc_kit_version" => {
                let (val, end) = decode_json_string_at(bytes, val_start)?;
                doc_kit_version = Some(val);
                end
            }
            "pythonRelease" | "python_release" => {
                let (val, end) = decode_json_string_at(bytes, val_start)?;
                python_release = Some(val);
                end
            }
            "docPackagesReady" | "doc_packages_ready" => {
                let (val, end) = parse_json_bool(raw, val_start)?;
                doc_packages_ready = Some(val);
                end
            }
            _ => skip_json_value(bytes, val_start)?,
        };

        cur = skip_json_ws(bytes, val_end);
        match bytes.get(cur) {
            Some(&b',') => {
                cur = skip_json_ws(bytes, cur + 1);
                if bytes.get(cur) == Some(&b'}') {
                    return None;
                }
            }
            Some(&b'}') => {}
            _ => return None,
        }
    }

    Some(RuntimeStamp {
        doc_kit_version: doc_kit_version?,
        python_release: python_release?,
        doc_packages_ready: doc_packages_ready?,
    })
}

fn format_json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 || c == '\x7f' => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub fn read_runtime_stamp(path: &Path) -> Option<RuntimeStamp> {
    let raw = fs::read_to_string(path).ok()?;
    parse_runtime_stamp_json(&raw)
}

pub fn write_runtime_stamp(path: &Path, stamp: &RuntimeStamp) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("invalid runtime state path {}", path.display()))?;
    fs::create_dir_all(parent)
        .map_err(|err| format!("cannot create {}: {err}", parent.display()))?;

    let body = format!(
        "{{\n  \"docKitVersion\": {},\n  \"pythonRelease\": {},\n  \"docPackagesReady\": {}\n}}\n",
        format_json_string(&stamp.doc_kit_version),
        format_json_string(&stamp.python_release),
        stamp.doc_packages_ready
    );

    let (tmp, mut file) = create_unique_temp_file(parent, "runtime-state")?;
    if let Err(err) = file
        .write_all(body.as_bytes())
        .and_then(|()| file.sync_all())
    {
        drop(file);
        let _ = fs::remove_file(&tmp);
        return Err(format!("cannot write {}: {err}", tmp.display()));
    }
    drop(file);

    if let Err(err) = rename_with_windows_backoff(&tmp, path, &[15, 30, 60]) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("cannot write {}: {err}", path.display()));
    }
    Ok(())
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PythonRuntimeEnv {
    pub prepend_path_dirs: Vec<PathBuf>,
    pub codex_uv_bin: Option<PathBuf>,
    pub codex_python_bin: Option<PathBuf>,
    pub uv_python_install_dir: Option<PathBuf>,
    pub uv_cache_dir: Option<PathBuf>,
    pub uv_tool_dir: Option<PathBuf>,
}

#[cfg_attr(python_runtime_standalone, allow(dead_code))]
fn apply_python_override_to_env(env: &mut PythonRuntimeEnv, override_py: Option<&Path>) {
    if let Some(py) = override_py {
        if let Some(parent) = py.parent().filter(|p| !p.as_os_str().is_empty()) {
            let parent_buf = parent.to_path_buf();
            if env.prepend_path_dirs.first() != Some(&parent_buf) {
                env.prepend_path_dirs.retain(|d| d != &parent_buf);
                env.prepend_path_dirs.insert(0, parent_buf);
            }
        }
        env.codex_python_bin = Some(py.to_path_buf());
    }
}

// ---------------------------------------------------------------------------
// Async Boot Preparation, Background Package Setup, & Tauri Commands
// ---------------------------------------------------------------------------

#[cfg(not(python_runtime_standalone))]
use serde::{Deserialize, Serialize};
#[cfg(not(python_runtime_standalone))]
use std::sync::atomic::AtomicBool;
#[cfg(not(python_runtime_standalone))]
use std::sync::{Arc, Mutex};
#[cfg(not(python_runtime_standalone))]
use std::time::Duration;

#[cfg(not(python_runtime_standalone))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PythonRuntimeStatus {
    pub ready: bool,
    pub state: String,
    pub uv_bin: Option<String>,
    pub uv_version: Option<String>,
    pub uv_bundled: bool,
    pub python_bin: Option<String>,
    pub python_version: Option<String>,
    pub python_bundled: bool,
    pub venv_dir: Option<String>,
    pub doc_packages_ready: bool,
    pub doc_packages: Vec<String>,
    pub message: Option<String>,
}

#[cfg(not(python_runtime_standalone))]
impl PythonRuntimeStatus {
    fn default_doc_packages() -> Vec<String> {
        DOC_KIT_PACKAGES.iter().map(|s| (*s).to_string()).collect()
    }

    fn initial_unavailable() -> Self {
        Self {
            ready: false,
            state: "unavailable".to_string(),
            uv_bin: None,
            uv_version: None,
            uv_bundled: false,
            python_bin: None,
            python_version: None,
            python_bundled: false,
            venv_dir: None,
            doc_packages_ready: false,
            doc_packages: Self::default_doc_packages(),
            message: None,
        }
    }
}

#[cfg(not(python_runtime_standalone))]
fn parse_version_output(raw: &str, prefix: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let after_prefix = trimmed
        .strip_prefix(prefix)
        .unwrap_or(trimmed)
        .trim_start();
    let token = after_prefix.split_whitespace().next()?;
    let clean = token.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '.' && c != '-' && c != '+');
    (!clean.is_empty()).then(|| clean.to_string())
}

#[cfg(not(python_runtime_standalone))]
fn probe_tool_version_sync(bin: &Path, expected_prefix: &str) -> Option<String> {
    let bin = strip_windows_verbatim_prefix(bin);
    let meta = fs::metadata(&bin).ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }
    let mut cmd = StdCommand::new(&bin);
    cmd.arg("--version")
        .stdin(StdStdio::null())
        .stdout(StdStdio::piped())
        .stderr(StdStdio::piped());
    sanitize_child_python_env_std(&mut cmd);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_version_output(&stdout, expected_prefix).or_else(|| {
        let stderr = String::from_utf8_lossy(&output.stderr);
        parse_version_output(&stderr, expected_prefix)
    })
}

#[cfg(not(python_runtime_standalone))]
async fn probe_tool_version_async(bin: PathBuf, expected_prefix: &'static str) -> Option<String> {
    tokio::task::spawn_blocking(move || probe_tool_version_sync(&bin, expected_prefix))
        .await
        .ok()
        .flatten()
}

#[cfg(not(python_runtime_standalone))]
fn ensure_runtime_base_dirs(paths: &RuntimePaths) -> Result<(), String> {
    for dir in [
        &paths.runtime_root,
        &paths.python_install_dir,
        &paths.uv_cache_dir,
        &paths.uv_tool_dir,
        &paths.runtime_bin_dir,
    ] {
        fs::create_dir_all(dir)
            .map_err(|err| format!("cannot create {}: {err}", dir.display()))?;
    }
    Ok(())
}

#[cfg(not(python_runtime_standalone))]
fn create_venv_sync(
    uv_bin: Option<&Path>,
    python_exe: &Path,
    paths: &RuntimePaths,
) -> Result<(), String> {
    let py_arg = strip_windows_verbatim_prefix(python_exe);
    let venv_arg = strip_windows_verbatim_prefix(&paths.venv_dir);
    let uv_cache_arg = strip_windows_verbatim_prefix(&paths.uv_cache_dir);
    let py_install_arg = strip_windows_verbatim_prefix(&paths.python_install_dir);
    let uv_tool_arg = strip_windows_verbatim_prefix(&paths.uv_tool_dir);

    if let Some(uv) = uv_bin {
        let uv_arg = strip_windows_verbatim_prefix(uv);
        let mut cmd = StdCommand::new(&uv_arg);
        cmd.arg("venv")
            .arg("--python")
            .arg(&py_arg)
            .arg("--no-project")
            .arg("--clear")
            .arg(&venv_arg)
            .env("UV_NO_CONFIG", "1")
            .env("UV_CACHE_DIR", &uv_cache_arg)
            .env("UV_PYTHON_INSTALL_DIR", &py_install_arg)
            .env("UV_TOOL_DIR", &uv_tool_arg)
            .stdin(StdStdio::null())
            .stdout(StdStdio::null())
            .stderr(StdStdio::piped());
        sanitize_child_python_env_std(&mut cmd);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        if let Ok(out) = cmd.output() {
            if out.status.success() && paths.venv_python.is_file() {
                return Ok(());
            }
        }
    }

    let mut fallback = StdCommand::new(&py_arg);
    fallback
        .arg("-m")
        .arg("venv")
        .arg("--clear")
        .arg(&venv_arg)
        .stdin(StdStdio::null())
        .stdout(StdStdio::null())
        .stderr(StdStdio::piped());
    sanitize_child_python_env_std(&mut fallback);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        fallback.creation_flags(0x0800_0000);
    }
    let output = fallback
        .output()
        .map_err(|err| format!("failed creating venv with {}: {err}", py_arg.display()))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("python -m venv exited with {}", output.status)
        } else {
            format!("python -m venv failed: {stderr}")
        });
    }
    if !paths.venv_python.is_file() {
        return Err(format!(
            "venv created at {} but {} is missing",
            paths.venv_dir.display(),
            paths.venv_python.display()
        ));
    }
    Ok(())
}

#[cfg(not(python_runtime_standalone))]
fn summarize_stderr(stderr: &[u8]) -> String {
    let text = String::from_utf8_lossy(stderr);
    let last_non_empty = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .next_back()
        .unwrap_or("");
    let truncated: String = last_non_empty.chars().take(240).collect();
    truncated
}

#[cfg(not(python_runtime_standalone))]
fn sanitize_command_appdir_ld_library_path(command: &mut tokio::process::Command) {
    #[cfg(target_os = "linux")]
    if let Some(appdir_val) = command_env_lookup(command, "APPDIR").filter(|val| !val.is_empty()) {
        let appdir_path = PathBuf::from(appdir_val);
        if let Some(ld_path) = command_env_lookup(command, "LD_LIBRARY_PATH") {
            match strip_appdir_from_ld_library_path(&ld_path, &appdir_path) {
                Some(filtered) => {
                    command.env("LD_LIBRARY_PATH", filtered);
                }
                None => {
                    command.env_remove("LD_LIBRARY_PATH");
                }
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = command;
}

#[cfg(not(python_runtime_standalone))]
fn sanitize_child_python_env_tokio(command: &mut tokio::process::Command) {
    command
        .env_remove("PYTHONHOME")
        .env_remove("PYTHONPATH")
        .env_remove("VIRTUAL_ENV");
    sanitize_command_appdir_ld_library_path(command);
}

#[cfg(not(python_runtime_standalone))]
async fn run_uv_command(
    uv_bin: &Path,
    args: &[&OsStr],
    paths: &RuntimePaths,
    timeout: Duration,
) -> Result<(), String> {
    let uv_arg = strip_windows_verbatim_prefix(uv_bin);
    let uv_cache_arg = strip_windows_verbatim_prefix(&paths.uv_cache_dir);
    let py_install_arg = strip_windows_verbatim_prefix(&paths.python_install_dir);
    let uv_tool_arg = strip_windows_verbatim_prefix(&paths.uv_tool_dir);

    let mut cmd = tokio::process::Command::new(&uv_arg);
    cmd.args(args)
        .env("UV_NO_CONFIG", "1")
        .env("UV_CACHE_DIR", &uv_cache_arg)
        .env("UV_PYTHON_INSTALL_DIR", &py_install_arg)
        .env("UV_TOOL_DIR", &uv_tool_arg)
        .env("UV_PYTHON_PREFERENCE", "managed")
        .stdin(StdStdio::null())
        .stdout(StdStdio::null())
        .stderr(StdStdio::piped())
        .kill_on_drop(true);
    sanitize_child_python_env_tokio(&mut cmd);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }

    let child = cmd
        .spawn()
        .map_err(|err| format!("failed to run {}: {err}", uv_arg.display()))?;
    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| format!("uv command timed out after {}s", timeout.as_secs()))?
        .map_err(|err| format!("uv command failed: {err}"))?;

    if !output.status.success() {
        let detail = summarize_stderr(&output.stderr);
        return Err(if detail.is_empty() {
            format!("uv exited with status {}", output.status)
        } else {
            detail
        });
    }
    Ok(())
}

#[cfg(not(python_runtime_standalone))]
fn is_bg_install_disabled() -> bool {
    std::env::var_os("CODEX_DISABLE_PYTHON_BG_INSTALL")
        .is_some_and(|val| !val.to_string_lossy().trim().is_empty())
}

#[cfg(not(python_runtime_standalone))]
fn build_env_for_paths(
    paths: &RuntimePaths,
    effective_uv: Option<&Path>,
    venv_ready: bool,
) -> PythonRuntimeEnv {
    PythonRuntimeEnv {
        prepend_path_dirs: vec![paths.venv_bin_dir.clone(), paths.runtime_bin_dir.clone()],
        codex_uv_bin: effective_uv.map(strip_windows_verbatim_prefix),
        codex_python_bin: venv_ready.then(|| paths.venv_python.clone()),
        uv_python_install_dir: Some(paths.python_install_dir.clone()),
        uv_cache_dir: Some(paths.uv_cache_dir.clone()),
        uv_tool_dir: Some(paths.uv_tool_dir.clone()),
    }
}

#[cfg(not(python_runtime_standalone))]
struct Stage1Output {
    env: PythonRuntimeEnv,
    status: PythonRuntimeStatus,
    paths: Option<RuntimePaths>,
    effective_uv: Option<PathBuf>,
    uv_bundled: bool,
    python_bundled: bool,
    needs_stage2: bool,
}

#[cfg(not(python_runtime_standalone))]
fn prepare_stage1_sync(
    codex_home: Option<&Path>,
    resource_dir: Option<&Path>,
) -> Stage1Output {
    let mut output = prepare_stage1_sync_with(
        codex_home,
        resolve_uv_bin(),
        resolve_bundled_python_archive(resource_dir),
        is_bg_install_disabled(),
    );
    apply_python_override_to_env(&mut output.env, resolve_python_override().as_deref());
    output
}

#[cfg(not(python_runtime_standalone))]
fn prepare_stage1_sync_with(
    codex_home: Option<&Path>,
    uv_resolved: Option<(PathBuf, bool)>,
    archive: Option<PathBuf>,
    bg_disabled: bool,
) -> Stage1Output {
    let Some(home) = codex_home else {
        let (uv_bin_str, uv_version, uv_bundled, uv_path_opt) = match &uv_resolved {
            Some((path, bundled)) => {
                let ver = probe_tool_version_sync(path, "uv")
                    .or_else(|| bundled.then(|| BUNDLED_UV_VERSION.to_string()));
                (
                    Some(path.to_string_lossy().into_owned()),
                    ver,
                    *bundled,
                    Some(path.clone()),
                )
            }
            None => (None, None, false, None),
        };
        let prepend_path_dirs = match &uv_resolved {
            Some((path, true)) => path
                .parent()
                .map(|dir| vec![dir.to_path_buf()])
                .unwrap_or_default(),
            _ => Vec::new(),
        };
        let python_bundled = archive.is_some();
        let state = if uv_path_opt.is_some() || python_bundled {
            "bundled_only"
        } else {
            "unavailable"
        };
        return Stage1Output {
            env: PythonRuntimeEnv {
                prepend_path_dirs,
                codex_uv_bin: uv_path_opt,
                codex_python_bin: None,
                uv_python_install_dir: None,
                uv_cache_dir: None,
                uv_tool_dir: None,
            },
            status: PythonRuntimeStatus {
                ready: false,
                state: state.to_string(),
                uv_bin: uv_bin_str,
                uv_version,
                uv_bundled,
                python_bin: None,
                python_version: None,
                python_bundled,
                venv_dir: None,
                doc_packages_ready: false,
                doc_packages: PythonRuntimeStatus::default_doc_packages(),
                message: Some(
                    "No writable CODEX_HOME directory is available for the Python runtime."
                        .to_string(),
                ),
            },
            paths: None,
            effective_uv: None,
            uv_bundled,
            python_bundled,
            needs_stage2: false,
        };
    };

    let paths = RuntimePaths::for_codex_home(home);
    let mut stage1_err: Option<String> = None;

    if let Err(err) = ensure_runtime_base_dirs(&paths) {
        stage1_err = Some(err);
    }

    let (effective_uv, uv_bundled) = match &uv_resolved {
        Some((uv_src, bundled)) => {
            if let Err(err) = ensure_runtime_bin_uv(uv_src, &paths.runtime_uv_bin) {
                if stage1_err.is_none() {
                    stage1_err = Some(err);
                }
                (Some(uv_src.clone()), *bundled)
            } else if paths.runtime_uv_bin.is_file() {
                (Some(paths.runtime_uv_bin.clone()), *bundled)
            } else {
                (Some(uv_src.clone()), *bundled)
            }
        }
        None => (None, false),
    };

    let release_id = bundled_python_release_id();
    let existing_stamp = read_runtime_stamp(&paths.state_file);
    let release_stale = archive.is_some()
        && existing_stamp
            .as_ref()
            .is_some_and(|s| s.python_release != release_id);
    let mut rebuilt_venv_for_release = false;

    if !paths.venv_python.is_file() || release_stale {
        let candidate_py = if let Some(ref archive_path) = archive {
            match extract_bundled_python_archive(archive_path, &paths.bundled_python_dir) {
                Ok(py) => Some(py),
                Err(err) => {
                    stage1_err = Some(err);
                    if release_stale {
                        find_python_in_dir(&paths.bundled_python_dir)
                    } else {
                        find_python_in_dir(&paths.bundled_python_dir)
                            .or_else(|| find_python_in_dir(&paths.python_install_dir))
                    }
                }
            }
        } else {
            find_python_in_dir(&paths.bundled_python_dir)
                .or_else(|| find_python_in_dir(&paths.python_install_dir))
        };

        if let Some(py) = candidate_py {
            match create_venv_sync(effective_uv.as_deref(), &py, &paths) {
                Ok(()) => {
                    if release_stale {
                        rebuilt_venv_for_release = true;
                    }
                }
                Err(err) => {
                    if stage1_err.is_none() {
                        stage1_err = Some(err);
                    }
                }
            }
        }
    }

    if paths.venv_bin_dir.is_dir() {
        ensure_venv_python_aliases(&paths.venv_bin_dir);
    }

    if rebuilt_venv_for_release && paths.venv_python.is_file() {
        let _ = write_runtime_stamp(
            &paths.state_file,
            &RuntimeStamp {
                doc_kit_version: DOC_KIT_VERSION.to_string(),
                python_release: release_id.clone(),
                doc_packages_ready: false,
            },
        );
    }

    let venv_ready = paths.venv_python.is_file();
    let python_bundled =
        find_python_in_dir(&paths.bundled_python_dir).is_some() || archive.is_some();

    let stamp = read_runtime_stamp(&paths.state_file);
    let doc_packages_ready = stamp
        .as_ref()
        .is_some_and(|s| {
            s.doc_packages_ready
                && s.doc_kit_version == DOC_KIT_VERSION
                && (archive.is_none() || s.python_release == release_id)
        })
        && venv_ready;

    let uv_version = effective_uv.as_deref().and_then(|bin| {
        probe_tool_version_sync(bin, "uv")
            .or_else(|| uv_bundled.then(|| BUNDLED_UV_VERSION.to_string()))
    });
    let python_version = if venv_ready {
        probe_tool_version_sync(&paths.venv_python, "Python")
            .or_else(|| python_bundled.then(|| BUNDLED_PYTHON_VERSION.to_string()))
    } else {
        None
    };

    let needs_stage2 =
        !bg_disabled && effective_uv.is_some() && (!venv_ready || !doc_packages_ready);

    let (state, message) = if venv_ready && doc_packages_ready {
        ("ready".to_string(), None)
    } else if needs_stage2 {
        let msg = if venv_ready {
            "Installing Python document packages in background..."
        } else {
            "Installing portable Python runtime in background..."
        };
        ("installing".to_string(), Some(msg.to_string()))
    } else if venv_ready {
        (
            "ready".to_string(),
            stage1_err.or_else(|| {
                Some("Portable Python is ready; document packages are not installed yet.".to_string())
            }),
        )
    } else if let Some(err) = stage1_err {
        ("error".to_string(), Some(err))
    } else if effective_uv.is_some() || python_bundled {
        (
            "bundled_only".to_string(),
            Some("Portable Python setup is deferred.".to_string()),
        )
    } else {
        (
            "unavailable".to_string(),
            Some("Portable Python runtime and uv are not available.".to_string()),
        )
    };

    let env = build_env_for_paths(&paths, effective_uv.as_deref(), venv_ready);
    let status = PythonRuntimeStatus {
        ready: venv_ready,
        state,
        uv_bin: effective_uv
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned()),
        uv_version,
        uv_bundled,
        python_bin: venv_ready.then(|| paths.venv_python.to_string_lossy().into_owned()),
        python_version,
        python_bundled,
        venv_dir: venv_ready.then(|| paths.venv_dir.to_string_lossy().into_owned()),
        doc_packages_ready,
        doc_packages: PythonRuntimeStatus::default_doc_packages(),
        message,
    };

    Stage1Output {
        env,
        status,
        paths: Some(paths),
        effective_uv,
        uv_bundled,
        python_bundled,
        needs_stage2,
    }
}

#[cfg(not(python_runtime_standalone))]
pub struct PythonRuntimeManager {
    status: Arc<Mutex<PythonRuntimeStatus>>,
    resource_dir: Mutex<Option<PathBuf>>,
    codex_home: Mutex<Option<PathBuf>>,
    op_lock: Arc<tokio::sync::Mutex<()>>,
}

#[cfg(not(python_runtime_standalone))]
impl Default for PythonRuntimeManager {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(not(python_runtime_standalone))]
impl PythonRuntimeManager {
    pub fn new() -> Self {
        Self {
            status: Arc::new(Mutex::new(PythonRuntimeStatus::initial_unavailable())),
            resource_dir: Mutex::new(None),
            codex_home: Mutex::new(None),
            op_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub fn set_resource_dir(&self, dir: Option<PathBuf>) {
        let mut guard = self.resource_dir.lock().unwrap_or_else(|e| e.into_inner());
        *guard = dir.map(|d| strip_windows_verbatim_prefix(&d));
    }

    fn resource_dir_snapshot(&self) -> Option<PathBuf> {
        self.resource_dir
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn cached_codex_home(&self) -> Option<PathBuf> {
        self.codex_home
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn status_snapshot(&self) -> PythonRuntimeStatus {
        self.status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn spawn_background_setup_with_guard(
        status_arc: Arc<Mutex<PythonRuntimeStatus>>,
        op_guard: tokio::sync::OwnedMutexGuard<()>,
        paths: RuntimePaths,
        uv_bin: Option<PathBuf>,
        uv_bundled: bool,
        python_bundled: bool,
    ) {
        let Some(uv_path) = uv_bin else {
            drop(op_guard);
            return;
        };

        {
            let mut guard = status_arc.lock().unwrap_or_else(|e| e.into_inner());
            let venv_ready = paths.venv_python.is_file();
            guard.ready = venv_ready;
            guard.state = "installing".to_string();
            guard.uv_bin = Some(uv_path.to_string_lossy().into_owned());
            guard.uv_bundled = uv_bundled;
            guard.python_bundled =
                python_bundled || find_python_in_dir(&paths.bundled_python_dir).is_some();
            if venv_ready {
                guard.python_bin = Some(paths.venv_python.to_string_lossy().into_owned());
                guard.venv_dir = Some(paths.venv_dir.to_string_lossy().into_owned());
            }
            if guard.message.is_none() {
                guard.message = Some(if venv_ready {
                    "Installing Python document packages in background...".to_string()
                } else {
                    "Installing portable Python runtime in background...".to_string()
                });
            }
        }

        tokio::spawn(async move {
            let _op_guard = op_guard;
            let setup_timeout = Duration::from_secs(120);

            if let Err(err) = ensure_runtime_base_dirs(&paths) {
                let venv_ready = paths.venv_python.is_file();
                let mut guard = status_arc.lock().unwrap_or_else(|e| e.into_inner());
                guard.ready = venv_ready;
                guard.state = if venv_ready {
                    "ready".to_string()
                } else {
                    "error".to_string()
                };
                guard.message = Some(err);
                return;
            }

            if !paths.venv_python.is_file() {
                let existing_py = find_python_in_dir(&paths.bundled_python_dir)
                    .or_else(|| find_python_in_dir(&paths.python_install_dir));
                let python_install_arg = strip_windows_verbatim_prefix(&paths.python_install_dir);
                let python_target = if let Some(py) = existing_py {
                    strip_windows_verbatim_prefix(&py).into_os_string()
                } else {
                    let args = [
                        OsStr::new("python"),
                        OsStr::new("install"),
                        OsStr::new("3.12"),
                        OsStr::new("--install-dir"),
                        python_install_arg.as_os_str(),
                    ];
                    if let Err(err) = run_uv_command(&uv_path, &args, &paths, setup_timeout).await {
                        let venv_ready = paths.venv_python.is_file();
                        let mut guard = status_arc.lock().unwrap_or_else(|e| e.into_inner());
                        guard.ready = venv_ready;
                        guard.state = if venv_ready {
                            "ready".to_string()
                        } else {
                            "error".to_string()
                        };
                        guard.message = Some(format!("Python installation failed: {err}"));
                        return;
                    }
                    find_python_in_dir(&paths.bundled_python_dir)
                        .or_else(|| find_python_in_dir(&paths.python_install_dir))
                        .map(|p| strip_windows_verbatim_prefix(&p).into_os_string())
                        .unwrap_or_else(|| OsString::from("3.12"))
                };

                let venv_dir_arg = strip_windows_verbatim_prefix(&paths.venv_dir);
                let venv_args = [
                    OsStr::new("venv"),
                    OsStr::new("--python"),
                    python_target.as_os_str(),
                    OsStr::new("--no-project"),
                    OsStr::new("--clear"),
                    venv_dir_arg.as_os_str(),
                ];
                if let Err(err) = run_uv_command(&uv_path, &venv_args, &paths, setup_timeout).await
                {
                    let venv_ready = paths.venv_python.is_file();
                    let mut guard = status_arc.lock().unwrap_or_else(|e| e.into_inner());
                    guard.ready = venv_ready;
                    guard.state = if venv_ready {
                        "ready".to_string()
                    } else {
                        "error".to_string()
                    };
                    guard.message = Some(format!("Virtualenv setup failed: {err}"));
                    return;
                }

                let bin_dir = paths.venv_bin_dir.clone();
                let _ =
                    tokio::task::spawn_blocking(move || ensure_venv_python_aliases(&bin_dir)).await;
            } else {
                let bin_dir = paths.venv_bin_dir.clone();
                let _ =
                    tokio::task::spawn_blocking(move || ensure_venv_python_aliases(&bin_dir)).await;
            }

            let venv_ready = paths.venv_python.is_file();
            if !venv_ready {
                let mut guard = status_arc.lock().unwrap_or_else(|e| e.into_inner());
                guard.ready = false;
                guard.state = "error".to_string();
                guard.message = Some(format!(
                    "Python interpreter not found at {}",
                    paths.venv_python.display()
                ));
                return;
            }

            let py_ver = probe_tool_version_async(paths.venv_python.clone(), "Python")
                .await
                .or_else(|| {
                    (python_bundled || find_python_in_dir(&paths.bundled_python_dir).is_some())
                        .then(|| BUNDLED_PYTHON_VERSION.to_string())
                });
            let uv_ver = probe_tool_version_async(uv_path.clone(), "uv")
                .await
                .or_else(|| uv_bundled.then(|| BUNDLED_UV_VERSION.to_string()));

            {
                let mut guard = status_arc.lock().unwrap_or_else(|e| e.into_inner());
                guard.ready = true;
                guard.python_bin = Some(paths.venv_python.to_string_lossy().into_owned());
                guard.python_version = py_ver.clone();
                guard.venv_dir = Some(paths.venv_dir.to_string_lossy().into_owned());
                guard.uv_version = uv_ver.clone();
                guard.message =
                    Some("Installing Python document packages in background...".to_string());
            }

            let venv_python_arg = strip_windows_verbatim_prefix(&paths.venv_python);
            let mut pip_args: Vec<&OsStr> = Vec::with_capacity(6 + DOC_KIT_PACKAGES.len());
            pip_args.push(OsStr::new("pip"));
            pip_args.push(OsStr::new("install"));
            pip_args.push(OsStr::new("--python"));
            pip_args.push(venv_python_arg.as_os_str());
            pip_args.push(OsStr::new("--no-progress"));
            for pkg in DOC_KIT_PACKAGES {
                pip_args.push(OsStr::new(pkg));
            }

            let pip_result = run_uv_command(&uv_path, &pip_args, &paths, setup_timeout).await;
            let bundled_py_now =
                python_bundled || find_python_in_dir(&paths.bundled_python_dir).is_some();

            match pip_result {
                Ok(()) => {
                    let stamp = RuntimeStamp {
                        doc_kit_version: DOC_KIT_VERSION.to_string(),
                        python_release: bundled_python_release_id(),
                        doc_packages_ready: true,
                    };
                    let stamp_err = write_runtime_stamp(&paths.state_file, &stamp).err();
                    let mut guard = status_arc.lock().unwrap_or_else(|e| e.into_inner());
                    guard.ready = true;
                    guard.state = "ready".to_string();
                    guard.uv_bin = Some(uv_path.to_string_lossy().into_owned());
                    guard.uv_version = uv_ver;
                    guard.uv_bundled = uv_bundled;
                    guard.python_bin = Some(paths.venv_python.to_string_lossy().into_owned());
                    guard.python_version = py_ver;
                    guard.python_bundled = bundled_py_now;
                    guard.venv_dir = Some(paths.venv_dir.to_string_lossy().into_owned());
                    guard.doc_packages_ready = stamp_err.is_none();
                    guard.doc_packages = PythonRuntimeStatus::default_doc_packages();
                    guard.message = stamp_err;
                }
                Err(err) => {
                    let stamp = RuntimeStamp {
                        doc_kit_version: DOC_KIT_VERSION.to_string(),
                        python_release: bundled_python_release_id(),
                        doc_packages_ready: false,
                    };
                    let _ = write_runtime_stamp(&paths.state_file, &stamp);
                    let mut guard = status_arc.lock().unwrap_or_else(|e| e.into_inner());
                    guard.ready = true;
                    guard.state = "ready".to_string();
                    guard.uv_bin = Some(uv_path.to_string_lossy().into_owned());
                    guard.uv_version = uv_ver;
                    guard.uv_bundled = uv_bundled;
                    guard.python_bin = Some(paths.venv_python.to_string_lossy().into_owned());
                    guard.python_version = py_ver;
                    guard.python_bundled = bundled_py_now;
                    guard.venv_dir = Some(paths.venv_dir.to_string_lossy().into_owned());
                    guard.doc_packages_ready = false;
                    guard.doc_packages = PythonRuntimeStatus::default_doc_packages();
                    guard.message = Some(format!(
                        "Python runtime is ready; document package installation deferred: {err}"
                    ));
                }
            }
        });
    }

    fn in_progress_env_and_status(&self, codex_home: Option<&Path>) -> (PythonRuntimeEnv, PythonRuntimeStatus) {
        let mut current = self.status_snapshot();
        let (mut env, venv_ready) = match codex_home {
            Some(home) => {
                let paths = RuntimePaths::for_codex_home(home);
                let venv_ready = paths.venv_python.is_file();
                let uv_bin = current
                    .uv_bin
                    .as_deref()
                    .map(PathBuf::from)
                    .or_else(|| {
                        paths
                            .runtime_uv_bin
                            .is_file()
                            .then(|| paths.runtime_uv_bin.clone())
                    })
                    .or_else(|| resolve_uv_bin().map(|(p, _)| p));
                (
                    build_env_for_paths(&paths, uv_bin.as_deref(), venv_ready),
                    venv_ready,
                )
            }
            None => (
                PythonRuntimeEnv {
                    codex_uv_bin: current.uv_bin.as_deref().map(PathBuf::from),
                    ..PythonRuntimeEnv::default()
                },
                false,
            ),
        };
        apply_python_override_to_env(&mut env, resolve_python_override().as_deref());
        if current.state != "installing" {
            current.ready = venv_ready;
            current.state = "installing".to_string();
            if venv_ready {
                if let Some(home) = codex_home {
                    let paths = RuntimePaths::for_codex_home(home);
                    current.python_bin = Some(paths.venv_python.to_string_lossy().into_owned());
                    current.venv_dir = Some(paths.venv_dir.to_string_lossy().into_owned());
                }
                current.message =
                    Some("Installing Python document packages in background...".to_string());
            } else {
                current.message =
                    Some("Installing portable Python runtime in background...".to_string());
            }
        }
        (env, current)
    }

    async fn prepare_for_boot_with<F>(
        &self,
        codex_home: Option<&Path>,
        stage1_timeout: Duration,
        stage1_runner: F,
    ) -> (PythonRuntimeEnv, PythonRuntimeStatus)
    where
        F: FnOnce(Option<PathBuf>, Option<PathBuf>) -> Stage1Output + Send + 'static,
    {
        if let Some(home) = codex_home {
            let mut guard = self.codex_home.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(home.to_path_buf());
        }

        // Serialize all Stage 1 and Stage 2 mutations on `op_lock`. If another
        // Stage 1 (including one continuing past the boot timeout) or Stage 2
        // task holds the guard, return the live installing snapshot without
        // overlapping.
        let Ok(op_guard) = self.op_lock.clone().try_lock_owned() else {
            return self.in_progress_env_and_status(codex_home);
        };

        let codex_home_owned = codex_home.map(Path::to_path_buf);
        let resource_dir = self.resource_dir_snapshot();
        let stage1_home = codex_home_owned.clone();
        let driver_status_arc = self.status.clone();
        let driver_home = codex_home_owned.clone();
        let stage1_completed = Arc::new(AtomicBool::new(false));
        let driver_completed = stage1_completed.clone();
        let (done_tx, done_rx) =
            tokio::sync::oneshot::channel::<(PythonRuntimeEnv, PythonRuntimeStatus)>();

        tokio::spawn(async move {
            let blocking_res = tokio::task::spawn_blocking(move || {
                // Keep `op_guard` locked inside the blocking closure until Stage 1
                // finishes completely, then hand it back to the async driver so
                // Stage 1 -> Stage 2 transition has zero unlock gap.
                let guard = op_guard;
                let output = stage1_runner(stage1_home, resource_dir);
                (output, guard)
            })
            .await;

            let result = match blocking_res {
                Ok((output, guard)) => {
                    {
                        let mut status_guard =
                            driver_status_arc.lock().unwrap_or_else(|e| e.into_inner());
                        driver_completed.store(true, Ordering::SeqCst);
                        *status_guard = output.status.clone();
                    }
                    if output.needs_stage2 {
                        if let Some(paths) = output.paths {
                            Self::spawn_background_setup_with_guard(
                                driver_status_arc.clone(),
                                guard,
                                paths,
                                output.effective_uv,
                                output.uv_bundled,
                                output.python_bundled,
                            );
                        } else {
                            drop(guard);
                        }
                    } else {
                        drop(guard);
                    }
                    let final_status = driver_status_arc
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone();
                    (output.env, final_status)
                }
                Err(join_err) => {
                    let (env, status) = fallback_after_stage1_failure(
                        driver_home.as_deref(),
                        format!("Python runtime preparation task panicked: {join_err}"),
                    );
                    let mut status_guard =
                        driver_status_arc.lock().unwrap_or_else(|e| e.into_inner());
                    driver_completed.store(true, Ordering::SeqCst);
                    *status_guard = status.clone();
                    (env, status)
                }
            };

            let _ = done_tx.send(result);
        });

        match tokio::time::timeout(stage1_timeout, done_rx).await {
            Ok(Ok((env, status))) => (env, status),
            Ok(Err(_)) => {
                let (env, status) = fallback_after_stage1_failure(
                    codex_home_owned.as_deref(),
                    "Python runtime preparation channel closed unexpectedly.".to_string(),
                );
                let mut guard = self.status.lock().unwrap_or_else(|e| e.into_inner());
                *guard = status.clone();
                (env, status)
            }
            Err(_) => {
                let (env, installing_status) = installing_status_for_boot_timeout(codex_home);
                let mut guard = self.status.lock().unwrap_or_else(|e| e.into_inner());
                if stage1_completed.load(Ordering::SeqCst) {
                    return (env, guard.clone());
                }
                *guard = installing_status.clone();
                (env, installing_status)
            }
        }
    }

    pub async fn prepare_for_boot(
        &self,
        codex_home: Option<&Path>,
    ) -> (PythonRuntimeEnv, PythonRuntimeStatus) {
        self.prepare_for_boot_with(codex_home, Duration::from_secs(15), |home, res_dir| {
            prepare_stage1_sync(home.as_deref(), res_dir.as_deref())
        })
        .await
    }
}

#[cfg(not(python_runtime_standalone))]
fn installing_status_for_boot_timeout(
    codex_home: Option<&Path>,
) -> (PythonRuntimeEnv, PythonRuntimeStatus) {
    let uv_resolved = resolve_uv_bin();
    let (mut env, status) = if let Some(home) = codex_home {
        let paths = RuntimePaths::for_codex_home(home);
        let venv_ready = paths.venv_python.is_file();
        let effective_uv = if paths.runtime_uv_bin.is_file() {
            Some(paths.runtime_uv_bin.clone())
        } else {
            uv_resolved.as_ref().map(|(p, _)| p.clone())
        };
        let env = build_env_for_paths(&paths, effective_uv.as_deref(), venv_ready);
        let status = PythonRuntimeStatus {
            ready: venv_ready,
            state: "installing".to_string(),
            uv_bin: effective_uv.map(|p| p.to_string_lossy().into_owned()),
            uv_version: None,
            uv_bundled: uv_resolved.is_some_and(|(_, b)| b),
            python_bin: venv_ready.then(|| paths.venv_python.to_string_lossy().into_owned()),
            python_version: None,
            python_bundled: find_python_in_dir(&paths.bundled_python_dir).is_some(),
            venv_dir: venv_ready.then(|| paths.venv_dir.to_string_lossy().into_owned()),
            doc_packages_ready: false,
            doc_packages: PythonRuntimeStatus::default_doc_packages(),
            message: Some("Installing portable Python runtime in background...".to_string()),
        };
        (env, status)
    } else {
        let env = PythonRuntimeEnv {
            codex_uv_bin: uv_resolved.as_ref().map(|(p, _)| p.clone()),
            ..PythonRuntimeEnv::default()
        };
        let status = PythonRuntimeStatus {
            ready: false,
            state: "installing".to_string(),
            uv_bin: uv_resolved
                .as_ref()
                .map(|(p, _)| p.to_string_lossy().into_owned()),
            uv_version: None,
            uv_bundled: uv_resolved.is_some_and(|(_, b)| b),
            python_bin: None,
            python_version: None,
            python_bundled: false,
            venv_dir: None,
            doc_packages_ready: false,
            doc_packages: PythonRuntimeStatus::default_doc_packages(),
            message: Some("Installing portable Python runtime in background...".to_string()),
        };
        (env, status)
    };
    apply_python_override_to_env(&mut env, resolve_python_override().as_deref());
    (env, status)
}

#[cfg(not(python_runtime_standalone))]
fn fallback_after_stage1_failure(
    codex_home: Option<&Path>,
    err_msg: String,
) -> (PythonRuntimeEnv, PythonRuntimeStatus) {
    let uv_resolved = resolve_uv_bin();
    let (mut env, status) = if let Some(home) = codex_home {
        let paths = RuntimePaths::for_codex_home(home);
        let venv_ready = paths.venv_python.is_file();
        let effective_uv = if paths.runtime_uv_bin.is_file() {
            Some(paths.runtime_uv_bin.clone())
        } else {
            uv_resolved.as_ref().map(|(p, _)| p.clone())
        };
        let env = build_env_for_paths(&paths, effective_uv.as_deref(), venv_ready);
        let status = PythonRuntimeStatus {
            ready: venv_ready,
            state: if venv_ready {
                "ready".to_string()
            } else {
                "error".to_string()
            },
            uv_bin: effective_uv.map(|p| p.to_string_lossy().into_owned()),
            uv_version: None,
            uv_bundled: uv_resolved.is_some_and(|(_, b)| b),
            python_bin: venv_ready.then(|| paths.venv_python.to_string_lossy().into_owned()),
            python_version: None,
            python_bundled: find_python_in_dir(&paths.bundled_python_dir).is_some(),
            venv_dir: venv_ready.then(|| paths.venv_dir.to_string_lossy().into_owned()),
            doc_packages_ready: false,
            doc_packages: PythonRuntimeStatus::default_doc_packages(),
            message: Some(err_msg),
        };
        (env, status)
    } else {
        let env = PythonRuntimeEnv {
            codex_uv_bin: uv_resolved.as_ref().map(|(p, _)| p.clone()),
            ..PythonRuntimeEnv::default()
        };
        let status = PythonRuntimeStatus {
            ready: false,
            state: "error".to_string(),
            uv_bin: uv_resolved.as_ref().map(|(p, _)| p.to_string_lossy().into_owned()),
            uv_version: None,
            uv_bundled: uv_resolved.is_some_and(|(_, b)| b),
            python_bin: None,
            python_version: None,
            python_bundled: false,
            venv_dir: None,
            doc_packages_ready: false,
            doc_packages: PythonRuntimeStatus::default_doc_packages(),
            message: Some(err_msg),
        };
        (env, status)
    };
    apply_python_override_to_env(&mut env, resolve_python_override().as_deref());
    (env, status)
}

#[cfg(not(python_runtime_standalone))]
fn command_env_lookup(command: &tokio::process::Command, name: &str) -> Option<OsString> {
    match command.as_std().get_envs().find_map(|(k, v)| {
        let matches_key = if cfg!(windows) {
            k.to_string_lossy().eq_ignore_ascii_case(name)
        } else {
            k == name
        };
        matches_key.then(|| v.map(OsStr::to_os_string))
    }) {
        Some(Some(val)) => Some(val),
        Some(None) => None,
        None => std::env::var_os(name),
    }
}

/// Applies the portable Python and `uv` environment overrides onto a
/// `tokio::process::Command` (prepends portable bin directories to `PATH`,
/// honors any valid `CODEX_DESKTOP_PYTHON_BIN` / `CODEX_PYTHON_BIN` override,
/// strips `VIRTUAL_ENV` and `PYTHONHOME`, and removes AppImage `$APPDIR` paths
/// from Linux `LD_LIBRARY_PATH`).
#[cfg(not(python_runtime_standalone))]
pub fn apply_python_runtime_env(command: &mut tokio::process::Command, env: &PythonRuntimeEnv) {
    command.env_remove("VIRTUAL_ENV");
    command.env_remove("PYTHONHOME");
    sanitize_command_appdir_ld_library_path(command);

    let existing_path = command_env_lookup(command, "PATH");
    let desktop_py_override = command_env_lookup(command, "CODEX_DESKTOP_PYTHON_BIN")
        .and_then(|val| val.into_string().ok());
    let py_override =
        command_env_lookup(command, "CODEX_PYTHON_BIN").and_then(|val| val.into_string().ok());
    let resolved_override =
        resolve_python_override_with(desktop_py_override.as_deref(), py_override.as_deref());

    let mut effective_env = env.clone();
    apply_python_override_to_env(&mut effective_env, resolved_override.as_deref());

    if !effective_env.prepend_path_dirs.is_empty() {
        if let Some(merged_path) =
            build_prepended_path(&effective_env.prepend_path_dirs, existing_path.as_deref())
        {
            command.env("PATH", merged_path);
        }
    }

    if let Some(ref uv_bin) = effective_env.codex_uv_bin {
        command.env("CODEX_UV_BIN", uv_bin);
    }
    if let Some(ref py_bin) = effective_env.codex_python_bin {
        command.env("CODEX_PYTHON_BIN", py_bin);
    }
    if let Some(ref install_dir) = effective_env.uv_python_install_dir {
        command.env("UV_PYTHON_INSTALL_DIR", install_dir);
    }
    if let Some(ref cache_dir) = effective_env.uv_cache_dir {
        command.env("UV_CACHE_DIR", cache_dir);
    }
    if let Some(ref tool_dir) = effective_env.uv_tool_dir {
        command.env("UV_TOOL_DIR", tool_dir);
    }
    command.env("UV_PYTHON_PREFERENCE", "managed");
}

#[cfg(not(python_runtime_standalone))]
#[tauri::command]
pub fn desktop_python_runtime_status(
    state: tauri::State<'_, Arc<PythonRuntimeManager>>,
) -> PythonRuntimeStatus {
    state.status_snapshot()
}

#[cfg(not(python_runtime_standalone))]
fn ensure_main_caller(caller_label: &str) -> Result<(), String> {
    if caller_label != "main" {
        return Err("python runtime prepare may only be invoked from main".to_string());
    }
    Ok(())
}

#[cfg(not(python_runtime_standalone))]
#[tauri::command]
pub async fn desktop_python_runtime_prepare(
    caller: tauri::Webview,
    state: tauri::State<'_, Arc<PythonRuntimeManager>>,
) -> Result<PythonRuntimeStatus, String> {
    ensure_main_caller(caller.label())?;
    let codex_home = state
        .cached_codex_home()
        .or_else(crate::provider::resolve_engine_codex_home)
        .or_else(crate::provider::resolve_active_codex_home);
    let (_, status) = state.prepare_for_boot(codex_home.as_deref()).await;
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch_dir(name: &str) -> PathBuf {
        let seq = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "codex-pyrt-test-{}-{name}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    #[test]
    fn runtime_paths_and_constants_follow_expected_layout() {
        assert_eq!(PYTHON_ARCHIVE_FILENAME, "python-runtime.tar.gz");
        assert_eq!(BUNDLED_PYTHON_RELEASE, "cpython-3.12.16+20261215");
        assert_eq!(
            bundled_python_release_id(),
            format!(
                "{BUNDLED_PYTHON_RELEASE}-{}-{}",
                std::env::consts::OS,
                std::env::consts::ARCH
            )
        );
        assert_eq!(
            BUNDLED_UV_BIN_NAME,
            if cfg!(windows) {
                "codex-uv.exe"
            } else {
                "codex-uv"
            }
        );
        assert_eq!(BUNDLED_PYTHON_VERSION, "3.12.16");
        assert_eq!(BUNDLED_UV_VERSION, "0.14.0");
        assert_eq!(DOC_KIT_VERSION, "2026-12-18-v1");
        assert_eq!(
            DOC_KIT_PACKAGES,
            &[
                "reportlab",
                "pypdf",
                "python-docx",
                "openpyxl",
                "python-pptx",
                "pillow",
            ]
        );

        let home = PathBuf::from("/tmp/codex-home");
        let paths = RuntimePaths::for_codex_home(&home);
        assert_eq!(paths.runtime_root, home.join("runtime"));
        assert_eq!(paths.python_install_dir, home.join("runtime").join("python"));
        assert_eq!(
            paths.bundled_python_dir,
            home.join("runtime")
                .join("python")
                .join(bundled_python_release_id())
        );
        assert_eq!(paths.venv_dir, home.join("runtime").join("venv"));
        if cfg!(windows) {
            assert_eq!(paths.venv_bin_dir, paths.venv_dir.join("Scripts"));
            assert_eq!(paths.venv_python, paths.venv_bin_dir.join("python.exe"));
        } else {
            assert_eq!(paths.venv_bin_dir, paths.venv_dir.join("bin"));
            assert_eq!(paths.venv_python, paths.venv_bin_dir.join("python3"));
        }
        assert_eq!(paths.runtime_bin_dir, home.join("runtime").join("bin"));
        assert_eq!(paths.runtime_uv_bin, paths.runtime_bin_dir.join(UV_BIN_NAME));
        assert_eq!(paths.uv_cache_dir, home.join("runtime").join("uv-cache"));
        assert_eq!(paths.uv_tool_dir, home.join("runtime").join("uv-tools"));
        assert_eq!(paths.state_file, home.join("runtime").join("runtime-state.json"));
    }

    #[test]
    fn resolve_uv_bin_respects_priority_and_bundle_detection() {
        let root = scratch_dir("resolve-uv");
        let env_dir = root.join("env-bin");
        let exe_dir = root.join("app").join("Contents").join("MacOS");
        let helper_dir = root.join("app").join("Contents").join("Helpers");
        let path_dir = root.join("path-bin");
        fs::create_dir_all(&env_dir).unwrap();
        fs::create_dir_all(&exe_dir).unwrap();
        fs::create_dir_all(&helper_dir).unwrap();
        fs::create_dir_all(&path_dir).unwrap();

        let env_uv = env_dir.join(UV_BIN_NAME);
        let exe_codex_uv = exe_dir.join(BUNDLED_UV_BIN_NAME);
        let exe_uv = exe_dir.join(UV_BIN_NAME);
        let path_uv = path_dir.join(UV_BIN_NAME);
        fs::write(&env_uv, "env").unwrap();
        fs::write(&exe_codex_uv, "codex-uv").unwrap();
        fs::write(&exe_uv, "exe").unwrap();
        fs::write(&path_uv, "path").unwrap();

        let main_exe = exe_dir.join("codex-desktop");
        let helper_exe = helper_dir.join("helper");
        let joined_path = std::env::join_paths([&path_dir]).unwrap();

        // 1. Explicit env override wins and marks bundled=false.
        assert_eq!(
            resolve_uv_bin_with(
                Some(&format!("  {}  ", env_uv.display())),
                Some(&main_exe),
                Some(&joined_path),
            ),
            Some((env_uv, false))
        );

        // 2. Bundled `codex-uv` sibling beats plain `uv` and PATH, and marks bundled=true.
        assert_eq!(
            resolve_uv_bin_with(Some("   "), Some(&main_exe), Some(&joined_path)),
            Some((exe_codex_uv.clone(), true))
        );

        // 2b. Helper inside Contents/Helpers finds ../MacOS/codex-uv as bundled=true, then falls back to uv.
        assert_eq!(
            resolve_uv_bin_with(None, Some(&helper_exe), Some(&joined_path)),
            Some((helper_dir.join("..").join("MacOS").join(BUNDLED_UV_BIN_NAME), true))
        );
        fs::remove_file(&exe_codex_uv).unwrap();
        assert_eq!(
            resolve_uv_bin_with(None, Some(&main_exe), Some(&joined_path)),
            Some((exe_uv.clone(), true))
        );
        assert_eq!(
            resolve_uv_bin_with(None, Some(&helper_exe), Some(&joined_path)),
            Some((helper_dir.join("..").join("MacOS").join(UV_BIN_NAME), true))
        );

        // 3. Falls back to PATH when no bundled uv exists and marks bundled=false.
        fs::remove_file(&exe_uv).unwrap();
        assert_eq!(
            resolve_uv_bin_with(None, Some(&main_exe), Some(&joined_path)),
            Some((path_uv, false))
        );

        // Missing everywhere -> None.
        assert_eq!(
            resolve_uv_bin_with(Some("/nonexistent/uv"), Some(&main_exe), None),
            None
        );

        // Smoke-check process-level wrapper compiles and runs cleanly.
        let _ = resolve_uv_bin();

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn resolve_bundled_python_archive_checks_all_locations_in_order() {
        let root = scratch_dir("resolve-archive");
        let env_file = root.join("explicit").join(PYTHON_ARCHIVE_FILENAME);
        let res_dir = root.join("resources-root");
        let res_file = res_dir.join(PYTHON_ARCHIVE_FILENAME);
        let exe_dir = root.join("bundle").join("Contents").join("MacOS");
        let exe_sibling = exe_dir.join(PYTHON_ARCHIVE_FILENAME);
        let exe_sub_res = exe_dir.join("resources").join(PYTHON_ARCHIVE_FILENAME);
        let mac_res = exe_dir.join("..").join("Resources").join(PYTHON_ARCHIVE_FILENAME);

        for p in [&env_file, &res_file, &exe_sibling, &exe_sub_res, &mac_res] {
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, b"archive").unwrap();
        }
        let exe = exe_dir.join("codex-desktop");

        assert_eq!(
            resolve_bundled_python_archive_with(
                Some(&format!(" {} ", env_file.display())),
                Some(&res_dir),
                Some(&exe),
            ),
            Some(env_file)
        );
        assert_eq!(
            resolve_bundled_python_archive_with(None, Some(&res_dir), Some(&exe)),
            Some(res_file.clone())
        );

        fs::remove_file(&res_file).unwrap();
        assert_eq!(
            resolve_bundled_python_archive_with(None, Some(&res_dir), Some(&exe)),
            Some(exe_sibling.clone())
        );

        fs::remove_file(&exe_sibling).unwrap();
        assert_eq!(
            resolve_bundled_python_archive_with(None, Some(&res_dir), Some(&exe)),
            Some(exe_sub_res.clone())
        );

        fs::remove_file(&exe_sub_res).unwrap();
        assert_eq!(
            resolve_bundled_python_archive_with(None, Some(&res_dir), Some(&exe)),
            Some(mac_res.clone())
        );

        fs::remove_file(&mac_res).unwrap();
        assert_eq!(
            resolve_bundled_python_archive_with(None, Some(&res_dir), Some(&exe)),
            None
        );

        // Linux .deb/.rpm FHS paths relative to /usr/bin/codex-desktop and AppImage $APPDIR paths.
        let linux_exe = root.join("usr").join("bin").join("codex-desktop");
        fs::create_dir_all(linux_exe.parent().unwrap()).unwrap();
        fs::write(&linux_exe, b"bin").unwrap();
        let deb_prod = root
            .join("usr")
            .join("lib")
            .join("Codex Desktop")
            .join(PYTHON_ARCHIVE_FILENAME);
        let deb_kebab = root
            .join("usr")
            .join("lib")
            .join("codex-desktop")
            .join("resources")
            .join(PYTHON_ARCHIVE_FILENAME);
        let share_res = root
            .join("usr")
            .join("share")
            .join("codex-desktop")
            .join(PYTHON_ARCHIVE_FILENAME);
        let appdir = root.join("appimage-mount");
        let appimage_res = appdir
            .join("usr")
            .join("lib")
            .join("Codex Desktop")
            .join(PYTHON_ARCHIVE_FILENAME);
        for p in [&deb_prod, &deb_kebab, &share_res, &appimage_res] {
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, b"archive").unwrap();
        }
        assert_eq!(
            resolve_bundled_python_archive_with_appdir(None, None, Some(&linux_exe), Some(&appdir)),
            Some(deb_prod.clone())
        );
        fs::remove_file(&deb_prod).unwrap();
        assert_eq!(
            resolve_bundled_python_archive_with_appdir(None, None, Some(&linux_exe), Some(&appdir)),
            Some(deb_kebab.clone())
        );
        fs::remove_file(&deb_kebab).unwrap();
        assert_eq!(
            resolve_bundled_python_archive_with_appdir(None, None, Some(&linux_exe), Some(&appdir)),
            Some(share_res.clone())
        );
        fs::remove_file(&share_res).unwrap();
        assert_eq!(
            resolve_bundled_python_archive_with_appdir(None, None, Some(&linux_exe), Some(&appdir)),
            Some(appimage_res)
        );

        let _ = resolve_bundled_python_archive(None);

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn find_python_in_dir_matches_direct_and_sorted_one_level_subdirs() {
        let root = scratch_dir("find-python");
        assert_eq!(find_python_in_dir(&root.join("missing")), None);
        assert_eq!(find_python_in_dir(&root), None);

        // One-level subdirectory scan is deterministic (lexicographical).
        let sub_b = root.join("b-release");
        let sub_a = root.join("a-release");
        let py_a = if cfg!(windows) {
            sub_a.join("python").join("python.exe")
        } else {
            sub_a.join("python").join("bin").join("python3")
        };
        let py_b = if cfg!(windows) {
            sub_b.join("python.exe")
        } else {
            sub_b.join("bin").join("python3")
        };
        fs::create_dir_all(py_a.parent().unwrap()).unwrap();
        fs::create_dir_all(py_b.parent().unwrap()).unwrap();
        fs::write(&py_b, "").unwrap();
        fs::write(&py_a, "").unwrap();
        assert_eq!(find_python_in_dir(&root), Some(py_a));

        // Direct candidate beats subdirectory scan.
        let direct = if cfg!(windows) {
            root.join("python").join("python.exe")
        } else {
            root.join("python").join("bin").join("python3")
        };
        fs::create_dir_all(direct.parent().unwrap()).unwrap();
        fs::write(&direct, "").unwrap();
        assert_eq!(find_python_in_dir(&root), Some(direct));

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn build_prepended_path_places_portable_dirs_first_and_deduplicates() {
        let root = scratch_dir("prepend-path");
        let venv_bin = root.join("runtime").join("venv").join("bin");
        let rt_bin = root.join("runtime").join("bin");
        let sys_bin = root.join("usr").join("bin");
        let local_bin = root.join("usr").join("local").join("bin");

        let existing = std::env::join_paths([&sys_bin, &venv_bin, &local_bin, &sys_bin]).unwrap();
        let merged = build_prepended_path(
            &[venv_bin.clone(), PathBuf::new(), rt_bin.clone(), venv_bin.clone()],
            Some(&existing),
        )
        .expect("merged PATH");

        let parts: Vec<PathBuf> = std::env::split_paths(&merged).collect();
        assert_eq!(parts, vec![venv_bin, rt_bin, sys_bin, local_bin]);
        assert_eq!(build_prepended_path(&[], None), None);
        assert_eq!(build_prepended_path(&[PathBuf::new()], Some(OsStr::new(""))), None);

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn strip_windows_verbatim_prefix_handles_drive_unc_and_non_verbatim_paths() {
        assert_eq!(
            strip_windows_verbatim_prefix_str(r"\\?\C:\Users\alice\codex\python.tar.gz").as_deref(),
            Some(r"C:\Users\alice\codex\python.tar.gz")
        );
        assert_eq!(
            strip_windows_verbatim_prefix_str(r"\\?\c:\").as_deref(),
            Some(r"c:\")
        );
        assert_eq!(
            strip_windows_verbatim_prefix_str(r"\\?\UNC\fileserver\share\codex\python.tar.gz")
                .as_deref(),
            Some(r"\\fileserver\share\codex\python.tar.gz")
        );
        assert_eq!(
            strip_windows_verbatim_prefix_str(r"\\?\unc\srv\sh").as_deref(),
            Some(r"\\srv\sh")
        );

        for unchanged in [
            "",
            r"C:\Users\alice\codex",
            r"\\server\share\file",
            r"\\?\Volume{12345678-1234-1234-1234-1234567890ab}\dir\file",
            r"\\?\UNC\",
            r"\\?\UNC\server",
            r"\\?\UNC\\share\file",
            "/tmp/codex/python-runtime.tar.gz",
        ] {
            assert_eq!(
                strip_windows_verbatim_prefix_str(unchanged),
                None,
                "for {unchanged:?}"
            );
        }

        let verbatim_drive = Path::new(r"\\?\C:\Program Files\Codex\python-runtime.tar.gz");
        let verbatim_unc = Path::new(r"\\?\UNC\fileserver\share\python-runtime.tar.gz");
        let unix_path = Path::new("/opt/codex/python-runtime.tar.gz");
        if cfg!(windows) {
            assert_eq!(
                strip_windows_verbatim_prefix(verbatim_drive),
                PathBuf::from(r"C:\Program Files\Codex\python-runtime.tar.gz")
            );
            assert_eq!(
                strip_windows_verbatim_prefix(verbatim_unc),
                PathBuf::from(r"\\fileserver\share\python-runtime.tar.gz")
            );
        } else {
            assert_eq!(strip_windows_verbatim_prefix(verbatim_drive), verbatim_drive);
            assert_eq!(strip_windows_verbatim_prefix(verbatim_unc), verbatim_unc);
        }
        assert_eq!(strip_windows_verbatim_prefix(unix_path), unix_path);
    }

    #[test]
    fn resolve_python_override_requires_existing_regular_file() {
        let root = scratch_dir("python-override");
        let bin_dir_a = root.join("custom-a").join("bin");
        let bin_dir_b = root.join("custom-b").join("bin");
        fs::create_dir_all(&bin_dir_a).unwrap();
        fs::create_dir_all(&bin_dir_b).unwrap();

        let py_a = bin_dir_a.join(PYTHON_BIN_NAME);
        let py_b = bin_dir_b.join(PYTHON_BIN_NAME);
        fs::write(&py_a, "py-a").unwrap();
        fs::write(&py_b, "py-b").unwrap();

        assert_eq!(
            resolve_python_override_with(
                Some(&format!("  {}  ", py_a.display())),
                Some(&py_b.to_string_lossy()),
            ),
            Some(py_a.clone())
        );
        assert_eq!(
            resolve_python_override_with(
                Some("   "),
                Some(&format!("  {}  ", py_b.display())),
            ),
            Some(py_b.clone())
        );
        assert_eq!(
            resolve_python_override_with(
                Some(&root.join("missing-python").to_string_lossy()),
                Some(&py_b.to_string_lossy()),
            ),
            Some(py_b.clone())
        );
        assert_eq!(
            resolve_python_override_with(
                Some(&bin_dir_a.to_string_lossy()),
                Some(&root.join("missing").to_string_lossy()),
            ),
            None
        );
        assert_eq!(resolve_python_override_with(None, None), None);

        let mut env = PythonRuntimeEnv {
            prepend_path_dirs: vec![root.join("venv").join("bin"), root.join("bin")],
            codex_python_bin: Some(root.join("venv").join("bin").join(PYTHON_BIN_NAME)),
            ..PythonRuntimeEnv::default()
        };
        apply_python_override_to_env(&mut env, Some(&py_b));
        assert_eq!(env.codex_python_bin, Some(py_b));
        assert_eq!(
            env.prepend_path_dirs,
            vec![bin_dir_b, root.join("venv").join("bin"), root.join("bin")]
        );

        let _ = resolve_python_override();
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn ensure_runtime_bin_uv_and_venv_aliases_work_cleanly() {
        let root = scratch_dir("uv-link-aliases");
        let src_dir = root.join("src");
        let dst_dir = root.join("runtime").join("bin");
        let venv_bin = root.join("runtime").join("venv").join("bin");
        fs::create_dir_all(&src_dir).unwrap();
        fs::create_dir_all(&venv_bin).unwrap();

        let src_uv = src_dir.join(UV_BIN_NAME);
        let dst_uv = dst_dir.join(UV_BIN_NAME);
        fs::write(&src_uv, b"#!/bin/sh\necho uv\n").unwrap();

        ensure_runtime_bin_uv(&src_uv, &dst_uv).unwrap();
        assert!(dst_uv.is_file());
        // Calling again when target == source or already synced is a benign no-op.
        ensure_runtime_bin_uv(&src_uv, &dst_uv).unwrap();
        ensure_runtime_bin_uv(&dst_uv, &dst_uv).unwrap();

        #[cfg(unix)]
        {
            if let Ok(cwd) = std::env::current_dir() {
                let cwd_canon = fs::canonicalize(&cwd).unwrap_or(cwd);
                let src_canon = fs::canonicalize(&src_uv).unwrap();
                let cwd_comps: Vec<_> = cwd_canon.components().collect();
                let src_comps: Vec<_> = src_canon.components().collect();
                let common = cwd_comps
                    .iter()
                    .zip(src_comps.iter())
                    .take_while(|(a, b)| a == b)
                    .count();
                let mut rel_uv = PathBuf::new();
                for _ in common..cwd_comps.len() {
                    rel_uv.push("..");
                }
                for comp in &src_comps[common..] {
                    rel_uv.push(comp.as_os_str());
                }
                assert!(rel_uv.is_relative());
                let rel_target = root.join("rel-runtime").join("bin").join(UV_BIN_NAME);
                ensure_runtime_bin_uv(&rel_uv, &rel_target).unwrap();
                let link_target = fs::read_link(&rel_target).expect("symlink created");
                assert!(
                    link_target.is_absolute(),
                    "relative uv symlink would break inside runtime/bin: {}",
                    link_target.display()
                );
                assert!(rel_target.is_file());
                assert_eq!(fs::read(&rel_target).unwrap(), b"#!/bin/sh\necho uv\n");
            }
        }

        // Verify copy path preserves modified() and tolerates PermissionDenied when len matches.
        let copy_dst = root.join("copy-runtime").join("bin").join(UV_BIN_NAME);
        fs::create_dir_all(copy_dst.parent().unwrap()).unwrap();
        ensure_runtime_bin_uv_copy(&src_uv, &copy_dst).unwrap();
        assert!(copy_dst.is_file());
        let src_meta = fs::metadata(&src_uv).unwrap();
        let dst_meta = fs::metadata(&copy_dst).unwrap();
        assert_eq!(src_meta.len(), dst_meta.len());
        assert!(mtimes_compatible(&src_meta, &dst_meta));
        ensure_runtime_bin_uv_copy(&src_uv, &copy_dst).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let copy_parent = copy_dst.parent().unwrap();
            // Force copy attempt by adjusting src mtime while keeping byte length equal,
            // then make target dir read-only to simulate locked/unwritable target.
            let old_time = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
            fs::OpenOptions::new()
                .write(true)
                .open(&src_uv)
                .unwrap()
                .set_modified(old_time)
                .unwrap();
            fs::set_permissions(copy_parent, fs::Permissions::from_mode(0o555)).unwrap();
            let same_len_res = ensure_runtime_bin_uv_copy(&src_uv, &copy_dst);
            fs::set_permissions(copy_parent, fs::Permissions::from_mode(0o755)).unwrap();
            if same_len_res.is_err() {
                // Only root ignores 0o555; non-root hits PermissionDenied and succeeds on matching len.
                panic!("expected matching-len PermissionDenied fallback to succeed: {same_len_res:?}");
            }

            // Different length must still fail when target replacement hits PermissionDenied.
            fs::write(&src_uv, b"different-length-uv-binary").unwrap();
            fs::set_permissions(copy_parent, fs::Permissions::from_mode(0o555)).unwrap();
            let diff_len_res = ensure_runtime_bin_uv_copy(&src_uv, &copy_dst);
            fs::set_permissions(copy_parent, fs::Permissions::from_mode(0o755)).unwrap();
            // If running as non-root, diff_len_res must be Err.
            if dir_permissions_enforced() {
                assert!(diff_len_res.is_err());
            }
        }

        // Check venv alias creation.
        let main_py = venv_bin.join(PYTHON_BIN_NAME);
        fs::write(&main_py, b"py").unwrap();
        ensure_venv_python_aliases(&venv_bin);
        if cfg!(windows) {
            assert!(venv_bin.join("python3.exe").is_file());
        } else {
            assert!(fs::symlink_metadata(venv_bin.join("python")).is_ok());
            assert!(fs::symlink_metadata(venv_bin.join("python3")).is_ok());
        }
        // Idempotent on second call.
        ensure_venv_python_aliases(&venv_bin);

        // Windows tar resolution helper smoke check.
        let fake_sysroot = root.join("fake-win");
        let fake_tar = fake_sysroot.join("System32").join("tar.exe");
        fs::create_dir_all(fake_tar.parent().unwrap()).unwrap();
        fs::write(&fake_tar, b"tar").unwrap();
        assert_eq!(
            resolve_tar_bin_with(fake_sysroot.to_str(), None),
            fake_tar
        );
        let win_tar_fallback = resolve_tar_bin_with(Some(""), None);
        assert!(win_tar_fallback.to_string_lossy().ends_with("tar.exe"));
        let _ = resolve_tar_bin();

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn ephemeral_bundle_paths_copy_and_strip_appdir_ld_library_path() {
        let appdir = Path::new("/tmp/codex-appimage-extract");
        assert!(is_ephemeral_bundle_path_with(
            Path::new("/tmp/.mount_CodexAbc/usr/bin/codex-uv"),
            None,
        ));
        assert!(is_ephemeral_bundle_path_with(
            Path::new("/tmp/appimage_extracted_abc/usr/bin/codex-uv"),
            None,
        ));
        assert!(is_ephemeral_bundle_path_with(
            Path::new("/tmp/codex-appimage-extract/usr/bin/codex-uv"),
            Some(appdir),
        ));
        assert!(is_ephemeral_bundle_path_with(
            Path::new("/private/var/folders/xx/yy/T/AppTranslocation/UUID/d/Codex Desktop.app/Contents/MacOS/codex-uv"),
            None,
        ));
        assert!(is_ephemeral_bundle_path_with(
            Path::new("/Volumes/Codex Desktop/Codex Desktop.app/Contents/MacOS/codex-uv"),
            None,
        ));
        assert!(!is_ephemeral_bundle_path_with(
            Path::new("/usr/bin/codex-uv"),
            Some(appdir),
        ));
        assert!(!is_ephemeral_bundle_path_with(
            Path::new("/Applications/Codex Desktop.app/Contents/MacOS/codex-uv"),
            Some(appdir),
        ));

        // Verify LD_LIBRARY_PATH filtering removes empty and $APPDIR entries while preserving others.
        let mount = Path::new("/tmp/.mount_Codex123/");
        let joined = std::env::join_paths([
            Path::new("/tmp/.mount_Codex123/usr/lib"),
            Path::new("/usr/local/lib"),
            Path::new("/tmp/.mount_Codex123"),
            Path::new("/opt/rocm/lib"),
        ])
        .unwrap();
        let stripped = strip_appdir_from_ld_library_path(&joined, mount).expect("remaining paths");
        let kept: Vec<PathBuf> = std::env::split_paths(&stripped).collect();
        assert_eq!(
            kept,
            vec![PathBuf::from("/usr/local/lib"), PathBuf::from("/opt/rocm/lib")]
        );
        let only_appdir = std::env::join_paths([
            Path::new("/tmp/.mount_Codex123/usr/lib"),
            Path::new("/tmp/.mount_Codex123/usr/lib/x86_64-linux-gnu"),
        ])
        .unwrap();
        assert_eq!(strip_appdir_from_ld_library_path(&only_appdir, mount), None);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let root = scratch_dir("ephemeral-copy");
            let mount_src = root.join(".mount_CodexTest").join("usr").join("bin");
            let persistent_src = root.join("opt").join("bin");
            let runtime_bin = root.join("runtime").join("bin");
            fs::create_dir_all(&mount_src).unwrap();
            fs::create_dir_all(&persistent_src).unwrap();
            fs::create_dir_all(&runtime_bin).unwrap();

            let eph_uv = mount_src.join(BUNDLED_UV_BIN_NAME);
            let perm_uv = persistent_src.join(BUNDLED_UV_BIN_NAME);
            let target_uv = runtime_bin.join(UV_BIN_NAME);
            fs::write(&eph_uv, b"#!/bin/sh\necho uv\n").unwrap();
            fs::write(&perm_uv, b"#!/bin/sh\necho uv-perm\n").unwrap();

            // Persistent source uses a symlink on Unix.
            ensure_runtime_bin_uv_with(&perm_uv, &target_uv, None).unwrap();
            assert!(
                fs::symlink_metadata(&target_uv)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
                "expected symlink for persistent bundle path"
            );

            // Upgrading to an ephemeral path (AppImage / AppTranslocation) must replace the symlink with an executable copy!
            ensure_runtime_bin_uv_with(&eph_uv, &target_uv, None).unwrap();
            let meta = fs::symlink_metadata(&target_uv).unwrap();
            assert!(
                !meta.file_type().is_symlink() && meta.is_file(),
                "expected real executable copy for ephemeral bundle path"
            );
            assert_ne!(meta.permissions().mode() & 0o111, 0);
            assert_eq!(fs::read(&target_uv).unwrap(), b"#!/bin/sh\necho uv\n");

            fs::remove_dir_all(&root).unwrap();
        }
    }

    #[cfg(unix)]
    fn dir_permissions_enforced() -> bool {
        let probe = scratch_dir("perm-probe");
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&probe, fs::Permissions::from_mode(0o555));
        let prevented = fs::write(probe.join("probe"), b"x").is_err();
        let _ = fs::set_permissions(&probe, fs::Permissions::from_mode(0o755));
        let _ = fs::remove_dir_all(&probe);
        prevented
    }

    #[test]
    fn extract_bundled_python_archive_extracts_atomically_and_handles_invalid_archives() {
        let root = scratch_dir("extract-archive");
        let staging = root.join("staging");
        let py_rel = if cfg!(windows) {
            staging.join("python").join("python.exe")
        } else {
            staging.join("python").join("bin").join("python3")
        };
        fs::create_dir_all(py_rel.parent().unwrap()).unwrap();
        fs::write(&py_rel, b"fake-python").unwrap();

        let archive = root.join(PYTHON_ARCHIVE_FILENAME);
        let tar_status = StdCommand::new(resolve_tar_bin())
            .arg("-czf")
            .arg(&archive)
            .arg("-C")
            .arg(&staging)
            .arg("python")
            .status()
            .expect("run tar to create fixture");
        assert!(tar_status.success(), "tar fixture creation failed");

        let target = root.join("runtime").join("python").join(BUNDLED_PYTHON_RELEASE);
        let extracted = extract_bundled_python_archive(&archive, &target).unwrap();
        assert!(extracted.is_file());
        assert_eq!(fs::read(&extracted).unwrap(), b"fake-python");

        // Stale/corrupt non-empty target directory without a Python binary is cleaned up before rename.
        let corrupt_target = root.join("runtime").join("python").join("corrupt-release");
        fs::create_dir_all(corrupt_target.join("partial")).unwrap();
        fs::write(corrupt_target.join("partial").join("junk.txt"), b"leftover").unwrap();
        let recovered = extract_bundled_python_archive(&archive, &corrupt_target).unwrap();
        assert!(recovered.is_file());
        assert!(!corrupt_target.join("partial").exists());

        // Second call returns cached interpreter immediately even if archive is gone.
        fs::remove_file(&archive).unwrap();
        let cached = extract_bundled_python_archive(&archive, &target).unwrap();
        assert_eq!(cached, extracted);

        // Archive without a Python binary fails and cleans up temp dir.
        let bad_staging = root.join("bad-staging");
        fs::create_dir_all(&bad_staging).unwrap();
        fs::write(bad_staging.join("readme.txt"), b"no python").unwrap();
        let bad_archive = root.join("bad.tar.gz");
        let bad_tar = StdCommand::new(resolve_tar_bin())
            .arg("-czf")
            .arg(&bad_archive)
            .arg("-C")
            .arg(&bad_staging)
            .arg("readme.txt")
            .status()
            .expect("run tar for bad archive");
        assert!(bad_tar.success());
        let bad_target = root.join("runtime").join("python").join("bad-release");
        assert!(extract_bundled_python_archive(&bad_archive, &bad_target).is_err());
        assert!(!bad_target.exists());

        for entry in fs::read_dir(root.join("runtime").join("python")).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            assert!(!name.starts_with(".extract-"), "leftover extract dir: {name}");
        }

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn runtime_stamp_roundtrips_and_rejects_corrupt_json() {
        let root = scratch_dir("runtime-stamp");
        let path = root.join("runtime").join(RUNTIME_STATE_FILENAME);
        assert_eq!(read_runtime_stamp(&path), None);

        let stamp = RuntimeStamp {
            doc_kit_version: DOC_KIT_VERSION.to_string(),
            python_release: BUNDLED_PYTHON_RELEASE.to_string(),
            doc_packages_ready: true,
        };
        write_runtime_stamp(&path, &stamp).unwrap();
        assert_eq!(read_runtime_stamp(&path), Some(stamp));

        // Supports extra fields, nested objects, whitespace, and snake_case keys.
        fs::write(
            &path,
            "{\n  \"extra\": {\"nested\": [1, 2, \"}\"]},\n  \"doc_kit_version\": \"v2\",\n  \"python_release\": \"py\\u0033\",\n  \"doc_packages_ready\": false\n}\n",
        )
        .unwrap();
        assert_eq!(
            read_runtime_stamp(&path),
            Some(RuntimeStamp {
                doc_kit_version: "v2".to_string(),
                python_release: "py3".to_string(),
                doc_packages_ready: false,
            })
        );

        // Missing or malformed JSON returns None.
        for bad in ["{", "[]", "{\"docKitVersion\":\"v1\"}", "{\"docKitVersion\":\"v1\",}"] {
            fs::write(&path, bad).unwrap();
            assert_eq!(read_runtime_stamp(&path), None, "for {bad:?}");
        }

        // Verify PythonRuntimeEnv default constructibility.
        let env = PythonRuntimeEnv::default();
        assert!(env.prepend_path_dirs.is_empty());
        assert_eq!(env.codex_uv_bin, None);
        assert_eq!(env.codex_python_bin, None);

        fs::remove_dir_all(&root).unwrap();
    }
}

#[cfg(all(test, not(python_runtime_standalone)))]
mod async_tests {
    use super::*;

    static TEST_ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    fn async_scratch_dir(name: &str) -> PathBuf {
        let seq = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "codex-pyrt-async-{}-{name}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    #[test]
    fn apply_python_runtime_env_prepends_path_and_never_sets_virtual_env() {
        let env = PythonRuntimeEnv {
            prepend_path_dirs: vec![
                PathBuf::from("/codex/runtime/venv/bin"),
                PathBuf::from("/codex/runtime/bin"),
            ],
            codex_uv_bin: Some(PathBuf::from("/codex/runtime/bin/uv")),
            codex_python_bin: Some(PathBuf::from("/codex/runtime/venv/bin/python3")),
            uv_python_install_dir: Some(PathBuf::from("/codex/runtime/python")),
            uv_cache_dir: Some(PathBuf::from("/codex/runtime/uv-cache")),
            uv_tool_dir: Some(PathBuf::from("/codex/runtime/uv-tools")),
        };

        let mut cmd = tokio::process::Command::new("codex");
        cmd.env_remove("CODEX_DESKTOP_PYTHON_BIN");
        cmd.env_remove("CODEX_PYTHON_BIN");
        cmd.env(
            "PATH",
            std::env::join_paths([Path::new("/usr/bin"), Path::new("/bin")]).unwrap(),
        );
        apply_python_runtime_env(&mut cmd, &env);

        let envs: std::collections::HashMap<String, String> = cmd
            .as_std()
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_str()?.to_string(), v?.to_str()?.to_string())))
            .collect();

        assert_eq!(
            envs.get("CODEX_UV_BIN").map(String::as_str),
            Some("/codex/runtime/bin/uv")
        );
        assert_eq!(
            envs.get("CODEX_PYTHON_BIN").map(String::as_str),
            Some("/codex/runtime/venv/bin/python3")
        );
        assert_eq!(
            envs.get("UV_PYTHON_INSTALL_DIR").map(String::as_str),
            Some("/codex/runtime/python")
        );
        assert_eq!(
            envs.get("UV_CACHE_DIR").map(String::as_str),
            Some("/codex/runtime/uv-cache")
        );
        assert_eq!(
            envs.get("UV_TOOL_DIR").map(String::as_str),
            Some("/codex/runtime/uv-tools")
        );
        assert_eq!(
            envs.get("UV_PYTHON_PREFERENCE").map(String::as_str),
            Some("managed")
        );
        assert!(!envs.contains_key("VIRTUAL_ENV"));
        assert!(cmd
            .as_std()
            .get_envs()
            .any(|(k, v)| k == "VIRTUAL_ENV" && v.is_none()));

        let path_parts: Vec<PathBuf> =
            std::env::split_paths(envs.get("PATH").expect("PATH set")).collect();
        assert_eq!(
            path_parts,
            vec![
                PathBuf::from("/codex/runtime/venv/bin"),
                PathBuf::from("/codex/runtime/bin"),
                PathBuf::from("/usr/bin"),
                PathBuf::from("/bin"),
            ]
        );
    }

    #[test]
    fn apply_python_runtime_env_strips_virtual_env_and_honors_python_override() {
        let root = async_scratch_dir("override-venv");
        let override_dir = root.join("custom-py").join("bin");
        fs::create_dir_all(&override_dir).unwrap();
        let override_py = override_dir.join(PYTHON_BIN_NAME);
        fs::write(&override_py, "custom-python").unwrap();

        let venv_bin = root.join("runtime").join("venv").join("bin");
        let rt_bin = root.join("runtime").join("bin");
        let sys_bin = root.join("sys").join("bin");
        let managed_py = venv_bin.join(PYTHON_BIN_NAME);
        let env = PythonRuntimeEnv {
            prepend_path_dirs: vec![venv_bin.clone(), rt_bin.clone()],
            codex_uv_bin: Some(rt_bin.join(UV_BIN_NAME)),
            codex_python_bin: Some(managed_py.clone()),
            uv_python_install_dir: Some(root.join("runtime").join("python")),
            uv_cache_dir: Some(root.join("runtime").join("uv-cache")),
            uv_tool_dir: Some(root.join("runtime").join("uv-tools")),
        };

        // Valid CODEX_PYTHON_BIN override prepends override_dir and preserves override_py.
        let mut cmd = tokio::process::Command::new("codex");
        cmd.env("VIRTUAL_ENV", "/some/active/venv");
        cmd.env("PYTHONHOME", "/some/appimage/usr");
        cmd.env_remove("CODEX_DESKTOP_PYTHON_BIN");
        cmd.env("CODEX_PYTHON_BIN", &override_py);
        cmd.env("PATH", std::env::join_paths([&sys_bin]).unwrap());
        #[cfg(target_os = "linux")]
        {
            cmd.env("APPDIR", "/tmp/.mount_Codex123");
            cmd.env(
                "LD_LIBRARY_PATH",
                "/tmp/.mount_Codex123/usr/lib:/opt/custom/lib:/tmp/.mount_Codex123/usr/lib/x86_64-linux-gnu",
            );
        }
        apply_python_runtime_env(&mut cmd, &env);

        assert!(cmd
            .as_std()
            .get_envs()
            .any(|(k, v)| k == "VIRTUAL_ENV" && v.is_none()));
        assert!(cmd
            .as_std()
            .get_envs()
            .any(|(k, v)| k == "PYTHONHOME" && v.is_none()));
        let envs: std::collections::HashMap<String, String> = cmd
            .as_std()
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_str()?.to_string(), v?.to_str()?.to_string())))
            .collect();
        assert!(!envs.contains_key("VIRTUAL_ENV"));
        assert!(!envs.contains_key("PYTHONHOME"));
        #[cfg(target_os = "linux")]
        assert_eq!(envs.get("LD_LIBRARY_PATH").map(String::as_str), Some("/opt/custom/lib"));
        assert_eq!(
            envs.get("CODEX_PYTHON_BIN").map(PathBuf::from).as_ref(),
            Some(&override_py)
        );
        let path_parts: Vec<PathBuf> =
            std::env::split_paths(envs.get("PATH").expect("PATH set")).collect();
        assert_eq!(path_parts, vec![override_dir, venv_bin.clone(), rt_bin.clone(), sys_bin.clone()]);

        // Invalid/nonexistent CODEX_PYTHON_BIN falls back to managed Python and still strips VIRTUAL_ENV/PYTHONHOME/APPDIR LD_LIBRARY_PATH.
        let missing_py = root.join("missing").join(PYTHON_BIN_NAME);
        let mut fallback_cmd = tokio::process::Command::new("codex");
        fallback_cmd.env("VIRTUAL_ENV", "/another/venv");
        fallback_cmd.env("PYTHONHOME", "/another/pythonhome");
        fallback_cmd.env_remove("CODEX_DESKTOP_PYTHON_BIN");
        fallback_cmd.env("CODEX_PYTHON_BIN", &missing_py);
        fallback_cmd.env("PATH", std::env::join_paths([&sys_bin]).unwrap());
        #[cfg(target_os = "linux")]
        {
            fallback_cmd.env("APPDIR", "/tmp/.mount_CodexOnly");
            fallback_cmd.env("LD_LIBRARY_PATH", "/tmp/.mount_CodexOnly/usr/lib");
        }
        apply_python_runtime_env(&mut fallback_cmd, &env);

        let fb_envs: std::collections::HashMap<String, String> = fallback_cmd
            .as_std()
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_str()?.to_string(), v?.to_str()?.to_string())))
            .collect();
        assert!(!fb_envs.contains_key("VIRTUAL_ENV"));
        assert!(!fb_envs.contains_key("PYTHONHOME"));
        #[cfg(target_os = "linux")]
        assert!(!fb_envs.contains_key("LD_LIBRARY_PATH"));
        assert_eq!(
            fb_envs.get("CODEX_PYTHON_BIN").map(PathBuf::from).as_ref(),
            Some(&managed_py)
        );
        let fb_path_parts: Vec<PathBuf> =
            std::env::split_paths(fb_envs.get("PATH").expect("PATH set")).collect();
        assert_eq!(fb_path_parts, vec![venv_bin, rt_bin, sys_bin]);

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn python_runtime_status_serializes_camel_case() {
        let status = PythonRuntimeStatus {
            ready: true,
            state: "ready".to_string(),
            uv_bin: Some("/tmp/uv".to_string()),
            uv_version: Some("0.14.0".to_string()),
            uv_bundled: true,
            python_bin: Some("/tmp/python3".to_string()),
            python_version: Some("3.12.16".to_string()),
            python_bundled: true,
            venv_dir: Some("/tmp/venv".to_string()),
            doc_packages_ready: true,
            doc_packages: PythonRuntimeStatus::default_doc_packages(),
            message: None,
        };
        let value = serde_json::to_value(&status).unwrap();
        assert_eq!(value["ready"], true);
        assert_eq!(value["state"], "ready");
        assert_eq!(value["uvBin"], "/tmp/uv");
        assert_eq!(value["uvVersion"], "0.14.0");
        assert_eq!(value["uvBundled"], true);
        assert_eq!(value["pythonBin"], "/tmp/python3");
        assert_eq!(value["pythonVersion"], "3.12.16");
        assert_eq!(value["pythonBundled"], true);
        assert_eq!(value["venvDir"], "/tmp/venv");
        assert_eq!(value["docPackagesReady"], true);
        assert!(value.get("uv_bin").is_none());
        assert!(value.get("doc_packages_ready").is_none());
    }

    #[tokio::test]
    async fn prepare_for_boot_without_codex_home_reports_not_ready() {
        let _env_guard = TEST_ENV_LOCK.lock().await;
        let mgr = PythonRuntimeManager::new();
        let (env, status) = mgr.prepare_for_boot(None).await;
        assert!(!status.ready);
        assert_eq!(env.codex_python_bin, None);
        assert_eq!(mgr.cached_codex_home(), None);
        assert!(status.message.is_some());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn prepare_for_boot_respects_disable_bg_install_flag() {
        use std::os::unix::fs::PermissionsExt;

        let _env_guard = TEST_ENV_LOCK.lock().await;
        let root = async_scratch_dir("bg-disabled");
        let codex_home = root.join("codex-home");
        let paths = RuntimePaths::for_codex_home(&codex_home);

        fs::create_dir_all(&paths.venv_bin_dir).unwrap();
        fs::write(&paths.venv_python, "#!/bin/sh\necho 'Python 3.12.16'\n").unwrap();
        fs::set_permissions(&paths.venv_python, fs::Permissions::from_mode(0o755)).unwrap();

        let mock_uv = root.join("mock-uv");
        fs::write(&mock_uv, "#!/bin/sh\necho 'uv 0.14.0'\n").unwrap();
        fs::set_permissions(&mock_uv, fs::Permissions::from_mode(0o755)).unwrap();

        let prev_uv = std::env::var_os("CODEX_DESKTOP_UV_BIN");
        let prev_bg = std::env::var_os("CODEX_DISABLE_PYTHON_BG_INSTALL");
        std::env::set_var("CODEX_DESKTOP_UV_BIN", &mock_uv);
        std::env::set_var("CODEX_DISABLE_PYTHON_BG_INSTALL", "1");

        let mgr = PythonRuntimeManager::new();
        // When venv does not exist and bg install is disabled with uv available, state is bundled_only.
        let unready_out =
            prepare_stage1_sync_with(Some(&codex_home.join("fresh")), Some((mock_uv.clone(), true)), None, true);
        assert!(!unready_out.status.ready);
        assert_eq!(unready_out.status.state, "bundled_only");

        let (env, status) = mgr.prepare_for_boot(Some(&codex_home)).await;
        assert!(status.ready);
        assert_eq!(status.state, "ready");
        assert!(!status.doc_packages_ready);
        assert!(status.message.is_some());
        assert_eq!(env.codex_python_bin.as_ref(), Some(&paths.venv_python));
        assert_eq!(mgr.cached_codex_home().as_deref(), Some(codex_home.as_path()));

        match prev_uv {
            Some(v) => std::env::set_var("CODEX_DESKTOP_UV_BIN", v),
            None => std::env::remove_var("CODEX_DESKTOP_UV_BIN"),
        }
        match prev_bg {
            Some(v) => std::env::set_var("CODEX_DISABLE_PYTHON_BG_INSTALL", v),
            None => std::env::remove_var("CODEX_DISABLE_PYTHON_BG_INSTALL"),
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn prepare_for_boot_runs_stage1_and_stage2_and_deduplicates_spawns() {
        use std::os::unix::fs::PermissionsExt;

        let _env_guard = TEST_ENV_LOCK.lock().await;
        let root = async_scratch_dir("boot-stages");
        let codex_home = root.join("codex-home");
        let paths = RuntimePaths::for_codex_home(&codex_home);

        // Pre-seed a working mock venv python and mock uv script.
        fs::create_dir_all(&paths.venv_bin_dir).unwrap();
        fs::write(&paths.venv_python, "#!/bin/sh\necho 'Python 3.12.16'\n").unwrap();
        fs::set_permissions(&paths.venv_python, fs::Permissions::from_mode(0o755)).unwrap();

        let mock_uv = root.join("mock-uv");
        let log_file = root.join("uv-invocations.log");
        fs::write(
            &mock_uv,
            format!(
                "#!/bin/sh\necho \"$@\" >> \"{}\"\nif [ \"$1\" = \"--version\" ]; then echo 'uv 0.14.0'; exit 0; fi\nif [ \"$1\" = \"pip\" ]; then sleep 0.15; exit 0; fi\nexit 0\n",
                log_file.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&mock_uv, fs::Permissions::from_mode(0o755)).unwrap();

        let prev_uv = std::env::var_os("CODEX_DESKTOP_UV_BIN");
        let prev_bg = std::env::var_os("CODEX_DISABLE_PYTHON_BG_INSTALL");
        std::env::set_var("CODEX_DESKTOP_UV_BIN", &mock_uv);
        std::env::remove_var("CODEX_DISABLE_PYTHON_BG_INSTALL");

        let mgr = PythonRuntimeManager::new();
        mgr.set_resource_dir(Some(root.clone()));

        let (env1, status1) = mgr.prepare_for_boot(Some(&codex_home)).await;
        assert!(status1.ready);
        assert_eq!(status1.state, "installing");
        assert!(!status1.doc_packages_ready);
        assert_eq!(env1.codex_python_bin.as_ref(), Some(&paths.venv_python));
        assert_eq!(
            env1.prepend_path_dirs,
            vec![paths.venv_bin_dir.clone(), paths.runtime_bin_dir.clone()]
        );

        // Duplicate call while Stage 2 holds op_lock returns "installing" without duplicate spawn.
        let (_, status2) = mgr.prepare_for_boot(Some(&codex_home)).await;
        assert_eq!(status2.state, "installing");
        assert!(status2.ready);

        // Wait for Stage 2 background task to complete.
        for _ in 0..40 {
            if mgr.status_snapshot().state == "ready" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let final_status = mgr.status_snapshot();
        assert!(final_status.ready, "status: {final_status:?}");
        assert_eq!(final_status.state, "ready");
        assert!(final_status.doc_packages_ready);
        assert_eq!(final_status.uv_version.as_deref(), Some("0.14.0"));
        assert_eq!(final_status.python_version.as_deref(), Some("3.12.16"));

        let stamp = read_runtime_stamp(&paths.state_file).expect("runtime-state.json written");
        assert!(stamp.doc_packages_ready);
        assert_eq!(stamp.doc_kit_version, DOC_KIT_VERSION);

        // Subsequent boot skips Stage 2 immediately.
        let (_, cached_status) = mgr.prepare_for_boot(Some(&codex_home)).await;
        assert_eq!(cached_status.state, "ready");
        assert!(cached_status.doc_packages_ready);

        // Verify pip install ran only once across the duplicate boot calls.
        let log_contents = fs::read_to_string(&log_file).unwrap_or_default();
        let pip_runs = log_contents
            .lines()
            .filter(|line| line.starts_with("pip install"))
            .count();
        assert_eq!(
            pip_runs, 1,
            "expected 1 pip install run, got:\n{log_contents}"
        );

        // Restore env.
        match prev_uv {
            Some(v) => std::env::set_var("CODEX_DESKTOP_UV_BIN", v),
            None => std::env::remove_var("CODEX_DESKTOP_UV_BIN"),
        }
        match prev_bg {
            Some(v) => std::env::set_var("CODEX_DISABLE_PYTHON_BG_INSTALL", v),
            None => std::env::remove_var("CODEX_DISABLE_PYTHON_BG_INSTALL"),
        }

        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn offline_pip_failure_preserves_ready_true_when_venv_python_exists() {
        use std::os::unix::fs::PermissionsExt;

        let _env_guard = TEST_ENV_LOCK.lock().await;
        let root = async_scratch_dir("offline-fail");
        let codex_home = root.join("codex-home");
        let paths = RuntimePaths::for_codex_home(&codex_home);

        fs::create_dir_all(&paths.bundled_python_dir).unwrap();
        let bundled_py = paths.bundled_python_dir.join("bin").join("python3");
        fs::create_dir_all(bundled_py.parent().unwrap()).unwrap();
        fs::write(&bundled_py, "#!/bin/sh\necho 'Python 3.12.16'\n").unwrap();
        fs::set_permissions(&bundled_py, fs::Permissions::from_mode(0o755)).unwrap();

        fs::create_dir_all(&paths.venv_bin_dir).unwrap();
        fs::write(&paths.venv_python, "#!/bin/sh\necho 'Python 3.12.16'\n").unwrap();
        fs::set_permissions(&paths.venv_python, fs::Permissions::from_mode(0o755)).unwrap();

        let failing_uv = root.join("failing-uv");
        fs::write(
            &failing_uv,
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'uv 0.14.0'; exit 0; fi\necho 'network unreachable' >&2\nexit 1\n",
        )
        .unwrap();
        fs::set_permissions(&failing_uv, fs::Permissions::from_mode(0o755)).unwrap();

        let prev_uv = std::env::var_os("CODEX_DESKTOP_UV_BIN");
        let prev_bg = std::env::var_os("CODEX_DISABLE_PYTHON_BG_INSTALL");
        std::env::set_var("CODEX_DESKTOP_UV_BIN", &failing_uv);
        std::env::remove_var("CODEX_DISABLE_PYTHON_BG_INSTALL");

        let mgr = PythonRuntimeManager::new();
        let (_, _) = mgr.prepare_for_boot(Some(&codex_home)).await;

        for _ in 0..40 {
            let st = mgr.status_snapshot();
            if st.state != "installing" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let st = mgr.status_snapshot();
        assert!(
            st.ready,
            "working venv must keep ready=true even when offline: {st:?}"
        );
        assert!(!st.doc_packages_ready);
        assert_eq!(st.state, "ready");
        assert!(st.message.as_deref().unwrap_or("").contains("network unreachable"));

        match prev_uv {
            Some(v) => std::env::set_var("CODEX_DESKTOP_UV_BIN", v),
            None => std::env::remove_var("CODEX_DESKTOP_UV_BIN"),
        }
        match prev_bg {
            Some(v) => std::env::set_var("CODEX_DISABLE_PYTHON_BG_INSTALL", v),
            None => std::env::remove_var("CODEX_DISABLE_PYTHON_BG_INSTALL"),
        }

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn ensure_main_caller_rejects_non_main_webviews() {
        assert!(ensure_main_caller("main").is_ok());
        assert!(ensure_main_caller("browser-pane-1").is_err());
        assert!(ensure_main_caller("").is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stage1_extracts_bundled_archive_and_falls_back_to_python_venv_without_uv() {
        use std::os::unix::fs::PermissionsExt;

        let root = async_scratch_dir("stage1-archive-no-uv");
        let codex_home = root.join("codex-home");
        let paths = RuntimePaths::for_codex_home(&codex_home);

        // Build a mock python-runtime.tar.gz whose python3 handles `-m venv --clear <dir>`.
        let staging = root.join("staging");
        let staged_py = staging.join("python").join("bin").join("python3");
        fs::create_dir_all(staged_py.parent().unwrap()).unwrap();
        fs::write(
            &staged_py,
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'Python 3.12.16'; exit 0; fi\nif [ \"$1\" = \"-m\" ] && [ \"$2\" = \"venv\" ]; then\n  target=\"$4\"\n  mkdir -p \"$target/bin\"\n  cat <<'PYEOF' > \"$target/bin/python3\"\n#!/bin/sh\necho 'Python 3.12.16'\nPYEOF\n  chmod 755 \"$target/bin/python3\"\n  exit 0\nfi\nexit 1\n",
        )
        .unwrap();
        fs::set_permissions(&staged_py, fs::Permissions::from_mode(0o755)).unwrap();

        let archive = root.join("res").join(PYTHON_ARCHIVE_FILENAME);
        fs::create_dir_all(archive.parent().unwrap()).unwrap();
        let tar_ok = StdCommand::new(resolve_tar_bin())
            .arg("-czf")
            .arg(&archive)
            .arg("-C")
            .arg(&staging)
            .arg("python")
            .status()
            .unwrap()
            .success();
        assert!(tar_ok);

        let output = prepare_stage1_sync_with(Some(&codex_home), None, Some(archive), false);

        assert!(output.status.ready, "status: {:?}", output.status);
        assert_eq!(output.status.state, "ready");
        assert!(output.status.python_bundled);
        assert!(!output.status.uv_bundled);
        assert_eq!(output.status.uv_bin, None);
        assert!(!output.status.doc_packages_ready);
        assert!(output.status.message.is_some());
        assert!(!output.needs_stage2);
        assert_eq!(output.env.codex_python_bin.as_ref(), Some(&paths.venv_python));
        assert!(paths.venv_bin_dir.join("python").exists());

        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn prepare_stage1_invalidates_stamp_and_rebuilds_venv_when_python_release_changes() {
        use std::os::unix::fs::PermissionsExt;

        let root = async_scratch_dir("release-invalidation");
        let codex_home = root.join("codex-home");
        let paths = RuntimePaths::for_codex_home(&codex_home);

        // Pre-seed an old venv and stamp from a previous bundled Python release.
        fs::create_dir_all(&paths.venv_bin_dir).unwrap();
        fs::write(&paths.venv_python, "#!/bin/sh\necho 'Python 3.12.0'\n").unwrap();
        fs::set_permissions(&paths.venv_python, fs::Permissions::from_mode(0o755)).unwrap();
        write_runtime_stamp(
            &paths.state_file,
            &RuntimeStamp {
                doc_kit_version: DOC_KIT_VERSION.to_string(),
                python_release: "cpython-3.12.0+old".to_string(),
                doc_packages_ready: true,
            },
        )
        .unwrap();

        let staging = root.join("staging");
        let staged_py = staging.join("python").join("bin").join("python3");
        fs::create_dir_all(staged_py.parent().unwrap()).unwrap();
        fs::write(
            &staged_py,
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'Python 3.12.16'; exit 0; fi\nif [ \"$1\" = \"-m\" ] && [ \"$2\" = \"venv\" ]; then\n  target=\"$4\"\n  mkdir -p \"$target/bin\"\n  cat <<'PYEOF' > \"$target/bin/python3\"\n#!/bin/sh\necho 'Python 3.12.16-rebuilt'\nPYEOF\n  chmod 755 \"$target/bin/python3\"\n  exit 0\nfi\nexit 1\n",
        )
        .unwrap();
        fs::set_permissions(&staged_py, fs::Permissions::from_mode(0o755)).unwrap();

        let archive = root.join("res").join(PYTHON_ARCHIVE_FILENAME);
        fs::create_dir_all(archive.parent().unwrap()).unwrap();
        let tar_ok = StdCommand::new(resolve_tar_bin())
            .arg("-czf")
            .arg(&archive)
            .arg("-C")
            .arg(&staging)
            .arg("python")
            .status()
            .unwrap()
            .success();
        assert!(tar_ok);

        let output =
            prepare_stage1_sync_with(Some(&codex_home), None, Some(archive.clone()), false);
        assert!(output.status.ready);
        assert!(
            !output.status.doc_packages_ready,
            "stale python_release stamp must force doc_packages_ready=false"
        );
        let rebuilt_script = fs::read_to_string(&paths.venv_python).unwrap();
        assert!(
            rebuilt_script.contains("3.12.16-rebuilt"),
            "expected rebuilt venv python, got:\n{rebuilt_script}"
        );
        let updated_stamp = read_runtime_stamp(&paths.state_file).unwrap();
        assert_eq!(updated_stamp.python_release, bundled_python_release_id());
        assert!(!updated_stamp.doc_packages_ready);

        // Once stamped with the current bundled_python_release_id() and doc_packages_ready=true,
        // subsequent Stage 1 does not rebuild the venv.
        write_runtime_stamp(
            &paths.state_file,
            &RuntimeStamp {
                doc_kit_version: DOC_KIT_VERSION.to_string(),
                python_release: bundled_python_release_id(),
                doc_packages_ready: true,
            },
        )
        .unwrap();
        fs::write(&paths.venv_python, "#!/bin/sh\necho 'Python 3.12.16-kept'\n").unwrap();
        fs::set_permissions(&paths.venv_python, fs::Permissions::from_mode(0o755)).unwrap();
        let cached_out = prepare_stage1_sync_with(Some(&codex_home), None, Some(archive), false);
        assert!(cached_out.status.doc_packages_ready);
        assert_eq!(cached_out.status.state, "ready");
        assert!(fs::read_to_string(&paths.venv_python)
            .unwrap()
            .contains("3.12.16-kept"));

        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn prepare_for_boot_timeout_transitions_to_installing_holds_lock_and_completes_cleanly() {
        use std::os::unix::fs::PermissionsExt;
        use std::sync::atomic::AtomicUsize;

        let _env_guard = TEST_ENV_LOCK.lock().await;
        let root = async_scratch_dir("boot-timeout-lock");
        let codex_home_no_venv = root.join("home-no-venv");
        let codex_home_with_venv = root.join("home-with-venv");
        let paths_with_venv = RuntimePaths::for_codex_home(&codex_home_with_venv);
        fs::create_dir_all(&paths_with_venv.venv_bin_dir).unwrap();
        fs::write(&paths_with_venv.venv_python, "#!/bin/sh\necho 'Python 3.12.16'\n").unwrap();
        fs::set_permissions(&paths_with_venv.venv_python, fs::Permissions::from_mode(0o755))
            .unwrap();

        // Case 1: without existing venv_python -> timeout transitions to installing (ready=false),
        // retry cannot overlap while op_lock is held inside spawn_blocking, and final status transitions to ready.
        let mgr = PythonRuntimeManager::new();
        let stage1_calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = stage1_calls.clone();
        let home_for_closure = codex_home_no_venv.clone();
        let (_, timeout_status) = mgr
            .prepare_for_boot_with(
                Some(&codex_home_no_venv),
                Duration::from_millis(30),
                move |_, _| {
                    calls_clone.fetch_add(1, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(160));
                    let paths = RuntimePaths::for_codex_home(&home_for_closure);
                    Stage1Output {
                        env: build_env_for_paths(&paths, None, true),
                        status: PythonRuntimeStatus {
                            ready: true,
                            state: "ready".to_string(),
                            uv_bin: None,
                            uv_version: None,
                            uv_bundled: false,
                            python_bin: Some(paths.venv_python.to_string_lossy().into_owned()),
                            python_version: Some("3.12.16".to_string()),
                            python_bundled: true,
                            venv_dir: Some(paths.venv_dir.to_string_lossy().into_owned()),
                            doc_packages_ready: true,
                            doc_packages: PythonRuntimeStatus::default_doc_packages(),
                            message: None,
                        },
                        paths: Some(paths),
                        effective_uv: None,
                        uv_bundled: false,
                        python_bundled: true,
                        needs_stage2: false,
                    }
                },
            )
            .await;

        assert!(!timeout_status.ready);
        assert_eq!(timeout_status.state, "installing");
        assert!(timeout_status
            .message
            .as_deref()
            .unwrap_or("")
            .contains("Installing"));

        // Retry while blocking Stage 1 still holds op_lock returns installing and does not overlap.
        let (_, retry_status) = mgr.prepare_for_boot(Some(&codex_home_no_venv)).await;
        assert_eq!(retry_status.state, "installing");
        assert_eq!(stage1_calls.load(Ordering::SeqCst), 1);

        // Wait for blocking Stage 1 to finish and update final status.
        for _ in 0..40 {
            if mgr.status_snapshot().state == "ready" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let done_status = mgr.status_snapshot();
        assert!(done_status.ready, "status: {done_status:?}");
        assert_eq!(done_status.state, "ready");
        assert_eq!(stage1_calls.load(Ordering::SeqCst), 1);
        assert!(
            mgr.op_lock.try_lock().is_ok(),
            "op_lock must be released after background Stage 1 completes"
        );

        // Case 2: with existing venv_python -> timeout preserves ready=true with state="installing".
        let mgr2 = PythonRuntimeManager::new();
        let (_, venv_timeout_status) = mgr2
            .prepare_for_boot_with(
                Some(&codex_home_with_venv),
                Duration::from_millis(30),
                move |_, _| {
                    std::thread::sleep(Duration::from_millis(120));
                    Stage1Output {
                        env: build_env_for_paths(&paths_with_venv, None, true),
                        status: PythonRuntimeStatus {
                            ready: true,
                            state: "ready".to_string(),
                            uv_bin: None,
                            uv_version: None,
                            uv_bundled: false,
                            python_bin: Some(
                                paths_with_venv.venv_python.to_string_lossy().into_owned(),
                            ),
                            python_version: Some("3.12.16".to_string()),
                            python_bundled: false,
                            venv_dir: Some(paths_with_venv.venv_dir.to_string_lossy().into_owned()),
                            doc_packages_ready: false,
                            doc_packages: PythonRuntimeStatus::default_doc_packages(),
                            message: None,
                        },
                        paths: Some(paths_with_venv),
                        effective_uv: None,
                        uv_bundled: false,
                        python_bundled: false,
                        needs_stage2: false,
                    }
                },
            )
            .await;
        assert!(venv_timeout_status.ready);
        assert_eq!(venv_timeout_status.state, "installing");

        for _ in 0..40 {
            if mgr2.status_snapshot().state == "ready" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(mgr2.status_snapshot().state, "ready");
        assert!(mgr2.status_snapshot().ready);

        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stage2_installs_python_creates_venv_and_installs_doc_kit_when_missing() {
        use std::os::unix::fs::PermissionsExt;

        let _env_guard = TEST_ENV_LOCK.lock().await;
        let root = async_scratch_dir("stage2-full");
        let codex_home = root.join("codex-home");
        let paths = RuntimePaths::for_codex_home(&codex_home);

        let mock_uv = root.join("mock-uv");
        let log_file = root.join("uv-full.log");
        fs::write(
            &mock_uv,
            format!(
                r#"#!/bin/sh
echo "$@" >> "{log}"
if [ "$1" = "--version" ]; then
  echo "uv 0.14.0"
  exit 0
fi
if [ "$1" = "python" ] && [ "$2" = "install" ]; then
  mkdir -p "{install_dir}/cpython-3.12.16/bin"
  cat <<'PYEOF' > "{install_dir}/cpython-3.12.16/bin/python3"
#!/bin/sh
echo "Python 3.12.16"
PYEOF
  chmod 755 "{install_dir}/cpython-3.12.16/bin/python3"
  exit 0
fi
if [ "$1" = "venv" ]; then
  mkdir -p "{venv_bin}"
  cat <<'PYEOF' > "{venv_py}"
#!/bin/sh
echo "Python 3.12.16"
PYEOF
  chmod 755 "{venv_py}"
  exit 0
fi
if [ "$1" = "pip" ] && [ "$2" = "install" ]; then
  exit 0
fi
exit 1
"#,
                log = log_file.display(),
                install_dir = paths.python_install_dir.display(),
                venv_bin = paths.venv_bin_dir.display(),
                venv_py = paths.venv_python.display(),
            ),
        )
        .unwrap();
        fs::set_permissions(&mock_uv, fs::Permissions::from_mode(0o755)).unwrap();

        let prev_uv = std::env::var_os("CODEX_DESKTOP_UV_BIN");
        let prev_bg = std::env::var_os("CODEX_DISABLE_PYTHON_BG_INSTALL");
        std::env::set_var("CODEX_DESKTOP_UV_BIN", &mock_uv);
        std::env::remove_var("CODEX_DISABLE_PYTHON_BG_INSTALL");

        let mgr = PythonRuntimeManager::new();
        let (env1, status1) = mgr.prepare_for_boot(Some(&codex_home)).await;
        assert!(!status1.ready);
        assert_eq!(status1.state, "installing");
        assert_eq!(env1.codex_python_bin, None);
        assert_eq!(
            env1.prepend_path_dirs,
            vec![paths.venv_bin_dir.clone(), paths.runtime_bin_dir.clone()]
        );

        for _ in 0..60 {
            if mgr.status_snapshot().state == "ready" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let final_st = mgr.status_snapshot();
        assert!(final_st.ready, "status: {final_st:?}");
        assert_eq!(final_st.state, "ready");
        assert!(final_st.doc_packages_ready);
        assert_eq!(final_st.python_version.as_deref(), Some("3.12.16"));
        assert!(paths.venv_bin_dir.join("python").exists());

        let log_text = fs::read_to_string(&log_file).unwrap();
        assert!(log_text.contains("python install 3.12 --install-dir"));
        assert!(log_text.contains("venv --python"));
        assert!(log_text.contains("--no-project --clear"));
        assert!(log_text.contains("pip install --python"));
        for pkg in DOC_KIT_PACKAGES {
            assert!(log_text.contains(pkg), "missing {pkg} in:\n{log_text}");
        }

        match prev_uv {
            Some(v) => std::env::set_var("CODEX_DESKTOP_UV_BIN", v),
            None => std::env::remove_var("CODEX_DESKTOP_UV_BIN"),
        }
        match prev_bg {
            Some(v) => std::env::set_var("CODEX_DISABLE_PYTHON_BG_INSTALL", v),
            None => std::env::remove_var("CODEX_DISABLE_PYTHON_BG_INSTALL"),
        }

        fs::remove_dir_all(&root).unwrap();
    }
}
