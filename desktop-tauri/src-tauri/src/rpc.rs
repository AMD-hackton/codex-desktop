//! NDJSON transport to a bundled `codex app-server` child process.
//!
//! Framing is one JSON object per line in both directions (see
//! `codex-rs/app-server-transport/src/transport/stdio.rs`). Client requests are
//! correlated by an incrementing integer id; server-initiated requests and
//! notifications are forwarded verbatim to the webview through a
//! `tauri::ipc::Channel`.

use crate::provider::ProviderConfig;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::Channel;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::mpsc::{self, UnboundedSender};
use tokio::sync::oneshot;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(300);
const STDERR_TAIL_MAX_LINES: usize = 40;
const STDERR_TAIL_MAX_CHARS: usize = 256;
const MAX_STDERR_LINE_BYTES: usize = 64 * 1024;
const MAX_STDOUT_LINE_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LineRead {
    Eof,
    Line,
    TooLong,
}

async fn read_line_capped<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> std::io::Result<LineRead> {
    buf.clear();
    let mut read_any = false;
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return Ok(if read_any {
                LineRead::Line
            } else {
                LineRead::Eof
            });
        }
        read_any = true;
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if buf.len().saturating_add(take) > max_bytes {
                let keep = max_bytes.saturating_sub(buf.len());
                buf.extend_from_slice(&available[..keep]);
                reader.consume(take);
                return Ok(LineRead::TooLong);
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            return Ok(LineRead::Line);
        }
        let len = available.len();
        if buf.len().saturating_add(len) > max_bytes {
            let keep = max_bytes.saturating_sub(buf.len());
            buf.extend_from_slice(&available[..keep]);
            reader.consume(len);
            return Ok(LineRead::TooLong);
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
}

fn push_stderr_tail_line(tail: &Mutex<VecDeque<String>>, line: &str) {
    let truncated: String = line.chars().take(STDERR_TAIL_MAX_CHARS).collect();
    let mut guard = tail.lock().unwrap_or_else(|err| err.into_inner());
    if guard.len() >= STDERR_TAIL_MAX_LINES {
        guard.pop_front();
    }
    guard.push_back(truncated);
}

fn snapshot_stderr_tail(tail: &Mutex<VecDeque<String>>) -> Vec<String> {
    tail.lock()
        .unwrap_or_else(|err| err.into_inner())
        .iter()
        .cloned()
        .collect()
}

type PendingMap = HashMap<i64, oneshot::Sender<Result<Value, String>>>;

#[derive(Default)]
struct SharedState {
    /// Incremented on every start/teardown. A reader task only acts on EOF when
    /// its generation is still current, so a dying old child cannot fail the
    /// requests of the child that replaced it.
    generation: u64,
    pending: PendingMap,
    channel: Option<UnboundedSender<String>>,
}

#[derive(Default)]
struct Shared {
    state: Mutex<SharedState>,
}

impl Shared {
    fn state(&self) -> std::sync::MutexGuard<'_, SharedState> {
        self.state.lock().unwrap_or_else(|err| err.into_inner())
    }
}

pub struct Hub {
    shared: Arc<Shared>,
    stdin: Arc<tokio::sync::Mutex<Option<(u64, ChildStdin)>>>,
    child: Arc<tokio::sync::Mutex<Option<(u64, Child)>>>,
    bridge: Arc<tokio::sync::Mutex<Option<(u64, crate::proxy::RouterNamespaceBridge)>>>,
    start_lock: tokio::sync::Mutex<()>,
    next_id: AtomicI64,
}

impl Hub {
    pub fn new() -> Self {
        Self {
            shared: Arc::new(Shared::default()),
            stdin: Arc::new(tokio::sync::Mutex::new(None)),
            child: Arc::new(tokio::sync::Mutex::new(None)),
            bridge: Arc::new(tokio::sync::Mutex::new(None)),
            start_lock: tokio::sync::Mutex::new(()),
            next_id: AtomicI64::new(1),
        }
    }

    /// Spawns `codex app-server`, performs the initialize handshake, and starts
    /// the stdout reader task. Returns the `initialize` result.
    pub async fn start(
        &self,
        bin: &str,
        cwd: &str,
        provider: Option<ProviderConfig>,
        python_env: Option<&crate::python_runtime::PythonRuntimeEnv>,
        channel: Channel<String>,
    ) -> Result<Value, String> {
        let (sink, mut rx) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            while let Some(line) = rx.recv().await {
                let _ = channel.send(line);
            }
        });
        self.start_with_sink(bin, cwd, provider, python_env, sink)
            .await
    }

    async fn start_with_sink(
        &self,
        bin: &str,
        cwd: &str,
        provider: Option<ProviderConfig>,
        python_env: Option<&crate::python_runtime::PythonRuntimeEnv>,
        sink: UnboundedSender<String>,
    ) -> Result<Value, String> {
        // Serialize the whole start sequence: two concurrent `app_start` calls
        // must never spawn two children.
        let _start_guard = self.start_lock.lock().await;

        match self
            .start_inner(bin, cwd, provider.as_ref(), python_env, true, sink.clone())
            .await
        {
            Ok(init) => Ok(init),
            Err(err) => {
                eprintln!(
                    "[engine] extended engine spawn failed ({err}); retrying with baseline overrides"
                );
                let init = self
                    .start_inner(bin, cwd, provider.as_ref(), python_env, false, sink.clone())
                    .await?;
                let _ = sink.send(
                    json!({
                        "jsonrpc": "2.0",
                        "method": "__engine/degraded",
                        "params": { "reason": err }
                    })
                    .to_string(),
                );
                Ok(init)
            }
        }
    }

    async fn start_inner(
        &self,
        bin: &str,
        cwd: &str,
        provider: Option<&ProviderConfig>,
        python_env: Option<&crate::python_runtime::PythonRuntimeEnv>,
        include_extended: bool,
        sink: UnboundedSender<String>,
    ) -> Result<Value, String> {
        // `app_start` is also the explicit restart path: the frontend calls it
        // again only after `resetConnection()`. Tear any previous child down
        // unconditionally rather than refusing or checking `stdin`, so
        // lingering slots, pending requests, or channels always reset cleanly.
        self.teardown("restarting engine").await;

        let mut command = Command::new(bin);
        let codex_home = crate::provider::resolve_engine_codex_home();
        let multi_agent_v2_configured =
            crate::provider::ensure_default_multi_agent_v2_config(codex_home.as_deref());
        // `-c` globals must precede the subcommand; `app-server` then runs with
        // the selected provider for every thread it manages.
        let local_bridge = if let Some(provider) = provider {
            let local_bridge = crate::proxy::RouterNamespaceBridge::start(&provider.base_url)
                .map_err(|err| format!("failed to start router namespace bridge: {err}"))?;
            if include_extended {
                let catalog_path = crate::provider::ensure_router_catalog_for_spawn(provider);
                provider.apply_extended_with_base_url(
                    &mut command,
                    catalog_path.as_deref(),
                    Some(local_bridge.local_base_url()),
                );
            } else {
                provider.apply_with_base_url(&mut command, Some(local_bridge.local_base_url()));
            }
            Some(local_bridge)
        } else {
            None
        };
        if include_extended {
            crate::provider::apply_desktop_permission_profile(&mut command, codex_home.as_deref());
            if !multi_agent_v2_configured {
                command.arg("-c").arg("features.multi_agent_v2=true");
            }
        }
        if let Some(codex_home) = codex_home {
            command.env("CODEX_HOME", codex_home);
        }
        if let Some(py_env) = python_env {
            crate::python_runtime::apply_python_runtime_env(&mut command, py_env);
        }
        command
            .arg("app-server")
            .current_dir(cwd)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);

        // Keep the console window hidden on Windows.
        #[cfg(windows)]
        {
            command.creation_flags(0x0800_0000);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.as_std_mut().process_group(0);
        }

        let mut child = command
            .spawn()
            .map_err(|err| format!("failed to spawn `{bin} app-server`: {err}"))?;

        let stdin = child.stdin.take().ok_or("engine stdin unavailable")?;
        let stdout = child.stdout.take().ok_or("engine stdout unavailable")?;

        // Isolate the stderr tail ring buffer per spawn generation so an older
        // engine cannot pollute a successor's exit diagnostics.
        let stderr_tail = Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_TAIL_MAX_LINES)));
        let stderr_task = child
            .stderr
            .take()
            .map(|stderr| spawn_stderr_reader(stderr, stderr_tail.clone()));

        let generation = {
            let mut s = self.shared.state();
            s.generation += 1;
            s.channel = Some(sink);
            s.generation
        };

        *self.stdin.lock().await = Some((generation, stdin));
        *self.child.lock().await = Some((generation, child));
        *self.bridge.lock().await = local_bridge.map(|bridge| (generation, bridge));

        if self.shared.state().generation != generation {
            self.teardown("engine shut down").await;
            return Err("engine shut down".to_string());
        }

        tokio::spawn(reader_task(
            self.shared.clone(),
            self.stdin.clone(),
            self.child.clone(),
            self.bridge.clone(),
            stdout,
            stderr_tail,
            stderr_task,
            generation,
        ));

        // Any failure past this point must tear the child down again, otherwise
        // the spawned child process would stay alive until the next restart.
        let init = match tokio::time::timeout(
            HANDSHAKE_TIMEOUT,
            self.request(
                "initialize",
                Some(json!({
                    "clientInfo": {
                        "name": "codex-desktop",
                        "title": "Codex Desktop",
                        "version": env!("CARGO_PKG_VERSION"),
                    },
                    "capabilities": {
                        // The desktop client ships against the experimental
                        // binding set (generated with `--experimental`), and
                        // `thread/settings/update` plus `thread/resume`
                        // pagination are gated behind this capability.
                        "experimentalApi": true,
                        "requestAttestation": false,
                    }
                })),
            ),
        )
        .await
        {
            Err(_) => {
                self.teardown("handshake timed out").await;
                return Err("handshake timed out after 10s".to_string());
            }
            Ok(Err(err)) => {
                self.teardown(&err).await;
                return Err(err);
            }
            Ok(Ok(value)) => value,
        };

        if let Err(err) = self.notify("initialized", None).await {
            self.teardown(&err).await;
            return Err(err);
        }

        Ok(init)
    }

    /// Stops the child, drops the channel, and fails every in-flight request so
    /// a subsequent `start` observes a clean slate.
    async fn teardown(&self, reason: &str) {
        let generation = {
            let mut s = self.shared.state();
            // Invalidate the current reader generation first: once it finishes its
            // EOF path it must not touch the pending map or channel of a successor.
            s.generation += 1;
            let generation = s.generation;
            s.channel = None;
            for (_, tx) in s.pending.drain() {
                let _ = tx.send(Err(reason.to_string()));
            }
            generation
        };

        // Kill the child before locking `stdin` so any stalled writer unblocks
        // with BrokenPipe instead of hanging shutdown.
        let taken_child = {
            let mut guard = self.child.lock().await;
            if matches!(&*guard, Some((g, _)) if *g < generation) {
                guard.take()
            } else {
                None
            }
        };
        if let Some((_, mut child)) = taken_child {
            if child.kill().await.is_err() {
                let _ = child.wait().await;
            }
        }

        {
            let mut guard = self.stdin.lock().await;
            if matches!(&*guard, Some((g, _)) if *g < generation) {
                *guard = None;
            }
        }

        let taken_bridge = {
            let mut guard = self.bridge.lock().await;
            if matches!(&*guard, Some((g, _)) if *g < generation) {
                guard.take()
            } else {
                None
            }
        };
        drop(taken_bridge);
    }

    pub async fn request(&self, method: &str, params: Option<Value>) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.shared.state().pending.insert(id, tx);

        let mut message = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
        });
        if let Some(params) = params {
            message["params"] = params;
        }

        if let Err(err) = self.write_message(&message).await {
            self.shared.state().pending.remove(&id);
            return Err(err);
        }

        match tokio::time::timeout(REQUEST_TIMEOUT, rx).await {
            Err(_) => {
                self.shared.state().pending.remove(&id);
                Err(format!("request `{method}` timed out"))
            }
            Ok(Err(_)) => Err("engine connection closed".to_string()),
            Ok(Ok(result)) => result,
        }
    }

    pub async fn notify(&self, method: &str, params: Option<Value>) -> Result<(), String> {
        let mut message = json!({
            "jsonrpc": "2.0",
            "method": method,
        });
        if let Some(params) = params {
            message["params"] = params;
        }
        self.write_message(&message).await
    }

    /// Answers a server-initiated request. Never called without an explicit
    /// user decision; approvals are the only execution gate.
    pub async fn respond(&self, id: Value, result: Value) -> Result<(), String> {
        validate_response_id(&id)?;
        self.write_message(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        }))
        .await
    }

    pub async fn respond_error(&self, id: Value, code: i64, message: &str) -> Result<(), String> {
        validate_response_id(&id)?;
        self.write_message(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message },
        }))
        .await
    }

    async fn write_message(&self, message: &Value) -> Result<(), String> {
        let mut guard = self.stdin.lock().await;
        let Some((_, ref mut stdin)) = *guard else {
            return Err("engine is not running".to_string());
        };

        let mut line = serde_json::to_string(message).map_err(|err| err.to_string())?;
        line.push('\n');

        stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|err| format!("write to engine failed: {err}"))?;
        stdin
            .flush()
            .await
            .map_err(|err| format!("flush to engine failed: {err}"))?;
        Ok(())
    }

    pub async fn shutdown(&self) {
        self.teardown("engine shut down").await;
    }
}

impl Default for Hub {
    fn default() -> Self {
        Self::new()
    }
}

/// Only string and integer ids are valid JSON-RPC ids; anything else (float,
/// bool, object, null) would produce a response the engine cannot correlate.
fn validate_response_id(id: &Value) -> Result<(), String> {
    match id {
        Value::String(_) => Ok(()),
        Value::Number(number) if number.is_i64() || number.is_u64() => Ok(()),
        other => Err(format!("invalid response id: {other}")),
    }
}

fn spawn_stderr_reader(
    stderr: tokio::process::ChildStderr,
    tail: Arc<Mutex<VecDeque<String>>>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stderr);
        let mut line_buf: Vec<u8> = Vec::with_capacity(1024);
        let mut discarding = false;
        while let Ok(available) = reader.fill_buf().await {
            if available.is_empty() {
                if !line_buf.is_empty() {
                    while matches!(line_buf.last(), Some(b'\r')) {
                        line_buf.pop();
                    }
                    let text = String::from_utf8_lossy(&line_buf);
                    eprintln!("[engine] {text}");
                    push_stderr_tail_line(&tail, &text);
                }
                break;
            }
            if let Some(pos) = available.iter().position(|&b| b == b'\n') {
                if !discarding && line_buf.len() < MAX_STDERR_LINE_BYTES {
                    let copy = pos.min(MAX_STDERR_LINE_BYTES - line_buf.len());
                    line_buf.extend_from_slice(&available[..copy]);
                }
                reader.consume(pos + 1);
                while matches!(line_buf.last(), Some(b'\r')) {
                    line_buf.pop();
                }
                let text = String::from_utf8_lossy(&line_buf);
                eprintln!("[engine] {text}");
                push_stderr_tail_line(&tail, &text);
                line_buf.clear();
                discarding = false;
            } else {
                if !discarding && line_buf.len() < MAX_STDERR_LINE_BYTES {
                    let copy = available.len().min(MAX_STDERR_LINE_BYTES - line_buf.len());
                    line_buf.extend_from_slice(&available[..copy]);
                    if available.len() > copy {
                        discarding = true;
                    }
                } else {
                    discarding = true;
                }
                let len = available.len();
                reader.consume(len);
            }
        }
    })
}

#[allow(clippy::too_many_arguments)]
async fn reader_task(
    shared: Arc<Shared>,
    stdin_slot: Arc<tokio::sync::Mutex<Option<(u64, ChildStdin)>>>,
    child_slot: Arc<tokio::sync::Mutex<Option<(u64, Child)>>>,
    bridge_slot: Arc<tokio::sync::Mutex<Option<(u64, crate::proxy::RouterNamespaceBridge)>>>,
    stdout: ChildStdout,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    stderr_task: Option<tokio::task::JoinHandle<()>>,
    generation: u64,
) {
    let mut reader = BufReader::new(stdout);
    let mut buf: Vec<u8> = Vec::with_capacity(8 * 1024);
    let mut aborted_early = false;

    loop {
        buf.clear();
        if buf.capacity() > 1024 * 1024 {
            buf.shrink_to(8 * 1024);
        }
        match read_line_capped(&mut reader, &mut buf, MAX_STDOUT_LINE_BYTES).await {
            Ok(LineRead::Eof) => break, // EOF
            Ok(LineRead::TooLong) => {
                eprintln!(
                    "[engine] stdout line exceeded {MAX_STDOUT_LINE_BYTES} bytes; aborting transport"
                );
                aborted_early = true;
                break;
            }
            Ok(LineRead::Line) => {
                // `read_line_capped` keeps whole lines, so a non-UTF-8 byte sequence
                // (e.g. a grandchild writing to the inherited stdout) degrades
                // to replacement characters instead of killing the transport.
                let line = String::from_utf8_lossy(&buf);
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }

                let value: Value = match serde_json::from_str(line) {
                    Ok(value) => value,
                    Err(err) => {
                        eprintln!("[engine] unparseable stdout line: {err}");
                        continue;
                    }
                };

                // Responses have an id but no method; resolve the waiting request.
                if value.get("method").is_none() {
                    if let Some(id) = value.get("id").and_then(Value::as_i64) {
                        let sender = {
                            let mut s = shared.state();
                            if s.generation != generation {
                                break;
                            }
                            s.pending.remove(&id)
                        };
                        if let Some(tx) = sender {
                            let result = match value.get("error") {
                                Some(error) => Err(format!(
                                    "{} (code {})",
                                    error
                                        .get("message")
                                        .and_then(Value::as_str)
                                        .unwrap_or("engine error"),
                                    error.get("code").and_then(Value::as_i64).unwrap_or(0)
                                )),
                                None => Ok(value.get("result").cloned().unwrap_or(Value::Null)),
                            };
                            let _ = tx.send(result);
                            continue;
                        }
                    }
                }

                // Notifications and server-initiated requests go straight to the UI.
                let line = serde_json::to_string(&value).unwrap_or_else(|_| line.to_string());
                {
                    let s = shared.state();
                    if s.generation != generation {
                        break;
                    }
                    if let Some(sink) = s.channel.as_ref() {
                        let _ = sink.send(line);
                    }
                }
            }
            Err(err) => {
                eprintln!("[engine] stdout read error: {err}");
                aborted_early = true;
                break;
            }
        }
    }
    drop(reader);

    // EOF (or superseded generation): bail immediately if teardown already
    // bumped the generation so a stale reader never takes a live child away
    // from teardown's kill path or touches a successor's state.
    if shared.state().generation != generation {
        return;
    }

    {
        let mut g = stdin_slot.lock().await;
        if matches!(&*g, Some((id, _)) if *id == generation) {
            *g = None;
        }
    }

    let taken = {
        let mut g = child_slot.lock().await;
        if matches!(&*g, Some((id, _)) if *id == generation) {
            g.take()
        } else {
            None
        }
    };
    let exit_code = if let Some((_, mut child)) = taken {
        if aborted_early {
            let _ = child.kill().await;
        }
        child.wait().await.ok().and_then(|status| status.code())
    } else {
        None
    };

    if let Some(handle) = stderr_task {
        let _ = tokio::time::timeout(Duration::from_millis(250), handle).await;
    }
    let tail = snapshot_stderr_tail(&stderr_tail);

    let taken_bridge = {
        let mut g = bridge_slot.lock().await;
        if matches!(&*g, Some((id, _)) if *id == generation) {
            g.take()
        } else {
            None
        }
    };
    drop(taken_bridge);

    // Drop the sink afterwards by setting `channel = None` so the channel pump
    // task exits; the next `start` installs a fresh one.
    let mut s = shared.state();
    if s.generation == generation {
        for (_, tx) in s.pending.drain() {
            let _ = tx.send(Err("engine exited".to_string()));
        }
        if let Some(sink) = s.channel.as_ref() {
            let _ = sink.send(
                json!({
                    "jsonrpc": "2.0",
                    "method": "__engine/exited",
                    "params": {
                        "code": exit_code,
                        "stderrTail": tail,
                    }
                })
                .to_string(),
            );
        }
        s.channel = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn codex_bin() -> String {
        std::env::var("CODEX_BIN").unwrap_or_else(|_| "codex".to_string())
    }

    fn test_cwd() -> String {
        std::env::current_dir()
            .expect("current dir")
            .to_string_lossy()
            .into_owned()
    }

    async fn start_hub() -> Result<(Hub, tokio::sync::mpsc::UnboundedReceiver<String>), String> {
        let hub = Hub::new();
        let (sink, rx) = mpsc::unbounded_channel();
        hub.start_inner(&codex_bin(), &test_cwd(), None, None, false, sink)
            .await?;
        Ok((hub, rx))
    }

    #[tokio::test]
    async fn handshake_and_thread_start() {
        let Ok((hub, _rx)) = start_hub().await else {
            // A clean checkout has no `codex` on PATH; do not fail the suite.
            eprintln!("skipping: no runnable codex binary");
            return;
        };

        let thread = hub
            .request(
                "thread/start",
                Some(json!({ "cwd": test_cwd(), "ephemeral": true })),
            )
            .await
            .expect("thread/start");

        assert!(
            thread
                .get("thread")
                .and_then(|thread| thread.get("id"))
                .and_then(Value::as_str)
                .is_some(),
            "thread/start returned no thread id: {thread}"
        );

        hub.shutdown().await;
    }

    #[tokio::test]
    async fn restart_replaces_a_live_child() {
        let Ok((hub, _rx)) = start_hub().await else {
            eprintln!("skipping: no runnable codex binary");
            return;
        };

        // `app_start` is the restart path; a live child must be replaced, not
        // rejected with "engine is already started".
        let (sink, _rx2) = mpsc::unbounded_channel();
        hub.start_inner(&codex_bin(), &test_cwd(), None, None, false, sink)
            .await
            .expect("restart after a live child");

        let thread = hub
            .request(
                "thread/start",
                Some(json!({ "cwd": test_cwd(), "ephemeral": true })),
            )
            .await
            .expect("thread/start on restarted engine");
        assert!(thread.get("thread").is_some());

        hub.shutdown().await;
    }

    #[tokio::test]
    #[ignore = "drives a real model turn; run with `cargo test -- --ignored`"]
    async fn e2e_streaming_turn() {
        let (hub, mut rx) = start_hub().await.expect("engine handshake");

        let thread = hub
            .request(
                "thread/start",
                Some(json!({ "cwd": test_cwd(), "ephemeral": true })),
            )
            .await
            .expect("thread/start");
        let thread_id = thread["thread"]["id"]
            .as_str()
            .expect("thread id")
            .to_string();

        hub.request(
            "turn/start",
            Some(json!({
                "threadId": thread_id,
                "input": [{
                    "type": "text",
                    "text": "Reply with the single word: pong. Do not use any tools.",
                    "text_elements": []
                }]
            })),
        )
        .await
        .expect("turn/start");

        let deadline = tokio::time::Instant::now() + Duration::from_secs(180);
        let mut deltas = String::new();

        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            assert!(!remaining.is_zero(), "timed out; partial text: {deltas:?}");

            let line = tokio::time::timeout(remaining, rx.recv())
                .await
                .expect("timeout waiting for engine event")
                .expect("engine event channel closed");
            let value: Value = serde_json::from_str(&line).expect("valid engine JSON");

            match value.get("method").and_then(Value::as_str) {
                Some("item/agentMessage/delta") => {
                    if let Some(delta) = value["params"]["delta"].as_str() {
                        deltas.push_str(delta);
                    }
                }
                Some("turn/completed") => break,
                Some("error") => panic!("engine error: {value}"),
                _ => {}
            }
        }

        assert!(!deltas.trim().is_empty(), "expected streamed agent text");
        println!("streamed text: {deltas:?}");

        hub.shutdown().await;
    }

    #[test]
    fn stderr_tail_bounds_lines_and_char_length() {
        let tail = Mutex::new(VecDeque::with_capacity(STDERR_TAIL_MAX_LINES));
        for i in 0..55 {
            push_stderr_tail_line(&tail, &format!("line-{i:02}"));
        }
        let long_utf8 = "é".repeat(300);
        push_stderr_tail_line(&tail, &long_utf8);

        let snap = snapshot_stderr_tail(&tail);
        assert_eq!(snap.len(), STDERR_TAIL_MAX_LINES);
        assert_eq!(snap[0], "line-16");
        assert_eq!(snap[STDERR_TAIL_MAX_LINES - 2], "line-54");
        assert_eq!(
            snap[STDERR_TAIL_MAX_LINES - 1].chars().count(),
            STDERR_TAIL_MAX_CHARS
        );
    }

    #[tokio::test]
    async fn read_line_capped_enforces_byte_limit() {
        let payload = format!("ok\n{}\nnext\n", "a".repeat(128));
        let mut reader = BufReader::new(payload.as_bytes());
        let mut buf = Vec::new();

        assert_eq!(
            read_line_capped(&mut reader, &mut buf, 32)
                .await
                .expect("first line"),
            LineRead::Line
        );
        assert_eq!(buf, b"ok\n");

        assert_eq!(
            read_line_capped(&mut reader, &mut buf, 32)
                .await
                .expect("oversized line"),
            LineRead::TooLong
        );
        assert!(buf.len() <= 32);
    }

    #[cfg(unix)]
    fn write_mock_engine_script(dir: &std::path::Path, name: &str, body: &str) -> String {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).expect("write mock script");
        let mut perms = std::fs::metadata(&path).expect("stat script").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).expect("chmod script");
        path.to_string_lossy().into_owned()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn mock_engine_exited_carries_code_and_stderr_tail() {
        let tmp = std::env::temp_dir().join(format!(
            "codex-rpc-test-exit-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp).expect("create temp dir");
        let script = write_mock_engine_script(
            &tmp,
            "mock_exit.sh",
            r#"
IFS= read -r init_line
req_id=$(printf '%s' "$init_line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
printf '{"jsonrpc":"2.0","id":%s,"result":{"userAgent":"mock"}}\n' "$req_id"
IFS= read -r _initialized
printf 'first stderr line\nsecond stderr line\n' >&2
exit 7
"#,
        );

        let hub = Hub::new();
        let (sink, mut rx) = mpsc::unbounded_channel();
        let cwd = tmp.to_string_lossy().into_owned();
        hub.start_inner(&script, &cwd, None, None, false, sink)
            .await
            .expect("mock initialize");

        let mut exited: Option<Value> = None;
        for _ in 0..8 {
            if let Ok(Some(msg)) = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await {
                let parsed: Value = serde_json::from_str(&msg).expect("valid json");
                if parsed.get("method").and_then(Value::as_str) == Some("__engine/exited") {
                    exited = Some(parsed);
                    break;
                }
            } else {
                break;
            }
        }
        let exited = exited.expect("expected __engine/exited event");
        assert_eq!(exited["params"]["code"], json!(7));
        assert_eq!(
            exited["params"]["stderrTail"],
            json!(["first stderr line", "second stderr line"])
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn mock_engine_degraded_fallback_notifies_sink() {
        let tmp = std::env::temp_dir().join(format!(
            "codex-rpc-test-degraded-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp).expect("create temp dir");
        let script = write_mock_engine_script(
            &tmp,
            "mock_degraded.sh",
            r#"
IFS= read -r init_line
req_id=$(printf '%s' "$init_line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
case " $* " in
  *" -c "*)
    printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32602,"message":"unsupported extended flag"}}\n' "$req_id"
    exit 1
    ;;
esac
printf '{"jsonrpc":"2.0","id":%s,"result":{"userAgent":"mock"}}\n' "$req_id"
IFS= read -r _initialized
sleep 2
"#,
        );

        let hub = Hub::new();
        let (sink, mut rx) = mpsc::unbounded_channel();
        let cwd = tmp.to_string_lossy().into_owned();
        let init = hub
            .start_with_sink(&script, &cwd, None, None, sink)
            .await
            .expect("fallback initialize should succeed");
        assert_eq!(init["userAgent"], json!("mock"));

        let mut degraded: Option<Value> = None;
        for _ in 0..8 {
            if let Ok(Some(msg)) = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await {
                let parsed: Value = serde_json::from_str(&msg).expect("valid json");
                if parsed.get("method").and_then(Value::as_str) == Some("__engine/degraded") {
                    degraded = Some(parsed);
                    break;
                }
            } else {
                break;
            }
        }
        let degraded = degraded.expect("expected __engine/degraded notification");
        let reason = degraded["params"]["reason"].as_str().unwrap_or_default();
        assert!(
            reason.contains("unsupported extended flag"),
            "unexpected degraded reason: {reason}"
        );

        hub.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn mock_engine_receives_python_runtime_env_without_virtual_env() {
        let tmp = std::env::temp_dir().join(format!(
            "codex-rpc-test-pyrt-env-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp).expect("create temp dir");
        let env_dump = tmp.join("env_dump.txt");
        let script = write_mock_engine_script(
            &tmp,
            "mock_pyrt_env.sh",
            &format!(
                r#"
cat <<EOF > "{dump}"
PATH=$PATH
CODEX_UV_BIN=$CODEX_UV_BIN
CODEX_PYTHON_BIN=$CODEX_PYTHON_BIN
UV_PYTHON_INSTALL_DIR=$UV_PYTHON_INSTALL_DIR
UV_CACHE_DIR=$UV_CACHE_DIR
UV_TOOL_DIR=$UV_TOOL_DIR
UV_PYTHON_PREFERENCE=$UV_PYTHON_PREFERENCE
HAS_VIRTUAL_ENV=${{VIRTUAL_ENV:+yes}}
EOF
IFS= read -r init_line
req_id=$(printf '%s' "$init_line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
printf '{{"jsonrpc":"2.0","id":%s,"result":{{"userAgent":"mock"}}}}\n' "$req_id"
IFS= read -r _initialized
sleep 1
"#,
                dump = env_dump.display()
            ),
        );

        let venv_bin = tmp.join("runtime").join("venv").join("bin");
        let rt_bin = tmp.join("runtime").join("bin");
        let py_env = crate::python_runtime::PythonRuntimeEnv {
            prepend_path_dirs: vec![venv_bin.clone(), rt_bin.clone()],
            codex_uv_bin: Some(rt_bin.join("uv")),
            codex_python_bin: Some(venv_bin.join("python3")),
            uv_python_install_dir: Some(tmp.join("runtime").join("python")),
            uv_cache_dir: Some(tmp.join("runtime").join("uv-cache")),
            uv_tool_dir: Some(tmp.join("runtime").join("uv-tools")),
        };

        let hub = Hub::new();
        let (sink, _rx) = mpsc::unbounded_channel();
        let cwd = tmp.to_string_lossy().into_owned();
        let init = hub
            .start_with_sink(&script, &cwd, None, Some(&py_env), sink)
            .await
            .expect("mock initialize with python_env");
        assert_eq!(init["userAgent"], json!("mock"));

        let dumped = std::fs::read_to_string(&env_dump).expect("read env dump");
        let expected_prefix = format!("{}:{}:", venv_bin.display(), rt_bin.display());
        assert!(
            dumped.contains(&format!("PATH={expected_prefix}")),
            "expected PATH prefix {expected_prefix} in:\n{dumped}"
        );
        assert!(dumped.contains(&format!("CODEX_UV_BIN={}", rt_bin.join("uv").display())));
        assert!(dumped.contains(&format!(
            "CODEX_PYTHON_BIN={}",
            venv_bin.join("python3").display()
        )));
        assert!(dumped.contains(&format!(
            "UV_PYTHON_INSTALL_DIR={}",
            tmp.join("runtime").join("python").display()
        )));
        assert!(dumped.contains(&format!(
            "UV_CACHE_DIR={}",
            tmp.join("runtime").join("uv-cache").display()
        )));
        assert!(dumped.contains(&format!(
            "UV_TOOL_DIR={}",
            tmp.join("runtime").join("uv-tools").display()
        )));
        assert!(dumped.contains("UV_PYTHON_PREFERENCE=managed"));
        if std::env::var_os("VIRTUAL_ENV").is_none() {
            assert!(dumped.contains("HAS_VIRTUAL_ENV=\n"));
        }

        hub.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reader_task_aborts_on_oversized_stdout_line() {
        let mut command = Command::new("sh");
        command
            .arg("-c")
            .arg("head -c 33554433 /dev/zero | tr '\\0' 'a'; sleep 5")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let mut child = command.spawn().expect("spawn flooder");
        let stdin = child.stdin.take().expect("stdin");
        let stdout = child.stdout.take().expect("stdout");
        let stderr_tail = Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_TAIL_MAX_LINES)));
        let stderr_task = child
            .stderr
            .take()
            .map(|stderr| spawn_stderr_reader(stderr, stderr_tail.clone()));

        let shared = Arc::new(Shared::default());
        let (sink, mut rx) = mpsc::unbounded_channel();
        {
            let mut s = shared.state();
            s.generation = 1;
            s.channel = Some(sink);
        }
        let stdin_slot = Arc::new(tokio::sync::Mutex::new(Some((1, stdin))));
        let child_slot = Arc::new(tokio::sync::Mutex::new(Some((1, child))));
        let bridge_slot = Arc::new(tokio::sync::Mutex::new(None));

        let handle = tokio::spawn(reader_task(
            shared,
            stdin_slot,
            child_slot,
            bridge_slot,
            stdout,
            stderr_tail,
            stderr_task,
            1,
        ));

        tokio::time::timeout(Duration::from_secs(10), handle)
            .await
            .expect("reader_task should abort quickly on >32 MiB line")
            .expect("reader_task join");

        let msg = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("exited message")
            .expect("channel open");
        let parsed: Value = serde_json::from_str(&msg).expect("valid json");
        assert_eq!(parsed["method"], json!("__engine/exited"));
    }
}
