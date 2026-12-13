import { useId, useState } from "react";
import type { ReactElement } from "react";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { Icon } from "../icons";
import "./plan-block.css";

type PlanItem = Extract<ThreadItem, { type: "plan" }>;

function splitLines(text: unknown): string[] {
  if (typeof text !== "string") return [];
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Collapsed transcript row for a plan. The raw plan text is split into lines;
 * each non-empty line becomes one entry of the ordered list.
 */
export function PlanBlock({ item }: { item: PlanItem }): ReactElement | null {
  const [open, setOpen] = useState(false);
  const panelId = useId();

  const lines = splitLines(item.text);

  // A plan with no entries would expand into an empty box.
  if (lines.length === 0) return null;

  return (
    <div className={`plan-block${open ? " plan-block--open" : ""}`}>
      <button
        type="button"
        className="plan-block__head"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="plan-block__icon">
          <Icon name="check" size={15} />
        </span>
        <span className="plan-block__label">Plan</span>
        <Icon
          name="chevron-right"
          size={12}
          className={`plan-block__chevron${open ? " plan-block__chevron--open" : ""}`}
        />
      </button>

      {open ? (
        <div className="plan-block__body" id={panelId}>
          <ol className="plan-block__list">
            {lines.map((line, index) => (
              // Plan lines have no stable id; index is the only key available.
              <li className="plan-block__item" key={index}>
                {line}
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </div>
  );
}
