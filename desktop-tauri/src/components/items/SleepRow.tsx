import type { ReactElement } from "react";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { Icon } from "../icons";
import "./small-items.css";

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) {
    const rounded = Math.round(seconds * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded}s` : `${rounded.toFixed(1)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
}

export function SleepRow({
  item,
}: {
  item: Extract<ThreadItem, { type: "sleep" }>;
}): ReactElement {
  const durationMs =
    typeof item?.durationMs === "number" &&
    Number.isFinite(item.durationMs) &&
    item.durationMs >= 0
      ? item.durationMs
      : null;
  const label =
    durationMs === null ? "Waiting" : `Waiting ${formatDuration(durationMs)}`;

  return (
    <div className="sleep-row">
      <Icon name="clock" size={14} />
      <span className="sleep-row__label">{label}</span>
    </div>
  );
}
