import type { ThreadItem } from "../protocol/v2/ThreadItem";

/**
 * Normalized store for the thread items of a single conversation.
 *
 * `order` holds ids in first-seen order, `byId` holds the latest snapshot of
 * each item, and `completed` records whether an item's lifecycle has finished.
 * Every operation returns a fresh state; inputs are never mutated.
 */
export type ItemState = {
  order: string[];
  byId: Record<string, ThreadItem>;
  completed: Record<string, boolean>;
};

/** Returns a new, empty item state. */
export function emptyItemState(): ItemState {
  return { order: [], byId: {}, completed: {} };
}

function hasId(record: Record<string, unknown>, id: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, id);
}

/**
 * Inserts or replaces `item` by id, keeping `order` stable.
 * `completed` is only overridden when `markCompleted` is provided.
 */
function upsert(state: ItemState, item: ThreadItem, markCompleted?: boolean): ItemState {
  const id = item.id;
  const isNew = !hasId(state.byId, id);
  const wasCompleted = hasId(state.completed, id) && state.completed[id] === true;

  return {
    order: isNew ? [...state.order, id] : state.order,
    byId: { ...state.byId, [id]: item },
    completed:
      markCompleted === undefined
        ? state.completed
        : { ...state.completed, [id]: markCompleted || wasCompleted },
  };
}

/** Applies an `item/started` notification. */
export function applyItemStarted(state: ItemState, item: ThreadItem): ItemState {
  // A late/duplicate `started` must not resurrect a finished item as
  // in-progress: drop the stale snapshot instead of regressing its payload.
  const wasCompleted = hasId(state.completed, item.id) && state.completed[item.id] === true;
  if (wasCompleted) return state;
  return upsert(state, item);
}

/** Applies an `item/completed` notification. */
export function applyItemCompleted(state: ItemState, item: ThreadItem): ItemState {
  return upsert(state, item, true);
}

/**
 * Merges a turn snapshot. New ids are appended in the order given, existing ids
 * are replaced in place, and earlier completion flags are preserved.
 *
 * Snapshots for items already known to be complete are ignored: a later page
 * (or a summary view) can carry an older payload that would otherwise reopen a
 * finished item.
 */
export function mergeTurnItems(state: ItemState, items: ThreadItem[]): ItemState {
  const order = [...state.order];
  const byId: Record<string, ThreadItem> = { ...state.byId };
  const seen = new Set(order);

  for (const item of items) {
    const id = item.id;
    if (hasId(state.completed, id) && state.completed[id] === true) continue;
    if (!seen.has(id)) {
      seen.add(id);
      order.push(id);
    }
    byId[id] = item;
  }

  return { order, byId, completed: { ...state.completed } };
}
