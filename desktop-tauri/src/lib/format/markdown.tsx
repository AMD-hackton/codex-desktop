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

type HeadingLevel = 1 | 2 | 3;

/** One list entry; `depth` is the nesting level read from its indentation. */
type ListItem = { text: string; depth: number };

type Block =
  | { kind: "paragraph"; text: string }
  | { kind: "heading"; level: HeadingLevel; text: string }
  | { kind: "code"; text: string }
  | { kind: "rule" }
  | { kind: "list"; ordered: boolean; items: ListItem[]; start?: number };

type InlineToken =
  | { type: "text"; value: string }
  | { type: "strong"; value: string }
  | { type: "em"; value: string }
  | { type: "code"; value: string }
  | { type: "link"; label: string; url: string };

const FENCE = /^\s*```/;
const HEADING = /^(#{1,3})[ \t]+(.*)$/;
const RULE = /^\s*-{3,}\s*$/;
const BULLET = /^(\s*)[-*][ \t]+(.*)$/;
const ORDERED = /^(\s*)(\d{1,3})[.)][ \t]+(.*)$/;

/** Only these schemes may become a link; everything else stays as text. */
const SAFE_URL = /^(https?:\/\/|mailto:)/i;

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

    // [label](url) — rendered as an anchor only for http(s)/mailto. Anything
    // else is preserved verbatim as plain text.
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
            {renderInlineTokens(tokenizeInline(token.value), key)}
          </strong>
        );
      case "em":
        return (
          <em key={key}>{renderInlineTokens(tokenizeInline(token.value), key)}</em>
        );
      case "link":
        return (
          <a key={key} href={token.url} target="_blank" rel="noreferrer">
            {renderInlineTokens(tokenizeInline(token.label), key)}
          </a>
        );
    }
  });
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  return renderInlineTokens(tokenizeInline(text), keyPrefix);
}

/** Groups lines into block-level constructs. Never throws on partial input. */
function parseBlocks(source: string): Block[] {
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
    if (FENCE.test(line)) {
      index += 1;
      const codeLines: string[] = [];
      while (index < lines.length && !FENCE.test(lines[index])) {
        codeLines.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ kind: "code", text: codeLines.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const level: HeadingLevel =
        heading[1].length === 1 ? 1 : heading[1].length === 2 ? 2 : 3;
      blocks.push({ kind: "heading", level, text: heading[2].trim() });
      index += 1;
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ kind: "rule" });
      index += 1;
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
          current = { text: itemBullet[2], depth: indentDepth(itemBullet[1]) };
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
          !FENCE.test(itemLine) &&
          !HEADING.test(itemLine) &&
          !RULE.test(itemLine)
        ) {
          current = { ...current, text: `${current.text} ${itemLine.trim()}` };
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
      if (FENCE.test(paragraphLine)) break;
      if (HEADING.test(paragraphLine)) break;
      if (RULE.test(paragraphLine)) break;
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

/**
 * Renders a safe Markdown subset to React nodes.
 *
 * Supported: blank-line paragraphs, `**bold**`, `*italic*`/`_italic_`,
 * `` `inline code` ``, `[label](url)` links (http(s)/mailto only), `-`/`*`
 * bullets, `1.` lists, `#`–`###` headings, `---` rules and ``` fenced code.
 * Unclosed markers render literally. The input is treated as untrusted data:
 * no raw HTML is ever produced.
 */
export function renderMarkdown(text: string): ReactNode {
  const source = typeof text === "string" ? text : "";
  return parseBlocks(source).map((block, blockIndex) => {
    const key = `md-${blockIndex}`;
    switch (block.kind) {
      case "paragraph":
        return <p key={key}>{renderInline(block.text, key)}</p>;
      case "heading": {
        const content = renderInline(block.text, key);
        switch (block.level) {
          case 1:
            return <h1 key={key}>{content}</h1>;
          case 2:
            return <h2 key={key}>{content}</h2>;
          case 3:
            return <h3 key={key}>{content}</h3>;
        }
      }
      case "code":
        return (
          <pre key={key}>
            <code>{block.text}</code>
          </pre>
        );
      case "rule":
        return <hr key={key} />;
      case "list": {
        const items = block.items.map((item, itemIndex) => {
          const itemKey = `${key}-${itemIndex}`;
          return (
            <li
              key={itemKey}
              data-depth={item.depth > 0 ? item.depth : undefined}
            >
              {renderInline(item.text, itemKey)}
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
