import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import { isVisibleMcpServer } from "../../lib/api/advanced";
import { listMcpServerStatus, mcpServerOauthLogin } from "../../lib/api/plugins";
import {
  getAppearanceSnapshot,
  subscribeAppearance,
  type InterfaceMode,
} from "../../lib/appearance";
import {
  defaultComputerUseState,
  loadComputerUseState,
  setBrowserEnabled,
  setToolEnabled,
  type BrowserId,
  type ComputerUseState,
  type ComputerUseToolKey,
} from "../../lib/computerUse";
import {
  errorMessage,
  MCP_OAUTH_COMPLETED_EVENT,
  openExternalAuthUrl,
  safeExternalUrl,
  type McpOauthCompletedDetail,
} from "../../lib/plugins";
import type { McpAuthStatus } from "../../lib/protocol/v2/McpAuthStatus";
import type { McpServerStatus } from "../../lib/protocol/v2/McpServerStatus";
import {
  defaultWebToolsState,
  loadWebToolsState,
  setWebToolEnabled,
  type WebToolKind,
  type WebToolsState,
} from "../../lib/webTools";
import { store } from "../../store/appStore";
import { ComputerUseIcon } from "../computer-use/ComputerUseIcons";
import "../computer-use/computer-use.css";
import { Icon, type IconName } from "../icons";
import type { SettingsTabKey } from "../panels/SettingsTabs";
import "./rail-pages.css";

export interface AppsPageProps {
  connected: boolean;
  codexHome: string;
  hasProvider: boolean;
  onTryPrompt(prompt: string): void;
  onOpenSettings(tab: SettingsTabKey): void;
  onLaunchSideChat?(): void;
  onLaunchGitDiff?(): void;
  onOpenRemoteControl?(): void;
  onLaunchTerminal(): void;
  onLaunchBrowser(): void;
  onLaunchFiles(): void;
  onExit(): void;
  interfaceMode?: InterfaceMode;
}

type CategoryKey = "all" | "desktop" | "web" | "mcp" | "workspace";

interface CategoryTab {
  id: CategoryKey;
  label: string;
}

const CATEGORY_TABS: ReadonlyArray<CategoryTab> = [
  { id: "all", label: "All" },
  { id: "desktop", label: "Desktop & Browser" },
  { id: "web", label: "Web & Router" },
  { id: "mcp", label: "MCP Servers" },
  { id: "workspace", label: "Workspace Tools" },
];

const MCP_POLL_MS = 2000;
const MCP_POLL_MAX = 45;

function mcpAuthMeta(status: McpAuthStatus): {
  label: string;
  tone: "success" | "warning" | "neutral";
} {
  switch (status) {
    case "notLoggedIn":
      return { label: "Sign-in required", tone: "warning" };
    case "oAuth":
      return { label: "Signed in", tone: "success" };
    case "bearerToken":
      return { label: "Token configured", tone: "success" };
    case "unsupported":
      return { label: "Ready", tone: "success" };
  }
}

function matchesFilter(query: string, fields: ReadonlyArray<string>): boolean {
  if (!query) return true;
  return fields.join("\n").toLowerCase().includes(query);
}

export function AppsPage({
  connected,
  codexHome,
  hasProvider,
  onTryPrompt,
  onOpenSettings,
  onLaunchSideChat,
  onLaunchGitDiff,
  onOpenRemoteControl,
  onLaunchTerminal,
  onLaunchBrowser,
  onLaunchFiles,
  onExit,
  interfaceMode,
}: AppsPageProps): ReactElement {
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const rawThreadId = useSyncExternalStore(store.subscribeShell, () => store.threadId);
  const activeThreadId =
    typeof rawThreadId === "string" && rawThreadId.trim() ? rawThreadId.trim() : null;
  const isWorkMode = (interfaceMode ?? appearance.interfaceMode) === "work";
  const [category, setCategory] = useState<CategoryKey>("all");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [computerUse, setComputerUse] = useState<ComputerUseState>(() =>
    defaultComputerUseState(codexHome),
  );
  const [webTools, setWebTools] = useState<WebToolsState>(() =>
    defaultWebToolsState(codexHome),
  );
  const [mcpServers, setMcpServers] = useState<McpServerStatus[]>([]);

  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const [loginPending, setLoginPending] = useState<string | null>(null);
  const [loginUrl, setLoginUrl] = useState<{ server: string; url: string } | null>(null);
  const [copiedLoginUrl, setCopiedLoginUrl] = useState(false);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const loginAttemptRef = useRef(0);
  const loginPendingRef = useRef<string | null>(null);
  const loginIdRef = useRef<string | null>(null);
  const loginAwaitingStartRef = useRef(false);
  const pollSeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);
  const busyRef = useRef<Set<string>>(new Set());
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const codexHomeRef = useRef(codexHome);
  codexHomeRef.current = codexHome;
  const hasProviderRef = useRef(hasProvider);
  hasProviderRef.current = hasProvider;
  const computerUseRef = useRef(computerUse);
  computerUseRef.current = computerUse;
  const queryRef = useRef(query);
  queryRef.current = query;
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      loginAttemptRef.current += 1;
      loginPendingRef.current = null;
      loginIdRef.current = null;
      loginAwaitingStartRef.current = false;
      pollSeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector("dialog[open], [aria-modal='true']")) return;
      if (queryRef.current) {
        event.preventDefault();
        setQuery("");
        return;
      }
      event.preventDefault();
      onExitRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const enqueue = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const next = queueRef.current.then(task, task);
    queueRef.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }, []);

  const refresh = useCallback(async () => {
    const targetConnected = connectedRef.current;
    const targetHome = codexHomeRef.current.trim();
    const targetProvider = hasProviderRef.current;
    const currentThreadId = store.threadId?.trim() || null;

    const seq = ++loadSeqRef.current;
    if (!targetConnected) {
      setLoading(false);
      setLoadError(null);
      setActionError(null);
      setComputerUse(defaultComputerUseState(targetHome));
      setWebTools(defaultWebToolsState(targetHome));
      setMcpServers([]);
      loginPendingRef.current = null;
      loginIdRef.current = null;
      setLoginPending(null);
      setLoginUrl(null);
      return;
    }

    setLoading(true);
    setLoadError(null);

    const [cuResult, webResult, mcpResult] = await Promise.allSettled([
      loadComputerUseState(targetHome),
      targetHome
        ? loadWebToolsState(targetHome, targetProvider)
        : Promise.resolve(defaultWebToolsState("")),
      listMcpServerStatus({
        detail: "toolsAndAuthOnly",
        threadId: currentThreadId ?? undefined,
      }),
    ]);

    if (
      !mountedRef.current ||
      seq !== loadSeqRef.current ||
      !connectedRef.current ||
      codexHomeRef.current.trim() !== targetHome
    ) {
      return;
    }

    const errors: string[] = [];

    if (cuResult.status === "fulfilled") {
      computerUseRef.current = cuResult.value;
      setComputerUse(cuResult.value);
    } else {
      errors.push(`Computer use: ${errorMessage(cuResult.reason)}`);
    }

    if (webResult.status === "fulfilled") {
      setWebTools(webResult.value);
    } else {
      errors.push(`Web tools: ${errorMessage(webResult.reason)}`);
    }

    if (mcpResult.status === "fulfilled") {
      const visibleServers = (mcpResult.value.data ?? [])
        .filter(isVisibleMcpServer)
        .sort((a, b) => a.name.localeCompare(b.name));
      setMcpServers(visibleServers);
    } else {
      errors.push(`MCP servers: ${errorMessage(mcpResult.reason)}`);
    }

    setLoadError(errors.length > 0 ? errors.join(" · ") : null);
    setLoading(false);
  }, []);

  useEffect(() => {
    void refresh();
  }, [connected, codexHome, hasProvider, activeThreadId, refresh]);

  useEffect(() => {
    const onOauthCompleted = (event: Event) => {
      const detailPayload = (event as CustomEvent<McpOauthCompletedDetail | undefined>).detail;
      if (!detailPayload || typeof detailPayload.name !== "string") return;
      const pendingServer = loginPendingRef.current;
      if (!pendingServer || detailPayload.name !== pendingServer) return;
      if (loginAwaitingStartRef.current && detailPayload.loginId) {
        return;
      }
      if (
        loginIdRef.current &&
        detailPayload.loginId &&
        detailPayload.loginId !== loginIdRef.current
      ) {
        return;
      }
      pollSeqRef.current += 1;
      loginAttemptRef.current += 1;
      loginPendingRef.current = null;
      loginIdRef.current = null;
      loginAwaitingStartRef.current = false;
      if (mountedRef.current) {
        setLoginPending(null);
        setLoginUrl(null);
      }
      if (detailPayload.success === false || detailPayload.error) {
        const msg =
          typeof detailPayload.error === "string" && detailPayload.error.trim()
            ? detailPayload.error.trim()
            : `Sign-in failed for ${detailPayload.name}.`;
        if (mountedRef.current) setActionError(msg);
        store.pushError(msg);
      }
      if (mountedRef.current && connectedRef.current) {
        void refresh();
      }
    };
    window.addEventListener(MCP_OAUTH_COMPLETED_EVENT, onOauthCompleted);
    return () => window.removeEventListener(MCP_OAUTH_COMPLETED_EVENT, onOauthCompleted);
  }, [refresh]);

  const setKeyBusy = useCallback((key: string, active: boolean) => {
    if (active) busyRef.current.add(key);
    else busyRef.current.delete(key);
    if (mountedRef.current) {
      setBusyKeys(new Set(busyRef.current));
    }
  }, []);

  const handleToggleBrowser = useCallback(
    async (browser: BrowserId, enabled: boolean) => {
      const home = codexHomeRef.current.trim();
      if (!connectedRef.current || !home) return;
      const busyKey = `browser:${browser}`;
      if (busyRef.current.has(busyKey)) return;

      setKeyBusy(busyKey, true);
      setActionError(null);
      try {
        await enqueue(async () => {
          if (
            !mountedRef.current ||
            !connectedRef.current ||
            codexHomeRef.current.trim() !== home
          ) {
            return;
          }
          const next = await setBrowserEnabled(home, computerUseRef.current, browser, enabled);
          if (!mountedRef.current || codexHomeRef.current.trim() !== home) return;
          computerUseRef.current = next;
          setComputerUse(next);
        });
      } catch (err) {
        if (mountedRef.current) {
          setActionError(errorMessage(err));
        }
      } finally {
        setKeyBusy(busyKey, false);
      }
    },
    [enqueue, setKeyBusy],
  );

  const handleToggleComputerTool = useCallback(
    async (tool: ComputerUseToolKey, enabled: boolean) => {
      const home = codexHomeRef.current.trim();
      if (!connectedRef.current || !home) return;
      const busyKey = `tool:${tool}`;
      if (busyRef.current.has(busyKey)) return;

      setKeyBusy(busyKey, true);
      setActionError(null);
      try {
        await enqueue(async () => {
          if (
            !mountedRef.current ||
            !connectedRef.current ||
            codexHomeRef.current.trim() !== home
          ) {
            return;
          }
          const next = await setToolEnabled(home, computerUseRef.current, tool, enabled);
          if (!mountedRef.current || codexHomeRef.current.trim() !== home) return;
          computerUseRef.current = next;
          setComputerUse(next);
        });
      } catch (err) {
        if (mountedRef.current) {
          setActionError(errorMessage(err));
        }
      } finally {
        setKeyBusy(busyKey, false);
      }
    },
    [enqueue, setKeyBusy],
  );

  const handleToggleWebTool = useCallback(
    async (kind: WebToolKind, enabled: boolean) => {
      const home = codexHomeRef.current.trim();
      if (!connectedRef.current || !home) return;
      const busyKey = `web:${kind}`;
      if (busyRef.current.has(busyKey)) return;

      setKeyBusy(busyKey, true);
      setActionError(null);
      try {
        await enqueue(async () => {
          if (
            !mountedRef.current ||
            !connectedRef.current ||
            codexHomeRef.current.trim() !== home
          ) {
            return;
          }
          await setWebToolEnabled(home, kind, enabled);
          if (
            !mountedRef.current ||
            !connectedRef.current ||
            codexHomeRef.current.trim() !== home
          ) {
            return;
          }
          const updated = await loadWebToolsState(home, hasProviderRef.current);
          if (!mountedRef.current || codexHomeRef.current.trim() !== home) return;
          setWebTools(updated);
        });
      } catch (err) {
        if (mountedRef.current) {
          setActionError(errorMessage(err));
        }
      } finally {
        setKeyBusy(busyKey, false);
      }
    },
    [enqueue, setKeyBusy],
  );

  const handleMcpSignIn = async (serverName: string) => {
    if (!connectedRef.current || loginPendingRef.current !== null) return;
    const attempt = ++loginAttemptRef.current;
    loginPendingRef.current = serverName;
    loginIdRef.current = null;
    loginAwaitingStartRef.current = true;
    setLoginPending(serverName);
    setLoginUrl(null);
    setCopiedLoginUrl(false);
    setActionError(null);

    try {
      const currentThreadId = store.threadId?.trim() || null;
      const res = await mcpServerOauthLogin({
        name: serverName,
        threadId: currentThreadId ?? undefined,
      });
      if (!mountedRef.current || attempt !== loginAttemptRef.current || !connectedRef.current) {
        return;
      }
      loginIdRef.current = typeof res.loginId === "string" && res.loginId ? res.loginId : null;
      loginAwaitingStartRef.current = false;
      const safeUrl = safeExternalUrl(res.authorizationUrl);
      if (!safeUrl) {
        setActionError(`Invalid sign-in URL returned for ${serverName}.`);
        return;
      }
      setLoginUrl({ server: serverName, url: safeUrl });
      void navigator.clipboard?.writeText(safeUrl).catch(() => undefined);
      void openExternalAuthUrl(safeUrl);

      const poll = ++pollSeqRef.current;
      for (let i = 0; i < MCP_POLL_MAX; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, MCP_POLL_MS));
        if (
          !mountedRef.current ||
          poll !== pollSeqRef.current ||
          attempt !== loginAttemptRef.current ||
          !connectedRef.current
        ) {
          return;
        }
        const pollThreadId = store.threadId?.trim() || null;
        const statusRes = await listMcpServerStatus({
          detail: "toolsAndAuthOnly",
          threadId: pollThreadId ?? undefined,
        }).catch(() => null);
        if (
          !mountedRef.current ||
          poll !== pollSeqRef.current ||
          attempt !== loginAttemptRef.current ||
          !connectedRef.current ||
          !statusRes
        ) {
          return;
        }
        const visible = (statusRes.data ?? [])
          .filter(isVisibleMcpServer)
          .sort((a, b) => a.name.localeCompare(b.name));
        setMcpServers(visible);
        const target = visible.find((entry) => entry.name === serverName);
        if (target && target.authStatus !== "notLoggedIn") {
          setLoginUrl(null);
          break;
        }
      }
    } catch (err) {
      if (mountedRef.current && attempt === loginAttemptRef.current) {
        setActionError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current && attempt === loginAttemptRef.current) {
        loginPendingRef.current = null;
        loginIdRef.current = null;
        loginAwaitingStartRef.current = false;
        setLoginPending(null);
      }
    }
  };

  const handleCopyLoginUrl = async (url: string) => {
    try {
      await navigator.clipboard?.writeText(url);
      if (!mountedRef.current) return;
      setCopiedLoginUrl(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setCopiedLoginUrl(false);
      }, 2000);
    } catch {
      // Ignore clipboard failures.
    }
  };

  const trimmedQuery = query.trim().toLowerCase();
  const canMutateLocal = connected && Boolean(codexHome.trim());
  const desktopLocked = !canMutateLocal || computerUse.policyLocked;

  const desktopCards = useMemo(() => {
    const items = [
      {
        id: "chrome",
        title: "Google Chrome",
        description:
          "Automate open tabs, inspect page content, and run browser workflows in Google Chrome.",
        icon: <ComputerUseIcon kind="chrome" />,
        badge: computerUse.browsers.chrome.enabled
          ? { label: "Enabled", tone: "success" as const }
          : computerUse.browsers.chrome.installed
            ? { label: "Installed", tone: "accent" as const }
            : { label: "Not installed", tone: "neutral" as const },
        checked: computerUse.browsers.chrome.enabled,
        busy: busyKeys.has("browser:chrome"),
        switchLabel: "Enable Google Chrome",
        onToggle: (next: boolean) => void handleToggleBrowser("chrome", next),
        prompt: "Use Google Chrome to inspect the active tab and summarize what is on screen.",
        meta: computerUse.browsers.chrome.installed
          ? "Chrome bridge extension ready"
          : "Extension installs automatically when enabled",
      },
      {
        id: "edge",
        title: "Microsoft Edge",
        description:
          "Automate tabs, inspect DOM content, and drive browser tasks in Microsoft Edge.",
        icon: <ComputerUseIcon kind="edge" />,
        badge: computerUse.browsers.edge.enabled
          ? { label: "Enabled", tone: "success" as const }
          : computerUse.browsers.edge.installed
            ? { label: "Installed", tone: "accent" as const }
            : { label: "Not installed", tone: "neutral" as const },
        checked: computerUse.browsers.edge.enabled,
        busy: busyKeys.has("browser:edge"),
        switchLabel: "Enable Microsoft Edge",
        onToggle: (next: boolean) => void handleToggleBrowser("edge", next),
        prompt: "Use Microsoft Edge to check the current page and list the key links.",
        meta: computerUse.browsers.edge.installed
          ? "Edge bridge extension ready"
          : "Extension installs automatically when enabled",
      },
      {
        id: "excel",
        title: "Microsoft Excel",
        description:
          "Read sheets, inspect formulas, and update workbooks with local Excel automation tools.",
        icon: <ComputerUseIcon kind="excel" />,
        badge: computerUse.excelEnabled
          ? { label: "Enabled", tone: "success" as const }
          : { label: "Off", tone: "neutral" as const },
        checked: computerUse.excelEnabled,
        busy: busyKeys.has("tool:excel"),
        switchLabel: "Enable Microsoft Excel",
        onToggle: (next: boolean) => void handleToggleComputerTool("excel", next),
        prompt: "Inspect the open Microsoft Excel workbook and summarize the main tables.",
        meta: "Local spreadsheet automation",
      },
      {
        id: "word",
        title: "Microsoft Word",
        description:
          "Draft, review, and edit formatted documents directly through Microsoft Word tools.",
        icon: <ComputerUseIcon kind="word" />,
        badge: computerUse.wordEnabled
          ? { label: "Enabled", tone: "success" as const }
          : { label: "Off", tone: "neutral" as const },
        checked: computerUse.wordEnabled,
        busy: busyKeys.has("tool:word"),
        switchLabel: "Enable Microsoft Word",
        onToggle: (next: boolean) => void handleToggleComputerTool("word", next),
        prompt: "Review the active Microsoft Word document and suggest structure improvements.",
        meta: "Local document automation",
      },
    ];
    return items.filter((item) =>
      matchesFilter(trimmedQuery, [item.title, item.description, item.meta, "desktop", "browser"]),
    );
  }, [busyKeys, computerUse, handleToggleBrowser, handleToggleComputerTool, trimmedQuery]);

  const showDesktopAppControl = matchesFilter(trimmedQuery, [
    "Desktop App Control",
    "always-allowed apps",
    "any app",
    "computer use",
    ...computerUse.alwaysAllowedApps.map((app) => `${app.name} ${app.identifier}`),
  ]);

  const webCards = useMemo(() => {
    const items = [
      {
        id: "web-search",
        title: "9Router Web Search",
        icon: "globe" as IconName,
        description:
          "Search the web, news, and public documentation through your active 9Router provider (/v1/search).",
        enabled: webTools.searchEnabled,
        busy: busyKeys.has("web:search"),
        switchLabel: "Enable 9Router Web Search",
        models: webTools.searchModels,
        modelNoun: "search",
        onToggle: (next: boolean) => void handleToggleWebTool("search", next),
        prompt: "Use web search to find recent changes in TypeScript 5.7 and summarize them.",
      },
      {
        id: "web-fetch",
        title: "9Router Web Fetch",
        icon: "file" as IconName,
        description:
          "Extract clean markdown, text, or HTML from web pages through your active 9Router provider (/v1/web/fetch).",
        enabled: webTools.fetchEnabled,
        busy: busyKeys.has("web:fetch"),
        switchLabel: "Enable 9Router Web Fetch",
        models: webTools.fetchModels,
        modelNoun: "fetch",
        onToggle: (next: boolean) => void handleToggleWebTool("fetch", next),
        prompt: "Fetch https://example.com and summarize the key information on the page.",
      },
    ];
    return items.filter((item) =>
      matchesFilter(trimmedQuery, [
        item.title,
        item.description,
        "9router",
        "web",
        ...item.models.map((m) => m.id),
      ]),
    );
  }, [busyKeys, handleToggleWebTool, trimmedQuery, webTools]);

  const filteredMcpServers = useMemo(
    () =>
      mcpServers.filter((server) =>
        matchesFilter(trimmedQuery, [
          server.name,
          server.serverInfo?.name ?? "",
          server.serverInfo?.title ?? "",
          ...Object.keys(server.tools ?? {}),
          "mcp",
        ]),
      ),
    [mcpServers, trimmedQuery],
  );

  const showTerminalCard = !isWorkMode;
  const showGitDiffCard = !isWorkMode && Boolean(onLaunchGitDiff);

  const workspaceCards = useMemo(() => {
    const items: Array<{
      id: string;
      title: string;
      icon: IconName;
      badge: string;
      description: string;
      actionLabel?: string;
      onLaunch: () => void;
    }> = [
      ...(onLaunchSideChat
        ? [
            {
              id: "side-chat",
              title: "Side Chat",
              icon: "chat" as IconName,
              badge: "Parallel chat",
              description:
                "Run a second Codex conversation side-by-side in the workspace split view.",
              onLaunch: onLaunchSideChat,
            },
          ]
        : []),
      ...(showGitDiffCard && onLaunchGitDiff
        ? [
            {
              id: "git-diff",
              title: "Git Diff Viewer",
              icon: "git-branch" as IconName,
              badge: "Workspace git",
              description:
                "Inspect staged, unstaged, last-turn, and remote Git diffs across the active workspace.",
              onLaunch: onLaunchGitDiff,
            },
          ]
        : []),
      ...(onOpenRemoteControl
        ? [
            {
              id: "remote-control",
              title: "Remote Control",
              icon: "link" as IconName,
              badge: "Device pairing",
              description:
                "Connect a remote environment or secondary Codex client to this desktop session.",
              actionLabel: "Open remote control",
              onLaunch: onOpenRemoteControl,
            },
          ]
        : []),
      ...(showTerminalCard
        ? [
            {
              id: "terminal",
              title: "Integrated Terminal",
              icon: "terminal" as IconName,
              badge: "Local shell",
              description:
                "Open an interactive terminal tab in the workspace split view to run commands and scripts.",
              onLaunch: onLaunchTerminal,
            },
          ]
        : []),
      {
        id: "browser",
        title: "Browser Preview",
        icon: "monitor" as IconName,
        badge: "Live preview",
        description:
          "Preview local dev servers, rendered HTML artifacts, and web pages beside the conversation.",
        onLaunch: onLaunchBrowser,
      },
      {
        id: "files",
        title: "Document & Code Viewer",
        icon: "documents" as IconName,
        badge: "Workspace files",
        description:
          "Browse workspace directories and inspect code, Markdown, PDF, DOCX, XLSX, and PPTX files.",
        onLaunch: onLaunchFiles,
      },
    ];
    return items.filter((item) =>
      matchesFilter(trimmedQuery, [item.title, item.description, item.badge, "workspace"]),
    );
  }, [
    onLaunchBrowser,
    onLaunchFiles,
    onLaunchGitDiff,
    onLaunchSideChat,
    onLaunchTerminal,
    onOpenRemoteControl,
    showGitDiffCard,
    showTerminalCard,
    trimmedQuery,
  ]);

  const showDesktopSection =
    (category === "all" || category === "desktop") &&
    (desktopCards.length > 0 || showDesktopAppControl);
  const showWebSection = (category === "all" || category === "web") && webCards.length > 0;
  const showMcpSection =
    (category === "all" || category === "mcp") &&
    (filteredMcpServers.length > 0 || (!trimmedQuery && mcpServers.length === 0));
  const showWorkspaceSection =
    (category === "all" || category === "workspace") && workspaceCards.length > 0;

  const nothingVisible =
    !showDesktopSection && !showWebSection && !showMcpSection && !showWorkspaceSection;

  const onTabKeyDown = (index: number, event: ReactKeyboardEvent<HTMLButtonElement>) => {
    let next: number;
    switch (event.key) {
      case "ArrowRight":
        next = (index + 1) % CATEGORY_TABS.length;
        break;
      case "ArrowLeft":
        next = (index - 1 + CATEGORY_TABS.length) % CATEGORY_TABS.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = CATEGORY_TABS.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const target = CATEGORY_TABS[next];
    if (!target) return;
    setCategory(target.id);
    tabRefs.current[next]?.focus();
  };

  const desktopCount = desktopCards.length + (showDesktopAppControl ? 1 : 0);
  const webCount = webCards.length;
  const mcpCount = filteredMcpServers.length;
  const workspaceCount = workspaceCards.length;
  const tabCounts: Record<CategoryKey, number> = {
    all: desktopCount + webCount + mcpCount + workspaceCount,
    desktop: desktopCount,
    web: webCount,
    mcp: mcpCount,
    workspace: workspaceCount,
  };

  return (
    <div className="rail-page">
      <div className="rail-scroll">
        <header className="rail-header">
          <div className="rail-header__heading">
            <h1 className="rail-title">Apps</h1>
            <p className="rail-subtitle">
              Local desktop bridges, 9Router web tools, MCP servers, and workspace utilities
            </p>
          </div>
          <div className="rail-header__controls">
            <label className="rail-search">
              <Icon name="search" size={15} />
              <input
                type="search"
                role="searchbox"
                aria-label="Search apps"
                placeholder="Search apps"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <button
              type="button"
              className="rail-icon-button"
              aria-label="Refresh apps"
              title="Refresh apps"
              disabled={!connected || loading}
              onClick={() => void refresh()}
            >
              {loading ? (
                <span className="rail-spinner" aria-hidden="true" />
              ) : (
                <Icon name="refresh" size={16} />
              )}
            </button>
          </div>
        </header>

        <div className="rail-toolbar">
          <div className="rail-tabs" role="tablist" aria-label="App categories">
            {CATEGORY_TABS.map((tab, index) => {
              const selected = category === tab.id;
              return (
                <button
                  key={tab.id}
                  ref={(node) => {
                    tabRefs.current[index] = node;
                  }}
                  type="button"
                  role="tab"
                  id={`apps-tab-${tab.id}`}
                  aria-selected={selected}
                  aria-controls="apps-tabpanel"
                  tabIndex={selected ? 0 : -1}
                  className="rail-tab"
                  onClick={() => setCategory(tab.id)}
                  onKeyDown={(event) => onTabKeyDown(index, event)}
                >
                  <span>{tab.label}</span>
                  <span className="rail-tab__count">{tabCounts[tab.id]}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div
          id="apps-tabpanel"
          role="tabpanel"
          aria-labelledby={`apps-tab-${category}`}
          className="rail-panel"
        >
          {!connected && (
            <p className="rail-notice" role="status">
              Engine disconnected. Connect to load live desktop bridges, 9Router web tools, and MCP
              server status.
            </p>
          )}

          {computerUse.policyLocked && (
            <p className="rail-notice" role="status">
              {computerUse.policyReason?.trim() || "Computer use is disabled by managed requirements."}
            </p>
          )}

          {loadError && (
            <p className="rail-error" role="alert">
              {loadError}
            </p>
          )}

          {actionError && (
            <p className="rail-error" role="alert">
              {actionError}
            </p>
          )}

          {nothingVisible ? (
            <div className="rail-empty">
              <Icon name="grid" size={22} />
              <p className="rail-empty__title">No matching apps</p>
              <p className="rail-empty__helper">
                Try a different search query or switch back to the All category.
              </p>
              {trimmedQuery && (
                <button
                  type="button"
                  className="rail-button rail-button--sm"
                  onClick={() => setQuery("")}
                >
                  Clear search
                </button>
              )}
            </div>
          ) : (
            <>
              {showDesktopSection && (
                <section className="rail-section" aria-labelledby="apps-sec-desktop">
                  <div className="rail-section__header">
                    <h2 id="apps-sec-desktop" className="rail-section__title">
                      Desktop &amp; Browser
                    </h2>
                    <span className="rail-section__meta">Local computer-use bridges</span>
                  </div>
                  <div className="rail-grid">
                    {desktopCards.map((card) => (
                      <article key={card.id} className="rail-card">
                        <div className="rail-card__head">
                          <div className="rail-card__main">
                            <div className="rail-card__title-row">
                              {card.icon}
                              <h3 className="rail-card__title">{card.title}</h3>
                              <span className={`rail-badge rail-badge--${card.badge.tone}`}>
                                {card.badge.label}
                              </span>
                            </div>
                            <p className="rail-card__desc">{card.description}</p>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            className="rail-switch"
                            aria-checked={card.checked}
                            aria-label={card.switchLabel}
                            disabled={desktopLocked || card.busy}
                            onClick={() => card.onToggle(!card.checked)}
                          >
                            <span className="rail-switch__thumb" />
                          </button>
                        </div>
                        <div className="rail-card__meta">
                          <span>{card.meta}</span>
                        </div>
                        <div className="rail-card__actions">
                          <button
                            type="button"
                            className="rail-button rail-button--sm"
                            onClick={() => onOpenSettings("computer-use")}
                          >
                            Configure
                          </button>
                          <button
                            type="button"
                            className="rail-button rail-button--sm rail-button--primary"
                            onClick={() => onTryPrompt(card.prompt)}
                          >
                            Try in chat
                          </button>
                        </div>
                      </article>
                    ))}

                    {showDesktopAppControl && (
                      <article className="rail-card">
                        <div className="rail-card__head">
                          <div className="rail-card__main">
                            <div className="rail-card__title-row">
                              <ComputerUseIcon kind="any-app" />
                              <h3 className="rail-card__title">Desktop App Control</h3>
                              <span
                                className={`rail-badge rail-badge--${
                                  computerUse.anyAppEnabled
                                    ? "success"
                                    : computerUse.alwaysAllowedApps.length > 0
                                      ? "accent"
                                      : "neutral"
                                }`}
                              >
                                {computerUse.anyAppEnabled
                                  ? "Any app enabled"
                                  : `${computerUse.alwaysAllowedApps.length} allowed`}
                              </span>
                            </div>
                            <p className="rail-card__desc">
                              Control desktop applications on your machine via the allowlist or
                              unrestricted any-app access.
                            </p>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            className="rail-switch"
                            aria-checked={computerUse.anyAppEnabled}
                            aria-label="Enable Desktop App Control"
                            disabled={desktopLocked || busyKeys.has("tool:anyApp")}
                            onClick={() =>
                              void handleToggleComputerTool("anyApp", !computerUse.anyAppEnabled)
                            }
                          >
                            <span className="rail-switch__thumb" />
                          </button>
                        </div>
                        <div className="rail-card__meta">
                          <span>
                            {computerUse.alwaysAllowedApps.length}{" "}
                            {computerUse.alwaysAllowedApps.length === 1
                              ? "always-allowed app"
                              : "always-allowed apps"}
                          </span>
                          <button
                            type="button"
                            className="rail-button rail-button--sm"
                            onClick={() => onOpenSettings("computer-use")}
                          >
                            Manage apps
                          </button>
                        </div>
                        <div className="rail-card__actions">
                          <button
                            type="button"
                            className="rail-button rail-button--sm"
                            onClick={() => onOpenSettings("computer-use")}
                          >
                            Configure
                          </button>
                          <button
                            type="button"
                            className="rail-button rail-button--sm rail-button--primary"
                            onClick={() =>
                              onTryPrompt(
                                "Inspect the active desktop application window and help me with my workflow.",
                              )
                            }
                          >
                            Try in chat
                          </button>
                        </div>
                      </article>
                    )}
                  </div>
                </section>
              )}

              {showWebSection && (
                <section className="rail-section" aria-labelledby="apps-sec-web">
                  <div className="rail-section__header">
                    <h2 id="apps-sec-web" className="rail-section__title">
                      Web &amp; Router
                    </h2>
                    <span className="rail-section__meta">
                      {hasProvider ? "9Router active" : "Router provider not active"}
                    </span>
                  </div>
                  {!hasProvider && (
                    <p className="rail-notice" role="status">
                      Activate a router provider to discover live 9Router web search and web fetch
                      models.
                    </p>
                  )}
                  {hasProvider && webTools.discoveryError && (
                    <p className="rail-notice" role="status">
                      Could not refresh router web models: {webTools.discoveryError}
                    </p>
                  )}
                  <div className="rail-grid">
                    {webCards.map((card) => (
                      <article key={card.id} className="rail-card">
                        <div className="rail-card__head">
                          <div className="rail-card__main">
                            <div className="rail-card__title-row">
                              <Icon name={card.icon} size={18} />
                              <h3 className="rail-card__title">{card.title}</h3>
                              <span
                                className={`rail-badge rail-badge--${
                                  card.enabled ? "success" : "neutral"
                                }`}
                              >
                                {card.enabled ? "Enabled" : "Off"}
                              </span>
                            </div>
                            <p className="rail-card__desc">{card.description}</p>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            className="rail-switch"
                            aria-checked={card.enabled}
                            aria-label={card.switchLabel}
                            disabled={!canMutateLocal || card.busy}
                            onClick={() => card.onToggle(!card.enabled)}
                          >
                            <span className="rail-switch__thumb" />
                          </button>
                        </div>
                        <div className="rail-card__meta">
                          <span>
                            {hasProvider
                              ? `${card.models.length} router ${card.modelNoun} ${
                                  card.models.length === 1 ? "model" : "models"
                                }`
                              : "Router model discovery unavailable"}
                          </span>
                          {card.models.slice(0, 3).map((model) => (
                            <span key={model.id} className="rail-chip" title={model.id}>
                              {model.id}
                            </span>
                          ))}
                        </div>
                        <div className="rail-card__actions">
                          <button
                            type="button"
                            className="rail-button rail-button--sm"
                            onClick={() => onOpenSettings("web-tools")}
                          >
                            Configure
                          </button>
                          <button
                            type="button"
                            className="rail-button rail-button--sm rail-button--primary"
                            onClick={() => onTryPrompt(card.prompt)}
                          >
                            Try in chat
                          </button>
                        </div>
                      </article>
                    ))}
                  </div>
                </section>
              )}

              {showMcpSection && (
                <section className="rail-section" aria-labelledby="apps-sec-mcp">
                  <div className="rail-section__header">
                    <h2 id="apps-sec-mcp" className="rail-section__title">
                      MCP Servers
                    </h2>
                    <span className="rail-section__meta">
                      {trimmedQuery && filteredMcpServers.length !== mcpServers.length
                        ? `${filteredMcpServers.length} of ${mcpServers.length} connected servers`
                        : `${mcpServers.length} ${mcpServers.length === 1 ? "connected server" : "connected servers"}`}
                    </span>
                  </div>

                  {loginUrl && (
                    <div className="rail-notice" role="status">
                      <span>Finish signing in to {loginUrl.server}: </span>
                      <a
                        href={loginUrl.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(event) => {
                          event.preventDefault();
                          void openExternalAuthUrl(loginUrl.url);
                        }}
                      >
                        Open sign-in page
                      </a>{" "}
                      <button
                        type="button"
                        className="rail-button rail-button--sm"
                        onClick={() => void handleCopyLoginUrl(loginUrl.url)}
                      >
                        {copiedLoginUrl ? "Copied" : "Copy link"}
                      </button>
                    </div>
                  )}

                  {filteredMcpServers.length === 0 ? (
                    <div className="rail-empty">
                      <Icon name="plug" size={22} />
                      <p className="rail-empty__title">No MCP servers connected</p>
                      <p className="rail-empty__helper">
                        Add local or remote MCP servers in Settings to expose custom tools here.
                      </p>
                      <button
                        type="button"
                        className="rail-button rail-button--sm"
                        onClick={() => onOpenSettings("plugins")}
                      >
                        Manage MCP
                      </button>
                    </div>
                  ) : (
                    <div className="rail-grid">
                      {filteredMcpServers.map((server) => {
                        const toolCount = Object.keys(server.tools ?? {}).length;
                        const auth = mcpAuthMeta(server.authStatus);
                        const needsSignIn = server.authStatus === "notLoggedIn";
                        const serverTitle = server.serverInfo?.title?.trim() || server.name;
                        const version = server.serverInfo?.version?.trim();
                        return (
                          <article key={server.name} className="rail-card">
                            <div className="rail-card__head">
                              <div className="rail-card__main">
                                <div className="rail-card__title-row">
                                  <Icon name="plug" size={16} />
                                  <h3 className="rail-card__title">{serverTitle}</h3>
                                  <span className={`rail-badge rail-badge--${auth.tone}`}>
                                    {auth.label}
                                  </span>
                                </div>
                                <p className="rail-card__desc">
                                  {serverTitle !== server.name
                                    ? `${server.name} · `
                                    : ""}
                                  {toolCount} {toolCount === 1 ? "tool" : "tools"} exposed
                                  {version ? ` · v${version}` : ""}
                                </p>
                              </div>
                            </div>
                            <div className="rail-card__actions">
                              {needsSignIn && (
                                <button
                                  type="button"
                                  className="rail-button rail-button--sm"
                                  disabled={!connected || loginPending !== null}
                                  aria-label={`Sign in to ${server.name}`}
                                  onClick={() => void handleMcpSignIn(server.name)}
                                >
                                  {loginPending === server.name ? "Signing in…" : "Sign in"}
                                </button>
                              )}
                              <button
                                type="button"
                                className="rail-button rail-button--sm"
                                onClick={() => onOpenSettings("plugins")}
                              >
                                Manage MCP
                              </button>
                              <button
                                type="button"
                                className="rail-button rail-button--sm rail-button--primary"
                                onClick={() =>
                                  onTryPrompt(
                                    `Use the ${server.name} MCP server tools to inspect available capabilities and help with my task.`,
                                  )
                                }
                              >
                                Try in chat
                              </button>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </section>
              )}

              {showWorkspaceSection && (
                <section className="rail-section" aria-labelledby="apps-sec-workspace">
                  <div className="rail-section__header">
                    <h2 id="apps-sec-workspace" className="rail-section__title">
                      Workspace Tools
                    </h2>
                    <span className="rail-section__meta">Built-in side panes</span>
                  </div>
                  <div className="rail-grid">
                    {workspaceCards.map((tool) => (
                      <article key={tool.id} className="rail-card">
                        <div className="rail-card__head">
                          <div className="rail-card__main">
                            <div className="rail-card__title-row">
                              <Icon name={tool.icon} size={17} />
                              <h3 className="rail-card__title">{tool.title}</h3>
                              <span className="rail-badge rail-badge--neutral">{tool.badge}</span>
                            </div>
                            <p className="rail-card__desc">{tool.description}</p>
                          </div>
                        </div>
                        <div className="rail-card__actions">
                          <button
                            type="button"
                            className="rail-button rail-button--sm rail-button--primary"
                            onClick={tool.onLaunch}
                          >
                            {tool.actionLabel ?? "Launch"}
                          </button>
                        </div>
                      </article>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
