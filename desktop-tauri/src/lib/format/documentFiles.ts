import { stripControlChars } from "./safeText";

export type DocumentKind = "pdf" | "excel" | "word" | "ppt";

export type DocumentKindInfo = {
  kind: DocumentKind;
  ext: string;
  label: string;
};

export type DocumentCardEntry = {
  path: string;
  fileName: string;
  directory: string;
  ext: string;
  kind: DocumentKind;
  label: string;
};

const MAX_DOCUMENT_CARDS = 12;
const MAX_DIRECTORY_DISPLAY_LEN = 48;

const SUPPORTED_EXT_PATTERN =
  "pdf|xlsx|xls|xlsm|xlsb|csv|tsv|docx|doc|odt|rtf|pptx|ppt|odp|key";

const CONTROL_CHAR_ANY_RE = /[\u0000-\u001f\u007f-\u009f]/;

const UNSAFE_SCHEME_RE = /^(?:https?|mailto|data|javascript|ftp):/i;
const GENERIC_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]+:/;
const FILE_SCHEME_RE = /^file:\/\//i;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

const NON_FILE_URL_RE =
  /\b(?:(?:https?|ftp):\/\/(?:[^\s<>()]|\((?:[^\s<>()]|\([^\s<>()]*\))*\))+|(?:mailto|data|javascript):(?:[^\s<>()]|\((?:[^\s<>()]|\([^\s<>()]*\))*\))+)/gi;
const BARE_DOC_TOKEN_RE = new RegExp(
  `(?:^|[\\s([{"'<])((?:file:\\/\\/[^\\s<>()"'[{]*?|[^\\s<>()"'[{]*?)\\.(?:${SUPPORTED_EXT_PATTERN}))(?=$|[\\s.,;:)\\]}>'"!?])`,
  "gi",
);

/**
 * Classifies a file path or filename into a supported rich document category.
 * Returns `null` for unsupported extensions or paths without a valid filename.
 */
export function classifyDocumentKind(
  filePathOrName: string | null | undefined,
): DocumentKindInfo | null {
  if (!filePathOrName) {
    return null;
  }

  const cleaned = stripControlChars(filePathOrName).trim();
  if (!cleaned) {
    return null;
  }

  const segments = cleaned.split(/[\\/]/);
  const baseName = segments[segments.length - 1] ?? "";
  const dotIndex = baseName.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === baseName.length - 1) {
    return null;
  }

  const ext = baseName.slice(dotIndex + 1).toLowerCase();
  switch (ext) {
    case "pdf":
      return { kind: "pdf", ext: "PDF", label: "PDF Document" };
    case "xlsx":
    case "xls":
    case "xlsm":
    case "xlsb":
      return {
        kind: "excel",
        ext: ext.toUpperCase(),
        label: "Excel Spreadsheet",
      };
    case "csv":
      return { kind: "excel", ext: "CSV", label: "CSV Spreadsheet" };
    case "tsv":
      return { kind: "excel", ext: "TSV", label: "TSV Spreadsheet" };
    case "docx":
    case "doc":
    case "odt":
    case "rtf":
      return {
        kind: "word",
        ext: ext.toUpperCase(),
        label: "Word Document",
      };
    case "pptx":
    case "ppt":
    case "odp":
    case "key":
      return {
        kind: "ppt",
        ext: ext.toUpperCase(),
        label: "PowerPoint Deck",
      };
    default:
      return null;
  }
}

/**
 * Removes fenced code blocks (backtick or tilde fences, including unclosed
 * streaming fences) so code snippets do not generate false document cards.
 */
function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const kept: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (fenceChar === null) {
      const backtickOpen = line.match(/^\s*(`{3,})[^`\n]*$/);
      const tildeOpen = backtickOpen ? null : line.match(/^\s*(~{3,})/);
      const openMatch = backtickOpen ?? tildeOpen;
      if (openMatch) {
        const marker = openMatch[1];
        fenceChar = marker[0] as "`" | "~";
        fenceLen = marker.length;
        continue;
      }
      kept.push(line);
    } else {
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }

  return kept.join("\n");
}

export function decodeFileUrl(rawUrl: string): string | null {
  if (!FILE_SCHEME_RE.test(rawUrl)) {
    return null;
  }

  // Strip query/fragment if present on a file:// URI.
  let withoutScheme = rawUrl.replace(FILE_SCHEME_RE, "");
  const cutIndex = withoutScheme.search(/[?#]/);
  if (cutIndex !== -1) {
    withoutScheme = withoutScheme.slice(0, cutIndex);
  }

  // Only allow empty authority (file:///...) or localhost (file://localhost/...).
  if (withoutScheme.toLowerCase().startsWith("localhost/")) {
    withoutScheme = withoutScheme.slice("localhost".length);
  } else if (!withoutScheme.startsWith("/")) {
    return null;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(withoutScheme);
  } catch {
    return null;
  }

  if (CONTROL_CHAR_ANY_RE.test(decoded)) {
    return null;
  }

  // Convert Windows file:///C:/... -> C:/...
  if (/^\/[A-Za-z]:[\\/]/.test(decoded)) {
    decoded = decoded.slice(1);
  }

  // Reject UNC / network-share-like paths such as file:////attacker.com/share/secret.pdf
  if (/^(?:\/\/|\\\\|\/\\)/.test(decoded)) {
    return null;
  }

  return decoded;
}

function trimCandidateDelimiters(raw: string): string {
  let value = raw.trim();
  while (value.length > 0 && /^[\s([{'\"<]/.test(value)) {
    value = value.slice(1);
  }
  while (value.length > 0 && /[\s.,;:)\]}>'\"]$/.test(value)) {
    value = value.slice(0, -1);
  }
  return value.trim();
}

function formatDirectory(filePath: string): string {
  const lastSlash = Math.max(
    filePath.lastIndexOf("/"),
    filePath.lastIndexOf("\\"),
  );
  if (lastSlash === -1) {
    return "";
  }

  const rawDir = lastSlash === 0 ? "/" : filePath.slice(0, lastSlash);
  if (!rawDir || rawDir === ".") {
    return "";
  }

  if (rawDir.length <= MAX_DIRECTORY_DISPLAY_LEN) {
    return rawDir;
  }

  const sep = filePath.includes("\\") && !filePath.includes("/") ? "\\" : "/";
  const parts = rawDir.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) {
    return rawDir;
  }

  const prefix = rawDir.startsWith("/") ? "/" : "";
  const tail = parts.slice(-2).join(sep);
  return `${prefix}…${sep}${tail}`;
}

const SHELL_DISALLOWED_CHARS_RE = /[\t<>"|?*;=&$`]/;
const CLI_FLAG_RE = /(?:^|\s)--?[A-Za-z0-9]/;
const CLI_COMMAND_RE =
  /\b(?:python3?|node|sh|bash|zsh|rm|cp|mv|cat|curl|wget|libreoffice|soffice|pandoc|git|ls|open|xdg-open|start|vim|nano|code|less|head|tail)\s+/i;

function hasInvalidColon(value: string): boolean {
  const firstColon = value.indexOf(":");
  if (firstColon === -1) {
    return false;
  }
  if (!WINDOWS_DRIVE_RE.test(value)) {
    return true;
  }
  return value.indexOf(":", 2) !== -1;
}

function toDocumentCardEntry(rawCandidate: string): DocumentCardEntry | null {
  if (!rawCandidate || CONTROL_CHAR_ANY_RE.test(rawCandidate)) {
    return null;
  }

  if (/\[[^\]\n]*\]\([^)\n]*\)/.test(rawCandidate)) {
    return null;
  }

  let candidate = trimCandidateDelimiters(rawCandidate);
  if (!candidate || candidate.includes("](")) {
    return null;
  }

  if (UNSAFE_SCHEME_RE.test(candidate)) {
    return null;
  }

  if (FILE_SCHEME_RE.test(candidate)) {
    const decoded = decodeFileUrl(candidate);
    if (!decoded) {
      return null;
    }
    candidate = decoded.trim();
    if (!candidate || CONTROL_CHAR_ANY_RE.test(candidate)) {
      return null;
    }
  } else if (
    GENERIC_SCHEME_RE.test(candidate) &&
    !WINDOWS_DRIVE_RE.test(candidate)
  ) {
    return null;
  }

  if (
    hasInvalidColon(candidate) ||
    SHELL_DISALLOWED_CHARS_RE.test(candidate) ||
    candidate.includes(" --") ||
    CLI_FLAG_RE.test(candidate) ||
    CLI_COMMAND_RE.test(candidate)
  ) {
    return null;
  }

  const segments = candidate.split(/[\\/]/);
  if (segments.includes("..")) {
    return null;
  }

  const info = classifyDocumentKind(candidate);
  if (!info) {
    return null;
  }

  const fileName = segments[segments.length - 1] ?? "";
  if (!fileName) {
    return null;
  }

  return {
    path: candidate,
    fileName,
    directory: formatDirectory(candidate),
    ext: info.ext,
    kind: info.kind,
    label: info.label,
  };
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function countBackticks(text: string, start: number): number {
  let count = 0;
  while (start + count < text.length && text[start + count] === "`") {
    count += 1;
  }
  return count;
}

function extractLinkTarget(rawInside: string): string {
  let target = rawInside.trim();
  if (!target) {
    return "";
  }
  target = target
    .replace(/\s+(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')$/, "")
    .trim();
  if (target.startsWith("<") && target.endsWith(">")) {
    target = target.slice(1, -1).trim();
  }
  return target.replace(/(?<!\\)\\([()])/g, "$1");
}

/**
 * Extracts local document file references (PDF, Excel/CSV, Word, PowerPoint)
 * from assistant Markdown while ignoring fenced code blocks, web URLs, and
 * path traversal sequences.
 */
export function extractDocumentPathsFromMarkdown(
  markdown: string,
): DocumentCardEntry[] {
  if (!markdown) {
    return [];
  }

  const results: DocumentCardEntry[] = [];
  const seen = new Set<string>();

  const addCandidate = (raw: string) => {
    if (results.length >= MAX_DOCUMENT_CARDS) {
      return;
    }
    const entry = toDocumentCardEntry(raw);
    if (!entry) {
      return;
    }
    const normalizedKey = entry.path
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .toLowerCase();
    if (seen.has(normalizedKey)) {
      return;
    }
    seen.add(normalizedKey);
    results.push(entry);
  };

  const remaining = stripFencedCodeBlocks(markdown);
  const closingBracketCache = new Map<number, number>();
  const unclosedBrackets = new Set<number>();
  const closingParenCache = new Map<number, number>();
  const unclosedParens = new Set<number>();
  const unclosedTickFrom = new Map<number, number>();

  const findClosingBacktickRun = (openIndex: number): number => {
    const openLen = countBackticks(remaining, openIndex);
    const failedFrom = unclosedTickFrom.get(openLen);
    if (failedFrom !== undefined && openIndex >= failedFrom) {
      return -1;
    }
    let j = openIndex + openLen;
    while (j < remaining.length) {
      const ch = remaining[j];
      if (ch === "\n" || ch === "\r") {
        break;
      }
      if (ch === "`") {
        const runLen = countBackticks(remaining, j);
        if (runLen === openLen) {
          return j + runLen;
        }
        j += runLen;
        continue;
      }
      j += 1;
    }
    if (failedFrom === undefined || openIndex < failedFrom) {
      unclosedTickFrom.set(openLen, openIndex);
    }
    return -1;
  };

  const matchClosingBracket = (openIndex: number): number => {
    const cached = closingBracketCache.get(openIndex);
    if (cached !== undefined) {
      return cached;
    }
    if (unclosedBrackets.has(openIndex)) {
      return -1;
    }

    const stack: number[] = [];
    let j = openIndex;
    while (j < remaining.length) {
      const ch = remaining[j];
      if (ch === "\n" || ch === "\r") {
        break;
      }
      if (ch === "\\") {
        if (
          j + 1 < remaining.length &&
          remaining[j + 1] !== "\n" &&
          remaining[j + 1] !== "\r"
        ) {
          j += 2;
          continue;
        }
        break;
      }
      if (ch === "`") {
        const closeEnd = findClosingBacktickRun(j);
        if (closeEnd !== -1) {
          j = closeEnd;
          continue;
        }
        j += countBackticks(remaining, j);
        continue;
      }
      if (ch === "[") {
        stack.push(j);
      } else if (ch === "]") {
        const matchedOpen = stack.pop();
        if (matchedOpen !== undefined) {
          closingBracketCache.set(matchedOpen, j);
          if (stack.length === 0) {
            return j;
          }
        }
      }
      j += 1;
    }

    for (const unclosed of stack) {
      unclosedBrackets.add(unclosed);
    }
    return -1;
  };

  const matchClosingParen = (openIndex: number): number => {
    const cached = closingParenCache.get(openIndex);
    if (cached !== undefined) {
      return cached;
    }
    if (unclosedParens.has(openIndex)) {
      return -1;
    }

    const stack: number[] = [];
    let j = openIndex;
    while (j < remaining.length) {
      const ch = remaining[j];
      if (ch === "\n" || ch === "\r") {
        break;
      }
      if (ch === "\\") {
        if (
          j + 1 < remaining.length &&
          remaining[j + 1] !== "\n" &&
          remaining[j + 1] !== "\r"
        ) {
          j += 2;
          continue;
        }
        break;
      }
      if (ch === "(") {
        stack.push(j);
      } else if (ch === ")") {
        const matchedOpen = stack.pop();
        if (matchedOpen !== undefined) {
          closingParenCache.set(matchedOpen, j);
          if (stack.length === 0) {
            return j;
          }
        }
      }
      j += 1;
    }

    for (const unclosed of stack) {
      unclosedParens.add(unclosed);
    }
    return -1;
  };

  // Single-pass left-to-right scanner for inline code spans and Markdown links
  // so nested brackets, balanced URL parentheses, and inline code inside link
  // labels are handled cleanly without leaking tokens to bare-prose matching.
  const proseParts: string[] = [];
  let i = 0;
  while (i < remaining.length) {
    const ch = remaining[i];
    if (ch === "\n" || ch === "\r") {
      unclosedTickFrom.clear();
      proseParts.push(ch);
      i += 1;
      continue;
    }

    if (ch === "`" && !isEscaped(remaining, i)) {
      const openLen = countBackticks(remaining, i);
      const closeEnd = findClosingBacktickRun(i);
      if (closeEnd !== -1) {
        addCandidate(remaining.slice(i + openLen, closeEnd - openLen));
        proseParts.push(" ");
        i = closeEnd;
        continue;
      }
      proseParts.push(remaining.slice(i, i + openLen));
      i += openLen;
      continue;
    }

    if (ch === "[" && !isEscaped(remaining, i)) {
      const closeBracket = matchClosingBracket(i);
      if (
        closeBracket !== -1 &&
        closeBracket + 1 < remaining.length &&
        remaining[closeBracket + 1] === "("
      ) {
        const closeParen = matchClosingParen(closeBracket + 1);
        if (closeParen !== -1) {
          const rawInside = remaining.slice(closeBracket + 2, closeParen);
          addCandidate(extractLinkTarget(rawInside));
          proseParts.push(" ");
          i = closeParen + 1;
          continue;
        }
      }
    }

    proseParts.push(ch);
    i += 1;
  }

  // Bare path/filename tokens in remaining prose (excluding web/unsafe URLs)
  const proseWithoutUrls = proseParts.join("").replace(NON_FILE_URL_RE, " ");
  BARE_DOC_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BARE_DOC_TOKEN_RE.exec(proseWithoutUrls)) !== null) {
    if (match[1]) {
      addCandidate(match[1]);
    }
    if (results.length >= MAX_DOCUMENT_CARDS) {
      break;
    }
  }

  return results;
}
