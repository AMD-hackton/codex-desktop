import { useId, useState } from "react";
import type { ReactElement } from "react";
import { openExternalUrl } from "../../lib/api/browserWebview";
import { classifyDocumentKind } from "../../lib/format/documentFiles";
import { Icon } from "../icons";
import type { IconName } from "../icons";
import "./right-panel.css";

export type PanelEntry = {
  id: string;
  title: string;
  detail?: string;
  /** Absolute path, when the entry points at a file on disk. */
  path?: string;
  /** External `http://` or `https://` URL, when the entry points at a web source. */
  url?: string;
  kind?: "file" | "web" | "image";
};

export type RightPanelProps = {
  outputs: PanelEntry[];
  sources: PanelEntry[];
  onClose(): void;
  onOpen?(entry: PanelEntry): void;
  onPreview?(entry: PanelEntry): void;
  onOpenUrl?(url: string): void;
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

function validateHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function openValidatedUrl(url: string, onOpenUrl?: (url: string) => void): void {
  if (onOpenUrl) {
    onOpenUrl(url);
    return;
  }
  const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  void openExternalUrl(url).catch(() => {
    if (!inTauri && typeof window !== "undefined" && typeof window.open === "function") {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  });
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
  onPreview?: (entry: PanelEntry) => void;
  onOpenUrl?: (url: string) => void;
};

function PanelRow({
  entry,
  fallbackIcon,
  onOpen,
  onPreview,
  onOpenUrl,
}: PanelRowProps): ReactElement {
  const title = titleOf(entry);
  const detail = detailOf(entry);
  const safePath =
    typeof entry.path === "string" && entry.path.trim().length > 0
      ? entry.path.trim()
      : null;
  const safeUrl = validateHttpUrl(entry.url);
  const tooltip =
    safePath ||
    safeUrl ||
    (detail && detail !== title ? `${title} — ${detail}` : title);
  const docKind =
    entry.kind !== "web" && entry.kind !== "image"
      ? classifyDocumentKind(entry.path || title)
      : null;

  const body = (
    <>
      <span className="right-panel-icon-plate" data-doc-kind={docKind?.kind}>
        <Icon name={iconFor(entry, fallbackIcon)} size={14} />
      </span>
      <span className="right-panel-row-text">
        <span className="right-panel-row-title">{title}</span>
        {detail ? <span className="right-panel-row-detail">{detail}</span> : null}
      </span>
    </>
  );

  const canOpenFile = Boolean(onOpen && safePath);
  if (canOpenFile && onOpen) {
    return (
      <div className="right-panel-row-group">
        <button
          type="button"
          className="right-panel-row right-panel-row-button"
          title={tooltip}
          onClick={() => onOpen(entry)}
        >
          {body}
        </button>
        {onPreview ? (
          <button
            type="button"
            className="right-panel-row-preview"
            aria-label={`Preview ${title}`}
            title={`Preview ${title}`}
            onClick={() => onPreview(entry)}
          >
            <Icon name="eye" size={14} />
          </button>
        ) : null}
      </div>
    );
  }

  if (safeUrl) {
    return (
      <button
        type="button"
        className="right-panel-row right-panel-row-button"
        title={tooltip}
        onClick={() => openValidatedUrl(safeUrl, onOpenUrl)}
      >
        {body}
      </button>
    );
  }

  return (
    <div className="right-panel-row" title={tooltip}>
      {body}
    </div>
  );
}

type PanelListProps = {
  id: string;
  entries: PanelEntry[];
  expanded: boolean;
  fallbackIcon: "file" | "globe";
  onOpen?: (entry: PanelEntry) => void;
  onPreview?: (entry: PanelEntry) => void;
  onOpenUrl?: (url: string) => void;
};

function PanelList({
  id,
  entries,
  expanded,
  fallbackIcon,
  onOpen,
  onPreview,
  onOpenUrl,
}: PanelListProps): ReactElement {
  const visible = expanded ? entries : entries.slice(0, PREVIEW_LIMIT);

  return (
    <div id={id} className="right-panel-list">
      {visible.map((entry, index) => (
        <PanelRow
          key={`${entry.id}-${index}`}
          entry={entry}
          fallbackIcon={fallbackIcon}
          onOpen={onOpen}
          onPreview={onPreview}
          onOpenUrl={onOpenUrl}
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
  onPreview,
  onOpenUrl,
}: RightPanelProps): ReactElement {
  const outputList = safeList(outputs);
  const sourceList = safeList(sources);

  const [outputsExpanded, setOutputsExpanded] = useState(false);
  const [sourcesExpanded, setSourcesExpanded] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(true);

  const outputsListId = useId();
  const sourcesId = useId();
  const sourcesListId = useId();
  const sourcesHeadingId = useId();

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
              id={outputsListId}
              entries={outputList}
              expanded={outputsExpanded}
              fallbackIcon="file"
              onOpen={onOpen}
              onPreview={onPreview}
              onOpenUrl={onOpenUrl}
            />
            {outputList.length > PREVIEW_LIMIT ? (
              <button
                type="button"
                className="right-panel-view-all"
                aria-expanded={outputsExpanded}
                aria-controls={outputsListId}
                aria-label={
                  outputsExpanded
                    ? "Show less outputs"
                    : `Show all ${outputList.length} outputs`
                }
                onClick={() => setOutputsExpanded((value) => !value)}
              >
                {outputsExpanded ? "Show less" : `Show all (${outputList.length})`}
              </button>
            ) : null}
          </>
        )}

        <section className="right-panel-section" aria-labelledby={sourcesHeadingId}>
          <h3 id={sourcesHeadingId} className="right-panel-section-heading">
            <button
              type="button"
              className="right-panel-section-toggle"
              aria-expanded={sourcesOpen}
              aria-controls={sourcesOpen ? sourcesId : undefined}
              onClick={() => setSourcesOpen((open) => !open)}
            >
              <span className="right-panel-section-chevron">
                <Icon name={sourcesOpen ? "chevron-down" : "chevron-right"} size={12} />
              </span>
              <span className="right-panel-section-title">Sources</span>{" "}
              <span className="right-panel-section-count">{sourceList.length}</span>
            </button>
          </h3>

          {sourcesOpen ? (
            <div id={sourcesId} className="right-panel-section-body">
              {sourceList.length === 0 ? (
                <p className="right-panel-empty">No sources yet</p>
              ) : (
                <>
                  <PanelList
                    id={sourcesListId}
                    entries={sourceList}
                    expanded={sourcesExpanded}
                    fallbackIcon="globe"
                    onOpen={onOpen}
                    onPreview={onPreview}
                    onOpenUrl={onOpenUrl}
                  />
                  {sourceList.length > PREVIEW_LIMIT ? (
                    <button
                      type="button"
                      className="right-panel-view-all"
                      aria-expanded={sourcesExpanded}
                      aria-controls={sourcesListId}
                      aria-label={
                        sourcesExpanded
                          ? "Show less sources"
                          : `Show all ${sourceList.length} sources`
                      }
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
