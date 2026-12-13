import type { ThreadTokenUsage } from "../protocol/v2/ThreadTokenUsage";

type TokenUnit = { scale: number; suffix: string };

// Ascending so the first unit that does not overflow rounds nicely
// (e.g. 999_999 -> "1M" rather than "1000k").
const TOKEN_UNITS: ReadonlyArray<TokenUnit> = [
  { scale: 1e3, suffix: "k" },
  { scale: 1e6, suffix: "M" },
  { scale: 1e9, suffix: "B" },
];

function roundToTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function formatScaled(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/**
 * Compact token count: 950, 1.2k, 3.4M, 1.1B.
 * Non-finite and negative input collapses to "0".
 */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const value = Math.max(0, Math.round(n));
  if (value < 1000) return String(value);

  const lastIndex = TOKEN_UNITS.length - 1;
  for (let i = 0; i < TOKEN_UNITS.length; i += 1) {
    const unit = TOKEN_UNITS[i];
    const scaled = roundToTenth(value / unit.scale);
    // Too large for this unit, but rounding would spill over into the next
    // one, so let the larger unit render it instead.
    if (i < lastIndex && scaled >= 1000) continue;
    return `${formatScaled(scaled)}${unit.suffix}`;
  }

  return String(value);
}

/**
 * Short usage status, e.g. "12.3k / 128k (10%)".
 *
 * The percentage is derived from `last.totalTokens` — the engine's "latest
 * active context size" — because `total` accumulates across the whole thread
 * and would eventually exceed any context window. Falls back to the bare total
 * when no context window is reported, and returns "" when there is no usage.
 */
export function formatUsage(usage: ThreadTokenUsage | null | undefined): string {
  if (!usage) return "";

  const totalTokens = tokenCount(usage.total?.totalTokens);
  const contextTokens = tokenCount(usage.last?.totalTokens) || totalTokens;

  const window = usage.modelContextWindow;
  if (typeof window === "number" && Number.isFinite(window) && window > 0) {
    const ratio = contextTokens / window;
    const percent =
      ratio > 0 && ratio < 0.005 ? "<1%" : `${Math.min(100, Math.round(ratio * 100))}%`;
    return `${formatTokens(contextTokens)} / ${formatTokens(window)} (${percent})`;
  }

  return formatTokens(totalTokens);
}

function tokenCount(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

/**
 * Whole-number percentage of the context window still free, from
 * `last.totalTokens` (the latest active context size). Returns null unless the
 * engine reported a positive `modelContextWindow`.
 */
export function contextLeftPercent(usage: ThreadTokenUsage | null | undefined): number | null {
  if (!usage) return null;
  const window = usage.modelContextWindow;
  if (typeof window !== "number" || !Number.isFinite(window) || window <= 0) return null;
  const used = tokenCount(usage.last?.totalTokens) || tokenCount(usage.total?.totalTokens);
  return Math.max(0, Math.min(100, Math.round((1 - used / window) * 100)));
}
