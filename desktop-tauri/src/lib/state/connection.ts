/**
 * Pure connection state machine for the engine sidecar.
 *
 * Lifecycle (spec §4.1/§13):
 *
 *   starting ──► ready ──► degraded ──► dead
 *      │           │           │          │
 *      └───────────┴───────────┴──────────┘
 *                     failures
 *
 * `dead` is only left through an explicit user restart, which moves the state
 * back to `starting`. There is deliberately no automatic recovery path, so a
 * dead connection cannot silently become ready again.
 *
 * Every transition is pure: inputs are never mutated, and a transition that is
 * not allowed returns the previous state object unchanged so callers (and
 * React selectors) can rely on reference equality to detect no-ops.
 */

export type ConnectionStatus = "starting" | "ready" | "degraded" | "dead";

export type ConnectionState = {
  status: ConnectionStatus;
  lastError: string;
  attempts: number;
  since: number;
};

/** Target states reachable from each status. */
const ALLOWED_TRANSITIONS: Record<ConnectionStatus, readonly ConnectionStatus[]> = {
  starting: ["ready", "dead"],
  ready: ["degraded", "dead"],
  // Staying degraded is allowed so a newer reason is never dropped.
  degraded: ["ready", "degraded", "dead"],
  dead: ["starting"],
};

function canTransition(from: ConnectionStatus, to: ConnectionStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** Initial state before the sidecar has reported anything. */
export function initialConnection(now: number): ConnectionState {
  return { status: "starting", lastError: "", attempts: 0, since: now };
}

/**
 * Sidecar is up and serving RPC. Allowed from `starting` (first boot) and
 * `degraded` (recovered without a restart). Resets the failure counter.
 */
export function connectionReady(state: ConnectionState, now: number): ConnectionState {
  if (!canTransition(state.status, "ready")) return state;
  return { ...state, status: "ready", lastError: "", attempts: 0, since: now };
}

/**
 * Connection is alive but erroring (e.g. malformed traffic, transient RPC
 * failures). Pending work may still fail; sending remains allowed only if the
 * caller re-checks `canSend`. Counts as one failed attempt.
 */
export function connectionDegraded(
  state: ConnectionState,
  reason: string,
  now: number,
): ConnectionState {
  if (!canTransition(state.status, "degraded")) return state;
  return { ...state, status: "degraded", lastError: reason, attempts: state.attempts + 1, since: now };
}

/**
 * Sidecar exited or is unreachable. This fails pending work and is terminal
 * until the user explicitly restarts. Counts as one failed attempt.
 */
export function connectionDead(
  state: ConnectionState,
  reason: string,
  now: number,
): ConnectionState {
  if (!canTransition(state.status, "dead")) return state;
  return { ...state, status: "dead", lastError: reason, attempts: state.attempts + 1, since: now };
}

/**
 * Explicit user-initiated restart: only valid from `dead`, and only because
 * `shouldOfferRestart` told the UI to offer it. Keeps `lastError` so the UI can
 * show why the restart happened, and keeps `attempts` as history.
 */
export function connectionRestarting(state: ConnectionState, now: number): ConnectionState {
  if (!canTransition(state.status, "starting")) return state;
  return { ...state, status: "starting", since: now };
}

/** RPC requests may only be sent on a healthy connection. */
export function canSend(state: ConnectionState): boolean {
  return state.status === "ready";
}

/** Restart is offered only after the connection is confirmed dead. */
export function shouldOfferRestart(state: ConnectionState): boolean {
  return state.status === "dead";
}
