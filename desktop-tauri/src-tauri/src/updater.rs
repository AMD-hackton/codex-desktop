//! Dependency-free cross-platform Auto-Update engine for Codex Desktop.
//!
//! Fetches `release-manifest.json` (or falls back to the GitHub Releases API)
//! from `AMD-hackton/codex-desktop` using the system `curl` binary (`curl -q -K -`),
//! compares semver against `env!("CARGO_PKG_VERSION")`, downloads the matching
//! OS/architecture installer, verifies its FIPS 180-4 SHA-256 digest in pure Rust,
//! and launches or applies the update.
//!
//! Pure-`std` cryptography, semver comparison, URL/filename validation, and
//! platform asset selection live above `#[cfg(not(updater_standalone))]` so
//! `rustc --edition 2021 --test --cfg updater_standalone src/updater.rs` verifies
//! them without needing Tauri or WebKit headers.

use std::fmt;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

pub const DEFAULT_RELEASE_REPO: &str = "AMD-hackton/codex-desktop";
pub const DEFAULT_RELEASES_PAGE_URL: &str =
    "https://github.com/AMD-hackton/codex-desktop/releases";
pub const DEFAULT_MANIFEST_URL: &str =
    "https://github.com/AMD-hackton/codex-desktop/releases/latest/download/release-manifest.json";
pub const DEFAULT_GITHUB_API_LATEST_URL: &str =
    "https://api.github.com/repos/AMD-hackton/codex-desktop/releases/latest";
pub const UPDATES_DIR_NAME: &str = "updates";

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(updater_standalone), derive(serde::Serialize))]
#[cfg_attr(not(updater_standalone), serde(rename_all = "camelCase"))]
pub struct UpdaterError {
    pub code: &'static str,
    pub message: String,
}

impl UpdaterError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for UpdaterError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(updater_standalone), derive(serde::Serialize))]
#[cfg_attr(not(updater_standalone), serde(rename_all = "camelCase"))]
pub struct UpdaterLocalInfo {
    pub current_version: String,
    pub os: String,
    pub arch: String,
    pub running_app_image: Option<String>,
    pub release_repo: String,
    pub releases_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(updater_standalone), derive(serde::Serialize))]
#[cfg_attr(not(updater_standalone), serde(rename_all = "camelCase"))]
pub struct ReleaseAssetInfo {
    pub name: String,
    pub size: u64,
    pub sha256: String,
    pub download_url: String,
    pub platform_label: String,
    pub package_kind: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(updater_standalone), derive(serde::Serialize))]
#[cfg_attr(not(updater_standalone), serde(rename_all = "camelCase"))]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub tag: String,
    pub update_available: bool,
    pub prerelease: bool,
    pub published_at: Option<String>,
    pub codex_engine_tag: Option<String>,
    pub release_url: String,
    pub release_notes: Option<String>,
    pub recommended_asset: Option<ReleaseAssetInfo>,
    pub platform_assets: Vec<ReleaseAssetInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(updater_standalone), derive(serde::Serialize))]
#[cfg_attr(not(updater_standalone), serde(rename_all = "camelCase"))]
pub struct DownloadedUpdateInfo {
    pub file_path: String,
    pub file_name: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub verified: bool,
    pub cached: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(updater_standalone), derive(serde::Serialize))]
#[cfg_attr(not(updater_standalone), serde(rename_all = "camelCase"))]
pub struct InstallUpdateResult {
    pub action: String,
    pub launched: bool,
    pub file_path: String,
    pub message: String,
    pub command_hint: Option<String>,
}

// ---------------------------------------------------------------------------
// Pure-std FIPS 180-4 SHA-256
// ---------------------------------------------------------------------------

const SHA256_INIT: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

struct Sha256Hasher {
    state: [u32; 8],
    total_bytes: u64,
    block: [u8; 64],
    block_len: usize,
}

impl Sha256Hasher {
    fn new() -> Self {
        Self {
            state: SHA256_INIT,
            total_bytes: 0,
            block: [0u8; 64],
            block_len: 0,
        }
    }

    fn compress(state: &mut [u32; 8], chunk: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            let j = i * 4;
            w[i] = u32::from_be_bytes([chunk[j], chunk[j + 1], chunk[j + 2], chunk[j + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    fn update(&mut self, mut input: &[u8]) {
        if input.is_empty() {
            return;
        }
        self.total_bytes = self.total_bytes.saturating_add(input.len() as u64);

        if self.block_len > 0 {
            let take = (64 - self.block_len).min(input.len());
            self.block[self.block_len..self.block_len + take].copy_from_slice(&input[..take]);
            self.block_len += take;
            input = &input[take..];
            if self.block_len == 64 {
                let full = self.block;
                Self::compress(&mut self.state, &full);
                self.block_len = 0;
            }
        }

        while input.len() >= 64 {
            let mut full = [0u8; 64];
            full.copy_from_slice(&input[..64]);
            Self::compress(&mut self.state, &full);
            input = &input[64..];
        }

        if !input.is_empty() {
            self.block[..input.len()].copy_from_slice(input);
            self.block_len = input.len();
        }
    }

    fn finalize_hex(mut self) -> String {
        let bit_len = self.total_bytes.saturating_mul(8);
        self.block[self.block_len] = 0x80;
        self.block_len += 1;

        if self.block_len > 56 {
            self.block[self.block_len..64].fill(0);
            let full = self.block;
            Self::compress(&mut self.state, &full);
            self.block_len = 0;
        }

        self.block[self.block_len..56].fill(0);
        self.block[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let full = self.block;
        Self::compress(&mut self.state, &full);

        let mut hex = String::with_capacity(64);
        for word in self.state {
            use std::fmt::Write;
            let _ = write!(hex, "{word:08x}");
        }
        hex
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn sha256_bytes(data: &[u8]) -> String {
    let mut hasher = Sha256Hasher::new();
    hasher.update(data);
    hasher.finalize_hex()
}

pub fn sha256_reader(reader: &mut impl Read) -> Result<String, String> {
    let mut hasher = Sha256Hasher::new();
    let mut buf = [0u8; 65_536];
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|err| format!("failed reading stream for SHA-256: {err}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize_hex())
}

pub fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path)
        .map_err(|err| format!("failed opening {} for SHA-256: {err}", path.display()))?;
    sha256_reader(&mut file)
}

pub fn validate_sha256_hex(raw: &str) -> Result<String, UpdaterError> {
    let trimmed = raw.trim();
    let stripped = if trimmed
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("sha256:"))
    {
        trimmed[7..].trim()
    } else {
        trimmed
    };
    let lower = stripped.to_ascii_lowercase();
    if lower.len() != 64 || !lower.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(UpdaterError::new(
            "invalid_input",
            "expected a 64-character SHA-256 hex digest",
        ));
    }
    Ok(lower)
}

// ---------------------------------------------------------------------------
// Semver Parsing & Comparison
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedSemver {
    major: u64,
    minor: u64,
    patch: u64,
    prerelease: Vec<String>,
}

pub fn normalize_version_tag(raw: &str) -> String {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed)
        .trim()
        .to_string()
}

fn parse_semver(raw: &str) -> Option<ParsedSemver> {
    let norm = normalize_version_tag(raw);
    if norm.is_empty() {
        return None;
    }
    let without_build = norm.split('+').next().unwrap_or("");
    let (core, pre) = match without_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (without_build, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3 || parts.iter().any(|p| p.is_empty()) {
        return None;
    }
    let major = parts[0].parse::<u64>().ok()?;
    let minor = parts[1].parse::<u64>().ok()?;
    let patch = parts[2].parse::<u64>().ok()?;
    let prerelease = match pre {
        Some(raw_pre) if !raw_pre.trim().is_empty() => {
            raw_pre.split('.').map(|s| s.to_string()).collect()
        }
        Some(_) => return None,
        None => Vec::new(),
    };
    Some(ParsedSemver {
        major,
        minor,
        patch,
        prerelease,
    })
}

fn cmp_prerelease_id(a: &str, b: &str) -> std::cmp::Ordering {
    match (a.parse::<u64>(), b.parse::<u64>()) {
        (Ok(na), Ok(nb)) => na.cmp(&nb),
        (Ok(_), Err(_)) => std::cmp::Ordering::Less,
        (Err(_), Ok(_)) => std::cmp::Ordering::Greater,
        (Err(_), Err(_)) => a.cmp(b),
    }
}

pub fn is_newer_version(current: &str, candidate: &str) -> bool {
    let Some(cur) = parse_semver(current) else {
        return false;
    };
    let Some(cand) = parse_semver(candidate) else {
        return false;
    };

    let core_cmp = (cand.major, cand.minor, cand.patch).cmp(&(cur.major, cur.minor, cur.patch));
    if core_cmp != std::cmp::Ordering::Equal {
        return core_cmp == std::cmp::Ordering::Greater;
    }

    match (cur.prerelease.is_empty(), cand.prerelease.is_empty()) {
        // Equal core, non-prerelease > prerelease
        (false, true) => true,
        (true, _) => false,
        (false, false) => {
            let max_len = cur.prerelease.len().max(cand.prerelease.len());
            for idx in 0..max_len {
                match (cand.prerelease.get(idx), cur.prerelease.get(idx)) {
                    (Some(a), Some(b)) => {
                        let ord = cmp_prerelease_id(a, b);
                        if ord != std::cmp::Ordering::Equal {
                            return ord == std::cmp::Ordering::Greater;
                        }
                    }
                    (Some(_), None) => return true,
                    (None, Some(_)) => return false,
                    (None, None) => break,
                }
            }
            false
        }
    }
}

/// Returns `true` when `candidate` should be offered as an update for
/// `current`. Stable builds (versions without a `-` prerelease suffix) ignore
/// releases flagged `prerelease == true`.
#[cfg_attr(not(any(test, not(updater_standalone))), allow(dead_code))]
pub fn is_update_available(current: &str, candidate: &str, prerelease: bool) -> bool {
    let cur = normalize_version_tag(current);
    let cur_without_build = cur.split('+').next().unwrap_or("");
    let cand_is_prerelease =
        prerelease || parse_semver(candidate).is_some_and(|v| !v.prerelease.is_empty());
    if cand_is_prerelease && !cur_without_build.contains('-') {
        return false;
    }
    is_newer_version(&cur, candidate)
}

// ---------------------------------------------------------------------------
// URL, Asset Filename, & Platform Helpers
// ---------------------------------------------------------------------------

const TRUSTED_UPDATE_HOSTS: &[&str] = &[
    "github.com",
    "api.github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
];

fn is_loopback_host(host: &str) -> bool {
    let trimmed = host.trim().trim_end_matches('.');
    trimmed.eq_ignore_ascii_case("localhost") || trimmed == "127.0.0.1" || trimmed == "[::1]"
}

fn extract_url_host(raw: &str) -> Option<(bool, &str)> {
    let url = raw.trim();
    if url.is_empty() || url.chars().any(|ch| ch.is_whitespace() || ch.is_control()) {
        return None;
    }
    let lower = url.to_ascii_lowercase();
    let (secure, rest) = if lower.starts_with("https://") {
        (true, &url[8..])
    } else if lower.starts_with("http://") {
        (false, &url[7..])
    } else {
        return None;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let host = if authority.starts_with('[') {
        let end = authority.find(']')?;
        let after = &authority[end + 1..];
        if !after.is_empty() {
            let port_str = after.strip_prefix(':')?;
            if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
        }
        &authority[..=end]
    } else if let Some((h, port_str)) = authority.split_once(':') {
        if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        h
    } else {
        authority
    };
    if host.is_empty() {
        return None;
    }
    Some((secure, host))
}

fn is_trusted_update_host_with(host: &str, manifest_override_url: Option<&str>) -> bool {
    let normalized = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if normalized.is_empty() {
        return false;
    }
    if is_loopback_host(&normalized)
        || TRUSTED_UPDATE_HOSTS
            .iter()
            .any(|trusted| *trusted == normalized)
    {
        return true;
    }
    if let Some(override_url) = manifest_override_url {
        if let Some((_, override_host)) = extract_url_host(override_url) {
            let override_norm = override_host
                .trim()
                .trim_end_matches('.')
                .to_ascii_lowercase();
            if !override_norm.is_empty() && override_norm == normalized {
                return true;
            }
        }
    }
    false
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn is_trusted_update_host(host: &str) -> bool {
    let env_override = std::env::var("CODEX_DESKTOP_UPDATE_MANIFEST_URL").ok();
    is_trusted_update_host_with(host, env_override.as_deref())
}

fn validate_update_url_with(
    raw: &str,
    manifest_override_url: Option<&str>,
) -> Result<String, UpdaterError> {
    let url = raw.trim();
    if url.is_empty() {
        return Err(UpdaterError::new("invalid_input", "update URL is empty"));
    }
    if url.chars().any(|ch| ch.is_whitespace() || ch.is_control()) {
        return Err(UpdaterError::new(
            "invalid_input",
            "update URL contains whitespace or control characters",
        ));
    }
    let lower = url.to_ascii_lowercase();
    let (secure, rest) = if lower.starts_with("https://") {
        (true, &url[8..])
    } else if lower.starts_with("http://") {
        (false, &url[7..])
    } else {
        return Err(UpdaterError::new(
            "invalid_input",
            "update URL must use https://",
        ));
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err(UpdaterError::new(
            "invalid_input",
            "update URL needs a host and must not embed credentials",
        ));
    }
    let Some((_, host)) = extract_url_host(url) else {
        return Err(UpdaterError::new("invalid_input", "update URL has invalid host or port"));
    };
    if !secure && !is_loopback_host(host) {
        return Err(UpdaterError::new(
            "invalid_input",
            "update URL must use https:// (http:// is only allowed for loopback hosts)",
        ));
    }
    if !is_trusted_update_host_with(host, manifest_override_url) {
        return Err(UpdaterError::new(
            "invalid_input",
            format!("update URL host {host} is not in the trusted release host list"),
        ));
    }
    Ok(url.to_string())
}

pub fn validate_update_url(raw: &str) -> Result<String, UpdaterError> {
    let env_override = std::env::var("CODEX_DESKTOP_UPDATE_MANIFEST_URL").ok();
    validate_update_url_with(raw, env_override.as_deref())
}

pub fn sanitize_asset_filename(raw: &str) -> Result<String, UpdaterError> {
    if raw.is_empty() || raw == "." || raw == ".." {
        return Err(UpdaterError::new(
            "invalid_input",
            "installer filename is empty or invalid",
        ));
    }
    if raw.contains('/')
        || raw.contains('\\')
        || raw.contains("..")
        || raw.contains('\0')
        || raw.ends_with('.')
        || raw.ends_with(' ')
    {
        return Err(UpdaterError::new(
            "invalid_input",
            "installer filename contains forbidden path characters",
        ));
    }
    if !raw
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Err(UpdaterError::new(
            "invalid_input",
            "installer filename contains unsupported characters",
        ));
    }
    if classify_asset(raw).is_none() {
        return Err(UpdaterError::new(
            "invalid_input",
            "unsupported installer extension (expected .exe, .msi, .dmg, .AppImage, .deb, or .rpm)",
        ));
    }
    Ok(raw.to_string())
}

pub fn sanitize_tag_segment(raw: &str) -> Result<String, UpdaterError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains("..")
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Err(UpdaterError::new("invalid_input", "invalid release tag"));
    }
    Ok(trimmed.to_string())
}

pub fn curl_quote_arg(value: &str) -> Result<String, UpdaterError> {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            ch if ch.is_control() => {
                return Err(UpdaterError::new(
                    "invalid_input",
                    "curl parameter contains a control character",
                ));
            }
            ch => quoted.push(ch),
        }
    }
    quoted.push('"');
    Ok(quoted)
}

fn classify_windows_linux_arch(lower: &str, os_label: &str) -> (&'static str, &'static str) {
    if lower.contains("aarch64") || lower.contains("arm64") {
        let label = match os_label {
            "Windows" => "Windows arm64",
            _ => "Linux arm64",
        };
        ("aarch64", label)
    } else if lower.contains("x86_64") || lower.contains("x64") || lower.contains("amd64") {
        let label = match os_label {
            "Windows" => "Windows x64",
            _ => "Linux x64",
        };
        ("x86_64", label)
    } else if lower.contains("armv7")
        || lower.contains("armhf")
        || lower.contains("i686")
        || lower.contains("i386")
        || lower.contains("x86")
        || lower.contains("riscv64")
        || lower.contains("s390x")
        || lower.contains("ppc64")
    {
        let label = match os_label {
            "Windows" => "Windows (other arch)",
            _ => "Linux (other arch)",
        };
        ("unknown", label)
    } else {
        let label = match os_label {
            "Windows" => "Windows x64",
            _ => "Linux x64",
        };
        ("x86_64", label)
    }
}

pub fn classify_asset(
    name: &str,
) -> Option<(&'static str, &'static str, &'static str, &'static str)> {
    let lower = name.trim().to_ascii_lowercase();
    if lower.ends_with("-setup.exe") || lower.ends_with(".exe") {
        let (arch, label) = classify_windows_linux_arch(&lower, "Windows");
        return Some(("windows", arch, label, "NSIS installer (.exe)"));
    }
    if lower.ends_with(".msi") {
        let (arch, label) = classify_windows_linux_arch(&lower, "Windows");
        return Some(("windows", arch, label, "MSI installer (.msi)"));
    }
    if lower.ends_with(".dmg") {
        if lower.contains("aarch64") || lower.contains("arm64") {
            return Some(("macos", "aarch64", "macOS arm64", "Disk image (.dmg)"));
        }
        if lower.contains("x64") || lower.contains("x86_64") {
            return Some(("macos", "x86_64", "macOS x64", "Disk image (.dmg)"));
        }
        return Some(("macos", "any", "macOS", "Disk image (.dmg)"));
    }
    if lower.ends_with(".appimage") {
        let (arch, label) = classify_windows_linux_arch(&lower, "Linux");
        return Some(("linux", arch, label, "AppImage (.AppImage)"));
    }
    if lower.ends_with(".deb") {
        let (arch, label) = classify_windows_linux_arch(&lower, "Linux");
        return Some(("linux", arch, label, "Debian/Ubuntu (.deb)"));
    }
    if lower.ends_with(".rpm") {
        let (arch, label) = classify_windows_linux_arch(&lower, "Linux");
        return Some(("linux", arch, label, "Fedora/RHEL (.rpm)"));
    }
    None
}

fn asset_priority(
    asset: &ReleaseAssetInfo,
    os: &str,
    running_appimage: bool,
    prefer_deb: bool,
    prefer_rpm: bool,
) -> u8 {
    let lower = asset.name.to_ascii_lowercase();
    match os {
        "windows" => {
            if lower.ends_with("-setup.exe") {
                0
            } else if lower.ends_with(".exe") {
                1
            } else {
                2
            }
        }
        "macos" => 0,
        "linux" => {
            if running_appimage {
                if lower.ends_with(".appimage") {
                    0
                } else if lower.ends_with(".deb") {
                    1
                } else {
                    2
                }
            } else if prefer_deb {
                if lower.ends_with(".deb") {
                    0
                } else if lower.ends_with(".appimage") {
                    1
                } else {
                    2
                }
            } else if prefer_rpm {
                if lower.ends_with(".rpm") {
                    0
                } else if lower.ends_with(".appimage") {
                    1
                } else {
                    2
                }
            } else if lower.ends_with(".appimage") {
                0
            } else if lower.ends_with(".deb") {
                1
            } else {
                2
            }
        }
        _ => 10,
    }
}

pub fn select_assets_for_platform(
    os: &str,
    arch: &str,
    running_appimage: bool,
    prefer_deb: bool,
    prefer_rpm: bool,
    all: &[ReleaseAssetInfo],
) -> (Option<ReleaseAssetInfo>, Vec<ReleaseAssetInfo>) {
    let mut matching: Vec<ReleaseAssetInfo> = all
        .iter()
        .filter(|asset| {
            let Some((a_os, a_arch, _, _)) = classify_asset(&asset.name) else {
                return false;
            };
            if a_os != os {
                return false;
            }
            a_arch == arch || a_arch == "any"
        })
        .cloned()
        .collect();

    matching.sort_by(|a, b| {
        asset_priority(a, os, running_appimage, prefer_deb, prefer_rpm)
            .cmp(&asset_priority(b, os, running_appimage, prefer_deb, prefer_rpm))
            .then_with(|| a.name.cmp(&b.name))
    });

    let recommended = matching.first().cloned();
    (recommended, matching)
}

#[cfg_attr(updater_standalone, allow(dead_code))]
pub fn validate_running_appimage_path(raw: Option<&std::ffi::OsStr>) -> Option<PathBuf> {
    let value = raw.filter(|v| !v.is_empty())?;
    let path = PathBuf::from(value);
    let file_name = path.file_name()?.to_str()?;
    if !file_name.to_ascii_lowercase().ends_with(".appimage") {
        return None;
    }
    if !path.is_file() {
        return None;
    }
    Some(path)
}

#[cfg_attr(updater_standalone, allow(dead_code))]
pub fn resolve_updates_root() -> PathBuf {
    let codex_home = std::env::var_os("CODEX_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    if let Some(home) = codex_home {
        return home.join(UPDATES_DIR_NAME);
    }
    let user_home = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()))
        .map(PathBuf::from);
    if let Some(home) = user_home {
        let dot_codex = home.join(".codex");
        if dot_codex.is_dir() {
            return dot_codex.join(UPDATES_DIR_NAME);
        }
    }
    std::env::temp_dir().join("codex-desktop-updates")
}

#[cfg_attr(updater_standalone, allow(dead_code))]
pub fn ensure_private_dir(path: &Path) -> Result<(), UpdaterError> {
    fs::create_dir_all(path).map_err(|err| {
        UpdaterError::new(
            "io",
            format!("cannot create updates directory {}: {err}", path.display()),
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

#[cfg_attr(updater_standalone, allow(dead_code))]
pub fn manifest_base_dir_url(manifest_url: &str) -> Option<String> {
    let trimmed = manifest_url.trim().split(['?', '#']).next()?;
    let Some(scheme_sep) = trimmed.find("://") else {
        return None;
    };
    let after_scheme = scheme_sep + 3;
    let slash_idx = trimmed.rfind('/')?;
    if slash_idx <= after_scheme {
        return None;
    }
    Some(trimmed[..=slash_idx].to_string())
}

// ---------------------------------------------------------------------------
// Tauri Commands & Network / Installer Execution
// ---------------------------------------------------------------------------

#[cfg(not(updater_standalone))]
use serde_json::Value;
#[cfg(not(updater_standalone))]
use std::process::Stdio;
#[cfg(not(updater_standalone))]
use std::time::Duration;
#[cfg(not(updater_standalone))]
use tokio::io::AsyncWriteExt;
#[cfg(not(updater_standalone))]
use tokio::process::Command;

#[cfg(not(updater_standalone))]
fn detect_linux_package_prefs() -> (bool, bool, bool) {
    let running_appimage =
        validate_running_appimage_path(std::env::var_os("APPIMAGE").as_deref()).is_some();
    if running_appimage {
        return (true, false, false);
    }
    let has_dpkg = Path::new("/usr/bin/dpkg").is_file() || Path::new("/bin/dpkg").is_file();
    let has_rpm = Path::new("/usr/bin/rpm").is_file() || Path::new("/bin/rpm").is_file();
    if let Ok(os_release) = fs::read_to_string("/etc/os-release") {
        let lower = os_release.to_ascii_lowercase();
        if lower.contains("debian") || lower.contains("ubuntu") || has_dpkg {
            return (false, true, false);
        }
        if lower.contains("fedora")
            || lower.contains("rhel")
            || lower.contains("centos")
            || lower.contains("opensuse")
            || has_rpm
        {
            return (false, false, true);
        }
    }
    (false, has_dpkg, has_rpm)
}

#[cfg(not(updater_standalone))]
fn local_info_snapshot() -> UpdaterLocalInfo {
    UpdaterLocalInfo {
        current_version: normalize_version_tag(env!("CARGO_PKG_VERSION")),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        running_app_image: validate_running_appimage_path(std::env::var_os("APPIMAGE").as_deref())
            .map(|p| p.to_string_lossy().into_owned()),
        release_repo: DEFAULT_RELEASE_REPO.to_string(),
        releases_url: DEFAULT_RELEASES_PAGE_URL.to_string(),
    }
}

#[cfg(not(updater_standalone))]
fn split_curl_status(raw: &str) -> Option<(u16, &str)> {
    let trimmed = raw.trim_end_matches(['\r', '\n']);
    let idx = trimmed.rfind('\n')?;
    let status = trimmed[idx + 1..].trim().parse::<u16>().ok()?;
    Some((status, &trimmed[..idx]))
}

#[cfg(not(updater_standalone))]
async fn curl_get_text(url: &str, timeout_secs: u64) -> Result<(u16, String), UpdaterError> {
    let validated = validate_update_url(url)?;
    let proto = if validated.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("https://")) {
        "=https"
    } else {
        "=http"
    };
    let ua = format!("codex-desktop/{}", env!("CARGO_PKG_VERSION"));
    let config = format!(
        "url = {}\nlocation\nmax-redirs = 5\nconnect-timeout = 10\nmax-time = {}\nuser-agent = {}\nheader = \"Accept: application/vnd.github+json, application/json\"\n",
        curl_quote_arg(&validated)?,
        timeout_secs,
        curl_quote_arg(&ua)?
    );

    let mut command = Command::new("curl");
    command
        .args(["-q", "-sS", "--proto", proto, "-K", "-"])
        .args(["-w", "\n%{http_code}"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        command.creation_flags(0x0800_0000);
    }

    let mut child = command
        .spawn()
        .map_err(|err| UpdaterError::new("network", format!("cannot run curl: {err}")))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| UpdaterError::new("network", "curl stdin unavailable"))?;
    stdin
        .write_all(config.as_bytes())
        .await
        .map_err(|err| UpdaterError::new("network", format!("cannot configure curl: {err}")))?;
    drop(stdin);

    let output = tokio::time::timeout(Duration::from_secs(timeout_secs + 5), child.wait_with_output())
        .await
        .map_err(|_| UpdaterError::new("network", "update check timed out"))?
        .map_err(|err| UpdaterError::new("network", format!("curl failed: {err}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let msg = stderr
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("network request failed");
        return Err(UpdaterError::new("network", msg.to_string()));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let (status, body) = split_curl_status(&stdout)
        .ok_or_else(|| UpdaterError::new("bad_response", "update server returned no HTTP status"))?;
    Ok((status, body.to_string()))
}

#[cfg(not(updater_standalone))]
async fn curl_download_file(url: &str, dest: &Path) -> Result<(), UpdaterError> {
    let validated = validate_update_url(url)?;
    let proto = if validated.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("https://")) {
        "=https"
    } else {
        "=http"
    };
    let dest_str = dest
        .to_str()
        .ok_or_else(|| UpdaterError::new("io", "download path is not valid UTF-8"))?;
    let ua = format!("codex-desktop/{}", env!("CARGO_PKG_VERSION"));
    let config = format!(
        "url = {}\nlocation\nmax-redirs = 5\nfail\nconnect-timeout = 15\nmax-time = 600\nuser-agent = {}\noutput = {}\n",
        curl_quote_arg(&validated)?,
        curl_quote_arg(&ua)?,
        curl_quote_arg(dest_str)?
    );

    let mut command = Command::new("curl");
    command
        .args(["-q", "-sS", "--proto", proto, "-K", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        command.creation_flags(0x0800_0000);
    }

    let mut child = command
        .spawn()
        .map_err(|err| UpdaterError::new("network", format!("cannot run curl: {err}")))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| UpdaterError::new("network", "curl stdin unavailable"))?;
    stdin
        .write_all(config.as_bytes())
        .await
        .map_err(|err| UpdaterError::new("network", format!("cannot configure curl download: {err}")))?;
    drop(stdin);

    let output = tokio::time::timeout(Duration::from_secs(610), child.wait_with_output())
        .await
        .map_err(|_| UpdaterError::new("network", "update download timed out"))?
        .map_err(|err| UpdaterError::new("network", format!("curl download failed: {err}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let msg = stderr
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("installer download failed");
        return Err(UpdaterError::new("network", msg.to_string()));
    }
    Ok(())
}

#[cfg(not(updater_standalone))]
fn parse_release_manifest_json(
    body: &str,
    explicit_manifest_url: Option<&str>,
) -> Result<UpdateCheckResult, UpdaterError> {
    let val: Value = serde_json::from_str(body)
        .map_err(|err| UpdaterError::new("bad_response", format!("invalid manifest JSON: {err}")))?;
    let obj = val
        .as_object()
        .ok_or_else(|| UpdaterError::new("bad_response", "manifest root is not an object"))?;

    let raw_tag = obj
        .get("tag")
        .or_else(|| obj.get("tag_name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| UpdaterError::new("bad_response", "manifest missing release tag"))?;
    let tag = raw_tag.to_string();
    let latest_version = normalize_version_tag(&tag);
    let current_version = normalize_version_tag(env!("CARGO_PKG_VERSION"));
    let prerelease = obj
        .get("prerelease")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let update_available = is_update_available(&current_version, &latest_version, prerelease);
    let published_at = obj
        .get("generated_at")
        .or_else(|| obj.get("published_at"))
        .and_then(Value::as_str)
        .map(|s| s.to_string());
    let codex_engine_tag = obj
        .get("codex_engine_tag")
        .and_then(Value::as_str)
        .map(|s| s.to_string());
    let release_url = obj
        .get("release_url")
        .and_then(Value::as_str)
        .filter(|url| validate_update_url(url).is_ok())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("{DEFAULT_RELEASES_PAGE_URL}/tag/{tag}"));
    let release_notes = obj
        .get("release_notes")
        .or_else(|| obj.get("body"))
        .and_then(Value::as_str)
        .map(|s| s.to_string());

    let explicit_base = explicit_manifest_url
        .as_deref()
        .map(str::trim)
        .filter(|u| !u.is_empty() && validate_update_url(u).is_ok())
        .and_then(manifest_base_dir_url);

    let raw_artifacts = obj
        .get("artifacts")
        .and_then(Value::as_array)
        .ok_or_else(|| UpdaterError::new("bad_response", "manifest missing artifacts list"))?;

    let mut all_assets = Vec::new();
    for entry in raw_artifacts {
        let Some(rec) = entry.as_object() else {
            continue;
        };
        let Some(raw_name) = rec.get("name").and_then(Value::as_str) else {
            continue;
        };
        let Ok(name) = sanitize_asset_filename(raw_name) else {
            continue;
        };
        let Some((_, _, platform_label, package_kind)) = classify_asset(&name) else {
            continue;
        };
        let Some(raw_sha) = rec.get("sha256").and_then(Value::as_str) else {
            continue;
        };
        let Ok(sha256) = validate_sha256_hex(raw_sha) else {
            continue;
        };
        let size = rec.get("size").and_then(Value::as_u64).unwrap_or(0);
        let default_url = if let Some(ref base_dir) = explicit_base {
            format!("{base_dir}{name}")
        } else {
            format!("{DEFAULT_RELEASES_PAGE_URL}/download/{tag}/{name}")
        };
        let download_url = rec
            .get("download_url")
            .or_else(|| rec.get("browser_download_url"))
            .and_then(Value::as_str)
            .filter(|u| validate_update_url(u).is_ok())
            .map(|s| s.to_string())
            .unwrap_or(default_url);

        all_assets.push(ReleaseAssetInfo {
            name,
            size,
            sha256,
            download_url,
            platform_label: platform_label.to_string(),
            package_kind: package_kind.to_string(),
        });
    }

    let (running_appimage, prefer_deb, prefer_rpm) = if std::env::consts::OS == "linux" {
        detect_linux_package_prefs()
    } else {
        (false, false, false)
    };
    let (recommended_asset, platform_assets) = select_assets_for_platform(
        std::env::consts::OS,
        std::env::consts::ARCH,
        running_appimage,
        prefer_deb,
        prefer_rpm,
        &all_assets,
    );

    Ok(UpdateCheckResult {
        current_version,
        latest_version,
        tag,
        update_available,
        prerelease,
        published_at,
        codex_engine_tag,
        release_url,
        release_notes,
        recommended_asset,
        platform_assets,
    })
}

#[cfg(not(updater_standalone))]
fn parse_github_release_json(body: &str) -> Result<UpdateCheckResult, UpdaterError> {
    let val: Value = serde_json::from_str(body)
        .map_err(|err| UpdaterError::new("bad_response", format!("invalid GitHub release JSON: {err}")))?;
    let obj = val
        .as_object()
        .ok_or_else(|| UpdaterError::new("bad_response", "release JSON is not an object"))?;

    let tag = obj
        .get("tag_name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| UpdaterError::new("bad_response", "release JSON missing tag_name"))?
        .to_string();
    let latest_version = normalize_version_tag(&tag);
    let current_version = normalize_version_tag(env!("CARGO_PKG_VERSION"));
    let prerelease = obj
        .get("prerelease")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let update_available = is_update_available(&current_version, &latest_version, prerelease);
    let published_at = obj
        .get("published_at")
        .and_then(Value::as_str)
        .map(|s| s.to_string());
    let release_url = obj
        .get("html_url")
        .and_then(Value::as_str)
        .filter(|u| validate_update_url(u).is_ok())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("{DEFAULT_RELEASES_PAGE_URL}/tag/{tag}"));
    let release_notes = obj
        .get("body")
        .and_then(Value::as_str)
        .map(|s| s.to_string());

    let raw_assets = obj
        .get("assets")
        .and_then(Value::as_array)
        .ok_or_else(|| UpdaterError::new("bad_response", "release JSON missing assets array"))?;

    let mut all_assets = Vec::new();
    for entry in raw_assets {
        let Some(rec) = entry.as_object() else {
            continue;
        };
        let Some(raw_name) = rec.get("name").and_then(Value::as_str) else {
            continue;
        };
        let Ok(name) = sanitize_asset_filename(raw_name) else {
            continue;
        };
        let Some((_, _, platform_label, package_kind)) = classify_asset(&name) else {
            continue;
        };
        let Some(raw_digest) = rec.get("digest").and_then(Value::as_str) else {
            continue;
        };
        let Ok(sha256) = validate_sha256_hex(raw_digest) else {
            continue;
        };
        let size = rec.get("size").and_then(Value::as_u64).unwrap_or(0);
        let Some(raw_url) = rec.get("browser_download_url").and_then(Value::as_str) else {
            continue;
        };
        let Ok(download_url) = validate_update_url(raw_url) else {
            continue;
        };

        all_assets.push(ReleaseAssetInfo {
            name,
            size,
            sha256,
            download_url,
            platform_label: platform_label.to_string(),
            package_kind: package_kind.to_string(),
        });
    }

    let (running_appimage, prefer_deb, prefer_rpm) = if std::env::consts::OS == "linux" {
        detect_linux_package_prefs()
    } else {
        (false, false, false)
    };
    let (recommended_asset, platform_assets) = select_assets_for_platform(
        std::env::consts::OS,
        std::env::consts::ARCH,
        running_appimage,
        prefer_deb,
        prefer_rpm,
        &all_assets,
    );

    Ok(UpdateCheckResult {
        current_version,
        latest_version,
        tag,
        update_available,
        prerelease,
        published_at,
        codex_engine_tag: None,
        release_url,
        release_notes,
        recommended_asset,
        platform_assets,
    })
}

#[cfg(not(updater_standalone))]
#[tauri::command]
pub fn desktop_updater_info() -> UpdaterLocalInfo {
    local_info_snapshot()
}

#[cfg(not(updater_standalone))]
fn ensure_main_caller(caller: &tauri::Webview) -> Result<(), UpdaterError> {
    if caller.label() != "main" {
        return Err(UpdaterError::new(
            "forbidden",
            "updater command may only be invoked from main",
        ));
    }
    Ok(())
}

#[cfg(not(updater_standalone))]
#[tauri::command]
pub async fn desktop_updater_check(
    caller: tauri::Webview,
    manifest_url: Option<String>,
) -> Result<UpdateCheckResult, UpdaterError> {
    ensure_main_caller(&caller)?;
    let explicit = manifest_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let env_override = std::env::var("CODEX_DESKTOP_UPDATE_MANIFEST_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let override_url = explicit.or(env_override);
    let using_default = override_url.is_none();
    let target_url = override_url
        .as_deref()
        .unwrap_or(DEFAULT_MANIFEST_URL);

    let (status, body) = curl_get_text(target_url, 25).await?;
    if status == 404 && using_default {
        let (api_status, api_body) = curl_get_text(DEFAULT_GITHUB_API_LATEST_URL, 25).await?;
        if !(200..300).contains(&api_status) {
            return Err(UpdaterError::new(
                "bad_response",
                format!("GitHub releases API returned HTTP {api_status}"),
            ));
        }
        return parse_github_release_json(&api_body);
    }
    if !(200..300).contains(&status) {
        return Err(UpdaterError::new(
            "bad_response",
            format!("update manifest check returned HTTP {status}"),
        ));
    }
    parse_release_manifest_json(&body, override_url.as_deref())
}

#[cfg(not(updater_standalone))]
#[tauri::command]
pub async fn desktop_updater_download(
    caller: tauri::Webview,
    asset_name: String,
    download_url: String,
    expected_sha256: String,
    tag: String,
) -> Result<DownloadedUpdateInfo, UpdaterError> {
    ensure_main_caller(&caller)?;
    let clean_name = sanitize_asset_filename(&asset_name)?;
    let clean_url = validate_update_url(&download_url)?;
    let expected_hex = validate_sha256_hex(&expected_sha256)?;
    let clean_tag = sanitize_tag_segment(&tag)?;

    let updates_root = resolve_updates_root();
    ensure_private_dir(&updates_root)?;
    let tag_dir = updates_root.join(&clean_tag);
    ensure_private_dir(&tag_dir)?;

    let final_path = tag_dir.join(&clean_name);
    if final_path.is_file() {
        let cached_path = final_path.clone();
        let cached_check = tokio::task::spawn_blocking(move || sha256_file(&cached_path))
            .await
            .map_err(|err| UpdaterError::new("io", format!("hash task failed: {err}")))?;
        if let Ok(actual) = cached_check {
            if actual == expected_hex {
                let size_bytes = fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0);
                return Ok(DownloadedUpdateInfo {
                    file_path: final_path.to_string_lossy().into_owned(),
                    file_name: clean_name,
                    sha256: actual,
                    size_bytes,
                    verified: true,
                    cached: true,
                });
            }
        }
        let _ = fs::remove_file(&final_path);
    }

    let part_path = tag_dir.join(format!("{clean_name}.part"));
    let _ = fs::remove_file(&part_path);

    if let Err(err) = curl_download_file(&clean_url, &part_path).await {
        let _ = fs::remove_file(&part_path);
        return Err(err);
    }

    let hash_path = part_path.clone();
    let actual_hex = tokio::task::spawn_blocking(move || sha256_file(&hash_path))
        .await
        .map_err(|err| UpdaterError::new("io", format!("SHA-256 verification task failed: {err}")))?
        .map_err(|err| UpdaterError::new("io", err))?;

    if actual_hex != expected_hex {
        let _ = fs::remove_file(&part_path);
        return Err(UpdaterError::new(
            "checksum_mismatch",
            format!(
                "SHA-256 mismatch for {clean_name}: expected {expected_hex}, got {actual_hex}"
            ),
        ));
    }

    fs::rename(&part_path, &final_path).map_err(|err| {
        let _ = fs::remove_file(&part_path);
        UpdaterError::new("io", format!("failed to finalize download: {err}"))
    })?;

    #[cfg(unix)]
    if clean_name.to_ascii_lowercase().ends_with(".appimage") {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&final_path, fs::Permissions::from_mode(0o755));
    }

    let size_bytes = fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0);
    Ok(DownloadedUpdateInfo {
        file_path: final_path.to_string_lossy().into_owned(),
        file_name: clean_name,
        sha256: actual_hex,
        size_bytes,
        verified: true,
        cached: false,
    })
}

#[cfg(not(updater_standalone))]
#[tauri::command]
pub async fn desktop_updater_install(
    caller: tauri::Webview,
    app: tauri::AppHandle,
    file_path: String,
    expected_sha256: String,
) -> Result<InstallUpdateResult, UpdaterError> {
    ensure_main_caller(&caller)?;
    let expected_hex = validate_sha256_hex(&expected_sha256)?;
    let updates_root = resolve_updates_root();
    ensure_private_dir(&updates_root)?;
    let canonical_root = updates_root.canonicalize().map_err(|err| {
        UpdaterError::new("io", format!("cannot resolve updates directory: {err}"))
    })?;
    let resolved = PathBuf::from(file_path.trim()).canonicalize().map_err(|err| {
        UpdaterError::new("io", format!("downloaded update not found: {err}"))
    })?;
    if !resolved.starts_with(&canonical_root) {
        return Err(UpdaterError::new(
            "invalid_input",
            "refusing to install a file outside the updates directory",
        ));
    }
    if !resolved.is_file() {
        return Err(UpdaterError::new(
            "io",
            "update installer path is not a regular file",
        ));
    }
    let file_name = resolved
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| UpdaterError::new("invalid_input", "invalid installer filename"))?;
    let clean_name = sanitize_asset_filename(file_name)?;

    let verify_path = resolved.clone();
    let actual_hex = tokio::task::spawn_blocking(move || sha256_file(&verify_path))
        .await
        .map_err(|err| UpdaterError::new("io", format!("SHA-256 re-verification failed: {err}")))?
        .map_err(|err| UpdaterError::new("io", err))?;
    if actual_hex != expected_hex {
        return Err(UpdaterError::new(
            "checksum_mismatch",
            format!("installer SHA-256 mismatch before install: expected {expected_hex}, got {actual_hex}"),
        ));
    }

    let display_path = resolved.to_string_lossy().into_owned();

    #[cfg(target_os = "windows")]
    {
        let _ = &clean_name;
        crate::open_resolved_windows(&resolved)
            .map_err(|err| UpdaterError::new("install_failed", err))?;
        let app_handle = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(400)).await;
            crate::tray::request_app_exit(&app_handle);
        });
        return Ok(InstallUpdateResult {
            action: "launched_installer".to_string(),
            launched: true,
            file_path: display_path,
            message: "Installer launched. Codex Desktop will close so setup can finish."
                .to_string(),
            command_hint: None,
        });
    }

    #[cfg(target_os = "macos")]
    {
        let _ = (&app, &clean_name);
        let child = std::process::Command::new("open")
            .arg("--")
            .arg(&resolved)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|err| {
                UpdaterError::new("install_failed", format!("cannot open disk image: {err}"))
            })?;
        std::thread::spawn(move || {
            let mut c = child;
            let _ = c.wait();
        });
        return Ok(InstallUpdateResult {
            action: "mounted_dmg".to_string(),
            launched: true,
            file_path: display_path,
            message:
                "Disk image mounted. Drag Codex Desktop.app to Applications to complete updating."
                    .to_string(),
            command_hint: Some("xattr -cr \"/Applications/Codex Desktop.app\"".to_string()),
        });
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let lower = clean_name.to_ascii_lowercase();
        if lower.ends_with(".appimage") {
            if let Some(target) =
                validate_running_appimage_path(std::env::var_os("APPIMAGE").as_deref())
            {
                let staged = target.with_extension("AppImage.new");
                if fs::copy(&resolved, &staged).is_ok() {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(&staged, fs::Permissions::from_mode(0o755));
                    if fs::rename(&staged, &target).is_ok() {
                        let child = std::process::Command::new(&target)
                            .stdin(Stdio::null())
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .spawn()
                            .map_err(|err| {
                                UpdaterError::new(
                                    "install_failed",
                                    format!("updated AppImage but failed to relaunch: {err}"),
                                )
                            })?;
                        std::thread::spawn(move || {
                            let mut c = child;
                            let _ = c.wait();
                        });
                        let app_handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(350)).await;
                            crate::tray::request_app_exit(&app_handle);
                        });
                        return Ok(InstallUpdateResult {
                            action: "replaced_appimage".to_string(),
                            launched: true,
                            file_path: target.to_string_lossy().into_owned(),
                            message: "AppImage updated and relaunched.".to_string(),
                            command_hint: None,
                        });
                    }
                }
                let _ = fs::remove_file(&staged);
            }

            let launched = std::process::Command::new(&resolved)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map(|child| {
                    std::thread::spawn(move || {
                        let mut c = child;
                        let _ = c.wait();
                    });
                })
                .is_ok();
            let _ = &app;
            return Ok(InstallUpdateResult {
                action: "launched_appimage".to_string(),
                launched,
                file_path: display_path.clone(),
                message: if launched {
                    "Verified AppImage update launched.".to_string()
                } else {
                    "Verified AppImage update downloaded. Run the command below to launch it."
                        .to_string()
                },
                command_hint: Some(format!("\"{display_path}\"")),
            });
        }

        let command_hint = if lower.ends_with(".deb") {
            Some(format!("sudo apt install \"{display_path}\""))
        } else if lower.ends_with(".rpm") {
            Some(format!("sudo dnf install \"{display_path}\""))
        } else {
            None
        };

        let launched = std::process::Command::new("xdg-open")
            .arg(&resolved)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map(|child| {
                std::thread::spawn(move || {
                    let mut c = child;
                    let _ = c.wait();
                });
            })
            .is_ok();
        let _ = &app;
        return Ok(InstallUpdateResult {
            action: "opened_package".to_string(),
            launched,
            file_path: display_path,
            message: if launched {
                "Verified update package opened with the system installer."
                    .to_string()
            } else {
                "Verified update package saved. Install using the terminal command below."
                    .to_string()
            },
            command_hint,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("codex-updater-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    #[test]
    fn sha256_matches_nist_vectors_and_streaming_file() {
        assert_eq!(
            sha256_bytes(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_bytes(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_bytes(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );

        let dir = scratch_dir("sha256-stream");
        let file = dir.join("payload.bin");
        let payload = vec![b'A'; 1_048_576];
        fs::write(&file, &payload).unwrap();
        let file_hex = sha256_file(&file).unwrap();
        assert_eq!(file_hex, sha256_bytes(&payload));
        assert_eq!(
            validate_sha256_hex(&format!("  SHA256:{} ", file_hex.to_uppercase())).unwrap(),
            file_hex
        );
        assert!(validate_sha256_hex("deadbeef").is_err());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn semver_comparison_handles_tags_and_prereleases() {
        assert_eq!(normalize_version_tag("  v0.2.3 "), "0.2.3");
        assert!(is_newer_version("0.2.2", "v0.2.3"));
        assert!(is_newer_version("0.2.2", "0.3.0"));
        assert!(is_newer_version("0.2.2", "1.0.0"));
        assert!(is_newer_version("0.2.2", "0.2.3-rc.1"));
        assert!(is_newer_version("0.2.3-rc.1", "0.2.3"));
        assert!(is_newer_version("0.2.3-rc.1", "0.2.3-rc.2"));
        assert!(!is_newer_version("0.2.2", "0.2.2"));
        assert!(!is_newer_version("0.2.2", "0.2.1"));
        assert!(!is_newer_version("0.2.3", "0.2.3-rc.1"));
        assert!(!is_newer_version("0.2.2", "not-a-version"));
    }

    #[test]
    fn update_availability_skips_prerelease_for_stable_versions() {
        // Stable current versions skip releases flagged prerelease == true.
        assert!(!is_update_available("0.2.10", "0.2.11-rc.1", true));
        assert!(!is_update_available("v0.2.10", "v0.3.0", true));
        assert!(!is_update_available("0.2.10+build-1", "0.2.11-rc.1", true));
        // Stable current versions accept newer non-prerelease releases.
        assert!(is_update_available("0.2.10", "v0.2.11", false));
        assert!(!is_update_available("0.2.10", "0.2.10", false));
        // Prerelease current versions accept newer prerelease and stable releases.
        assert!(is_update_available("0.2.10-rc.1", "0.2.10-rc.2", true));
        assert!(is_update_available("0.2.10-rc.1", "0.2.10", false));
        assert!(!is_update_available("0.2.10-rc.2", "0.2.10-rc.1", true));
    }

    #[test]
    fn update_url_and_filename_validation_enforces_safety() {
        assert!(validate_update_url_with(DEFAULT_MANIFEST_URL, None).is_ok());
        assert!(validate_update_url_with(DEFAULT_GITHUB_API_LATEST_URL, None).is_ok());
        assert!(validate_update_url_with(DEFAULT_RELEASES_PAGE_URL, None).is_ok());
        assert!(validate_update_url_with("https://objects.githubusercontent.com/pkg.dmg", None).is_ok());
        assert!(validate_update_url_with("https://release-assets.githubusercontent.com/pkg.exe", None).is_ok());
        assert!(validate_update_url_with("https://github-releases.githubusercontent.com/pkg.deb", None).is_ok());
        assert!(validate_update_url_with("http://127.0.0.1:8123/manifest.json", None).is_ok());
        assert!(validate_update_url_with("http://localhost:8123/manifest.json", None).is_ok());
        assert!(validate_update_url_with("http://[::1]:8123/manifest.json", None).is_ok());

        // Untrusted third-party domains are rejected even over HTTPS.
        assert!(!is_trusted_update_host("example.com"));
        assert!(!is_trusted_update_host("evil.github.com"));
        assert!(is_trusted_update_host("GitHub.com"));
        assert!(validate_update_url_with("https://example.com/manifest.json", None).is_err());
        assert!(validate_update_url_with("https://evil.github.com/manifest.json", None).is_err());
        assert!(validate_update_url_with("http://example.com/manifest.json", None).is_err());
        assert!(validate_update_url_with("https://user:pass@github.com/a", None).is_err());
        assert!(validate_update_url_with("file:///tmp/manifest.json", None).is_err());
        assert!(validate_update_url_with("https://github.com/bad\nline", None).is_err());

        // Explicit manifest host override permits only that configured host.
        assert!(validate_update_url_with(
            "https://updates.internal.example/v1/manifest.json",
            Some("https://updates.internal.example/v1/manifest.json"),
        )
        .is_ok());
        assert!(validate_update_url_with(
            "https://other.internal.example/v1/manifest.json",
            Some("https://updates.internal.example/v1/manifest.json"),
        )
        .is_err());

        for valid in [
            "Codex-Desktop_0.2.3_x64-setup.exe",
            "Codex-Desktop_0.2.3_arm64-setup.exe",
            "Codex-Desktop_0.2.3_x64_en-US.msi",
            "Codex-Desktop_0.2.3_aarch64.dmg",
            "Codex-Desktop_0.2.3_x64.dmg",
            "Codex-Desktop_0.2.3_amd64.AppImage",
            "Codex-Desktop_0.2.3_aarch64.AppImage",
            "Codex-Desktop_0.2.3_amd64.deb",
            "Codex-Desktop-0.2.3-1.x86_64.rpm",
        ] {
            assert_eq!(sanitize_asset_filename(valid).unwrap(), valid);
        }

        for invalid in [
            "../evil.exe",
            "a/b.deb",
            "evil.sh",
            "evil.exe.",
            "evil.exe ",
            "bad\0.dmg",
            "",
        ] {
            assert!(
                sanitize_asset_filename(invalid).is_err(),
                "expected invalid filename error for {invalid:?}"
            );
        }

        assert!(curl_quote_arg("https://github.com/a\"b").is_ok());
        assert!(curl_quote_arg("bad\r\nurl").is_err());
    }

    #[test]
    fn platform_asset_selection_recommends_best_installer_per_os_arch() {
        let digest = "0".repeat(64);
        let mk = |name: &str| {
            let (_, _, platform_label, package_kind) = classify_asset(name).unwrap();
            ReleaseAssetInfo {
                name: name.to_string(),
                size: 1024,
                sha256: digest.clone(),
                download_url: format!("https://github.com/AMD-hackton/codex-desktop/releases/download/v0.2.3/{name}"),
                platform_label: platform_label.to_string(),
                package_kind: package_kind.to_string(),
            }
        };
        let all = vec![
            mk("Codex-Desktop_0.2.3_x64_en-US.msi"),
            mk("Codex-Desktop_0.2.3_x64-setup.exe"),
            mk("Codex-Desktop_0.2.3_arm64-setup.exe"),
            mk("Codex-Desktop_0.2.3_arm64.msi"),
            mk("Codex-Desktop_0.2.3_aarch64.dmg"),
            mk("Codex-Desktop_0.2.3_x64.dmg"),
            mk("Codex-Desktop_0.2.3_amd64.deb"),
            mk("Codex-Desktop-0.2.3-1.x86_64.rpm"),
            mk("Codex-Desktop_0.2.3_amd64.AppImage"),
            mk("Codex-Desktop_0.2.3_aarch64.AppImage"),
            mk("Codex-Desktop_0.2.3_arm64.deb"),
            mk("Codex-Desktop-0.2.3-1.aarch64.rpm"),
        ];

        let (win_rec, win_list) = select_assets_for_platform("windows", "x86_64", false, false, false, &all);
        assert_eq!(win_rec.unwrap().name, "Codex-Desktop_0.2.3_x64-setup.exe");
        assert_eq!(win_list.len(), 2);

        let (win_arm_rec, win_arm_list) =
            select_assets_for_platform("windows", "aarch64", false, false, false, &all);
        assert_eq!(win_arm_rec.unwrap().name, "Codex-Desktop_0.2.3_arm64-setup.exe");
        assert_eq!(win_arm_list.len(), 2);

        let (mac_arm_rec, mac_arm_list) =
            select_assets_for_platform("macos", "aarch64", false, false, false, &all);
        assert_eq!(mac_arm_rec.unwrap().name, "Codex-Desktop_0.2.3_aarch64.dmg");
        assert_eq!(mac_arm_list.len(), 1);

        let (mac_x64_rec, mac_x64_list) =
            select_assets_for_platform("macos", "x86_64", false, false, false, &all);
        assert_eq!(mac_x64_rec.unwrap().name, "Codex-Desktop_0.2.3_x64.dmg");
        assert_eq!(mac_x64_list.len(), 1);

        let (lin_app_rec, lin_list) =
            select_assets_for_platform("linux", "x86_64", true, true, false, &all);
        assert_eq!(lin_app_rec.unwrap().name, "Codex-Desktop_0.2.3_amd64.AppImage");
        assert_eq!(lin_list.len(), 3);

        let (lin_arm_rec, lin_arm_list) =
            select_assets_for_platform("linux", "aarch64", false, true, false, &all);
        assert_eq!(lin_arm_rec.unwrap().name, "Codex-Desktop_0.2.3_arm64.deb");
        assert_eq!(lin_arm_list.len(), 3);

        let (lin_deb_rec, _) =
            select_assets_for_platform("linux", "x86_64", false, true, false, &all);
        assert_eq!(lin_deb_rec.unwrap().name, "Codex-Desktop_0.2.3_amd64.deb");

        let (lin_rpm_rec, _) =
            select_assets_for_platform("linux", "x86_64", false, false, true, &all);
        assert_eq!(lin_rpm_rec.unwrap().name, "Codex-Desktop-0.2.3-1.x86_64.rpm");

        let dir = scratch_dir("appimage-check");
        let valid_img = dir.join("Codex.AppImage");
        let bad_ext = dir.join("not-appimage.sh");
        fs::write(&valid_img, b"elf").unwrap();
        fs::write(&bad_ext, b"sh").unwrap();
        assert_eq!(
            validate_running_appimage_path(Some(valid_img.as_os_str())),
            Some(valid_img.clone())
        );
        assert_eq!(validate_running_appimage_path(Some(bad_ext.as_os_str())), None);
        assert_eq!(validate_running_appimage_path(Some(dir.as_os_str())), None);
        assert_eq!(validate_running_appimage_path(None), None);
        fs::remove_dir_all(&dir).unwrap();

        let info = UpdaterLocalInfo {
            current_version: "0.2.2".to_string(),
            os: "linux".to_string(),
            arch: "x86_64".to_string(),
            running_app_image: None,
            release_repo: DEFAULT_RELEASE_REPO.to_string(),
            releases_url: DEFAULT_RELEASES_PAGE_URL.to_string(),
        };
        assert_eq!(info.release_repo, "AMD-hackton/codex-desktop");

        let _dummy_check = UpdateCheckResult {
            current_version: "0.2.2".to_string(),
            latest_version: "0.2.3".to_string(),
            tag: "v0.2.3".to_string(),
            update_available: true,
            prerelease: false,
            published_at: None,
            codex_engine_tag: None,
            release_url: DEFAULT_RELEASES_PAGE_URL.to_string(),
            release_notes: None,
            recommended_asset: None,
            platform_assets: Vec::new(),
        };
        let _dummy_dl = DownloadedUpdateInfo {
            file_path: "/tmp/a.deb".to_string(),
            file_name: "a.deb".to_string(),
            sha256: digest,
            size_bytes: 0,
            verified: true,
            cached: false,
        };
        let _dummy_inst = InstallUpdateResult {
            action: "opened_package".to_string(),
            launched: false,
            file_path: "/tmp/a.deb".to_string(),
            message: "ok".to_string(),
            command_hint: None,
        };
        assert!(sanitize_tag_segment("v0.2.3").is_ok());
        assert!(sanitize_tag_segment("../bad").is_err());
        let _ = validate_update_url(DEFAULT_MANIFEST_URL);
        let _ = DEFAULT_RELEASE_REPO;
        let _ = DEFAULT_RELEASES_PAGE_URL;
        let _ = DEFAULT_MANIFEST_URL;
        let _ = DEFAULT_GITHUB_API_LATEST_URL;
        let _ = UPDATES_DIR_NAME;
        let _ = resolve_updates_root();
        assert_eq!(
            manifest_base_dir_url("http://127.0.0.1:8123/manifest.json").as_deref(),
            Some("http://127.0.0.1:8123/")
        );
        assert_eq!(
            manifest_base_dir_url("http://x/manifest.json").as_deref(),
            Some("http://x/")
        );
        assert_eq!(manifest_base_dir_url("http://x"), None);
        assert_eq!(
            manifest_base_dir_url(
                "https://github.com/org/repo/releases/download/v0.2.8/release-manifest.json?q=1#frag"
            )
            .as_deref(),
            Some("https://github.com/org/repo/releases/download/v0.2.8/")
        );
        assert_eq!(manifest_base_dir_url("https://github.com"), None);
        assert_eq!(manifest_base_dir_url("/relative/manifest.json"), None);
    }

    #[cfg(not(updater_standalone))]
    #[test]
    fn parse_release_manifest_json_uses_explicit_base_dir_for_valid_http_and_https_urls() {
        let digest = "a".repeat(64);
        let manifest = format!(
            r#"{{
                "tag": "v0.2.8",
                "artifacts": [
                    {{ "name": "Codex-Desktop_0.2.8_amd64.deb", "sha256": "{digest}", "size": 1234 }},
                    {{ "name": "Codex-Desktop_0.2.8_arm64.deb", "sha256": "{digest}", "size": 1234 }},
                    {{ "name": "Codex-Desktop_0.2.8_aarch64.dmg", "sha256": "{digest}", "size": 1234 }},
                    {{ "name": "Codex-Desktop_0.2.8_x64.dmg", "sha256": "{digest}", "size": 1234 }},
                    {{ "name": "Codex-Desktop_0.2.8_x64-setup.exe", "sha256": "{digest}", "size": 1234 }},
                    {{ "name": "Codex-Desktop_0.2.8_arm64-setup.exe", "sha256": "{digest}", "size": 1234 }}
                ]
            }}"#
        );

        let default_res = parse_release_manifest_json(&manifest, None).unwrap();
        let default_asset = default_res.recommended_asset.as_ref().unwrap();
        assert_eq!(
            default_asset.download_url,
            format!("{DEFAULT_RELEASES_PAGE_URL}/download/v0.2.8/{}", default_asset.name)
        );

        let https_res = parse_release_manifest_json(
            &manifest,
            Some("https://github.com/fork/codex-desktop/releases/download/v0.2.8/release-manifest.json"),
        )
        .unwrap();
        let https_asset = https_res.recommended_asset.as_ref().unwrap();
        assert_eq!(
            https_asset.download_url,
            format!("https://github.com/fork/codex-desktop/releases/download/v0.2.8/{}", https_asset.name)
        );

        let http_res =
            parse_release_manifest_json(&manifest, Some("http://127.0.0.1:8123/manifest.json"))
                .unwrap();
        let http_asset = http_res.recommended_asset.as_ref().unwrap();
        assert_eq!(
            http_asset.download_url,
            format!("http://127.0.0.1:8123/{}", http_asset.name)
        );

        let untrusted_res =
            parse_release_manifest_json(&manifest, Some("https://evil.example/manifest.json"))
                .unwrap();
        let untrusted_asset = untrusted_res.recommended_asset.as_ref().unwrap();
        assert_eq!(
            untrusted_asset.download_url,
            format!("{DEFAULT_RELEASES_PAGE_URL}/download/v0.2.8/{}", untrusted_asset.name)
        );

        let cur_is_stable = !normalize_version_tag(env!("CARGO_PKG_VERSION"))
            .split('+')
            .next()
            .unwrap_or("")
            .contains('-');
        if cur_is_stable {
            let prerelease_manifest = r#"{
                "tag": "v99.0.0-rc.1",
                "prerelease": true,
                "artifacts": []
            }"#;
            let pre_res = parse_release_manifest_json(prerelease_manifest, None).unwrap();
            assert!(pre_res.prerelease);
            assert!(!pre_res.update_available);

            let prerelease_gh = r#"{
                "tag_name": "v99.0.0-rc.1",
                "prerelease": true,
                "assets": []
            }"#;
            let pre_gh_res = parse_github_release_json(prerelease_gh).unwrap();
            assert!(pre_gh_res.prerelease);
            assert!(!pre_gh_res.update_available);
        }
    }

    #[test]
    fn rejects_prerelease_tag_and_unknown_arch_assets() {
        assert!(!is_update_available("0.2.10", "0.2.11-rc.1", false));
        assert_eq!(
            classify_asset("Codex-Desktop_0.2.10_armv7l.deb").map(|(os, arch, _, _)| (os, arch)),
            Some(("linux", "unknown"))
        );
    }
}
