import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement, ReactNode } from "react";

import { renderMarkdown } from "../../lib/format/markdown";
import { highlightCodeLines } from "../../lib/preview/syntaxHighlight";
import { Icon } from "../icons";
import { CodePreview } from "./CodePreview";
import "./preview.css";

export type MarkdownPreviewProps = {
  text: string;
  fileName?: string;
};

type ViewMode = "preview" | "source";

const COPY_FEEDBACK_MS = 1_800;

export function MarkdownPreview({ text, fileName }: MarkdownPreviewProps): ReactElement {
  const source = typeof text === "string" ? text : "";
  const [mode, setMode] = useState<ViewMode>("preview");
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const renderCodeBlock = useCallback(
    (code: string, language: string, key: string): ReactNode => {
      const lang = typeof language === "string" ? language.trim() : "";
      const lines = highlightCodeLines(code, lang || undefined);

      return (
        <div key={key} className="preview-md__codeblock">
          {lang ? <div className="preview-md__codeblock-lang">{lang}</div> : null}
          <pre className="preview-md__pre">
            <code>
              {lines.map((lineNode, idx) => (
                <Fragment key={`${key}-l-${idx}`}>
                  {idx > 0 ? "\n" : null}
                  {lineNode}
                </Fragment>
              ))}
            </code>
          </pre>
        </div>
      );
    },
    [],
  );

  const renderedMarkdown = useMemo(() => {
    if (mode !== "preview") return null;
    return renderMarkdown(source, { renderCodeBlock });
  }, [mode, source, renderCodeBlock]);

  const handleCopy = () => {
    const clipboard = navigator.clipboard;
    if (!clipboard?.writeText) return;
    void clipboard
      .writeText(source)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, COPY_FEEDBACK_MS);
      })
      .catch(() => undefined);
  };

  return (
    <section
      className="preview-surface"
      aria-label="Markdown preview"
      data-file-name={fileName || undefined}
    >
      <div className="preview-toolbar">
        <div className="preview-toolbar__group">
          <button
            type="button"
            className="preview-toolbar__btn"
            aria-pressed={mode === "preview"}
            onClick={() => setMode("preview")}
          >
            Preview
          </button>
          <button
            type="button"
            className="preview-toolbar__btn"
            aria-pressed={mode === "source"}
            onClick={() => setMode("source")}
          >
            <Icon name="code" size={13} />
            <span>Source</span>
          </button>
        </div>

        <div className="preview-toolbar__group">
          <button
            type="button"
            className="preview-toolbar__btn"
            aria-label="Copy markdown"
            title="Copy markdown"
            onClick={handleCopy}
          >
            <Icon name={copied ? "check" : "copy"} size={13} />
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
        </div>
      </div>

      {mode === "source" ? (
        <CodePreview
          code={source}
          language="markdown"
          fileName={fileName}
          hideToolbar
        />
      ) : (
        <div className="preview-scroll preview-md__body">
          {source.trim().length === 0 ? (
            <div className="preview-state">
              <p className="preview-state__meta">Empty markdown file.</p>
            </div>
          ) : (
            <div className="preview-md__prose">{renderedMarkdown}</div>
          )}
        </div>
      )}
    </section>
  );
}
