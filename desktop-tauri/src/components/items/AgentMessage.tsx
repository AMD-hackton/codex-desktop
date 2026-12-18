import { memo, useMemo } from "react";
import { extractDocumentPathsFromMarkdown } from "../../lib/format/documentFiles";
import { renderMarkdownWithMeta } from "../../lib/format/markdown";
import type { MemoryCitation } from "../../lib/protocol/v2/MemoryCitation";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { ChatCodeBlock } from "./ChatCodeBlock";
import { DocumentCardList } from "./DocumentCard";
import "./agent-message.css";

const renderChatCodeBlock = (code: string, language: string, key: string) => (
  <ChatCodeBlock key={key} code={code} language={language} />
);

/**
 * One line per cited file range, then one line for referenced threads. Protocol
 * arrays are treated as optional because partial payloads reach the UI while a
 * turn is streaming.
 */
function describeCitation(citation: MemoryCitation): string {
  const entries = Array.isArray(citation.entries) ? citation.entries : [];
  const parts: string[] = [];

  for (const entry of entries) {
    if (!entry || typeof entry.path !== "string") continue;
    const start = typeof entry.lineStart === "number" ? entry.lineStart : 0;
    const end = typeof entry.lineEnd === "number" ? entry.lineEnd : start;
    const range = `${entry.path}:${start}-${end}`;
    parts.push(
      typeof entry.note === "string" && entry.note.length > 0
        ? `${range} (${entry.note})`
        : range,
    );
  }

  const threadIds = Array.isArray(citation.threadIds)
    ? citation.threadIds.filter((id): id is string => typeof id === "string")
    : [];
  if (threadIds.length > 0) parts.push(`threads: ${threadIds.join(", ")}`);

  return parts.join(" · ");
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
  const citationText = citation ? describeCitation(citation) : "";
  const hasText = text.trim().length > 0;
  const docCards = useMemo(() => extractDocumentPathsFromMarkdown(text), [text]);
  const { nodes, trailingBlock } = useMemo(
    () => renderMarkdownWithMeta(text, { renderCodeBlock: renderChatCodeBlock }),
    [text],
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

      {citationText ? (
        <div className="agent-message__citation">{citationText}</div>
      ) : null}
    </div>
  );
});
