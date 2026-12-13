/**
 * Pure truncation helpers for engine-provided output that can reach several
 * megabytes (command stdout, aggregated output). These functions never throw
 * and have no imports, so they are safe to call during render.
 */

/** Default display cap for text rendered in the UI (200 KiB). */
const DEFAULT_LIMIT = 204_800;

export type Truncated = {
  text: string;
  truncated: boolean;
  originalLength: number;
};

function normalizeLimit(limit: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.max(0, Math.floor(limit));
}

/**
 * Caps `input` for display at `limit` UTF-16 code units, preferring a line
 * boundary at or before the limit. `null` and `undefined` become empty text.
 *
 * `originalLength` always reports the untruncated input length. When no usable
 * newline exists (or it falls on the first character), the text is cut hard
 * without splitting a surrogate pair.
 */
export function truncateForDisplay(
  input: string | null | undefined,
  limit: number = DEFAULT_LIMIT,
): Truncated {
  if (input == null) {
    return { text: "", truncated: false, originalLength: 0 };
  }

  const max = normalizeLimit(limit);
  if (input.length <= max) {
    return { text: input, truncated: false, originalLength: input.length };
  }

  // Prefer the last newline that starts within the kept window.
  const newline = max > 0 ? input.lastIndexOf("\n", max - 1) : -1;
  let end = newline > 0 ? newline : max;

  // Avoid cutting between a high and low surrogate, which would emit a lone
  // half of a code point.
  if (end > 0) {
    const lastCode = input.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }

  return { text: input.slice(0, end), truncated: true, originalLength: input.length };
}

/**
 * Returns a short human-readable note for a truncation result, or `""` when the
 * text was not truncated.
 *
 * @example
 * previewNote(truncateForDisplay(huge)) // "output truncated (5200000 chars total)"
 */
export function previewNote(result: Truncated): string {
  if (!result.truncated) return "";
  return `output truncated (${result.originalLength} chars total)`;
}
