import { useState } from "react";
import type { ReactElement } from "react";
import { Icon } from "../icons";
import type { IconName } from "../icons";
import "./right-panel.css";

export type PanelEntry = {
  id: string;
  title: string;
  detail?: string;
  /** Absolute path, when the entry points at a file on disk. */
  path?: string;
  kind?: "file" | "web" | "image";
};

export type RightPanelProps = {
  outputs: PanelEntry[];
  sources: PanelEntry[];
  onClose(): void;
  onOpen?(entry: PanelEntry): void;
};

/** Rows shown before a list offers "View all". */
const PREVIEW_LIMIT = 6;

function safeList(entries: PanelEntry[] | undefined): PanelEntry[] {
  return Array.isArray(entries)
    ? entries.filter(
        (entry): entry is PanelEntry => typeof entry === "object" && entry !== null,
      )
    : [];
}

function titleOf(entry: PanelEntry): string {
  const value = typeof entry.title === "string" ? entry.title.trim() : "";
  return value.length > 0 ? value : "Untitled";
}

function detailOf(entry: PanelEntry): string {
  return typeof entry.detail === "string" ? entry.detail.trim() : "";
}

function iconFor(entry: PanelEntry, fallback: "file" | "globe"): IconName {
  switch (entry.kind) {
    case "file":
      return "file";
    case "web":
      return "globe";
    case "image":
      return "image";
    default:
      return fallback;
  }
}

type PanelRowProps = {
  entry: PanelEntry;
  fallbackIcon: "file" | "globe";
  onOpen?: (entry: PanelEntry) => void;
};

function PanelRow({ entry, fallbackIcon, onOpen }: PanelRowProps): ReactElement {
  const title = titleOf(entry);
  const detail = detailOf(entry);

  const body = (
    <>
      <span className="right-panel-icon-plate">
        <Icon name={iconFor(entry, fallbackIcon)} size={14} />
      </span>
      <span className="right-panel-row-text">
        <span className="right-panel-row-title">{title}</span>
        {detail ? <span className="right-panel-row-detail">{detail}</span> : null}
      </span>
    </>
  );

  if (!onOpen) {
    return <div className="right-panel-row">{body}</div>;
  }

  return (
    <button
      type="button"
      className="right-panel-row right-panel-row-button"
      title={title}
      onClick={() => onOpen(entry)}
    >
      {body}
    </button>
  );
}

type PanelListProps = {
  entries: PanelEntry[];
  expanded: boolean;
  fallbackIcon: "file" | "globe";
  onOpen?: (entry: PanelEntry) => void;
};

function PanelList({ entries, expanded, fallbackIcon, onOpen }: PanelListProps): ReactElement {
  const visible = expanded ? entries : entries.slice(0, PREVIEW_LIMIT);

  return (
    <div className="right-panel-list">
      {visible.map((entry, index) => (
        <PanelRow
          key={`${entry.id}-${index}`}
          entry={entry}
          fallbackIcon={fallbackIcon}
          onOpen={onOpen}
        />
      ))}
    </div>
  );
}

export function RightPanel({
  outputs,
  sources,
  onClose,
  onOpen,
}: RightPanelProps): ReactElement {
  const outputList = safeList(outputs);
  const sourceList = safeList(sources);

  const [outputsExpanded, setOutputsExpanded] = useState(false);
  const [sourcesExpanded, setSourcesExpanded] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(true);

  return (
    <aside className="right-panel" aria-label="Outputs and sources">
      <div className="right-panel-header">
        <h2 className="right-panel-title">Outputs · {outputList.length}</h2>
        <button
          type="button"
          className="right-panel-close"
          aria-label="Close panel"
          title="Close panel"
          onClick={onClose}
        >
          <Icon name="x" size={14} />
        </button>
      </div>

      <div className="right-panel-body">
        {outputList.length === 0 ? (
          <p className="right-panel-empty">No outputs yet</p>
        ) : (
          <>
            <PanelList
              entries={outputList}
              expanded={outputsExpanded}
              fallbackIcon="file"
              onOpen={onOpen}
            />
            {outputList.length > PREVIEW_LIMIT ? (
              <button
                type="button"
                className="right-panel-view-all"
                aria-expanded={outputsExpanded}
                onClick={() => setOutputsExpanded((value) => !value)}
              >
                {outputsExpanded ? "Show less" : `Show all (${outputList.length})`}
              </button>
            ) : null}
          </>
        )}

        <section className="right-panel-section">
          <button
            type="button"
            className="right-panel-section-toggle"
            aria-expanded={sourcesOpen}
            aria-controls="right-panel-sources"
            onClick={() => setSourcesOpen((open) => !open)}
          >
            <span className="right-panel-section-chevron">
              <Icon name={sourcesOpen ? "chevron-down" : "chevron-right"} size={12} />
            </span>
            <span className="right-panel-section-title">Sources</span>
            <span className="right-panel-section-count">{sourceList.length}</span>
          </button>

          {sourcesOpen ? (
            <div id="right-panel-sources">
              {sourceList.length === 0 ? (
                <p className="right-panel-empty">No sources yet</p>
              ) : (
                <>
                  <PanelList
                    entries={sourceList}
                    expanded={sourcesExpanded}
                    fallbackIcon="globe"
                    onOpen={onOpen}
                  />
                  {sourceList.length > PREVIEW_LIMIT ? (
                    <button
                      type="button"
                      className="right-panel-view-all"
                      aria-expanded={sourcesExpanded}
                      onClick={() => setSourcesExpanded((value) => !value)}
                    >
                      {sourcesExpanded ? "Show less" : `Show all (${sourceList.length})`}
                    </button>
                  ) : null}
                </>
              )}
            </div>
          ) : null}
        </section>
      </div>
    </aside>
  );
}
