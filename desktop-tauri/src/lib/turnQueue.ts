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

export const TURN_QUEUE_STORAGE_KEY = "codex.desktop.turnQueue.v1";

const VALID_ATTACHMENT_KINDS = new Set([
  "image",
  "pdf",
  "doc",
  "code",
  "other",
  "skill",
]);

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidAttachmentSource(value: unknown): value is ComposerAttachment["source"] {
  if (!isPlainObject(value) || typeof value.type !== "string") {
    return false;
  }
  switch (value.type) {
    case "localImage":
      return typeof value.path === "string" && value.path.length > 0;
    case "image":
      return typeof value.url === "string" && value.url.length > 0;
    case "mention":
    case "skill":
      return (
        typeof value.name === "string" &&
        typeof value.path === "string" &&
        value.path.length > 0
      );
    case "inlineText":
      return typeof value.name === "string" && typeof value.text === "string";
    default:
      return false;
  }
}

function sanitizeAttachment(value: unknown): ComposerAttachment | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.id !== "string" || !value.id) return null;
  if (typeof value.name !== "string") return null;
  if (typeof value.kind !== "string" || !VALID_ATTACHMENT_KINDS.has(value.kind)) return null;
  if (value.subtitle !== undefined && typeof value.subtitle !== "string") return null;
  if (value.previewUrl !== undefined && typeof value.previewUrl !== "string") return null;
  if (!isValidAttachmentSource(value.source)) return null;

  return {
    id: value.id,
    name: value.name,
    kind: value.kind as ComposerAttachment["kind"],
    ...(value.subtitle !== undefined ? { subtitle: value.subtitle } : {}),
    ...(value.previewUrl !== undefined ? { previewUrl: value.previewUrl } : {}),
    source: { ...value.source },
  };
}

function sanitizeQueuedMessage(value: unknown): QueuedTurnMessage | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.id !== "string" || !value.id) return null;
  if (typeof value.text !== "string") return null;
  if (typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt)) return null;
  if (!Array.isArray(value.attachments)) return null;

  const attachments: ComposerAttachment[] = [];
  for (const rawAtt of value.attachments) {
    const cleanAtt = sanitizeAttachment(rawAtt);
    if (!cleanAtt) {
      // Skip the whole message rather than risking silently dropped attachments.
      return null;
    }
    attachments.push(cleanAtt);
  }

  if (!value.text.trim() && attachments.length === 0) {
    return null;
  }

  return {
    id: value.id,
    text: value.text,
    attachments,
    createdAt: value.createdAt,
  };
}

function resolveSessionStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage;
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function loadTurnQueue(storage?: Storage | null): Record<string, QueuedTurnMessage[]> {
  const target = resolveSessionStorage(storage);
  if (!target) return {};
  try {
    const raw = target.getItem(TURN_QUEUE_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return {};

    const result: Record<string, QueuedTurnMessage[]> = {};
    for (const [threadId, entries] of Object.entries(parsed)) {
      if (!threadId || UNSAFE_KEYS.has(threadId) || !Array.isArray(entries)) {
        continue;
      }
      const valid: QueuedTurnMessage[] = [];
      for (const entry of entries) {
        const clean = sanitizeQueuedMessage(entry);
        if (clean) {
          valid.push(clean);
          if (valid.length >= MAX_QUEUED_MESSAGES) break;
        }
      }
      if (valid.length > 0) {
        result[threadId] = valid;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function saveTurnQueue(
  map: Record<string, QueuedTurnMessage[]>,
  storage?: Storage | null,
): void {
  const target = resolveSessionStorage(storage);
  if (!target) return;
  try {
    if (Object.keys(map).length === 0) {
      target.removeItem(TURN_QUEUE_STORAGE_KEY);
    } else {
      target.setItem(TURN_QUEUE_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    // Drop any previous snapshot so sent/removed items cannot resurrect after quota failure.
    try {
      target.removeItem(TURN_QUEUE_STORAGE_KEY);
    } catch {
      // Ignore restricted-context failures.
    }
  }
}
