import { useEffect, useMemo, useState } from "react";
import type { ReactElement, ReactNode } from "react";

import {
  parseDocx,
  type DocxBlock,
  type DocxParagraphBlock,
  type ParsedDocx,
} from "../../lib/preview/docxParser";
import { Icon } from "../icons";
import "./preview.css";

export type DocxPreviewProps = {
  bytes: Uint8Array;
  fileName?: string;
};

type ParseState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; doc: ParsedDocx };

type RenderGroup =
  | { kind: "list"; ordered: boolean; items: DocxParagraphBlock[] }
  | { kind: "block"; block: DocxBlock };

const SAFE_LINK_RE = /^(https?:\/\/|mailto:)/i;
const SAFE_IMAGE_SRC_RE = /^(blob:|data:image\/)/i;

function isSafeLink(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)) return false;
  return SAFE_LINK_RE.test(trimmed);
}

function isSafeImageSrc(src: string): boolean {
  const trimmed = src.trim();
  return trimmed.length > 0 && SAFE_IMAGE_SRC_RE.test(trimmed);
}

function groupBlocks(blocks: readonly DocxBlock[]): RenderGroup[] {
  const groups: RenderGroup[] = [];
  for (const block of blocks) {
    if (block.kind === "paragraph" && block.listType) {
      const ordered = block.listType === "ordered";
      const prev = groups[groups.length - 1];
      if (prev && prev.kind === "list" && prev.ordered === ordered) {
        prev.items.push(block);
      } else {
        groups.push({ kind: "list", ordered, items: [block] });
      }
    } else {
      groups.push({ kind: "block", block });
    }
  }
  return groups;
}

function renderRuns(paragraph: DocxParagraphBlock, keyPrefix: string): ReactNode {
  if (paragraph.runs.length === 0) return "\u00a0";
  return paragraph.runs.map((run, idx) => {
    const key = `${keyPrefix}-r-${idx}`;
    if (!run.text) return null;

    let node: ReactNode = run.text;
    if (run.code) node = <code key={`${key}-c`}>{node}</code>;
    if (run.bold) node = <strong key={`${key}-b`}>{node}</strong>;
    if (run.italic) node = <em key={`${key}-i`}>{node}</em>;
    if (run.underline) node = <u key={`${key}-u`}>{node}</u>;
    if (run.strikethrough) node = <s key={`${key}-s`}>{node}</s>;

    if (run.href && isSafeLink(run.href)) {
      node = (
        <a key={`${key}-a`} href={run.href.trim()} target="_blank" rel="noreferrer">
          {node}
        </a>
      );
    }

    return node;
  });
}

function renderHeading(level: number, content: ReactNode, key: string): ReactElement {
  const clamped = Math.max(1, Math.min(6, Math.trunc(level)));
  switch (clamped) {
    case 1:
      return <h1 key={key}>{content}</h1>;
    case 2:
      return <h2 key={key}>{content}</h2>;
    case 3:
      return <h3 key={key}>{content}</h3>;
    case 4:
      return <h4 key={key}>{content}</h4>;
    case 5:
      return <h5 key={key}>{content}</h5>;
    default:
      return <h6 key={key}>{content}</h6>;
  }
}

function renderParagraph(block: DocxParagraphBlock, key: string): ReactElement {
  const content = renderRuns(block, key);
  if (block.isTitle) {
    return <h1 key={key}>{content}</h1>;
  }
  if (block.isSubtitle) {
    return (
      <p key={key} className="preview-docx__subtitle">
        {content}
      </p>
    );
  }
  if (block.headingLevel) {
    return renderHeading(block.headingLevel, content, key);
  }
  return <p key={key}>{content}</p>;
}

function renderListGroup(
  group: Extract<RenderGroup, { kind: "list" }>,
  key: string,
): ReactElement {
  const ListTag = group.ordered ? "ol" : "ul";
  return (
    <ListTag key={key}>
      {group.items.map((item, itemIdx) => {
        const level =
          typeof item.listLevel === "number"
            ? Math.max(0, Math.min(3, Math.trunc(item.listLevel)))
            : 0;
        return (
          <li
            key={`${key}-i-${itemIdx}`}
            data-level={level > 0 ? level : undefined}
          >
            {renderRuns(item, `${key}-i-${itemIdx}`)}
          </li>
        );
      })}
    </ListTag>
  );
}

function renderBlock(block: DocxBlock, key: string): ReactNode {
  switch (block.kind) {
    case "paragraph":
      return renderParagraph(block, key);
    case "table":
      return (
        <div key={key} className="preview-docx__table-wrap">
          <table className="preview-docx__table">
            <tbody>
              {block.rows.map((row, rowIdx) => (
                <tr key={`${key}-row-${rowIdx}`}>
                  {row.map((cell, cellIdx) => {
                    const colSpan = cell.colSpan > 1 ? cell.colSpan : undefined;
                    const cellKey = `${key}-c-${rowIdx}-${cellIdx}`;
                    const cellGroups = groupBlocks(cell.paragraphs);
                    const cellImages = (cell.images ?? []).filter((img) =>
                      isSafeImageSrc(img.url),
                    );
                    const hasContent = cellGroups.length > 0 || cellImages.length > 0;
                    return (
                      <td key={cellKey} colSpan={colSpan}>
                        {hasContent ? (
                          <>
                            {cellGroups.map((group, gIdx) =>
                              group.kind === "list"
                                ? renderListGroup(group, `${cellKey}-g-${gIdx}`)
                                : renderBlock(group.block, `${cellKey}-g-${gIdx}`),
                            )}
                            {cellImages.map((img, imgIdx) =>
                              renderBlock(img, `${cellKey}-img-${imgIdx}`),
                            )}
                          </>
                        ) : (
                          "\u00a0"
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "image":
      if (!isSafeImageSrc(block.url)) return null;
      return (
        <figure key={key} className="preview-docx__figure">
          <img
            className="preview-docx__image"
            src={block.url}
            alt={block.alt || "Document image"}
          />
        </figure>
      );
  }
}

export function DocxPreview({ bytes, fileName }: DocxPreviewProps): ReactElement {
  const [state, setState] = useState<ParseState>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    let parsed: ParsedDocx | null = null;
    setState({ status: "loading" });

    Promise.resolve()
      .then(() => parseDocx(bytes))
      .then((doc) => {
        if (cancelled) {
          doc.revokeUrls();
          return;
        }
        parsed = doc;
        setState({ status: "ready", doc });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setState({
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      });

    return () => {
      cancelled = true;
      parsed?.revokeUrls();
    };
  }, [bytes]);

  const blocks = state.status === "ready" ? state.doc.blocks : [];
  const warnings = useMemo(() => {
    if (state.status !== "ready") return [];
    return state.doc.warnings.filter((w) => w.trim().length > 0);
  }, [state]);

  const groups = useMemo(() => groupBlocks(blocks), [blocks]);

  return (
    <section
      className="preview-surface"
      aria-label="DOCX preview"
      data-file-name={fileName || undefined}
    >
      {state.status === "loading" ? (
        <div className="preview-state" role="status">
          <p className="preview-state__meta">Parsing document…</p>
        </div>
      ) : state.status === "error" ? (
        <div className="preview-state">
          <div className="preview-state__card" role="alert">
            <span className="preview-state__icon">
              <Icon name="alert" size={18} />
            </span>
            <h3 className="preview-state__title">Could not preview DOCX</h3>
            <p className="preview-state__meta">{state.message}</p>
          </div>
        </div>
      ) : (
        <>
          {warnings.length > 0 ? (
            <div className="preview-banner preview-banner--warning" role="status">
              <Icon name="alert" size={15} />
              <ul className="preview-banner__list">
                {warnings.map((warning, idx) => (
                  <li key={idx}>{warning}</li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="preview-scroll preview-docx__scroll">
            {groups.length === 0 ? (
              <div className="preview-state">
                <p className="preview-state__meta">No readable content found in this document.</p>
              </div>
            ) : (
              <article className="preview-docx__page">
                {groups.map((group, idx) => {
                  const key = `docx-g-${idx}`;
                  if (group.kind === "list") {
                    return renderListGroup(group, key);
                  }
                  return renderBlock(group.block, key);
                })}
              </article>
            )}
          </div>
        </>
      )}
    </section>
  );
}
