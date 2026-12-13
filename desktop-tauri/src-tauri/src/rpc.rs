//! NDJSON transport to a bundled `codex app-server` child process.
//!
//! Framing is one JSON object per line in both directions (see
//! `codex-rs/app-server-transport/src/transport/stdio.rs`). Client requests are
//! correlated by an incrementing integer id; server-initiated requests and
//! notifications are forwarded verbatim to the webview through a
//! `tauri::ipc::Channel`.

use crate::provider::ProviderConfig;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::Channel;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::mpsc::{self, UnboundedSender};
use tokio::sync::oneshot;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(300);

type PendingMap = HashMap<i64, oneshot::Sender<Result<Value, String>>>;

#[derive(Default)]
struct Shared {
    pending: Mutex<PendingMap>,
    channel: Mutex<Option<UnboundedSender<String>>>,
    /// Incremented on every start/teardown. A reader task only acts on EOF when
    /// its generation is still current, so a dying old child cannot fail the
    /// requests of the child that replaced it.
    generation: AtomicU64,
}

impl Shared {
    fn pending(&self) -> std::sync::MutexGuard<'_, PendingMap> {
        self.pending.lock().unwrap_or_else(|err| err.into_inner())
    }

    fn channel(&self) -> std::sync::MutexGuard<'_, Option<UnboundedSender<String>>> {
        self.channel.lock().unwrap_or_else(|err| err.into_inner())
    }
}

pub struct Hub {
    shared: Arc<Shared>,
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    child: tokio::sync::Mutex<Option<Child>>,
    start_lock: tokio::sync::Mutex<()>,
    next_id: AtomicI64,
}

impl Hub {
    pub fn new() -> Self {
        Self {
            shared: Arc::new(Shared::default()),
            stdin: tokio::sync::Mutex::new(None),
            child: tokio::sync::Mutex::new(None),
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
        channel: Channel<String>,
    ) -> Result<Value, String> {
        // Serialize the whole start sequence: two concurrent `app_start` calls
        // must never spawn two children.
        let _start_guard = self.start_lock.lock().await;

        let (sink, mut rx) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            while let Some(line) = rx.recv().await {
                let _ = channel.send(line);
            }
        });
        self.start_inner(bin, cwd, provider, sink).await
    }

    async fn start_inner(
        &self,
        bin: &str,
        cwd: &str,
        provider: Option<ProviderConfig>,
        sink: UnboundedSender<String>,
    ) -> Result<Value, String> {
        // `app_start` is also the explicit restart path: the frontend calls it
        // again only after `resetConnection()`. Tear a previous child down
        // rather than refusing, or Restart would permanently fail after any
        // boot error that left the process alive.
        if self.stdin.lock().await.is_some() {
            self.teardown("restarting engine").await;
        }

        let mut command = Command::new(bin);
        // `-c` globals must precede the subcommand; `app-server` then runs with
        // the selected provider for every thread it manages.
        if let Some(provider) = provider.as_ref() {
            provider.apply(&mut command);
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

        let mut child = command
            .spawn()
            .map_err(|err| format!("failed to spawn `{bin} app-server`: {err}"))?;

        let stdin = child.stdin.take().ok_or("engine stdin unavailable")?;
        let stdout = child.stdout.take().ok_or("engine stdout unavailable")?;

        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    eprintln!("[engine] {line}");
                }
            });
        }

        *self.stdin.lock().await = Some(stdin);
        *self.child.lock().await = Some(child);
        *self.shared.channel.lock().unwrap() = Some(sink);
        let generation = self.shared.generation.fetch_add(1, Ordering::SeqCst) + 1;

        tokio::spawn(reader_task(self.shared.clone(), stdout, generation));

        // Any failure past this point must tear the child down again, otherwise
        // `stdin` stays populated and every retry returns "engine is already
        // started" for the lifetime of the process.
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
        // Invalidate the current reader generation first: once it finishes its
        // EOF path it must not touch the pending map or channel of a successor.
        self.shared.generation.fetch_add(1, Ordering::SeqCst);
        *self.stdin.lock().await = None;
        if let Some(mut child) = self.child.lock().await.take() {
            let _ = child.kill().await;
        }
        *self.shared.channel() = None;
        let mut pending = self.shared.pending();
        for (_, tx) in pending.drain() {
            let _ = tx.send(Err(reason.to_string()));
        }
    }

    pub async fn request(&self, method: &str, params: Option<Value>) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.shared.pending().insert(id, tx);

        let mut message = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
        });
        if let Some(params) = params {
            message["params"] = params;
        }

        if let Err(err) = self.write_message(&message).await {
            self.shared.pending().remove(&id);
            return Err(err);
        }

        match tokio::time::timeout(REQUEST_TIMEOUT, rx).await {
            Err(_) => {
                self.shared.pending().remove(&id);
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
        let stdin = guard.as_mut().ok_or("engine is not running")?;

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

/// Only string and integer ids are valid JSON-RPC ids; anything else (float,
/// bool, object, null) would produce a response the engine cannot correlate.
fn validate_response_id(id: &Value) -> Result<(), String> {
    match id {
        Value::String(_) => Ok(()),
        Value::Number(number) if number.is_i64() => Ok(()),
        other => Err(format!("invalid response id: {other}")),
    }
}

async fn reader_task(shared: Arc<Shared>, stdout: ChildStdout, generation: u64) {
    let mut reader = BufReader::new(stdout);
    let mut buf: Vec<u8> = Vec::with_capacity(8 * 1024);

    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf).await {
            Ok(0) => break, // EOF
            Ok(_) => {
                // `read_until` keeps whole lines, so a non-UTF-8 byte sequence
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
                        let sender = shared.pending().remove(&id);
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
                if let Some(sink) = shared.channel().as_ref() {
                    let _ = sink.send(line);
                }
            }
            Err(err) => {
                eprintln!("[engine] stdout read error: {err}");
                break;
            }
        }
    }

    // EOF: fail everything still waiting, then tell the UI the engine is gone.
    // Dropping the sink afterwards lets the channel pump task exit; the next
    // `start` installs a fresh one. A reader whose generation was superseded by
    // a restart must not touch the successor's state.
    if shared.generation.load(Ordering::SeqCst) != generation {
        return;
    }

    let mut pending = shared.pending();
    for (_, tx) in pending.drain() {
        let _ = tx.send(Err("engine exited".to_string()));
    }
    drop(pending);
    let mut channel = shared.channel();
    if let Some(sink) = channel.as_ref() {
        let _ = sink.send(r#"{"jsonrpc":"2.0","method":"__engine/exited"}"#.to_string());
    }
    *channel = None;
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
        hub.start_inner(&codex_bin(), &test_cwd(), None, sink)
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
        hub.start_inner(&codex_bin(), &test_cwd(), None, sink)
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
}
