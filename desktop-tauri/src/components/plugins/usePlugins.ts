import { useCallback, useEffect, useRef, useState } from "react";
import { batchWriteConfig } from "../../lib/api/config";
import {
  installPlugin,
  listPlugins,
  readPlugin,
  reloadMcpServers,
  uninstallPlugin,
} from "../../lib/api/plugins";
import {
  errorMessage,
  flattenMarketplaces,
  isChatGptBound,
  pluginEnabledKeyPath,
  type PluginEntry,
} from "../../lib/plugins";
import type { MarketplaceLoadErrorInfo } from "../../lib/protocol/v2/MarketplaceLoadErrorInfo";
import type { PluginDetail } from "../../lib/protocol/v2/PluginDetail";
import type { PluginMarketplaceEntry } from "../../lib/protocol/v2/PluginMarketplaceEntry";
import { store } from "../../store/appStore";

const READ_CONCURRENCY = 6;

/** `PluginDetail` per plugin key, or `"failed"` when `plugin/read` errored. */
export type DetailState = PluginDetail | "failed";

// Survives leaving and re-entering the page; cleared by an explicit refresh.
const detailCache = new Map<string, DetailState>();

export function readParamsFor(entry: PluginEntry) {
  return entry.marketplacePath
    ? { marketplacePath: entry.marketplacePath, pluginName: entry.summary.name }
    : { remoteMarketplaceName: entry.marketplaceName, pluginName: entry.summary.name };
}

export interface PluginsData {
  loading: boolean;
  /** True while the per-plugin `plugin/read` classification is still running. */
  classifying: boolean;
  error: string;
  marketplaces: PluginMarketplaceEntry[];
  loadErrors: MarketplaceLoadErrorInfo[];
  featuredIds: string[];
  entries: PluginEntry[];
  /** Entries safe to show: classified, not ChatGPT-bound, installable. */
  visible: PluginEntry[];
  details: ReadonlyMap<string, DetailState>;
  busy: ReadonlySet<string>;
  refresh(): Promise<void>;
  reloadList(): Promise<void>;
  install(entry: PluginEntry): Promise<boolean>;
  uninstall(entry: PluginEntry): Promise<boolean>;
  setEnabled(entry: PluginEntry, enabled: boolean): Promise<boolean>;
  ensureDetail(entry: PluginEntry, options?: { force?: boolean }): Promise<DetailState>;
}

export function usePlugins(cwd: string, options?: { enabled?: boolean }): PluginsData {
  const enabled = options?.enabled ?? true;
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState("");
  const [marketplaces, setMarketplaces] = useState<PluginMarketplaceEntry[]>([]);
  const [loadErrors, setLoadErrors] = useState<MarketplaceLoadErrorInfo[]>([]);
  const [featuredIds, setFeaturedIds] = useState<string[]>([]);
  const [details, setDetails] = useState<ReadonlyMap<string, DetailState>>(
    () => new Map(detailCache),
  );
  const [classifying, setClassifying] = useState(false);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const generation = useRef(0);
  const mounted = useRef(true);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const hasLoadedRef = useRef(false);
  const busyRef = useRef<Set<string>>(new Set());
  const flushTimerRef = useRef<number | null>(null);

  const clearFlush = useCallback(() => {
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current += 1;
      clearFlush();
    };
  }, [clearFlush]);

  const classify = useCallback(
    async (nextMarketplaces: PluginMarketplaceEntry[], gen: number) => {
      const todo = flattenMarketplaces(nextMarketplaces).filter(
        (entry) => !detailCache.has(entry.key),
      );
      if (todo.length === 0) {
        if (mounted.current && gen === generation.current && enabledRef.current) {
          setClassifying(false);
        }
        return;
      }
      setClassifying(true);
      let next = 0;
      const flush = () => {
        if (flushTimerRef.current !== null) return;
        flushTimerRef.current = window.setTimeout(() => {
          flushTimerRef.current = null;
          if (mounted.current && gen === generation.current && enabledRef.current) {
            setDetails(new Map(detailCache));
          }
        }, 40);
      };
      const worker = async () => {
        while (next < todo.length) {
          if (!mounted.current || gen !== generation.current || !enabledRef.current) return;
          const entry = todo[next++];
          if (!entry) return;
          try {
            const read = await readPlugin(readParamsFor(entry));
            if (!mounted.current || gen !== generation.current || !enabledRef.current) return;
            detailCache.set(entry.key, read.plugin);
          } catch {
            if (!mounted.current || gen !== generation.current || !enabledRef.current) return;
            detailCache.set(entry.key, "failed");
          }
          flush();
        }
      };
      await Promise.all(Array.from({ length: READ_CONCURRENCY }, worker));
      if (!mounted.current || gen !== generation.current || !enabledRef.current) return;
      clearFlush();
      setDetails(new Map(detailCache));
      setClassifying(false);
    },
    [clearFlush],
  );

  const load = useCallback(
    async (clearDetails: boolean) => {
      if (!enabledRef.current) return;
      clearFlush();
      const gen = ++generation.current;
      if (clearDetails || !hasLoadedRef.current) {
        setLoading(true);
      }
      setError("");
      if (clearDetails) {
        detailCache.clear();
        setDetails(new Map());
      }
      try {
        const res = await listPlugins(cwd ? { cwds: [cwd] } : {});
        if (!mounted.current || gen !== generation.current || !enabledRef.current) return;
        hasLoadedRef.current = true;
        setMarketplaces(res.marketplaces);
        setLoadErrors(res.marketplaceLoadErrors ?? []);
        setFeaturedIds(res.featuredPluginIds ?? []);
        setDetails(new Map(detailCache));
        setLoading(false);
        await classify(res.marketplaces, gen);
      } catch (err) {
        if (!mounted.current || gen !== generation.current || !enabledRef.current) return;
        setError(errorMessage(err));
        setLoading(false);
        setClassifying(false);
      }
    },
    [classify, clearFlush, cwd],
  );

  useEffect(() => {
    if (!enabled) {
      generation.current += 1;
      clearFlush();
      setLoading(false);
      setClassifying(false);
      return;
    }
    void load(false);
  }, [clearFlush, enabled, load]);

  const refresh = useCallback(
    () => (enabledRef.current ? load(true) : Promise.resolve()),
    [load],
  );

  const entries = flattenMarketplaces(marketplaces);
  const visible = entries.filter((entry) => {
    if (entry.summary.installPolicy === "NOT_AVAILABLE") return false;
    const detail = details.get(entry.key);
    if (detail === undefined) return false; // not classified yet: never flash a hidden plugin
    if (detail === "failed") return true;
    return !isChatGptBound(detail);
  });

  const withBusy = useCallback(async (key: string, run: () => Promise<void>): Promise<boolean> => {
    if (busyRef.current.has(key)) return false;
    busyRef.current.add(key);
    setBusy((current) => new Set(current).add(key));
    try {
      await run();
      return true;
    } catch (err) {
      store.pushError(errorMessage(err));
      return false;
    } finally {
      busyRef.current.delete(key);
      if (mounted.current) {
        setBusy((current) => {
          const next = new Set(current);
          next.delete(key);
          return next;
        });
      }
    }
  }, []);

  const reloadList = useCallback(async () => {
    if (!enabledRef.current) return;
    clearFlush();
    const gen = ++generation.current;
    try {
      const res = await listPlugins(cwd ? { cwds: [cwd] } : {});
      if (!mounted.current || gen !== generation.current || !enabledRef.current) return;
      hasLoadedRef.current = true;
      setMarketplaces(res.marketplaces);
      setLoadErrors(res.marketplaceLoadErrors ?? []);
      setFeaturedIds(res.featuredPluginIds ?? []);
      setDetails(new Map(detailCache));
      setError("");
      setLoading(false);
      await classify(res.marketplaces, gen);
    } catch (err) {
      if (mounted.current && gen === generation.current && enabledRef.current) {
        if (!hasLoadedRef.current) {
          setError(errorMessage(err));
        }
        setLoading(false);
        setClassifying(false);
      }
      throw err;
    }
  }, [classify, clearFlush, cwd]);

  const install = useCallback(
    (entry: PluginEntry) => {
      if (!enabledRef.current) return Promise.resolve(false);
      return withBusy(entry.key, async () => {
        await installPlugin(readParamsFor(entry));
        await reloadList();
      });
    },
    [reloadList, withBusy],
  );

  const uninstall = useCallback(
    (entry: PluginEntry) => {
      if (!enabledRef.current) return Promise.resolve(false);
      return withBusy(entry.key, async () => {
        await uninstallPlugin({ pluginId: entry.summary.id });
        await reloadList();
      });
    },
    [reloadList, withBusy],
  );

  const setEnabled = useCallback(
    (entry: PluginEntry, nextEnabled: boolean) => {
      if (!enabledRef.current) return Promise.resolve(false);
      return withBusy(entry.key, async () => {
        await batchWriteConfig({
          edits: [
            {
              keyPath: pluginEnabledKeyPath(entry.summary.id),
              value: nextEnabled,
              mergeStrategy: "replace",
            },
          ],
          reloadUserConfig: true,
        });
        await reloadMcpServers().catch((err: unknown) => {
          store.pushError(err instanceof Error ? err.message : String(err));
        });
        await reloadList();
      });
    },
    [reloadList, withBusy],
  );

  const ensureDetail = useCallback(
    async (entry: PluginEntry, options?: { force?: boolean }): Promise<DetailState> => {
      const cached = detailCache.get(entry.key);
      if (cached && !options?.force) return cached;
      const gen = generation.current;
      try {
        const read = await readPlugin(readParamsFor(entry));
        if (!mounted.current || gen !== generation.current || !enabledRef.current) {
          return read.plugin;
        }
        detailCache.set(entry.key, read.plugin);
        setDetails(new Map(detailCache));
        return read.plugin;
      } catch {
        if (!mounted.current || gen !== generation.current || !enabledRef.current) {
          return "failed";
        }
        detailCache.set(entry.key, "failed");
        setDetails(new Map(detailCache));
        return "failed";
      }
    },
    [],
  );

  return {
    loading,
    classifying,
    error,
    marketplaces,
    loadErrors,
    featuredIds,
    entries,
    visible,
    details,
    busy,
    refresh,
    reloadList,
    install,
    uninstall,
    setEnabled,
    ensureDetail,
  };
}
