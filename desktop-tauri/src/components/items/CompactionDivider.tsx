import type { ReactElement } from "react";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import "./small-items.css";

export function CompactionDivider({
  item,
}: {
  item: Extract<ThreadItem, { type: "contextCompaction" }>;
}): ReactElement {
  return (
    <div
      className="compaction-divider"
      role="separator"
      aria-label="Context compacted"
      data-item-id={item?.id}
    >
      <span className="compaction-divider__rule" aria-hidden="true" />
      <span className="compaction-divider__label">Context compacted</span>
      <span className="compaction-divider__rule" aria-hidden="true" />
    </div>
  );
}
