---
name: verify-codex-desktop
description: "Drive and verify the Codex Desktop Tauri v2 + React application (desktop-tauri/) through real UI interactions and JSON-RPC sidecar state checks. Use when proving chat turns, approvals, thread/project management, settings, or workspace panels before claiming a change works."
---

# Verify Codex Desktop

Scripted verification harness for the Codex Desktop shell in `desktop-tauri/`. Launches the real React + Vite UI inside headless Google Chrome via Playwright, bridges `@tauri-apps/api` v2 IPC (`window.__TAURI_INTERNALS__` + `Channel` + `plugin:event`) to a real `codex app-server` NDJSON-over-stdio child process (defaulting to the deterministic `fake-codex-server.py` sidecar, or a real `codex` binary via `--codex-bin`), and drives features strictly through accessible roles and names.

## Launch

Run from the repository root (`/home/antigravity/openai/codex`):

```bash
.cursor/skills/verify-codex-desktop/scripts/control-desktop launch --run-id <run_id>
```

Optional flags:

- `--codex-bin <path>`: override the sidecar binary (defaults to `.cursor/skills/verify-codex-desktop/scripts/fake-codex-server.py`).
- `--vite-port <port>` / `--control-port <port>`: pin ports instead of auto-selecting free loopback ports.
- `--extra-workspaces <count>`: create N additional workspace folders (`project-01`, ...) and instruct `fake-codex-server.py` (`VERIFY_EXTRA_WORKSPACES`) to seed a thread in each, enabling >12 workspace pagination and scroll testing.

What `launch` does:

1. Creates an isolated runtime directory `/tmp/codex-desktop-verify-<run_id>/` containing a git-initialized `workspace/` (`README.md`, `src/hello.ts`), `extra-folder/`, `codex-home/`, `chrome-profile/`, `opened-paths.jsonl`, and `logs/`.
2. Creates a separate proof artifact directory `/tmp/codex-desktop-proofs/<run_id>/` (never touched by `cleanup`).
3. Starts Vite in `desktop-tauri/` on `127.0.0.1:<vite_port>` with `--strictPort`.
4. Starts the background Playwright/Tauri IPC bridge daemon (`_daemon`), injects `window.__TAURI_INTERNALS__`, navigates to Vite, and spawns `<codex_bin> app-server` with `CODEX_HOME` isolated to the run directory.
5. Waits up to 30 seconds until `doctor` succeeds (Vite HTTP 200, engine process alive, `initialize`→`initialized` handshake complete, TopBar `[aria-label="Connected"]` visible, and Composer `combobox "Message input"` enabled). On launch failure, `launch` tears down everything it started before exiting non-zero.

### Isolation rule

Each `--run-id` gets its own ports, `workspace/`, `CODEX_HOME`, and `chrome-profile/`, so concurrent runs with distinct `--run-id` values do not collide. **Never double-drive a running `--run-id`** or point two runs at the same `CODEX_HOME`.

## Doctor

Read-only health check confirming the launched instance is worth driving (Vite PID alive, daemon PID alive, engine child alive, handshake complete, `[aria-label="Connected"]` visible, `combobox "Message input"` enabled, zero uncaught page errors, and current `git_rev`):

```bash
.cursor/skills/verify-codex-desktop/scripts/control-desktop doctor --run-id <run_id>
```

Run `doctor` immediately if a step stalls or fails. Exits `0` only when healthy.

## Drive

Drive the UI exclusively through user-facing ARIA handles (`--role`, `--name`) or native menu simulation (`emit-menu`):

```bash
# Click a control
.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id <run_id> --role button --name "Send message" --exact

# Fill an input / combobox / searchbox / textbox
.cursor/skills/verify-codex-desktop/scripts/control-desktop browser fill --run-id <run_id> --role combobox --name "Message input" --exact --value "Reply with exactly: pong"

# Press a key (global or on a targeted element)
.cursor/skills/verify-codex-desktop/scripts/control-desktop browser press --run-id <run_id> --key Escape
.cursor/skills/verify-codex-desktop/scripts/control-desktop browser press --run-id <run_id> --role combobox --name "Message input" --key Enter

# Wait for visible text or role state
.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id <run_id> --text "pong" --exact
.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id <run_id> --role group --name "Message actions" --exact

# Trigger native Tauri menu events (`desktop://new-chat`, `desktop://settings`, `desktop://about`, `desktop://toggle-sidebar`, `desktop://toggle-panel`)
.cursor/skills/verify-codex-desktop/scripts/control-desktop browser emit-menu --run-id <run_id> --event desktop://settings

# Queue the next path returned by OS folder picker (`pick_folder`)
.cursor/skills/verify-codex-desktop/scripts/control-desktop browser queue-folder --run-id <run_id> --path /tmp/codex-desktop-verify-<run_id>/extra-folder

# Resize the viewport to test responsive layouts (e.g., below 1280px)
.cursor/skills/verify-codex-desktop/scripts/control-desktop browser resize --run-id <run_id> --width 1024 --height 760

# Scroll a container by CSS selector
.cursor/skills/verify-codex-desktop/scripts/control-desktop browser scroll --run-id <run_id> --selector ".project-picker__list" --top 180

# Read an element attribute (e.g., tooltip title)
.cursor/skills/verify-codex-desktop/scripts/control-desktop browser attr --run-id <run_id> --role button --name "workspace" --exact --nth 1 --attr title

# Count matching elements by ARIA role/name
.cursor/skills/verify-codex-desktop/scripts/control-desktop browser count --run-id <run_id> --role radio
```

Read the feature map under [`features/README.md`](./features/README.md) before driving a feature.

## Evidence

Proof standards:

- Exercise real user controls (buttons, inputs, dialogs, menus), never internal store setters or hidden shortcuts.
- Capture both the action/UI state **and** side effects (`state.json`, `rpc-trace.jsonl`, workspace files, `opened-paths.jsonl`), and verify persistence from a second user-facing view where applicable (e.g., switching threads and back).
- Store all proof artifacts under `/tmp/codex-desktop-proofs/<run_id>/<feature>/`:

```bash
# UI ARIA tree snapshot
.cursor/skills/verify-codex-desktop/scripts/control-desktop browser snapshot --run-id <run_id> --aria --path /tmp/codex-desktop-proofs/<run_id>/<feature>/state.aria.txt

# Visual screenshot
.cursor/skills/verify-codex-desktop/scripts/control-desktop browser screenshot --run-id <run_id> --path /tmp/codex-desktop-proofs/<run_id>/<feature>/screen.png

# Computed shell geometry & overflow metrics (optionally save JSON to proof dir)
.cursor/skills/verify-codex-desktop/scripts/control-desktop browser layout --run-id <run_id> --path /tmp/codex-desktop-proofs/<run_id>/<feature>/layout.json

# Side-effect & JSON-RPC trace inspection (saved to proof dir)
.cursor/skills/verify-codex-desktop/scripts/control-desktop inspect-state --run-id <run_id> --path /tmp/codex-desktop-proofs/<run_id>/<feature>/state.json
```

## Cleanup

Always tear down after both passing and failing runs:

```bash
.cursor/skills/verify-codex-desktop/scripts/control-desktop cleanup --run-id <run_id>
```

`cleanup` sends `/shutdown` to the control daemon, terminates only the exact PIDs/process groups recorded in `/tmp/codex-desktop-verify-<run_id>/session.json` (`engine_pid`, `daemon_pid`, `vite_pid` — never by process name), and deletes `/tmp/codex-desktop-verify-<run_id>/`. `/tmp/codex-desktop-proofs/<run_id>/` is **preserved** after cleanup.

## Helpers

- [`scripts/control-desktop`](./scripts/control-desktop): executable Python 3 CLI managing Vite + headless Chrome Playwright + the `@tauri-apps/api` v2 IPC bridge. Invoke directly as `.cursor/skills/verify-codex-desktop/scripts/control-desktop <subcommand>`.
- [`scripts/fake-codex-server.py`](./scripts/fake-codex-server.py): deterministic NDJSON-over-stdio implementation of `codex app-server`. Can also be run standalone as `scripts/fake-codex-server.py app-server` for protocol smoke checks.

## Stand-in vs native Tauri target

In this remote Linux devbox, `control-desktop` proves the React frontend (`desktop-tauri/src/`), `@tauri-apps/api` v2 IPC contracts, and JSON-RPC NDJSON protocol against a **stand-in** runtime rather than a compiled native Tauri binary. Native bundle icons (`desktop-tauri/src-tauri/icons/{32x32.png,128x128.png,128x128@2x.png,icon.png,icon.ico}`) are present and valid for `src-tauri/tauri.conf.json`, so missing bundle icons no longer block `cargo check` or `tauri dev`. Keep these remaining unverified gaps in mind:

1. **Linux WebKitGTK deps absent**: `libwebkit2gtk-4.1-dev` is not installed in this VM, so compiling the native Rust Tauri shell is not covered here.
2. **Browser engine difference**: Chromium (Google Chrome via Playwright) runs in place of Windows WebView2 or Linux WebKitGTK (for example, WKWebView/WebKitGTK IME timing).
3. **Rust commands bridged in Python**: `provider_status`, `provider_list_models`, `provider_login`, `provider_logout` (see `scripts/router_bridge.py`; the Rust in `router.rs`/`provider.rs` is uncompiled here), `app_start`, `rpc_request`, `rpc_respond`, `rpc_respond_error`, `workspace_projects`, `open_path`, and `pick_folder` are re-implemented over the same `@tauri-apps/api` v2 IPC contract; `src-tauri/src/{rpc,lib,menu,provider,projects}.rs` requires native Rust execution (`cargo test` / `pnpm tauri dev`) on a host with Cargo network access.
4. **Default deterministic sidecar**: `fake-codex-server.py` is used by default because no `codex` binary is installed on `PATH`; pass `--codex-bin /path/to/codex` on a host with `codex` installed to drive the real engine.
