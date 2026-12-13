export type PendingRequest = {
  id: number | string;
  method: string;
  params: unknown;
  receivedAt: number;
};

export type ApprovalState = {
  queue: PendingRequest[];
  claimedBy: Record<string, string>;
};

/** Stable key for request ids, which may arrive as either numbers or strings. */
function keyOf(id: number | string): string {
  // `1` and `"1"` are distinct wire ids (untagged `String | Integer`), so the
  // key keeps the tag. Collapsing them could drop one of two live requests.
  return `${typeof id}:${id}`;
}

/** Own-property lookup so ids like "constructor" never hit the object prototype. */
function ownerOf(state: ApprovalState, key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(state.claimedBy, key)
    ? state.claimedBy[key]
    : undefined;
}

export function emptyApprovalState(): ApprovalState {
  return { queue: [], claimedBy: {} };
}

/**
 * Appends a request if its id is not already queued. A re-sent id replaces the
 * stored payload, because the same id may now denote a different command and a
 * stale entry must never be the thing a human approves.
 */
export function enqueue(state: ApprovalState, req: PendingRequest): ApprovalState {
  const key = keyOf(req.id);
  if (state.queue.some((existing) => keyOf(existing.id) === key)) {
    return {
      queue: state.queue.map((existing) =>
        keyOf(existing.id) === key ? { ...req } : existing,
      ),
      claimedBy: state.claimedBy,
    };
  }
  return { queue: [...state.queue, { ...req }], claimedBy: state.claimedBy };
}

/**
 * Removes a request from the queue and clears any claim on it.
 *
 * When `windowId` is supplied, a request claimed by a different window is left
 * untouched: only the owning window may answer it.
 */
export function resolve(
  state: ApprovalState,
  id: number | string,
  windowId?: string,
): ApprovalState {
  const key = keyOf(id);
  if (windowId !== undefined && isClaimedByOther(state, id, windowId)) return state;

  const queue = state.queue.filter((req) => keyOf(req.id) !== key);
  const hadClaim = ownerOf(state, key) !== undefined;
  if (queue.length === state.queue.length && !hadClaim) {
    return state;
  }
  const claimedBy = { ...state.claimedBy };
  delete claimedBy[key];
  return { queue, claimedBy };
}

/**
 * Drops a claim without resolving the request, so a window that unmounts or
 * crashes cannot lock an approval forever.
 */
export function release(
  state: ApprovalState,
  id: number | string,
  windowId: string,
): ApprovalState {
  const key = keyOf(id);
  if (ownerOf(state, key) !== windowId) return state;
  const claimedBy = { ...state.claimedBy };
  delete claimedBy[key];
  return { queue: state.queue, claimedBy };
}

/**
 * Claims a queued request for `windowId` so another window cannot answer it.
 * Returns the state unchanged when the request is missing or already claimed.
 */
export function claim(state: ApprovalState, id: number | string, windowId: string): ApprovalState {
  const key = keyOf(id);
  if (!state.queue.some((req) => keyOf(req.id) === key)) {
    return state;
  }
  if (ownerOf(state, key) !== undefined) {
    return state;
  }
  return { queue: state.queue, claimedBy: { ...state.claimedBy, [key]: windowId } };
}

/** True when a different window already claimed this request. */
export function isClaimedByOther(
  state: ApprovalState,
  id: number | string,
  windowId: string,
): boolean {
  const owner = ownerOf(state, keyOf(id));
  return owner !== undefined && owner !== windowId;
}

/**
 * First queued request this window may act on. A request already claimed by
 * this window is included: the claim exists because this window is answering
 * it, and skipping it would strand the prompt.
 */
export function nextUnclaimed(state: ApprovalState, windowId: string): PendingRequest | null {
  for (const req of state.queue) {
    if (isClaimedByOther(state, req.id, windowId)) continue;
    return req;
  }
  return null;
}
