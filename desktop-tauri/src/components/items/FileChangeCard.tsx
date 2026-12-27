import { useMemo, useState, useSyncExternalStore, type ReactElement } from "react";
import { getAppearanceSnapshot, subscribeAppearance } from "../../lib/appearance";
import { parseUnifiedDiff, type DiffLineKind } from "../../lib/preview/diffParser";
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

function workStatusLabel(kind: PatchChangeKind | null | undefined): string {
  switch (kind?.type) {
    case "add":
      return "Added";
    case "delete":
      return "Deleted";
    case "update":
      return kind.move_path?.trim() ? "Moved" : "Updated";
    default:
      return "Updated";
  }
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
      existing.kind = change.kind;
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

function diffSign(kind: DiffLineKind): string {
  switch (kind) {
    case "add":
      return "+";
    case "del":
      return "-";
    case "meta":
      return "\\";
    default:
      return " ";
  }
}

function openChangedFile(path: string, edit: boolean, cwd?: string | null): void {
  const trimmedCwd = typeof cwd === "string" ? cwd.trim() : "";
  window.dispatchEvent(
    new CustomEvent("codex:open-file", {
      detail: { path, edit, cwd: trimmedCwd || undefined },
    }),
  );
}

function DiffDetail({
  path,
  diffs,
  open,
  onToggle,
}: {
  path: string;
  diffs: ReadonlyArray<string>;
  open: boolean;
  onToggle: (nextOpen: boolean) => void;
}): ReactElement {
  const parsedEntries = useMemo(
    () => diffs.map((raw) => ({ raw, parsed: parseUnifiedDiff(raw, path) })),
    [diffs, path],
  );

  let totalAdditions = 0;
  let totalDeletions = 0;
  let hasStructured = false;

  for (const entry of parsedEntries) {
    totalAdditions += entry.parsed.totalAdditions;
    totalDeletions += entry.parsed.totalDeletions;
    if (entry.parsed.files.some((file) => file.hunks.some((hunk) => hunk.lines.length > 0))) {
      hasStructured = true;
    }
  }

  return (
    <details
      className="file-change__diff"
      open={open}
      onToggle={(event) => onToggle(event.currentTarget.open)}
    >
      <summary className="file-change__summary">
        <span className="file-change__summary-label">diff · {path}</span>
        {hasStructured ? (
          <span className="file-change__stats">
            <span className="file-change__stat file-change__stat--add">+{totalAdditions}</span>
            <span className="file-change__stat file-change__stat--del">-{totalDeletions}</span>
          </span>
        ) : null}
      </summary>
      {parsedEntries.map(({ raw, parsed }, index) => {
        const structuredFiles = parsed.files.filter((file) =>
          file.hunks.some((hunk) => hunk.lines.length > 0),
        );
        if (structuredFiles.length === 0) {
          return (
            <pre
              // Diffs are immutable strings from the protocol; index is stable.
              key={index}
              className="file-change__pre"
            >
              {raw}
            </pre>
          );
        }

        return (
          <div key={index} className="file-change__diff-wrap">
            <table className="file-change__diff-table">
              <tbody>
                {structuredFiles.map((file) =>
                  file.hunks.map((hunk, hunkIdx) => (
                    <FragmentBlock
                      key={`${file.key}:${hunkIdx}`}
                      header={hunk.header}
                      lines={hunk.lines}
                    />
                  )),
                )}
              </tbody>
            </table>
            {parsed.truncated ? (
              <div className="file-change__diff-note">
                Diff preview truncated at 25,000 lines.
              </div>
            ) : null}
          </div>
        );
      })}
    </details>
  );
}

function FragmentBlock({
  header,
  lines,
}: {
  header: string;
  lines: ReadonlyArray<{
    kind: DiffLineKind;
    content: string;
    oldLine: number | null;
    newLine: number | null;
  }>;
}): ReactElement {
  return (
    <>
      {header ? (
        <tr className="file-change__diff-hunk">
          <td className="file-change__diff-gutter" colSpan={2} aria-hidden="true">
            …
          </td>
          <td className="file-change__diff-sign" aria-hidden="true" />
          <td className="file-change__diff-code file-change__diff-hunk-header">{header}</td>
        </tr>
      ) : null}
      {lines.map((line, lineIdx) => (
        <tr key={lineIdx} className="file-change__diff-line" data-kind={line.kind}>
          <td className="file-change__diff-gutter" aria-hidden="true">
            {line.oldLine ?? ""}
          </td>
          <td className="file-change__diff-gutter" aria-hidden="true">
            {line.newLine ?? ""}
          </td>
          <td className="file-change__diff-sign" aria-hidden="true">
            {diffSign(line.kind)}
          </td>
          <td className="file-change__diff-code">
            <span className="file-change__diff-text">{line.content}</span>
          </td>
        </tr>
      ))}
    </>
  );
}

export function FileChangeCard({
  item,
  cwd,
}: {
  item: FileChangeItem;
  cwd?: string | null;
}): ReactElement {
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const isWorkMode = appearance.interfaceMode === "work";
  const [expandedDiffs, setExpandedDiffs] = useState<Set<string>>(() => new Set());
  const [workShowDiffs, setWorkShowDiffs] = useState(false);

  const changes = Array.isArray(item.changes) ? item.changes.filter(isChange) : [];
  const byPath = collect(changes);
  const paths = [...byPath.keys()].sort((a, b) => a.localeCompare(b));
  const diffPaths = paths.filter((path) => (byPath.get(path)?.diffs.length ?? 0) > 0);
  const view = statusView(item.status);

  const label =
    paths.length === 0 ? "No file changes" : `${countLabel(paths.length)} ${paths.join(", ")}`;

  const handleToggleDiffPath = (path: string, nextOpen: boolean) => {
    setExpandedDiffs((prev) => {
      if (prev.has(path) === nextOpen) return prev;
      const next = new Set(prev);
      if (nextOpen) next.add(path);
      else next.delete(path);
      return next;
    });
  };

  const handleToggleWorkDiffs = () => {
    if (workShowDiffs) {
      setWorkShowDiffs(false);
      setExpandedDiffs(new Set());
      return;
    }
    setWorkShowDiffs(true);
    setExpandedDiffs(new Set(diffPaths));
  };

  const detail =
    paths.length === 0 ? undefined : (
      <div>
        <div className="file-change__paths">
          {paths.map((path) => {
            const entry = byPath.get(path);
            const isDeleted = entry?.kind?.type === "delete";
            const hasDiff = (entry?.diffs.length ?? 0) > 0;
            const isDiffOpen = expandedDiffs.has(path);
            const movedTo =
              entry?.kind?.type === "update" ? entry.kind.move_path?.trim() : "";
            const openTargetPath = movedTo || path;
            const actionLabel = isWorkMode ? "Preview" : "Open in editor";
            const actionAriaLabel = isWorkMode
              ? `Preview ${openTargetPath}`
              : `Open ${openTargetPath} in editor`;
            return (
              <div key={path} className="file-change__entry">
                <span className="file-change__path" data-kind={kindFor(entry?.kind)}>
                  {isWorkMode ? (
                    <>
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          marginRight: "6px",
                          padding: "1px 6px",
                          border: "1px solid var(--border)",
                          borderRadius: "var(--radius-xs)",
                          background: "var(--bg-inset)",
                          fontSize: "11px",
                          fontWeight: 500,
                          lineHeight: 1.35,
                        }}
                      >
                        {workStatusLabel(entry?.kind)}
                      </span>
                      {movedTo ? `${path} (moved to ${movedTo})` : path}
                    </>
                  ) : (
                    <>
                      {symbolFor(entry?.kind)} {path}
                      {moveSuffix(entry?.kind)}
                    </>
                  )}
                </span>
                {!isDeleted ? (
                  <button
                    type="button"
                    className="file-change__open-btn"
                    aria-label={actionAriaLabel}
                    onClick={() => openChangedFile(openTargetPath, !isWorkMode, cwd)}
                  >
                    {actionLabel}
                  </button>
                ) : hasDiff ? (
                  <button
                    type="button"
                    className="file-change__open-btn"
                    aria-expanded={isDiffOpen}
                    aria-label={isDiffOpen ? `Hide diff for ${path}` : `View diff for ${path}`}
                    onClick={() => handleToggleDiffPath(path, !isDiffOpen)}
                  >
                    {isDiffOpen ? "Hide diff" : "View diff"}
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
        {isWorkMode && diffPaths.length > 0 ? (
          <button
            type="button"
            className="file-change__open-btn file-change__diff-toggle"
            aria-expanded={workShowDiffs}
            onClick={handleToggleWorkDiffs}
          >
            {workShowDiffs ? "Hide diff" : "Show diff"}
          </button>
        ) : null}
        {paths.map((path) => {
          const entry = byPath.get(path);
          if (!entry || entry.diffs.length === 0) return null;
          const isOpen = expandedDiffs.has(path);
          if (isWorkMode && !workShowDiffs && !isOpen) return null;
          return (
            <DiffDetail
              key={path}
              path={path}
              diffs={entry.diffs}
              open={isOpen}
              onToggle={(nextOpen) => handleToggleDiffPath(path, nextOpen)}
            />
          );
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
