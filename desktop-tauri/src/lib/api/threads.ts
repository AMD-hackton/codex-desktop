import { rpcRequest } from "../rpc";
import type { ThreadArchiveParams } from "../protocol/v2/ThreadArchiveParams";
import type { ThreadArchiveResponse } from "../protocol/v2/ThreadArchiveResponse";
import type { ThreadCompactStartParams } from "../protocol/v2/ThreadCompactStartParams";
import type { ThreadCompactStartResponse } from "../protocol/v2/ThreadCompactStartResponse";
import type { ThreadDeleteParams } from "../protocol/v2/ThreadDeleteParams";
import type { ThreadDeleteResponse } from "../protocol/v2/ThreadDeleteResponse";
import type { ThreadForkParams } from "../protocol/v2/ThreadForkParams";
import type { ThreadForkResponse } from "../protocol/v2/ThreadForkResponse";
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
import type { ThreadTurnsListParams } from "../protocol/v2/ThreadTurnsListParams";
import type { ThreadTurnsListResponse } from "../protocol/v2/ThreadTurnsListResponse";
import type { ThreadTurnsItemsListParams } from "../protocol/v2/ThreadTurnsItemsListParams";
import type { ThreadTurnsItemsListResponse } from "../protocol/v2/ThreadTurnsItemsListResponse";
import type { ThreadUnarchiveParams } from "../protocol/v2/ThreadUnarchiveParams";
import type { ThreadUnarchiveResponse } from "../protocol/v2/ThreadUnarchiveResponse";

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
export function forkThread(params: ThreadForkParams): Promise<ThreadForkResponse> {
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

/** Page through a thread's items, optionally scoped to a single turn. */
export function listItems(
  params: ThreadTurnsItemsListParams,
): Promise<ThreadTurnsItemsListResponse> {
  return rpcRequest<ThreadTurnsItemsListResponse>("thread/turns/items/list", params);
}

/** Ask the engine to compact the thread's context (`thread/compact/start`). */
export function compactThread(params: ThreadCompactStartParams): Promise<ThreadCompactStartResponse> {
  return rpcRequest<ThreadCompactStartResponse>("thread/compact/start", params);
}

/** Roll back the last `numTurns` turns from a thread's history (`thread/rollback`). */
export function rollbackThread(params: ThreadRollbackParams): Promise<ThreadRollbackResponse> {
  return rpcRequest<ThreadRollbackResponse>("thread/rollback", params);
}
