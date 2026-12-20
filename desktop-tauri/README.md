# Codex Desktop — Tauri 2 shell

Native desktop window for the existing Codex engine (`v0.2.10`). It is a JSON-RPC client of
`codex app-server` over stdio; the engine is not reimplemented here. See `UI-SPEC.md` for the
component design contract.

## What works today

- Rust hub spawns `codex app-server` as a child process (NDJSON over stdio), with a serialized
  start guard, per-request timeouts, and teardown on handshake failure or child exit.
- Handshake: `initialize` → `initialized`.
- UI starts a persistent thread (`thread/start`, `ephemeral: false`) and sends a turn
  (`turn/start`), with Enter-to-send / Shift+Enter newline, an IME guard, optimistic send/steer
  bubbles, and a follow-up queue.
- Streaming `item/agentMessage/delta`, reasoning deltas, plan deltas, and command output deltas are
  rendered live with two-revision store isolation (`subscribe` vs `subscribeShell`) and per-frame
  COW batching; delta-first items get a structurally valid synthetic payload so the transcript can
  never crash on an unknown shape.
- Thread switching resumes the selected thread and hydrates its transcript from `thread/read`.
- Stop button calls `turn/interrupt`.
- Approval cards for command, file-change, granular permission, user-input, and MCP elicitation
  requests, with a single-answer guard, focus on Deny, and Escape = deny/cancel. Unsupported server
  requests are declined with a JSON-RPC error so the agent never hangs.
- Desktop shell: 36px frameless `WindowBar`, 52px `IconRail`, 266px sidebar (new / select /
  rename / archive / delete), top bar with model + permission pickers, Split View tab bar
  (workspace files, office/PDF/code/markdown/image previews, embedded browser preview, side chat,
  Git diff, and integrated PTY terminal), and a right inspector for Outputs / Sources / usage.
  A native File / Edit / View / Help menu drives the same actions through `desktop://` events.
- **Interface modes (`Code` ↔ `Work`)**: switch via the sidebar header trigger (`Codex` / `Work`),
  `Settings > General`, or the Command Palette (`Ctrl/Cmd+K`). `Work` mode focuses the shell on
  chat, files, document previews, and browser/side-chat workflows by hiding developer-only chrome
  (`Worktrees`, `Terminal`, `Git diff`, `Settings > Config`/`Experimental`, `Tasks > Background
  processes`, `History` fork, raw JSON/HTML exports, `/diff` / `/review` / `/hooks` / `/mcp` /
  `/remote` / `/security` / `/fork`, and `!cmd`), auto-closing open dev dialogs/tabs (with a
  non-blocking Undo notice), keeping `ActivityGroup` collapsed by default, and opening changed
  files in read-only `Preview` mode.
- Workspace switcher: chats are listed **project → workspace → chat**. A project is a
  user-created project when one claims the folder, otherwise the nearest repository root above
  it (`workspace_projects`, Rust), so `repo/app` and `repo/server` share one project row while
  each keeps its own workspace row; a folder outside any repository is its own project. A
  project with only one folder skips the workspace row, so its chats sit directly under the
  project (hover the project row for a `+` that starts a chat there). The header `Projects` group
  provides a sort menu (`Newest first` / `Oldest first` / `Search chats…`, persisted) and a `+`
  that opens the same Create project dialog as the composer.
  Projects fold/unfold (remembered in localStorage), the active one stays first, and inside it
  the active workspace stays first. The `Projects` row and composer chip open a menu of folders
  you picked and every folder that already has chats, with `Open folder…` backed by the OS dialog
  (`pick_folder`, `tauri-plugin-dialog`). The active workspace is where `New chat` / `thread/start`
  run; picking one updates that destination (retargeting empty `"New chat"` drafts immediately
  while leaving active transcripts alone).
- Composer context strip: `This computer` plus a chip naming the active workspace. The chip
  opens an upward picker (search + one row per folder + `New project` / `Open folder…` /
  `Don’t work in a project`), and its `×` clears the project. `New project` opens a native
  dialog that **groups existing folders** under one project name (`codex.desktop.projects`);
  it does not create a directory. User projects win over the git-root grouping, in the sidebar
  and in the chip alike.
- Composer with slash commands, `@mention` / `$skill` autocomplete, voice dictation, attachments,
  context-window meter with configurable auto-compact threshold, a streaming stop button, and a
  usage-limit card when the account runs out of allowance.
- Settings dialog with Account / General / Model / Permissions / Config / Experimental / About /
  Plugins / Web tools / Computer use tabs (`Config` and `Experimental` hidden in `Work` mode),
  OS native notifications toggle (`GeneralSettingsPanel` in `Settings > General`),
  plus SHA-256 verified cross-platform Auto Update (`updater.rs`) and System Tray / Keep in menu
  bar background mode (`tray.rs`).
- **Bundled portable Python 3.12 + `uv` runtime** (`python_runtime.rs`): CI release installers
  for Linux (`.deb`, `.rpm`, `.AppImage`), macOS (Apple Silicon `arm64` & Intel `x64` `.dmg`),
  and Windows (`x64`) bundle portable CPython 3.12 (`resources/python-runtime.tar.gz` from
  `python-build-standalone`), the offline document-kit wheelhouse
  (`resources/python-wheels.tar.gz`), and the `codex-uv` sidecar (`binaries/codex-uv`), provision
  an isolated OS/arch-scoped virtual environment under `$CODEX_HOME/runtime/` (pre-installing
  `reportlab`, `pypdf`, `python-docx`, `openpyxl`, `python-pptx`, `pillow`, and `matplotlib` with
  bundled Unicode DejaVu fonts), export `CODEX_PYTHON_BIN` / `CODEX_UV_BIN` to `codex app-server`,
  and expose setup status, on-demand provisioning, and a **Repair Python** button in
  `Settings > About`.
- **Workspace & transcript conveniences**: live workspace auto-refresh in `FileBrowser`
  (`fs/watch` notifications with turn-completion refresh fallback) and in-conversation search
  (`Ctrl/Cmd+F`).
- Transcript renders the full item catalogue: messages, reasoning, plans, commands, file changes,
  MCP / dynamic tool calls, collab agents, web searches, images (with lightbox), hooks, review
  banners, document deliverable cards, and compaction dividers. A run of tool/reasoning rows folds
  into one `"Working for …"` / `"Worked for …"` group carrying live/completed turn duration.

## Prerequisites

- Node.js 22+ and pnpm — the repo pins `pnpm@10.34.5` in `package.json` (corepack will
  honor it: `corepack enable`)
- Rust stable (`rustc`, `cargo`)
- A `codex` binary. Tested with `codex-cli 0.142.5` (and bundled `rust-v0.178.0` sidecar in CI releases).

## Run & Test

```bash
cd desktop-tauri
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm tauri dev
```

This directory is a standalone pnpm workspace (`pnpm-workspace.yaml`): it has its own
`pnpm-lock.yaml` and is deliberately not a member of the engine workspace at the repo root, so
installing this app never re-resolves the engine's dependency graph.

The engine binary is resolved in this order:

1. `CODEX_BIN` environment variable (an absolute path is recommended).
2. A bundled sibling sidecar next to the app executable (`codex` / `codex.exe` when packaged
   with `src-tauri/tauri.release.conf.json`).
3. `codex` on `PATH`.

The working directory passed to `thread/start` is resolved in this order:

1. `CODEX_CWD` environment variable.
2. The directory the app was launched from; GUI launches from `/` fall back to the user home
   directory (`USERPROFILE` or `HOME`) unless `CODEX_CWD` is set.

The portable Python + `uv` runtime is managed by `src-tauri/src/python_runtime.rs` under
`$CODEX_HOME/runtime/` across Linux (`.deb`/`.rpm`/`AppImage`), macOS (`arm64`/`x64` `.dmg`),
and Windows, pre-installing document libraries (`reportlab`, `pypdf`, `python-docx`, `openpyxl`,
`python-pptx`, `pillow`, `matplotlib` with bundled Unicode DejaVu fonts) from the bundled offline
wheelhouse (`python-wheels.tar.gz`) and exporting `CODEX_PYTHON_BIN` and `CODEX_UV_BIN`
(overridable via those environment variables, or falling back to `$CODEX_HOME/runtime/` / bundled
`codex-uv`, `python-runtime.tar.gz`, and `python-wheels.tar.gz`; recoverable via **Repair Python**
in `Settings > About`).

> In dev mode neither the engine sidecar nor the portable Python runtime is bundled
> (`bundle.externalBin` is `[]` in `src-tauri/tauri.conf.json`). Release packaging merges
> `src-tauri/tauri.release.conf.json` (or CI-generated `src-tauri/tauri.ci.conf.json` in
> `.github/workflows/desktop-release.yml` via `workflow_dispatch`) so Tauri bundles
> `codex-<target-triple>[.exe]` and `codex-uv-<target-triple>[.exe]` from `src-tauri/binaries/`
> (avoiding Linux `/usr/bin/uv` system package conflicts) alongside `python-runtime.tar.gz` and
> `python-wheels.tar.gz` from `src-tauri/resources/` when `bundle_python=true`.

## Custom provider (router)

The shell can point the sidecar at any Responses-compatible endpoint instead of the built-in
OpenAI backend. It does this by passing engine-native `-c` overrides at spawn time
(`model_provider`, `model_providers.<id>.*`, and optionally `model`), so the app-server protocol is
unchanged. With a provider pinned, the model picker is locked to the one model the provider serves
(the engine would otherwise keep advertising the OpenAI catalogue, which that backend rejects).

Settings are read from the environment first, then from `<CODEX_HOME>/desktop-provider.json`
(`CODEX_HOME` defaults to `~/.codex`):

```json
{
  "provider": "mesosfer",
  "name": "Mesosfer Router",
  "baseUrl": "https://router.mesosfer.cloud/v1",
  "model": "auto",
  "apiKey": "sk-..."
}
```

| Field | Environment | Notes |
|---|---|---|
| `baseUrl` | `CODEX_DESKTOP_BASE_URL` | Required; must be `http(s)://` |
| `provider` | `CODEX_DESKTOP_PROVIDER` | Table id, default `custom` |
| `name` | `CODEX_DESKTOP_PROVIDER_NAME` | Display name |
| `model` | `CODEX_DESKTOP_MODEL` | Becomes `-c model="..."` |
| `apiKey` | `CODEX_DESKTOP_API_KEY` | Exported to the child's environment only |
| `envKey` | `CODEX_DESKTOP_API_KEY_ENV` | Name of an existing env var to read instead |

An `apiKey` from the file is handed to the child through the environment under
`CODEX_PROVIDER_API_KEY`; it never appears in the command line. The provider is applied when the
engine starts, so restart the app (or hit Restart) after editing the file.

Resumed threads keep the model they were created under; when a provider is pinned the client
rewrites those threads to the provider model via `thread/settings/update`.

## Sign-in gate (router login)

On launch the webview asks Rust for `provider_status`. Until a key is stored (or supplied via
`CODEX_DESKTOP_API_KEY`) it shows a full-screen **Welcome to Codex** gate; the engine is not started before
that. The router base URL is fixed (`https://router.mesosfer.cloud/v1`, override with
`CODEX_DESKTOP_BASE_URL`) and is not shown in the UI.

| Tauri command | Behaviour |
|---|---|
| `provider_status` | `{ baseUrl, loggedIn, source: none\|file\|environment, keyMasked, model, contextLength, contextFromEnv, name, keyFile }` |
| `provider_list_models(baseUrl?, apiKey?)` | `GET {base}/models` via the system `curl` (no new crate); defaults to the stored key. Errors are `{ code, message }` with `code` ∈ `invalid_input`, `invalid_key` (401/403), `network`, `bad_response` |
| `provider_list_web_models(baseUrl?, apiKey?)` | `GET {base}/models/web` via the system `curl`; returns enabled `webSearch` / `webFetch` router models |
| `provider_login(apiKey)` | validates the key with the call above, stores it, defaults the model to the first one listed (e.g. `auto`) |
| `provider_select_model(model, contextLength?)` | persists the chosen model and context length in `desktop-provider.json` when key storage is file-backed |
| `provider_logout` | removes `apiKey`/`model` from the file, stops the engine; the webview reloads into the gate |

Why `curl`: the router answers CORS preflights with 401, so the webview cannot fetch `/models`, and
the engine's `model/list` cannot decode the OpenAI-style list. The key never appears in argv: the
URL and `Authorization` header are fed to `curl -K -` on stdin (`~/.curlrc` is ignored with `-q`).
Only `https://` base URLs are accepted (plain `http://` only for `localhost`/`127.0.0.1`/`[::1]`).

**Where the key lives:** `<CODEX_HOME>/desktop-provider.json` (`apiKey`), **in plaintext**, written
atomically with mode `0600` on unix (on Windows the profile's ACL applies). When `CODEX_HOME` is
not explicitly set and `~/.codex` is not writable (e.g., restricted Windows ACLs or Controlled
Folder Access), Codex Desktop automatically falls back to the OS user app-data folder
(`%APPDATA%\com.codex.desktop\codex-home` on Windows) for both `desktop-provider.json` and
`codex app-server`'s `CODEX_HOME`. It is not encrypted and not in the OS keychain; the gate and
Settings > Account say so. A key from the environment is never written to disk and cannot be
cleared by *Log out*. Once signed in, the model picker lists what the router reports and the
thread uses the first model by default.

## Verification & tests

- **Frontend unit tests**: `pnpm --dir desktop-tauri test` runs `tests/unit.test.ts` using Vite's
  bundled `esbuild` + Node 22 `node --test` (no extra test framework dependencies).
- **Rust crate & standalone tests**:
  - `cargo test --manifest-path desktop-tauri/src-tauri/Cargo.toml --locked` (requires Linux
    WebKitGTK / desktop system dependencies).
  - Dependency-free standalone unit test targets (including `python_runtime_standalone` and
    `notifications_standalone`) can also be compiled directly with `rustc` even without GTK/WebKit
    headers:
    ```bash
    for target in router browser tray updater python_runtime notifications; do
      rustc --edition 2021 --test -W warnings -D warnings --cfg "${target}_standalone" "desktop-tauri/src-tauri/src/${target}.rs" -o "/tmp/${target}_test"
      "/tmp/${target}_test"
    done
    ```
- **End-to-end UI & sidecar verification**: `.cursor/skills/verify-codex-desktop/` provides the
  `control-desktop` harness, `fake-codex-server.py`, and `router_bridge.py` to drive real UI
  interactions, Playwright browser assertions, and JSON-RPC sidecar/router state checks (see
  `.cursor/skills/verify-codex-desktop/SKILL.md` and `features/*.md`).
- **CI**: `.github/workflows/desktop-ci.yml` runs frontend build + `pnpm test`, Cargo tests,
  Rust Clippy (`-D clippy::correctness -D clippy::suspicious`), standalone Rust tests with
  `-W warnings -D warnings` (all 6 modules including `notifications`), Python `py_compile` +
  unit tests, cross-file version consistency checks, and cross-platform macOS/Windows compilation
  & standalone test checks (`verify-cross-platform`).

## Layout

```
desktop-tauri/
├── tests/
│   └── unit.test.ts         Node unit tests for tokens, redaction, appearance & updater helpers
├── src/                     React 19 + Vite
│   ├── lib/
│   │   ├── api/             Tauri & JSON-RPC wrappers (`updater.ts`, `distribution.ts`, …)
│   │   ├── format/          tokens, duration, markdown, document classification
│   │   ├── protocol/        generated bindings (`codex app-server generate-ts`)
│   │   ├── security/        secret redaction (`redaction.ts`)
│   │   ├── appearance.ts    theme, font scale, motion, and `code`/`work` interface mode store
│   │   ├── curatedSkills.ts offline curated skill installer & built-in sync
│   │   ├── rpc.ts           invoke + Channel wrapper
│   │   ├── workspaces.ts    workspace paths: keys, names, localStorage
│   │   └── projects.ts      user-created projects (grouping folders), localStorage
│   ├── store/               `appStore.ts` (two-revision COW store), `sideChatStore.ts`
│   ├── styles/tokens.css    light/dark tokens + global reset (the only stylesheet allowed to style bare elements)
│   └── components/          shell chrome, transcript items, composer, previews, rail pages, settings
└── src-tauri/               Rust hub
    ├── tauri.release.conf.json  release config override adding `binaries/codex`
    ├── src/
    │   ├── lib.rs           `app_start`, `rpc_*`, `open_path`, `pick_folder`, `pick_files`
    │   ├── rpc.rs           NDJSON transport, request table, reader task
    │   ├── menu.rs          native File / Edit / View / Help menu
    │   ├── notifications.rs OS native notification helper
    │   ├── projects.rs      workspace git-root grouping (`workspace_projects`)
    │   ├── provider.rs      custom-provider `-c` overrides, catalog sync & stored login
    │   ├── proxy.rs         local `RouterNamespaceBridge` (Responses API namespace/schema/SSE normalization)
    │   ├── python_runtime.rs  portable CPython 3.12 + `uv` runtime under `$CODEX_HOME/runtime/`, offline wheelhouse & doc libs (`matplotlib` + DejaVu fonts)
    │   ├── router.rs        router `/models` & `/models/web` discovery over curl
    │   ├── browser.rs       embedded Split View child WebView & URL policy enforcement
    │   ├── tray.rs          system tray icon, menu & keep-in-menu-bar background lifecycle
    │   └── updater.rs       release-manifest check, curl download, pure-Rust SHA-256 verify & install
```

`UI-SPEC.md` is the per-component design contract; every component owns one CSS file scoped under
its root class.

## Regenerate protocol bindings

```powershell
codex app-server generate-ts --out src\lib\protocol
```

Bindings are committed. Regenerate whenever the `codex` binary is upgraded; the protocol is still
marked experimental upstream.
