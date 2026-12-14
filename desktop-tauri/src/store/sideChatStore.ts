import { DEFAULT_PERMISSION_ID } from "../lib/api/permissions";
import { readThread, resumeThread, startThread, updateThreadSettings } from "../lib/api/threads";
import { clampText } from "../lib/format/safeText";
import type { Thread } from "../lib/protocol/v2/Thread";
import type { ThreadTokenUsage } from "../lib/protocol/v2/ThreadTokenUsage";
import type { JsonRpcMessage } from "../lib/rpc";
import { store, type UiItem } from "./appStore";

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
  usage: ThreadTokenUsage | null;
  model: string | null;
  effort: string | null;
  permissionProfile: string | null;
  loading: boolean;
  errorText: string;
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
  private sessions = new Map<string, SideChatSession>();
  private byId = new Map<string, Map<string, UiItem>>();
  private truncatedItems = new Map<string, Set<string>>();
  private opSeq = new Map<string, number>();
  private opCounter = 0;
  private registryGen = 0;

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

  private getTruncatedSet(sessionId: string): Set<string> {
    let set = this.truncatedItems.get(sessionId);
    if (!set) {
      set = new Set<string>();
      this.truncatedItems.set(sessionId, set);
    }
    return set;
  }

  private resetTranscript(sessionId: string, session: SideChatSession): void {
    session.items = [];
    session.turnDurations = {};
    this.byId.get(sessionId)?.clear();
    this.truncatedItems.get(sessionId)?.clear();
  }

  private upsertItem(
    sessionId: string,
    session: SideChatSession,
    id: string | undefined,
    type?: string,
    raw?: unknown,
    completed?: boolean,
    turnId?: string | null,
  ): UiItem | null {
    if (!id) return null;

    const byId = this.getByIdMap(sessionId);
    const truncatedSet = this.getTruncatedSet(sessionId);
    let item = byId.get(id);

    if (!item) {
      const resolved = type ?? "unknown";
      let initialRaw = isRecord(raw) ? { ...raw } : syntheticItem(id, resolved);
      if (typeof initialRaw.type !== "string") {
        initialRaw = { ...initialRaw, type: resolved };
      }
      item = makeItem(id, resolved, initialRaw, truncatedSet);
      item.turnId = turnId ?? session.activeTurnId;
      byId.set(id, item);
      session.items = [...session.items, item];
    } else {
      if (turnId && item.turnId !== turnId) item.turnId = turnId;
      // A late `item/started` snapshot must never reopen a finished item.
      if (completed === false && item.completed) return item;

      if (type && item.type === "unknown") item.type = type;
      if (isRecord(raw)) {
        let nextRaw: Record<string, unknown> = { ...raw };
        if (typeof nextRaw.type !== "string") {
          nextRaw.type = item.type;
        }
        if (item.type === "fileChange") {
          const incomingChanges = nextRaw.changes;
          const prevRaw: unknown = item.raw;
          const prevChanges = isRecord(prevRaw) ? prevRaw.changes : undefined;
          if (
            (!Array.isArray(incomingChanges) || incomingChanges.length === 0) &&
            Array.isArray(prevChanges) &&
            prevChanges.length > 0
          ) {
            nextRaw = { ...nextRaw, changes: prevChanges };
          }
        }
        item.raw = nextRaw;
        seedAccumulators(item, nextRaw, truncatedSet);
      }
    }

    if (completed !== undefined) item.completed = completed;
    return item;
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

  ensureSession(sessionId: string, initialCwd: string): SideChatSession {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;

    const session: SideChatSession = {
      sessionId,
      threadId: null,
      title: DEFAULT_SIDE_CHAT_TITLE,
      cwd: initialCwd,
      items: [],
      turnStatus: "idle",
      activeTurnId: null,
      turnStartedAt: null,
      turnDurations: {},
      usage: null,
      model: null,
      effort: null,
      permissionProfile: null,
      loading: false,
      errorText: "",
    };
    this.sessions.set(sessionId, session);
    this.byId.set(sessionId, new Map<string, UiItem>());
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
      store.unregisterBackgroundThread(session.threadId);
    }
    this.sessions.delete(sessionId);
    this.byId.delete(sessionId);
    this.truncatedItems.delete(sessionId);
    this.opSeq.delete(sessionId);
    this.bumpImmediate();
  }

  detachSessionThread(sessionId: string): void {
    this.nextOpSeq(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (session.threadId) {
      store.unregisterBackgroundThread(session.threadId);
    }
    session.threadId = null;
    session.loading = false;
    session.turnStatus = "idle";
    session.activeTurnId = null;
    session.turnStartedAt = null;
    this.bump();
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
    this.truncatedItems.clear();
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
    if (!session || session.errorText === "") return;
    session.errorText = "";
    this.bump();
  }

  pushError(sessionId: string, message: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.errorText = message;
    this.bump();
  }

  setThreadMeta(sessionId: string, meta: SideChatThreadMeta): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.applyMeta(session, meta);
    this.bump();
  }

  hydrateItems(sessionId: string, turns: unknown[]): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.hydrateItemsInternal(sessionId, session, turns);
    this.bump();
  }

  private hydrateItemsInternal(
    sessionId: string,
    session: SideChatSession,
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
      return typeof value === "number" ? value : Number.NaN;
    };
    const ordered = list.every((turn) => !Number.isNaN(startedAt(turn)))
      ? [...list].sort((a, b) => startedAt(a) - startedAt(b))
      : list;

    for (const turn of ordered) {
      if (!isRecord(turn)) continue;
      const turnId = typeof turn.id === "string" ? turn.id : undefined;
      const duration = turn.durationMs;
      if (turnId && typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
        session.turnDurations = { ...session.turnDurations, [turnId]: duration };
      }
      const items = turn.items;
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (!isRecord(item) || typeof item.id !== "string") continue;
        const stored = this.upsertItem(
          sessionId,
          session,
          item.id,
          typeof item.type === "string" ? item.type : "unknown",
          item,
          true,
        );
        if (stored && turnId) stored.turnId = turnId;
      }
    }

    const last = ordered[ordered.length - 1];
    if (isRecord(last) && last.status === "inProgress") {
      session.turnStatus = "inProgress";
      session.activeTurnId = typeof last.id === "string" ? last.id : null;
      const started = typeof last.startedAt === "number" ? last.startedAt * 1000 : Date.now();
      session.turnStartedAt = started > 0 ? started : Date.now();
    }
  }

  async startNewThread(sessionId: string, folder: string): Promise<string | null> {
    const session = this.ensureSession(sessionId, folder);
    const gen = this.registryGen;
    const seq = this.nextOpSeq(sessionId);

    session.loading = true;
    session.errorText = "";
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
        this.bump();
        return null;
      }

      if (currentSession.threadId && currentSession.threadId !== newThreadId) {
        store.unregisterBackgroundThread(currentSession.threadId);
      }
      store.registerBackgroundThread(newThreadId);

      this.resetTranscript(sessionId, currentSession);
      currentSession.usage = null;
      currentSession.turnStatus = "idle";
      currentSession.activeTurnId = null;
      currentSession.turnStartedAt = null;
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
      currentSession.loading = false;
      this.bump();

      await updateThreadSettings({
        threadId: newThreadId,
        permissions: DEFAULT_PERMISSION_ID,
      })
        .then(() => {
          if (!this.isCurrentOp(sessionId, gen, seq)) return;
          const activeSession = this.sessions.get(sessionId);
          if (activeSession && activeSession.threadId === newThreadId) {
            activeSession.permissionProfile = DEFAULT_PERMISSION_ID;
            this.bump();
          }
        })
        .catch((err: unknown) => {
          console.warn("side chat default permission profile failed:", err);
        });

      return this.isCurrentOp(sessionId, gen, seq) ? newThreadId : null;
    } catch (err) {
      if (this.isCurrentOp(sessionId, gen, seq)) {
        const currentSession = this.sessions.get(sessionId);
        if (currentSession) {
          currentSession.loading = false;
          currentSession.errorText = errorMessage(err);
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

      if (currentSession.threadId && currentSession.threadId !== targetThreadId) {
        store.unregisterBackgroundThread(currentSession.threadId);
      }
      store.registerBackgroundThread(targetThreadId);
      currentSession.threadId = targetThreadId;

      this.hydrateItemsInternal(sessionId, currentSession, turns);

      const explicitName =
        result?.thread?.name?.trim() || fallbackThread?.name?.trim() || "";
      const preview =
        result?.thread?.preview?.trim() || fallbackThread?.preview?.trim() || "";
      currentSession.title =
        explicitName ||
        formatTabTitle(preview) ||
        this.extractTitleFromItems(currentSession.items) ||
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
          currentSession.loading = false;
          currentSession.errorText = errorMessage(err);
          this.bump();
        }
      }
      return false;
    }
  }

  private applyTextDelta(
    sessionId: string,
    session: SideChatSession,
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
    if (existing && (existing.completed || truncatedSet.has(itemId))) return false;

    const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
    const turnChanged =
      Boolean(existing) &&
      typeof turnId === "string" &&
      turnId.length > 0 &&
      existing?.turnId !== turnId;

    const item = this.upsertItem(sessionId, session, itemId, itemType, undefined, undefined, turnId);
    if (!item || item.completed) return false;

    const { text: nextText, truncated } = appendBounded(item[field], delta);
    if (truncated) truncatedSet.add(item.id);
    if (nextText === item[field]) {
      return !existing || turnChanged;
    }

    item[field] = nextText;
    if (updateRaw) {
      const prevRaw: unknown = item.raw;
      if (isRecord(prevRaw)) {
        item.raw = updateRaw(prevRaw, nextText);
      }
    }
    return true;
  }

  handleMessage = (msg: JsonRpcMessage): void => {
    if (msg.method === "__engine/exited" || msg.method === "__codex_rpc_eof__") {
      if (this.sessions.size === 0) return;
      for (const session of this.sessions.values()) {
        session.turnStatus = "idle";
        session.activeTurnId = null;
        session.turnStartedAt = null;
        session.loading = false;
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
      case "turn/started": {
        session.turnStatus = "inProgress";
        session.errorText = "";
        const turn = isRecord(params.turn) ? params.turn : null;
        const turnId = turn && typeof turn.id === "string" ? turn.id : null;
        if (turnId) session.activeTurnId = turnId;
        session.turnStartedAt = Date.now();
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
          session.errorText = `${message}${details}`;
        }

        const turnItems = Array.isArray(completedTurn?.items) ? completedTurn.items : [];
        for (const rawItem of turnItems) {
          if (!isRecord(rawItem)) continue;
          const itemId = typeof rawItem.id === "string" ? rawItem.id : undefined;
          const itemType = typeof rawItem.type === "string" ? rawItem.type : undefined;
          const merged = this.upsertItem(
            sessionId,
            session,
            itemId,
            itemType,
            rawItem,
            true,
            completedId,
          );
          if (merged && completedId) merged.turnId = completedId;
          if (itemType === "userMessage") {
            this.maybeUpdateTitleFromUserMessage(session, rawItem);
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
        const existing = this.getByIdMap(sessionId).get(itemId);
        if (existing?.completed) return;
        const hasValidChanges = params.changes.some(
          (entry: unknown) => entry !== null && typeof entry === "object",
        );
        if (!hasValidChanges) return;
        const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
        const item = this.upsertItem(
          sessionId,
          session,
          itemId,
          "fileChange",
          undefined,
          undefined,
          turnId,
        );
        if (!item || item.completed) return;
        const prevRawUnknown: unknown = item.raw;
        const prevRaw = isRecord(prevRawUnknown)
          ? prevRawUnknown
          : { id: item.id, type: "fileChange", status: "inProgress" };
        item.raw = {
          ...prevRaw,
          changes: params.changes,
        };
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
      case "thread/name/updated": {
        const trimmed = typeof params.threadName === "string" ? params.threadName.trim() : "";
        session.title =
          trimmed || this.extractTitleFromItems(session.items) || DEFAULT_SIDE_CHAT_TITLE;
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
