# Codex Desktop — UI rebuild spec

Target: match the Codex desktop shell in look and feel — a warm-ivory (`#fcf8f1`) outer
window chrome (`WindowBar` 36px, `IconRail` 52px, `ThreadList` sidebar 266px) framing a
floating pure-white (`#ffffff`) rounded main workspace card (`14px` top-left radius), a
52px top bar, a single centered 700px conversation column, warm light user bubbles
(`#f4f1ea`), a compact tool-row transcript, and a floating pure-white composer fused with
a recessed `#f6f4f1` top project tray. No bordered "debug cards", no bottom status footer,
no dark wireframe look.

Everything below is binding. The light shell uses: warm-ivory outer chrome (`#fcf8f1`),
pure-white working sheet (`#ffffff`), thin 1px warm-stone separators (`#ebe7df` /
`#ece8e0`), 13–15px UI text in `#1a1c1f` / `#524e47` / `#635f57`, warm sand `#f4f1ea` for
the user's own messages, blue `#2164dc` (and soft sky-blue `#e8f4fc` pills) for primary
actions and focus rings, and warm orange `#e07640` (`#f6bd9b` when disabled) for the
circular send button.

## Hard rules for every file

1. No new npm dependencies. React 19 + the existing Tauri API only.
2. Never edit files you do not own. The owner list is in "File ownership". `App.tsx`,
   `src/app.css`, `src/components/Composer.tsx`, `src/store/appStore.ts`,
   `src/components/Transcript.tsx`, `src/styles/tokens.css`, `src/components/icons.tsx`,
   `src/main.tsx`, `src-tauri/src/lib.rs`, `src-tauri/tauri.conf.json`, and
   `src-tauri/capabilities/default.json` belong to the integrator.
3. Styling: CSS file next to the component, imported by the component
   (`import "./foo.css";`). Do **not** use inline styles except for values computed at
   runtime (widths, transforms, anchor coordinates). Read colours from
   `src/styles/tokens.css` variables; do not hard-code hex values except where this spec
   explicitly gives one.
4. Scope every selector with a root class you own (`.window-bar`, `.icon-rail`,
   `.thread-list`, `.top-bar`, `.composer`, …). Never style bare `button`, `input`,
   `header`, `.item` globally.
5. TypeScript strict. No `any` unless the neighbouring protocol type forces it. Keep the
   existing exported prop types of components you rewrite byte-compatible (add optional
   props only).
6. Accessibility is part of "looks finished": every icon-only button needs `aria-label`
   and a `title`; menus/popovers need `role="menu"`/`role="menuitem"` (or listbox/dialog),
   Escape to close, and focus return; hover-only affordances must also appear on
   `:focus-visible`.
7. Keep it robust: never assume a field exists on protocol data. Guard arrays and strings.
8. Do not run the dev server. `pnpm exec tsc --noEmit` is allowed, but expect failures from
   files other agents are writing; only your own file must be clean of obvious type errors.

## Tokens you must use

From `src/styles/tokens.css` (`color-scheme: light`):

| Token | Value | Use |
|---|---|---|
| `--bg` | `#ffffff` | floating main workspace sheet, transcript, chat pane, right panel, file browser |
| `--bg-chrome` | `#fcf8f1` | outer window chrome (`WindowBar`, settings tab rail) |
| `--bg-rail` | `#fcf8f1` | icon rail |
| `--bg-sidebar` | `#fcf8f1` | sidebar (`ThreadList`) |
| `--bg-elevated` | `#ffffff` | composer card, usage limit card, attachment cards, dialogs, sidebar search |
| `--bg-inset` | `#f6f4f1` | recessed project tray, search fields, code blocks, icon plates, dialog inputs |
| `--bg-hover` | `#f2efe9` | row and button hover |
| `--bg-active` | `#e8e4dc` | pressed/active control state |
| `--bg-selected` | `#efece5` | selected thread, active split-view tab, active rail/topbar/tab action item, selected picker/palette row |
| `--bg-overlay` | `#ffffff` | menus, popovers, slash command palette |
| `--bg-backdrop` | `rgba(26, 28, 31, 0.28)` | modal dialog and approval overlay backdrop (paired with `blur(2px)`) |
| `--border` | `#ebe7df` | separators, card borders, popover borders |
| `--border-sheet` | `#ece8e0` | top and left border of the floating main workspace sheet |
| `--border-strong` | `#ded9cf` | stronger borders (active split-view tab, ghost pills, dialog dashed/name rows, search input) |
| `--border-input` | `#d4cfc5` | focused composer border, settings inputs, empty-hero project underline |
| `--text` | `#1a1c1f` | primary ink |
| `--text-secondary` | `#524e47` | body text, labels |
| `--text-muted` | `#635f57` | meta, secondary chrome, placeholders |
| `--text-faint` | `#8f897f` | disabled states, composer placeholder, timestamps |
| `--text-inverse` | `#ffffff` | text/icons on dark or saturated fills |
| `--hero-mark` | `#bababb` | empty transcript hero `CodexMark` |
| `--accent` | `#2164dc` | focus rings, links, Upgrade text, Create project submit |
| `--accent-hover` | `#1b5cd1` | accent hover, unread rail badge background |
| `--accent-soft` | `#e8f4fc` | soft sky-blue primary pill background (`UsageLimitCard`, `RightPanel` hover) |
| `--accent-soft-hover` | `#d8ecfb` | hover state for `--accent-soft` |
| `--user-bubble` | `#f4f1ea` | warm light user message bubble background |
| `--user-bubble-hover` | `#ece7dd` | user bubble hover |
| `--user-bubble-text` | `#1a1c1f` | user message text |
| `--send` | `#e07640` | circular send button |
| `--send-hover` | `#cf6530` | send button hover |
| `--send-disabled` | `#f6bd9b` | disabled send button |
| `--avatar-bg` | `#b85a00` | user avatar badge in `IconRail` |
| `--danger` | `#c9332b` | destructive actions, errors |
| `--warning` | `#9a6105` | approval alert icon, warnings |
| `--success` | `#187a3b` | connected status dot, added diff lines |
| `--banner-warning-*` | `#fef8e7` / `#f0dc9e` / `#7a5308` | warning slim banner bg / border / text |
| `--banner-error-*` | `#fdf2f2` / `#f3c8c8` / `#9e2020` | error slim banner bg / border / text |
| `--banner-fatal-*` | `#fceaea` / `#ebb3b3` / `#8a1616` | fatal slim banner bg / border / text |
| `--windowbar-h` | `36px` | top window bar height |
| `--rail-w` | `52px` | icon rail width |
| `--sidebar-w` | `266px` | sidebar width |
| `--topbar-h` | `52px` | thread `TopBar` and aligned split `TabBar` header height |
| `--tabbar-h` | `44px` | legacy tab strip height token (`TabBar` aligns to `--topbar-h`) |
| `--content-max` | `700px` | conversation column max width |
| `--panel-w` | `300px` | right panel width |
| `--font-ui` | `"Segoe UI Variable Text", "Segoe UI", …` | UI & prose font stack |
| `--font-mono` | `"Cascadia Mono", ui-monospace, …` | monospace stack |
| `--shadow-card` | `0 4px 20px rgba(26, 28, 31, 0.05), 0 1px 3px rgba(26, 28, 31, 0.04)` | floating usage card |
| `--shadow-composer` | `0 4px 18px rgba(26, 28, 31, 0.05), 0 1px 2px rgba(26, 28, 31, 0.03)` | floating composer card |
| `--shadow-menu` | `0 12px 32px rgba(26, 28, 31, 0.11), 0 2px 6px rgba(26, 28, 31, 0.04)` | menus, popovers, palette |
| `--shadow-dialog` | `0 24px 64px rgba(26, 28, 31, 0.16)` | modal dialogs and approval cards |
| radii | `5 / 7 / 10 / 14 / 18 / 999` (`--radius-xs` .. `--radius-pill`) | small controls → bubbles/pills |
| `::selection` | `rgba(33, 100, 220, 0.16)` | text selection highlight |

Type scale: body/UI base `14px/1.5`; window bar & menus `13px`; sidebar brand `17px 700`,
nav/projects `13.5px`, workspaces/chats `13px`, section label `12px 500`; top-bar title
`14px 600`; empty hero heading `28px 450` (`24px` below `860px`); conversation prose
`15px` (`1.55` user bubble, `1.68` agent); composer `14.5px/1.5`; meta `11.5–12px`;
monospace `12–12.5px` (inline code `13px`).

## Icons

`src/components/icons.tsx` exports 68 icons (`IconName`) plus `Icon` and `CodexMark`:

```ts
type IconName =
  | "new-chat" | "chat" | "agent" | "folder" | "folder-plus" | "plus" | "ban"
  | "monitor" | "more" | "plug" | "grid" | "help" | "sliders" | "search"
  | "chevron-down" | "chevron-up" | "chevron-right" | "chevron-left"
  | "panel-left" | "panel-right" | "split" | "expand" | "collapse" | "share" | "copy"
  | "thumb-up" | "thumb-down" | "speaker" | "terminal" | "file" | "documents"
  | "image" | "globe" | "paperclip" | "mic" | "arrow-up" | "stop" | "x"
  | "check" | "alert" | "gear" | "trash" | "archive" | "refresh" | "clock"
  | "code" | "external" | "link" | "file-plus" | "home-filled" | "home" | "pages"
  | "calendar-check" | "history-cycle" | "git-branch" | "filter" | "sparkle"
  | "quota-gauge" | "user" | "shield" | "flask" | "info" | "cursor" | "eye"
  | "window-minimize" | "window-maximize" | "window-close" | "auto-update";

<Icon name="search" size={16} />              // decorative (aria-hidden)
<Icon name="search" size={16} title="Search" /> // labelled (role="img")
<CodexMark size={22} />                         // default 22; 48 in empty transcript hero
```

Icons are drawn on a `24×24` viewBox using `currentColor`, `strokeWidth = 1.7` (rounded
caps/joins), with solid-fill shapes for `stop`, `home-filled`, `sparkle`, `quota-gauge`
(12-dot circular ring), and inner accent dots in `more`, `help`, and `alert`. Size them at
13–18px in chrome and 14–16px in rows. `CodexMark` renders a 6-lobe cloud-scallop ring with
an inner terminal `>` chevron (`strokeWidth={1.65}`).

## Shell layout (integrator-owned, for context)

The main desktop window (`1180×760`, min `760×520`) runs frameless (`"decorations": false`
in `src-tauri/tauri.conf.json`) with window drag and caption permissions
(`core:window:allow-minimize`, `core:window:allow-toggle-maximize`,
`core:window:allow-close`, `core:window:allow-start-dragging` in
`src-tauri/capabilities/default.json`).

```
┌─────────────────────────────────────────────────────────────────────────┐
│ WindowBar 36px (--bg-chrome #fcf8f1: toggle, Back/Fwd, menu, drag, ──▢✕)│
├──────┬──────────┬───────────────────────────────────────────────────────┤
│ rail │ sidebar  │ ╭─ .app-main (--bg #ffffff, top-left radius 14px) ────│
│ 52px │ 266px    │ │ TopBar 52px            │ TabBar 52px     │ Right    │
│      │ (opt)    │ │ (inside .app-chat)     │ (in .app-browser│ Panel    │
│      │          │ ├────────────────────────┤  when split)    │ 300px    │
│      │          │ │ Transcript (700px col) │ FileBrowser     │ (opt)    │
│      │          │ │   or empty hero        │ (split pane,    │          │
│      │          │ │ UsageLimitCard (opt)   │  min 320px)     │          │
│      │          │ │ ProjectBar + Composer  │                 │          │
└──────┴──────────┴─┴────────────────────────┴─────────────────┴──────────┘
```

- `.app-shell` is a full-height flex column on `--bg-chrome` (`#fcf8f1`), stacking
  `WindowBar` above `.app-body` (`flex: 1; display: flex; flex-direction: row`).
- `.app-body` places `IconRail` (`52px`), collapsible `.app-sidebar` (`266px`, `ThreadList`),
  and `.app-main` (floating `#ffffff` sheet with `border-top-left-radius: 14px`, `1px`
  `--border-sheet` top and left borders, `box-shadow: -1px 0 12px rgba(26, 28, 31, 0.025)`,
  and `overflow: hidden`).
- Inside `.app-main`: conditional slim `ErrorBanner` at the top, followed by `.app-workspace`
  (`.app-center` alongside optional `RightPanel`). `.app-center` owns `.app-panes`
  (`.app-chat` beside conditional `.app-browser`, `min-width: 320px`, `260px` at
  `<=860px`). `TopBar` (`52px`) renders as the first child of `.app-chat` (with `border-bottom:
  1px solid var(--border)` when `splitOpen` is true); when `splitOpen` is active,
  `.app-browser` renders `TabBar` (`52px`, `--topbar-h`, `background: var(--bg)`, `border-bottom:
  1px solid var(--border)`) as its first child aligned seamlessly with `TopBar` right at the
  left split boundary. Clicking `Expand preview` sets `splitExpanded` (`hidden` on `.app-chat`,
  `.app-browser--expanded` with `border-left: 0`). Below `1280px`, opening split view
  automatically closes `RightPanel` so the panes fit.
- There is **no** bottom status bar.
- Empty hero (`Transcript.tsx` + `app.css`): when `store.items.length === 0 &&
  store.connection === "ready"`, `.transcript.transcript--empty` vertically centers
  `.transcript-empty` (`padding-bottom: 48px; gap: 14px`): `<CodexMark size={48} />` in
  `var(--hero-mark)` (`#bababb`) above a `28px` (`font-weight: 450`, `letter-spacing: -0.025em`, `24px` at
  `<=860px`) heading reading `What should we work on in <workspaceName>?` (with
  `<workspaceName>` underlined via `text-decoration: underline dotted var(--border-input)`
  at `6px` offset, `1.5px` thickness) or `What should we work on?` when no workspace is set.

## File ownership

| # | Owner files (create/edit only these) |
|---|---|
| 0 | `src/components/chrome/WindowBar.tsx`, `src/components/chrome/window-bar.css` |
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
| 12 | `src/components/composer/ComposerInput.tsx`, `src/components/composer/composer.css`, `src/components/composer/ProjectBar.tsx`, `src/components/composer/ProjectPicker.tsx`, `src/components/composer/project-bar.css` |
| 12c | `src/components/CreateProjectDialog.tsx`, `src/components/create-project.css` |
| 13 | `src/components/panels/ModelPicker.tsx`, `src/components/panels/model-picker.css` |
| 14 | `src/components/panels/PermissionPicker.tsx`, `src/components/panels/permission-picker.css` |
| 15 | `src/components/panels/UsageLimitCard.tsx`, `src/components/panels/usage-limit.css` |
| 16 | `src/components/panels/RightPanel.tsx`, `src/components/panels/right-panel.css`, `src/components/panels/ErrorBanner.tsx`, `src/components/panels/error-banner.css` |
| 17 | `src/components/chrome/TabBar.tsx`, `src/components/chrome/tab-bar.css`, `src/components/panels/FileBrowser.tsx`, `src/components/panels/file-browser.css` |
| 18 | `src/components/SettingsDialog.tsx`, `src/components/settings.css` |
| 19 | `src/components/ApprovalStack.tsx`, `src/components/approval.css` |
| 20 | `src/components/items/ReasoningBlock.tsx`, `src/components/items/PlanBlock.tsx` |
| 21 | `src/components/items/ToolOutputBlock.tsx`, `src/components/items/WebSearchCard.tsx`, `src/components/items/McpToolCard.tsx` |
| 22 | `src/components/items/ImageView.tsx`, `src/components/items/CollabAgentCard.tsx`, `src/components/items/SubAgentRow.tsx` |
| 23 | `src/components/items/SleepRow.tsx`, `src/components/items/HookPrompt.tsx`, `src/components/items/ReviewBanner.tsx`, `src/components/items/CompactionDivider.tsx`, `src/components/items/DynamicToolCard.tsx`, `src/components/items/ImageGenerationCard.tsx`, `src/components/items/UnknownItem.tsx` |
| 24 | `src-tauri/src/menu.rs` only (Rust menu definition; the integrator wires it) |
| 25 | `src/components/composer/SlashCommandPalette.tsx`, `src/components/composer/slash-palette.css` |
| 26 | `src/components/panels/InterfaceModeMenu.tsx`, `src/components/panels/interface-mode-menu.css` (§47), `src/lib/workspaces.ts`, `src/lib/api/workspaces.ts`, `src-tauri/src/projects.rs` |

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
  small?: boolean;        // 12.5px variant used by SubAgentRow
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

### 0. WindowBar (`WindowBar.tsx`)

Props:

```ts
export type WindowBarProps = {
  sidebarOpen: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  rightPanelOpen: boolean;
  splitOpen: boolean;
  onToggleSidebar(): void;
  onGoBack(): void;
  onGoForward(): void;
  onNewChat(): void;
  onOpenSettings(): void;
  onOpenAbout(): void;
  onRestart(): void;
  onToggleRightPanel(): void;
  onToggleSplit(): void;
  onReload(): void;
};
```

36px (`--windowbar-h`) full-width bar, `padding: 0 4px 0 10px`, `gap: 6px`, `z-index: 60`,
`background: var(--bg-chrome)`, `color: var(--text-secondary)`, `user-select: none`,
`data-tauri-drag-region` on the header and drag spacer:

- **Left navigation controls (`.window-bar__controls`)**: `gap: 2px`, three `26×26` icon
  buttons (`radius: --radius-xs`, `--text-muted`, hover/focus `--bg-hover` + `--text`,
  disabled `opacity: 0.45` `--text-faint`):
  - Sidebar toggle (`panel-left` 15px, `aria-pressed={sidebarOpen}`,
    `aria-label="Hide sidebar" | "Show sidebar"`, `title="Toggle sidebar"`).
  - Back (`chevron-left` 14px, `disabled={!canGoBack}`) and Forward (`chevron-right` 14px,
    `disabled={!canGoForward}`), driven by `App`'s visited-thread history stack (capped at
    100 entries, pruned on archive/delete, cleared on restart; requires `connected`).
- **Application menubar (`.window-bar__menubar`, `role="menubar"`, `gap: 1px`)**: four
  triggers (`File`, `Edit`, `View`, `Help`), `padding: 4px 8px`, `13px`, `font-weight: 450`,
  `radius: --radius-xs`, `--text-muted`, hover `--bg-hover` + `--text`, open
  `aria-expanded="true"` `--bg-selected` + `--text`. Roving `tabIndex`, Left/Right/Home/End/
  ArrowDown/ArrowUp/Enter/Space keyboard navigation, hover-switching while a menu is open,
  and capture-phase outside click / Escape / window-blur dismissal.
  - Dropdown `.window-bar__menu`: `position: absolute; top: 100%; left: 0; z-index: 80`,
    `min-width: 212px`, `padding: 4px`, `bg: var(--bg-overlay)`, `border: 1px solid
    var(--border)`, `radius: --radius-md`, `--shadow-menu`. Items `28px`, `--radius-sm`,
    `13px`, shortcut labels `11.5px` `--text-faint`.
  - **File**: `New Chat` (`Ctrl+N`), `Settings…` (`Ctrl+,`), `Restart Engine`, separator,
    `Quit` (`CmdOrCtrl+Q`, calls `desktop_quit` / `desktopQuit()` to shut down cleanly even when
    `Keep in menu bar` is enabled).
  - **Close button (`×`, `aria-label="Close window"`)**: calls `desktop_close_window`, hiding
    to the system tray when `Keep in menu bar` is active or closing the window otherwise.
  - **Edit**: `Undo`, `Redo`, `Cut`, `Copy`, `Paste`, `Select All` — remembers the most
    recent external `focusin` target and dispatches `document.execCommand` with
    `navigator.clipboard` / `setRangeText` fallbacks for editable targets.
  - **View** (`hasChecks`): `Toggle Sidebar` (`Ctrl+B`), `Toggle Right Panel`
    (`Ctrl+Shift+B`), `Toggle Split View`, separator, `Reload` (`Ctrl+R`); checked items
    show a 14px slot with `check` `13px`.
  - **Help**: `Check for Updates…` (when `onCheckForUpdates` provided, opens Auto Update),
    `About Codex` (opens Settings `About` tab).
- **Drag region (`.window-bar__drag`)**: `flex: 1 1 auto; height: 100%`,
  `data-tauri-drag-region`, double-click calls `win.toggleMaximize()`.
- **Windows caption controls (`.window-bar__caption`)**: three `38×32` buttons
  (`radius: --radius-xs`, `--text-secondary`, hover `--bg-hover`, active `--bg-active`):
  - Minimize (`window-minimize` 13px → `win.minimize()`).
  - Maximize / Restore (`window-maximize` 13px, or overlapping-squares `RestoreGlyph` 13px
    when `win.isMaximized()` tracked via `win.onResized`, → `win.toggleMaximize()`).
  - Close (`window-close` 13px → `win.close()`; hover `#e81123` / active `#c50f1f` with
    `#ffffff` foreground). All Tauri window calls catch cleanly in plain browser/test runs.

### 1. IconRail (`IconRail.tsx`)

Props:

```ts
export type RailSectionId =
  | "chat"
  | "plugins"
  | "tasks"
  | "history"
  | "worktrees"
  | "apps";

export type RailView = RailSectionId;

export type IconRailUpdateStatus =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "downloaded"
  | "installing"
  | "error";

export type IconRailProps = {
  active?: RailSectionId | "agent" | "projects" | null;
  splitOpen?: boolean;
  tasksBadgeCount?: number;             // badge on the Tasks item, hidden when 0 (caps at "99+")
  moreMenuActions?: RailMoreActions | null;
  moreActions?: RailMoreActions | null; // fallback alias for moreMenuActions
  onNewChat?(): void;
  onSelect?(id: RailSectionId): void;
  onToggleSplit?(): void;
  onOpenSettings(): void;
  onOpenAutoUpdate?(): void;
  updateAvailable?: boolean;
  updateStatus?: IconRailUpdateStatus;
  updateVersion?: string | null;
  badgeCount?: number;                  // badge on the Chats item, hidden when 0 (caps at "99+")
  initials?: string;                    // default "AS"
  interfaceMode?: InterfaceMode;        // defaults to appearance.interfaceMode; hides Worktrees when "work"
};
```

52px (`--rail-w`) wide, full height, flex column, centred, `padding: 10px 0 14px`,
`gap: 4px`, `background: var(--bg-rail)` (`#fcf8f1`), ultra-subtle right border
(`1px solid color-mix(in srgb, var(--text) 4%, transparent)`). No top logo button (the
`CodexMark` sits in the empty transcript hero instead). Buttons `36×36`, `radius:
--radius-md`, icon `18px`, `--text-muted`; hover/focus-visible `--bg-selected` + `--text`;
active (`aria-current="page"` or `aria-pressed="true"`) `--bg-selected` + `--text`; disabled
`opacity: 0.72` `cursor: default`:

- Top group (`.icon-rail__group`):
  - **Chats**: `home-filled` when `active === "chat"`, else `home` (`aria-label` `"Chats"` or
    `"Chats, <unread> unread"` when `badgeCount > 0`); optional `14px` pill badge
    (`background: var(--accent-hover)`, `--text-inverse`, `10px 600`, `2px` `--bg-rail` ring);
    invokes `onSelect("chat")` or falls back to `onNewChat?.()`.
  - **Workspace files**: `pages`, `aria-pressed={Boolean(splitOpen)}` when `onToggleSplit`
    is provided, toggles split view (`disabled={!onToggleSplit}`).
  - **Plugins** (`plug`): `aria-current="page"` while `active === "plugins"`; toggles
    between `PluginsPage` and the chat (`onSelect("plugins")`).
  - **Tasks** (`calendar-check`): `aria-current="page"` while `active === "tasks"`; toggles
    between `TasksPage` (§30) and the chat (`onSelect("tasks")`); when `tasksBadgeCount > 0`,
    renders a `14px` pill badge (`.icon-rail__badge--tasks`, `background: var(--accent)`,
    `--text-inverse`, `10px 600`, `2px` `--bg-rail` ring, caps at `"99+"`, `aria-hidden="true"`).
  - **History** (`history-cycle`): `aria-current="page"` while `active === "history"`;
    toggles between `HistoryPage` (§30) and the chat (`onSelect("history")`).
  - **More** (`more`): active menu trigger (`aria-haspopup="menu"`,
    `aria-expanded={moreOpen}`, `aria-controls="icon-rail-more-menu"` present only when
    `moreOpen` is `true`) toggling `RailMoreMenu` (§30) anchored to the right of the button
    (also opens via `ArrowDown` / `ArrowUp`, disabled only when both `moreMenuActions` and
    `moreActions` are `null` or omitted).
- Middle group (`.icon-rail__group--mid`, `margin-top: 14px`):
  - **Worktrees** (`git-branch`): `aria-current="page"` while `active === "worktrees"`;
    toggles between `WorktreesPage` (§30) and the chat (`onSelect("worktrees")`; omitted when
    `interfaceMode === "work"`, §47).
  - **Apps** (`grid`): `aria-current="page"` while `active === "apps"`; toggles between
    `AppsPage` (§30) and the chat (`onSelect("apps")`).
- Bottom group (`.icon-rail__group--bottom`, `margin-top: auto`):
  - **Auto update**: `26×26` circular terracotta button (`.icon-rail__update-btn`,
    `background: var(--update-btn-bg)`, `color: var(--update-btn-fg)`, `<Icon name="auto-update" size={14} strokeWidth={1.9} />`,
    `aria-label="Auto update"`), rendered **only when `updateAvailable` is `true`** (hidden
    when up-to-date, idle, or offline), invoking `onOpenAutoUpdate` (or falling back to `onOpenSettings`).
  - **Settings avatar button**: `26×26` circular button (`.icon-rail__avatar`, `margin-top: 6px`,
    `background: var(--avatar-bg)`, `color: var(--text-inverse)`, `10.5px 700` initials,
    `aria-label="Settings"`, calls `onOpenSettings`).

### 2. Sidebar (`ThreadList.tsx`)

Props:

```ts
export interface ThreadListProps {
  threads: Thread[];
  activeThreadId: string | null;
  loading?: boolean;
  onSelect(id: string): void;
  onNew(): void;
  onOpenInSideChat?(id: string): void;
  onRename?(id: string, name: string): void;
  onArchive?(id: string): void;
  onDelete?(id: string): void;
  onRenameProject?(projectKey: string, paths: string[], name: string): void;
  onArchiveProject?(projectKey: string, paths: string[]): void;
  onDeleteProject?(projectKey: string, paths: string[]): void;
  onArchiveWorkspace?(path: string): void;
  onDeleteWorkspace?(path: string): void;
  workspaces?: string[];
  projectInfo?: Record<string, ProjectRef>;
  activeWorkspace?: string | null;
  onActivateWorkspace?(path: string): void;
  onNewChatIn?(path: string): void;
  onNewProject?(): void;
}
```

Whole sidebar column inside `.app-sidebar` (`--sidebar-w` `266px`):

- `padding: 8px 10px 0`, `background: var(--bg-sidebar)` (`#fcf8f1`), `border-right: 0`,
  column.
- Header row (`44px`, `padding: 0 8px 0 10px`): left button (`.thread-list-workspace`,
  `aria-label="Interface mode"`, `title="Switch interface mode"`, `32px` height,
  `padding: 0 6px`, `margin-left: -6px`, radius 8, hover/expanded `--bg-hover`) displays
  **`Codex`** or **`Work`** (`17px 700`, `letter-spacing: -0.02em`) + `chevron-down`
  (`13px` `--text-muted`) and opens `InterfaceModeMenu` (`#interface-mode-menu`, §47;
  also opens via `ArrowDown` / `ArrowUp`); right cluster holds two `28×28` icon buttons
  (`--radius-sm`, `--text-secondary`, hover `--bg-hover` + `--text`, open/pressed
  `--bg-selected` + `--text`): `filter` `16px` (sort menu) and `search` `16px` (toggles
  search row).
- Sort menu (`.thread-list-sort`): `position: absolute; top: 40px; right: 32px`, `168px`,
  `--bg-overlay`, `border: 1px solid var(--border)`, `radius: 12px`, `--shadow-menu`,
  `padding: 4px`. Items `30px` `--radius-sm`: `Search chats…`, then `Newest first` /
  `Oldest first` as `role="menuitemradio"` (checked one is `--text` `font-weight: 500`).
  Persists in `codex.desktop.sort-oldest-first` and orders chats inside a workspace and the
  projects themselves; the active project and inside it the active workspace still come
  first.
- Inline search row (`.thread-list-search`, shown when open): `32px`, `margin: 2px 0 6px`,
  `padding: 0 8px`, `border: 1px solid var(--border-strong)`, `radius: 9px`,
  `background: var(--bg-elevated)`, `:focus-within` border `--accent`; `search` `14px`,
  `13px` input (`placeholder="Search threads…"`), `20×20` clear `x` (`12px`) button. Escape
  clears & closes.
- Nav row (`.thread-list-nav-row`, `32px`, `radius: 8px`, `gap: 8px`, `padding: 0 8px`,
  `13.5px 450`, `--text`, hover `--bg-hover`): `new-chat` `16px` + `New chat`.
- Section header (`.thread-list-section-head`, `28px`, `margin-top: 10px`,
  `padding: 0 8px 0 10px`): `Projects` (`12px 500` `--text-muted`) + `24×24` `plus`
  (`14px`) button (`New project`, calls `onNewProject`).
- `InterfaceModeMenu` (`InterfaceModeMenu.tsx`, `interface-mode-menu.css`, §47): fixed
  popover (`#interface-mode-menu`, `role="menu"`, `aria-label="Interface mode"`) anchored
  to `.thread-list-workspace`, `min-width: 292px`, `max-height: min(420px, calc(100vh - 16px))`,
  `--bg-overlay`, `border: 1px solid var(--border)`, `radius: 14px`, `--shadow-menu`,
  `padding: 6px`. Renders two `role="menuitemradio"` rows (`code` / `documents` icon `15px`,
  `13px` label + `11.5px` subtitle, active row `--bg-selected` + `check` `13px` in
  `--accent`): **`Codex`** and **`Work`**. Escape/Tab return focus to the trigger,
  outside click/scroll/resize dismiss without stealing focus, `ArrowDown`/`ArrowUp`/
  `Home`/`End` move.
- Scope: a **workspace** is the thread `cwd`. The **project** above it is, in order: a
  user-created project claiming the folder, else the nearest ancestor holding a `.git`
  entry (Rust `workspace_projects`, `src-tauri/src/projects.rs`); a folder outside any
  repository is its own project. `App` resolves this once into `projectInfo`. User projects
  live in localStorage (`codex.desktop.projects`, `src/lib/projects.ts`) and only group
  existing folders; hidden/removed folders live in `codex.desktop.hidden-workspaces` so an
  empty archived/deleted workspace never immediately resurrects from `store.cwd` while
  files on disk remain untouched. Picking a workspace in the `Projects` tree (including
  clicking an inactive single-folder project row), Composer `ProjectBar`, or `Create project`
  updates where `New chat` / `thread/start` run, immediately switching an empty non-running
  `"New chat"` (`store.items.length === 0`) to that folder while leaving non-empty open
  transcripts untouched; `"Don’t work in a project"` / `clearWorkspace` clears
  `activeWorkspace` (`Choose a project`) and falls back to the engine's default launch folder
  (`engineDefaultCwd`) rather than staying stuck in the cleared folder.
- Chats are listed **project → workspace → chat**:
  - Project row (`.thread-list-project-row`): `30px`, `13.5px 500` `--text`, `folder` 15,
    `padding: 0 6px 0 7px`, `radius: 8px`, hover/menu-open `--bg-hover`, `.is-active`
    `--bg-selected` (when its sole workspace is active and none of its chats is active). Click
    activates its sole workspace when inactive (and expands if collapsed), otherwise
    folds/unfolds (`codex.desktop.collapsed-projects`); searching expands every project.
    Hover/focus/menu-open reveals `.thread-list-group-actions` (`24×24` `new-chat` button
    when single-folder + `24×24` `more` button `aria-label="Project options for <label>"`
    opening `New chat` / `Rename project` / `Archive project` / `Delete project`).
  - **One folder per project → no workspace row.** `is-sole` collapses the extra workspace
    layer; chats hang under the project row with `padding-left: 28px`, and the project
    row's `24×24` `new-chat` (`14px`) button starts a chat in that folder.
  - Workspace row (multi-folder projects): `30px`, indented `14px`, `folder` 15 +
    `workspaceName` `13px` `--text-secondary`, click makes active (`--text`),
    hover/focus/menu-open reveals `.thread-list-group-actions` (`24×24` `new-chat` +
    `24×24` `more` button `aria-label="Workspace options for <label>"` opening `New chat` /
    `Archive workspace` / `Delete workspace`).
  - Chat rows: `30px`, indented another `18px` under the workspace name. Order: active
    project first, inside it active workspace first, then newest chat activity; ties sort by
    name and empty folders last. Known empty folders still render a row.
- Thread rows: `30px`, `radius: 8px`, `13px`, `--text-secondary`, `padding: 0 10px 0 8px`,
  `gap: 6px`. Hover/focus `--bg-hover` + `--text`; active `--bg-selected` + `--text`. At
  rest, long titles fade-clip with an `82%→100%` horizontal mask; hover/focus/active/
  menu-open apply `padding-right: 38px` and reveal a trailing `24×24` `more` (`16px`)
  button for `Open in side chat` (when `onOpenInSideChat` is provided and
  `thread.id !== activeThreadId`) / `Rename` / `Archive` / `Delete`.
- Row menu (`.thread-list-menu`): fixed `172px` popover, `--bg-overlay`, `border: 1px solid
  var(--border)`, `radius: 12px`, `--shadow-menu`, `padding: 4px`, items `30px 13px`,
  `.is-danger` `--danger` for Delete / Delete project / Delete workspace. Escape/outside-click/
  scroll/resize close; focus returns to trigger (or `New chat` when removing a row/group).
- Inline rename form replaces the row (chat or project): `26px` input, `--bg-elevated`,
  `border: 1px solid var(--accent)`, `radius: 6px`, `13px` (Enter commits, Escape/blur
  cancels).
- Empty/loading/search-empty states: `12.5px` `--text-muted`, `padding: 8px 10px`.
- The list scrolls; the header/nav/section-head stay fixed.

### 3. TopBar (`TopBar.tsx`)

```ts
export type TopBarProps = {
  title: string;
  connected: boolean;
  providerName?: string | null;
  quietTitle?: boolean;
  rightPanelOpen: boolean;
  splitOpen: boolean;
  hideSplitButton?: boolean;
  onToggleRightPanel(): void;
  onToggleSplit(): void;
  onOpenSettings(): void;
  onRestart?(): void;
  onShare?(): void;
  onOpenAbout?(): void;
};
```

52px (`--topbar-h`), `padding: 0 12px 0 20px`, `gap: 8px`, no bottom border at rest (when
`splitOpen` is true, `data-split-open="true"` applies `border-bottom: 1px solid var(--border)`
so it aligns continuously with `TabBar` across the split pane), `background: var(--bg)`
(`#ffffff`). `App` mounts `TopBar` as the first child of `<section className="app-chat">`
with `hideSplitButton={splitOpen}`, so the `Split view` button transfers cleanly to `TabBar`
while split view is open and strictly one `Split view` button renders at any time. A small
`7px` dot before the title indicates connection (`--success` ready, `--danger` dead). When
`quietTitle` is true (e.g., empty `"New chat"` view), `.top-bar__dot--quiet` shrinks the dot
to `6px` at `opacity: 0.45` (kept at `opacity: 1` when disconnected) and hides `<h1
className="top-bar__title">` with `.visually-hidden` so the blank hero surface stays clean
while preserving the accessible heading. Title `14px 600`, truncate, `max-width: 46ch`;
optional `providerName` renders a `11.5px` `--text-muted` pill (`padding: 1px 7px; border:
1px solid var(--border); border-radius: 999px; max-width: 160px`). Right cluster
(`margin-left: auto`, `gap: 2px`): `28×28` icon buttons (`16px` icons, `--radius-sm`,
`--text-muted`, hover `--bg-hover` + `--text`, `aria-pressed="true"` `--bg-selected` +
`--text`): `more`, `share`, `panel-right` (toggles `rightPanelOpen`), and `split` (toggles
`splitOpen` when `!hideSplitButton`). `more` opens a `160px` menu (`--bg-overlay`,
`border: 1px solid var(--border)`, `radius: 12px`, `--shadow-menu`): `Settings`, `Restart`
(enabled whenever `onRestart` is provided, even when `!connected`), and `About Codex` (opens
Settings `About` tab when `onOpenAbout` is provided, disabled when omitted; `SettingsDialog`
/ `SettingsTabs` accept `tabRequestKey?: number` so repeated requests re-select `initialTab`).

### 4. UserMessage

Render every non-text input part as an `AttachmentCard` **above** a right-aligned bubble:

- Wrapper `.user-message`: column, `align-items: flex-end`, `gap: 8px`,
  `max-width: 100%`; attachment cards are left-aligned within the same column
  (`align-self: flex-start`) and cap at `min(420px, 100%)`.
- Bubble `.user-message-bubble`: `max-width: 78%`, `padding: 10px 15px`,
  `border: 1px solid var(--border)`, `border-radius: 18px`, `background: var(--user-bubble)`
  (`#f4f1ea`), `color: var(--user-bubble-text)` (`#1a1c1f`), `font-family: var(--font-ui)`,
  `15px/1.55`, `white-space: pre-wrap`, `overflow-wrap: anywhere`, `dir="auto"`. Use
  `<div>` not `<pre>`.
- Map `image`/`localImage` → kind `image` (name from basename or `"Image"`),
  `skill`/`mention` → `doc` with subtitle `"Skill"`/`"Mention"`, anything else → `other`
  with its type. Derive a stable id: `${part.type}-${index}`. `onOpen` may be omitted — in
  that case `AttachmentCard` does not render the Open control.

### 5. AgentMessage + markdown (`lib/format/markdown.tsx`)

`renderMarkdown(text: string): ReactNode` — safe subset, no `dangerouslySetInnerHTML`:

- Blank-line separated paragraphs.
- Inline: `**bold**`, `*italic*`/`_italic_`, `` `code` `` (mono, `--bg-inset`,
  `border: 1px solid var(--border)`, 2px 5px, `--radius-xs`, 13px), `[label](url)` →
  underlined `--accent` anchor with `target="_blank" rel="noreferrer"` (only
  `http(s)`/`mailto:` are allowed; anything else renders as plain text).
- Block: `-`/`*` bullet lists, `1.` ordered lists, `#`–`###` headings (15/15.5px 600),
  `---` horizontal rule (1px `--border`, 16px vertical margin), fenced ``` blocks
  (mono 12.5px, `--bg-inset`, `border: 1px solid var(--border)`, radius 8, padding 10 12,
  overflow auto).
- Unclosed emphasis/code at the end of a streaming message must render literally, never
  throw.

`AgentMessage` root `.agent-message`: 15px/1.68, `--text`, `max-width` inherited from the
column, padding `2px 0`. Paragraph gap 12px, list padding-left 22px. Streaming cursor: a
2px×16px inline-block bar in `--text-muted` with the `cursor-blink` animation. Memory
citations: 11.5px `--text-muted`, margin-top 8px.

### 6. ActivityGroup

```ts
type ActivityGroupProps = { items: UiItem[]; durationMs: number | null; running: boolean };
```

Header row 28px: `Worked for 2m 20s`-style label (`Worked for {formatDurationAlways(durationMs)}`,
from `src/lib/format/duration`), 13px `--text-muted`, chevron-right 12 that rotates 90°
when open, hover `--bg-hover`, radius `--radius-sm`, `align-self: flex-start`. Right of
the label: nothing when idle; a 6px pulsing dot (12px slot) when `running`. Default open =
`running`; the user can toggle. When closed, render only the header. Children:
`items.map(item => <ThreadItemView item={item.raw} streaming={running} />)` with a left
indent guide: 1px `--border` line at `left: 7px` behind the rows, rows padded
`padding-left: 24px`. Gap between rows 1px. If `durationMs` is null and `!running`, header
reads `Worked` (`Working` while running) and still toggles.

### 7. ToolRow

Root `.tool-row`: `width: 100%`, radius `--radius-sm`, colour `--text-secondary`; 28px min
height, `padding: 0 6px`, `gap: 8px`, `align-items: center`. Icon 15px `--text-muted`.
`verb` 13px `--text-muted`. `label` 13px `--text-secondary`, truncate; `mono` →
`--font-mono` 12.5px. `meta` `margin-left:auto`, 11.5px `--text-faint`. Status dot/colour:
running shimmer text (`--text-muted`), error `--danger`, ok default. Head is a `<button>`
when `detail` exists (full-width, inherit colours, no border/background, hover `--bg-hover`),
otherwise a `<div>`. Expandable rows put a `chevron-right` 12px at the end that rotates when
open. Detail panel: `margin: 4px 0 6px 23px`, bg `--bg-inset`, border 1px `--border`,
radius 8, padding 8 10, max-height 320px, overflow auto; monospace content 12px/1.55
`--text-secondary`. Optional `small` prop sets `12.5px` on `.tool-row__head`.

### 8. CommandCard

Keep the item prop. Render one `ToolRow`: icon `terminal`, `verb="Ran"`, `label` =
command text (mono, truncate at one line; the full command lives in the expanded panel as
a `<pre>`), `meta` = `exit N` (and duration when known), `status` from
`item.status`/`exitCode`. Detail: full command, cwd (12px `--text-muted`, mono, truncated
path), output `<pre>` (ANSI-stripped, keep the 200k truncation logic and the >4k collapse
behaviour by defaulting the row closed), plus the truncation note. Empty output → no detail,
so the row is not expandable.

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
`--text-secondary`. Text column: `name` 13.5px `--text` (truncate, `max-width: 300px`),
`subtitle` 11.5px `--text-muted` (uppercase for extension). When `onOpen`, render a
trailing pill (`padding: 3px 10px`, border 1px `--border-strong`, radius 999, 12px,
`--text-secondary`) labelled `Open` plus `chevron-down` 12 — a plain button (no menu).
When `onRemove`, a 24px `x` button after it. `compact` → min-height 40, icon plate 26, no
subtitle row.

### 11. MessageActions

Row under an agent message: `display:flex; gap: 2px; align-items:center;
margin-top: 6px;`. Five 26×26 icon buttons, 15px icons, `--text-muted`, hover/focus
`--bg-hover` + `--text`: `copy` (writes text via `navigator.clipboard.writeText`, swaps to
`check` for 1.2s), `thumb-up`, `thumb-down` (visual selection only), `speaker`, `more`.
`aria-label`s: Copy, Good response, Bad response, Read aloud, More actions. Keep it
honest: like/dislike/read-aloud do nothing yet (`aria-pressed` for thumbs, `aria-disabled`
for read-aloud/more).

### 12. ComposerInput

`Composer.tsx` owns `{ permissionSlot?, modelSlot?, contextSlot?, busy? }` and wraps
`<SlashCommandPalette />`, `{contextSlot}`, and `<ComposerInput />` inside
`.composer-stack`. Keep `ComposerInputProps`:

```ts
export interface ComposerInputProps {
  disabled?: boolean;
  running?: boolean;
  busy?: boolean;
  placeholder?: string;
  value?: string;
  onChange?(value: string): void;
  onSubmit(value: string): void;
  onStop?(): void;
  permissionSlot?: ReactNode;
  modelSlot?: ReactNode;
  statusSlot?: ReactNode;
  popup?: {
    role?: string;
    expanded?: boolean;
    controls?: string;
    activeDescendant?: string;
  };
}
```

`Composer.tsx` also owns two things outside `ComposerInput`:

- `/compact` (palette category `Session`) calls `compactThread` (`thread/compact/start`,
  `src/lib/api/threads.ts`) for `store.threadId`. It is a no-op while disconnected, without a
  thread, or already compacting; while a turn is running it calls `store.pushError(...)` instead
  of the engine. Failures also go through `store.pushError`. The existing `CompactionDivider`
  renders the resulting `contextCompaction` item.
- A `ContextWindowMeter` pill (`.composer-context`, `12px`, `--text-muted`, passed as
  `statusSlot` so it sits in the toolbar before the model picker) shows `Compacting context…`
  (`role="status"`) until the compaction item/turn arrives (30s cap). Otherwise it resolves the
  active context window from `routerModels` / `provider.contextLength` (`source: "provider"`),
  falling back to `store.usage?.modelContextWindow` (`source: "engine"`, staying hidden when no
  positive window is known): before the first `tokenUsage` arrives on a fresh chat it shows
  `<formatted> context` (e.g. `200k context` or `1M context` via `formatTokens`), and once usage
  arrives it keeps a visually hidden `role="status"` announcement (`NN% of the context window left`)
  and shows `NN% context left` (`contextLeftPercent` in `src/lib/format/tokens.ts`, from
  `usage.last.totalTokens` vs the effective context window). Clicking the pill toggles an
  interactive `Context window` popover (`role="dialog"`, `aria-label="Context window details"`)
  anchored upward above the toolbar with a `progressbar` (`aria-label="Context window usage"`),
  breakdown rows (`Input`, `Output`, `Thread total` when usage exists, plus `Auto-compact` defaulting
  to `85%` used / `~<tokens>` with a `<select aria-label="Auto-compact threshold">` selector for
  `60%`, `70%`, `75%`, `80%`, `85%`, `90%` synced with **Settings → General**, `provider_set_auto_compact_percent`,
  and automatic turn-end compaction when active tokens reach the threshold, plus `Model`), and a
  **Compact context** action button (invoking the same compaction path as `/compact`;
  `aria-disabled="true"` until usage exists or while a turn is running; the popover and button
  unmount while compacting). `Escape` closes the popover and returns focus to the pill, whereas
  outside click or focus loss closes it without forcing focus.

Root `.composer`: `position: relative; z-index: 2` (sits above the recessed `.project-bar`
tray), `width: min(var(--content-max), 100%)`, `margin: 0 auto`, `padding: 14px 14px 10px
16px`, `background: var(--bg-elevated)` (`#ffffff`), `border: 1px solid var(--border)`,
`border-radius: 20px`, `box-shadow: var(--shadow-composer)`, `:focus-within` shifts border
to `var(--border-input)`.

`textarea` (`.composer-textarea`): transparent bg, no border, `padding: 0 2px 10px`,
`14.5px/1.5`, `min-height: 40px`, `max-height: 200px`, `resize: none`, placeholder
`--text-faint`, outline none; keep the existing `ResizeObserver` auto-resize + 60ms IME
grace + Enter/Shift+Enter logic and ARIA `popup` wiring. (`ComposerInput` defaults
`placeholder` to `"Work with Codex"`; `Composer` passes `"Do anything"` or `"Waiting for
engine…"` when disabled.)

Pending attachment strip (rendered above `.composer-textarea` when ≥1 attachment is queued): wraps compact removable attachment chips (image thumbnails or file-type icons, truncated filename, and `×` remove button `aria-label="Remove <name>"`). The composer card also accepts drag-and-drop files (with a subtle drop highlight) and pasted images from the clipboard.

Bottom toolbar (`.composer-toolbar`, `height: 34px`, `margin-top: 2px`, `gap: 8px`,
`align-items: center`):

- Attach: `28×28` pill (`--radius-pill`), borderless transparent, `Icon name="plus"` `17px`,
  `--text-secondary` (hover `--bg-hover` + `--text`, open `--bg-selected`, disabled
  `opacity: 0.85`). `aria-label="Attach"`; opens the upward-anchored `AttachPopover`
  (`--bg-overlay`, `border: 1px solid var(--border)`, `radius: 14px`, `--shadow-menu`)
  offering **Attach from computer…** (invoking native multi-file `pick_files`) and an
  inline workspace file search (`fuzzyFileSearch`) to attach workspace files as `mention`
  or `localImage` parts. `Escape` or outside click closes the popover and returns focus.
- `PermissionPicker` mount point: render `{permissionSlot}`; when absent, render the
  disabled `.composer-permission` ghost button (`height: 26px`, `13px`, `--text-faint`)
  reading `Approve for me`.
- Spacer (`.composer-spacer`, `flex: 1 1 auto`).
- Optional `statusSlot?: ReactNode` before the model.
- Model trigger slot `{modelSlot}` (`.composer-toolbar > .model-picker { flex: 0 1 auto;
  min-width: 0 }` so the model label ellipsizes before fixed buttons overflow in narrow
  split views). When absent, render nothing.
- Mic: `28×28` pill, `Icon name="mic"` `15px`, `--text-secondary` (hover `--bg-hover` +
  `--text`, active listening state highlighted with `--danger` / subtle pulse, disabled
  `opacity: 0.85` when the composer is disabled or busy). The button stays clickable when
  the composer is enabled; clicking when the Web Speech API is unavailable shows the
  inline `"Speech dictation is not supported in this browser."` alert (`role="alert"`).
  `aria-label="Dictate"` at rest and `"Stop dictation"` (`aria-pressed="true"`) while
  recording; uses Web Speech `SpeechRecognition` (`interimResults: true`) to preview
  interim speech and append final transcripts into `Message input`, surfacing permission
  or recognition errors (e.g. `not-allowed`) cleanly without losing the draft.
- Send / Stop (`.composer-send`): `32×32` circle (`--radius-pill`); when
  `running && onStop` → `.composer-send-stop` (`stop` `13px` icon, `background:
  var(--bg-selected)`, `color: var(--text)`, hover `--bg-active`); otherwise `arrow-up`
  `16px` on `var(--send)` (`#e07640`, hover `--send-hover` `#cf6530`), `color:
  var(--text-inverse)`. Enabled when `!disabled && !busy && !running && (text.trim() ||
  attachments.length > 0)`; disabled `background: var(--send-disabled)` (`#f6bd9b`),
  `color: var(--text-inverse)`, `opacity: 1`. `aria-label="Send message"` /
  `"Stop generating"`.

### 12b. ProjectBar + ProjectPicker (`components/composer/`)

Tray `.project-bar` in `contextSlot`: a recessed warm-stone tray fused behind the top edge
of `.composer` (`position: relative; z-index: 1`, `width: min(calc(var(--content-max) -
24px), calc(100% - 24px))`, `margin: 0 auto -14px`, `padding: 8px 16px 20px`, `background:
var(--bg-inset)` `#f6f4f1`, `border: 1px solid color-mix(in srgb, var(--border) 65%,
transparent)`, `border-bottom: 0`, `border-radius: 16px 16px 0 0`, `gap: 16px`). Inside are
two borderless `24px` inline items (`13px` `--text-secondary`, `gap: 6px`):

- `monitor` `14px` + `This computer`
- Project chip (`.project-bar__chip`): `folder` `14px` + active workspace name (`max-width:
  240px` truncated; or `Choose a project` in `--text-muted` when none), plus a `20×20`
  pill `x` `11px` remove button (`Stop working in <name>`, `opacity: 0.45` at rest → `1` on
  chip hover/focus-within, hover `--bg-active`) that clears the project and is hidden when
  no workspace is active.

Chip press opens `ProjectPicker` **upward** (`position: absolute; left: 0; bottom:
calc(100% + 12px)`), `width: 320px`, `max-width: min(320px, calc(100vw - 48px))`,
`max-height: min(360px, calc(100vh - 180px))`, `padding: 6px`, `bg: var(--bg-overlay)`,
`border: 1px solid var(--border)`, `radius: 14px`, `--shadow-menu`:

- Search row (`.project-picker__search`): `height: 32px`, `padding: 0 8px`,
  `margin-bottom: 4px`, `border-bottom: 1px solid var(--border)`, `search` `14px` +
  `<input type="search">` (`13px`, placeholder `Search projects`, autofocused) — filters on
  `name + path`.
- `role="radiogroup"` scrolling list (`max-height: min(320px, 50vh)`) of `min-height: 40px`
  `role="radio"` rows: `folder` `14px`, `13px` name (`--text-secondary`, `--text` when
  checked), `11px` detail (`--text-muted`), `check` `13px` on active; `title` = full path;
  roving `tabIndex`, ↑/↓ moves focus, Escape dismisses and returns focus to chip.
- Separator (`1px` `--border`), then three `34px` actions (`13px`, `14px` icons):
  `plus` **New project**, `folder-plus` **Open folder…**, `ban` **Don’t work in a
  project**.

Outside pointer-down (except the chip), blur outside, window resize, and external scroll
dismiss.

### 12c. CreateProjectDialog (`components/CreateProjectDialog.tsx`)

Native `<dialog>` + `showModal()` like `SettingsDialog`, `440px` (`max-height: min(80vh,
640px)`), bg `--bg-elevated`, `border: 1px solid var(--border)`, radius `--radius-lg`,
`--shadow-dialog`, `::backdrop` in `--bg-backdrop` with `blur(2px)`. Header `48px` with
title `Create project`; body has a name field (`folder` `15px` inside a bordered, inset
row, placeholder `Project name`), the label `Source folders`, one inset row per folder
(name + `11px` path + `x` remove), a dashed **Add a folder on this computer** row with a
trailing `Add` button, and a footer with `Cancel` + primary `Create project` (bg
`--accent`, text `--text-inverse`, enabled only with a name and ≥1 folder). Escape and
Cancel close; Create saves the project and makes its first folder the destination.

### 13. ModelPicker (inline variant)

Keep props exactly (`models, selectedModel, effort, efforts, onSelectModel,
onSelectEffort, disabled`). Trigger (`.model-picker__trigger`): **text only**, no
border/background: `display: inline-flex; gap: 6px; padding: 2px 6px; border-radius: 8px;`
model display name `13px 500` `--text`, effort (`High`/`Medium`) `13px 400`
`--text-muted`. Hover/focus-visible/expanded `--bg-hover`. Disabled → `opacity: 0.65`,
`cursor: default`, popover must not open. `chevron-up` `12px` is `opacity: 0` at rest,
visible on hover/focus-visible/expanded, and rotates `180deg` when expanded.

Popover (`.model-picker__panel`): `bottom: calc(100% + 8px); right: 0`, `width: 280px`,
`max-height: min(420px, 60vh)`, `bg: var(--bg-overlay)`, `border: 1px solid var(--border)`,
`radius: 14px`, `box-shadow: var(--shadow-menu)`, `padding: 6px`. Rows `32px`, `13px`,
`--radius-sm`, hover `--bg-hover`, selected (`aria-checked="true"`) `--bg-selected` +
`--text` + `check` `14px` (selected hover `--bg-active`). Section labels `11px 600`
`--text-muted` uppercase tracking `.04em`, `padding: 8px 8px 4px`. Keep all keyboard
behaviour (arrows, Home/End, Escape, outside click, blur).

### 14. PermissionPicker ("Approve for me")

Keep props (`profiles, selectedId, onSelect, disabled`). Trigger: borderless ghost text
button, `13px`, `--text-muted`, `padding: 2px 8px`, `border-radius: 8px`, `gap: 6px`,
hover/focus-visible/expanded `--bg-hover` + `--text`; `chevron-down` `12px` hidden at rest
(`opacity: 0`), visible on hover/focus-visible/expanded and rotated `180deg` when open.
`disabled` → `opacity: 0.65`.

Popover opens **upward** (`bottom: calc(100% + 8px); left: 0`), `width: 280px`,
`padding: 6px`, `radius: 14px`, `bg: var(--bg-overlay)`, `border: 1px solid var(--border)`,
`box-shadow: var(--shadow-menu)`. Option rows `min-height: 34px`, `padding: 6px 8px`,
`radius: --radius-sm`, with `13px` label (`font-weight: 500` when selected) and `11.5px`
`--text-muted` description; active `--bg-hover`, selected `--bg-selected` + `check` `14px`.
Preserve keyboard navigation, Escape, and focus return.

The engine names its built-in presets with a leading colon (`:read-only`, `:workspace`,
`:danger-full-access`) while the shell registers `desktop-workspace` (`extends = ":workspace"`,
`network.enabled = true`, and safe OS tool-cache writable roots so `codex-web-search`,
`codex-web-fetch`, and local CLI caches work inside `Approve for me`). The picker owns
the English copy: `:read-only` → **Read only**, `desktop-workspace` / `:workspace` →
**Approve for me** (deduplicating `:workspace` when `desktop-workspace` is allowed),
`:danger-full-access` → **Full access**, each with a one-line muted description. Unknown
ids fall back to the humanised id. First-time chats start in **Approve for me**
(`desktop-workspace`, falling back to `:workspace`), while explicit profile picks persist
via `localStorage` (`codex.desktop.defaultPermissionProfile`) across new chats, side chats,
and app restarts (`src/lib/api/permissions.ts`). Switching profiles also pairs
`approvalPolicy` (`"never"` for `:danger-full-access`, `"on-request"` otherwise, retrying
without `approvalPolicy` if managed requirements lock it), and a rejected profile falls
back safely instead of failing the chat.

### 15. UsageLimitCard

Props: `{ resetsAt?: number | null; onDismiss?(): void; onOpenSettings?(): void;
onReset?(): void; onUpgrade?(): void }`. Only rendered by the integrator when the store
says quota is exhausted. In that state `App` suppresses the slim `ErrorBanner` (unless the
engine is dead), so the card is the sole quota surface — no red banner.

Horizontal floating card (`.usage-limit`): `display: flex; flex-direction: row;
align-items: center; justify-content: space-between; gap: 16px` (stacks vertically at
`<=720px`), `width: min(var(--content-max), 100%)`, `margin: 0 auto`, `padding: 15px 18px
15px 20px`, `border: 1px solid var(--border)`, `border-radius: 22px`, `background:
var(--bg-elevated)` (`#ffffff`), `box-shadow: var(--shadow-card)`.

- Left lead cluster (`.usage-limit__lead`, `gap: 14px`): `Icon name="quota-gauge"` `20px`
  in `--text-secondary` + stacked copy (`gap: 2px`): title `You're out of Codex and Work
  usage` (`14px 600` `--text`) and body (`13px` `--text-muted`, `line-height: 1.45`,
  `max-width: 46ch`, `role="status"`): when `resetsAt` is a valid future timestamp (Unix
  seconds, or ms when `>= 1e12`), format dynamically as `Your plan's usage limit is
  expected to reset around <locale date/time>.`; otherwise fall back to `You've reached your
  current usage limit. Check your account or provider settings to continue working.`.
- Right actions row (`.usage-limit__actions`, `gap: 8px`, `height: 34px`, `padding: 0 15px`,
  `radius: --radius-pill`, `13px 600`): renders conditionally only for provided handlers:
  - `Dismiss` / `Reset usage`: ghost pills (`border: 1px solid var(--border-strong)`,
    `background: var(--bg-elevated)`, `color: var(--text)`, hover `--bg-hover`).
  - `Open settings`: ghost pill when `onUpgrade` is present; primary pill (with `Icon
    name="sparkle"` `14px`) when `!onUpgrade`.
  - `Upgrade`: primary pill — soft sky-blue `background: var(--accent-soft)` (`#e8f4fc`),
    `color: var(--accent)` (`#2164dc`), `border: 1px solid transparent`, hover
    `--accent-soft-hover` (`#d8ecfb`) + `--accent-hover`, with leading `Icon
    name="sparkle"` `14px`. All rendered buttons are keyboard focusable.

### 16. RightPanel

Props:

```ts
type PanelEntry = {
  id: string;
  title: string;
  detail?: string;
  path?: string;
  kind?: "file" | "web" | "image";
};
type RightPanelProps = {
  outputs: PanelEntry[];
  sources: PanelEntry[];
  onClose(): void;
  onOpen?(entry: PanelEntry): void;
  onPreview?(entry: PanelEntry): void;
};
```

300px (`--panel-w`), border-left `--border`, column, `padding: 12px 12px 0`, bg `--bg`.
Header row 32px: `Outputs · {n}` 13px 600 + 24px icon button `x`
(`aria-label="Close panel"`). Output rows: 40px, radius `--radius-sm`, gap 8, icon plate
26px (`file`, `border: 1px solid var(--border)`, bg `--bg-inset`), title 12.5px truncate,
detail 11px `--text-muted` truncate. When `onOpen` is provided and an entry has a
non-empty `path` (such as `Outputs` backed by files on disk), clicking the primary
`<button>` row (`hover` / `:focus-visible` `--bg-hover`) invokes `onOpen(entry)` (`open_path`
directly); when `onPreview` is also provided for a `path` entry, render a sibling trailing
`28×28` `--radius-xs` button (`aria-label="Preview <title>"`, `title="Preview <title>"`,
permanently visible with an `eye` `14px` icon in `--text-muted` and hover / `:focus-visible`
`--bg-hover` + `--text`) inside a `.right-panel-row-group` flex row container (`gap: 4px`,
never nested inside the row `<button>`) that invokes `onPreview(entry)` to open the file in
the split-view preview (§29). When `path` is absent (such as `Sources`) or `onOpen` is omitted, render a
non-clickable `<div>` row instead. Empty state: `No outputs yet` 12px `--text-muted` padding
4px 8px 12px. Section `Sources` (13px 600, `margin-top: 18px`, chevron toggle, count 12px
`--text-muted`), rows like outputs with `globe`. Footer `Show all ({n})` / `Show less`
12px `--accent` text button (hover `--accent-soft` + `--accent-hover`), only when a list
is longer than 6. Scroll the body.

### 17. TabBar + FileBrowser

`TabBar` props: `{ tabs: { id: string; title: string }[]; activeTabId: string;
onSelect(id): void; onClose?(id): void; onNewTab(): void; splitOpen?: boolean;
onToggleSplit?(): void; splitExpanded?: boolean; onToggleExpand?(): void }`.

- Mounted as the first child of `<aside className="app-browser">` so it sits directly to the
  right of the split boundary aligned flush with `TopBar` inside `.app-chat`: `52px`
  (`--topbar-h`), `background: var(--bg)`, `border-bottom: 1px solid var(--border)`,
  `padding: 0 12px 0 10px`, `gap: 4px`, `align-items: center`.
- Tab list (`.tab-bar__tabs`) uses `flex: 0 1 auto; min-width: 0` so `+` (`New tab`) sits
  immediately beside open tabs rather than pushed to the far right, while shrinking and
  scrolling horizontally with hidden scrollbars (`gap: 4px`) when many tabs are open.
- Tab (`.tab-bar__tab`): `height: 30px`, `flex: 0 1 240px`, `min-width: 120px; max-width:
  240px`, `border: 1px solid transparent`, `border-radius: 8px`, `13px`, `--text-muted`,
  hover `--bg-hover` + `--text-secondary`. Active tab (`[data-active="true"]`): selected
  pill (`background: var(--bg-selected)`, `border-color: var(--border-strong)`, `color:
  var(--text)`, `font-weight: 500`, no accent underline).
- Close `x` (`12px` inside `22×22`, `aria-label="Close <title>"`) appears on
  hover/focus-within/active (`--bg-selected` on hover) whenever `onClose` is provided.
  New tab: `28×28` icon button (`radius: --radius-sm`) rendering text `+` (`13px`
  `--text-muted`, hover `--bg-hover` + `--text`), `aria-label="New tab"`, appending a
  `"New tab"` launcher tab (opening a file, browser, terminal, or side chat replaces the active
  launcher tab or appends otherwise; closing the last content tab resets to `"New tab"`,
  and closing the last `"New tab"` closes the split pane).
- Trailing header actions (`.tab-bar__actions`, `margin-left: auto; display: flex;
  align-items: center; gap: 2px; flex: 0 0 auto`): rendered when `onToggleExpand` or
  `onToggleSplit` is provided using `28×28` `.tab-bar__action` buttons matching `.top-bar__btn`
  (`--radius-sm`, `--text-muted`, hover/focus `--bg-hover` + `--text`, `aria-pressed="true"`
  `--bg-selected` + `--text`):
  - **Expand preview / Restore split view** (`onToggleExpand`): `expand` `15px` (`aria-label="Expand preview"`) when collapsed, `collapse` `15px` (`aria-label="Restore split view"`, `aria-pressed="true"`) when expanded (`App` hides `.app-chat` and applies `.app-browser--expanded` with `border-left: 0`).
  - **Split view** (`onToggleSplit`): `split` `16px` (`aria-label="Split view"`, `aria-pressed={Boolean(splitOpen)}`), closing split view and resetting `splitExpanded` to `false`.

`FileBrowser` props: `{ cwd: string; suggested: { id: string; name: string; path: string;
kind?: "file" | "image" | "pdf" }[]; isPathDirty?: (path: string) => boolean;
onOpenFile?(path: string, options?: { edit?: boolean }): void; onOpenTerminal?(): void;
onOpenSideChat?(): void; onOpenBrowser?(): void; onOpenGitDiff?(): void;
onPathRenamed?(oldPath: string, newPath: string): void; onPathRemoved?(path: string): void;
interfaceMode?: InterfaceMode }`. It performs fuzzy search
(`fuzzyFileSearch`) and directory browsing (`fs/readDirectory`) over `cwd`:

```ts
import { fuzzyFileSearch, fuzzyPaths, readDirectory } from "../../lib/api/files";
fuzzyFileSearch({ query, roots: [cwd], cancellationToken: token })
```

Debounce 180ms, drop stale responses (compare a ref token), cap 40 results, show
`Searching…` while in flight and `No matches` / `Search failed` / `No workspace folder yet`
appropriately, ignore queries shorter than 2 chars. Layout: flex 1, `padding: 20px 22px`,
column, `gap: 18px`, `background: var(--bg)` (`#ffffff`), overflow auto. Search field `38px`,
`background: var(--bg-inset)` (`#f6f4f1`), `border: 1px solid var(--border)`,
`radius: --radius-md`, icon `search` `16px` `--text-muted` at left, input transparent
`14px`, `:focus-within` border `--accent`. Section labels `13px 600` `--text-secondary`
(`Open`, `Results`, `Workspace files`, `Suggested`), with `Workspace files` header actions
(`New file`, `New folder`, `Refresh workspace files`, §36). Open tiles: row `gap: 10px`;
tile `108×76`, `border: 1px solid var(--border)`, `radius: 12px`, column, centred, `gap: 8px`,
icon `20px` (`terminal` **Terminal**, `chat` **Side chat**, `globe` **Page**, `git-branch`
**Git diff**), label `13px`; **Terminal** (`onOpenTerminal`, hidden when `interfaceMode ===
"work"`, §47), **Side chat** (`onOpenSideChat`, enabled when wired with `title="Open a
parallel conversation in this workspace"` and disabled with `title="Side chat is not wired
to this tab yet."` when omitted), **Page** (`onOpenBrowser`), and **Git diff**
(`onOpenGitDiff`, §35, hidden when `interfaceMode === "work"`, §47) open split-view
Terminal, Side chat (§31), Browser preview, and Git diff tabs (§29) when wired. Directory rows
(`fs/readDirectory`, expandable folders with `aria-expanded`, file rows with
`aria-label={relative}` plus extension badge, and per-row **Rename** / **Delete** controls, §36)
allow navigating and managing workspace folders and files alongside **Suggested** (`38px`,
`radius: --radius-sm`, hover `--bg-hover`, icon `file`/`image` `15px`, name `13px`, path `11px`
`--text-muted` truncate) and **Results** (path relative to `cwd`, icon `file` `15px`);
clicking a file row invokes `onOpenFile(path)` to open the in-app split-view preview (§29),
where `Open externally` forwards to `open_path`.

### 18. SettingsDialog

Keep every prop and the `<dialog>` mechanics (plus optional `onBrowsePlugins?: () => void`
and `onTryPluginPrompt?: (prompt: string) => void` for the `Integrations > Plugins` panel).
Restyle and organize:

- `width: min(940px, calc(100vw - 32px))`, `height: min(84vh, 760px)`, `max-height:
  min(84vh, 760px)`, `bg: var(--bg-elevated)` (`#ffffff`), `border: 1px solid
  var(--border)`, `radius: 16px`, `box-shadow: var(--shadow-dialog)`, `color: var(--text)`.
  `::backdrop`: `background: var(--bg-backdrop)` (`rgba(26, 28, 31, 0.28)`) with
  `-webkit-backdrop-filter: blur(2px); backdrop-filter: blur(2px)`.
- Header `48px`, `padding: 0 16px`, `border-bottom: 1px solid var(--border)`, title
  `14px 600`, close `28×28` `x` (`16px`) icon button.
- Body: two columns — left tab rail `192px` (`136px` below `700px`) on warm chrome
  (`background: var(--bg-chrome)` `#fcf8f1`, `border-right: 1px solid var(--border)`,
  `padding: 8px`, `gap: 2px`), right content `padding: 18px 20px`, `overflow-y: auto`.
  `SettingsTabs` renders three `.settings-tab-group` sections with decorative
  `.settings-tab-group__label` headers (`aria-hidden="true"`, `11px 600`,
  `letter-spacing: 0.03em`, `padding: 6px 10px 4px`, `--text-muted`) and the tab buttons
  inside the vertical `tablist`. Style tabs through `.settings-dialog` scoped selectors:
  `30px` rows, `gap: 8px`, `15px` leading icon, `radius: --radius-sm`, `13px`,
  `--text-secondary`, hover `--bg-hover` + `--text`, active `bg: var(--bg-selected)` +
  `--text` `500`. Pickers inside `.settings-dialog` override popover placement to open
  downward (`top: calc(100% + 8px); bottom: auto`) so the scrolling pane never clips them.
- Content typography: section title `13px 600`, body `12.5px` `--text-secondary`, inline
  `code` `12.5px` `--bg-inset`, `.profile-item` `1px solid var(--border)` `--radius-md`
  `--bg`, `.settings-grid`/`.config-table` scoped here. Inputs `30px`, `bg:
  var(--bg-inset)`, `border: 1px solid var(--border-input)`, `radius: --radius-sm`.
- Keep all class names that `SettingsTabs.tsx` relies on (`settings-tabs`,
  `settings-tablist`, `settings-tab-group`, `settings-tab-group__label`, `settings-tab`,
  `settings-tab-active`, `settings-panel`, `settings-section`) working.
- Delete nothing from behaviour: provider rows, read-only model tab, permission list.
- Tabs (10 total, grouped rail order):
  - **Account**: **Account** (`panels/AccountPanel.tsx`): `.settings-grid` with API key
    (masked `sk-…abcd`, never the full key; the router base URL is deliberately not shown),
    a muted note that the key is stored in plaintext with owner-only permissions, and a
    **Log out** button (`.settings-danger-button`, `--danger` text, 1px `--border-input`).
    Log out → `provider_logout` → webview reload → sign-in gate. With an env-supplied key
    the button is replaced by an explanation.
  - **App**: General, Model, Permissions, Config, Experimental, About.
  - **Integrations**: **Plugins** (`plugins/SettingsPluginsPanel.tsx`; see §26),
    **Web tools** (`web-tools/SettingsWebToolsPanel.tsx`; see §28),
    **Computer use** (`computer-use/SettingsComputerUsePanel.tsx`; see §27).

### 18b. LoginGate (`components/LoginGate.tsx`, `login-gate.css`)

Rendered by `main.tsx` instead of `App` while `provider_status.loggedIn` is false (and skipped when
the command does not exist, i.e. plain `vite`). Full-screen `<main>` on `--bg-chrome`, one centred
`<form class="login-card">` (`max-width: 380px`, frosted: `--bg-elevated` at 82% via `color-mix`,
1px translucent light border, `--radius-xl`, `--shadow-dialog`, `backdrop-filter: blur(24px)
saturate(1.3)`; text stays on a near-opaque surface for AA) over a glass backdrop: a decorative
faux app shell (`.login-backdrop`: sidebar rows, transcript bubbles, composer bar from plain divs
and tokens; `aria-hidden`, `inert`, `pointer-events: none`, hidden sidebar below 720px) under a
full-screen `.login-veil` (`backdrop-filter: blur(20px) saturate(1.2)` + translucent `--bg-chrome`
/ `--accent-soft` tint). `@supports not (backdrop-filter)` falls back to a solid tinted veil and an
opaque card. A `data-tauri-drag-region` strip sits on top. Top to bottom: `CodexMark` tile,
`h1` "Welcome to Codex" (`aria-labelledby`), one subline, a single **API key** field
(`type=password`, `autoComplete=off`, autofocus, placeholder `sk-…`) with an eye toggle button
(`aria-label` "Show API key"/"Hide API key", `aria-pressed`), an inline `role="alert"` error (plain
`--danger` text, `aria-invalid` + `aria-describedby` on the input; invalid key → "The router
rejected this API key. Check it and try again."), a full-width primary **Continue** button
(`--accent`; spinner + "Signing in…", disabled and `aria-busy` while pending), and a muted hint
that the key is stored on this computer in plaintext with owner-only permissions. The router base
URL is an internal constant and is **never displayed** on the gate. The key is cleared from
component state on success. Enter submits; focus rings are `2px solid var(--accent)`; below 440px
the card padding shrinks; `prefers-reduced-motion` disables the entrance animation. Light theme
only (the token set has no dark variant yet).

With a provider, router `/models` discovery extracts `contextLength` (first positive signed 64-bit
integer `1..=i64::MAX` across `context_length`, `context_window`, `max_context_length`,
`max_model_len`, and `input_token_limit`), and the composer `ModelPicker` is built from
`provider_list_models` (label = model id, description `by <owner> · <formatted> context`) and is
enabled when the router lists two or more models. `provider_login` persists `contextLength`
alongside `model` in `desktop-provider.json` (`provider_logout` clears `apiKey`, `model`, and
`contextLength`), so fresh chats immediately show the `ContextWindowMeter` pill (e.g. `200k
context`) from `provider.contextLength` / `routerModels`. CLI `-c model_context_window` /
`model_auto_compact_token_limit` `SessionFlags` apply only when pinned by
`CODEX_DESKTOP_CONTEXT_WINDOW` (`contextFromEnv: true`), whereas normal unpinned router logins clear
global `model_context_window` and `model_auto_compact_token_limit` to `null` at boot via
`config/batchWrite` (`reloadUserConfig: true`, so `SessionConfiguration.model_info_overrides` stays
unset and per-model `context_window` and percentage-derived `auto_compact_token_limit` from
`desktop-router-catalog.json` apply dynamically even across mid-thread model switches); selecting a
model in `ModelPicker` calls `provider_select_model` (persisting only for unpinned file-backed logins)
plus `thread/settings/update` while `provider_set_auto_compact_percent` (default `85%`, configurable
`60%–90%` in `ContextWindowMeter` and **Settings → General**) updates both `desktop-provider.json`
and catalog `auto_compact_token_limit` entries, recalculating the context meter; `AccountPanel`
**Log out** clears those overrides via `config/batchWrite` (`reloadUserConfig: false`) before `provider_logout`.
When spawning `codex app-server` with a router provider, `Hub::start_inner` routes wire requests
through a per-generation localhost `RouterNamespaceBridge` (`src-tauri/src/proxy.rs`, mirrored in
`router_bridge.py`) while keeping `CODEX_PROVIDER_BASE_URL` pointed at the upstream router URL (§52).

### 19. ApprovalStack

Keep the approval request logic and the three actions (deny / allow for session / allow
once). Visual: full-screen `var(--bg-backdrop)` (`rgba(26, 28, 31, 0.28)`) backdrop with
`-webkit-backdrop-filter: blur(2px); backdrop-filter: blur(2px)`, centred stack
`width: min(560px, 100%)`, card `padding: 18px 20px`, `bg: var(--bg-elevated)` (`#ffffff`),
`border: 1px solid var(--border)`, `radius: 16px`, `box-shadow: var(--shadow-dialog)`.
Header `alert` `16px` in `--warning` + title `14px 600`; description `13px`
`--text-secondary`; code/diff blocks mono `12px` on `--bg-inset`, `radius: 8px`,
`max-height: 240px`, `border: 1px solid var(--border)`. Actions row right-aligned, `gap:
8px`, `32px` height pill buttons (`13px`): `Deny` (ghost pill, `border: 1px solid
var(--border-strong)`, `--text-secondary`), `Allow for session` (borderless ghost pill,
`--text-secondary`), `Allow once` (primary dark ink pill: `bg: var(--text)`, `border: 1px
solid var(--text)`, `color: var(--text-inverse)`, `font-weight: 600`). Focus the
least-destructive action on open; Escape denies; keep the existing keyboard/ARIA/blind-diff
behaviour. Interactive `item/tool/requestUserInput`, `item/permissions/requestApproval`, and
`mcpServer/elicitation/request` cards extend this stack (§32); unknown request methods keep
the `Decline and stop turn` fallback.

### 20. ReasoningBlock + PlanBlock

`ReasoningBlock`: collapsed row by default (like a tool row): 13px `--text-muted`,
label `Reasoning`, chevron toggles, expanded content 13.5px `--text-secondary` on a 1px
`--border` left rule with `padding-left: 12px`, max-height 320 scroll. No card chrome.
Streaming → label `Thinking…` with the same shimmer.

`PlanBlock`: same row geometry, label `Plan`, icon `check`, expanded content is an
ordered list 13.5px/1.6, each entry prefixed by a hollow circle; keep item.text raw
splitting by lines.

### 21. ToolOutputBlock + WebSearchCard + McpToolCard

All three become `ToolRow`-based rows (no cards):
- ToolOutputBlock: icon `terminal`, verb `Output`, label = first line / `tool output`,
  mono, detail = full text `<pre>` (ANSI-stripped, guard non-strings, cap 200k like
  CommandCard).
- WebSearchCard: icon `globe`, verb `Searched`, label = query, detail = result list
  (title 13px, url 11.5px `--text-muted`, 6px gaps) or the raw text fallback.
- McpToolCard: icon `plug`, verb `Called`, label = `server.tool`, `meta` = status, detail =
  arguments/result JSON in `<pre>` (stringify safely, catch cycles with a try/catch →
  `String(value)`).

### 22. ImageView + CollabAgentCard + SubAgentRow

- ImageView + ImageLightbox (`components/items/ImageView.tsx`, `components/items/ImageLightbox.tsx`, `components/items/image-view.css`): interactive image thumbnails 180×120, radius 10 (`--radius-md`), border `--border`, object-fit cover, truncated path caption 11.5px `--text-muted` below, row gap 8. Local/relative paths load via `fs/readFile` → magic-byte/extension MIME detection → `Blob` object URL backed by a bounded per-item LRU cache (no `asset://` scheme), retrying when connection reaches `"ready"`; missing/unreadable paths render a non-clickable placeholder. Clicking a loaded thumbnail opens a standalone top-layer `<dialog class="image-lightbox">` portal (`<ImageLightboxHost />`) with Fit / zoom controls (`25%`–`300%`), keyboard `Escape`/`+`/`-`/`0`, `Open in split view`, auto-dismiss when `ApprovalStack` becomes active, and zero `App` re-renders.
- CollabAgentCard: `ToolRow`-style, icon `agent`, verb `Spawned`/`Messaged`/`Waiting for` (`Waited for` when completed)/`Closed`,
  label = resolved sub-agent nickname (`role`) + optional prompt preview (falling back to `sub-agents` for `wait` when receivers are omitted), optional `meta` (model or
  agent count), detail = optional task prompt + agent list (name + status + message) 12.5px.
- SubAgentRow: single 28px line (`small` variant), icon `agent`, 12.5px, `--text-muted`
  label `activity`, agent name `--text-secondary`.

### 23. Small items

All of these must look like transcript *text*, not boxes:
- SleepRow: 12.5px `--text-faint` line `Waiting 3s` with `clock` icon.
- HookPrompt: 13px `--text-secondary` line with `plug` icon + truncated prompt.
- ReviewBanner: 13px `--text-secondary` with `check`/`x` icon and a top/bottom 1px
  `--border` rule, padding 6 0.
- CompactionDivider: centred 11.5px `--text-faint` `Context compacted` between two 1px
  `--border` lines (flex, gap 10).
- DynamicToolCard: `ToolRow` icon `code`, verb `Ran tool`, label = tool name, mono,
  detail = args/output (ANSI-stripped).
- ImageGenerationCard: `ToolRow` icon `image`, verb `Generated`, label = prompt snippet,
  detail = result path/url 12px.
- UnknownItem: 12.5px `--text-faint` line `Unsupported item: <type>` with `alert` icon;
  never throw.

### 25. SlashCommandPalette

Keep the props and keyboard handling from the current file. Restyle: container for the
composer's popover — full width of the composer column (`--content-max`), `bg:
var(--bg-overlay)`, `border: 1px solid var(--border)`, `radius: 14px`,
`box-shadow: var(--shadow-menu)`, `padding: 6px`, `margin-bottom: 6px`. Items `32px`,
`radius: --radius-sm`, hover `--bg-hover`, selected `--bg-selected`; name mono `12.5px`
`--text`; category `11px` `--text-muted`; description `12px` `--text-muted`. Empty state
same `12px`.

### 26. Plugins directory & Settings > Integrations > Plugins (`components/plugins/`)

Plugins live in two places: a full-page **Plugins** directory (`Plugins` in `IconRail`) and an
in-dialog management view inside **Settings > Integrations > Plugins** (`SettingsPluginsPanel`).
Both share `usePlugins`, `PluginLogo`, `PluginDetailView`, `SkillsTab`, `AddMarketplaceDialog`,
`PluginMenu`, and `plugins.css` (tokens only; the single dynamic value is `--plugin-brand`,
validated `#rgb`/`#rrggbb`, inline, feeding `color-mix()` for logos and the hero). Anything
requiring a ChatGPT login — connector/app-only plugins, the `Apps` section or tab, and `Manage ↗`
links — is never rendered in either surface.

- **Standalone full-page directory (`PluginsPage`)**: opened from the `Plugins` IconRail button
  (or `Browse directory` inside Settings). `App` keeps the chat `<main class="app-main">` mounted
  but `hidden` (preserving the composer draft) and renders a second `<main class="app-main
  app-main--plugins" aria-label="Plugins">`. Sidebar `ThreadList` stays visible; picking a
  thread / `New chat` / `Chats` returns to chat, and `Esc` steps detail → list → chat (open
  menus and dialogs consume their own `Esc`). `ErrorBanner` is re-rendered at the top of this
  main so `store.pushError` stays visible.
- **Settings > Integrations > Plugins (`SettingsPluginsPanel`)**: rendered inside
  `SettingsDialog` when `Integrations > Plugins` is active (`active` prop gates initial loading).
  - **Header & sub-tabs**: `Browse directory` (closes Settings and opens the standalone
    `Plugins` directory) and an `Add` dropdown menu (`Browse plugin directory…`, `Add MCP
    server…`, `Add marketplace…`, `Install skill from GitHub…`) — there is no `Refresh` button in
    the Settings header. Below
    it: a `tablist` with four counted sub-tabs — `Plugins <N>`, `MCPs <N>`, `Skills <N>`,
    `Marketplace <N>` (no `Apps` tab) — paired with a search box (`Search plugins`, `Search MCPs`,
    `Search skills`, `Search marketplaces`). Sub-tab accessible names include their count so
    `--role tab --name "Plugins" --exact` continues to target the Settings rail tab.
  - **`Plugins <N>`**: lists **installed** visible plugins only (with an empty state and
    `Browse directory` when none are installed). Each row provides row click (opens inline
    `PluginDetailView`), a warm-orange enable/disable `role="switch"` toggle (`Enable <name>`,
    `config/value/write` with `keyPath` `plugins."<id>".enabled` and `mergeStrategy: "replace"`),
    and a `Details for <name>` chevron button (no `Actions for <name>` menu on Settings rows;
    uninstall lives inside the inline detail view). While inline detail is open inside Settings,
    `Escape` returns to the sub-tab list without closing `SettingsDialog`. `Try now` / hero
    prompts close Settings, seed the composer, and switch to chat.
  - **`MCPs <N>`**: merges `config/read` (`config.mcp_servers`) with `mcpServerStatus/list` so
    disabled servers remain visible when not running. Rows show server status/tools, warm-orange
    enable/disable switches (`config/value/write` → `mcp_servers."<name>".enabled` followed by
    `config/mcpServer/reload`), OAuth sign-in (`mcpServer/oauth/login` + 2s polling), and an
    `Add MCP server…` dialog opened via the header `Add` menu (or empty-state button,
    `config/value/write` → `mcp_servers."<name>"` + `config/mcpServer/reload`).
  - **`Skills <N>`**: reuses `SkillsTab` (scope/category badges, `Filter skills` pills, `Skill
    category` selector, `Install from GitHub…`, search filter, `Enable <name>` switches via
    `skills/config/write`, `SkillDetailDialog`, `InstallSkillDialog`; see §43).
  - **`Marketplace <N>`**: lists marketplaces from `plugin/list` with plugin counts, `Add` →
    `Add marketplace…` (`marketplace/add`), `Update` (`marketplace/upgrade`), and `Remove`
    (`marketplace/remove`, omitted for built-in/reserved marketplaces `openai-api-curated` and
    `openai-curated`).

Data (`lib/api/plugins.ts`, `lib/api/config.ts`, `lib/plugins.ts`, `usePlugins.ts`): `plugin/list`
(+`cwds`), `plugin/read` (per plugin, 6 concurrent, cached until Refresh),
`plugin/install|uninstall`, `skills/list`/`skills/config/write`, `mcpServerStatus/list`,
`mcpServer/oauth/login`, `config/mcpServer/reload`, `marketplace/add|remove|upgrade`, `config/read`,
and `config/value/write` (using `quoteKeySegment` for `plugins."<id>".enabled`,
`mcp_servers."<name>".enabled`, `mcp_servers."<name>"`). Marketplace names are never hard-coded
for display.

- **Directory header**: `h1` Plugins, `searchbox` `Search plugins` (`Search skills` on the Skills
  tab; the query clears when switching tabs), icon button `Refresh plugins` (re-runs `plugin/list`,
  drops the detail cache, forces skills `forceReload`), `Add` menu → `Add marketplace…` dialog
  (git URL / path → `marketplace/add`; an engine error containing "reserved" is rewritten to a
  friendly message) or `Install skill from GitHub…` (`InstallSkillDialog`, §43). Under it:
  `tablist` (`Plugins` | `Skills`) and a `Filter plugins` menu
  (All / Installed / Not installed). There is intentionally no `Manage ↗` link (it points at
  ChatGPT).
- **ChatGPT-bound content is hidden** (no placeholder): a plugin is hidden when its `plugin/read`
  has `apps.length > 0` and no `mcpServers` and no `skills`; plugins are only shown after being
  classified, so a hidden one never flashes. For mixed plugins the `Apps` section is never
  rendered. `installPolicy: NOT_AVAILABLE` is hidden too.
- **Sections** (heuristic; the engine has no popularity data): `Popular` = engine
  `featuredPluginIds` that are visible, else the first 6 plugins in marketplace order; then one
  section per `interface.category` (alphabetical, `Other` last), skipping plugins already in
  Popular. While searching/filtering a single flat `Results` section is shown. Search matches
  name, display name, description, category, developer and keywords.
- **Row**: two-column grid (one column below 640px container width), `40px` rounded logo, bold
  name, muted one-line description; the row button is named after the plugin. Trailing control:
  `Install <name>` (`+`, spinner while installing) or `Actions for <name>` (`⋯`, menu
  `View details` / `Uninstall`).
- **Logo**: `interface.logo ?? composerIcon` read lazily (IntersectionObserver) through
  `fs/readFile` into a `data:` URL, cached per path; otherwise a letter avatar tinted by
  `brandColor`. No remote URL is ever fetched.
- **Detail**: breadcrumb `Plugins › <name>`, header (`56px` logo, name, `By <developer> ·
  <shortDescription>`, `Actions for <name>` menu with Uninstall when installed, primary
  `Install` or `Try now`), hero card (brand gradient) with up to 3 `defaultPrompt` rows, long
  description, `MCP servers` (status from `mcpServerStatus/list`: `Sign-in required` + `Sign in to
  <server>` button → `mcpServer/oauth/login`, link + `Copy link` shown because the shell has no
  external opener, polled every 2s until signed in; muted note that MCP tool calls may be
  unreliable with some providers), `Skills`, `Information` (Capabilities, Developer, Category,
  Version, Website / Privacy Policy / Terms of Service as external-link icons) and fine print.
  `Try now` and the hero rows call `store.seedComposer(prompt)` and switch to chat; `Try now` is
  absent when there is no `defaultPrompt`. There is no `Settings` button (nothing to configure).
- **Skills tab**: `role="group" aria-label="Filter skills"` toggle buttons (`All`, `Installed (<N>)`,
  `OpenAI Curated (39)`), `Skill category` `<select>`, `Install from GitHub…` button, installed
  rows (name, scope badge `User`/`Project`/`System`/`Admin`, category badge, description,
  `Inspect <displayName>`, `Try <displayName>`, `Uninstall <displayName>`, `role="switch"`
  `Enable <name>` → `skills/config/write`, reload), bundled curated skill cards, search filter,
  and empty state (see §43).
- **Accessible-name notes**: in the standalone directory, the breadcrumb button and the IconRail
  button are both named `Plugins` (use `--nth`). In `SettingsDialog`, the `Integrations > Plugins`
  rail tab has exact name `Plugins` while sub-tabs include counts (`Plugins <N>`, `MCPs <N>`,
  `Skills <N>`, `Marketplace <N>`), so `--role tab --name "Plugins" --exact` selects the Settings
  rail tab. Labels deliberately avoid the word `More`, so `More --nth 1` is unaffected.

## 24. Rust menu (`src-tauri/src/menu.rs`)

Provide:

```rust
pub fn build_menu<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<tauri::menu::Menu<R>>
```

Menus: **File** (New Chat `CmdOrCtrl+N` → emit `desktop://new-chat`, Settings… `CmdOrCtrl+,`
→ emit `desktop://settings`, Quit `CmdOrCtrl+Q`), **Edit** (Undo, Redo, —, Cut, Copy,
Paste, Select All — all predefined items so standard shortcuts work), **View** (Toggle
Sidebar `CmdOrCtrl+B` → `desktop://toggle-sidebar`, Toggle Panel `CmdOrCtrl+Shift+B` →
`desktop://toggle-panel`, Reload `CmdOrCtrl+R` → `desktop://reload`), **Help** (Check for Updates…
→ `desktop://check-updates`, About Codex → `desktop://about`). Use `tauri::menu::{MenuBuilder, SubmenuBuilder, MenuItemBuilder,
PredefinedMenuItem}` and `tauri::Emitter` for events. Keep every id stable and documented
in a comment. Do not edit `lib.rs` — the integrator wires `build_menu` in `setup` and adds
the event listeners. Keep the file warning-free under `cargo check` on Windows.

### 27. Settings > Integrations > Computer use (`components/computer-use/`)

Rendered inside `SettingsDialog` when `Integrations > Computer use` (`SettingsTabs` key
`"computer-use"`, `cursor` icon) is active (`active` prop gates loading; `codexHome` supplies
the `$CODEX_HOME` root from `initialize`). Styled exclusively with `tokens.css` variables in
`computer-use.css` scoped under `.computer-use` / `.computer-use-*` / `.computer-use-dialog__*`.

- **Data & host filesystem persistence (`lib/api/config.ts`, `lib/api/files.ts`, `lib/computerUse.ts`)**:
  - Reads `config/read` (`config.desktop.computerUse`, plus optional read-only merge from engine
    `config.computer_use`) and `configRequirements/read` (top-level
    `requirements.allowBrowserAndComputerUse === false` locks Computer use with `"Disabled by
    managed requirements."`) and persists allowlist/settings updates with `config/value/write`
    (`keyPath: "desktop.computerUse"`, `mergeStrategy: "replace"`) alongside
    `$CODEX_HOME/computer-use/policy.json`.
  - Manages runtime helper, extension, and skill files inside `$CODEX_HOME` via
    `fs/readFile`, `fs/createDirectory`, `fs/writeFile` (`dataBase64`), `fs/getMetadata`, and
    `fs/remove` (no paths outside `$CODEX_HOME` are touched), and runs `browser_ctl.py` via
    `command/exec` for live browser bridge probes:
    - `$CODEX_HOME/computer-use/policy.json`
    - `$CODEX_HOME/computer-use/extensions/{chrome,edge}/{manifest.json,background.js,content.js,bridge-token.json,README.md}`
      (`Codex Browser Bridge` v0.2.0 with MV3 `"alarms"` permission + `chrome.alarms`
      service-worker keepalive and dedicated localhost bridge ports: `18971` for Google Chrome,
      `18972` for Microsoft Edge; any existing `v0.1.0` installation is auto-upgraded to `v0.2.0`
      on load/enable while preserving the existing `token` in `bridge-token.json`).
    - `$CODEX_HOME/computer-use/bin/{browser_ctl.py,excel_helper.py,word_helper.py,computer_use_helper.py}`
    - `$CODEX_HOME/skills/{codex-browser-use,codex-excel-control,codex-word-control,codex-computer-use}/SKILL.md`
      (with YAML frontmatter `name:` / `description:`, so installed skills appear in
      `skills/list` and **Settings > Plugins > Skills** with `scope: "user"`).
- **Always-allowed apps section**:
  - Lists apps configured under `desktop.computerUse` (`None yet` empty state when empty).
  - Provides an `Add app` control opening `AddAllowedAppDialog` (`"Add allowed app"`, fields
    `"Application name"` and `"Executable or bundle ID"`, buttons `"Cancel"` and `"Add application"`;
    rejects empty fields or NUL/newlines). `addAllowedApp` deduplicates and updates existing
    entries case-insensitively by `identifier`, ensures
    `$CODEX_HOME/computer-use/bin/computer_use_helper.py` and
    `$CODEX_HOME/skills/codex-computer-use/SKILL.md`, and persists via `config/value/write`
    (`desktop.computerUse`) + `policy.json`.
  - Each row renders `Remove <name>`, persisting removal immediately and disabling
    `codex-computer-use` (`skills/config/write`) when `anyAppEnabled` is false and no allowed apps
    remain.
- **Control section**:
  - Lists desktop and browser control targets: **Google Chrome** (`Install Google Chrome extension`
    or `Manage Google Chrome extension` + `Enable Google Chrome`), **Microsoft Edge** (`Install
    Microsoft Edge extension` or `Manage Microsoft Edge extension` + `Enable Microsoft Edge`),
    **Microsoft Excel** (`Enable Microsoft Excel`), **Microsoft Word** (`Enable Microsoft Word`),
    and **Any App** (`Enable Any App`).
  - Browser extension installation state and manifest version (`v0.1.0` → `v0.2.0` auto-upgrade
    preserving `bridge-token.json`'s `token`) are read from
    `$CODEX_HOME/computer-use/extensions/{chrome,edge}/manifest.json` (`fs/getMetadata` /
    `fs/readFile`), while enablement flags come from `config.desktop.computerUse`. After a live
    connection check succeeds, the browser row status displays `Browser extension connected · <N>
    open tabs` (green dot); otherwise it displays `Browser extension installed` or `Browser
    extension not installed`. Installing/toggling writes the corresponding extension/helper/skill
    files, persists `desktop.computerUse` + `policy.json`, reloads skills (`skills/list`
    `forceReload: true`), and updates `skills/config/write`.
- **`ManageExtensionDialog`**:
  - Native modal `<dialog>` (`showModal()`, title `"Google Chrome extension"` / `"Microsoft Edge
    extension"`) opened via `Manage Google Chrome extension` / `Manage Microsoft Edge extension`.
  - Shows a **Browser connection** status section with a **Test connection** action (invoking
    `browser_ctl.py` over `command/exec` against localhost port `18971` for Chrome or `18972` for
    Edge), displaying an amber unloaded/timeout state on `exitCode 3` or green `Connected to
    <Browser> · <N> open tabs` when connected.
  - Shows the **Extension folder** path with `Copy path` and `Open guide` (opens `README.md`
    inside `extensionDir` via `openPath`), **Load unpacked** steps (`chrome://extensions` /
    `edge://extensions` + `Copy URL`, **Developer mode**, **Load unpacked**), `Uninstall
    extension`, and `Done`.
  - Pressing `Escape`, clicking `Done`, or clicking the dialog backdrop remains **non-blocking
    while testing** (`stopPropagation()`, closing **only** `ManageExtensionDialog` while keeping
    `SettingsDialog` open and ignoring stale probe results); only **Uninstall extension** blocks
    dismissal while `fs/remove` runs.
  - **Uninstall extension** calls `fs/remove` (`recursive: true, force: true`) to delete **only**
    `$CODEX_HOME/computer-use/extensions/<browser>` and persists `desktop.computerUse` +
    `policy.json`; `$CODEX_HOME/computer-use/bin/browser_ctl.py` and
    `$CODEX_HOME/skills/codex-browser-use/SKILL.md` remain on disk, and when neither Chrome nor
    Edge remains installed+enabled, `skills/config/write` sets `codex-browser-use` `enabled:
    false` (so it stays listed in **Settings > Plugins > Skills** switched OFF).

### 28. Settings > Integrations > Web tools & 9Router Web Search / Web Fetch (`components/web-tools/`)

Rendered inside `SettingsDialog` when `Integrations > Web tools` (`SettingsTabs` key
`"web-tools"`, `globe` icon) is active (`active` prop gates loading; `codexHome` supplies
the `$CODEX_HOME` root from `initialize`). Styled exclusively with `tokens.css` variables in
`web-tools.css` scoped under `.web-tools` / `.web-tools-*`. The router base URL and API key
are **never displayed** in this panel.

- **Auto-install on router-authenticated boot (`lib/webTools.ts`)**:
  - When a router provider is active (e.g. `provider` present after login gate sign-in),
    desktop boot automatically ensures three files inside `$CODEX_HOME` via `fs/createDirectory`
    and `fs/writeFile` (`dataBase64`), leaving non-router / non-gate baseline launches untouched
    (preserving baseline `Skills 3`):
    - `$CODEX_HOME/web-tools/bin/web_tools.py` — self-contained Python CLI (`models`, `search`,
      `fetch`) reading `CODEX_PROVIDER_BASE_URL` and the key from `CODEX_PROVIDER_API_KEY_ENV`
      (defaulting to `CODEX_PROVIDER_API_KEY`), auto-discovering `webSearch` (`search-combo` /
      first available) and `webFetch` (`fetch-combo` / first available) models via
      `GET {base}/models/web`, invoking `POST {base}/search` and `POST {base}/web/fetch`, and
      never printing or logging the API key.
    - `$CODEX_HOME/skills/codex-web-search/SKILL.md` — user-scoped skill (`scope: "user"`)
      instructing the agent to run `web_tools.py search`.
    - `$CODEX_HOME/skills/codex-web-fetch/SKILL.md` — user-scoped skill (`scope: "user"`)
      instructing the agent to run `web_tools.py fetch`.
- **Provider discovery (`provider_list_web_models`)**:
  - Queries `GET {base}/models/web` through the Rust/bridge command `provider_list_web_models`
    (key passed to `curl` on stdin via `-K -`, never in argv; accepts an empty `data: []` array
    without error) and groups returned models by `kind` (`"webSearch"` and `"webFetch"`).
  - The engine environment exports `CODEX_PROVIDER_BASE_URL` and `CODEX_PROVIDER_API_KEY_ENV`
    alongside `CODEX_PROVIDER_API_KEY` when a router provider is active, so `web_tools.py`
    invoked by the agent authenticates against the active router seamlessly.
- **Panel layout & controls (`SettingsWebToolsPanel.tsx`)**:
  - Header with title **Web tools**, muted description, and a **Refresh** button that re-queries
    `provider_list_web_models` and reloads `skills/list`.
  - Two tool rows — **Web search** (`Enable Web search` `role="switch"`) and **Web fetch**
    (`Enable Web fetch` `role="switch"`) — each displaying discovered provider chips from
    `/models/web` (e.g. `search-combo`, `tavily/search` for Web search; `fetch-combo`,
    `jina-reader/fetch` for Web fetch) or an empty-provider note when none are configured.
  - Toggling either switch persists via `skills/config/write` on the corresponding installed
    skill (`codex-web-search` / `codex-web-fetch`) and stays bidirectionally synced with
    **Settings > Integrations > Plugins > Skills**.

### 29. Split-View Sidebar Previews, Browser Preview & Integrated Terminal

The split-view pane (`<aside className="app-browser" aria-label="Workspace preview">`) hosts
switchable **New tab** (`FileBrowser` launcher), **File preview** (`DOCX`, `PDF`, `PPTX`,
`XLSX`/CSV/TSV, `Markdown`, `Code`, `Image`), **Git diff** (§35), **Side chat** (§31),
**Browser preview**, and **Integrated Terminal** tabs alongside the conversation column. Styled
exclusively with `tokens.css` variables (light shell surfaces `--bg`, `--bg-chrome`,
`--bg-inset`, `--border`, `--text`, `--accent`; zero dark wireframe styling).

- **Installed packages (`desktop-tauri/package.json`)**:
  - `@xterm/xterm@6.0.0` (paired with `@xterm/addon-fit@0.11.0`) for the interactive PTY
    terminal emulator.
  - `pdfjs-dist@6.5.438` for client-side PDF canvas and accessible page text rendering
    (local bundled worker asset `pdf.worker.min.mjs?url` via `pdfjs-dist/legacy/build/pdf.mjs`,
    never a remote CDN script).
  - `fflate@0.8.4` for pure-JS ZIP extraction of OOXML archives (`DOCX`, `PPTX`, `XLSX`).
  - `highlight.js@11.12.0` for syntax highlighting source code and raw markdown views (mapped
    to light-mode `tokens.css`-aligned classes; never injects unescaped HTML or scripts).
- **Split-view tabs & workspace discovery (`TabBar`, `FileBrowser`, `RightPanel`)**:
  - Toggling `Workspace files` (`IconRail` `pages`) or `Split view` (`TopBar` `split` when
    closed, `TabBar` `split` when open) opens `.app-browser` (`min-width: 320px`, `260px` at
    `<=860px`; below `1280px`, opening split view closes `RightPanel`). `TopBar` stays inside
    `.app-chat` with a `1px solid var(--border)` bottom rule while `splitOpen` is true, and
    `TabBar` mounts as the first child inside `.app-browser` (`52px` `--topbar-h`, aligned
    flush across the split boundary) with trailing **Expand preview** / **Restore split view**
    (hiding `.app-chat` and applying `.app-browser--expanded`) and **Split view** controls.
  - `TabBar` switches between `New tab` launcher tabs and opened preview, git diff, browser,
    terminal, or side chat tabs; `New tab` (`+`) appends a `"New tab"` launcher tab, opening a
    file/git-diff/browser/terminal/side chat replaces an active launcher tab or appends
    otherwise, and every tab exposes `Close <title>` (closing the last content tab resets to
    `"New tab"`, and closing the last `"New tab"` closes the split pane and resets
    `splitExpanded`).
  - `FileBrowser` combines fuzzy search (`fuzzyFileSearch`), live directory browsing
    (`Workspace files` via `fs/readDirectory`, expandable folders with `aria-expanded`, file
    rows with `aria-label={relative}`, and workspace CRUD controls §36), **Suggested** recent
    files, and the **Open** launch tiles (**Terminal** → `Terminal` tab, **Side chat** →
    `Side chat` tab (§31), **Page** → `Browser` tab, **Git diff** → `Git diff` tab (§35)).
  - Clicking a file row in `FileBrowser` opens an in-app preview tab resolved by file
    extension; in `RightPanel`, clicking a file row under `Outputs` still invokes `open_path`
    directly, while its sibling `Preview <title>` button opens the file inside the split-view
    preview pane.
- **Common preview chrome & host file access (`fs/readFile`, `fs/getMetadata`)**:
  - File contents are read from the sidecar engine as base64 bytes via `fs/readFile` (and
    checked via `fs/getMetadata`) without adding custom Rust file-read IPC commands.
  - Every `FilePreviewPane` (`aria-label="File preview: <fileName>"`) renders a header bar
    (`padding: 10px 14px`, `border-bottom: 1px solid var(--border)`, `--bg-chrome`)
    containing the file title, relative path subtitle, optional **Preview in Browser** button
    (on `.html`/`.htm` files), **Reload preview**, and **Open externally** (calling
    `open_path(path, cwd)`, remaining mounted across loading, error, and ready states); tab
    closure lives in `TabBar` (`Close <title>`). Loading states use `role="status"`
    (`.preview-state`), read/decode/render error fallbacks render a centered
    `.preview-state__card` with `role="alert"` (`--bg-elevated`, `1px solid var(--border)`,
    `--radius-lg`, `--shadow-card`) while the header **Open externally** control remains
    mounted, and oversized/unsupported-binary `.preview-state__card` fallbacks additionally
    offer an inline **Open externally** button.
- **Document & code viewers**:
  - **Code / Text (`CodePreview`, `aria-label="Code preview"`)**: uses `highlight.js@11.12.0`
    over `--bg` / `--bg-inset` with line numbers (`--text-faint`, non-selectable), `<language>`
    badge, `<N> lines` meta, **Wrap lines** (`aria-pressed`), and **Copy code** (`Copy` /
    `Copied` via `navigator.clipboard.writeText`).
  - **Markdown (`MarkdownPreview`, `aria-label="Markdown preview"`)** (`.md`, `.markdown`,
    `.mdx`): reuses the safe React markdown renderer (`src/lib/format/markdown.tsx`, zero
    `dangerouslySetInnerHTML`) inside a comfortable reading column with **Preview** /
    **Source** (`aria-pressed`) toggle (`highlight.js` when viewing `Source`) and **Copy
    markdown** (`Copy` / `Copied`).
  - **PDF (`PdfPreview`, `aria-label="PDF preview"`)** (`.pdf`): loads `Uint8Array` bytes
    via `pdfjs-dist@6.5.438`, renders each page onto a `<canvas>` plus `.visually-hidden`
    `[aria-label="PDF page text"]` paragraphs, and provides **Previous page**,
    `Page <n> of <total>` status, **Next page**, **Zoom out** (`-`), **Reset zoom**
    (`<zoomPercent>%`), and **Zoom in** (`+`) controls.
  - **DOCX (`DocxPreview`, `aria-label="DOCX preview"`)** (`.docx`): unpacks OOXML entries via
    `fflate@0.8.4` and parses `word/document.xml` (plus `_rels` / `styles.xml` /
    `numbering.xml`) with `DOMParser` (`application/xml`), rendering headings, paragraphs,
    inline runs, lists, tables, embedded images, and safe `http(s)`/`mailto:` links onto a
    white paper frame (`--bg`, `--border`).
  - **PPTX (`PptxPreview`, `aria-label="PPTX preview"`)** (`.pptx`): unpacks via `fflate@0.8.4`
    and parses `ppt/presentation.xml`, ordered `ppt/slides/slide*.xml`, and speaker notes
    (`ppt/notesSlides/notesSlide*.xml`) with `DOMParser`; displays a framed `16:9`
    `article[aria-label="Slide <n>"]` card with text boxes, lists, tables, optional **Speaker
    notes**, **Previous slide**, `Slide <n> of <total>`, **Next slide**, slide pills
    (`aria-label="Slide selector"`), and `ArrowLeft`/`ArrowRight` keyboard navigation.
  - **XLSX / CSV / TSV (`XlsxPreview`, `aria-label="XLSX preview"`)** (`.xlsx`, `.csv`,
    `.tsv`): unpacks `.xlsx` via `fflate@0.8.4` and parses `xl/workbook.xml`,
    `xl/_rels/workbook.xml.rels`, `xl/sharedStrings.xml`, and `xl/worksheets/sheet*.xml` via
    `DOMParser`; provides sheet tabs (`role="tablist" aria-label="Workbook sheets"`),
    `Filter rows` searchbox, **Copy CSV**, and a sticky-header cell grid (`<table>`,
    `--bg-inset` `A..` column / `1..` row headers, `1px solid var(--border)` gridlines, capped
    at 500 rows × 50 columns).
  - **Image**: decodes base64 bytes into a Blob URL rendered cleanly in the preview frame.
- **Browser preview (`BrowserPreviewPane`)**:
  - `role="region"` (`aria-label="Browser preview"`) with a navigation bar (**Browser back**,
    **Browser forward**, **Reload page**, `textbox` `"Page URL"`, **Navigate** (`Go`) / submit
    on Enter, **Open externally**) and quick-URL empty-state pills (`http://localhost:3000`,
    `http://localhost:5173`, `http://localhost:8080`) above `<iframe title="Browser preview
    frame">`.
  - Strictly permits external `http://` and `https://` URLs (plus local HTML preview opened
    from `FilePreviewPane`'s **Preview in Browser**); schemes such as `javascript:`, `data:`,
    `file:`, malformed URLs, or same-origin Vite dev URLs are blocked client-side with an
    inline `role="alert"` message (`"Only external http:// and https:// URLs can be
    previewed."`) and never assigned to `iframe.src`.
- **Integrated Terminal (`TerminalPane`, `@xterm/xterm@6.0.0`)**:
  - `<section aria-label="Terminal">` embedding `@xterm/xterm@6.0.0` +
    `@xterm/addon-fit@0.11.0` with `screenReaderMode: true`, a warm-light theme
    (`background: --bg-inset` `#f6f4f1`, foreground `--text`, cursor `--accent`, readable
    light-mode ANSI palette), helper input `aria-label="Terminal input"`, click-to-focus on
    the terminal host, status (`role="status"` `Connecting…` / `Running` / `Exited (<code>)`
    / `Disconnected`), and toolbar controls (**Clear terminal**, **Restart terminal**, **Kill
    terminal**).
  - Spawns a PTY shell in the active workspace via `command/exec` (`{ command, cwd, processId,
    tty: true, disableTimeout: true, disableOutputCap: true, sandboxPolicy: { type:
    "dangerFullAccess" }, size: { rows, cols } }`), streams base64 chunks from
    `command/exec/outputDelta` into `Terminal.write`, forwards `Terminal.onData` UTF-8 bytes via
    `command/exec/write`, syncs container size via `ResizeObserver` + `FitAddon.fit()` →
    `command/exec/resize`, and invokes `command/exec/terminate` when killed, restarted, or
    when the terminal tab closes.

### 30. IconRail Pages & More Menu (`TasksPage`, `HistoryPage`, `WorktreesPage`, `AppsPage`, `RailMoreMenu`)

The four full-page views under `components/rail/` share `rail-pages.css` (`.rail-page`,
`.rail-scroll` `max-width: 920px`, `tokens.css` variables only) and render inside
`<main className="app-main app-main--<view>">` while the chat `<main>` stays mounted with
`hidden={view !== "chat"}` (preserving composer drafts). `ErrorBanner` stays visible above the
page, `ThreadList` remains accessible in the sidebar, and `Escape` steps open `<dialog>` →
non-empty search box → `onExit()` back to chat.

- **`TasksPage` (`components/rail/TasksPage.tsx`, `lib/scheduledTasks.ts`, `lib/api/tasks.ts`)**:
  - Header `h1` `"Tasks"`, `searchbox` `"Search tasks"`, and `"New automation"` button opening the
    `"New automation"` `<dialog>` (`Automation name`, `Prompt`, `Workspace`, `Schedule`:
    `manual` / `15m` / `hourly` / `daily`, `Enabled`).
  - Three tabs under `tablist` `"Tasks sections"`:
    - **Automations**: localStorage-persisted (`codex.desktop.automations.v1`) scheduled prompts
      with `Enable <name>` switches, `Run <name> now`, `Open last run`, and `Delete <name>`.
    - **Thread goals**: reads, creates/updates, pauses/resumes, and clears thread goals via
      `thread/goal/get`, `thread/goal/set`, and `thread/goal/clear` (degrading gracefully on
      JSON-RPC `-32601`), with `Target thread`, `Goal status` (`active` / `paused` /
      `complete`), `Goal objective`, `Token budget`, `Pause`/`Resume`, `Clear goal for <title>`,
      and `Open chat`.
    - **Background processes**: queries running background terminals across recent threads via
      `thread/backgroundTerminals/list`, exposing `Refresh processes`, `Clean finished`
      (`thread/backgroundTerminals/clean`), `Open chat`, and `Terminate`
      (`thread/backgroundTerminals/terminate`).
- **`HistoryPage` (`components/rail/HistoryPage.tsx`, `lib/api/threads.ts`)**:
  - Header `h1` `"History"`, `searchbox` `"Search conversation history"`, `"Filter by workspace"`
    select, `"Refresh history"`, and counted status tabs (`All <N>`, `Active <N>`,
    `Archived <N>`).
  - Loads active and archived threads (`thread/list`) into recency buckets (`Today`, `Yesterday`,
    `Previous 7 days`, `Older`), and debounces (150ms) full-text queries to `thread/search`
    (with substring fallback on `-32601`), rendering matched `snippet`s.
  - Card actions: `Open <title>` (unarchiving archived threads first), `Side chat`
    (`Open <title> in side chat`, when `onOpenInSideChat` is provided and
    `entry.thread.id !== activeThreadId`, unarchiving archived threads first), `Fork <title>`
    (`thread/fork`), `Archive <title>` (`thread/archive`), `Restore <title>`
    (`thread/unarchive`), and `Delete <title>` (`thread/delete`).
- **`WorktreesPage` (`components/rail/WorktreesPage.tsx`, `lib/api/worktrees.ts`)**:
  - Header `h1` `"Worktrees"`, `searchbox` `"Filter worktrees"`, `"Refresh worktrees"`,
    `"Prune stale"`, `"New worktree"`, plus `"Repository workspace"` select and `"Open folder…"`.
  - Inspects Git repository state via `command/exec` (`git rev-parse --show-toplevel`,
    `git worktree list --porcelain`, `git for-each-ref`, `git status --porcelain`), displaying
    `Main`, `Active`, `Clean` / `<N> changed` / `Missing on disk`, `Locked` badges, and
    linked thread pills.
  - `"Create worktree"` `<dialog>` validates branch names and target paths, suggests sibling
    paths, supports `New branch` / `Existing branch`, `Browse…`, `Base branch or commit`, and
    `Start a new chat in this worktree`; `"Remove worktree <folderName>"` removes clean
    worktrees immediately or opens `"Confirm worktree removal"` (`Force remove`) when dirty or
    locked.
- **`AppsPage` (`components/rail/AppsPage.tsx`)**:
  - Header `h1` `"Apps"`, `searchbox` `"Search apps"`, `"Refresh apps"`, and counted category
    tabs (`All`, `Desktop & Browser`, `Web & Router`, `MCP Servers`, `Workspace Tools`).
  - Aggregates local `Desktop & Browser` bridges (`Google Chrome`, `Microsoft Edge`, `Microsoft
    Excel`, `Microsoft Word`, `Desktop App Control` via `lib/computerUse.ts`), `Web & Router`
    switches (`9Router Web Search`, `9Router Web Fetch` via `lib/webTools.ts`), local `MCP
    Servers` (`mcpServerStatus/list` + `mcpServer/oauth/login`, filtering out ChatGPT cloud
    connectors), and split-view `Workspace Tools` (optional `Side Chat` [`Parallel chat`] when
    `onLaunchSideChat` is wired, `Integrated Terminal`, `Browser Preview`, `Document & Code
    Viewer`), offering `Configure`, `Manage MCP`, `Launch`, and `Try in chat`.
- **`RailMoreMenu` (`components/chrome/RailMoreMenu.tsx`, `components/chrome/rail-more-menu.css`)**:
  - Fixed `role="menu"` (`aria-label="More actions"`, `min-width: 224px`, `--bg-overlay`,
    `--border`, `--radius-lg`, `--shadow-menu`) positioned right of the `IconRail` `More`
    trigger (`top: anchor.top`, `left: anchor.right + 8`, clamped to viewport).
  - Supports `ArrowUp`/`ArrowDown`/`Home`/`End` roving focus, outside pointer / scroll / resize
    dismissal, and `Escape`/`Tab` focus return; items: `New chat`, `New project…`, `Open
    folder…`, separator, optional `Open side chat` (when `onOpenSideChat` is provided),
    `Open terminal`, `Open browser preview`, `Outputs and sources`, separator, `Web tools`,
    `Computer use`, and optional `Restart engine`.

### 31. SideChatPane (`SideChatPane`)

Parallel split-view conversation pane hosted inside `.app-browser` (`min-width: 320px`, `260px`
at `<=860px`) under a `Side chat` tab in `TabBar`, allowing two independent threads to stream,
attach workspace/local files, and run turns simultaneously with zero transcript cross-talk.
Styled exclusively with `tokens.css` variables (`--bg`, `--bg-chrome`, `--bg-inset`,
`--bg-elevated`, `--border`, `--text`, `--text-secondary`, `--text-muted`, `--send`, `--accent`).

- **Entry points & lifecycle**:
  - Launched via `FileBrowser` (`Side chat` tile via `onOpenSideChat`), `RailMoreMenu`
    (`Open side chat`), `AppsPage` (`Side Chat` in `Workspace Tools`), `ThreadList` row options
    (`Open in side chat`, omitted on `activeThreadId`), and `HistoryPage` (`Side chat` /
    `Open <title> in side chat`, omitted on `activeThreadId`).
  - Tab title in `TabBar` defaults to `Side chat` (updating to the loaded/derived thread title
    when active); closing uses `Close <title>` in `TabBar`.
  - Switching or creating a thread in Main Chat (`ThreadList` or `New chat`) hides Split View
    (`setSplitOpen(false)`) when **no** `Side chat` tab is open; when at least one `Side chat`
    tab is open, Split View remains open (preserving active split tabs and the `Side chat`
    conversation) across Main Chat thread switches and `New chat`.
- **Root region & header bar**:
  - Root container: `<section className="side-chat" aria-label="Side chat">` (role `region`),
    full-height flex column on `var(--bg)` (`#ffffff`) with `container-type: inline-size`.
  - Compact header (`background: var(--bg-chrome)`, `border-bottom: 1px solid var(--border)`)
    displays a `<select aria-label="Side chat conversation">` switcher (role `combobox`),
    optional workspace pill when set, **`New side chat`** button (`new-chat` `14px` icon,
    `aria-label="New side chat"`, `title="Start a new side chat"`), and **`Open in main chat`**
    button (`external` `14px` icon, `aria-label="Open in main chat"`, `title="Open in main
    chat"`, promoting the side thread into the main conversation pane without duplicating the
    thread across both panes).
- **Transcript isolation**:
  - Renders its own isolated scrollable `TranscriptView` (`compact`, empty hero `"Ask anything
    in side chat"`, `UserMessage`, `AgentMessage`, `ActivityGroup`, `ToolRow`, `AttachmentCard`,
    `MessageActions`) bound strictly to the side session's `threadId`, turns, and items —
    concurrent turns in Main (`Conversation`) and Side (`Side chat`) never leak messages,
    reasoning, or turn state across panes.
- **Side chat composer & exact accessible labels**:
  - Pending attachment chip strip above the textarea: `role="list"` with
    `aria-label="Side chat attached files"`, rendering removable chips (`Remove <name>`).
  - `SlashCommandPalette` (`/new`, `/fork`, `/plan`, `/compact`, `/skills`, `/model`, `/approvals`,
    `/status`) paired with
    `ComposerInput` (`rows={1}`, auto-resizing up to `200px`, `Enter` submits, `Shift+Enter`
    inserts newline, 60ms IME grace): `aria-label="Side chat message input"` (`role="combobox"`,
    placeholder `"Ask in side chat"` or `"Waiting for side chat…"` when disabled).
  - Toolbar controls (`PermissionPicker`, `ContextWindowMeter`, `ModelPicker`):
    - **`Attach to side chat`** (`+` button, `aria-label="Attach to side chat"`,
      `aria-haspopup="dialog"`): opens `AttachPopover` for workspace fuzzy file search
      (`Search workspace files`) and `Attach from computer…`.
    - **`Dictate in side chat`** / **`Stop side chat dictation`** (`mic` button,
      `aria-label="Dictate in side chat"` at rest, `"Stop side chat dictation"` with
      `aria-pressed="true"` while recording).
    - **`Send side chat message`** / **`Stop side chat`** (circular send/stop button:
      `aria-label="Send side chat message"` on `--send` `#e07640`, swapping to
      `aria-label="Stop side chat"` on `--bg-selected` while the side turn is streaming).
- **Responsive fit**:
  - Shares `.app-panes` beside `.app-chat` cleanly at `1024×760` with `horizontal_overflow:
    false` (opening Split view / Side chat below `1280px` hides `RightPanel` automatically, and
    `@container (max-width: 440px)` wraps the header/toolbar cleanly inside `.app-browser`).

### 32. Interactive Approval & Elicitation Cards (`ApprovalStack`)

Interactive server requests share `.approval-stack` / `.approval-card` chrome (`tokens.css` only,
`--bg-elevated`, `--bg-inset`, `--border`, `--text`, `--text-secondary`, `--text-muted`) inside the
same modal `role="alertdialog"` and `Escape`-cancels lifecycle (§19):

- **Tool User Input (`"Input requested"`, `item/tool/requestUserInput`, `ToolRequestUserInputParams`)**:
  - Renders each `ToolRequestUserInputQuestion` (`header` badge, `question` `<label>`) sequentially:
    - When `options` is present, renders `role="radio"` rows (`label` + muted `description`) inside a
      `role="radiogroup"` plus an `"Other"` radio revealing a custom text/secret input when `isOther`
      is true.
    - When `options` is `null`, renders an input (`type="password"` with `"Show secret"` /
      `"Hide secret"` `aria-pressed` eye toggle when `isSecret` is true).
  - Actions: `Cancel` (submits `{ answers: {} }`) and primary `Submit` (disabled until every
    question has non-empty input; submits `ToolRequestUserInputResponse`).
- **Granular Permissions (`"Approve additional permissions"`, `item/permissions/requestApproval`, `PermissionsRequestApprovalParams`)**:
  - Displays `reason`, `cwd`, and read-only permission badges (`network` / `Network access`,
    `read`/`write` entries with optional `kindLabel` such as `glob` or special-path labels, and
    `Glob scan max depth: N`), keeping Allow actions disabled when `blind` is true.
  - Actions: `Deny` (`{ permissions: {}, scope: "turn" }`), `Allow for session` (`scope: "session"`),
    and primary `Allow once` (`scope: "turn"`), returning `PermissionsRequestApprovalResponse`.
- **MCP Server Elicitation (`"MCP input: <serverName>"`, `mcpServer/elicitation/request`, `McpServerElicitationRequestParams`)**:
  - Displays server title and `message`:
    - `mode: "form"` (`McpElicitationSchema`): generates labeled inputs (`boolean` checkbox,
      `number`/`integer`, single-select `<select>`, multi-select `role="group"` checkboxes, `string`
      with `minLength`/`maxLength`/`format` → `email`/`url`/`date`/`datetime-local`), or a
      `"Response JSON"` `<textarea>` fallback with collapsible `Requested schema` details; validates
      inline via `role="alert"` on submit.
    - `mode: "url"`: displays validated `http:`/`https:` link (or `"Unverified URL scheme"` warning
      badge for non-HTTP URLs) plus `elicitationId`.
  - Actions: `Cancel` (`action: "cancel"`), `Decline` (`action: "decline"`), and primary `Submit`
    (`mode: "form"`, structured `content`) or `Approve & continue` (`mode: "url"`, `content: null`).

### 33. Category 1 Composer Interactions, Review, Hooks & Memory

All surfaces reuse `tokens.css` variables (`--bg-elevated`, `--bg-inset`, `--bg-overlay`,
`--border`, `--text`, `--accent`, `--send`) and keep `Composer` / `SlashCommandPalette` accessible
patterns (§12, §25):

- **Turn Steering & Queueing (`turn/steer`, `turnQueue.ts`, `turns.ts`)**:
  - Both `startTurn` and `steerTurn` (including queued `"Steer"` / `"Send now"` / auto-drain in
    Main `Composer` and `SideChatPane` across both `Code` and `Work` interface modes, plus
    retry/edit in `App.tsx`) pass a generated `clientUserMessageId` (`createClientUserMessageId`),
    immediately clear the active composer draft (`clearSentDraft`), and insert an optimistic
    `userMessage` (`renderKey: "optimistic:<clientId>"`, `optimistic: true`, `UserPromptActions`
    hidden until confirmed) while `Stop generating` / `Stop side chat` remains visible.
  - When `item/started` or `item/completed` arrives, `appStore.upsert` / `sideChatRegistry.upsertItem`
    reconciles the optimistic bubble in-place via `raw.clientId` (or a FIFO
    `userInputContentSignature` fallback) without duplicate bubbles or DOM remount; RPC errors remove
    the optimistic item and restore unsent draft state (`restoreFailedDraft`), while
    `turn/completed` / `detachSessionThread` prunes any unconfirmed optimistic items.
  - `turnQueue.ts` tracks FIFO queued follow-up drafts while a turn is running.
- **Collaboration / Plan Mode (`collaborationMode/list`, `appStore.collaborationMode`)**:
  - `listCollaborationModes` fetches `Default` / `Plan` `CollaborationModeMask` presets via
    `collaborationMode/list`; `appStore` and `sideChatStore` track `collaborationMode` (`"default"` |
    `"plan"`) for `turn/start.collaborationMode`, and emitted `plan` items render in `PlanBlock`
    (§20).
- **Inline `$skill` & `@mention` Autocomplete (`InlineMentionPalette`, `skills/list`, `fuzzyFileSearch`)**:
  - Triggered by `@` or `$` tokens (`composerMentions.ts`), opens an upward `role="listbox"`
    (`aria-label="Workspace files"` for `@` showing `<name>` + `<dir>`, or `aria-label="Skills"`
    for `$` showing `$<name>` + description plus `"Browse all skills…"` footer).
  - Selecting an item inserts `mention` / `skill` `UserInput` data rendered as `AttachmentCard`
    tokens in `UserMessage` (§4).
- **Code Review (`ReviewDialog`, `review/start`)**:
  - Native modal `<dialog>` titled `"Start review"` (close `"Close review dialog"`) with
    `"Review target"` `role="radiogroup"` (`Uncommitted changes`, `Base branch`, `Commit`,
    `Custom instructions`) and `"Delivery"` `role="radiogroup"` (`Inline — run in current chat`,
    `Detached — open new review thread`, disabling inline submit while a turn is running);
    `ReviewBanner` (§23) renders `Entered review · <target>` and `Exited review · <target>`.
- **Hooks Inspection (`HooksDialog`, `hooks/list`)**:
  - Native modal `<dialog>` titled `"Workspace hooks"` (close `"Close workspace hooks"`) with
    `Refresh` button, hook count badge, warnings (`role="status"`), errors (`role="alert"`), and
    per-hook cards (`eventName`, source badge, `trustStatus`, `Enabled`/`Disabled` badge, `Handler`,
    `Matcher`, `Command`, `Timeout`, `Source path`, `Status message`).
- **Thread Memory (`MemoriesDialog`, `thread/memoryMode/set`, `memory/reset`)**:
  - Native modal `<dialog>` titled `"Memories"` (close `"Close memories dialog"`) with
    `"Current chat memory mode"` `aria-pressed` toggles (`Enabled` / `Disabled` calling
    `thread/memoryMode/set`) and two-step `"Reset all memories"` → `"Confirm memory reset"`
    (`Cancel` / `Confirm reset`) calling `memory/reset` and announcing `"All memories have been reset."`.

### 34. Message Actions & UserPromptActions (`MessageActions`, `UserPromptActions`)

Message-level and prompt-level action rows stay quiet and compact using `tokens.css` variables
only (`--bg-elevated`, `--bg-overlay`, `--bg-hover`, `--bg-selected`, `--border`, `--text`,
`--text-muted`, `--accent`, `--danger`) with `26×26` `--radius-sm` buttons (`15px` icons):

- **Agent `MessageActions` (`components/message/MessageActions.tsx`, `role="group" aria-label="Message actions"`)**:
  - **Copy**: writes agent answer text via `navigator.clipboard.writeText`, swaps `copy` →
    `check` for 1.2s, and updates the hidden `role="status"` region (`"Copied"` / status feedback).
  - **Feedback (`Good response` / `Bad response`, `feedback/upload`)**: clicking `Good response`
    (`classification: "good_response"`) or `Bad response` (`classification: "bad_response"`) updates
    `aria-pressed` and sends `feedback/upload` (`FeedbackUploadParams`: `{ classification,
    reason, threadId, includeLogs }`); **Send detailed feedback…** opens an accessible modal
    (`role="dialog" aria-label="Send feedback"`) with `Feedback details`, `Include session logs`,
    `Cancel`, and `Send feedback` (`Sending…` while pending), submitting `"other"` when no thumb
    polarity is active (or the active `"good_response"` / `"bad_response"` polarity) and reporting
    `"Feedback sent"` (`role="status"`) or an error (`role="alert"`).
  - **Read aloud (`Read aloud` / `Stop reading`, Web Speech TTS)**: reads the agent answer using
    `window.speechSynthesis` and `SpeechSynthesisUtterance`. Shows `speaker`
    (`aria-label="Read aloud"`) at rest, toggles to `"Stop reading"` (`aria-pressed="true"`) while
    speaking, cancels playback on stop, thread switch, or unmount (`speechSynthesis.cancel()`),
    surfaces `onerror` inline via `role="alert"`, and disables gracefully when
    `window.speechSynthesis` is unavailable.
  - **More actions (`More actions`, `role="menu" aria-label="Message options"`)**: opens an
    accessible menu offering `Retry turn`, `Edit & resend`, `Fork from chat` (`thread/fork`),
    `Rollback turn` (two-step `"Confirm rollback (N turn)"` / `"Confirm rollback (N turns)"` and
    `"Cancel rollback"` calling `thread/rollback`), and `Send detailed feedback…`.
- **User `UserPromptActions` (`components/message/UserPromptActions.tsx`, `role="group" aria-label="Prompt actions"`)**:
  - Compact hover/`focus-within` action group alongside `UserMessage` bubbles providing:
    - **Copy prompt**: copies the user prompt text via `navigator.clipboard.writeText` and updates
      `role="status"` (`"Copied"`).
    - **Reuse prompt**: loads the prompt back into `Message input` without rolling back prior turns.
    - **Rollback from here**: calls `thread/rollback` (`ThreadRollbackParams` with `{ threadId,
      numTurns }`) after two-step confirmation (`Confirm rollback` / `Cancel`) to drop turns from
      that prompt onward, hydrating `ThreadRollbackResponse.thread` (`turns`) cleanly while keeping
      workspace files untouched (disabled while a turn is `inProgress`).

### 35. GitDiffPane & FileChangeCard (`components/preview/GitDiffPane.tsx`, `components/items/FileChangeCard.tsx`)

Split-view Git diff inspection and transcript file-change shortcuts share `tokens.css` surface
and diff variables (`--bg`, `--bg-chrome`, `--bg-inset`, `--bg-hover`, `--bg-selected`, `--border`,
`--text`, `--text-secondary`, `--text-muted`, `--success`, `--danger`, `--accent`):

- **`GitDiffPane` (`role="region" aria-label="Git diff viewer"`)**:
  - Opened in split view (`.app-browser`) via the `FileBrowser` **Git diff** launch tile
    (`TabBar` title `Git diff`), `TopBar` / `RailMoreMenu`, or from a `FileChangeCard` diff action.
  - **Diff scopes (`role="tablist" aria-label="Diff scope"`)**:
    - **Working tree**: queries workspace git status and uncommitted diff via `command/exec`
      (`git status --porcelain`, `git diff --no-ext-diff HEAD`).
    - **Unstaged**: queries unstaged working-tree changes (`git diff --no-ext-diff`).
    - **Staged**: queries staged index changes (`git diff --no-ext-diff --cached`).
    - **Remote**: calls `gitDiffToRemote` (`GitDiffToRemoteParams { cwd }`) returning
      `GitDiffToRemoteResponse { sha, diff }` and renders the resolved base SHA badge alongside the
      upstream/remote diff.
    - **Last turn**: displays live aggregated unified diffs streamed via `turn/diff/updated`
      (`TurnDiffUpdatedNotification`: `{ threadId, turnId, diff }`) for the active thread.
  - **Toolbar & diff view**: provides **Refresh git diff**, **Unified** / **Split** view mode toggle,
    **Stage all**, **Copy diff** / **Copied**, optional **Review**, **Search changed files** filter,
    scope-specific empty titles (`"Working tree is clean"`, `"No unstaged changes"`,
    `"No staged changes"`, `"No changes vs remote"`, `"No diff from the last turn"`) kept separate
    from error alerts (`role="alert"`), changed-file rows with per-file ARIA labels (`Stage <path>`,
    `Unstage <path>`, `Open <path>`, `Discard <path>` with confirmed `"Discard"` -> `"Confirm discard"`
    / `"Cancel"`), header **Open in editor** (`"Open <path> in editor"`, calling
    `onOpenFile(absPath, { edit: true })` directly, distinct from `FileChangeCard`'s `codex:open-file`
    dispatch), and
    diff hunk table rows (`--font-mono`, `@@` headers on `--bg-inset`, additions styled with
    `--success`, deletions styled with `--danger`).
- **`FileChangeCard` (`components/items/FileChangeCard.tsx`)**:
  - Preserves the compact `ToolRow` (`verb="Edited"`, `1 file ...` / `N files ...`, `+`/`-`/`~`
    lines, move-path suffix, and collapsible `diff · <path>` `<pre>` details) while adding an
    `"Open <path> in editor"` button (visible `Open in editor`) that dispatches `codex:open-file`
    with `{ path, edit: true }` to open the changed file directly in split-view Edit mode.

### 36. CodeEditor & FileBrowser CRUD (`components/preview/CodeEditor.tsx`, `components/panels/FileBrowser.tsx`)

Workspace file editing and directory CRUD operate through the sidecar filesystem RPCs
(`fs/readFile`, `fs/writeFile`, `fs/createDirectory`, `fs/copy`, `fs/remove`, `fs/watch`,
`fs/unwatch`) inside `allowed_write_roots` using `tokens.css` variables only:

- **`CodeEditor` (paired with `CodePreview` / `FilePreviewPane`)**:
  - Adds **Edit file** (`Edit` / `Editing`), **Live split**, **Discard changes** (`Discard`),
    **Save file** (visible `Save` / `Saving…`, UTF-8 → base64 via `fs/writeFile`), **Reload preview**,
    **Open externally**, and **Preview in Browser** inside `FilePreviewPane` for text, code, and
    markdown files, mounting `<div role="region" aria-label="Code editor">` with a monospace
    `<textarea aria-label="Edit <fileName>">` (`--font-mono`, `Tab indents` / `Tab moves focus`,
    `Ctrl+S` / `Cmd+S` save shortcut), header `Unsaved` / `Saved` badges, and footer `Ln X, Col Y`,
    line count, language badge, and `Modified` / `Saving…` / `Saved` status.
  - Registers `fs/watch` (`FsWatchParams { watchId, path }`) for connected workspace files and cleans
    up via `fs/unwatch` (`FsUnwatchParams { watchId }`) on unmount or path change, listening to
    `codex:fs-changed` (from `fs/changed` notifications) to auto-reload clean buffers and warn
    before overwriting dirty edits.
- **`FileBrowser` Workspace CRUD (`components/panels/FileBrowser.tsx`)**:
  - Extends `Workspace files` (`fs/readDirectory`, header **Refresh workspace files** button) with
    inline workspace actions:
    - **New file**: validates relative path and creates an empty file via `fs/writeFile`, then opens
      it in `CodeEditor` (`edit: true`).
    - **New folder**: creates directories via `fs/createDirectory` (`{ path, recursive: true }`).
    - **Rename**: per-row `Rename <relative>` action opens inline `Rename <relative> to` /
      `Save rename` / `Cancel rename`, copying to the target path (`fs/copy`) and removing the old
      entry (`fs/remove`).
    - **Delete**: per-row `Delete <relative>` confirms via `Confirm delete <fileName>` /
      `Cancel delete` and removes files or subdirectories via `fs/remove` (`recursive: true`,
      `force: false`); workspace root deletion is always forbidden (`forbid_root_itself=True`).
  - Inline validation (`role="alert"`) rejects empty names, path traversal, or NUL bytes, and
    refreshes affected directory listings automatically.

### 37. Appearance, Dark Mode & Command Palette

- **Theme & Display Appearance Tokens (`lib/appearance.ts`, `styles/tokens.css`)**:
  - Stores `AppearancePreferences` (`theme`, `fontScale`, `contentWidth`, `motion`,
    `transcriptWindowLimit`) under `localStorage` key `codex.desktop.appearance.v1` with fresh
    defaults `theme: "light"`, `fontScale: "md"`, `contentWidth: "standard"`,
    `motion: "system"`, and `transcriptWindowLimit: 80`. Applies changes before paint and mirrors
    them to `desktop.appearance` via `config/value/write`.
  - Sets `data-theme="light" | "dark"`, `data-font-scale="sm" | "md" | "lg"`,
    `data-content-width="standard" | "wide" | "full"`, and
    `data-motion="normal" | "reduced"` on `document.documentElement`.
  - Fresh `"light"` theme preserves `--bg-chrome: #fcf8f1` (`rgb(252, 248, 241)`), `--bg: #ffffff`,
    and subtle warm hairlines; `"dark"` applies `--bg-chrome: #101114`, `--bg: #17181c`,
    `--bg-elev: #1e2026`, dark contrast ink/border variables, and `color-scheme: dark`.
- **Appearance Controls & Diagnostics (`components/settings/GeneralSettingsPanel.tsx`, `components/SettingsDialog.tsx`)**:
  - `Settings > General` provides `role="radiogroup"` controls for `Color theme` (`Light`, `Dark`,
    `System`), `Font size` (`Small`, `Default`, `Large`), `Conversation width` (`Standard`,
    `Wide`, `Full`), and `Motion preference` (`System`, `Reduced motion`), `<select aria-label="Transcript history window">`
    (`40`, `80`, `200`, `0` / `All messages`), `Reset appearance`, `Open Command Palette`, and the
    keyboard shortcuts table (`Ctrl/Cmd+K`, `Ctrl/Cmd+Shift+D`, `Ctrl/Cmd+=/−/0`, `Ctrl/Cmd+,`,
    `Ctrl/Cmd+N`, `Ctrl/Cmd+B`, `Ctrl/Cmd+Shift+B`).
  - `Settings > About` includes `Performance & session diagnostics` summary cards (`Loaded threads`,
    `Active transcript items`, `Resolved theme`, `Font scale`, `Conversation width`,
    `Motion preference`, `Transcript window`) plus `Open Command Palette` and
    `Reset appearance defaults`.
- **Command Palette (`components/panels/CommandPalette.tsx`)**:
  - Modal `<dialog aria-label="Command palette">` opened via `Ctrl/Cmd+K` or `Open Command Palette`.
  - Includes `<input role="combobox" aria-label="Search commands">`, `Clear search` button, and
    `<div role="listbox" aria-label="Commands">` containing `<button role="option">` items across
    navigation, threads, workspace panels, appearance toggles, and settings sections.
  - Supports `ArrowDown`, `ArrowUp`, `Home`, `End`, `Enter`, `Escape`, and backdrop click to close
    while restoring focus to the prior trigger.

### 38. Settings Config, Experimental & External Agent Migration

- **Config Editor & Layers (`components/settings/ConfigSettingsPanel.tsx`)**:
  - Queries effective config, `origins`, `layers` (`includeLayers: true`), and managed requirements
    via `config/read`. Provides `Reload config` and `Open config.toml in editor` (opening
    `$CODEX_HOME/config.toml`).
  - Displays an effective configuration table (`Key`, `Effective value`, `Origin` badge) preserving
    raw engine values (such as `"workspace-write"`), typed quick-editor `<select>` controls
    (`Approval policy`, `Sandbox mode`, `Web search mode`, `Reasoning summary`,
    `Model verbosity`, `Review model`, `Custom instructions`) committed together via
    `config/batchWrite` (`Save config changes` → `"Configuration saved."`), custom key/value
    override writer (`Config key path`, `Config key value`, `Merge strategy`, `Write config key`),
    and collapsible `Configuration layers & requirements` (`Loaded layers (N)`,
    `Managed requirements`).
- **Experimental Feature Flags (`components/settings/ExperimentalSettingsPanel.tsx`)**:
  - Queries `experimentalFeature/list` and persists flag toggles via
    `experimentalFeature/enablement/set` plus best-effort `config/value/write` (`features.<key>`).
  - Provides `Refresh features`, search box `Filter experimental features`, stage filter buttons
    (`Filter by feature stage`: `All`, `Beta`, `Under development`, `Stable`, `Deprecated`),
    `<ul aria-label="Experimental features">` rows with stage badges and beta announcements, and
    per-feature switches (`Enable <title>`).
- **External Agent Config Migration (`components/settings/GeneralSettingsPanel.tsx`)**:
  - `Scan external configs` invokes `externalAgentConfig/detect` (`includeHome: true`, optional
    `cwds`) and renders `<ul aria-label="Detected external configurations">` checkboxes for
    `AGENTS_MD`, `MCP_SERVER_CONFIG`, and `SKILLS` alongside `Select all`, `Clear`, and
    `Import selected`.
  - `Import selected` calls `externalAgentConfig/import` (`migrationItems`), follows asynchronous
    `externalAgentConfig/import/progress` and `externalAgentConfig/import/completed` events, and
    reports completion status (`"Import <importId>: Completed"`) with grouped item counts.

### 39. Bundle Code-Splitting & Transcript Windowing

- **Bundle Code-Splitting (`vite.config.ts`, `App.tsx`, `components/preview/FilePreviewPane.tsx`)**:
  - Splits heavy third-party packages (`vendor-pdf`, `vendor-xterm`, `vendor-hljs`, `vendor-zip`,
    `vendor-react`) via Vite `manualChunks`.
  - `App.tsx` lazy-loads `SettingsDialog` (mounted lazily on first open behind
    `<Suspense fallback={null}>`), rail pages (`PluginsPage`, `TasksPage`, `HistoryPage`,
    `WorktreesPage`, `AppsPage`), and heavy split panes (`GitDiffPane`, `TerminalPane`,
    `SideChatPane`) behind
    `<Suspense fallback={<div className="lazy-pane-fallback" role="status">Loading…</div>}>`.
  - `FilePreviewPane.tsx` lazy-loads rich document viewers (`DocxPreview`, `PdfPreview`,
    `PptxPreview`, `XlsxPreview`) behind `React.lazy` + `<Suspense>` (`.preview-state`).
  - `CommandPalette`, `RightPanel`, and internal `Settings` tab panels stay statically
    bundled/mounted cleanly, and `WindowBar`, `IconRail`, `ThreadList`, `TopBar`, `Transcript`,
    `Composer`, `ApprovalStack`, `FileBrowser`, and `FilePreviewPane` stay eager.
- **Transcript Windowing & Code Chunking (`components/Transcript.tsx`, `desktop-tauri/src/components/preview/CodePreview.tsx`, `app.css`)**:
  - Renders at most `transcriptWindowLimit` (`40`, `80`, `200`, or `0` for unlimited) trailing
    transcript items initially; when older items exist, displays `.transcript-window-bar` with
    `Show earlier messages` (`+50` per click, `aria-label="Show earlier messages"`) and
    `Show all` (`aria-label="Show all"`) controls.
  - `CodePreview` (used inside Split View `FilePreviewPane` and `MarkdownPreview` `Source` mode)
    caps initial rendering at `1,500` visible rows and exposes `"Show all code lines"`
    (`aria-label="Show all code lines"`, visible `"Show all lines"`) to reveal remaining lines on
    demand.

### 40. Distribusi, Redaksi Rahasia & Export Percakapan

Conversation sharing, export persistence, secret redaction, and distribution diagnostic bundles
reuse `tokens.css` variables (`--bg`, `--bg-chrome`, `--bg-elevated`, `--bg-inset`, `--border`,
`--text`, `--text-secondary`, `--text-muted`, `--accent`, `--danger`) and keep sensitive tokens
masked by default:

- **Secret Redaction Engine (`lib/security/redaction.ts`: `redactText()`, `redactJsonSecrets()`)**:
  - Deterministically masks OpenAI/API keys (`sk-...`), HTTP `Bearer`/`Basic` and `Authorization`
    headers, GitHub tokens (`ghp_...`, `gho_...`, `github_pat_...`), Slack/Google/AWS access keys
    (`AKIA...`), PEM private keys, generic `api_key` / `token` / `secret` / `password` assignments
    and sensitive JSON keys, and credential-bearing URL userinfo (`https://user:pass@host`).
    Standard patterns emit typed `[REDACTED:<CATEGORY>]` placeholders (`[REDACTED:API_KEY]`,
    `[REDACTED:AUTH_HEADER]`, `[REDACTED:CREDENTIAL]`, `[REDACTED:SENSITIVE_KEY]`,
    `[REDACTED:GITHUB_TOKEN]`, `[REDACTED:AWS_KEY]`, `[REDACTED:PRIVATE_KEY]`, etc.), whereas
    `URL_CREDENTIALS_RE` replaces URL userinfo with `[REDACTED]` (`https://[REDACTED]@host`) while
    recording category `"URL_CREDENTIALS"`, returning `{ count, categories }` for live UI feedback.
  - Applied by default across `ShareConversationDialog.tsx`, `SettingsDialog.tsx` (`About`
    diagnostic bundle export via `buildDiagnosticBundle()` in `lib/api/distribution.ts`), and
    `McpInspectorDialog.tsx` tool/resource outputs; revealing or exporting unredacted output requires
    explicit user opt-in and renders an inline warning/badge.
- **Share & Export Conversation (`components/panels/ShareConversationDialog.tsx`, `lib/api/distribution.ts`, `TopBar.tsx`, `WindowBar.tsx`, `Composer.tsx`, `SideChatPane.tsx`, `App.tsx`)**:
  - Entry points: `TopBar` **`Share`** (`aria-label="Share"`), `WindowBar` **`File -> Export
    Conversation…`**, global shortcut `Ctrl/Cmd+Shift+E`, `CommandPalette` **`Share / Export
    Conversation`**, or `/share` slash command.
  - Native modal `<dialog role="dialog">` with title **`"Share & Export Conversation"`** and close
    button `aria-label="Close share dialog"`.
  - Fetches conversation metadata via `getConversationSummary` (`GetConversationSummaryParams` →
    `GetConversationSummaryResponse { summary }` containing `gitInfo` [`branch`, `sha`,
    `origin_url`], `cliVersion`, `modelProvider`, `source`, `timestamp`, `updatedAt`).
  - Controls:
    - `<div role="tablist" aria-label="Export format">` with `<button role="tab">` tabs:
      **`Markdown`**, **`Plain text`**, **`JSON`**, and **`HTML`** (escaped static HTML source, zero
      inline `<script>` tags; in `"work"` mode **`JSON`** and **`HTML`** are hidden, keeping
      **`Markdown`** and **`Plain text`**), updating `<div role="region">` labeled **`"Preview
      (Markdown)"`**, **`"Preview (Plain text)"`**, **`"Preview (JSON)"`**, or **`"Preview (escaped
      HTML source)"`** alongside `"{lineCount} lines · {charCount} chars"`.
    - **`"Redact secrets before export"`** checkbox (checked by default): live status
      (`aria-live="polite"`) renders **`"Redacted 1 secret"`** / **`"Redacted <N> secrets"`** +
      category chips (e.g. `API_KEY`, `AUTH_HEADER`) or **`"No secrets detected"`**; unchecking
      displays **`"Warning: secret redaction disabled"`** and `role="status"` **`"API keys, tokens,
      credentials, and private keys will be exported in plain text."`**.
    - Footer actions **`Close`**, **`Copy to clipboard`** (`"Copied"`), and **`Download`**.
    - Workspace root save: **`"Export filename"`** textbox (single-entry filename enforced via
      `validateSingleEntryName` -> `joinWorkspaceSubpath`) and **`"Save to workspace"`** button
      (`"Saving…"`): probes `fs/getMetadata` then writes UTF-8 base64 via `fs/writeFile`. If the
      file already exists, opens `role="alertdialog" aria-label="Confirm file overwrite"` with
      **`Cancel`** and **`Confirm overwrite`** before overwriting, announcing **`"Saved export to
      <path>"`**.
- **Distribution & Diagnostic Bundle (`components/SettingsDialog.tsx` `About` tab, `.github/workflows/desktop-release.yml`)**:
  - Extends `Settings > About` (retaining **`"Build information"`** [`fake-codex-app-server/0.142.5-verify`,
    dynamic **`Desktop app v<currentVersion>`** from `desktopUpdaterInfo().currentVersion` falling back to `Desktop app v0.2.3`,
    and **`Portable Python (uv)`** status row with **`Prepare Python`** button] and **`"Performance & session diagnostics"`**) with **`"Distribution &
    diagnostic bundle"`**.
  - Renders target platform pills (`aria-label="Release target platforms"`): **`macOS arm64`**,
    **`macOS x64`**, **`Windows x64`**, **`Linux x64`**, alongside SHA-256 verification rows
    (**`"Linux SHA-256 verification"`** `sha256sum -c SHA256SUMS.txt`, **`"macOS SHA-256
    verification"`** `shasum -a 256 -c SHA256SUMS.txt`, **`"Windows SHA-256 verification"`**
    `certutil -hashfile <installer> SHA256`) and **`Copy <Platform> verification command`**
    (**`Copy`** / **`Copied`**).
  - **`Export redacted diagnostic bundle`** downloads `codex-diagnostics-<stamp>.json` as a
    client-side Blob (no `fs/writeFile`, no copy-bundle button) sanitized via
    `buildDiagnosticBundle()` in `lib/api/distribution.ts` (using `redactJsonSecrets()` /
    `redactText()` from `lib/security/redaction.ts`) and displays `role="status"` **`"Bundle
    downloaded · Redacted <N> secret(s)"`** or **`"Bundle downloaded · 0 secrets redacted"`**.
  - Release workflow (`.github/workflows/desktop-release.yml`): `workflow_dispatch` inputs (`tag`,
    `codex_engine_tag`, `bundle_sidecar`, `bundle_python`, `uv_version`, `python_standalone_tag`,
    `python_version`, `prerelease`) build `linux-x64` (`deb,rpm,appimage`), `windows-x64` (`nsis,msi`),
    `macos-arm64` (`dmg`), and `macos-x64` (`dmg`), SHA-256 verify the `openai/codex` sidecar plus
    bundled `binaries/uv` (`astral-sh/uv`) and `resources/python-runtime.tar.gz`
    (`astral-sh/python-build-standalone`) against GitHub release asset digests, and output
    `release-manifest.json`, `SHA256SUMS.txt`, and `RELEASE_NOTES.md`.

### 41. Keamanan: Guardian Auto-Review, Windows Sandbox & Hardening Preview

Security monitoring, sandbox provisioning, and preview origin/XSS hardening surface clear policy
rationales and require explicit two-step confirmation for privileged overrides:

- **Guardian Auto-Review Banner & 2-Step Override (`components/panels/GuardianReviewBanner.tsx`, `store/appStore.ts`, `App.tsx`)**:
  - Subscribes to `ServerNotification` events `item/autoApprovalReview/started`, `guardianWarning`,
    and `item/autoApprovalReview/completed`.
  - Inside `<section aria-label="Guardian review and security alerts">`, denied reviews render
    `<article aria-label="Guardian review: Blocked by Guardian">` with `role="alert"` **`"Blocked by
    Guardian"`**, **`"Risk: <level>"`** (`aria-label="Risk level: <level>"`, e.g. `high`),
    **`"Auth: <level>"`** (`aria-label="User authorization: <level>"`, e.g. `low`), **`"Shell
    command"`**, action summary, and `review.rationale`, paired with `<article aria-label="Guardian
    warning">` (**`"Warning"`**, warning text, and **`Dismiss`** `aria-label="Dismiss Guardian
    warning"`).
  - Requires two-step manual override: **`Approve denied action`** reveals `<div role="group"
    aria-label="Confirm action override">` (**`Confirm override`** and **`Cancel`**) before sending
    `thread/approveGuardianDeniedAction` (`{ threadId, event }`).
  - When `item/autoApprovalReview/completed` arrives with `review.status === "approved"` (and
    `userAuthorization: "high"`), the banner remains mounted and transitions to a dismissible
    `<article aria-label="Guardian review: Approved">` showing `role="status"` **`"Approved"`**,
    **`"Override confirmed — this denied action was approved for the thread."`**, and **`Dismiss`**
    (`aria-label="Dismiss Guardian notice"`), with a `"{N} Guardian notices"` collapse bar
    (**`Collapse notices`** / **`Show notices`**) when multiple non-blocking items exist.
- **Settings > Permissions Security & Windows Sandbox (`components/settings/SecuritySettingsPanel.tsx`, `SettingsDialog.tsx`)**:
  - Preserves **`"Access profiles"`** (`PermissionPicker` + profile list) inside `Settings >
    Permissions` and mounts `SecuritySettingsPanel.tsx` below it (also reachable via
    `CommandPalette` **`Security & Sandbox Settings`** or `/security`).
  - **`"Windows Sandbox Readiness & Setup"`** (`aria-label="Windows Sandbox Readiness and Setup"`):
    queries `windowsSandbox/readiness`, rendering status badge **`notConfigured`** / **`ready`** /
    **`updateRequired`** (`Checking...`, `Unsupported on host`, `Unavailable`), **`Refresh`**,
    **`Setup mode`** `<select>` (**`unelevated (restricted token)`** → `"unelevated"`, **`elevated
    (admin helper)`** → `"elevated"`), and **`Run sandbox setup`** invoking
    `windowsSandbox/setupStart` (`{ mode, cwd }`).
  - Surfacing `windowsSandbox/setupCompleted` (`"Windows sandbox setup (<mode>) completed
    successfully."`), re-queries `windowsSandbox/readiness` (`"ready"`), and displays
    `windows/worldWritableWarning` (`role="status" aria-label="World-writable directory warning"`,
    **`"World-writable directories detected"`**, `+<extraCount> extra`, `samplePaths` list; no
    dismiss button).
  - **`"Webview CSP & Preview Isolation"`** (`aria-label="Webview CSP and Preview Isolation"`):
    displays **`Enforced`** badge and `<details>` **`"Inspect production CSP header"`** matching
    `app.security.csp` in `desktop-tauri/src-tauri/tauri.conf.json`.
  - **`"Managed Requirements & Guardian Audit Log"`** (`aria-label="Managed Requirements and
    Guardian Audit Log"`): displays **`"Managed requirements"`** (`"No managed enforcement rules
    detected"` when empty) and **`"Guardian audit log"`** (`"No Guardian reviews recorded in this
    session."` or active session reviews).
- **Preview Credential-URL & XSS Hardening (`BrowserPreviewPane.tsx`)**:
  - `validatePreviewUrl()` in `BrowserPreviewPane.tsx` rejects URLs containing embedded
    credentials (`parsed.username || parsed.password`, e.g. `https://user:pass@example.com`) with
    inline `role="alert"` **`"Preview URLs with embedded credentials (user:pass@host) are blocked for
    security."`**, while preserving **`"Only external http:// and https:// URLs can be
    previewed."`** for disallowed schemes (`javascript:`, `data:`, `vbscript:`, `file:`, `blob:`,
    `about:`, `tauri:`, `asset:`, `ipc:`) and same-origin URLs.
  - Both `srcDoc` (local HTML, `sandbox="allow-scripts allow-forms"`) and `src` (external URL,
    `sandbox="allow-scripts allow-same-origin allow-forms allow-popups"`) preview `<iframe>`
    elements (`title="Browser preview frame"`) set **`referrerPolicy="no-referrer"`**, while
    existing link sanitizers in Markdown (`lib/format/markdown.tsx`), DOCX (`DocxPreview.tsx` /
    `lib/preview/docxParser.ts`), and plugins (`safeExternalUrl` in `lib/plugins.ts`) retain
    their existing scheme allowlists (`http(s):` / `mailto:` for Markdown and DOCX, `http(s):` for
    `safeExternalUrl`).

### 42. Fitur Lanjutan: Remote Control, MCP Inspector & Mode Shell Langsung (!cmd)

Advanced remote pairing, MCP tool/resource inspection, and direct shell execution live inside
dedicated dialogs (`RemoteControlDialog.tsx`, `McpInspectorDialog.tsx`), `Settings > Integrations >
Plugins > MCPs`, `Apps`, and the main/side chat composers:

- **Remote Control (`components/panels/RemoteControlDialog.tsx`, `AppsPage.tsx`)**:
  - Standalone modal `<dialog>` titled **`"Remote Control"`** (close `aria-label="Close remote
    control dialog"`), opened via **`Apps > Workspace Tools > Open remote control`**,
    `CommandPalette` **`Remote Control`**, or `/remote` (NOT hosted inside `Settings > General`).
  - Header **`Refresh`** reads `remoteControl/status/read` and subscribes to
    `remoteControl/status/changed`, showing status badge **`disabled`** / **`connected`** and
    `environmentId` (e.g. `env-remote-77`).
  - **`Enable remote control`** (or **`Retry enable`** when `errored`) opens two-step confirmation
    `role="region" aria-label="Confirm enabling remote control"` with **`Cancel`** and
    **`Confirm enable`** before calling `remoteControl/enable`, toggling to **`Disable remote
    control`** (`remoteControl/disable`).
  - **`Start pairing`** (`remoteControl/pairing/start`) renders **`"Active Pairing Session"`**
    with `pairingCode` (`842-915`) and `manualPairingCode` (`RC-842-915-VERIFY`) masked by default
    (`•••-•••` / `••-•••-•••-••••••`) behind **`Show code`** / **`Hide code`** (`aria-pressed`),
    alongside **`Copy pairing code`**, **`Copy manual pairing code`** (copying the unmasked
    codes), and **`Refresh pairing status`** (`remoteControl/pairing/status` → **`Pending claim`**
    / **`Claimed`**).
  - **`"Paired Clients"`** (**`Refresh clients`** → `remoteControl/client/list`) renders paired
    clients (e.g. **`Verify iPhone`**) and enforces two-step client revocation: **`Revoke`**
    (`aria-label="Revoke <displayName>"`) opens `role="region" aria-label="Confirm revoking
    <displayName>"` with **`Cancel`** and **`Confirm revoke`** before calling
    `remoteControl/client/revoke`.
- **MCP Inspector (`components/panels/McpInspectorDialog.tsx`, `SettingsPluginsPanel.tsx`)**:
  - Opened via **`Inspect tools`** (`aria-label="Inspect tools for <name>"`, disabled when
    `!item.enabled || !item.status`) in `Settings > Integrations > Plugins > MCPs`, `CommandPalette`
    **`MCP Inspector`**, or `/mcp` (`AppsPage.tsx` does not render an inspect button).
  - Modal `<dialog>` titled **`"MCP Inspector"`** (close `aria-label="Close MCP Inspector"`),
    **`MCP Server`** `<select>`, and `role="tablist" aria-label="Inspector sections"` (**`Tools
    <N>`**, **`Resources <N>`**):
    - **`Tools <N>`**: selects a tool (`search`, `get`, `ping`), edits **`Arguments (JSON)`**
      (`<textarea>`, with **`Fill sample`** / **`Reset`**), and invokes **`Run tool`**
      (`mcpServer/tool/call`).
    - **`Resources <N>`**: lists clickable resource and template buttons, populates **`Resource URI`**,
      and invokes **`Read resource`** (`mcpServer/resource/read`).
  - Both tool and resource payloads render inside `<section aria-label="Inspector output">`
    (**`"Result"`**, `<code>`) redacted by default (`"Redacted <N> secret(s)"` or `"Redacted
    output"` vs `"Unredacted output"` when revealed), with explicit toggle button **`Show unredacted
    output`** ↔ **`Hide secrets`** and **`Copy`** (`aria-label="Copy output"`).
- **Direct Host Shell Mode `!<cmd>` (`components/Composer.tsx`, `components/preview/SideChatPane.tsx`, `lib/api/advanced.ts`)**:
  - Submitting bare **`!`** shows inline `role="alert"` **`"Enter a shell command after ! (e.g. !git
    status)."`** (with **`Dismiss shell result`**) without dispatching a turn.
  - Submitting **`!<cmd>`** (e.g. `!echo direct-shell`) opens `role="region" aria-label="Direct shell
    command confirmation"` (**`"Confirm direct shell command"`**, echoed command, **`Cancel`** /
    `Escape`, and **`Confirm run shell`**).
  - Confirming calls `thread/shellCommand` (`ThreadShellCommandParams { threadId, command }` with
    leading `!` stripped), clears the draft, displays `role="status"` **`"Executed via
    thread/shellCommand: <cmd>"`**, and streams the `commandExecution` (`source: "userShell"`)
    output into the transcript.

### 43. Katalog OpenAI Curated Skills (openai/skills) & GitHub Skill Installer

Bundled curated skills from `openai/skills` and ad-hoc GitHub skill installation extend the shared
`Skills` experience across both `PluginsPage` (§26) and `Settings > Integrations > Plugins`
(`SettingsPluginsPanel`) while preserving baseline `Skills` counts until the user installs skills
into `$CODEX_HOME/skills/`:

- **Archive Source (`desktop-tauri/public/curated-skills/openai-skills.zip`)**:
  - Bundles the 39 curated skills from `openai/skills` (`skills/.curated/<slug>/` with `SKILL.md`,
    `agents/openai.yaml`, and optional `scripts/`, `references/`, or `assets/`) inside
    `public/curated-skills/openai-skills.zip` (fetched locally via
    `/curated-skills/openai-skills.zip` and unpacked client-side with `fflate`).
  - Keeps browsing and curated installation 100% functional offline without calling GitHub APIs.
- **Curated Skills Browser (`components/plugins/SkillsTab.tsx`, `components/plugins/SkillDetailDialog.tsx`, `PluginsPage.tsx`, `SettingsPluginsPanel.tsx`)**:
  - Preserves existing `Installed Skills` rows (`Enable <displayName>` `role="switch"` via
    `skills/config/write`, scope badge `User`/`Project`/`System`/`Admin`, curated category badge,
    `Search skills` input) and adds a `role="group" aria-label="Filter skills"` toolbar of
    `<button aria-pressed>` toggle controls (**`All`**, **`Installed (<N>)`** with dynamic
    installed count e.g. `Installed (3)` → `Installed (4)`, **`OpenAI Curated (39)`** —
    `role="button"`, not `role="tab"`), a **`Skill category`** `<select>` (`All categories` + 8
    curated categories), and an **`Install from GitHub…`** button.
  - **Accessible button names & modal inertness**: on `SkillsTab` rows and curated cards, buttons
    carry `aria-label` names **`Inspect <displayName>`**, **`Install <displayName>`**,
    **`Try <displayName>`**, and **`Uninstall <displayName>`** (expanding inline
    `Confirm uninstall <displayName>` with **`Cancel`** / **`Confirm uninstall`**). When a curated
    skill is installed and **`All`** is active, both `Installed Skills` and `OpenAI Curated Skills`
    render `Inspect <displayName>` and `Try <displayName>`. Opening **`Inspect <displayName>`**
    renders modal `<dialog>` `SkillDetailDialog` (`showModal()`), making background `SkillsTab`
    controls inert; inside `SkillDetailDialog`, the actions are **`Close skill details`** (header
    icon), **`Close`**, **`Try in chat`**, **`Install`**, and **`Uninstall`** (expanding
    `Confirm skill uninstall` with **`Cancel`** / **`Confirm uninstall`**).
  - **`Inspect` (`SkillDetailDialog`)**: displays `title`, `$<skillName>` (when `skillName !== title`,
    e.g. `$cli-creator`, `$gh-fix-ci`), `scopeLabel` (`User`/`Project`/`System`/`Admin` or
    `OpenAI Curated`), `category`, **`Installed`** badge, **`MCP: <value>`** dependency badges
    (from `dependencies.tools` where `type === "mcp"`, or catalog `mcpDependencies`), `description`
    (`SKILL.md` / catalog description), `defaultPrompt` (**`Suggested prompt`**), validated
    `https://github.com/...` **`GitHub source`** link, and **`SKILL.md`** body preview (does not
    display `brandColor` or raw `agents/openai.yaml`).
  - **`Try <displayName>` / `Try in chat`**: calls `store.seedComposer(prompt)` and returns to chat
    (closing `SettingsDialog` when invoked from Settings and `SkillDetailDialog` when invoked via
    `Try in chat`), seeding `combobox "Message input"` with `defaultPrompt` (for `cli-creator`:
    `"Create a composable CLI from this source material, install it on PATH, test it from outside the source folder, and create a companion skill that teaches Codex when to use it."`)
    or the fallback `` `Use $${name} ` `` (with `Use ` prefix and trailing space) when `defaultPrompt`
    is absent.
- **Offline Curated Install Flow (`Install <displayName>` / `installCuratedSkillToFolder`)**:
  - Reads the selected skill tree from `public/curated-skills/openai-skills.zip`, validates relative
    entry paths (`validateRelativeWorkspaceSubpath`, rejecting traversal or absolute segments) and
    `SKILL.md` presence, and writes into `$CODEX_HOME/skills/<slug>/` via `fs/createDirectory`
    (`recursive: true`) + `fs/writeFile` (`dataBase64`) using `installCuratedSkillToFolder` backup
    and rollback on overwrite failure (preserving/restoring any existing directory if a write fails
    before cleaning up the backup), then calls `skills/config/write` (`enabled: true`) and
    re-queries `skills/list` with `forceReload: true` so the skill appears under `Installed (<N>)`
    with `User` scope and `interface` metadata.
- **GitHub Skill Installer (`components/plugins/InstallSkillDialog.tsx`, `PluginsPage.tsx`, `SettingsPluginsPanel.tsx`)**:
  - Opened via **`Add`** → **`Install skill from GitHub…`** in both `PluginsPage` and
    `SettingsPluginsPanel`, or **`Install from GitHub…`** in `SkillsTab`.
  - Modal `<dialog>` titled **`"Install skill from GitHub"`** (`Close install skill dialog` icon,
    **`Cancel`**, **`Install skill`**) with `<label>`-driven input accessible names:
    - **`"Skill GitHub URL or curated slug"`**
    - **`"Install folder name (optional)"`**
  - Accepts either a curated skill slug (e.g. `cli-creator`, `gh-fix-ci`, or `skills/.curated/<id>`
    — routed through the offline `public/curated-skills/openai-skills.zip` installer) or a GitHub
    URL.
  - **GitHub URL Validation**: accepts `https://github.com/<owner>/<repo>`,
    `https://github.com/<owner>/<repo>/tree/<ref>/<subpath>`, or
    `https://github.com/<owner>/<repo>/blob/<ref>/.../SKILL.md` (rejecting non-HTTPS schemes,
    non-`github.com` hosts, custom ports, embedded URL credentials, query strings/hash fragments,
    empty owner/repo, control characters, and `.` / `..` path traversal segments) with inline
    `role="alert"` validation feedback.
  - **`command/exec` Atomic Staging Flow (`GITHUB_SKILL_INSTALL_PY`)**: for remote GitHub URLs,
    executes `GITHUB_SKILL_INSTALL_PY` via `command/exec` (`lib/api/files.ts` `execCommand`) to
    fetch the `codeload.github.com` archive, enforce size/file limits and zip-slip checks, validate
    `SKILL.md` inside a sibling temporary staging directory, and atomically swap into
    `$CODEX_HOME/skills/<slug>/` (leaving any prior install intact on failure), then enables via
    `skills/config/write` and triggers `skills/list` (`forceReload: true`).
- **2-Step Overwrite & Uninstall Guards**:
  - **Overwrite Guard (`InstallSkillDialog` & curated card)**: when `$CODEX_HOME/skills/<slug>`
    already exists (checked via `fs/getMetadata`), installation pauses and displays
    `role="alertdialog"` (**`"Confirm skill replace"`** in `InstallSkillDialog`, or
    **`"Confirm replace <displayName>"`** on the curated card) with **`Confirm replace`** /
    **`Cancel`** before replacing the existing directory.
  - **Uninstall Guard (`SkillsTab` & `SkillDetailDialog`)**: user-installed skills under
    `$CODEX_HOME/skills/` expose **`Uninstall <displayName>`** on `SkillsTab` rows and
    **`Uninstall`** inside `SkillDetailDialog`, requiring 2-step confirmation (**`Confirm uninstall`**
    / **`Cancel`**) before invoking `fs/remove` (`{ path: "<CODEX_HOME>/skills/<slug>", recursive:
    true, force: true }`) and refreshing `skills/list` (`forceReload: true`); system, repo, admin,
    built-in web-tools, and plugin-bundled skills do not expose `Uninstall`.
- **`$skill` Autocomplete Integration (`components/composer/InlineMentionPalette.tsx`, `components/Composer.tsx`, `plugins_fixture.py`)**:
  - Installed and enabled skills under `$CODEX_HOME/skills/<slug>/` carry `interface`
    (`displayName`, `shortDescription`, `brandColor`, `defaultPrompt`) and optional `dependencies`
    parsed from `agents/openai.yaml` (mirrored in the test harness via `_parse_skill_openai_yaml` in
    `.cursor/skills/verify-codex-desktop/scripts/plugins_fixture.py`).
  - Typing `$` (e.g. `$cli-creator`) in `Composer` immediately surfaces the installed skill inside
    `InlineMentionPalette` (`role="listbox" aria-label="Skills"`), displaying `$<name>` plus
    `interface.shortDescription` / `shortDescription` and attaching `{ type: "skill", name, path }`
    onto `turn/start`.

### 44. Chat Syntax-Highlighted Code Blocks, Per-Block Copy & GFM Markdown Tables

Assistant responses in both Main Chat (`AgentMessage.tsx`) and `SideChatPane` share upgraded
Markdown code block rendering, per-block copy controls, backtick-aware GFM table parsing, and
token-driven styling across Light and Dark themes:

- **Lazy Syntax-Highlighted Chat Code Blocks (`components/items/ChatCodeBlock.tsx`, `components/items/AgentMessage.tsx`, `App.tsx`, `components/preview/FilePreviewPane.tsx`, `vite.config.ts`)**:
  - `AgentMessage.tsx` passes a `renderCodeBlock` callback into `renderMarkdown(text, { renderCodeBlock })`
    so every fenced code block inside Main Chat and `SideChatPane` renders via `ChatCodeBlock.tsx`.
  - `ChatCodeBlock.tsx` resolves `highlightCodeLines` via a **module-cached lazy dynamic `import`**
    of `lib/preview/syntaxHighlight.ts`, while `App.tsx` lazy-loads `FilePreviewPane` and
    `FilePreviewPane.tsx` lazy-loads `CodePreview` and `MarkdownPreview`; together this keeps
    `highlight.js` isolated inside Vite's `vendor-hljs` chunk without eager `modulepreload` or
    static startup imports. Plain lines render immediately and upgrade in place once `vendor-hljs`
    resolves, with **zero `dangerouslySetInnerHTML`** anywhere in the pipeline.
  - **Code Block Header & Per-Block Copy**: `.md-codeblock` (`data-language={displayLanguage}`)
    renders `.md-codeblock__header` containing `.md-codeblock__lang` (trimmed lowercase fence label,
    or `"text"` when unlabeled) and `.md-codeblock__copy` (`data-copied="true"|"false"`) with
    accessible `aria-label="Copy <lang> code"` (for example `"Copy tsx code"`, `"Copy python
    code"`, `"Copy rust code"`, `"Copy sql code"`, `"Copy text code"`), toggling visible text
    `"Copy"` → `"Copied"` for `1,800 ms` without colliding with `MessageActions` (`"Copy"`) or
    Split View `CodePreview` (`"Copy code"`).
  - **400-Line Collapse Guard**: blocks exceeding `400` lines (`INITIAL_CHAT_CODE_LINES = 400`)
    truncate initial rendering to `400` lines and render `.md-codeblock__expand` (`"Show all <N>
    lines"`) to reveal all lines on demand.
- **Language Alias Normalization & Expanded Fence Header (`lib/preview/syntaxHighlight.ts`, `lib/format/markdown.tsx`)**:
  - `FENCE_OPEN` in `lib/format/markdown.tsx` expands to
    `/^\s*```([A-Za-z0-9_+#.-]*)(?:[^A-Za-z0-9_+#.-`\n][^`]*)?$/` so real-world fence labels
    containing `#` or `.` (such as `c#`, `c++`, dotted identifiers) parse cleanly while inline
    triple-backtick spans (such as ```` ```foo``` ````) are rejected per CommonMark §4.5 instead of
    swallowing trailing paragraphs.
  - `lib/preview/syntaxHighlight.ts` exports `normalizeFenceLanguage()`,
    `resolveHighlightGrammar()`, and `LANGUAGE_ALIASES`, mapping common aliases onto the 18
    registered `highlight.js` grammars (`ts`/`tsx`/`mts`/`cts` → `typescript`,
    `js`/`jsx`/`mjs`/`cjs` → `javascript`, `py`/`py3` → `python`, `rs` → `rust`, `golang` → `go`,
    `cs`/`c#` → `csharp`, `c++`/`cc`/`cxx`/`hpp`/`hxx` → `cpp`, `h` → `c`,
    `sh`/`shell`/`zsh`/`console`/`terminal` → `bash`, `yml` → `yaml`, `jsonc`/`json5` → `json`,
    `html`/`htm`/`svg`/`xhtml` → `xml`, `md`/`mdx` → `markdown`,
    `toml`/`conf`/`cfg`/`properties` → `ini`, `patch`/`udiff` → `diff`,
    `postgres`/`postgresql`/`mysql`/`sqlite` → `sql`) while keeping the original fence tag visible
    in `.md-codeblock__lang` and `"Copy <lang> code"`.
- **Backtick-Aware GFM Pipe Tables & `.md-table-wrap` Overflow Containment (`lib/format/markdown.tsx`, `AgentMessage.tsx`, `MarkdownPreview.tsx`, `components/preview/preview.css`)**:
  - `hasUnescapedPipe()` and `splitTableRow()` in `lib/format/markdown.tsx` skip inline `` `...` ``
    backtick spans (and `tryParseTableStart()` excludes bullet/ordered list markers) so pipe
    characters inside inline code (for example `` `string | null` `` or
    `` `Result<Token | null, RpcError>` ``) stay intact within a single cell instead of splitting
    columns or triggering false table starts, while preserving `:---` / `:---:` / `---:`
    alignments and safe inline formatting (`**bold**`, `*italic*`, `` `code` ``,
    `http(s):`/`mailto:` links).
  - Rendered `<table className="md-table">` blocks are wrapped in `<div className="md-table-wrap">`
    across both `AgentMessage` (Main Chat and `SideChatPane`) and `MarkdownPreview` (`preview.css`
    also applies single-line `th` wrapping and `td` word wrapping), containing wide tables within
    horizontal scroll rather than expanding `.app-chat`, `.app-browser` (~320px `SideChatPane`), or
    causing page-level horizontal overflow.
- **Token-Driven `agent-message.css` Styling & Streaming Caret Coverage (`components/items/agent-message.css`)**:
  - Zero hardcoded color literals: every rule reads from `src/styles/tokens.css` (`--bg-elevated`,
    `--bg-inset`, `--bg-hover`, `--border`, `--border-strong`, `--text`, `--text-secondary`,
    `--text-muted`, `--accent`, `--accent-hover`, `--accent-soft`, `--danger`, `--warning`,
    `--success`, `--banner-error-bg`) in both `:root` (Light) and `:root[data-theme="dark"]`
    (Dark). Heading scales remain strictly monotonic (`h1` > `h2` > `h3` > `h4` > `h5`/`h6`)
    relative to `var(--ui-font-size)` across `sm`, default, and `lg` display scales.
  - Adds `.agent-message .hljs-*` syntax token rules matching `preview.css`, `.md-codeblock` /
    `.md-codeblock__header` / `.md-codeblock__lang` / `.md-codeblock__copy` / `.md-codeblock__pre` /
    `.md-codeblock__expand`, `.md-table-wrap` / `table` / `th` / `td`, `blockquote`, `h4`–`h6`,
    and task list checkboxes (`li:has(> input[type="checkbox"])`, `accent-color: var(--accent)`).
  - Updates `.agent-message--streaming` proportional (`1.1em`) caret selectors (and its
    `prefers-reduced-motion: reduce` companion) to cover `h4`–`h6`,
    `.md-codeblock:last-child .md-codeblock__pre > code::after`, `blockquote:last-child` leaf
    blocks up to depth 3 (`p`, `h1`–`h6`, `ul`/`ol > li`, `pre`, `.md-codeblock`, `.md-table-wrap`),
    `.md-table-wrap:last-child thead:last-child > tr:last-child > th:last-child::after`, and
    `.md-table-wrap:last-child tbody > tr:last-child > td:last-child::after`, while
    `AgentMessage.tsx` (`needsTrailingBlockCursor`) emits `.agent-message__cursor` directly when
    a streaming message ends on a void `<hr>` or empty `<blockquote>`.

### 45. Live Agent Progress, Thread Goal Tracker & Protocol v2 Real-Time Signals

Main Chat and `SideChatPane` surface live Protocol v2 execution telemetry—active thread goals,
multi-step turn plans, hook runs, inline tool progress/terminal interactions, and dismissible
engine signals—using `tokens.css` variables exclusively across Light and Dark themes (WCAG AA
contrast, zero hardcoded color literals, zero horizontal overflow in narrow ~320px split panes):

- **Shared Live Progress API & State Helpers (`lib/api/liveProgress.ts`, `lib/api/tasks.ts`)**:
  - Thread-goal RPC wrappers (`getThreadGoal` → `thread/goal/get`, `setThreadGoal` →
    `thread/goal/set`, `clearThreadGoal` → `thread/goal/clear`) live in `lib/api/tasks.ts`.
  - `lib/api/liveProgress.ts` exports pure normalizers, progress calculators, and formatters for
    `TurnPlanState`, `HookRunRecord`, `McpStartupStatusRecord`, `RealtimeSignal`, and
    `TerminalInteractionEntry`.
- **Protocol v2 Notification Routing (`store/appStore.ts`, `store/sideChatStore.ts`)**:
  - Both Main Chat (`appStore.ts`) and Side Chat (`sideChatStore.ts`) subscribe to and route
    per-thread Protocol v2 notifications without cross-talk between the main thread and side-chat
    thread, using `${threadId ?? ""}:${name}` keying for `mcpStartupByName`, per-thread goal
    sequence/in-flight guards against stale async hydration or mutations, and full telemetry cleanup
    on disconnect and thread rollback:
    - **`turn/plan/updated`** (`TurnPlanUpdatedNotification`): updates the thread's live checklist
      (`explanation`, `plan: Array<{ step, status }>` with `pending` / `inProgress` / `completed`).
    - **`thread/goal/updated` & `thread/goal/cleared`** (`ThreadGoalUpdatedNotification`,
      `ThreadGoalClearedNotification`): synchronizes the persisted `ThreadGoal` (`objective`,
      `status`, `tokenBudget`, `tokensUsed`, `timeUsedSeconds`) in real time and hydrates on thread
      switch via `thread/goal/get`.
    - **`hook/started` & `hook/completed`** (`HookStartedNotification`, `HookCompletedNotification`):
      upserts `HookRunRecord` entries (`id`, `eventName`, `status`, `statusMessage`, `durationMs`,
      `scope`, `sourcePath`) in display order.
    - **`item/mcpToolCall/progress`** (`McpToolCallProgressNotification`): appends live progress
      messages keyed by `itemId` for inline rendering on `McpToolCard`.
    - **`item/commandExecution/terminalInteraction`** (`TerminalInteractionNotification`): records
      interactive PTY stdin events (`processId`, `stdin`) keyed by `itemId` for inline rendering on
      `CommandCard`.
    - **`model/rerouted`**, **`model/safetyBuffering/updated`**,
      **`mcpServer/startupStatus/updated`**, **`warning`**, and **`thread/compacted`**: append
      concise, dismissible `RealtimeSignal` or `McpStartupStatusRecord` entries scoped to
      `threadId` (or broadcast to active panes when `threadId` is `null`), suppressing noisy
      non-failure MCP startup transitions (`starting`, `ready`, `cancelled`) and internal runtime
      MCP servers (`node_repl`, `cua_repl`, `codex_apps`), and clearing any prior user-MCP failure
      entry automatically if that server later reports `ready`.
- **Thread Goal Tracker Strip (`GoalTrackerStrip` exported from `components/panels/LiveProgressDock.tsx`, `components/panels/live-progress.css`)**:
  - Mounted above the transcript in both Main Chat (`role="region" aria-label="Thread goal tracker"`)
    and `SideChatPane` (`role="region" aria-label="Side chat thread goal tracker"`), resetting local
    `busyAction` state on thread switch.
  - Displays the goal `objective`, status pill (`Active`, `Paused`, `Blocked`, `Usage limited`,
    `Budget limited`, `Complete`), formatted token budget progress (`tokensUsed / tokenBudget`) and
    elapsed duration (`timeUsedSeconds`), plus interactive actions: **`Pause thread goal`** /
    **`Resume thread goal`** (`thread/goal/set`) and **`Clear thread goal`** (`thread/goal/clear`).
- **Live Progress Dock (`components/panels/LiveProgressDock.tsx`, `components/panels/live-progress.css`)**:
  - Mounted between the transcript and composer in both Main Chat and `SideChatPane` (resetting
    local `planCollapsed` state on thread switch) with distinct accessible region names:
    - **Execution Plan**: `role="region" aria-label="Agent execution plan"` (Side Chat:
      `"Side chat agent plan"`), showing step completion badge (`"<done>/<total> steps"`),
      optional `explanation`, ordered step statuses, collapse/expand toggle (`Collapse plan` /
      `Expand plan`), and **`Dismiss plan`** (Side Chat: **`Side chat Dismiss plan`**).
    - **Hook Activity**: `role="region" aria-label="Hook activity"` (Side Chat:
      `"Side chat hook activity"`), showing active/completed hook event badges (`PreToolUse`,
      `PostToolUse`), `statusMessage`, `durationMs`, and per-hook dismiss control
      (`Dismiss hook <eventName>`).
    - **Real-Time Engine Signals**: `role="region" aria-label="Real-time engine signals"` (Side
      Chat: `"Side chat engine signals"`), rendering tone-coded signal chips (`Model rerouted:
      <from> → <to>`, safety buffering notice, actionable user MCP server startup failures such as
      `MCP · linear-mcp` [`failed`], `warning` messages, and `Context compacted`) with per-item
      dismiss buttons (`Dismiss signal: <title>` and `Dismiss MCP status for <name>`).
  - `live-progress.css` uses `src/styles/tokens.css` variables exclusively (`--bg-elevated`,
    `--bg-inset`, `--bg-hover`, `--border`, `--border-strong`, `--text`, `--text-secondary`,
    `--text-muted`, `--accent`, `--accent-soft`, `--success`, `--warning`, `--danger`) with
    `min-width: 0` wrapping so narrow ~320px `SideChatPane` layouts never trigger horizontal
    overflow.
- **Inline Tool Telemetry (`components/items/McpToolCard.tsx`, `components/items/CommandCard.tsx`)**:
  - `McpToolCard` renders live `item/mcpToolCall/progress` step lines (and latest progress status
    summary while `inProgress`) inline inside the tool card.
  - `CommandCard` renders `item/commandExecution/terminalInteraction` stdin telemetry as
    `stdin · <count>` in the row meta and `stdin (<count>): <preview>` in the expanded detail
    alongside command output.

### 46. Color-Coded Document File Cards (PDF, Excel, Docs, PPT)

Assistant responses, sent `UserMessage` attachments, and `RightPanel` outputs surface rich
office and PDF deliverables with consistent, color-coded icon plates and single-click in-app Split
View previews across Light and Dark themes:

- **Document Color Design Tokens (`src/styles/tokens.css`)**:
  - Defines semantic `--doc-{pdf,excel,word,ppt}-{accent,bg,plate-bg,border,text}` token families
    in both `:root` (Light) and `:root[data-theme="dark"]` (Dark) meeting WCAG AA contrast with
    zero hardcoded component color literals:
    - **PDF (`--doc-pdf-*`)**: red (`#bd2c24` Light accent, `#f5766e` Dark accent) plate
      background, border, icon/accent, and badge ink.
    - **Excel (`--doc-excel-*`)**: green (`#187a3b` Light accent, `#3fb969` Dark accent) plate
      background, border, icon/accent, and badge ink.
    - **Docs / Word (`--doc-word-*`)**: blue (`#1d5ccf` Light accent, `#6ba3ff` Dark accent) plate
      background, border, icon/accent, and badge ink.
    - **PPT / PowerPoint (`--doc-ppt-*`)**: orange (`#b0450f` Light accent, `#f28a4b` Dark accent)
      plate background, border, icon/accent, and badge ink.
- **Document Classifier & Hardened Markdown Path Extractor (`src/lib/format/documentFiles.ts`)**:
  - `classifyDocumentKind(pathOrName)` maps file extensions to canonical document kinds (`pdf` for
    `.pdf`, `excel` for `.xlsx`/`.xls`/`.xlsm`/`.xlsb`/`.csv`/`.tsv`, `word` for
    `.docx`/`.doc`/`.odt`/`.rtf`, `ppt` for `.pptx`/`.ppt`/`.odp`/`.key`) along with uppercase
    `ext` badge, display `label`, and color token kind.
  - `extractDocumentPathsFromMarkdown(markdown)` strips fenced ```` ``` ```` / `~~~` code blocks
    using a CommonMark-compliant fence guard (backtick fences reject backticks in the info string;
    closing fences require at least the opening length and only optional trailing whitespace, while
    unclosed streaming fences suppress trailing lines), then runs a **linear balanced backtick-span
    and Markdown link scanner** (matching multi-backtick inline spans before `[label](target)` links
    with balanced parentheses so filenames containing parentheses are not truncated and link
    labels/syntax cannot leak into candidates) before scanning remaining non-URL prose for bare
    path/filename tokens. It returns deduplicated workspace-relative or absolute entries (capped at
    12) while rejecting fenced code blocks, external/non-local URIs (`http://`, `https://`, `ftp:`,
    `mailto:`, `data:`, `javascript:`, non-Windows-drive schemes, and `file://` URIs whose authority
    is neither empty nor `localhost` — across both links and bare `file://` tokens), `..` traversal
    segments, `\u0000-\u001f` and `\u007f-\u009f` control characters (including DEL and NUL, raw or
    percent-decoded), and shell/CLI command strings caught by an expanded CLI verb guard.
- **Single-Action Whole-Card `DocumentCard` & `cwd` Propagation (`components/items/DocumentCard.tsx`, `components/items/document-card.css`)**:
  - `DocumentCardList` mounts beneath rendered Markdown inside `AgentMessage`
    (`components/items/AgentMessage.tsx`) for both Main Chat and `SideChatPane` whenever
    `extractDocumentPathsFromMarkdown` finds one or more supported deliverables, exposed inside
    `<div role="region" aria-label="Document files">`.
  - Each `DocumentCard` renders as a **single full-card `<button>`** (`data-doc-kind`,
    `aria-label="Preview <fileName>"`) containing its color-coded icon plate + uppercase format
    badge, file name, document type label + truncated relative directory, and a subtle trailing
    `eye` preview icon (`<Icon name="eye" />`), with **no separate external-open button** inside
    the chat card.
  - Workspace `cwd` is propagated through `Transcript` / `SideChatPane` → `TranscriptItemRow` →
    `ThreadItemView` → `AgentMessage` & `UserMessage` so clicking any card dispatches
    `codex:open-file` with `{ path: entry.path, cwd }` (`App.tsx` resolves relative paths against
    `detail.cwd`) and directly opens the matching in-app Split View viewer (`PdfPreview`,
    `XlsxPreview`, `DocxPreview`, or `PptxPreview`). External OS opening (`openPath` / `open_path`)
    stays in `RightPanel` file rows and `FilePreviewPane`'s `Open externally` toolbar button.
  - Uses `min-width: 0` wrapping and flex/grid truncation so narrow ~320px `SideChatPane` layouts
    stay free of horizontal overflow.
- **`UserMessage` `AttachmentCard` Preview & Consistent Color-Coded Plates (`UserMessage.tsx`, `AttachmentCard.tsx`, `RightPanel.tsx`)**:
  - `AttachmentCard` (`components/items/AttachmentCard.tsx`, `components/items/attachment-card.css`)
    sets `data-doc-kind` via `classifyDocumentKind` and renders as a clickable `<button>`
    (`.attachment-card--clickable`, `aria-label="Preview <name>"`) when `onPreview` is passed
    without `onOpen` or `onRemove`.
  - `UserMessage` (`components/items/UserMessage.tsx`) passes `onPreview` (without `onOpen` or
    `onRemove`) for sent attachments carrying a local `mention` or `localImage` `path`, dispatching
    `codex:open-file` with `{ path, cwd }` so attached local files and images open directly in
    Split View (`FilePreviewPane`).
  - `AttachmentCard` `data-doc-kind` styling and `.attachment-card--clickable` are strictly scoped
    to sent `UserMessage` items (alongside `DocumentCard` lists in `AgentMessage` and `RightPanel`
    Outputs icon plates `.right-panel-icon-plate[data-doc-kind]` in
    `components/panels/RightPanel.tsx` / `components/panels/right-panel.css`), reusing
    `classifyDocumentKind` and the same `--doc-{pdf,excel,word,ppt}-*` plate tokens so PDF (red),
    Excel (green), Docs (blue), and PPT (orange) files stay visually unified across sent user
    messages, assistant document cards, and the right inspector. Pending draft attachments in
    Composer (`ComposerInput.tsx` / `composer.css`) render `.composer-attachment-chip` rather than
    `AttachmentCard` or `--doc-*` tokens.

### 47. Interface Mode (`Code` ↔ `Work`)

Interface Mode lets users toggle Codex Desktop between full developer tooling (`"code"`, labeled
`Codex` in the sidebar header) and a streamlined non-developer workspace (`"work"`, labeled `Work`),
synchronizing the sidebar dropdown, `Settings > General`, and `CommandPalette` while hiding
developer-only surfaces, pruning developer views/tabs/dialogs on entry to `Work` with a
non-blocking `Undo` notice, keeping transcript activity collapsed during active turns, and
persisting across restarts under Light and Dark themes:

- **State Model & Persistence (`lib/appearance.ts`, `App.tsx`)**:
  - Defines `InterfaceMode = "code" | "work"` inside `AppearanceSettings` (`DEFAULT_APPEARANCE`
    sets `interfaceMode: "code"`), persisted under `localStorage` key
    `codex.desktop.appearance.v1` and mirrored to `config.toml` under
    `desktop.appearance.interfaceMode` via `writeConfigValue` (`keyPath: "desktop.appearance"`,
    `mergeStrategy: "replace"`).
  - Applies `data-interface-mode="code" | "work"` synchronously before paint on
    `document.documentElement` alongside `data-theme`, `data-font-scale`, `data-content-width`, and
    `data-motion`, and hydrates from `config/read` (`syncDesktopAppearanceFromConfig` /
    `syncAppearanceFromDesktopConfig`) when no local override is set.
  - `sanitizeAppearance()` validates `"code"` / `"work"` (falling back safely to `"code"`), and
    `resetAppearance()` restores `interfaceMode: "code"`.
- **Sidebar `"Interface mode"` Popover (`components/panels/ThreadList.tsx`, `components/panels/thread-list.css`, `components/panels/InterfaceModeMenu.tsx`, `components/panels/interface-mode-menu.css`)**:
  - Replaces the legacy sidebar-header workspace picker trigger on `.thread-list-workspace` with a
    dedicated mode trigger carrying `aria-label="Interface mode"`, `aria-haspopup="menu"`,
    `aria-expanded`, `aria-controls={open ? "interface-mode-menu" : undefined}`, and `title`.
    Visible button text reads **`Codex`** when `interfaceMode === "code"` and **`Work`** when
    `interfaceMode === "work"`, paired with `chevron-down` (`13px` `--text-muted`). Folder
    switching remains in the sidebar `Projects` tree and Composer `ProjectBar` (`ProjectPicker`).
  - Clicking `.thread-list-workspace` (or pressing `ArrowDown` / `ArrowUp` on the focused
    `.thread-list-workspace` trigger) opens `#interface-mode-menu` (`id="interface-mode-menu"`,
    `role="menu"`, `aria-label="Interface mode"`), anchored beneath (or flipped above)
    `.thread-list-workspace` inside viewport bounds with two `role="menuitemradio"` options
    (`aria-checked` + `--accent` `check` glyph):
    - **`Codex`** (`interfaceMode === "code"` — full coding tools, Git diff, terminal, worktrees).
    - **`Work`** (`interfaceMode === "work"` — focused chat, files, previews, and document workflows).
  - Keyboard & dismissal behavior: pressing `ArrowDown` / `ArrowUp` on `.thread-list-workspace` opens
    `#interface-mode-menu` with focus on the first/last option (while click / `Enter` / `Space`
    focuses the active `menuitemradio`); inside the menu, `ArrowDown` / `ArrowUp` cycle options,
    `Home` / `End` jump to first/last, `Enter` / `Space` / click selects the mode, closes
    `#interface-mode-menu`, and returns focus to `button[aria-label="Interface mode"]`; `Escape` /
    `Tab` dismiss returning focus, while outside pointerdown, window resize, and external scroll
    dismiss without stealing focus (internal menu scroll stays open).
- **Work-Mode Cleanup, Split-Tab Pruning & Non-Blocking Undo Notice (`App.tsx`)**:
  - Whenever `interfaceMode` transitions to `"work"` (from `#interface-mode-menu`,
    `Settings > General`, `CommandPalette`, or `config/read` hydration), `App.tsx` automatically:
    - Switches `view` from `"worktrees"` back to `"chat"`.
    - Closes `ReviewDialog` (`reviewOpen` → `false`), `HooksDialog` (`hooksOpen` → `false`),
      `RemoteControlDialog`, and `McpInspectorDialog`, and redirects away from hidden `Settings`
      (`config`, `experimental`) or `Tasks` (`processes`) sub-tabs.
    - Prunes all `"gitDiff"` and `"terminal"` entries from `splitTabs` while preserving `"file"`,
      `"sideChat"`, `"browser"`, and `"launcher"` tabs (updating `activeSplitTabId` to a remaining
      tab or closing Split View cleanly when no tabs remain), and displays a non-blocking
      `role="status"` notice with an **`Undo`** action when dev tabs were closed so the user can
      restore `"code"` mode and the closed tabs in one click.
  - Guards `codex:command` and menu/shortcut handlers so `"review"`, `"hooks"`, `"diff"`, `"mcp"`,
    `"remote"`, `"security"`, `"config"`, `"experimental"`, and `"fork"` commands are ignored in
    `"work"` mode.
- **Work-Mode Surface Hiding Across Shell, Settings, Previews & Rail Pages**:
  - **`IconRail` (`components/chrome/IconRail.tsx`)**: omits the `Worktrees` rail button
    (`aria-label="Worktrees"`) when `interfaceMode === "work"` while preserving `Chats`,
    `Workspace files`, `Plugins`, `Tasks`, `History`, `More`, `Apps`, `Auto update`, and avatar `Settings`.
  - **`RailMoreMenu` (`components/chrome/RailMoreMenu.tsx`)**: omits `Open Git diff` and
    `Open terminal` (`onOpenGitDiff` / `onOpenTerminal` omitted/hidden) when
    `interfaceMode === "work"` while preserving `New chat`, `New project…`, `Open folder…`,
    `Open side chat`, `Open browser preview`, `Outputs and sources`, `Web tools`, `Computer use`,
    `Settings…`, and `Restart engine`.
  - **`SettingsDialog` / `SettingsTabs` (`components/panels/SettingsTabs.tsx`, `SettingsDialog.tsx`)**:
    hides **`Config`** and **`Experimental`** tabs when `interfaceMode === "work"`.
  - **`TasksPage` (`components/rail/TasksPage.tsx`)**: hides the **`Background processes`** tab
    when `interfaceMode === "work"`, keeping `Automations` and `Thread goals`.
  - **`HistoryPage` (`components/rail/HistoryPage.tsx`)**: hides the `git-branch` icon /
    **`Fork`** (`Fork <title>`) thread action when `interfaceMode === "work"`.
  - **`FilePreviewPane` (`components/preview/FilePreviewPane.tsx`)**: renders file previews strictly
    read-only in `"work"` mode without the **`Edit file`** button (`edit: false`).
  - **`ShareConversationDialog` (`components/panels/ShareConversationDialog.tsx`)**: hides raw
    **`JSON`** and **`HTML`** format tabs in `"work"` mode, keeping the clean **`Markdown`**
    and **`Plain text`** export/share views.
  - **`FileBrowser` (`components/panels/FileBrowser.tsx`)**: hides the `Terminal` and `Git diff`
    tiles under `Open` when `interfaceMode === "work"` while keeping `Side chat`, `Page`, search,
    and workspace file operations intact.
  - **`AppsPage` (`components/rail/AppsPage.tsx`)**: hides `Integrated Terminal` (and `Git Diff
    Viewer` when `onLaunchGitDiff` is omitted) from `Workspace Tools` and updates category tab
    counts cleanly in `"work"` mode while keeping `Side Chat`, `Remote Control`, `Browser Preview`,
    `Document & Code Viewer`, `Desktop & Browser`, `Web & Router`, and `MCP Servers`.
  - **`CommandPalette` (`App.tsx`, `components/panels/CommandPalette.tsx`)**: hides developer-only
    items (`Open Git diff`, `Open Terminal`, `Start code review`, `Workspace hooks`, etc.) when
    `interfaceMode === "work"`, and exposes **`Interface mode: Code`** (also searchable via the
    `"codex"` keyword) and **`Interface mode: Work`** (with `active` badge on the selected mode)
    across both modes.
- **Composer, Empty Hero Chips, Work Instructions & `SideChatPane` Guards (`components/Composer.tsx`, `components/Transcript.tsx`, `components/preview/SideChatPane.tsx`, `App.tsx`)**:
  - When `interfaceMode === "work"`, `WORK_MODE_HIDDEN_SLASH_COMMANDS` filters `/diff`, `/review`,
    `/hooks`, `/config`, `/experimental`, `/mcp`, `/remote`, `/security`, and `/fork` out of
    `SLASH_COMMANDS` / `SIDE_SLASH_COMMANDS` in `SlashCommandPalette` and excludes them from
    `findExactSlashCommand` dispatch.
  - Direct host shell mode (`!<cmd>`) is disabled in `"work"` mode: messages beginning with `!`
    (including bare `!` and `!<cmd>`) are treated as ordinary chat text and sent via normal
    `turn/start` without rendering `"Enter a shell command after !..."`, opening `role="region"
    aria-label="Direct shell command confirmation"`, or calling `thread/shellCommand`.
  - Empty `"work"` transcripts display Work-focused starter prompt chips (document/research/summary
    prompts), and `turn/start` / `thread/start` attach concise Work-mode developer instructions
    tailored to document/knowledge workflows when `interfaceMode === "work"`.
- **Transcript Simplification (`components/transcript/ActivityGroup.tsx`, `components/items/FileChangeCard.tsx`)**:
  - **`ActivityGroup`**: renders **`Working for <duration>`** (or `Working`) live while a turn is
    running—alongside a live summary step label (`Thinking`, `Running command`, `Updating files`,
    `Searching web`, `Inspecting image`, `Using tool`, `Coordinating agents`, or `Working`) when
    collapsed—and **`Worked for <duration>`** (or `Worked`) once completed. In `"code"` mode,
    defaults `open` to `running` and folds when the turn completes; in `"work"` mode, starts and
    remains collapsed by default (`open === false`, `aria-expanded="false"`) even while
    `running === true`, while remaining manually clickable via `.activity-group-header` to expand
    and collapse at any time (with peeking while running auto-collapsing on completion).
  - **`FileChangeCard`**: in `"work"` mode, hides `<DiffDetail>` (`diff · <path>` `<details>` block)
    and renders per-file action button **`Preview`** (`aria-label="Preview <path>"`, dispatching
    `codex:open-file` with `{ path, edit: false }`) instead of **`Open in editor`**
    (`aria-label="Open <path> in editor"`, `{ path, edit: true }`).
- **`Settings > General` Control (`components/settings/GeneralSettingsPanel.tsx`)**:
  - Adds an `"Interface mode"` control row inside the `Appearance` section containing
    `<div className="settings-segmented" role="radiogroup" aria-label="Interface mode">` with
    `<button role="radio">` options **`Code`** and **`Work`**, synchronized bidirectionally with
    `#interface-mode-menu` and `CommandPalette`.
- **Light & Dark CSS Token Compliance (`styles/tokens.css`, `thread-list.css`, `interface-mode-menu.css`, `settings.css`)**:
  - Zero hardcoded color literals: `#interface-mode-menu`, `.thread-list-workspace`,
    `.settings-segmented`, and Work-mode transcript rows consume `tokens.css` variables exclusively
    (`--bg-overlay`, `--bg-hover`, `--bg-selected`, `--bg-active`, `--border`, `--text`,
    `--text-secondary`, `--text-muted`, `--accent`, `--shadow-menu`), preserving WCAG AA contrast
    in both `:root` (Light `#fcf8f1` / `#ffffff`) and `:root[data-theme="dark"]` (Dark `#101114` /
    `#17181c` / `#1e2026`).

---

### 49. System Tray & Background Mode (`src-tauri/src/tray.rs`, `lib/api/tray.ts`, `GeneralSettingsPanel.tsx`)

- **Rust System Tray (`src-tauri/src/tray.rs`, `menu.rs`, `lib.rs`)**:
  - Uses Tauri v2 `"tray-icon"` feature (`TrayIconBuilder::with_id("main-tray")`) and manages `Arc<TrayRuntimeFlags>`.
  - Tray menu items: **`Open Codex Desktop`** (shows/focuses `"main"`), **`New Chat`** (restores + emits `desktop://new-chat`), **`Tasks & Automations`** (restores + emits `desktop://open-tasks`), **`Settings…`** (restores + emits `desktop://settings`), separator, and **`Exit Codex Desktop`** (`request_app_exit`).
  - Left-clicking / double-clicking the tray icon or firing macOS `RunEvent::Reopen` restores and focuses the `"main"` window.
  - When `keepInMenuBar` (`true` by default, persisted in `<CODEX_HOME>/desktop-shell.json`) and `trayAvailable` are both `true` (and not `quitting`), `WindowEvent::CloseRequested` and `desktop_close_window` hide `"main"` instead of destroying it, and `RunEvent::ExitRequested` (`code == None`) calls `api.prevent_exit()` so scheduled automations and active engine turns continue running in the background.
  - **Exit Codex Desktop** in the tray menu, **File → Quit** (`WindowBar.tsx` / `menu.rs` `CmdOrCtrl+Q`), or programmatic `request_app_exit` sets `quitting = true`, closes child webviews, shuts down `Hub`, and calls `exit(0)`.
- **Settings & Frontend Sync (`lib/appearance.ts`, `components/settings/GeneralSettingsPanel.tsx`, `App.tsx`)**:
  - Adds **`Keep in menu bar`** (`role="switch"`, `aria-label="Keep in menu bar"`, default `true`) in **Settings → General → Appearance**, persisted alongside appearance (`localStorage`, `desktop.appearance`) and synced to Rust via `desktop_set_keep_in_menu_bar`.
  - `App.tsx` handles `desktop://open-tasks` (`setView("tasks")`) and checks due automations on `window` `focus` and `document` `visibilitychange` as well as the 15s timer.

---

### 50. Motion & Micro-Interactions (`styles/tokens.css`, `styles/motion.css`, `app.css`)

- **Design Tokens (`styles/tokens.css`)**:
  - Motion curves: `--ease-out-smooth`, `--ease-out-expo`, `--ease-spring`, `--ease-standard`.
  - Durations: `--dur-micro` (`140ms`), `--dur-fast` (`175ms`), `--dur-normal` (`220ms`), `--dur-panel` (`240ms`), plus `--shadow-composer-focus`.
  - Enforces reduced-motion overrides via both `:root[data-motion="reduced"]` and `@media (prefers-reduced-motion: reduce)`.
- **Unified Animation Layer (`styles/motion.css`)**:
  - Pure GPU-composited (`opacity`, `transform`) entrances terminating at `opacity: 1; transform: none;` across `<dialog[open]>` modals + `::backdrop`, floating popovers/menus, `.app-sidebar` / `.app-browser` / `.right-panel` / rail pages, `.transcript-entry`, accordions (`details[open]`, `.activity-group-body`), approval/live progress/banner cards, switch springs, `300ms` context meter fill glides, document card hover lift, and smooth breathing caret pulse (`agent-message.css`).
  - Zero hardcoded color literals (`motion.css`) and `overflow: hidden` clipping on `.app-shell` / `.app-body` so layout bounds (`horizontal_overflow: false`) stay untouched.

---

### 51. Cross-Platform Auto-Update & IconRail Update Trigger (`src-tauri/src/updater.rs`, `lib/api/updater.ts`, `AutoUpdateDialog.tsx`, `IconRail.tsx`)

- **Rust Dependency-Free Updater (`src-tauri/src/updater.rs`)**:
  - Commands registered at module root (`desktop_updater_info`, `desktop_updater_check`, `desktop_updater_download`, `desktop_updater_install`) with standalone tests runnable via `rustc --edition 2021 --test --cfg updater_standalone`.
  - Queries `https://github.com/AMD-hackton/codex-desktop/releases/latest/download/release-manifest.json` (configurable via `CODEX_DESKTOP_UPDATE_MANIFEST_URL` with loopback HTTP support for local verification, falling back to `https://api.github.com/repos/AMD-hackton/codex-desktop/releases/latest`), compares semver against `CARGO_PKG_VERSION`, selects platform assets (`Windows x64` `-setup.exe`/`.msi`, `macOS arm64` `aarch64.dmg`, `macOS x64` `x64.dmg`, `Linux x64` `.AppImage`/`.deb`/`.rpm`), downloads via `curl -q -K -`, enforces pure-Rust FIPS 180-4 SHA-256 checksum verification (deleting `.part` files on mismatch), and installs/launches OS-appropriate packages after re-verifying SHA-256.
- **IconRail Replacement & Settings Trigger (`IconRail.tsx`, `icon-rail.css`, `tokens.css`)**:
  - Replaces the bottom `help` `(!)` button with `.icon-rail__update-btn` (`26×26` circular terracotta button using `--update-btn-bg` / `--update-btn-fg`, `<Icon name="auto-update" />`, `aria-label="Auto update"`), rendered **only when a newer release version is available** (`updateAvailable === true`) and hidden when up-to-date, idle, or offline.
  - Promotes `.icon-rail__avatar` below it to a clickable `<button aria-label="Settings">` triggering `onOpenSettings`, paired with `RailMoreMenu` `Settings…`, `TopBar` → `More` → `Settings`, `WindowBar` `File` → `Settings…`, `Help` → `Check for Updates…`, `CommandPalette` `Check for Updates`, and `Settings > About > Check for updates…`.
- **Auto-Update Modal (`components/panels/AutoUpdateDialog.tsx`, `auto-update-dialog.css`)** — fully automatic, progress-only:
  - Opening the dialog (rail `Auto update`, `Help → Check for Updates…`, Settings › About, Command Palette) immediately runs `runAutoUpdateFlow()` in `App.tsx`: (re)check if no newer release is cached → pick `recommendedAsset` (backend already filters by OS/arch: Windows `-setup.exe`/`.msi`, macOS `aarch64`/`x64` `.dmg`, Linux `.deb`/`.AppImage`/`.rpm`) → `desktop_updater_download` (SHA-256 verified, tampered files deleted) → `desktop_updater_install`. **No Download / Install buttons**; a `useRef` guard prevents double starts, background checks are skipped while it runs, and closing the dialog does not cancel it (reopening shows live progress; an already-installed update is not restarted).
  - UI: header `Auto Update` (`v<current> → <tag> · <platform>`), `role="status"` headline (`Downloading <asset> (<size>)…` → `Installing update…` → installer message), indeterminate `role="progressbar"` (`Update progress`, turns green when done / red on error) and a 2-step list (`Downloading & verifying SHA-256…` → `Downloaded & verified`, `Installing…` → `Installed`). On success shows the optional copyable `commandHint` (e.g. `sudo apt install …`) plus `Close`; on failure shows `role="alert"` (e.g. `SHA-256 mismatch`), `Try again`, `View releases on GitHub`, `Close`. `Up to date` is shown when no newer release exists. Controls (`Close`, persisted `Automatically check for updates` switch, `codex.desktop.updater.v1`) are hidden while busy.

---

### 52. Router Namespace Compatibility Bridge & Multi-Agent Runtime (`src-tauri/src/proxy.rs`, `src-tauri/src/provider.rs`, `src-tauri/src/rpc.rs`)

- **Localhost `RouterNamespaceBridge` (`src-tauri/src/proxy.rs`, mirrored in `.cursor/skills/verify-codex-desktop/scripts/router_bridge.py`)**:
  - Binds an ephemeral loopback HTTP server (`127.0.0.1:0`, exposing `local_base_url()` preserving any upstream base path such as `/v1`) when `Hub::start_inner` spawns `codex app-server` for a configured router provider.
  - `ProviderConfig::overrides_with_base_url` / `apply_with_base_url` / `apply_extended_with_base_url` inject `model_providers.<id>.base_url = <local_base_url>` for the engine wire transport while **keeping `CODEX_PROVIDER_BASE_URL` pointed at the real upstream router URL** (`ProviderConfig.base_url`) so `codex-web-search` (`/v1/search`) and `codex-web-fetch` (`/v1/web/fetch`) skills call the upstream router directly.
  - Stored per-generation inside `Hub.bridge` (`Arc<Mutex<Option<(u64, RouterNamespaceBridge)>>>`), automatically dropped on failed spawn, superseded restart / `Hub::teardown` (`provider_logout`, window close, tray quit), and `reader_task` EOF exit.
- **Request Flattening & Response Unflattening**:
  - Translates OpenAI Responses API `"type": "namespace"` tool declarations into flat top-level function/custom tool specs for third-party routers: `functions` unwraps bare without prefix; first non-`mcp__*` namespace keeps bare names unless colliding; `mcp__*` namespaces and collisions prefix `<ns>__<name>` (enforcing a 64-character cap with FNV-1a hash fallback and collision numbering).
  - Strips `defer_loading` and recursively strips boolean `"encrypted"` schema markers (without deleting property names inside `"properties"` / `"$defs"` / `"definitions"`), rewrites `input` history items and `tool_choice` tool names to match wire names, strips `"namespace"`, `"encrypted_function_args"`, and `"internal_chat_message_metadata_passthrough"` on outgoing requests, and translates V2 `"type": "agent_message"` input items (concatenating `input_text`/`output_text`/`encrypted_content` segments or falling back to `Message from <author> to <recipient>`) into standard `{"type": "message", "role": "user", "content": [{"type": "input_text", "text": ...}]}` items without `amsg_` `id`/`author`/`recipient` fields.
  - Streams upstream requests through `curl -q -sS -N -D - -K -` (credentials sent only over stdin `-K -` and request bodies via mode `0600` temp files, never in `argv`, filtering `host`/`content-length`/`transfer-encoding`/`connection`/`expect`/`accept-encoding`, and skipping `1xx` / `200 Connection established` status blocks), unflattening SSE events (`response.output_item.added`, `response.output_item.done`, `response.completed`, `response.incomplete`, etc.) and non-streaming JSON responses back to `"name"` + `"namespace"`. When unflattening a `"type": "function_call"` back to `namespace == "collaboration"` for `spawn_agent`, `send_message`, or `followup_task` with `encrypted_function_args` missing/`null`, injects `"encrypted_function_args": []` so Codex reads the plaintext arguments directly.
- **Multi-Agent v2 Defaults & Card Polish (`src-tauri/src/router.rs`, `src-tauri/src/provider.rs`, `router_bridge.py`, `CollabAgentCard.tsx`, `tool-row.css`)**:
  - `ensure_default_multi_agent_v2_config` upgrades legacy `[features].multi_agent = true` to `multi_agent_v2 = true` or inserts `multi_agent_v2 = true` under `[features]` in `$CODEX_HOME/config.toml` before spawning `codex app-server` (while respecting explicit `multi_agent_v2 = false` / `[features.multi_agent_v2]` / inline `features = { ... }` opt-outs, and falling back to `-c features.multi_agent_v2=true` if `config.toml` is not writable).
  - `desktop-router-catalog.json` entries publish `"multi_agent_version": null` (and `refresh_catalog_entry_metadata` migrates any previously stamped non-null value back to `null`) so `/root` uses `features.multi_agent_v2` from config while spawned workers avoid recursively inheriting `wait_agent`/`spawn_agent` loops and toggling `multi_agent_v2 = false` remains unobstructed. Sub-agent instructions include `fork_turns: "none"` guidance for independent subtasks alongside V1/V2 collaboration tools (`spawn_agent`, `wait_agent`, `send_input`, `send_message`, `followup_task`, `list_agents`, `interrupt_agent`, `close_agent`).
  - `CollabAgentCard` distinguishes active vs completed waits (`Waiting for sub-agents` / `Waited for sub-agents` when `receivers` are empty) and `.tool-row__head` uses `line-height: 1.35` (`min-height: 28px`) so descenders in sub-agent/tool rows are not bottom-clipped.

---

### 53. Streaming Render Isolation — Two-Revision Store (`store/appStore.ts`)

- `AppStore` exposes two `useSyncExternalStore` sources: `subscribe`/`getSnapshot` (bumps on **every** change, incl. per-token deltas) and `subscribeShell`/`getShellSnapshot` (`shellRevision`, bumps on everything **except** hot deltas to an already-existing item: `item/agentMessage/delta`, `item/reasoning/textDelta`/`summaryTextDelta`, `item/plan/delta`, `item/commandExecution/outputDelta`, `item/fileChange/outputDelta`, `item/mcpToolCall/progress`, `item/commandExecution/terminalInteraction`). Both are flushed in the same `requestAnimationFrame` batch.
- **Shell subscribers** (must not depend on streaming text): `App.tsx`, `Composer.tsx`, `ApprovalStack.tsx`, `InlineMentionPalette.tsx`, `PluginsPage.tsx`, `SkillsTab.tsx`, `SettingsPluginsPanel.tsx`.
- **Full subscribers** (render item text): `Transcript.tsx`, `SideChatPane.tsx`, `SubAgentRow.tsx`, `CollabAgentCard.tsx`, `ShareConversationDialog.tsx`.
- Rule: a component that reads item text/output that changes via the deltas above must use `store.subscribe`; anything else should use `store.subscribeShell`. Measured with the `stream benchmark` fixture (400 deltas): `App` renders 154 → 12, `Composer` 160 → 16 per turn.
- **Per-frame coalescing.** Store notifications were already batched per `requestAnimationFrame` (one `subscribe`/`subscribeShell` notification per frame). State writes are now coalesced too: `items` is a getter that marks the array as shared; `updateItemRef` / `appendItem` copy the array only on the first write after a read and patch that private copy for every further delta in the same frame (item objects are still replaced, never mutated). With the `stream burst` fixture (1,500 items + 3,000 deltas in bursts of 50/frame) this is 10 array copies instead of ~7,500. Internal store code must use `this._items` for reads; assigning `this.items = …` marks the new array as shared.

---

### 54. Workspace CWD Scoping, Skill/AGENTS De-Bloating & Runtime/Security Hardening

- **Workspace `cwd` retargeting, cold-boot safe `Codex Workspace` & `startTurn` scoping (`App.tsx`, `ThreadList.tsx`, `Composer.tsx`, `SideChatPane.tsx`, `src-tauri/src/lib.rs`, `fake-codex-server.py`)**:
  - Cold-boot default cwd resolution avoids running inside system root `/` or sensitive host folders by targeting a safe **`Codex Workspace`** directory (`resolve_default_cwd` / workspace initialization) when no explicit workspace or `CODEX_CWD` is selected.
  - `chooseWorkspace`, `createProject`, `clearWorkspace`, and clicking an inactive single-folder project row in `ThreadList` immediately retarget an empty, non-running `"New chat"` (`store.items.length === 0` or pending start) to the chosen folder — or back to `engineDefaultCwd` when clearing via `"Don’t work in a project"` / `clearWorkspace` — while leaving non-empty open transcripts untouched.
  - `Composer`, `SideChatPane`, and `handleRetryTurn` (in `App.tsx` and `SideChatPane.tsx`) forward the active `cwd` in `turn/start`, and `.cursor/skills/verify-codex-desktop/scripts/fake-codex-server.py` honors `turn/start.cwd` on the active thread record.
- **On-demand built-in skill install & `AGENTS.md` de-bloating (`src/lib/curatedSkills.ts`, `src-tauri/src/provider.rs`)**:
  - `academic-research-suite` is **no longer unpacked (858 files) onto disk during first `--gate` boot**; instead it remains available offline via 1-click installation from **Built-in & Curated Skills** (`public/curated-skills/academic-research-suite.zip`, `enabled: true` when installed by the user), while any legacy `"3.24.6"` ARS install is still migrated to disabled (`"3.24.6-optin"` / `enabled: false`) without overriding manual user toggles.
  - `syncRouterSkillsAgentsIndex` strips any legacy `<!-- codex-desktop:skills-index:start/end -->` block from `$CODEX_HOME/AGENTS.md` (preserving user instructions outside the markers) instead of duplicating native `<skills_instructions>`, and router-backed launches cap `skills.max_context_tokens` at `2_500` (with router catalog `truncation_policy` `{ mode: "tokens", limit: 6_000 }`).
- **Catalog bootstrap, IPC hardening, proxy normalization & overflow handling (`src-tauri/src/{lib,provider,proxy,updater}.rs`, `router_bridge.py`, `App.tsx`, `appStore.ts`, `tokens.ts`, `redaction.ts`, `Composer.tsx`, `SideChatPane.tsx`)**:
  - `app_start` enforces a bounded 3s timeout on router model bootstrap (`router_catalog_needs_bootstrap` / `router_catalog_contains_model`), populates `desktop-router-catalog.json` via `ensure_model_in_router_catalog` before spawning `codex`, and prevents slow upstream routers from stalling app launch.
  - `provider_list_models` and `provider_list_web_models` enforce an origin guard against non-configured remote `baseUrl` overrides (restricting arbitrary URL/key exfiltration via IPC).
  - `updater.rs` enforces host pinning on release manifest and download URLs (requiring trusted GitHub/release hosts or explicit `CODEX_DESKTOP_UPDATE_MANIFEST_URL` / loopback verification overrides) alongside strict ARM64 vs x64 asset filtering.
  - `reloadEngineRouterCatalogConfig` reloads `desktop-router-catalog.json` via `config/batchWrite` (`skills.max_context_tokens = 2500`, `model_context_window = null`, `model_auto_compact_token_limit = null`, `reloadUserConfig: true`) on boot, model selection/refresh, and `autoCompactPercent` updates.
  - Router catalog metadata (`provider.rs` and `router_bridge.py`) appends workspace & single-read skill discipline (`ROUTER_WORKSPACE_AND_CONTEXT_INSTRUCTIONS`) into `base_instructions` and `model_messages.instructions_template`, while `RouterNamespaceBridge` (`proxy.rs` and `router_bridge.py`) handles chunked SSE stream framing, normalizes `response.completed` / `response.incomplete` token usage (including Anthropic `cache_creation_input_tokens` and split-cache folding when `cached_tokens > input_tokens`, `prompt_tokens`/`completion_tokens` backfill, and cache double-count deduplication in `total_tokens`), and rewrites HTTP `400`/`413` context-overflow errors (including `413` + `context_length_exceeded`) to HTTP `400` `invalid_request_error` / `context_length_exceeded`.
  - `AppStore` (`store/appStore.ts`) caches per-thread usage in `threadUsageById` across thread switches, `activeContextTokens` (`lib/format/tokens.ts`) handles zero `last.totalTokens` via `last.inputTokens + last.outputTokens` without falling through to cumulative `total`, and `Composer` / `SideChatPane` trigger auto-compaction on context-overflow turn failures (`isContextOverflowErrorText`) when the thread queue is empty.
  - `lib/security/redaction.ts` expands `TOKEN_PATTERNS` and text/JSON secret detection to cover JWTs, Stripe, GitLab (`glpat-`), npm (`npm_`), PyPI (`pypi-`), HuggingFace (`hf_`), SendGrid (`SG.`), Azure SAS (`?sig=...`), and `Cookie:` / `Set-Cookie:` headers while preserving safe placeholders (`<YOUR_KEY>`, `***`).
- **Portable Python 3.12 + `uv` Runtime & `Settings > About` Setup (`src-tauri/src/python_runtime.rs`, `src-tauri/src/lib.rs`, `components/SettingsDialog.tsx`, `.github/workflows/desktop-release.yml`, `desktop-tauri/.gitignore`)**:
  - Release packaging (`.github/workflows/desktop-release.yml`, `bundle_python=true` default) SHA-256 verifies and bundles `binaries/uv` (`astral-sh/uv`, `externalBin`) alongside `resources/python-runtime.tar.gz` (`astral-sh/python-build-standalone`, `bundle.resources`, excluded from git via `src-tauri/resources/` in `desktop-tauri/.gitignore`), recording `uv_version`, `python_version`, and `python_standalone_tag` in `release-manifest.json` and `RELEASE_NOTES.md`.
  - `src-tauri/src/python_runtime.rs` (standalone unit tests runnable via `rustc --edition 2021 --test --cfg python_runtime_standalone`) unpacks and provisions an isolated runtime environment under `$CODEX_HOME/runtime/` with pre-installed document libraries (`reportlab`, `pypdf`, `python-docx`, `openpyxl`, `python-pptx`, `pillow`) and exports `CODEX_PYTHON_BIN` and `CODEX_UV_BIN` to `codex app-server` (while honoring explicit `CODEX_PYTHON_BIN` / `CODEX_UV_BIN` overrides).
  - Exposes Tauri commands `desktop_python_runtime_status` and `desktop_python_runtime_prepare`; **`Settings > About > Build information`** (`components/SettingsDialog.tsx`) renders a **`Portable Python (uv)`** status field and a **`Prepare Python`** button to inspect or initialize/repair the `$CODEX_HOME/runtime/` environment on demand.
