import type { EngineProvider, JsonRpcMessage } from "../lib/rpc";
import type { Model } from "../lib/protocol/v2/Model";
import type { PermissionProfileSummary } from "../lib/protocol/v2/PermissionProfileSummary";
import type { Thread } from "../lib/protocol/v2/Thread";
import type { ThreadTokenUsage } from "../lib/protocol/v2/ThreadTokenUsage";

export type ConnStatus = "starting" | "ready" | "degraded" | "dead";

/** Engine identity returned by the `initialize` handshake. */
export type EngineInfo = {
  userAgent: string;
  codexHome: string;
  platformOs: string;
  platformFamily: string;
};

/** Thread meta the engine reports on start/resume and settings updates. */
export type ThreadMeta = {
  model?: unknown;
  effort?: unknown;
  permissionProfile?: unknown;
};

export type UiItem = {
  id: string;
  type: string;
  /** Never undefined: delta-created items get a synthetic, structurally valid payload. */
  raw: any;
  agentText: string;
  reasoningText: string;
  outputText: string;
  planText: string;
  completed: boolean;
  /**
   * Turn this item belongs to, used to group the tool/reasoning work that
   * precedes an answer under one "Worked for …" summary. Null only for items
   * that arrived before the engine announced a turn.
   */
  turnId: string | null;
};

export type PendingServerRequest = {
  id: number | string;
  method: string;
  params: any;
};

type Listener = () => void;

/** Message shapes the engine uses when an account runs out of allowance. */
const QUOTA_RE = /usage limit|out of .*usage|insufficient_quota|quota exceeded/i;

const reasoningTextOf = (raw: any): string => {
  const parts: string[] = [];
  for (const list of [raw?.summary, raw?.content]) {
    if (!Array.isArray(list)) continue;
    for (const part of list) {
      if (typeof part === "string" && part.length > 0) parts.push(part);
    }
  }
  return parts.join("\n");
};

/**
 * A minimal payload for an item first seen through a delta notification.
 * Rendering must never receive `undefined` here, and the shape has to satisfy
 * the presentational component's field access.
 */
function syntheticItem(id: string, type: string): any {
  switch (type) {
    case "agentMessage":
      return { id, type, text: "", phase: null, memoryCitation: null };
    case "plan":
      return { id, type, text: "" };
    case "reasoning":
      return { id, type, summary: [], content: [] };
    case "commandExecution":
      return {
        id,
        type,
        command: "",
        cwd: "",
        status: "inProgress",
        aggregatedOutput: null,
        exitCode: null,
        durationMs: null,
        commandActions: [],
        processId: null,
      };
    case "fileChange":
      return { id, type, changes: [], status: "inProgress" };
    case "mcpToolCall":
      return { id, type, server: "", tool: "", status: "inProgress", arguments: null, result: null, error: null };
    default:
      return { id, type };
  }
}

function makeItem(id: string, type: string, raw: any): UiItem {
  const item: UiItem = {
    id,
    type,
    raw,
    agentText: "",
    reasoningText: "",
    outputText: "",
    planText: "",
    completed: false,
    turnId: null,
  };
  seedAccumulators(item, raw);
  return item;
}

/**
 * Reconciles the authoritative payload with text accumulated from deltas.
 *
 * Deltas can arrive before `item/started`, so a later snapshot may be *older*
 * or emptier than what the stream already produced. The longer value wins and
 * is written back into `raw`, which is what the transcript renders.
 */
function seedAccumulators(item: UiItem, raw: any): void {
  if (!raw || typeof raw !== "object") return;
  const type = typeof raw.type === "string" ? raw.type : item.type;
  switch (type) {
    case "agentMessage": {
      const incoming = typeof raw.text === "string" ? raw.text : "";
      if (incoming.length >= item.agentText.length) item.agentText = incoming;
      else raw.text = item.agentText;
      break;
    }
    case "plan": {
      const incoming = typeof raw.text === "string" ? raw.text : "";
      if (incoming.length >= item.planText.length) item.planText = incoming;
      else raw.text = item.planText;
      break;
    }
    case "commandExecution": {
      const incoming = typeof raw.aggregatedOutput === "string" ? raw.aggregatedOutput : "";
      if (incoming.length >= item.outputText.length) item.outputText = incoming;
      else raw.aggregatedOutput = item.outputText;
      break;
    }
    case "reasoning": {
      const incoming = reasoningTextOf(raw);
      if (incoming.length >= item.reasoningText.length) {
        item.reasoningText = incoming;
      } else {
        raw.summary = [item.reasoningText];
        raw.content = [];
      }
      break;
    }
    default:
      break;
  }
}

/**
 * Plain external store. React reads it through useSyncExternalStore keyed on
 * `revision`; delta streams mutate items in place and bump the revision once
 * per animation frame instead of re-rendering per token.
 */
class AppStore {
  connection: ConnStatus = "starting";
  errorText = "";
  cwd = "";
  threadId: string | null = null;
  items: UiItem[] = [];
  serverRequests: PendingServerRequest[] = [];
  turnStatus: "idle" | "inProgress" = "idle";
  /** Turn id of the in-flight turn, needed to interrupt it. */
  activeTurnId: string | null = null;
  /** Wall clock at `turn/started`, for the live "Worked for …" timer. */
  turnStartedAt: number | null = null;
  /** Completed turn durations (ms), keyed by turn id. */
  turnDurations: Record<string, number> = {};
  /**
   * Set when the engine reports a quota/usage exhaustion. There is no billing
   * API in this client, so the card is shown on evidence, not on every launch.
   */
  quotaExhausted = false;
  usageText = "";
  usage: ThreadTokenUsage | null = null;
  model: string | null = null;
  effort: string | null = null;
  permissionProfile: string | null = null;
  /** Sidebar catalogue. */
  threads: Thread[] = [];
  threadsLoading = true;
  /** A notification invalidated the list; App refetches while this is set. */
  threadsStale = false;
  models: Model[] = [];
  permissionProfiles: PermissionProfileSummary[] = [];
  engine: EngineInfo | null = null;
  /**
   * Non-null when the shell pinned a third-party provider. The engine still
   * reports the OpenAI model catalogue, so the UI must not offer it.
   */
  provider: EngineProvider | null = null;

  private byId = new Map<string, UiItem>();
  private listeners = new Set<Listener>();
  private revision = 0;
  private notifiedRevision = -1;
  private notifyScheduled = false;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): number => this.revision;

  private bump(): void {
    this.revision += 1;
    if (this.notifyScheduled) return;
    this.notifyScheduled = true;
    requestAnimationFrame(() => {
      this.notifyScheduled = false;
      if (this.notifiedRevision === this.revision) return;
      this.notifiedRevision = this.revision;
      for (const listener of this.listeners) listener();
    });
  }

  private resetTranscript(): void {
    this.items = [];
    this.byId.clear();
    this.serverRequests = [];
  }

  private upsert(
    id: string | undefined,
    type?: string,
    raw?: any,
    completed?: boolean,
    turnId?: string | null,
  ): UiItem | null {
    if (!id) return null;

    let item = this.byId.get(id);
    if (!item) {
      const resolved = type ?? "unknown";
      item = makeItem(id, resolved, raw ?? syntheticItem(id, resolved));
      // The notification's own turn id wins: an item can arrive before
      // `turn/started`, or after `turn/completed` cleared the active turn.
      item.turnId = turnId ?? this.activeTurnId;
      this.byId.set(id, item);
      this.items = [...this.items, item];
    } else {
      if (turnId && item.turnId !== turnId) item.turnId = turnId;
      // A late `item/started` snapshot must never reopen a finished item.
      if (completed === false && item.completed) return item;

      if (type && item.type === "unknown") item.type = type;
      if (raw !== undefined) {
        item.raw = raw;
        seedAccumulators(item, raw);
      }
    }

    if (completed !== undefined) item.completed = completed;
    return item;
  }

  attachThread(thread: any, cwd: string, meta?: ThreadMeta): void {
    if (typeof thread?.id === "string") {
      if (this.threadId !== thread.id) {
        this.resetTranscript();
        this.setUsageInternal(null);
        // Switching threads abandons the old turn: its completion event is
        // discarded by the transcript-scoped guard below, so the running state
        // must be cleared here or the composer stays locked forever.
        this.turnStatus = "idle";
        this.activeTurnId = null;
        this.turnStartedAt = null;
        this.quotaExhausted = false;
      }
      this.threadId = thread.id;
      this.upsertThread(thread);
    }
    if (cwd) this.cwd = cwd;
    this.applyMeta(meta);
    this.connection = "ready";
    this.errorText = "";
    this.bump();
  }

  private applyMeta(meta?: ThreadMeta): void {
    if (!meta) return;
    if (typeof meta.model === "string") this.model = meta.model;
    // An explicit `null` clears the override ("Default" effort, implicit
    // profile); only an absent key leaves the current value alone.
    if (meta.effort !== undefined) {
      this.effort = typeof meta.effort === "string" ? meta.effort : null;
    }
    if (meta.permissionProfile !== undefined) {
      this.permissionProfile =
        typeof meta.permissionProfile === "string" ? meta.permissionProfile : null;
    }
  }

  setThreadMeta(meta: ThreadMeta): void {
    this.applyMeta(meta);
    this.bump();
  }

  setThreads(threads: Thread[]): void {
    this.threads = Array.isArray(threads) ? threads : [];
    this.threadsLoading = false;
    this.threadsStale = false;
    this.bump();
  }

  setThreadsLoading(loading: boolean): void {
    if (this.threadsLoading === loading) return;
    this.threadsLoading = loading;
    this.bump();
  }

  markThreadsStale(): void {
    this.threadsStale = true;
    this.bump();
  }

  clearThreadsStale(): void {
    if (!this.threadsStale) return;
    this.threadsStale = false;
    this.bump();
  }

  upsertThread(thread: Thread): void {
    if (!thread || typeof thread.id !== "string") return;
    const index = this.threads.findIndex((entry) => entry.id === thread.id);
    if (index === -1) {
      this.threads = [thread, ...this.threads];
    } else {
      const next = [...this.threads];
      next[index] = { ...next[index], ...thread };
      this.threads = next;
    }
    this.threadsLoading = false;
  }

  setThreadName(id: string, name: string | null): void {
    this.threads = this.threads.map((thread) =>
      thread.id === id ? { ...thread, name } : thread,
    );
    this.bump();
  }

  removeThread(id: string): void {
    this.threads = this.threads.filter((thread) => thread.id !== id);
    this.bump();
  }

  setModels(models: Model[]): void {
    this.models = Array.isArray(models) ? models : [];
    this.bump();
  }

  setPermissionProfiles(profiles: PermissionProfileSummary[]): void {
    this.permissionProfiles = Array.isArray(profiles) ? profiles : [];
    this.bump();
  }

  setEngine(engine: EngineInfo | null): void {
    this.engine = engine;
    this.bump();
  }

  setProvider(provider: EngineProvider | null): void {
    const next = provider && typeof provider.id === "string" ? provider : null;
    if (this.provider?.id === next?.id) return;
    this.provider = next;
    this.bump();
  }

  /**
   * Replaces the transcript with the authoritative items of a resumed thread.
   *
   * `turns` arrives either as a newest-first page from `thread/resume` or as
   * the ascending history from `thread/read`. Ordering is derived from
   * `startedAt` when every turn has one, and falls back to reversing the list
   * (the resume page's order) otherwise. Items are inserted as completed: they
   * come from disk, not from a live stream, and must not be reopened by a late
   * `item/started` notification.
   */
  hydrateItems(turns: unknown[]): void {
    this.resetTranscript();
    this.setUsageInternal(null);
    this.turnStatus = "idle";
    this.activeTurnId = null;
    this.turnStartedAt = null;

    const list = Array.isArray(turns) ? turns : [];
    const startedAt = (turn: unknown): number => {
      const value = (turn as { startedAt?: unknown } | null)?.startedAt;
      return typeof value === "number" ? value : Number.NaN;
    };
    // `thread/read` replays turns oldest-first; `initialTurnsPage` is
    // newest-first. Sort by timestamp when every turn has one, otherwise keep
    // the caller's order rather than blindly reversing it.
    const ordered = list.every((turn) => !Number.isNaN(startedAt(turn)))
      ? [...list].sort((a, b) => startedAt(a) - startedAt(b))
      : list;
    for (const turn of ordered) {
      const turnId = (turn as { id?: unknown } | null)?.id;
      const duration = (turn as { durationMs?: unknown } | null)?.durationMs;
      if (typeof turnId === "string" && typeof duration === "number" && duration >= 0) {
        this.turnDurations = { ...this.turnDurations, [turnId]: duration };
      }
      const items = (turn as { items?: unknown } | null)?.items;
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        const typed = item as { id?: unknown; type?: unknown } | null;
        if (!typed || typeof typed.id !== "string") continue;
        const stored = this.upsert(
          typed.id,
          typeof typed.type === "string" ? typed.type : "unknown",
          item,
          true,
        );
        if (stored && typeof turnId === "string") stored.turnId = turnId;
      }
    }

    // A turn that was still running when the previous client went away stays
    // in progress: keep Stop working and the composer locked until it ends.
    const last = ordered[ordered.length - 1] as
      | { id?: unknown; status?: unknown; startedAt?: unknown }
      | undefined;
    if (last?.status === "inProgress") {
      this.turnStatus = "inProgress";
      this.activeTurnId = typeof last.id === "string" ? last.id : null;
      // Turn timestamps are in seconds; fall back to "now" so the live timer
      // never starts from an unrelated epoch.
      const started = typeof last.startedAt === "number" ? last.startedAt * 1000 : Date.now();
      this.turnStartedAt = started > 0 ? started : Date.now();
    }
    this.bump();
  }

  private setUsageInternal(usage: ThreadTokenUsage | null): void {
    this.usage = usage;
    const total = usage?.total?.totalTokens;
    this.usageText = typeof total === "number" ? `${total.toLocaleString()} tokens` : "";
  }

  setUsage(usage: ThreadTokenUsage | null): void {
    this.setUsageInternal(usage);
    this.bump();
  }

  markDead(message: string): void {
    this.connection = "dead";
    this.errorText = message;
    this.turnStatus = "idle";
    this.activeTurnId = null;
    this.threadsLoading = false;
    // A dead engine can never receive an answer; never leave a modal that
    // looks actionable.
    this.serverRequests = [];
    this.bump();
  }

  markStarting(): void {
    this.connection = "starting";
    this.errorText = "";
    this.turnStatus = "idle";
    this.activeTurnId = null;
    this.serverRequests = [];
    this.bump();
  }

  pushError(message: string): void {
    this.errorText = message;
    this.bump();
  }

  clearError(): void {
    this.errorText = "";
    this.bump();
  }

  resolveServerRequest(id: number | string): void {
    this.serverRequests = this.serverRequests.filter((req) => req.id !== id);
    this.bump();
  }

  handleMessage = (msg: JsonRpcMessage): void => {
    if (msg.method === "__engine/exited") {
      this.connection = "dead";
      this.errorText = "Engine process exited.";
      this.turnStatus = "idle";
      this.activeTurnId = null;
      this.serverRequests = [];
      this.bump();
      return;
    }

    // Server-initiated request: must be answered by a person.
    if (msg.method && msg.id !== undefined) {
      if (!this.serverRequests.some((req) => req.id === msg.id)) {
        this.serverRequests = [
          ...this.serverRequests,
          { id: msg.id, method: msg.method, params: msg.params ?? {} },
        ];
        this.bump();
      }
      return;
    }

    if (!msg.method) return; // response envelopes are resolved by invoke()

    const params: any = msg.params ?? {};
    const method = msg.method;
    // Item, turn, usage and settings events belong to exactly one thread. A
    // turn still running in another thread must never append to the open
    // transcript (the authoritative copy is refetched on resume).
    const eventThreadId = typeof params.threadId === "string" ? params.threadId : null;
    const foreignThread =
      eventThreadId !== null && this.threadId !== null && eventThreadId !== this.threadId;
    const transcriptScoped =
      method.startsWith("item/") ||
      method.startsWith("turn/") ||
      method === "error" ||
      method === "thread/tokenUsage/updated" ||
      method === "thread/settings/updated";
    if (foreignThread && transcriptScoped) return;

    switch (method) {
      case "thread/started": {
        const thread = params.thread;
        const threadId = thread?.id;
        if (typeof threadId === "string") {
          // Sub-agent threads are not sidebar entries.
          if (thread?.parentThreadId === null || thread?.parentThreadId === undefined) {
            this.upsertThread(thread);
          }
          // Only the open thread (or the very first one) may claim the view.
          if (this.threadId === null || this.threadId === threadId) {
            if (this.threadId !== threadId) this.resetTranscript();
            this.threadId = threadId;
          }
        }
        break;
      }
      case "turn/started": {
        this.turnStatus = "inProgress";
        this.errorText = "";
        // A turn that the engine accepted proves the quota block is gone.
        this.quotaExhausted = false;
        const turnId = params.turn?.id;
        if (typeof turnId === "string") this.activeTurnId = turnId;
        this.turnStartedAt = Date.now();
        break;
      }
      case "turn/completed": {
        this.turnStatus = "idle";
        // Freeze the duration before clearing the timer: the grouped
        // "Worked for …" header reads it after the turn is over.
        const completedTurn = params.turn;
        const completedId =
          completedTurn && typeof completedTurn.id === "string" ? completedTurn.id : this.activeTurnId;
        const reported = completedTurn?.durationMs;
        const duration =
          typeof reported === "number" && Number.isFinite(reported) && reported >= 0
            ? reported
            : this.turnStartedAt !== null
              ? Date.now() - this.turnStartedAt
              : null;
        if (completedId && duration !== null) {
          this.turnDurations = { ...this.turnDurations, [completedId]: duration };
        }
        this.activeTurnId = null;
        this.turnStartedAt = null;
        // The engine can no longer accept an answer to a request from this turn.
        this.serverRequests = [];
        // A failed turn carries its reason on the turn payload; surface it or
        // the transcript silently stops with no explanation.
        const turn = params.turn;
        if (turn?.status === "failed") {
          const message = typeof turn?.error?.message === "string" && turn.error.message
            ? turn.error.message
            : "Turn failed.";
          const details =
            typeof turn?.error?.additionalDetails === "string" && turn.error.additionalDetails
              ? ` ${turn.error.additionalDetails}`
              : "";
          this.errorText = `${message}${details}`;
          if (QUOTA_RE.test(this.errorText)) this.quotaExhausted = true;
        }
        // The completed turn carries the authoritative item snapshots. Merging
        // them fills fields that only ever arrived as deltas, while the store
        // keeps the longer streamed text when the snapshot is a summary.
        const turnItems = Array.isArray(turn?.items) ? turn.items : [];
        for (const item of turnItems) {
          if (item && typeof item.id === "string") {
            const merged = this.upsert(item.id, item.type, item, true);
            if (merged && completedId) merged.turnId = completedId;
          }
        }
        // A finished turn is what materialises a thread on disk (preview,
        // recency, title), so the sidebar is stale even if nothing else fires.
        this.threadsStale = true;
        break;
      }
      case "error": {
        // Retryable errors are transient; the terminal reason arrives with
        // `turn/completed`. Only a non-retryable error replaces the banner.
        if (params.willRetry === false) {
          const message = typeof params.error?.message === "string" ? params.error.message : "";
          if (message) {
            this.errorText = message;
            if (QUOTA_RE.test(message)) this.quotaExhausted = true;
          }
        }
        break;
      }
      case "item/started":
        this.upsert(params.item?.id, params.item?.type, params.item, false, params.turnId);
        break;
      case "item/completed":
        this.upsert(params.item?.id, params.item?.type, params.item, true, params.turnId);
        break;
      case "item/agentMessage/delta": {
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!delta) break;
        const item = this.upsert(params.itemId, "agentMessage", undefined, undefined, params.turnId);
        if (item && !item.completed) {
          item.agentText += delta;
          // Replace, never mutate: memoised item components compare `raw` by
          // reference to tell whether anything changed.
          if (item.raw) item.raw = { ...item.raw, text: item.agentText };
        }
        break;
      }
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!delta) break;
        const item = this.upsert(params.itemId, "reasoning", undefined, undefined, params.turnId);
        if (item && !item.completed) {
          item.reasoningText += delta;
          if (item.raw) {
            item.raw = { ...item.raw, summary: [item.reasoningText], content: [] };
          }
        }
        break;
      }
      case "item/plan/delta": {
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!delta) break;
        const item = this.upsert(params.itemId, "plan", undefined, undefined, params.turnId);
        if (item && !item.completed) {
          item.planText += delta;
          if (item.raw) item.raw = { ...item.raw, text: item.planText };
        }
        break;
      }
      case "item/commandExecution/outputDelta": {
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!delta) break;
        const item = this.upsert(params.itemId, "commandExecution", undefined, undefined, params.turnId);
        if (item && !item.completed) {
          item.outputText += delta;
          if (item.raw) item.raw = { ...item.raw, aggregatedOutput: item.outputText };
        }
        break;
      }
      case "item/fileChange/outputDelta": {
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!delta) break;
        const item = this.upsert(params.itemId, "fileChange", undefined, undefined, params.turnId);
        if (item && !item.completed) item.outputText += delta;
        break;
      }
      case "thread/name/updated": {
        const threadId = params.threadId;
        if (typeof threadId === "string") {
          const name = typeof params.threadName === "string" ? params.threadName : null;
          this.setThreadName(threadId, name);
        }
        break;
      }
      case "thread/archived":
      case "thread/deleted": {
        const threadId = params.threadId;
        if (typeof threadId === "string") this.removeThread(threadId);
        break;
      }
      case "thread/unarchived": {
        // The sidebar filters archived threads out, so an unarchived thread
        // can only reappear through a fresh listing.
        this.markThreadsStale();
        break;
      }
      case "thread/settings/updated": {
        const settings = params.threadSettings;
        if (settings && typeof settings === "object") {
          this.applyMeta({
            model: settings.model,
            effort: "effort" in settings ? settings.effort : undefined,
            permissionProfile:
              "activePermissionProfile" in settings
                ? settings.activePermissionProfile?.id ?? null
                : undefined,
          });
        }
        break;
      }
      case "thread/tokenUsage/updated": {
        // Field is `tokenUsage` on the notification (not `usage`); reading the
        // wrong name silently left the meter at zero.
        const usage = params.tokenUsage;
        if (usage && typeof usage === "object") this.setUsageInternal(usage);
        break;
      }
      default:
        return; // not rendered yet; intentionally ignored, not fatal
    }
    this.bump();
  };
}

export const store = new AppStore();
