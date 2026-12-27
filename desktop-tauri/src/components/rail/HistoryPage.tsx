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
import { isUnsupportedMethodError } from "../../lib/api/tasks";
import { listThreads, searchThreads } from "../../lib/api/threads";
import { getAppearanceSnapshot, subscribeAppearance } from "../../lib/appearance";
import { absoluteTime, relativeTime } from "../../lib/format/relativeTime";
import { stripControlChars } from "../../lib/format/safeText";
import type { Thread } from "../../lib/protocol/v2/Thread";
import type { ThreadSearchResult } from "../../lib/protocol/v2/ThreadSearchResult";
import type { ThreadSourceKind } from "../../lib/protocol/v2/ThreadSourceKind";
import { store } from "../../store/appStore";
import {
  mergeWorkspaces,
  sameWorkspace,
  workspaceDetail,
  workspaceName,
} from "../../lib/workspaces";
import { Icon } from "../icons";
import "./rail-pages.css";

export interface HistoryPageProps {
  connected: boolean;
  activeThreadId: string | null;
  workspaces: ReadonlyArray<string>;
  onOpenThread(threadId: string): Promise<void> | void;
  onOpenInSideChat?(threadId: string): Promise<void> | void;
  onArchiveThread(threadId: string): Promise<void>;
  onUnarchiveThread(threadId: string): Promise<void>;
  onForkThread(threadId: string): Promise<void>;
  onDeleteThread(threadId: string): Promise<void>;
  onExit(): void;
}

type StatusTab = "all" | "active" | "archived";
type HistoryBucket = "Today" | "Yesterday" | "Previous 7 days" | "Older";

interface HistoryEntry {
  thread: Thread;
  archived: boolean;
  snippet?: string;
}

interface SearchResultItem extends ThreadSearchResult {
  archivedHint?: boolean;
}

const STATUS_TABS: ReadonlyArray<{ id: StatusTab; label: string }> = [
  { id: "all", label: "All" },
  { id: "active", label: "Active" },
  { id: "archived", label: "Archived" },
];

const SOURCE_KINDS: ThreadSourceKind[] = ["cli", "vscode", "appServer"];
const BUCKET_ORDER: ReadonlyArray<HistoryBucket> = [
  "Today",
  "Yesterday",
  "Previous 7 days",
  "Older",
];
const SEARCH_DEBOUNCE_MS = 150;
const SHELL_REFRESH_DEBOUNCE_MS = 100;

function appendUniqueThreads(
  prev: ReadonlyArray<Thread>,
  incoming: ReadonlyArray<Thread>,
): Thread[] {
  if (incoming.length === 0) return prev as Thread[];
  const seen = new Set(prev.map((thread) => thread.id));
  const extra = incoming.filter((thread) => !seen.has(thread.id));
  return extra.length > 0 ? [...prev, ...extra] : (prev as Thread[]);
}

function threadsFingerprint(threads: ReadonlyArray<Thread>): string {
  return threads
    .map(
      (thread) =>
        `${thread.id}\0${thread.name ?? ""}\0${thread.preview ?? ""}\0${thread.updatedAt ?? ""}`,
    )
    .join("\n");
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function isUnsupportedSearchError(err: unknown): boolean {
  if (isUnsupportedMethodError(err)) return true;
  const msg = errorMessage(err).toLowerCase();
  return (
    msg.includes("unsupported") ||
    msg.includes("not supported") ||
    msg.includes("not implemented") ||
    msg.includes("unknown variant") ||
    msg.includes("method not found")
  );
}

function normalizeTimestampMs(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value < 1e12 ? value * 1000 : value;
}

function threadUpdatedMs(thread: Thread): number {
  const updated = normalizeTimestampMs(thread.updatedAt);
  if (updated > 0) return updated;
  const recency = normalizeTimestampMs(thread.recencyAt);
  if (recency > 0) return recency;
  return normalizeTimestampMs(thread.createdAt);
}

function firstLine(text: string | null | undefined): string {
  const cleaned = stripControlChars(typeof text === "string" ? text : "");
  const line = cleaned.trim().split(/\r?\n/, 1)[0] ?? "";
  return line.length > 140 ? `${line.slice(0, 140)}…` : line;
}

function threadTitle(thread: Thread): string {
  const named = stripControlChars(thread.name ?? "").trim();
  if (named) return named;
  return firstLine(thread.preview) || "Untitled thread";
}

function bucketForTimestamp(timestampMs: number, now: Date): HistoryBucket {
  if (timestampMs <= 0) return "Older";
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  if (timestampMs >= startOfToday) return "Today";
  const startOfYesterday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - 1,
  ).getTime();
  if (timestampMs >= startOfYesterday) return "Yesterday";
  const startOfPrev7Days = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - 7,
  ).getTime();
  if (timestampMs >= startOfPrev7Days) return "Previous 7 days";
  return "Older";
}

function matchesSubstring(thread: Thread, needle: string): boolean {
  const haystack = [thread.name ?? "", thread.preview ?? "", thread.cwd ?? ""]
    .join("\n")
    .toLowerCase();
  return haystack.includes(needle);
}

export function HistoryPage({
  connected,
  activeThreadId,
  workspaces,
  onOpenThread,
  onOpenInSideChat,
  onArchiveThread,
  onUnarchiveThread,
  onForkThread,
  onDeleteThread,
  onExit,
}: HistoryPageProps): ReactElement {
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const threadsSignature = useSyncExternalStore(
    store.subscribeShell,
    () => threadsFingerprint(store.threads),
    () => threadsFingerprint(store.threads),
  );
  const isWorkMode = appearance.interfaceMode === "work";
  const [activeThreads, setActiveThreads] = useState<Thread[]>([]);
  const [archivedThreads, setArchivedThreads] = useState<Thread[]>([]);
  const [activeNextCursor, setActiveNextCursor] = useState<string | null>(null);
  const [archivedNextCursor, setArchivedNextCursor] = useState<string | null>(null);
  const [knownWorkspaces, setKnownWorkspaces] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");

  const [query, setQuery] = useState("");
  const [workspaceFilter, setWorkspaceFilter] = useState("");
  const [statusTab, setStatusTab] = useState<StatusTab>("all");

  const [rawSearchResults, setRawSearchResults] =
    useState<SearchResultItem[] | null>(null);
  const [searchNextCursor, setSearchNextCursor] = useState<string | null>(null);
  const [searchArchivedNextCursor, setSearchArchivedNextCursor] = useState<string | null>(
    null,
  );
  const [searchFallback, setSearchFallback] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchLoadingMore, setSearchLoadingMore] = useState(false);
  const [searchError, setSearchError] = useState("");

  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const searchSeqRef = useRef(0);
  const loadMoreInFlightRef = useRef(false);
  const searchLoadingMoreRef = useRef(false);
  const lastThreadsSignatureRef = useRef<string | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const queryRef = useRef(query);
  queryRef.current = query;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      searchSeqRef.current += 1;
    };
  }, []);

  // Escape: clear search query first, else return to chat.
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
      onExit();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onExit]);

  const recordWorkspaces = useCallback((threads: ReadonlyArray<Thread>) => {
    setKnownWorkspaces((prev) => {
      const merged = mergeWorkspaces([...prev, ...threads.map((thread) => thread.cwd)]);
      return merged.length === prev.length ? prev : merged;
    });
  }, []);

  const lastLoadedFilterRef = useRef<string>(workspaceFilter);

  const loadHistory = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    loadMoreInFlightRef.current = false;
    if (!connected) {
      setLoading(false);
      setLoadingMore(false);
      return;
    }

    setLoading(true);
    setLoadingMore(false);
    setLoadError("");
    const cwd = workspaceFilter || undefined;
    const filterChanged = lastLoadedFilterRef.current !== workspaceFilter;
    lastLoadedFilterRef.current = workspaceFilter;
    if (filterChanged) {
      setActiveThreads([]);
      setArchivedThreads([]);
      setActiveNextCursor(null);
      setArchivedNextCursor(null);
    }
    const mergePageOne = (prev: Thread[], pageOne: Thread[]): Thread[] => {
      if (filterChanged || prev.length <= pageOne.length) return pageOne;
      const seen = new Set(pageOne.map((t) => t.id));
      const older = prev.filter((t) => !seen.has(t.id));
      return [...pageOne, ...older];
    };
    try {
      const [activeSettled, archivedSettled] = await Promise.allSettled([
        listThreads({
          archived: false,
          limit: 100,
          sortKey: "updated_at",
          modelProviders: [],
          sourceKinds: SOURCE_KINDS,
          cwd,
        }),
        listThreads({
          archived: true,
          limit: 100,
          sortKey: "updated_at",
          modelProviders: [],
          sourceKinds: SOURCE_KINDS,
          cwd,
        }),
      ]);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;

      const errors: string[] = [];
      if (activeSettled.status === "fulfilled") {
        const data = activeSettled.value.data ?? [];
        setActiveThreads((prev) => mergePageOne(prev, data));
        setActiveNextCursor((prev) =>
          filterChanged || !prev ? (activeSettled.value.nextCursor ?? null) : prev,
        );
        recordWorkspaces(data);
      } else {
        if (filterChanged) {
          setActiveThreads([]);
          setActiveNextCursor(null);
        }
        errors.push(errorMessage(activeSettled.reason));
      }

      if (archivedSettled.status === "fulfilled") {
        const data = archivedSettled.value.data ?? [];
        setArchivedThreads((prev) => mergePageOne(prev, data));
        setArchivedNextCursor((prev) =>
          filterChanged || !prev ? (archivedSettled.value.nextCursor ?? null) : prev,
        );
        recordWorkspaces(data);
      } else {
        if (filterChanged) {
          setArchivedThreads([]);
          setArchivedNextCursor(null);
        }
        errors.push(errorMessage(archivedSettled.reason));
      }

      if (errors.length > 0) {
        setLoadError(errors[0] ?? "Failed to load conversation history.");
      }
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setLoadError(errorMessage(err));
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [connected, workspaceFilter, recordWorkspaces]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  useEffect(() => {
    if (lastThreadsSignatureRef.current === null) {
      lastThreadsSignatureRef.current = threadsSignature;
      return;
    }
    if (lastThreadsSignatureRef.current === threadsSignature) return;
    lastThreadsSignatureRef.current = threadsSignature;
    if (!connected || loadMoreInFlightRef.current) return;
    const timer = window.setTimeout(() => {
      void loadHistory();
    }, SHELL_REFRESH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [threadsSignature, connected, loadHistory]);

  const loadMoreHistory = useCallback(async () => {
    if (!connected || loading || loadMoreInFlightRef.current) return;
    const prevActiveCursor = statusTab !== "archived" ? activeNextCursor : null;
    const prevArchivedCursor = statusTab !== "active" ? archivedNextCursor : null;
    if (!prevActiveCursor && !prevArchivedCursor) return;

    const seq = loadSeqRef.current;
    loadMoreInFlightRef.current = true;
    setLoadingMore(true);
    setLoadError("");
    const cwd = workspaceFilter || undefined;
    try {
      const tasks: Array<Promise<{ kind: "active" | "archived"; data: Thread[]; nextCursor: string | null }>> = [];
      if (prevActiveCursor) {
        tasks.push(
          listThreads({
            archived: false,
            limit: 100,
            cursor: prevActiveCursor,
            sortKey: "updated_at",
            modelProviders: [],
            sourceKinds: SOURCE_KINDS,
            cwd,
          }).then((res) => ({
            kind: "active" as const,
            data: res.data ?? [],
            nextCursor:
              res.nextCursor && res.nextCursor !== prevActiveCursor
                ? res.nextCursor
                : null,
          })),
        );
      }
      if (prevArchivedCursor) {
        tasks.push(
          listThreads({
            archived: true,
            limit: 100,
            cursor: prevArchivedCursor,
            sortKey: "updated_at",
            modelProviders: [],
            sourceKinds: SOURCE_KINDS,
            cwd,
          }).then((res) => ({
            kind: "archived" as const,
            data: res.data ?? [],
            nextCursor:
              res.nextCursor && res.nextCursor !== prevArchivedCursor
                ? res.nextCursor
                : null,
          })),
        );
      }

      const settled = await Promise.allSettled(tasks);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;

      const errors: string[] = [];
      for (const result of settled) {
        if (result.status === "fulfilled") {
          const { kind, data, nextCursor } = result.value;
          if (kind === "active") {
            setActiveThreads((prev) => appendUniqueThreads(prev, data));
            setActiveNextCursor(nextCursor);
          } else {
            setArchivedThreads((prev) => appendUniqueThreads(prev, data));
            setArchivedNextCursor(nextCursor);
          }
          recordWorkspaces(data);
        } else {
          errors.push(errorMessage(result.reason));
        }
      }
      if (errors.length > 0) {
        setLoadError(errors[0] ?? "Failed to load more conversation history.");
      }
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setLoadError(errorMessage(err));
    } finally {
      if (seq === loadSeqRef.current) {
        loadMoreInFlightRef.current = false;
        if (mountedRef.current) {
          setLoadingMore(false);
        }
      }
    }
  }, [
    connected,
    loading,
    statusTab,
    activeNextCursor,
    archivedNextCursor,
    workspaceFilter,
    recordWorkspaces,
  ]);

  const searchTerm = query.trim();

  useEffect(() => {
    searchLoadingMoreRef.current = false;
    setSearchLoadingMore(false);
    setSearchNextCursor(null);
    setSearchArchivedNextCursor(null);
    if (!searchTerm) {
      searchSeqRef.current += 1;
      setRawSearchResults(null);
      setSearchFallback(false);
      setSearchLoading(false);
      setSearchError("");
      return;
    }

    const seq = ++searchSeqRef.current;
    setSearchLoading(true);
    setSearchError("");

    const timer = window.setTimeout(() => {
      if (!connected) {
        if (!mountedRef.current || seq !== searchSeqRef.current) return;
        setRawSearchResults(null);
        setSearchFallback(true);
        setSearchLoading(false);
        return;
      }

      void (async () => {
        try {
          let results: SearchResultItem[];
          if (statusTab === "all") {
            const [activeRes, archivedRes] = await Promise.all([
              searchThreads({
                searchTerm,
                archived: false,
                sortKey: "updated_at",
                sourceKinds: SOURCE_KINDS,
              }),
              searchThreads({
                searchTerm,
                archived: true,
                sortKey: "updated_at",
                sourceKinds: SOURCE_KINDS,
              }),
            ]);
            if (!mountedRef.current || seq !== searchSeqRef.current) return;
            const combined = new Map<string, SearchResultItem>();
            for (const item of activeRes.data ?? []) {
              if (!combined.has(item.thread.id)) {
                combined.set(item.thread.id, { ...item, archivedHint: false });
              }
            }
            for (const item of archivedRes.data ?? []) {
              const existing = combined.get(item.thread.id);
              if (!existing) {
                combined.set(item.thread.id, { ...item, archivedHint: true });
              } else if (!existing.archivedHint) {
                combined.set(item.thread.id, { ...existing, archivedHint: true });
              }
            }
            results = [...combined.values()].sort(
              (a, b) => threadUpdatedMs(b.thread) - threadUpdatedMs(a.thread),
            );
            setSearchNextCursor(activeRes.nextCursor ?? null);
            setSearchArchivedNextCursor(archivedRes.nextCursor ?? null);
          } else {
            const isArchived = statusTab === "archived";
            const res = await searchThreads({
              searchTerm,
              archived: isArchived,
              sortKey: "updated_at",
              sourceKinds: SOURCE_KINDS,
            });
            if (!mountedRef.current || seq !== searchSeqRef.current) return;
            results = (res.data ?? []).map((item) => ({
              ...item,
              archivedHint: isArchived,
            }));
            setSearchNextCursor(res.nextCursor ?? null);
            setSearchArchivedNextCursor(null);
          }
          setRawSearchResults(results);
          setSearchFallback(false);
          setSearchError("");
        } catch (err) {
          if (!mountedRef.current || seq !== searchSeqRef.current) return;
          setSearchNextCursor(null);
          setSearchArchivedNextCursor(null);
          if (isUnsupportedSearchError(err)) {
            setRawSearchResults(null);
            setSearchFallback(true);
            setSearchError("");
          } else {
            setRawSearchResults([]);
            setSearchFallback(false);
            setSearchError(errorMessage(err));
          }
        } finally {
          if (mountedRef.current && seq === searchSeqRef.current) {
            setSearchLoading(false);
          }
        }
      })();
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
    };
  }, [searchTerm, statusTab, connected]);

  const loadMoreSearch = useCallback(async () => {
    if (
      !connected ||
      !searchTerm ||
      searchFallback ||
      searchLoading ||
      searchLoadingMoreRef.current
    ) {
      return;
    }
    const prevActiveCursor = searchNextCursor;
    const prevArchivedCursor = statusTab === "all" ? searchArchivedNextCursor : null;
    if (!prevActiveCursor && !prevArchivedCursor) return;

    const seq = searchSeqRef.current;
    searchLoadingMoreRef.current = true;
    setSearchLoadingMore(true);
    setSearchError("");
    try {
      const tasks: Array<
        Promise<{
          slot: "primary" | "archived";
          items: SearchResultItem[];
          nextCursor: string | null;
        }>
      > = [];
      if (statusTab === "all") {
        if (prevActiveCursor) {
          tasks.push(
            searchThreads({
              searchTerm,
              archived: false,
              cursor: prevActiveCursor,
              sortKey: "updated_at",
              sourceKinds: SOURCE_KINDS,
            }).then((res) => ({
              slot: "primary" as const,
              items: (res.data ?? []).map((item) => ({ ...item, archivedHint: false })),
              nextCursor:
                res.nextCursor && res.nextCursor !== prevActiveCursor
                  ? res.nextCursor
                  : null,
            })),
          );
        }
        if (prevArchivedCursor) {
          tasks.push(
            searchThreads({
              searchTerm,
              archived: true,
              cursor: prevArchivedCursor,
              sortKey: "updated_at",
              sourceKinds: SOURCE_KINDS,
            }).then((res) => ({
              slot: "archived" as const,
              items: (res.data ?? []).map((item) => ({ ...item, archivedHint: true })),
              nextCursor:
                res.nextCursor && res.nextCursor !== prevArchivedCursor
                  ? res.nextCursor
                  : null,
            })),
          );
        }
      } else if (prevActiveCursor) {
        const isArchived = statusTab === "archived";
        tasks.push(
          searchThreads({
            searchTerm,
            archived: isArchived,
            cursor: prevActiveCursor,
            sortKey: "updated_at",
            sourceKinds: SOURCE_KINDS,
          }).then((res) => ({
            slot: "primary" as const,
            items: (res.data ?? []).map((item) => ({
              ...item,
              archivedHint: isArchived,
            })),
            nextCursor:
              res.nextCursor && res.nextCursor !== prevActiveCursor
                ? res.nextCursor
                : null,
          })),
        );
      }

      const settled = await Promise.allSettled(tasks);
      if (!mountedRef.current || seq !== searchSeqRef.current) return;

      const incoming: SearchResultItem[] = [];
      const errors: string[] = [];
      for (const result of settled) {
        if (result.status === "fulfilled") {
          incoming.push(...result.value.items);
          if (result.value.slot === "primary") {
            setSearchNextCursor(result.value.nextCursor);
          } else {
            setSearchArchivedNextCursor(result.value.nextCursor);
          }
        } else {
          errors.push(errorMessage(result.reason));
        }
      }

      if (incoming.length > 0) {
        setRawSearchResults((prev) => {
          const combined = new Map<string, SearchResultItem>();
          for (const item of prev ?? []) {
            combined.set(item.thread.id, item);
          }
          for (const item of incoming) {
            const existing = combined.get(item.thread.id);
            if (!existing) {
              combined.set(item.thread.id, item);
            } else if (!existing.archivedHint && item.archivedHint) {
              combined.set(item.thread.id, { ...existing, archivedHint: true });
            }
          }
          return [...combined.values()].sort(
            (a, b) => threadUpdatedMs(b.thread) - threadUpdatedMs(a.thread),
          );
        });
      }
      if (errors.length > 0) {
        setSearchError(errors[0] ?? "Failed to load more search results.");
      }
    } catch (err) {
      if (!mountedRef.current || seq !== searchSeqRef.current) return;
      setSearchError(errorMessage(err));
    } finally {
      if (seq === searchSeqRef.current) {
        searchLoadingMoreRef.current = false;
        if (mountedRef.current) {
          setSearchLoadingMore(false);
        }
      }
    }
  }, [
    connected,
    searchTerm,
    searchFallback,
    searchLoading,
    statusTab,
    searchNextCursor,
    searchArchivedNextCursor,
  ]);

  const archivedIdSet = useMemo(() => {
    const ids = new Set<string>();
    for (const thread of archivedThreads) {
      ids.add(thread.id);
    }
    return ids;
  }, [archivedThreads]);

  const allEntries = useMemo<HistoryEntry[]>(() => {
    const entries: HistoryEntry[] = [];
    const seen = new Set<string>();

    for (const thread of activeThreads) {
      if (seen.has(thread.id)) continue;
      seen.add(thread.id);
      entries.push({ thread, archived: archivedIdSet.has(thread.id) });
    }
    for (const thread of archivedThreads) {
      if (seen.has(thread.id)) continue;
      seen.add(thread.id);
      entries.push({ thread, archived: true });
    }

    entries.sort(
      (a, b) => threadUpdatedMs(b.thread) - threadUpdatedMs(a.thread),
    );
    return entries;
  }, [activeThreads, archivedThreads, archivedIdSet]);

  const workspaceOptions = useMemo(() => {
    const merged = mergeWorkspaces([
      ...workspaces,
      ...knownWorkspaces,
      ...allEntries.map((entry) => entry.thread.cwd),
    ]);
    const nameCounts = new Map<string, number>();
    for (const path of merged) {
      const label = workspaceName(path) || path;
      nameCounts.set(label, (nameCounts.get(label) ?? 0) + 1);
    }
    return merged.map((path) => {
      const base = workspaceName(path) || path;
      const detail = workspaceDetail(path);
      const label =
        (nameCounts.get(base) ?? 0) > 1 && detail ? `${base} — ${detail}` : base;
      return { path, label };
    });
  }, [workspaces, knownWorkspaces, allEntries]);

  const workspaceFilteredEntries = useMemo(() => {
    if (!workspaceFilter) return allEntries;
    return allEntries.filter((entry) =>
      sameWorkspace(entry.thread.cwd, workspaceFilter),
    );
  }, [allEntries, workspaceFilter]);

  const counts = useMemo(() => {
    let active = 0;
    let archived = 0;
    for (const entry of workspaceFilteredEntries) {
      if (entry.archived) archived += 1;
      else active += 1;
    }
    return {
      all: workspaceFilteredEntries.length,
      active,
      archived,
    };
  }, [workspaceFilteredEntries]);

  const statusFilteredEntries = useMemo(() => {
    if (statusTab === "active") {
      return workspaceFilteredEntries.filter((entry) => !entry.archived);
    }
    if (statusTab === "archived") {
      return workspaceFilteredEntries.filter((entry) => entry.archived);
    }
    return workspaceFilteredEntries;
  }, [workspaceFilteredEntries, statusTab]);

  const groupedSections = useMemo(() => {
    const now = new Date();
    const groups = new Map<HistoryBucket, HistoryEntry[]>();
    for (const bucket of BUCKET_ORDER) {
      groups.set(bucket, []);
    }
    for (const entry of statusFilteredEntries) {
      const bucket = bucketForTimestamp(threadUpdatedMs(entry.thread), now);
      groups.get(bucket)?.push(entry);
    }
    return BUCKET_ORDER.map((bucket) => ({
      bucket,
      entries: groups.get(bucket) ?? [],
    })).filter((section) => section.entries.length > 0);
  }, [statusFilteredEntries]);

  const displayedSearchEntries = useMemo<HistoryEntry[]>(() => {
    if (!searchTerm) return [];
    const needle = searchTerm.toLowerCase();

    if (searchFallback) {
      return statusFilteredEntries.filter((entry) =>
        matchesSubstring(entry.thread, needle),
      );
    }

    if (!rawSearchResults) return [];

    const out: HistoryEntry[] = [];
    const seen = new Set<string>();
    for (const item of rawSearchResults) {
      if (seen.has(item.thread.id)) continue;
      if (workspaceFilter && !sameWorkspace(item.thread.cwd, workspaceFilter)) {
        continue;
      }
      seen.add(item.thread.id);
      const isArchived =
        statusTab === "archived" ||
        (statusTab !== "active" &&
          (Boolean(item.archivedHint) || archivedIdSet.has(item.thread.id)));
      if (statusTab === "active" && isArchived) continue;
      out.push({
        thread: item.thread,
        archived: isArchived,
        snippet: item.snippet,
      });
    }
    return out;
  }, [
    searchTerm,
    searchFallback,
    statusFilteredEntries,
    rawSearchResults,
    workspaceFilter,
    statusTab,
    archivedIdSet,
  ]);

  const setRowBusy = (threadId: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(threadId);
      else next.delete(threadId);
      return next;
    });
  };

  const handleOpen = async (entry: HistoryEntry) => {
    const id = entry.thread.id;
    if (busyIds.has(id)) return;
    setActionError("");
    setRowBusy(id, true);
    try {
      if (entry.archived) {
        await onUnarchiveThread(id);
        if (!mountedRef.current) return;
        setArchivedThreads((prev) => prev.filter((t) => t.id !== id));
        setActiveThreads((prev) =>
          prev.some((t) => t.id === id) ? prev : [entry.thread, ...prev],
        );
      }
      await onOpenThread(id);
    } catch (err) {
      if (mountedRef.current) setActionError(errorMessage(err));
    } finally {
      if (mountedRef.current) setRowBusy(id, false);
    }
  };

  const handleOpenInSideChat = async (entry: HistoryEntry) => {
    if (!onOpenInSideChat) return;
    const id = entry.thread.id;
    if (busyIds.has(id)) return;
    setActionError("");
    setRowBusy(id, true);
    try {
      if (entry.archived) {
        await onUnarchiveThread(id);
        if (!mountedRef.current) return;
        setArchivedThreads((prev) => prev.filter((t) => t.id !== id));
        setActiveThreads((prev) =>
          prev.some((t) => t.id === id) ? prev : [entry.thread, ...prev],
        );
      }
      await onOpenInSideChat(id);
    } catch (err) {
      if (mountedRef.current) setActionError(errorMessage(err));
    } finally {
      if (mountedRef.current) setRowBusy(id, false);
    }
  };

  const handleFork = async (entry: HistoryEntry) => {
    const id = entry.thread.id;
    if (busyIds.has(id)) return;
    setActionError("");
    setRowBusy(id, true);
    try {
      await onForkThread(id);
      if (!mountedRef.current) return;
      await loadHistory();
    } catch (err) {
      if (mountedRef.current) setActionError(errorMessage(err));
    } finally {
      if (mountedRef.current) setRowBusy(id, false);
    }
  };

  const handleArchive = async (entry: HistoryEntry) => {
    const id = entry.thread.id;
    if (busyIds.has(id)) return;
    setActionError("");
    setRowBusy(id, true);
    try {
      await onArchiveThread(id);
      if (!mountedRef.current) return;
      setActiveThreads((prev) => prev.filter((t) => t.id !== id));
      setArchivedThreads((prev) =>
        prev.some((t) => t.id === id) ? prev : [entry.thread, ...prev],
      );
      if (statusTab === "active") {
        setRawSearchResults((prev) =>
          prev ? prev.filter((item) => item.thread.id !== id) : prev,
        );
      } else {
        setRawSearchResults((prev) =>
          prev
            ? prev.map((item) =>
                item.thread.id === id ? { ...item, archivedHint: true } : item,
              )
            : prev,
        );
      }
    } catch (err) {
      if (mountedRef.current) setActionError(errorMessage(err));
    } finally {
      if (mountedRef.current) setRowBusy(id, false);
    }
  };

  const handleUnarchive = async (entry: HistoryEntry) => {
    const id = entry.thread.id;
    if (busyIds.has(id)) return;
    setActionError("");
    setRowBusy(id, true);
    try {
      await onUnarchiveThread(id);
      if (!mountedRef.current) return;
      setArchivedThreads((prev) => prev.filter((t) => t.id !== id));
      setActiveThreads((prev) =>
        prev.some((t) => t.id === id) ? prev : [entry.thread, ...prev],
      );
      if (statusTab === "archived") {
        setRawSearchResults((prev) =>
          prev ? prev.filter((item) => item.thread.id !== id) : prev,
        );
      } else {
        setRawSearchResults((prev) =>
          prev
            ? prev.map((item) =>
                item.thread.id === id ? { ...item, archivedHint: false } : item,
              )
            : prev,
        );
      }
    } catch (err) {
      if (mountedRef.current) setActionError(errorMessage(err));
    } finally {
      if (mountedRef.current) setRowBusy(id, false);
    }
  };

  const handleDelete = async (entry: HistoryEntry) => {
    const id = entry.thread.id;
    if (busyIds.has(id)) return;
    setActionError("");
    setRowBusy(id, true);
    try {
      await onDeleteThread(id);
      if (!mountedRef.current) return;
      setActiveThreads((prev) => prev.filter((t) => t.id !== id));
      setArchivedThreads((prev) => prev.filter((t) => t.id !== id));
      setRawSearchResults((prev) =>
        prev ? prev.filter((item) => item.thread.id !== id) : prev,
      );
    } catch (err) {
      if (mountedRef.current) setActionError(errorMessage(err));
    } finally {
      if (mountedRef.current) setRowBusy(id, false);
    }
  };

  const onTabKeyDown = (index: number, event: ReactKeyboardEvent<HTMLButtonElement>) => {
    let next: number;
    switch (event.key) {
      case "ArrowRight":
        next = (index + 1) % STATUS_TABS.length;
        break;
      case "ArrowLeft":
        next = (index - 1 + STATUS_TABS.length) % STATUS_TABS.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = STATUS_TABS.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const target = STATUS_TABS[next];
    if (!target) return;
    setStatusTab(target.id);
    tabRefs.current[next]?.focus();
  };

  const renderRow = (entry: HistoryEntry): ReactElement => {
    const { thread, archived, snippet } = entry;
    const title = threadTitle(thread);
    const isCurrent = thread.id === activeThreadId;
    const busy = busyIds.has(thread.id);
    const updatedMs = threadUpdatedMs(thread);
    const ageLabel = relativeTime(updatedMs);
    const fullTime = updatedMs > 0 ? absoluteTime(updatedMs) : "";
    const cleanCwd = stripControlChars(thread.cwd ?? "");
    const folderLabel = cleanCwd ? workspaceName(cleanCwd) || cleanCwd : "";
    const branchLabel = stripControlChars(thread.gitInfo?.branch ?? "").trim();
    const previewLine = firstLine(thread.preview);
    const showPreview =
      Boolean(thread.name?.trim()) &&
      Boolean(previewLine) &&
      previewLine !== title;
    const cleanSnippet = snippet ? stripControlChars(snippet).trim() : "";

    return (
      <li
        key={thread.id}
        className={`rail-card${isCurrent ? " rail-card--active" : ""}`}
      >
        <div className="rail-card__head">
          <div className="rail-card__main">
            <div className="rail-card__title-row">
              <h3 className="rail-card__title">{title}</h3>
              {isCurrent && (
                <span className="rail-badge rail-badge--accent">Current</span>
              )}
              {archived && (
                <span className="rail-badge rail-badge--warning">Archived</span>
              )}
            </div>

            {showPreview && <p className="rail-card__desc">{previewLine}</p>}

            <div className="rail-card__meta">
              {folderLabel && (
                <span className="rail-chip" title={cleanCwd}>
                  <Icon name="folder" size={12} />
                  <span>{folderLabel}</span>
                </span>
              )}
              {!isWorkMode && branchLabel && (
                <span className="rail-badge rail-badge--neutral">
                  <Icon name="git-branch" size={11} />
                  <span>{branchLabel}</span>
                </span>
              )}
              {ageLabel && <span title={fullTime || undefined}>{ageLabel}</span>}
            </div>
          </div>

          <div className="rail-card__actions">
            <button
              type="button"
              className="rail-button rail-button--sm rail-button--primary"
              aria-label={`Open ${title}`}
              disabled={!connected || busy}
              onClick={() => void handleOpen(entry)}
            >
              <span>Open</span>
            </button>
            {onOpenInSideChat && entry.thread.id !== activeThreadId && (
              <button
                type="button"
                className="rail-button rail-button--sm"
                aria-label={`Open ${title} in side chat`}
                disabled={!connected || busy}
                onClick={() => void handleOpenInSideChat(entry)}
              >
                <Icon name="chat" size={13} />
                <span>Side chat</span>
              </button>
            )}
            {!isWorkMode && (
              <button
                type="button"
                className="rail-button rail-button--sm"
                aria-label={`Fork ${title}`}
                disabled={!connected || busy}
                onClick={() => void handleFork(entry)}
              >
                <Icon name="git-branch" size={13} />
                <span>Fork</span>
              </button>
            )}
            {archived ? (
              <button
                type="button"
                className="rail-button rail-button--sm"
                aria-label={`Restore ${title}`}
                disabled={!connected || busy}
                onClick={() => void handleUnarchive(entry)}
              >
                <Icon name="archive" size={13} />
                <span>Restore</span>
              </button>
            ) : (
              <button
                type="button"
                className="rail-button rail-button--sm"
                aria-label={`Archive ${title}`}
                disabled={!connected || busy}
                onClick={() => void handleArchive(entry)}
              >
                <Icon name="archive" size={13} />
                <span>Archive</span>
              </button>
            )}
            <button
              type="button"
              className="rail-button rail-button--sm rail-button--danger"
              aria-label={`Delete ${title}`}
              disabled={!connected || busy}
              onClick={() => void handleDelete(entry)}
            >
              <Icon name="trash" size={13} />
              <span>Delete</span>
            </button>
          </div>
        </div>

        {cleanSnippet && <p className="rail-snippet">{cleanSnippet}</p>}
      </li>
    );
  };

  const isSearchMode = searchTerm.length > 0;
  const hasMoreHistory =
    (statusTab !== "archived" && Boolean(activeNextCursor)) ||
    (statusTab !== "active" && Boolean(archivedNextCursor));
  const hasMoreSearch =
    Boolean(searchNextCursor) ||
    (statusTab === "all" && Boolean(searchArchivedNextCursor));

  return (
    <div className="rail-page">
      <div className="rail-scroll">
        <header className="rail-header">
          <div className="rail-header__heading">
            <h1 className="rail-title">History</h1>
            <p className="rail-subtitle">
              {isWorkMode
                ? "Browse, search, restore, or archive conversations across workspaces."
                : "Browse, search, restore, fork, or archive conversations across workspaces."}
            </p>
          </div>
          <div className="rail-header__controls">
            <label className="rail-search">
              <Icon name="search" size={15} />
              <input
                type="search"
                aria-label="Search conversation history"
                placeholder="Search titles, messages, or folders…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <select
              className="rail-select rail-select--compact"
              aria-label="Filter by workspace"
              value={workspaceFilter}
              onChange={(event) => setWorkspaceFilter(event.target.value)}
            >
              <option value="">All workspaces</option>
              {workspaceOptions.map((option) => (
                <option key={option.path} value={option.path}>
                  {option.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="rail-button"
              disabled={!connected || loading}
              onClick={() => void loadHistory()}
            >
              <Icon name="refresh" size={14} />
              <span>Refresh history</span>
            </button>
          </div>
        </header>

        <div className="rail-toolbar">
          <div className="rail-tabs" role="tablist" aria-label="History status">
            {STATUS_TABS.map((tabItem, index) => {
              const selected = statusTab === tabItem.id;
              return (
                <button
                  key={tabItem.id}
                  ref={(node) => {
                    tabRefs.current[index] = node;
                  }}
                  type="button"
                  role="tab"
                  id={`history-tab-${tabItem.id}`}
                  aria-selected={selected}
                  aria-controls="history-tabpanel"
                  tabIndex={selected ? 0 : -1}
                  className="rail-tab"
                  onClick={() => setStatusTab(tabItem.id)}
                  onKeyDown={(event) => onTabKeyDown(index, event)}
                >
                  <span>{tabItem.label}</span>
                  <span className="rail-tab__count">{counts[tabItem.id]}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div
          id="history-tabpanel"
          role="tabpanel"
          aria-labelledby={`history-tab-${statusTab}`}
          className="rail-panel"
        >
          {!connected && (
            <p className="rail-notice" role="status">
              Connect to the engine to load and manage conversation history.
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
          {searchError && (
            <p className="rail-error" role="alert">
              {searchError}
            </p>
          )}

          {isSearchMode ? (
            searchLoading ? (
              <p className="rail-muted">Searching conversation history…</p>
            ) : (
              <>
                {displayedSearchEntries.length === 0 ? (
                  <div className="rail-empty">
                    <Icon name="search" size={22} />
                    <p className="rail-empty__title">No matching conversations</p>
                    <p className="rail-empty__helper">
                      Try a different search query, status filter, or workspace.
                    </p>
                  </div>
                ) : (
                  <section className="rail-section" aria-label="Search results">
                    <div className="rail-section__header">
                      <h2 className="rail-section__title">Search results</h2>
                      <span className="rail-section__meta">
                        {displayedSearchEntries.length}{" "}
                        {displayedSearchEntries.length === 1 ? "match" : "matches"}
                      </span>
                    </div>
                    <ul className="rail-stack" aria-label="Search results list">
                      {displayedSearchEntries.map(renderRow)}
                    </ul>
                  </section>
                )}
                {!searchFallback && hasMoreSearch && (
                  <div style={{ display: "flex", justifyContent: "center", padding: "12px 0 4px" }}>
                    <button
                      type="button"
                      className="rail-button"
                      disabled={!connected || searchLoadingMore}
                      onClick={() => void loadMoreSearch()}
                    >
                      {searchLoadingMore ? "Loading more…" : "Load more"}
                    </button>
                  </div>
                )}
                {searchFallback && hasMoreHistory && (
                  <div style={{ display: "flex", justifyContent: "center", padding: "12px 0 4px" }}>
                    <button
                      type="button"
                      className="rail-button"
                      disabled={!connected || loading || loadingMore}
                      onClick={() => void loadMoreHistory()}
                    >
                      {loadingMore ? "Loading more…" : "Load more"}
                    </button>
                  </div>
                )}
              </>
            )
          ) : loading && allEntries.length === 0 ? (
            <p className="rail-muted">Loading conversation history…</p>
          ) : groupedSections.length === 0 ? (
            <div className="rail-empty">
              <Icon name="history-cycle" size={22} />
              <p className="rail-empty__title">
                {statusTab === "archived"
                  ? "No archived conversations"
                  : workspaceFilter
                    ? "No conversations in this workspace"
                    : "No conversations yet"}
              </p>
              <p className="rail-empty__helper">
                {statusTab === "archived"
                  ? "Archived threads can be restored from here at any time."
                  : "Start a chat to build your conversation history."}
              </p>
            </div>
          ) : (
            <>
              {groupedSections.map((section) => (
                <section
                  key={section.bucket}
                  className="rail-section"
                  aria-labelledby={`history-group-${section.bucket.replace(/\s+/g, "-").toLowerCase()}`}
                >
                  <div className="rail-section__header">
                    <h2
                      id={`history-group-${section.bucket.replace(/\s+/g, "-").toLowerCase()}`}
                      className="rail-section__title"
                    >
                      {section.bucket}
                    </h2>
                    <span className="rail-section__meta">
                      {section.entries.length}
                    </span>
                  </div>
                  <ul className="rail-stack" aria-label={section.bucket}>
                    {section.entries.map(renderRow)}
                  </ul>
                </section>
              ))}
              {hasMoreHistory && (
                <div style={{ display: "flex", justifyContent: "center", padding: "12px 0 4px" }}>
                  <button
                    type="button"
                    className="rail-button"
                    disabled={!connected || loading || loadingMore}
                    onClick={() => void loadMoreHistory()}
                  >
                    {loadingMore ? "Loading more…" : "Load more"}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
