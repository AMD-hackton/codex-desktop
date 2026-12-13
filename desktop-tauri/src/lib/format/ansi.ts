/**
 * Minimal ANSI helpers for engine command output.
 *
 * The engine streams ANSI-formatted text, but the UI only needs plain text for
 * log lines, summaries and copy-to-clipboard. These helpers strip escape
 * sequences and collapse `\r` overwrites; they deliberately do not emulate a
 * terminal. Full colour, cursor movement and scrollback rendering should use
 * xterm.js later rather than growing this module into a terminal emulator.
 *
 * Stripping is a single left-to-right pass: engine output can be multi-megabyte
 * and adversarial (e.g. thousands of unterminated `ESC]`), which turns a
 * backtracking string-sequence regex quadratic.
 */

// OSC (ESC ]), DCS (ESC P), SOS (ESC X), PM (ESC ^) and APC (ESC _) are
// terminated by BEL or ST (ESC \).
const ESC = 0x1b;
const BEL = 0x07;
const C1_CSI = 0x9b;
const C1_ST = 0x9c;
const C1_STRING_INTRODUCERS = new Set([0x90, 0x98, 0x9d, 0x9e, 0x9f]);
const STRING_INTRODUCERS = new Set([0x50, 0x58, 0x5d, 0x5e, 0x5f]);

// Non-global on purpose so `.test` stays stateless across calls.
const ANSI_PRESENT = /[\u001B\u0090\u0098\u009B\u009D\u009E\u009F]/;

/** True for the final byte of a CSI sequence (0x40–0x7e). */
function isCsiFinal(code: number): boolean {
  return code >= 0x40 && code <= 0x7e;
}

/** True for CSI parameter (0x30–0x3f) and intermediate (0x20–0x2f) bytes. */
function isCsiBody(code: number): boolean {
  return (code >= 0x30 && code <= 0x3f) || (code >= 0x20 && code <= 0x2f);
}

/** Index just past a string sequence introduced at `start`, or `input.length`. */
function skipStringSequence(input: string, start: number): number {
  const length = input.length;
  for (let i = start; i < length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === BEL || code === C1_ST) return i + 1;
    if (code === ESC && input.charCodeAt(i + 1) === 0x5c) return i + 2;
  }
  return length;
}

/** Index just past a CSI sequence introduced at `start`, or `start + 1`. */
function skipCsi(input: string, start: number): number {
  const length = input.length;
  for (let i = start; i < length; i += 1) {
    const code = input.charCodeAt(i);
    if (isCsiFinal(code)) return i + 1;
    if (!isCsiBody(code)) return start;
  }
  return start;
}

/**
 * Collapse carriage-return overwrites, approximating a terminal line by keeping
 * the last segment written after the final `\r`. A trailing `\r` (e.g. before a
 * newline) leaves the previous text on screen, so the last non-empty segment wins.
 */
function collapseCarriageReturns(line: string): string {
  if (!line.includes("\r")) return line;

  const segments = line.split("\r");
  const last = segments[segments.length - 1] ?? "";
  if (last.length > 0) return last;

  for (let i = segments.length - 2; i >= 0; i -= 1) {
    const segment = segments[i] ?? "";
    if (segment.length > 0) return segment;
  }
  return "";
}

/**
 * Removes ANSI escape sequences (CSI, OSC, DCS, charset/simple escapes) and
 * resolves `\r` overwrites by keeping the last segment written on each line.
 *
 * An unterminated string sequence consumes the remainder of the input, which
 * matches what a terminal would do with a dangling OSC/DCS payload.
 */
export function stripAnsi(input: string): string {
  if (!hasAnsi(input) && !input.includes("\r")) return input;

  const length = input.length;
  const out: string[] = [];
  let i = 0;

  while (i < length) {
    const code = input.charCodeAt(i);

    if (code === ESC) {
      const next = input.charCodeAt(i + 1);
      if (STRING_INTRODUCERS.has(next)) {
        i = skipStringSequence(input, i + 2);
        continue;
      }
      if (next === 0x5b) {
        const end = skipCsi(input, i + 2);
        i = end > i + 2 ? end : i + 1;
        continue;
      }
      // Charset designation: ESC ( ) # followed by one character.
      if (next === 0x28 || next === 0x29 || next === 0x23) {
        i += 3;
        continue;
      }
      // Two-byte escapes such as ESC =, ESC >, ESC 7, ESC M, ESC c.
      if ((next >= 0x40 && next <= 0x5a) || (next >= 0x5c && next <= 0x5f) || next === 0x60) {
        i += 2;
        continue;
      }
      i += 1; // Lone ESC.
      continue;
    }

    if (code === C1_CSI) {
      const end = skipCsi(input, i + 1);
      i = end > i + 1 ? end : i + 1;
      continue;
    }

    if (C1_STRING_INTRODUCERS.has(code)) {
      i = skipStringSequence(input, i + 1);
      continue;
    }

    // Fast path: copy the run of ordinary characters in one slice.
    let j = i;
    while (j < length) {
      const c = input.charCodeAt(j);
      if (c === ESC || c === C1_CSI || C1_STRING_INTRODUCERS.has(c)) break;
      j += 1;
    }
    out.push(input.slice(i, j));
    i = j;
  }

  // Normalise CRLF first so `\r\n` is not mistaken for an overwrite.
  return out
    .join("")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map(collapseCarriageReturns)
    .join("\n");
}

/** Returns true when the text contains any ANSI escape introducer (ESC or C1). */
export function hasAnsi(input: string): boolean {
  return ANSI_PRESENT.test(input);
}
