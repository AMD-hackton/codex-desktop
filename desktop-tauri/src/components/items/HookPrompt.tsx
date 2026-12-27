import { useId, useState, type ReactElement } from "react";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { Icon } from "../icons";
import "./small-items.css";

const EXPANDABLE_THRESHOLD = 100;

export function HookPrompt({
  item,
}: {
  item: Extract<ThreadItem, { type: "hookPrompt" }>;
}): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const fragments = Array.isArray(item?.fragments) ? item.fragments : [];
  const fullPrompt = fragments
    .map((fragment) =>
      typeof fragment?.text === "string" ? fragment.text.trim() : "",
    )
    .filter((text) => text.length > 0)
    .join("\n\n");
  const previewPrompt = fullPrompt.replace(/\s+/g, " ").trim();
  const isExpandable =
    fullPrompt.includes("\n") || previewPrompt.length > EXPANDABLE_THRESHOLD;

  if (!isExpandable) {
    return (
      <div className="hook-prompt">
        <Icon name="plug" size={14} />
        <span className="hook-prompt__text" title={previewPrompt || undefined}>
          {previewPrompt || "Hook prompt"}
        </span>
      </div>
    );
  }

  return (
    <div className="hook-prompt hook-prompt--expandable">
      <button
        type="button"
        className="hook-prompt__head"
        aria-expanded={expanded}
        aria-controls={bodyId}
        onClick={() => setExpanded((current) => !current)}
      >
        <Icon name="plug" size={14} />
        <span className="hook-prompt__text" title={previewPrompt}>
          {previewPrompt}
        </span>
        <Icon
          name="chevron-right"
          size={12}
          className={`hook-prompt__chevron${expanded ? " hook-prompt__chevron--open" : ""}`}
        />
      </button>
      {expanded ? (
        <pre id={bodyId} className="hook-prompt__body">
          {fullPrompt}
        </pre>
      ) : null}
    </div>
  );
}
