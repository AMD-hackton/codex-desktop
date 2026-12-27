/**
 * Safe, dependency-free subset of Markdown for agent messages.
 *
 * This module never builds an HTML string and never calls
 * `dangerouslySetInnerHTML`: every piece of source text becomes a React text
 * node, and every URL is validated before it becomes an anchor. It is written
 * to tolerate half-arrived streaming text — unclosed fences, emphasis, code
 * spans or links simply render literally instead of throwing.
 */

import type { ReactNode } from "react";
import { decodeFileUrl } from "./documentFiles";

export type RenderMarkdownOptions = {
  renderCodeBlock?: (code: string, language: string, key: string) => ReactNode;
  cwd?: string | null;
  onOpenFile?: (path: string) => void;
};

type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;
type TableAlign = "left" | "center" | "right" | undefined;

/** One list entry; `depth` is the nesting level read from its indentation. */
type ListItem = { text: string; depth: number; checked?: boolean };

type Block =
  | { kind: "paragraph"; text: string }
  | { kind: "heading"; level: HeadingLevel; text: string }
  | { kind: "code"; text: string; language: string }
  | { kind: "rule" }
  | { kind: "blockquote"; blocks: Block[] }
  | { kind: "table"; headers: string[]; align: TableAlign[]; rows: string[][] }
  | { kind: "list"; ordered: boolean; items: ListItem[]; start?: number };

type InlineToken =
  | { type: "text"; value: string }
  | { type: "strong"; value: string }
  | { type: "em"; value: string }
  | { type: "code"; value: string }
  | { type: "link"; label: string; url: string }
  | { type: "fileLink"; label: string; path: string };

const FENCE_OPEN = /^\s*```([A-Za-z0-9_+#.-]*)(?:[^A-Za-z0-9_+#.-`\n][^`]*)?$/;
const FENCE_CLOSE = /^\s*```\s*$/;
const HEADING = /^(#{1,6})[ \t]+(.*)$/;
const RULE = /^\s*-{3,}\s*$/;
const BLOCKQUOTE = /^\s*>[ \t]?(.*)$/;
const BULLET = /^(\s*)[-*][ \t]+(.*)$/;
const ORDERED = /^(\s*)(\d{1,3})[.)][ \t]+(.*)$/;
const TASK_PREFIX = /^\[([ xX])\](?:[ \t]+(.*))?$/;
const TABLE_ALIGN_CELL = /^:?-{1,}:?$/;
const MAX_QUOTE_DEPTH = 8;

/** Only these schemes may become an anchor; local file paths become file-link buttons. */
const SAFE_URL = /^(https?:\/\/|mailto:)/i;
const CONTROL_CHAR_ANY_RE = /[\u0000-\u001f\u007f-\u009f]/;
const WINDOWS_DRIVE_LINK_RE = /^[A-Za-z]:[\\/]/;

function resolveLocalFileLink(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_ANY_RE.test(trimmed)) return null;
  const candidate = /^file:/i.test(trimmed) ? decodeFileUrl(trimmed) : trimmed;
  if (!candidate) return null;
  // Reject protocol-relative, UNC, and parent-traversal paths so unopenable links stay plain text.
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
  if (
    candidate.startsWith("/") ||
    candidate.startsWith("./") ||
    WINDOWS_DRIVE_LINK_RE.test(candidate)
  ) {
    return candidate;
  }
  return null;
}

const ESCAPABLE = new Set([
  "\\",
  "`",
  "*",
  "_",
  "[",
  "]",
  "(",
  ")",
  "#",
  "-",
  "!",
  ".",
  "|",
]);

function isWhitespace(char: string): boolean {
  return char === " " || char === "\t" || char === "\n";
}

function isWordChar(char: string): boolean {
  return char !== "" && /[A-Za-z0-9]/.test(char);
}

/**
 * Nesting level of a list marker. Two spaces is the usual step; the cap keeps
 * pathological indentation from pushing entries off screen.
 */
function indentDepth(spaces: string): number {
  const width = spaces.replace(/\t/g, "  ").length;
  return Math.min(3, Math.floor(width / 2));
}

function hasUnescapedPipe(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "\\") {
      if (i + 1 < line.length) {
        i += 1;
      }
      continue;
    }
    if (ch === "`") {
      const close = line.indexOf("`", i + 1);
      if (close > i + 1) {
        i = close;
        continue;
      }
    }
    if (ch === "|") return true;
  }
  return false;
}

function splitTableRow(line: string): string[] {
  const raw = line.trim();
  const segments: string[] = [];
  let current = "";
  let startedWithPipe = false;
  let endedWithPipe = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\") {
      if (i + 1 < raw.length) {
        const next = raw[i + 1];
        current += next === "|" ? "|" : `${ch}${next}`;
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "`") {
      const close = raw.indexOf("`", i + 1);
      if (close > i + 1) {
        current += raw.slice(i, close + 1);
        i = close;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "|") {
      if (i === 0) startedWithPipe = true;
      if (i === raw.length - 1) endedWithPipe = true;
      segments.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  segments.push(current);

  if (startedWithPipe && segments.length > 0 && segments[0] === "") {
    segments.shift();
  }
  if (endedWithPipe && segments.length > 0 && segments[segments.length - 1] === "") {
    segments.pop();
  }

  return segments.map((cell) => cell.trim());
}

function parseTableAlignment(line: string, expectedCols: number): TableAlign[] | null {
  if (!hasUnescapedPipe(line)) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0 || cells.length !== expectedCols) return null;

  const alignments: TableAlign[] = [];
  for (const cell of cells) {
    if (!TABLE_ALIGN_CELL.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) alignments.push("center");
    else if (left) alignments.push("left");
    else if (right) alignments.push("right");
    else alignments.push(undefined);
  }
  return alignments;
}

function tryParseTableStart(
  lines: string[],
  index: number,
): { headers: string[]; align: TableAlign[] } | null {
  if (index + 1 >= lines.length) return null;
  const headerLine = lines[index];
  const sepLine = lines[index + 1];
  if (!hasUnescapedPipe(headerLine) || !hasUnescapedPipe(sepLine)) return null;
  if (
    FENCE_OPEN.test(headerLine) ||
    HEADING.test(headerLine) ||
    RULE.test(headerLine) ||
    BLOCKQUOTE.test(headerLine) ||
    BULLET.test(headerLine) ||
    ORDERED.test(headerLine)
  ) {
    return null;
  }
  const headers = splitTableRow(headerLine);
  if (headers.length === 0) return null;
  const align = parseTableAlignment(sepLine, headers.length);
  if (!align) return null;
  return { headers, align };
}

/**
 * Returns the index of the `)` that closes the link target opened at `open`,
 * honouring nested parentheses (`https://x/Foo_(bar)`), or -1 when unbalanced.
 */
function matchClosingParen(input: string, open: number): number {
  if (input[open] !== "(") return -1;
  let depth = 0;
  for (let index = open; index < input.length; index += 1) {
    const char = input[index];
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** Splits one line (or label) into inline tokens. Never throws. */
function tokenizeInline(input: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let buffer = "";
  let index = 0;

  const flush = (): void => {
    if (buffer.length > 0) {
      tokens.push({ type: "text", value: buffer });
      buffer = "";
    }
  };

  while (index < input.length) {
    const char = input[index];
    const next = index + 1 < input.length ? input[index + 1] : "";

    // Backslash escapes keep the escaped character literal.
    if (char === "\\" && next !== "" && ESCAPABLE.has(next)) {
      buffer += next;
      index += 2;
      continue;
    }

    // `inline code` — an unmatched backtick is literal.
    if (char === "`") {
      const end = input.indexOf("`", index + 1);
      if (end > index + 1) {
        flush();
        tokens.push({ type: "code", value: input.slice(index + 1, end) });
        index = end + 1;
        continue;
      }
      buffer += char;
      index += 1;
      continue;
    }

    // **bold** — an unmatched marker stays literal.
    if (char === "*" && next === "*") {
      const end = input.indexOf("**", index + 2);
      if (end > index + 2) {
        flush();
        tokens.push({ type: "strong", value: input.slice(index + 2, end) });
        index = end + 2;
        continue;
      }
      buffer += "**";
      index += 2;
      continue;
    }

    // *italic* — no empty spans and no spaces just inside the markers.
    if (char === "*") {
      const end = input.indexOf("*", index + 1);
      if (
        end > index + 1 &&
        !isWhitespace(next) &&
        !isWhitespace(input[end - 1])
      ) {
        flush();
        tokens.push({ type: "em", value: input.slice(index + 1, end) });
        index = end + 1;
        continue;
      }
      buffer += char;
      index += 1;
      continue;
    }

    // _italic_ — only at word boundaries so snake_case identifiers survive.
    if (char === "_") {
      const end = input.indexOf("_", index + 1);
      const previous = index > 0 ? input[index - 1] : "";
      const after = end >= 0 && end + 1 < input.length ? input[end + 1] : "";
      const opens =
        next !== "" &&
        !isWhitespace(next) &&
        !isWordChar(previous) &&
        previous !== "_";
      const closes =
        end > index + 1 &&
        !isWhitespace(input[end - 1]) &&
        !isWordChar(after) &&
        after !== "_";
      if (opens && closes) {
        flush();
        tokens.push({ type: "em", value: input.slice(index + 1, end) });
        index = end + 1;
        continue;
      }
      buffer += char;
      index += 1;
      continue;
    }

    // [label](url) — rendered as an anchor for http(s)/mailto, or a button for
    // safe local file paths. Anything else stays visible as plain text.
    if (char === "[") {
      const labelEnd = input.indexOf("]", index + 1);
      if (labelEnd > index && input[labelEnd + 1] === "(") {
        const urlEnd = matchClosingParen(input, labelEnd + 1);
        if (urlEnd > labelEnd + 2) {
          const label = input.slice(index + 1, labelEnd);
          const url = input.slice(labelEnd + 2, urlEnd).trim();
          if (SAFE_URL.test(url)) {
            flush();
            tokens.push({ type: "link", label, url });
            index = urlEnd + 1;
            continue;
          }
          const localPath = resolveLocalFileLink(url);
          if (localPath !== null) {
            flush();
            tokens.push({ type: "fileLink", label, path: localPath });
            index = urlEnd + 1;
            continue;
          }
          // Unsafe scheme: keep the whole construct visible, unformatted.
          buffer += input.slice(index, urlEnd + 1);
          index = urlEnd + 1;
          continue;
        }
      }
      buffer += char;
      index += 1;
      continue;
    }

    buffer += char;
    index += 1;
  }

  flush();
  return tokens;
}

function renderInlineTokens(
  tokens: InlineToken[],
  keyPrefix: string,
  options?: RenderMarkdownOptions,
  inLink = false,
): ReactNode[] {
  return tokens.map((token, tokenIndex) => {
    const key = `${keyPrefix}-${tokenIndex}`;
    switch (token.type) {
      case "text":
        return token.value;
      case "code":
        return <code key={key}>{token.value}</code>;
      case "strong":
        return (
          <strong key={key}>
            {renderInlineTokens(tokenizeInline(token.value), key, options, inLink)}
          </strong>
        );
      case "em":
        return (
          <em key={key}>
            {renderInlineTokens(tokenizeInline(token.value), key, options, inLink)}
          </em>
        );
      case "link":
        if (inLink) {
          return renderInlineTokens(tokenizeInline(token.label), key, options, true);
        }
        return (
          <a key={key} href={token.url} target="_blank" rel="noreferrer">
            {renderInlineTokens(tokenizeInline(token.label), key, options, true)}
          </a>
        );
      case "fileLink":
        if (inLink) {
          return renderInlineTokens(tokenizeInline(token.label), key, options, true);
        }
        return (
          <button
            key={key}
            type="button"
            className="md-file-link"
            title={`Open ${token.path}`}
            onClick={() => {
              if (options?.onOpenFile) {
                options.onOpenFile(token.path);
                return;
              }
              const trimmedCwd = typeof options?.cwd === "string" ? options.cwd.trim() : "";
              window.dispatchEvent(
                new CustomEvent("codex:open-file", {
                  detail: {
                    path: token.path,
                    edit: false,
                    ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
                  },
                }),
              );
            }}
          >
            {renderInlineTokens(tokenizeInline(token.label), key, options, true)}
          </button>
        );
    }
  });
}

function renderInline(
  text: string,
  keyPrefix: string,
  options?: RenderMarkdownOptions,
): ReactNode[] {
  return renderInlineTokens(tokenizeInline(text), keyPrefix, options);
}

function parseBulletItem(rawText: string, spaces: string): ListItem {
  const depth = indentDepth(spaces);
  const taskMatch = TASK_PREFIX.exec(rawText);
  if (taskMatch) {
    return {
      text: taskMatch[2] ?? "",
      depth,
      checked: taskMatch[1].toLowerCase() === "x",
    };
  }
  return { text: rawText, depth };
}

/** Groups lines into block-level constructs. Never throws on partial input. */
function parseBlocks(source: string, depth = 0): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];

    if (line.trim() === "") {
      index += 1;
      continue;
    }

    // ``` fenced code — an unclosed fence consumes the rest of the message,
    // which is exactly what a streaming code block looks like.
    const fenceOpen = FENCE_OPEN.exec(line);
    if (fenceOpen) {
      const language = fenceOpen[1] ?? "";
      index += 1;
      const codeLines: string[] = [];
      while (index < lines.length && !FENCE_CLOSE.test(lines[index])) {
        codeLines.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ kind: "code", text: codeLines.join("\n"), language });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1].length as HeadingLevel;
      blocks.push({ kind: "heading", level, text: heading[2].trim() });
      index += 1;
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ kind: "rule" });
      index += 1;
      continue;
    }

    if (depth < MAX_QUOTE_DEPTH && BLOCKQUOTE.test(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length) {
        const quoteMatch = BLOCKQUOTE.exec(lines[index]);
        if (!quoteMatch) break;
        quoteLines.push(quoteMatch[1]);
        index += 1;
      }
      const innerBlocks = parseBlocks(quoteLines.join("\n"), depth + 1);
      blocks.push({ kind: "blockquote", blocks: innerBlocks });
      continue;
    }

    const tableStart = tryParseTableStart(lines, index);
    if (tableStart) {
      const { headers, align } = tableStart;
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length) {
        const rowLine = lines[index];
        if (
          rowLine.trim() === "" ||
          FENCE_OPEN.test(rowLine) ||
          HEADING.test(rowLine) ||
          RULE.test(rowLine) ||
          BLOCKQUOTE.test(rowLine) ||
          BULLET.test(rowLine) ||
          ORDERED.test(rowLine) ||
          !hasUnescapedPipe(rowLine)
        ) {
          break;
        }
        const cells = splitTableRow(rowLine);
        const normalized: string[] = [];
        for (let col = 0; col < headers.length; col += 1) {
          normalized.push(cells[col] ?? "");
        }
        rows.push(normalized);
        index += 1;
      }
      blocks.push({ kind: "table", headers, align, rows });
      continue;
    }

    const bullet = BULLET.exec(line);
    const ordered = ORDERED.exec(line);

    if (bullet || ordered) {
      const orderedList = ordered !== null && bullet === null;
      // Honour the first marker's number so `5.` starts the list at 5.
      const start = orderedList ? Number.parseInt(ordered![2], 10) : undefined;
      const items: ListItem[] = [];
      let current: ListItem | null = null;

      while (index < lines.length) {
        const itemLine = lines[index];
        const itemBullet = BULLET.exec(itemLine);
        const itemOrdered = ORDERED.exec(itemLine);

        if (itemBullet) {
          if (orderedList) break;
          if (current !== null) items.push(current);
          current = parseBulletItem(itemBullet[2], itemBullet[1]);
          index += 1;
          continue;
        }

        if (itemOrdered) {
          if (!orderedList) break;
          if (current !== null) items.push(current);
          current = { text: itemOrdered[3], depth: indentDepth(itemOrdered[1]) };
          index += 1;
          continue;
        }

        // Indented continuation of the previous item.
        if (
          current !== null &&
          itemLine.trim() !== "" &&
          /^\s+/.test(itemLine) &&
          !FENCE_OPEN.test(itemLine) &&
          !HEADING.test(itemLine) &&
          !RULE.test(itemLine) &&
          !BLOCKQUOTE.test(itemLine) &&
          !tryParseTableStart(lines, index)
        ) {
          current = {
            ...current,
            text: current.text ? `${current.text} ${itemLine.trim()}` : itemLine.trim(),
          };
          index += 1;
          continue;
        }

        break;
      }

      if (current !== null) items.push(current);
      if (items.length > 0) {
        blocks.push({ kind: "list", ordered: orderedList, items, start });
      }
      continue;
    }

    const paragraphLines: string[] = [];
    while (index < lines.length) {
      const paragraphLine = lines[index];
      if (paragraphLine.trim() === "") break;
      if (FENCE_OPEN.test(paragraphLine)) break;
      if (HEADING.test(paragraphLine)) break;
      if (RULE.test(paragraphLine)) break;
      if (depth < MAX_QUOTE_DEPTH && BLOCKQUOTE.test(paragraphLine)) break;
      if (tryParseTableStart(lines, index)) break;
      if (BULLET.test(paragraphLine)) break;
      if (ORDERED.test(paragraphLine)) break;
      paragraphLines.push(paragraphLine.trim());
      index += 1;
    }

    const text = paragraphLines.join(" ").trim();
    if (text.length > 0) blocks.push({ kind: "paragraph", text });
  }

  return blocks;
}

function renderBlocks(
  blocks: Block[],
  options: RenderMarkdownOptions | undefined,
  keyPrefix: string,
): ReactNode[] {
  return blocks.map((block, blockIndex) => {
    const key = `${keyPrefix}-${blockIndex}`;
    switch (block.kind) {
      case "paragraph":
        return <p key={key}>{renderInline(block.text, key, options)}</p>;
      case "heading": {
        const content = renderInline(block.text, key, options);
        switch (block.level) {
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
          case 6:
            return <h6 key={key}>{content}</h6>;
        }
      }
      case "code":
        if (options?.renderCodeBlock) {
          return options.renderCodeBlock(block.text, block.language, key);
        }
        return (
          <pre key={key}>
            <code>{block.text}</code>
          </pre>
        );
      case "rule":
        return <hr key={key} />;
      case "blockquote":
        return (
          <blockquote key={key}>
            {renderBlocks(block.blocks, options, key)}
          </blockquote>
        );
      case "table":
        return (
          <div key={key} className="md-table-wrap">
            <table className="md-table">
              <thead>
                <tr>
                  {block.headers.map((header, colIndex) => {
                    const cellKey = `${key}-h-${colIndex}`;
                    const align = block.align[colIndex];
                    return (
                      <th
                        key={cellKey}
                        style={align ? { textAlign: align } : undefined}
                      >
                        {renderInline(header, cellKey, options)}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              {block.rows.length > 0 ? (
                <tbody>
                  {block.rows.map((row, rowIndex) => (
                    <tr key={`${key}-r-${rowIndex}`}>
                      {row.map((cell, colIndex) => {
                        const cellKey = `${key}-r-${rowIndex}-${colIndex}`;
                        const align = block.align[colIndex];
                        return (
                          <td
                            key={cellKey}
                            style={align ? { textAlign: align } : undefined}
                          >
                            {renderInline(cell, cellKey, options)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              ) : null}
            </table>
          </div>
        );
      case "list": {
        const items = block.items.map((item, itemIndex) => {
          const itemKey = `${key}-${itemIndex}`;
          return (
            <li
              key={itemKey}
              data-depth={item.depth > 0 ? item.depth : undefined}
            >
              {item.checked !== undefined ? (
                <>
                  <input type="checkbox" checked={item.checked} readOnly disabled />
                  {item.text ? " " : null}
                </>
              ) : null}
              {item.text ? renderInline(item.text, itemKey, options) : null}
            </li>
          );
        });
        if (block.ordered) {
          const start = block.start ?? 1;
          return (
            <ol key={key} start={start !== 1 ? start : undefined}>
              {items}
            </ol>
          );
        }
        return <ul key={key}>{items}</ul>;
      }
    }
  });
}

function trailingBlocksNeedCursor(blocks: Block[]): boolean {
  if (!blocks.length) return true;
  const block = blocks[blocks.length - 1];
  if (block.kind === "rule") return true;
  if (block.kind === "blockquote") {
    return block.blocks.length === 0 || trailingBlocksNeedCursor(block.blocks);
  }
  return false;
}

export type RenderedMarkdownWithMeta = {
  nodes: ReactNode;
  trailingBlock: boolean;
};

/**
 * Renders a safe Markdown subset and reports whether the trailing block
 * requires an explicit inline streaming caret (`trailingBlock`) from a single
 * `parseBlocks` pass.
 */
export function renderMarkdownWithMeta(
  source: string,
  options?: RenderMarkdownOptions,
): RenderedMarkdownWithMeta {
  const normalized = typeof source === "string" ? source : "";
  const blocks = parseBlocks(normalized);
  return {
    nodes: renderBlocks(blocks, options, "md"),
    trailingBlock: trailingBlocksNeedCursor(blocks),
  };
}

/**
 * Renders a safe Markdown subset to React nodes.
 *
 * Supported: blank-line paragraphs, `**bold**`, `*italic*`/`_italic_`,
 * `` `inline code` ``, `[label](url)` links (http(s)/mailto and safe local
 * file paths), `-`/`*` bullets, `- [ ]`/`- [x]` task items, `1.` lists,
 * `#`–`######` headings, `>` blockquotes, GFM pipe tables, `---` rules and
 * ``` fenced code. Unclosed markers render literally. The input is treated as
 * untrusted data: no raw HTML is ever produced.
 */
export function renderMarkdown(
  text: string,
  options?: RenderMarkdownOptions,
): ReactNode {
  const source = typeof text === "string" ? text : "";
  return renderBlocks(parseBlocks(source), options, "md");
}
