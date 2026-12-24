import type { SearchableTranscriptSegment } from "./transcriptSearch";

export interface PendingActivityStateParams {
  segments: readonly SearchableTranscriptSegment[];
  running: boolean;
  turnDispatchPending: boolean;
  activeTurnId: string | null;
}

/**
 * Determines whether the transcript should display an immediate "Working · Thinking"
 * placeholder row at the bottom of the conversation.
 *
 * Keeps the row visible during every gap where no live indicator would otherwise
 * appear (right after Send before `turn/started`, waiting for first LLM token,
 * hidden empty reasoning/plan items, empty streaming assistant message, completed
 * mid-turn commentary while still running, or after mid-turn Steer), while never
 * duplicating an already-running `ActivityGroup` or visibly streaming reply.
 */
export function shouldShowPendingActivity({
  segments,
  running,
  turnDispatchPending,
  activeTurnId,
}: PendingActivityStateParams): boolean {
  if (!running && !turnDispatchPending) {
    return false;
  }

  const lastSegment = segments.length > 0 ? segments[segments.length - 1] : null;
  if (!lastSegment) {
    return true;
  }

  if (
    lastSegment.kind === "activity" &&
    running &&
    lastSegment.turnId !== null &&
    lastSegment.turnId === activeTurnId
  ) {
    return false;
  }

  if (
    lastSegment.kind === "item" &&
    lastSegment.item.type === "agentMessage" &&
    running &&
    lastSegment.item.turnId === activeTurnId &&
    !lastSegment.item.completed &&
    lastSegment.item.agentText.trim().length > 0
  ) {
    return false;
  }

  return true;
}
