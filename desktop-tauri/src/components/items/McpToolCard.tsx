import type { ReactElement } from "react";
import type { ThreadItem } from "../../lib/protocol/v2";
import { ToolRow } from "./ToolRow";
import "./mcp-tool-card.css";

type McpToolCallItem = Extract<ThreadItem, { type: "mcpToolCall" }>;
type RowStatus = "running" | "ok" | "error" | undefined;

/** JSON.stringify throws on cycles, BigInt and throwing toJSON; never let that escape. */
function safeStringify(value: unknown): string {
  if (value === undefined) return "";
  const seen = new WeakSet<object>();
  try {
    const serialized = JSON.stringify(
      value,
      (_key: string, current: unknown) => {
        if (typeof current === "bigint") return current.toString();
        if (typeof current === "object" && current !== null) {
          if (seen.has(current)) return "[Circular]";
          seen.add(current);
        }
        return current;
      },
      2,
    );
    if (typeof serialized === "string") return serialized;
  } catch {
    // Fall through to String() below.
  }
  try {
    return String(value);
  } catch {
    return "[unserializable value]";
  }
}

function statusOf(status: unknown): { status: RowStatus; label: string } {
  switch (status) {
    case "inProgress":
      return { status: "running", label: "running" };
    case "completed":
      return { status: "ok", label: "completed" };
    case "failed":
      return { status: "error", label: "failed" };
    default:
      return {
        status: undefined,
        label: typeof status === "string" && status.length > 0 ? status : "unknown",
      };
  }
}

function Block({
  label,
  tone,
  value,
}: {
  label: string;
  tone?: "error";
  value: string;
}): ReactElement {
  return (
    <div className="mcp-tool__block">
      <div className={tone === "error" ? "mcp-tool__label mcp-tool__label--error" : "mcp-tool__label"}>
        {label}
      </div>
      <pre>{value}</pre>
    </div>
  );
}

export function McpToolCard({ item }: { item: McpToolCallItem }): ReactElement {
  const server =
    typeof item?.server === "string" && item.server.length > 0 ? item.server : "mcp";
  const tool =
    typeof item?.tool === "string" && item.tool.length > 0 ? item.tool : "tool";
  const { status, label: statusLabel } = statusOf(item?.status);

  const error =
    item?.error && typeof item.error.message === "string"
      ? item.error.message
      : item?.error
        ? safeStringify(item.error)
        : "";

  const argumentsText =
    item?.arguments !== undefined ? safeStringify(item.arguments) : "";

  const resultText = item?.result != null ? safeStringify(item.result) : "";

  const hasError = error.length > 0;
  const hasArguments = argumentsText.length > 0;
  const hasResult = resultText.length > 0;

  const detail =
    hasError || hasArguments || hasResult ? (
      <div className="mcp-tool__stack">
        {hasError ? <Block label="error" tone="error" value={error} /> : null}
        {hasArguments ? <Block label="arguments" value={argumentsText} /> : null}
        {hasResult ? <Block label="result" value={resultText} /> : null}
      </div>
    ) : undefined;

  return (
    <ToolRow
      icon="plug"
      verb="Called"
      label={`${server}.${tool}`}
      status={status}
      meta={statusLabel}
      detail={detail}
    />
  );
}
