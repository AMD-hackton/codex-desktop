import { useId, useState } from "react";
import type { ReactElement } from "react";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { Icon } from "../icons";
import "./reasoning-block.css";

type ReasoningItem = Extract<ThreadItem, { type: "reasoning" }>;

function joinParts(parts: readonly unknown[] | undefined): string {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((part): part is string => typeof part === "string")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join("\n\n");
}

/**
 * Collapsed transcript row for a reasoning item. Summary and content are
 * merged into one body; the row only exists when there is text to reveal.
 */
export function ReasoningBlock({
  item,
  streaming = false,
}: {
  item: ReasoningItem;
  streaming?: boolean;
}): ReactElement | null {
  const [open, setOpen] = useState(false);
  const panelId = useId();

  const summary = joinParts(item.summary);
  const content = joinParts(item.content);
  const text = [summary, content].filter((part) => part.length > 0).join("\n\n");

  // Encrypted/empty reasoning items do occur; an empty expandable widget is
  // pure noise.
  if (text.length === 0) return null;

  const label = streaming ? "Thinking…" : "Reasoning";

  return (
    <div className={`reasoning-block${open ? " reasoning-block--open" : ""}`}>
      <button
        type="button"
        className="reasoning-block__head"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="reasoning-block__icon">
          <Icon name="agent" size={15} />
        </span>
        <span
          className={`reasoning-block__label${
            streaming ? " reasoning-block__label--streaming" : ""
          }`}
        >
          {label}
        </span>
        <Icon
          name="chevron-right"
          size={12}
          className={`reasoning-block__chevron${
            open ? " reasoning-block__chevron--open" : ""
          }`}
        />
      </button>

      {open ? (
        <div className="reasoning-block__body" id={panelId}>
          {text}
        </div>
      ) : null}
    </div>
  );
}
