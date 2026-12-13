import type { ReactElement } from "react";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { Icon } from "../icons";
import "./small-items.css";

export function HookPrompt({
  item,
}: {
  item: Extract<ThreadItem, { type: "hookPrompt" }>;
}): ReactElement {
  const fragments = Array.isArray(item?.fragments) ? item.fragments : [];
  const prompt = fragments
    .map((fragment) =>
      typeof fragment?.text === "string" ? fragment.text.trim() : "",
    )
    .filter((text) => text.length > 0)
    .join(" ")
    .replace(/\s+/g, " ");

  return (
    <div className="hook-prompt">
      <Icon name="plug" size={14} />
      <span className="hook-prompt__text" title={prompt || undefined}>
        {prompt || "Hook prompt"}
      </span>
    </div>
  );
}
