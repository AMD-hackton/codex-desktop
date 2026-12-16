import { createElement, Fragment, type ReactNode } from "react";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("python", python);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("go", go);
hljs.registerLanguage("java", java);
hljs.registerLanguage("c", c);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("csharp", csharp);
hljs.registerLanguage("json", json);
hljs.registerLanguage("yaml", yaml);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("css", css);
hljs.registerLanguage("bash", bash);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("diff", diff);

export const LANGUAGE_ALIASES: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  py3: "python",
  rs: "rust",
  golang: "go",
  cs: "csharp",
  "c#": "csharp",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  h: "c",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  console: "bash",
  terminal: "bash",
  yml: "yaml",
  jsonc: "json",
  json5: "json",
  html: "xml",
  htm: "xml",
  svg: "xml",
  xhtml: "xml",
  md: "markdown",
  mdx: "markdown",
  toml: "ini",
  conf: "ini",
  cfg: "ini",
  properties: "ini",
  patch: "diff",
  udiff: "diff",
  postgres: "sql",
  postgresql: "sql",
  mysql: "sql",
  sqlite: "sql",
};

const MAX_HIGHLIGHT_CHARS = 250_000;
const ENTITY_RE = /&(#\d+|#x[0-9a-fA-F]+|amp|lt|gt|quot|apos);/gi;

type Frame = {
  className: string;
  children: ReactNode[];
};

function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(ENTITY_RE, (full, body: string) => {
    const lower = body.toLowerCase();
    switch (lower) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return "\"";
      case "apos":
        return "'";
      default: {
        const codePoint = lower.startsWith("#x")
          ? Number.parseInt(lower.slice(2), 16)
          : Number.parseInt(lower.slice(1), 10);
        if (Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff) {
          return String.fromCodePoint(codePoint);
        }
        return full;
      }
    }
  });
}

function parseHighlightedHtmlLines(html: string): ReactNode[] {
  const openClasses: string[] = [];
  const lines: ReactNode[] = [];
  let lineIndex = 0;
  let spanKeyCounter = 0;

  const initFrames = (): Frame[] => {
    const result: Frame[] = [{ className: "", children: [] }];
    for (const cls of openClasses) {
      result.push({ className: cls, children: [] });
    }
    return result;
  };

  let frames = initFrames();

  const appendText = (raw: string): void => {
    if (raw.length === 0) return;
    frames[frames.length - 1].children.push(decodeHtmlEntities(raw));
  };

  const closeTopFrame = (targetFrames: Frame[]): void => {
    const top = targetFrames.pop();
    if (!top || top.children.length === 0) return;
    const span = createElement(
      "span",
      {
        key: `hljs-${lineIndex}-${spanKeyCounter++}`,
        className: top.className || undefined,
      },
      ...top.children,
    );
    targetFrames[targetFrames.length - 1].children.push(span);
  };

  const flushLine = (): void => {
    while (frames.length > 1) {
      closeTopFrame(frames);
    }
    const rootChildren = frames[0].children;
    if (rootChildren.length === 0) {
      lines.push("");
    } else if (rootChildren.length === 1) {
      lines.push(rootChildren[0]);
    } else {
      lines.push(createElement(Fragment, { key: `line-${lineIndex}` }, ...rootChildren));
    }
    lineIndex += 1;
    spanKeyCounter = 0;
    frames = initFrames();
  };

  let pos = 0;
  while (pos < html.length) {
    const nextTag = html.indexOf("<", pos);
    const nextNl = html.indexOf("\n", pos);

    if (nextTag === -1 && nextNl === -1) {
      appendText(html.slice(pos));
      break;
    }

    if (nextNl !== -1 && (nextTag === -1 || nextNl < nextTag)) {
      appendText(html.slice(pos, nextNl));
      flushLine();
      pos = nextNl + 1;
      continue;
    }

    appendText(html.slice(pos, nextTag));
    const tagEnd = html.indexOf(">", nextTag + 1);
    if (tagEnd === -1) {
      appendText(html.slice(nextTag));
      break;
    }

    const tag = html.slice(nextTag, tagEnd + 1);
    if (/^<\/span\s*>$/i.test(tag)) {
      if (openClasses.length > 0) {
        openClasses.pop();
      }
      if (frames.length > 1) {
        closeTopFrame(frames);
      }
    } else if (/^<span\b/i.test(tag)) {
      const classMatch = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
      const className = classMatch ? (classMatch[1] ?? classMatch[2] ?? "") : "";
      openClasses.push(className);
      frames.push({ className, children: [] });
    }

    pos = tagEnd + 1;
  }

  flushLine();
  return lines;
}

/**
 * Normalize a fenced code block language label for display.
 * Returns trimmed lowercase when non-empty, or `"text"` otherwise.
 */
export function normalizeFenceLanguage(language?: string | null): string {
  const trimmed = typeof language === "string" ? language.trim().toLowerCase() : "";
  return trimmed || "text";
}

/**
 * Resolve a fence tag or language name to a registered highlight.js grammar.
 */
export function resolveHighlightGrammar(language?: string | null): string | null {
  const trimmed = typeof language === "string" ? language.trim().toLowerCase() : "";
  if (!trimmed) return null;
  const candidate = Object.prototype.hasOwnProperty.call(LANGUAGE_ALIASES, trimmed)
    ? LANGUAGE_ALIASES[trimmed]
    : trimmed;
  return hljs.getLanguage(candidate) ? candidate : null;
}

/**
 * Highlight source code into per-line React nodes without `dangerouslySetInnerHTML`.
 * Falls back to plain string lines when `code` exceeds 250k chars or `language` is unknown.
 */
export function highlightCodeLines(
  code: string,
  language?: string | null,
): ReactNode[] {
  const source = typeof code === "string" ? code : "";
  if (source.length > MAX_HIGHLIGHT_CHARS) {
    return source.split(/\r?\n/);
  }

  const grammar = resolveHighlightGrammar(language);
  if (!grammar) {
    return source.split(/\r?\n/);
  }

  try {
    const normalized = source.replace(/\r\n?/g, "\n");
    const highlighted = hljs.highlight(normalized, {
      language: grammar,
      ignoreIllegals: true,
    }).value;
    return parseHighlightedHtmlLines(highlighted);
  } catch {
    return source.split(/\r?\n/);
  }
}
