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
  /** Temporarily reveals the group body (e.g. when transcript search matches inside it). */
  forceOpen?: boolean;
  /** True when this group holds the currently focused search match. */
  isActiveMatch?: boolean;
};

function areActivityGroupPropsEqual(
  prev: ActivityGroupProps,
  next: ActivityGroupProps,
): boolean {
  if (
    prev.durationMs !== next.durationMs ||
    prev.running !== next.running ||
    prev.turnStartedAt !== next.turnStartedAt ||
    prev.cwd !== next.cwd ||
    prev.forceOpen !== next.forceOpen ||
    prev.isActiveMatch !== next.isActiveMatch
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
      a.type !== b.type ||
      a.raw !== b.raw ||
      a.completed !== b.completed ||
      a.agentText !== b.agentText ||
      a.outputText !== b.outputText ||
      a.reasoningText !== b.reasoningText ||
      a.planText !== b.planText
    ) {
      return false;
    }
  }
  return true;
}

function summaryLabelFor(item: UiItem | undefined): string {
  if (!item) return "";
  const type = item.raw && typeof item.raw.type === "string" ? item.raw.type : item.type;
  switch (type) {
    case "reasoning":
      return "Thinking";
    case "plan":
      return "Planning";
    case "commandExecution":
      return "Running command";
    case "fileChange":
      return "Updating files";
    case "webSearch":
      return "Searching web";
    case "imageView":
      return "Inspecting image";
    case "imageGeneration":
      return "Generating image";
    case "mcpToolCall":
      return "Using tool";
    case "dynamicToolCall":
      return "Running tool";
    case "collabAgentToolCall":
      return "Coordinating agents";
    case "subAgentActivity":
      return "Agent activity";
    case "sleep":
      return "Waiting";
    case "hookPrompt":
      return "Running hook";
    case "functionCallOutput":
      return "Tool output";
    default:
      return "";
  }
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
  forceOpen = false,
  isActiveMatch = false,
}: ActivityGroupProps): JSX.Element {
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const isWorkMode = appearance.interfaceMode === "work";
  // Default open = running in code mode, collapsed by default in work mode.
  // In work mode, peeking while running auto-collapses when the turn finishes,
  // while opening a completed group stays open across re-renders.
  const prevWorkModeRef = useRef(isWorkMode);
  const prevRunningRef = useRef(running);
  const manualWorkOpenAfterDoneRef = useRef(false);
  const [open, setOpen] = useState(() => (isWorkMode ? false : running));
  const [userDismissedForceOpen, setUserDismissedForceOpen] = useState(false);
  const [prevForceOpen, setPrevForceOpen] = useState(forceOpen);
  const [prevActiveMatch, setPrevActiveMatch] = useState(isActiveMatch);
  if (prevForceOpen !== forceOpen || prevActiveMatch !== isActiveMatch) {
    setPrevForceOpen(forceOpen);
    setPrevActiveMatch(isActiveMatch);
    if (!forceOpen || isActiveMatch) {
      setUserDismissedForceOpen(false);
    }
  }
  const effectiveOpen = (forceOpen && !userDismissedForceOpen) || open;
  const [, setTick] = useState(0);
  const bodyId = useId();

  useEffect(() => {
    const switchedToWorkMode = !prevWorkModeRef.current && isWorkMode;
    const prevRunning = prevRunningRef.current;
    prevWorkModeRef.current = isWorkMode;
    prevRunningRef.current = running;

    if (!isWorkMode) {
      manualWorkOpenAfterDoneRef.current = false;
      setOpen(running);
      return;
    }

    if (switchedToWorkMode) {
      manualWorkOpenAfterDoneRef.current = false;
      setOpen(false);
      return;
    }

    if (prevRunning !== running) {
      manualWorkOpenAfterDoneRef.current = false;
      setOpen(false);
      return;
    }

    if (!manualWorkOpenAfterDoneRef.current) {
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
  const label = formatted
    ? `${running ? "Working for" : "Worked for"} ${formatted}`
    : running
      ? "Working"
      : "Worked";
  const rows = Array.isArray(items) ? items : [];
  const activeSummary = running ? summaryLabelFor(rows[rows.length - 1]) : "";
  const showSummary = running && !effectiveOpen && (Boolean(activeSummary) || rows.length > 0);
  const summaryStep = activeSummary || "Working";
  const summaryText =
    rows.length > 1 ? ` · ${summaryStep} (${rows.length})` : ` · ${summaryStep}`;

  return (
    <div className="activity-group">
      <button
        type="button"
        className="activity-group-header"
        aria-expanded={effectiveOpen}
        aria-controls={bodyId}
        onClick={() => {
          const next = !effectiveOpen;
          if (forceOpen) {
            setUserDismissedForceOpen(!next);
          }
          if (isWorkMode && !running) {
            manualWorkOpenAfterDoneRef.current = next;
          }
          setOpen(next);
        }}
      >
        <span className="activity-group-label">{label}</span>
        {showSummary ? (
          <span className="activity-group-summary">{summaryText}</span>
        ) : null}
        {running ? <span className="activity-group-dot" aria-hidden="true" /> : null}
        <Icon name="chevron-right" size={12} className="activity-group-chevron" />
      </button>

      {effectiveOpen ? (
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
