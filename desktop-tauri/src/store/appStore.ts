import type { RouterModel } from "../lib/api/provider";
import {
  formatModelRerouteReason,
  isActionableMcpStartupStatus,
  isConfigStartupWarningMessage,
  normalizeEngineWarningSignal,
  normalizeHookRunNotification,
  normalizeMcpStartupStatus,
  normalizeThreadGoal,
  normalizeTurnPlanNotification,
  warningDismissalKeys,
  type HookRunRecord,
  type McpStartupStatusRecord,
  type RealtimeSignal,
  type TerminalInteractionEntry,
  type ThreadGoal,
  type TurnPlanState,
} from "../lib/api/liveProgress";
import {
  approveGuardianDeniedAction,
  buildGuardianEventPayload,
  type GuardianReviewRecord,
  type GuardianWarningRecord,
} from "../lib/api/security";
import {
  clearThreadGoal as clearThreadGoalRpc,
  getThreadGoal,
  setThreadGoal,
} from "../lib/api/tasks";
import { emitTerminalDisconnected, emitTerminalOutputDelta } from "../lib/api/terminal";
import { cleanupReplacedRollbackThread, rollbackThread } from "../lib/api/threads";
import { userInputContentSignature } from "../lib/api/turns";
import { getAppearanceSnapshot } from "../lib/appearance";
import { stripControlChars } from "../lib/format/safeText";
import type { UserInput } from "../lib/protocol/v2/UserInput";
import type { PythonRuntimeStatus } from "../lib/api/pythonRuntime";
import { rpcRespondError, type EngineProvider, type JsonRpcMessage } from "../lib/rpc";
import type { ModeKind } from "../lib/protocol/ModeKind";
import type { ThreadMemoryMode } from "../lib/protocol/ThreadMemoryMode";
import type { CollaborationModeMask } from "../lib/protocol/v2/CollaborationModeMask";
import type { CommandExecOutputDeltaNotification } from "../lib/protocol/v2/CommandExecOutputDeltaNotification";
import type { ConfigRequirements } from "../lib/protocol/v2/ConfigRequirements";
import type { ExternalAgentConfigImportTypeResult } from "../lib/protocol/v2/ExternalAgentConfigImportTypeResult";
import type { GuardianWarningNotification } from "../lib/protocol/v2/GuardianWarningNotification";
import type { ItemGuardianApprovalReviewCompletedNotification } from "../lib/protocol/v2/ItemGuardianApprovalReviewCompletedNotification";
import type { ItemGuardianApprovalReviewStartedNotification } from "../lib/protocol/v2/ItemGuardianApprovalReviewStartedNotification";
import type { Model } from "../lib/protocol/v2/Model";
import type { PermissionProfileSummary } from "../lib/protocol/v2/PermissionProfileSummary";
import type { RemoteControlStatusChangedNotification } from "../lib/protocol/v2/RemoteControlStatusChangedNotification";
import type { RemoteControlStatusReadResponse } from "../lib/protocol/v2/RemoteControlStatusReadResponse";
import type { Thread } from "../lib/protocol/v2/Thread";
import type { ThreadTokenUsage } from "../lib/protocol/v2/ThreadTokenUsage";
import type { TurnDiffUpdatedNotification } from "../lib/protocol/v2/TurnDiffUpdatedNotification";
import type { WindowsSandboxSetupCompletedNotification } from "../lib/protocol/v2/WindowsSandboxSetupCompletedNotification";
import type { WindowsSandboxSetupMode } from "../lib/protocol/v2/WindowsSandboxSetupMode";
import type { WindowsWorldWritableWarningNotification } from "../lib/protocol/v2/WindowsWorldWritableWarningNotification";

export type ConnStatus = "starting" | "ready" | "degraded" | "dead";

export type ConfigWarningEntry = {
  summary: string;
  details?: string | null;
  path?: string | null;
};

export type ExternalImportStatusEntry = {
  status: "inProgress" | "completed";
  results: ExternalAgentConfigImportTypeResult[];
};

export type SandboxSetupState = {
  inProgress: boolean;
  mode: WindowsSandboxSetupMode | null;
  success: boolean | null;
  error: string | null;
  completedSeq: number;
};

/** Engine identity returned by the `initialize` handshake. */
export type EngineInfo = {
  userAgent: string;
  codexHome: string;
  platformOs: string;
  platformFamily: string;
  pythonRuntime?: PythonRuntimeStatus | null;
};

/** Thread meta the engine reports on start/resume and settings updates. */
export type ThreadMeta = {
  model?: unknown;
  effort?: unknown;
  permissionProfile?: unknown;
};

/** Metadata captured from `thread/started` for child sub-agent threads. */
export interface SubAgentMeta {
  threadId: string;
  parentThreadId: string | null;
  nickname: string | null;
  role: string | null;
  agentPath: string | null;
  model: string | null;
}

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
  /** Stable React key kept across optimistic -> server-confirmed item replacement. */
  renderKey?: string;
  /** True while awaiting sidecar `item/started` / `item/completed` confirmation. */
  optimistic?: boolean;
  /** Client correlation id (`clientUserMessageId`) echoed back as `raw.clientId`. */
  clientId?: string | null;
};

export type PendingServerRequest = {
  id: number | string;
  method: string;
  params: any;
  threadId: string | null;
};

type Listener = () => void;
type ThreadRemovedListener = (id: string, wasActive: boolean) => void;

const MAX_STREAM_CHARS = 4 * 1024 * 1024;

function appendBounded(current: string, delta: string): { text: string; truncated: boolean } {
  if (!delta) return { text: current, truncated: false };
  if (current.length >= MAX_STREAM_CHARS) return { text: current, truncated: true };
  const remaining = MAX_STREAM_CHARS - current.length;
  if (delta.length <= remaining) return { text: current + delta, truncated: false };
  let end = remaining;
  const last = delta.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: current + delta.slice(0, end), truncated: true };
}

/** Programmatic server requests the desktop client does not implement. */
const UNSUPPORTED_SERVER_REQUEST_METHODS = new Set([
  "account/chatgptAuthTokens/refresh",
  "item/tool/call",
  "attestation/generate",
]);

/** Message shapes the engine uses when an account runs out of allowance. */
export const QUOTA_RE = /usage limit|out of .*usage|insufficient_quota|quota exceeded/i;

export function pruneMapToMax<K, V>(map: Map<K, V>, maxSize: number): void {
  if (maxSize <= 0) {
    map.clear();
    return;
  }
  while (map.size > maxSize) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

function pruneSetToMax<T>(set: Set<T>, maxSize: number): void {
  if (maxSize <= 0) {
    set.clear();
    return;
  }
  while (set.size > maxSize) {
    const oldest = set.values().next();
    if (oldest.done) break;
    set.delete(oldest.value);
  }
}

function upsertRecordBounded<V>(
  record: Record<string, V>,
  key: string,
  value: V,
  maxSize: number,
): Record<string, V> {
  const map = new Map<string, V>(Object.entries(record));
  map.delete(key);
  map.set(key, value);
  pruneMapToMax(map, maxSize);
  return Object.fromEntries(map);
}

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

function computeSeededFields(
  id: string,
  resolvedType: string,
  current: Pick<UiItem, "agentText" | "planText" | "outputText" | "reasoningText">,
  raw: any,
  truncatedItems?: Set<string>,
): Partial<UiItem> {
  if (!raw || typeof raw !== "object") return { raw };
  const type = typeof raw.type === "string" ? raw.type : resolvedType;
  switch (type) {
    case "agentMessage": {
      const incoming = typeof raw.text === "string" ? raw.text : "";
      const { text: bounded, truncated } = appendBounded("", incoming);
      if (truncated) truncatedItems?.add(id);
      if (bounded.length >= current.agentText.length) {
        return {
          agentText: bounded,
          raw: truncated ? { ...raw, text: bounded } : raw,
        };
      }
      return { raw: { ...raw, text: current.agentText } };
    }
    case "plan": {
      const incoming = typeof raw.text === "string" ? raw.text : "";
      const { text: bounded, truncated } = appendBounded("", incoming);
      if (truncated) truncatedItems?.add(id);
      if (bounded.length >= current.planText.length) {
        return {
          planText: bounded,
          raw: truncated ? { ...raw, text: bounded } : raw,
        };
      }
      return { raw: { ...raw, text: current.planText } };
    }
    case "commandExecution": {
      const incoming = typeof raw.aggregatedOutput === "string" ? raw.aggregatedOutput : "";
      const { text: bounded, truncated } = appendBounded("", incoming);
      if (truncated) truncatedItems?.add(id);
      if (bounded.length >= current.outputText.length) {
        return {
          outputText: bounded,
          raw: truncated ? { ...raw, aggregatedOutput: bounded } : raw,
        };
      }
      return { raw: { ...raw, aggregatedOutput: current.outputText } };
    }
    case "reasoning": {
      const incoming = reasoningTextOf(raw);
      const { text: bounded, truncated } = appendBounded("", incoming);
      if (truncated) truncatedItems?.add(id);
      if (bounded.length >= current.reasoningText.length) {
        return {
          reasoningText: bounded,
          raw: truncated ? { ...raw, summary: [bounded], content: [] } : raw,
        };
      }
      return { raw: { ...raw, summary: [current.reasoningText], content: [] } };
    }
    default:
      return { raw };
  }
}

function nonEmptyTrimmed(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isSubAgentThreadPayload(thread: any): boolean {
  if (!thread || typeof thread !== "object") return false;
  if (thread.parentThreadId !== null && thread.parentThreadId !== undefined) return true;
  if (thread.threadSource === "subagent") return true;
  if (typeof thread.source === "string") {
    return thread.source.startsWith("subAgent");
  }
  if (typeof thread.source === "object" && thread.source !== null) {
    return "subAgent" in thread.source || "subagent" in thread.source;
  }
  return false;
}

function extractSubAgentMeta(thread: any): SubAgentMeta | null {
  if (!thread || typeof thread !== "object") return null;
  const threadId = nonEmptyTrimmed(thread.id);
  if (!threadId) return null;
  const rawSource =
    typeof thread.source === "object" && thread.source !== null
      ? (thread.source.subAgent ?? thread.source.subagent ?? null)
      : null;
  const threadSpawn =
    typeof rawSource === "object" && rawSource !== null
      ? (rawSource.thread_spawn ?? rawSource.threadSpawn ?? null)
      : null;
  const parentThreadId =
    nonEmptyTrimmed(thread.parentThreadId) ??
    nonEmptyTrimmed(threadSpawn?.parent_thread_id) ??
    nonEmptyTrimmed(threadSpawn?.parentThreadId);
  const nickname =
    nonEmptyTrimmed(thread.agentNickname) ??
    nonEmptyTrimmed(threadSpawn?.agent_nickname) ??
    nonEmptyTrimmed(threadSpawn?.agentNickname);
  const role =
    nonEmptyTrimmed(thread.agentRole) ??
    nonEmptyTrimmed(threadSpawn?.agent_role) ??
    nonEmptyTrimmed(threadSpawn?.agentRole);
  const agentPath =
    nonEmptyTrimmed(threadSpawn?.agent_path) ??
    nonEmptyTrimmed(threadSpawn?.agentPath);
  const model = nonEmptyTrimmed(thread.model);
  return {
    threadId,
    parentThreadId,
    nickname,
    role,
    agentPath,
    model,
  };
}

/**
 * Reconciles the authoritative payload with text accumulated from deltas.
 *
 * Deltas can arrive before `item/started`, so a later snapshot may be *older*
 * or emptier than what the stream already produced. The longer value wins and
 * is written back into `raw`, which is what the transcript renders.
 */
function makeItem(
  id: string,
  type: string,
  raw: any,
  truncatedItems?: Set<string>,
  turnId: string | null = null,
  completed = false,
): UiItem {
  const base: UiItem = {
    id,
    type,
    raw,
    agentText: "",
    reasoningText: "",
    outputText: "",
    planText: "",
    completed,
    turnId,
  };
  const seeded = computeSeededFields(id, type, base, raw, truncatedItems);
  return { ...base, ...seeded };
}

function isHydratedItemCompleted(item: unknown, isInActiveTurn: boolean): boolean {
  if (!isInActiveTurn) return true;
  if (!item || typeof item !== "object") return true;
  const typed = item as { type?: unknown; status?: unknown };
  const status = typeof typed.status === "string" ? typed.status : null;
  if (status === "inProgress" || status === "pending" || status === "running") {
    return false;
  }
  if (
    status === "completed" ||
    status === "failed" ||
    status === "declined" ||
    status === "interrupted"
  ) {
    return true;
  }
  const type = typeof typed.type === "string" ? typed.type : "unknown";
  if (
    type === "agentMessage" ||
    type === "reasoning" ||
    type === "plan" ||
    type === "commandExecution" ||
    type === "fileChange" ||
    type === "mcpToolCall" ||
    type === "collabAgentToolCall" ||
    type === "dynamicToolCall" ||
    type === "imageGeneration"
  ) {
    return false;
  }
  return true;
}

/**
 * Plain external store. React reads it through useSyncExternalStore keyed on
 * `revision`; delta streams replace updated UiItem objects immutably and bump
 * the revision once per animation frame instead of re-rendering per token.
 *
 * A second, coarser `shellRevision` (`subscribeShell` / `getShellSnapshot`)
 * skips hot in-place item updates (text/output deltas, MCP progress, terminal
 * interactions on an item that already exists). The App shell subscribes to it
 * so a streaming turn re-renders only the components that render item content
 * (Transcript, Side Chat, …), not the whole 5k-line App tree.
 */
class AppStore {
  connection: ConnStatus = "starting";
  degradedReason: string | null = null;
  errorText = "";
  cwd = "";
  threadId: string | null = null;
  /**
   * Transcript items. Readers always get an immutable-by-convention snapshot:
   * reading `items` marks the current array as shared, so the next update
   * copies it again. Between two reads — i.e. inside one animation frame of
   * streaming deltas — `updateItemRef` keeps patching the private copy it
   * already made, so N deltas per frame cost one O(items) array copy instead
   * of N. Item objects themselves are still replaced, never mutated.
   */
  private _items: UiItem[] = [];
  /** True once `_items` may be referenced outside the store (read or replaced). */
  private itemsShared = true;

  get items(): UiItem[] {
    this.itemsShared = true;
    return this._items;
  }

  set items(next: UiItem[]) {
    this._items = next;
    this.itemsShared = true;
  }

  serverRequests: PendingServerRequest[] = [];
  turnStatus: "idle" | "inProgress" = "idle";
  /** Turn id of the in-flight turn, needed to interrupt it. */
  activeTurnId: string | null = null;
  /** Wall clock at `turn/started`, for the live "Worked for …" timer. */
  turnStartedAt: number | null = null;
  /** Completed turn durations (ms), keyed by turn id. */
  turnDurations: Record<string, number> = {};
  /** Monotonic completion record for fast/coalesced turn completions. */
  lastCompletedTurn: {
    seq: number;
    threadId: string | null;
    turnId: string | null;
    status: string;
  } | null = null;
  /** Latest unified turn diff keyed by thread id (from `turn/diff/updated`). */
  lastTurnDiffByThread: Record<string, { turnId: string; diff: string }> = {};
  /** Threads with an in-flight `turn/start` awaiting `turn/started` or terminal failure. */
  turnDispatchPendingByThread: Record<string, boolean> = {};
  /** Wall clock when `turn/start` dispatch began for each pending thread. */
  turnDispatchStartedAtByThread: Record<string, number> = {};
  /** Threads with an active `thread/rollback` RPC in flight. */
  rollbackInFlightByThread: Record<string, boolean> = {};
  /** Monotonic completion sequence keyed by thread id (for active and background threads). */
  lastCompletedSeqByThread: Record<string, number> = {};
  /** Terminal status (`completed`/`failed`/`interrupted`) of each thread's latest finished turn. */
  lastCompletedStatusByThread: Record<string, string> = {};

  get isConnected(): boolean {
    return this.connection === "ready" || this.connection === "degraded";
  }
  /**
   * Set when the engine reports a quota/usage exhaustion. There is no billing
   * API in this client, so the card is shown on evidence, not on every launch.
   */
  quotaExhausted = false;
  rateLimitResetAt: number | null = null;
  usage: ThreadTokenUsage | null = null;
  model: string | null = null;
  effort: string | null = null;
  permissionProfile: string | null = null;
  collaborationMode: ModeKind = "default";
  collaborationModes: CollaborationModeMask[] = [];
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
  /** Models the provider's router lists (`provider_list_models`); empty until fetched. */
  routerModels: RouterModel[] = [];
  configWarnings: ConfigWarningEntry[] = [];
  externalImportStatus: Record<string, ExternalImportStatusEntry> = {};
  guardianReviewsByThread: Record<string, GuardianReviewRecord[]> = {};
  guardianAuditLog: GuardianReviewRecord[] = [];
  guardianWarningsByThread: Record<string, GuardianWarningRecord[]> = {};
  worldWritableWarning: WindowsWorldWritableWarningNotification | null = null;
  sandboxSetupState: SandboxSetupState | null = null;
  remoteControlStatus: RemoteControlStatusReadResponse | null = null;
  configRequirements: ConfigRequirements | null = null;
  turnPlanByThread: Record<string, TurnPlanState> = {};
  goalsByThread: Record<string, ThreadGoal> = {};
  goalsSupported = true;
  hookRunsByThread: Record<string, HookRunRecord[]> = {};
  mcpStartupByName: Record<string, McpStartupStatusRecord> = {};
  realtimeSignals: RealtimeSignal[] = [];
  /** Metadata for spawned sub-agent child threads keyed by child thread id. */
  subAgentsById: Record<string, SubAgentMeta> = {};
  /** Monotonic counter bumped when skills change on disk or after turn completion. */
  skillsRevision = 0;

  private byId = new Map<string, UiItem>();
  private indexById = new Map<string, number>();
  private clientIdToItemId = new Map<string, string>();
  private fileChangesByItem = new Map<string, { threadId: string | null; changes: any[] }>();
  private memoryModeByThread = new Map<string, ThreadMemoryMode>();
  private threadUsageById = new Map<string, ThreadTokenUsage>();
  private stickyCollaborationModeThreads = new Set<string>();
  private truncatedItems = new Set<string>();
  private backgroundThreadIds = new Set<string>();
  private runningThreadIds = new Set<string>();
  private rollbackTokenByThread = new Map<string, number>();
  private rollbackSeq = 0;
  private goalSeqByThread = new Map<string, number>();
  private goalMutationInFlight = new Set<string>();
  private dismissedWarningKeys = new Set<string>();
  private suppressAutoClaimCount = 0;
  private listeners = new Set<Listener>();
  private threadRemovedListeners = new Set<ThreadRemovedListener>();
  private revision = 0;
  private notifiedRevision = -1;
  private shellListeners = new Set<Listener>();
  private shellRevision = 0;
  private notifiedShellRevision = -1;
  private subAgentsListeners = new Set<Listener>();
  private subAgentsRevision = 0;
  private notifiedSubAgentsRevision = -1;
  private notifyScheduled = false;
  private completedTurnSeq = 0;
  private engineEpoch = 0;

  private bumpGoalSeq(threadId: string): number {
    const next = (this.goalSeqByThread.get(threadId) ?? 0) + 1;
    this.goalSeqByThread.set(threadId, next);
    return next;
  }

  beginBackgroundThreadStart(): void {
    this.suppressAutoClaimCount += 1;
  }

  endBackgroundThreadStart(): void {
    this.suppressAutoClaimCount = Math.max(0, this.suppressAutoClaimCount - 1);
  }

  registerBackgroundThread(id: string): void {
    if (id) this.backgroundThreadIds.add(id);
  }

  unregisterBackgroundThread(id: string): void {
    if (id) this.backgroundThreadIds.delete(id);
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  subscribeThreadRemoved = (listener: ThreadRemovedListener): (() => void) => {
    this.threadRemovedListeners.add(listener);
    return () => {
      this.threadRemovedListeners.delete(listener);
    };
  };

  getSnapshot = (): number => this.revision;

  /** Like `subscribe`, but not woken by hot in-place item updates (see class doc). */
  subscribeShell = (listener: Listener): (() => void) => {
    this.shellListeners.add(listener);
    return () => {
      this.shellListeners.delete(listener);
    };
  };

  getShellSnapshot = (): number => this.shellRevision;

  /** Like `subscribe`, but only notified when sub-agent metadata or engine liveness resets. */
  subscribeSubAgents = (listener: Listener): (() => void) => {
    this.subAgentsListeners.add(listener);
    return () => {
      this.subAgentsListeners.delete(listener);
    };
  };

  getSubAgentsSnapshot = (): number => this.subAgentsRevision;

  /**
   * `"items"` = only the content of an already-rendered item changed (streamed
   * text, output, progress). Everything else must use the default `"all"`.
   */
  private bump(scope: "all" | "items" = "all"): void {
    this.revision += 1;
    if (scope === "all") this.shellRevision += 1;
    if (this.notifyScheduled) return;
    this.notifyScheduled = true;
    requestAnimationFrame(() => {
      this.notifyScheduled = false;
      if (this.notifiedShellRevision !== this.shellRevision) {
        this.notifiedShellRevision = this.shellRevision;
        for (const listener of this.shellListeners) listener();
      }
      if (this.notifiedSubAgentsRevision !== this.subAgentsRevision) {
        this.notifiedSubAgentsRevision = this.subAgentsRevision;
        for (const listener of this.subAgentsListeners) listener();
      }
      if (this.notifiedRevision === this.revision) return;
      this.notifiedRevision = this.revision;
      for (const listener of this.listeners) listener();
    });
  }

  private resetTranscript(): void {
    this.items = [];
    this.byId.clear();
    this.indexById.clear();
    this.clientIdToItemId.clear();
    this.truncatedItems.clear();
    this.turnDurations = {};
  }

  private rebuildIndexById(): void {
    this.indexById.clear();
    for (let i = 0; i < this._items.length; i++) {
      this.indexById.set(this._items[i].id, i);
    }
  }

  private pruneOptimisticItemsForTurn(resolvedTurnId?: string): boolean {
    let changed = false;
    const kept: UiItem[] = [];
    for (const entry of this._items) {
      const belongsToTurn =
        entry.optimistic === true &&
        (entry.turnId === null ||
          (typeof resolvedTurnId === "string" &&
            resolvedTurnId.length > 0 &&
            entry.turnId === resolvedTurnId));
      if (belongsToTurn) {
        changed = true;
        this.byId.delete(entry.id);
        if (entry.clientId) {
          this.clientIdToItemId.delete(entry.clientId);
        }
        continue;
      }
      kept.push(entry);
    }
    if (!changed) return false;
    this.items = kept;
    this.rebuildIndexById();
    return true;
  }

  addOptimisticUserMessage(opts: {
    threadId: string | null;
    clientId: string;
    content: UserInput[];
    turnId?: string | null;
  }): string | null {
    if (!opts.clientId || !opts.threadId || this.threadId !== opts.threadId) {
      return null;
    }
    const existingId = this.clientIdToItemId.get(opts.clientId);
    if (existingId && this.byId.has(existingId)) {
      return existingId;
    }
    const id = `optimistic:${opts.clientId}`;
    const raw = {
      type: "userMessage",
      id,
      clientId: opts.clientId,
      content: opts.content,
    };
    const resolvedTurnId =
      typeof opts.turnId === "string" && opts.turnId.length > 0
        ? opts.turnId
        : opts.turnId === null
          ? null
          : this.activeTurnId;
    const base = makeItem(
      id,
      "userMessage",
      raw,
      this.truncatedItems,
      resolvedTurnId,
      false,
    );
    const item: UiItem = {
      ...base,
      renderKey: id,
      optimistic: true,
      clientId: opts.clientId,
    };
    this.byId.set(id, item);
    this.indexById.set(id, this._items.length);
    this.clientIdToItemId.set(opts.clientId, id);
    this.appendItem(item);
    this.bump();
    return id;
  }

  removeOptimisticUserMessage(clientId: string, threadId?: string | null): boolean {
    if (!clientId) return false;
    if (threadId && this.threadId !== threadId) return false;
    const itemId = this.clientIdToItemId.get(clientId) ?? `optimistic:${clientId}`;
    const existing = this.byId.get(itemId);
    this.clientIdToItemId.delete(clientId);
    if (!existing || !existing.optimistic) {
      return false;
    }
    this.byId.delete(existing.id);
    this.items = this._items.filter((entry) => entry.id !== existing.id);
    this.rebuildIndexById();
    this.bump();
    return true;
  }

  /** Append with the same copy-on-write rule as `updateItemRef`. */
  private appendItem(item: UiItem): void {
    if (this.itemsShared) {
      this._items = [...this._items, item];
      this.itemsShared = false;
    } else {
      this._items.push(item);
    }
  }

  private updateItemRef(existing: UiItem, patch: Partial<UiItem>): UiItem {
    const updated: UiItem = { ...existing, ...patch };
    this.byId.set(existing.id, updated);
    let idx = this.indexById.get(existing.id);
    if (idx === undefined || this._items[idx] !== existing) {
      idx = this._items.lastIndexOf(existing);
      if (idx === -1) {
        idx = this._items.findIndex((entry) => entry.id === existing.id);
      }
      if (idx !== -1) this.indexById.set(existing.id, idx);
    }
    if (idx !== -1) {
      if (this.itemsShared) {
        // First update since the array was last handed out: copy once, then
        // keep patching this private copy until somebody reads `items` again.
        const nextItems = [...this._items];
        nextItems[idx] = updated;
        this._items = nextItems;
        this.itemsShared = false;
      } else {
        this._items[idx] = updated;
      }
    }
    return updated;
  }

  private canReopenForLiveUpdate(existing: UiItem, eventTurnId?: string): boolean {
    if (!existing.completed) return true;
    if (this.turnStatus !== "inProgress" || !this.activeTurnId) return false;
    if (existing.turnId !== this.activeTurnId) return false;
    if (eventTurnId && eventTurnId !== this.activeTurnId) return false;
    return true;
  }

  private applyTextDelta(
    params: any,
    itemType: string,
    field: "agentText" | "reasoningText" | "outputText" | "planText",
    updateRaw: ((prevRaw: any, nextText: string) => any) | null,
  ): boolean {
    const itemId = typeof params.itemId === "string" ? params.itemId : "";
    const delta = typeof params.delta === "string" ? params.delta : "";
    if (!itemId || !delta) return false;

    const turnId =
      typeof params.turnId === "string" && params.turnId.length > 0 ? params.turnId : undefined;
    const existing = this.byId.get(itemId);
    if (existing && this.truncatedItems.has(itemId)) return false;
    const shouldReopen = Boolean(
      existing?.completed && this.canReopenForLiveUpdate(existing, turnId),
    );
    if (existing && existing.completed && !shouldReopen) return false;

    const target = existing ?? this.upsert(itemId, itemType, undefined, undefined, turnId);
    if (!target || (target.completed && !shouldReopen)) return false;

    const { text: nextText, truncated } = appendBounded(target[field], delta);
    if (truncated) this.truncatedItems.add(target.id);

    const patch: Partial<UiItem> = {};
    let changed = false;

    if (shouldReopen) {
      patch.completed = false;
      changed = true;
    }
    if (existing && turnId && existing.turnId !== turnId) {
      patch.turnId = turnId;
      changed = true;
    }
    if (existing && existing.type === "unknown") {
      patch.type = itemType;
      changed = true;
    }
    if (nextText !== target[field]) {
      patch[field] = nextText;
      if (updateRaw && target.raw) {
        patch.raw = updateRaw(target.raw, nextText);
      }
      changed = true;
    }

    if (changed) {
      this.updateItemRef(target, patch);
      return true;
    }
    return !existing;
  }

  private recordFileChanges(
    threadId: string | null,
    itemId: string | undefined,
    rawOrChanges: any,
  ): boolean {
    if (typeof itemId !== "string" || !itemId) return false;
    const rawChanges = Array.isArray(rawOrChanges)
      ? rawOrChanges
      : rawOrChanges && typeof rawOrChanges === "object"
        ? rawOrChanges.changes
        : null;
    if (!Array.isArray(rawChanges) || rawChanges.length === 0) return false;
    const changes = rawChanges
      .filter((entry) => entry !== null && typeof entry === "object")
      .map((entry) => ({ ...entry }));
    if (changes.length === 0) return false;
    const normalizedThreadId =
      typeof threadId === "string" && threadId.length > 0 ? threadId : null;
    this.fileChangesByItem.set(`${normalizedThreadId ?? ""}:${itemId}`, {
      threadId: normalizedThreadId,
      changes,
    });
    return true;
  }

  getFileChanges(itemId: string, threadId?: string | null): ReadonlyArray<unknown> {
    if (!itemId) return [];
    if (threadId) {
      const cached = this.fileChangesByItem.get(`${threadId}:${itemId}`);
      if (cached) return cached.changes;
      if (threadId !== this.threadId) return [];
    }
    const active = this._items.find((c) => c.id === itemId && c.type === "fileChange");
    const rawChanges = (active?.raw as { changes?: unknown } | undefined)?.changes;
    if (Array.isArray(rawChanges)) return rawChanges;
    return this.fileChangesByItem.get(`:${itemId}`)?.changes ?? [];
  }

  private pruneThreadRequests(threadId: string | null): boolean {
    if (threadId === null) return false;
    const prevLength = this.serverRequests.length;
    this.serverRequests = this.serverRequests.filter((req) => req.threadId !== threadId);
    return this.serverRequests.length !== prevLength;
  }

  private pruneFileChanges(threadId: string | null): boolean {
    const prefix = `${threadId ?? ""}:`;
    let changed = false;
    for (const [key, entry] of this.fileChangesByItem) {
      if (entry.threadId !== threadId) continue;
      const itemId = key.slice(prefix.length);
      const stillReferenced = this.serverRequests.some(
        (req) =>
          (req.threadId === threadId || req.threadId === null) &&
          typeof req.params?.itemId === "string" &&
          req.params.itemId === itemId,
      );
      if (!stillReferenced) {
        this.fileChangesByItem.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  private upsert(
    id: string | undefined,
    type?: string,
    raw?: any,
    completed?: boolean,
    turnId?: string | null,
  ): UiItem | null {
    if (!id) return null;

    const existing = this.byId.get(id);
    const resolvedTurnId =
      typeof turnId === "string" && turnId.length > 0 ? turnId : undefined;

    if (!existing) {
      const resolved = type ?? "unknown";
      const initialRaw =
        raw !== undefined
          ? raw && typeof raw === "object" && !Array.isArray(raw)
            ? { ...raw }
            : raw
          : syntheticItem(id, resolved);

      if (resolved === "userMessage") {
        const incomingClientId =
          initialRaw &&
          typeof initialRaw === "object" &&
          typeof initialRaw.clientId === "string" &&
          initialRaw.clientId.length > 0
            ? initialRaw.clientId
            : null;
        let matchedCandidate: UiItem | undefined;
        if (incomingClientId) {
          const mappedId = this.clientIdToItemId.get(incomingClientId);
          if (mappedId) {
            const candidate = this.byId.get(mappedId);
            if (candidate?.optimistic === true) {
              matchedCandidate = candidate;
            }
          }
        } else {
          const incomingSig = userInputContentSignature(initialRaw?.content);
          if (incomingSig) {
            for (const entry of this._items) {
              if (
                entry.optimistic === true &&
                entry.type === "userMessage" &&
                userInputContentSignature(entry.raw?.content) === incomingSig
              ) {
                matchedCandidate = entry;
                break;
              }
            }
          }
        }

        if (matchedCandidate) {
          const candidateIdx =
            this.indexById.get(matchedCandidate.id) ?? this._items.indexOf(matchedCandidate);
          if (candidateIdx >= 0) {
            this.byId.delete(matchedCandidate.id);
            this.indexById.delete(matchedCandidate.id);
            if (matchedCandidate.clientId) {
              this.clientIdToItemId.delete(matchedCandidate.clientId);
            }
            if (incomingClientId) {
              this.clientIdToItemId.delete(incomingClientId);
            }
            const base = makeItem(
              id,
              resolved,
              initialRaw,
              this.truncatedItems,
              resolvedTurnId ?? matchedCandidate.turnId ?? this.activeTurnId,
              completed ?? false,
            );
            const upgraded: UiItem = {
              ...base,
              renderKey: matchedCandidate.renderKey ?? matchedCandidate.id,
              optimistic: false,
              clientId: incomingClientId ?? matchedCandidate.clientId ?? null,
            };
            this.byId.set(id, upgraded);
            this.indexById.set(id, candidateIdx);
            const next = this._items.slice();
            next[candidateIdx] = upgraded;
            this.items = next;
            return upgraded;
          }
        }
      }

      const item = makeItem(
        id,
        resolved,
        initialRaw,
        this.truncatedItems,
        // The notification's own turn id wins: an item can arrive before
        // `turn/started`, or after `turn/completed` cleared the active turn.
        resolvedTurnId ?? this.activeTurnId,
        completed ?? false,
      );
      this.byId.set(id, item);
      this.indexById.set(id, this._items.length);
      this.appendItem(item);
      return item;
    }

    // A late `item/started` snapshot must never reopen a finished item.
    if (completed === false && existing.completed) {
      if (resolvedTurnId && existing.turnId !== resolvedTurnId) {
        return this.updateItemRef(existing, { turnId: resolvedTurnId });
      }
      return existing;
    }

    const patch: Partial<UiItem> = {};
    let changed = false;

    if (resolvedTurnId && existing.turnId !== resolvedTurnId) {
      patch.turnId = resolvedTurnId;
      changed = true;
    }

    const nextType = type && existing.type === "unknown" ? type : existing.type;
    if (nextType !== existing.type) {
      patch.type = nextType;
      changed = true;
    }

    if (raw !== undefined) {
      let nextRaw =
        raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : raw;
      if (nextType === "fileChange" && nextRaw && typeof nextRaw === "object") {
        const incomingChanges = (nextRaw as { changes?: unknown }).changes;
        const prevChanges = (existing.raw as { changes?: unknown } | undefined)?.changes;
        if (
          (!Array.isArray(incomingChanges) || incomingChanges.length === 0) &&
          Array.isArray(prevChanges) &&
          prevChanges.length > 0
        ) {
          nextRaw = { ...nextRaw, changes: prevChanges };
        }
      }
      if (nextType === "mcpToolCall" && nextRaw && typeof nextRaw === "object") {
        const incomingProgress = (nextRaw as { progressMessages?: unknown }).progressMessages;
        const prevProgress = (existing.raw as { progressMessages?: unknown } | undefined)
          ?.progressMessages;
        if (
          (!Array.isArray(incomingProgress) || incomingProgress.length === 0) &&
          Array.isArray(prevProgress) &&
          prevProgress.length > 0
        ) {
          nextRaw = { ...nextRaw, progressMessages: prevProgress };
        }
      }
      if (nextType === "commandExecution" && nextRaw && typeof nextRaw === "object") {
        const incomingInteractions = (nextRaw as { terminalInteractions?: unknown })
          .terminalInteractions;
        const prevInteractions = (existing.raw as { terminalInteractions?: unknown } | undefined)
          ?.terminalInteractions;
        if (
          (!Array.isArray(incomingInteractions) || incomingInteractions.length === 0) &&
          Array.isArray(prevInteractions) &&
          prevInteractions.length > 0
        ) {
          nextRaw = { ...nextRaw, terminalInteractions: prevInteractions };
        }
      }
      const seeded = computeSeededFields(id, nextType, existing, nextRaw, this.truncatedItems);
      Object.assign(patch, seeded);
      changed = true;
    }

    if (completed !== undefined && existing.completed !== completed) {
      patch.completed = completed;
      changed = true;
    }

    return changed ? this.updateItemRef(existing, patch) : existing;
  }

  private clearActiveThread(): void {
    this.threadId = null;
    this.resetTranscript();
    this.setUsageInternal(null);
    // Switching or detaching abandons the old turn: its completion event is
    // discarded by the transcript-scoped guard below, so the running state
    // must be cleared here or the composer stays locked forever.
    this.turnStatus = "idle";
    this.activeTurnId = null;
    this.turnStartedAt = null;
    this.lastCompletedTurn = null;
    if (this.quotaExhausted) {
      this.quotaExhausted = false;
      this.rateLimitResetAt = null;
    }
    this.model = null;
    this.effort = null;
    this.permissionProfile = null;
    this.collaborationMode = "default";
    if (this.connection === "ready") {
      this.errorText = "";
    } else if (
      this.connection === "degraded" &&
      (!this.degradedReason || this.errorText !== this.degradedReason)
    ) {
      this.errorText = "";
    }
  }

  attachThread(thread: any, cwd: string, meta?: ThreadMeta): void {
    if (typeof thread?.id === "string") {
      if (this.threadId !== thread.id) {
        this.clearActiveThread();
      }
      this.threadId = thread.id;
      this.upsertThreadInternal(thread);
    }
    const nextId = typeof thread?.id === "string" && thread.id ? thread.id : this.threadId;
    this.setUsageInternal(nextId ? (this.threadUsageById.get(nextId) ?? null) : null);
    if (cwd) this.cwd = cwd;
    this.applyMeta(meta);
    if (this.connection !== "degraded") {
      this.connection = "ready";
      this.errorText = "";
    } else if (!this.degradedReason || this.errorText !== this.degradedReason) {
      this.errorText = "";
    }
    this.bump();
  }

  setCwd(nextCwd: string): void {
    const trimmed = typeof nextCwd === "string" ? nextCwd.trim() : "";
    if (!trimmed || trimmed === this.cwd) return;
    this.cwd = trimmed;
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

  private upsertThreadInternal(thread: Thread): boolean {
    if (!thread || typeof thread.id !== "string") return false;
    const index = this.threads.findIndex((entry) => entry.id === thread.id);
    if (index === -1) {
      this.threads = [thread, ...this.threads];
    } else {
      const next = [...this.threads];
      next[index] = { ...next[index], ...thread };
      this.threads = next;
    }
    this.threadsLoading = false;
    return true;
  }

  private clearThreadProgressOnRollback(threadId: string): void {
    if (Object.hasOwn(this.turnPlanByThread, threadId)) {
      const { [threadId]: _removedPlan, ...restPlans } = this.turnPlanByThread;
      this.turnPlanByThread = restPlans;
    }
    if (Object.hasOwn(this.hookRunsByThread, threadId)) {
      const { [threadId]: _removedHooks, ...restHooks } = this.hookRunsByThread;
      this.hookRunsByThread = restHooks;
    }
    this.clearSafetyBufferingSignals(threadId);
  }

  private abortLiveProgressOnEngineDisconnect(): void {
    let hooksChanged = false;
    const nextHooksByThread: Record<string, HookRunRecord[]> = Object.create(null);
    for (const [threadId, runs] of Object.entries(this.hookRunsByThread)) {
      let threadChanged = false;
      const nextRuns = runs.map((run) => {
        if (run.status === "running") {
          threadChanged = true;
          return { ...run, status: "stopped" as const };
        }
        return run;
      });
      if (threadChanged) hooksChanged = true;
      nextHooksByThread[threadId] = threadChanged ? nextRuns : runs;
    }
    if (hooksChanged) {
      this.hookRunsByThread = nextHooksByThread;
    }

    let mcpChanged = false;
    const nextMcp: Record<string, McpStartupStatusRecord> = Object.create(null);
    for (const [key, rec] of Object.entries(this.mcpStartupByName)) {
      if (isActionableMcpStartupStatus(rec)) {
        nextMcp[key] = rec;
      } else {
        mcpChanged = true;
      }
    }
    if (mcpChanged) {
      this.mcpStartupByName = nextMcp;
    }
  }

  syncThreadAfterRollback(thread: Thread, previousThreadId?: string): void {
    if (!thread || typeof thread.id !== "string") return;
    if (previousThreadId && previousThreadId !== thread.id) {
      this.threads = this.threads.filter((entry) => entry.id !== previousThreadId);
    }
    this.upsertThreadInternal(thread);
    this.runningThreadIds.delete(thread.id);
    this.clearLastTurnDiff(thread.id);
    this.pruneThreadRequests(thread.id);
    this.pruneFileChanges(thread.id);
    this.clearTurnDispatchPending(thread.id);
    this.clearThreadProgressOnRollback(thread.id);
    this.threadUsageById.delete(thread.id);
    if (previousThreadId && previousThreadId !== thread.id) {
      this.runningThreadIds.delete(previousThreadId);
      this.clearLastTurnDiff(previousThreadId);
      this.pruneThreadRequests(previousThreadId);
      this.pruneFileChanges(previousThreadId);
      this.clearTurnDispatchPending(previousThreadId);
      this.clearThreadProgressOnRollback(previousThreadId);
      this.clearThreadCompletionSeq(previousThreadId);
      this.rollbackTokenByThread.delete(previousThreadId);
      this.clearRollbackInFlight(previousThreadId);
      this.threadUsageById.delete(previousThreadId);
      this.bumpGoalSeq(previousThreadId);
      const prevMemMode = this.memoryModeByThread.get(previousThreadId);
      if (prevMemMode !== undefined) {
        this.memoryModeByThread.set(thread.id, prevMemMode);
        this.memoryModeByThread.delete(previousThreadId);
      }
      if (this.stickyCollaborationModeThreads.has(previousThreadId)) {
        this.stickyCollaborationModeThreads.add(thread.id);
        this.stickyCollaborationModeThreads.delete(previousThreadId);
      }
      if (this.backgroundThreadIds.has(previousThreadId)) {
        this.backgroundThreadIds.delete(previousThreadId);
        this.backgroundThreadIds.add(thread.id);
      }
      if (Object.hasOwn(this.guardianReviewsByThread, previousThreadId)) {
        const { [previousThreadId]: _removedReviews, ...restReviews } =
          this.guardianReviewsByThread;
        this.guardianReviewsByThread = restReviews;
      }
      if (Object.hasOwn(this.guardianWarningsByThread, previousThreadId)) {
        const { [previousThreadId]: _removedWarnings, ...restWarnings } =
          this.guardianWarningsByThread;
        this.guardianWarningsByThread = restWarnings;
      }
    }
    if (this.threadId === thread.id || (previousThreadId && this.threadId === previousThreadId)) {
      this.threadId = thread.id;
      if (typeof thread.cwd === "string" && thread.cwd) {
        this.cwd = thread.cwd;
      }
      this.turnStatus = "idle";
      this.activeTurnId = null;
      this.turnStartedAt = null;
      this.errorText = "";
      if (this.quotaExhausted) {
        this.quotaExhausted = false;
        this.rateLimitResetAt = null;
      }
      this.lastCompletedTurn = null;
      this.hydrateItems(thread.turns ?? []);
    } else {
      this.bump();
    }
  }

  setThreadName(id: string, name: string | null): void {
    this.threads = this.threads.map((thread) =>
      thread.id === id ? { ...thread, name } : thread,
    );
    this.bump();
  }

  removeThread(id: string): void {
    const wasActive = this.threadId === id;
    if (wasActive) {
      this.clearActiveThread();
    }
    this.threads = this.threads.filter((thread) => thread.id !== id);
    this.memoryModeByThread.delete(id);
    this.threadUsageById.delete(id);
    this.stickyCollaborationModeThreads.delete(id);
    this.runningThreadIds.delete(id);
    this.clearLastTurnDiff(id);
    this.pruneThreadRequests(id);
    this.pruneFileChanges(id);
    this.clearTurnDispatchPending(id);
    this.clearThreadCompletionSeq(id);
    this.rollbackTokenByThread.delete(id);
    this.clearRollbackInFlight(id);
    this.bumpGoalSeq(id);
    if (Object.hasOwn(this.guardianReviewsByThread, id)) {
      const { [id]: _removedReviews, ...restReviews } = this.guardianReviewsByThread;
      this.guardianReviewsByThread = restReviews;
    }
    if (Object.hasOwn(this.guardianWarningsByThread, id)) {
      const { [id]: _removedWarnings, ...restWarnings } = this.guardianWarningsByThread;
      this.guardianWarningsByThread = restWarnings;
    }
    if (this.guardianAuditLog.some((entry) => entry.threadId === id)) {
      this.guardianAuditLog = this.guardianAuditLog.filter((entry) => entry.threadId !== id);
    }
    this.pruneThreadLiveProgress(id);
    this.bump();
    for (const listener of [...this.threadRemovedListeners]) {
      listener(id, wasActive);
    }
  }

  clearDetachedCwd(): void {
    if (!this.threadId && this.cwd) {
      this.cwd = "";
      this.bump();
    }
  }

  private pruneThreadLiveProgress(threadId: string): void {
    if (Object.hasOwn(this.turnPlanByThread, threadId)) {
      const { [threadId]: _removedPlan, ...restPlans } = this.turnPlanByThread;
      this.turnPlanByThread = restPlans;
    }
    if (Object.hasOwn(this.goalsByThread, threadId)) {
      const { [threadId]: _removedGoal, ...restGoals } = this.goalsByThread;
      this.goalsByThread = restGoals;
    }
    if (Object.hasOwn(this.hookRunsByThread, threadId)) {
      const { [threadId]: _removedHooks, ...restHooks } = this.hookRunsByThread;
      this.hookRunsByThread = restHooks;
    }
    if (this.realtimeSignals.some((sig) => sig.threadId === threadId)) {
      this.realtimeSignals = this.realtimeSignals.filter((sig) => sig.threadId !== threadId);
    }
    let mcpChanged = false;
    const nextMcp: Record<string, McpStartupStatusRecord> = Object.create(null);
    for (const [key, rec] of Object.entries(this.mcpStartupByName)) {
      if (rec.threadId === threadId) {
        mcpChanged = true;
      } else {
        nextMcp[key] = rec;
      }
    }
    if (mcpChanged) {
      this.mcpStartupByName = nextMcp;
    }
  }

  private upsertRealtimeSignal(
    signal: RealtimeSignal,
    isSame: (existing: RealtimeSignal) => boolean,
  ): void {
    const filtered = this.realtimeSignals.filter((existing) => !isSame(existing));
    this.realtimeSignals = [...filtered, signal].slice(-20);
  }

  private clearSafetyBufferingSignals(threadId: string | null, turnId?: string | null): boolean {
    const prevLen = this.realtimeSignals.length;
    this.realtimeSignals = this.realtimeSignals.filter((sig) => {
      if (sig.kind !== "safetyBuffering") return true;
      if (threadId !== null && sig.threadId !== threadId) return true;
      if (turnId !== undefined && turnId !== null && sig.turnId !== turnId) return true;
      return false;
    });
    return this.realtimeSignals.length !== prevLen;
  }

  private clearThreadLiveProgressOnTurnStart(threadId: string, newTurnId: string | null): boolean {
    let changed = this.clearSafetyBufferingSignals(threadId);
    const existingHooks = Object.hasOwn(this.hookRunsByThread, threadId)
      ? this.hookRunsByThread[threadId]
      : undefined;
    if (existingHooks && existingHooks.length > 0) {
      const kept = existingHooks.filter(
        (hook) =>
          hook.status === "running" ||
          (newTurnId !== null && hook.turnId === newTurnId),
      );
      if (kept.length !== existingHooks.length) {
        if (kept.length === 0) {
          const { [threadId]: _removed, ...rest } = this.hookRunsByThread;
          this.hookRunsByThread = rest;
        } else {
          this.hookRunsByThread = { ...this.hookRunsByThread, [threadId]: kept };
        }
        changed = true;
      }
    }
    const existingPlan = Object.hasOwn(this.turnPlanByThread, threadId)
      ? this.turnPlanByThread[threadId]
      : undefined;
    if (existingPlan && existingPlan.turnId !== (newTurnId ?? "")) {
      const { [threadId]: _removed, ...rest } = this.turnPlanByThread;
      this.turnPlanByThread = rest;
      changed = true;
    }
    return changed;
  }

  async refreshThreadGoal(threadId: string): Promise<void> {
    if (!threadId) return;
    const epochAtStart = this.engineEpoch;
    const seq = this.bumpGoalSeq(threadId);
    try {
      const res = await getThreadGoal(threadId);
      if (this.engineEpoch !== epochAtStart || this.goalSeqByThread.get(threadId) !== seq) return;
      if (!res.supported) {
        if (this.goalsSupported) {
          this.goalsSupported = false;
          this.bump();
        }
        return;
      }
      if (!this.goalsSupported) {
        this.goalsSupported = true;
      }
      const normalized = res.goal ? normalizeThreadGoal(res.goal) : null;
      if (normalized) {
        this.goalsByThread = {
          ...this.goalsByThread,
          [threadId]: normalized,
        };
        this.bump();
      } else if (Object.hasOwn(this.goalsByThread, threadId)) {
        const { [threadId]: _removed, ...rest } = this.goalsByThread;
        this.goalsByThread = rest;
        this.bump();
      }
    } catch {
      // Degrade silently so UI never crashes on transient goal RPC errors.
    }
  }

  async toggleThreadGoalStatus(threadId: string): Promise<void> {
    if (!threadId || this.goalMutationInFlight.has(threadId)) return;
    const current = Object.hasOwn(this.goalsByThread, threadId)
      ? this.goalsByThread[threadId]
      : undefined;
    if (!current) return;
    const nextStatus = current.status === "paused" ? "active" : "paused";
    const epochAtStart = this.engineEpoch;
    const seq = this.bumpGoalSeq(threadId);
    this.goalMutationInFlight.add(threadId);
    try {
      const updated = await setThreadGoal({ threadId, status: nextStatus });
      if (this.engineEpoch !== epochAtStart || this.goalSeqByThread.get(threadId) !== seq) return;
      const normalized = normalizeThreadGoal(updated);
      if (normalized && normalized.threadId === threadId) {
        this.goalsByThread = {
          ...this.goalsByThread,
          [normalized.threadId]: normalized,
        };
        this.bump();
      }
    } finally {
      this.goalMutationInFlight.delete(threadId);
    }
  }

  async clearThreadGoal(threadId: string): Promise<void> {
    if (!threadId || this.goalMutationInFlight.has(threadId)) return;
    const epochAtStart = this.engineEpoch;
    const seq = this.bumpGoalSeq(threadId);
    this.goalMutationInFlight.add(threadId);
    try {
      await clearThreadGoalRpc(threadId);
      if (this.engineEpoch !== epochAtStart || this.goalSeqByThread.get(threadId) !== seq) return;
      if (Object.hasOwn(this.goalsByThread, threadId)) {
        const { [threadId]: _removed, ...rest } = this.goalsByThread;
        this.goalsByThread = rest;
        this.bump();
      }
    } finally {
      this.goalMutationInFlight.delete(threadId);
    }
  }

  dismissTurnPlan(threadId: string): void {
    if (!threadId || !Object.hasOwn(this.turnPlanByThread, threadId)) return;
    const { [threadId]: _removed, ...rest } = this.turnPlanByThread;
    this.turnPlanByThread = rest;
    this.bump();
  }

  dismissHookRun(threadId: string, runId: string): void {
    const current = Object.hasOwn(this.hookRunsByThread, threadId)
      ? this.hookRunsByThread[threadId]
      : undefined;
    if (!current || current.length === 0) return;
    const next = current.filter((entry) => entry.id !== runId);
    if (next.length === current.length) return;
    if (next.length === 0) {
      const { [threadId]: _removed, ...rest } = this.hookRunsByThread;
      this.hookRunsByThread = rest;
    } else {
      this.hookRunsByThread = { ...this.hookRunsByThread, [threadId]: next };
    }
    this.bump();
  }

  dismissRealtimeSignal(signalId: string): void {
    const target = this.realtimeSignals.find((sig) => sig.id === signalId);
    if (!target) return;
    for (const key of warningDismissalKeys(target)) {
      this.dismissedWarningKeys.add(key);
    }
    pruneSetToMax(this.dismissedWarningKeys, 200);
    this.realtimeSignals = this.realtimeSignals.filter((sig) => sig.id !== signalId);
    this.bump();
  }

  recordConfigWarning(entry: ConfigWarningEntry, prepend = true): void {
    const summary = entry.summary.trim();
    if (!summary) return;
    const normalized: ConfigWarningEntry = {
      summary,
      details: entry.details ?? null,
      path: entry.path ?? null,
    };
    const deduped = this.configWarnings.filter(
      (item) =>
        !(
          item.summary === normalized.summary &&
          (item.details ?? null) === (normalized.details ?? null) &&
          (item.path ?? null) === (normalized.path ?? null)
        ),
    );
    this.configWarnings = prepend
      ? [normalized, ...deduped].slice(0, 20)
      : [...deduped, normalized].slice(-20);
    this.bump();
  }

  clearConfigWarningsMatching(predicate: (entry: ConfigWarningEntry) => boolean): void {
    const next = this.configWarnings.filter((entry) => !predicate(entry));
    if (next.length === this.configWarnings.length) return;
    this.configWarnings = next;
    this.bump();
  }

  dismissMcpStartupStatus(name: string, threadId?: string | null): void {
    if (!name) return;
    if (threadId !== undefined) {
      const key = `${threadId ?? ""}:${name}`;
      if (!Object.hasOwn(this.mcpStartupByName, key)) return;
      const nextMcp: Record<string, McpStartupStatusRecord> = Object.create(null);
      for (const [k, rec] of Object.entries(this.mcpStartupByName)) {
        if (k !== key) nextMcp[k] = rec;
      }
      this.mcpStartupByName = nextMcp;
      this.bump();
      return;
    }
    let changed = false;
    const nextMcp: Record<string, McpStartupStatusRecord> = Object.create(null);
    for (const [k, rec] of Object.entries(this.mcpStartupByName)) {
      if (rec.name === name && (rec.threadId === null || rec.threadId === this.threadId)) {
        changed = true;
      } else {
        nextMcp[k] = rec;
      }
    }
    if (!changed) return;
    this.mcpStartupByName = nextMcp;
    this.bump();
  }

  private upsertGuardianReview(record: GuardianReviewRecord): void {
    const existingList = this.guardianReviewsByThread[record.threadId] ?? [];
    const existingIndex = existingList.findIndex(
      (entry) => entry.reviewId === record.reviewId,
    );
    const nextList =
      existingIndex >= 0
        ? existingList.map((entry, idx) => (idx === existingIndex ? record : entry))
        : [...existingList, record];
    this.guardianReviewsByThread = {
      ...this.guardianReviewsByThread,
      [record.threadId]: nextList,
    };

    const auditIndex = this.guardianAuditLog.findIndex(
      (entry) =>
        entry.threadId === record.threadId && entry.reviewId === record.reviewId,
    );
    const nextAuditLog =
      auditIndex >= 0
        ? this.guardianAuditLog.map((entry, idx) => (idx === auditIndex ? record : entry))
        : [...this.guardianAuditLog, record];
    this.guardianAuditLog =
      nextAuditLog.length > 200 ? nextAuditLog.slice(-200) : nextAuditLog;
    this.bump();
  }

  private abortInProgressGuardianReviews(): void {
    const now = Date.now();
    let reviewsChanged = false;
    const nextByThread: Record<string, GuardianReviewRecord[]> = {};
    for (const [threadId, list] of Object.entries(this.guardianReviewsByThread)) {
      let listChanged = false;
      const nextList = list.map((entry) => {
        if (entry.status !== "inProgress") return entry;
        listChanged = true;
        reviewsChanged = true;
        return {
          ...entry,
          status: "aborted" as const,
          completedAtMs: now,
        };
      });
      nextByThread[threadId] = listChanged ? nextList : list;
    }
    if (reviewsChanged) {
      this.guardianReviewsByThread = nextByThread;
    }

    let auditChanged = false;
    const nextAudit = this.guardianAuditLog.map((entry) => {
      if (entry.status !== "inProgress") return entry;
      auditChanged = true;
      return {
        ...entry,
        status: "aborted" as const,
        completedAtMs: now,
      };
    });
    if (auditChanged) {
      this.guardianAuditLog = nextAudit;
    }
  }

  approveGuardianReview = async (
    threadId: string,
    record: GuardianReviewRecord,
  ): Promise<void> => {
    const epochAtStart = this.engineEpoch;
    await approveGuardianDeniedAction({
      threadId,
      event: buildGuardianEventPayload(record),
    });
    if (this.engineEpoch !== epochAtStart || this.connection !== "ready") {
      return;
    }
    if (!this.threads.some((t) => t.id === threadId)) {
      return;
    }
    const latest = this.guardianReviewsByThread[threadId]?.find(
      (entry) => entry.reviewId === record.reviewId,
    );
    if (!latest) {
      return;
    }
    const updated: GuardianReviewRecord = {
      ...latest,
      threadId: latest.threadId || threadId,
      status: latest.status && latest.status !== "denied" ? latest.status : "approved",
      overridden: true,
    };
    this.upsertGuardianReview(updated);
  };

  dismissGuardianWarning = (threadId: string, id: string): void => {
    const current = this.guardianWarningsByThread[threadId];
    if (!current || current.length === 0) return;
    const next = current.filter((entry) => entry.id !== id);
    if (next.length === current.length) return;
    if (next.length === 0) {
      const { [threadId]: _removed, ...rest } = this.guardianWarningsByThread;
      this.guardianWarningsByThread = rest;
    } else {
      this.guardianWarningsByThread = {
        ...this.guardianWarningsByThread,
        [threadId]: next,
      };
    }
    this.bump();
  };

  dismissGuardianReview = (threadId: string, reviewId: string): void => {
    const current = this.guardianReviewsByThread[threadId];
    if (!current || current.length === 0) return;
    const next = current.filter((entry) => entry.reviewId !== reviewId);
    if (next.length === current.length) return;
    if (next.length === 0) {
      const { [threadId]: _removed, ...rest } = this.guardianReviewsByThread;
      this.guardianReviewsByThread = rest;
    } else {
      this.guardianReviewsByThread = {
        ...this.guardianReviewsByThread,
        [threadId]: next,
      };
    }
    this.bump();
  };

  setRemoteControlStatus = (status: RemoteControlStatusReadResponse | null): void => {
    this.remoteControlStatus = status;
    this.bump();
  };

  setSandboxSetupInProgress = (mode: WindowsSandboxSetupMode): void => {
    this.sandboxSetupState = {
      inProgress: true,
      mode,
      success: null,
      error: null,
      completedSeq: this.sandboxSetupState?.completedSeq ?? 0,
    };
    this.bump();
  };

  clearSandboxSetupInProgress = (errorMessage?: string | null): void => {
    const prev = this.sandboxSetupState;
    if (!prev || !prev.inProgress) return;
    const normalizedError =
      typeof errorMessage === "string" && errorMessage.trim().length > 0
        ? errorMessage
        : null;
    this.sandboxSetupState = {
      ...prev,
      inProgress: false,
      success: normalizedError ? false : null,
      error: normalizedError,
      completedSeq: prev.completedSeq,
    };
    this.bump();
  };

  setConfigRequirements = (requirements: ConfigRequirements | null): void => {
    this.configRequirements = requirements;
    this.bump();
  };

  isThreadRunning(threadId: string | null): boolean {
    if (!threadId) return false;
    if (this.threadId === threadId) {
      return this.turnStatus === "inProgress" || this.activeTurnId !== null;
    }
    if (this.runningThreadIds.has(threadId)) return true;
    const thread = this.threads.find((entry) => entry.id === threadId);
    return thread?.status?.type === "active";
  }

  private clearTurnDispatchPending(threadId: string | null | undefined): boolean {
    if (!threadId) return false;
    let cleared = false;
    if (Object.hasOwn(this.turnDispatchPendingByThread, threadId)) {
      const { [threadId]: _removed, ...rest } = this.turnDispatchPendingByThread;
      this.turnDispatchPendingByThread = rest;
      cleared = true;
    }
    if (Object.hasOwn(this.turnDispatchStartedAtByThread, threadId)) {
      const { [threadId]: _removedStarted, ...restStarted } = this.turnDispatchStartedAtByThread;
      this.turnDispatchStartedAtByThread = restStarted;
      cleared = true;
    }
    return cleared;
  }

  setTurnDispatchPending(threadId: string, pending: boolean): void {
    if (typeof threadId !== "string" || !threadId) return;
    if (pending) {
      if (this.turnDispatchPendingByThread[threadId]) return;
      this.turnDispatchPendingByThread = {
        ...this.turnDispatchPendingByThread,
        [threadId]: true,
      };
      this.turnDispatchStartedAtByThread = {
        ...this.turnDispatchStartedAtByThread,
        [threadId]: Date.now(),
      };
      this.bump();
      return;
    }
    if (!this.clearTurnDispatchPending(threadId)) return;
    this.bump();
  }

  isTurnDispatchPending(threadId: string | null): boolean {
    return Boolean(threadId && this.turnDispatchPendingByThread[threadId]);
  }

  getTurnDispatchStartedAt(threadId: string | null): number | null {
    if (!threadId || !Object.hasOwn(this.turnDispatchStartedAtByThread, threadId)) return null;
    const value = this.turnDispatchStartedAtByThread[threadId];
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  private clearRollbackInFlight(threadId: string | null | undefined): boolean {
    if (!threadId || !Object.hasOwn(this.rollbackInFlightByThread, threadId)) return false;
    const { [threadId]: _removed, ...rest } = this.rollbackInFlightByThread;
    this.rollbackInFlightByThread = rest;
    return true;
  }

  setRollbackInFlight(threadId: string, inFlight: boolean): void {
    if (typeof threadId !== "string" || !threadId) return;
    if (inFlight) {
      if (this.rollbackInFlightByThread[threadId]) return;
      this.rollbackInFlightByThread = {
        ...this.rollbackInFlightByThread,
        [threadId]: true,
      };
      this.bump();
      return;
    }
    if (!this.clearRollbackInFlight(threadId)) return;
    this.bump();
  }

  isRollbackInFlight(threadId: string | null): boolean {
    return Boolean(threadId && this.rollbackInFlightByThread[threadId]);
  }

  private clearThreadCompletionSeq(threadId: string | null | undefined): boolean {
    if (!threadId) return false;
    let changed = false;
    if (Object.hasOwn(this.lastCompletedSeqByThread, threadId)) {
      const { [threadId]: _removed, ...rest } = this.lastCompletedSeqByThread;
      this.lastCompletedSeqByThread = rest;
      changed = true;
    }
    if (Object.hasOwn(this.lastCompletedStatusByThread, threadId)) {
      const { [threadId]: _removedStatus, ...restStatus } = this.lastCompletedStatusByThread;
      this.lastCompletedStatusByThread = restStatus;
      changed = true;
    }
    return changed;
  }

  private recordThreadCompletion(threadId: string | null, status = "completed"): number {
    this.completedTurnSeq += 1;
    if (threadId) {
      this.lastCompletedSeqByThread = {
        ...this.lastCompletedSeqByThread,
        [threadId]: this.completedTurnSeq,
      };
      this.lastCompletedStatusByThread = {
        ...this.lastCompletedStatusByThread,
        [threadId]: status,
      };
    }
    return this.completedTurnSeq;
  }

  getThreadCompletionSeq(threadId: string | null): number {
    if (!threadId) return 0;
    return this.lastCompletedSeqByThread[threadId] ?? 0;
  }

  getSubAgentMeta(threadId: string): SubAgentMeta | null {
    return Object.hasOwn(this.subAgentsById, threadId) ? this.subAgentsById[threadId] : null;
  }

  private clearLastTurnDiff(threadId: string): boolean {
    if (!threadId || !Object.hasOwn(this.lastTurnDiffByThread, threadId)) return false;
    const { [threadId]: _removed, ...rest } = this.lastTurnDiffByThread;
    this.lastTurnDiffByThread = rest;
    return true;
  }

  async applyThreadRollback(
    threadId: string,
    numTurns: number,
    beforeTurnId?: string | null,
  ): Promise<Thread> {
    if (typeof threadId !== "string" || !threadId.trim()) {
      throw new Error("A thread id is required to roll back.");
    }
    if (!Number.isInteger(numTurns) || numTurns < 1) {
      throw new Error("Rollback turn count must be a positive integer.");
    }
    if (this.isThreadRunning(threadId)) {
      throw new Error("Cannot roll back while a turn is running.");
    }
    if (this.isTurnDispatchPending(threadId)) {
      throw new Error("Cannot roll back while a turn is starting.");
    }
    if (this.isRollbackInFlight(threadId)) {
      throw new Error("A rollback is already in progress for this thread.");
    }

    const token = ++this.rollbackSeq;
    this.rollbackTokenByThread.set(threadId, token);
    this.setRollbackInFlight(threadId, true);

    try {
      const response = await rollbackThread({ threadId, numTurns, beforeTurnId });
      if (this.rollbackTokenByThread.get(threadId) !== token) {
        throw new Error("Engine connection reset during rollback.");
      }
      const updatedThread = response?.thread;
      if (!updatedThread || typeof updatedThread.id !== "string") {
        throw new Error("Engine did not return an updated thread after rollback.");
      }

      this.syncThreadAfterRollback(updatedThread, threadId);
      if (updatedThread.id !== threadId) {
        void cleanupReplacedRollbackThread(threadId, updatedThread.id);
      }
      return updatedThread;
    } finally {
      if (this.rollbackTokenByThread.get(threadId) === token) {
        this.rollbackTokenByThread.delete(threadId);
        this.setRollbackInFlight(threadId, false);
      }
    }
  }

  setModels(models: Model[]): void {
    this.models = Array.isArray(models) ? models : [];
    this.bump();
  }

  setRouterModels(models: RouterModel[]): void {
    this.routerModels = Array.isArray(models) ? models : [];
    this.bump();
  }

  setPermissionProfiles(profiles: PermissionProfileSummary[]): void {
    this.permissionProfiles = Array.isArray(profiles) ? profiles : [];
    this.bump();
  }

  setCollaborationMode(mode: ModeKind): void {
    if (this.collaborationMode === mode) return;
    this.collaborationMode = mode;
    this.bump();
  }

  setCollaborationModes(modes: CollaborationModeMask[]): void {
    const next = Array.isArray(modes) ? modes : [];
    if (this.collaborationModes.length === 0 && next.length === 0) return;
    this.collaborationModes = next;
    this.bump();
  }

  markCollaborationModeSent(
    threadId: string | null,
    mode: ModeKind,
    inWorkMode: boolean = getAppearanceSnapshot().interfaceMode === "work",
  ): void {
    if (!threadId) return;
    if (mode === "plan" || inWorkMode) {
      this.stickyCollaborationModeThreads.add(threadId);
    } else {
      this.stickyCollaborationModeThreads.delete(threadId);
    }
  }

  needsDefaultCollaborationModeReset(threadId: string | null): boolean {
    return Boolean(threadId && this.stickyCollaborationModeThreads.has(threadId));
  }

  hasPendingServerRequestForThread(threadId: string | null): boolean {
    return this.serverRequests.some(
      (req) => req.threadId === null || (threadId !== null && req.threadId === threadId),
    );
  }

  getThreadMemoryMode(threadId: string | null = this.threadId): ThreadMemoryMode {
    if (!threadId) return "enabled";
    return this.memoryModeByThread.get(threadId) ?? "enabled";
  }

  setThreadMemoryModeState(threadId: string, mode: ThreadMemoryMode): void {
    if (!threadId) return;
    const known = this.threadId === threadId || this.threads.some((t) => t.id === threadId);
    if (!known) return;
    if (this.memoryModeByThread.get(threadId) === mode) return;
    this.memoryModeByThread.set(threadId, mode);
    this.bump();
  }

  setEngine(engine: EngineInfo | null): void {
    this.engine = engine;
    this.bump();
  }

  setPythonRuntime(pythonRuntime: PythonRuntimeStatus | null): void {
    if (!this.engine) return;
    this.engine = { ...this.engine, pythonRuntime };
    this.bump();
  }

  setEnginePythonRuntime(status: PythonRuntimeStatus): void {
    if (!this.engine) return;
    this.engine = { ...this.engine, pythonRuntime: status };
    this.bump("all");
  }

  setProvider(provider: EngineProvider | null): void {
    const next = provider && typeof provider.id === "string" ? provider : null;
    if (
      this.provider?.id === next?.id &&
      this.provider?.name === next?.name &&
      this.provider?.model === next?.model &&
      this.provider?.contextLength === next?.contextLength &&
      this.provider?.contextFromEnv === next?.contextFromEnv &&
      this.provider?.autoCompactPercent === next?.autoCompactPercent
    ) {
      return;
    }
    this.provider = next;
    this.bump();
  }

  /**
   * Replaces the transcript with the authoritative items of a resumed thread.
   *
   * `turns` arrives either as a newest-first page from `thread/resume` or as
   * the ascending history from `thread/read`. Ordering is sorted ascending by
   * `startedAt` when every turn has a finite timestamp; when some timestamps
   * are missing, the list is reversed only when the present timestamps (or an
   * `inProgress` turn at index 0) indicate newest-first order, otherwise the
   * caller's order is preserved. Items in finished turns are inserted as
   * completed, while items in a trailing `inProgress` turn retain open state
   * according to their raw status/type so live deltas are not dropped.
   */
  hydrateItems(turns: unknown[]): void {
    this.resetTranscript();
    this.setUsageInternal(this.threadId ? (this.threadUsageById.get(this.threadId) ?? null) : null);
    this.turnStatus = "idle";
    this.activeTurnId = null;
    this.turnStartedAt = null;

    const list = Array.isArray(turns) ? turns : [];
    const startedAt = (turn: unknown): number => {
      const value = (turn as { startedAt?: unknown } | null)?.startedAt;
      return typeof value === "number" && Number.isFinite(value) ? value : Number.NaN;
    };
    let ordered: unknown[];
    if (list.every((turn) => !Number.isNaN(startedAt(turn)))) {
      ordered = [...list].sort((a, b) => startedAt(a) - startedAt(b));
    } else {
      const timestamps = list
        .map((turn) => startedAt(turn))
        .filter((value) => !Number.isNaN(value));
      if (timestamps.length >= 2 && timestamps[0] > timestamps[timestamps.length - 1]) {
        ordered = [...list].reverse();
      } else if (
        (timestamps.length < 2 || timestamps[0] === timestamps[timestamps.length - 1]) &&
        list.length > 1 &&
        (list[0] as { status?: unknown } | null)?.status === "inProgress" &&
        (list[list.length - 1] as { status?: unknown } | null)?.status !== "inProgress"
      ) {
        ordered = [...list].reverse();
      } else {
        ordered = list;
      }
    }

    const last = ordered[ordered.length - 1] as
      | { id?: unknown; status?: unknown; startedAt?: unknown }
      | undefined;
    const lastIsInProgress = last?.status === "inProgress";

    for (let i = 0; i < ordered.length; i++) {
      const turn = ordered[i];
      const turnId = (turn as { id?: unknown } | null)?.id;
      const duration = (turn as { durationMs?: unknown } | null)?.durationMs;
      if (typeof turnId === "string" && typeof duration === "number" && duration >= 0) {
        this.turnDurations = { ...this.turnDurations, [turnId]: duration };
      }
      const items = (turn as { items?: unknown } | null)?.items;
      if (!Array.isArray(items)) continue;
      const isInActiveTurn = lastIsInProgress && i === ordered.length - 1;
      for (const item of items) {
        const typed = item as { id?: unknown; type?: unknown } | null;
        if (!typed || typeof typed.id !== "string") continue;
        this.upsert(
          typed.id,
          typeof typed.type === "string" ? typed.type : "unknown",
          item,
          isHydratedItemCompleted(item, isInActiveTurn),
          typeof turnId === "string" && turnId.length > 0 ? turnId : undefined,
        );
      }
    }

    // A turn that was still running when the previous client went away stays
    // in progress: keep Stop working and the composer locked until it ends.
    if (lastIsInProgress) {
      this.turnStatus = "inProgress";
      this.activeTurnId = typeof last?.id === "string" ? last.id : null;
      // Turn timestamps are in seconds; fall back to "now" so the live timer
      // never starts from an unrelated epoch.
      const started =
        typeof last?.startedAt === "number" && Number.isFinite(last.startedAt)
          ? last.startedAt * 1000
          : Date.now();
      this.turnStartedAt = started > 0 ? started : Date.now();
    }
    if (this.threadId) {
      if (this.turnStatus === "inProgress") {
        this.runningThreadIds.add(this.threadId);
      } else {
        this.runningThreadIds.delete(this.threadId);
      }
    }
    this.bump();
  }

  private setUsageInternal(usage: ThreadTokenUsage | null): void {
    this.usage = usage;
  }

  markDead(message: string): void {
    this.engineEpoch += 1;
    this.connection = "dead";
    this.degradedReason = null;
    this.errorText = message;
    this.turnStatus = "idle";
    this.activeTurnId = null;
    this.turnStartedAt = null;
    this.quotaExhausted = false;
    this.rateLimitResetAt = null;
    this.threadsLoading = false;
    // A dead engine can never receive an answer; never leave a modal that
    // looks actionable.
    this.serverRequests = [];
    this.fileChangesByItem.clear();
    this.lastTurnDiffByThread = {};
    this.turnDispatchPendingByThread = {};
    this.turnDispatchStartedAtByThread = {};
    this.rollbackInFlightByThread = {};
    this.lastCompletedSeqByThread = {};
    this.lastCompletedStatusByThread = {};
    this.runningThreadIds.clear();
    this.rollbackTokenByThread.clear();
    this.goalSeqByThread.clear();
    this.goalMutationInFlight.clear();
    this.configWarnings = [];
    this.externalImportStatus = {};
    this.remoteControlStatus = null;
    this.clearSafetyBufferingSignals(null);
    this.abortLiveProgressOnEngineDisconnect();
    this.abortInProgressGuardianReviews();
    if (this.sandboxSetupState?.inProgress) {
      this.sandboxSetupState = {
        ...this.sandboxSetupState,
        inProgress: false,
        success: false,
        error: this.sandboxSetupState.error ?? (message || "Engine disconnected"),
        completedSeq: (this.sandboxSetupState.completedSeq ?? 0) + 1,
      };
    }
    this.subAgentsRevision += 1;
    this.bump();
  }

  markStarting(): void {
    this.engineEpoch += 1;
    this.connection = "starting";
    this.degradedReason = null;
    this.errorText = "";
    this.turnStatus = "idle";
    this.activeTurnId = null;
    this.turnStartedAt = null;
    this.lastCompletedTurn = null;
    this.lastTurnDiffByThread = {};
    this.turnDispatchPendingByThread = {};
    this.turnDispatchStartedAtByThread = {};
    this.rollbackInFlightByThread = {};
    this.lastCompletedSeqByThread = {};
    this.lastCompletedStatusByThread = {};
    this.runningThreadIds.clear();
    this.rollbackTokenByThread.clear();
    this.goalSeqByThread.clear();
    this.goalMutationInFlight.clear();
    this.quotaExhausted = false;
    this.rateLimitResetAt = null;
    this.serverRequests = [];
    this.fileChangesByItem.clear();
    this.backgroundThreadIds.clear();
    this.routerModels = [];
    this.models = [];
    this.provider = null;
    this.model = null;
    this.collaborationMode = "default";
    this.collaborationModes = [];
    this.memoryModeByThread.clear();
    this.threadUsageById.clear();
    this.stickyCollaborationModeThreads.clear();
    this.configWarnings = [];
    this.externalImportStatus = {};
    this.guardianReviewsByThread = {};
    this.guardianAuditLog = [];
    this.guardianWarningsByThread = {};
    this.worldWritableWarning = null;
    this.sandboxSetupState = null;
    this.remoteControlStatus = null;
    this.configRequirements = null;
    this.turnPlanByThread = {};
    this.goalsByThread = {};
    this.goalsSupported = true;
    this.hookRunsByThread = {};
    this.mcpStartupByName = {};
    this.realtimeSignals = [];
    this.subAgentsById = {};
    this.subAgentsRevision += 1;
    this.skillsRevision = 0;
    this.dismissedWarningKeys.clear();
    this.setUsageInternal(null);
    this.bump();
  }

  /** Text a non-chat surface (e.g. Plugins "Try now") wants placed in the composer. */
  composerSeed: { text: string; nonce: number } | null = null;

  seedComposer(text: string): void {
    this.composerSeed = { text, nonce: (this.composerSeed?.nonce ?? 0) + 1 };
    this.bump();
  }

  pushError(message: string): void {
    this.errorText = message;
    if (QUOTA_RE.test(message)) {
      this.quotaExhausted = true;
    }
    this.bump();
  }

  clearError(): void {
    this.errorText = "";
    this.quotaExhausted = false;
    this.bump();
  }

  dismissQuota(): void {
    this.quotaExhausted = false;
    this.errorText = "";
    this.bump();
  }

  resolveServerRequest(id: number | string): void {
    this.serverRequests = this.serverRequests.filter(
      (req) => !(typeof req.id === typeof id && req.id === id),
    );
    this.bump();
  }

  handleMessage = (msg: JsonRpcMessage): void => {
    if (msg.method === "__engine/exited") {
      const exitParams =
        msg.params && typeof msg.params === "object"
          ? (msg.params as { code?: unknown; stderrTail?: unknown })
          : {};
      const exitCode = typeof exitParams.code === "number" ? exitParams.code : null;
      const stderrTail = Array.isArray(exitParams.stderrTail)
        ? exitParams.stderrTail.filter(
            (line): line is string => typeof line === "string" && line.trim().length > 0,
          )
        : [];
      const lastStderrLine = stderrTail.length > 0 ? stderrTail[stderrTail.length - 1].trim() : "";
      const diagnostic =
        exitCode !== null && lastStderrLine
          ? `Engine process exited (code ${exitCode}): ${lastStderrLine}`
          : exitCode !== null
            ? `Engine process exited (code ${exitCode}).`
            : lastStderrLine
              ? `Engine process exited: ${lastStderrLine}`
              : "Engine process exited.";
      this.markDead(diagnostic);
      emitTerminalDisconnected();
      return;
    }

    if (msg.method === "__engine/degraded") {
      const degradedParams =
        msg.params && typeof msg.params === "object"
          ? (msg.params as { message?: unknown; reason?: unknown })
          : {};
      const detail =
        typeof degradedParams.message === "string" && degradedParams.message.trim()
          ? degradedParams.message.trim()
          : typeof degradedParams.reason === "string" && degradedParams.reason.trim()
            ? degradedParams.reason.trim()
            : "Engine connection degraded; continuing with reduced reliability.";
      this.connection = "degraded";
      this.degradedReason = detail;
      this.pushError(detail);
      return;
    }

    // Server-initiated request: must be answered by a person.
    if (msg.method && msg.id !== undefined) {
      if (UNSUPPORTED_SERVER_REQUEST_METHODS.has(msg.method)) {
        try {
          void rpcRespondError(
            msg.id,
            -32601,
            `Unsupported desktop client request: ${msg.method}`,
          ).catch(() => undefined);
        } catch {
          // Guard against non-Tauri environments (e.g. Node unit tests).
        }
        return;
      }
      const reqId = msg.id;
      const reqParams: any = msg.params ?? {};
      const rawThreadId =
        typeof reqParams?.threadId === "string" && reqParams.threadId
          ? reqParams.threadId
          : typeof reqParams?.conversationId === "string" && reqParams.conversationId
            ? reqParams.conversationId
            : null;
      const reqThreadId =
        rawThreadId ?? (this.turnStatus === "inProgress" ? this.threadId : null);
      if (!this.serverRequests.some((req) => typeof req.id === typeof reqId && req.id === reqId)) {
        this.serverRequests = [
          ...this.serverRequests,
          { id: reqId, method: msg.method, params: reqParams, threadId: reqThreadId },
        ];
        this.bump();
      }
      return;
    }

    if (!msg.method) return; // response envelopes are resolved by invoke()

    const params: any = msg.params ?? {};
    const method = msg.method;

    // Global request/rate-limit notifications apply regardless of active thread.
    if (method === "serverRequest/resolved") {
      const reqId = params.requestId;
      if (typeof reqId === "string" || typeof reqId === "number") {
        const prevLength = this.serverRequests.length;
        this.serverRequests = this.serverRequests.filter(
          (req) => !(typeof req.id === typeof reqId && req.id === reqId),
        );
        if (this.serverRequests.length !== prevLength) {
          this.bump();
        }
      }
      return;
    }

    if (method === "account/rateLimits/updated") {
      const rl = params.rateLimits;
      if (rl && typeof rl === "object") {
        const windows: Array<{ window: any; exhausted: boolean }> = [];
        if (rl.primary && typeof rl.primary === "object") {
          windows.push({
            window: rl.primary,
            exhausted: typeof rl.primary.usedPercent === "number" && rl.primary.usedPercent >= 100,
          });
        }
        if (rl.secondary && typeof rl.secondary === "object") {
          windows.push({
            window: rl.secondary,
            exhausted:
              typeof rl.secondary.usedPercent === "number" && rl.secondary.usedPercent >= 100,
          });
        }
        if (rl.individualLimit && typeof rl.individualLimit === "object") {
          windows.push({
            window: rl.individualLimit,
            exhausted:
              typeof rl.individualLimit.remainingPercent === "number" &&
              rl.individualLimit.remainingPercent <= 0,
          });
        }
        if (windows.length > 0) {
          const validReset = (w: any): number | null => {
            const r = w?.resetsAt;
            return typeof r === "number" && Number.isFinite(r) && r > 0 ? r : null;
          };
          let nextReset: number | null = null;
          for (const entry of windows) {
            if (entry.exhausted) {
              const r = validReset(entry.window);
              if (r !== null) {
                nextReset = r;
                break;
              }
            }
          }
          if (nextReset === null) {
            for (const entry of windows) {
              const r = validReset(entry.window);
              if (r !== null) {
                nextReset = r;
                break;
              }
            }
          }
          if (this.rateLimitResetAt !== nextReset) {
            this.rateLimitResetAt = nextReset;
            this.bump();
          }
        }
      }
      return;
    }

    if (method === "command/exec/outputDelta") {
      if (
        typeof params.processId === "string" &&
        typeof params.deltaBase64 === "string"
      ) {
        emitTerminalOutputDelta(params as CommandExecOutputDeltaNotification);
      }
      return;
    }

    if (method === "fs/changed") {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("codex:fs-changed", { detail: params }));
      }
      return;
    }

    if (method === "mcpServer/oauthLogin/completed") {
      if (typeof globalThis.window?.dispatchEvent === "function") {
        globalThis.window.dispatchEvent(
          new CustomEvent("codex:mcp-oauth-completed", { detail: params }),
        );
      }
      this.bump("all");
      return;
    }

    if (method === "app/list/updated") {
      this.bump("all");
      return;
    }

    if (method === "configWarning") {
      const summary = typeof params.summary === "string" ? params.summary.trim() : "";
      if (summary) {
        this.recordConfigWarning(
          {
            summary,
            details: typeof params.details === "string" ? params.details : null,
            path: typeof params.path === "string" ? params.path : null,
          },
          true,
        );
      }
      return;
    }

    if (method === "deprecationNotice") {
      const summary = typeof params.summary === "string" ? params.summary.trim() : "";
      if (summary) {
        this.recordConfigWarning(
          {
            summary,
            details: typeof params.details === "string" ? params.details : null,
          },
          false,
        );
      }
      return;
    }

    if (method === "externalAgentConfig/import/progress") {
      const importId = typeof params.importId === "string" ? params.importId.trim() : "";
      if (importId) {
        const prev = Object.hasOwn(this.externalImportStatus, importId)
          ? this.externalImportStatus[importId]
          : undefined;
        if (prev?.status !== "completed") {
          const incoming = Array.isArray(params.itemTypeResults)
            ? (params.itemTypeResults as ExternalAgentConfigImportTypeResult[])
            : [];
          const merged = [...(prev?.results ?? [])];
          for (const entry of incoming) {
            if (!entry || typeof entry !== "object") continue;
            const existingIdx = merged.findIndex((item) => item.itemType === entry.itemType);
            if (existingIdx >= 0) {
              merged[existingIdx] = entry;
            } else {
              merged.push(entry);
            }
          }
          this.externalImportStatus = {
            ...this.externalImportStatus,
            [importId]: {
              status: "inProgress",
              results: merged,
            },
          };
          this.bump();
        }
      }
      return;
    }

    if (method === "externalAgentConfig/import/completed") {
      const importId = typeof params.importId === "string" ? params.importId.trim() : "";
      if (importId) {
        const prev = Object.hasOwn(this.externalImportStatus, importId)
          ? this.externalImportStatus[importId]
          : undefined;
        const results = Array.isArray(params.itemTypeResults)
          ? (params.itemTypeResults as ExternalAgentConfigImportTypeResult[])
          : (prev?.results ?? []);
        this.externalImportStatus = {
          ...this.externalImportStatus,
          [importId]: {
            status: "completed",
            results,
          },
        };
        this.bump();
      }
      return;
    }

    if (method === "item/autoApprovalReview/started") {
      const payload = params as ItemGuardianApprovalReviewStartedNotification;
      if (
        payload &&
        typeof payload.threadId === "string" &&
        typeof payload.reviewId === "string" &&
        payload.review
      ) {
        const record: GuardianReviewRecord = {
          reviewId: payload.reviewId,
          threadId: payload.threadId,
          turnId: typeof payload.turnId === "string" ? payload.turnId : "",
          targetItemId:
            typeof payload.targetItemId === "string" ? payload.targetItemId : null,
          startedAtMs:
            typeof payload.startedAtMs === "number" ? payload.startedAtMs : Date.now(),
          completedAtMs: null,
          status: payload.review.status,
          riskLevel: payload.review.riskLevel ?? null,
          userAuthorization: payload.review.userAuthorization ?? null,
          rationale: payload.review.rationale ?? null,
          decisionSource: null,
          action: payload.action,
        };
        this.upsertGuardianReview(record);
      }
      return;
    }

    if (method === "item/autoApprovalReview/completed") {
      const payload = params as ItemGuardianApprovalReviewCompletedNotification;
      if (
        payload &&
        typeof payload.threadId === "string" &&
        typeof payload.reviewId === "string" &&
        payload.review
      ) {
        const existingThreadList = this.guardianReviewsByThread[payload.threadId] ?? [];
        const existing =
          existingThreadList.find((entry) => entry.reviewId === payload.reviewId) ??
          this.guardianAuditLog.find(
            (entry) =>
              entry.threadId === payload.threadId && entry.reviewId === payload.reviewId,
          );
        const record: GuardianReviewRecord = {
          reviewId: payload.reviewId,
          threadId: payload.threadId,
          turnId:
            typeof payload.turnId === "string"
              ? payload.turnId
              : (existing?.turnId ?? ""),
          targetItemId:
            payload.targetItemId !== undefined
              ? payload.targetItemId
              : (existing?.targetItemId ?? null),
          startedAtMs:
            typeof payload.startedAtMs === "number"
              ? payload.startedAtMs
              : (existing?.startedAtMs ?? Date.now()),
          completedAtMs:
            typeof payload.completedAtMs === "number"
              ? payload.completedAtMs
              : Date.now(),
          status: payload.review.status,
          riskLevel: payload.review.riskLevel ?? existing?.riskLevel ?? null,
          userAuthorization:
            payload.review.userAuthorization ?? existing?.userAuthorization ?? null,
          rationale: payload.review.rationale ?? existing?.rationale ?? null,
          decisionSource: payload.decisionSource ?? existing?.decisionSource ?? null,
          action: payload.action ?? existing?.action,
          overridden: existing?.overridden,
        };
        this.upsertGuardianReview(record);
      }
      return;
    }

    if (method === "guardianWarning") {
      const payload = params as GuardianWarningNotification;
      if (
        payload &&
        typeof payload.threadId === "string" &&
        typeof payload.message === "string"
      ) {
        const id =
          typeof params.id === "string" && params.id
            ? params.id
            : `${payload.threadId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const warning: GuardianWarningRecord = {
          id,
          threadId: payload.threadId,
          message: payload.message,
          receivedAtMs: Date.now(),
        };
        const current = this.guardianWarningsByThread[payload.threadId] ?? [];
        this.guardianWarningsByThread = {
          ...this.guardianWarningsByThread,
          [payload.threadId]: [...current, warning],
        };
        this.bump();
      }
      return;
    }

    if (method === "windowsSandbox/setupCompleted") {
      const payload = params as WindowsSandboxSetupCompletedNotification;
      if (payload && typeof payload.mode === "string") {
        this.sandboxSetupState = {
          inProgress: false,
          mode: payload.mode,
          success: Boolean(payload.success),
          error: typeof payload.error === "string" ? payload.error : null,
          completedSeq: (this.sandboxSetupState?.completedSeq ?? 0) + 1,
        };
        this.bump();
      }
      return;
    }

    if (method === "windows/worldWritableWarning") {
      const payload = params as WindowsWorldWritableWarningNotification;
      if (payload && Array.isArray(payload.samplePaths)) {
        this.worldWritableWarning = {
          samplePaths: payload.samplePaths.filter(
            (entry): entry is string => typeof entry === "string",
          ),
          extraCount: typeof payload.extraCount === "number" ? payload.extraCount : 0,
          failedScan: Boolean(payload.failedScan),
        };
        this.bump();
      }
      return;
    }

    if (method === "remoteControl/status/changed") {
      const payload = params as RemoteControlStatusChangedNotification;
      if (
        payload &&
        typeof payload.status === "string" &&
        typeof payload.serverName === "string"
      ) {
        this.remoteControlStatus = {
          status: payload.status,
          serverName: payload.serverName,
          installationId:
            typeof payload.installationId === "string" ? payload.installationId : "",
          environmentId:
            typeof payload.environmentId === "string" ? payload.environmentId : null,
        };
        this.bump();
      }
      return;
    }

    // Item, turn, usage and settings events belong to exactly one thread. A
    // turn still running in another thread must never append to the open
    // transcript (the authoritative copy is refetched on resume).
    const eventThreadId =
      typeof params.threadId === "string" && params.threadId ? params.threadId : null;

    if (method === "thread/goal/updated") {
      const goal = normalizeThreadGoal(params.goal);
      if (goal) {
        this.bumpGoalSeq(goal.threadId);
        this.goalsByThread = {
          ...this.goalsByThread,
          [goal.threadId]: goal,
        };
        this.bump();
      }
      return;
    }

    if (method === "thread/goal/cleared") {
      const targetId =
        typeof params.threadId === "string" && params.threadId.trim()
          ? params.threadId.trim()
          : null;
      if (targetId) {
        this.bumpGoalSeq(targetId);
        if (Object.hasOwn(this.goalsByThread, targetId)) {
          const { [targetId]: _removed, ...rest } = this.goalsByThread;
          this.goalsByThread = rest;
          this.bump();
        }
      }
      return;
    }

    if (method === "turn/plan/updated") {
      const plan = normalizeTurnPlanNotification(params, this.threadId);
      if (plan) {
        if (plan.plan.length === 0) {
          if (Object.hasOwn(this.turnPlanByThread, plan.threadId)) {
            const { [plan.threadId]: _removedPlan, ...restPlans } = this.turnPlanByThread;
            this.turnPlanByThread = restPlans;
            this.bump();
          }
        } else {
          this.turnPlanByThread = {
            ...this.turnPlanByThread,
            [plan.threadId]: plan,
          };
          this.bump();
        }
      }
      return;
    }

    if (method === "hook/started" || method === "hook/completed") {
      const run = normalizeHookRunNotification(params, this.threadId);
      if (run) {
        const current = Object.hasOwn(this.hookRunsByThread, run.threadId)
          ? this.hookRunsByThread[run.threadId]
          : [];
        const idx = current.findIndex((entry) => entry.id === run.id);
        const next =
          idx >= 0
            ? current.map((entry, i) => (i === idx ? run : entry))
            : [...current, run].slice(-12);
        this.hookRunsByThread = {
          ...this.hookRunsByThread,
          [run.threadId]: next,
        };
        this.bump();
      }
      return;
    }

    if (method === "mcpServer/startupStatus/updated") {
      if (eventThreadId !== null && this.backgroundThreadIds.has(eventThreadId)) {
        return;
      }
      const rec = normalizeMcpStartupStatus(params);
      if (rec) {
        if (rec.threadId !== null && this.backgroundThreadIds.has(rec.threadId)) {
          return;
        }
        const key = `${rec.threadId ?? ""}:${rec.name}`;
        if (isActionableMcpStartupStatus(rec)) {
          this.mcpStartupByName = {
            ...this.mcpStartupByName,
            [key]: rec,
          };
          this.bump();
        } else if (Object.hasOwn(this.mcpStartupByName, key)) {
          const nextMcp: Record<string, McpStartupStatusRecord> = Object.create(null);
          for (const [k, existing] of Object.entries(this.mcpStartupByName)) {
            if (k !== key) nextMcp[k] = existing;
          }
          this.mcpStartupByName = nextMcp;
          this.bump();
        }
      }
      return;
    }

    if (method === "model/rerouted") {
      if (eventThreadId !== null && this.backgroundThreadIds.has(eventThreadId)) {
        return;
      }
      const fromModel =
        typeof params.fromModel === "string" ? stripControlChars(params.fromModel).trim() : "";
      const toModel =
        typeof params.toModel === "string" ? stripControlChars(params.toModel).trim() : "";
      if (fromModel || toModel) {
        const turnId =
          typeof params.turnId === "string" && params.turnId.trim() ? params.turnId.trim() : null;
        const signalThreadId = eventThreadId ?? this.threadId;
        const title = `Model rerouted: ${fromModel || "unknown"} → ${toModel || "unknown"}`;
        const detail = formatModelRerouteReason(
          typeof params.reason === "string" ? params.reason : null,
        );
        const id = `reroute:${signalThreadId ?? ""}:${turnId ?? ""}:${toModel}`;
        this.upsertRealtimeSignal(
          {
            id,
            kind: "modelRerouted",
            threadId: signalThreadId,
            turnId,
            title,
            detail,
            tone: "warning",
            createdAt: Date.now(),
          },
          (existing) => existing.id === id,
        );
        this.bump();
      }
      return;
    }

    if (method === "model/safetyBuffering/updated") {
      if (eventThreadId !== null && this.backgroundThreadIds.has(eventThreadId)) {
        return;
      }
      const signalThreadId = eventThreadId ?? this.threadId;
      const turnId =
        typeof params.turnId === "string" && params.turnId.trim() ? params.turnId.trim() : null;
      const key = `safety:${signalThreadId ?? ""}:${turnId ?? ""}`;
      if (params.showBufferingUi === true) {
        const modelName =
          typeof params.model === "string" && params.model.trim()
            ? stripControlChars(params.model).trim()
            : "model";
        const reasons = Array.isArray(params.reasons)
          ? params.reasons
              .filter((r: unknown): r is string => typeof r === "string")
              .map((r: string) => stripControlChars(r).trim())
              .filter(Boolean)
          : [];
        const fasterModel =
          typeof params.fasterModel === "string" && params.fasterModel.trim()
            ? stripControlChars(params.fasterModel).trim()
            : null;
        const detailParts: string[] = [];
        if (reasons.length > 0) detailParts.push(reasons.join(", "));
        if (fasterModel) detailParts.push(`Faster option: ${fasterModel}`);
        this.upsertRealtimeSignal(
          {
            id: key,
            kind: "safetyBuffering",
            threadId: signalThreadId,
            turnId,
            title: `Safety check in progress (${modelName})`,
            detail: detailParts.length > 0 ? detailParts.join(" · ") : null,
            tone: "info",
            createdAt: Date.now(),
          },
          (existing) => existing.id === key,
        );
        this.bump();
      } else if (params.showBufferingUi === false) {
        const prevLen = this.realtimeSignals.length;
        this.realtimeSignals = this.realtimeSignals.filter(
          (sig) =>
            !(
              sig.kind === "safetyBuffering" &&
              (sig.id === key ||
                (sig.threadId === signalThreadId && (turnId === null || sig.turnId === turnId)))
            ),
        );
        if (this.realtimeSignals.length !== prevLen) {
          this.bump();
        }
      }
      return;
    }

    if (method === "warning") {
      if (eventThreadId !== null && this.backgroundThreadIds.has(eventThreadId)) {
        return;
      }
      const rawMessage = typeof params.message === "string" ? stripControlChars(params.message).trim() : "";
      if (rawMessage && isConfigStartupWarningMessage(rawMessage, this.configWarnings)) {
        this.recordConfigWarning({ summary: rawMessage, details: null, path: null }, true);
        return;
      }
      const signal = normalizeEngineWarningSignal({
        message: params.message,
        threadId: eventThreadId,
        hasCustomProvider: Boolean(this.provider),
      });
      if (!signal) {
        return;
      }
      if (warningDismissalKeys(signal).some((key) => this.dismissedWarningKeys.has(key))) {
        return;
      }
      this.upsertRealtimeSignal(
        signal,
        (existing) =>
          existing.kind === "warning" &&
          existing.threadId === eventThreadId &&
          existing.title === signal.title,
      );
      this.bump();
      return;
    }

    if (method === "thread/compacted") {
      if (eventThreadId !== null && this.backgroundThreadIds.has(eventThreadId)) {
        return;
      }
      const turnId =
        typeof params.turnId === "string" && params.turnId.trim() ? params.turnId.trim() : null;
      const id = `compacted:${eventThreadId ?? ""}:${turnId ?? ""}`;
      this.upsertRealtimeSignal(
        {
          id,
          kind: "contextCompacted",
          threadId: eventThreadId,
          turnId,
          title: "Context compacted",
          detail: "Earlier conversation turns were summarized to free context window.",
          tone: "info",
          createdAt: Date.now(),
        },
        (existing) =>
          existing.kind === "contextCompacted" &&
          existing.threadId === eventThreadId &&
          existing.turnId === turnId,
      );
      this.bump();
      return;
    }

    const foreignThread =
      eventThreadId !== null && eventThreadId !== this.threadId;
    const transcriptScoped =
      method.startsWith("item/") ||
      method.startsWith("turn/") ||
      method === "error" ||
      method === "thread/tokenUsage/updated" ||
      method === "thread/settings/updated";

    if (method === "item/fileChange/patchUpdated") {
      const itemId = typeof params.itemId === "string" ? params.itemId : "";
      const turnId =
        typeof params.turnId === "string" && params.turnId.length > 0 ? params.turnId : undefined;
      const existing = !foreignThread && itemId ? this.byId.get(itemId) : undefined;
      if (existing?.completed && !this.canReopenForLiveUpdate(existing, turnId)) return;
      const recorded =
        itemId && Array.isArray(params.changes)
          ? this.recordFileChanges(eventThreadId ?? this.threadId, itemId, params.changes)
          : false;
      if (foreignThread) {
        if (recorded) this.bump();
        return;
      }
    }

    if (
      (method === "item/started" || method === "item/completed") &&
      params.item?.type === "fileChange" &&
      Array.isArray(params.item?.changes) &&
      params.item.changes.length > 0
    ) {
      const itemId = typeof params.item.id === "string" ? params.item.id : "";
      const existing = !foreignThread && itemId ? this.byId.get(itemId) : undefined;
      if (!(method === "item/started" && existing?.completed)) {
        const recorded = this.recordFileChanges(
          eventThreadId ?? this.threadId,
          params.item.id,
          params.item.changes,
        );
        if (foreignThread) {
          if (recorded) this.bump();
          return;
        }
      }
    }

    if (method === "turn/diff/updated") {
      const notif = params as Partial<TurnDiffUpdatedNotification>;
      const targetThreadId =
        typeof notif.threadId === "string" && notif.threadId
          ? notif.threadId
          : this.threadId;
      const turnId = typeof notif.turnId === "string" ? notif.turnId : "";
      const diff = typeof notif.diff === "string" ? notif.diff : null;
      if (targetThreadId && diff !== null) {
        this.lastTurnDiffByThread = upsertRecordBounded(
          this.lastTurnDiffByThread,
          targetThreadId,
          { turnId, diff },
          20,
        );
        this.bump();
      }
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      const msgThreadId = eventThreadId ?? this.threadId;
      if (msgThreadId && params.tokenUsage && typeof params.tokenUsage === "object") {
        this.threadUsageById.delete(msgThreadId);
        this.threadUsageById.set(msgThreadId, params.tokenUsage);
        pruneMapToMax(this.threadUsageById, 100);
      }
      if (foreignThread) return;
    }

    if (foreignThread && transcriptScoped) {
      if (eventThreadId !== null) {
        if (method === "turn/started") {
          const wasRunning = this.runningThreadIds.has(eventThreadId);
          this.runningThreadIds.add(eventThreadId);
          const prunedRequests = this.pruneThreadRequests(eventThreadId);
          const prunedPatches = this.pruneFileChanges(eventThreadId);
          const clearedDispatch = this.clearTurnDispatchPending(eventThreadId);
          const newTurnId =
            typeof params.turn?.id === "string" && params.turn.id ? params.turn.id : null;
          const clearedLive = this.clearThreadLiveProgressOnTurnStart(eventThreadId, newTurnId);
          if (!wasRunning || prunedRequests || prunedPatches || clearedDispatch || clearedLive) {
            this.bump();
          }
        } else if (method === "turn/completed") {
          const isKnownSubAgent = Object.hasOwn(this.subAgentsById, eventThreadId);
          this.runningThreadIds.delete(eventThreadId);
          this.threads = this.threads.map((entry) =>
            entry.id === eventThreadId && entry.status?.type === "active"
              ? { ...entry, status: { type: "idle" } }
              : entry,
          );
          if (!isKnownSubAgent) {
            this.recordThreadCompletion(eventThreadId);
            this.threadsStale = true;
          }
          this.pruneThreadRequests(eventThreadId);
          this.pruneFileChanges(eventThreadId);
          this.clearTurnDispatchPending(eventThreadId);
          this.clearSafetyBufferingSignals(eventThreadId);
          this.bump();
        } else if (method === "error" && params.willRetry === false) {
          if (this.clearTurnDispatchPending(eventThreadId)) this.bump();
        }
      }
      return;
    }

    // Hot in-place updates of an item that is already rendered only wake
    // full-revision subscribers; a newly created item still bumps the shell.
    let bumpScope: "all" | "items" = "all";
    const hotItemExists = () => {
      if (typeof params?.itemId !== "string") return false;
      const existing = this.byId.get(params.itemId);
      return Boolean(existing && !existing.completed);
    };
    switch (method) {
      case "thread/started": {
        const thread = params.thread;
        const threadId = thread?.id;
        if (typeof threadId === "string") {
          const isTopLevel = !isSubAgentThreadPayload(thread);
          // Sub-agent threads are not sidebar entries and must never claim the view.
          if (isTopLevel) {
            this.upsertThreadInternal(thread);
            // Only the open thread (or the very first one, when not starting a background thread) may claim the view.
            const isBackground = this.backgroundThreadIds.has(threadId);
            if (
              !isBackground &&
              ((this.threadId === null && this.suppressAutoClaimCount === 0) ||
                this.threadId === threadId)
            ) {
              if (this.threadId !== threadId) this.resetTranscript();
              this.threadId = threadId;
            }
          } else {
            const meta = extractSubAgentMeta(thread);
            if (meta) {
              this.subAgentsById = upsertRecordBounded(
                this.subAgentsById,
                meta.threadId,
                meta,
                100,
              );
              this.subAgentsRevision += 1;
            }
          }
        }
        break;
      }
      case "thread/status/changed": {
        const targetId =
          typeof params.threadId === "string" && params.threadId ? params.threadId : null;
        const status = params.status;
        if (targetId && status && typeof status.type === "string") {
          if (status.type === "active") {
            this.runningThreadIds.add(targetId);
          } else {
            this.runningThreadIds.delete(targetId);
          }
          this.threads = this.threads.map((entry) =>
            entry.id === targetId ? { ...entry, status } : entry,
          );
        }
        break;
      }
      case "skills/changed": {
        this.skillsRevision += 1;
        break;
      }
      case "turn/started": {
        this.turnStatus = "inProgress";
        this.errorText = "";
        // A turn that the engine accepted proves the quota block is gone.
        this.quotaExhausted = false;
        this.rateLimitResetAt = null;
        const turnId = params.turn?.id;
        const resolvedNewTurnId = typeof turnId === "string" && turnId ? turnId : null;
        const targetThreadId = eventThreadId ?? this.threadId;
        const dispatchStartedAt =
          targetThreadId !== null ? this.getTurnDispatchStartedAt(targetThreadId) : null;
        if (targetThreadId !== null) {
          this.runningThreadIds.add(targetThreadId);
          this.clearTurnDispatchPending(targetThreadId);
          this.pruneThreadRequests(targetThreadId);
          this.pruneFileChanges(targetThreadId);
          this.clearThreadLiveProgressOnTurnStart(targetThreadId, resolvedNewTurnId);
        }
        if (resolvedNewTurnId && targetThreadId === this.threadId) {
          let changed = false;
          const next = this._items.map((item) => {
            if (item.optimistic && item.turnId === null) {
              changed = true;
              const updated: UiItem = { ...item, turnId: resolvedNewTurnId };
              this.byId.set(updated.id, updated);
              return updated;
            }
            return item;
          });
          if (changed) {
            this.items = next;
          }
        }
        if (typeof turnId === "string") this.activeTurnId = turnId;
        const now = Date.now();
        this.turnStartedAt =
          dispatchStartedAt !== null &&
          now - dispatchStartedAt >= 0 &&
          now - dispatchStartedAt < 30_000
            ? dispatchStartedAt
            : now;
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
        // Clear pending requests belonging to the thread that just finished,
        // leaving requests from other threads and global requests intact.
        const targetThreadId = eventThreadId ?? this.threadId;
        if (targetThreadId !== null) {
          this.runningThreadIds.delete(targetThreadId);
          this.threads = this.threads.map((entry) =>
            entry.id === targetThreadId && entry.status?.type === "active"
              ? { ...entry, status: { type: "idle" } }
              : entry,
          );
          this.clearTurnDispatchPending(targetThreadId);
          this.pruneThreadRequests(targetThreadId);
          this.clearSafetyBufferingSignals(targetThreadId);
        }
        this.pruneFileChanges(targetThreadId);
        const turn = params.turn;
        const completedStatus =
          typeof turn?.status === "string" && turn.status ? turn.status : "completed";
        const seq = this.recordThreadCompletion(targetThreadId, completedStatus);
        this.lastCompletedTurn = {
          seq,
          threadId: targetThreadId,
          turnId: completedId ?? null,
          status: completedStatus,
        };
        // A failed turn carries its reason on the turn payload; surface it or
        // the transcript silently stops with no explanation.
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
        const resolvedTurnId =
          typeof completedId === "string" && completedId.length > 0 ? completedId : undefined;
        for (const item of turnItems) {
          if (item && typeof item.id === "string") {
            this.upsert(item.id, item.type, item, true, resolvedTurnId);
          }
        }
        this.pruneOptimisticItemsForTurn(resolvedTurnId);
        // A finished turn is what materialises a thread on disk (preview,
        // recency, title), so the sidebar is stale even if nothing else fires.
        this.threadsStale = true;
        break;
      }
      case "error": {
        // Retryable errors are transient; the terminal reason arrives with
        // `turn/completed`. Only a non-retryable error replaces the banner.
        if (params.willRetry === false) {
          const targetThreadId = eventThreadId ?? this.threadId;
          if (targetThreadId !== null) {
            this.clearTurnDispatchPending(targetThreadId);
          }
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
      case "item/fileChange/patchUpdated": {
        const itemId = typeof params.itemId === "string" ? params.itemId : "";
        if (!itemId || !Array.isArray(params.changes)) return;
        const turnId =
          typeof params.turnId === "string" && params.turnId.length > 0 ? params.turnId : undefined;
        const existing = this.byId.get(itemId);
        const shouldReopen = Boolean(
          existing?.completed && this.canReopenForLiveUpdate(existing, turnId),
        );
        if (existing?.completed && !shouldReopen) return;
        const hasValidChanges = params.changes.some(
          (entry: unknown) => entry !== null && typeof entry === "object",
        );
        if (!hasValidChanges) return;
        const target = existing ?? this.upsert(itemId, "fileChange", undefined, undefined, turnId);
        if (!target || (target.completed && !shouldReopen)) return;
        const patch: Partial<UiItem> = {
          raw: {
            ...(target.raw ?? { id: target.id, type: "fileChange", status: "inProgress" }),
            changes: params.changes,
          },
        };
        if (shouldReopen) patch.completed = false;
        if (existing && turnId && existing.turnId !== turnId) patch.turnId = turnId;
        if (existing && existing.type === "unknown") patch.type = "fileChange";
        this.updateItemRef(target, patch);
        break;
      }
      case "item/agentMessage/delta": {
        if (hotItemExists()) bumpScope = "items";
        if (
          !this.applyTextDelta(
            params,
            "agentMessage",
            "agentText",
            (prevRaw, nextText) => ({ ...prevRaw, text: nextText }),
          )
        ) {
          return;
        }
        break;
      }
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        if (hotItemExists()) bumpScope = "items";
        if (
          !this.applyTextDelta(
            params,
            "reasoning",
            "reasoningText",
            (prevRaw, nextText) => ({ ...prevRaw, summary: [nextText], content: [] }),
          )
        ) {
          return;
        }
        break;
      }
      case "item/reasoning/summaryPartAdded": {
        const itemId = typeof params.itemId === "string" ? params.itemId : "";
        if (!itemId) return;
        const turnId =
          typeof params.turnId === "string" && params.turnId.length > 0 ? params.turnId : undefined;
        const existing = this.byId.get(itemId);
        if (!existing || this.truncatedItems.has(itemId)) return;
        if (this.turnStatus !== "inProgress" || !this.activeTurnId) return;
        if (existing.turnId !== this.activeTurnId) return;
        if (turnId && turnId !== this.activeTurnId) return;
        if (!existing.reasoningText || existing.reasoningText.endsWith("\n\n")) return;
        const shouldReopen = existing.completed && this.canReopenForLiveUpdate(existing, turnId);
        const { text: nextText, truncated } = appendBounded(existing.reasoningText, "\n\n");
        if (truncated) this.truncatedItems.add(existing.id);
        if (nextText === existing.reasoningText && !shouldReopen) return;
        const patch: Partial<UiItem> = {};
        if (nextText !== existing.reasoningText) {
          patch.reasoningText = nextText;
          if (existing.raw) {
            patch.raw = { ...existing.raw, summary: [nextText], content: [] };
          }
        }
        if (shouldReopen) {
          patch.completed = false;
        } else {
          bumpScope = "items";
        }
        this.updateItemRef(existing, patch);
        break;
      }
      case "item/plan/delta": {
        if (hotItemExists()) bumpScope = "items";
        if (
          !this.applyTextDelta(
            params,
            "plan",
            "planText",
            (prevRaw, nextText) => ({ ...prevRaw, text: nextText }),
          )
        ) {
          return;
        }
        break;
      }
      case "item/commandExecution/outputDelta": {
        if (hotItemExists()) bumpScope = "items";
        if (
          !this.applyTextDelta(
            params,
            "commandExecution",
            "outputText",
            (prevRaw, nextText) => ({ ...prevRaw, aggregatedOutput: nextText }),
          )
        ) {
          return;
        }
        break;
      }
      case "item/fileChange/outputDelta": {
        if (hotItemExists()) bumpScope = "items";
        if (!this.applyTextDelta(params, "fileChange", "outputText", null)) {
          return;
        }
        break;
      }
      case "item/mcpToolCall/progress": {
        if (hotItemExists()) bumpScope = "items";
        const itemId = typeof params.itemId === "string" ? params.itemId : "";
        const message =
          typeof params.message === "string" ? stripControlChars(params.message).trim() : "";
        if (!itemId || !message) return;
        const turnId =
          typeof params.turnId === "string" && params.turnId.length > 0 ? params.turnId : undefined;
        const existing = this.byId.get(itemId);
        const shouldReopen = Boolean(
          existing?.completed && this.canReopenForLiveUpdate(existing, turnId),
        );
        if (existing?.completed && !shouldReopen) return;
        const target = existing ?? this.upsert(itemId, "mcpToolCall", undefined, undefined, turnId);
        if (!target || (target.completed && !shouldReopen)) return;
        const prevMessages = Array.isArray(target.raw?.progressMessages)
          ? (target.raw.progressMessages as string[])
          : [];
        const nextMessages = [...prevMessages, message].slice(-10);
        const patch: Partial<UiItem> = {
          raw: {
            ...(target.raw ?? syntheticItem(target.id, "mcpToolCall")),
            progressMessages: nextMessages,
          },
        };
        if (shouldReopen) patch.completed = false;
        if (existing && turnId && existing.turnId !== turnId) patch.turnId = turnId;
        if (existing && existing.type === "unknown") patch.type = "mcpToolCall";
        this.updateItemRef(target, patch);
        break;
      }
      case "item/commandExecution/terminalInteraction": {
        if (hotItemExists()) bumpScope = "items";
        const itemId = typeof params.itemId === "string" ? params.itemId : "";
        const processId =
          typeof params.processId === "string" ? stripControlChars(params.processId) : "";
        const stdin = typeof params.stdin === "string" ? stripControlChars(params.stdin) : "";
        if (!itemId || (!processId && !stdin)) return;
        const turnId =
          typeof params.turnId === "string" && params.turnId.length > 0 ? params.turnId : undefined;
        const existing = this.byId.get(itemId);
        const shouldReopen = Boolean(
          existing?.completed && this.canReopenForLiveUpdate(existing, turnId),
        );
        if (existing?.completed && !shouldReopen) return;
        const target =
          existing ?? this.upsert(itemId, "commandExecution", undefined, undefined, turnId);
        if (!target || (target.completed && !shouldReopen)) return;
        const prevInteractions = Array.isArray(target.raw?.terminalInteractions)
          ? (target.raw.terminalInteractions as TerminalInteractionEntry[])
          : [];
        const nextInteractions: TerminalInteractionEntry[] = [
          ...prevInteractions,
          { processId, stdin },
        ].slice(-10);
        const patch: Partial<UiItem> = {
          raw: {
            ...(target.raw ?? syntheticItem(target.id, "commandExecution")),
            terminalInteractions: nextInteractions,
          },
        };
        if (shouldReopen) patch.completed = false;
        if (existing && turnId && existing.turnId !== turnId) patch.turnId = turnId;
        if (existing && existing.type === "unknown") patch.type = "commandExecution";
        this.updateItemRef(target, patch);
        break;
      }
      case "thread/name/updated": {
        const threadId = params.threadId;
        if (typeof threadId === "string") {
          const name = typeof params.threadName === "string" ? params.threadName : null;
          this.setThreadName(threadId, name);
        }
        return;
      }
      case "thread/archived":
      case "thread/deleted": {
        const threadId =
          typeof params.threadId === "string" && params.threadId ? params.threadId : null;
        if (threadId) this.removeThread(threadId);
        return;
      }
      case "thread/reverted": {
        const revertedThreadId =
          typeof params.threadId === "string" && params.threadId ? params.threadId : null;
        if (revertedThreadId) {
          this.clearLastTurnDiff(revertedThreadId);
          if (Object.hasOwn(this.turnPlanByThread, revertedThreadId)) {
            const { [revertedThreadId]: _removedPlan, ...restPlans } = this.turnPlanByThread;
            this.turnPlanByThread = restPlans;
          }
        }
        if (typeof globalThis.window?.dispatchEvent === "function") {
          globalThis.window.dispatchEvent(
            new CustomEvent("codex:thread-reverted", { detail: params }),
          );
        }
        this.markThreadsStale();
        return;
      }
      case "thread/unarchived": {
        // The sidebar filters archived threads out, so an unarchived thread
        // can only reappear through a fresh listing.
        this.markThreadsStale();
        return;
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
    this.bump(bumpScope);
  };
}

export const store = new AppStore();
