import type { ReactElement } from "react";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { ToolRow } from "./ToolRow";
import "./web-search-card.css";

type WebSearchItem = Extract<ThreadItem, { type: "webSearch" }>;
type DetailLine = { prefix?: string; text: string; url?: string };

const MAX_LABEL_CHARS = 160;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** Protocol payloads arrive as `any`; read them through this guard only. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function clip(value: string, limit: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= limit) return trimmed;
  return `${trimmed.slice(0, limit - 1).trimEnd()}…`;
}

/** Row labels must stay on one line; collapse any embedded whitespace runs. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function safeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function queryOf(item: WebSearchItem): string {
  const direct = text(item?.query);
  if (direct.trim().length > 0) return direct;

  const action = asRecord(item?.action);
  if (!action) return "";

  const actionQuery = text(action.query);
  if (actionQuery.trim().length > 0) return actionQuery;

  if (Array.isArray(action.queries)) {
    for (const entry of action.queries) {
      const value = text(entry);
      if (value.trim().length > 0) return value;
    }
  }

  return text(action.url) || text(action.pattern);
}

/**
 * Extra lines for the action the model requested. Valid http(s) URLs from
 * `openPage` and `findInPage` become external links; everything else renders
 * as plain text.
 */
function actionLines(action: unknown, query: string): DetailLine[] {
  const record = asRecord(action);
  if (!record) return [];

  const lines: DetailLine[] = [];
  const type = text(record.type);
  const url = text(record.url);
  const pattern = text(record.pattern);

  switch (type) {
    case "search": {
      const actionQuery = text(record.query);
      if (actionQuery && actionQuery !== query) {
        lines.push({ prefix: "query: ", text: actionQuery });
      }
      if (Array.isArray(record.queries)) {
        for (const entry of record.queries) {
          const value = text(entry);
          if (
            value &&
            value !== query &&
            !lines.some((line) => line.prefix === "query: " && line.text === value)
          ) {
            lines.push({ prefix: "query: ", text: value });
          }
        }
      }
      break;
    }
    case "openPage":
    case "open_page":
      if (url) {
        const href = safeHttpUrl(url);
        lines.push({ prefix: "page: ", text: url, ...(href ? { url: href } : {}) });
      }
      break;
    case "findInPage":
    case "find_in_page":
      if (url) {
        const href = safeHttpUrl(url);
        lines.push({ prefix: "page: ", text: url, ...(href ? { url: href } : {}) });
      }
      if (pattern) lines.push({ prefix: "pattern: ", text: pattern });
      break;
    default:
      break;
  }

  return lines;
}

export function WebSearchCard({ item }: { item: WebSearchItem }): ReactElement {
  const query = queryOf(item);
  const trimmedQuery = query.trim();
  const label = query ? clip(oneLine(query), MAX_LABEL_CHARS) : "web search";
  const extraLines = actionLines(item?.action, trimmedQuery);
  const queryDuplicatesPage =
    trimmedQuery.length > 0 &&
    extraLines.some((line) => line.prefix === "page: " && line.text.trim() === trimmedQuery);

  const lines: DetailLine[] = [];
  if (trimmedQuery && !queryDuplicatesPage) {
    const queryHref = safeHttpUrl(trimmedQuery);
    lines.push({
      text: trimmedQuery,
      ...(queryHref ? { url: queryHref } : {}),
    });
  }
  lines.push(...extraLines);

  const detail =
    lines.length > 0 ? (
      <div className="web-search__detail">
        {lines.map((line, index) => (
          <div key={index} className="web-search__line">
            {line.prefix ? <span>{line.prefix}</span> : null}
            {line.url ? (
              <a
                className="web-search__link"
                href={line.url}
                target="_blank"
                rel="noopener noreferrer"
              >
                {line.text}
              </a>
            ) : (
              line.text
            )}
          </div>
        ))}
      </div>
    ) : undefined;

  return <ToolRow icon="globe" verb="Searched" label={label} detail={detail} />;
}
