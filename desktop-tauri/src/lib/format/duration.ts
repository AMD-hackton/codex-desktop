/**
 * Formatting helpers for item/event timings.
 *
 * Timings arrive as Unix milliseconds or as durations. These helpers turn an
 * elapsed duration into a short human string such as "1.2s", "1m 05s" or
 * "1h 02m". They never interpret a timestamp, so callers stay responsible for
 * converting a point in time into an elapsed duration first.
 */

const SECOND_MS = 1_000;

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function formatElapsed(ms: number): string {
  const safe = ms < 0 ? 0 : ms;

  if (safe < SECOND_MS) {
    return "";
  }

  // Work in tenths of a second so rounding never produces "60.0s".
  const tenths = Math.round(safe / 100);
  if (tenths < 600) {
    return `${(tenths / 10).toFixed(1)}s`;
  }

  const totalSeconds = Math.round(safe / SECOND_MS);
  if (totalSeconds < 3_600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m ${pad2(seconds)}s`;
  }

  const totalMinutes = Math.floor(totalSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${pad2(minutes)}m`;
}

/**
 * Short duration for display next to content. Returns "" for missing,
 * non-finite or sub-second values so callers can omit the label entirely.
 */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    return "";
  }
  return formatElapsed(ms);
}

/**
 * Like {@link formatDuration}, but always renders a value, including
 * sub-second durations such as "420ms". Non-finite input yields "".
 */
export function formatDurationAlways(ms: number): string {
  if (!Number.isFinite(ms)) {
    return "";
  }

  const safe = ms < 0 ? 0 : ms;
  const rounded = Math.round(safe);
  if (rounded < SECOND_MS) {
    return `${rounded}ms`;
  }
  return formatElapsed(rounded);
}
