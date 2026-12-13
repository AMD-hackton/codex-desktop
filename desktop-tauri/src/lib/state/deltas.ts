/**
 * Coalescing buffer for streaming deltas (agent text, reasoning, plan, output).
 *
 * Deltas arrive far faster than the UI can paint (hundreds per second), so
 * producers call `push` synchronously and must NOT trigger a render per push.
 * The flush contract: a single requestAnimationFrame callback calls `drain()`
 * once per frame and applies the returned, already-coalesced entries. This
 * module owns no timers and no React state; scheduling the frame is the
 * caller's job, which keeps it pure and testable.
 */

export type DeltaKind = "agent" | "reasoning" | "plan" | "output";

export type Delta = {
  kind: DeltaKind;
  itemId: string;
  text: string;
};

const keyOf = (kind: DeltaKind, itemId: string): string => `${kind}\u0000${itemId}`;

/**
 * Hard cap on coalesced characters held between drains. rAF is paused while the
 * window is hidden, so without a bound a long-running turn could buffer the
 * whole stream in memory. Past the cap further chunks are dropped rather than
 * growing without limit; the item snapshot sent by the engine remains
 * authoritative once the turn settles.
 */
const MAX_PENDING_CHARS = 4_000_000;

export class DeltaBuffer {
  // Map preserves insertion order, so iteration yields first-seen order even
  // while later pushes append to existing entries.
  private readonly pending = new Map<string, Delta>();
  private pendingChars = 0;
  private dropped = false;

  /** Append a chunk, folding it into the existing entry for (kind, itemId). */
  push(kind: DeltaKind, itemId: string, delta: string): void {
    if (delta.length === 0) return;
    if (this.pendingChars + delta.length > MAX_PENDING_CHARS) {
      this.dropped = true;
      return;
    }

    const key = keyOf(kind, itemId);
    const existing = this.pending.get(key);
    if (existing) {
      existing.text += delta;
      this.pendingChars += delta.length;
      return;
    }

    this.pending.set(key, { kind, itemId, text: delta });
    this.pendingChars += delta.length;
  }

  /** Return all coalesced entries in first-seen order, then reset the buffer. */
  drain(): Delta[] {
    if (this.pending.size === 0) return [];

    const out = Array.from(this.pending.values());
    this.pending.clear();
    this.pendingChars = 0;
    this.dropped = false;
    return out;
  }

  /** True when the char cap discarded chunks since the last drain. */
  wasTruncated(): boolean {
    return this.dropped;
  }

  /** Number of pending coalesced entries (not characters). */
  peekSize(): number {
    return this.pending.size;
  }

  /** Drop everything without emitting. */
  clear(): void {
    this.pending.clear();
    this.pendingChars = 0;
    this.dropped = false;
  }
}
