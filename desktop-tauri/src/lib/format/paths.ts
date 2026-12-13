/**
 * Pure path formatting helpers for the desktop UI.
 *
 * These functions never touch the filesystem, never throw, and have no imports,
 * so they are safe to call during render with empty, relative, UNC, or already
 * shortened values. `node:path` is avoided on purpose: this module ships to the
 * browser bundle.
 */

const ELLIPSIS = "...";
const DEFAULT_MAX_LEN = 48;

function isSeparator(char: string | undefined): boolean {
  return char === "/" || char === "\\";
}

function isDriveLetter(char: string | undefined): boolean {
  if (char === undefined || char.length === 0) return false;
  const code = char.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** True for exactly `C:` / `c:` style roots (no separator, no segment). */
function isDriveRoot(value: string): boolean {
  return value.length === 2 && isDriveLetter(value.charAt(0)) && value.charAt(1) === ":";
}

function stripTrailingSeparators(value: string): string {
  let end = value.length;
  while (end > 0 && isSeparator(value.charAt(end - 1))) {
    end -= 1;
  }
  return value.slice(0, end);
}

function normalizeLimit(maxLen: number): number {
  if (!Number.isFinite(maxLen)) return DEFAULT_MAX_LEN;
  return Math.max(1, Math.trunc(maxLen));
}

function nextSeparatorIndex(value: string, from: number): number {
  for (let index = from; index < value.length; index += 1) {
    if (isSeparator(value.charAt(index))) return index;
  }
  return -1;
}

/**
 * Returns the last segment of a path, accepting both `/` and `\` separators.
 *
 * Trailing separators are ignored, UNC prefixes such as `\\server\share` yield
 * `share`, and root-only inputs (`/`, `C:\`, `\\`) yield `""`.
 *
 * @example
 * baseName("C:\\proj\\src\\App.tsx") // "App.tsx"
 * baseName("/home/dev/notes/")       // "notes"
 */
export function baseName(path: string): string {
  const trimmed = stripTrailingSeparators(path);
  if (trimmed.length === 0) return "";
  // `C:\` is a root, not a file called "C:".
  if (isDriveRoot(trimmed) && trimmed.length < path.length) return "";

  const lastSlash = trimmed.lastIndexOf("/");
  const lastBackslash = trimmed.lastIndexOf("\\");
  return trimmed.slice(Math.max(lastSlash, lastBackslash) + 1);
}

/**
 * Reports whether a path is Windows-shaped: drive-letter absolute or
 * drive-relative (`C:`, `C:\x`, `C:/x`), a backslash UNC prefix
 * (`\\server\share`), or a relative path that uses only backslashes.
 *
 * POSIX absolute paths (`/srv/app`) and mixed paths stay non-Windows.
 */
export function isWindowsPath(path: string): boolean {
  if (path.length >= 2 && isDriveLetter(path.charAt(0)) && path.charAt(1) === ":") {
    return true;
  }
  if (path.startsWith("\\\\")) return true;
  return path.includes("\\") && !path.includes("/");
}

/**
 * Shortens a long path with a middle ellipsis, keeping the root prefix and the
 * filename-bearing tail. Short paths (any `path.length <= maxLen`) are returned
 * untouched, and invalid limits fall back to the default of 48 characters.
 *
 * The result is never longer than the effective limit (which is `maxLen`, or 1
 * when a non-positive limit is supplied). If `maxLen` leaves no room for both a
 * head and a tail, it degrades to a plain truncation instead of throwing.
 *
 * @example
 * shortenPath("C:\\Users\\dev\\projects\\app\\src\\App.tsx", 28)
 * // "C:\\Users\\...\\app\\src\\App.tsx"
 */
export function shortenPath(path: string, maxLen: number = DEFAULT_MAX_LEN): string {
  const limit = normalizeLimit(maxLen);
  if (path.length <= limit) return path;

  const budget = limit - ELLIPSIS.length;
  if (budget < 2) return path.slice(0, limit);

  // Give the tail (the filename) a bit more room than the prefix.
  const tailLen = Math.min(budget - 1, Math.max(1, Math.ceil(budget * 0.6)));
  const headLen = budget - tailLen;
  const start = path.length - tailLen;

  // Cut the prefix back to a separator so it does not end mid-segment.
  let head = path.slice(0, headLen);
  if (!isSeparator(head.charAt(head.length - 1)) && !isSeparator(path.charAt(headLen))) {
    const cut = Math.max(head.lastIndexOf("/"), head.lastIndexOf("\\"));
    if (cut >= 1) head = head.slice(0, cut + 1);
  }

  // Likewise, start the tail on a segment boundary instead of mid-segment.
  let tail = path.slice(start);
  if (!isSeparator(path.charAt(start)) && !isSeparator(path.charAt(start - 1))) {
    const next = nextSeparatorIndex(path, start);
    if (next !== -1) tail = path.slice(next);
  }

  // Keep the separator in front of the tail when it still fits the budget.
  if (isSeparator(path.charAt(start - 1)) && !isSeparator(tail.charAt(0))) {
    if (head.length + ELLIPSIS.length + tail.length + 1 <= limit) {
      tail = `${path.charAt(start - 1)}${tail}`;
    }
  }

  return `${head}${ELLIPSIS}${tail}`;
}
