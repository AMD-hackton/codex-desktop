import type { ReactElement } from "react";
import { formatDurationAlways } from "../../lib/format/duration";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { Icon } from "../icons";
import "./small-items.css";

export function SleepRow({
  item,
  streaming = false,
}: {
  item: Extract<ThreadItem, { type: "sleep" }>;
  streaming?: boolean;
}): ReactElement {
  const durationMs =
    typeof item?.durationMs === "number" &&
    Number.isFinite(item.durationMs) &&
    item.durationMs >= 0
      ? item.durationMs
      : null;
  const verb = streaming ? "Waiting" : "Waited";
  const formatted = durationMs === null ? "" : formatDurationAlways(durationMs);
  const label = formatted ? `${verb} ${formatted}` : verb;

  return (
    <div className="sleep-row">
      <Icon name="clock" size={14} />
      <span className="sleep-row__label">{label}</span>
    </div>
  );
}
