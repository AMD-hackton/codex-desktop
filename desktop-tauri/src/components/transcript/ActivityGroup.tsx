import { memo, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import type { JSX } from "react";
import type { UiItem } from "../../store/appStore";
import { getAppearanceSnapshot, subscribeAppearance } from "../../lib/appearance";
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
  /** Wall clock at `turn/started`, used for the live elapsed timer while running. */
  turnStartedAt?: number | null;
  /** Active thread/workspace directory for resolving relative paths. */
  cwd?: string | null;
};

function areActivityGroupPropsEqual(
  prev: ActivityGroupProps,
  next: ActivityGroupProps,
): boolean {
  if (
    prev.durationMs !== next.durationMs ||
    prev.running !== next.running ||
    prev.turnStartedAt !== next.turnStartedAt ||
    prev.cwd !== next.cwd
  ) {
    return false;
  }
  const prevItems = Array.isArray(prev.items) ? prev.items : [];
  const nextItems = Array.isArray(next.items) ? next.items : [];
  if (prevItems.length !== nextItems.length) return false;
  for (let i = 0; i < prevItems.length; i += 1) {
    const a = prevItems[i];
    const b = nextItems[i];
    if (
      a !== b ||
      a.id !== b.id ||
      a.raw !== b.raw ||
      a.completed !== b.completed ||
      a.outputText !== b.outputText ||
      a.reasoningText !== b.reasoningText ||
      a.planText !== b.planText
    ) {
      return false;
    }
  }
  return true;
}

/**
 * One collapsible "Worked for 2m 20s" summary around the tools the agent used
 * before answering. The block is open while the turn runs and collapses to the
 * summary row when it finishes; the header toggles it either way.
 */
export const ActivityGroup = memo(function ActivityGroup({
  items,
  durationMs,
  running,
  turnStartedAt = null,
  cwd = null,
}: ActivityGroupProps): JSX.Element {
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const isWorkMode = appearance.interfaceMode === "work";
  // Default open = running in code mode, collapsed by default in work mode.
  // A manual toggle in work mode survives re-renders and turn completion until
  // the interface mode changes.
  const prevWorkModeRef = useRef(isWorkMode);
  const manualWorkToggleRef = useRef(false);
  const [open, setOpen] = useState(() => (isWorkMode ? false : running));
  const [, setTick] = useState(0);
  const bodyId = useId();

  useEffect(() => {
    const switchedToWorkMode = !prevWorkModeRef.current && isWorkMode;
    prevWorkModeRef.current = isWorkMode;

    if (!isWorkMode) {
      manualWorkToggleRef.current = false;
      setOpen(running);
      return;
    }

    if (switchedToWorkMode) {
      manualWorkToggleRef.current = false;
      setOpen(false);
      return;
    }

    if (!manualWorkToggleRef.current) {
      setOpen(false);
    }
  }, [running, isWorkMode]);

  const hasLiveTimer = running && turnStartedAt !== null && turnStartedAt !== undefined;
  useEffect(() => {
    if (!hasLiveTimer) return;
    const id = window.setInterval(() => setTick((value) => value + 1), 1000);
    return () => window.clearInterval(id);
  }, [hasLiveTimer, turnStartedAt]);

  const liveDurationMs = hasLiveTimer
    ? Math.max(0, Date.now() - turnStartedAt)
    : durationMs;

  // Sub-second turns still get an honest number ("Worked for 420ms") instead
  // of degrading to the no-duration "Worked" label.
  const formatted = liveDurationMs !== null ? formatDurationAlways(liveDurationMs) : "";
  const label = formatted ? `Worked for ${formatted}` : running ? "Working" : "Worked";
  const rows = Array.isArray(items) ? items : [];

  return (
    <div className="activity-group">
      <button
        type="button"
        className="activity-group-header"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => {
          if (isWorkMode) {
            manualWorkToggleRef.current = true;
          }
          setOpen((value) => !value);
        }}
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
                  <ThreadItemView item={item.raw} streaming={running} cwd={cwd} />
                </div>
              ) : null,
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}, areActivityGroupPropsEqual);
