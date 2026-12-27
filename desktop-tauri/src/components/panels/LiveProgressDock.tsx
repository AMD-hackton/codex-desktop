import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import {
  computeGoalProgressPercent,
  computePlanProgress,
  formatGoalDuration,
  formatGoalTokens,
  goalStatusLabel,
  isActionableMcpStartupStatus,
  type HookRunRecord,
  type HookRunStatus,
  type McpStartupStatusRecord,
  type RealtimeSignal,
  type ThreadGoal,
  type TurnPlanState,
} from "../../lib/api/liveProgress";
import { shortenPath } from "../../lib/format/paths";
import { stripControlChars } from "../../lib/format/safeText";
import { Icon } from "../icons";
import type { IconName } from "../icons";
import "./live-progress.css";

function formatGoalActionError(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) {
    return stripControlChars(err.message).trim() || fallback;
  }
  if (typeof err === "string" && err.trim()) {
    return stripControlChars(err).trim() || fallback;
  }
  if (typeof err === "object" && err !== null && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim()) {
      return stripControlChars(msg).trim() || fallback;
    }
  }
  return fallback;
}

export type GoalTrackerStripProps = {
  goal: ThreadGoal | null;
  compact?: boolean;
  scopePrefix?: string;
  onToggleStatus?: () => void | Promise<void>;
  onClear?: () => void | Promise<void>;
  onOpenTasks?: () => void;
};

export type LiveProgressDockProps = {
  turnPlan: TurnPlanState | null;
  hookRuns: HookRunRecord[];
  signals: RealtimeSignal[];
  mcpStartup: McpStartupStatusRecord[];
  compact?: boolean;
  scopePrefix?: string;
  onDismissPlan?: () => void;
  onDismissHook?: (runId: string) => void;
  onDismissSignal?: (id: string) => void;
  onDismissMcpStartup?: (name: string) => void;
};

function hookStatusLabel(status: HookRunStatus): string {
  switch (status) {
    case "running":
      return "Running";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "blocked":
      return "Blocked";
    case "stopped":
      return "Stopped";
  }
}

function signalIconName(sig: RealtimeSignal): IconName {
  if (sig.tone === "error" || sig.tone === "warning") return "alert";
  return "info";
}

export function GoalTrackerStrip({
  goal,
  compact = false,
  scopePrefix,
  onToggleStatus,
  onClear,
  onOpenTasks,
}: GoalTrackerStripProps): ReactElement | null {
  const [busyAction, setBusyAction] = useState<"toggle" | "clear" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const actionSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    actionSeqRef.current += 1;
    setBusyAction(null);
    setActionError(null);
  }, [goal?.threadId]);

  if (!goal) return null;

  const prefix = scopePrefix ? `${scopePrefix} ` : "";
  const objective = stripControlChars(goal.objective);
  const pct = computeGoalProgressPercent(goal);
  const tokenSummary =
    goal.tokenBudget !== null && goal.tokenBudget > 0
      ? `${formatGoalTokens(goal.tokensUsed)} / ${formatGoalTokens(goal.tokenBudget)} tokens`
      : `${formatGoalTokens(goal.tokensUsed)} tokens`;
  const durationSummary = formatGoalDuration(goal.timeUsedSeconds);
  const canToggle =
    (goal.status === "active" || goal.status === "paused") && Boolean(onToggleStatus);

  const handleToggle = async () => {
    if (!onToggleStatus || busyAction !== null) return;
    const seq = ++actionSeqRef.current;
    setBusyAction("toggle");
    setActionError(null);
    try {
      await onToggleStatus();
    } catch (err) {
      if (mountedRef.current && actionSeqRef.current === seq) {
        setActionError(formatGoalActionError(err, "Failed to update goal."));
      }
    } finally {
      if (mountedRef.current && actionSeqRef.current === seq) {
        setBusyAction(null);
      }
    }
  };

  const handleClear = async () => {
    if (!onClear || busyAction !== null) return;
    const seq = ++actionSeqRef.current;
    setBusyAction("clear");
    setActionError(null);
    try {
      await onClear();
    } catch (err) {
      if (mountedRef.current && actionSeqRef.current === seq) {
        setActionError(formatGoalActionError(err, "Failed to clear goal."));
      }
    } finally {
      if (mountedRef.current && actionSeqRef.current === seq) {
        setBusyAction(null);
      }
    }
  };

  return (
    <section
      className={compact ? "goal-strip goal-strip--compact" : "goal-strip"}
      aria-label={scopePrefix ? `${scopePrefix} thread goal tracker` : "Thread goal tracker"}
    >
      <div className="goal-strip__top">
        <div className="goal-strip__title-group">
          <span className="live-badge live-badge--goal" data-status={goal.status}>
            {goalStatusLabel(goal.status)}
          </span>
          <p className="goal-strip__objective">{objective}</p>
        </div>

        <div className="goal-strip__actions">
          {canToggle ? (
            <button
              type="button"
              className="live-btn"
              disabled={busyAction !== null}
              aria-label={
                goal.status === "active"
                  ? `${prefix}Pause thread goal`
                  : `${prefix}Resume thread goal`
              }
              onClick={() => void handleToggle()}
            >
              {goal.status === "active" ? "Pause" : "Resume"}
            </button>
          ) : null}

          {onClear ? (
            <button
              type="button"
              className="live-btn live-btn--ghost"
              disabled={busyAction !== null}
              aria-label={`${prefix}Clear thread goal`}
              onClick={() => void handleClear()}
            >
              Clear
            </button>
          ) : null}

          {onOpenTasks ? (
            <button
              type="button"
              className="live-btn live-btn--ghost"
              aria-label="Open Tasks goals"
              onClick={onOpenTasks}
            >
              Tasks
            </button>
          ) : null}
        </div>
      </div>

      <div className="goal-strip__meta">
        <span className="goal-strip__stat">
          <Icon name="quota-gauge" size={12} />
          <span>{tokenSummary}</span>
        </span>
        <span className="goal-strip__stat">
          <Icon name="clock" size={12} />
          <span>{durationSummary}</span>
        </span>
        {goal.tokenBudget !== null && pct !== null ? (
          <div className="goal-strip__bar-wrap">
            <div
              className="live-progress-bar"
              role="progressbar"
              aria-label="Goal token budget"
              aria-valuenow={pct}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className={
                  goal.status === "complete"
                    ? "live-progress-bar__fill live-progress-bar__fill--complete"
                    : pct >= 85
                      ? "live-progress-bar__fill live-progress-bar__fill--warn"
                      : "live-progress-bar__fill"
                }
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
        ) : null}
      </div>
      {actionError ? (
        <div className="live-signal" data-tone="error" role="alert">
          <div className="live-signal__content">
            <span className="live-signal__icon" aria-hidden="true">
              <Icon name="alert" size={13} />
            </span>
            <p className="live-signal__detail">{actionError}</p>
          </div>
          <button
            type="button"
            className="live-btn live-btn--ghost live-btn--icon"
            aria-label={`${prefix}Dismiss goal error`}
            onClick={() => setActionError(null)}
          >
            <Icon name="x" size={12} />
          </button>
        </div>
      ) : null}
    </section>
  );
}

export function LiveProgressDock({
  turnPlan,
  hookRuns,
  signals,
  mcpStartup,
  compact = false,
  scopePrefix,
  onDismissPlan,
  onDismissHook,
  onDismissSignal,
  onDismissMcpStartup,
}: LiveProgressDockProps): ReactElement | null {
  const [planCollapsed, setPlanCollapsed] = useState(false);

  useEffect(() => {
    setPlanCollapsed(false);
  }, [turnPlan?.threadId, turnPlan?.turnId]);

  const visibleMcp = mcpStartup.filter(isActionableMcpStartupStatus);
  if (
    !turnPlan &&
    hookRuns.length === 0 &&
    signals.length === 0 &&
    visibleMcp.length === 0
  ) {
    return null;
  }

  const prefix = scopePrefix ? `${scopePrefix} ` : "";
  const planProgress = turnPlan ? computePlanProgress(turnPlan.plan) : null;

  return (
    <div
      className={
        compact ? "live-progress-dock live-progress-dock--compact" : "live-progress-dock"
      }
      aria-label={scopePrefix ? `${scopePrefix} live progress` : "Live agent progress"}
    >
      {turnPlan && planProgress ? (
        <section
          className="live-plan"
          aria-label={scopePrefix ? `${scopePrefix} agent plan` : "Agent execution plan"}
        >
          <div className="live-plan__header">
            <div className="live-plan__heading">
              <span className="live-plan__title">
                <Icon name="calendar-check" size={13} />
                <span>Plan</span>
              </span>
              <span className="live-badge live-badge--plan">
                {`${planProgress.completed}/${planProgress.total} steps`}
              </span>
            </div>

            <div className="live-plan__controls">
              <button
                type="button"
                className="live-btn live-btn--ghost live-btn--icon"
                aria-expanded={!planCollapsed}
                aria-label={
                  planCollapsed ? `${prefix}Expand plan` : `${prefix}Collapse plan`
                }
                onClick={() => setPlanCollapsed((prev) => !prev)}
              >
                <Icon name={planCollapsed ? "chevron-down" : "chevron-up"} size={12} />
              </button>
              {onDismissPlan ? (
                <button
                  type="button"
                  className="live-btn live-btn--ghost live-btn--icon"
                  aria-label={`${prefix}Dismiss plan`}
                  onClick={onDismissPlan}
                >
                  <Icon name="x" size={12} />
                </button>
              ) : null}
            </div>
          </div>

          <div
            className="live-progress-bar"
            role="progressbar"
            aria-label="Plan progress"
            aria-valuenow={planProgress.percent}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className={
                planProgress.total > 0 && planProgress.completed === planProgress.total
                  ? "live-progress-bar__fill live-progress-bar__fill--complete"
                  : "live-progress-bar__fill"
              }
              style={{ width: `${planProgress.percent}%` }}
            />
          </div>

          {!planCollapsed ? (
            <>
              {turnPlan.explanation ? (
                <p className="live-plan__explanation">
                  {stripControlChars(turnPlan.explanation)}
                </p>
              ) : null}

              <ol className="live-plan__steps">
                {turnPlan.plan.map((step, index) => (
                  <li
                    key={`${index}-${step.step}`}
                    className="live-plan__step"
                    data-status={step.status}
                  >
                    <span className="live-plan__marker" aria-hidden="true">
                      {step.status === "completed" ? (
                        <Icon name="check" size={12} />
                      ) : step.status === "inProgress" ? (
                        <span className="live-plan__dot live-plan__dot--active" />
                      ) : (
                        <span className="live-plan__dot live-plan__dot--pending" />
                      )}
                    </span>
                    <span className="live-plan__step-text">
                      {stripControlChars(step.step)}
                    </span>
                  </li>
                ))}
              </ol>
            </>
          ) : null}
        </section>
      ) : null}

      {hookRuns.length > 0 ? (
        <section
          className="live-hooks"
          aria-label={scopePrefix ? `${scopePrefix} hook activity` : "Hook activity"}
        >
          {hookRuns.map((run) => {
            const eventName = stripControlChars(run.eventName);
            const scope = stripControlChars(run.scope);
            const sourcePath = run.sourcePath ? stripControlChars(run.sourcePath).trim() : "";
            const shortSourcePath = sourcePath ? shortenPath(sourcePath, 42) : "";
            const statusMsg = run.statusMessage
              ? stripControlChars(run.statusMessage)
              : null;
            return (
              <div key={run.id} className="live-hook-row">
                <div className="live-hook-row__main">
                  <span className="live-hook-row__event">{eventName}</span>
                  <span className="live-hook-row__scope">{scope}</span>
                  {shortSourcePath ? (
                    <span className="live-hook-row__scope" title={sourcePath}>
                      {shortSourcePath}
                    </span>
                  ) : null}
                  <span className="live-badge live-badge--hook" data-status={run.status}>
                    {hookStatusLabel(run.status)}
                  </span>
                  {run.durationMs !== null ? (
                    <span className="live-hook-row__duration">
                      {`${Math.round(run.durationMs)}ms`}
                    </span>
                  ) : null}
                  {statusMsg ? (
                    <span className="live-hook-row__msg">{statusMsg}</span>
                  ) : null}
                </div>
                {onDismissHook ? (
                  <button
                    type="button"
                    className="live-btn live-btn--ghost live-btn--icon"
                    aria-label={`Dismiss hook ${eventName}`}
                    onClick={() => onDismissHook(run.id)}
                  >
                    <Icon name="x" size={12} />
                  </button>
                ) : null}
              </div>
            );
          })}
        </section>
      ) : null}

      {signals.length > 0 || visibleMcp.length > 0 ? (
        <section
          className="live-signals"
          aria-label={
            scopePrefix ? `${scopePrefix} engine signals` : "Real-time engine signals"
          }
        >
          {signals.map((sig) => {
            const title = stripControlChars(sig.title);
            const detail = sig.detail ? stripControlChars(sig.detail) : null;
            return (
              <div
                key={sig.id}
                className="live-signal"
                data-tone={sig.tone}
                role={sig.tone === "error" ? "alert" : "status"}
              >
                <div className="live-signal__content">
                  <span className="live-signal__icon" aria-hidden="true">
                    <Icon name={signalIconName(sig)} size={13} />
                  </span>
                  <div className="live-signal__body">
                    <div className="live-signal__head">
                      <span className="live-signal__title">{title}</span>
                    </div>
                    {detail ? <p className="live-signal__detail">{detail}</p> : null}
                  </div>
                </div>
                {onDismissSignal ? (
                  <button
                    type="button"
                    className="live-btn live-btn--ghost live-btn--icon"
                    aria-label={`Dismiss signal: ${title}`}
                    onClick={() => onDismissSignal(sig.id)}
                  >
                    <Icon name="x" size={12} />
                  </button>
                ) : null}
              </div>
            );
          })}

          {visibleMcp.map((rec) => {
            const name = stripControlChars(rec.name);
            const errorText = rec.error ? stripControlChars(rec.error) : null;
            return (
              <div
                key={rec.name}
                className="live-signal live-signal--mcp"
                data-status={rec.status}
                role="alert"
              >
                <div className="live-signal__content">
                  <span className="live-signal__icon" aria-hidden="true">
                    <Icon name="plug" size={13} />
                  </span>
                  <div className="live-signal__body">
                    <div className="live-signal__head">
                      <span className="live-signal__title">{`MCP · ${name}`}</span>
                      <span
                        className="live-badge live-badge--mcp"
                        data-status={rec.status}
                      >
                        {rec.status}
                      </span>
                    </div>
                    {errorText ? (
                      <p className="live-signal__detail">{errorText}</p>
                    ) : null}
                  </div>
                </div>
                {onDismissMcpStartup ? (
                  <button
                    type="button"
                    className="live-btn live-btn--ghost live-btn--icon"
                    aria-label={`Dismiss MCP status for ${name}`}
                    onClick={() => onDismissMcpStartup(rec.name)}
                  >
                    <Icon name="x" size={12} />
                  </button>
                ) : null}
              </div>
            );
          })}
        </section>
      ) : null}
    </div>
  );
}
