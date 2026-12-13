import type { ReactElement } from "react";
import type { FileUpdateChange } from "../../lib/protocol/v2/FileUpdateChange";
import type { PatchApplyStatus } from "../../lib/protocol/v2/PatchApplyStatus";
import type { PatchChangeKind } from "../../lib/protocol/v2/PatchChangeKind";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { ToolRow } from "./ToolRow";
import "./file-change-card.css";

type FileChangeItem = Extract<ThreadItem, { type: "fileChange" }>;

function symbolFor(kind: PatchChangeKind | null | undefined): string {
  switch (kind?.type) {
    case "add":
      return "+";
    case "delete":
      return "-";
    default:
      return "~";
  }
}

/** Data attribute for a path line: added, deleted, or modified. */
function kindFor(kind: PatchChangeKind | null | undefined): string {
  switch (kind?.type) {
    case "add":
      return "add";
    case "delete":
      return "delete";
    default:
      return "update";
  }
}

function moveSuffix(kind: PatchChangeKind | null | undefined): string {
  return kind?.type === "update" && kind.move_path ? ` → ${kind.move_path}` : "";
}

type Entry = {
  kind: PatchChangeKind;
  diffs: string[];
};

function isChange(value: unknown): value is FileUpdateChange {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { path?: unknown }).path === "string"
  );
}

/**
 * Merge repeated patches for the same path into a single entry so the row
 * shows one line per file, with every diff kept underneath.
 */
function collect(changes: ReadonlyArray<FileUpdateChange>): Map<string, Entry> {
  const byPath = new Map<string, Entry>();
  for (const change of changes) {
    const existing = byPath.get(change.path);
    const diff = typeof change.diff === "string" ? change.diff : "";
    if (existing) {
      if (diff) existing.diffs.push(diff);
      continue;
    }
    byPath.set(change.path, {
      kind: change.kind,
      diffs: diff ? [diff] : [],
    });
  }
  return byPath;
}

type StatusView = {
  status?: "running" | "ok" | "error";
  meta?: string;
};

/**
 * The protocol only reports a status for the whole patch, not per change, so
 * that is what drives both the row colour and the right-hand meta text.
 */
function statusView(status: PatchApplyStatus | null | undefined): StatusView {
  switch (status) {
    case "inProgress":
      return { status: "running", meta: "in progress" };
    case "failed":
      return { status: "error", meta: "failed" };
    case "declined":
      return { meta: "declined" };
    case "completed":
      return { meta: "completed" };
    default:
      return {};
  }
}

function countLabel(count: number): string {
  return `${count} ${count === 1 ? "file" : "files"}`;
}

function DiffDetail({
  path,
  diffs,
}: {
  path: string;
  diffs: ReadonlyArray<string>;
}): ReactElement {
  return (
    <details className="file-change__diff">
      <summary>diff · {path}</summary>
      {diffs.map((diff, index) => (
        <pre
          // Diffs are immutable strings from the protocol; index is stable.
          key={index}
          className="file-change__pre"
        >
          {diff}
        </pre>
      ))}
    </details>
  );
}

export function FileChangeCard({ item }: { item: FileChangeItem }): ReactElement {
  const changes = Array.isArray(item.changes) ? item.changes.filter(isChange) : [];
  const byPath = collect(changes);
  const paths = [...byPath.keys()].sort((a, b) => a.localeCompare(b));
  const view = statusView(item.status);

  const label =
    paths.length === 0 ? "No file changes" : `${countLabel(paths.length)} ${paths.join(", ")}`;

  const detail =
    paths.length === 0 ? undefined : (
      <div>
        <div>
          {paths.map((path) => {
            const entry = byPath.get(path);
            return (
              <div key={path} className="file-change__path" data-kind={kindFor(entry?.kind)}>
                {symbolFor(entry?.kind)} {path}
                {moveSuffix(entry?.kind)}
              </div>
            );
          })}
        </div>
        {paths.map((path) => {
          const entry = byPath.get(path);
          if (!entry || entry.diffs.length === 0) return null;
          return <DiffDetail key={path} path={path} diffs={entry.diffs} />;
        })}
      </div>
    );

  return (
    <ToolRow
      icon="file-plus"
      verb="Edited"
      label={label}
      status={view.status}
      meta={view.meta}
      detail={detail}
    />
  );
}
