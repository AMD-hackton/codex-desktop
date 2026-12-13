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

/**
 * Index just past a CSI sequence introduced at `start`, the offending byte if
 * malformed, or `input.length` if unterminated.
 */
function skipCsi(input: string, start: number): number {
  const length = input.length;
  for (let i = start; i < length; i += 1) {
    const code = input.charCodeAt(i);
    if (isCsiFinal(code)) return i + 1;
    if (!isCsiBody(code)) return i;
  }
  return length;
}

/**
 * Normalises `\r\n` to `\n` and resolves `\r` overwrites on each line in a
 * single linear pass by jumping directly between `\r` occurrences.
 *
 * A trailing `\r` (e.g. before `\n` or EOF) leaves the previous text on screen,
 * so the last non-empty segment on each line wins.
 */
function resolveCarriageReturns(text: string): string {
  const length = text.length;
  const out: string[] = [];
  let pos = 0;

  while (pos < length) {
    const cr = text.indexOf("\r", pos);
    if (cr === -1) {
      out.push(pos === 0 ? text : text.slice(pos));
      break;
    }

    if (cr + 1 < length && text.charCodeAt(cr + 1) === 0x0a) {
      if (cr > pos) out.push(text.slice(pos, cr));
      out.push("\n");
      pos = cr + 2;
      continue;
    }

    const prevLf = cr > pos ? text.lastIndexOf("\n", cr - 1) : -1;
    const lineStart = prevLf >= pos ? prevLf + 1 : pos;
    if (lineStart > pos) out.push(text.slice(pos, lineStart));

    const lf = text.indexOf("\n", cr + 1);
    let end = lf === -1 ? length : text.charCodeAt(lf - 1) === 0x0d ? lf - 1 : lf;

    while (end > lineStart && text.charCodeAt(end - 1) === 0x0d) {
      end -= 1;
    }
    if (end > lineStart) {
      const lastCr = text.lastIndexOf("\r", end - 1);
      out.push(text.slice(lastCr >= lineStart ? lastCr + 1 : lineStart, end));
    }

    if (lf === -1) break;
    out.push("\n");
    pos = lf + 1;
  }

  return out.join("");
}

/**
 * Removes ANSI escape sequences (CSI, OSC, DCS, ECMA-48 nF and Fp/Fe/Fs escapes)
 * and resolves `\r` overwrites by keeping the last segment written on each line.
 *
 * An unterminated string sequence consumes the remainder of the input, which
 * matches what a terminal would do with a dangling OSC/DCS payload.
 */
export function stripAnsi(input: string): string {
  if (!hasAnsi(input)) {
    return input.includes("\r") ? resolveCarriageReturns(input) : input;
  }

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
        i = skipCsi(input, i + 2);
        continue;
      }
      // ECMA-48 nF escapes: ESC + intermediate bytes (0x20–0x2f) + optional final byte (0x30–0x7e).
      if (next >= 0x20 && next <= 0x2f) {
        let j = i + 2;
        while (j < length) {
          const byte = input.charCodeAt(j);
          if (byte >= 0x20 && byte <= 0x2f) {
            j += 1;
            continue;
          }
          if (byte >= 0x30 && byte <= 0x7e) {
            j += 1;
          }
          break;
        }
        i = j;
        continue;
      }
      // Two-byte ECMA-48 Fp/Fe/Fs escapes (0x30–0x7e): ESC =, ESC >, ESC 7, ESC 8, ESC c, etc.
      if (next >= 0x30 && next <= 0x7e) {
        i += 2;
        continue;
      }
      i += 1; // Lone ESC.
      continue;
    }

    if (code === C1_CSI) {
      i = skipCsi(input, i + 1);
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

  const stripped = out.join("");
  return stripped.includes("\r") ? resolveCarriageReturns(stripped) : stripped;
}

/** Returns true when the text contains any ANSI escape introducer (ESC or C1). */
export function hasAnsi(input: string): boolean {
  return ANSI_PRESENT.test(input);
}
