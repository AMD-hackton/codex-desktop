import { useMemo } from "react";
import type { ReactElement } from "react";
import { stripAnsi } from "../../lib/format/ansi";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { ToolRow } from "./ToolRow";

type RowStatus = "running" | "ok" | "error";

function serializeArguments(argumentsValue: unknown): string {
  try {
    return JSON.stringify(argumentsValue, null, 2) ?? "[unserializable]";
  } catch {
    return "[unserializable]";
  }
}

function rowStatusFor(status: string, success: boolean | null): RowStatus | undefined {
  if (success === false || status === "failed") return "error";
  if (status === "inProgress") return "running";
  if (status === "completed") return "ok";
  if (success === true) return "ok";
  return undefined;
}

export function DynamicToolCard({
  item,
}: {
  item: Extract<ThreadItem, { type: "dynamicToolCall" }>;
}): ReactElement {
  const tool =
    typeof item?.tool === "string" && item.tool.trim() ? item.tool.trim() : "dynamic tool";
  const status = typeof item?.status === "string" ? item.status : "";
  const success = typeof item?.success === "boolean" ? item.success : null;

  const detailText = useMemo(() => {
    const sections: Array<string> = [];
    if (item?.arguments !== undefined) {
      sections.push(serializeArguments(item.arguments));
    }

    const contentItems = Array.isArray(item?.contentItems) ? item.contentItems : [];
    for (const contentItem of contentItems) {
      if (!contentItem) continue;
      if (contentItem.type === "inputText") {
        if (typeof contentItem.text === "string" && contentItem.text.length > 0) {
          sections.push(stripAnsi(contentItem.text));
        }
      } else if (typeof contentItem.imageUrl === "string" && contentItem.imageUrl) {
        sections.push(`[image] ${contentItem.imageUrl}`);
      }
    }

    return sections.filter((section) => section.length > 0).join("\n\n");
  }, [item?.arguments, item?.contentItems]);

  return (
    <ToolRow
      icon="code"
      verb="Ran tool"
      label={tool}
      mono
      status={rowStatusFor(status, success)}
      detail={detailText ? <pre>{detailText}</pre> : undefined}
    />
  );
}
