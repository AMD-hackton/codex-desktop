import type { CommandPaletteItem } from "../../components/panels/CommandPalette";
import type { SettingsTabKey } from "../../components/panels/SettingsTabs";
import type { GitDiffScope } from "../api/git";
import type { AppearanceSnapshot, InterfaceMode } from "../appearance";

export interface CommandPaletteBuilderInput {
  shortcutMod: string;
  connected: boolean;
  sidebarOpen: boolean;
  rightPanelOpen: boolean;
  splitOpen: boolean;
  isWorkMode: boolean;
  threadId: string | null;
  appearance: Pick<AppearanceSnapshot, "resolvedTheme" | "theme" | "fontScale">;
  actions: {
    openNewChat: () => void | Promise<void>;
    toggleSidebar: () => void;
    toggleRightPanel: () => void;
    setChatView: () => void;
    toggleSplit: () => void;
    openGitDiffTab: (opts?: { scope?: GitDiffScope }) => void;
    openSideChatTab: () => void;
    openTerminalTab: () => void;
    openBrowserPreviewTab: () => void;
    openTranscriptSearch: () => void;
    openSettings: (tab?: SettingsTabKey) => void;
    openAutoUpdateDialog: () => void;
    handleToggleDarkMode: () => void;
    setInterfaceMode: (mode: InterfaceMode) => void;
    stepFontScale: (delta: -1 | 0 | 1) => void;
    openReviewDialog: () => void;
    openHooksDialog: () => void;
    openMemoriesDialog: () => void;
    openShareDialog: () => void;
    openRemoteControlDialog: () => void;
    openMcpInspectorDialog: () => void;
    restart: () => void;
  };
}

export function buildCommandPaletteItems(
  input: CommandPaletteBuilderInput,
): CommandPaletteItem[] {
  const {
    shortcutMod,
    connected,
    sidebarOpen,
    rightPanelOpen,
    splitOpen,
    isWorkMode,
    threadId,
    appearance,
    actions,
  } = input;

  return [
    {
      id: "new-chat",
      label: "New chat",
      category: "Workspace",
      description: "Start a new conversation in the active workspace",
      shortcut: `${shortcutMod}+N`,
      keywords: ["thread", "conversation", "create"],
      disabled: !connected,
      onSelect: () => {
        void actions.openNewChat();
      },
    },
    {
      id: "toggle-sidebar",
      label: "Toggle sidebar",
      category: "Workspace",
      description: sidebarOpen ? "Hide the thread sidebar" : "Show the thread sidebar",
      shortcut: `${shortcutMod}+B`,
      keywords: ["threads", "panel", "nav"],
      active: sidebarOpen,
      onSelect: () => actions.toggleSidebar(),
    },
    {
      id: "toggle-right-panel",
      label: "Toggle Outputs & sources",
      category: "Workspace",
      description: rightPanelOpen
        ? "Hide Outputs & sources inspector"
        : "Show Outputs & sources inspector",
      shortcut: `${shortcutMod}+Shift+B`,
      keywords: ["inspector", "right panel", "outputs", "sources"],
      active: rightPanelOpen,
      onSelect: () => {
        actions.setChatView();
        actions.toggleRightPanel();
      },
    },
    {
      id: "toggle-split",
      label: "Toggle split view",
      category: "Workspace",
      description: splitOpen ? "Close the split workspace pane" : "Open the split workspace pane",
      keywords: ["pane", "split", "tabs"],
      active: splitOpen,
      onSelect: () => {
        actions.setChatView();
        actions.toggleSplit();
      },
    },
    {
      id: "find-in-conversation",
      label: "Find in conversation",
      category: "Workspace",
      description: "Search messages and activity in the current chat",
      shortcut: `${shortcutMod}+F`,
      keywords: ["find", "search", "transcript", "message"],
      disabled: !threadId,
      onSelect: () => {
        actions.setChatView();
        actions.openTranscriptSearch();
      },
    },
    ...(!isWorkMode
      ? [
          {
            id: "open-git-diff",
            label: "Open Git diff",
            category: "Workspace",
            description: "Inspect repository changes in split view",
            keywords: ["diff", "git", "changes", "review"],
            onSelect: () => actions.openGitDiffTab({ scope: "head" }),
          },
        ]
      : []),
    {
      id: "open-side-chat",
      label: "Open Side chat",
      category: "Workspace",
      description: "Open a parallel side conversation in split view",
      keywords: ["sidechat", "split", "chat"],
      onSelect: () => actions.openSideChatTab(),
    },
    ...(!isWorkMode
      ? [
          {
            id: "open-terminal",
            label: "Open Terminal",
            category: "Workspace",
            description: "Open an interactive terminal tab in split view",
            keywords: ["shell", "bash", "pty", "console"],
            onSelect: () => {
              actions.setChatView();
              actions.openTerminalTab();
            },
          },
        ]
      : []),
    {
      id: "open-browser",
      label: "Open Browser preview",
      category: "Workspace",
      description: "Open the built-in browser preview pane",
      keywords: ["web", "preview", "url"],
      onSelect: () => {
        actions.setChatView();
        actions.openBrowserPreviewTab();
      },
    },
    {
      id: "settings-general",
      label: "Open Settings",
      category: "Settings",
      description: "Open application settings",
      shortcut: `${shortcutMod}+,`,
      keywords: ["preferences", "general", "appearance"],
      onSelect: () => actions.openSettings("general"),
    },
    {
      id: "settings-model",
      label: "Settings: Model",
      category: "Settings",
      description: "Select model and reasoning effort",
      keywords: ["llm", "reasoning", "effort"],
      onSelect: () => actions.openSettings("model"),
    },
    {
      id: "settings-permissions",
      label: "Settings: Permissions",
      category: "Settings",
      description: "Manage approval and sandbox permission profiles",
      keywords: ["approvals", "sandbox", "security"],
      onSelect: () => actions.openSettings("permissions"),
    },
    ...(!isWorkMode
      ? [
          {
            id: "settings-config",
            label: "Settings: Config",
            category: "Settings",
            description: "Inspect effective config layers and config.toml",
            keywords: ["toml", "configuration", "layers"],
            onSelect: () => actions.openSettings("config"),
          },
          {
            id: "settings-experimental",
            label: "Settings: Experimental",
            category: "Settings",
            description: "Toggle experimental engine feature flags",
            keywords: ["flags", "beta", "features"],
            onSelect: () => actions.openSettings("experimental"),
          },
        ]
      : []),
    {
      id: "settings-plugins",
      label: "Settings: Plugins",
      category: "Settings",
      description: "Manage plugins, MCP servers, skills, and marketplaces",
      keywords: ["mcp", "skills", "extensions"],
      onSelect: () => actions.openSettings("plugins"),
    },
    {
      id: "settings-web-tools",
      label: "Settings: Web tools",
      category: "Settings",
      description: "Configure web search and web fetch tools",
      keywords: ["search", "fetch", "browser"],
      onSelect: () => actions.openSettings("web-tools"),
    },
    {
      id: "settings-computer-use",
      label: "Settings: Computer use",
      category: "Settings",
      description: "Configure allowed apps and browser extension",
      keywords: ["desktop", "automation", "chrome", "edge"],
      onSelect: () => actions.openSettings("computer-use"),
    },
    {
      id: "settings-about",
      label: "Settings: About",
      category: "Settings",
      description: "Build info, engine version, and session diagnostics",
      keywords: ["version", "diagnostics", "info"],
      onSelect: () => actions.openSettings("about"),
    },
    {
      id: "check-for-updates",
      label: "Check for Updates",
      category: "Settings",
      description: "Check GitHub releases and install SHA-256 verified updates",
      keywords: ["auto update", "upgrade", "version", "release", "download"],
      onSelect: () => actions.openAutoUpdateDialog(),
    },
    {
      id: "toggle-theme",
      label:
        appearance.resolvedTheme === "dark"
          ? "Switch to Light mode"
          : "Switch to Dark mode",
      category: "Appearance",
      description: `Current theme: ${appearance.theme} (${appearance.resolvedTheme})`,
      shortcut: `${shortcutMod}+Shift+D`,
      keywords: ["theme", "dark", "light", "color"],
      onSelect: () => actions.handleToggleDarkMode(),
    },
    {
      id: "interface-mode-code",
      label: "Interface mode: Code",
      category: "Appearance",
      description:
        "Show all developer tools including worktrees, Git diff, terminal, review, and hooks",
      keywords: ["interface", "mode", "code", "codex", "developer", "work", "layout"],
      active: !isWorkMode,
      onSelect: () => {
        actions.setInterfaceMode("code");
      },
    },
    {
      id: "interface-mode-work",
      label: "Interface mode: Work",
      category: "Appearance",
      description:
        "Focus on chat, files, side chat, and preview without developer tools",
      keywords: ["interface", "mode", "work", "focus", "simple", "code", "layout"],
      active: isWorkMode,
      onSelect: () => {
        actions.setInterfaceMode("work");
      },
    },
    {
      id: "font-zoom-in",
      label: "Font size: Zoom in",
      category: "Appearance",
      description: "Increase UI and transcript text size",
      shortcut: `${shortcutMod}+=`,
      keywords: ["text", "scale", "larger", "zoom"],
      onSelect: () => {
        actions.stepFontScale(1);
      },
    },
    {
      id: "font-zoom-out",
      label: "Font size: Zoom out",
      category: "Appearance",
      description: "Decrease UI and transcript text size",
      shortcut: `${shortcutMod}+-`,
      keywords: ["text", "scale", "smaller", "zoom"],
      onSelect: () => {
        actions.stepFontScale(-1);
      },
    },
    {
      id: "font-zoom-reset",
      label: "Font size: Reset default",
      category: "Appearance",
      description: "Reset text size to default",
      shortcut: `${shortcutMod}+0`,
      keywords: ["text", "scale", "reset", "default", "zoom"],
      active: appearance.fontScale === "md",
      onSelect: () => {
        actions.stepFontScale(0);
      },
    },
    ...(!isWorkMode
      ? [
          {
            id: "start-review",
            label: "Start code review",
            category: "Tools",
            description: "Run a structured code review on workspace or commit changes",
            keywords: ["review", "git", "pr"],
            disabled: !connected || !threadId,
            onSelect: () => actions.openReviewDialog(),
          },
          {
            id: "workspace-hooks",
            label: "Workspace hooks",
            category: "Tools",
            description: "Inspect configured lifecycle hooks",
            keywords: ["hooks", "events", "lifecycle"],
            disabled: !connected,
            onSelect: () => actions.openHooksDialog(),
          },
        ]
      : []),
    {
      id: "thread-memories",
      label: "Thread memories",
      category: "Tools",
      description: "Manage thread memory mode or reset memories",
      keywords: ["memory", "memories", "context"],
      disabled: !connected || !threadId,
      onSelect: () => actions.openMemoriesDialog(),
    },
    {
      id: "share-conversation",
      label: "Share / Export Conversation",
      category: "Workspace",
      description: isWorkMode
        ? "Export or share the current conversation as Markdown or Plain text"
        : "Export or share the current conversation as Markdown, JSON, HTML, or Plain text",
      shortcut: `${shortcutMod}+Shift+E`,
      keywords: isWorkMode
        ? ["share", "export", "markdown", "text", "plain text", "download"]
        : ["share", "export", "markdown", "json", "html", "text", "plain text", "download"],
      disabled: !threadId,
      onSelect: () => actions.openShareDialog(),
    },
    ...(!isWorkMode
      ? [
          {
            id: "remote-control",
            label: "Remote Control",
            category: "Tools",
            description: "Configure and pair remote Codex environments",
            keywords: ["remote", "control", "pair", "environment"],
            onSelect: () => actions.openRemoteControlDialog(),
          },
          {
            id: "mcp-inspector",
            label: "MCP Inspector",
            category: "Tools",
            description: "Inspect MCP server tools, resources, and templates",
            keywords: ["mcp", "inspector", "tools", "resources", "servers"],
            onSelect: () => actions.openMcpInspectorDialog(),
          },
        ]
      : []),
    {
      id: "security-sandbox-settings",
      label: "Security & Sandbox Settings",
      category: "Settings",
      description: "Review Guardian approvals, Windows Sandbox readiness, and managed requirements",
      keywords: ["security", "guardian", "sandbox", "permissions", "requirements"],
      onSelect: () => actions.openSettings("permissions"),
    },
    ...(!isWorkMode
      ? [
          {
            id: "restart-engine",
            label: "Restart engine",
            category: "Tools",
            description: "Restart the Codex engine sidecar process",
            keywords: ["restart", "reconnect", "sidecar", "engine"],
            onSelect: () => actions.restart(),
          },
        ]
      : []),
  ];
}
