import { useId } from "react";
import type { ReactElement } from "react";
import { Icon } from "../icons";
import "./usage-limit.css";

const MS_THRESHOLD = 1e12;
const MAX_DATE_MS = 8.64e15;

export type UsageLimitCardProps = {
  /** Unix timestamp in seconds when the usage limit resets. */
  resetsAt?: number | null;
  onDismiss?(): void;
  onOpenSettings?(): void;
  onReset?(): void;
  onUpgrade?(): void;
};

function formatResetAt(resetsAt?: number | null): string | null {
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= 0) {
    return null;
  }
  const ms = resetsAt >= MS_THRESHOLD ? resetsAt : resetsAt * 1000;
  if (!Number.isFinite(ms) || ms > MAX_DATE_MS || ms <= Date.now()) {
    return null;
  }
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function resetCopy(resetsAt?: number | null): string {
  const formatted = formatResetAt(resetsAt);
  if (formatted) {
    return `Your account or provider usage limit is expected to reset around ${formatted}.`;
  }
  return "You've reached your current usage limit. Check your account or provider settings to continue working.";
}

/**
 * Shown when an account or provider usage limit is reached. Renders dynamic
 * reset guidance and only shows action buttons when handlers are provided.
 */
export function UsageLimitCard({
  resetsAt,
  onDismiss,
  onOpenSettings,
  onReset,
  onUpgrade,
}: UsageLimitCardProps): ReactElement {
  const titleId = useId();
  const bodyId = useId();
  const hasActions = Boolean(
    onDismiss || onReset || onOpenSettings || onUpgrade,
  );

  return (
    <section
      className="usage-limit"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
    >
      <div className="usage-limit__lead">
        <span className="usage-limit__icon" aria-hidden="true">
          <Icon name="quota-gauge" size={20} />
        </span>
        <div className="usage-limit__copy">
          <h2 id={titleId} className="usage-limit__title">
            You've reached your usage limit
          </h2>
          <p id={bodyId} role="status" className="usage-limit__body">
            {resetCopy(resetsAt)}
          </p>
        </div>
      </div>

      {hasActions ? (
        <div className="usage-limit__actions">
          {onDismiss ? (
            <button
              type="button"
              className="usage-limit__button usage-limit__button--ghost"
              onClick={onDismiss}
            >
              Dismiss
            </button>
          ) : null}
          {onReset ? (
            <button
              type="button"
              className="usage-limit__button usage-limit__button--ghost"
              onClick={onReset}
            >
              Reset usage
            </button>
          ) : null}
          {onOpenSettings ? (
            <button
              type="button"
              className={`usage-limit__button ${onUpgrade ? "usage-limit__button--ghost" : "usage-limit__button--primary"}`}
              onClick={onOpenSettings}
            >
              {!onUpgrade ? <Icon name="sparkle" size={14} /> : null}
              <span>Open settings</span>
            </button>
          ) : null}
          {onUpgrade ? (
            <button
              type="button"
              className="usage-limit__button usage-limit__button--primary"
              onClick={onUpgrade}
            >
              <Icon name="sparkle" size={14} />
              <span>Upgrade</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
