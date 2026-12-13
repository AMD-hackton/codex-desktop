import type { ReactElement } from "react";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { ToolRow } from "./ToolRow";

type RowStatus = "running" | "ok" | "error";

const MAX_DETAIL_CHARS = 500;
const MAX_LABEL_CHARS = 200;

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function rowStatusFor(status: string): RowStatus | undefined {
  const normalized = status.trim().toLowerCase();
  if (normalized === "failed" || normalized === "error") return "error";
  if (normalized === "completed" || normalized === "succeeded" || normalized === "success") {
    return "ok";
  }
  if (
    normalized === "inprogress" ||
    normalized === "running" ||
    normalized === "generating" ||
    normalized === "pending"
  ) {
    return "running";
  }
  return undefined;
}

export function ImageGenerationCard({
  item,
}: {
  item: Extract<ThreadItem, { type: "imageGeneration" }>;
}): ReactElement {
  const revisedPrompt =
    typeof item?.revisedPrompt === "string"
      ? item.revisedPrompt.replace(/\s+/g, " ").trim()
      : "";
  const label = revisedPrompt ? clip(revisedPrompt, MAX_LABEL_CHARS) : "Image";

  const savedPath =
    typeof item?.savedPath === "string" && item.savedPath.trim()
      ? item.savedPath.trim()
      : "";
  const result = typeof item?.result === "string" ? item.result.trim() : "";

  const detailLines: Array<string> = [];
  if (savedPath) detailLines.push(savedPath);
  if (result && result !== savedPath) detailLines.push(clip(result, MAX_DETAIL_CHARS));

  const status = typeof item?.status === "string" ? rowStatusFor(item.status) : undefined;

  return (
    <ToolRow
      icon="image"
      verb="Generated"
      label={label}
      status={status}
      detail={detailLines.length > 0 ? <pre>{detailLines.join("\n")}</pre> : undefined}
    />
  );
}
