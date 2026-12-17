# Codex Desktop verification map

This directory is the maintained source for verifying the user-facing behavior of Codex Desktop (`desktop-tauri/`). Read the index before driving the app, then follow the matching feature file as the recipe.

## Baseline preconditions

- Build or verify frontend dependencies are installed (`cd desktop-tauri && pnpm install --frozen-lockfile`).
- Launch Codex Desktop via `.cursor/skills/verify-codex-desktop/scripts/control-desktop launch --run-id $RUN_ID`.
- Use an isolated `/tmp/codex-desktop-verify-$RUN_ID` runtime directory (with seeded git workspace and two seeded threads: `Audit workspace` and `Fix streaming bug`).
- Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop doctor --run-id $RUN_ID` and require exit code `0`, `connected: true`, `composer_enabled: true`, and `git_rev`.
- Never drive an instance that was not started by this verification run.

## Driving conventions

- Start every recipe from a fresh baseline launch unless its preconditions say otherwise.
- Prefer ARIA roles and accessible names over CSS selectors or DOM positions.
- Treat every command as literal. Keep quoted names and flags unchanged.
- Run UI actions through `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser ...`.
- Inspect sidecar state and RPC traces through `.cursor/skills/verify-codex-desktop/scripts/control-desktop inspect-state --run-id $RUN_ID`.
- Always run `cleanup --run-id $RUN_ID` when done; proof artifacts in `/tmp/codex-desktop-proofs/$RUN_ID/` survive cleanup.

## Proof and skip reporting

- Capture the user action and the resulting state, not only the final screen.
- UI proof includes an ARIA snapshot (`browser snapshot --aria`) and a screenshot (`browser screenshot`) with the app shell visible.
- Side-effect proof includes `inspect-state --path ...` showing persisted threads/turns/files or `opened-paths.jsonl`.
- Persistence proof includes switching away and reopening/resuming from a second user-facing view.
- Record the feature ID and entry point used with every artifact.
- Report an unreachable path with the attempted command and the unmet precondition.
- Do not report a skipped entry point as verified through a different path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order:

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with control-desktop` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [Chat turn](./chat-turn.md) covers sending prompts, streaming replies, interrupting in-flight turns, message copy/feedback, and transcript persistence across thread switches.
- [Composer attachments and dictation](./composer-attachments-dictation.md) covers the `+` Attach popover (workspace file search and `Attach from computer…` via `browser queue-files`), removable attachment chips, attachment-only turns rendering `AttachmentCard`s, Web Speech dictation (`browser dictation-mock`), and narrow split-pane responsiveness.
- [Composer interactions](./composer-interactions.md) covers mid-turn steering (`turn/steer`), Plan collaboration mode (`collaborationMode/list`), inline `$skill` and `@mention` autocompletes, inline/detached code reviews (`review/start`), workspace/user hook inspection (`hooks/list`), and thread memory controls (`thread/memoryMode/set`, `memory/reset`).
- [Approvals](./approvals.md) covers command execution, file change, tool user-input (`item/tool/requestUserInput`), granular permission (`item/permissions/requestApproval`), and MCP elicitation (`mcpServer/elicitation/request`) cards, accepting/submitting/denying, Escape handling, and verifying workspace side effects.
- [Threads and projects](./threads-and-projects.md) covers creating, switching, searching, sorting, renaming, archiving/deleting threads, plus workspace chip switching and Create project.
- [Settings and controls](./settings-and-controls.md) covers opening Settings via rail, topbar menu, native menu, and slash commands, inspecting all ten tabs, and changing model/effort/permissions.
- [Router login gate](./login-gate.md) covers the sign-in gate (`launch --gate`), wrong/right key, router model picker, Settings > Account and Log out.
- [Workspace panels](./workspace-panels.md) covers toggling the Outputs/Sources right inspector and Split-view file browser, fuzzy-searching files, opening the in-app Code preview, and handing files to the OS opener.
- [Sidebar preview](./sidebar-preview.md) covers split-view `Workspace files` directory browsing (`fs/readDirectory`), in-app file previews (`DOCX`, `PDF`, `PPTX`, `XLSX`, `Markdown`, `Code`, `Image`), `RightPanel` `Preview <title>`, embedded `Browser preview` (`browser frame-text`), and the live PTY `Terminal` (`browser type`).
- [Message actions, Git diff, and Workspace editor](./workspace-editor-git-actions.md) covers `MessageActions` feedback (`feedback/upload`), Web Speech read-aloud (`browser tts-mock`), `UserPromptActions` (`thread/rollback`, edit/resend, fork), `GitDiffPane` (`Working tree`, `Last turn` via `turn/diff/updated`, and `Remote` via `gitDiffToRemote`) & `FileChangeCard`, and split-view `CodeEditor` + `FileBrowser` CRUD (`fs/writeFile`, `fs/createDirectory`, `fs/copy`, `fs/remove`, `fs/watch`/`fs/unwatch`).
- [Side chat](./side-chat.md) covers opening and running a parallel `Side chat` conversation in the split-view pane (`FileBrowser` `Side chat` tile, `ThreadList` `Open in side chat`, `HistoryPage` `Side chat`, `RailMoreMenu` `Open side chat`, and `AppsPage` `Side Chat`), parallel Main/Side turns and file attachments without transcript cross-talk, keeping Split View open and preserving the `Side chat` conversation across main thread switches, promoting via `Open in main chat`, and `1024×760` layout.
- [Shell layout and menus](./shell-layout-and-menus.md) covers UI-SPEC layout geometry, native menu events, TopBar engine restart, and responsive split-view behavior.
- [IconRail pages](./icon-rail-pages.md) covers the five IconRail features: `Tasks` (local automations, thread goals, background terminal processes), `History` (full-text search, fork, archive/restore, delete), `Worktrees` (Git worktree inspection, creation, pruning, removal), `Apps` (Desktop & Browser bridges, Web & Router tools, MCP servers, `Workspace Tools` including `Integrated Terminal`, `Browser Preview`, and `Document & Code Viewer`), and the `More` popover menu (`RailMoreMenu`).
- [Plugins](./plugins.md) covers both the standalone Plugins directory and the **Settings > Integrations > Plugins** management view: browsing/searching marketplace plugins, detail pages, install/uninstall, enabling/disabling plugins, MCP servers (toggles, OAuth sign-in, Add MCP server), the Skills tab with toggles, marketplace Add/Update/Remove, and proof that ChatGPT-bound connector plugins stay hidden.
- [Web tools](./web-tools.md) covers 9Router-backed **Settings > Integrations > Web tools**: auto-install of `web-tools/bin/web_tools.py` and `skills/codex-web-{search,fetch}/SKILL.md` on router-authenticated boot (`--gate` only, leaving non-gate `Skills 3` untouched), discovered provider chips from `/v1/models/web`, `Refresh`, `Enable Web search` / `Enable Web fetch` sync with `Settings > Plugins > Skills`, hiding the router base URL, and direct `web_tools.py` CLI (`models`, `search`, `fetch`) execution against the fake loopback router.
- [Computer use](./computer-use.md) covers **Settings > Integrations > Computer use**: `Always-allowed apps` (`Add app` → `"Add allowed app"`, `Remove <name>`), `Control` integrations (`Google Chrome`, `Microsoft Edge`, `Microsoft Excel`, `Microsoft Word`, `Any App`), the extension management dialog (`"Google Chrome extension"` / `"Microsoft Edge extension"`: `Copy path`, `Open guide`, `Copy URL`, `Uninstall extension`, `Done`, and `Escape`), real on-disk `$CODEX_HOME/computer-use/` and `$CODEX_HOME/skills/` verification, and cross-tab visibility in `Settings > Plugins > Skills`.
- [Bugfix regressions](./bugfix-regressions.md) covers bundle icons, ProjectBar tooltip, >12 workspace retention and internal popover scroll, TopBar About Codex, ANSI output stripping, delayed fileChange/patchUpdated & RightPanel output open, serverRequest/resolved auto-dismiss, and dynamic UsageLimitCard.
- [Settings, appearance, and performance](./settings-appearance-performance.md) covers light/dark/system theme and display scale/width/motion controls, the `Ctrl/Cmd+K` Command Palette, `Settings > Config` typed/custom `config.toml` overrides and layers, `Settings > Experimental` feature flags, external agent config scan/import (`externalAgentConfig/detect` and `import`), `About` performance diagnostics, and transcript/code windowing (`Show earlier messages`, `Show all`, `Show all code lines`).
- [Distribution, security, and advanced controls](./distribution-security-advanced.md) covers `Share & export conversation` (`getConversationSummary`, Markdown/JSON/HTML, default secret redaction, overwrite confirmation), `About` distribution and diagnostic bundle export, `Guardian` auto-review denials and two-step overrides (`thread/approveGuardianDeniedAction`), `Settings > Permissions` Windows sandbox readiness/setup and `windows/worldWritableWarning` banners, `BrowserPreviewPane` credential-URL blocking, `Remote control` (`enable`, `pairing`, `client/list`, two-step `client/revoke`), `MCP Inspector` (`mcpServer/tool/call`, `mcpServer/resource/read` with redaction), and Composer `!<cmd>` confirmed `thread/shellCommand` execution.
- [Chat Markdown code blocks and GFM tables](./chat-markdown-code-tables.md) covers syntax-highlighted fenced code blocks (`ChatCodeBlock` with lazy `vendor-hljs`, language aliases, 400-line collapse, and per-block `Copy <lang> code` buttons), backtick-aware GFM pipe tables wrapped in `.md-table-wrap` scroll containers, blockquotes/`h4`–`h6`/task lists across Main Chat and `Side chat`, and Light/Dark theme token parity without page horizontal overflow.
- [Live agent progress, goal tracker, and real-time signals](./live-progress-goals-signals.md) covers the interactive `GoalTrackerStrip` (`thread/goal/get`, `set`, `clear`, `updated`, `cleared`), live `LiveProgressDock` execution plans (`turn/plan/updated`), hook activity (`hook/started`, `hook/completed`), inline `McpToolCard` progress (`item/mcpToolCall/progress`) and `CommandCard` stdin telemetry (`item/commandExecution/terminalInteraction`), dismissible real-time engine signals (`model/rerouted`, `model/safetyBuffering/updated`, `mcpServer/startupStatus/updated`, `warning`, `thread/compacted`), and narrow `Side chat` parity across Light and Dark themes.
- [Color-coded document file cards](./document-file-cards.md) covers `Document files` cards inside Main Chat and `Side chat` (`doc-card-colors` for PDF red, Excel green, Docs blue, and PPT orange), full-card `"Preview <fileName>"` click-to-preview opening Split View (`PDF preview`, `XLSX preview`, `DOCX preview`, and `PPTX preview`), sent `UserMessage` `"Preview <name>"` `AttachmentCard`s, color-coded `RightPanel` plates, and `Light` / `Dark` theme parity with WCAG AA contrast.
- [Interface mode](./interface-mode.md) covers switching between `Code` (`Codex`) and `Work` via the sidebar `Interface mode` menu (`#interface-mode-menu`), `Settings > General`, and `CommandPalette`, automatic `Work`-mode cleanup (`Worktrees` → `chat`, `ReviewDialog`/`HooksDialog` dismissal, `gitDiff`/`terminal` split-tab pruning while preserving `file`/`sideChat`/`browser`), hiding developer-only surfaces (`Worktrees`, `Terminal`, `Git diff`, `/diff`/`/review`/`/hooks`, `!cmd` shell execution), collapsed-by-default running `ActivityGroup`s, `FileChangeCard` `Preview` (`edit: false`) without diffs, reload persistence (`localStorage` + `desktop.appearance.interfaceMode`), and Light/Dark contrast parity.
- [Sub-agents](./sub-agents.md) covers spawning parallel child sub-agents (`collabAgentToolCall` for `spawnAgent`, `sendInput`, `wait`, `closeAgent` plus `subAgentActivity`), sub-agent nickname/role display and expandable task prompt + result details in `CollabAgentCard`, keeping child sub-agent threads isolated from the sidebar `ThreadList`, `Side chat` parity, and Light/Dark theme token parity.
