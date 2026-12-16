import { useMemo } from "react";
import type { ReactElement, ReactNode } from "react";
import { stripAnsi } from "../../lib/format/ansi";
import { formatDurationAlways } from "../../lib/format/duration";
import { shortenPath } from "../../lib/format/paths";
import { stripControlChars } from "../../lib/format/safeText";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { ToolRow } from "./ToolRow";
import "./command-card.css";

type CommandExecutionItem = Extract<ThreadItem, { type: "commandExecution" }>;
type RowStatus = "running" | "ok" | "error";

const MAX_OUTPUT_CHARS = 200_000;
const COLLAPSE_OUTPUT_CHARS = 4_000;
const CWD_DISPLAY_CHARS = 64;
const STDIN_PREVIEW_CHARS = 120;

function safeString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null) return "";
  try {
    return String(value);
  } catch {
    return "";
  }
}

/**
 * The generated protocol says `command` is a string, but older payloads sent
 * the argv array directly. Accept either shape and never render `[object Object]`.
 */
function commandText(command: unknown): string {
  if (typeof command === "string") return command;
  if (!Array.isArray(command)) return "";
  return command
    .map((part) => (part === null || part === undefined ? "" : safeString(part)))
    .filter((part) => part.length > 0)
    .join(" ");
}

function outputText(output: unknown): string {
  return typeof output === "string" ? output : "";
}

function formatStdinEntry(raw: string): string {
  const cleaned = stripControlChars(raw).replace(/\r?\n/g, " ↵ ").trim();
  return cleaned.length > 0 ? cleaned : "↵";
}

function terminalInteractionsOf(item: CommandExecutionItem): string[] {
  const raw = (item as { terminalInteractions?: unknown })?.terminalInteractions;
  if (!Array.isArray(raw)) return [];
  const entries: string[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      entries.push(formatStdinEntry(entry));
    } else if (entry && typeof entry === "object") {
      const stdin = (entry as { stdin?: unknown }).stdin;
      if (typeof stdin === "string") {
        entries.push(formatStdinEntry(stdin));
      }
    }
  }
  return entries;
}

function durationOf(item: CommandExecutionItem): number | null {
  return typeof item.durationMs === "number" && Number.isFinite(item.durationMs)
    ? item.durationMs
    : null;
}

function exitCodeOf(item: CommandExecutionItem): number | null {
  return typeof item.exitCode === "number" && Number.isFinite(item.exitCode)
    ? item.exitCode
    : null;
}

/**
 * A live command reads as running; a finished command with a non-zero exit (or
 * a failed apply) reads as an error. `declined` is neutral: the user said no,
 * nothing went wrong.
 */
function deriveStatus(item: CommandExecutionItem): RowStatus | undefined {
  if (item.status === "inProgress") return "running";
  const exitCode = exitCodeOf(item);
  if (exitCode !== null && exitCode !== 0) return "error";
  if (item.status === "failed") return "error";
  if (item.status === "completed") return "ok";
  return undefined;
}

/** Right-aligned meta: `exit N · 1.2s`, or just `1.2s` while in flight. */
function deriveMeta(item: CommandExecutionItem, interactionCount: number): string {
  const parts: string[] = [];
  const exitCode = exitCodeOf(item);

  if (exitCode !== null) {
    parts.push(`exit ${exitCode}`);
  } else if (item.status === "declined") {
    parts.push("declined");
  }

  if (interactionCount > 0) {
    parts.push(`stdin · ${interactionCount}`);
  }

  const durationMs = durationOf(item);
  if (durationMs !== null) parts.push(formatDurationAlways(durationMs));

  return parts.join(" · ");
}

function truncateOutput(output: string): { text: string; truncated: boolean } {
  if (output.length <= MAX_OUTPUT_CHARS) return { text: output, truncated: false };
  // Never cut between the two halves of a surrogate pair.
  let end = MAX_OUTPUT_CHARS;
  const last = output.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: output.slice(0, end), truncated: true };
}

/**
 * One command execution as a single compact transcript line: `Ran <command>`
 * with an exit/duration meta, expanding to the untruncated command, its cwd and
 * the aggregated output. Large outputs start collapsed so the transcript never
 * mounts hundreds of kilobytes of text by default.
 */
export function CommandCard({ item }: { item: CommandExecutionItem }): ReactElement {
  const command = commandText(item.command);
  const cwd = typeof item.cwd === "string" ? item.cwd : "";
  const interactions = useMemo(() => terminalInteractionsOf(item), [item]);
  const stdinPreview = useMemo(() => {
    const joined = interactions.join(" | ");
    if (joined.length <= STDIN_PREVIEW_CHARS) return joined;
    // Never cut between the two halves of a surrogate pair.
    let end = STDIN_PREVIEW_CHARS - 1;
    const last = joined.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    return `${joined.slice(0, end)}…`;
  }, [interactions]);
  const output = useMemo(
    () => stripAnsi(outputText(item.aggregatedOutput)),
    [item.aggregatedOutput],
  );
  const { text: visibleOutput, truncated } = useMemo(
    () => truncateOutput(output),
    [output],
  );

  const hasDetail = output.length > 0 || interactions.length > 0;

  const detail: ReactNode = hasDetail ? (
    <>
      <pre>{command || "command"}</pre>
      {cwd ? (
        <div className="command-card__cwd" title={cwd}>
          cwd {shortenPath(cwd, CWD_DISPLAY_CHARS)}
        </div>
      ) : null}
      {interactions.length > 0 ? (
        <div className="command-card__cwd" title={interactions.join("\n")}>
          stdin ({interactions.length}): {stdinPreview}
        </div>
      ) : null}
      {output.length > 0 ? (
        <pre className="command-card__output">{visibleOutput}</pre>
      ) : null}
      {truncated ? (
        <div className="command-card__note">
          Output truncated to {MAX_OUTPUT_CHARS} characters.
        </div>
      ) : null}
    </>
  ) : undefined;

  return (
    <ToolRow
      // A command mounts empty while it runs. Remount as the output crosses
      // each threshold so ToolRow re-seeds `defaultOpen`: otherwise a log that
      // streams past the collapse limit would stay mounted and expanded.
      key={
        !hasDetail
          ? "pending"
          : output.length > COLLAPSE_OUTPUT_CHARS
            ? "large"
            : "small"
      }
      icon="terminal"
      verb="Ran"
      label={command || "command"}
      mono
      status={deriveStatus(item)}
      meta={deriveMeta(item, interactions.length)}
      detail={detail}
      defaultOpen={hasDetail && output.length <= COLLAPSE_OUTPUT_CHARS}
    />
  );
}
