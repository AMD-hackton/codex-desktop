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

export const MAX_SAFE_I64_TOKENS = Number.MAX_SAFE_INTEGER;

export function validContextWindow(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const clamped = Math.min(MAX_SAFE_I64_TOKENS, Math.round(value));
  return clamped > 0 ? clamped : null;
}

export function inferContextWindowFromModelId(modelId: string | null | undefined): number | null {
  if (typeof modelId !== "string") return null;
  const trimmed = modelId.trim();
  if (!trimmed.endsWith("]")) return null;
  const openIdx = trimmed.lastIndexOf("[");
  if (openIdx <= 0 || !trimmed.slice(0, openIdx).trim()) return null;
  const inner = trimmed.slice(openIdx + 1, -1).trim();
  if (inner.length < 2) return null;
  const unit = inner.slice(-1).toLowerCase();
  const scale = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 0;
  if (scale === 0) return null;
  const numStr = inner.slice(0, -1).trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(numStr)) return null;
  const dot = numStr.indexOf(".");
  let tokens: number;
  if (dot >= 0) {
    const whole = Number(numStr.slice(0, dot));
    const fracStr = numStr.slice(dot + 1);
    const frac = Number(fracStr);
    const denom = 10 ** fracStr.length;
    tokens = whole * scale + Math.floor((frac * scale) / denom);
  } else {
    tokens = Number(numStr) * scale;
  }
  return validContextWindow(tokens);
}

export function resolveRouterModelContextWindow(
  modelId: string | null | undefined,
  reported: number | null | undefined,
): number | null {
  const rep = validContextWindow(reported);
  const inf = inferContextWindowFromModelId(modelId);
  if (rep !== null && inf !== null && inf >= 1_000_000 && rep <= 400_000) {
    return inf;
  }
  return rep ?? inf;
}

export type AutoCompactPercent = 60 | 70 | 75 | 80 | 85 | 90;

export const DEFAULT_AUTO_COMPACT_PERCENT: AutoCompactPercent = 85;

export const AUTO_COMPACT_PERCENT_OPTIONS: ReadonlyArray<AutoCompactPercent> = [
  60,
  70,
  75,
  80,
  85,
  90,
];

export function normalizeAutoCompactPercent(value: unknown): AutoCompactPercent {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 50 || value > 90) {
    return DEFAULT_AUTO_COMPACT_PERCENT;
  }
  let best = DEFAULT_AUTO_COMPACT_PERCENT;
  let bestDist = Infinity;
  for (const option of AUTO_COMPACT_PERCENT_OPTIONS) {
    const dist = Math.abs(option - value);
    if (dist < bestDist) {
      bestDist = dist;
      best = option;
    }
  }
  return best;
}

export function autoCompactTokensForWindow(
  tokens: number,
  percent?: number | null,
): number | null {
  if (!Number.isFinite(tokens) || tokens < 2) return null;
  const pct = normalizeAutoCompactPercent(percent);
  return Math.floor((tokens * pct) / 100);
}

export interface ResolvedContextWindow {
  tokens: number;
  source: "provider" | "engine";
  autoCompactPercent: AutoCompactPercent;
  autoCompactLimit: number | null;
}

export function resolveContextWindow(args: {
  providerWindow?: number | null;
  usage?: ThreadTokenUsage | null;
  autoCompactPercent?: number | null;
}): ResolvedContextWindow | null {
  const autoCompactPercent = normalizeAutoCompactPercent(args.autoCompactPercent);
  const providerTokens = validContextWindow(args.providerWindow);
  if (providerTokens !== null) {
    return {
      tokens: providerTokens,
      source: "provider",
      autoCompactPercent,
      autoCompactLimit: autoCompactTokensForWindow(providerTokens, autoCompactPercent),
    };
  }
  const engineTokens = validContextWindow(args.usage?.modelContextWindow);
  if (engineTokens !== null) {
    return {
      tokens: engineTokens,
      source: "engine",
      autoCompactPercent,
      autoCompactLimit: autoCompactTokensForWindow(engineTokens, autoCompactPercent),
    };
  }
  return null;
}

export function activeContextTokens(usage: ThreadTokenUsage | null | undefined): number {
  if (usage?.last != null) {
    const lastTotal = Number.isFinite(usage.last.totalTokens) ? usage.last.totalTokens : 0;
    if (lastTotal > 0) return lastTotal;
    const lastInput = Number.isFinite(usage.last.inputTokens)
      ? Math.max(0, usage.last.inputTokens)
      : 0;
    const lastOutput = Number.isFinite(usage.last.outputTokens)
      ? Math.max(0, usage.last.outputTokens)
      : 0;
    return lastInput + lastOutput;
  }
  return tokenCount(usage?.total?.totalTokens);
}

/**
 * Short usage status, e.g. "12.3k / 128k (10%)".
 *
 * The percentage is derived from `last.totalTokens` — the engine's "latest
 * active context size" — because `total` accumulates across the whole thread
 * and would eventually exceed any context window. Falls back to the bare total
 * when no context window is reported, and returns "" when there is no usage.
 */
export function formatUsage(
  usage: ThreadTokenUsage | null | undefined,
  contextWindowOverride?: number | null,
): string {
  if (!usage) return "";

  const totalTokens = tokenCount(usage.total?.totalTokens);
  const contextTokens = activeContextTokens(usage);

  const window =
    validContextWindow(contextWindowOverride) ?? validContextWindow(usage.modelContextWindow);
  if (window !== null) {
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
 * `last.totalTokens` (the latest active context size). Returns null unless a
 * positive context window override or `modelContextWindow` is available.
 */
export function contextLeftPercent(
  usage: ThreadTokenUsage | null | undefined,
  contextWindowOverride?: number | null,
): number | null {
  if (!usage) return null;
  const window =
    validContextWindow(contextWindowOverride) ?? validContextWindow(usage.modelContextWindow);
  if (window === null) return null;
  const used = activeContextTokens(usage);
  return Math.max(0, Math.min(100, Math.round((1 - used / window) * 100)));
}

export function isContextOverflowErrorText(raw: string | null | undefined): boolean {
  return (
    typeof raw === "string" &&
    /context[_ -]?length[_ -]?exceeded|context window|maximum context length|prompt is too long|input is too long|too many tokens/i.test(
      raw,
    )
  );
}
