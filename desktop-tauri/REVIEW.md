# Codex Desktop — Build & Review Log

Running record of the subagent build wave, the read-only review wave, and the fixes applied
afterwards. Reviewers ran with fresh context and were instructed not to modify any file.

## Verification (main agent, after fixes)

| Check | Result |
|---|---|
| `tsc --noEmit` | exit 0 |
| `vite build` | 342 kB JS (103 kB gzip), 63.6 kB CSS |
| `cargo check` | exit 0 |
| `fmt --check` | exit 0 |
| `cargo test` | 5 passed, 1 ignored (`e2e_streaming_turn`, needs a live model turn) |
| Package manager | pnpm 10.34.5 (repo-pinned), standalone lockfile in `desktop-tauri/` |
| File conflicts between build agents | none — one new file per agent, shared files untouched |

Generated protocol bindings: 654 files from `codex app-server generate-ts --experimental`.
The shipped CLI is `codex-cli 0.142.5`; bindings must follow the shipped binary, not repo HEAD.

### Post-review integration

- Panels are mounted: sidebar (`ThreadList`) with new/select/rename/archive/delete, header
  `ModelPicker` + `PermissionPicker`, `SettingsDialog` (General/Model/Permissions/Config/
  Experimental/About), and `TokenMeter` in the status footer.
- Store: thread catalogue, model catalogue, permission profiles, engine identity, `hydrateItems`
  (ordered by turn `startedAt`; resume fallback to `thread/read`), `turn/completed` item merge,
  notification-driven refresh (`thread/unarchived` → `threadsStale`), thread-scoped event
  filtering.
- `thread/tokenUsage/updated` was read as `params.usage`; the engine sends `params.tokenUsage`.
- `initialize` now advertises `experimentalApi: true` — `thread/settings/update` and paged
  `thread/resume` are gated behind it.
- `thread/list` defaults to filtering by the *current* model provider, so a pinned router hid
  every thread from another backend; the sidebar sends `modelProviders: []` (documented
  "all providers"). It also requests `["cli", "vscode", "appServer"]` because the default
  source filter is interactive-only.
- Thread hydration: on `codex-cli 0.142.5` the paginated `initialTurnsPage` comes back empty even
  for threads that have history, while `thread/read` with `includeTurns` replays it. `selectThread`
  therefore resumes with `excludeTurns: true` and falls back to `thread/read`; `hydrateItems`
  orders turns by `startedAt` (ascending) instead of assuming a descending page.
- New `src-tauri/src/provider.rs`: optional custom provider via `-c` overrides
  (`$CODEX_HOME/desktop-provider.json` or `CODEX_DESKTOP_*` env). Verified against
  `router.mesosfer.cloud` with `-m auto`: `codex exec` replied, and a full `app-server`
  `thread/start` + `turn/start` streamed `pong` and completed.
- Model switching is blocked while a provider is pinned (the engine still advertises the OpenAI
  catalogue, which the router rejects); resumed threads are rewritten to the provider model.

## Review wave

50 build agents + 53 read-only reviewers. Severities: BLOCKER / HIGH / MEDIUM / LOW / NIT.
"Fixed" means the finding was accepted and the file changed; "deferred" is recorded below.

### Items — renderers

| File | Verdict | Findings | Outcome |
|---|---|---|---|
| `items/UserMessage.tsx` | PASS | unguarded `content[].url/path/name` on `raw: any` | fixed (guards) |
| `items/AgentMessage.tsx` | PASS | empty streamed text; unguarded citation arrays | fixed (guards + delta merge in store) |
| `items/ReasoningBlock.tsx` | PASS | blank expandable widget; merged summary/content | fixed (null on empty, labelled sections) |
| `items/PlanBlock.tsx` | PASS | no blocking findings reported | — |
| `items/CommandCard.tsx` | FAIL | surrogate split on truncation; forced-open `<details>` | fixed (pair-safe slice, controlled open, lazy body) |
| `items/FileChangeCard.tsx` | PASS | non-exhaustive kind, dedupe, sort order | deferred (cosmetic) |
| `items/ToolOutputBlock.tsx` | PASS | never registered; unguarded parts; `namespace?name`; eager DOM | fixed (registered, guards, `.` separator, lazy `<pre>`, memo) |
| `items/McpToolCard.tsx` | PASS | stringify during render; `> 1000` | deferred |
| `items/DynamicToolCard.tsx` | PASS | unguarded `tool`/`status` strings | fixed (renders safely) |
| `items/CollabAgentCard.tsx` | PASS | unguarded `agentsStates` entries | fixed (array/object guards + rendered CSS) |
| `items/SubAgentRow.tsx` | PASS | path loses absolute anchor; unguarded fields | fixed (original path kept, guards, `dir=ltr`) |
| `items/WebSearchCard.tsx` | PASS | no blocking findings reported | — |
| `items/ImageView.tsx` | PASS | `path.split` can throw; no wrapping; bidi spoofing | fixed (guards, `dir=ltr`, CSS) |
| `items/ImageGenerationCard.tsx` | PASS | no blocking findings reported | — |
| `items/SleepRow.tsx` | PASS | no blocking findings reported | — |
| `items/HookPrompt.tsx` | PASS | unguarded `fragments.map`; empty `<pre>` | fixed (array + text guards) |
| `items/ReviewBanner.tsx` | PASS | no blocking findings reported | — |
| `items/CompactionDivider.tsx` | PASS | no blocking findings reported | — |
| `items/UnknownItem.tsx` | PASS | stringify cost on every render | fixed (lazy, memoized, 100 k cap) |
| `items/registry.tsx` + `Transcript.tsx` | FAIL | **BLOCKER**: delta-first item had `raw: undefined` → `switch` threw and blanked the transcript; streamed text never rendered | fixed (synthetic payload + merge-aware store + render guard) |

### Helpers, API, state

| Area | Verdict | Findings | Outcome |
|---|---|---|---|
| `format/ansi.ts` | FAIL | **HIGH**: OSC/DCS regex quadratic (400 KB = 66 s); unterminated sequence ate the rest of the output | fixed (single-pass scanner, C1 sequences, linear) |
| `format/diff.ts` | FAIL | binary/rename-only diffs uncounted; over-long hunks swallowed the next `+++` header | fixed (git/binary block tracking, per-side range trust) |
| `format/duration.ts` + `relativeTime.ts` | PASS | `formatDurationAlways` can return `""` near 1000 ms; `"Invalid Date"` | fixed (fallback labels) |
| `format/paths.ts` | PASS | no blocking findings reported | — |
| `format/safeText.ts` + `truncate.ts` | PASS | `clampText` returns `""` for non-finite limit; budget 200 000 vs 204 800 | fixed (finite guard, single budget) |
| `format/tokens.ts` | FAIL | **HIGH**: percentage from cumulative tokens vs per-turn window → >100 % | fixed (`last.totalTokens`, clamp, `<1%`) |
| `api/threads.ts` | PASS | doc says turnId optional (it is required); hardcoded `limit: 50` | fixed (doc + engine-default `{}` params) |
| `api/turns.ts` | PASS | verified against generated types | — |
| `api/models.ts` | PASS | unconstrained `method`; drops effort labels | deferred |
| `api/config.ts` | PASS | `okOverridden` may look applied | documented |
| `api/account.ts` | FAIL | **HIGH**: `account/logout` sent `params: {}` where serde expects unit | fixed (params omitted end-to-end) |
| `api/files.ts` | PASS | doc overpromises normalization; mixed separators | fixed (doc + separator/case handling) |
| `api/approvals.ts` | PASS | never auto-accepts; shapes match the engine | — (kept as the safety boundary) |
| `state/items.ts` + `turns.ts` | FAIL | **HIGH**: late `item/started` reopened finished items; snapshot merges regressed status | fixed (stale-start drop, completed-aware merge) |
| `state/approvals.ts` | FAIL | **HIGH**: no window ownership on resolve; stale payload kept on duplicate id; claim could not be released | fixed (tagged keys, refresh, `resolve(windowId)`, `release`, own-claim visible) |
| `state/selectors.ts` | FAIL | **HIGH**: failed/interrupted turns hidden when empty; `interrupted` reported idle | fixed (skip only completed; explicit status) |
| `state/deltas.ts` | PASS | no char bound; rAF paused in hidden tabs | fixed (4 MB cap + truncation flag) |
| `state/connection.ts` | FAIL | `degraded → degraded` rejected, newest error dropped | fixed (self-transition allowed) |

### Panels, transport, Rust, spec

| Area | Verdict | Findings | Outcome |
|---|---|---|---|
| `panels/ThreadList.tsx` | PASS | blank rename silently discarded; invalid list children; a11y label override; no `onBlur`; small targets | fixed (guarded commit, valid list, label removed, blur cancel, 24 px) |
| `panels/StatusBar.tsx` | FAIL | **HIGH**: `degraded` unreachable/type-mismatched and styled two ways; whole bar was a live region | fixed (type widened, CSS dot, scoped `role=status`) |
| `panels/ModelPicker.tsx` | FAIL | no arrow navigation; focus lost on choose; disabled left menu open; unknown model showed "Select model" | fixed (roving focus, trigger restore, close on disable, id fallback) |
| `panels/PermissionPicker.tsx` | PASS | `commit` ignored `disabled`; hover hijacked keyboard index | fixed (disabled guard + close) |
| `panels/TokenMeter.tsx` | PASS | percentage from cumulative `total` | fixed (last-turn total, cache-write line, `<1%`, clamp) |
| `panels/ErrorBanner.tsx` | FAIL | **HIGH**: severity by colour only; live region swallowed buttons | fixed (visible severity word, inner live region, 24 px targets, wrapping) |
| `panels/DiagnosticsScreen.tsx` | PASS | **HIGH**: modal had no focus move/trap; pre did not wrap | fixed (autofocus Retry, Tab trap, exit-code wording, wrap) |
| `panels/SettingsTabs.tsx` | FAIL | dangling `aria-controls`; no Home/End; panel state destroyed on switch | fixed (all panels mounted + `hidden`, Home/End) |
| `composer/ComposerInput.tsx` | FAIL | **HIGH**: Enter during a running turn fired a second `turn/start`; WKWebView IME guard; dead Stop button | fixed (`running` guard, composition ref, Stop only when wired, resize re-measure) |
| `composer/SlashCommandPalette.tsx` | PASS | stale active row; Enter on empty list; window-level key hijack | fixed (reset on query, close on empty, scoped to `.composer`) |
| `App.tsx` + `main.tsx` + `app.css` | FAIL | **HIGH**: `ephemeral: true`; model/effort/profile hard-coded null; no restart path | fixed (persistent thread, meta from `thread/start`, restart + `resetConnection`, CSP, missing classes) |
| `Composer.tsx` + `ApprovalStack.tsx` | FAIL | **HIGH**: Stop never interrupted; double answer could accept after deny; focus could leave the modal | fixed (`turn/interrupt`, single-answer guard, Deny focus, Tab trap, Escape = deny, engine-ack before dismiss) |
| `lib/rpc.ts` + `store/appStore.ts` | FAIL | **BLOCKER**: singleton poisoned after a failed start; **HIGH**: streamed text never rendered; approvals not cleared on turn end; failed-turn reason never surfaced | fixed (teardown + reset, delta→`raw` merge, requests cleared on start/end/death, `turn.error` + non-retryable `error` notification) |
| `src-tauri/src/{lib,rpc,main}.rs` | FAIL | **BLOCKER**: `stdin` never cleared on child exit → every restart failed; start race; no request timeout; non-UTF-8 killed the reader; Restart was rejected while the child was alive; old reader could kill a restarted engine | fixed (serialized start, restart semantics, generation-guarded reader, 300 s timeout, `read_until` + lossy decode, poison-safe locks, sink cleared on EOF, id validation, restart test) |
| configs + SPEC conformance | FAIL | **HIGH**: `csp: null`; sidecar from `PATH` | CSP fixed; sidecar bundling deferred (see below) |

## Accepted fixes

1. **Transcript crash + invisible streaming** — the store now creates a structurally valid synthetic
   payload for delta-first items, reconciles it with the authoritative snapshot (longer text wins),
   and the transcript refuses to hand a malformed payload to the renderer.
2. **Approval safety** — one answer per request, engine acknowledgement before dismissal, focus on
   Deny, Escape = deny, no auto-accept path anywhere, and unsupported request kinds are declined
   with an explicit "Decline and stop turn" label.
3. **Transport recovery** — a failed handshake, child exit, or in-flight timeout now tears the child
   down and rejects pending futures. Restart replaces a live child instead of returning
   "engine is already started", and a generation counter stops a dying old reader from failing the
   new child's requests. `restart_replaces_a_live_child` covers it.
4. **Streaming correctness** — ANSI stripping is linear, token percentage uses the per-turn context
   size, item reducers cannot reopen or regress a completed item, and the transcript follows text
   appended to an existing item (not only new rows). A failed turn now shows the engine's reason.
5. **A11y** — visible severity text, scoped live regions, focus trap in the diagnostics dialog,
   keyboard navigation in model picker/settings tabs, 24 px targets, and non-colour status cues.

## Deferred (with reason)

- **Bundled sidecar** (`bundle.externalBin` stays empty): the repo has no checked-in
  `codex-<target-triple>.exe`, so pointing `externalBin` at a missing file would break
  `tauri build`. Resolution is still `CODEX_BIN` → `PATH`, documented in the README.
- **Transcript virtualization**: SPEC M3 targets 1 000+ items at 60 fps; the MVP list is plain
  because the task constraint was "no new dependencies". Revisit when a windowing helper is allowed.
- **`useSyncExternalStore` snapshot shape**: the store exposes a revision counter while components
  read live arrays. Safe for this single-store synchronous app, but an immutable snapshot object is
  the correct follow-up if React concurrent rendering starts tearing.
- **Unbounded transcript growth**: items are never trimmed. Fine for an MVP; needs a cap or
  virtualization together.
- **Panels not mounted**: none left. `StatusBar`, `TokenMeter` and `DiagnosticsScreen` were
  deleted when the shell was rebuilt against the reference UI (their content lives in the sidebar
  footer, the right-panel usage card and the Settings dialog). `lib/state/*` remains reviewed but
  unwired — the store applies the notifications it renders directly.
- **Pure reducer layer not wired**: `lib/state/{items,turns,selectors,approvals,connection}.ts`
  are reviewed, immutable helpers for M2 thread hydration. The MVP store applies the handful of
  notifications it renders directly; wiring the reducers is part of the thread-list milestone.
- **`e2e_streaming_turn`**: cannot run until the account's Codex usage resets; the test is
  `#[ignore]`d and the handshake test skips cleanly when no binary is installed.

## UI rebuild wave

The MVP chat surface was replaced with a pixel-matched desktop shell built from the four
reference screenshots. `UI-SPEC.md` is the binding contract: 25 numbered component specs, the
token table, file ownership, and four hard rules (tokens only, one CSS file per component scoped
under its own root class, no inline styles outside runtime-computed values, no hard-coded
colours outside `tokens.css`).

Build: 25 agents, one component file (plus its co-located CSS) each, no shared file touched.
Review: 4 read-only reviewers (shell chrome, transcript surface, composer controls,
panels/dialogs). Fixes applied by the main agent:

| Area | Fix |
|---|---|
| Store | `upsert` prefers the notification's `turnId`; `attachThread` clears turn state on switch; `hydrateItems` keeps page order and seeds the in-flight start time; `turn/started` clears the quota flag; `QUOTA_RE` no longer fires on bare "quota"/"rate limit" |
| Store perf | streamed deltas replace `item.raw` instead of mutating it, so the memoised item renderer can trust reference equality |
| Transcript | activity groups only report the duration on a turn's last group; empty reasoning/plan no longer opens a group; thread switch re-sticks the scroll |
| Renderers | sub-second durations print a number; command rows collapse past 4 kB; file-change labels list every path; web-search/MCP/collab/tool-output cards use CSS classes instead of inline styles |
| Composer | `busy` state, palette only offers commands that do something, stop only when a turn is live, IME guard on the palette, attach/dictate honestly disabled |
| Shell | tablist roles fixed, `+` sized to spec, icon rail logo labelled "Codex", inert rail/sidebar rows are truly `disabled`, menu focus returns on Tab/outside click, rename input radius |
| Workspaces | the placeholder `Froc` / `bug-hunter` rows are gone and chats are listed **project → workspace → chat**. A **workspace** is the folder a thread runs in (`Thread.cwd`); the engine has no project entity, so a **project** is the nearest ancestor that holds a `.git` entry (new Rust `workspace_projects`, `src-tauri/src/projects.rs`, with unit tests) — `repo/app` and `repo/server` share one project row, a folder outside any repository is its own project. Project rows fold/unfold (persisted in `codex.desktop.collapsed-projects`), the active project stays first and inside it the active workspace; search matches a project, a workspace or a chat. `Projects` and the sidebar header open a real workspace switcher: `pick_folder` (new, `tauri-plugin-dialog`, Rust-only — no npm package or capability) backs `Open folder…`; the active workspace decides where `New chat` / `thread/start` go, is remembered in localStorage, and a remembered folder that no longer exists falls back to the engine's directory at boot instead of failing it (`thread/list` confirmed to always carry `cwd`) |
| Panels | right-panel sections expose `aria-expanded`/`aria-controls` and collapse again; split-view file rows open through a new `open_path` command; stale fuzzy-search results cancelled; pickers close on Escape without closing the dialog behind them |
| Approvals | the Settings dialog steps aside while a request is pending (a native `<dialog>` would hide the card), Escape/Tab traps moved to the document, RPC failures report inline, a file patch with no visible diff cannot be approved, focus is restored on dismiss |
| Markdown | nested lists keep their depth, ordered lists honour `start`, link targets survive a `)` inside the URL |
| Tokens | dead `.icon-button` block removed; unread badge darkened so 10px digits clear 4.5:1 |

Manual step: visual QA still needs `pnpm tauri dev` against the reference screenshots — the repo
has no browser-automation harness, so screenshots are not diffed automatically.

## Composer context strip

The composer gained the reference's context row and project flows. All files are new except the
three that were edited:

| File | Role |
|---|---|
| `components/composer/ProjectBar.tsx` | `This computer` + workspace chip (name, `x` to clear) + picker toggle |
| `components/composer/ProjectPicker.tsx` | Upward popover: search, `role="radiogroup"` rows, three actions |
| `components/composer/project-bar.css` | Both of the above |
| `components/CreateProjectDialog.tsx` + `create-project.css` | Native `<dialog>`: name, folder rows, dashed add row, footer |
| `lib/projects.ts` | `UserProject`, load/save (`codex.desktop.projects`), `projectRefsFor` |

Edited: `Composer.tsx` (`contextSlot` above the box), `ComposerInput.tsx` (`plus` attach glyph,
no ring, placeholder `Do anything`), `App.tsx` (project state, `projectInfo` memo, dialog,
picker wiring), `panels/ThreadList.tsx` (`projectRoots` → `projectInfo`, a `ProjectRef` per
workspace). Tokens: `--send` brightened to `#d4713a`; the model label moved to `--text`; both
toolbar chevrons are hover-only now.

Two deliberate deviations from the reference wording:

- **`Create project` groups folders, it does not create a directory.** The dialog asks for a
  name and existing folders, matching the reference layout; nothing is written to disk.
- **A project can own existing folders anywhere.** `projectRefsFor` hands a folder to the first
  user project that lists it, which overrides the git-root grouping in both the sidebar and the
  chip. A folder claimed by a project disappears from the repo group it used to sit in.

Verified: `tsc` clean, `vite build` 361.89 kB JS / 75.83 kB CSS, `cargo fmt --check`,
`cargo check --all-targets --offline`, `cargo test --offline` (9 passed, 1 ignored). Visual QA
with `PrintWindow` (DPI-aware, `--force-device-scale-factor=1`): chip row and composer match the
reference; the picker opens with the search field focused, lists 10 folders with the active one
checked, and the three actions; `New project` opens the dialog with a disabled `Create project`,
and `Cancel` closes it. Real folder creation, typing into the dialog and the create handler were
not exercised end-to-end.

Follow-up after review feedback ("project + workspace reads as two layers"): a project with a
single folder no longer renders a workspace row — its chats sit directly under the project row and
the project row's hover `+` starts a chat in that folder (`title` names the folder). Projects that
span several folders keep the workspace level. Verified in the running app: `codex` →
`Reply with exactly: pong`, `opencode` → `Untitled thread` / `Fix websocket` with no folder rows.
The multi-folder branch is the previous markup, unchanged.

Second follow-up ("project should read as a category"): the sidebar header is now the group title
**`Projects`** plus the folder menu behind it, and its two icons became **sort** (`sliders`) and
**New project** (`plus` → `CreateProjectDialog`, the same dialog the composer opens). The sort menu
holds `Search chats…` (the header's magnifier is gone, the search row is unchanged) and
`Newest first` / `Oldest first`, persisted in `codex.desktop.sort-oldest-first` and applied to
chats inside a workspace and to the project order, with the active project/workspace still first.
`ThreadList` lost its `onOpenSettings` prop (settings stay on the rail) and gained `onNewProject`.
Verified: `Projects ⌄` + sliders + `+` render; the sort menu opens with the three items; choosing
`Oldest first` reversed `opencode`'s five chats and `Newest first` restored them; `+` opened the
Create project dialog; Escape/Cancel closed it.

Third follow-up (permission control): the composer's permission trigger no longer leaks engine ids.
`PermissionPicker` maps `:read-only` / `:workspace` / `:danger-full-access` to **Read only** /
**Approve for me** / **Full access** with a one-line muted description each (the engine sends no
names), and the invented risk dots are gone. New chats now default to **Approve for me**: `App`
calls `thread/settings/update` with `DEFAULT_PERMISSION_ID` (`:workspace`) right after `thread/start`
in `boot` and `startChatIn`; a rejected profile warns and keeps the engine's default. Passing
`permissions` to `thread/start` did *not* stick (the engine still reported `:read-only`), so the
default rides on the settings update. Verified: fresh launch shows `Approve for me`; the popover
lists the three named rows with the check on the selected one; picking `Full access` moved the
trigger and the check, picking `Approve for me` restored it.
