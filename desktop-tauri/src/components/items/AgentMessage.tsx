import { Fragment, memo, useMemo, type ReactElement } from "react";
import {
  decodeFileUrl,
  extractDocumentPathsFromMarkdown,
} from "../../lib/format/documentFiles";
import { renderMarkdownWithMeta } from "../../lib/format/markdown";
import type { MemoryCitation } from "../../lib/protocol/v2/MemoryCitation";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { ChatCodeBlock } from "./ChatCodeBlock";
import { DocumentCardList } from "./DocumentCard";
import "./agent-message.css";

const renderChatCodeBlock = (code: string, language: string, key: string) => (
  <ChatCodeBlock key={key} code={code} language={language} />
);

const CONTROL_CHAR_ANY_RE = /[\u0000-\u001f\u007f-\u009f]/;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

function citationOpenPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || CONTROL_CHAR_ANY_RE.test(trimmed)) return null;
  const candidate = /^file:/i.test(trimmed) ? decodeFileUrl(trimmed) : trimmed;
  if (!candidate) return null;
  if (
    candidate.startsWith("//") ||
    candidate.startsWith("/\\") ||
    candidate.startsWith("\\\\") ||
    candidate.split(/[\\/]/).includes("..")
  ) {
    return null;
  }
  if (/^file:/i.test(trimmed)) {
    return candidate;
  }
  if (URI_SCHEME_RE.test(candidate) && !WINDOWS_DRIVE_RE.test(candidate)) {
    return null;
  }
  return candidate;
}

/**
 * Renders cited file ranges as clickable buttons that open the referenced file,
 * followed by referenced thread ids. Protocol arrays are treated as optional
 * because partial payloads reach the UI while a turn is streaming.
 */
function renderCitation(
  citation: MemoryCitation,
  cwd?: string | null,
): ReactElement[] {
  const entries = Array.isArray(citation.entries) ? citation.entries : [];
  const trimmedCwd = typeof cwd === "string" ? cwd.trim() : "";
  const items: ReactElement[] = [];

  entries.forEach((entry, index) => {
    if (!entry || typeof entry.path !== "string") return;
    const start = typeof entry.lineStart === "number" ? entry.lineStart : 0;
    const end = typeof entry.lineEnd === "number" ? entry.lineEnd : start;
    const range = `${entry.path}:${start}-${end}`;
    const note =
      typeof entry.note === "string" && entry.note.length > 0
        ? ` (${entry.note})`
        : "";
    const openPath = citationOpenPath(entry.path);
    items.push(
      <span key={`entry-${index}`}>
        {openPath ? (
          <button
            type="button"
            className="agent-message__citation-link"
            title={`Open ${openPath}`}
            onClick={() => {
              window.dispatchEvent(
                new CustomEvent("codex:open-file", {
                  detail: {
                    path: openPath,
                    edit: false,
                    ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
                  },
                }),
              );
            }}
          >
            {range}
          </button>
        ) : (
          range
        )}
        {note}
      </span>,
    );
  });

  const threadIds = Array.isArray(citation.threadIds)
    ? citation.threadIds.filter((id): id is string => typeof id === "string")
    : [];
  if (threadIds.length > 0) {
    items.push(<span key="threads">{`threads: ${threadIds.join(", ")}`}</span>);
  }

  return items;
}

export const AgentMessage = memo(function AgentMessage({
  item,
  streaming,
  cwd,
}: {
  item: Extract<ThreadItem, { type: "agentMessage" }>;
  streaming?: boolean;
  cwd?: string | null;
}) {
  const text = typeof item.text === "string" ? item.text : "";
  const citation = item.memoryCitation;
  const citationItems = citation ? renderCitation(citation, cwd) : [];
  const hasText = text.trim().length > 0;
  const docCards = useMemo(() => extractDocumentPathsFromMarkdown(text), [text]);
  const { nodes, trailingBlock } = useMemo(
    () =>
      renderMarkdownWithMeta(text, {
        renderCodeBlock: renderChatCodeBlock,
        cwd,
      }),
    [text, cwd],
  );

  return (
    <div className={`agent-message${streaming ? " agent-message--streaming" : ""}`}>
      <div className="md">
        {nodes}
        {streaming && (!hasText || trailingBlock) ? (
          <span className="agent-message__cursor" aria-hidden="true" />
        ) : null}
      </div>

      <DocumentCardList entries={docCards} cwd={cwd} />

      {citationItems.length > 0 ? (
        <div className="agent-message__citation">
          {citationItems.map((node, index) => (
            <Fragment key={node.key ?? index}>
              {index > 0 ? " · " : null}
              {node}
            </Fragment>
          ))}
        </div>
      ) : null}
    </div>
  );
});
