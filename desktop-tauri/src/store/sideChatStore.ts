import type { ComposerAttachment } from "../lib/api/attachments";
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
  formatTurnCompletedNotification,
  sendDesktopNotification,
} from "../lib/api/notifications";
import { applyPreferredPermissionToThread } from "../lib/api/permissions";
import { clearThreadGoal as clearThreadGoalRpc, setThreadGoal } from "../lib/api/tasks";
import {
  cleanupReplacedRollbackThread,
  readThread,
  resumeThread,
  rollbackThread,
  startThread,
  updateThreadSettings,
} from "../lib/api/threads";
import { interruptTurn, userInputContentSignature } from "../lib/api/turns";
import { getAppearanceSnapshot } from "../lib/appearance";
import { clampText, stripControlChars } from "../lib/format/safeText";
import {
  activeContextTokens,
  isContextOverflowErrorText,
  resolveContextWindow,
  resolveRouterModelContextWindow,
  validContextWindow,
} from "../lib/format/tokens";
import type { ModeKind } from "../lib/protocol/ModeKind";
import type { Thread } from "../lib/protocol/v2/Thread";
import type { ThreadTokenUsage } from "../lib/protocol/v2/ThreadTokenUsage";
import type { UserInput } from "../lib/protocol/v2/UserInput";
import type { JsonRpcMessage } from "../lib/rpc";
import { MAX_QUEUED_MESSAGES, type QueuedTurnMessage } from "../lib/turnQueue";
import { pruneMapToMax, QUOTA_RE, store, type UiItem } from "./appStore";

export interface SideChatSession {
  sessionId: string;
  threadId: string | null;
  title: string;
  cwd: string;
  items: UiItem[];
  turnStatus: "idle" | "inProgress";
  activeTurnId: string | null;
  turnStartedAt: number | null;
  turnDurations: Record<string, number>;
  lastCompletedTurn: { seq: number; turnId: string | null; status: string } | null;
  lastTurnDiff: { turnId: string; diff: string } | null;
  queuedMessages: QueuedTurnMessage[];
  draftText: string;
  attachments: ComposerAttachment[];
  workModeSent: boolean;
  pendingDrain: boolean;
  pendingAutoCompact: boolean;
  hasStickyPlanMode: boolean;
  usage: ThreadTokenUsage | null;
  model: string | null;
  effort: string | null;
  permissionProfile: string | null;
  collaborationMode: ModeKind;
  loading: boolean;
  errorText: string;
  quotaExhausted: boolean;
  turnPlan: TurnPlanState | null;
  goal: ThreadGoal | null;
  hookRuns: HookRunRecord[];
  realtimeSignals: RealtimeSignal[];
  mcpStartupByName: Record<string, McpStartupStatusRecord>;
}

export type SideChatThreadMeta = {
  model?: string | null;
  effort?: string | null;
  permissionProfile?: string | null;
};

type Listener = () => void;

type StreamTextField = "agentText" | "reasoningText" | "outputText" | "planText";

export const MAX_STREAM_CHARS = 4 * 1024 * 1024;
const DEFAULT_SIDE_CHAT_TITLE = "Side chat";
const MAX_TAB_TITLE_CHARS = 40;

class SessionRecord implements SideChatSession {
  sessionId: string;
  threadId: string | null = null;
  title: string = DEFAULT_SIDE_CHAT_TITLE;
  cwd: string;
  _items: UiItem[] = [];
  itemsShared = false;
  turnStatus: "idle" | "inProgress" = "idle";
  activeTurnId: string | null = null;
  turnStartedAt: number | null = null;
  turnDurations: Record<string, number> = {};
  lastCompletedTurn: { seq: number; turnId: string | null; status: string } | null = null;
  lastTurnDiff: { turnId: string; diff: string } | null = null;
  queuedMessages: QueuedTurnMessage[] = [];
  draftText = "";
  attachments: ComposerAttachment[] = [];
  workModeSent = false;
  pendingDrain = false;
  pendingAutoCompact = false;
  hasStickyPlanMode = false;
  usage: ThreadTokenUsage | null = null;
  model: string | null = null;
  effort: string | null = null;
  permissionProfile: string | null = null;
  collaborationMode: ModeKind = "default";
  loading = false;
  errorText = "";
  quotaExhausted = false;
  turnPlan: TurnPlanState | null = null;
  goal: ThreadGoal | null = null;
  hookRuns: HookRunRecord[] = [];
  realtimeSignals: RealtimeSignal[] = [];
  mcpStartupByName: Record<string, McpStartupStatusRecord> = {};

  constructor(sessionId: string, cwd: string) {
    this.sessionId = sessionId;
    this.cwd = cwd;
  }

  /**
   * Any external read exposes the current array to React; subsequent delta
   * updates clone once before mutating so same-frame coalescing stays O(1).
   */
  get items(): UiItem[] {
    this.itemsShared = true;
    return this._items;
  }

  set items(next: UiItem[]) {
    this._items = next;
    this.itemsShared = false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  if (typeof err === "string") return err;
  if (isRecord(err) && typeof err.message === "string" && err.message) {
    return err.message;
  }
  return String(err);
}

export function appendBounded(
  current: string,
  delta: string,
): { text: string; truncated: boolean } {
  if (!delta) return { text: current, truncated: false };
  if (current.length >= MAX_STREAM_CHARS) return { text: current, truncated: true };
  const remaining = MAX_STREAM_CHARS - current.length;
  if (delta.length <= remaining) return { text: current + delta, truncated: false };
  let end = remaining;
  const last = delta.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: current + delta.slice(0, end), truncated: true };
}

function reasoningTextOf(raw: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const list of [raw.summary, raw.content]) {
    if (!Array.isArray(list)) continue;
    for (const part of list) {
      if (typeof part === "string" && part.length > 0) parts.push(part);
    }
  }
  return parts.join("\n");
}

export function syntheticItem(id: string, type: string): Record<string, unknown> {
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
      return {
        id,
        type,
        server: "",
        tool: "",
        status: "inProgress",
        arguments: null,
        result: null,
        error: null,
      };
    default:
      return { id, type };
  }
}

export function seedAccumulators(
  item: UiItem,
  raw: unknown,
  truncatedItems?: Set<string>,
): void {
  if (!isRecord(raw)) return;
  const type = typeof raw.type === "string" ? raw.type : item.type;
  switch (type) {
    case "agentMessage": {
      const incoming = typeof raw.text === "string" ? raw.text : "";
      const { text: bounded, truncated } = appendBounded("", incoming);
      if (truncated) truncatedItems?.add(item.id);
      if (bounded.length >= item.agentText.length) {
        item.agentText = bounded;
        if (truncated) raw.text = bounded;
      } else {
        raw.text = item.agentText;
      }
      break;
    }
    case "plan": {
      const incoming = typeof raw.text === "string" ? raw.text : "";
      const { text: bounded, truncated } = appendBounded("", incoming);
      if (truncated) truncatedItems?.add(item.id);
      if (bounded.length >= item.planText.length) {
        item.planText = bounded;
        if (truncated) raw.text = bounded;
      } else {
        raw.text = item.planText;
      }
      break;
    }
    case "commandExecution": {
      const incoming = typeof raw.aggregatedOutput === "string" ? raw.aggregatedOutput : "";
      const { text: bounded, truncated } = appendBounded("", incoming);
      if (truncated) truncatedItems?.add(item.id);
      if (bounded.length >= item.outputText.length) {
        item.outputText = bounded;
        if (truncated) raw.aggregatedOutput = bounded;
      } else {
        raw.aggregatedOutput = item.outputText;
      }
      break;
    }
    case "reasoning": {
      const incoming = reasoningTextOf(raw);
      const { text: bounded, truncated } = appendBounded("", incoming);
      if (truncated) truncatedItems?.add(item.id);
      if (bounded.length >= item.reasoningText.length) {
        item.reasoningText = bounded;
        if (truncated) {
          raw.summary = [bounded];
          raw.content = [];
        }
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

function makeItem(
  id: string,
  type: string,
  raw: Record<string, unknown>,
  truncatedItems?: Set<string>,
): UiItem {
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
  seedAccumulators(item, raw, truncatedItems);
  return item;
}

function isHydratedItemCompleted(item: unknown, isInActiveTurn: boolean): boolean {
  if (!isInActiveTurn) return true;
  if (!isRecord(item)) return true;
  const status = typeof item.status === "string" ? item.status : null;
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
  const type = typeof item.type === "string" ? item.type : "unknown";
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

function isThreadTokenUsage(value: unknown): value is ThreadTokenUsage {
  if (!isRecord(value)) return false;
  return (
    isRecord(value.total) &&
    typeof value.total.totalTokens === "number" &&
    isRecord(value.last) &&
    typeof value.last.totalTokens === "number"
  );
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function pathBasename(value: string): string {
  const path = value.split(/[?#]/, 1)[0] ?? "";
  const segments = path.split(/[\\/]/).filter(Boolean);
  const last = segments.length > 0 ? segments[segments.length - 1] : "";
  return last ? safeDecode(last) : "";
}

function formatTabTitle(text: string): string {
  const line =
    text
      .trim()
      .split(/\r?\n/)
      .map((part) => part.trim())
      .find((part) => part.length > 0) ?? "";
  if (!line) return "";
  if (line.length <= MAX_TAB_TITLE_CHARS) return line;
  const { text: sliced } = clampText(line, MAX_TAB_TITLE_CHARS - 1);
  return `${sliced.trimEnd()}…`;
}

function attachmentFallbackTitle(part: Record<string, unknown>, type: string): string {
  switch (type) {
    case "image": {
      const url = typeof part.url === "string" ? part.url : "";
      if (!url || url.startsWith("data:")) return "Image";
      return pathBasename(url) || "Image";
    }
    case "localImage": {
      const path = typeof part.path === "string" ? part.path : "";
      return path ? pathBasename(path) || "Image" : "Image";
    }
    case "skill": {
      const name = typeof part.name === "string" ? part.name.trim() : "";
      const path = typeof part.path === "string" ? part.path : "";
      return name || pathBasename(path) || "Skill";
    }
    case "mention": {
      const name = typeof part.name === "string" ? part.name.trim() : "";
      const path = typeof part.path === "string" ? part.path : "";
      return name || pathBasename(path) || "Mention";
    }
    default:
      return type || "Attachment";
  }
}

function extractUserMessageTitle(raw: Record<string, unknown>): string {
  const content = raw.content;
  if (!Array.isArray(content)) return "";

  let fallback = "";
  for (const entry of content) {
    if (!isRecord(entry)) continue;
    const type = typeof entry.type === "string" ? entry.type : "";
    if (!type) continue;
    if (type === "text") {
      const formatted = formatTabTitle(typeof entry.text === "string" ? entry.text : "");
      if (formatted) return formatted;
      continue;
    }
    if (!fallback) {
      fallback = formatTabTitle(attachmentFallbackTitle(entry, type));
    }
  }
  return fallback;
}

export class SideChatRegistry {
  lastTurnDiffByThread: Record<string, { turnId: string; diff: string }> = {};

  private sessions = new Map<string, SessionRecord>();
  private byId = new Map<string, Map<string, UiItem>>();
  private indexById = new Map<string, Map<string, number>>();
  private clientIdToItemId = new Map<string, Map<string, string>>();
  private truncatedItems = new Map<string, Set<string>>();
  private stickyPlanThreadIds = new Set<string>();
  private workModeSentThreadIds = new Set<string>();
  private rollbackInFlightByThread = new Set<string>();
  private rollbackTokenByThread = new Map<string, number>();
  private rollbackSeq = 0;
  private goalSeqBySession = new Map<string, number>();
  private goalSeqCounter = 0;
  private goalMutationInFlight = new Set<string>();
  private dismissedWarningKeys = new Set<string>();
  private opSeq = new Map<string, number>();
  private opCounter = 0;
  private registryGen = 0;
  private completedTurnSeq = 0;

  private listeners = new Set<Listener>();
  private revision = 0;
  private notifiedRevision = -1;
  private notifyScheduled = false;

  constructor() {
    store.subscribeThreadRemoved((removedId) => {
      this.handleThreadRemoved(removedId);
    });
  }

  private bumpGoalSeq(sessionId: string): number {
    this.goalSeqCounter += 1;
    this.goalSeqBySession.set(sessionId, this.goalSeqCounter);
    return this.goalSeqCounter;
  }

  private mutateSessionItems(
    session: SessionRecord,
    mutate: (items: UiItem[]) => void,
  ): void {
    const next = session.itemsShared ? [...session._items] : session._items;
    mutate(next);
    session._items = next;
    session.itemsShared = false;
  }

  private clearLastTurnDiff(threadId: string | null | undefined): boolean {
    if (!threadId || !Object.hasOwn(this.lastTurnDiffByThread, threadId)) return false;
    const { [threadId]: _removed, ...rest } = this.lastTurnDiffByThread;
    this.lastTurnDiffByThread = rest;
    return true;
  }

  private handleThreadRemoved(removedId: string): void {
    if (!removedId) return;
    this.stickyPlanThreadIds.delete(removedId);
    this.workModeSentThreadIds.delete(removedId);
    this.rollbackInFlightByThread.delete(removedId);
    this.rollbackTokenByThread.delete(removedId);
    let changed = this.clearLastTurnDiff(removedId);
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.threadId === removedId) {
        this.bumpGoalSeq(sessionId);
        if (session.queuedMessages.length > 0) {
          session.queuedMessages = [];
          changed = true;
        }
        if (session.workModeSent) {
          session.workModeSent = false;
          changed = true;
        }
        if (session.pendingDrain) {
          session.pendingDrain = false;
          changed = true;
        }
        if (session.pendingAutoCompact) {
          session.pendingAutoCompact = false;
          changed = true;
        }
        if (session.hasStickyPlanMode) {
          session.hasStickyPlanMode = false;
          changed = true;
        }
        if (session.lastTurnDiff !== null) {
          session.lastTurnDiff = null;
          changed = true;
        }
        if (session.turnPlan !== null) {
          session.turnPlan = null;
          changed = true;
        }
        if (session.goal !== null) {
          session.goal = null;
          changed = true;
        }
        if (session.hookRuns.length > 0) {
          session.hookRuns = [];
          changed = true;
        }
        if (session.realtimeSignals.length > 0) {
          session.realtimeSignals = [];
          changed = true;
        }
        if (Object.keys(session.mcpStartupByName).length > 0) {
          session.mcpStartupByName = {};
          changed = true;
        }
      }
    }
    if (changed) this.bump();
  }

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
    const flush = () => {
      this.notifyScheduled = false;
      if (this.notifiedRevision === this.revision) return;
      this.notifiedRevision = this.revision;
      for (const listener of [...this.listeners]) listener();
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(flush);
    } else {
      queueMicrotask(flush);
    }
  }

  private bumpImmediate(): void {
    this.revision += 1;
    if (this.notifiedRevision === this.revision) return;
    this.notifiedRevision = this.revision;
    for (const listener of [...this.listeners]) listener();
  }

  private nextOpSeq(sessionId: string): number {
    this.opCounter += 1;
    this.opSeq.set(sessionId, this.opCounter);
    return this.opCounter;
  }

  private isCurrentOp(sessionId: string, gen: number, seq: number): boolean {
    return (
      gen === this.registryGen &&
      this.opSeq.get(sessionId) === seq &&
      this.sessions.has(sessionId)
    );
  }

  private getByIdMap(sessionId: string): Map<string, UiItem> {
    let map = this.byId.get(sessionId);
    if (!map) {
      map = new Map<string, UiItem>();
      this.byId.set(sessionId, map);
    }
    return map;
  }

  private getIndexByIdMap(sessionId: string): Map<string, number> {
    let map = this.indexById.get(sessionId);
    if (!map) {
      map = new Map<string, number>();
      this.indexById.set(sessionId, map);
    }
    return map;
  }

  private getTruncatedSet(sessionId: string): Set<string> {
    let set = this.truncatedItems.get(sessionId);
    if (!set) {
      set = new Set<string>();
      this.truncatedItems.set(sessionId, set);
    }
    return set;
  }

  private resetTranscript(sessionId: string, session: SessionRecord): void {
    session.items = [];
    session.turnDurations = {};
    this.byId.get(sessionId)?.clear();
    this.indexById.get(sessionId)?.clear();
    this.clientIdToItemId.get(sessionId)?.clear();
    this.truncatedItems.get(sessionId)?.clear();
  }

  private getClientIdMap(sessionId: string): Map<string, string> {
    let map = this.clientIdToItemId.get(sessionId);
    if (!map) {
      map = new Map<string, string>();
      this.clientIdToItemId.set(sessionId, map);
    }
    return map;
  }

  private rebuildIndexById(sessionId: string, session: SessionRecord): void {
    const indexMap = this.getIndexByIdMap(sessionId);
    indexMap.clear();
    for (let i = 0; i < session._items.length; i++) {
      indexMap.set(session._items[i].id, i);
    }
  }

  private pruneOptimisticItemsForTurn(
    sessionId: string,
    session: SessionRecord,
    resolvedTurnId?: string,
  ): boolean {
    const byId = this.getByIdMap(sessionId);
    const clientIdMap = this.getClientIdMap(sessionId);
    let changed = false;
    const kept: UiItem[] = [];
    for (const entry of session._items) {
      const belongsToTurn =
        entry.optimistic === true &&
        (entry.turnId === null ||
          (typeof resolvedTurnId === "string" &&
            resolvedTurnId.length > 0 &&
            entry.turnId === resolvedTurnId));
      if (belongsToTurn) {
        changed = true;
        byId.delete(entry.id);
        if (entry.clientId) {
          clientIdMap.delete(entry.clientId);
        }
        continue;
      }
      kept.push(entry);
    }
    if (!changed) return false;
    session.items = kept;
    this.rebuildIndexById(sessionId, session);
    return true;
  }

  addOptimisticUserMessage(opts: {
    sessionId: string;
    threadId?: string | null;
    clientId: string;
    content: UserInput[];
    turnId?: string | null;
  }): string | null {
    const session = this.sessions.get(opts.sessionId);
    if (!session || !opts.clientId) return null;
    if (opts.threadId && session.threadId !== opts.threadId) return null;
    const byId = this.getByIdMap(opts.sessionId);
    const indexMap = this.getIndexByIdMap(opts.sessionId);
    const clientIdMap = this.getClientIdMap(opts.sessionId);
    const existingId = clientIdMap.get(opts.clientId);
    if (existingId && byId.has(existingId)) {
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
          : session.activeTurnId;
    let truncatedSet = this.truncatedItems.get(opts.sessionId);
    if (!truncatedSet) {
      truncatedSet = new Set<string>();
      this.truncatedItems.set(opts.sessionId, truncatedSet);
    }
    const seeded = makeItem(id, "userMessage", raw, truncatedSet);
    const item: UiItem = {
      ...seeded,
      turnId: resolvedTurnId,
      completed: false,
      renderKey: id,
      optimistic: true,
      clientId: opts.clientId,
    };
    byId.set(id, item);
    indexMap.set(id, session._items.length);
    clientIdMap.set(opts.clientId, id);
    this.mutateSessionItems(session, (items) => {
      items.push(item);
    });
    this.maybeUpdateTitleFromUserMessage(session, raw);
    this.bumpImmediate();
    return id;
  }

  removeOptimisticUserMessage(opts: {
    sessionId: string;
    threadId?: string | null;
    clientId: string;
  }): boolean {
    if (!opts.clientId) return false;
    const session = this.sessions.get(opts.sessionId);
    const clientIdMap = this.clientIdToItemId.get(opts.sessionId);
    if (!session) {
      clientIdMap?.delete(opts.clientId);
      return false;
    }
    if (opts.threadId && session.threadId !== opts.threadId) {
      clientIdMap?.delete(opts.clientId);
      return false;
    }
    const itemId = clientIdMap?.get(opts.clientId) ?? `optimistic:${opts.clientId}`;
    clientIdMap?.delete(opts.clientId);
    const byId = this.getByIdMap(opts.sessionId);
    const existing = byId.get(itemId);
    if (!existing || !existing.optimistic) {
      return false;
    }
    byId.delete(existing.id);
    session.items = session._items.filter((entry) => entry.id !== existing.id);
    this.rebuildIndexById(opts.sessionId, session);
    this.bumpImmediate();
    return true;
  }

  private commitUpdatedItem(
    sessionId: string,
    session: SessionRecord,
    existing: UiItem,
    updated: UiItem,
  ): UiItem {
    this.getByIdMap(sessionId).set(existing.id, updated);
    const indexById = this.getIndexByIdMap(sessionId);
    let idx = indexById.get(existing.id);
    if (idx === undefined || session._items[idx] !== existing) {
      idx = session._items.lastIndexOf(existing);
      if (idx === -1) {
        idx = session._items.findIndex((entry) => entry.id === existing.id);
      }
      if (idx !== -1) indexById.set(existing.id, idx);
    }
    if (idx !== -1) {
      this.mutateSessionItems(session, (items) => {
        items[idx] = updated;
      });
    }
    return updated;
  }

  private updateItemRef(
    sessionId: string,
    session: SessionRecord,
    existing: UiItem,
    patch: Partial<UiItem>,
  ): UiItem {
    return this.commitUpdatedItem(sessionId, session, existing, {
      ...existing,
      ...patch,
    });
  }

  private upsertItem(
    sessionId: string,
    session: SessionRecord,
    id: string | undefined,
    type?: string,
    raw?: unknown,
    completed?: boolean,
    turnId?: string | null,
  ): UiItem | null {
    if (!id) return null;

    const byId = this.getByIdMap(sessionId);
    const truncatedSet = this.getTruncatedSet(sessionId);
    const existing = byId.get(id);
    const resolvedTurnId =
      typeof turnId === "string" && turnId.length > 0 ? turnId : undefined;

    if (!existing) {
      const resolved = type ?? "unknown";
      let initialRaw = isRecord(raw) ? { ...raw } : syntheticItem(id, resolved);
      if (typeof initialRaw.type !== "string") {
        initialRaw = { ...initialRaw, type: resolved };
      }

      if (resolved === "userMessage") {
        const incomingClientId =
          typeof initialRaw.clientId === "string" && initialRaw.clientId.length > 0
            ? initialRaw.clientId
            : null;
        const clientIdMap = this.getClientIdMap(sessionId);
        let matchedCandidate: UiItem | undefined;
        if (incomingClientId) {
          const mappedId = clientIdMap.get(incomingClientId);
          if (mappedId) {
            const candidate = byId.get(mappedId);
            if (candidate?.optimistic === true) {
              matchedCandidate = candidate;
            }
          }
        } else {
          const incomingSig = userInputContentSignature(initialRaw.content);
          if (incomingSig) {
            for (const entry of session._items) {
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
          const indexMap = this.getIndexByIdMap(sessionId);
          const candidateIdx =
            indexMap.get(matchedCandidate.id) ?? session._items.indexOf(matchedCandidate);
          if (candidateIdx >= 0) {
            byId.delete(matchedCandidate.id);
            indexMap.delete(matchedCandidate.id);
            if (matchedCandidate.clientId) {
              clientIdMap.delete(matchedCandidate.clientId);
            }
            if (incomingClientId) {
              clientIdMap.delete(incomingClientId);
            }
            const seeded = makeItem(id, resolved, initialRaw, truncatedSet);
            const upgraded: UiItem = {
              ...seeded,
              turnId: resolvedTurnId ?? matchedCandidate.turnId ?? session.activeTurnId,
              completed: completed ?? false,
              renderKey: matchedCandidate.renderKey ?? matchedCandidate.id,
              optimistic: false,
              clientId: incomingClientId ?? matchedCandidate.clientId ?? null,
            };
            byId.set(id, upgraded);
            indexMap.set(id, candidateIdx);
            this.mutateSessionItems(session, (items) => {
              items[candidateIdx] = upgraded;
            });
            return upgraded;
          }
        }
      }

      const seeded = makeItem(id, resolved, initialRaw, truncatedSet);
      const item: UiItem = {
        ...seeded,
        turnId: resolvedTurnId ?? session.activeTurnId,
        completed: completed ?? false,
      };
      byId.set(id, item);
      this.getIndexByIdMap(sessionId).set(id, session._items.length);
      this.mutateSessionItems(session, (items) => {
        items.push(item);
      });
      return item;
    }

    // A late `item/started` snapshot must never reopen a finished item.
    if (completed === false && existing.completed) {
      if (resolvedTurnId && existing.turnId !== resolvedTurnId) {
        return this.commitUpdatedItem(sessionId, session, existing, {
          ...existing,
          turnId: resolvedTurnId,
        });
      }
      return existing;
    }

    const nextItem: UiItem = { ...existing };
    let changed = false;

    if (resolvedTurnId && nextItem.turnId !== resolvedTurnId) {
      nextItem.turnId = resolvedTurnId;
      changed = true;
    }
    if (type && nextItem.type === "unknown") {
      nextItem.type = type;
      changed = true;
    }
    if (isRecord(raw)) {
      let nextRaw: Record<string, unknown> = { ...raw };
      if (typeof nextRaw.type !== "string") {
        nextRaw.type = nextItem.type;
      }
      if (nextItem.type === "fileChange") {
        const incomingChanges = nextRaw.changes;
        const prevRaw: unknown = existing.raw;
        const prevChanges = isRecord(prevRaw) ? prevRaw.changes : undefined;
        if (
          (!Array.isArray(incomingChanges) || incomingChanges.length === 0) &&
          Array.isArray(prevChanges) &&
          prevChanges.length > 0
        ) {
          nextRaw = { ...nextRaw, changes: prevChanges };
        }
      }
      if (nextItem.type === "mcpToolCall") {
        const incomingProgress = nextRaw.progressMessages;
        const prevRaw: unknown = existing.raw;
        const prevProgress = isRecord(prevRaw) ? prevRaw.progressMessages : undefined;
        if (
          (!Array.isArray(incomingProgress) || incomingProgress.length === 0) &&
          Array.isArray(prevProgress) &&
          prevProgress.length > 0
        ) {
          nextRaw = { ...nextRaw, progressMessages: prevProgress };
        }
      }
      if (nextItem.type === "commandExecution") {
        const incomingInteractions = nextRaw.terminalInteractions;
        const prevRaw: unknown = existing.raw;
        const prevInteractions = isRecord(prevRaw) ? prevRaw.terminalInteractions : undefined;
        if (
          (!Array.isArray(incomingInteractions) || incomingInteractions.length === 0) &&
          Array.isArray(prevInteractions) &&
          prevInteractions.length > 0
        ) {
          nextRaw = { ...nextRaw, terminalInteractions: prevInteractions };
        }
      }
      nextItem.raw = nextRaw;
      seedAccumulators(nextItem, nextRaw, truncatedSet);
      changed = true;
    }
    if (completed !== undefined && nextItem.completed !== completed) {
      nextItem.completed = completed;
      changed = true;
    }

    return changed
      ? this.commitUpdatedItem(sessionId, session, existing, nextItem)
      : existing;
  }

  private applyMeta(session: SideChatSession, meta?: SideChatThreadMeta): void {
    if (!meta) return;
    if (meta.model !== undefined) {
      session.model = typeof meta.model === "string" ? meta.model : null;
    }
    if (meta.effort !== undefined) {
      session.effort = typeof meta.effort === "string" ? meta.effort : null;
    }
    if (meta.permissionProfile !== undefined) {
      session.permissionProfile =
        typeof meta.permissionProfile === "string" ? meta.permissionProfile : null;
    }
  }

  private extractTitleFromItems(items: UiItem[]): string {
    for (const item of items) {
      if (item.type !== "userMessage") continue;
      const raw: unknown = item.raw;
      if (!isRecord(raw)) continue;
      const extracted = extractUserMessageTitle(raw);
      if (extracted) return extracted;
    }
    return "";
  }

  private maybeUpdateTitleFromUserMessage(
    session: SideChatSession,
    raw: Record<string, unknown>,
  ): void {
    if (session.title !== DEFAULT_SIDE_CHAT_TITLE) return;
    const nextTitle = extractUserMessageTitle(raw);
    if (nextTitle) session.title = nextTitle;
  }

  private upsertSessionRealtimeSignal(
    session: SideChatSession,
    signal: RealtimeSignal,
    isSame: (existing: RealtimeSignal) => boolean,
  ): void {
    const filtered = session.realtimeSignals.filter((existing) => !isSame(existing));
    session.realtimeSignals = [...filtered, signal].slice(-20);
  }

  private clearSessionSafetyBuffering(
    session: SideChatSession,
    turnId?: string | null,
  ): boolean {
    const prevLen = session.realtimeSignals.length;
    session.realtimeSignals = session.realtimeSignals.filter((sig) => {
      if (sig.kind !== "safetyBuffering") return true;
      if (turnId !== undefined && turnId !== null && sig.turnId !== turnId) return true;
      return false;
    });
    return session.realtimeSignals.length !== prevLen;
  }

  ensureSession(sessionId: string, initialCwd: string): SideChatSession {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;

    const session = new SessionRecord(sessionId, initialCwd);
    this.sessions.set(sessionId, session);
    this.byId.set(sessionId, new Map<string, UiItem>());
    this.indexById.set(sessionId, new Map<string, number>());
    this.truncatedItems.set(sessionId, new Set<string>());
    this.bump();
    return session;
  }

  getSession(sessionId: string): SideChatSession | undefined {
    return this.sessions.get(sessionId);
  }

  destroySession(sessionId: string): void {
    this.nextOpSeq(sessionId);
    const session = this.sessions.get(sessionId);
    if (session?.threadId) {
      const activeTurnId =
        session.turnStatus === "inProgress" && session.activeTurnId
          ? session.activeTurnId
          : null;
      if (activeTurnId) {
        try {
          void interruptTurn({
            threadId: session.threadId,
            turnId: activeTurnId,
          }).catch(() => undefined);
        } catch {
          // Guard against non-Tauri environments (e.g. Node unit tests).
        }
      }
      store.unregisterBackgroundThread(session.threadId);
      this.clearLastTurnDiff(session.threadId);
    }
    this.sessions.delete(sessionId);
    this.byId.delete(sessionId);
    this.indexById.delete(sessionId);
    this.clientIdToItemId.delete(sessionId);
    this.truncatedItems.delete(sessionId);
    this.opSeq.delete(sessionId);
    this.goalSeqBySession.delete(sessionId);
    this.goalMutationInFlight.delete(sessionId);
    this.bumpImmediate();
  }

  detachSessionThread(sessionId: string): void {
    this.nextOpSeq(sessionId);
    this.bumpGoalSeq(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (session.threadId) {
      store.unregisterBackgroundThread(session.threadId);
      this.clearLastTurnDiff(session.threadId);
    }
    this.pruneOptimisticItemsForTurn(
      sessionId,
      session,
      session.activeTurnId ?? undefined,
    );
    session.threadId = null;
    session.loading = false;
    session.turnStatus = "idle";
    session.activeTurnId = null;
    session.turnStartedAt = null;
    session.lastCompletedTurn = null;
    session.lastTurnDiff = null;
    session.queuedMessages = [];
    session.draftText = "";
    session.attachments = [];
    session.workModeSent = false;
    session.pendingDrain = false;
    session.pendingAutoCompact = false;
    session.hasStickyPlanMode = false;
    session.collaborationMode = "default";
    session.quotaExhausted = false;
    session.turnPlan = null;
    session.goal = null;
    session.hookRuns = [];
    session.realtimeSignals = [];
    session.mcpStartupByName = {};
    this.bump();
  }

  dismissTurnPlan(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.turnPlan === null) return;
    session.turnPlan = null;
    this.bump();
  }

  dismissHookRun(sessionId: string, runId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.hookRuns.length === 0) return;
    const next = session.hookRuns.filter((entry) => entry.id !== runId);
    if (next.length === session.hookRuns.length) return;
    session.hookRuns = next;
    this.bump();
  }

  dismissRealtimeSignal(sessionId: string, signalId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.realtimeSignals.length === 0) return;
    const target = session.realtimeSignals.find((sig) => sig.id === signalId);
    if (!target) return;
    for (const key of warningDismissalKeys(target)) {
      this.dismissedWarningKeys.add(key);
    }
    session.realtimeSignals = session.realtimeSignals.filter((sig) => sig.id !== signalId);
    this.bump();
  }

  dismissMcpStartupStatus(sessionId: string, name: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || !name || !Object.hasOwn(session.mcpStartupByName, name)) return;
    const nextMcp: Record<string, McpStartupStatusRecord> = Object.create(null);
    for (const [k, rec] of Object.entries(session.mcpStartupByName)) {
      if (k !== name) nextMcp[k] = rec;
    }
    session.mcpStartupByName = nextMcp;
    this.bump();
  }

  async toggleSessionGoalStatus(sessionId: string): Promise<void> {
    if (!sessionId || this.goalMutationInFlight.has(sessionId)) return;
    const session = this.sessions.get(sessionId);
    if (!session || !session.threadId || !session.goal) return;
    const targetThreadId = session.threadId;
    const nextStatus = session.goal.status === "paused" ? "active" : "paused";
    const gen = this.registryGen;
    const seq = this.bumpGoalSeq(sessionId);
    this.goalMutationInFlight.add(sessionId);
    try {
      const updated = await setThreadGoal({ threadId: targetThreadId, status: nextStatus });
      if (gen !== this.registryGen || this.goalSeqBySession.get(sessionId) !== seq) return;
      const current = this.sessions.get(sessionId);
      if (!current || current.threadId !== targetThreadId) return;
      const normalized = normalizeThreadGoal(updated);
      if (normalized && normalized.threadId === targetThreadId) {
        current.goal = normalized;
        this.bump();
      }
    } finally {
      this.goalMutationInFlight.delete(sessionId);
    }
  }

  async clearSessionGoal(sessionId: string): Promise<void> {
    if (!sessionId || this.goalMutationInFlight.has(sessionId)) return;
    const session = this.sessions.get(sessionId);
    if (!session || !session.threadId) return;
    const targetThreadId = session.threadId;
    const gen = this.registryGen;
    const seq = this.bumpGoalSeq(sessionId);
    this.goalMutationInFlight.add(sessionId);
    try {
      await clearThreadGoalRpc(targetThreadId);
      if (gen !== this.registryGen || this.goalSeqBySession.get(sessionId) !== seq) return;
      const current = this.sessions.get(sessionId);
      if (!current || current.threadId !== targetThreadId) return;
      if (current.goal !== null) {
        current.goal = null;
        this.bump();
      }
    } finally {
      this.goalMutationInFlight.delete(sessionId);
    }
  }

  resetAll(): void {
    this.registryGen += 1;
    for (const session of this.sessions.values()) {
      if (session.threadId) {
        store.unregisterBackgroundThread(session.threadId);
      }
    }
    this.sessions.clear();
    this.byId.clear();
    this.indexById.clear();
    this.clientIdToItemId.clear();
    this.truncatedItems.clear();
    this.stickyPlanThreadIds.clear();
    this.workModeSentThreadIds.clear();
    this.rollbackInFlightByThread.clear();
    this.rollbackTokenByThread.clear();
    this.goalSeqBySession.clear();
    this.goalMutationInFlight.clear();
    this.dismissedWarningKeys.clear();
    this.lastTurnDiffByThread = {};
    this.opSeq.clear();
    this.bumpImmediate();
  }

  openThreadIds(): Set<string> {
    const ids = new Set<string>();
    for (const session of this.sessions.values()) {
      if (session.threadId) ids.add(session.threadId);
    }
    return ids;
  }

  findSessionByThreadId(threadId: string): string | null {
    if (!threadId) return null;
    for (const [sessionId, session] of this.sessions) {
      if (session.threadId === threadId) return sessionId;
    }
    return null;
  }

  getThreadDiff(threadId: string | null | undefined): string | null {
    if (!threadId) return null;
    const entry = this.lastTurnDiffByThread[threadId];
    if (entry && typeof entry.diff === "string") {
      return entry.diff;
    }
    const sessionId = this.findSessionByThreadId(threadId);
    if (!sessionId) return null;
    const sessionDiff = this.sessions.get(sessionId)?.lastTurnDiff?.diff;
    return typeof sessionDiff === "string" ? sessionDiff : null;
  }

  updateCwdForRemovedPath(
    removedPath: string,
    fallbackPath: string | null,
    isSameOrSubpath: (candidate: string | null | undefined, root: string) => boolean,
  ): void {
    if (!fallbackPath) return;
    let changed = false;
    for (const session of this.sessions.values()) {
      if (isSameOrSubpath(session.cwd, removedPath) && session.cwd !== fallbackPath) {
        session.cwd = fallbackPath;
        changed = true;
      }
    }
    if (changed) this.bump();
  }

  clearError(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || (session.errorText === "" && !session.quotaExhausted)) return;
    session.errorText = "";
    session.quotaExhausted = false;
    this.bump();
  }

  pushError(sessionId: string, message: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.errorText = message;
    session.quotaExhausted = QUOTA_RE.test(message);
    this.bump();
  }

  setThreadMeta(sessionId: string, meta: SideChatThreadMeta): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.applyMeta(session, meta);
    this.bump();
  }

  setCollaborationMode(sessionId: string, mode: ModeKind): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.collaborationMode === mode) return;
    session.collaborationMode = mode;
    this.bump();
  }

  setDraftText(sessionId: string, text: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.draftText === text) return;
    session.draftText = text;
  }

  setAttachments(sessionId: string, attachments: ComposerAttachment[]): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.attachments = attachments;
  }

  setWorkModeSent(sessionId: string, expectedThreadId: string, sent: boolean): void {
    if (!expectedThreadId) return;
    if (sent) {
      this.workModeSentThreadIds.add(expectedThreadId);
    } else {
      this.workModeSentThreadIds.delete(expectedThreadId);
    }
    const session = this.sessions.get(sessionId);
    if (!session || session.threadId !== expectedThreadId) return;
    if (session.workModeSent === sent) return;
    session.workModeSent = sent;
    this.bump();
  }

  setPendingDrain(sessionId: string, pending: boolean): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.pendingDrain === pending) return;
    session.pendingDrain = pending;
    this.bump();
  }

  setPendingAutoCompact(sessionId: string, pending: boolean): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.pendingAutoCompact === pending) return;
    session.pendingAutoCompact = pending;
    this.bump();
  }

  enqueueQueuedMessage(
    sessionId: string,
    expectedThreadId: string,
    msg: QueuedTurnMessage,
  ): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !expectedThreadId || session.threadId !== expectedThreadId) return false;
    if (session.queuedMessages.length >= MAX_QUEUED_MESSAGES) return false;
    session.queuedMessages = [...session.queuedMessages, msg];
    session.pendingAutoCompact = false;
    this.bump();
    return true;
  }

  removeQueuedMessage(sessionId: string, expectedThreadId: string, msgId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || !expectedThreadId || session.threadId !== expectedThreadId) return;
    const next = session.queuedMessages.filter((entry) => entry.id !== msgId);
    if (next.length === session.queuedMessages.length) return;
    session.queuedMessages = next;
    if (next.length === 0) {
      session.pendingDrain = false;
    }
    this.bump();
  }

  shiftQueuedMessage(sessionId: string, expectedThreadId: string): QueuedTurnMessage | null {
    const session = this.sessions.get(sessionId);
    if (!session || !expectedThreadId || session.threadId !== expectedThreadId) return null;
    if (session.queuedMessages.length === 0) return null;
    const [head, ...rest] = session.queuedMessages;
    session.queuedMessages = rest;
    if (rest.length === 0) {
      session.pendingDrain = false;
    }
    this.bump();
    return head;
  }

  prependQueuedMessage(
    sessionId: string,
    expectedThreadId: string,
    msg: QueuedTurnMessage,
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session || !expectedThreadId || session.threadId !== expectedThreadId) return;
    if (session.queuedMessages.some((entry) => entry.id === msg.id)) return;
    if (session.queuedMessages.length >= MAX_QUEUED_MESSAGES) return;
    session.queuedMessages = [msg, ...session.queuedMessages];
    this.bump();
  }

  setStickyPlanMode(sessionId: string, expectedThreadId: string, sticky: boolean): void {
    if (!expectedThreadId) return;
    if (sticky) {
      this.stickyPlanThreadIds.add(expectedThreadId);
    } else {
      this.stickyPlanThreadIds.delete(expectedThreadId);
    }
    const session = this.sessions.get(sessionId);
    if (!session || session.threadId !== expectedThreadId) return;
    if (session.hasStickyPlanMode === sticky) return;
    session.hasStickyPlanMode = sticky;
    this.bump();
  }

  private hydrateItemsInternal(
    sessionId: string,
    session: SessionRecord,
    turns: unknown[],
  ): void {
    this.resetTranscript(sessionId, session);
    session.usage = null;
    session.turnStatus = "idle";
    session.activeTurnId = null;
    session.turnStartedAt = null;

    const list = Array.isArray(turns) ? turns : [];
    const startedAt = (turn: unknown): number => {
      const value = isRecord(turn) ? turn.startedAt : undefined;
      return typeof value === "number" && Number.isFinite(value) ? value : Number.NaN;
    };
    let ordered: unknown[];
    if (list.every((turn) => !Number.isNaN(startedAt(turn)))) {
      ordered = [...list].sort((a, b) => startedAt(a) - startedAt(b));
    } else {
      const timestamps = list
        .map((turn) => startedAt(turn))
        .filter((value) => !Number.isNaN(value));
      const firstTurn = list[0];
      const lastTurn = list[list.length - 1];
      if (timestamps.length >= 2 && timestamps[0] > timestamps[timestamps.length - 1]) {
        ordered = [...list].reverse();
      } else if (
        (timestamps.length < 2 || timestamps[0] === timestamps[timestamps.length - 1]) &&
        list.length > 1 &&
        isRecord(firstTurn) &&
        firstTurn.status === "inProgress" &&
        (!isRecord(lastTurn) || lastTurn.status !== "inProgress")
      ) {
        ordered = [...list].reverse();
      } else {
        ordered = list;
      }
    }

    const last = ordered[ordered.length - 1];
    const lastIsInProgress = isRecord(last) && last.status === "inProgress";

    for (let i = 0; i < ordered.length; i++) {
      const turn = ordered[i];
      if (!isRecord(turn)) continue;
      const turnId = typeof turn.id === "string" ? turn.id : undefined;
      const duration = turn.durationMs;
      if (turnId && typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
        session.turnDurations = { ...session.turnDurations, [turnId]: duration };
      }
      const items = turn.items;
      if (!Array.isArray(items)) continue;
      const isInActiveTurn = lastIsInProgress && i === ordered.length - 1;
      for (const item of items) {
        if (!isRecord(item) || typeof item.id !== "string") continue;
        this.upsertItem(
          sessionId,
          session,
          item.id,
          typeof item.type === "string" ? item.type : "unknown",
          item,
          isHydratedItemCompleted(item, isInActiveTurn),
          turnId,
        );
      }
    }

    if (isRecord(last) && last.status === "inProgress") {
      session.turnStatus = "inProgress";
      session.activeTurnId = typeof last.id === "string" ? last.id : null;
      const started =
        typeof last.startedAt === "number" && Number.isFinite(last.startedAt)
          ? last.startedAt * 1000
          : Date.now();
      session.turnStartedAt = Number.isFinite(started) && started > 0 ? started : Date.now();
    }
  }

  async startNewThread(sessionId: string, folder: string): Promise<string | null> {
    const session = this.ensureSession(sessionId, folder);
    const gen = this.registryGen;
    const seq = this.nextOpSeq(sessionId);

    session.loading = true;
    session.errorText = "";
    session.quotaExhausted = false;
    this.bump();

    try {
      let result;
      store.beginBackgroundThreadStart();
      try {
        result = await startThread({
          cwd: folder || undefined,
          ephemeral: false,
          model: store.provider?.model ?? undefined,
        });
      } finally {
        store.endBackgroundThreadStart();
      }

      const newThreadId = typeof result?.thread?.id === "string" ? result.thread.id : "";
      if (!this.isCurrentOp(sessionId, gen, seq)) {
        if (newThreadId && this.findSessionByThreadId(newThreadId) === null) {
          store.unregisterBackgroundThread(newThreadId);
        }
        return null;
      }

      const currentSession = this.sessions.get(sessionId);
      if (!currentSession) return null;

      if (!newThreadId) {
        currentSession.loading = false;
        currentSession.errorText = "Engine did not return a thread id.";
        currentSession.quotaExhausted = false;
        this.bump();
        return null;
      }

      if (currentSession.threadId && currentSession.threadId !== newThreadId) {
        store.unregisterBackgroundThread(currentSession.threadId);
        this.clearLastTurnDiff(currentSession.threadId);
      }
      store.registerBackgroundThread(newThreadId);

      this.resetTranscript(sessionId, currentSession);
      currentSession.usage = null;
      currentSession.turnStatus = "idle";
      currentSession.activeTurnId = null;
      currentSession.turnStartedAt = null;
      currentSession.lastCompletedTurn = null;
      currentSession.lastTurnDiff = null;
      currentSession.queuedMessages = [];
      currentSession.draftText = "";
      currentSession.attachments = [];
      currentSession.workModeSent = false;
      currentSession.pendingDrain = false;
      currentSession.pendingAutoCompact = false;
      currentSession.hasStickyPlanMode = false;
      currentSession.collaborationMode = "default";
      currentSession.quotaExhausted = false;
      currentSession.turnPlan = null;
      currentSession.goal = null;
      currentSession.hookRuns = [];
      currentSession.realtimeSignals = [];
      currentSession.mcpStartupByName = {};
      currentSession.threadId = newThreadId;
      currentSession.cwd =
        (typeof result?.cwd === "string" && result.cwd) || folder || currentSession.cwd;
      this.applyMeta(currentSession, {
        model: result?.model,
        effort: result?.reasoningEffort ?? null,
        permissionProfile: result?.activePermissionProfile?.id ?? null,
      });
      currentSession.title =
        result?.thread?.name?.trim() ||
        result?.thread?.preview?.trim() ||
        DEFAULT_SIDE_CHAT_TITLE;

      try {
        const appliedId = await applyPreferredPermissionToThread({
          threadId: newThreadId,
          profiles: store.permissionProfiles,
          cwd: currentSession.cwd,
          onProfilesLoaded: (loaded) => {
            if (store.permissionProfiles.length === 0) {
              store.setPermissionProfiles(loaded);
            }
          },
        });
        if (appliedId && this.isCurrentOp(sessionId, gen, seq)) {
          const activeSession = this.sessions.get(sessionId);
          if (activeSession && activeSession.threadId === newThreadId) {
            activeSession.permissionProfile = appliedId;
          }
        }
      } catch (err) {
        console.warn("side chat preferred permission apply failed:", err);
      }

      if (!this.isCurrentOp(sessionId, gen, seq)) {
        return null;
      }
      const activeSession = this.sessions.get(sessionId);
      if (!activeSession || activeSession.threadId !== newThreadId) {
        return null;
      }
      activeSession.loading = false;
      this.bump();

      return newThreadId;
    } catch (err) {
      if (this.isCurrentOp(sessionId, gen, seq)) {
        const currentSession = this.sessions.get(sessionId);
        if (currentSession) {
          const errMsg = errorMessage(err);
          currentSession.loading = false;
          currentSession.errorText = errMsg;
          if (QUOTA_RE.test(errMsg)) {
            currentSession.quotaExhausted = true;
          }
          this.bump();
        }
      }
      return null;
    }
  }

  async attachExistingThread(sessionId: string, targetThreadId: string): Promise<boolean> {
    if (!targetThreadId) return false;
    if (targetThreadId === store.threadId) return false;
    const initialOwner = this.findSessionByThreadId(targetThreadId);
    if (initialOwner !== null && initialOwner !== sessionId) return false;

    const session = this.ensureSession(sessionId, store.cwd);
    const gen = this.registryGen;
    const seq = this.nextOpSeq(sessionId);

    session.loading = true;
    session.errorText = "";
    session.quotaExhausted = false;
    this.bump();

    const checkOwnership = (): boolean => {
      if (!targetThreadId || targetThreadId === store.threadId) return false;
      const owner = this.findSessionByThreadId(targetThreadId);
      return owner === null || owner === sessionId;
    };

    try {
      const result = await resumeThread({ threadId: targetThreadId, excludeTurns: true });
      if (!this.isCurrentOp(sessionId, gen, seq)) return false;
      if (!checkOwnership()) {
        const currentSession = this.sessions.get(sessionId);
        if (currentSession) {
          currentSession.loading = false;
          this.bump();
        }
        return false;
      }

      let turns: unknown[] = result?.initialTurnsPage?.data ?? [];
      let fallbackThread: Thread | null = null;
      let readErrorText = "";
      if (turns.length === 0) {
        try {
          const read = await readThread({ threadId: targetThreadId, includeTurns: true });
          if (!this.isCurrentOp(sessionId, gen, seq)) return false;
          if (!checkOwnership()) {
            const currentSession = this.sessions.get(sessionId);
            if (currentSession) {
              currentSession.loading = false;
              this.bump();
            }
            return false;
          }
          turns = read?.thread?.turns ?? [];
          fallbackThread = read?.thread ?? null;
        } catch (err) {
          if (!this.isCurrentOp(sessionId, gen, seq)) return false;
          console.warn("side chat thread/read failed:", err);
          readErrorText = `Could not load conversation history: ${errorMessage(err)}`;
        }
      }

      if (!this.isCurrentOp(sessionId, gen, seq)) return false;
      if (!checkOwnership()) {
        const currentSession = this.sessions.get(sessionId);
        if (currentSession) {
          currentSession.loading = false;
          this.bump();
        }
        return false;
      }

      const currentSession = this.sessions.get(sessionId);
      if (!currentSession) return false;

      const prevThreadId = currentSession.threadId;
      if (prevThreadId && prevThreadId !== targetThreadId) {
        store.unregisterBackgroundThread(prevThreadId);
        this.clearLastTurnDiff(prevThreadId);
      }
      store.registerBackgroundThread(targetThreadId);
      currentSession.threadId = targetThreadId;
      currentSession.lastCompletedTurn = null;
      currentSession.lastTurnDiff = this.lastTurnDiffByThread[targetThreadId] ?? null;
      currentSession.collaborationMode = "default";
      if (prevThreadId !== targetThreadId) {
        this.bumpGoalSeq(sessionId);
        currentSession.queuedMessages = [];
        if (prevThreadId !== null) {
          currentSession.draftText = "";
          currentSession.attachments = [];
        }
        currentSession.pendingDrain = false;
        currentSession.pendingAutoCompact = false;
        currentSession.quotaExhausted = false;
        currentSession.turnPlan = Object.hasOwn(store.turnPlanByThread, targetThreadId)
          ? store.turnPlanByThread[targetThreadId]
          : null;
        currentSession.goal = Object.hasOwn(store.goalsByThread, targetThreadId)
          ? store.goalsByThread[targetThreadId]
          : null;
        const seededHooks = Object.hasOwn(store.hookRunsByThread, targetThreadId)
          ? store.hookRunsByThread[targetThreadId]
          : undefined;
        currentSession.hookRuns = seededHooks ? [...seededHooks] : [];
        currentSession.realtimeSignals = store.realtimeSignals.filter(
          (sig) => sig.threadId === targetThreadId,
        );
        const seededMcp: Record<string, McpStartupStatusRecord> = Object.create(null);
        for (const rec of Object.values(store.mcpStartupByName)) {
          if (rec.threadId === targetThreadId && isActionableMcpStartupStatus(rec)) {
            seededMcp[rec.name] = rec;
          }
        }
        currentSession.mcpStartupByName = seededMcp;
      }
      currentSession.hasStickyPlanMode = this.stickyPlanThreadIds.has(targetThreadId);
      currentSession.workModeSent = this.workModeSentThreadIds.has(targetThreadId);

      this.hydrateItemsInternal(sessionId, currentSession, turns);

      const explicitName =
        result?.thread?.name?.trim() || fallbackThread?.name?.trim() || "";
      const preview =
        result?.thread?.preview?.trim() || fallbackThread?.preview?.trim() || "";
      currentSession.title =
        explicitName ||
        formatTabTitle(preview) ||
        this.extractTitleFromItems(currentSession._items) ||
        DEFAULT_SIDE_CHAT_TITLE;

      currentSession.cwd =
        (typeof result?.cwd === "string" && result.cwd) ||
        fallbackThread?.cwd ||
        currentSession.cwd;

      this.applyMeta(currentSession, {
        model: result?.model,
        effort: result?.reasoningEffort ?? null,
        permissionProfile: result?.activePermissionProfile?.id ?? null,
      });
      if (readErrorText) {
        currentSession.errorText = readErrorText;
        currentSession.quotaExhausted = QUOTA_RE.test(readErrorText);
      }
      currentSession.loading = false;
      this.bump();

      const pinned = store.provider?.model;
      if (pinned && result?.model !== pinned) {
        try {
          await updateThreadSettings({ threadId: targetThreadId, model: pinned });
          if (this.isCurrentOp(sessionId, gen, seq)) {
            const activeSession = this.sessions.get(sessionId);
            if (activeSession && activeSession.threadId === targetThreadId) {
              activeSession.model = pinned;
              this.bump();
            }
          }
        } catch (err) {
          console.warn("side chat pinned model update failed:", err);
        }
      }

      return this.isCurrentOp(sessionId, gen, seq);
    } catch (err) {
      if (this.isCurrentOp(sessionId, gen, seq)) {
        const currentSession = this.sessions.get(sessionId);
        if (currentSession) {
          const errMsg = errorMessage(err);
          currentSession.loading = false;
          currentSession.errorText = errMsg;
          if (QUOTA_RE.test(errMsg)) {
            currentSession.quotaExhausted = true;
          }
          this.bump();
        }
      }
      return false;
    }
  }

  private migrateReplacedThreadSets(
    previousThreadId: string,
    replacementThreadId: string,
  ): void {
    if (!previousThreadId || !replacementThreadId || previousThreadId === replacementThreadId) {
      return;
    }
    if (this.stickyPlanThreadIds.has(previousThreadId)) {
      this.stickyPlanThreadIds.delete(previousThreadId);
      this.stickyPlanThreadIds.add(replacementThreadId);
    }
    if (this.workModeSentThreadIds.has(previousThreadId)) {
      this.workModeSentThreadIds.delete(previousThreadId);
      this.workModeSentThreadIds.add(replacementThreadId);
    }
  }

  async applyThreadRollback(
    sessionId: string,
    numTurns: number,
    beforeTurnId?: string | null,
  ): Promise<Thread> {
    if (!sessionId) {
      throw new Error("Side chat session id is required to roll back.");
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error("Side chat session not found.");
    }
    const targetThreadId = session.threadId;
    if (!targetThreadId) {
      throw new Error("Side chat has no active thread to roll back.");
    }
    if (!Number.isInteger(numTurns) || numTurns < 1) {
      throw new Error("Rollback turn count must be a positive integer.");
    }
    if (
      session.loading ||
      session.turnStatus === "inProgress" ||
      session.activeTurnId !== null ||
      store.isThreadRunning(targetThreadId)
    ) {
      throw new Error("Cannot roll back while a side chat turn is running.");
    }
    if (store.isTurnDispatchPending(targetThreadId)) {
      throw new Error("Cannot roll back while a turn is starting.");
    }
    if (
      this.rollbackInFlightByThread.has(targetThreadId) ||
      store.isRollbackInFlight(targetThreadId)
    ) {
      throw new Error("A rollback is already in progress for this thread.");
    }

    const gen = this.registryGen;
    const seq = this.nextOpSeq(sessionId);
    const rollbackToken = ++this.rollbackSeq;
    this.rollbackTokenByThread.set(targetThreadId, rollbackToken);
    this.rollbackInFlightByThread.add(targetThreadId);
    store.setRollbackInFlight(targetThreadId, true);
    let replacedOldThread = false;
    let replacementThreadId = targetThreadId;
    try {
      const response = await rollbackThread({
        threadId: targetThreadId,
        numTurns,
        beforeTurnId,
      });
      if (
        gen !== this.registryGen ||
        this.rollbackTokenByThread.get(targetThreadId) !== rollbackToken
      ) {
        throw new Error("Engine connection reset during rollback.");
      }
      const updatedThread = response?.thread;
      if (!updatedThread || typeof updatedThread.id !== "string") {
        throw new Error("Engine did not return an updated thread after rollback.");
      }

      replacementThreadId = updatedThread.id;
      replacedOldThread = updatedThread.id !== targetThreadId;

      store.syncThreadAfterRollback(updatedThread, targetThreadId);
      this.clearLastTurnDiff(targetThreadId);
      let migratedSession = false;
      if (replacedOldThread) {
        this.clearLastTurnDiff(updatedThread.id);
        this.migrateReplacedThreadSets(targetThreadId, updatedThread.id);
        for (const [sid, candidate] of this.sessions.entries()) {
          if (sid !== sessionId && candidate.threadId === targetThreadId) {
            this.applyRolledBackSessionState(sid, candidate, updatedThread);
            migratedSession = true;
          }
        }
      }

      if (!this.isCurrentOp(sessionId, gen, seq)) {
        if (replacedOldThread && migratedSession) {
          store.unregisterBackgroundThread(targetThreadId);
          store.registerBackgroundThread(updatedThread.id);
        }
        return updatedThread;
      }

      const currentSession = this.sessions.get(sessionId);
      if (!currentSession || currentSession.threadId !== targetThreadId) {
        if (replacedOldThread && migratedSession) {
          store.unregisterBackgroundThread(targetThreadId);
          store.registerBackgroundThread(updatedThread.id);
          this.bump();
        }
        return updatedThread;
      }

      if (replacedOldThread) {
        store.unregisterBackgroundThread(targetThreadId);
        store.registerBackgroundThread(updatedThread.id);
      }
      this.applyRolledBackSessionState(sessionId, currentSession, updatedThread);
      this.bump();
      if (replacedOldThread) {
        void cleanupReplacedRollbackThread(targetThreadId, replacementThreadId);
      }
      return updatedThread;
    } finally {
      if (
        gen === this.registryGen &&
        this.rollbackTokenByThread.get(targetThreadId) === rollbackToken
      ) {
        this.rollbackTokenByThread.delete(targetThreadId);
        this.rollbackInFlightByThread.delete(targetThreadId);
        store.setRollbackInFlight(targetThreadId, false);
      }
    }
  }

  private applyRolledBackSessionState(
    sessionId: string,
    session: SessionRecord,
    updatedThread: Thread,
  ): void {
    session.threadId = updatedThread.id;
    if (typeof updatedThread.cwd === "string" && updatedThread.cwd) {
      session.cwd = updatedThread.cwd;
    }
    this.hydrateItemsInternal(sessionId, session, updatedThread.turns ?? []);
    session.lastTurnDiff = null;
    session.pendingDrain = false;
    session.pendingAutoCompact = false;
    session.errorText = "";
    session.quotaExhausted = false;
    session.lastCompletedTurn = null;
    session.turnPlan = null;
    session.hookRuns = [];
    this.clearSessionSafetyBuffering(session);

    const explicitName = updatedThread.name?.trim() || "";
    const preview = updatedThread.preview?.trim() || "";
    session.title =
      explicitName ||
      formatTabTitle(preview) ||
      this.extractTitleFromItems(session._items) ||
      DEFAULT_SIDE_CHAT_TITLE;
  }

  syncReplacedThread(previousThreadId: string, updatedThread: Thread): void {
    if (!previousThreadId || !updatedThread?.id || previousThreadId === updatedThread.id) {
      return;
    }
    let changed = false;
    this.clearLastTurnDiff(previousThreadId);
    this.clearLastTurnDiff(updatedThread.id);
    this.migrateReplacedThreadSets(previousThreadId, updatedThread.id);
    for (const [sid, session] of this.sessions.entries()) {
      if (session.threadId !== previousThreadId) continue;
      this.applyRolledBackSessionState(sid, session, updatedThread);
      changed = true;
    }
    if (changed) {
      store.unregisterBackgroundThread(previousThreadId);
      store.registerBackgroundThread(updatedThread.id);
      this.bump();
    }
  }

  private canReopenForLiveUpdate(
    session: SessionRecord,
    existing: UiItem,
    eventTurnId?: string,
  ): boolean {
    if (!existing.completed) return true;
    if (session.turnStatus !== "inProgress" || !session.activeTurnId) return false;
    if (existing.turnId !== session.activeTurnId) return false;
    if (eventTurnId && eventTurnId !== session.activeTurnId) return false;
    return true;
  }

  private resolveSessionProviderWindow(session: SessionRecord): number | null {
    const provider = store.provider;
    if (!provider) return null;
    if (provider.contextFromEnv) {
      return validContextWindow(provider.contextLength);
    }
    const activeModelId = session.model ?? provider.model ?? null;
    const matchedRouterModel =
      store.routerModels.length > 0 && activeModelId
        ? store.routerModels.find((m) => m.id === activeModelId)
        : undefined;
    return (
      resolveRouterModelContextWindow(
        activeModelId,
        matchedRouterModel ? matchedRouterModel.contextLength : provider.contextLength,
      ) ?? validContextWindow(provider.contextLength)
    );
  }

  private applyTextDelta(
    sessionId: string,
    session: SessionRecord,
    params: Record<string, unknown>,
    itemType: string,
    field: StreamTextField,
    updateRaw: ((prevRaw: Record<string, unknown>, nextText: string) => Record<string, unknown>) | null,
  ): boolean {
    const itemId = typeof params.itemId === "string" ? params.itemId : "";
    const delta = typeof params.delta === "string" ? params.delta : "";
    if (!itemId || !delta) return false;

    const byId = this.getByIdMap(sessionId);
    const truncatedSet = this.getTruncatedSet(sessionId);
    const existing = byId.get(itemId);
    if (existing && truncatedSet.has(itemId)) return false;

    const turnId =
      typeof params.turnId === "string" && params.turnId.length > 0 ? params.turnId : undefined;
    const shouldReopen = Boolean(
      existing?.completed && this.canReopenForLiveUpdate(session, existing, turnId),
    );
    if (existing && existing.completed && !shouldReopen) return false;

    const target =
      existing ??
      this.upsertItem(sessionId, session, itemId, itemType, undefined, undefined, turnId);
    if (!target || (target.completed && !shouldReopen)) return false;

    const { text: nextText, truncated } = appendBounded(target[field], delta);
    if (truncated) truncatedSet.add(target.id);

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
      if (updateRaw) {
        const prevRaw: unknown = target.raw;
        if (isRecord(prevRaw)) {
          patch.raw = updateRaw(prevRaw, nextText);
        }
      }
      changed = true;
    }

    if (changed) {
      this.updateItemRef(sessionId, session, target, patch);
      return true;
    }
    return !existing;
  }

  handleMessage = (msg: JsonRpcMessage): void => {
    if (msg.method === "__engine/exited") {
      this.rollbackInFlightByThread.clear();
      this.rollbackTokenByThread.clear();
      this.goalSeqBySession.clear();
      this.goalMutationInFlight.clear();
      const hadDiffs = Object.keys(this.lastTurnDiffByThread).length > 0;
      this.lastTurnDiffByThread = {};
      if (this.sessions.size === 0) {
        if (hadDiffs) this.bump();
        return;
      }
      for (const session of this.sessions.values()) {
        session.turnStatus = "idle";
        session.activeTurnId = null;
        session.turnStartedAt = null;
        session.lastTurnDiff = null;
        session.pendingDrain = false;
        session.pendingAutoCompact = false;
        session.loading = false;
        session.quotaExhausted = false;
        this.clearSessionSafetyBuffering(session);
        if (session.hookRuns.some((run) => run.status === "running")) {
          session.hookRuns = session.hookRuns.map((run) =>
            run.status === "running" ? { ...run, status: "stopped" } : run,
          );
        }
        let mcpChanged = false;
        const nextMcp: Record<string, McpStartupStatusRecord> = Object.create(null);
        for (const [name, rec] of Object.entries(session.mcpStartupByName)) {
          if (isActionableMcpStartupStatus(rec)) {
            nextMcp[name] = rec;
          } else {
            mcpChanged = true;
          }
        }
        if (mcpChanged) {
          session.mcpStartupByName = nextMcp;
        }
      }
      this.bump();
      return;
    }

    if (msg.method === "__engine/degraded") {
      const degradedParams = isRecord(msg.params) ? msg.params : {};
      const detail =
        typeof degradedParams.message === "string" && degradedParams.message.trim()
          ? stripControlChars(degradedParams.message).trim()
          : typeof degradedParams.reason === "string" && degradedParams.reason.trim()
            ? stripControlChars(degradedParams.reason).trim()
            : "Engine connection degraded; continuing with reduced reliability.";
      if (this.sessions.size === 0) return;
      for (const session of this.sessions.values()) {
        const signalId = `degraded:${session.threadId ?? session.sessionId}`;
        this.upsertSessionRealtimeSignal(
          session,
          {
            id: signalId,
            kind: "warning",
            threadId: session.threadId,
            turnId: session.activeTurnId,
            title: "Engine connection degraded",
            detail,
            tone: "warning",
            createdAt: Date.now(),
          },
          (existing) => existing.id === signalId,
        );
      }
      this.bump();
      return;
    }

    if (!msg.method || msg.id !== undefined) return;
    if (!isRecord(msg.params)) return;

    const params = msg.params;
    const threadId = typeof params.threadId === "string" && params.threadId ? params.threadId : null;
    if (!threadId) return;

    const sessionId = this.findSessionByThreadId(threadId);
    if (!sessionId) return;
    const session = this.sessions.get(sessionId);
    if (!session) return;

    switch (msg.method) {
      case "turn/plan/updated": {
        const plan = normalizeTurnPlanNotification(params, threadId);
        if (!plan) return;
        session.turnPlan = plan.plan.length === 0 ? null : plan;
        break;
      }
      case "thread/goal/updated": {
        const goal = normalizeThreadGoal(params.goal);
        if (!goal || goal.threadId !== threadId) return;
        this.bumpGoalSeq(sessionId);
        session.goal = goal;
        break;
      }
      case "thread/goal/cleared": {
        this.bumpGoalSeq(sessionId);
        if (session.goal === null) return;
        session.goal = null;
        break;
      }
      case "hook/started":
      case "hook/completed": {
        const run = normalizeHookRunNotification(params, threadId);
        if (!run) return;
        const idx = session.hookRuns.findIndex((entry) => entry.id === run.id);
        session.hookRuns =
          idx >= 0
            ? session.hookRuns.map((entry, i) => (i === idx ? run : entry))
            : [...session.hookRuns, run].slice(-12);
        break;
      }
      case "mcpServer/startupStatus/updated": {
        const rec = normalizeMcpStartupStatus(params);
        if (!rec) return;
        if (isActionableMcpStartupStatus(rec)) {
          session.mcpStartupByName = {
            ...session.mcpStartupByName,
            [rec.name]: rec,
          };
        } else if (Object.hasOwn(session.mcpStartupByName, rec.name)) {
          const nextMcp: Record<string, McpStartupStatusRecord> = Object.create(null);
          for (const [k, existing] of Object.entries(session.mcpStartupByName)) {
            if (k !== rec.name) nextMcp[k] = existing;
          }
          session.mcpStartupByName = nextMcp;
        } else {
          return;
        }
        break;
      }
      case "model/rerouted": {
        const fromModel =
          typeof params.fromModel === "string" ? stripControlChars(params.fromModel).trim() : "";
        const toModel =
          typeof params.toModel === "string" ? stripControlChars(params.toModel).trim() : "";
        if (!fromModel && !toModel) return;
        const turnId =
          typeof params.turnId === "string" && params.turnId.trim() ? params.turnId.trim() : null;
        const title = `Model rerouted: ${fromModel || "unknown"} → ${toModel || "unknown"}`;
        const detail = formatModelRerouteReason(
          typeof params.reason === "string" ? params.reason : null,
        );
        const id = `reroute:${threadId}:${turnId ?? ""}:${toModel}`;
        this.upsertSessionRealtimeSignal(
          session,
          {
            id,
            kind: "modelRerouted",
            threadId,
            turnId,
            title,
            detail,
            tone: "warning",
            createdAt: Date.now(),
          },
          (existing) => existing.id === id,
        );
        break;
      }
      case "model/safetyBuffering/updated": {
        const turnId =
          typeof params.turnId === "string" && params.turnId.trim() ? params.turnId.trim() : null;
        const key = `safety:${threadId}:${turnId ?? ""}`;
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
          this.upsertSessionRealtimeSignal(
            session,
            {
              id: key,
              kind: "safetyBuffering",
              threadId,
              turnId,
              title: `Safety check in progress (${modelName})`,
              detail: detailParts.length > 0 ? detailParts.join(" · ") : null,
              tone: "info",
              createdAt: Date.now(),
            },
            (existing) => existing.id === key,
          );
        } else if (params.showBufferingUi === false) {
          if (!this.clearSessionSafetyBuffering(session, turnId)) return;
        } else {
          return;
        }
        break;
      }
      case "warning": {
        const rawMessage =
          typeof params.message === "string" ? stripControlChars(params.message).trim() : "";
        if (rawMessage && isConfigStartupWarningMessage(rawMessage, store.configWarnings)) {
          store.recordConfigWarning({ summary: rawMessage, details: null, path: null }, true);
          break;
        }
        const signal = normalizeEngineWarningSignal({
          message: params.message,
          threadId,
          hasCustomProvider: Boolean(store.provider),
        });
        if (!signal) return;
        if (warningDismissalKeys(signal).some((key) => this.dismissedWarningKeys.has(key))) {
          return;
        }
        this.upsertSessionRealtimeSignal(
          session,
          signal,
          (existing) =>
            existing.kind === "warning" &&
            existing.threadId === threadId &&
            existing.title === signal.title,
        );
        break;
      }
      case "thread/compacted": {
        const turnId =
          typeof params.turnId === "string" && params.turnId.trim() ? params.turnId.trim() : null;
        const id = `compacted:${threadId}:${turnId ?? ""}`;
        this.upsertSessionRealtimeSignal(
          session,
          {
            id,
            kind: "contextCompacted",
            threadId,
            turnId,
            title: "Context compacted",
            detail: "Earlier conversation turns were summarized to free context window.",
            tone: "info",
            createdAt: Date.now(),
          },
          (existing) =>
            existing.kind === "contextCompacted" &&
            existing.threadId === threadId &&
            existing.turnId === turnId,
        );
        break;
      }
      case "turn/diff/updated": {
        const turnId = typeof params.turnId === "string" ? params.turnId : "";
        const diff = typeof params.diff === "string" ? params.diff : null;
        if (diff === null) return;
        const entry = { turnId, diff };
        session.lastTurnDiff = entry;
        const nextDiffs = new Map(Object.entries(this.lastTurnDiffByThread));
        nextDiffs.delete(threadId);
        nextDiffs.set(threadId, entry);
        pruneMapToMax(nextDiffs, 15);
        this.lastTurnDiffByThread = Object.fromEntries(nextDiffs);
        break;
      }
      case "turn/started": {
        session.turnStatus = "inProgress";
        session.pendingDrain = false;
        session.pendingAutoCompact = false;
        session.errorText = "";
        session.quotaExhausted = false;
        const turn = isRecord(params.turn) ? params.turn : null;
        const turnId = turn && typeof turn.id === "string" ? turn.id : null;
        if (turnId) {
          session.activeTurnId = turnId;
          const byId = this.getByIdMap(sessionId);
          for (let i = 0; i < session._items.length; i++) {
            const item = session._items[i];
            if (item.optimistic && item.turnId === null) {
              const updated: UiItem = { ...item, turnId };
              byId.set(updated.id, updated);
              this.mutateSessionItems(session, (items) => {
                items[i] = updated;
              });
            }
          }
        }
        session.turnStartedAt = Date.now();
        this.clearSessionSafetyBuffering(session);
        if (session.hookRuns.length > 0) {
          session.hookRuns = session.hookRuns.filter(
            (hook) => hook.status === "running" || (turnId !== null && hook.turnId === turnId),
          );
        }
        if (session.turnPlan && session.turnPlan.turnId !== (turnId ?? "")) {
          session.turnPlan = null;
        }
        break;
      }
      case "turn/completed": {
        session.turnStatus = "idle";
        const completedTurn = isRecord(params.turn) ? params.turn : null;
        const completedId =
          completedTurn && typeof completedTurn.id === "string"
            ? completedTurn.id
            : session.activeTurnId;
        const reported = completedTurn?.durationMs;
        const duration =
          typeof reported === "number" && Number.isFinite(reported) && reported >= 0
            ? reported
            : session.turnStartedAt !== null
              ? Date.now() - session.turnStartedAt
              : null;
        if (completedId && duration !== null) {
          session.turnDurations = { ...session.turnDurations, [completedId]: duration };
        }
        session.activeTurnId = null;
        session.turnStartedAt = null;
        this.clearSessionSafetyBuffering(session);
        const completedStatus =
          completedTurn && typeof completedTurn.status === "string" && completedTurn.status
            ? completedTurn.status
            : "completed";
        this.completedTurnSeq += 1;
        session.lastCompletedTurn = {
          seq: this.completedTurnSeq,
          turnId: completedId ?? null,
          status: completedStatus,
        };

        let failedErrorCombined = "";
        if (completedTurn?.status === "failed") {
          const turnError = isRecord(completedTurn.error) ? completedTurn.error : null;
          const message =
            turnError && typeof turnError.message === "string" && turnError.message
              ? turnError.message
              : "Turn failed.";
          const details =
            turnError &&
            typeof turnError.additionalDetails === "string" &&
            turnError.additionalDetails
              ? ` ${turnError.additionalDetails}`
              : "";
          failedErrorCombined = `${message}${details}`;
          session.errorText = failedErrorCombined;
          session.quotaExhausted = QUOTA_RE.test(failedErrorCombined);
        }

        const turnItems = Array.isArray(completedTurn?.items) ? completedTurn.items : [];
        const resolvedCompletedId =
          typeof completedId === "string" && completedId.length > 0 ? completedId : undefined;
        for (const rawItem of turnItems) {
          if (!isRecord(rawItem)) continue;
          const itemId = typeof rawItem.id === "string" ? rawItem.id : undefined;
          const itemType = typeof rawItem.type === "string" ? rawItem.type : undefined;
          this.upsertItem(
            sessionId,
            session,
            itemId,
            itemType,
            rawItem,
            true,
            resolvedCompletedId,
          );
          if (itemType === "userMessage") {
            this.maybeUpdateTitleFromUserMessage(session, rawItem);
          }
        }
        this.pruneOptimisticItemsForTurn(sessionId, session, resolvedCompletedId);

        const turnHadCompaction =
          turnItems.some(
            (rawItem) => isRecord(rawItem) && rawItem.type === "contextCompaction",
          ) ||
          (resolvedCompletedId !== undefined &&
            session._items.some(
              (item) =>
                item.type === "contextCompaction" && item.turnId === resolvedCompletedId,
            ));

        if (completedStatus === "completed" && !session.quotaExhausted) {
          if (session.queuedMessages.length > 0) {
            session.pendingDrain = true;
            session.pendingAutoCompact = false;
          } else if (!turnHadCompaction) {
            const resolved = resolveContextWindow({
              providerWindow: this.resolveSessionProviderWindow(session),
              usage: session.usage,
              autoCompactPercent: getAppearanceSnapshot().autoCompactPercent,
            });
            const usedTokens = activeContextTokens(session.usage);
            if (
              resolved &&
              resolved.autoCompactLimit !== null &&
              usedTokens >= resolved.autoCompactLimit
            ) {
              session.pendingAutoCompact = true;
            }
          }
        } else if (
          completedStatus === "failed" &&
          !session.quotaExhausted &&
          isContextOverflowErrorText(failedErrorCombined || session.errorText) &&
          session.queuedMessages.length === 0 &&
          !turnHadCompaction
        ) {
          session.pendingDrain = false;
          session.pendingAutoCompact = true;
        } else {
          session.pendingDrain = false;
          session.pendingAutoCompact = false;
        }

        if (completedStatus === "completed" || completedStatus === "failed") {
          let summary: string | null = null;
          if (completedStatus === "failed") {
            summary = failedErrorCombined || session.errorText || null;
          } else {
            for (let i = session._items.length - 1; i >= 0; i -= 1) {
              const item = session._items[i];
              if (item.type !== "agentMessage" || !item.completed) continue;
              const rawUnknown: unknown = item.raw;
              const rawText =
                isRecord(rawUnknown) && typeof rawUnknown.text === "string"
                  ? rawUnknown.text.trim()
                  : "";
              const text = item.agentText.trim() || rawText;
              if (text) {
                summary = text.slice(0, 200);
                break;
              }
            }
          }
          const threadTitle =
            session.title && session.title !== DEFAULT_SIDE_CHAT_TITLE
              ? `Side chat: ${session.title}`
              : "Side chat";
          try {
            void sendDesktopNotification({
              ...formatTurnCompletedNotification({
                status: completedStatus,
                threadTitle,
                summary,
              }),
              onlyWhenUnfocused: true,
            });
          } catch {
            // Guard against non-browser / non-Tauri test environments.
          }
        }
        break;
      }
      case "error": {
        if (params.willRetry !== false) return;
        const errObj = isRecord(params.error) ? params.error : null;
        const message = errObj && typeof errObj.message === "string" ? errObj.message : "";
        if (!message) return;
        session.errorText = message;
        session.quotaExhausted = QUOTA_RE.test(message);
        break;
      }
      case "item/started": {
        const rawItem = isRecord(params.item) ? params.item : null;
        if (!rawItem) return;
        const itemId = typeof rawItem.id === "string" ? rawItem.id : undefined;
        const itemType = typeof rawItem.type === "string" ? rawItem.type : undefined;
        const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
        this.upsertItem(sessionId, session, itemId, itemType, rawItem, false, turnId);
        if (itemType === "userMessage") {
          this.maybeUpdateTitleFromUserMessage(session, rawItem);
        }
        break;
      }
      case "item/completed": {
        const rawItem = isRecord(params.item) ? params.item : null;
        if (!rawItem) return;
        const itemId = typeof rawItem.id === "string" ? rawItem.id : undefined;
        const itemType = typeof rawItem.type === "string" ? rawItem.type : undefined;
        const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
        this.upsertItem(sessionId, session, itemId, itemType, rawItem, true, turnId);
        if (itemType === "userMessage") {
          this.maybeUpdateTitleFromUserMessage(session, rawItem);
        }
        break;
      }
      case "item/fileChange/patchUpdated": {
        const itemId = typeof params.itemId === "string" ? params.itemId : "";
        if (!itemId || !Array.isArray(params.changes)) return;
        const turnId =
          typeof params.turnId === "string" && params.turnId.length > 0 ? params.turnId : undefined;
        const existing = this.getByIdMap(sessionId).get(itemId);
        const shouldReopen = Boolean(
          existing?.completed && this.canReopenForLiveUpdate(session, existing, turnId),
        );
        if (existing?.completed && !shouldReopen) return;
        const hasValidChanges = params.changes.some(
          (entry: unknown) => entry !== null && typeof entry === "object",
        );
        if (!hasValidChanges) return;
        const target =
          existing ??
          this.upsertItem(
            sessionId,
            session,
            itemId,
            "fileChange",
            undefined,
            undefined,
            turnId,
          );
        if (!target || (target.completed && !shouldReopen)) return;
        const prevRawUnknown: unknown = target.raw;
        const prevRaw = isRecord(prevRawUnknown)
          ? prevRawUnknown
          : { id: target.id, type: "fileChange", status: "inProgress" };
        const patch: Partial<UiItem> = {
          raw: {
            ...prevRaw,
            changes: params.changes,
          },
        };
        if (shouldReopen) patch.completed = false;
        if (existing && turnId && existing.turnId !== turnId) patch.turnId = turnId;
        if (existing && existing.type === "unknown") patch.type = "fileChange";
        this.updateItemRef(sessionId, session, target, patch);
        break;
      }
      case "item/agentMessage/delta": {
        if (
          !this.applyTextDelta(
            sessionId,
            session,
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
        if (
          !this.applyTextDelta(
            sessionId,
            session,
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
      case "item/plan/delta": {
        if (
          !this.applyTextDelta(
            sessionId,
            session,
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
        if (
          !this.applyTextDelta(
            sessionId,
            session,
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
        if (
          !this.applyTextDelta(
            sessionId,
            session,
            params,
            "fileChange",
            "outputText",
            null,
          )
        ) {
          return;
        }
        break;
      }
      case "item/mcpToolCall/progress": {
        const itemId = typeof params.itemId === "string" ? params.itemId : "";
        const message =
          typeof params.message === "string" ? stripControlChars(params.message).trim() : "";
        if (!itemId || !message) return;
        const turnId =
          typeof params.turnId === "string" && params.turnId.length > 0 ? params.turnId : undefined;
        const existing = this.getByIdMap(sessionId).get(itemId);
        const shouldReopen = Boolean(
          existing?.completed && this.canReopenForLiveUpdate(session, existing, turnId),
        );
        if (existing?.completed && !shouldReopen) return;
        const target =
          existing ??
          this.upsertItem(
            sessionId,
            session,
            itemId,
            "mcpToolCall",
            undefined,
            undefined,
            turnId,
          );
        if (!target || (target.completed && !shouldReopen)) return;
        const prevRawUnknown: unknown = target.raw;
        const prevRaw = isRecord(prevRawUnknown)
          ? prevRawUnknown
          : syntheticItem(target.id, "mcpToolCall");
        const prevMessages = Array.isArray(prevRaw.progressMessages)
          ? (prevRaw.progressMessages as string[])
          : [];
        const nextMessages = [...prevMessages, message].slice(-10);
        const patch: Partial<UiItem> = {
          raw: {
            ...prevRaw,
            progressMessages: nextMessages,
          },
        };
        if (shouldReopen) patch.completed = false;
        if (existing && turnId && existing.turnId !== turnId) patch.turnId = turnId;
        if (existing && existing.type === "unknown") patch.type = "mcpToolCall";
        this.updateItemRef(sessionId, session, target, patch);
        break;
      }
      case "item/commandExecution/terminalInteraction": {
        const itemId = typeof params.itemId === "string" ? params.itemId : "";
        const processId =
          typeof params.processId === "string" ? stripControlChars(params.processId) : "";
        const stdin = typeof params.stdin === "string" ? stripControlChars(params.stdin) : "";
        if (!itemId || (!processId && !stdin)) return;
        const turnId =
          typeof params.turnId === "string" && params.turnId.length > 0 ? params.turnId : undefined;
        const existing = this.getByIdMap(sessionId).get(itemId);
        const shouldReopen = Boolean(
          existing?.completed && this.canReopenForLiveUpdate(session, existing, turnId),
        );
        if (existing?.completed && !shouldReopen) return;
        const target =
          existing ??
          this.upsertItem(
            sessionId,
            session,
            itemId,
            "commandExecution",
            undefined,
            undefined,
            turnId,
          );
        if (!target || (target.completed && !shouldReopen)) return;
        const prevRawUnknown: unknown = target.raw;
        const prevRaw = isRecord(prevRawUnknown)
          ? prevRawUnknown
          : syntheticItem(target.id, "commandExecution");
        const prevInteractions = Array.isArray(prevRaw.terminalInteractions)
          ? (prevRaw.terminalInteractions as TerminalInteractionEntry[])
          : [];
        const nextInteractions: TerminalInteractionEntry[] = [
          ...prevInteractions,
          { processId, stdin },
        ].slice(-10);
        const patch: Partial<UiItem> = {
          raw: {
            ...prevRaw,
            terminalInteractions: nextInteractions,
          },
        };
        if (shouldReopen) patch.completed = false;
        if (existing && turnId && existing.turnId !== turnId) patch.turnId = turnId;
        if (existing && existing.type === "unknown") patch.type = "commandExecution";
        this.updateItemRef(sessionId, session, target, patch);
        break;
      }
      case "thread/name/updated": {
        const trimmed = typeof params.threadName === "string" ? params.threadName.trim() : "";
        session.title =
          trimmed || this.extractTitleFromItems(session._items) || DEFAULT_SIDE_CHAT_TITLE;
        break;
      }
      case "thread/settings/updated": {
        const settings = isRecord(params.threadSettings) ? params.threadSettings : null;
        if (!settings) return;
        const activeProfile = isRecord(settings.activePermissionProfile)
          ? settings.activePermissionProfile
          : null;
        this.applyMeta(session, {
          model: typeof settings.model === "string" ? settings.model : undefined,
          effort:
            "effort" in settings
              ? typeof settings.effort === "string"
                ? settings.effort
                : null
              : undefined,
          permissionProfile:
            "activePermissionProfile" in settings
              ? typeof activeProfile?.id === "string"
                ? activeProfile.id
                : null
              : undefined,
        });
        break;
      }
      case "thread/tokenUsage/updated": {
        if (!isThreadTokenUsage(params.tokenUsage)) return;
        session.usage = params.tokenUsage;
        break;
      }
      default:
        return;
    }

    this.bump();
  };
}

export const sideChatRegistry = new SideChatRegistry();
