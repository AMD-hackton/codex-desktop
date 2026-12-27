import { rpcRequest } from "../rpc";
import type { CollaborationModeListParams } from "../protocol/v2/CollaborationModeListParams";
import type { CollaborationModeListResponse } from "../protocol/v2/CollaborationModeListResponse";
import type { FeedbackUploadParams } from "../protocol/v2/FeedbackUploadParams";
import type { FeedbackUploadResponse } from "../protocol/v2/FeedbackUploadResponse";
import type { HooksListParams } from "../protocol/v2/HooksListParams";
import type { HooksListResponse } from "../protocol/v2/HooksListResponse";
import type { MemoryResetResponse } from "../protocol/v2/MemoryResetResponse";
import type { ReviewStartParams } from "../protocol/v2/ReviewStartParams";
import type { ReviewStartResponse } from "../protocol/v2/ReviewStartResponse";
import type { ThreadMemoryModeSetParams } from "../protocol/v2/ThreadMemoryModeSetParams";

/** Start a review inline on the thread or on a detached review thread. */
export function startReview(params: ReviewStartParams): Promise<ReviewStartResponse> {
  return rpcRequest<ReviewStartResponse>("review/start", params);
}

/** List available collaboration mode presets. */
export function listCollaborationModes(
  params: CollaborationModeListParams = {},
): Promise<CollaborationModeListResponse> {
  return rpcRequest<CollaborationModeListResponse>("collaborationMode/list", params);
}

/** List configured hooks, optionally scoped to working directories. */
export function listHooks(params: HooksListParams = {}): Promise<HooksListResponse> {
  return rpcRequest<HooksListResponse>("hooks/list", params);
}

/** Enable or disable memory mode for a thread. */
export function setThreadMemoryMode(
  params: ThreadMemoryModeSetParams,
): Promise<Record<string, never>> {
  return rpcRequest<Record<string, never>>("thread/memoryMode/set", params);
}

/** Read the persisted memory summary for a thread. */
export function readThreadMemory(params: {
  threadId: string;
}): Promise<{ summary?: string | null; memorySummary?: string | null; [key: string]: unknown }> {
  return rpcRequest<{ summary?: string | null; memorySummary?: string | null; [key: string]: unknown }>(
    "thread/memory/read",
    params,
  );
}

/** Read persistent memory v2 consolidation status. */
export function readMemoryStatus(): Promise<{
  v2ConsolidatedThreads?: number;
  v2Ready?: boolean;
  [key: string]: unknown;
}> {
  return rpcRequest<{
    v2ConsolidatedThreads?: number;
    v2Ready?: boolean;
    [key: string]: unknown;
  }>("memory/status", {});
}

/** Reset persistent memory. */
export function resetMemory(): Promise<MemoryResetResponse> {
  // Unit params: omit the params member entirely.
  return rpcRequest<MemoryResetResponse>("memory/reset", undefined);
}

/** Upload user feedback (optionally with thread context and session logs). */
export function uploadFeedback(params: FeedbackUploadParams): Promise<FeedbackUploadResponse> {
  return rpcRequest<FeedbackUploadResponse>("feedback/upload", params);
}
