const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const MONTH_MS = 30 * DAY_MS;
const YEAR_MS = 365 * DAY_MS;

/**
 * Formats a Unix-millisecond timestamp as a short, human-readable age,
 * e.g. "just now", "5m ago", "3h ago", "2d ago", "3w ago", "4mo ago", "2y ago".
 *
 * Future timestamps are treated as "just now". Invalid input yields "".
 */
export function relativeTime(
  timestampMs: number | null | undefined,
  nowMs?: number,
): string {
  if (timestampMs === null || timestampMs === undefined) return "";
  if (!Number.isFinite(timestampMs)) return "";

  const reference =
    nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : Date.now();
  const diffMs = reference - timestampMs;

  if (diffMs < MINUTE_MS) return "just now";
  if (diffMs < HOUR_MS) return `${Math.floor(diffMs / MINUTE_MS)}m ago`;
  if (diffMs < DAY_MS) return `${Math.floor(diffMs / HOUR_MS)}h ago`;
  if (diffMs < WEEK_MS) return `${Math.floor(diffMs / DAY_MS)}d ago`;
  if (diffMs < MONTH_MS) {
    return `${Math.max(1, Math.floor(diffMs / WEEK_MS))}w ago`;
  }
  if (diffMs < YEAR_MS) {
    return `${Math.max(1, Math.floor(diffMs / MONTH_MS))}mo ago`;
  }
  return `${Math.max(1, Math.floor(diffMs / YEAR_MS))}y ago`;
}

/**
 * Formats a Unix-millisecond timestamp using the runtime locale settings.
 * Returns "" if the timestamp cannot be formatted.
 */
export function absoluteTime(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) return "";
  try {
    return new Date(timestampMs).toLocaleString();
  } catch {
    return "";
  }
}
