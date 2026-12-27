import type { UiItem } from "../../store/appStore";
import { formatDurationAlways } from "../../lib/format/duration";

export type SearchableTranscriptSegment =
  | { kind: "item"; key: string; item: UiItem }
  | { kind: "activity"; key: string; turnId: string | null; items: UiItem[] };

export type TranscriptSearchMatch = {
  segmentIndex: number;
  segmentKey: string;
  matchCount: number;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : "";
}

function longerString(first: unknown, second: unknown): string {
  const a = asNonEmptyString(first);
  const b = asNonEmptyString(second);
  return a.length >= b.length ? a : b;
}

function pushUnique(parts: string[], seen: Set<string>, value: unknown): void {
  const text = asNonEmptyString(value);
  if (!text || seen.has(text)) return;
  seen.add(text);
  parts.push(text);
}

function extractReasoningFallback(raw: Record<string, unknown> | null): string {
  if (!raw) return "";
  const parts: string[] = [];
  for (const list of [raw.summary, raw.content]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (typeof entry === "string" && entry.length > 0) parts.push(entry);
    }
  }
  return parts.join("\n");
}

function extractCommandText(command: unknown): string {
  if (typeof command === "string") return command;
  if (!Array.isArray(command)) return "";
  const parts: string[] = [];
  for (const entry of command) {
    if (typeof entry === "string" && entry.length > 0) parts.push(entry);
  }
  return parts.join(" ");
}

function stringifySearchValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  const seen = new WeakSet<object>();
  try {
    const serialized = JSON.stringify(value, (_key: string, current: unknown) => {
      if (typeof current === "bigint") return current.toString();
      if (typeof current === "object" && current !== null) {
        if (seen.has(current)) return "[Circular]";
        seen.add(current);
      }
      return current;
    });
    if (typeof serialized === "string") return serialized;
  } catch {
    // Fall through to String() below.
  }
  try {
    return String(value);
  } catch {
    return "";
  }
}

function extractErrorSearchText(errorValue: unknown): string {
  const error = asRecord(errorValue);
  if (error) {
    return asNonEmptyString(error.message) || stringifySearchValue(error);
  }
  return stringifySearchValue(errorValue);
}

const BASE64_IMAGE_DATA_URI_RE = /^\s*data:/i;
const RAW_BASE64_IMAGE_RE = /^[A-Za-z0-9+/=\r\n]+$/;

function isEncodedImagePayload(value: string): boolean {
  const trimmed = value.trim();
  return (
    BASE64_IMAGE_DATA_URI_RE.test(trimmed) ||
    (trimmed.length > 128 && RAW_BASE64_IMAGE_RE.test(trimmed))
  );
}

/**
 * Extracts plain searchable text from a single transcript `UiItem`.
 *
 * Field mapping follows the live `UiItem` / protocol shapes in `appStore.ts`:
 * command/file-change deltas live on `item.outputText` (and
 * `raw.aggregatedOutput` for commands), and MCP progress messages live on
 * `raw.progressMessages`. Unexpected or missing `raw` payloads are ignored.
 */
export function extractItemSearchText(item: UiItem): string {
  if (!item || typeof item !== "object") return "";
  const raw = asRecord(item.raw);
  const type = raw && typeof raw.type === "string" ? raw.type : item.type;
  const parts: string[] = [];

  switch (type) {
    case "userMessage": {
      const content = raw?.content;
      if (Array.isArray(content)) {
        for (const entry of content) {
          const block = asRecord(entry);
          if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) {
            parts.push(block.text);
          }
        }
      }
      break;
    }

    case "agentMessage": {
      const text = asNonEmptyString(item.agentText) || asNonEmptyString(raw?.text);
      if (text) parts.push(text);
      break;
    }

    case "reasoning": {
      const text = asNonEmptyString(item.reasoningText) || extractReasoningFallback(raw);
      if (text) parts.push(text);
      break;
    }

    case "plan": {
      const text = asNonEmptyString(item.planText) || asNonEmptyString(raw?.text);
      if (text) parts.push(text);
      break;
    }

    case "commandExecution": {
      const command = extractCommandText(raw?.command);
      if (command) parts.push(command);
      const cwd = asNonEmptyString(raw?.cwd);
      if (cwd) parts.push(cwd);
      const output = longerString(item.outputText, raw?.aggregatedOutput);
      if (output) parts.push(output);
      break;
    }

    case "fileChange": {
      const changes = raw?.changes;
      if (Array.isArray(changes)) {
        for (const entry of changes) {
          const change = asRecord(entry);
          const path = asNonEmptyString(change?.path);
          if (path) parts.push(path);
          const kind = asRecord(change?.kind);
          const movePath = asNonEmptyString(kind?.move_path);
          if (movePath) parts.push(movePath);
          const diff = asNonEmptyString(change?.diff);
          if (diff) parts.push(diff);
        }
      }
      const output = asNonEmptyString(item.outputText);
      if (output) parts.push(output);
      break;
    }

    case "webSearch": {
      const seen = new Set<string>();
      pushUnique(parts, seen, raw?.query);
      const action = asRecord(raw?.action);
      if (action) {
        pushUnique(parts, seen, action.query);
        pushUnique(parts, seen, action.url);
        pushUnique(parts, seen, action.pattern);
        if (Array.isArray(action.queries)) {
          for (const entry of action.queries) {
            pushUnique(parts, seen, entry);
          }
        }
      }
      break;
    }

    case "mcpToolCall": {
      const server = asNonEmptyString(raw?.server);
      const tool = asNonEmptyString(raw?.tool);
      if (server) parts.push(server);
      if (tool) parts.push(tool);
      const progressMessages = raw?.progressMessages;
      if (Array.isArray(progressMessages)) {
        for (const entry of progressMessages) {
          const message = asNonEmptyString(entry);
          if (message) parts.push(message);
        }
      }
      const argsText = stringifySearchValue(raw?.arguments);
      if (argsText) parts.push(argsText);
      const resultRecord = asRecord(raw?.result);
      if (resultRecord) {
        let pushedResult = false;
        if (Array.isArray(resultRecord.content)) {
          for (const entry of resultRecord.content) {
            const entryRecord = asRecord(entry);
            if (entryRecord && entryRecord.type === "text" && typeof entryRecord.text === "string") {
              if (entryRecord.text.length > 0) {
                parts.push(entryRecord.text);
                pushedResult = true;
              }
              continue;
            }
            if (entryRecord && (entryRecord.type === "image" || entryRecord.type === "audio")) {
              continue;
            }
            if (typeof entryRecord?.text === "string" && entryRecord.text.length > 0) {
              parts.push(entryRecord.text);
              pushedResult = true;
            } else {
              const serialized = stringifySearchValue(entry);
              if (serialized) {
                parts.push(serialized);
                pushedResult = true;
              }
            }
          }
        }
        const structured = stringifySearchValue(resultRecord.structuredContent);
        if (structured) {
          parts.push(structured);
          pushedResult = true;
        }
        if (!pushedResult) {
          const fallbackResult = stringifySearchValue(resultRecord);
          if (fallbackResult) parts.push(fallbackResult);
        }
      } else {
        const resultText = stringifySearchValue(raw?.result);
        if (resultText) parts.push(resultText);
      }
      const errorText = extractErrorSearchText(raw?.error);
      if (errorText) parts.push(errorText);
      break;
    }

    case "dynamicToolCall": {
      const namespace = asNonEmptyString(raw?.namespace);
      if (namespace) parts.push(namespace);
      const seen = new Set<string>();
      pushUnique(parts, seen, raw?.name);
      pushUnique(parts, seen, raw?.tool);
      const argsText = stringifySearchValue(raw?.arguments);
      if (argsText) parts.push(argsText);
      const contentItems = raw?.contentItems;
      if (Array.isArray(contentItems)) {
        for (const entry of contentItems) {
          const contentItem = asRecord(entry);
          const text = asNonEmptyString(contentItem?.text);
          if (text) parts.push(text);
        }
      }
      const errorText = extractErrorSearchText(raw?.error);
      if (errorText) parts.push(errorText);
      break;
    }

    case "collabAgentToolCall": {
      const tool = asNonEmptyString(raw?.tool);
      if (tool) parts.push(tool);
      const receiverThreadIds = raw?.receiverThreadIds;
      if (Array.isArray(receiverThreadIds)) {
        for (const entry of receiverThreadIds) {
          const id = asNonEmptyString(entry);
          if (id) parts.push(id);
        }
      }
      const prompt = asNonEmptyString(raw?.prompt);
      if (prompt) parts.push(prompt);
      const model = asNonEmptyString(raw?.model);
      if (model) parts.push(model);
      const agentsStates = asRecord(raw?.agentsStates);
      if (agentsStates) {
        for (const stateValue of Object.values(agentsStates)) {
          const state = asRecord(stateValue);
          const message = asNonEmptyString(state?.message);
          if (message) parts.push(message);
        }
      }
      break;
    }

    case "subAgentActivity": {
      const kind = asNonEmptyString(raw?.kind);
      const agentThreadId = asNonEmptyString(raw?.agentThreadId);
      const agentPath = asNonEmptyString(raw?.agentPath);
      if (kind) parts.push(kind);
      if (agentThreadId) parts.push(agentThreadId);
      if (agentPath) parts.push(agentPath);
      break;
    }

    case "imageView": {
      const path = asNonEmptyString(raw?.path);
      if (path) parts.push(path);
      break;
    }

    case "imageGeneration": {
      const seen = new Set<string>();
      pushUnique(parts, seen, raw?.revisedPrompt);
      pushUnique(parts, seen, raw?.savedPath);
      const result = asNonEmptyString(raw?.result);
      if (result && !isEncodedImagePayload(result)) {
        pushUnique(parts, seen, result);
      }
      break;
    }

    case "sleep": {
      const durationMs =
        typeof raw?.durationMs === "number" &&
        Number.isFinite(raw.durationMs) &&
        raw.durationMs >= 0
          ? raw.durationMs
          : null;
      const prefix = item.completed ? "Waited" : "Waiting";
      const formatted = durationMs === null ? "" : formatDurationAlways(durationMs);
      parts.push(formatted ? `${prefix} ${formatted}` : prefix);
      break;
    }

    case "hookPrompt": {
      const fragments = raw?.fragments;
      if (Array.isArray(fragments)) {
        for (const entry of fragments) {
          const fragment = asRecord(entry);
          const text = asNonEmptyString(fragment?.text);
          if (text) parts.push(text);
        }
      }
      break;
    }

    case "functionCallOutput": {
      const namespace = asNonEmptyString(raw?.namespace);
      const name = asNonEmptyString(raw?.name);
      if (namespace) parts.push(namespace);
      if (name) parts.push(name);
      const output = raw?.output;
      if (typeof output === "string" && output.length > 0) {
        parts.push(output);
      } else if (Array.isArray(output)) {
        for (const entry of output) {
          const part = asRecord(entry);
          const text = asNonEmptyString(part?.text);
          if (text) parts.push(text);
        }
      }
      break;
    }

    case "contextCompaction": {
      parts.push("Context compacted");
      break;
    }

    default:
      break;
  }

  return parts.join("\n");
}

export function extractSegmentSearchText(segment: SearchableTranscriptSegment): string {
  if (!segment) return "";
  if (segment.kind === "item") {
    return extractItemSearchText(segment.item);
  }
  if (!Array.isArray(segment.items)) return "";
  const parts: string[] = [];
  for (const item of segment.items) {
    const text = extractItemSearchText(item);
    if (text) parts.push(text);
  }
  return parts.join("\n");
}

/**
 * Counts non-overlapping literal occurrences of `needle` inside `haystack`
 * without constructing a `RegExp` (safe for arbitrary user input).
 */
export function countSubstringOccurrences(
  haystack: string,
  needle: string,
  caseSensitive = false,
): number {
  if (!haystack || !needle) return 0;
  const source = caseSensitive ? haystack : haystack.toLowerCase();
  const target = caseSensitive ? needle : needle.toLowerCase();
  if (!target) return 0;

  let count = 0;
  let offset = 0;
  while (offset <= source.length - target.length) {
    const idx = source.indexOf(target, offset);
    if (idx === -1) break;
    count += 1;
    offset = idx + target.length;
  }
  return count;
}

export function findTranscriptMatches(
  segments: readonly SearchableTranscriptSegment[],
  query: string,
  options?: { caseSensitive?: boolean },
): { matches: TranscriptSearchMatch[]; totalOccurrences: number } {
  if (!query || !query.trim()) {
    return { matches: [], totalOccurrences: 0 };
  }

  const caseSensitive = Boolean(options?.caseSensitive);
  const matches: TranscriptSearchMatch[] = [];
  let totalOccurrences = 0;

  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
    const segment = segments[segmentIndex];
    const matchCount = countSubstringOccurrences(
      extractSegmentSearchText(segment),
      query,
      caseSensitive,
    );
    if (matchCount > 0) {
      matches.push({
        segmentIndex,
        segmentKey: segment.key,
        matchCount,
      });
      totalOccurrences += matchCount;
    }
  }

  return { matches, totalOccurrences };
}

/**
 * Returns the minimum tail window size needed so `targetSegmentIndex` (plus
 * `contextPadding` preceding segments) is rendered, never shrinking below
 * `currentWindowLimit` or exceeding `totalSegments`.
 *
 * `currentWindowLimit <= 0` represents the unwindowed "All messages" mode and
 * returns `0` so callers do not accidentally re-window the transcript. When
 * `totalSegments <= 0`, returns `0`.
 */
export function computeWindowSizeForSegment(
  totalSegments: number,
  targetSegmentIndex: number,
  currentWindowLimit: number,
  contextPadding = 4,
): number {
  if (currentWindowLimit <= 0 || totalSegments <= 0) {
    return 0;
  }
  const clampedTarget = Math.min(totalSegments - 1, Math.max(0, targetSegmentIndex));
  const needed = totalSegments - Math.max(0, clampedTarget - Math.max(0, contextPadding));
  return Math.min(totalSegments, Math.max(currentWindowLimit, needed));
}
