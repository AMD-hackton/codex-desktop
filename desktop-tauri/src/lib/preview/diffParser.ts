export const MAX_PARSED_LINES = 25_000;
const MAX_SCANNED_LINES = 100_000;

export type DiffLineKind = "context" | "add" | "del" | "meta";

export type DiffLine = {
  kind: DiffLineKind;
  content: string;
  oldLine: number | null;
  newLine: number | null;
};

export type DiffSplitRow = {
  left: DiffLine | null;
  right: DiffLine | null;
};

export type DiffHunk = {
  header: string;
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
};

export type ParsedFileDiff = {
  key: string;
  oldPath: string;
  newPath: string;
  displayPath: string;
  status: "modified" | "added" | "deleted" | "renamed" | "binary";
  isBinary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
};

export type ParsedDiffSummary = {
  files: ParsedFileDiff[];
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
};

const HUNK_NUMERIC_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const COMBINED_HUNK_RE = /^(@{3,})\s+((?:-\d+(?:,\d+)?\s+){2,})\+(\d+)(?:,(\d+))?\s+\1(.*)$/;
const DEV_NULL = "/dev/null";

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || !trimmed.startsWith("\"") || !trimmed.endsWith("\"")) {
    return trimmed;
  }

  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let out = "";

  const flushBytes = () => {
    if (bytes.length > 0) {
      out += decoder.decode(new Uint8Array(bytes));
      bytes.length = 0;
    }
  };

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner.charAt(i);
    if (ch !== "\\") {
      flushBytes();
      out += ch;
      continue;
    }

    if (i + 1 >= inner.length) {
      flushBytes();
      out += "\\";
      break;
    }

    const next = inner.charAt(i + 1);
    if (next >= "0" && next <= "7") {
      const octMatch = /^[0-7]{1,3}/.exec(inner.slice(i + 1));
      if (octMatch) {
        bytes.push(Number.parseInt(octMatch[0], 8) & 0xff);
        i += octMatch[0].length;
        continue;
      }
    }

    flushBytes();
    switch (next) {
      case "a":
        out += "\x07";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "v":
        out += "\v";
        break;
      case "\\":
        out += "\\";
        break;
      case "\"":
        out += "\"";
        break;
      default:
        out += next;
        break;
    }
    i += 1;
  }

  flushBytes();
  return out;
}

function readQuotedSegment(
  text: string,
  startIndex: number,
): { token: string; nextIndex: number } | null {
  if (text.charAt(startIndex) !== "\"") return null;
  let i = startIndex + 1;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "\"") {
      return {
        token: unquoteGitPath(text.slice(startIndex, i + 1)),
        nextIndex: i + 1,
      };
    }
    i += 1;
  }
  return null;
}

function stripPrefix(path: string): { path: string; isDevNull: boolean } {
  const cleaned = path.trim();
  if (cleaned === DEV_NULL) {
    return { path: "", isDevNull: true };
  }
  if (cleaned.startsWith("a/") || cleaned.startsWith("b/")) {
    return { path: cleaned.slice(2), isDevNull: false };
  }
  return { path: cleaned, isDevNull: false };
}

function parseHeaderPath(rawRest: string): { path: string; isDevNull: boolean } {
  const trimmed = rawRest.trim();
  if (!trimmed) return { path: "", isDevNull: false };

  if (trimmed.startsWith("\"")) {
    const parsed = readQuotedSegment(trimmed, 0);
    if (parsed) {
      return stripPrefix(parsed.token);
    }
  }

  const tabIndex = trimmed.indexOf("\t");
  const withoutTimestamp = tabIndex >= 0 ? trimmed.slice(0, tabIndex).trimEnd() : trimmed;
  return stripPrefix(unquoteGitPath(withoutTimestamp));
}

function parseDiffGitLine(line: string): { oldPath: string; newPath: string } | null {
  const rest = line.slice("diff --git ".length).trim();
  if (!rest) return null;

  if (rest.startsWith("\"")) {
    const first = readQuotedSegment(rest, 0);
    if (first) {
      const afterFirst = rest.slice(first.nextIndex).trimStart();
      if (afterFirst.startsWith("\"")) {
        const second = readQuotedSegment(afterFirst, 0);
        if (second) {
          return {
            oldPath: stripPrefix(first.token).path,
            newPath: stripPrefix(second.token).path,
          };
        }
      }
      return {
        oldPath: stripPrefix(first.token).path,
        newPath: stripPrefix(unquoteGitPath(afterFirst)).path,
      };
    }
  }

  // Handle symmetric unquoted paths that may contain spaces: `a/<p> b/<p>`.
  if (rest.startsWith("a/") && rest.length >= 5 && rest.length % 2 === 1) {
    const half = (rest.length - 1) / 2;
    const left = rest.slice(0, half);
    const sep = rest.charAt(half);
    const right = rest.slice(half + 1);
    if (sep === " " && left.startsWith("a/") && right.startsWith("b/") && left.slice(2) === right.slice(2)) {
      const shared = left.slice(2);
      return { oldPath: shared, newPath: shared };
    }
  }

  const quotedSecond = rest.indexOf(" \"");
  if (quotedSecond > 0) {
    const left = rest.slice(0, quotedSecond);
    const right = rest.slice(quotedSecond + 1);
    const parsedRight = parseHeaderPath(right);
    return {
      oldPath: stripPrefix(left).path,
      newPath: parsedRight.path,
    };
  }

  const abMatch = /^a\/(.+?)\s+b\/(.+)$/.exec(rest);
  if (abMatch) {
    return { oldPath: abMatch[1], newPath: abMatch[2] };
  }

  const parts = rest.split(/\s+/);
  if (parts.length >= 2) {
    return {
      oldPath: stripPrefix(parts[0]).path,
      newPath: stripPrefix(parts.slice(1).join(" ")).path,
    };
  }

  return null;
}

function parseCombinedDiffHeaderLine(line: string): { path: string } | null {
  const prefix = line.startsWith("diff --cc ")
    ? "diff --cc "
    : line.startsWith("diff --combined ")
      ? "diff --combined "
      : null;
  if (!prefix) return null;
  const rest = line.slice(prefix.length).trim();
  if (!rest) return null;
  return { path: unquoteGitPath(rest) };
}

function parseBinaryFilesLine(
  line: string,
): { oldPath: string; newPath: string; oldDevNull: boolean; newDevNull: boolean } | null {
  const prefix = "Binary files ";
  const suffix = " differ";
  if (!line.startsWith(prefix) || !line.endsWith(suffix)) return null;
  const body = line.slice(prefix.length, line.length - suffix.length);

  // Quoted left path: `"a/..." and ...`
  if (body.startsWith("\"")) {
    const first = readQuotedSegment(body, 0);
    if (first) {
      const sepMatch = /^\s+and\s+/.exec(body.slice(first.nextIndex));
      if (sepMatch) {
        const left = stripPrefix(first.token);
        const rightRaw = body.slice(first.nextIndex + sepMatch[0].length).trim();
        const right = parseHeaderPath(rightRaw);
        return {
          oldPath: left.path,
          newPath: right.path,
          oldDevNull: left.isDevNull,
          newDevNull: right.isDevNull,
        };
      }
    }
  }

  // `/dev/null` on either side
  const devNullLeft = /^\/dev\/null\s+and\s+(.+)$/.exec(body);
  if (devNullLeft) {
    const right = parseHeaderPath(devNullLeft[1]);
    return {
      oldPath: "",
      newPath: right.path,
      oldDevNull: true,
      newDevNull: right.isDevNull,
    };
  }

  const devNullRight = /^(.+?)\s+and\s+\/dev\/null$/.exec(body);
  if (devNullRight) {
    const left = parseHeaderPath(devNullRight[1]);
    return {
      oldPath: left.path,
      newPath: "",
      oldDevNull: left.isDevNull,
      newDevNull: true,
    };
  }

  // Symmetric unquoted git paths that may contain `" and "` or `" b/"`: `a/<p> and b/<p>`.
  const sep = " and ";
  if (
    body.startsWith("a/") &&
    body.length > sep.length + 4 &&
    (body.length - sep.length) % 2 === 0
  ) {
    const half = (body.length - sep.length) / 2;
    const leftRaw = body.slice(0, half);
    const mid = body.slice(half, half + sep.length);
    const rightRaw = body.slice(half + sep.length);
    if (
      mid === sep &&
      leftRaw.startsWith("a/") &&
      rightRaw.startsWith("b/") &&
      leftRaw.slice(2) === rightRaw.slice(2)
    ) {
      const shared = leftRaw.slice(2);
      return {
        oldPath: shared,
        newPath: shared,
        oldDevNull: false,
        newDevNull: false,
      };
    }
  }

  // Unquoted left path + quoted right path
  const quotedRight = /^(.+?)\s+and\s+("(?:[^"\\]|\\.)*")$/.exec(body);
  if (quotedRight) {
    const left = parseHeaderPath(quotedRight[1]);
    const right = parseHeaderPath(quotedRight[2]);
    return {
      oldPath: left.path,
      newPath: right.path,
      oldDevNull: left.isDevNull,
      newDevNull: right.isDevNull,
    };
  }

  // Standard `a/<old> and b/<new>` (avoids splitting on `" and "` inside filenames).
  const abMatch = /^(a\/.+?)\s+and\s+(b\/.+)$/.exec(body);
  if (abMatch) {
    const left = parseHeaderPath(abMatch[1]);
    const right = parseHeaderPath(abMatch[2]);
    return {
      oldPath: left.path,
      newPath: right.path,
      oldDevNull: left.isDevNull,
      newDevNull: right.isDevNull,
    };
  }

  // Fallback for non-git binary diff headers without `a/` or `b/` prefixes.
  const splitIdx = body.lastIndexOf(" and ");
  if (splitIdx <= 0) return null;

  const leftRaw = body.slice(0, splitIdx).trim();
  const rightRaw = body.slice(splitIdx + " and ".length).trim();
  const left = parseHeaderPath(leftRaw);
  const right = parseHeaderPath(rightRaw);
  return {
    oldPath: left.path,
    newPath: right.path,
    oldDevNull: left.isDevNull,
    newDevNull: right.isDevNull,
  };
}

type MutableFile = {
  oldPath: string;
  newPath: string;
  status: ParsedFileDiff["status"];
  explicitStatus: boolean;
  isBinary: boolean;
  inBinaryPatch: boolean;
  sawMinusHeader: boolean;
  sawPlusHeader: boolean;
  sawNewFileMode: boolean;
  sawDeletedFileMode: boolean;
  sawRenameFrom: boolean;
  sawRenameTo: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
};

function createMutableFile(
  oldPath: string,
  newPath: string,
  status: ParsedFileDiff["status"] = "modified",
  explicitStatus = false,
): MutableFile {
  return {
    oldPath,
    newPath,
    status,
    explicitStatus,
    isBinary: status === "binary",
    inBinaryPatch: false,
    sawMinusHeader: false,
    sawPlusHeader: false,
    sawNewFileMode: false,
    sawDeletedFileMode: false,
    sawRenameFrom: false,
    sawRenameTo: false,
    additions: 0,
    deletions: 0,
    hunks: [],
  };
}

function finalizeFile(file: MutableFile, index: number, fallback: string): ParsedFileDiff {
  const oldPath = file.oldPath;
  const newPath = file.newPath;
  let status = file.status;

  if (file.isBinary) {
    status = "binary";
  } else if (!file.explicitStatus) {
    if (!oldPath && newPath) {
      status = "added";
    } else if (oldPath && !newPath) {
      status = "deleted";
    } else if (oldPath && newPath && oldPath !== newPath) {
      status = "renamed";
    } else {
      status = "modified";
    }
  }

  const displayPath = newPath || oldPath || fallback || `file-${index + 1}`;
  return {
    key: `${index}:${displayPath}`,
    oldPath,
    newPath,
    displayPath,
    status,
    isBinary: file.isBinary,
    additions: file.additions,
    deletions: file.deletions,
    hunks: file.hunks,
  };
}

function parseHunkCount(raw: string | undefined): number {
  if (raw === undefined) return 1;
  const parsed = Number.parseInt(raw, 10);
  return Number.isNaN(parsed) ? 1 : parsed;
}

function looksLikeHeaderlessDiff(lines: ReadonlyArray<string>): boolean {
  let hasChangeLine = false;
  for (const line of lines) {
    if (line.length === 0) continue;
    const ch = line.charAt(0);
    if (ch === "+" || ch === "-") {
      hasChangeLine = true;
      continue;
    }
    if (ch === " " || ch === "\\") {
      continue;
    }
    return false;
  }
  return hasChangeLine;
}

export function parseUnifiedDiff(rawDiff: string, fallbackPath?: string): ParsedDiffSummary {
  if (typeof rawDiff !== "string" || rawDiff.trim().length === 0) {
    return { files: [], totalAdditions: 0, totalDeletions: 0, truncated: false };
  }

  const fallback = typeof fallbackPath === "string" ? fallbackPath.trim() : "";
  const rawLines = rawDiff.split(/\r?\n/);

  // Drop a single trailing empty element produced by a final newline.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  if (rawLines.length === 0) {
    return { files: [], totalAdditions: 0, totalDeletions: 0, truncated: false };
  }

  const files: MutableFile[] = [];
  let currentFile: MutableFile | null = null;
  let currentHunk: DiffHunk | null = null;
  let oldLine = 1;
  let newLine = 1;
  let oldRemaining = 0;
  let newRemaining = 0;
  let unboundedHunk = false;
  let combinedColumns = 0;
  let combinedParentLines: number[] = [];
  let combinedParentRemaining: number[] = [];

  let totalAdditions = 0;
  let totalDeletions = 0;
  let parsedLineCount = 0;
  let truncated = false;

  const hasExplicitHeaders = rawLines.some(
    (line) =>
      line.startsWith("diff --git ") ||
      line.startsWith("diff --cc ") ||
      line.startsWith("diff --combined ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("@@") ||
      line.startsWith("Binary files "),
  );

  if (!hasExplicitHeaders) {
    if (!looksLikeHeaderlessDiff(rawLines)) {
      return { files: [], totalAdditions: 0, totalDeletions: 0, truncated: false };
    }

    const file = createMutableFile(fallback, fallback, "modified", false);
    const hunk: DiffHunk = { header: "", oldStart: 1, newStart: 1, lines: [] };
    for (const line of rawLines) {
      if (line.length === 0) continue;
      if (parsedLineCount >= MAX_PARSED_LINES) {
        truncated = true;
        break;
      }
      const ch = line.charAt(0);
      if (ch === "+") {
        hunk.lines.push({ kind: "add", content: line.slice(1), oldLine: null, newLine });
        newLine += 1;
        file.additions += 1;
        totalAdditions += 1;
        parsedLineCount += 1;
      } else if (ch === "-") {
        hunk.lines.push({ kind: "del", content: line.slice(1), oldLine, newLine: null });
        oldLine += 1;
        file.deletions += 1;
        totalDeletions += 1;
        parsedLineCount += 1;
      } else if (ch === " ") {
        hunk.lines.push({ kind: "context", content: line.slice(1), oldLine, newLine });
        oldLine += 1;
        newLine += 1;
        parsedLineCount += 1;
      } else if (ch === "\\") {
        hunk.lines.push({ kind: "meta", content: line, oldLine: null, newLine: null });
        parsedLineCount += 1;
      }
    }

    if (hunk.lines.length > 0) {
      file.hunks.push(hunk);
      files.push(file);
    }

    return {
      files: files.map((entry, idx) => finalizeFile(entry, idx, fallback)),
      totalAdditions,
      totalDeletions,
      truncated,
    };
  }

  const ensureFile = (): MutableFile => {
    if (!currentFile) {
      currentFile = createMutableFile(fallback, fallback, "modified", false);
      files.push(currentFile);
    }
    return currentFile;
  };

  const resetHunk = () => {
    currentHunk = null;
    oldRemaining = 0;
    newRemaining = 0;
    unboundedHunk = false;
    combinedColumns = 0;
    combinedParentLines = [];
    combinedParentRemaining = [];
  };

  const isDiffBoundaryLine = (candidate: string): boolean =>
    candidate.startsWith("diff --git ") ||
    candidate.startsWith("diff --cc ") ||
    candidate.startsWith("diff --combined ") ||
    candidate.startsWith("@@");

  const pushDiffLine = (diffLine: DiffLine): boolean => {
    if (!currentHunk) return true;
    if (parsedLineCount >= MAX_PARSED_LINES) {
      truncated = true;
      return false;
    }
    currentHunk.lines.push(diffLine);
    parsedLineCount += 1;
    return true;
  };

  const consumeCombinedLine = (line: string): "consumed" | "break" | "exit" => {
    if (line.startsWith("\\")) {
      if (!pushDiffLine({ kind: "meta", content: line, oldLine: null, newLine: null })) {
        return "break";
      }
      return "consumed";
    }
    if (line === "*** End of File") {
      if (!pushDiffLine({ kind: "meta", content: line, oldLine: null, newLine: null })) {
        return "break";
      }
      resetHunk();
      return "consumed";
    }
    if (line.length >= combinedColumns) {
      const prefix = line.slice(0, combinedColumns);
      let validPrefix = true;
      let hasPlus = false;
      let hasMinus = false;
      for (let p = 0; p < combinedColumns; p += 1) {
        const ch = prefix.charAt(p);
        if (ch === "+") {
          hasPlus = true;
        } else if (ch === "-") {
          hasMinus = true;
        } else if (ch !== " ") {
          validPrefix = false;
          break;
        }
      }
      if (hasPlus && hasMinus) {
        validPrefix = false;
      }

      if (validPrefix) {
        // Inside a bounded combined hunk, make sure remaining line counts match this prefix.
        let countsAllow = true;
        if (!unboundedHunk) {
          for (let p = 0; p < combinedColumns; p += 1) {
            const ch = prefix.charAt(p);
            const consumesParent = hasMinus ? ch === "-" : ch === " ";
            if (consumesParent && combinedParentRemaining[p] <= 0) {
              countsAllow = false;
              break;
            }
          }
          if (!hasMinus && newRemaining <= 0) {
            countsAllow = false;
          }
        }

        if (countsAllow) {
          const content = line.slice(combinedColumns);
          let kind: DiffLineKind = "context";
          let lineOld: number | null = combinedParentLines[0] ?? oldLine;
          let lineNew: number | null = newLine;

          if (hasMinus) {
            kind = "del";
            lineOld = prefix.charAt(0) === "-" ? (combinedParentLines[0] ?? oldLine) : null;
            lineNew = null;
          } else if (hasPlus) {
            kind = "add";
            lineOld = null;
            lineNew = newLine;
          }

          if (!pushDiffLine({ kind, content, oldLine: lineOld, newLine: lineNew })) {
            return "break";
          }

          if (kind === "add") {
            currentFile!.additions += 1;
            totalAdditions += 1;
          } else if (kind === "del") {
            currentFile!.deletions += 1;
            totalDeletions += 1;
          }

          for (let p = 0; p < combinedColumns; p += 1) {
            const ch = prefix.charAt(p);
            const consumesParent = hasMinus ? ch === "-" : ch === " ";
            if (consumesParent) {
              combinedParentLines[p] = (combinedParentLines[p] ?? 1) + 1;
              if (!unboundedHunk && combinedParentRemaining[p] > 0) {
                combinedParentRemaining[p] -= 1;
              }
            }
          }
          if (!hasMinus) {
            newLine += 1;
            if (!unboundedHunk && newRemaining > 0) {
              newRemaining -= 1;
            }
          }
          oldLine = combinedParentLines[0] ?? oldLine;
          oldRemaining = combinedParentRemaining[0] ?? 0;
          return "consumed";
        }
      }
    }
    return "exit";
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    if (i >= MAX_SCANNED_LINES) {
      truncated = true;
      break;
    }

    const line = rawLines[i];

    // If inside a bounded combined conflict hunk with remaining lines, parse N-column prefixes
    // before checking header markers so lines like `++---` or `-- ` are preserved as hunk lines.
    if (
      currentHunk &&
      combinedColumns >= 2 &&
      !unboundedHunk &&
      (combinedParentRemaining.some((rem) => rem > 0) || newRemaining > 0)
    ) {
      const outcome = consumeCombinedLine(line);
      if (outcome === "consumed") continue;
      if (outcome === "break") break;

      if (
        line === "" &&
        combinedParentRemaining.every((rem) => rem > 0) &&
        newRemaining > 0
      ) {
        const nextLine = rawLines[i + 1];
        if (nextLine !== undefined && !isDiffBoundaryLine(nextLine)) {
          if (
            !pushDiffLine({
              kind: "context",
              content: "",
              oldLine: combinedParentLines[0] ?? oldLine,
              newLine,
            })
          ) {
            break;
          }
          for (let p = 0; p < combinedColumns; p += 1) {
            combinedParentLines[p] = (combinedParentLines[p] ?? 1) + 1;
            combinedParentRemaining[p] -= 1;
          }
          oldLine = combinedParentLines[0] ?? oldLine;
          oldRemaining = combinedParentRemaining[0] ?? 0;
          newLine += 1;
          newRemaining -= 1;
          continue;
        }
      }
      resetHunk();
    }

    // If inside a bounded hunk and expected line counts remain, treat +, -, space, and \ as hunk lines
    // so lines like `---` or `+++` inside file contents aren't mistaken for file headers.
    if (
      currentHunk &&
      combinedColumns === 0 &&
      !unboundedHunk &&
      (oldRemaining > 0 || newRemaining > 0)
    ) {
      const marker = line.charAt(0);
      if (marker === "+" && newRemaining > 0) {
        if (!pushDiffLine({ kind: "add", content: line.slice(1), oldLine: null, newLine })) {
          break;
        }
        newLine += 1;
        newRemaining -= 1;
        currentFile!.additions += 1;
        totalAdditions += 1;
        continue;
      }
      if (marker === "-" && oldRemaining > 0) {
        if (!pushDiffLine({ kind: "del", content: line.slice(1), oldLine, newLine: null })) {
          break;
        }
        oldLine += 1;
        oldRemaining -= 1;
        currentFile!.deletions += 1;
        totalDeletions += 1;
        continue;
      }
      if (marker === " " && oldRemaining > 0 && newRemaining > 0) {
        if (!pushDiffLine({ kind: "context", content: line.slice(1), oldLine, newLine })) {
          break;
        }
        oldLine += 1;
        newLine += 1;
        oldRemaining -= 1;
        newRemaining -= 1;
        continue;
      }
      if (marker === "\\") {
        if (!pushDiffLine({ kind: "meta", content: line, oldLine: null, newLine: null })) {
          break;
        }
        continue;
      }
      if (line === "" && oldRemaining > 0 && newRemaining > 0) {
        // Some tools strip trailing space on blank context lines inside a hunk.
        const nextLine = rawLines[i + 1];
        if (nextLine !== undefined && !isDiffBoundaryLine(nextLine)) {
          if (!pushDiffLine({ kind: "context", content: "", oldLine, newLine })) {
            break;
          }
          oldLine += 1;
          newLine += 1;
          oldRemaining -= 1;
          newRemaining -= 1;
          continue;
        }
      }
      // Malformed/short hunk: exit hunk mode and fall through to header parsing.
      resetHunk();
    }

    if (line.startsWith("diff --git ")) {
      if (parsedLineCount >= MAX_PARSED_LINES) {
        truncated = true;
        break;
      }
      resetHunk();
      const header = parseDiffGitLine(line);
      currentFile = createMutableFile(
        header?.oldPath ?? fallback,
        header?.newPath ?? fallback,
        "modified",
        false,
      );
      files.push(currentFile);
      continue;
    }

    if (line.startsWith("diff --cc ") || line.startsWith("diff --combined ")) {
      if (parsedLineCount >= MAX_PARSED_LINES) {
        truncated = true;
        break;
      }
      resetHunk();
      const header = parseCombinedDiffHeaderLine(line);
      const path = header?.path ?? fallback;
      currentFile = createMutableFile(path, path, "modified", false);
      files.push(currentFile);
      continue;
    }

    if (line.startsWith("Binary files ")) {
      if (parsedLineCount >= MAX_PARSED_LINES) {
        truncated = true;
        break;
      }
      resetHunk();
      const binaryInfo = parseBinaryFilesLine(line);
      const file = ensureFile();
      file.isBinary = true;
      file.status = "binary";
      file.explicitStatus = true;
      if (binaryInfo) {
        if (binaryInfo.oldDevNull) {
          file.oldPath = "";
        } else if (!file.sawRenameFrom && !file.sawNewFileMode) {
          file.oldPath = binaryInfo.oldPath;
        }
        if (binaryInfo.newDevNull) {
          file.newPath = "";
        } else if (!file.sawRenameTo && !file.sawDeletedFileMode) {
          file.newPath = binaryInfo.newPath;
        }
      }
      continue;
    }

    if (line === "GIT binary patch") {
      resetHunk();
      const file = ensureFile();
      file.isBinary = true;
      file.inBinaryPatch = true;
      file.status = "binary";
      file.explicitStatus = true;
      continue;
    }

    if (currentFile?.inBinaryPatch) {
      continue;
    }

    if (currentFile && !currentHunk) {
      if (line.startsWith("new file mode ")) {
        currentFile.status = "added";
        currentFile.explicitStatus = true;
        currentFile.oldPath = "";
        currentFile.sawNewFileMode = true;
        continue;
      }
      if (line.startsWith("deleted file mode ")) {
        currentFile.status = "deleted";
        currentFile.explicitStatus = true;
        currentFile.newPath = "";
        currentFile.sawDeletedFileMode = true;
        continue;
      }
      if (line.startsWith("rename from ")) {
        currentFile.oldPath = unquoteGitPath(line.slice("rename from ".length));
        currentFile.status = "renamed";
        currentFile.explicitStatus = true;
        currentFile.sawRenameFrom = true;
        continue;
      }
      if (line.startsWith("rename to ")) {
        currentFile.newPath = unquoteGitPath(line.slice("rename to ".length));
        currentFile.status = "renamed";
        currentFile.explicitStatus = true;
        currentFile.sawRenameTo = true;
        continue;
      }
      if (
        line.startsWith("old mode ") ||
        line.startsWith("new mode ") ||
        line.startsWith("index ") ||
        line.startsWith("mode ") ||
        line.startsWith("similarity index ") ||
        line.startsWith("dissimilarity index ") ||
        line.startsWith("copy from ") ||
        line.startsWith("copy to ")
      ) {
        continue;
      }
    }

    if (line.startsWith("--- ")) {
      resetHunk();
      if (
        !currentFile ||
        currentFile.sawMinusHeader ||
        currentFile.sawPlusHeader ||
        currentFile.hunks.length > 0 ||
        currentFile.isBinary
      ) {
        if (parsedLineCount >= MAX_PARSED_LINES) {
          truncated = true;
          break;
        }
        currentFile = createMutableFile("", "", "modified", false);
        files.push(currentFile);
      }
      const parsedPath = parseHeaderPath(line.slice(4));
      currentFile.sawMinusHeader = true;
      if (parsedPath.isDevNull) {
        currentFile.oldPath = "";
        if (!currentFile.explicitStatus) {
          currentFile.status = "added";
          currentFile.explicitStatus = true;
        }
      } else {
        currentFile.oldPath = parsedPath.path;
      }
      continue;
    }

    if (line.startsWith("+++ ")) {
      resetHunk();
      const file = ensureFile();
      const parsedPath = parseHeaderPath(line.slice(4));
      file.sawPlusHeader = true;
      if (parsedPath.isDevNull) {
        file.newPath = "";
        if (!file.explicitStatus) {
          file.status = "deleted";
          file.explicitStatus = true;
        }
      } else {
        file.newPath = parsedPath.path;
      }
      continue;
    }

    if (line.startsWith("@@@")) {
      if (parsedLineCount >= MAX_PARSED_LINES) {
        truncated = true;
        break;
      }
      const file = ensureFile();
      const combinedMatch = COMBINED_HUNK_RE.exec(line);
      if (combinedMatch) {
        const parentRanges = combinedMatch[2]
          .trim()
          .split(/\s+/)
          .map((token) => {
            const m = /^-(\d+)(?:,(\d+))?$/.exec(token);
            return {
              line: m ? Number.parseInt(m[1], 10) : 1,
              remaining: parseHunkCount(m?.[2]),
            };
          });
        combinedColumns = parentRanges.length;
        combinedParentLines = parentRanges.map((range) => range.line);
        combinedParentRemaining = parentRanges.map((range) => range.remaining);
        oldLine = combinedParentLines[0] ?? 1;
        oldRemaining = combinedParentRemaining[0] ?? 0;
        newLine = Number.parseInt(combinedMatch[3], 10);
        newRemaining = parseHunkCount(combinedMatch[4]);
        unboundedHunk = false;
      } else {
        const atCount = /^@+/.exec(line)?.[0].length ?? 3;
        combinedColumns = Math.max(2, atCount - 1);
        combinedParentLines = Array.from({ length: combinedColumns }, () => 1);
        combinedParentRemaining = Array.from({ length: combinedColumns }, () => 0);
        oldLine = 1;
        newLine = 1;
        oldRemaining = 0;
        newRemaining = 0;
        unboundedHunk = true;
      }
      currentHunk = {
        header: line,
        oldStart: oldLine,
        newStart: newLine,
        lines: [],
      };
      file.hunks.push(currentHunk);
      continue;
    }

    if (line.startsWith("@@")) {
      if (parsedLineCount >= MAX_PARSED_LINES) {
        truncated = true;
        break;
      }
      const file = ensureFile();
      combinedColumns = 0;
      combinedParentLines = [];
      combinedParentRemaining = [];
      const numericMatch = HUNK_NUMERIC_RE.exec(line);
      if (numericMatch) {
        oldLine = Number.parseInt(numericMatch[1], 10);
        oldRemaining = parseHunkCount(numericMatch[2]);
        newLine = Number.parseInt(numericMatch[3], 10);
        newRemaining = parseHunkCount(numericMatch[4]);
        unboundedHunk = false;
      } else {
        oldLine = 1;
        newLine = 1;
        oldRemaining = 0;
        newRemaining = 0;
        unboundedHunk = true;
      }
      currentHunk = {
        header: line,
        oldStart: oldLine,
        newStart: newLine,
        lines: [],
      };
      file.hunks.push(currentHunk);
      continue;
    }

    if (currentHunk) {
      if (combinedColumns >= 2) {
        const outcome = consumeCombinedLine(line);
        if (outcome === "consumed") continue;
        if (outcome === "break") break;
        continue;
      }
      if (line.startsWith("+")) {
        if (!pushDiffLine({ kind: "add", content: line.slice(1), oldLine: null, newLine })) {
          break;
        }
        newLine += 1;
        currentFile!.additions += 1;
        totalAdditions += 1;
        continue;
      }
      if (line.startsWith("-")) {
        if (!pushDiffLine({ kind: "del", content: line.slice(1), oldLine, newLine: null })) {
          break;
        }
        oldLine += 1;
        currentFile!.deletions += 1;
        totalDeletions += 1;
        continue;
      }
      if (line.startsWith(" ")) {
        if (!pushDiffLine({ kind: "context", content: line.slice(1), oldLine, newLine })) {
          break;
        }
        oldLine += 1;
        newLine += 1;
        continue;
      }
      if (line.startsWith("\\")) {
        if (!pushDiffLine({ kind: "meta", content: line, oldLine: null, newLine: null })) {
          break;
        }
        continue;
      }
      if (line === "*** End of File") {
        if (!pushDiffLine({ kind: "meta", content: line, oldLine: null, newLine: null })) {
          break;
        }
        resetHunk();
        continue;
      }
    }
  }

  return {
    files: files.map((file, index) => finalizeFile(file, index, fallback)),
    totalAdditions,
    totalDeletions,
    truncated,
  };
}

export function buildSplitRows(hunk: DiffHunk): DiffSplitRow[] {
  const rows: DiffSplitRow[] = [];
  const lines = hunk.lines;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.kind === "context") {
      rows.push({ left: line, right: line });
      i += 1;
      continue;
    }
    if (line.kind === "meta") {
      rows.push({ left: line, right: null });
      i += 1;
      continue;
    }

    const dels: DiffLine[] = [];
    while (i < lines.length && lines[i].kind === "del") {
      dels.push(lines[i]);
      i += 1;
    }
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i].kind === "add") {
      adds.push(lines[i]);
      i += 1;
    }

    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k += 1) {
      rows.push({
        left: dels[k] ?? null,
        right: adds[k] ?? null,
      });
    }
  }

  return rows;
}
