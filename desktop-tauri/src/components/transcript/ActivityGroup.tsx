import { useEffect, useId, useState } from "react";
import type { JSX } from "react";
import type { UiItem } from "../../store/appStore";
import { formatDurationAlways } from "../../lib/format/duration";
import { Icon } from "../icons";
import { ThreadItemView } from "../items/registry";
import "./activity-group.css";

export type ActivityGroupProps = {
  /** Consecutive tool/reasoning items for one turn, in transcript order. */
  items: UiItem[];
  /** Elapsed time for the turn; null while it is unknown. */
  durationMs: number | null;
  /** True while the turn that produced these items is still in flight. */
  running: boolean;
};

/**
 * One collapsible "Worked for 2m 20s" summary around the tools the agent used
 * before answering. The block is open while the turn runs and collapses to the
 * summary row when it finishes; the header toggles it either way.
 */
export function ActivityGroup({ items, durationMs, running }: ActivityGroupProps): JSX.Element {
  // Default open = running. A manual toggle survives re-renders, but the
  // summary follows the turn lifecycle: it opens when work starts and folds
  // away when the turn completes.
  const [open, setOpen] = useState(running);
  const bodyId = useId();

  useEffect(() => {
    setOpen(running);
  }, [running]);

  // Sub-second turns still get an honest number ("Worked for 420ms") instead
  // of degrading to the no-duration "Worked" label.
  const formatted = durationMs !== null ? formatDurationAlways(durationMs) : "";
  const label = formatted ? `Worked for ${formatted}` : running ? "Working" : "Worked";
  const rows = Array.isArray(items) ? items : [];

  return (
    <div className="activity-group">
      <button
        type="button"
        className="activity-group-header"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="activity-group-label">{label}</span>
        {running ? <span className="activity-group-dot" aria-hidden="true" /> : null}
        <Icon name="chevron-right" size={12} className="activity-group-chevron" />
      </button>

      {open ? (
        <div className="activity-group-body" id={bodyId}>
          <div className="activity-group-rows">
            {rows.map((item) =>
              item.raw && typeof item.raw.type === "string" ? (
                <div className="activity-group-row" key={item.id}>
                  <ThreadItemView item={item.raw} streaming={running} />
                </div>
              ) : null,
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
