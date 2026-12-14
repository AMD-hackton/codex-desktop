# Codex Desktop — Tauri 2 shell

Status: **M1–M3 core chat** (MVP). Native window for the existing Codex engine. It is a JSON-RPC
client of `codex app-server` over stdio; the engine is not reimplemented here. See `SPEC.md` for
the full design and `REVIEW.md` for the build/review log.

## What works today

- Rust hub spawns `codex app-server` as a child process (NDJSON over stdio), with a serialized
  start guard, per-request timeouts, and teardown on handshake failure or child exit.
- Handshake: `initialize` → `initialized`.
- UI starts a persistent thread (`thread/start`, `ephemeral: false`) and sends a turn
  (`turn/start`), with Enter-to-send / Shift+Enter newline and an IME guard.
- Streaming `item/agentMessage/delta`, reasoning deltas, plan deltas, and command output deltas are
  rendered live; delta-first items get a structurally valid synthetic payload so the transcript
  can never crash on an unknown shape.
- Thread switching resumes the selected thread and hydrates its transcript from `thread/read`
  (the paginated `initialTurnsPage` is empty on the current engine build).
- Stop button calls `turn/interrupt`.
- Approval card for command / file-change requests (deny / allow for session / allow once), with
  a single-answer guard, focus on Deny, and Escape = deny. Unsupported server requests are
  declined with a JSON-RPC error so the agent never hangs. A card with no visible patch cannot be
  approved, and the modal steps out of the way while the Settings dialog is open.
- Desktop shell: 52px icon rail, 266px sidebar (new / select / rename / archive / delete),
  top bar with model + permission pickers, tab bar over the chat/file-browser split view, and a
  right inspector for Outputs / Sources / usage. A native File / Edit / View / Help menu drives
  the same actions through `desktop://` events.
- Workspace switcher: chats are listed **project → workspace → chat**. A project is a
  user-created project when one claims the folder, otherwise the nearest repository root above
  it (`workspace_projects`, Rust), so `repo/app` and `repo/server` share one project row while
  each keeps its own workspace row; a folder outside any repository is its own project. A
  project with only one folder skips the workspace row, so its chats sit directly under the
  project (hover the project row for a `+` that starts a chat there). The header is the group
  title `Projects` with the folder switcher behind it, a sort menu (`Newest first` /
  `Oldest first` / `Search chats…`, persisted) and a `+` that opens the same Create project
  dialog as the composer.
  Projects fold/unfold (remembered in localStorage), the active one stays first, and inside it
  the active workspace stays first. The header plus the `Projects` row open a menu of the
  folders you picked and every folder that already has chats, with `Open folder…` backed by the
  OS dialog (`pick_folder`, `tauri-plugin-dialog`). The active workspace is where `New chat` /
  `thread/start` run; picking one only changes that destination, so the open transcript is left
  alone. Each workspace row has its own `+` that starts a chat there. The engine has no project
  entity — a workspace is the thread `cwd`. The choice survives restarts (localStorage) and a
  folder that no longer exists falls back to the engine's own directory at boot.
- Composer context strip: `This computer` plus a chip naming the active workspace. The chip
  opens an upward picker (search + one row per folder + `New project` / `Open folder…` /
  `Don’t work in a project`), and its `×` clears the project. `New project` opens a native
  dialog that **groups existing folders** under one project name (`codex.desktop.projects`);
  it does not create a directory. User projects win over the git-root grouping, in the sidebar
  and in the chip alike.
- Composer with slash commands (`/new`, `/model`, `/approvals`, `/status`), a streaming stop
  button, and a usage-limit card when the account runs out of allowance.
- Settings dialog with General / Model / Permissions / Config / Experimental / About tabs.
- Transcript renders the full item catalogue: messages, reasoning, plans, commands, file changes,
  MCP / dynamic tool calls, collab agents, web searches, images, hooks, review banners, and
  compaction dividers. A run of tool/reasoning rows folds into one "Worked for …" group carrying
  the turn's real duration.

## Prerequisites

- Node.js 20+ and pnpm — the repo pins `pnpm@10.34.5` in `package.json` (corepack will
  honor it: `corepack enable`)
- Rust stable (`rustc`, `cargo`)
- A `codex` binary. Tested with `codex-cli 0.142.5`.

## Run

```powershell
cd desktop-tauri
pnpm install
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

> In dev mode the sidecar is **not bundled** (`bundle.externalBin` is `[]` in
> `src-tauri/tauri.conf.json`). Release packaging merges `src-tauri/tauri.release.conf.json` so
> Tauri bundles `codex-<target-triple>[.exe]` from `src-tauri/binaries/`. Manual cross-platform
> GitHub Release builds can be run via `.github/workflows/desktop-release.yml` (`workflow_dispatch`).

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

Rust is **not compiled in the verification VM** (no WebKitGTK). `src-tauri/src/router.rs` has a
dependency-free half that is unit-tested with
`rustc --edition 2021 --test --cfg router_standalone src-tauri/src/router.rs`.

## Layout

```
desktop-tauri/
├── src/                     React 19 + Vite
│   ├── lib/protocol/        generated bindings (codex app-server generate-ts)
│   ├── lib/rpc.ts           invoke + Channel wrapper
│   ├── store/appStore.ts    external store + useSyncExternalStore
│   ├── lib/workspaces.ts    workspace paths: keys, names, localStorage
│   ├── lib/projects.ts      user-created projects (grouping folders), localStorage
│   ├── styles/tokens.css    dark palette + global reset (the only stylesheet
│   │                        allowed to style bare elements)
│   └── components/          shell chrome, transcript items, composer, panels
└── src-tauri/               Rust hub
    ├── tauri.release.conf.json  release config override adding `binaries/codex`
    ├── src/rpc.rs           NDJSON transport, request table, reader task
    ├── src/menu.rs          native File / Edit / View / Help menu
    ├── src/lib.rs           `app_start`, `rpc_*`, `open_path`, `pick_folder`, `pick_files`
    ├── src/projects.rs      workspace git-root grouping (`workspace_projects`)
    ├── src/provider.rs      custom-provider `-c` overrides + stored login
    └── src/router.rs        router `/models` discovery over curl
```

`UI-SPEC.md` is the per-component design contract; every component owns one CSS file scoped under
its root class.

## Regenerate protocol bindings

```powershell
codex app-server generate-ts --out src\lib\protocol
```

Bindings are committed. Regenerate whenever the `codex` binary is upgraded; the protocol is still
marked experimental upstream.
