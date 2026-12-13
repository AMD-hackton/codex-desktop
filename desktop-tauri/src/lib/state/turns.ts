import type { Turn } from "../protocol/v2/Turn";

/**
 * Normalized store for the turns of a single thread.
 *
 * `order` holds turn ids oldest-first, `byId` holds the latest snapshot of each
 * turn. Every operation returns a fresh state; inputs are never mutated.
 */
export type TurnState = {
  order: string[];
  byId: Record<string, Turn>;
};

/** Returns a new, empty turn state. */
export function emptyTurnState(): TurnState {
  return { order: [], byId: {} };
}

function hasId(record: Record<string, unknown>, id: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, id);
}

/** Inserts or replaces `turn` by id, appending new ids and keeping `order` stable. */
export function upsertTurn(state: TurnState, turn: Turn): TurnState {
  const id = turn.id;
  const isNew = !hasId(state.byId, id);

  return {
    order: isNew ? [...state.order, id] : state.order,
    byId: { ...state.byId, [id]: turn },
  };
}

/**
 * Merges a page of turns into the store.
 *
 * `"newer"` appends unseen ids after the current ones, `"older"` prepends them
 * before them; in both cases the page's own order is preserved and existing ids
 * are replaced in place. Ids repeated inside one page are applied once.
 */
export function mergeTurnPage(
  state: TurnState,
  turns: Turn[],
  direction: "older" | "newer",
): TurnState {
  const byId: Record<string, Turn> = { ...state.byId };
  const existing = new Set(state.order);
  const added: string[] = [];

  for (const turn of turns) {
    const id = turn.id;
    if (!existing.has(id)) {
      existing.add(id);
      added.push(id);
    }
    byId[id] = turn;
  }

  return {
    order: direction === "older" ? [...added, ...state.order] : [...state.order, ...added],
    byId,
  };
}

/** Returns the id of the first turn still in progress, or `null` when idle. */
export function activeTurnId(state: TurnState): string | null {
  for (const id of state.order) {
    if (state.byId[id]?.status === "inProgress") return id;
  }

  return null;
}

/** Returns the item ids of `turn` in payload order. */
export function turnItemIds(turn: Turn): string[] {
  return turn.items.map((item) => item.id);
}
