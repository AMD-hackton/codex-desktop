import type { ComposerAttachment } from "./api/attachments";

export interface QueuedTurnMessage {
  id: string;
  text: string;
  attachments: ComposerAttachment[];
  createdAt: number;
}

export const MAX_QUEUED_MESSAGES = 8;

let queueIdCounter = 0;

function nextQueuedId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  queueIdCounter += 1;
  return `queue_${Date.now().toString(36)}_${queueIdCounter.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function cloneAttachment(attachment: ComposerAttachment): ComposerAttachment {
  return {
    ...attachment,
    source: { ...attachment.source },
  };
}

export function createQueuedTurnMessage(
  text: string,
  attachments: readonly ComposerAttachment[],
): QueuedTurnMessage {
  return {
    id: nextQueuedId(),
    text,
    attachments: attachments.map(cloneAttachment),
    createdAt: Date.now(),
  };
}

export function getThreadQueue(
  map: Record<string, QueuedTurnMessage[]>,
  threadId: string | null,
): QueuedTurnMessage[] {
  if (!threadId || !Object.hasOwn(map, threadId)) {
    return [];
  }
  return map[threadId];
}

export function enqueueForThread(
  map: Record<string, QueuedTurnMessage[]>,
  threadId: string | null,
  item: QueuedTurnMessage,
): Record<string, QueuedTurnMessage[]> {
  if (!threadId) {
    return map;
  }
  const existing = getThreadQueue(map, threadId);
  if (existing.length >= MAX_QUEUED_MESSAGES) {
    return map;
  }
  return {
    ...map,
    [threadId]: [...existing, item],
  };
}

export function removeQueuedForThread(
  map: Record<string, QueuedTurnMessage[]>,
  threadId: string | null,
  id: string,
): Record<string, QueuedTurnMessage[]> {
  if (!threadId || !Object.hasOwn(map, threadId)) {
    return map;
  }
  const existing = map[threadId];
  const nextList = existing.filter((entry) => entry.id !== id);
  if (nextList.length === existing.length) {
    return map;
  }
  if (nextList.length === 0) {
    const { [threadId]: _removed, ...rest } = map;
    return rest;
  }
  return {
    ...map,
    [threadId]: nextList,
  };
}

export function shiftQueuedForThread(
  map: Record<string, QueuedTurnMessage[]>,
  threadId: string | null,
): { item: QueuedTurnMessage | null; next: Record<string, QueuedTurnMessage[]> } {
  if (!threadId || !Object.hasOwn(map, threadId)) {
    return { item: null, next: map };
  }
  const existing = map[threadId];
  if (existing.length === 0) {
    return { item: null, next: map };
  }
  const [item, ...rest] = existing;
  if (rest.length === 0) {
    const { [threadId]: _removed, ...remaining } = map;
    return { item, next: remaining };
  }
  return {
    item,
    next: {
      ...map,
      [threadId]: rest,
    },
  };
}

export function prependQueuedForThread(
  map: Record<string, QueuedTurnMessage[]>,
  threadId: string | null,
  item: QueuedTurnMessage,
): Record<string, QueuedTurnMessage[]> {
  if (!threadId) {
    return map;
  }
  const existing = getThreadQueue(map, threadId);
  return {
    ...map,
    [threadId]: [item, ...existing],
  };
}
