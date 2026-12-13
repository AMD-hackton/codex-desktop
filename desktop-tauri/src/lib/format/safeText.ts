const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u0080-\u009F]/g;

/** Default cap for engine-provided text rendered in the UI. */
const DEFAULT_MAX_CHARS = 200_000;

/**
 * Removes C0 (U+0000-U+001F) and C1 (U+0080-U+009F) control characters,
 * preserving newlines and tabs. Engine output is untrusted, so callers should
 * pass displayable text through here before rendering it as text.
 */
export function stripControlChars(input: string): string {
  return input.replace(CONTROL_CHARS, "");
}

/**
 * Caps `input` at `maxChars` UTF-16 code units without appending an ellipsis;
 * callers own any truncation note. Slicing never splits a surrogate pair.
 */
export function clampText(
  input: string,
  maxChars: number = DEFAULT_MAX_CHARS,
): { text: string; truncated: boolean } {
  const limit = Math.max(0, Math.floor(maxChars));
  if (input.length <= limit) {
    return { text: input, truncated: false };
  }

  let end = limit;
  // Avoid cutting between a high and low surrogate, which would emit a lone
  // half of a code point.
  const lastCode = input.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }

  return { text: input.slice(0, end), truncated: true };
}

/**
 * Serializes `value` with two-space indentation. Circular references, BigInt
 * values, and other non-representable inputs degrade to a fixed sentinel so
 * rendering never throws.
 */
export function safeJson(value: unknown): string {
  try {
    const serialized = JSON.stringify(value, null, 2);
    return serialized === undefined ? "[unserializable]" : serialized;
  } catch {
    return "[unserializable]";
  }
}
