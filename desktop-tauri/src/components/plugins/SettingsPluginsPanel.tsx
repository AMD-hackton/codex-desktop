import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactElement,
} from "react";
import { isVisibleMcpServer } from "../../lib/api/advanced";
import { batchWriteConfig, readConfig, writeConfigValue } from "../../lib/api/config";
import {
  listMcpServerStatus,
  mcpServerOauthLogin,
  reloadMcpServers,
  removeMarketplace,
  upgradeMarketplace,
} from "../../lib/api/plugins";
import {
  BUILTIN_MARKETPLACES,
  errorMessage,
  matchesQuery,
  MCP_OAUTH_COMPLETED_EVENT,
  mcpEnabledKeyPath,
  mcpServerKeyPath,
  openExternalAuthUrl,
  pluginBlurb,
  pluginTitle,
  safeExternalUrl,
  type McpOauthCompletedDetail,
  type PluginEntry,
} from "../../lib/plugins";
import type { McpServerStatus } from "../../lib/protocol/v2/McpServerStatus";
import { store } from "../../store/appStore";
import { Icon } from "../icons";
import { AddMarketplaceDialog } from "./AddMarketplaceDialog";
import { AddMcpServerDialog } from "./AddMcpServerDialog";
import { PluginDetailView } from "./PluginDetailView";
import { PluginLogo } from "./PluginLogo";
import { PluginMenu } from "./PluginMenu";
import { SkillsTab } from "./SkillsTab";
import { usePlugins } from "./usePlugins";
import "./plugins.css";

export interface SettingsPluginsPanelProps {
  active: boolean;
  open: boolean;
  cwd: string;
  connected: boolean;
  onBrowseDirectory(): void;
  onTryPrompt(prompt: string): void;
  onInspectMcpServer?: (serverName: string) => void;
}

type SubTab = "plugins" | "mcps" | "skills" | "marketplace";
type McpSource = "user" | "external" | "plugin";

interface McpItem {
  name: string;
  enabled: boolean;
  source: McpSource;
  status: McpServerStatus | null;
}

const SUB_TABS: ReadonlyArray<{ id: SubTab; label: string }> = [
  { id: "plugins", label: "Plugins" },
  { id: "mcps", label: "MCPs" },
  { id: "skills", label: "Skills" },
  { id: "marketplace", label: "Marketplace" },
];

const SEARCH_LABEL: Record<SubTab, string> = {
  plugins: "Search plugins",
  mcps: "Search MCPs",
  skills: "Search skills",
  marketplace: "Search marketplaces",
};

const MCP_POLL_MS = 2000;
const MCP_POLL_MAX = 45;

function mcpStatusText(item: McpItem): string {
  const sourceSuffix =
    item.source === "plugin"
      ? " · Managed by plugin"
      : item.source === "external"
        ? " · Project/managed config"
        : "";
  if (!item.enabled) return `Disabled${sourceSuffix}`;
  const status = item.status;
  if (!status) return `${item.source === "plugin" ? "Plugin-contributed" : "Configured"}${sourceSuffix}`;
  const toolCount = Object.keys(status.tools ?? {}).length;
  const toolSuffix = toolCount > 0 ? ` · ${toolCount} ${toolCount === 1 ? "tool" : "tools"}` : "";
  if (status.authStatus === "notLoggedIn") return `Sign-in required${sourceSuffix}`;
  if (status.authStatus === "oAuth") return `Signed in${toolSuffix}${sourceSuffix}`;
  return `Ready${toolSuffix}${sourceSuffix}`;
}

export function SettingsPluginsPanel({
  active,
  open,
  cwd,
  connected,
  onBrowseDirectory,
  onTryPrompt,
  onInspectMcpServer,
}: SettingsPluginsPanelProps): ReactElement {
  const storeRevision = useSyncExternalStore(store.subscribeShell, store.getShellSnapshot);
  void storeRevision;
  const codexHome = store.engine?.codexHome ?? null;
  const activeThreadId =
    typeof store.threadId === "string" && store.threadId.trim() ? store.threadId.trim() : null;

  const visibleNow = open && active;
  const [activated, setActivated] = useState(visibleNow);
  const [subTab, setSubTab] = useState<SubTab>("plugins");
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [skillsNonce, setSkillsNonce] = useState(0);
  const [skillsCount, setSkillsCount] = useState(0);

  const [mcpItems, setMcpItems] = useState<McpItem[]>([]);
  const [mcpLoaded, setMcpLoaded] = useState(false);
  const [mcpError, setMcpError] = useState("");
  const [mcpBusy, setMcpBusy] = useState<ReadonlySet<string>>(new Set());
  const [mcpReloading, setMcpReloading] = useState(false);
  const [confirmRemoveMcp, setConfirmRemoveMcp] = useState<string | null>(null);
  const [loginPending, setLoginPending] = useState<string | null>(null);
  const [loginUrl, setLoginUrl] = useState<{ server: string; url: string } | null>(null);

  const [marketplaceBusy, setMarketplaceBusy] = useState<
    Record<string, "updating" | "removing">
  >({});

  const [addMcpOpen, setAddMcpOpen] = useState(false);
  const [addMarketplaceOpen, setAddMarketplaceOpen] = useState(false);
  const [installSkillOpen, setInstallSkillOpen] = useState(false);

  const pillRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const rowButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const lastOpenedKeyRef = useRef<string | null>(null);
  const prevDetailKeyRef = useRef<string | null>(null);
  const suppressFocusRestoreRef = useRef(false);

  const mounted = useRef(true);
  const visibleRef = useRef(visibleNow);
  visibleRef.current = visibleNow;
  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const subTabRef = useRef(subTab);
  subTabRef.current = subTab;

  const pollRef = useRef(0);
  const loginAttemptRef = useRef(0);
  const loginPendingRef = useRef<string | null>(null);
  const loginIdRef = useRef<string | null>(null);
  const loginAwaitingStartRef = useRef(false);
  const mcpGenRef = useRef(0);
  const mcpBusyRef = useRef<Set<string>>(new Set());
  const mcpReloadingRef = useRef(false);
  const marketplaceBusyRef = useRef<Set<string>>(new Set());
  const prevVisibleRef = useRef(visibleNow);

  const data = usePlugins(cwd, { enabled: visibleNow && connected });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pollRef.current += 1;
      loginAttemptRef.current += 1;
      loginPendingRef.current = null;
      loginIdRef.current = null;
      loginAwaitingStartRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open || !active || !connected || subTab !== "mcps") {
      pollRef.current += 1;
      loginAttemptRef.current += 1;
      loginPendingRef.current = null;
      loginIdRef.current = null;
      loginAwaitingStartRef.current = false;
      setLoginPending(null);
      setLoginUrl(null);
      setConfirmRemoveMcp(null);
    }
  }, [open, active, connected, subTab]);

  useEffect(() => {
    if (!open) {
      suppressFocusRestoreRef.current = false;
      setAddMcpOpen(false);
      setAddMarketplaceOpen(false);
      setInstallSkillOpen(false);
      setSelectedKey(null);
      setConfirmRemoveMcp(null);
    }
  }, [open]);

  const refreshMcps = useCallback(async (): Promise<Record<string, McpServerStatus> | null> => {
    const gen = ++mcpGenRef.current;
    try {
      const currentThreadId = store.threadId?.trim() || null;
      const [statusRes, configRes] = await Promise.all([
        listMcpServerStatus({
          detail: "toolsAndAuthOnly",
          threadId: currentThreadId ?? undefined,
        }),
        readConfig({ cwd: cwd || null, includeLayers: true }),
      ]);
      if (!mounted.current || gen !== mcpGenRef.current) return null;

      const statusMap: Record<string, McpServerStatus> = {};
      for (const server of statusRes.data) {
        if (!isVisibleMcpServer(server)) continue;
        statusMap[server.name] = server;
      }

      const rawMcpServers = configRes.config?.mcp_servers;
      const configMap =
        rawMcpServers && typeof rawMcpServers === "object" && !Array.isArray(rawMcpServers)
          ? (rawMcpServers as Record<string, unknown>)
          : {};

      let userConfigMap: Record<string, unknown> | null = null;
      if (Array.isArray(configRes.layers)) {
        userConfigMap = {};
        for (const layer of configRes.layers) {
          if (layer?.name?.type !== "user" || layer.disabledReason) continue;
          const layerCfg =
            layer.config && typeof layer.config === "object" && !Array.isArray(layer.config)
              ? (layer.config as Record<string, unknown>)
              : null;
          const layerMcps =
            layerCfg?.mcp_servers &&
            typeof layerCfg.mcp_servers === "object" &&
            !Array.isArray(layerCfg.mcp_servers)
              ? (layerCfg.mcp_servers as Record<string, unknown>)
              : null;
          if (layerMcps) {
            Object.assign(userConfigMap, layerMcps);
          }
        }
      }

      const visibleConfigNames = Object.keys(configMap).filter((name) =>
        isVisibleMcpServer({ name } as McpServerStatus),
      );
      const visibleUserNames = userConfigMap
        ? Object.keys(userConfigMap).filter((name) =>
            isVisibleMcpServer({ name } as McpServerStatus),
          )
        : [];
      const names = [
        ...new Set([...Object.keys(statusMap), ...visibleConfigNames, ...visibleUserNames]),
      ].sort((a, b) => a.localeCompare(b));

      const items: McpItem[] = names.map((name) => {
        const inEffectiveConfig = Object.prototype.hasOwnProperty.call(configMap, name);
        const inUserLayer = userConfigMap
          ? Object.prototype.hasOwnProperty.call(userConfigMap, name)
          : inEffectiveConfig;
        const source: McpSource = inUserLayer
          ? "user"
          : inEffectiveConfig
            ? "external"
            : "plugin";
        const rawCfg = configMap[name] ?? userConfigMap?.[name];
        const cfgObj =
          rawCfg && typeof rawCfg === "object" && !Array.isArray(rawCfg)
            ? (rawCfg as Record<string, unknown>)
            : null;
        return {
          name,
          enabled: cfgObj?.enabled !== false,
          source,
          status: statusMap[name] ?? null,
        };
      });

      setMcpItems(items);
      setConfirmRemoveMcp((current) =>
        current && items.some((item) => item.name === current && item.source === "user")
          ? current
          : null,
      );
      setMcpError("");
      setMcpLoaded(true);
      return statusMap;
    } catch (err) {
      if (!mounted.current || gen !== mcpGenRef.current) return null;
      setMcpError(errorMessage(err));
      setMcpLoaded(true);
      return null;
    }
  }, [cwd]);

  useEffect(() => {
    if (!visibleNow || !connected) {
      mcpGenRef.current += 1;
      return;
    }
    void refreshMcps();
  }, [visibleNow, connected, activeThreadId, refreshMcps]);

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
      pollRef.current += 1;
      loginAttemptRef.current += 1;
      loginPendingRef.current = null;
      loginIdRef.current = null;
      loginAwaitingStartRef.current = false;
      if (mounted.current) {
        setLoginPending(null);
        setLoginUrl(null);
      }
      if (detailPayload.success === false || detailPayload.error) {
        const msg =
          typeof detailPayload.error === "string" && detailPayload.error.trim()
            ? detailPayload.error.trim()
            : `Sign-in failed for ${detailPayload.name}.`;
        store.pushError(msg);
      }
      if (mounted.current && visibleRef.current && connectedRef.current) {
        void refreshMcps();
      }
    };
    window.addEventListener(MCP_OAUTH_COMPLETED_EVENT, onOauthCompleted);
    return () => window.removeEventListener(MCP_OAUTH_COMPLETED_EVENT, onOauthCompleted);
  }, [refreshMcps]);

  useEffect(() => {
    const prevVisible = prevVisibleRef.current;
    prevVisibleRef.current = visibleNow;
    if (visibleNow && !activated) {
      setActivated(true);
      return;
    }
    if (prevVisible && !visibleNow && activated) {
      setSkillsNonce((n) => n + 1);
    }
  }, [visibleNow, activated]);

  const installedPlugins = useMemo(
    () => data.visible.filter((entry) => entry.summary.installed),
    [data.visible],
  );

  const installedPluginsKey = useMemo(
    () =>
      installedPlugins
        .map((entry) => `${entry.key}:${entry.summary.enabled ? "1" : "0"}`)
        .sort()
        .join("|"),
    [installedPlugins],
  );
  const prevInstalledKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!visibleNow || !connected || data.loading || data.classifying) return;
    if (prevInstalledKeyRef.current === null) {
      prevInstalledKeyRef.current = installedPluginsKey;
      return;
    }
    if (prevInstalledKeyRef.current !== installedPluginsKey) {
      prevInstalledKeyRef.current = installedPluginsKey;
      setSkillsNonce((n) => n + 1);
    }
  }, [visibleNow, connected, data.loading, data.classifying, installedPluginsKey]);

  const selectedEntry = useMemo(
    () =>
      selectedKey
        ? installedPlugins.find((entry) => entry.key === selectedKey) ?? null
        : null,
    [installedPlugins, selectedKey],
  );

  const detailKey = selectedEntry?.key ?? null;

  useEffect(() => {
    if (selectedKey && !selectedEntry && !data.loading && !data.classifying) {
      setSelectedKey(null);
    }
  }, [selectedKey, selectedEntry, data.loading, data.classifying]);

  useEffect(() => {
    const prevKey = prevDetailKeyRef.current;
    prevDetailKeyRef.current = detailKey;

    if (!visibleNow || !connected) {
      if (detailKey === null) {
        lastOpenedKeyRef.current = null;
      }
      return undefined;
    }

    if (prevKey === null && detailKey !== null) {
      const raf = requestAnimationFrame(() => {
        if (!mounted.current || !visibleRef.current || !connectedRef.current) return;
        containerRef.current?.querySelector<HTMLElement>(".plugin-detail__crumb")?.focus();
      });
      return () => cancelAnimationFrame(raf);
    }

    if (prevKey !== null && detailKey === null) {
      if (suppressFocusRestoreRef.current) {
        suppressFocusRestoreRef.current = false;
        lastOpenedKeyRef.current = null;
        return undefined;
      }
      const restoreKey = lastOpenedKeyRef.current ?? prevKey;
      lastOpenedKeyRef.current = null;
      const raf = requestAnimationFrame(() => {
        if (!mounted.current || !visibleRef.current || !connectedRef.current) return;
        const rowBtn = rowButtonRefs.current.get(restoreKey);
        if (rowBtn && rowBtn.isConnected) {
          rowBtn.focus();
        } else {
          headingRef.current?.focus();
        }
      });
      return () => cancelAnimationFrame(raf);
    }

    return undefined;
  }, [detailKey, visibleNow, connected]);

  useEffect(() => {
    if (!open || !active || !selectedEntry) return undefined;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector(".plugins-dialog[open], dialog[open]:not(.settings-dialog)")) return;
      if (document.querySelector('.settings-plugins [role="menu"]')) return;
      event.preventDefault();
      event.stopPropagation();
      setSelectedKey(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, active, selectedEntry]);

  const trimmedQuery = query.trim().toLowerCase();

  const filteredPlugins = useMemo(
    () => installedPlugins.filter((entry) => matchesQuery(entry, query)),
    [installedPlugins, query],
  );

  const filteredMcps = useMemo(() => {
    if (!trimmedQuery) return mcpItems;
    return mcpItems.filter((item) =>
      `${item.name}\n${mcpStatusText(item)}`.toLowerCase().includes(trimmedQuery),
    );
  }, [mcpItems, trimmedQuery]);

  const visibleCountByMarketplace = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of data.visible) {
      counts.set(entry.marketplaceName, (counts.get(entry.marketplaceName) ?? 0) + 1);
    }
    return counts;
  }, [data.visible]);

  const filteredMarketplaces = useMemo(() => {
    if (!trimmedQuery) return data.marketplaces;
    return data.marketplaces.filter((marketplace) => {
      const title = marketplace.interface?.displayName?.trim() || marketplace.name;
      return `${title}\n${marketplace.name}\n${marketplace.path ?? ""}`
        .toLowerCase()
        .includes(trimmedQuery);
    });
  }, [data.marketplaces, trimmedQuery]);

  const counts: Record<SubTab, number> = {
    plugins: installedPlugins.length,
    mcps: mcpItems.length,
    skills: skillsCount,
    marketplace: data.marketplaces.length,
  };

  const selectSubTab = (next: SubTab) => {
    if (next === "skills" && subTab !== "skills") {
      setSkillsNonce((n) => n + 1);
    }
    setSubTab(next);
    setQuery("");
    setSelectedKey(null);
  };

  const onSubTabKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    const last = SUB_TABS.length - 1;
    let next: number;
    switch (event.key) {
      case "ArrowRight":
        next = (index + 1) % SUB_TABS.length;
        break;
      case "ArrowLeft":
        next = (index - 1 + SUB_TABS.length) % SUB_TABS.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = last;
        break;
      default:
        return;
    }
    event.preventDefault();
    selectSubTab(SUB_TABS[next].id);
    pillRefs.current[next]?.focus();
  };

  const openDetail = (key: string) => {
    suppressFocusRestoreRef.current = false;
    lastOpenedKeyRef.current = key;
    setSelectedKey(key);
  };

  const toggleMcp = async (name: string, nextEnabled: boolean) => {
    if (mcpBusyRef.current.has(name)) return;
    mcpBusyRef.current.add(name);
    setMcpBusy((current) => new Set(current).add(name));
    try {
      await writeConfigValue({
        keyPath: mcpEnabledKeyPath(name),
        value: nextEnabled,
        mergeStrategy: "replace",
      });
      try {
        await reloadMcpServers();
      } catch (err) {
        store.pushError(errorMessage(err));
      }
      if (mounted.current && visibleRef.current && connectedRef.current) {
        await refreshMcps();
      }
    } catch (err) {
      store.pushError(errorMessage(err));
    } finally {
      mcpBusyRef.current.delete(name);
      if (mounted.current) {
        setMcpBusy((current) => {
          const next = new Set(current);
          next.delete(name);
          return next;
        });
      }
    }
  };

  const removeMcp = async (name: string) => {
    if (mcpBusyRef.current.has(name)) return;
    mcpBusyRef.current.add(name);
    setMcpBusy((current) => new Set(current).add(name));
    try {
      await batchWriteConfig({
        edits: [
          {
            keyPath: mcpServerKeyPath(name),
            value: null,
            mergeStrategy: "replace",
          },
        ],
        reloadUserConfig: true,
      });
      if (mounted.current) {
        setConfirmRemoveMcp((current) => (current === name ? null : current));
      }
      try {
        await reloadMcpServers();
      } catch (err) {
        store.pushError(errorMessage(err));
      }
      if (mounted.current && visibleRef.current && connectedRef.current) {
        await refreshMcps();
      }
    } catch (err) {
      store.pushError(errorMessage(err));
    } finally {
      mcpBusyRef.current.delete(name);
      if (mounted.current) {
        setMcpBusy((current) => {
          const next = new Set(current);
          next.delete(name);
          return next;
        });
      }
    }
  };

  const signInMcp = async (server: string) => {
    if (loginPendingRef.current !== null) return;
    if (!visibleRef.current || !connectedRef.current || subTabRef.current !== "mcps") return;
    const loginAttempt = ++loginAttemptRef.current;
    loginPendingRef.current = server;
    loginIdRef.current = null;
    loginAwaitingStartRef.current = true;
    setLoginPending(server);
    setLoginUrl(null);
    try {
      const currentThreadId = store.threadId?.trim() || null;
      const res = await mcpServerOauthLogin({
        name: server,
        threadId: currentThreadId ?? undefined,
      });
      if (
        !mounted.current ||
        loginAttempt !== loginAttemptRef.current ||
        !visibleRef.current ||
        !connectedRef.current ||
        subTabRef.current !== "mcps"
      ) {
        return;
      }
      loginIdRef.current = typeof res.loginId === "string" && res.loginId ? res.loginId : null;
      loginAwaitingStartRef.current = false;
      const safeAuthUrl = safeExternalUrl(res.authorizationUrl);
      if (!safeAuthUrl) {
        setLoginUrl(null);
        store.pushError(`Invalid sign-in URL returned for ${server}.`);
        return;
      }
      setLoginUrl({ server, url: safeAuthUrl });
      void openExternalAuthUrl(safeAuthUrl);
      const poll = ++pollRef.current;
      for (let attempt = 0; attempt < MCP_POLL_MAX; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, MCP_POLL_MS));
        if (
          !mounted.current ||
          poll !== pollRef.current ||
          loginAttempt !== loginAttemptRef.current ||
          !visibleRef.current ||
          !connectedRef.current ||
          subTabRef.current !== "mcps"
        ) {
          return;
        }
        const map = await refreshMcps();
        if (
          !mounted.current ||
          poll !== pollRef.current ||
          loginAttempt !== loginAttemptRef.current ||
          !visibleRef.current ||
          !connectedRef.current ||
          subTabRef.current !== "mcps"
        ) {
          return;
        }
        if (map && map[server] && map[server].authStatus !== "notLoggedIn") {
          setLoginUrl(null);
          break;
        }
      }
    } catch (err) {
      if (mounted.current && loginAttempt === loginAttemptRef.current) {
        store.pushError(errorMessage(err));
      }
    } finally {
      if (loginAttempt === loginAttemptRef.current) {
        loginPendingRef.current = null;
        loginIdRef.current = null;
        loginAwaitingStartRef.current = false;
        if (mounted.current) setLoginPending(null);
      }
    }
  };

  const handleReloadMcps = async () => {
    if (mcpReloadingRef.current) return;
    mcpReloadingRef.current = true;
    setMcpReloading(true);
    try {
      await reloadMcpServers();
      if (mounted.current && visibleRef.current && connectedRef.current) {
        await refreshMcps();
      }
    } catch (err) {
      store.pushError(errorMessage(err));
    } finally {
      mcpReloadingRef.current = false;
      if (mounted.current) setMcpReloading(false);
    }
  };

  const handleUpdateMarketplace = async (name: string) => {
    if (marketplaceBusyRef.current.has(name)) return;
    marketplaceBusyRef.current.add(name);
    setMarketplaceBusy((current) => ({ ...current, [name]: "updating" }));
    try {
      const res = await upgradeMarketplace({ marketplaceName: name });
      if (res.errors.length > 0) {
        store.pushError(
          res.errors.map((err) => `${err.marketplaceName}: ${err.message}`).join("; "),
        );
      }
      await data.refresh();
    } catch (err) {
      store.pushError(errorMessage(err));
    } finally {
      marketplaceBusyRef.current.delete(name);
      if (mounted.current) {
        setMarketplaceBusy((current) => {
          const next = { ...current };
          delete next[name];
          return next;
        });
      }
    }
  };

  const handleRemoveMarketplace = async (name: string) => {
    if (marketplaceBusyRef.current.has(name)) return;
    marketplaceBusyRef.current.add(name);
    setMarketplaceBusy((current) => ({ ...current, [name]: "removing" }));
    try {
      await removeMarketplace({ marketplaceName: name });
      await data.refresh();
    } catch (err) {
      store.pushError(errorMessage(err));
    } finally {
      marketplaceBusyRef.current.delete(name);
      if (mounted.current) {
        setMarketplaceBusy((current) => {
          const next = { ...current };
          delete next[name];
          return next;
        });
      }
    }
  };

  if (!connected) {
    return (
      <div className="settings-plugins">
        <header className="settings-plugins__header">
          <div className="settings-plugins__heading">
            <h3 className="settings-plugins__title">Plugins</h3>
            <p className="settings-plugins__subtitle">Manage plugins, skills, and MCPs</p>
          </div>
        </header>
        <p className="muted">
          Connect to the engine to manage plugins, skills, and MCP servers.
        </p>
      </div>
    );
  }

  const pluginsWaiting = data.loading || (data.classifying && data.visible.length === 0);
  const safeLoginHref = loginUrl ? safeExternalUrl(loginUrl.url) : null;

  return (
    <div
      className="settings-plugins"
      ref={containerRef}
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          document.querySelector(".plugins-dialog[open], dialog[open]:not(.settings-dialog)")
        ) {
          event.stopPropagation();
        }
      }}
    >
      {selectedEntry && (
        <PluginDetailView
          entry={selectedEntry}
          data={data}
          active={visibleNow && connected}
          onBack={() => setSelectedKey(null)}
          onUninstalled={() => setSelectedKey(null)}
          onTryPrompt={(prompt) => {
            suppressFocusRestoreRef.current = true;
            setSelectedKey(null);
            onTryPrompt(prompt);
          }}
        />
      )}

      <div className="settings-plugins__main" hidden={Boolean(selectedEntry)}>
        <header className="settings-plugins__header">
          <div className="settings-plugins__heading">
            <h3 ref={headingRef} tabIndex={-1} className="settings-plugins__title">
              Plugins
            </h3>
            <p className="settings-plugins__subtitle">Manage plugins, skills, and MCPs</p>
          </div>
          <div className="settings-plugins__header-actions">
            <button
              type="button"
              className="plugins-button settings-plugins__browse"
              onClick={onBrowseDirectory}
            >
              Browse directory
            </button>
            <PluginMenu
              label="Add"
              triggerClassName="plugins-button plugins-button--primary settings-plugins__add"
              trigger={
                <>
                  <Icon name="plus" size={14} />
                  <span>Add</span>
                  <Icon name="chevron-down" size={12} />
                </>
              }
              items={[
                {
                  id: "browse",
                  label: "Browse plugin directory…",
                  onSelect: onBrowseDirectory,
                },
                {
                  id: "mcp",
                  label: "Add MCP server…",
                  onSelect: () => setAddMcpOpen(true),
                },
                {
                  id: "marketplace",
                  label: "Add marketplace…",
                  onSelect: () => setAddMarketplaceOpen(true),
                },
                {
                  id: "install-skill",
                  label: "Install skill from GitHub…",
                  onSelect: () => {
                    if (subTab !== "skills") {
                      selectSubTab("skills");
                    }
                    setInstallSkillOpen(true);
                  },
                },
              ]}
            />
          </div>
        </header>

        <div className="settings-plugins__toolbar">
          <div className="settings-plugins__tabs" role="tablist" aria-label="Manage extensions">
            {SUB_TABS.map((tab, index) => {
              const selected = subTab === tab.id;
              return (
                <button
                  key={tab.id}
                  ref={(node) => {
                    pillRefs.current[index] = node;
                  }}
                  type="button"
                  role="tab"
                  id={`settings-plugins-tab-${tab.id}`}
                  aria-selected={selected}
                  aria-controls={`settings-plugins-panel-${tab.id}`}
                  tabIndex={selected ? 0 : -1}
                  className={`settings-plugins__pill${selected ? " settings-plugins__pill--active" : ""}`}
                  onClick={() => selectSubTab(tab.id)}
                  onKeyDown={(event) => onSubTabKeyDown(index, event)}
                >
                  <span>{tab.label}</span>{" "}
                  <span className="settings-plugins__pill-count">{counts[tab.id]}</span>
                </button>
              );
            })}
          </div>

          <label className="settings-plugins__search">
            <Icon name="search" size={14} />
            <input
              type="search"
              role="searchbox"
              aria-label={SEARCH_LABEL[subTab]}
              placeholder={SEARCH_LABEL[subTab]}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
        </div>

        <div
          id="settings-plugins-panel-plugins"
          role="tabpanel"
          aria-labelledby="settings-plugins-tab-plugins"
          className="settings-plugins__tabpanel"
          hidden={subTab !== "plugins"}
        >
          {data.error ? (
            <div className="plugins-state plugins-state--error" role="alert">
              <p>{data.error}</p>
              <button
                type="button"
                className="plugins-button"
                onClick={() => void data.refresh()}
              >
                Retry
              </button>
            </div>
          ) : pluginsWaiting ? (
            <p className="plugins-muted plugins-state">Loading plugins…</p>
          ) : (
            <>
              {data.loadErrors.length > 0 && (
                <p className="plugins-notice" role="status">
                  Some marketplaces could not be loaded:{" "}
                  {data.loadErrors.map((err) => err.message).join("; ")}
                </p>
              )}
              {filteredPlugins.length === 0 ? (
                <div className="plugins-empty">
                  <Icon name="plug" size={22} />
                  <p className="plugins-empty__title">
                    {trimmedQuery ? "No matching plugins" : "No plugins installed"}
                  </p>
                  <p className="plugins-muted">
                    {trimmedQuery
                      ? "Try a different search."
                      : "Browse the plugin directory to install plugins."}
                  </p>
                  {!trimmedQuery && (
                    <button
                      type="button"
                      className="plugins-button"
                      onClick={onBrowseDirectory}
                    >
                      Browse directory
                    </button>
                  )}
                </div>
              ) : (
                <ul className="settings-plugins__list" aria-label="Installed plugins">
                  {filteredPlugins.map((entry: PluginEntry) => {
                    const { summary } = entry;
                    const title = pluginTitle(summary);
                    const blurb = pluginBlurb(summary);
                    const busy = data.busy.has(entry.key);
                    return (
                      <li key={entry.key} className="settings-plugin-row">
                        <button
                          ref={(node) => {
                            if (node) {
                              rowButtonRefs.current.set(entry.key, node);
                            } else {
                              rowButtonRefs.current.delete(entry.key);
                            }
                          }}
                          type="button"
                          className="settings-plugin-row__main"
                          aria-label={title}
                          onClick={() => openDetail(entry.key)}
                        >
                          <PluginLogo summary={summary} size={40} />
                          <span className="settings-plugin-row__text">
                            <span className="settings-plugin-row__name">{title}</span>
                            {blurb && <span className="settings-plugin-row__desc">{blurb}</span>}
                          </span>
                        </button>
                        <button
                          type="button"
                          role="switch"
                          className="plugins-switch plugins-switch--warm"
                          aria-checked={summary.enabled}
                          aria-label={`Enable ${title}`}
                          disabled={busy}
                          onClick={() => void data.setEnabled(entry, !summary.enabled)}
                        >
                          <span className="plugins-switch__thumb" />
                        </button>
                        <button
                          type="button"
                          className="settings-plugin-row__chevron"
                          aria-label={`Details for ${title}`}
                          onClick={() => openDetail(entry.key)}
                        >
                          <Icon name="chevron-right" size={15} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
        </div>

        <div
          id="settings-plugins-panel-mcps"
          role="tabpanel"
          aria-labelledby="settings-plugins-tab-mcps"
          className="settings-plugins__tabpanel"
          hidden={subTab !== "mcps"}
        >
          {!mcpLoaded ? (
            <p className="plugins-muted plugins-state">Loading MCP servers…</p>
          ) : mcpError && mcpItems.length === 0 ? (
            <div className="plugins-state plugins-state--error" role="alert">
              <p>{mcpError}</p>
              <button
                type="button"
                className="plugins-button"
                onClick={() => void refreshMcps()}
              >
                Retry
              </button>
            </div>
          ) : (
            <>
              {mcpError && (
                <p className="plugins-notice" role="alert">
                  {mcpError}
                </p>
              )}
              {filteredMcps.length === 0 ? (
                <div className="plugins-empty">
                  <Icon name="plug" size={22} />
                  <p className="plugins-empty__title">
                    {trimmedQuery ? "No matching MCP servers" : "No MCP servers configured"}
                  </p>
                  <p className="plugins-muted">
                    {trimmedQuery
                      ? "Try a different search."
                      : "Add an MCP server to connect external tools."}
                  </p>
                  {!trimmedQuery && (
                    <button
                      type="button"
                      className="plugins-button"
                      onClick={() => setAddMcpOpen(true)}
                    >
                      Add MCP server
                    </button>
                  )}
                </div>
              ) : (
                <ul className="settings-plugins__list" aria-label="MCP servers">
                  {filteredMcps.map((item) => {
                    const busy = mcpBusy.has(item.name);
                    const isUserDefined = item.source === "user";
                    const confirmingRemove = isUserDefined && confirmRemoveMcp === item.name;
                    const needsLogin =
                      item.enabled && item.status?.authStatus === "notLoggedIn";
                    return (
                      <li key={item.name} className="settings-plugin-row settings-ext-row">
                        <div className="settings-ext-row__main">
                          <span className="plugin-row__icon" aria-hidden="true">
                            <Icon name="plug" size={18} />
                          </span>
                          <span className="settings-plugin-row__text">
                            <span className="settings-plugin-row__name">{item.name}</span>
                            <span className="settings-plugin-row__desc">
                              {mcpStatusText(item)}
                            </span>
                          </span>
                        </div>
                        <div className="settings-ext-row__actions">
                          {onInspectMcpServer && !confirmingRemove && (
                            <button
                              type="button"
                              className="plugins-button"
                              disabled={!item.enabled || !item.status}
                              title={
                                !item.enabled || !item.status
                                  ? "Enable this MCP server to inspect tools"
                                  : undefined
                              }
                              aria-label={`Inspect tools for ${item.name}`}
                              onClick={() => onInspectMcpServer(item.name)}
                            >
                              Inspect tools
                            </button>
                          )}
                          {needsLogin && !confirmingRemove && (
                            <button
                              type="button"
                              className="plugins-button"
                              disabled={loginPending !== null}
                              aria-label={`Sign in to ${item.name}`}
                              onClick={() => void signInMcp(item.name)}
                            >
                              {loginPending === item.name ? "Waiting…" : "Sign in"}
                            </button>
                          )}
                          {isUserDefined ? (
                            confirmingRemove ? (
                              <div
                                className="skill-row__confirm"
                                role="group"
                                aria-label={`Confirm remove ${item.name}`}
                              >
                                <button
                                  type="button"
                                  className="plugins-button"
                                  disabled={busy}
                                  onClick={() => setConfirmRemoveMcp(null)}
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  className="plugins-button plugins-button--danger"
                                  disabled={busy}
                                  aria-label={`Confirm remove ${item.name}`}
                                  onClick={() => void removeMcp(item.name)}
                                >
                                  {busy ? "Removing…" : "Confirm remove"}
                                </button>
                              </div>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="plugins-button plugins-button--danger"
                                  disabled={busy}
                                  aria-label={`Remove ${item.name}`}
                                  onClick={() => setConfirmRemoveMcp(item.name)}
                                >
                                  Remove
                                </button>
                                <button
                                  type="button"
                                  role="switch"
                                  className="plugins-switch plugins-switch--warm"
                                  aria-checked={item.enabled}
                                  aria-label={`Enable ${item.name}`}
                                  disabled={busy}
                                  onClick={() => void toggleMcp(item.name, !item.enabled)}
                                >
                                  <span className="plugins-switch__thumb" />
                                </button>
                              </>
                            )
                          ) : (
                            <span
                              className="plugins-muted settings-ext-row__hint"
                              title={
                                item.source === "plugin"
                                  ? "Disable or uninstall the owning plugin to manage this MCP server."
                                  : "Configured in a project .codex/config.toml or managed config layer."
                              }
                            >
                              {item.source === "plugin" ? "Plugin-managed" : "External config"}
                            </span>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}

              {loginUrl && (
                <p className="plugin-detail__login" role="status">
                  Finish signing in to {loginUrl.server} in your browser:{" "}
                  {safeLoginHref && (
                    <a
                      href={safeLoginHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(event) => {
                        event.preventDefault();
                        void openExternalAuthUrl(safeLoginHref);
                      }}
                    >
                      Open sign-in page
                    </a>
                  )}
                  <button
                    type="button"
                    className="plugins-link-button"
                    onClick={() =>
                      void navigator.clipboard?.writeText(loginUrl.url).catch(() => undefined)
                    }
                  >
                    Copy link
                  </button>
                </p>
              )}

              <div className="settings-mcps__footer">
                <button
                  type="button"
                  className="plugins-button"
                  disabled={mcpReloading}
                  onClick={() => void handleReloadMcps()}
                >
                  {mcpReloading ? "Reloading…" : "Reload MCP servers"}
                </button>
                <p className="plugins-muted settings-mcps__note">
                  MCP tool calls depend on the active model and provider, and may be unreliable
                  with some custom providers.
                </p>
              </div>
            </>
          )}
        </div>

        <div
          id="settings-plugins-panel-skills"
          role="tabpanel"
          aria-labelledby="settings-plugins-tab-skills"
          className="settings-plugins__tabpanel"
          hidden={subTab !== "skills"}
        >
          {activated && (
            <SkillsTab
              query={subTab === "skills" ? query : ""}
              cwd={cwd}
              refreshNonce={skillsNonce}
              enabled={visibleNow && connected}
              warmSwitch
              codexHome={codexHome}
              onCountChange={setSkillsCount}
              onTryPrompt={(prompt) => {
                suppressFocusRestoreRef.current = true;
                onTryPrompt(prompt);
              }}
              installOpen={installSkillOpen}
              onInstallOpenChange={setInstallSkillOpen}
            />
          )}
        </div>

        <div
          id="settings-plugins-panel-marketplace"
          role="tabpanel"
          aria-labelledby="settings-plugins-tab-marketplace"
          className="settings-plugins__tabpanel"
          hidden={subTab !== "marketplace"}
        >
          {data.loading && data.marketplaces.length === 0 ? (
            <p className="plugins-muted plugins-state">Loading marketplaces…</p>
          ) : filteredMarketplaces.length === 0 ? (
            <div className="plugins-empty">
              <Icon name="globe" size={22} />
              <p className="plugins-empty__title">
                {trimmedQuery ? "No matching marketplaces" : "No marketplaces configured"}
              </p>
              <p className="plugins-muted">
                {trimmedQuery
                  ? "Try a different search."
                  : "Add a marketplace to browse and install plugins."}
              </p>
              {!trimmedQuery && (
                <button
                  type="button"
                  className="plugins-button"
                  onClick={() => setAddMarketplaceOpen(true)}
                >
                  Add marketplace
                </button>
              )}
            </div>
          ) : (
            <ul className="settings-plugins__list" aria-label="Marketplaces">
              {filteredMarketplaces.map((marketplace) => {
                const title = marketplace.interface?.displayName?.trim() || marketplace.name;
                const visibleCount = visibleCountByMarketplace.get(marketplace.name) ?? 0;
                const busyAction = marketplaceBusy[marketplace.name];
                const isBuiltin = BUILTIN_MARKETPLACES.has(marketplace.name);
                return (
                  <li key={marketplace.name} className="settings-plugin-row settings-ext-row">
                    <div className="settings-ext-row__main">
                      <span className="plugin-row__icon" aria-hidden="true">
                        <Icon name={marketplace.path ? "plug" : "globe"} size={18} />
                      </span>
                      <span className="settings-plugin-row__text">
                        <span className="settings-plugin-row__name">{title}</span>
                        <span className="settings-plugin-row__desc">
                          {`${visibleCount} plugins · ${marketplace.name}`}
                        </span>
                      </span>
                    </div>
                    <div className="settings-ext-row__actions">
                      <button
                        type="button"
                        className="plugins-button"
                        disabled={Boolean(busyAction)}
                        title={`Update ${title}`}
                        onClick={() => void handleUpdateMarketplace(marketplace.name)}
                      >
                        {busyAction === "updating" ? "Updating…" : "Update"}
                      </button>
                      {!isBuiltin && (
                        <button
                          type="button"
                          className="plugins-button plugins-button--danger"
                          disabled={Boolean(busyAction)}
                          title={`Remove ${title}`}
                          onClick={() => void handleRemoveMarketplace(marketplace.name)}
                        >
                          {busyAction === "removing" ? "Removing…" : "Remove"}
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      <AddMcpServerDialog
        open={addMcpOpen}
        onClose={() => setAddMcpOpen(false)}
        onAdded={() => {
          setAddMcpOpen(false);
          void refreshMcps();
        }}
      />

      <AddMarketplaceDialog
        open={addMarketplaceOpen}
        onClose={() => setAddMarketplaceOpen(false)}
        onAdded={() => {
          setAddMarketplaceOpen(false);
          void data.refresh();
        }}
      />
    </div>
  );
}
