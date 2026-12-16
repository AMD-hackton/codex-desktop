export type MentionKind = "file" | "skill";

export interface MentionTrigger {
  kind: MentionKind;
  query: string;
  start: number;
  end: number;
}

const SLASH_COMMAND_RE = /^\/[^\s]*$/;
const WHITESPACE_RE = /\s/;
const LEADING_DIGIT_RE = /^\d/;

function isHorizontalSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t";
}

/**
 * Detect an active inline `@file` or `$skill` mention token immediately before
 * the caret. Returns `null` when editing a slash command, when the token does
 * not begin at a whitespace/start boundary, or for numeric `$` currency forms.
 */
export function detectActiveMention(text: string, caret: number): MentionTrigger | null {
  if (SLASH_COMMAND_RE.test(text)) {
    return null;
  }
  if (!Number.isInteger(caret) || caret < 1 || caret > text.length) {
    return null;
  }

  let start = caret;
  while (start > 0 && !WHITESPACE_RE.test(text[start - 1])) {
    start -= 1;
  }

  const token = text.slice(start, caret);
  if (token.length === 0) {
    return null;
  }
  if (start > 0 && !WHITESPACE_RE.test(text[start - 1])) {
    return null;
  }

  const sigil = token[0];
  let kind: MentionKind;
  if (sigil === "@") {
    kind = "file";
  } else if (sigil === "$") {
    kind = "skill";
  } else {
    return null;
  }

  const query = token.slice(1);
  if (WHITESPACE_RE.test(query)) {
    return null;
  }
  if (kind === "skill" && LEADING_DIGIT_RE.test(query)) {
    return null;
  }

  return {
    kind,
    query,
    start,
    end: caret,
  };
}

/**
 * Remove the detected `[trigger.start, trigger.end)` token from `text` while
 * collapsing redundant adjacent horizontal spaces and preserving newlines.
 */
export function removeMentionToken(
  text: string,
  trigger: MentionTrigger,
): { text: string; caret: number } {
  if (
    !Number.isInteger(trigger.start) ||
    !Number.isInteger(trigger.end) ||
    trigger.start < 0 ||
    trigger.end < trigger.start ||
    trigger.end > text.length
  ) {
    const safeCaret = Number.isFinite(trigger.end)
      ? Math.max(0, Math.min(text.length, Math.trunc(trigger.end)))
      : text.length;
    return { text, caret: safeCaret };
  }

  const before = text.slice(0, trigger.start);
  let after = text.slice(trigger.end);

  if (isHorizontalSpace(before[before.length - 1]) && isHorizontalSpace(after[0])) {
    after = after.slice(1);
  } else if ((before.length === 0 || before.endsWith("\n")) && isHorizontalSpace(after[0])) {
    after = after.slice(1);
  }

  return {
    text: `${before}${after}`,
    caret: before.length,
  };
}
