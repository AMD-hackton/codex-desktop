import type { ReactElement } from "react";
import { Icon } from "../icons";
import "./small-items.css";

function describeType(item: unknown): string {
  try {
    if (item && typeof item === "object") {
      const type = (item as { type?: unknown }).type;
      if (typeof type === "string" && type.trim()) return type.trim();
    }
  } catch {
    // A hostile payload must never take the transcript down.
  }
  return "unknown";
}

export function UnknownItem({
  item,
}: {
  item: { type: string; [key: string]: unknown };
}): ReactElement {
  const type = describeType(item);
  const label = `Unsupported item: ${type}`;

  return (
    <div className="unknown-item" role="note">
      <Icon name="alert" size={14} />
      <span className="unknown-item__text" title={label}>
        {label}
      </span>
    </div>
  );
}
