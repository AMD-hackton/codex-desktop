import { rpcRequest } from "../rpc";
import type { ThreadBackgroundTerminal } from "../protocol/v2/ThreadBackgroundTerminal";
import type { ThreadBackgroundTerminalsCleanParams } from "../protocol/v2/ThreadBackgroundTerminalsCleanParams";
import type { ThreadBackgroundTerminalsCleanResponse } from "../protocol/v2/ThreadBackgroundTerminalsCleanResponse";
import type { ThreadBackgroundTerminalsListParams } from "../protocol/v2/ThreadBackgroundTerminalsListParams";
import type { ThreadBackgroundTerminalsListResponse } from "../protocol/v2/ThreadBackgroundTerminalsListResponse";
import type { ThreadBackgroundTerminalsTerminateParams } from "../protocol/v2/ThreadBackgroundTerminalsTerminateParams";
import type { ThreadBackgroundTerminalsTerminateResponse } from "../protocol/v2/ThreadBackgroundTerminalsTerminateResponse";
import type { ThreadGoal } from "../protocol/v2/ThreadGoal";
import type { ThreadGoalClearParams } from "../protocol/v2/ThreadGoalClearParams";
import type { ThreadGoalClearResponse } from "../protocol/v2/ThreadGoalClearResponse";
import type { ThreadGoalGetParams } from "../protocol/v2/ThreadGoalGetParams";
import type { ThreadGoalGetResponse } from "../protocol/v2/ThreadGoalGetResponse";
import type { ThreadGoalSetParams } from "../protocol/v2/ThreadGoalSetParams";
import type { ThreadGoalSetResponse } from "../protocol/v2/ThreadGoalSetResponse";

function matchesUnsupportedText(text: string): boolean {
  const normalized = text.toLowerCase();
  return (
    normalized.includes("-32601") ||
    normalized.includes("unsupported method") ||
    normalized.includes("method not found") ||
    normalized.includes("unknown variant")
  );
}

/**
 * Check whether an RPC failure indicates the connected engine does not support
 * the requested method (JSON-RPC `-32601` / "Method not found" / "unsupported method" / "unknown variant").
 */
export function isUnsupportedMethodError(err: unknown): boolean {
  if (err === null || err === undefined) return false;
  if (typeof err === "string") {
    return matchesUnsupportedText(err);
  }
  if (err instanceof Error) {
    if (matchesUnsupportedText(err.message)) return true;
    const maybeCoded = err as Error & { code?: unknown };
    return maybeCoded.code === -32601 || maybeCoded.code === "-32601";
  }
  if (typeof err === "object") {
    const record = err as Record<string, unknown>;
    if (record.code === -32601 || record.code === "-32601") return true;
    if (typeof record.message === "string" && matchesUnsupportedText(record.message)) {
      return true;
    }
    if ("error" in record && record.error !== undefined && record.error !== err) {
      return isUnsupportedMethodError(record.error);
    }
  }
  return false;
}

const MAX_BACKGROUND_TERMINAL_PAGES = 10;

function matchesThreadNotFoundText(text: string): boolean {
  return text.toLowerCase().includes("thread not found");
}

function isInvalidRequestCode(code: unknown): boolean {
  return code === -32600 || code === "-32600";
}

function isThreadNotFoundError(err: unknown): boolean {
  if (err === null || err === undefined) return false;
  if (typeof err === "string") {
    return matchesThreadNotFoundText(err) && err.includes("-32600");
  }
  if (err instanceof Error) {
    const maybeCoded = err as Error & { code?: unknown };
    if (isInvalidRequestCode(maybeCoded.code) && matchesThreadNotFoundText(err.message)) {
      return true;
    }
    return matchesThreadNotFoundText(err.message) && err.message.includes("-32600");
  }
  if (typeof err === "object") {
    const record = err as Record<string, unknown>;
    if (
      isInvalidRequestCode(record.code) &&
      typeof record.message === "string" &&
      matchesThreadNotFoundText(record.message)
    ) {
      return true;
    }
    if ("error" in record && record.error !== undefined && record.error !== err) {
      return isThreadNotFoundError(record.error);
    }
  }
  return false;
}

/**
 * Fetch the active thread goal, degrading gracefully when the engine does not
 * implement `thread/goal/get`.
 */
export async function getThreadGoal(
  threadId: string,
): Promise<{ goal: ThreadGoal | null; supported: boolean }> {
  const params: ThreadGoalGetParams = { threadId };
  try {
    const res = await rpcRequest<ThreadGoalGetResponse>("thread/goal/get", params);
    return { goal: res?.goal ?? null, supported: true };
  } catch (err) {
    if (isUnsupportedMethodError(err)) {
      return { goal: null, supported: false };
    }
    if (isThreadNotFoundError(err)) {
      return { goal: null, supported: true };
    }
    throw err;
  }
}

/** Set or update the goal for a thread. */
export async function setThreadGoal(params: ThreadGoalSetParams): Promise<ThreadGoal> {
  // Generated TS bindings lag the Rust schema's `origin` provenance field;
  // pass `origin: "user"` so explicit desktop UI actions remain authorized.
  const wireParams = {
    ...params,
    origin: "user",
  } as unknown as ThreadGoalSetParams;
  const res = await rpcRequest<ThreadGoalSetResponse>("thread/goal/set", wireParams);
  return res.goal;
}

/** Clear the goal configured on a thread. */
export function clearThreadGoal(threadId: string): Promise<ThreadGoalClearResponse> {
  // Generated TS bindings lag the Rust schema's `origin` provenance field.
  const params = { threadId, origin: "user" } as unknown as ThreadGoalClearParams;
  return rpcRequest<ThreadGoalClearResponse>("thread/goal/clear", params);
}

/**
 * List running background terminals for a thread, following pagination cursors
 * up to 10 pages. Degrades gracefully when the engine does not implement
 * `thread/backgroundTerminals/list`, and treats `-32600` "thread not found"
 * errors on unloaded historical threads as empty.
 */
export async function listThreadBackgroundTerminals(
  params: ThreadBackgroundTerminalsListParams,
): Promise<{ data: ThreadBackgroundTerminal[]; supported: boolean }> {
  const data: ThreadBackgroundTerminal[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null =
    typeof params.cursor === "string" && params.cursor.length > 0
      ? params.cursor
      : null;
  if (cursor !== null) {
    seenCursors.add(cursor);
  }

  try {
    for (let page = 0; page < MAX_BACKGROUND_TERMINAL_PAGES; page += 1) {
      const pageParams: ThreadBackgroundTerminalsListParams =
        cursor !== null
          ? { ...params, cursor }
          : {
              threadId: params.threadId,
              ...(params.limit !== undefined ? { limit: params.limit } : {}),
            };
      const res = await rpcRequest<ThreadBackgroundTerminalsListResponse>(
        "thread/backgroundTerminals/list",
        pageParams,
      );
      if (Array.isArray(res?.data)) {
        data.push(...res.data);
      }

      const nextCursor =
        typeof res?.nextCursor === "string" && res.nextCursor.length > 0
          ? res.nextCursor
          : null;
      if (!nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return { data, supported: true };
  } catch (err) {
    if (isUnsupportedMethodError(err)) {
      return { data: [], supported: false };
    }
    if (isThreadNotFoundError(err)) {
      return { data: [], supported: true };
    }
    throw err;
  }
}

/** Terminate a single background terminal process belonging to a thread. */
export function terminateThreadBackgroundTerminal(
  params: ThreadBackgroundTerminalsTerminateParams,
): Promise<ThreadBackgroundTerminalsTerminateResponse> {
  return rpcRequest<ThreadBackgroundTerminalsTerminateResponse>(
    "thread/backgroundTerminals/terminate",
    params,
  );
}

/** Clean up exited background terminal entries on a thread. */
export function cleanThreadBackgroundTerminals(
  threadId: string,
): Promise<ThreadBackgroundTerminalsCleanResponse> {
  const params: ThreadBackgroundTerminalsCleanParams = { threadId };
  return rpcRequest<ThreadBackgroundTerminalsCleanResponse>(
    "thread/backgroundTerminals/clean",
    params,
  );
}
