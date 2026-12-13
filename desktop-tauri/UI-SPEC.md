# Codex Desktop — UI rebuild spec

Target: match the Codex desktop shell pixel-for-pixel in feel — a neutral near-black app,
a 52px icon rail, a 266px sidebar, a single centered 760px conversation column, warm
user bubbles, a compact tool-row transcript, and a floating composer. No more bordered
"debug cards", no status footer, no blue-on-black wireframe look.

Everything below is binding. The reference screenshots show: dark neutral surfaces, thin
1px separators, 13–15px UI text, one warm brown for the user's own messages, blue only
for primary actions (Upgrade), and an orange circular send button.

## Hard rules for every file

1. No new npm dependencies. React 19 + the existing Tauri API only.
2. Never edit files you do not own. The owner list is in "File ownership". `App.tsx`,
   `src/store/appStore.ts`, `src/components/Transcript.tsx`, `src/styles/tokens.css`,
   `src/components/icons.tsx` and `src/main.tsx` belong to the integrator.
3. Styling: CSS file next to the component, imported by the component
   (`import "./foo.css";`). Do **not** use inline styles except for values computed at
   runtime (widths, transforms). Read colours from `src/styles/tokens.css` variables; do
   not hard-code hex values except where this spec explicitly gives one.
4. Scope every selector with a root class you own (`.rail`, `.sidebar`, `.topbar`,
   `.composer`, …). Never style bare `button`, `input`, `header`, `.item` globally.
5. TypeScript strict. No `any` unless the neighbouring protocol type forces it. Keep the
   existing exported prop types of components you rewrite byte-compatible (add optional
   props only).
6. Accessibility is part of "looks finished": every icon-only button needs `aria-label`
   and a `title`; menus/popovers need `role="menu"`/`role="menuitem"`, Escape to close,
   and focus return; hover-only affordances must also appear on `:focus-visible`.
7. Keep it robust: never assume a field exists on protocol data. Guard arrays and strings.
8. Do not run the dev server. `pnpm exec tsc --noEmit` is allowed, but expect failures from
   files other agents are writing; only your own file must be clean of obvious type errors.

## Tokens you must use

From `src/styles/tokens.css` (already written):

| Token | Value | Use |
|---|---|---|
| `--bg` | `#191919` | app + transcript |
| `--bg-rail` | `#141414` | icon rail |
| `--bg-elevated` | `#1f1f1f` | composer, usage card |
| `--bg-inset` | `#232323` | search fields, tiles |
| `--bg-hover` | `#262626` | row hover |
| `--bg-selected` | `#303030` | selected thread, active rail icon |
| `--border` | `#2c2c2c` | separators |
| `--border-strong` | `#3a3a3a` | input borders |
| `--text` | `#ececec` | primary |
| `--text-secondary` | `#b6b6b6` | body text, labels |
| `--text-muted` | `#8d8d8d` | meta, placeholders |
| `--text-faint` | `#6e6e6e` | disabled |
| `--accent` | `#3f6df5` | Upgrade, links |
| `--user-bubble` | `#8e4c30` | user message background |
| `--user-bubble-text` | `#f7ede6` | user message text |
| `--send` | `#c26341` | send button |
| `--rail-w` | `52px` | icon rail |
| `--sidebar-w` | `266px` | sidebar |
| `--topbar-h` | `52px` | top bar |
| `--content-max` | `760px` | conversation column |
| `--panel-w` | `300px` | right panel |
| `--font-ui` / `--font-mono` | see file | type |
| radii | 5/7/10/14/18/999 | small controls → bubbles |

Type scale: UI chrome 13.5px/1.4; sidebar titles 13.5px; top-bar title 14px 600;
conversation prose 15px/1.65; meta 12px; monospace 12.5px/1.5.

## Icons

`src/components/icons.tsx` exports:

```ts
type IconName =
  | "new-chat" | "chat" | "agent" | "folder" | "more" | "plug" | "grid" | "help"
  | "sliders" | "search" | "chevron-down" | "chevron-up" | "chevron-right"
  | "chevron-left" | "panel-left" | "panel-right" | "split" | "documents" | "share" | "copy"
  | "thumb-up" | "thumb-down" | "speaker" | "terminal" | "file" | "image"
  | "globe" | "paperclip" | "mic" | "arrow-up" | "stop" | "x" | "check" | "alert"
  | "gear" | "trash" | "archive" | "refresh" | "clock" | "code" | "link" | "file-plus";

<Icon name="search" size={16} />           // decorative
<Icon name="search" size={16} title="Search" /> // labelled
<CodexMark size={22} />
```

Icons are 24×24, stroke 1.7, `currentColor`. Size them at 14–18px in chrome, 16px in rows.

## Shell layout (integrator-owned, for context)

```
┌──────────────────────────────────────────────────────────────────┐
│ rail 52 │ sidebar 266 │ top bar 52                                │
│         │             ├───────────────────────────┬──────────────┤
│         │             │ transcript (760px col)    │ right panel  │
│         │             │                           │ 300 (opt)    │
│         │             │ usage card (opt)          │              │
│         │             │ composer                  │              │
└──────────────────────────────────────────────────────────────────┘
```

There is **no** bottom status bar. Errors render as a slim banner directly under the top
bar. The right panel and the tabbed file-browser pane are toggles from the top bar.

## File ownership

| # | Owner files (create/edit only these) |
|---|---|
| 1 | `src/components/chrome/IconRail.tsx`, `src/components/chrome/icon-rail.css` |
| 2 | `src/components/panels/ThreadList.tsx`, `src/components/panels/thread-list.css` |
| 3 | `src/components/chrome/TopBar.tsx`, `src/components/chrome/top-bar.css` |
| 4 | `src/components/items/UserMessage.tsx`, `src/components/items/user-message.css` |
| 5 | `src/components/items/AgentMessage.tsx`, `src/components/items/agent-message.css`, `src/lib/format/markdown.tsx` |
| 6 | `src/components/transcript/ActivityGroup.tsx`, `src/components/transcript/activity-group.css` |
| 7 | `src/components/items/ToolRow.tsx`, `src/components/items/tool-row.css` |
| 8 | `src/components/items/CommandCard.tsx` |
| 9 | `src/components/items/FileChangeCard.tsx` |
| 10 | `src/components/items/AttachmentCard.tsx`, `src/components/items/attachment-card.css` |
| 11 | `src/components/message/MessageActions.tsx`, `src/components/message/message-actions.css` |
| 12 | `src/components/composer/ComposerInput.tsx`, `src/components/composer/composer.css` |
| 13 | `src/components/panels/ModelPicker.tsx`, `src/components/panels/model-picker.css` |
| 14 | `src/components/panels/PermissionPicker.tsx`, `src/components/panels/permission-picker.css` |
| 15 | `src/components/panels/UsageLimitCard.tsx`, `src/components/panels/usage-limit.css` |
| 16 | `src/components/panels/RightPanel.tsx`, `src/components/panels/right-panel.css` |
| 17 | `src/components/chrome/TabBar.tsx`, `src/components/chrome/tab-bar.css`, `src/components/panels/FileBrowser.tsx`, `src/components/panels/file-browser.css` |
| 18 | `src/components/SettingsDialog.tsx`, `src/components/settings.css` |
| 19 | `src/components/ApprovalStack.tsx`, `src/components/approval.css` |
| 20 | `src/components/items/ReasoningBlock.tsx`, `src/components/items/PlanBlock.tsx` |
| 21 | `src/components/items/ToolOutputBlock.tsx`, `src/components/items/WebSearchCard.tsx`, `src/components/items/McpToolCard.tsx` |
| 22 | `src/components/items/ImageView.tsx`, `src/components/items/CollabAgentCard.tsx`, `src/components/items/SubAgentRow.tsx` |
| 23 | `src/components/items/SleepRow.tsx`, `src/components/items/HookPrompt.tsx`, `src/components/items/ReviewBanner.tsx`, `src/components/items/CompactionDivider.tsx`, `src/components/items/DynamicToolCard.tsx`, `src/components/items/ImageGenerationCard.tsx`, `src/components/items/UnknownItem.tsx` |
| 24 | `src-tauri/src/menu.rs` only (Rust menu definition; the integrator wires it) |
| 25 | `src/components/composer/SlashCommandPalette.tsx`, `src/components/composer/slash-palette.css` |
| 26 | `src/components/panels/WorkspaceMenu.tsx`, `src/components/panels/workspace-menu.css`, `src/lib/workspaces.ts`, `src/lib/api/workspaces.ts`, `src-tauri/src/projects.rs` |

Shared components other owners may import (do not create them):

- `import { Icon, CodexMark } from "../icons"` — icon set.
- `import { ToolRow } from "./ToolRow"` — compact tool row.

```ts
type ToolRowProps = {
  icon: IconName;
  verb?: string;          // muted leading word: "Ran", "Edited", "Read", "Searched"
  label: string;          // main text; truncate with ellipsis, mono when `mono`
  mono?: boolean;
  status?: "running" | "ok" | "error";
  meta?: string;          // right-aligned muted text (duration, exit code)
  detail?: ReactNode;     // expanded panel
  defaultOpen?: boolean;
  disabled?: boolean;     // no chevron, not expandable
};
```

- `import { AttachmentCard } from "../items/AttachmentCard"`.

```ts
type AttachmentKind = "pdf" | "image" | "doc" | "code" | "other";
type Attachment = { id: string; name: string; kind: AttachmentKind; subtitle?: string };
type AttachmentCardProps = {
  attachment: Attachment;
  onOpen?(): void;      // renders the "Open ⌄" control when provided
  onRemove?(): void;
  compact?: boolean;    // single-line card for panels; default false
};
```

- `import { MessageActions } from "../message/MessageActions"` — props `{ text: string }`.

## Component specs

### 1. IconRail (`IconRail.tsx`)

Props:

```ts
type IconRailProps = {
  active?: "chat" | "agent" | "projects" | null;
  onNewChat(): void;
  onSelect?(id: "chat" | "agent" | "projects"): void;
  onOpenSettings(): void;
  badgeCount?: number;   // badge on the chat item, hidden when 0
  initials?: string;     // default "AS"
};
```

52px wide, full height, column, centred, `padding: 10px 0 12px`, `gap: 4px`, bg
`--bg-rail`, right border. Logo button 36×36 at the top (colour `#dcdcdc`). Then the
primary group: new chat (`new-chat`), chat (`chat`, may carry a 14px badge), agent
(`agent`), projects (`folder`), more (`more`, inert). Buttons 34×34, radius 8, icon 18,
colour `--text-muted`; hover `--bg-hover` + `--text`; active `--bg-selected` + `--text`.
Bottom group (`margin-top:auto`): `plug`, `grid`, `help` (settings), then a 24px 1px
divider, then a 26px round avatar with `--bg-selected` background and 10.5px 600 initials.
Tooltips via `title`.

### 2. Sidebar (`ThreadList.tsx`) — rewrite

Keep the existing prop type (`threads, activeThreadId, loading, onSelect, onNew,
onRename?, onArchive?, onDelete?`), add `onOpenSettings?(): void`, and the workspace props
(`workspaces, projectInfo, activeWorkspace, onActivateWorkspace, onNewChatIn,
onBrowseWorkspace`). It is the whole sidebar column:

- Width `--sidebar-w`, bg `--bg-sidebar`, right border, `padding: 8px 8px 0`, column.
- Header row 44px: left the group title **`Projects`** + `chevron-down` (opens the workspace
  menu — the folders new chats can run in; 14px `chevron-down`, padding 0 8, radius 8, hover
  `--bg-hover`), right two 28px icon buttons: `sliders` (sort menu) and `plus` (Create project).
- Nav rows (30px, radius 8, gap 10, padding 0 8, 13.5px): `New chat` (`new-chat`). Hover
  `--bg-hover`. The folder switcher is the header title's menu, so there is no second nav row.
- Sort menu (header `sliders`): 168px popover under the button, `--bg-overlay`, border,
  radius `--radius-md`, `--shadow-menu`. Items `Search chats…` (opens the search row, which has
  no icon of its own any more), then `Newest first` / `Oldest first` as
  `role="menuitemradio"` (checked one is `--text`). The choice persists in
  `codex.desktop.sort-oldest-first` and orders chats inside a workspace and the projects
  themselves; the active project and inside it the active workspace still come first.
- Workspace menu (`WorkspaceMenu.tsx`): fixed popover anchored to the trigger, min 248px,
  `--bg-overlay`, border, radius 10, shadow `--shadow-menu`. One `role="menuitemradio"` row per
  workspace (`folder`, name + 11px parent path, `check` when active); separator;
  `Open folder…` (`folder-plus`). Escape/Tab return focus to the trigger, outside click
  dismisses, arrows/Home/End move.
- Scope: a **workspace** is the thread `cwd`. The engine has no project entity, so the
  **project** above it is, in order: a user-created project that claims the folder, else the
  nearest ancestor that holds a `.git` entry (Rust `workspace_projects`,
  `src-tauri/src/projects.rs`); a folder outside any repository is its own project.
  `App` resolves this once into `projectInfo: Record<workspaceKey, ProjectRef>` and both the
  sidebar and the composer chip read it. User projects live in localStorage
  (`codex.desktop.projects`, `src/lib/projects.ts`) and only group existing folders — no
  directory is created on disk. The active workspace is where `New chat` / `thread/start`
  run; picking one from the menu only changes that destination (the open transcript is
  untouched).
- Chats are listed **project → workspace → chat**:
  - Project row: 28px, 12.5px 600 `--text-secondary`, 13px `chevron-down` / `chevron-right`,
    padding `0 6 0 4`, click folds/unfolds the project (persisted in
    `codex.desktop.collapsed-projects`). Searching forces every project open so a match cannot
    hide behind a folded section.
  - **One folder per project → no workspace row.** The usual case is a project with a single
    folder, and a row that repeats the only destination is just an extra layer, so those chats
    hang straight under the project row and the project row's hover `new-chat` button starts a
    chat in that folder. The row's tooltip names the folder. A project that spans two or more
    folders keeps the workspace level below.
  - Workspace row: 28px, indented 14px, `folder` 15 + `workspaceName` 13px `--text-secondary`,
    click = make active (`--text`), hover reveals a 24px `new-chat` button that starts a chat
    there.
  - Chat rows: 30px, indented another 18px under the workspace name.
  Order: the active project first (it may have no chats yet), inside it the active workspace
  first, then newest chat activity; ties sort by name and empty folders last. A known folder
  with no chats still renders its row, so a freshly opened folder is visible before its first
  chat.
- Thread rows: 30px, radius 8, 13.5px, colour `--text-secondary`, single-line truncation,
  `padding: 0 6px 0 8px`, `gap: 6px`. Active: bg `--bg-selected`, colour `--text`.
  Hover/focus/active reveal a trailing 24px `more` button that opens a row menu with
  Rename / Archive / Delete.
- Row menu: absolutely positioned 160px popover, `--bg-overlay`, border, radius 10,
  shadow `--shadow-menu`, items 30px 13px, danger for Delete. Escape/outside-click closes;
  focus returns to the trigger.
- Inline rename form replaces the row: 28px input, `--bg-inset`, border `--accent`,
  radius 6, Save/Cancel hidden (Enter commits, Escape cancels, blur cancels).
- Empty/loading/search-empty states: 12.5px `--text-muted`, `padding: 8px`.
- The list scrolls; the header/nav stay fixed. Search matches a project name (all of its
  workspaces stay), a workspace name (all of its chats stay), or a chat row.
### 3. TopBar (`TopBar.tsx`)

```ts
type TopBarProps = {
  title: string;
  connected: boolean;
  providerName?: string | null;
  rightPanelOpen: boolean;
  splitOpen: boolean;
  onToggleRightPanel(): void;
  onToggleSplit(): void;
  onOpenSettings(): void;
  onRestart?(): void;
  onShare?(): void;
};
```

52px, `padding: 0 12px 0 20px`, gap 8, no bottom border, bg `--bg`. Title 14px 600,
truncate, `max-width: 46ch`; if `providerName` is set render a 11.5px `--text-muted` chip
after the title (`padding: 1px 7px; border: 1px solid var(--border); border-radius: 999px`).
Right cluster (`margin-left:auto`, gap 2): 28px icon buttons `more`, `share`, `documents`,
`split` (the last one active with bg `--bg-selected` when `rightPanelOpen`; `documents` is the
artifacts/right-panel toggle and `split` the side-by-side view). `more` opens a
160px menu: Settings, Restart (disabled when `!connected`), About Codex (disabled).
A small 7px dot before the title indicates connection (`--success` ready, `--danger` dead).

### 4. UserMessage

Render every non-text input part as an `AttachmentCard` **above** a right-aligned bubble:

- Wrapper `.user-message`: column, `align-items: flex-end`, `gap: 8px`,
  `max-width: 100%`; attachment cards are left-aligned within the same column
  (`align-self: flex-start`) and cap at 420px.
- Bubble: max-width 78%, bg `--user-bubble`, colour `--user-bubble-text`,
  `padding: 9px 14px`, radius 16, font 15px/1.55, `white-space: pre-wrap`,
  `overflow-wrap: anywhere`. Use `<div>` not `<pre>` (inherit the UI font).
- Map `image`/`localImage` → kind `image` (name from basename or "Image"), `skill`/`mention`
  → `doc` with subtitle "Skill"/"Mention", anything else → `other` with its type.
  Derive a stable id: `${part.type}-${index}`. `onOpen` may be omitted (no handler yet) —
  in that case `AttachmentCard` must not render the Open control.

### 5. AgentMessage + markdown (`lib/format/markdown.tsx`)

`renderMarkdown(text: string): ReactNode` — safe subset, no `dangerouslySetInnerHTML`:

- Blank-line separated paragraphs.
- Inline: `**bold**`, `*italic*`/`_italic_`, `` `code` `` (mono, `--bg-inset`, 2px 5px,
  radius 5, 13px), `[label](url)` → underlined `--accent` anchor with
  `target="_blank" rel="noreferrer"` (only `http(s)`/`mailto:` are allowed; anything else
  renders as plain text).
- Block: `-`/`*` bullet lists, `1.` ordered lists, `#`–`###` headings (15/15.5px 600),
  `---` horizontal rule (1px `--border`, 16px vertical margin), fenced ``` blocks
  (mono 12.5px, `--bg-inset`, radius 8, padding 10 12, overflow auto).
- Unclosed emphasis/code at the end of a streaming message must render literally, never
  throw.

`AgentMessage` root `.agent-message`: 15px/1.68, `--text`, `max-width` inherited from the
column, padding `2px 0`. Paragraph gap 12px, list padding-left 22px. Streaming cursor: a
2px×16px inline-block bar in `--text-muted` with the existing blink animation name
`cursor-blink` (define it in your CSS if needed). Memory citations: 11.5px `--text-muted`,
margin-top 8px.

### 6. ActivityGroup

```ts
type ActivityGroupProps = { items: UiItem[]; durationMs: number | null; running: boolean };
```

Header row 28px: `Worked for 2m 20s`-style label (`Worked for {formatDuration(durationMs)}`,
`formatDuration` from `src/lib/format/duration`), 13px `--text-muted`, chevron-right 12
that rotates 90° when open, hover `--bg-hover`, radius 7, `align-self: flex-start`.
Right of the label: nothing when idle; a 12px spinner dot animation when `running`.
Default open = `running`; the user can toggle. When closed, render only the header.
Children: `items.map(item => <ThreadItemView item={item.raw} streaming={running} />)` with
a left indent guide: 1px `--border` line at `left: 7px` behind the rows, rows padded
`padding-left: 24px`. Gap between rows 1px. If `durationMs` is null and `!running`, header
reads `Worked` and still toggles.

### 7. ToolRow

Root `.tool-row`: `width: 100%`, radius 7, colour `--text-secondary`; 28px min height,
`padding: 0 6px`, `gap: 8px`, `align-items: center`. Icon 15px `--text-muted`. `verb`
13px `--text-muted`. `label` 13px `--text-secondary`, truncate; `mono` → `--font-mono`
12.5px. `meta` `margin-left:auto`, 11.5px `--text-faint`. Status dot/colour: running
shimmer text (`--text-muted`), error `--danger`, ok default. Head is a `<button>` when
`detail` exists (full-width, inherit colours, no border/background, hover
`--bg-hover`), otherwise a `<div>`. Expandable rows put a `chevron-right` 12px at the end
that rotates when open. Detail panel: `margin: 4px 0 6px 23px`, bg `--bg-inset`, border
1px `--border`, radius 8, padding 8 10, max-height 320px, overflow auto; monospace
content 12px/1.55 `--text-secondary`.

### 8. CommandCard

Keep the item prop. Render one `ToolRow`: icon `terminal`, `verb="Ran"`, `label` =
command text (mono, truncate at one line; the full command lives in the expanded panel as
a `<pre>`), `meta` = `exit N` (and duration when known), `status` from
`item.status`/`exitCode`. Detail: full command, cwd (12px `--text-muted`, mono, truncated
path), output `<pre>` (keep the 200k truncation logic and the >4k collapse behaviour by
defaulting the row closed), plus the truncation note. Empty output → no detail, so the row
is not expandable.

### 9. FileChangeCard

One `ToolRow`: icon `file-plus`, `verb="Edited"`, `label` = `1 file` / `N files` sorted
paths joined with ", " truncated, `meta` = status, `status` error when any change failed.
Detail lists one line per path: `+` add (success), `-` delete (danger), `~` update
(`--text-secondary`), then collapsible `<details>` per diff with a `<pre>` (12px mono,
max-height 280px). Keep the move-path suffix.

### 10. AttachmentCard

Root `.attachment-card`: inline-flex, `gap: 10px`, `align-items: center`,
`padding: 9px 12px`, border 1px `--border`, radius 12, bg `--bg-elevated`,
`max-width: 100%`, min-height 54. Icon plate 34×34, radius 8, bg `--bg-inset`, icon 17 in
`--text-secondary` (kind: pdf → `file` with a 9px "PDF" label? keep icon only). Text
column: `name` 13.5px `--text` (truncate, `max-width: 300px`), `subtitle` 11.5px
`--text-muted` (uppercase for extension). When `onOpen`, render a trailing pill
(`padding: 3px 10px`, border 1px `--border-strong`, radius 999, 12px, `--text-secondary`)
labelled `Open` plus `chevron-down` 12 — a plain button (no menu). When `onRemove`, a 24px
`x` button after it. `compact` → min-height 40, icon 26, no subtitle row.

### 11. MessageActions

Row under an agent message: `display:flex; gap: 2px; align-items:center;
margin-top: 6px;`. Five 26×26 icon buttons, 15px icons, `--text-muted`, hover
`--bg-hover` + `--text`: `copy` (writes text via `navigator.clipboard.writeText`, swaps to
`check` for 1.2s), `thumb-up`, `thumb-down` (visual selection only), `speaker`, `more`.
`aria-label`s: Copy, Good response, Bad response, Read aloud, More actions. Keep it
honest: like/dislike/read-aloud do nothing yet but show a pressed/active style.

### 12. ComposerInput

Keep props (`disabled, running, busy, placeholder, value, onChange, onSubmit, onStop`).
`Composer` also takes `contextSlot?: ReactNode`, rendered **above** the box, inside
`.composer-stack`.

Root `.composer`: `width: min(var(--content-max), 100%)`, `margin: 0 auto`,
`padding: 10px 12px 8px`, bg `--bg-elevated`, border 1px `--border-strong`, radius 16,
`box-shadow: 0 1px 0 rgba(255,255,255,0.03) inset`, `display:flex; flex-direction:column`.
`textarea`: transparent bg, no border, `padding: 2px 2px 8px`, 15px/1.5, min-height 26,
max-height 200, resize none, placeholder `--text-muted`, outline none; keep the existing
auto-resize + IME + Enter/Shift+Enter logic untouched.
Bottom row (`margin-top: 4px`, height 32, gap 8, align center):
- Attach: 28×28, **no border** (the reference reads as plain glyph at rest), bg transparent,
  `Icon name="plus"` 17px, colour `--text-secondary`. `aria-label="Attach"`; disabled with a
  title saying attachments are not wired yet.
- `PermissionPicker` mount point: render `{permissionSlot}` — the integrator passes it.
  Add optional prop `permissionSlot?: ReactNode` rendered here; when absent render the text
  `Approve for me` as a disabled-looking ghost button.
- Spacer.
- Optional `statusSlot?: ReactNode` (spinner) before the model.
- Model trigger slot: optional prop `modelSlot?: ReactNode`. When absent, render nothing.
- Mic 28×28 icon button (`mic`), `aria-label="Dictate"`, disabled while `disabled`.
- Send: 30×30 circle; when `running && onStop` → `stop` icon, bg `--bg-hover`; otherwise
  `arrow-up` on `--send`. Enabled only when `!disabled && !busy && !running && text.trim()`;
  disabled bg `#4a3327`, icon `rgba(255,255,255,0.65)`. `aria-label="Send message"` /
  `"Stop generating"`.
Placeholder default: `Do anything`.

### 12b. ProjectBar + ProjectPicker (`components/composer/`)

Chip row in `contextSlot`, centred over the composer column, one 24px line, gap 6:
`monitor` 14px + `This computer` (12.5px `--text-secondary`), then the project chip —
`folder` 14px + the **active workspace** name, radius 999, bg `--bg-subtle`, and an `x`
11px button (`Stop working in <name>`) that clears the project. With no workspace the chip
reads `Choose a project` and hides the `x`.

Chip press opens `ProjectPicker` **upward** (`position: absolute; bottom: 100%`), 307px
wide, bg `--bg-overlay`, border `--border-strong`, radius 12, `--shadow-menu`, max-height
~360 with the list scrolling:
- search row (`search` 14px + `<input type="search">`, placeholder `Search projects`,
  autofocused) — filters on `name + path`;
- `role="radiogroup"` of `role="radio"` rows: `folder` icon, name (`--text`), detail
  (`--text-muted`, 11px), `check` 13px on the active one; `title` = full path;
  ↑/↓ moves focus, Escape dismisses;
- separator, then three actions: `plus` **New project**, `folder-plus` **Open folder…**,
  `ban` **Don’t work in a project**.
Outside pointer-down on anything except the chip dismisses; a resize/scroll dismisses too.

### 12c. CreateProjectDialog (`components/CreateProjectDialog.tsx`)

Native `<dialog>` + `showModal()` like `SettingsDialog`, 440px, bg `--bg-elevated`, radius
`--radius-lg`, `--shadow-dialog`. Header 48px with the title `Create project`; body has a
name field (`folder` 14px inside a bordered, inset row, placeholder `Project name`), the
label `Source folders`, one inset row per folder (name + 11px path + `x` remove), a dashed
**Add a folder on this computer** row with a trailing `Add` button, and a footer with
`Cancel` + primary `Create project` (enabled only with a name and ≥1 folder). Escape and
Cancel close; Create saves the project and makes its first folder the destination.

### 13. ModelPicker (inline variant)

Keep props exactly (`models, selectedModel, effort, efforts, onSelectModel,
onSelectEffort, disabled`). New trigger: **text only**, no border/background:
`display:inline-flex; gap:6px; padding:2px 6px; radius 8;` label = model display name
13px 600 `--text-secondary`, effort = `High`/`Medium` 13px `--text-muted`. Hover
`--bg-hover`. Disabled → opacity 0.55, cursor default, but the popover must not open.
Chevron 12 only on hover/focus. Popover: `bottom: calc(100% + 8px); right: 0`, width 280,
bg `--bg-overlay`, border `--border-strong`, radius 12, shadow, padding 6. Rows 32px,
13px, selected row bg `--bg-selected` + check icon. Section labels 11px `--text-muted`
uppercase tracking .04em, padding 8px 8px 4px. Keep all keyboard behaviour (arrows, Enter,
Escape, outside click) from the current implementation.

### 14. PermissionPicker ("Approve for me")

Keep props. Trigger: ghost text button, 13px, `--text-secondary`, `padding: 2px 8px`,
radius 8, gap 6, `chevron-down` 12 at the end; hover `--bg-hover` + `--text`. Popover
opens **upward** (`bottom: calc(100% + 8px)`, left 0), width 280, radius 12, bg
`--bg-overlay`, border, shadow, padding 6. Rows 34px with 12.5px label and 11.5px
description, selected bg `--bg-selected` + `check`. Preserve keyboard navigation, escape,
focus return. `disabled` → opacity .5.

The engine names its presets with a leading colon and sends no copy, so the picker owns the
English names: `:read-only` → **Read only**, `:workspace` → **Approve for me**,
`:danger-full-access` → **Full access**, each with a one-line muted description. Unknown
ids fall back to the humanised id. New chats start in **Approve for me**
(`DEFAULT_PERMISSION_ID`, `src/lib/api/permissions.ts`) — `App` applies it with
`thread/settings/update` right after a thread starts, and a rejected profile keeps the
engine's own default instead of failing the chat.

### 15. UsageLimitCard

Props: `{ onReset?(): void; onUpgrade?(): void }`. Only rendered by the integrator when
the store says quota is exhausted.

Card: `width: min(var(--content-max), 100%); margin: 0 auto; padding: 14px 16px;
border: 1px solid var(--border-strong); border-radius: 14px; background: var(--bg-elevated)`.
Row 1: `agent` icon 16 `--text-secondary` + title `You're out of Codex and Work usage`
15px 600 `--text`. Body 13.5px `--text-secondary`, line-height 1.55, max-width 60ch:
`Your plan's limits reset on 1 Jan 2027 at 07:00. Upgrade for higher limits or reset
your usage to keep working.` Buttons row (`margin-top: 12px; gap: 8px`): `Reset usage`
(pill, transparent, border `--border-strong`, 13px, height 30, padding 0 14) and `Upgrade`
(pill, bg `--accent`, colour white, no border). Both keyboard focusable.

### 16. RightPanel

Props:

```ts
type PanelEntry = { id: string; title: string; detail?: string; kind?: "file" | "web" | "image" };
type RightPanelProps = {
  outputs: PanelEntry[];
  sources: PanelEntry[];
  onClose(): void;
  onOpen?(entry: PanelEntry): void;
};
```

300px, border-left, column, `padding: 12px 12px 0`, bg `--bg`. Header row 32px:
`Outputs · {n}` 13px 600 + 24px icon button `x` (`aria-label="Close panel"`).
Output rows: 40px, radius 8, gap 8, hover `--bg-hover`, icon plate 26px (`file`), title
12.5px truncate, detail 11px `--text-muted` truncate. Empty state: `No outputs yet` 12px
`--text-muted` padding 4px 8px 12px.
Section `Sources` (13px 600, `margin-top: 18px`, chevron toggle, count 12px
`--text-muted`), rows like outputs with `globe`. Footer `View all` 12px `--accent`
as a text button, only when a list is longer than 6. Scroll the body.

### 17. TabBar + FileBrowser

TabBar props: `{ tabs: { id: string; title: string }[]; activeTabId: string;
onSelect(id): void; onClose?(id): void; onNewTab(): void }`.
44px, bg `--bg-rail`, border-bottom `--border`, `padding: 0 8px`, gap 2, align stretch.
Tab: `padding: 0 12px`, `min-width: 120px; max-width: 240px`, radius 8 8 0 0,
13px, `--text-muted`, hover bg `--bg-hover`; active bg `--bg`, colour `--text`,
`box-shadow: inset 0 -2px 0 var(--accent)` — no, the reference has no accent underline:
active is simply a lighter rounded tab. Use bg `--bg-elevated` + `--text`.
Close `x` 24px appears on hover/active. New tab: 28px `paperclip`? No — use `Icon
name="new-chat"`? That is square+pencil; for "new tab" use a plain `+` drawn as text
(13px) — acceptable. Use text `+` inside a 28px icon button, `aria-label="New tab"`.

FileBrowser props: `{ cwd: string; suggested: { id: string; name: string; path: string;
kind?: "file" | "image" | "pdf" }[]; onOpenFile?(path: string): void }`.
It performs the search itself:

```ts
import { fuzzyFileSearch, fuzzyPaths } from "../../lib/api/files";
fuzzyFileSearch({ query, roots: [cwd], cancellationToken: token })
```

Debounce 180ms, drop stale responses (compare a ref token), cap 40 results, show
`Searching…` while in flight and `No matches` when empty, ignore queries shorter than 2
chars. Layout: flex 1, `padding: 20px 22px`, column, gap 18, overflow auto.
Search field 38px, bg `--bg-inset`, border 1px `--border-strong`, radius 10, icon
`search` 16 `--text-muted` at left, input transparent 14px, focus border `--accent`.
Section label 13px 600 `--text-secondary` (`Open`, `Suggested`). Open tiles: row gap 10;
tile 108×76, border 1px `--border`, radius 12, column, centred, gap 8, icon 20
(`terminal`, `chat`, `globe`), label 13px; hover `--bg-hover`; each tile `disabled` with
`title` explaining it is not wired yet (keeps the panel honest).
Suggested rows: 38px, radius 8, hover `--bg-hover`, icon `file`, name 13px, path 11px
`--text-muted` truncate. Search results: path relative to cwd, icon `file`, same row
style, click → `onOpenFile`.

### 18. SettingsDialog

Keep every prop and the `<dialog>` mechanics. Restyle only:

- `width: min(720px, calc(100vw - 40px))`, `max-height: min(80vh, 720px)`, bg
  `--bg-elevated`, border `--border-strong`, radius 14, shadow `--shadow-dialog`,
  colour `--text`, backdrop `rgba(0,0,0,0.6)`.
- Header 48px, padding 0 16, border-bottom `--border`, title 14px 600, close 28px `x`
  icon button.
- Body: two columns — left tab rail 168px (bg transparent, `padding: 8px`), right content
  `padding: 18px 20px`, `overflow:auto`. The existing `SettingsTabs` component owns the
  tab buttons; style them through `.settings-dialog` scoped selectors: 30px rows,
  radius 8, 13px, `--text-secondary`, active bg `--bg-selected` + `--text`.
- Content typography: section title 13px 600, body 12.5px `--text-secondary`, the existing
  `.settings-grid`/`.config-table`/`.profile-item` classes you may restyle (they are only
  used here). Inputs 30px, bg `--bg-inset`, border `--border-strong`, radius 7.
- Keep all class names that `SettingsTabs.tsx` relies on (`settings-tablist`,
  `settings-tab`, `settings-tab-active`, `settings-panel`, `settings-section`) working.
- Delete nothing from behaviour: provider rows, read-only model tab, permission list.

### 19. ApprovalStack

Keep the approval request logic and the three actions (deny / allow for session / allow
once). Visual: full-screen `rgba(0,0,0,0.62)` backdrop, centred card
`width: min(560px, 100%)`, bg `--bg-elevated`, border `--border-strong`, radius 14,
shadow, padding 18 20. Title 14px 600; description 13px `--text-secondary`; code/diff
blocks mono 12px on `--bg-inset`, radius 8, max-height 240, border `--border`. Actions
row right-aligned, gap 8: `Deny` (ghost pill, border, `--text-secondary`), `Allow for
session` (ghost pill), `Allow once` (primary: bg `--text`, colour `--text-inverse`,
radius pill, height 32, padding 0 16). Focus the least-destructive action on open;
Escape denies; keep the existing keyboard/ARIA behaviour.

### 20. ReasoningBlock + PlanBlock

`ReasoningBlock`: collapsed row by default (like a tool row): 13px `--text-muted`,
italic-free label `Thought for a moment`? Use `Reasoning` as the label, chevron toggles,
expanded content 13.5px `--text-secondary` on a 1px `--border` left rule with
`padding-left: 12px`, max-height 320 scroll. No card chrome. Streaming → label
`Thinking…` with the same shimmer.

`PlanBlock`: same row geometry, label `Plan`, icon `check`, expanded content is an
ordered list 13.5px/1.6, each entry prefixed by a hollow circle; keep item.text raw
splitting by lines.

### 21. ToolOutputBlock + WebSearchCard + McpToolCard

All three become `ToolRow`-based rows (no cards):
- ToolOutputBlock: icon `terminal`, verb `Output`, label = first line / `tool output`,
  mono, detail = full text `<pre>` (guard non-strings, cap 200k like CommandCard).
- WebSearchCard: icon `globe`, verb `Searched`, label = query, detail = result list
  (title 13px, url 11.5px `--text-muted`, 6px gaps) or the raw text fallback.
- McpToolCard: icon `plugin` → use `plug`, verb `Called`, label = `server.tool`,
  `meta` = status, detail = arguments/result JSON in `<pre>` (stringify safely, catch
  cycles with a try/catch → `String(value)`).

### 22. ImageView + CollabAgentCard + SubAgentRow

- ImageView: image thumbnails 132×88, radius 10, border `--border`, object-fit cover,
  path caption 11.5px `--text-muted`, truncate; row gap 8; click opens nothing.
- CollabAgentCard: `ToolRow`-style, icon `agent`, verb `Spawned`, label = receivers,
  detail = agent list (name + status) 12.5px.
- SubAgentRow: single 28px line, icon `agent`, 12.5px, `--text-muted` label
  `activity`, agent name `--text-secondary`.

### 23. Small items

All of these must look like transcript *text*, not boxes:
- SleepRow: 12.5px `--text-faint` line `Waiting 3s` with `clock` icon.
- HookPrompt: 13px `--text-secondary` line with `plug` icon + truncated prompt.
- ReviewBanner: 13px `--text-secondary` with `check`/`x` icon and a top/bottom 1px
  `--border` rule, padding 6 0.
- CompactionDivider: centred 11.5px `--text-faint` `Context compacted` between two 1px
  `--border` lines (flex, gap 10).
- DynamicToolCard: `ToolRow` icon `code`, verb `Ran tool`, label = tool name, mono,
  detail = args/output.
- ImageGenerationCard: `ToolRow` icon `image`, verb `Generated`, label = prompt snippet,
  detail = result path/url 12px.
- UnknownItem: 12.5px `--text-faint` line `Unsupported item: <type>` with `alert` icon;
  never throw.

### 25. SlashCommandPalette

Keep the props and keyboard handling from the current file. Restyle: container for the
composer's popover — full width of the composer column, bg `--bg-overlay`, border
`--border-strong`, radius 12, shadow, padding 4, `margin-bottom: 6px`. Items 32px,
radius 7, selected bg `--bg-selected`; name mono 12.5px `--text`; category 11px
`--text-muted`; description 12px `--text-muted`. Empty state same 12px.

## 24. Rust menu (`src-tauri/src/menu.rs`)

Provide:

```rust
pub fn build_menu<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<tauri::menu::Menu<R>>
```

Menus matching the reference: **File** (New Chat `Ctrl+N` → emit `desktop://new-chat`,
Settings… `Ctrl+,` → emit `desktop://settings`, Quit `Ctrl+Q`), **Edit** (Undo, Redo, —,
Cut, Copy, Paste, Select All — all predefined items so standard shortcuts work), **View**
(Toggle Sidebar `Ctrl+B` → `desktop://toggle-sidebar`, Toggle Panel `Ctrl+Shift+B` →
`desktop://toggle-panel`, Reload `Ctrl+R` → `desktop://reload`), **Help** (About Codex →
`desktop://about`). Use `tauri::menu::{MenuBuilder, SubmenuBuilder, MenuItemBuilder,
PredefinedMenuItem}` and `tauri::Emitter` for events. Keep every id stable and documented
in a comment. Do not edit `lib.rs` — the integrator wires `build_menu` in `setup` and adds
the event listeners. Keep the file warning-free under `cargo check` on Windows.
