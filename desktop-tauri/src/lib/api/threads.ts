import { onConnectionReset, rpcRequest } from "../rpc";
import { isUnsupportedMethodError } from "./tasks";
import type { SortDirection } from "../protocol/v2/SortDirection";
import type { Thread } from "../protocol/v2/Thread";
import type { ThreadArchiveParams } from "../protocol/v2/ThreadArchiveParams";
import type { ThreadArchiveResponse } from "../protocol/v2/ThreadArchiveResponse";
import type { ThreadCompactStartParams } from "../protocol/v2/ThreadCompactStartParams";
import type { ThreadCompactStartResponse } from "../protocol/v2/ThreadCompactStartResponse";
import type { ThreadDeleteParams } from "../protocol/v2/ThreadDeleteParams";
import type { ThreadDeleteResponse } from "../protocol/v2/ThreadDeleteResponse";
import type { ThreadForkParams } from "../protocol/v2/ThreadForkParams";
import type { ThreadForkResponse } from "../protocol/v2/ThreadForkResponse";
import type { ThreadItem } from "../protocol/v2/ThreadItem";
import type { ThreadListParams } from "../protocol/v2/ThreadListParams";
import type { ThreadListResponse } from "../protocol/v2/ThreadListResponse";
import type { ThreadReadParams } from "../protocol/v2/ThreadReadParams";
import type { ThreadReadResponse } from "../protocol/v2/ThreadReadResponse";
import type { ThreadResumeParams } from "../protocol/v2/ThreadResumeParams";
import type { ThreadResumeResponse } from "../protocol/v2/ThreadResumeResponse";
import type { ThreadRollbackParams } from "../protocol/v2/ThreadRollbackParams";
import type { ThreadRollbackResponse } from "../protocol/v2/ThreadRollbackResponse";
import type { ThreadSearchParams } from "../protocol/v2/ThreadSearchParams";
import type { ThreadSearchResponse } from "../protocol/v2/ThreadSearchResponse";
import type { ThreadSetNameParams } from "../protocol/v2/ThreadSetNameParams";
import type { ThreadSetNameResponse } from "../protocol/v2/ThreadSetNameResponse";
import type { ThreadSettingsUpdateParams } from "../protocol/v2/ThreadSettingsUpdateParams";
import type { ThreadSettingsUpdateResponse } from "../protocol/v2/ThreadSettingsUpdateResponse";
import type { ThreadStartParams } from "../protocol/v2/ThreadStartParams";
import type { ThreadStartResponse } from "../protocol/v2/ThreadStartResponse";
import type { ThreadTurnsItemsListResponse } from "../protocol/v2/ThreadTurnsItemsListResponse";
import type { ThreadTurnsListParams } from "../protocol/v2/ThreadTurnsListParams";
import type { ThreadTurnsListResponse } from "../protocol/v2/ThreadTurnsListResponse";
import type { ThreadUnarchiveParams } from "../protocol/v2/ThreadUnarchiveParams";
import type { ThreadUnarchiveResponse } from "../protocol/v2/ThreadUnarchiveResponse";
import type { Turn } from "../protocol/v2/Turn";

export type ThreadItemsListQueryParams = {
  threadId: string;
  turnId?: string | null;
  cursor?: string | null;
  limit?: number | null;
  sortDirection?: SortDirection | null;
};

export type RollbackThreadOptions = ThreadRollbackParams & {
  beforeTurnId?: string | null;
};

export type ForkThreadParams = ThreadForkParams & {
  lastTurnId?: string | null;
  beforeTurnId?: string | null;
};

const LEGACY_OR_UNSUPPORTED_HISTORY_RE =
  /not supported yet|only supports paginated threads|do not support thread\/revert|no rollout found/i;

let rollbackRpcSupported: boolean | null = null;
let legacyTurnsItemsRpcSupported: boolean | null = null;

export function resetThreadRpcCaches(): void {
  rollbackRpcSupported = null;
  legacyTurnsItemsRpcSupported = null;
}

onConnectionReset(resetThreadRpcCaches);

function isMethodNotFoundError(err: unknown): boolean {
  const msg = extractErrorMessage(err).toLowerCase();
  return msg.includes("-32601") || msg.includes("method not found");
}

function extractErrorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === "string") return rec.message;
    if ("error" in rec && rec.error !== undefined && rec.error !== err) {
      return extractErrorMessage(rec.error);
    }
  }
  return "";
}

function isLegacyOrUnsupportedHistoryError(err: unknown): boolean {
  if (isUnsupportedMethodError(err)) return true;
  return LEGACY_OR_UNSUPPORTED_HISTORY_RE.test(extractErrorMessage(err));
}

function isUnknownFieldError(err: unknown): boolean {
  const msg = extractErrorMessage(err).toLowerCase();
  return msg.includes("unknown field") || msg.includes("unknown variant") || msg.includes("-32602");
}

function normalizeThreadItemRows(rows: unknown): ThreadItem[] {
  if (!Array.isArray(rows)) return [];
  const items: ThreadItem[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const rec = row as Record<string, unknown>;
    if (
      "item" in rec &&
      rec.item &&
      typeof rec.item === "object" &&
      "type" in (rec.item as Record<string, unknown>)
    ) {
      const inner = { ...(rec.item as Record<string, unknown>) };
      if (inner.startedAtMs === undefined && rec.startedAtMs !== undefined) {
        inner.startedAtMs = rec.startedAtMs;
      }
      if (inner.completedAtMs === undefined && rec.completedAtMs !== undefined) {
        inner.completedAtMs = rec.completedAtMs;
      }
      items.push(inner as unknown as ThreadItem);
    } else if ("type" in rec) {
      items.push(rec as unknown as ThreadItem);
    }
  }
  return items;
}

function normalizeItemsPageResponse(raw: unknown): ThreadTurnsItemsListResponse {
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    data: normalizeThreadItemRows(rec.data),
    nextCursor: typeof rec.nextCursor === "string" ? rec.nextCursor : null,
    backwardsCursor: typeof rec.backwardsCursor === "string" ? rec.backwardsCursor : null,
  };
}

/** List threads. Omit params to let the engine apply its own default page size. */
export function listThreads(
  params: ThreadListParams = {},
): Promise<ThreadListResponse> {
  return rpcRequest<ThreadListResponse>("thread/list", params);
}

/** Start a new thread. */
export function startThread(params: ThreadStartParams = {}): Promise<ThreadStartResponse> {
  return rpcRequest<ThreadStartResponse>("thread/start", params);
}

/** Read a thread, optionally hydrating its turns. */
export function readThread(params: ThreadReadParams): Promise<ThreadReadResponse> {
  return rpcRequest<ThreadReadResponse>("thread/read", params);
}

/** Resume an existing thread. */
export function resumeThread(params: ThreadResumeParams): Promise<ThreadResumeResponse> {
  return rpcRequest<ThreadResumeResponse>("thread/resume", params);
}

/** Rename a thread. */
export function renameThread(params: ThreadSetNameParams): Promise<ThreadSetNameResponse> {
  return rpcRequest<ThreadSetNameResponse>("thread/name/set", params);
}

/**
 * Change model, effort, or permissions for subsequent turns without starting
 * one. Omitted fields keep their current value.
 */
export function updateThreadSettings(
  params: ThreadSettingsUpdateParams,
): Promise<ThreadSettingsUpdateResponse> {
  return rpcRequest<ThreadSettingsUpdateResponse>("thread/settings/update", params);
}

/** Archive a thread. */
export function archiveThread(params: ThreadArchiveParams): Promise<ThreadArchiveResponse> {
  return rpcRequest<ThreadArchiveResponse>("thread/archive", params);
}

/** Unarchive a previously archived thread. */
export function unarchiveThread(
  params: ThreadUnarchiveParams,
): Promise<ThreadUnarchiveResponse> {
  return rpcRequest<ThreadUnarchiveResponse>("thread/unarchive", params);
}

/** Fork an existing thread into a new thread. */
export function forkThread(params: ForkThreadParams): Promise<ThreadForkResponse> {
  return rpcRequest<ThreadForkResponse>("thread/fork", params);
}

/** Search threads by text query. */
export function searchThreads(params: ThreadSearchParams): Promise<ThreadSearchResponse> {
  return rpcRequest<ThreadSearchResponse>("thread/search", params);
}

/** Permanently delete a thread. */
export function deleteThread(params: ThreadDeleteParams): Promise<ThreadDeleteResponse> {
  return rpcRequest<ThreadDeleteResponse>("thread/delete", params);
}

/** Page through a thread's turns. */
export function listTurns(params: ThreadTurnsListParams): Promise<ThreadTurnsListResponse> {
  return rpcRequest<ThreadTurnsListResponse>("thread/turns/list", params);
}

/**
 * Page through a thread's items (`thread/items/list` in upstream `codex app-server`),
 * with automatic fallback to legacy `thread/turns/items/list` or `thread/read` hydration.
 */
export async function listItems(
  params: ThreadItemsListQueryParams,
): Promise<ThreadTurnsItemsListResponse> {
  const wireParams: Record<string, unknown> = {
    threadId: params.threadId,
    ...(typeof params.turnId === "string" && params.turnId ? { turnId: params.turnId } : {}),
    ...(params.cursor != null ? { cursor: params.cursor } : {}),
    ...(params.limit != null ? { limit: params.limit } : {}),
    ...(params.sortDirection != null ? { sortDirection: params.sortDirection } : {}),
  };

  try {
    const res = await rpcRequest<unknown>("thread/items/list", wireParams);
    return normalizeItemsPageResponse(res);
  } catch (err) {
    if (!isLegacyOrUnsupportedHistoryError(err)) {
      throw err;
    }
  }

  if (
    typeof params.turnId === "string" &&
    params.turnId &&
    legacyTurnsItemsRpcSupported !== false
  ) {
    try {
      const legacyRes = await rpcRequest<unknown>("thread/turns/items/list", wireParams);
      legacyTurnsItemsRpcSupported = true;
      return normalizeItemsPageResponse(legacyRes);
    } catch (err) {
      if (isMethodNotFoundError(err)) {
        legacyTurnsItemsRpcSupported = false;
      } else if (!isLegacyOrUnsupportedHistoryError(err)) {
        throw err;
      }
    }
  }

  const readRes = await readThread({ threadId: params.threadId, includeTurns: true });
  const turns = Array.isArray(readRes?.thread?.turns) ? readRes.thread.turns : [];
  let items: ThreadItem[] = [];
  if (typeof params.turnId === "string" && params.turnId) {
    const target = turns.find((turn) => turn.id === params.turnId);
    items = Array.isArray(target?.items) ? [...target.items] : [];
  } else {
    for (const turn of turns) {
      if (Array.isArray(turn.items)) {
        items.push(...turn.items);
      }
    }
  }

  if (params.sortDirection === "desc") {
    items = items.reverse();
  }

  let offset = 0;
  if (typeof params.cursor === "string" && params.cursor.startsWith("offset:")) {
    const parsed = Number.parseInt(params.cursor.slice("offset:".length), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      offset = parsed;
    }
  }
  const limit =
    typeof params.limit === "number" && Number.isFinite(params.limit) && params.limit > 0
      ? Math.floor(params.limit)
      : items.length;
  const pageItems = items.slice(offset, offset + limit);
  const nextOffset = offset + pageItems.length;

  return {
    data: pageItems,
    nextCursor: nextOffset < items.length ? `offset:${nextOffset}` : null,
    backwardsCursor: null,
  };
}

/** Ask the engine to compact the thread's context (`thread/compact/start`). */
export function compactThread(params: ThreadCompactStartParams): Promise<ThreadCompactStartResponse> {
  return rpcRequest<ThreadCompactStartResponse>("thread/compact/start", params);
}

async function hydratePaginatedTurns(thread: Thread): Promise<Thread> {
  const hydrated: Turn[] = [];
  let cursor: string | null = null;
  for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
    const page = await listTurns({
      threadId: thread.id,
      sortDirection: "asc",
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    const pageTurns = Array.isArray(page?.data) ? page.data : [];
    for (const turn of pageTurns) {
      if (Array.isArray(turn.items) && turn.items.length > 0) {
        hydrated.push(turn);
        continue;
      }
      const turnItems: ThreadItem[] = [];
      let itemCursor: string | null = null;
      for (let itemPageIndex = 0; itemPageIndex < 10; itemPageIndex += 1) {
        const itemPage = await listItems({
          threadId: thread.id,
          turnId: turn.id,
          sortDirection: "asc",
          limit: 100,
          ...(itemCursor ? { cursor: itemCursor } : {}),
        });
        if (Array.isArray(itemPage.data) && itemPage.data.length > 0) {
          turnItems.push(...itemPage.data);
        }
        if (!itemPage.nextCursor || itemPage.nextCursor === itemCursor) {
          break;
        }
        itemCursor = itemPage.nextCursor;
      }
      hydrated.push({
        ...turn,
        items: turnItems,
      });
    }
    if (!page?.nextCursor || page.nextCursor === cursor) {
      break;
    }
    cursor = page.nextCursor;
  }
  return {
    ...thread,
    turns: hydrated,
  };
}

/**
 * Clean up the superseded thread left behind when a rollback on a Legacy
 * upstream engine thread had to replace history via `thread/fork`.
 * Call ONLY after stores have switched active thread references to `currentThreadId`.
 */
export async function cleanupReplacedRollbackThread(
  previousThreadId: string,
  currentThreadId: string,
): Promise<void> {
  if (!previousThreadId || !currentThreadId || previousThreadId === currentThreadId) {
    return;
  }
  try {
    await deleteThread({ threadId: previousThreadId });
  } catch {
    await archiveThread({ threadId: previousThreadId }).catch(() => undefined);
  }
}

/**
 * Roll back the last `numTurns` turns from a thread's history.
 *
 * Tier 1: `thread/rollback` (verification mock or engines exposing it directly).
 * Tier 2: `thread/revert` + paginated hydration (`codex app-server` paginated threads).
 * Tier 3: `thread/fork({ beforeTurnId })` (`codex app-server` legacy threads).
 */
export async function rollbackThread(
  params: RollbackThreadOptions,
): Promise<ThreadRollbackResponse> {
  if (rollbackRpcSupported !== false) {
    try {
      const res = await rpcRequest<ThreadRollbackResponse>("thread/rollback", {
        threadId: params.threadId,
        numTurns: params.numTurns,
      });
      rollbackRpcSupported = true;
      return res;
    } catch (err) {
      if (!isMethodNotFoundError(err)) {
        throw err;
      }
      rollbackRpcSupported = false;
    }
  }

  let sourceThread: Thread | null = null;
  try {
    const readRes = await readThread({ threadId: params.threadId, includeTurns: true });
    sourceThread = readRes?.thread ?? null;
  } catch (err) {
    if (!isLegacyOrUnsupportedHistoryError(err)) {
      throw err;
    }
  }

  const inlineTurns = Array.isArray(sourceThread?.turns) ? sourceThread.turns : [];
  let beforeTurnId =
    typeof params.beforeTurnId === "string" && params.beforeTurnId.trim()
      ? params.beforeTurnId.trim()
      : "";

  if (!beforeTurnId) {
    if (inlineTurns.length > 0) {
      if (params.numTurns > inlineTurns.length) {
        throw new Error("Rollback turn count exceeds thread history.");
      }
      beforeTurnId = inlineTurns[inlineTurns.length - params.numTurns]?.id ?? "";
    } else {
      const descPage = await listTurns({
        threadId: params.threadId,
        sortDirection: "desc",
        limit: params.numTurns,
      });
      const descTurns = Array.isArray(descPage?.data) ? descPage.data : [];
      if (descTurns.length < params.numTurns) {
        throw new Error("Rollback turn count exceeds thread history.");
      }
      beforeTurnId = descTurns[params.numTurns - 1]?.id ?? "";
    }
  }

  if (!beforeTurnId) {
    throw new Error("Unable to locate the turn to roll back from.");
  }

  const keepTurns: Turn[] = (() => {
    if (inlineTurns.length === 0) return [];
    const idx = inlineTurns.findIndex((turn) => turn.id === beforeTurnId);
    if (idx >= 0) return inlineTurns.slice(0, idx);
    return inlineTurns.slice(0, Math.max(0, inlineTurns.length - params.numTurns));
  })();

  // Tier 2: Paginated threads support in-place `thread/revert`.
  try {
    const reverted = await rpcRequest<{ thread: Thread }>("thread/revert", {
      threadId: params.threadId,
      beforeTurnId,
    });
    if (reverted?.thread && typeof reverted.thread.id === "string") {
      if (Array.isArray(reverted.thread.turns) && reverted.thread.turns.length > 0) {
        return { thread: reverted.thread };
      }
      const hydrated = await hydratePaginatedTurns(reverted.thread).catch(() => ({
        ...reverted.thread,
        turns: keepTurns,
      }));
      return { thread: hydrated };
    }
  } catch (err) {
    if (!isLegacyOrUnsupportedHistoryError(err)) {
      throw err;
    }
  }

  // Tier 3: Legacy threads on upstream `codex app-server` slice via `thread/fork`.
  let forked: ThreadForkResponse | null = null;
  try {
    forked = await rpcRequest<ThreadForkResponse>("thread/fork", {
      threadId: params.threadId,
      beforeTurnId,
    });
  } catch (err) {
    if (!isUnknownFieldError(err)) {
      throw err;
    }
    const lastKeptTurn = keepTurns[keepTurns.length - 1];
    if (lastKeptTurn?.id) {
      forked = await rpcRequest<ThreadForkResponse>("thread/fork", {
        threadId: params.threadId,
        lastTurnId: lastKeptTurn.id,
      });
    } else {
      const started = await startThread({
        ...(sourceThread?.cwd ? { cwd: sourceThread.cwd } : {}),
      });
      forked = {
        ...started,
        thread: {
          ...started.thread,
          turns: [],
        },
      };
    }
  }

  let replacement = forked?.thread;
  if (!replacement || typeof replacement.id !== "string") {
    throw new Error("Engine did not return a replacement thread after rollback.");
  }

  const desiredName =
    typeof sourceThread?.name === "string" && sourceThread.name.trim()
      ? sourceThread.name
      : null;
  if (desiredName !== null && replacement.name !== desiredName) {
    await renameThread({ threadId: replacement.id, name: desiredName }).catch(() => undefined);
    replacement = {
      ...replacement,
      name: desiredName,
    };
  }

  if (
    !Array.isArray(replacement.turns) ||
    (replacement.turns.length === 0 && keepTurns.length > 0)
  ) {
    const reread = await readThread({ threadId: replacement.id, includeTurns: true }).catch(
      () => null,
    );
    if (Array.isArray(reread?.thread?.turns) && reread.thread.turns.length > 0) {
      replacement = {
        ...replacement,
        turns: reread.thread.turns,
      };
    } else {
      replacement = {
        ...replacement,
        turns: keepTurns,
      };
    }
  }

  return { thread: replacement };
}
