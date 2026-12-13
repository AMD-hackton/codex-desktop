import { useMemo } from "react";
import type { ReactElement } from "react";
import { stripAnsi } from "../../lib/format/ansi";
import type { FunctionCallOutputBody } from "../../lib/protocol/FunctionCallOutputBody";
import type { ThreadItem as GeneratedThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { ToolRow } from "./ToolRow";
import "./tool-output-block.css";

/**
 * The checked-in v2 union predates the Rust `ThreadItem::FunctionCallOutput`
 * variant. Append a structurally identical member until the protocol types are
 * regenerated; the fallback disappears automatically once the variant exists.
 */
export type FallbackFunctionCallOutput = {
  type: "functionCallOutput";
  id: string;
  name: string;
  namespace: string | null;
  output: FunctionCallOutputBody;
};

export type ThreadItemWithFallback = [Extract<GeneratedThreadItem, { type: "functionCallOutput" }>] extends [
  never,
]
  ? GeneratedThreadItem | FallbackFunctionCallOutput
  : GeneratedThreadItem;

type ToolOutputItem = Extract<ThreadItemWithFallback, { type: "functionCallOutput" }>;

const MAX_OUTPUT_CHARS = 200_000;
const MAX_LABEL_CHARS = 160;

function placeholderForType(type: string | undefined): string {
  switch (type) {
    case "input_image":
    case "inputImage":
      return "[image]";
    case "input_audio":
    case "inputAudio":
      return "[audio]";
    case "encrypted_content":
    case "encryptedContent":
      return "[encrypted content]";
    default:
      return type ? `[${type}]` : "[content]";
  }
}

function normalizeOutput(output: FunctionCallOutputBody | undefined | null): string {
  if (typeof output === "string") return stripAnsi(output);
  if (!Array.isArray(output)) {
    return output === undefined || output === null ? "" : "[unsupported output]";
  }
  return output
    .map((part) => {
      if (typeof part !== "object" || part === null) return "";
      const record = part as { text?: unknown; type?: unknown };
      if (typeof record.text === "string") return stripAnsi(record.text);
      return placeholderForType(typeof record.type === "string" ? record.type : undefined);
    })
    .filter((part) => part.length > 0)
    .join("\n");
}

/** Never split a surrogate pair when truncating. */
function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function firstLine(text: string): string {
  const newline = text.search(/[\r\n]/);
  const line = newline === -1 ? text : text.slice(0, newline);
  return line.trim();
}

/** The row label is the first line of the output, clipped so the DOM stays small. */
function labelFor(output: string): string {
  const line = firstLine(output);
  if (line.length === 0) return "tool output";
  if (line.length <= MAX_LABEL_CHARS) return line;
  return `${truncate(line, MAX_LABEL_CHARS - 1).trimEnd()}…`;
}

export function ToolOutputBlock({ item }: { item: ToolOutputItem }): ReactElement {
  const output = useMemo(() => normalizeOutput(item?.output), [item?.output]);
  const truncated = output.length > MAX_OUTPUT_CHARS;
  const visible = truncated ? truncate(output, MAX_OUTPUT_CHARS) : output;

  // The element tree is cheap; ToolRow only mounts it while the row is open, so
  // a large output never reaches the DOM until the user asks for it.
  const detail =
    output.length > 0 ? (
      <>
        <pre>{visible}</pre>
        {truncated ? (
          <div className="tool-output__note">
            Truncated: showing {MAX_OUTPUT_CHARS} of {output.length} characters.
          </div>
        ) : null}
      </>
    ) : undefined;

  return (
    <ToolRow
      icon="terminal"
      verb="Output"
      label={labelFor(output)}
      mono
      detail={detail}
    />
  );
}
