import type { ReactElement } from "react";
import { Icon } from "../icons";
import "./usage-limit.css";

export type UsageLimitCardProps = {
  onReset?(): void;
  onUpgrade?(): void;
};

/**
 * Shown by the integrator when the plan's quota is exhausted. The copy is the
 * spec's fixed sentence; the buttons only do something when a handler is given.
 */
export function UsageLimitCard({
  onReset,
  onUpgrade,
}: UsageLimitCardProps): ReactElement {
  return (
    <div className="usage-limit">
      <div className="usage-limit__head">
        <span className="usage-limit__icon" aria-hidden="true">
          <Icon name="agent" size={16} />
        </span>
        <h2 className="usage-limit__title">
          You're out of Codex and Work usage
        </h2>
      </div>

      <p className="usage-limit__body">
        Your plan's limits reset on 1 Jan 2027 at 07:00. Upgrade for higher
        limits or reset your usage to keep working.
      </p>

      <div className="usage-limit__actions">
        <button
          type="button"
          className="usage-limit__button usage-limit__button--ghost"
          onClick={onReset}
          disabled={!onReset}
        >
          Reset usage
        </button>
        <button
          type="button"
          className="usage-limit__button usage-limit__button--primary"
          onClick={onUpgrade}
          disabled={!onUpgrade}
        >
          Upgrade
        </button>
      </div>
    </div>
  );
}
