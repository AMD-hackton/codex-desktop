import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";

import { highlightCodeLines } from "../../lib/preview/syntaxHighlight";
import { Icon } from "../icons";
import "./preview.css";

export type CodePreviewProps = {
  code: string;
  language?: string | null;
  fileName?: string;
  hideToolbar?: boolean;
};

const COPY_FEEDBACK_MS = 1_800;
const INITIAL_RENDERED_LINES = 1_500;

export function CodePreview({
  code,
  language,
  fileName,
  hideToolbar = false,
}: CodePreviewProps): ReactElement {
  const source = typeof code === "string" ? code : "";
  const [wrapLines, setWrapLines] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [prevFile, setPrevFile] = useState({ source, fileName });
  const copyTimerRef = useRef<number | null>(null);

  if (prevFile.source !== source || prevFile.fileName !== fileName) {
    setPrevFile({ source, fileName });
    if (showAll) setShowAll(false);
  }

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const lines = useMemo(
    () => highlightCodeLines(source, language ?? undefined),
    [source, language],
  );

  const lineCount = lines.length;
  const renderedCount = showAll
    ? lineCount
    : Math.min(lineCount, INITIAL_RENDERED_LINES);
  const visibleLines = useMemo(
    () => (renderedCount < lineCount ? lines.slice(0, renderedCount) : lines),
    [lines, lineCount, renderedCount],
  );

  const displayLanguage =
    typeof language === "string" && language.trim().length > 0
      ? language.trim()
      : "plaintext";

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
      aria-label="Code preview"
      data-file-name={fileName || undefined}
    >
      {hideToolbar ? null : (
        <div className="preview-toolbar">
          <div className="preview-toolbar__group">
            <span className="preview-toolbar__badge">{displayLanguage}</span>
            <span className="preview-toolbar__meta">{lineCount} lines</span>
          </div>

          <div className="preview-toolbar__group">
            <button
              type="button"
              className="preview-toolbar__btn"
              aria-pressed={wrapLines}
              onClick={() => setWrapLines((current) => !current)}
            >
              Wrap lines
            </button>
            <button
              type="button"
              className="preview-toolbar__btn"
              aria-label="Copy code"
              title="Copy code"
              onClick={handleCopy}
            >
              <Icon name={copied ? "check" : "copy"} size={13} />
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>
          </div>
        </div>
      )}

      <div className="preview-code__body" data-wrap={wrapLines ? "true" : "false"}>
        <table className="preview-code__table">
          <tbody>
            {visibleLines.map((lineNode, idx) => (
              <tr key={idx} className="preview-code__row">
                <td className="preview-code__gutter" aria-hidden="true">
                  {idx + 1}
                </td>
                <td className="preview-code__cell">
                  <span className="preview-code__line-text">{lineNode}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {lineCount > renderedCount ? (
        <div className="preview-editor__footer" role="status">
          <span className="preview-toolbar__meta">
            Showing {renderedCount.toLocaleString()} of {lineCount.toLocaleString()} lines
          </span>
          <button
            type="button"
            className="preview-toolbar__btn"
            aria-label="Show all code lines"
            onClick={() => setShowAll(true)}
          >
            Show all lines
          </button>
        </div>
      ) : null}
    </section>
  );
}
