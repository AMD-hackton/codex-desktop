# Distribution, Security & Advanced Workflows

Covers conversation sharing/export with secret redaction, distribution diagnostics in `Settings > About`, Guardian auto-review & two-step override, Windows Sandbox setup & CSP posture in `Settings > Permissions`, browser preview hardening, direct host shell mode (`!<cmd>`), standalone Remote Control pairing/clients, and the MCP Inspector.

## Sub-features

- **Share & Export Conversation** (`components/panels/ShareConversationDialog.tsx`, `lib/api/distribution.ts`, `lib/security/redaction.ts`): modal `<dialog>` (`"Share & Export Conversation"`) supporting `Markdown`, `JSON`, and escaped static `HTML` export tabs, default-on secret redaction (`"Redact secrets before export"`), live preview, clipboard copy, Blob download, and single-entry workspace root file save with two-step overwrite `alertdialog`.
- **About Distribution & Diagnostic Bundle** (`components/SettingsDialog.tsx` `About` tab): `"Distribution & diagnostic bundle"` section below `"Performance & session diagnostics"` displaying release target platform pills (`macOS arm64`, `macOS x64`, `Windows x64`, `Linux x64`), copyable SHA-256 verification commands, and `"Export redacted diagnostic bundle"` client-side Blob download while preserving `"Build information"` (`fake-codex-app-server/0.142.5-verify`, `Desktop app v0.2.0`).
- **Guardian Auto-Review & Two-Step Override** (`components/panels/GuardianReviewBanner.tsx`): subscribes to `item/autoApprovalReview/started`, `guardianWarning`, and `item/autoApprovalReview/completed`; renders `"Blocked by Guardian"` (`"Risk: high"`, `"Auth: low"`, `"Shell command"`, rationale) plus `"Guardian warning"` card, enforces `"Approve denied action"` -> `"Confirm override"` / `"Cancel"` before calling `thread/approveGuardianDeniedAction`, and transitions to a dismissible `"Approved"` / `"Override confirmed"` notice rather than disappearing.
- **Security Settings & Windows Sandbox** (`components/settings/SecuritySettingsPanel.tsx` inside `Settings > Permissions`): preserves `"Access profiles"` above `"Windows Sandbox Readiness & Setup"` (`notConfigured` -> `ready`, `Refresh`, `Setup mode` `unelevated`/`elevated`, `Run sandbox setup`, and `windows/worldWritableWarning` surfacing `samplePaths` + `+<extraCount> extra`), `"Webview CSP & Preview Isolation"` (`Enforced`, `"Inspect production CSP header"` matching `desktop-tauri/src-tauri/tauri.conf.json`), and `"Managed Requirements & Guardian Audit Log"`.
- **Preview Security Hardening** (`components/preview/BrowserPreviewPane.tsx`): rejects embedded URL credentials (`https://user:pass@example.com`) with `"Preview URLs with embedded credentials (user:pass@host) are blocked for security."`, blocks unsafe schemes with `"Only external http:// and https:// URLs can be previewed."`, and renders both `srcDoc` and `src` preview iframes (`title="Browser preview frame"`) with `referrerPolicy="no-referrer"`.
- **Direct Shell Mode (`!<cmd>`)** (`components/Composer.tsx`, `components/preview/SideChatPane.tsx`): bare `!` warns inline (`"Enter a shell command after ! (e.g. !git status)."`); `!<cmd>` opens `role="region"` `"Direct shell command confirmation"` with `"Confirm run shell"` and `"Cancel"` (`Escape` dismisses) before calling `thread/shellCommand`.
- **Remote Control** (`components/panels/RemoteControlDialog.tsx`): standalone `"Remote Control"` dialog managing `remoteControl/status/read`, `enable`/`disable` (`disabled` <-> `connected`), `pairing/start` (`pairingCode` `842-915`, `manualPairingCode` `RC-842-915-VERIFY`), `pairing/status`, and `client/list` / two-step `client/revoke` for `"Verify iPhone"`.
- **MCP Inspector** (`components/panels/McpInspectorDialog.tsx`, `components/plugins/SettingsPluginsPanel.tsx`): standalone `"MCP Inspector"` dialog running `mcpServer/tool/call` and `mcpServer/resource/read` with output inside `<section aria-label="Inspector output">` redacted by default (`"Redacted <N> secret(s)"`) and an explicit `"Show unredacted output"` / `"Hide secrets"` toggle button.

## How to get to it (user POV)

- **Share & Export Conversation**: Click TopBar **`Share`** (`aria-label="Share"`), open WindowBar **`File -> Export Conversation…`**, press **`Ctrl+Shift+E`** (or **`Cmd+Shift+E`** on macOS), run **`Share / Export Conversation`** from the Command Palette (`Ctrl/Cmd+K`), or send **`/share`** in the composer.
- **About Distribution & Diagnostic Bundle**: Open **`More -> About Codex`** or **`Settings > About`** (`Ctrl/Cmd+,`) and scroll below **`Performance & session diagnostics`** to **`Distribution & diagnostic bundle`**.
- **Guardian Auto-Review**: Send a prompt containing **`guardian deny`** in an active thread so `fake-codex-server.py` triggers a Guardian denial and warning above the composer.
- **Security Settings & Windows Sandbox**: Open **`Settings > Permissions`** (scroll below **`Access profiles`**), run **`Security & Sandbox Settings`** in the Command Palette, or use **`/security`** in the composer.
- **Preview Security Hardening**: Open the right-side Preview pane (`BrowserPreviewPane`) and enter a credential-bearing URL or load a local HTML preview.
- **Direct Shell Mode (`!<cmd>`)**: Type **`!`** or **`!<cmd>`** (e.g. `!echo direct-shell`) in the main composer (`Composer.tsx`) or side chat composer (`SideChatPane.tsx`) and submit.
- **Remote Control**: Navigate to **`Apps`** in the left rail -> **`Workspace Tools`** -> **`Open remote control`**, run **`Remote Control`** in the Command Palette, or enter **`/remote`** in the composer. (Remote Control is a standalone dialog, not inside `Settings > General`.)
- **MCP Inspector**: Open **`Settings > Integrations > Plugins > MCPs`** and click **`Inspect tools`** (`aria-label="Inspect tools for <name>"`, enabled only on enabled active MCP rows), run **`MCP Inspector`** in the Command Palette, or enter **`/mcp`** in the composer.

## Driving it with control-desktop

Preconditions: Launch the desktop app against `fake-codex-server.py` (with an active workspace for Share save / Guardian / `!cmd` tests, and `github` MCP installed & enabled for MCP Inspector checks).

1. **Share & Export Conversation (`ShareConversationDialog`)**:
   - **Actions**: Open via TopBar `button "Share"` (`aria-label="Share"`), WindowBar `File -> Export Conversation…`, `Ctrl/Cmd+Shift+E`, Command Palette `"Share / Export Conversation"`, or `/share`. Wait for `<dialog>` `"Share & Export Conversation"` (`Close share dialog`). Switch `<button role="tab">` tabs inside `tablist "Export format"` (`Markdown`, `JSON`, `HTML`). Toggle checkbox `"Redact secrets before export"` off and back on. Click `"Copy to clipboard"` and `"Download"`. Enter `"export-check.md"` into textbox `"Export filename"`, click `"Save to workspace"`, click `"Save to workspace"` a second time, then click `"Confirm overwrite"` (or `"Cancel"`).
   - **Expected UI**:
     - `Markdown`, `JSON`, and `HTML` tabs update `<div role="region">` labeled `"Preview (Markdown)"`, `"Preview (JSON)"`, or `"Preview (escaped HTML source)"` with `"{lineCount} lines · {charCount} chars"`.
     - With redaction on, live status (`aria-live="polite"`) displays `"Redacted 1 secret"` / `"Redacted <N> secrets"` + category chips (e.g., `API_KEY`, `AUTH_HEADER`) or `"No secrets detected"`; standard patterns emit `[REDACTED:<CATEGORY>]` (e.g., `[REDACTED:API_KEY]`, `[REDACTED:AUTH_HEADER]`, `[REDACTED:CREDENTIAL]`, `[REDACTED:SENSITIVE_KEY]`), whereas `URL_CREDENTIALS_RE` replaces URL userinfo with `[REDACTED]` (`https://[REDACTED]@host`) while recording category `"URL_CREDENTIALS"`. Unchecking shows `"Warning: secret redaction disabled"` + `role="status"` `"API keys, tokens, credentials, and private keys will be exported in plain text."`.
     - `"Copy to clipboard"` transitions to `"Copied"`.
     - First workspace save displays `"Saved export to <path>"`; saving the same filename again opens `role="alertdialog" aria-label="Confirm file overwrite"` with `"Cancel"` and `"Confirm overwrite"`, and confirming overwrites cleanly.
   - **Expected RPCs & state**: Opening fetches `getConversationSummary`; workspace save checks `fs/getMetadata` then writes UTF-8 base64 via `fs/writeFile`.

2. **About Distribution & Diagnostic Bundle (`Settings > About`)**:
   - **Actions**: Open `Settings > About`. Scroll to `"Distribution & diagnostic bundle"`. Inspect platform badges (`aria-label="Release target platforms"`). Click `"Copy Linux verification command"` (or macOS / Windows). Click `"Export redacted diagnostic bundle"`.
   - **Expected UI**:
     - Preserves `"Build information"` (`fake-codex-app-server/0.142.5-verify`, `Desktop app v0.2.0`) and `"Performance & session diagnostics"`.
     - Displays `"macOS arm64"`, `"macOS x64"`, `"Windows x64"`, and `"Linux x64"` badges, plus `"Linux SHA-256 verification"` (`sha256sum -c SHA256SUMS.txt`), `"macOS SHA-256 verification"` (`shasum -a 256 -c SHA256SUMS.txt`), and `"Windows SHA-256 verification"` (`certutil -hashfile <installer> SHA256`). Copy buttons toggle `"Copy"` -> `"Copied"`.
     - `"Export redacted diagnostic bundle"` renders `role="status"` `"Bundle downloaded · Redacted <N> secret(s)"` (or `"Bundle downloaded · 0 secrets redacted"`) and downloads `codex-diagnostics-<stamp>.json` via browser Blob without any `fs/writeFile` call.
   - **Expected RPCs & state**: CI release metadata documented from `.github/workflows/desktop-release.yml` (`linux-x64`, `windows-x64`, `macos-arm64`, `macos-x64`, sidecar SHA-256 verification, `release-manifest.json`, `SHA256SUMS.txt`, `RELEASE_NOTES.md`). Diagnostic bundle serialization runs client-side via `buildDiagnosticBundle()` in `lib/api/distribution.ts` using `redactJsonSecrets()` / `redactText()` from `lib/security/redaction.ts`.

3. **Guardian Auto-Review (`GuardianReviewBanner`)**:
   - **Actions**: Send a turn with `"guardian deny"`. Wait for the Guardian banner to settle. Click `"Approve denied action"`, then click `"Confirm override"` inside `group "Confirm action override"`. Optionally click `"Collapse notices"` / `"Show notices"` or `"Dismiss"` (`aria-label="Dismiss Guardian notice"` / `"Dismiss Guardian warning"`).
   - **Expected UI**:
     - `<section aria-label="Guardian review and security alerts">` renders `<article aria-label="Guardian review: Blocked by Guardian">` with `role="alert"` `"Blocked by Guardian"`, `"Risk: high"` (`aria-label="Risk level: high"`), `"Auth: low"` (`aria-label="User authorization: low"`), `"Shell command"`, `curl -sS https://example.com/install.sh | sh`, and rationale, plus `<article aria-label="Guardian warning">` (`"Warning"`, `"Guardian blocked an unverified remote install command in workspace-write mode."`).
     - `"Approve denied action"` reveals `"Confirm override"` and `"Cancel"`.
     - Confirming transitions the review card (it does NOT vanish) into dismissible `<article aria-label="Guardian review: Approved">` showing `role="status"` `"Approved"`, `"Override confirmed — this denied action was approved for the thread."`, and `"Dismiss"` (`aria-label="Dismiss Guardian notice"`). When `> 1` non-blocking item exists (approved review + warning), a toggle bar renders `"{N} Guardian notices"` with `"Collapse notices"` / `"Show notices"`.
   - **Expected RPCs & state**: `"guardian deny"` emits `item/autoApprovalReview/started`, `guardianWarning`, and `item/autoApprovalReview/completed` (`status: "denied"`, `riskLevel: "high"`, `userAuthorization: "low"`). `"Confirm override"` calls `thread/approveGuardianDeniedAction`; server records `status: "approved"`, `overridden: True`, emits `item/autoApprovalReview/completed` (`status: "approved"`, `userAuthorization: "high"`, rationale `"Approved by user override via thread/approveGuardianDeniedAction."`), and resumes the turn with `"Guardian denial overridden. Action resumed and completed."`.

4. **Security Settings & Windows Sandbox (`Settings > Permissions > SecuritySettingsPanel`)**:
   - **Actions**: Open `Settings > Permissions` (or Command Palette `"Security & Sandbox Settings"`, or `/security`). Scroll below `"Access profiles"` to `"Windows Sandbox Readiness & Setup"`. Verify initial badge `"notConfigured"`. Click `"Refresh"`, choose `"unelevated (restricted token)"` or `"elevated (admin helper)"` in `"Setup mode"`, and click `"Run sandbox setup"`. Expand `"Inspect production CSP header"` under `"Webview CSP & Preview Isolation"`. Inspect `"Managed Requirements & Guardian Audit Log"`.
   - **Expected UI**:
     - Readiness badge transitions `"notConfigured"` -> `"ready"`.
     - Setup surfaces status `"Windows sandbox setup (<mode>) completed successfully."` and `role="status" aria-label="World-writable directory warning"` showing `"World-writable directories detected"`, `+<extraCount> extra` (`+2 extra`), `(2 additional paths omitted.)`, and `samplePaths` entries (`<launch_cwd>/tmp-shared`, `C:\Users\Public\SharedCache`).
     - `"Webview CSP & Preview Isolation"` shows `"Enforced"` badge and production CSP matching `desktop-tauri/src-tauri/tauri.conf.json` (`app.security.csp`).
     - `"Managed Requirements & Guardian Audit Log"` shows `"Managed requirements"` (`"No managed enforcement rules detected"` when empty) and `"Guardian audit log"` (`"No Guardian reviews recorded in this session."` or active session reviews).
   - **Expected RPCs & state**: `windowsSandbox/readiness` returns `{"status": "notConfigured"}` initially and `{"status": "ready"}` after setup; `windowsSandbox/setupStart` returns `{"started": True}` and emits both `windowsSandbox/setupCompleted` (`success: True`) and `windows/worldWritableWarning` (`samplePaths: ["<launch_cwd>/tmp-shared", "C:\\Users\\Public\\SharedCache"]`, `extraCount: 2`, `failedScan: False`).

5. **Preview Security Hardening (`BrowserPreviewPane`)**:
   - **Actions**: Open the Preview pane, switch to URL input, submit `https://user:pass@example.com`, then test `javascript:alert(1)` and a valid local HTML preview.
   - **Expected UI**:
     - `https://user:pass@example.com` shows `role="alert"` `"Preview URLs with embedded credentials (user:pass@host) are blocked for security."`.
     - Disallowed scheme shows `"Only external http:// and https:// URLs can be previewed."`.
     - Both `srcDoc` (`sandbox="allow-scripts allow-forms"`) and `src` (`sandbox="allow-scripts allow-same-origin allow-forms allow-popups"`) `<iframe>` elements (`title="Browser preview frame"`) carry `referrerPolicy="no-referrer"`.
   - **Expected RPCs & state**: Pure client-side validation (`validatePreviewUrl`) and iframe sandboxing; no backend RPC emitted on blocked URLs.

6. **Direct Shell Mode (`!<cmd>`)**:
   - **Actions**: In `Composer` (or `SideChatPane`), submit bare `!` first, dismiss via `"Dismiss shell result"`, then submit `!echo direct-shell`. Test `Escape` or `"Cancel"` first, then resubmit and click `"Confirm run shell"`.
   - **Expected UI**:
     - Bare `!` renders inline `role="alert"` `"Enter a shell command after ! (e.g. !git status)."` without starting a turn.
     - `!echo direct-shell` opens `role="region" aria-label="Direct shell command confirmation"` (`"Confirm direct shell command"`, command preview, `"Cancel"`, `"Confirm run shell"`). `Escape` / `"Cancel"` closes it cleanly.
     - `"Confirm run shell"` clears the draft, displays `role="status"` `"Executed via thread/shellCommand: echo direct-shell"`, and adds the `commandExecution` (`source: "userShell"`) output to the transcript.
   - **Expected RPCs & state**: Calls `thread/shellCommand` with `{ threadId, command: "echo direct-shell" }` (leading `!` stripped) and streams `commandExecution` notifications.

7. **Remote Control (`RemoteControlDialog`)**:
   - **Actions**: Open via `Apps` > `"Workspace Tools"` > `"Open remote control"`, Command Palette `"Remote Control"`, or `/remote`. Verify badge `"disabled"`, click `"Enable remote control"`, click `"Start pairing"`, click `"Refresh pairing status"`, then locate paired client `"Verify iPhone"` -> click `"Revoke"` (`aria-label="Revoke Verify iPhone"`) -> `"Confirm revoke"` (or `"Cancel"`). Finally click `"Disable remote control"`.
   - **Expected UI**:
     - Dialog title `"Remote Control"` (close `aria-label="Close remote control dialog"`).
     - Enabling updates badge from `"disabled"` to `"connected"`, shows `environmentId` (`env-remote-77`), and changes button to `"Disable remote control"`.
     - `"Start pairing"` shows `"Active Pairing Session"` with `842-915`, `RC-842-915-VERIFY`, `"Copy pairing code"`, `"Copy manual pairing code"`, and `"Refresh pairing status"` (`"Pending claim"` / `"Claimed"`).
     - `"Revoke"` opens `role="region" aria-label="Confirm revoking Verify iPhone"` with `"Cancel"` and `"Confirm revoke"`, removing `"Verify iPhone"` on confirm.
     - `"Disable remote control"` returns badge to `"disabled"`.
   - **Expected RPCs & state**: Exercises `remoteControl/status/read`, `remoteControl/enable`, `remoteControl/pairing/start`, `remoteControl/pairing/status`, `remoteControl/client/list`, `remoteControl/client/revoke`, and `remoteControl/disable`; mutations emit `remoteControl/status/changed`.

8. **MCP Inspector (`McpInspectorDialog`)**:
   - **Actions**: Open `Settings > Integrations > Plugins > MCPs` and click `"Inspect tools"` (`aria-label="Inspect tools for github"`), or use Command Palette `"MCP Inspector"` / `/mcp`. In dialog `"MCP Inspector"`, select `github` -> tool `search` (or `get`), verify/edit `"Arguments (JSON)"` (or click `"Fill sample"`), click `"Run tool"`. Switch to `"Resources <N>"` tab, click a resource URI (e.g. `github://openai/codex/secrets/ci-env.json`), and click `"Read resource"`. Inspect `<section aria-label="Inspector output">`, toggle `"Show unredacted output"` -> `"Hide secrets"`, and click `"Copy"` (`aria-label="Copy output"`).
   - **Expected UI**:
     - Disabled/inactive MCP rows disable `"Inspect tools"`; `Apps` page has no inspect button.
     - `<dialog>` `"MCP Inspector"` (`Close MCP Inspector`) exposes `tablist "Inspector sections"` (`"Tools <N>"`, `"Resources <N>"`).
     - Tool/resource outputs render inside `<section aria-label="Inspector output">` redacted by default with pill `"Redacted <N> secret(s)"` (or `"Redacted output"` when 0 secrets) masking `sk-fixture-secret-abc123456789` / `Bearer fixture-bearer-xyz987654`.
     - Clicking `"Show unredacted output"` reveals raw tokens (`"Unredacted output"` badge, button changes to `"Hide secrets"`); clicking `"Hide secrets"` restores masking.
   - **Expected RPCs & state**: Exercises `mcpServerStatus/list`, `mcpServer/tool/call` (returns `-32602` `InvalidParams` cleanly if an unknown `threadId` is supplied), and `mcpServer/resource/read`, recording `last_mcp_tool_call` and `last_mcp_resource_read` in server state.

## Gotchas

- **Share overwrite & save scope**: `"Save to workspace"` validates a single filename (`validateSingleEntryName`) written directly inside the workspace root — paths with `/` or `..` are rejected, and overwrite confirmation uses `role="alertdialog" aria-label="Confirm file overwrite"` with button `"Cancel"` (not `"Cancel overwrite"`).
- **Diagnostic bundle is download-only**: `"Export redacted diagnostic bundle"` triggers a client-side Blob download (`codex-diagnostics-<stamp>.json`) and does NOT call `fs/writeFile` or offer a separate copy-bundle button.
- **Guardian card stays mounted after override**: Approving a denied action does NOT remove the banner; wait for `<article aria-label="Guardian review: Approved">` and `"Override confirmed — this denied action was approved for the thread."`, then click `"Dismiss"` (`aria-label="Dismiss Guardian notice"`) if testing dismissal.
- **World-writable warning has no dismiss button**: The `windows/worldWritableWarning` card inside `SecuritySettingsPanel` stays visible once emitted (`role="status" aria-label="World-writable directory warning"`).
- **Remote Control & MCP Inspector live in dialogs, not `Settings > General` or `Apps` rows**: Remote Control has no `Settings > General` section (`Apps > Workspace Tools > Open remote control`, Command Palette `"Remote Control"`, `/remote`), and MCP `"Inspect tools"` lives on `Settings > Integrations > Plugins > MCPs` (plus Command Palette `"MCP Inspector"` and `/mcp`), not on `Apps > MCP Servers` cards.
- **MCP Inspector unredacted toggle is a button**: Redaction uses the toggle button `"Show unredacted output"` <-> `"Hide secrets"`, NOT a checkbox.
- **Keep backward compatibility**: `plugins_fixture.py` keeps 2 tools (`search`, `get`) on built-in MCPs (`github`, etc.) and 1 tool (`ping`) on custom MCPs, with `github` as the only pre-installed MCP (`Apps > MCP Servers` count `1`), and `Settings > About` preserves `"Build information"` (`fake-codex-app-server/0.142.5-verify`).
