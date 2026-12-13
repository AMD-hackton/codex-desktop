import { useCallback, useEffect, useRef, useState } from "react";
import { installPlugin, listPlugins, readPlugin, uninstallPlugin } from "../../lib/api/plugins";
import {
  errorMessage,
  flattenMarketplaces,
  isChatGptBound,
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
  install(entry: PluginEntry): Promise<boolean>;
  uninstall(entry: PluginEntry): Promise<boolean>;
  ensureDetail(entry: PluginEntry): Promise<DetailState>;
}

export function usePlugins(cwd: string): PluginsData {
  const [loading, setLoading] = useState(true);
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

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(
    async (clearDetails: boolean) => {
      const gen = ++generation.current;
      setLoading(true);
      setError("");
      if (clearDetails) {
        detailCache.clear();
        setDetails(new Map());
      }
      try {
        const res = await listPlugins(cwd ? { cwds: [cwd] } : {});
        if (!mounted.current || gen !== generation.current) return;
        setMarketplaces(res.marketplaces);
        setLoadErrors(res.marketplaceLoadErrors ?? []);
        setFeaturedIds(res.featuredPluginIds ?? []);
        setLoading(false);

        const todo = flattenMarketplaces(res.marketplaces).filter(
          (entry) => !detailCache.has(entry.key),
        );
        if (todo.length === 0) return;
        setClassifying(true);
        let next = 0;
        let pendingFlush = false;
        const flush = () => {
          if (pendingFlush) return;
          pendingFlush = true;
          setTimeout(() => {
            pendingFlush = false;
            if (mounted.current) setDetails(new Map(detailCache));
          }, 40);
        };
        const worker = async () => {
          while (next < todo.length) {
            const entry = todo[next++];
            if (!entry || gen !== generation.current) return;
            try {
              const read = await readPlugin(readParamsFor(entry));
              detailCache.set(entry.key, read.plugin);
            } catch {
              detailCache.set(entry.key, "failed");
            }
            flush();
          }
        };
        await Promise.all(Array.from({ length: READ_CONCURRENCY }, worker));
        if (!mounted.current || gen !== generation.current) return;
        setDetails(new Map(detailCache));
        setClassifying(false);
      } catch (err) {
        if (!mounted.current || gen !== generation.current) return;
        setError(errorMessage(err));
        setLoading(false);
        setClassifying(false);
      }
    },
    [cwd],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const refresh = useCallback(() => load(true), [load]);

  const entries = flattenMarketplaces(marketplaces);
  const visible = entries.filter((entry) => {
    if (entry.summary.installPolicy === "NOT_AVAILABLE") return false;
    const detail = details.get(entry.key);
    if (detail === undefined) return false; // not classified yet: never flash a hidden plugin
    if (detail === "failed") return true;
    return !isChatGptBound(detail);
  });

  const withBusy = useCallback(async (key: string, run: () => Promise<void>): Promise<boolean> => {
    setBusy((current) => new Set(current).add(key));
    try {
      await run();
      return true;
    } catch (err) {
      store.pushError(errorMessage(err));
      return false;
    } finally {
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
    const res = await listPlugins(cwd ? { cwds: [cwd] } : {});
    if (!mounted.current) return;
    setMarketplaces(res.marketplaces);
    setLoadErrors(res.marketplaceLoadErrors ?? []);
    setFeaturedIds(res.featuredPluginIds ?? []);
  }, [cwd]);

  const install = useCallback(
    (entry: PluginEntry) =>
      withBusy(entry.key, async () => {
        await installPlugin(readParamsFor(entry));
        await reloadList();
      }),
    [reloadList, withBusy],
  );

  const uninstall = useCallback(
    (entry: PluginEntry) =>
      withBusy(entry.key, async () => {
        await uninstallPlugin({ pluginId: entry.summary.id });
        await reloadList();
      }),
    [reloadList, withBusy],
  );

  const ensureDetail = useCallback(async (entry: PluginEntry): Promise<DetailState> => {
    const cached = detailCache.get(entry.key);
    if (cached) return cached;
    try {
      const read = await readPlugin(readParamsFor(entry));
      detailCache.set(entry.key, read.plugin);
      return read.plugin;
    } catch {
      detailCache.set(entry.key, "failed");
      return "failed";
    }
  }, []);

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
    install,
    uninstall,
    ensureDetail,
  };
}
