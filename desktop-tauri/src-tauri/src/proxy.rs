//! Loopback HTTP/1.1 proxy that bridges Codex's Responses API namespace tools
//! to OpenAI-compatible routers that only accept flat `function` / `custom` tools.
//!
//! Why this exists:
//! - Codex with Multi-Agent V2 / dynamic / MCP tools sends `"type": "namespace"`
//!   tool specs, `"namespace"` fields on `function_call` / `custom_tool_call` /
//!   `tool_choice`, schema-level boolean `"encrypted"` markers, and
//!   `"encrypted_function_args"` / `"internal_chat_message_metadata_passthrough"`
//!   fields that standard OpenAI-compatible routers reject or silently drop.
//! - This module runs a self-contained loopback HTTP/1.1 server (`std::net` +
//!   system `curl` via `-K -` stdin config) that flattens outgoing requests and
//!   unflattens incoming JSON / SSE responses on the fly, with zero extra crate
//!   dependencies beyond `std` and `serde_json`.

use serde_json::{Map, Value};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_REQUEST_HEADER_BYTES: usize = 64 * 1024;
const MAX_RESPONSE_HEADER_BYTES: usize = 256 * 1024;
const MAX_ERROR_NORMALIZE_BYTES: usize = 256 * 1024;
const MAX_SSE_EVENT_BYTES: usize = 16 * 1024 * 1024;
const MAX_BODY_BYTES: usize = 64 * 1024 * 1024;
const MAX_CHUNK_LINE_BYTES: usize = 4 * 1024;
const MAX_TRAILER_BYTES: usize = 16 * 1024;
const MAX_STDERR_BYTES: u64 = 64 * 1024;
const MAX_TOOL_NAME_LEN: usize = 64;
const REQUEST_READ_TIMEOUT: Duration = Duration::from_secs(30);

static TEMP_FILE_SEQ: AtomicU64 = AtomicU64::new(0);

/// Local HTTP/1.1 namespace-flattening proxy pointing at an upstream router.
#[derive(Debug)]
pub struct RouterNamespaceBridge {
    local_base_url: String,
    port: u16,
    shutdown: Arc<AtomicBool>,
    listener_thread: Option<JoinHandle<()>>,
}

#[derive(Debug, Clone)]
struct BridgeConfig {
    upstream_origin: String,
    upstream_base_path: String,
    upstream_base_url: String,
}

struct ParsedRequest {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

#[derive(Debug)]
struct HttpErrorResponse {
    status: u16,
    reason: &'static str,
    code: &'static str,
    message: String,
}

impl HttpErrorResponse {
    fn bad_request(message: impl Into<String>) -> Self {
        Self {
            status: 400,
            reason: "Bad Request",
            code: "bad_request",
            message: message.into(),
        }
    }

    fn payload_too_large(message: impl Into<String>) -> Self {
        Self {
            status: 413,
            reason: "Payload Too Large",
            code: "payload_too_large",
            message: message.into(),
        }
    }

    fn bad_gateway(message: impl Into<String>) -> Self {
        Self {
            status: 502,
            reason: "Bad Gateway",
            code: "bad_gateway",
            message: message.into(),
        }
    }
}

struct TempFileGuard {
    path: PathBuf,
}

impl TempFileGuard {
    fn create_private(bytes: &[u8]) -> Result<Self, String> {
        let dir = std::env::temp_dir();
        let pid = std::process::id();

        for _ in 0..64 {
            let seq = TEMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos());
            let path = dir.join(format!("codex-router-bridge-{pid}-{nanos}-{seq}.bin"));

            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }

            match opts.open(&path) {
                Ok(mut file) => {
                    let guard = Self { path };
                    crate::provider::restrict_private_path(&guard.path);
                    file.write_all(bytes)
                        .and_then(|()| file.flush())
                        .map_err(|err| format!("failed to write request body temp file: {err}"))?;
                    // File handle drops here so `curl` / `curl.exe` can read without lock contention.
                    return Ok(guard);
                }
                Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
                Err(err) => {
                    return Err(format!("failed to create request body temp file: {err}"));
                }
            }
        }

        Err("failed to allocate unique request body temp file".to_string())
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

struct ChildGuard {
    child: Option<Child>,
}

impl ChildGuard {
    fn new(child: Child) -> Self {
        Self { child: Some(child) }
    }

    fn wait_status(&mut self) -> Option<std::process::ExitStatus> {
        self.child.take().and_then(|mut child| child.wait().ok())
    }

    fn kill_and_wait(&mut self) -> Option<std::process::ExitStatus> {
        let mut child = self.child.take()?;
        match child.try_wait() {
            Ok(Some(status)) => Some(status),
            _ => {
                let _ = child.kill();
                child.wait().ok()
            }
        }
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.kill_and_wait();
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct NamespaceMap {
    ns_to_flat: HashMap<(String, String), String>,
    flat_to_ns: HashMap<String, (String, String)>,
    alias_to_ns: HashMap<String, (String, String)>,
    ambiguous_aliases: HashSet<String>,
}

impl NamespaceMap {
    fn is_empty(&self) -> bool {
        self.flat_to_ns.is_empty() && self.alias_to_ns.is_empty()
    }

    fn register_alias(&mut self, alias: String, pair: (String, String)) {
        if self.ambiguous_aliases.contains(&alias) {
            return;
        }
        if let Some(existing) = self.alias_to_ns.get(&alias) {
            if existing != &pair {
                self.alias_to_ns.remove(&alias);
                self.ambiguous_aliases.insert(alias);
            }
        } else {
            self.alias_to_ns.insert(alias, pair);
        }
    }

    fn lookup(&self, name: &str) -> Option<&(String, String)> {
        self.flat_to_ns
            .get(name)
            .or_else(|| self.alias_to_ns.get(name))
    }

    fn finalize_aliases(&mut self, used_names: &HashSet<String>) {
        self.alias_to_ns
            .retain(|alias, _| !used_names.contains(alias) && !self.flat_to_ns.contains_key(alias));
    }
}

impl RouterNamespaceBridge {
    /// Validates `upstream_base_url`, binds `127.0.0.1:0`, and starts the
    /// background HTTP/1.1 listener thread.
    pub fn start(upstream_base_url: &str) -> Result<Self, String> {
        let config = Arc::new(validate_upstream_base_url(upstream_base_url)?);
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|err| format!("failed to bind loopback proxy listener: {err}"))?;
        let port = listener
            .local_addr()
            .map_err(|err| format!("failed to read loopback proxy port: {err}"))?
            .port();
        let local_base_url = format!("http://127.0.0.1:{port}{}", config.upstream_base_path);

        let shutdown = Arc::new(AtomicBool::new(false));
        let accept_shutdown = Arc::clone(&shutdown);
        let accept_config = Arc::clone(&config);

        let listener_thread = std::thread::Builder::new()
            .name("router-namespace-bridge".to_string())
            .spawn(move || {
                for incoming in listener.incoming() {
                    if accept_shutdown.load(Ordering::SeqCst) {
                        break;
                    }
                    match incoming {
                        Ok(stream) => {
                            let cfg = Arc::clone(&accept_config);
                            let worker_shutdown = Arc::clone(&accept_shutdown);
                            std::thread::spawn(move || {
                                if !worker_shutdown.load(Ordering::SeqCst) {
                                    handle_connection(stream, &cfg);
                                }
                            });
                        }
                        Err(err) => {
                            if accept_shutdown.load(Ordering::SeqCst) {
                                break;
                            }
                            if err.kind() == ErrorKind::Interrupted {
                                continue;
                            }
                            std::thread::sleep(Duration::from_millis(10));
                        }
                    }
                }
            })
            .map_err(|err| format!("failed to spawn loopback proxy thread: {err}"))?;

        Ok(Self {
            local_base_url,
            port,
            shutdown,
            listener_thread: Some(listener_thread),
        })
    }

    /// Loopback base URL (preserving the upstream base path, without trailing `/`).
    pub fn local_base_url(&self) -> &str {
        &self.local_base_url
    }
}

impl Drop for RouterNamespaceBridge {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        let addr = SocketAddr::from(([127, 0, 0, 1], self.port));
        let _ = TcpStream::connect_timeout(&addr, Duration::from_millis(250));
        if let Some(handle) = self.listener_thread.take() {
            let _ = handle.join();
        }
    }
}

fn is_loopback_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "[::1]"
}

fn validate_upstream_base_url(raw: &str) -> Result<BridgeConfig, String> {
    if raw.chars().any(char::is_control) {
        return Err("upstream base URL contains control characters".to_string());
    }
    let url = raw.trim();
    if url.is_empty() {
        return Err("upstream base URL is empty".to_string());
    }
    if url.chars().any(|ch| ch.is_whitespace() || ch.is_control()) {
        return Err("upstream base URL contains whitespace or control characters".to_string());
    }
    if url.contains('?') || url.contains('#') {
        return Err("upstream base URL must not contain a query or fragment".to_string());
    }

    let lower = url.to_ascii_lowercase();
    let (secure, scheme, rest_raw) = if lower.starts_with("https://") {
        (true, "https", &url[8..])
    } else if lower.starts_with("http://") {
        (false, "http", &url[7..])
    } else {
        return Err("upstream base URL must use https:// (or http:// for loopback)".to_string());
    };

    let rest = rest_raw.trim_end_matches('/');
    let (authority, base_path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };

    if authority.is_empty() || authority.contains('@') {
        return Err(
            "upstream base URL must have a non-empty authority without userinfo".to_string(),
        );
    }

    let host = if authority.starts_with('[') {
        let Some(end) = authority.find(']') else {
            return Err("upstream base URL has malformed IPv6 host".to_string());
        };
        let after = &authority[end + 1..];
        if !after.is_empty() {
            let Some(port_str) = after.strip_prefix(':') else {
                return Err("upstream base URL has malformed authority after IPv6 host".to_string());
            };
            if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
                return Err("upstream base URL has invalid port".to_string());
            }
        }
        &authority[..=end]
    } else if let Some((h, port_str)) = authority.split_once(':') {
        if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
            return Err("upstream base URL has invalid port".to_string());
        }
        h
    } else {
        authority
    };

    if host.is_empty() {
        return Err("upstream base URL needs a host".to_string());
    }
    if !secure && !is_loopback_host(host) {
        return Err(
            "upstream base URL must use https:// (http:// is only allowed for localhost, 127.0.0.1, or [::1])"
                .to_string(),
        );
    }
    if path_has_traversal(base_path) {
        return Err("upstream base URL must not contain path traversal segments".to_string());
    }

    let upstream_origin = format!("{scheme}://{authority}");
    let upstream_base_path = base_path.to_string();
    let upstream_base_url = format!("{upstream_origin}{upstream_base_path}");

    Ok(BridgeConfig {
        upstream_origin,
        upstream_base_path,
        upstream_base_url,
    })
}

fn percent_decode_once(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn has_dot_dot_segment(path: &str) -> bool {
    path.split(['/', '\\']).any(|seg| seg == "..")
}

fn path_has_traversal(request_target: &str) -> bool {
    let path_part = request_target.split(['?', '#']).next().unwrap_or("");
    if has_dot_dot_segment(path_part) {
        return true;
    }
    let decoded_once = percent_decode_once(path_part);
    if decoded_once.chars().any(char::is_control) || has_dot_dot_segment(&decoded_once) {
        return true;
    }
    let decoded_twice = percent_decode_once(&decoded_once);
    decoded_twice.chars().any(char::is_control) || has_dot_dot_segment(&decoded_twice)
}

fn resolve_target_url(config: &BridgeConfig, request_target: &str) -> String {
    let target_with_leading_slash: Cow<'_, str> = if request_target.starts_with('/') {
        Cow::Borrowed(request_target)
    } else {
        Cow::Owned(format!("/{request_target}"))
    };

    if config.upstream_base_path.is_empty() {
        return format!("{}{}", config.upstream_origin, target_with_leading_slash);
    }

    if let Some(rest) = target_with_leading_slash.strip_prefix(&config.upstream_base_path) {
        if rest.is_empty() || rest.starts_with('/') || rest.starts_with('?') {
            return format!("{}{}", config.upstream_origin, target_with_leading_slash);
        }
    }

    format!("{}{}", config.upstream_base_url, target_with_leading_slash)
}

fn is_responses_path(request_target: &str) -> bool {
    let path_only = request_target.split(['?', '#']).next().unwrap_or("");
    if path_only.ends_with("/responses") {
        return true;
    }
    path_only == "responses"
}

fn is_valid_http_token(token: &str) -> bool {
    !token.is_empty()
        && token.bytes().all(|b| {
            matches!(
                b,
                b'!' | b'#'
                    | b'$'
                    | b'%'
                    | b'&'
                    | b'\''
                    | b'*'
                    | b'+'
                    | b'-'
                    | b'.'
                    | b'^'
                    | b'_'
                    | b'`'
                    | b'|'
                    | b'~'
                    | b'0'..=b'9'
                    | b'A'..=b'Z'
                    | b'a'..=b'z'
            )
        })
}

fn contains_disallowed_header_control(s: &str) -> bool {
    s.bytes()
        .any(|b| (b < 0x20 && b != b'\t') || b == 0x7f || b == b'\r' || b == b'\n' || b == 0)
}

fn read_header_block<R: Read>(
    reader: &mut BufReader<R>,
) -> Result<Option<Vec<u8>>, HttpErrorResponse> {
    let mut buf = Vec::with_capacity(1024);
    loop {
        let avail = match reader.fill_buf() {
            Ok(slice) => slice,
            Err(err) => {
                return Err(HttpErrorResponse::bad_request(format!(
                    "failed to read request headers: {err}"
                )));
            }
        };
        if avail.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            return Err(HttpErrorResponse::bad_request(
                "unexpected EOF before end of HTTP headers",
            ));
        }

        let remaining_budget = (MAX_REQUEST_HEADER_BYTES + 1).saturating_sub(buf.len());
        let take = avail.len().min(remaining_budget);
        let mut found_end = None;
        for (idx, &byte) in avail[..take].iter().enumerate() {
            buf.push(byte);
            if buf.ends_with(b"\r\n\r\n") {
                found_end = Some(idx + 1);
                break;
            }
        }

        if let Some(consumed) = found_end {
            reader.consume(consumed);
            return Ok(Some(buf));
        }

        reader.consume(take);
        if buf.len() > MAX_REQUEST_HEADER_BYTES {
            return Err(HttpErrorResponse::bad_request(
                "HTTP request header block exceeds 64 KiB limit",
            ));
        }
    }
}

fn read_bounded_line<R: Read>(
    reader: &mut BufReader<R>,
    max_len: usize,
) -> Result<String, HttpErrorResponse> {
    let mut buf = Vec::new();
    loop {
        let avail = reader.fill_buf().map_err(|err| {
            HttpErrorResponse::bad_request(format!("failed to read chunked stream: {err}"))
        })?;
        if avail.is_empty() {
            return Err(HttpErrorResponse::bad_request(
                "unexpected EOF while reading chunked request body",
            ));
        }
        let remaining = (max_len + 1).saturating_sub(buf.len());
        let take = avail.len().min(remaining);
        let mut newline_at = None;
        for (idx, &byte) in avail[..take].iter().enumerate() {
            buf.push(byte);
            if byte == b'\n' {
                newline_at = Some(idx + 1);
                break;
            }
        }
        if let Some(consumed) = newline_at {
            reader.consume(consumed);
            break;
        }
        reader.consume(take);
        if buf.len() > max_len {
            return Err(HttpErrorResponse::bad_request(
                "chunked line exceeds maximum allowed length",
            ));
        }
    }

    let s = String::from_utf8(buf).map_err(|_| {
        HttpErrorResponse::bad_request("chunked framing contains invalid UTF-8")
    })?;
    Ok(s.trim_end_matches(&['\r', '\n'][..]).to_string())
}

fn read_chunked_body<R: Read>(reader: &mut BufReader<R>) -> Result<Vec<u8>, HttpErrorResponse> {
    let mut body = Vec::new();
    loop {
        let line = read_bounded_line(reader, MAX_CHUNK_LINE_BYTES)?;
        let size_hex = line.split(';').next().unwrap_or("").trim();
        if size_hex.is_empty() {
            return Err(HttpErrorResponse::bad_request("empty chunk size"));
        }
        let chunk_len = usize::from_str_radix(size_hex, 16)
            .map_err(|_| HttpErrorResponse::bad_request("invalid chunk size hex"))?;
        if chunk_len == 0 {
            let mut trailer_bytes = 0usize;
            loop {
                let trailer_line = read_bounded_line(reader, MAX_TRAILER_BYTES)?;
                if trailer_line.is_empty() {
                    break;
                }
                trailer_bytes = trailer_bytes.saturating_add(trailer_line.len() + 2);
                if trailer_bytes > MAX_TRAILER_BYTES {
                    return Err(HttpErrorResponse::bad_request(
                        "chunked trailer section too large",
                    ));
                }
            }
            return Ok(body);
        }

        let Some(new_total) = body.len().checked_add(chunk_len) else {
            return Err(HttpErrorResponse::payload_too_large(
                "request body exceeds 64 MiB limit",
            ));
        };
        if new_total > MAX_BODY_BYTES {
            return Err(HttpErrorResponse::payload_too_large(
                "request body exceeds 64 MiB limit",
            ));
        }

        let start = body.len();
        body.resize(new_total, 0);
        reader.read_exact(&mut body[start..new_total]).map_err(|err| {
            HttpErrorResponse::bad_request(format!("truncated chunked request body: {err}"))
        })?;

        let mut crlf = [0u8; 2];
        reader.read_exact(&mut crlf).map_err(|err| {
            HttpErrorResponse::bad_request(format!("missing CRLF after chunk payload: {err}"))
        })?;
        if &crlf != b"\r\n" {
            return Err(HttpErrorResponse::bad_request(
                "expected CRLF after chunk payload",
            ));
        }
    }
}

fn read_http_request<R: Read + Write>(
    reader: &mut BufReader<R>,
) -> Result<Option<ParsedRequest>, HttpErrorResponse> {
    let Some(header_bytes) = read_header_block(reader)? else {
        return Ok(None);
    };
    let header_str = std::str::from_utf8(&header_bytes)
        .map_err(|_| HttpErrorResponse::bad_request("request headers are not valid UTF-8"))?;
    let without_end = header_str
        .strip_suffix("\r\n\r\n")
        .ok_or_else(|| HttpErrorResponse::bad_request("malformed HTTP header terminator"))?;

    let mut lines = without_end.split("\r\n");
    let request_line = lines
        .next()
        .ok_or_else(|| HttpErrorResponse::bad_request("missing HTTP request line"))?;
    if contains_disallowed_header_control(request_line) {
        return Err(HttpErrorResponse::bad_request(
            "request line contains disallowed control characters",
        ));
    }

    let mut req_parts = request_line.split(' ');
    let method = req_parts
        .next()
        .ok_or_else(|| HttpErrorResponse::bad_request("missing HTTP method"))?;
    let target = req_parts
        .next()
        .ok_or_else(|| HttpErrorResponse::bad_request("missing request target"))?;
    let version = req_parts
        .next()
        .ok_or_else(|| HttpErrorResponse::bad_request("missing HTTP version"))?;
    if req_parts.next().is_some() {
        return Err(HttpErrorResponse::bad_request(
            "request line has extra whitespace tokens",
        ));
    }

    if !is_valid_http_token(method) {
        return Err(HttpErrorResponse::bad_request("invalid HTTP method"));
    }
    if target.is_empty()
        || target.chars().any(|ch| ch.is_whitespace() || ch.is_control())
        || target.contains('#')
    {
        return Err(HttpErrorResponse::bad_request("invalid request target"));
    }
    if path_has_traversal(target) {
        return Err(HttpErrorResponse::bad_request(
            "path traversal segments are not allowed",
        ));
    }
    if !version.starts_with("HTTP/1.") {
        return Err(HttpErrorResponse::bad_request(
            "only HTTP/1.x requests are supported on loopback",
        ));
    }

    let mut headers = Vec::new();
    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;
    let mut expect_100_continue = false;

    for line in lines {
        if line.is_empty() || contains_disallowed_header_control(line) {
            return Err(HttpErrorResponse::bad_request(
                "request header contains disallowed control characters",
            ));
        }
        let Some((name, val)) = line.split_once(':') else {
            return Err(HttpErrorResponse::bad_request("malformed request header line"));
        };
        if !is_valid_http_token(name) {
            return Err(HttpErrorResponse::bad_request("invalid request header name"));
        }
        let trimmed_val = val.trim_matches([' ', '\t']);

        if name.eq_ignore_ascii_case("content-length") {
            let parsed = trimmed_val.parse::<usize>().map_err(|_| {
                HttpErrorResponse::bad_request("invalid Content-Length header")
            })?;
            if let Some(prev) = content_length {
                if prev != parsed {
                    return Err(HttpErrorResponse::bad_request(
                        "conflicting Content-Length headers",
                    ));
                }
            } else {
                content_length = Some(parsed);
            }
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            if trimmed_val.eq_ignore_ascii_case("chunked") {
                is_chunked = true;
            } else {
                return Err(HttpErrorResponse::bad_request(
                    "unsupported Transfer-Encoding",
                ));
            }
        } else if name.eq_ignore_ascii_case("expect")
            && trimmed_val.eq_ignore_ascii_case("100-continue")
        {
            expect_100_continue = true;
        }

        headers.push((name.to_string(), trimmed_val.to_string()));
    }

    if is_chunked && content_length.is_some() {
        return Err(HttpErrorResponse::bad_request(
            "conflicting Transfer-Encoding and Content-Length headers",
        ));
    }
    if let Some(len) = content_length {
        if len > MAX_BODY_BYTES {
            return Err(HttpErrorResponse::payload_too_large(
                "request body exceeds 64 MiB limit",
            ));
        }
    }

    if expect_100_continue {
        reader
            .get_mut()
            .write_all(b"HTTP/1.1 100 Continue\r\n\r\n")
            .and_then(|()| reader.get_mut().flush())
            .map_err(|err| {
                HttpErrorResponse::bad_request(format!("failed to send 100 Continue: {err}"))
            })?;
    }

    let body = if is_chunked {
        read_chunked_body(reader)?
    } else if let Some(len) = content_length {
        let mut buf = vec![0u8; len];
        reader.read_exact(&mut buf).map_err(|err| {
            HttpErrorResponse::bad_request(format!("truncated request body: {err}"))
        })?;
        buf
    } else {
        Vec::new()
    };

    Ok(Some(ParsedRequest {
        method: method.to_string(),
        target: target.to_string(),
        headers,
        body,
    }))
}

fn should_strip_request_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("host")
        || name.eq_ignore_ascii_case("content-length")
        || name.eq_ignore_ascii_case("transfer-encoding")
        || name.eq_ignore_ascii_case("connection")
        || name.eq_ignore_ascii_case("keep-alive")
        || name.eq_ignore_ascii_case("proxy-connection")
        || name.eq_ignore_ascii_case("te")
        || name.eq_ignore_ascii_case("trailer")
        || name.eq_ignore_ascii_case("upgrade")
        || name.eq_ignore_ascii_case("expect")
        || name.eq_ignore_ascii_case("accept-encoding")
}

fn is_sensitive_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("authorization")
        || name.eq_ignore_ascii_case("x-api-key")
        || name.eq_ignore_ascii_case("api-key")
        || name.eq_ignore_ascii_case("proxy-authorization")
}

fn curl_quote(value: &str) -> Result<String, String> {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            ch if ch.is_control() => {
                return Err("curl config value contains control character".to_string());
            }
            ch => quoted.push(ch),
        }
    }
    quoted.push('"');
    Ok(quoted)
}

fn build_curl_config(
    target_url: &str,
    method: &str,
    headers: &[(String, String)],
    body_file_path: Option<&PathBuf>,
) -> Result<String, String> {
    let is_head = method.eq_ignore_ascii_case("HEAD");
    let mut cfg = String::new();
    cfg.push_str("url = ");
    cfg.push_str(&curl_quote(target_url)?);
    cfg.push('\n');

    if is_head {
        cfg.push_str("head\n");
    } else {
        cfg.push_str("request = ");
        cfg.push_str(&curl_quote(method)?);
        cfg.push('\n');
    }

    cfg.push_str("header = \"Expect:\"\n");

    for (name, val) in headers {
        if should_strip_request_header(name)
            || contains_disallowed_header_control(name)
            || contains_disallowed_header_control(val)
        {
            continue;
        }
        let header_line = if val.is_empty() {
            format!("{name};")
        } else {
            format!("{name}: {val}")
        };
        cfg.push_str("header = ");
        cfg.push_str(&curl_quote(&header_line)?);
        cfg.push('\n');
    }

    if !is_head {
        if let Some(path) = body_file_path {
            let path_str = path
                .to_str()
                .ok_or_else(|| "temp file path is not valid UTF-8".to_string())?;
            let at_path = format!("@{path_str}");
            cfg.push_str("data-binary = ");
            cfg.push_str(&curl_quote(&at_path)?);
            cfg.push('\n');
        }
    }

    Ok(cfg)
}

fn collect_secrets(headers: &[(String, String)]) -> Vec<String> {
    let mut secrets = Vec::new();
    for (name, val) in headers {
        if is_sensitive_header(name) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                secrets.push(trimmed.to_string());
                if let Some((_, token)) = trimmed.split_once(' ') {
                    let tok = token.trim();
                    if !tok.is_empty() {
                        secrets.push(tok.to_string());
                    }
                }
            }
        }
    }
    secrets.sort_by_key(|s| std::cmp::Reverse(s.len()));
    secrets.dedup();
    secrets
}

fn parse_authority_parts(base: &str) -> (&str, &str, Option<&str>) {
    let trimmed = base.trim();
    let lower = trimmed.to_ascii_lowercase();
    let rest = if lower.starts_with("https://") {
        &trimmed[8..]
    } else if lower.starts_with("http://") {
        &trimmed[7..]
    } else {
        trimmed
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return ("", "", None);
    }
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
    let (host, port_part) = if host_port.starts_with('[') {
        match host_port.find(']') {
            Some(end) => (&host_port[..=end], host_port[end + 1..].strip_prefix(':')),
            None => (host_port, None),
        }
    } else if host_port.matches(':').count() == 1 {
        match host_port.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (host_port, None),
        }
    } else {
        (host_port, None)
    };
    let port = port_part.filter(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    (authority, host, port)
}

fn starts_with_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
    haystack
        .get(..needle.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(needle))
}

fn match_http_url_len(rest: &str) -> Option<usize> {
    let scheme_len = if starts_with_ignore_ascii_case(rest, "https://") {
        8
    } else if starts_with_ignore_ascii_case(rest, "http://") {
        7
    } else {
        return None;
    };
    let mut end = rest.len();
    for (idx, ch) in rest[scheme_len..].char_indices() {
        if ch.is_whitespace() || matches!(ch, '\'' | '"' | '<' | '>') {
            end = scheme_len + idx;
            break;
        }
    }
    while end > scheme_len {
        let last = rest[..end].chars().next_back()?;
        let trim_paren = last == ')' && !rest[scheme_len..end].contains('(');
        if trim_paren || matches!(last, '.' | ',' | ';' | ':') {
            end -= last.len_utf8();
        } else {
            break;
        }
    }
    Some(end)
}

fn redact_bearer_tokens(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        let rest = &text[i..];
        if starts_with_ignore_ascii_case(rest, "bearer ") {
            let at_boundary = i == 0
                || !text[..i]
                    .chars()
                    .next_back()
                    .is_some_and(|c| c.is_ascii_alphanumeric());
            if at_boundary {
                out.push_str(&rest[..7]);
                let after = &rest[7..];
                let tok_len = after
                    .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ',' | ';'))
                    .unwrap_or(after.len());
                if tok_len > 0 {
                    out.push_str("[REDACTED]");
                    i += 7 + tok_len;
                    continue;
                }
            }
        }
        let ch = rest.chars().next().expect("non-empty rest");
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn scrub_curl_error(
    stderr: &str,
    target_url: &str,
    config: &BridgeConfig,
    secrets: &[String],
) -> String {
    let first_line = stderr
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("upstream request failed");

    let mut redacted = first_line.to_string();
    for secret in secrets {
        if !secret.is_empty() {
            redacted = redacted.replace(secret, "[REDACTED]");
        }
    }
    redacted = redact_bearer_tokens(&redacted);

    let (authority, host, port) = parse_authority_parts(&config.upstream_origin);
    let unbracketed_v6 = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .filter(|h| !h.is_empty());
    let unbracketed_v6_authority = unbracketed_v6.and_then(|h| port.map(|p| format!("{h}:{p}")));
    let port_phrase = port.map(|p| format!(" port {p}"));
    let bare_port_phrase = port.map(|p| format!("port {p}"));

    let targets: Vec<&str> = [
        target_url,
        config.upstream_base_url.as_str(),
        config.upstream_origin.as_str(),
        authority,
        host,
    ]
    .into_iter()
    .chain(unbracketed_v6)
    .chain(unbracketed_v6_authority.as_deref())
    .filter(|s| !s.is_empty())
    .collect();

    let mut out = String::with_capacity(redacted.len());
    let mut i = 0;
    while i < redacted.len() {
        let rest = &redacted[i..];
        let mut best_len = match_http_url_len(rest).unwrap_or(0);
        for target in &targets {
            if target.len() > best_len && starts_with_ignore_ascii_case(rest, target) {
                best_len = target.len();
            }
        }
        if best_len > 0 {
            out.push_str("the upstream router");
            i += best_len;
            continue;
        }
        if let Some(ref phrase) = port_phrase {
            if starts_with_ignore_ascii_case(rest, phrase)
                && !rest
                    .as_bytes()
                    .get(phrase.len())
                    .is_some_and(u8::is_ascii_digit)
            {
                if !out.ends_with("the upstream router") {
                    out.push_str(" the upstream router");
                }
                i += phrase.len();
                continue;
            }
        }
        if let Some(ref phrase) = bare_port_phrase {
            let at_boundary = i == 0
                || !redacted[..i]
                    .chars()
                    .next_back()
                    .is_some_and(|c| c.is_ascii_alphanumeric());
            if at_boundary
                && starts_with_ignore_ascii_case(rest, phrase)
                && !rest
                    .as_bytes()
                    .get(phrase.len())
                    .is_some_and(u8::is_ascii_digit)
            {
                out.push_str("the upstream router");
                i += phrase.len();
                continue;
            }
        }
        let ch = rest.chars().next().expect("non-empty rest");
        out.push(ch);
        i += ch.len_utf8();
    }

    if out.len() > 512 {
        let mut cut = 512.min(out.len());
        while cut > 0 && !out.is_char_boundary(cut) {
            cut -= 1;
        }
        out.truncate(cut);
    }
    out
}

fn write_http_error(stream: &mut TcpStream, err: &HttpErrorResponse) {
    let payload = serde_json::json!({
        "error": {
            "message": err.message,
            "type": "proxy_error",
            "code": err.code,
        }
    });
    let body = serde_json::to_vec(&payload).unwrap_or_else(|_| {
        br#"{"error":{"message":"proxy error","type":"proxy_error","code":"proxy_error"}}"#.to_vec()
    });
    let head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        err.status,
        err.reason,
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(&body);
    let _ = stream.flush();
}

fn default_reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        301 => "Moved Permanently",
        302 => "Found",
        304 => "Not Modified",
        307 => "Temporary Redirect",
        308 => "Permanent Redirect",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        422 => "Unprocessable Entity",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "OK",
    }
}

struct UpstreamResponseHead {
    status: u16,
    reason: String,
    headers: Vec<(String, String)>,
}

fn read_upstream_response_head<R: BufRead>(
    reader: &mut R,
) -> Result<UpstreamResponseHead, String> {
    let mut total_bytes = 0usize;
    let mut line_buf = Vec::new();

    loop {
        line_buf.clear();
        let n = reader
            .read_until(b'\n', &mut line_buf)
            .map_err(|err| format!("failed reading upstream headers: {err}"))?;
        if n == 0 {
            return Err("upstream closed connection before sending HTTP headers".to_string());
        }
        total_bytes = total_bytes.saturating_add(n);
        if total_bytes > MAX_RESPONSE_HEADER_BYTES {
            return Err("upstream response headers exceeded size limit".to_string());
        }

        let line = String::from_utf8_lossy(&line_buf);
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            continue;
        }
        if !trimmed.starts_with("HTTP/") {
            return Err("upstream response did not start with an HTTP status line".to_string());
        }

        let mut parts = trimmed.splitn(3, ' ');
        let _version = parts.next();
        let status_str = parts
            .next()
            .ok_or_else(|| "upstream response status line missing code".to_string())?;
        let status = status_str
            .trim()
            .parse::<u16>()
            .map_err(|_| "upstream response status code is not numeric".to_string())?;
        let raw_reason = parts.next().unwrap_or("").trim();
        let reason = if raw_reason.is_empty()
            || raw_reason.bytes().any(|b| b < 0x20 || b == 0x7f)
        {
            default_reason_phrase(status).to_string()
        } else {
            raw_reason.to_string()
        };

        let mut headers = Vec::new();
        loop {
            line_buf.clear();
            let hn = reader
                .read_until(b'\n', &mut line_buf)
                .map_err(|err| format!("failed reading upstream header line: {err}"))?;
            if hn == 0 {
                return Err("upstream closed connection inside header block".to_string());
            }
            total_bytes = total_bytes.saturating_add(hn);
            if total_bytes > MAX_RESPONSE_HEADER_BYTES {
                return Err("upstream response headers exceeded size limit".to_string());
            }
            let hline = String::from_utf8_lossy(&line_buf);
            let htrimmed = hline.trim_end_matches(&['\r', '\n'][..]);
            if htrimmed.is_empty() {
                break;
            }
            if let Some((name, val)) = htrimmed.split_once(':') {
                headers.push((
                    name.trim().to_string(),
                    val.trim_matches([' ', '\t']).to_string(),
                ));
            }
        }

        if (100..200).contains(&status)
            || (status == 200 && reason.eq_ignore_ascii_case("Connection established"))
        {
            continue;
        }

        return Ok(UpstreamResponseHead {
            status,
            reason,
            headers,
        });
    }
}

fn filter_response_headers(raw_headers: &[(String, String)]) -> (Vec<(String, String)>, bool) {
    let mut connection_nominated = HashSet::new();
    let mut is_sse = false;

    for (name, val) in raw_headers {
        if !is_valid_http_token(name)
            || contains_disallowed_header_control(name)
            || contains_disallowed_header_control(val)
        {
            continue;
        }
        if name.eq_ignore_ascii_case("connection") {
            for token in val.split(',') {
                let tok = token.trim().to_ascii_lowercase();
                if !tok.is_empty() {
                    connection_nominated.insert(tok);
                }
            }
        } else if name.eq_ignore_ascii_case("content-type")
            && val.to_ascii_lowercase().contains("text/event-stream")
        {
            is_sse = true;
        }
    }

    let filtered = raw_headers
        .iter()
        .filter(|(name, val)| {
            if !is_valid_http_token(name)
                || contains_disallowed_header_control(name)
                || contains_disallowed_header_control(val)
            {
                return false;
            }
            let lower = name.to_ascii_lowercase();
            !matches!(
                lower.as_str(),
                "connection"
                    | "keep-alive"
                    | "proxy-connection"
                    | "proxy-authenticate"
                    | "proxy-authorization"
                    | "te"
                    | "trailer"
                    | "transfer-encoding"
                    | "upgrade"
                    | "content-length"
                    | "content-encoding"
            ) && !connection_nominated.contains(&lower)
        })
        .cloned()
        .collect();

    (filtered, is_sse)
}

fn write_http_chunk(stream: &mut TcpStream, data: &[u8]) -> std::io::Result<()> {
    if data.is_empty() {
        return Ok(());
    }
    write!(stream, "{:x}\r\n", data.len())?;
    stream.write_all(data)?;
    stream.write_all(b"\r\n")?;
    stream.flush()
}

fn flush_sse_event(
    stream: &mut TcpStream,
    raw_event_bytes: &[u8],
    non_data_lines: &[String],
    data_lines: &[String],
    is_responses_post: bool,
    map: &NamespaceMap,
) -> std::io::Result<()> {
    if is_responses_post && !data_lines.is_empty() {
        let joined = data_lines.join("\n");
        if joined.trim_start().starts_with('{')
            && (!map.is_empty()
                || joined.contains("\"response.completed\"")
                || joined.contains("\"response.incomplete\""))
        {
            if let Ok(mut val) = serde_json::from_str::<Value>(&joined) {
                let unflattened = !map.is_empty() && unflatten_response_json(&mut val, map);
                let normalized = normalize_response_usage(&mut val);
                if unflattened || normalized {
                    if let Ok(compact) = serde_json::to_string(&val) {
                        let mut frame = String::with_capacity(compact.len() + 32);
                        for line in non_data_lines {
                            frame.push_str(line);
                            frame.push('\n');
                        }
                        frame.push_str("data: ");
                        frame.push_str(&compact);
                        frame.push_str("\n\n");
                        return write_http_chunk(stream, frame.as_bytes());
                    }
                }
            }
        }
    }

    write_http_chunk(stream, raw_event_bytes)
}

fn stream_sse_response_with_limit<R: BufRead>(
    stream: &mut TcpStream,
    stdout_reader: &mut R,
    is_responses_post: bool,
    map: &NamespaceMap,
    max_event_bytes: usize,
) -> std::io::Result<()> {
    let mut line_buf = Vec::new();
    let mut raw_event_bytes = Vec::new();
    let mut non_data_lines = Vec::new();
    let mut data_lines = Vec::new();
    let mut event_overflowed = false;
    let mut in_oversized_line = false;
    let read_limit = max_event_bytes.saturating_add(1) as u64;

    loop {
        line_buf.clear();
        let n = (&mut *stdout_reader)
            .take(read_limit)
            .read_until(b'\n', &mut line_buf)?;
        if n == 0 {
            if !raw_event_bytes.is_empty() {
                if event_overflowed {
                    write_http_chunk(stream, &raw_event_bytes)?;
                } else {
                    flush_sse_event(
                        stream,
                        &raw_event_bytes,
                        &non_data_lines,
                        &data_lines,
                        is_responses_post,
                        map,
                    )?;
                }
            }
            break;
        }

        let ended_with_newline = line_buf.ends_with(b"\n");

        if in_oversized_line {
            write_http_chunk(stream, &line_buf)?;
            if ended_with_newline {
                in_oversized_line = false;
            }
            continue;
        }

        if ended_with_newline && (line_buf == b"\n" || line_buf == b"\r\n") {
            if event_overflowed {
                if !raw_event_bytes.is_empty() {
                    write_http_chunk(stream, &raw_event_bytes)?;
                }
                write_http_chunk(stream, &line_buf)?;
                raw_event_bytes.clear();
                non_data_lines.clear();
                data_lines.clear();
                event_overflowed = false;
            } else {
                raw_event_bytes.extend_from_slice(&line_buf);
                flush_sse_event(
                    stream,
                    &raw_event_bytes,
                    &non_data_lines,
                    &data_lines,
                    is_responses_post,
                    map,
                )?;
                raw_event_bytes.clear();
                non_data_lines.clear();
                data_lines.clear();
            }
            continue;
        }

        if event_overflowed {
            write_http_chunk(stream, &line_buf)?;
            if !ended_with_newline {
                in_oversized_line = true;
            }
            continue;
        }

        if !ended_with_newline
            || raw_event_bytes.len().saturating_add(line_buf.len()) > max_event_bytes
        {
            if !raw_event_bytes.is_empty() {
                write_http_chunk(stream, &raw_event_bytes)?;
            }
            write_http_chunk(stream, &line_buf)?;
            raw_event_bytes.clear();
            non_data_lines.clear();
            data_lines.clear();
            event_overflowed = true;
            if !ended_with_newline {
                in_oversized_line = true;
            }
            continue;
        }

        raw_event_bytes.extend_from_slice(&line_buf);
        let line_str = String::from_utf8_lossy(&line_buf);
        let trimmed = line_str.trim_end_matches(&['\r', '\n'][..]);
        if let Some(after_colon) = trimmed.strip_prefix("data:") {
            let payload = after_colon.strip_prefix(' ').unwrap_or(after_colon);
            data_lines.push(payload.to_string());
        } else {
            non_data_lines.push(trimmed.to_string());
        }
    }

    Ok(())
}

fn stream_sse_response<R: BufRead>(
    stdout_reader: &mut R,
    stream: &mut TcpStream,
    head: &UpstreamResponseHead,
    filtered_headers: &[(String, String)],
    is_responses_post: bool,
    map: &NamespaceMap,
) -> std::io::Result<()> {
    let mut header_out = format!("HTTP/1.1 {} {}\r\n", head.status, head.reason);
    for (name, val) in filtered_headers {
        header_out.push_str(name);
        header_out.push_str(": ");
        header_out.push_str(val);
        header_out.push_str("\r\n");
    }
    header_out.push_str("Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n");
    stream.write_all(header_out.as_bytes())?;
    stream.flush()?;

    stream_sse_response_with_limit(
        stream,
        stdout_reader,
        is_responses_post,
        map,
        MAX_SSE_EVENT_BYTES,
    )
}

fn has_bounded_error_content_length(headers: &[(String, String)]) -> bool {
    let mut found: Option<usize> = None;
    for (name, val) in headers {
        if name.eq_ignore_ascii_case("content-length") {
            let Ok(len) = val.trim().parse::<usize>() else {
                return false;
            };
            if let Some(prev) = found {
                if prev != len {
                    return false;
                }
            }
            found = Some(len);
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            return false;
        }
    }
    found.is_some_and(|len| len > 0 && len <= MAX_ERROR_NORMALIZE_BYTES)
}

fn handle_connection(stream: TcpStream, config: &BridgeConfig) {
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(REQUEST_READ_TIMEOUT));

    let mut reader = BufReader::new(stream);
    let req = match read_http_request(&mut reader) {
        Ok(Some(req)) => req,
        Ok(None) => return,
        Err(err) => {
            let mut stream = reader.into_inner();
            let _ = stream.set_read_timeout(None);
            write_http_error(&mut stream, &err);
            return;
        }
    };

    let mut stream = reader.into_inner();
    let _ = stream.set_read_timeout(None);

    let is_head = req.method.eq_ignore_ascii_case("HEAD");
    let target_url = resolve_target_url(config, &req.target);
    let is_responses_post =
        req.method.eq_ignore_ascii_case("POST") && is_responses_path(&req.target);

    let mut ns_map = NamespaceMap::default();
    let forward_body: Cow<'_, [u8]> = if is_responses_post && !req.body.is_empty() {
        if let Ok(mut json_val) = serde_json::from_slice::<Value>(&req.body) {
            ns_map = rewrite_responses_request(&mut json_val);
            match serde_json::to_vec(&json_val) {
                Ok(bytes) => Cow::Owned(bytes),
                Err(err) => {
                    write_http_error(
                        &mut stream,
                        &HttpErrorResponse::bad_gateway(format!(
                            "failed to serialize rewritten request: {err}"
                        )),
                    );
                    return;
                }
            }
        } else {
            Cow::Borrowed(&req.body)
        }
    } else {
        Cow::Borrowed(&req.body)
    };

    let secrets = collect_secrets(&req.headers);

    // Declare `_temp_file` before `child_guard` so Rust drops `child_guard`
    // (killing & waiting on `curl`) before unlinking the temp file.
    let _temp_file = if !is_head && !forward_body.is_empty() {
        match TempFileGuard::create_private(&forward_body) {
            Ok(guard) => Some(guard),
            Err(err) => {
                write_http_error(&mut stream, &HttpErrorResponse::bad_gateway(err));
                return;
            }
        }
    } else {
        None
    };

    let curl_config = match build_curl_config(
        &target_url,
        &req.method,
        &req.headers,
        _temp_file.as_ref().map(|g| &g.path),
    ) {
        Ok(cfg) => cfg,
        Err(err) => {
            write_http_error(
                &mut stream,
                &HttpErrorResponse::bad_request(format!("invalid request for curl: {err}")),
            );
            return;
        }
    };

    let proto_policy = if config.upstream_origin.starts_with("https://") {
        "=https"
    } else {
        "=http,https"
    };

    let curl_bin = if cfg!(windows) { "curl.exe" } else { "curl" };
    let mut command = Command::new(curl_bin);
    command.args([
        "-q",
        "-sS",
        "-N",
        "--connect-timeout",
        "20",
        "--max-time",
        "900",
        "--proto",
        proto_policy,
    ]);
    if !is_head {
        command.args(["-D", "-"]);
    }
    command
        .args(["-K", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => {
            write_http_error(
                &mut stream,
                &HttpErrorResponse::bad_gateway(format!("cannot run curl: {err}")),
            );
            return;
        }
    };

    let Some(mut child_stdin) = child.stdin.take() else {
        write_http_error(
            &mut stream,
            &HttpErrorResponse::bad_gateway("curl stdin unavailable"),
        );
        return;
    };
    let Some(child_stdout) = child.stdout.take() else {
        write_http_error(
            &mut stream,
            &HttpErrorResponse::bad_gateway("curl stdout unavailable"),
        );
        return;
    };
    let Some(child_stderr) = child.stderr.take() else {
        write_http_error(
            &mut stream,
            &HttpErrorResponse::bad_gateway("curl stderr unavailable"),
        );
        return;
    };

    let mut child_guard = ChildGuard::new(child);

    let stderr_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = child_stderr.take(MAX_STDERR_BYTES).read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    });

    let write_cfg_res = child_stdin
        .write_all(curl_config.as_bytes())
        .and_then(|()| child_stdin.flush());
    drop(child_stdin);

    if write_cfg_res.is_err() {
        let _ = child_guard.kill_and_wait();
        let stderr = stderr_handle.join().unwrap_or_default();
        let scrubbed = scrub_curl_error(&stderr, &target_url, config, &secrets);
        write_http_error(&mut stream, &HttpErrorResponse::bad_gateway(scrubbed));
        return;
    }

    let mut stdout_reader = BufReader::new(child_stdout);
    let head = match read_upstream_response_head(&mut stdout_reader) {
        Ok(head) => head,
        Err(parse_err) => {
            drop(stdout_reader);
            let _ = child_guard.kill_and_wait();
            let stderr = stderr_handle.join().unwrap_or_default();
            let msg = if !stderr.trim().is_empty() {
                scrub_curl_error(&stderr, &target_url, config, &secrets)
            } else {
                parse_err
            };
            write_http_error(&mut stream, &HttpErrorResponse::bad_gateway(msg));
            return;
        }
    };

    let (filtered_headers, is_sse) = filter_response_headers(&head.headers);

    let no_body = is_head
        || (100..200).contains(&head.status)
        || matches!(head.status, 204 | 304);
    if no_body {
        drop(stdout_reader);
        let _ = child_guard.kill_and_wait();
        let _ = stderr_handle.join();
        let mut header_out = format!("HTTP/1.1 {} {}\r\n", head.status, head.reason);
        for (name, val) in &filtered_headers {
            header_out.push_str(name);
            header_out.push_str(": ");
            header_out.push_str(val);
            header_out.push_str("\r\n");
        }
        if is_head {
            header_out.push_str("Content-Length: 0\r\n");
        }
        header_out.push_str("Connection: close\r\n\r\n");
        let _ = stream.write_all(header_out.as_bytes());
        let _ = stream.flush();
        return;
    }

    let should_buffer_sse_error = is_sse
        && is_responses_post
        && matches!(head.status, 400 | 413)
        && has_bounded_error_content_length(&head.headers);

    if is_sse && !should_buffer_sse_error {
        if is_responses_post && matches!(head.status, 400 | 413) {
            let mut prefix_buf = Vec::new();
            let prefix_res = (&mut stdout_reader)
                .take((MAX_ERROR_NORMALIZE_BYTES + 1) as u64)
                .read_to_end(&mut prefix_buf);

            if let Err(err) = prefix_res {
                drop(stdout_reader);
                let _ = child_guard.kill_and_wait();
                let stderr = stderr_handle.join().unwrap_or_default();
                let msg = if !stderr.trim().is_empty() {
                    scrub_curl_error(&stderr, &target_url, config, &secrets)
                } else {
                    format!("failed reading upstream response body: {err}")
                };
                write_http_error(&mut stream, &HttpErrorResponse::bad_gateway(msg));
                return;
            }

            if prefix_buf.len() <= MAX_ERROR_NORMALIZE_BYTES {
                drop(stdout_reader);
                let exit_status = child_guard.wait_status();
                let stderr = stderr_handle.join().unwrap_or_default();
                if !exit_status.is_some_and(|s| s.success()) && prefix_buf.is_empty() {
                    let msg = if !stderr.trim().is_empty() {
                        scrub_curl_error(&stderr, &target_url, config, &secrets)
                    } else {
                        "upstream connection terminated unexpectedly".to_string()
                    };
                    write_http_error(&mut stream, &HttpErrorResponse::bad_gateway(msg));
                    return;
                }

                if let Some(normalized_body) =
                    normalize_sse_context_overflow_error(head.status, &prefix_buf)
                {
                    let head_out = format!(
                        "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        normalized_body.len()
                    );
                    if stream.write_all(head_out.as_bytes()).is_ok() {
                        let _ = stream.write_all(&normalized_body);
                    }
                    let _ = stream.flush();
                    return;
                }

                let mut cursor = BufReader::new(std::io::Cursor::new(&prefix_buf));
                let stream_res = stream_sse_response(
                    &mut cursor,
                    &mut stream,
                    &head,
                    &filtered_headers,
                    is_responses_post,
                    &ns_map,
                );
                if stream_res.is_ok() && exit_status.is_some_and(|s| s.success()) {
                    let _ = stream.write_all(b"0\r\n\r\n");
                    let _ = stream.flush();
                }
                return;
            }

            let mut chained =
                BufReader::new(std::io::Cursor::new(prefix_buf).chain(&mut stdout_reader));
            let stream_res = stream_sse_response(
                &mut chained,
                &mut stream,
                &head,
                &filtered_headers,
                is_responses_post,
                &ns_map,
            );
            drop(chained);
            drop(stdout_reader);
            let exit_status = if stream_res.is_ok() {
                child_guard.wait_status()
            } else {
                child_guard.kill_and_wait()
            };
            let _ = stderr_handle.join();
            if stream_res.is_ok() && exit_status.is_some_and(|s| s.success()) {
                let _ = stream.write_all(b"0\r\n\r\n");
                let _ = stream.flush();
            }
            return;
        }

        let stream_res = stream_sse_response(
            &mut stdout_reader,
            &mut stream,
            &head,
            &filtered_headers,
            is_responses_post,
            &ns_map,
        );
        drop(stdout_reader);
        let exit_status = if stream_res.is_ok() {
            child_guard.wait_status()
        } else {
            child_guard.kill_and_wait()
        };
        let _ = stderr_handle.join();
        if stream_res.is_ok() && exit_status.is_some_and(|s| s.success()) {
            let _ = stream.write_all(b"0\r\n\r\n");
            let _ = stream.flush();
        }
        return;
    }

    let mut body_buf = Vec::new();
    let read_res = (&mut stdout_reader)
        .take((MAX_BODY_BYTES + 1) as u64)
        .read_to_end(&mut body_buf);
    drop(stdout_reader);
    let exit_status = if body_buf.len() > MAX_BODY_BYTES || read_res.is_err() {
        child_guard.kill_and_wait()
    } else {
        child_guard.wait_status()
    };
    let stderr = stderr_handle.join().unwrap_or_default();

    if let Err(err) = read_res {
        let msg = if !stderr.trim().is_empty() {
            scrub_curl_error(&stderr, &target_url, config, &secrets)
        } else {
            format!("failed reading upstream response body: {err}")
        };
        write_http_error(&mut stream, &HttpErrorResponse::bad_gateway(msg));
        return;
    }
    if body_buf.len() > MAX_BODY_BYTES {
        write_http_error(
            &mut stream,
            &HttpErrorResponse::bad_gateway("upstream response body exceeded 64 MiB limit"),
        );
        return;
    }
    if !exit_status.is_some_and(|s| s.success()) {
        let msg = if !stderr.trim().is_empty() {
            scrub_curl_error(&stderr, &target_url, config, &secrets)
        } else {
            "upstream connection terminated unexpectedly".to_string()
        };
        write_http_error(&mut stream, &HttpErrorResponse::bad_gateway(msg));
        return;
    }

    if is_responses_post && matches!(head.status, 400 | 413) {
        let normalized_opt = if is_sse {
            normalize_sse_context_overflow_error(head.status, &body_buf)
        } else {
            normalize_context_overflow_error(head.status, &body_buf)
        };
        if let Some(normalized_body) = normalized_opt {
            let head_out = format!(
                "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                normalized_body.len()
            );
            if stream.write_all(head_out.as_bytes()).is_ok() {
                let _ = stream.write_all(&normalized_body);
            }
            let _ = stream.flush();
            return;
        }
    }

    if is_sse {
        let mut cursor = BufReader::new(std::io::Cursor::new(&body_buf));
        if stream_sse_response(
            &mut cursor,
            &mut stream,
            &head,
            &filtered_headers,
            is_responses_post,
            &ns_map,
        )
        .is_ok()
        {
            let _ = stream.write_all(b"0\r\n\r\n");
            let _ = stream.flush();
        }
        return;
    }

    let looks_json = filtered_headers.iter().any(|(k, v)| {
        k.eq_ignore_ascii_case("content-type") && v.to_ascii_lowercase().contains("json")
    }) || body_buf
        .iter()
        .find(|b| !b.is_ascii_whitespace())
        .is_some_and(|b| *b == b'{');

    let final_body = if is_responses_post
        && (200..300).contains(&head.status)
        && !body_buf.is_empty()
        && looks_json
    {
        if let Ok(mut json_val) = serde_json::from_slice::<Value>(&body_buf) {
            let mut modified = false;
            if !ns_map.is_empty() && unflatten_response_json(&mut json_val, &ns_map) {
                modified = true;
            }
            if normalize_non_sse_response_usage(&mut json_val) {
                modified = true;
            }
            if modified {
                serde_json::to_vec(&json_val).unwrap_or(body_buf)
            } else {
                body_buf
            }
        } else {
            body_buf
        }
    } else {
        body_buf
    };

    let mut header_out = format!("HTTP/1.1 {} {}\r\n", head.status, head.reason);
    for (name, val) in &filtered_headers {
        header_out.push_str(name);
        header_out.push_str(": ");
        header_out.push_str(val);
        header_out.push_str("\r\n");
    }
    header_out.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        final_body.len()
    ));

    if stream.write_all(header_out.as_bytes()).is_ok() {
        let _ = stream.write_all(&final_body);
    }
    let _ = stream.flush();
}

fn sanitize_tool_ident(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() {
        out.push_str("tool");
    }
    out
}

fn fnv1a_32_hex(ns: &str, orig_name: &str) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for &b in ns.as_bytes() {
        hash ^= b as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash ^= 0_u32;
    hash = hash.wrapping_mul(0x0100_0193);
    for &b in orig_name.as_bytes() {
        hash ^= b as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("{hash:08x}")
}

fn truncate_with_hash(sanitized: String, ns: &str, orig_name: &str) -> String {
    if sanitized.len() <= MAX_TOOL_NAME_LEN {
        sanitized
    } else {
        let hash = fnv1a_32_hex(ns, orig_name);
        format!("{}_{}", &sanitized[..55], hash)
    }
}

fn allocate_flat_name(
    ns: &str,
    orig_name: &str,
    used_names: &mut HashSet<String>,
    map: &mut NamespaceMap,
) -> String {
    let raw_alias = sanitize_tool_ident(&format!("{ns}__{orig_name}"));
    let candidate = if !ns.starts_with("mcp__") {
        let bare = truncate_with_hash(sanitize_tool_ident(orig_name), ns, orig_name);
        if !used_names.contains(&bare) {
            bare
        } else {
            truncate_with_hash(raw_alias.clone(), ns, orig_name)
        }
    } else {
        truncate_with_hash(raw_alias.clone(), ns, orig_name)
    };

    let flat_name = if !used_names.contains(&candidate) {
        candidate
    } else {
        let mut suffix_num = 2usize;
        loop {
            let suffix = format!("_{suffix_num}");
            let max_prefix = MAX_TOOL_NAME_LEN.saturating_sub(suffix.len());
            let prefix_len = candidate.len().min(max_prefix);
            let next = format!("{}{}", &candidate[..prefix_len], suffix);
            if !used_names.contains(&next) {
                break next;
            }
            suffix_num += 1;
        }
    };

    used_names.insert(flat_name.clone());
    let key = (ns.to_string(), orig_name.to_string());
    map.ns_to_flat
        .entry(key.clone())
        .or_insert_with(|| flat_name.clone());
    map.flat_to_ns.insert(flat_name.clone(), key.clone());
    map.register_alias(raw_alias, key);
    flat_name
}

fn get_or_register_flat_name(
    ns: &str,
    orig_name: &str,
    used_names: &mut HashSet<String>,
    map: &mut NamespaceMap,
) -> String {
    if let Some(existing) = map.ns_to_flat.get(&(ns.to_string(), orig_name.to_string())) {
        return existing.clone();
    }
    allocate_flat_name(ns, orig_name, used_names, map)
}

/// Recursively strips boolean `"encrypted"` markers from JSON Schema nodes,
/// never deleting property entries inside `"properties"` maps.
fn strip_encrypted_schema_markers(schema: &mut Value) {
    let Some(obj) = schema.as_object_mut() else {
        return;
    };
    if obj.get("encrypted").is_some_and(Value::is_boolean) {
        obj.remove("encrypted");
    }
    if let Some(items) = obj.get_mut("items") {
        match items {
            Value::Array(arr) => {
                for item in arr {
                    strip_encrypted_schema_markers(item);
                }
            }
            other => strip_encrypted_schema_markers(other),
        }
    }
    if let Some(add_props) = obj.get_mut("additionalProperties") {
        strip_encrypted_schema_markers(add_props);
    }
    for array_key in ["anyOf", "oneOf", "allOf", "prefixItems"] {
        if let Some(Value::Array(variants)) = obj.get_mut(array_key) {
            for variant in variants {
                strip_encrypted_schema_markers(variant);
            }
        }
    }
    for map_key in ["properties", "$defs", "definitions"] {
        if let Some(Value::Object(map)) = obj.get_mut(map_key) {
            for subschema in map.values_mut() {
                strip_encrypted_schema_markers(subschema);
            }
        }
    }
}

fn clean_tool_member(member: &mut Map<String, Value>) {
    member.remove("defer_loading");
    if let Some(params) = member.get_mut("parameters") {
        strip_encrypted_schema_markers(params);
    }
}

fn rewrite_responses_request(body: &mut Value) -> NamespaceMap {
    let Some(root) = body.as_object_mut() else {
        return NamespaceMap::default();
    };

    let mut used_names: HashSet<String> = HashSet::new();
    let mut map = NamespaceMap::default();

    if let Some(Value::Array(tools)) = root.get_mut("tools") {
        // Pass 1: collect all non-namespace (and default `"functions"` namespace)
        // tool names so later namespaced tools cannot collide with them, and strip
        // boolean `"encrypted"` markers from non-namespace schemas.
        for tool in tools.iter_mut() {
            let Some(obj) = tool.as_object_mut() else {
                continue;
            };
            let tool_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
            if tool_type != "namespace" {
                if let Some(name) = obj.get("name").and_then(Value::as_str) {
                    if !name.is_empty() {
                        used_names.insert(name.to_string());
                    }
                }
                if let Some(params) = obj.get_mut("parameters") {
                    strip_encrypted_schema_markers(params);
                }
            } else if matches!(
                obj.get("name").and_then(Value::as_str),
                Some("functions") | Some("") | None
            ) {
                if let Some(Value::Array(members)) = obj.get("tools") {
                    for member in members {
                        if let Some(name) = member.get("name").and_then(Value::as_str) {
                            if !name.is_empty() {
                                used_names.insert(name.to_string());
                            }
                        }
                    }
                }
            }
        }

        // Pass 2: flatten namespace tools into `new_tools`.
        let old_tools = std::mem::take(tools);
        let mut new_tools = Vec::with_capacity(old_tools.len());
        for mut tool in old_tools {
            let is_namespace = tool
                .as_object()
                .and_then(|o| o.get("type"))
                .and_then(Value::as_str)
                == Some("namespace");
            if !is_namespace {
                new_tools.push(tool);
                continue;
            }

            let Some(obj) = tool.as_object_mut() else {
                new_tools.push(tool);
                continue;
            };

            let ns_opt = obj.get("name").and_then(Value::as_str).map(str::to_string);
            let Some(Value::Array(members)) = obj.get_mut("tools").map(Value::take) else {
                new_tools.push(tool);
                continue;
            };

            let ns = ns_opt.as_deref().unwrap_or("");
            if ns == "functions" || ns.is_empty() {
                for mut member in members {
                    if let Some(member_obj) = member.as_object_mut() {
                        clean_tool_member(member_obj);
                    }
                    new_tools.push(member);
                }
                continue;
            }

            for mut member in members {
                if let Some(member_obj) = member.as_object_mut() {
                    clean_tool_member(member_obj);
                    if let Some(orig_name) = member_obj
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                    {
                        let flat_name =
                            allocate_flat_name(ns, &orig_name, &mut used_names, &mut map);
                        member_obj.insert("name".to_string(), Value::String(flat_name));
                    }
                }
                new_tools.push(member);
            }
        }
        *tools = new_tools;
    }

    if let Some(Value::Array(input_items)) = root.get_mut("input") {
        for item in input_items {
            let is_agent_message = item
                .as_object()
                .and_then(|o| o.get("type"))
                .and_then(Value::as_str)
                == Some("agent_message");
            if is_agent_message {
                translate_agent_message_item(item);
                continue;
            }
            let Some(obj) = item.as_object_mut() else {
                continue;
            };
            let is_call_or_output = obj.get("type").and_then(Value::as_str).is_some_and(|t| {
                matches!(
                    t,
                    "function_call"
                        | "custom_tool_call"
                        | "function_call_output"
                        | "custom_tool_call_output"
                )
            });
            if is_call_or_output {
                obj.remove("encrypted_function_args");
                obj.remove("internal_chat_message_metadata_passthrough");

                let ns_opt = obj
                    .remove("namespace")
                    .and_then(|v| match v {
                        Value::String(s) if !s.is_empty() => Some(s),
                        _ => None,
                    });

                if let Some(ns) = ns_opt {
                    if ns != "functions" {
                        if let Some(orig_name) = obj
                            .get("name")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                        {
                            let flat_name =
                                get_or_register_flat_name(&ns, &orig_name, &mut used_names, &mut map);
                            obj.insert("name".to_string(), Value::String(flat_name));
                        }
                    }
                }
            }
        }
    }

    if let Some(Value::Object(tool_choice)) = root.get_mut("tool_choice") {
        rewrite_tool_choice_obj(tool_choice, &mut used_names, &mut map);
        if let Some(Value::Object(nested_fn)) = tool_choice.get_mut("function") {
            rewrite_tool_choice_obj(nested_fn, &mut used_names, &mut map);
        }
    }

    map.finalize_aliases(&used_names);
    map
}

fn translate_agent_message_item(item: &mut Value) {
    let Some(obj) = item.as_object() else {
        return;
    };
    let mut merged_text = String::new();
    if let Some(Value::Array(parts)) = obj.get("content") {
        for part in parts {
            let Some(part_obj) = part.as_object() else {
                continue;
            };
            match part_obj.get("type").and_then(Value::as_str) {
                Some("input_text") | Some("output_text") => {
                    if let Some(text) = part_obj.get("text").and_then(Value::as_str) {
                        merged_text.push_str(text);
                    }
                }
                Some("encrypted_content") => {
                    if let Some(enc) = part_obj.get("encrypted_content").and_then(Value::as_str) {
                        merged_text.push_str(enc);
                    }
                }
                _ => {}
            }
        }
    }
    if merged_text.is_empty() {
        let author = obj.get("author").and_then(Value::as_str).unwrap_or("");
        let recipient = obj.get("recipient").and_then(Value::as_str).unwrap_or("");
        merged_text = format!("Message from {author} to {recipient}");
    }
    *item = serde_json::json!({
        "type": "message",
        "role": "user",
        "content": [{ "type": "input_text", "text": merged_text }]
    });
}

fn rewrite_tool_choice_obj(
    tool_choice: &mut Map<String, Value>,
    used_names: &mut HashSet<String>,
    map: &mut NamespaceMap,
) {
    let ns_opt = tool_choice.remove("namespace").and_then(|v| match v {
        Value::String(s) if !s.is_empty() => Some(s),
        _ => None,
    });
    if let Some(ns) = ns_opt {
        if ns != "functions" {
            if let Some(orig_name) = tool_choice
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
            {
                let flat_name =
                    get_or_register_flat_name(&ns, &orig_name, used_names, map);
                tool_choice.insert("name".to_string(), Value::String(flat_name));
            }
        }
    }
}

fn namespace_missing_or_empty(obj: &Map<String, Value>) -> bool {
    !obj.get("namespace")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty())
}

fn unflatten_call_item(item: &mut Value, map: &NamespaceMap) -> bool {
    let Some(obj) = item.as_object_mut() else {
        return false;
    };
    let item_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
    let is_call = item_type == "function_call" || item_type == "custom_tool_call";
    if !is_call || !namespace_missing_or_empty(obj) {
        return false;
    }
    let is_function_call = item_type == "function_call";
    let Some(name) = obj.get("name").and_then(Value::as_str) else {
        return false;
    };
    if let Some((ns, orig_name)) = map.lookup(name) {
        let ns = ns.clone();
        let orig_name = orig_name.clone();
        obj.insert("name".to_string(), Value::String(orig_name.clone()));
        obj.insert("namespace".to_string(), Value::String(ns.clone()));
        if is_function_call
            && ns == "collaboration"
            && matches!(
                orig_name.as_str(),
                "spawn_agent" | "send_message" | "followup_task"
            )
            && matches!(obj.get("encrypted_function_args"), None | Some(Value::Null))
        {
            obj.insert(
                "encrypted_function_args".to_string(),
                Value::Array(Vec::new()),
            );
        }
        return true;
    }
    false
}

fn unflatten_response_json(val: &mut Value, map: &NamespaceMap) -> bool {
    if map.is_empty() {
        return false;
    }
    let Some(obj) = val.as_object_mut() else {
        return false;
    };
    let mut changed = false;

    if let Some(item) = obj.get_mut("item") {
        changed |= unflatten_call_item(item, map);
    }

    if let Some(Value::Object(response)) = obj.get_mut("response") {
        if let Some(Value::Array(output)) = response.get_mut("output") {
            for item in output {
                changed |= unflatten_call_item(item, map);
            }
        }
    }

    if let Some(Value::Array(output)) = obj.get_mut("output") {
        for item in output {
            changed |= unflatten_call_item(item, map);
        }
    }

    let is_call_args_event = obj.get("type").and_then(Value::as_str).is_some_and(|t| {
        t.starts_with("response.function_call_arguments.")
            || t.starts_with("response.custom_tool_call_input.")
    });
    if is_call_args_event && namespace_missing_or_empty(obj) {
        if let Some(name) = obj.get("name").and_then(Value::as_str) {
            if let Some((ns, orig_name)) = map.lookup(name) {
                obj.insert("name".to_string(), Value::String(orig_name.clone()));
                obj.insert("namespace".to_string(), Value::String(ns.clone()));
                changed = true;
            }
        }
    }
    changed
}

fn non_neg_i64(val: Option<&Value>) -> Option<i64> {
    let v = val?;
    if let Some(n) = v.as_i64() {
        Some(n.max(0))
    } else {
        v.as_u64().map(|n| i64::try_from(n).unwrap_or(i64::MAX))
    }
}

fn normalize_usage_object(usage: &mut Map<String, Value>) -> bool {
    let cache_read = non_neg_i64(usage.get("cache_read_input_tokens"));
    let cache_creation_opt = non_neg_i64(usage.get("cache_creation_input_tokens"));
    let has_anthropic_cache_fields = cache_read.is_some() || cache_creation_opt.is_some();
    let cache_creation = cache_creation_opt.unwrap_or(0);
    let mut changed = false;

    let mut input = match non_neg_i64(usage.get("input_tokens")) {
        Some(n) => {
            if usage.get("input_tokens").and_then(Value::as_i64) != Some(n) {
                usage.insert("input_tokens".to_string(), Value::from(n));
                changed = true;
            }
            n
        }
        None => {
            let fallback = non_neg_i64(usage.get("prompt_tokens")).unwrap_or(0);
            usage.insert("input_tokens".to_string(), Value::from(fallback));
            changed = true;
            fallback
        }
    };

    let output = match non_neg_i64(usage.get("output_tokens")) {
        Some(n) => {
            if usage.get("output_tokens").and_then(Value::as_i64) != Some(n) {
                usage.insert("output_tokens".to_string(), Value::from(n));
                changed = true;
            }
            n
        }
        None => {
            let fallback = non_neg_i64(usage.get("completion_tokens")).unwrap_or(0);
            usage.insert("output_tokens".to_string(), Value::from(fallback));
            changed = true;
            fallback
        }
    };

    let has_details_obj = usage
        .get("input_tokens_details")
        .is_some_and(Value::is_object);
    let cached = if cache_read.is_some() || has_details_obj {
        if !has_details_obj {
            usage.insert(
                "input_tokens_details".to_string(),
                Value::Object(Map::new()),
            );
            changed = true;
        }
        if let Some(Value::Object(details)) = usage.get_mut("input_tokens_details") {
            match non_neg_i64(details.get("cached_tokens")) {
                Some(0) if cache_read.is_some_and(|cr| cr > 0) => {
                    let cr = cache_read.unwrap_or(0);
                    details.insert("cached_tokens".to_string(), Value::from(cr));
                    changed = true;
                    cr
                }
                Some(n) => {
                    if details.get("cached_tokens").and_then(Value::as_i64) != Some(n) {
                        details.insert("cached_tokens".to_string(), Value::from(n));
                        changed = true;
                    }
                    n
                }
                None => {
                    let fallback = cache_read.unwrap_or(0);
                    details.insert("cached_tokens".to_string(), Value::from(fallback));
                    changed = true;
                    fallback
                }
            }
        } else {
            0
        }
    } else {
        0
    };

    if let Some(Value::Object(out_details)) = usage.get_mut("output_tokens_details") {
        let reasoning = non_neg_i64(out_details.get("reasoning_tokens")).unwrap_or(0);
        if out_details.get("reasoning_tokens").and_then(Value::as_i64) != Some(reasoning) {
            out_details.insert("reasoning_tokens".to_string(), Value::from(reasoning));
            changed = true;
        }
    }

    let mut total = non_neg_i64(usage.get("total_tokens")).unwrap_or(0);
    if has_anthropic_cache_fields {
        let folded = input.saturating_add(cached).saturating_add(cache_creation);
        if folded != input {
            input = folded;
            usage.insert("input_tokens".to_string(), Value::from(input));
            changed = true;
        }
        let sum_io = input.saturating_add(output);
        if (total <= 0 || total < sum_io) && sum_io > 0 {
            total = sum_io;
        }
    } else if cached > input {
        input = input.saturating_add(cached);
        usage.insert("input_tokens".to_string(), Value::from(input));
        changed = true;
        let sum_io = input.saturating_add(output);
        if (total <= 0 || total < sum_io) && sum_io > 0 {
            total = sum_io;
        }
    } else {
        let sum_io = input.saturating_add(output);
        if (total <= 0 && sum_io > 0)
            || (cached > 0 && input >= cached && total == sum_io.saturating_add(cached))
        {
            total = sum_io;
        }
    }

    if usage.get("total_tokens").and_then(Value::as_i64) != Some(total) {
        usage.insert("total_tokens".to_string(), Value::from(total));
        changed = true;
    }

    changed
}

fn normalize_response_usage(val: &mut Value) -> bool {
    if !matches!(
        val.get("type").and_then(Value::as_str),
        Some("response.completed" | "response.incomplete")
    ) {
        return false;
    }

    let has_response_usage = val
        .pointer("/response/usage")
        .is_some_and(Value::is_object);
    let usage_val = if has_response_usage {
        val.pointer_mut("/response/usage")
    } else if val.get("usage").is_some_and(Value::is_object) {
        val.get_mut("usage")
    } else {
        None
    };
    let Some(Value::Object(usage)) = usage_val else {
        return false;
    };

    normalize_usage_object(usage)
}

fn normalize_non_sse_response_usage(val: &mut Value) -> bool {
    if matches!(
        val.get("type").and_then(Value::as_str),
        Some("response.completed" | "response.incomplete")
    ) {
        return normalize_response_usage(val);
    }
    if let Some(Value::Object(usage)) = val.get_mut("usage") {
        return normalize_usage_object(usage);
    }
    if let Some(Value::Object(usage)) = val.pointer_mut("/response/usage") {
        return normalize_usage_object(usage);
    }
    false
}

fn extract_error_message(parsed: Option<&Value>, raw_text: &str) -> String {
    if let Some(val) = parsed {
        let candidates = [
            val.pointer("/error/message"),
            val.pointer("/error/error/message"),
            val.get("error").filter(|v| v.is_string()),
            val.get("message"),
            val.get("detail"),
        ];
        for candidate in candidates.into_iter().flatten() {
            if let Some(s) = candidate.as_str() {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_string();
                }
            }
        }
    }
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        "context length exceeded".to_string()
    } else {
        trimmed.to_string()
    }
}

fn normalize_context_overflow_error(status: u16, body: &[u8]) -> Option<Vec<u8>> {
    if !(status == 400 || status == 413)
        || body.is_empty()
        || body.len() > MAX_ERROR_NORMALIZE_BYTES
    {
        return None;
    }

    let parsed = serde_json::from_slice::<Value>(body).ok();
    let has_context_length_code = parsed
        .as_ref()
        .and_then(|val| val.pointer("/error/code"))
        .and_then(Value::as_str)
        == Some("context_length_exceeded");
    if status == 400 && has_context_length_code {
        return None;
    }

    let raw_text = String::from_utf8_lossy(body);
    let lower = raw_text.to_ascii_lowercase();
    let is_overflow = has_context_length_code
        || [
            "context_length_exceeded",
            "prompt is too long",
            "maximum context length",
            "context window",
            "too many tokens",
            "input is too long",
            "exceeds context length",
            "exceeded model's maximum context",
        ]
        .iter()
        .any(|needle| lower.contains(needle));

    if !is_overflow {
        return None;
    }

    let message = extract_error_message(parsed.as_ref(), &raw_text);
    let payload = serde_json::json!({
        "error": {
            "message": message,
            "type": "invalid_request_error",
            "code": "context_length_exceeded",
        }
    });
    serde_json::to_vec(&payload).ok()
}

fn normalize_sse_context_overflow_error(status: u16, body: &[u8]) -> Option<Vec<u8>> {
    if !(status == 400 || status == 413)
        || body.is_empty()
        || body.len() > MAX_ERROR_NORMALIZE_BYTES
    {
        return None;
    }

    if serde_json::from_slice::<Value>(body).is_ok() {
        return normalize_context_overflow_error(status, body);
    }

    let raw_text = String::from_utf8_lossy(body);
    let mut data_lines: Vec<&str> = Vec::new();
    let mut events: Vec<String> = Vec::new();
    for line in raw_text.lines() {
        let trimmed = line.trim_end_matches('\r');
        if trimmed.is_empty() {
            if !data_lines.is_empty() {
                events.push(data_lines.join("\n"));
                data_lines.clear();
            }
        } else if let Some(after_colon) = trimmed.strip_prefix("data:") {
            let payload = after_colon.strip_prefix(' ').unwrap_or(after_colon);
            data_lines.push(payload);
        }
    }
    if !data_lines.is_empty() {
        events.push(data_lines.join("\n"));
    }

    for payload in &events {
        let trimmed = payload.trim();
        if trimmed.is_empty() || trimmed == "[DONE]" {
            continue;
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
            if let Some(norm) = normalize_context_overflow_error(status, trimmed.as_bytes()) {
                return Some(norm);
            }
            if status == 400
                && parsed
                    .pointer("/error/code")
                    .and_then(Value::as_str)
                    == Some("context_length_exceeded")
            {
                let message = extract_error_message(Some(&parsed), trimmed);
                let out = serde_json::json!({
                    "error": {
                        "message": message,
                        "type": "invalid_request_error",
                        "code": "context_length_exceeded",
                    }
                });
                return serde_json::to_vec(&out).ok();
            }
        } else if let Some(norm) = normalize_context_overflow_error(status, trimmed.as_bytes()) {
            return Some(norm);
        }
    }

    normalize_context_overflow_error(status, body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn validates_upstream_base_url_policy() {
        let https = validate_upstream_base_url("https://router.mesosfer.cloud/v1/").unwrap();
        assert_eq!(https.upstream_origin, "https://router.mesosfer.cloud");
        assert_eq!(https.upstream_base_path, "/v1");
        assert_eq!(https.upstream_base_url, "https://router.mesosfer.cloud/v1");

        let root_https = validate_upstream_base_url("https://router.example/").unwrap();
        assert_eq!(root_https.upstream_origin, "https://router.example");
        assert_eq!(root_https.upstream_base_path, "");

        assert!(validate_upstream_base_url("http://localhost:8080/v1").is_ok());
        assert!(validate_upstream_base_url("http://127.0.0.1:4000/v1").is_ok());
        assert!(validate_upstream_base_url("http://[::1]:4000/v1").is_ok());

        for bad in [
            "",
            "   ",
            "http://router.example/v1",
            "http://localhost.evil.example/v1",
            "ftp://router.example/v1",
            "https://",
            "https://user:pass@router.example/v1",
            "https://router.example/v1?x=1",
            "https://router.example/v1#frag",
            "https://router .example/v1",
            "https://router.example/v1\n",
            "https://router.example:abc/v1",
            "https://[::1/v1",
        ] {
            assert!(
                validate_upstream_base_url(bad).is_err(),
                "expected error for {bad:?}"
            );
        }
    }

    #[test]
    fn resolves_target_urls_without_doubling_base_path() {
        let with_v1 = validate_upstream_base_url("https://router.example/v1/").unwrap();
        assert_eq!(
            resolve_target_url(&with_v1, "/v1/responses"),
            "https://router.example/v1/responses"
        );
        assert_eq!(
            resolve_target_url(&with_v1, "/v1?a=1"),
            "https://router.example/v1?a=1"
        );
        assert_eq!(
            resolve_target_url(&with_v1, "/v1"),
            "https://router.example/v1"
        );
        assert_eq!(
            resolve_target_url(&with_v1, "/v10/responses"),
            "https://router.example/v1/v10/responses"
        );
        assert_eq!(
            resolve_target_url(&with_v1, "/responses"),
            "https://router.example/v1/responses"
        );
        assert_eq!(
            resolve_target_url(&with_v1, "models"),
            "https://router.example/v1/models"
        );

        let no_path = validate_upstream_base_url("https://router.example").unwrap();
        assert_eq!(
            resolve_target_url(&no_path, "/responses"),
            "https://router.example/responses"
        );
        assert_eq!(
            resolve_target_url(&no_path, "v1/models"),
            "https://router.example/v1/models"
        );
    }

    #[test]
    fn rejects_raw_and_decoded_path_traversal() {
        assert!(!path_has_traversal("/v1/responses"));
        assert!(!path_has_traversal("/v1/models?q=a..b"));
        assert!(path_has_traversal("/v1/../secret"));
        assert!(path_has_traversal("/v1/%2e%2e/secret"));
        assert!(path_has_traversal("/v1/%2E.%2fsecret"));
        assert!(path_has_traversal("/v1/%2e%2e%5csecret"));
        assert!(path_has_traversal("/v1/%252e%252e/secret"));
        assert!(path_has_traversal(".."));
    }

    #[test]
    fn flattens_v2_v1_functions_mcp_truncation_and_preserves_encrypted_property() {
        let long_mcp_ns = "mcp__super_long_enterprise_connector_server_identifier";
        let long_tool_name = "create_or_update_repository_deployment_environment_variable";

        let mut req = json!({
            "model": "gpt-5.3-codex",
            "tools": [
                {
                    "type": "function",
                    "name": "shell",
                    "parameters": {
                        "type": "object",
                        "encrypted": true,
                        "properties": {
                            "encrypted": {
                                "type": "string",
                                "encrypted": true,
                                "description": "user property literally named encrypted"
                            },
                            "nested": {
                                "type": "array",
                                "items": {
                                    "type": "object",
                                    "encrypted": false,
                                    "properties": {
                                        "secret": { "type": "string", "encrypted": true }
                                    }
                                }
                            }
                        },
                        "additionalProperties": { "type": "string", "encrypted": true },
                        "$defs": {
                            "Extra": { "type": "object", "encrypted": true, "properties": {} }
                        }
                    }
                },
                {
                    "type": "namespace",
                    "name": "functions",
                    "description": "",
                    "tools": [
                        {
                            "type": "custom",
                            "name": "apply_patch",
                            "defer_loading": true,
                            "format": { "type": "grammar", "syntax": "lark", "definition": "..." }
                        }
                    ]
                },
                {
                    "type": "namespace",
                    "name": "collaboration",
                    "description": "Tools for spawning and managing sub-agents.",
                    "tools": [
                        {
                            "type": "function",
                            "name": "spawn_agent",
                            "defer_loading": true,
                            "parameters": {
                                "type": "object",
                                "encrypted": true,
                                "properties": {
                                    "task": { "type": "string", "encrypted": true }
                                }
                            }
                        },
                        {
                            "type": "function",
                            "name": "shell",
                            "parameters": { "type": "object", "properties": {} }
                        }
                    ]
                },
                {
                    "type": "namespace",
                    "name": "multi_agent_v1",
                    "description": "Legacy V1",
                    "tools": [
                        {
                            "type": "function",
                            "name": "spawn_agent",
                            "parameters": { "type": "object", "properties": {} }
                        }
                    ]
                },
                {
                    "type": "namespace",
                    "name": "mcp__github",
                    "description": "GitHub MCP",
                    "tools": [
                        {
                            "type": "function",
                            "name": "create.issue",
                            "defer_loading": false,
                            "parameters": { "type": "object", "properties": {} }
                        }
                    ]
                },
                {
                    "type": "namespace",
                    "name": long_mcp_ns,
                    "description": "Long MCP",
                    "tools": [
                        {
                            "type": "function",
                            "name": long_tool_name,
                            "parameters": { "type": "object", "properties": {} }
                        }
                    ]
                }
            ]
        });

        let map = rewrite_responses_request(&mut req);
        let tools = req["tools"].as_array().unwrap();
        let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();

        // Top-level + functions unwrapped + V2 direct + collision fallback + MCP prefixed + truncated.
        assert_eq!(names[0], "shell");
        assert_eq!(names[1], "apply_patch");
        assert_eq!(names[2], "spawn_agent");
        assert_eq!(names[3], "collaboration__shell");
        assert_eq!(names[4], "multi_agent_v1__spawn_agent");
        assert_eq!(names[5], "mcp__github__create_issue");
        assert!(names[6].len() <= 64);
        assert!(names[6].starts_with("mcp__super_long_enterprise_connector_server_identifier_"));
        assert!(names
            .iter()
            .all(|n| !n.is_empty() && n.len() <= 64 && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')));

        // No namespace tools or defer_loading remain.
        assert!(tools.iter().all(|t| t["type"] != "namespace"));
        assert!(tools.iter().all(|t| t.get("defer_loading").is_none()));

        // Boolean `"encrypted"` markers removed everywhere EXCEPT property entry `"properties": {"encrypted": ...}`.
        let shell_params = &tools[0]["parameters"];
        assert!(shell_params.get("encrypted").is_none());
        assert!(shell_params["properties"].get("encrypted").is_some());
        assert!(shell_params["properties"]["encrypted"].get("encrypted").is_none());
        assert!(shell_params["properties"]["nested"]["items"].get("encrypted").is_none());
        assert!(shell_params["properties"]["nested"]["items"]["properties"]["secret"]
            .get("encrypted")
            .is_none());
        assert!(shell_params["additionalProperties"].get("encrypted").is_none());
        assert!(shell_params["$defs"]["Extra"].get("encrypted").is_none());
        assert!(tools[2]["parameters"].get("encrypted").is_none());
        assert!(tools[2]["parameters"]["properties"]["task"].get("encrypted").is_none());

        // Mapping & fallback alias lookups.
        assert_eq!(
            map.lookup("spawn_agent"),
            Some(&("collaboration".to_string(), "spawn_agent".to_string()))
        );
        assert_eq!(
            map.lookup("collaboration__spawn_agent"),
            Some(&("collaboration".to_string(), "spawn_agent".to_string()))
        );
        assert_eq!(
            map.lookup("multi_agent_v1__spawn_agent"),
            Some(&("multi_agent_v1".to_string(), "spawn_agent".to_string()))
        );
        assert_eq!(
            map.lookup("mcp__github__create_issue"),
            Some(&("mcp__github".to_string(), "create.issue".to_string()))
        );
        assert_eq!(
            map.lookup(names[6]),
            Some(&(long_mcp_ns.to_string(), long_tool_name.to_string()))
        );
        // `functions` unwrapped without recording a namespace mapping.
        assert_eq!(map.lookup("apply_patch"), None);
    }

    #[test]
    fn rewrites_input_history_and_tool_choice_and_strips_encrypted_fields() {
        let mut req = json!({
            "tools": [
                {
                    "type": "namespace",
                    "name": "collaboration",
                    "tools": [
                        { "type": "function", "name": "spawn_agent", "parameters": { "type": "object" } }
                    ]
                }
            ],
            "input": [
                {
                    "type": "function_call",
                    "call_id": "c1",
                    "name": "spawn_agent",
                    "namespace": "collaboration",
                    "arguments": "{\"task\":\"hi\"}",
                    "encrypted_function_args": ["secret"],
                    "internal_chat_message_metadata_passthrough": { "executed": true }
                },
                {
                    "type": "function_call_output",
                    "call_id": "c1",
                    "output": "ok",
                    "encrypted_function_args": [],
                    "internal_chat_message_metadata_passthrough": {}
                },
                {
                    "type": "custom_tool_call",
                    "call_id": "c2",
                    "name": "apply_patch",
                    "namespace": "functions",
                    "input": "*** Begin Patch",
                    "encrypted_function_args": ["x"]
                },
                {
                    "type": "function_call",
                    "call_id": "c3",
                    "name": "wait_agent",
                    "namespace": "multi_agent_v1",
                    "arguments": "{}"
                }
            ],
            "tool_choice": {
                "type": "function",
                "namespace": "collaboration",
                "name": "spawn_agent"
            }
        });

        let map = rewrite_responses_request(&mut req);
        let input = req["input"].as_array().unwrap();

        assert_eq!(input[0]["name"], "spawn_agent");
        assert!(input[0].get("namespace").is_none());
        assert!(input[0].get("encrypted_function_args").is_none());
        assert!(input[0]
            .get("internal_chat_message_metadata_passthrough")
            .is_none());

        assert!(input[1].get("encrypted_function_args").is_none());
        assert!(input[1]
            .get("internal_chat_message_metadata_passthrough")
            .is_none());

        assert_eq!(input[2]["name"], "apply_patch");
        assert!(input[2].get("namespace").is_none());
        assert!(input[2].get("encrypted_function_args").is_none());

        // `wait_agent` from `multi_agent_v1` wasn't in `tools`, so it was deterministically registered.
        assert_eq!(input[3]["name"], "wait_agent");
        assert!(input[3].get("namespace").is_none());
        assert_eq!(
            map.lookup("wait_agent"),
            Some(&("multi_agent_v1".to_string(), "wait_agent".to_string()))
        );

        assert_eq!(req["tool_choice"]["name"], "spawn_agent");
        assert!(req["tool_choice"].get("namespace").is_none());
    }

    #[test]
    fn unflattens_sse_and_non_streaming_responses() {
        let mut req = json!({
            "tools": [
                {
                    "type": "namespace",
                    "name": "collaboration",
                    "tools": [
                        { "type": "function", "name": "spawn_agent", "parameters": { "type": "object" } }
                    ]
                },
                {
                    "type": "namespace",
                    "name": "mcp__srv",
                    "tools": [
                        { "type": "custom", "name": "run_sql" }
                    ]
                }
            ]
        });
        let map = rewrite_responses_request(&mut req);

        // response.output_item.added
        let mut added = json!({
            "type": "response.output_item.added",
            "item": { "type": "function_call", "call_id": "c1", "name": "spawn_agent", "arguments": "" }
        });
        unflatten_response_json(&mut added, &map);
        assert_eq!(added["item"]["name"], "spawn_agent");
        assert_eq!(added["item"]["namespace"], "collaboration");

        // response.output_item.done with fallback alias
        let mut done = json!({
            "type": "response.output_item.done",
            "item": { "type": "custom_tool_call", "call_id": "c2", "name": "mcp__srv__run_sql", "namespace": "" }
        });
        unflatten_response_json(&mut done, &map);
        assert_eq!(done["item"]["name"], "run_sql");
        assert_eq!(done["item"]["namespace"], "mcp__srv");

        // response.completed
        let mut completed = json!({
            "type": "response.completed",
            "response": {
                "id": "resp_1",
                "output": [
                    { "type": "function_call", "call_id": "c1", "name": "collaboration__spawn_agent", "arguments": "{}" }
                ]
            }
        });
        unflatten_response_json(&mut completed, &map);
        assert_eq!(completed["response"]["output"][0]["name"], "spawn_agent");
        assert_eq!(completed["response"]["output"][0]["namespace"], "collaboration");

        // response.function_call_arguments.done
        let mut fc_args = json!({
            "type": "response.function_call_arguments.done",
            "item_id": "fc_1",
            "name": "spawn_agent",
            "arguments": "{}"
        });
        unflatten_response_json(&mut fc_args, &map);
        assert_eq!(fc_args["name"], "spawn_agent");
        assert_eq!(fc_args["namespace"], "collaboration");

        // non-streaming output
        let mut non_stream = json!({
            "id": "resp_2",
            "output": [
                { "type": "function_call", "call_id": "c1", "name": "spawn_agent", "arguments": "{}" }
            ]
        });
        unflatten_response_json(&mut non_stream, &map);
        assert_eq!(non_stream["output"][0]["name"], "spawn_agent");
        assert_eq!(non_stream["output"][0]["namespace"], "collaboration");
    }

    #[test]
    fn scrubs_secrets_and_upstream_urls_in_errors() {
        let cfg = validate_upstream_base_url("https://router.mesosfer.cloud/v1").unwrap();
        let headers = vec![("Authorization".to_string(), "Bearer sk-secret-123".to_string())];
        let secrets = collect_secrets(&headers);
        let scrubbed = scrub_curl_error(
            "curl: (7) Failed to connect to https://router.mesosfer.cloud/v1/responses using Bearer sk-secret-123",
            "https://router.mesosfer.cloud/v1/responses",
            &cfg,
            &secrets,
        );
        assert!(!scrubbed.contains("sk-secret-123"), "{scrubbed}");
        assert!(!scrubbed.contains("router.mesosfer.cloud"), "{scrubbed}");
        assert!(scrubbed.contains("[REDACTED]"), "{scrubbed}");
    }

    fn read_test_http_request(stream: &mut TcpStream) -> (String, String, Vec<u8>) {
        let mut reader = BufReader::new(stream);
        let req = read_http_request(&mut reader).unwrap().unwrap();
        (req.method, req.target, req.body)
    }

    fn send_http_request(port: u16, raw_req: &[u8]) -> String {
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client.write_all(raw_req).unwrap();
        client.flush().unwrap();
        let mut resp = Vec::new();
        client.read_to_end(&mut resp).unwrap();
        String::from_utf8_lossy(&resp).into_owned()
    }

    fn decode_chunked_http_body(body: &str) -> String {
        let mut out = String::new();
        let mut rest = body;
        while let Some((size_line, after_size)) = rest.split_once("\r\n") {
            let size = usize::from_str_radix(size_line.trim(), 16).unwrap();
            if size == 0 {
                break;
            }
            out.push_str(&after_size[..size]);
            rest = &after_size[size + 2..];
        }
        out
    }

    #[test]
    fn end_to_end_loopback_sse_and_non_streaming_and_concurrent_drop() {
        let upstream_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        let handled = Arc::new(AtomicUsize::new(0));
        let handled_srv = Arc::clone(&handled);
        let stop_upstream = Arc::new(AtomicBool::new(false));
        let stop_srv = Arc::clone(&stop_upstream);

        let upstream_handle = std::thread::spawn(move || {
            for conn in upstream_listener.incoming() {
                if stop_srv.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(mut sock) = conn else { continue };
                let count_ref = Arc::clone(&handled_srv);
                std::thread::spawn(move || {
                    let (_method, target, body) = read_test_http_request(&mut sock);
                    count_ref.fetch_add(1, Ordering::SeqCst);

                    if !target.ends_with("/responses") {
                        let resp = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"data\":[]}";
                        let _ = sock.write_all(resp);
                        return;
                    }

                    let parsed: Value = serde_json::from_slice(&body).unwrap();
                    let has_namespace_tool = parsed["tools"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|t| t["type"] == "namespace");
                    if has_namespace_tool {
                        let err = br#"{"error":"namespace tools unsupported"}"#;
                        let head = format!(
                            "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            err.len()
                        );
                        let _ = sock.write_all(head.as_bytes());
                        let _ = sock.write_all(err);
                        return;
                    }

                    let has_spawn_agent = parsed["tools"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|t| t["type"] == "function" && t["name"] == "spawn_agent");
                    assert!(has_spawn_agent, "expected flattened spawn_agent tool");

                    if parsed["stream"].as_bool() == Some(true) {
                        let head = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
                        let _ = sock.write_all(head);
                        let ev1 = format!(
                            "event: response.output_item.added\ndata: {}\n\n",
                            json!({
                                "type": "response.output_item.added",
                                "item": { "type": "function_call", "call_id": "call_1", "name": "spawn_agent", "arguments": "" }
                            })
                        );
                        let _ = sock.write_all(ev1.as_bytes());
                        let _ = sock.flush();

                        let ev2 = format!(
                            "event: response.completed\ndata: {}\n\n",
                            json!({
                                "type": "response.completed",
                                "response": {
                                    "id": "resp_stream",
                                    "output": [
                                        { "type": "function_call", "call_id": "call_1", "name": "spawn_agent", "arguments": "{\"task\":\"go\"}" }
                                    ]
                                }
                            })
                        );
                        let _ = sock.write_all(ev2.as_bytes());
                        let _ = sock.write_all(b"data: [DONE]\n\n");
                        let _ = sock.flush();
                    } else {
                        let payload = serde_json::to_vec(&json!({
                            "id": "resp_sync",
                            "output": [
                                { "type": "function_call", "call_id": "call_2", "name": "spawn_agent", "arguments": "{\"task\":\"sync\"}" }
                            ]
                        }))
                        .unwrap();
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            payload.len()
                        );
                        let _ = sock.write_all(head.as_bytes());
                        let _ = sock.write_all(&payload);
                        let _ = sock.flush();
                    }
                });
            }
        });

        let bridge =
            RouterNamespaceBridge::start(&format!("http://127.0.0.1:{upstream_port}/v1")).unwrap();
        let local_url = bridge.local_base_url().to_string();
        let port_str = local_url
            .strip_prefix("http://127.0.0.1:")
            .unwrap()
            .strip_suffix("/v1")
            .unwrap();
        let bridge_port: u16 = port_str.parse().unwrap();

        // 1. Streaming SSE request + concurrent non-streaming request.
        let sse_body = serde_json::to_vec(&json!({
            "model": "gpt-5.3-codex",
            "stream": true,
            "tools": [
                {
                    "type": "namespace",
                    "name": "collaboration",
                    "tools": [
                        { "type": "function", "name": "spawn_agent", "parameters": { "type": "object", "properties": {} } }
                    ]
                }
            ],
            "input": []
        }))
        .unwrap();
        let sync_body = serde_json::to_vec(&json!({
            "model": "gpt-5.3-codex",
            "stream": false,
            "tools": [
                {
                    "type": "namespace",
                    "name": "collaboration",
                    "tools": [
                        { "type": "function", "name": "spawn_agent", "parameters": { "type": "object", "properties": {} } }
                    ]
                }
            ],
            "input": []
        }))
        .unwrap();

        let h1 = std::thread::spawn(move || {
            let req = format!(
                "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{bridge_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                sse_body.len()
            );
            let mut full = req.into_bytes();
            full.extend_from_slice(&sse_body);
            send_http_request(bridge_port, &full)
        });
        let sync_body_thread = sync_body.clone();
        let h2 = std::thread::spawn(move || {
            let req = format!(
                "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{bridge_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                sync_body_thread.len()
            );
            let mut full = req.into_bytes();
            full.extend_from_slice(&sync_body_thread);
            send_http_request(bridge_port, &full)
        });

        let sse_resp = h1.join().unwrap();
        let (sse_head, sse_raw_body) = sse_resp.split_once("\r\n\r\n").unwrap();
        assert!(sse_head.starts_with("HTTP/1.1 200 OK"), "{sse_head}");
        assert!(sse_head.to_ascii_lowercase().contains("transfer-encoding: chunked"));
        assert!(sse_raw_body.ends_with("0\r\n\r\n"), "{sse_raw_body:?}");
        let decoded_sse = decode_chunked_http_body(sse_raw_body);
        assert!(decoded_sse.contains("\"namespace\":\"collaboration\""), "{decoded_sse}");
        assert!(decoded_sse.contains("\"encrypted_function_args\":[]"), "{decoded_sse}");
        assert!(decoded_sse.contains("data: [DONE]"), "{decoded_sse}");

        let sync_resp = h2.join().unwrap();
        let (sync_head, sync_raw_body) = sync_resp.split_once("\r\n\r\n").unwrap();
        assert!(sync_head.starts_with("HTTP/1.1 200 OK"), "{sync_head}");
        let sync_json: Value = serde_json::from_str(sync_raw_body).unwrap();
        assert_eq!(sync_json["output"][0]["name"], "spawn_agent");
        assert_eq!(sync_json["output"][0]["namespace"], "collaboration");
        assert_eq!(sync_json["output"][0]["encrypted_function_args"], json!([]));

        // 2. Traversal rejection check.
        let bad_resp = send_http_request(
            bridge_port,
            format!("GET /v1/%2e%2e/etc/passwd HTTP/1.1\r\nHost: 127.0.0.1:{bridge_port}\r\n\r\n")
                .as_bytes(),
        );
        assert!(bad_resp.starts_with("HTTP/1.1 400 Bad Request"), "{bad_resp}");

        // 3. Expect: 100-continue + Transfer-Encoding: chunked request body.
        let mut chunked_client = TcpStream::connect(("127.0.0.1", bridge_port)).unwrap();
        let chunked_headers = format!(
            "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{bridge_port}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nExpect: 100-continue\r\n\r\n"
        );
        chunked_client.write_all(chunked_headers.as_bytes()).unwrap();
        chunked_client.flush().unwrap();
        let mut cont_buf = [0u8; 64];
        let cont_n = chunked_client.read(&mut cont_buf).unwrap();
        let cont_str = String::from_utf8_lossy(&cont_buf[..cont_n]);
        assert!(cont_str.starts_with("HTTP/1.1 100 Continue\r\n\r\n"), "{cont_str}");

        let chunk_frame = format!("{:x}\r\n{}\r\n0\r\n\r\n", sync_body.len(), String::from_utf8_lossy(&sync_body));
        chunked_client.write_all(chunk_frame.as_bytes()).unwrap();
        chunked_client.flush().unwrap();
        let mut chunked_resp_bytes = Vec::new();
        chunked_client.read_to_end(&mut chunked_resp_bytes).unwrap();
        let chunked_resp = String::from_utf8_lossy(&chunked_resp_bytes);
        let (c_head, c_body) = chunked_resp.split_once("\r\n\r\n").unwrap();
        assert!(c_head.starts_with("HTTP/1.1 200 OK"), "{c_head}");
        let c_json: Value = serde_json::from_str(c_body).unwrap();
        assert_eq!(c_json["output"][0]["namespace"], "collaboration");

        // 4. Drop shuts down listener cleanly.
        drop(bridge);
        assert!(TcpStream::connect(("127.0.0.1", bridge_port)).is_err());

        assert!(handled.load(Ordering::SeqCst) >= 3);
        stop_upstream.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(("127.0.0.1", upstream_port));
        let _ = upstream_handle.join();
    }

    #[test]
    fn skips_1xx_headers_and_handles_bad_gateway_without_leaking_secrets() {
        // Test 1xx header block skipping directly via read_upstream_response_head.
        let raw_1xx = b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nLink: </x>; rel=preload\r\n\r\nHTTP/2 200 \r\ncontent-type: text/event-stream\r\n\r\ndata: ok\n\n";
        let mut cursor = BufReader::new(&raw_1xx[..]);
        let head = read_upstream_response_head(&mut cursor).unwrap();
        assert_eq!(head.status, 200);
        assert_eq!(head.reason, "OK");
        let (_, is_sse) = filter_response_headers(&head.headers);
        assert!(is_sse);

        // Bind and immediately drop a TCP listener to obtain an unused closed loopback port.
        let dead_port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let bridge =
            RouterNamespaceBridge::start(&format!("http://127.0.0.1:{dead_port}/v1")).unwrap();
        let bridge_port: u16 = bridge
            .local_base_url()
            .strip_prefix("http://127.0.0.1:")
            .unwrap()
            .strip_suffix("/v1")
            .unwrap()
            .parse()
            .unwrap();

        let resp = send_http_request(
            bridge_port,
            format!(
                "GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1:{bridge_port}\r\nAuthorization: Bearer sk-super-secret-xyz\r\n\r\n"
            )
            .as_bytes(),
        );
        assert!(resp.starts_with("HTTP/1.1 502 Bad Gateway"), "{resp}");
        assert!(!resp.contains("sk-super-secret-xyz"), "{resp}");
        assert!(!resp.contains(&dead_port.to_string()), "{resp}");
    }

    #[test]
    fn enforces_64_char_collision_suffixes_and_safe_alias_disambiguation() {
        let long_ns = "mcp__server_name_with_dots_and_very_long_prefix_0123456789";
        let mut req = json!({
            "tools": [
                {
                    "type": "function",
                    "name": "collaboration__spawn_agent",
                    "parameters": { "type": "object", "properties": {} }
                },
                {
                    "type": "namespace",
                    "name": "collaboration",
                    "tools": [
                        { "type": "function", "name": "spawn_agent", "parameters": { "type": "object" } }
                    ]
                },
                {
                    "type": "namespace",
                    "name": long_ns,
                    "tools": [
                        { "type": "function", "name": "action_alpha", "parameters": { "type": "object" } },
                        { "type": "function", "name": "action_alpha", "parameters": { "type": "object" } }
                    ]
                }
            ]
        });
        let map = rewrite_responses_request(&mut req);
        let tools = req["tools"].as_array().unwrap();
        let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();

        // Top-level `collaboration__spawn_agent` is preserved and NOT hijacked by alias.
        assert_eq!(names[0], "collaboration__spawn_agent");
        assert_eq!(names[1], "spawn_agent");
        assert_eq!(map.lookup("collaboration__spawn_agent"), None);
        assert_eq!(
            map.lookup("spawn_agent"),
            Some(&("collaboration".to_string(), "spawn_agent".to_string()))
        );

        // Collision on >64-char name produces `_2` suffix fitting within 64 chars.
        assert!(names[2].len() <= 64);
        assert!(names[3].len() <= 64);
        assert_ne!(names[2], names[3]);
        assert!(names[3].ends_with("_2"), "{}", names[3]);
    }

    #[test]
    fn translates_agent_message_items_to_user_messages() {
        let mut req = json!({
            "tools": [],
            "input": [
                {
                    "type": "agent_message",
                    "id": "amsg_123",
                    "author": "/root/worker",
                    "recipient": "/root",
                    "internal_chat_message_metadata_passthrough": { "sender": "worker" },
                    "content": [
                        { "type": "input_text", "text": "Message Type: MESSAGE\nPayload:\n" },
                        { "type": "encrypted_content", "encrypted_content": "cipher-or-payload" }
                    ]
                },
                {
                    "type": "agent_message",
                    "id": "amsg_456",
                    "author": "/root",
                    "recipient": "/root/worker",
                    "content": [
                        { "type": "input_text", "text": "Hello worker" },
                        { "type": "output_text", "text": "!" }
                    ]
                },
                {
                    "type": "agent_message",
                    "id": "amsg_789",
                    "author": "planner",
                    "recipient": "coder",
                    "content": []
                }
            ]
        });

        let _ = rewrite_responses_request(&mut req);
        let input = req["input"].as_array().unwrap();
        assert_eq!(input.len(), 3);

        assert_eq!(
            input[0],
            json!({
                "type": "message",
                "role": "user",
                "content": [{ "type": "input_text", "text": "Message Type: MESSAGE\nPayload:\ncipher-or-payload" }]
            })
        );
        assert!(input[0].get("id").is_none());
        assert!(input[0].get("author").is_none());
        assert!(input[0].get("recipient").is_none());
        assert!(input[0]
            .get("internal_chat_message_metadata_passthrough")
            .is_none());

        assert_eq!(
            input[1],
            json!({
                "type": "message",
                "role": "user",
                "content": [{ "type": "input_text", "text": "Hello worker!" }]
            })
        );
        assert_eq!(
            input[2],
            json!({
                "type": "message",
                "role": "user",
                "content": [{ "type": "input_text", "text": "Message from planner to coder" }]
            })
        );
    }

    #[test]
    fn injects_empty_encrypted_function_args_for_collaboration_message_calls_only() {
        let mut req = json!({
            "tools": [
                {
                    "type": "namespace",
                    "name": "collaboration",
                    "tools": [
                        { "type": "function", "name": "spawn_agent", "parameters": { "type": "object" } },
                        { "type": "function", "name": "send_message", "parameters": { "type": "object" } },
                        { "type": "function", "name": "followup_task", "parameters": { "type": "object" } },
                        { "type": "function", "name": "wait_agent", "parameters": { "type": "object" } },
                        { "type": "custom", "name": "send_message" }
                    ]
                },
                {
                    "type": "namespace",
                    "name": "mcp__srv",
                    "tools": [
                        { "type": "function", "name": "spawn_agent", "parameters": { "type": "object" } }
                    ]
                }
            ]
        });
        let map = rewrite_responses_request(&mut req);

        let mut resp = json!({
            "output": [
                { "type": "function_call", "call_id": "c1", "name": "spawn_agent", "arguments": "{}" },
                { "type": "function_call", "call_id": "c2", "name": "send_message", "arguments": "{}", "encrypted_function_args": null },
                { "type": "function_call", "call_id": "c3", "name": "followup_task", "arguments": "{}" },
                { "type": "function_call", "call_id": "c4", "name": "wait_agent", "arguments": "{}" },
                { "type": "custom_tool_call", "call_id": "c5", "name": "collaboration__send_message", "input": "hi" },
                { "type": "function_call", "call_id": "c6", "name": "mcp__srv__spawn_agent", "arguments": "{}" },
                { "type": "function_call", "call_id": "c7", "name": "spawn_agent", "arguments": "{}", "encrypted_function_args": ["existing"] }
            ]
        });
        unflatten_response_json(&mut resp, &map);
        let out = resp["output"].as_array().unwrap();

        assert_eq!(out[0]["namespace"], "collaboration");
        assert_eq!(out[0]["encrypted_function_args"], json!([]));
        assert_eq!(out[1]["namespace"], "collaboration");
        assert_eq!(out[1]["encrypted_function_args"], json!([]));
        assert_eq!(out[2]["namespace"], "collaboration");
        assert_eq!(out[2]["encrypted_function_args"], json!([]));

        // Not injected on wait_agent, custom_tool_call, mcp__*, or existing non-null array.
        assert_eq!(out[3]["namespace"], "collaboration");
        assert!(out[3].get("encrypted_function_args").is_none());
        assert_eq!(out[4]["namespace"], "collaboration");
        assert!(out[4].get("encrypted_function_args").is_none());
        assert_eq!(out[5]["namespace"], "mcp__srv");
        assert!(out[5].get("encrypted_function_args").is_none());
        assert_eq!(out[6]["encrypted_function_args"], json!(["existing"]));
    }

    #[test]
    fn truncates_scrubbed_curl_errors_at_utf8_char_boundary() {
        let cfg = validate_upstream_base_url("https://router.mesosfer.cloud/v1").unwrap();
        // 510 ASCII bytes + 4-byte emoji = 514 bytes; byte 512 lands inside the emoji.
        let mut msg = "a".repeat(510);
        msg.push('😀');
        msg.push_str("tail");
        let scrubbed = scrub_curl_error(&msg, "https://router.mesosfer.cloud/v1/responses", &cfg, &[]);
        assert_eq!(scrubbed.len(), 510);
        assert!(scrubbed.is_char_boundary(scrubbed.len()));
    }

    #[test]
    fn handles_nested_tool_choice_custom_tool_call_input_and_invalid_response_headers() {
        let mut req = json!({
            "tools": [
                {
                    "type": "namespace",
                    "name": "mcp__db",
                    "tools": [
                        { "type": "custom", "name": "sql" }
                    ]
                }
            ],
            "tool_choice": {
                "type": "function",
                "function": {
                    "namespace": "mcp__db",
                    "name": "sql"
                }
            }
        });
        let map = rewrite_responses_request(&mut req);
        assert_eq!(req["tool_choice"]["function"]["name"], "mcp__db__sql");
        assert!(req["tool_choice"]["function"].get("namespace").is_none());

        let mut ev = json!({
            "type": "response.custom_tool_call_input.done",
            "item_id": "ctc_1",
            "name": "mcp__db__sql",
            "input": "SELECT 1"
        });
        unflatten_response_json(&mut ev, &map);
        assert_eq!(ev["name"], "sql");
        assert_eq!(ev["namespace"], "mcp__db");

        // Invalid reason control char replaced with default reason; invalid header names stripped.
        let bad_head = b"HTTP/1.1 200 OK\x00Injected\r\nBad Header: x\r\nX-Good: ok\r\n\r\n";
        let mut cursor = BufReader::new(&bad_head[..]);
        let head = read_upstream_response_head(&mut cursor).unwrap();
        assert_eq!(head.reason, "OK");
        let (filtered, _) = filter_response_headers(&head.headers);
        assert_eq!(filtered, vec![("X-Good".to_string(), "ok".to_string())]);
    }

    #[test]
    fn omits_sse_terminal_chunk_on_midstream_curl_failure_and_handles_head_and_204() {
        let upstream_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        let stop_upstream = Arc::new(AtomicBool::new(false));
        let stop_srv = Arc::clone(&stop_upstream);

        let upstream_handle = std::thread::spawn(move || {
            for conn in upstream_listener.incoming() {
                if stop_srv.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(mut sock) = conn else { continue };
                std::thread::spawn(move || {
                    let (method, target, _body) = read_test_http_request(&mut sock);
                    if method == "HEAD" {
                        let _ = sock.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 500\r\nX-Head-Ok: yes\r\n\r\n",
                        );
                        let _ = sock.flush();
                        std::thread::sleep(Duration::from_millis(50));
                    } else if target.ends_with("/empty") {
                        let _ = sock.write_all(b"HTTP/1.1 204 No Content\r\nX-No-Body: 1\r\n\r\n");
                        let _ = sock.flush();
                    } else {
                        // Claim 5000 bytes in SSE response, send 1 event, then close abruptly so curl exits non-zero.
                        let _ = sock.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 5000\r\n\r\ndata: {\"type\":\"response.created\"}\n\n",
                        );
                        let _ = sock.flush();
                    }
                });
            }
        });

        let bridge =
            RouterNamespaceBridge::start(&format!("http://127.0.0.1:{upstream_port}/v1")).unwrap();
        let bridge_port: u16 = bridge
            .local_base_url()
            .strip_prefix("http://127.0.0.1:")
            .unwrap()
            .strip_suffix("/v1")
            .unwrap()
            .parse()
            .unwrap();

        // 1. Truncated SSE omits terminal `0\r\n\r\n`.
        let sse_body = br#"{"model":"x","stream":true,"tools":[],"input":[]}"#;
        let sse_req = format!(
            "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{bridge_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            sse_body.len()
        );
        let mut full_sse = sse_req.into_bytes();
        full_sse.extend_from_slice(sse_body);
        let sse_resp = send_http_request(bridge_port, &full_sse);
        assert!(sse_resp.starts_with("HTTP/1.1 200 OK"), "{sse_resp}");
        assert!(sse_resp.contains("response.created"), "{sse_resp}");
        assert!(!sse_resp.ends_with("0\r\n\r\n"), "must omit terminal chunk on mid-stream curl error: {sse_resp:?}");

        // 2. HEAD preserves headers and sends Content-Length: 0 with empty body.
        let head_resp = send_http_request(
            bridge_port,
            format!("HEAD /v1/models HTTP/1.1\r\nHost: 127.0.0.1:{bridge_port}\r\n\r\n").as_bytes(),
        );
        let (h_head, h_body) = head_resp.split_once("\r\n\r\n").unwrap();
        assert!(h_head.starts_with("HTTP/1.1 200 OK"), "{h_head}");
        assert!(h_head.contains("X-Head-Ok: yes"), "{h_head}");
        assert!(h_head.contains("Content-Length: 0"), "{h_head}");
        assert!(h_body.is_empty(), "{h_body:?}");

        // 3. 204 No Content skips body read cleanly.
        let no_content_resp = send_http_request(
            bridge_port,
            format!("GET /v1/empty HTTP/1.1\r\nHost: 127.0.0.1:{bridge_port}\r\n\r\n").as_bytes(),
        );
        let (nc_head, nc_body) = no_content_resp.split_once("\r\n\r\n").unwrap();
        assert!(nc_head.starts_with("HTTP/1.1 204 No Content"), "{nc_head}");
        assert!(nc_head.contains("X-No-Body: 1"), "{nc_head}");
        assert!(nc_body.is_empty(), "{nc_body:?}");

        drop(bridge);
        stop_upstream.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(("127.0.0.1", upstream_port));
        let _ = upstream_handle.join();
    }

    #[test]
    fn normalizes_response_completed_usage_fields_and_double_counting() {
        // 1. Backfills prompt_tokens / completion_tokens and fixes total_tokens == 0.
        let mut ev1 = json!({
            "type": "response.completed",
            "response": {
                "id": "resp_1",
                "usage": {
                    "prompt_tokens": 120,
                    "completion_tokens": 30,
                    "total_tokens": 0
                }
            }
        });
        normalize_response_usage(&mut ev1);
        assert_eq!(
            ev1["response"]["usage"],
            json!({
                "prompt_tokens": 120,
                "completion_tokens": 30,
                "input_tokens": 120,
                "output_tokens": 30,
                "total_tokens": 150
            })
        );

        // 2. Fixes prompt-cache double-counting when total == input + output + cached.
        let mut ev2 = json!({
            "type": "response.completed",
            "response": {
                "id": "resp_2",
                "usage": {
                    "input_tokens": 100,
                    "output_tokens": 25,
                    "total_tokens": 205,
                    "input_tokens_details": {
                        "cached_tokens": 80
                    }
                }
            }
        });
        normalize_response_usage(&mut ev2);
        assert_eq!(ev2["response"]["usage"]["total_tokens"], 125);

        // 3. Anthropic cache_read_input_tokens folds into input_tokens even when uncached >= cache_read,
        // backfills input_tokens_details.cached_tokens, and fixes reasoning_tokens without subtracting total_tokens.
        let mut ev3 = json!({
            "type": "response.completed",
            "response": {
                "id": "resp_3",
                "usage": {
                    "input_tokens": 200,
                    "output_tokens": 50,
                    "cache_read_input_tokens": 150,
                    "total_tokens": 400,
                    "output_tokens_details": {}
                }
            }
        });
        normalize_response_usage(&mut ev3);
        assert_eq!(ev3["response"]["usage"]["input_tokens"], 350);
        assert_eq!(
            ev3["response"]["usage"]["input_tokens_details"],
            json!({ "cached_tokens": 150 })
        );
        assert_eq!(
            ev3["response"]["usage"]["output_tokens_details"],
            json!({ "reasoning_tokens": 0 })
        );
        assert_eq!(ev3["response"]["usage"]["total_tokens"], 400);

        // 4. Fallback top-level usage object and negative clamping.
        let mut ev4 = json!({
            "type": "response.completed",
            "usage": {
                "input_tokens": -5,
                "output_tokens": -1,
                "input_tokens_details": { "cached_tokens": -10 },
                "output_tokens_details": { "reasoning_tokens": -3 },
                "total_tokens": -2
            }
        });
        normalize_response_usage(&mut ev4);
        assert_eq!(
            ev4["usage"],
            json!({
                "input_tokens": 0,
                "output_tokens": 0,
                "input_tokens_details": { "cached_tokens": 0 },
                "output_tokens_details": { "reasoning_tokens": 0 },
                "total_tokens": 0
            })
        );

        // 5. Non-response.completed event and response.completed without usage are untouched.
        let mut non_completed = json!({
            "type": "response.output_item.done",
            "response": { "usage": { "prompt_tokens": 10 } }
        });
        let before = non_completed.clone();
        normalize_response_usage(&mut non_completed);
        assert_eq!(non_completed, before);

        let mut no_usage = json!({
            "type": "response.completed",
            "response": { "id": "resp_no_usage" }
        });
        normalize_response_usage(&mut no_usage);
        assert!(no_usage["response"].get("usage").is_none());
    }

    #[test]
    fn normalizes_context_overflow_errors_and_passes_through_others() {
        // 1. Anthropic/LiteLLM 400 "prompt is too long" -> normalized 400 context_length_exceeded.
        let anthropic_400 = br#"{"type":"error","error":{"type":"invalid_request_error","message":"Prompt is too long: 215000 tokens > 200000 maximum"}}"#;
        let norm_400 = normalize_context_overflow_error(400, anthropic_400).unwrap();
        let parsed_400: Value = serde_json::from_slice(&norm_400).unwrap();
        assert_eq!(parsed_400["error"]["code"], "context_length_exceeded");
        assert_eq!(parsed_400["error"]["type"], "invalid_request_error");
        assert_eq!(
            parsed_400["error"]["message"],
            "Prompt is too long: 215000 tokens > 200000 maximum"
        );

        // 2. HTTP 413 with "too many tokens" / "prompt is too long" -> normalized.
        let litellm_413 = br#"{"detail":"Input is too long for this model (too many tokens)."}"#;
        let norm_413 = normalize_context_overflow_error(413, litellm_413).unwrap();
        let parsed_413: Value = serde_json::from_slice(&norm_413).unwrap();
        assert_eq!(parsed_413["error"]["code"], "context_length_exceeded");
        assert_eq!(
            parsed_413["error"]["message"],
            "Input is too long for this model (too many tokens)."
        );

        // 3. Plain-text overflow error on 413 -> normalized with raw message.
        let plain_413 = b"maximum context length exceeded for model";
        let norm_plain = normalize_context_overflow_error(413, plain_413).unwrap();
        let parsed_plain: Value = serde_json::from_slice(&norm_plain).unwrap();
        assert_eq!(parsed_plain["error"]["code"], "context_length_exceeded");
        assert_eq!(
            parsed_plain["error"]["message"],
            "maximum context length exceeded for model"
        );

        // 4. Already-normalized error passes through unmodified (returns None).
        let already = br#"{"error":{"message":"context window full","type":"invalid_request_error","code":"context_length_exceeded"}}"#;
        assert!(normalize_context_overflow_error(400, already).is_none());

        // 5. Unrelated 400 invalid_api_key passes through untouched.
        let unrelated = br#"{"error":{"message":"Incorrect API key provided","type":"invalid_request_error","code":"invalid_api_key"}}"#;
        assert!(normalize_context_overflow_error(400, unrelated).is_none());

        // 6. Other status codes and >256 KiB bodies are not touched.
        assert!(normalize_context_overflow_error(500, anthropic_400).is_none());
        let oversized = vec![b'a'; MAX_ERROR_NORMALIZE_BYTES + 1];
        assert!(normalize_context_overflow_error(400, &oversized).is_none());
    }

    #[test]
    fn end_to_end_loopback_normalizes_sse_usage_without_ns_map_and_overflow_errors() {
        let upstream_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        let stop_upstream = Arc::new(AtomicBool::new(false));
        let stop_srv = Arc::clone(&stop_upstream);

        let upstream_handle = std::thread::spawn(move || {
            for conn in upstream_listener.incoming() {
                if stop_srv.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(mut sock) = conn else { continue };
                std::thread::spawn(move || {
                    let (_method, _target, body) = read_test_http_request(&mut sock);
                    let parsed: Value = serde_json::from_slice(&body).unwrap();
                    match parsed["mode"].as_str() {
                        Some("sse_usage") => {
                            let head = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
                            let _ = sock.write_all(head);
                            let ev = format!(
                                "event: response.completed\ndata: {}\n\n",
                                json!({
                                    "type": "response.completed",
                                    "response": {
                                        "id": "resp_u",
                                        "usage": {
                                            "prompt_tokens": 100,
                                            "completion_tokens": 20,
                                            "cache_read_input_tokens": 60,
                                            "total_tokens": 180
                                        }
                                    }
                                })
                            );
                            let _ = sock.write_all(ev.as_bytes());
                            let _ = sock.write_all(b"data: [DONE]\n\n");
                            let _ = sock.flush();
                        }
                        Some("overflow_413") => {
                            let err = br#"{"error":{"message":"prompt is too long: 250000 > 200000","type":"invalid_request_error"}}"#;
                            let head = format!(
                                "HTTP/1.1 413 Payload Too Large\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                                err.len()
                            );
                            let _ = sock.write_all(head.as_bytes());
                            let _ = sock.write_all(err);
                            let _ = sock.flush();
                            // Keep socket open briefly to verify Content-Length keeps proxy non-blocking.
                            std::thread::sleep(Duration::from_millis(50));
                        }
                        Some("invalid_key_400") => {
                            let err = br#"{"error":{"message":"bad key","code":"invalid_api_key"}}"#;
                            let head = format!(
                                "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nX-Upstream-Tag: keep\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                err.len()
                            );
                            let _ = sock.write_all(head.as_bytes());
                            let _ = sock.write_all(err);
                            let _ = sock.flush();
                        }
                        _ => {}
                    }
                });
            }
        });

        let bridge =
            RouterNamespaceBridge::start(&format!("http://127.0.0.1:{upstream_port}/v1")).unwrap();
        let bridge_port: u16 = bridge
            .local_base_url()
            .strip_prefix("http://127.0.0.1:")
            .unwrap()
            .strip_suffix("/v1")
            .unwrap()
            .parse()
            .unwrap();

        // 1. SSE usage normalization runs even with empty tools / empty NamespaceMap.
        let sse_req_body = serde_json::to_vec(&json!({
            "mode": "sse_usage",
            "stream": true,
            "tools": [],
            "input": []
        }))
        .unwrap();
        let sse_req = format!(
            "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{bridge_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            sse_req_body.len()
        );
        let mut full_sse = sse_req.into_bytes();
        full_sse.extend_from_slice(&sse_req_body);
        let sse_resp = send_http_request(bridge_port, &full_sse);
        let (sse_head, sse_raw_body) = sse_resp.split_once("\r\n\r\n").unwrap();
        assert!(sse_head.starts_with("HTTP/1.1 200 OK"), "{sse_head}");
        let decoded_sse = decode_chunked_http_body(sse_raw_body);
        let data_line = decoded_sse
            .lines()
            .find(|l| l.starts_with("data: {"))
            .expect("expected data json line");
        let ev_json: Value = serde_json::from_str(data_line.strip_prefix("data: ").unwrap()).unwrap();
        assert_eq!(ev_json["response"]["usage"]["input_tokens"], 160);
        assert_eq!(ev_json["response"]["usage"]["output_tokens"], 20);
        assert_eq!(
            ev_json["response"]["usage"]["input_tokens_details"]["cached_tokens"],
            60
        );
        assert_eq!(ev_json["response"]["usage"]["total_tokens"], 180);

        // 2. Upstream 413 prompt overflow is rewritten to HTTP 400 context_length_exceeded.
        let ovf_req_body = serde_json::to_vec(&json!({ "mode": "overflow_413" })).unwrap();
        let ovf_req = format!(
            "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{bridge_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            ovf_req_body.len()
        );
        let mut full_ovf = ovf_req.into_bytes();
        full_ovf.extend_from_slice(&ovf_req_body);
        let ovf_resp = send_http_request(bridge_port, &full_ovf);
        let (ovf_head, ovf_body) = ovf_resp.split_once("\r\n\r\n").unwrap();
        assert!(ovf_head.starts_with("HTTP/1.1 400 Bad Request"), "{ovf_head}");
        assert!(ovf_head.contains("Connection: close"), "{ovf_head}");
        let ovf_json: Value = serde_json::from_str(ovf_body).unwrap();
        assert_eq!(ovf_json["error"]["code"], "context_length_exceeded");
        assert_eq!(
            ovf_json["error"]["message"],
            "prompt is too long: 250000 > 200000"
        );

        // 3. Unrelated 400 passes through untouched with exact status, headers, and body.
        let key_req_body = serde_json::to_vec(&json!({ "mode": "invalid_key_400" })).unwrap();
        let key_req = format!(
            "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{bridge_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            key_req_body.len()
        );
        let mut full_key = key_req.into_bytes();
        full_key.extend_from_slice(&key_req_body);
        let key_resp = send_http_request(bridge_port, &full_key);
        let (key_head, key_body) = key_resp.split_once("\r\n\r\n").unwrap();
        assert!(key_head.starts_with("HTTP/1.1 400 Bad Request"), "{key_head}");
        assert!(key_head.contains("X-Upstream-Tag: keep"), "{key_head}");
        assert_eq!(
            key_body,
            r#"{"error":{"message":"bad key","code":"invalid_api_key"}}"#
        );

        drop(bridge);
        stop_upstream.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(("127.0.0.1", upstream_port));
        let _ = upstream_handle.join();
    }

    #[test]
    fn normalizes_413_with_context_length_exceeded_code_and_extra_patterns() {
        let coded_413 =
            br#"{"error":{"message":"Request entity too large","code":"context_length_exceeded"}}"#;
        let norm_413 = normalize_context_overflow_error(413, coded_413).unwrap();
        let parsed_413: Value = serde_json::from_slice(&norm_413).unwrap();
        assert_eq!(parsed_413["error"]["code"], "context_length_exceeded");
        assert_eq!(parsed_413["error"]["type"], "invalid_request_error");
        assert_eq!(
            parsed_413["error"]["message"],
            "Request entity too large"
        );

        let exceeds_400 =
            br#"{"error":{"message":"This request exceeds context length for the model"}}"#;
        let norm_exceeds = normalize_context_overflow_error(400, exceeds_400).unwrap();
        let parsed_exceeds: Value = serde_json::from_slice(&norm_exceeds).unwrap();
        assert_eq!(parsed_exceeds["error"]["code"], "context_length_exceeded");

        let max_ctx_413 =
            br#"{"error":{"message":"Prompt exceeded model's maximum context length"}}"#;
        let norm_max_ctx = normalize_context_overflow_error(413, max_ctx_413).unwrap();
        let parsed_max_ctx: Value = serde_json::from_slice(&norm_max_ctx).unwrap();
        assert_eq!(parsed_max_ctx["error"]["code"], "context_length_exceeded");

        let unrelated_413 =
            br#"{"error":{"message":"Upload exceeds 10MB limit","code":"payload_too_large"}}"#;
        assert!(normalize_context_overflow_error(413, unrelated_413).is_none());
    }

    #[test]
    fn normalizes_anthropic_split_cache_and_response_incomplete_usage() {
        // 1. Anthropic split-cache with total_tokens == 0 folds cached into input_tokens.
        let mut split_ev = json!({
            "type": "response.completed",
            "response": {
                "id": "resp_split_1",
                "usage": {
                    "input_tokens": 50,
                    "cache_read_input_tokens": 10000,
                    "output_tokens": 200,
                    "total_tokens": 0
                }
            }
        });
        normalize_response_usage(&mut split_ev);
        assert_eq!(
            split_ev["response"]["usage"],
            json!({
                "input_tokens": 10050,
                "cache_read_input_tokens": 10000,
                "input_tokens_details": { "cached_tokens": 10000 },
                "output_tokens": 200,
                "total_tokens": 10250
            })
        );

        // 2. Anthropic split-cache with 0 uncached input and missing total_tokens.
        let mut all_cached_ev = json!({
            "type": "response.completed",
            "response": {
                "id": "resp_split_2",
                "usage": {
                    "input_tokens": 0,
                    "cache_read_input_tokens": 8000,
                    "output_tokens": 150
                }
            }
        });
        normalize_response_usage(&mut all_cached_ev);
        assert_eq!(all_cached_ev["response"]["usage"]["input_tokens"], 8000);
        assert_eq!(
            all_cached_ev["response"]["usage"]["input_tokens_details"]["cached_tokens"],
            8000
        );
        assert_eq!(all_cached_ev["response"]["usage"]["total_tokens"], 8150);

        // 3. Anthropic split-cache where total_tokens already reflects uncached + cached + output.
        let mut split_with_total = json!({
            "type": "response.completed",
            "response": {
                "id": "resp_split_3",
                "usage": {
                    "input_tokens": 50,
                    "cache_read_input_tokens": 10000,
                    "output_tokens": 200,
                    "total_tokens": 10250
                }
            }
        });
        normalize_response_usage(&mut split_with_total);
        assert_eq!(split_with_total["response"]["usage"]["input_tokens"], 10050);
        assert_eq!(split_with_total["response"]["usage"]["total_tokens"], 10250);

        // 4. response.incomplete normalizes prompt_tokens / completion_tokens / total_tokens.
        let mut incomplete_ev = json!({
            "type": "response.incomplete",
            "response": {
                "id": "resp_inc_1",
                "usage": {
                    "prompt_tokens": 140,
                    "completion_tokens": 35,
                    "total_tokens": 0
                }
            }
        });
        normalize_response_usage(&mut incomplete_ev);
        assert_eq!(
            incomplete_ev["response"]["usage"],
            json!({
                "prompt_tokens": 140,
                "completion_tokens": 35,
                "input_tokens": 140,
                "output_tokens": 35,
                "total_tokens": 175
            })
        );

        // 5. response.incomplete also folds Anthropic split-cache.
        let mut incomplete_split = json!({
            "type": "response.incomplete",
            "response": {
                "id": "resp_inc_2",
                "usage": {
                    "input_tokens": 40,
                    "cache_read_input_tokens": 4000,
                    "output_tokens": 60,
                    "total_tokens": 0
                }
            }
        });
        normalize_response_usage(&mut incomplete_split);
        assert_eq!(incomplete_split["response"]["usage"]["input_tokens"], 4040);
        assert_eq!(
            incomplete_split["response"]["usage"]["input_tokens_details"]["cached_tokens"],
            4000
        );
        assert_eq!(incomplete_split["response"]["usage"]["total_tokens"], 4100);
    }

    #[test]
    fn end_to_end_loopback_rewrites_413_with_code_and_normalizes_response_incomplete_sse() {
        let upstream_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        let stop_upstream = Arc::new(AtomicBool::new(false));
        let stop_srv = Arc::clone(&stop_upstream);

        let upstream_handle = std::thread::spawn(move || {
            for conn in upstream_listener.incoming() {
                if stop_srv.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(mut sock) = conn else { continue };
                std::thread::spawn(move || {
                    let (_method, _target, body) = read_test_http_request(&mut sock);
                    let parsed: Value = serde_json::from_slice(&body).unwrap();
                    match parsed["mode"].as_str() {
                        Some("coded_413") => {
                            let err = br#"{"error":{"message":"Request entity too large","code":"context_length_exceeded"}}"#;
                            let head = format!(
                                "HTTP/1.1 413 Payload Too Large\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                err.len()
                            );
                            let _ = sock.write_all(head.as_bytes());
                            let _ = sock.write_all(err);
                            let _ = sock.flush();
                        }
                        Some("incomplete_split_sse") => {
                            let head = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
                            let _ = sock.write_all(head);
                            let ev = format!(
                                "event: response.incomplete\ndata: {}\n\n",
                                json!({
                                    "type": "response.incomplete",
                                    "response": {
                                        "id": "resp_inc_stream",
                                        "usage": {
                                            "input_tokens": 50,
                                            "cache_read_input_tokens": 10000,
                                            "output_tokens": 200,
                                            "total_tokens": 0
                                        }
                                    }
                                })
                            );
                            let _ = sock.write_all(ev.as_bytes());
                            let _ = sock.write_all(b"data: [DONE]\n\n");
                            let _ = sock.flush();
                        }
                        _ => {}
                    }
                });
            }
        });

        let bridge =
            RouterNamespaceBridge::start(&format!("http://127.0.0.1:{upstream_port}/v1")).unwrap();
        let bridge_port: u16 = bridge
            .local_base_url()
            .strip_prefix("http://127.0.0.1:")
            .unwrap()
            .strip_suffix("/v1")
            .unwrap()
            .parse()
            .unwrap();

        // 1. Upstream 413 with code == "context_length_exceeded" is rewritten to HTTP/1.1 400 Bad Request.
        let coded_req_body = serde_json::to_vec(&json!({ "mode": "coded_413" })).unwrap();
        let coded_req = format!(
            "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{bridge_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            coded_req_body.len()
        );
        let mut full_coded = coded_req.into_bytes();
        full_coded.extend_from_slice(&coded_req_body);
        let coded_resp = send_http_request(bridge_port, &full_coded);
        let (coded_head, coded_body) = coded_resp.split_once("\r\n\r\n").unwrap();
        assert!(
            coded_head.starts_with("HTTP/1.1 400 Bad Request"),
            "{coded_head}"
        );
        assert!(coded_head.contains("Connection: close"), "{coded_head}");
        let coded_json: Value = serde_json::from_str(coded_body).unwrap();
        assert_eq!(coded_json["error"]["code"], "context_length_exceeded");
        assert_eq!(coded_json["error"]["type"], "invalid_request_error");
        assert_eq!(
            coded_json["error"]["message"],
            "Request entity too large"
        );

        // 2. response.incomplete SSE usage normalization + split-cache folding runs with empty tools.
        let sse_req_body = serde_json::to_vec(&json!({
            "mode": "incomplete_split_sse",
            "stream": true,
            "tools": [],
            "input": []
        }))
        .unwrap();
        let sse_req = format!(
            "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{bridge_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            sse_req_body.len()
        );
        let mut full_sse = sse_req.into_bytes();
        full_sse.extend_from_slice(&sse_req_body);
        let sse_resp = send_http_request(bridge_port, &full_sse);
        let (sse_head, sse_raw_body) = sse_resp.split_once("\r\n\r\n").unwrap();
        assert!(sse_head.starts_with("HTTP/1.1 200 OK"), "{sse_head}");
        let decoded_sse = decode_chunked_http_body(sse_raw_body);
        let data_line = decoded_sse
            .lines()
            .find(|l| l.starts_with("data: {"))
            .expect("expected data json line");
        let ev_json: Value = serde_json::from_str(data_line.strip_prefix("data: ").unwrap()).unwrap();
        assert_eq!(ev_json["response"]["usage"]["input_tokens"], 10050);
        assert_eq!(ev_json["response"]["usage"]["output_tokens"], 200);
        assert_eq!(
            ev_json["response"]["usage"]["input_tokens_details"]["cached_tokens"],
            10000
        );
        assert_eq!(ev_json["response"]["usage"]["total_tokens"], 10250);

        drop(bridge);
        stop_upstream.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(("127.0.0.1", upstream_port));
        let _ = upstream_handle.join();
    }

    #[test]
    fn normalizes_anthropic_cache_creation_uncached_ge_cache_read_and_non_sse_json() {
        // 1. Anthropic cache_creation_input_tokens + cache_read_input_tokens when uncached >= cache_read.
        let mut ev1 = json!({
            "type": "response.completed",
            "response": {
                "id": "resp_cc_1",
                "usage": {
                    "input_tokens": 5000,
                    "cache_read_input_tokens": 1000,
                    "cache_creation_input_tokens": 500,
                    "output_tokens": 200,
                    "total_tokens": 0
                }
            }
        });
        assert!(normalize_response_usage(&mut ev1));
        assert_eq!(ev1["response"]["usage"]["input_tokens"], 6500);
        assert_eq!(
            ev1["response"]["usage"]["input_tokens_details"]["cached_tokens"],
            1000
        );
        assert_eq!(ev1["response"]["usage"]["total_tokens"], 6700);

        // 2. cache_creation_input_tokens alone without cache_read_input_tokens.
        let mut ev2 = json!({
            "type": "response.completed",
            "response": {
                "id": "resp_cc_2",
                "usage": {
                    "input_tokens": 300,
                    "cache_creation_input_tokens": 1200,
                    "output_tokens": 50
                }
            }
        });
        assert!(normalize_response_usage(&mut ev2));
        assert_eq!(ev2["response"]["usage"]["input_tokens"], 1500);
        assert_eq!(ev2["response"]["usage"]["total_tokens"], 1550);
        assert!(ev2["response"]["usage"].get("input_tokens_details").is_none());

        // 3. uncached >= cache_read with explicit total == uncached + cache_read + output does NOT subtract cached.
        let mut ev3 = json!({
            "type": "response.completed",
            "response": {
                "id": "resp_cc_3",
                "usage": {
                    "input_tokens": 5000,
                    "cache_read_input_tokens": 1000,
                    "output_tokens": 200,
                    "total_tokens": 6200
                }
            }
        });
        assert!(normalize_response_usage(&mut ev3));
        assert_eq!(ev3["response"]["usage"]["input_tokens"], 6000);
        assert_eq!(ev3["response"]["usage"]["total_tokens"], 6200);

        // 4. Non-SSE Response object (`{"id":..., "object":"response", "usage":{...}}`).
        let mut non_sse = json!({
            "id": "resp_sync_usage",
            "object": "response",
            "usage": {
                "prompt_tokens": 4000,
                "completion_tokens": 100,
                "cache_read_input_tokens": 1000,
                "cache_creation_input_tokens": 250,
                "total_tokens": 0
            }
        });
        assert!(normalize_non_sse_response_usage(&mut non_sse));
        assert_eq!(non_sse["usage"]["input_tokens"], 5250);
        assert_eq!(non_sse["usage"]["output_tokens"], 100);
        assert_eq!(non_sse["usage"]["input_tokens_details"]["cached_tokens"], 1000);
        assert_eq!(non_sse["usage"]["total_tokens"], 5350);

        // 5. SSE-wrapped 400 and 413 context overflow error helper extracts clean message.
        let sse_err_400 = b"event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"Prompt is too long: 220000 > 200000\"}}\n\n";
        let norm = normalize_sse_context_overflow_error(400, sse_err_400).unwrap();
        let parsed: Value = serde_json::from_slice(&norm).unwrap();
        assert_eq!(parsed["error"]["code"], "context_length_exceeded");
        assert_eq!(parsed["error"]["message"], "Prompt is too long: 220000 > 200000");

        let sse_non_overflow = b"event: error\ndata: {\"error\":{\"code\":\"invalid_api_key\",\"message\":\"bad key\"}}\n\n";
        assert!(normalize_sse_context_overflow_error(400, sse_non_overflow).is_none());
    }

    #[test]
    fn end_to_end_loopback_non_sse_usage_chunked_sse_overflow_and_large_sse_guard() {
        let upstream_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        let stop_upstream = Arc::new(AtomicBool::new(false));
        let stop_srv = Arc::clone(&stop_upstream);

        let upstream_handle = std::thread::spawn(move || {
            for conn in upstream_listener.incoming() {
                if stop_srv.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(mut sock) = conn else { continue };
                std::thread::spawn(move || {
                    let (_method, _target, body) = read_test_http_request(&mut sock);
                    let parsed: Value = serde_json::from_slice(&body).unwrap();
                    match parsed["mode"].as_str() {
                        Some("non_sse_usage") => {
                            let payload = serde_json::to_vec(&json!({
                                "id": "resp_sync_1",
                                "object": "response",
                                "output": [],
                                "usage": {
                                    "input_tokens": 3000,
                                    "cache_read_input_tokens": 1000,
                                    "cache_creation_input_tokens": 400,
                                    "output_tokens": 100,
                                    "total_tokens": 0
                                }
                            }))
                            .unwrap();
                            let head = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                payload.len()
                            );
                            let _ = sock.write_all(head.as_bytes());
                            let _ = sock.write_all(&payload);
                            let _ = sock.flush();
                        }
                        Some("chunked_sse_overflow_413") => {
                            let sse_err = b"event: error\ndata: {\"error\":{\"message\":\"maximum context length exceeded (250k > 200k)\"}}\n\n";
                            let _ = sock.write_all(
                                b"HTTP/1.1 413 Payload Too Large\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
                            );
                            let _ = write!(sock, "{:x}\r\n", sse_err.len());
                            let _ = sock.write_all(sse_err);
                            let _ = sock.write_all(b"\r\n0\r\n\r\n");
                            let _ = sock.flush();
                        }
                        Some("chunked_sse_passthrough_400") => {
                            let sse_err = b"event: error\ndata: {\"error\":{\"code\":\"rate_limit\",\"message\":\"slow down\"}}\n\n";
                            let _ = sock.write_all(
                                b"HTTP/1.1 400 Bad Request\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nX-Keep: yes\r\nConnection: close\r\n\r\n",
                            );
                            let _ = write!(sock, "{:x}\r\n", sse_err.len());
                            let _ = sock.write_all(sse_err);
                            let _ = sock.write_all(b"\r\n0\r\n\r\n");
                            let _ = sock.flush();
                        }
                        Some("chunked_sse_large_400") => {
                            let _ = sock.write_all(
                                b"HTTP/1.1 400 Bad Request\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
                            );
                            let big = format!(
                                "data: {{\"msg\":\"{}\"}}\n\n",
                                "x".repeat(MAX_ERROR_NORMALIZE_BYTES + 4096)
                            );
                            let _ = write!(sock, "{:x}\r\n", big.len());
                            let _ = sock.write_all(big.as_bytes());
                            let _ = sock.write_all(b"\r\n0\r\n\r\n");
                            let _ = sock.flush();
                        }
                        _ => {}
                    }
                });
            }
        });

        let bridge =
            RouterNamespaceBridge::start(&format!("http://127.0.0.1:{upstream_port}/v1")).unwrap();
        let bridge_port: u16 = bridge
            .local_base_url()
            .strip_prefix("http://127.0.0.1:")
            .unwrap()
            .strip_suffix("/v1")
            .unwrap()
            .parse()
            .unwrap();

        let post_mode = |mode: &str| {
            let body = serde_json::to_vec(&json!({ "mode": mode, "tools": [], "input": [] })).unwrap();
            let req = format!(
                "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{bridge_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                body.len()
            );
            let mut full = req.into_bytes();
            full.extend_from_slice(&body);
            send_http_request(bridge_port, &full)
        };

        // 1. Non-SSE 2xx JSON response usage normalization runs even with empty ns_map.
        let sync_resp = post_mode("non_sse_usage");
        let (sync_head, sync_body) = sync_resp.split_once("\r\n\r\n").unwrap();
        assert!(sync_head.starts_with("HTTP/1.1 200 OK"), "{sync_head}");
        let sync_json: Value = serde_json::from_str(sync_body).unwrap();
        assert_eq!(sync_json["usage"]["input_tokens"], 4400);
        assert_eq!(sync_json["usage"]["output_tokens"], 100);
        assert_eq!(sync_json["usage"]["input_tokens_details"]["cached_tokens"], 1000);
        assert_eq!(sync_json["usage"]["total_tokens"], 4500);

        // 2. Chunked SSE 413 overflow error is normalized to HTTP 400 JSON context_length_exceeded.
        let ovf_resp = post_mode("chunked_sse_overflow_413");
        let (ovf_head, ovf_body) = ovf_resp.split_once("\r\n\r\n").unwrap();
        assert!(ovf_head.starts_with("HTTP/1.1 400 Bad Request"), "{ovf_head}");
        let ovf_json: Value = serde_json::from_str(ovf_body).unwrap();
        assert_eq!(ovf_json["error"]["code"], "context_length_exceeded");
        assert_eq!(
            ovf_json["error"]["message"],
            "maximum context length exceeded (250k > 200k)"
        );

        // 3. Unrelated chunked SSE 400 passes through in valid chunked framing.
        let pass_resp = post_mode("chunked_sse_passthrough_400");
        let (pass_head, pass_raw) = pass_resp.split_once("\r\n\r\n").unwrap();
        assert!(pass_head.starts_with("HTTP/1.1 400 Bad Request"), "{pass_head}");
        assert!(pass_head.contains("X-Keep: yes"), "{pass_head}");
        assert!(pass_raw.ends_with("0\r\n\r\n"), "{pass_raw:?}");
        let pass_decoded = decode_chunked_http_body(pass_raw);
        assert!(pass_decoded.contains("\"code\":\"rate_limit\""), "{pass_decoded}");

        // 4. >MAX_ERROR_NORMALIZE_BYTES chunked SSE 400 streams seamlessly across prefix seam.
        let large_resp = post_mode("chunked_sse_large_400");
        let (large_head, large_raw) = large_resp.split_once("\r\n\r\n").unwrap();
        assert!(large_head.starts_with("HTTP/1.1 400 Bad Request"), "{large_head}");
        assert!(large_raw.ends_with("0\r\n\r\n"), "{large_raw:?}");
        let large_decoded = decode_chunked_http_body(large_raw);
        assert!(large_decoded.len() > MAX_ERROR_NORMALIZE_BYTES);
        assert!(large_decoded.starts_with("data: {\"msg\":\"xxx"));

        drop(bridge);
        stop_upstream.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(("127.0.0.1", upstream_port));
        let _ = upstream_handle.join();
    }

    #[test]
    fn stream_sse_response_flushes_oversized_events_without_blank_lines() {
        let sink_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let sink_port = sink_listener.local_addr().unwrap().port();
        let client_handle = std::thread::spawn(move || {
            let mut client = TcpStream::connect(("127.0.0.1", sink_port)).unwrap();
            let mut received = Vec::new();
            client.read_to_end(&mut received).unwrap();
            received
        });

        let (mut server_stream, _) = sink_listener.accept().unwrap();
        let line = format!("data: {}\n", "a".repeat(1024));
        let repeat_count = (MAX_SSE_EVENT_BYTES / line.len()) + 5;
        let mut raw_stream = Vec::with_capacity(repeat_count * line.len() + 256);
        for _ in 0..repeat_count {
            raw_stream.extend_from_slice(line.as_bytes());
        }
        raw_stream.extend_from_slice(b"\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":2,\"total_tokens\":0}}}\n\n");

        let head = UpstreamResponseHead {
            status: 200,
            reason: "OK".to_string(),
            headers: vec![("Content-Type".to_string(), "text/event-stream".to_string())],
        };
        let (filtered, _) = filter_response_headers(&head.headers);
        let mut reader = BufReader::new(std::io::Cursor::new(raw_stream));
        stream_sse_response(
            &mut reader,
            &mut server_stream,
            &head,
            &filtered,
            true,
            &NamespaceMap::default(),
        )
        .unwrap();
        server_stream.write_all(b"0\r\n\r\n").unwrap();
        drop(server_stream);

        let received = client_handle.join().unwrap();
        let text = String::from_utf8_lossy(&received);
        let (_h, body) = text.split_once("\r\n\r\n").unwrap();
        let decoded = decode_chunked_http_body(body);
        assert!(decoded.contains("\"total_tokens\":12"), "subsequent normal event should still normalize");
    }

    fn run_sse_with_limit(raw_stream: &[u8], max_event_bytes: usize) -> String {
        let sink_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let sink_port = sink_listener.local_addr().unwrap().port();
        let client_handle = std::thread::spawn(move || {
            let mut client = TcpStream::connect(("127.0.0.1", sink_port)).unwrap();
            let mut received = Vec::new();
            client.read_to_end(&mut received).unwrap();
            received
        });

        let (mut server_stream, _) = sink_listener.accept().unwrap();
        let mut reader = BufReader::new(std::io::Cursor::new(raw_stream));
        stream_sse_response_with_limit(
            &mut server_stream,
            &mut reader,
            true,
            &NamespaceMap::default(),
            max_event_bytes,
        )
        .unwrap();
        server_stream.write_all(b"0\r\n\r\n").unwrap();
        drop(server_stream);

        let received = client_handle.join().unwrap();
        let body = String::from_utf8_lossy(&received);
        decode_chunked_http_body(&body)
    }

    #[test]
    fn stream_sse_response_with_limit_preserves_exact_boundary_event_without_leaking() {
        let mut raw_stream = Vec::new();
        // First event payload lines == 64 bytes, plus blank `\n` == 65 bytes total.
        let first_event = format!("event: ping\ndata: {}\n\n", "x".repeat(45));
        assert_eq!(first_event.len(), 65);
        raw_stream.extend_from_slice(first_event.as_bytes());
        // Second event fits within 64 bytes and must still normalize cleanly.
        raw_stream.extend_from_slice(
            b"data: {\"type\":\"response.completed\",\"usage\":{\"input_tokens\":7}}\n\n",
        );

        let decoded = run_sse_with_limit(&raw_stream, 64);
        assert!(decoded.contains(&first_event), "decoded={decoded:?}");
        let completed_line = decoded
            .lines()
            .find(|l| l.starts_with("data: {\"type\":\"response.completed\""))
            .expect("expected normalized response.completed line");
        let parsed: Value =
            serde_json::from_str(completed_line.strip_prefix("data: ").unwrap()).unwrap();
        assert_eq!(parsed["usage"]["input_tokens"], 7);
        assert_eq!(parsed["usage"]["output_tokens"], 0);
        assert_eq!(parsed["usage"]["total_tokens"], 7);
    }

    #[test]
    fn stream_sse_response_with_limit_keeps_oversized_line_continuation_raw_and_normalizes_next_event()
    {
        let mut raw_stream = Vec::new();
        // Event 1: single oversized line (> 65 bytes) whose trailing `\r\n` arrives in chunk 2,
        // followed by a continuation `data:` line in the SAME event, then blank `\n`.
        let oversized_line = format!("data: {}\r\n", "x".repeat(60));
        assert!(oversized_line.len() > 65);
        let continuation_raw =
            "data: {\"type\":\"response.completed\",\"usage\":{\"input_tokens\":9}}\n";
        raw_stream.extend_from_slice(oversized_line.as_bytes());
        raw_stream.extend_from_slice(continuation_raw.as_bytes());
        raw_stream.extend_from_slice(b"\n");

        // Event 2: exact 67-byte line (`65 + \r\n`) so chunk 2 is literally `b"\r\n"`, proving
        // `in_oversized_line` does not prematurely clear `event_overflowed`.
        let split_crlf_line = format!("data: {}\r\n", "y".repeat(59));
        assert_eq!(split_crlf_line.len(), 67);
        let continuation_raw_2 =
            "data: {\"type\":\"response.completed\",\"usage\":{\"input_tokens\":11}}\n";
        raw_stream.extend_from_slice(split_crlf_line.as_bytes());
        raw_stream.extend_from_slice(continuation_raw_2.as_bytes());
        raw_stream.extend_from_slice(b"\n");

        // Event 3: normal response.completed event after blank separator must normalize.
        raw_stream.extend_from_slice(
            b"data: {\"type\":\"response.completed\",\"usage\":{\"input_tokens\":7}}\n\n",
        );

        let decoded = run_sse_with_limit(&raw_stream, 64);
        assert!(
            decoded.contains(continuation_raw),
            "continuation line in oversized event must stay raw/unmodified: {decoded:?}"
        );
        assert!(
            decoded.contains(continuation_raw_2),
            "continuation line after split CRLF must stay raw/unmodified: {decoded:?}"
        );
        assert!(!decoded.contains("\"total_tokens\":9"), "{decoded:?}");
        assert!(!decoded.contains("\"total_tokens\":11"), "{decoded:?}");
        assert!(
            decoded.contains("\"total_tokens\":7"),
            "subsequent normal event should normalize: {decoded:?}"
        );
    }

    #[test]
    fn normalizes_usage_null_cache_fields_zero_cached_tokens_and_uncached_total() {
        // 1. OpenAI usage with explicit `"cache_read_input_tokens": null` does NOT fold cached_tokens.
        let mut ev_null = json!({
            "type": "response.completed",
            "response": {
                "id": "resp_openai_null_cache",
                "usage": {
                    "input_tokens": 10000,
                    "input_tokens_details": { "cached_tokens": 8000 },
                    "cache_read_input_tokens": null,
                    "output_tokens": 100,
                    "total_tokens": 10100
                }
            }
        });
        assert!(!normalize_response_usage(&mut ev_null));
        assert_eq!(ev_null["response"]["usage"]["input_tokens"], 10000);
        assert_eq!(
            ev_null["response"]["usage"]["input_tokens_details"]["cached_tokens"],
            8000
        );
        assert_eq!(ev_null["response"]["usage"]["total_tokens"], 10100);

        // 2. Anthropic usage with `"cached_tokens": 0` and `cache_read_input_tokens: 5000` updates cached_tokens.
        let mut ev_zero_cached = json!({
            "type": "response.completed",
            "response": {
                "id": "resp_anth_zero_cached",
                "usage": {
                    "input_tokens": 100,
                    "input_tokens_details": { "cached_tokens": 0 },
                    "cache_read_input_tokens": 5000,
                    "output_tokens": 50
                }
            }
        });
        assert!(normalize_response_usage(&mut ev_zero_cached));
        assert_eq!(
            ev_zero_cached["response"]["usage"]["input_tokens_details"]["cached_tokens"],
            5000
        );
        assert_eq!(ev_zero_cached["response"]["usage"]["input_tokens"], 5100);
        assert_eq!(ev_zero_cached["response"]["usage"]["total_tokens"], 5150);

        // 3. Anthropic usage with non-zero uncached total_tokens (100 + 25 = 125) updates total_tokens to 575.
        let mut ev_uncached_total = json!({
            "type": "response.completed",
            "response": {
                "id": "resp_anth_uncached_total",
                "usage": {
                    "input_tokens": 100,
                    "cache_read_input_tokens": 400,
                    "cache_creation_input_tokens": 50,
                    "output_tokens": 25,
                    "total_tokens": 125
                }
            }
        });
        assert!(normalize_response_usage(&mut ev_uncached_total));
        assert_eq!(ev_uncached_total["response"]["usage"]["input_tokens"], 550);
        assert_eq!(ev_uncached_total["response"]["usage"]["total_tokens"], 575);
    }
}
