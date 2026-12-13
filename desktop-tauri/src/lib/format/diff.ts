/**
 * Pure unified-diff summarising helpers for the desktop UI.
 *
 * The turn feed ships diffs as raw unified-diff text, so this module counts
 * files and changed lines without importing a diff library. It never touches
 * the filesystem, never throws, and has no imports, so it is safe to call
 * during render with empty, partial, or slightly malformed patches.
 */

export type DiffSummary = {
  files: number;
  added: number;
  removed: number;
  paths: string[];
};

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const GIT_HEADER = /^diff --git (.+) (.+)$/;
const BINARY_HEADER = /^Binary files (.+) and (.+) differ$/;
const DEV_NULL = "/dev/null";

function emptySummary(): DiffSummary {
  return { files: 0, added: 0, removed: 0, paths: [] };
}

/** Reads a hunk range size, defaulting to 1 when the `,count` part is absent. */
function parseRangeSize(value: string | undefined): number {
  if (value === undefined) return 1;
  const size = Number.parseInt(value, 10);
  return Number.isNaN(size) ? 1 : size;
}

/**
 * Extracts a display path from a `---`/`+++` header argument: drops the
 * trailing timestamp, the `a/` or `b/` prefix, and `/dev/null` placeholders.
 */
function parseHeaderPath(raw: string): string | null {
  const tabIndex = raw.indexOf("\t");
  let path = (tabIndex >= 0 ? raw.slice(0, tabIndex) : raw).trim();
  if (path.startsWith("a/") || path.startsWith("b/")) {
    path = path.slice(2);
  }
  if (path.length === 0 || path === DEV_NULL) return null;
  return path;
}

/**
 * Summarises a unified diff: one entry per file header, added/removed line
 * counts, and the paths reported by `+++ ` lines.
 *
 * Hunk bodies are walked with their declared ranges so that changed content
 * which itself happens to start with `+++` or `---` is not mistaken for a
 * file header. Diffs without `@@` hunk headers still count their `-`/`+`
 * lines. File headers are preferred from `+++ ` lines, falling back to
 * `--- ` when a patch only carries the old side. Empty or non-string input
 * yields a zero summary.
 *
 * @example
 * summarizeDiff("--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n-old\n+new\n+more")
 * // { files: 1, added: 2, removed: 1, paths: ["src/a.ts"] }
 */
export function summarizeDiff(unifiedDiff: string | null | undefined): DiffSummary {
  if (typeof unifiedDiff !== "string" || unifiedDiff.length === 0) {
    return emptySummary();
  }

  const summary = emptySummary();
  let plusHeaders = 0;
  let minusHeaders = 0;
  // Diffs that carry no `+++` line at all: binary changes and pure renames.
  let blocksWithoutPlus = 0;
  let blockPath: string | null = null;
  let blockHasPlus = false;

  const flushBlock = () => {
    if (blockPath !== null && !blockHasPlus) {
      summary.paths.push(blockPath);
      blocksWithoutPlus += 1;
    }
    blockPath = null;
    blockHasPlus = false;
  };

  let hunkOldRemaining = 0;
  let hunkNewRemaining = 0;
  let inHunk = false;

  for (const line of unifiedDiff.split(/\r?\n/)) {
    if (inHunk) {
      const marker = line.charAt(0);
      if (marker === "+") {
        // Only trust the declared range: an over-long hunk must not swallow
        // the `+++` header of the next file.
        if (hunkNewRemaining > 0) {
          summary.added += 1;
          hunkNewRemaining -= 1;
          continue;
        }
        inHunk = false;
      } else if (marker === "-") {
        if (hunkOldRemaining > 0) {
          summary.removed += 1;
          hunkOldRemaining -= 1;
          continue;
        }
        inHunk = false;
      } else if (marker === " ") {
        if (hunkOldRemaining > 0 && hunkNewRemaining > 0) {
          hunkOldRemaining -= 1;
          hunkNewRemaining -= 1;
          continue;
        }
        inHunk = false;
      } else if (marker === "\\") {
        // "\ No newline at end of file" is a marker, not a content line.
        continue;
      } else {
        // Malformed or truncated hunk: rescan this line as a header or body.
        inHunk = false;
      }
    }

    if (line.startsWith("diff --git ")) {
      flushBlock();
      const match = GIT_HEADER.exec(line);
      blockPath = match ? parseHeaderPath(match[2]) : null;
      continue;
    }

    if (line.startsWith("Binary files ")) {
      const match = BINARY_HEADER.exec(line);
      if (match && blockPath === null) blockPath = parseHeaderPath(match[2]);
      continue;
    }

    if (line.startsWith("@@")) {
      const match = HUNK_HEADER.exec(line);
      if (match) {
        hunkOldRemaining = parseRangeSize(match[2]);
        hunkNewRemaining = parseRangeSize(match[4]);
        inHunk = true;
      }
      continue;
    }

    if (line.startsWith("+++ ")) {
      plusHeaders += 1;
      blockHasPlus = true;
      const path = parseHeaderPath(line.slice(4));
      if (path !== null) summary.paths.push(path);
      continue;
    }

    if (line.startsWith("--- ")) {
      minusHeaders += 1;
      continue;
    }

    // Header-less patches and content that falls outside a declared hunk.
    if (line.startsWith("+")) {
      summary.added += 1;
    } else if (line.startsWith("-")) {
      summary.removed += 1;
    }
  }

  flushBlock();

  summary.files = (plusHeaders > 0 ? plusHeaders : minusHeaders) + blocksWithoutPlus;
  return summary;
}
