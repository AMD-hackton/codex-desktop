import type { ReactElement } from "react";
import type { DocumentCardEntry } from "../../lib/format/documentFiles";
import { Icon } from "../icons";
import "./document-card.css";

/**
 * Color-coded document card for PDF, Excel, Docs, and PPT files referenced in
 * assistant messages. Clicking anywhere on the card opens the file in the
 * split-view in-app preview sidebar.
 */
export function DocumentCard({
  entry,
  cwd,
}: {
  entry: DocumentCardEntry;
  cwd?: string | null;
}): ReactElement {
  const handlePreview = () => {
    const trimmedCwd = typeof cwd === "string" ? cwd.trim() : "";
    window.dispatchEvent(
      new CustomEvent("codex:open-file", {
        detail: {
          path: entry.path,
          ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
        },
      }),
    );
  };

  return (
    <button
      type="button"
      className="doc-card"
      data-doc-kind={entry.kind}
      data-doc-path={entry.path}
      aria-label={`Preview ${entry.fileName}`}
      title={`Preview ${entry.path}`}
      onClick={handlePreview}
    >
      <span className="doc-card__plate" aria-hidden="true">
        <Icon name="file" size={16} />
        <span className="doc-card__ext">{entry.ext}</span>
      </span>
      <span className="doc-card__body">
        <span className="doc-card__name" dir="auto">
          {entry.fileName}
        </span>
        <span className="doc-card__meta">
          <span className="doc-card__type">{entry.label}</span>
          {entry.directory ? (
            <span className="doc-card__dir"> · {entry.directory}</span>
          ) : null}
        </span>
      </span>
      <span className="doc-card__preview-icon" aria-hidden="true">
        <Icon name="eye" size={14} />
      </span>
    </button>
  );
}

/**
 * Responsive grid of color-coded document cards rendered below an assistant
 * message whenever the message references supported document files.
 */
export function DocumentCardList({
  entries,
  cwd,
}: {
  entries: DocumentCardEntry[];
  cwd?: string | null;
}): ReactElement | null {
  if (entries.length === 0) return null;

  return (
    <div className="doc-card-list" role="region" aria-label="Document files">
      {entries.map((entry) => (
        <DocumentCard key={entry.path} entry={entry} cwd={cwd} />
      ))}
    </div>
  );
}
