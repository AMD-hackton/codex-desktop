import type { ReactElement } from "react";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { ToolRow } from "./ToolRow";
import "./web-search-card.css";

type WebSearchItem = Extract<ThreadItem, { type: "webSearch" }>;
type SearchResult = { title: string; url: string };

const MAX_LABEL_CHARS = 160;
const MAX_RESULT_CHARS = 500;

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
 * Extra lines for the text fallback. Result rows are not part of the checked-in
 * protocol yet, so most payloads only carry the action the model requested;
 * render that verbatim instead of inventing rows.
 */
function actionLines(action: unknown, query: string): string[] {
  const record = asRecord(action);
  if (!record) return [];

  const lines: string[] = [];
  const type = text(record.type);
  const url = text(record.url);
  const pattern = text(record.pattern);

  switch (type) {
    case "search": {
      const actionQuery = text(record.query);
      if (actionQuery && actionQuery !== query) lines.push(`query: ${actionQuery}`);
      if (Array.isArray(record.queries)) {
        for (const entry of record.queries) {
          const value = text(entry);
          if (value && value !== query && !lines.includes(`query: ${value}`)) {
            lines.push(`query: ${value}`);
          }
        }
      }
      break;
    }
    case "openPage":
    case "open_page":
      if (url) lines.push(`page: ${url}`);
      break;
    case "findInPage":
    case "find_in_page":
      if (url) lines.push(`page: ${url}`);
      if (pattern) lines.push(`pattern: ${pattern}`);
      break;
    default:
      break;
  }

  return lines;
}

/**
 * Newer payloads may attach a `results` array. Read it defensively: unknown
 * shapes are skipped rather than rendered, and nothing here is treated as HTML.
 */
function resultsOf(item: WebSearchItem): SearchResult[] {
  const raw = asRecord(item)?.results;
  if (!Array.isArray(raw)) return [];

  const rows: SearchResult[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    if (!record) continue;
    const title = text(record.title) || text(record.name);
    const url = text(record.url) || text(record.href) || text(record.link);
    if (!title && !url) continue;
    rows.push({
      title: clip(title || url, MAX_RESULT_CHARS),
      url: url && url !== title ? clip(url, MAX_RESULT_CHARS) : "",
    });
  }
  return rows;
}

export function WebSearchCard({ item }: { item: WebSearchItem }): ReactElement {
  const query = queryOf(item);
  const label = query ? clip(oneLine(query), MAX_LABEL_CHARS) : "web search";
  const results = resultsOf(item);
  const rawText = [query.trim(), ...actionLines(item?.action, query.trim())]
    .filter((line) => line.length > 0)
    .join("\n");

  const detail =
    results.length > 0 ? (
      <div className="web-search__list">
        {results.map((row, index) => (
          <div key={`${row.url}-${index}`} className="web-search__result">
            <span className="web-search__title">{row.title}</span>
            {row.url ? <span className="web-search__url">{row.url}</span> : null}
          </div>
        ))}
      </div>
    ) : rawText ? (
      <pre>{rawText}</pre>
    ) : undefined;

  return <ToolRow icon="globe" verb="Searched" label={label} detail={detail} />;
}
