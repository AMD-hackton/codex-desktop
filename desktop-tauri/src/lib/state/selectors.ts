import type { ThreadItem } from "../protocol/v2/ThreadItem";
import type { Turn } from "../protocol/v2/Turn";
import type { ItemState } from "./items";
import { turnItemIds } from "./turns";
import type { TurnState } from "./turns";

/**
 * One row of the rendered transcript: either a turn header or one of its items.
 * Selectors are pure and never mutate their inputs.
 */
export type TranscriptRow =
  | { kind: "turn"; turnId: string }
  | { kind: "item"; turnId: string; itemId: string };

function hasOwn(record: Record<string, unknown>, id: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, id);
}

function lookupTurn(turns: TurnState, turnId: string): Turn | undefined {
  return hasOwn(turns.byId, turnId) ? turns.byId[turnId] : undefined;
}

function lookupItem(items: ItemState, itemId: string): ThreadItem | undefined {
  return hasOwn(items.byId, itemId) ? items.byId[itemId] : undefined;
}

/** Item ids of `turn` that exist in `items`, in payload order and deduped. */
function presentItemIds(turn: Turn, items: ItemState): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];

  for (const id of turnItemIds(turn)) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (hasOwn(items.byId, id)) ids.push(id);
  }

  return ids;
}

/**
 * Flattens turns into chronological transcript rows. Each turn yields a header
 * row followed by its present items; an empty, successful turn adds no noise,
 * while failed/interrupted turns always keep their header so the error detail
 * stays reachable.
 */
export function transcriptRows(turns: TurnState, items: ItemState): TranscriptRow[] {
  const rows: TranscriptRow[] = [];

  for (const turnId of turns.order) {
    const turn = lookupTurn(turns, turnId);
    if (turn === undefined) continue;

    const itemIds = presentItemIds(turn, items);
    if (itemIds.length === 0 && turn.status === "completed") continue;

    rows.push({ kind: "turn", turnId });
    for (const itemId of itemIds) {
      rows.push({ kind: "item", turnId, itemId });
    }
  }

  return rows;
}

/**
 * Resolves the items of `turnId` to their `ThreadItem` snapshots, in payload
 * order and deduped, dropping ids without a stored item.
 */
export function itemsForTurn(items: ItemState, turnId: string, turns: TurnState): ThreadItem[] {
  const turn = lookupTurn(turns, turnId);
  if (turn === undefined) return [];

  const resolved: ThreadItem[] = [];
  for (const id of presentItemIds(turn, items)) {
    const item = lookupItem(items, id);
    if (item !== undefined) resolved.push(item);
  }

  return resolved;
}

/** Returns whether any turn is currently in progress. */
export function isStreaming(turns: TurnState): boolean {
  for (const turnId of turns.order) {
    if (lookupTurn(turns, turnId)?.status === "inProgress") return true;
  }

  return false;
}

/** Returns the most recent turn by `order`, or `null` when there are none. */
export function latestTurn(turns: TurnState): Turn | null {
  for (let i = turns.order.length - 1; i >= 0; i -= 1) {
    const turnId = turns.order[i];
    const turn = lookupTurn(turns, turnId);
    if (turn !== undefined) return turn;
  }

  return null;
}

/**
 * Coarse connection-independent status for the transcript: `"error"` when the
 * latest settled turn failed, `"interrupted"` when it was cancelled,
 * `"working"` while any turn streams, otherwise `"idle"`.
 */
export function statusLabel(turns: TurnState): "idle" | "working" | "error" | "interrupted" {
  const latest = latestTurn(turns);
  if (latest?.status === "failed") return "error";
  if (latest?.status === "interrupted") return "interrupted";
  if (isStreaming(turns)) return "working";
  return "idle";
}
