import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactElement, SyntheticEvent } from "react";

import "./preview.css";

export type CodeEditorProps = {
  value: string;
  language: string | null;
  fileName: string;
  dirty: boolean;
  saving: boolean;
  readOnly?: boolean;
  onChange(next: string): void;
  onSave(): void;
};

type CursorPosition = {
  line: number;
  col: number;
};

const INDENT = "  ";

function computeCursorPosition(text: string, offset: number): CursorPosition {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < clamped; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }
  return {
    line,
    col: clamped - lastNewline,
  };
}

function applyTabIndentation(
  text: string,
  start: number,
  end: number,
  shiftKey: boolean,
): { nextValue: string; nextStart: number; nextEnd: number; changed: boolean } {
  if (!shiftKey && start === end) {
    const nextValue = `${text.slice(0, start)}${INDENT}${text.slice(end)}`;
    const nextOffset = start + INDENT.length;
    return {
      nextValue,
      nextStart: nextOffset,
      nextEnd: nextOffset,
      changed: true,
    };
  }

  const lineStart = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
  const effectiveEnd = end > start && text.charAt(end - 1) === "\n" ? end - 1 : end;
  const nextNl = text.indexOf("\n", effectiveEnd);
  const blockEnd = nextNl === -1 ? text.length : nextNl;
  const block = text.slice(lineStart, blockEnd);
  const lines = block.split("\n");

  if (!shiftKey) {
    const indented = lines.map((line) => `${INDENT}${line}`).join("\n");
    const nextValue = `${text.slice(0, lineStart)}${indented}${text.slice(blockEnd)}`;
    const nextStart = start === lineStart ? lineStart : start + INDENT.length;
    const nextEnd = end + lines.length * INDENT.length;
    return {
      nextValue,
      nextStart,
      nextEnd,
      changed: true,
    };
  }

  const removedCounts: number[] = [];
  let totalRemoved = 0;
  const outdentedLines = lines.map((line) => {
    let removed = 0;
    if (line.startsWith(INDENT)) {
      removed = INDENT.length;
    } else if (line.startsWith(" ") || line.startsWith("\t")) {
      removed = 1;
    }
    removedCounts.push(removed);
    totalRemoved += removed;
    return removed > 0 ? line.slice(removed) : line;
  });

  if (totalRemoved === 0) {
    return {
      nextValue: text,
      nextStart: start,
      nextEnd: end,
      changed: false,
    };
  }

  const nextValue = `${text.slice(0, lineStart)}${outdentedLines.join("\n")}${text.slice(blockEnd)}`;
  const firstRemoved = removedCounts[0] ?? 0;
  const nextStart =
    start - lineStart < firstRemoved ? lineStart : start - firstRemoved;

  let nextEnd: number;
  if (start === end) {
    nextEnd = nextStart;
  } else if (text.charAt(end - 1) === "\n") {
    nextEnd = Math.max(nextStart, end - totalRemoved);
  } else {
    const lastIdx = lines.length - 1;
    const lastLineRemoved = removedCounts[lastIdx] ?? 0;
    const lastLineLength = lines[lastIdx]?.length ?? 0;
    const lastLineOffset = blockEnd - lastLineLength;
    const removedBeforeEndOnLast = Math.min(
      lastLineRemoved,
      Math.max(0, end - lastLineOffset),
    );
    const removedBeforeLastLine = totalRemoved - lastLineRemoved;
    nextEnd = Math.max(
      nextStart,
      end - removedBeforeLastLine - removedBeforeEndOnLast,
    );
  }

  return {
    nextValue,
    nextStart,
    nextEnd,
    changed: true,
  };
}

export function CodeEditor({
  value,
  language,
  fileName,
  dirty,
  saving,
  readOnly,
  onChange,
  onSave,
}: CodeEditorProps): ReactElement {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const [cursor, setCursor] = useState<CursorPosition>({ line: 1, col: 1 });
  const [tabMovesFocus, setTabMovesFocus] = useState(false);

  const source = typeof value === "string" ? value : "";
  const lineCount = useMemo(
    () => (source.length === 0 ? 1 : source.split("\n").length),
    [source],
  );
  const lineNumbers = useMemo(
    () => Array.from({ length: lineCount }, (_, idx) => idx + 1),
    [lineCount],
  );

  const displayLanguage =
    typeof language === "string" && language.trim().length > 0
      ? language.trim()
      : "plaintext";

  const toggleTabMovesFocus = useCallback(() => {
    setTabMovesFocus((current) => !current);
  }, []);

  const syncGutterScroll = useCallback(() => {
    const ta = textareaRef.current;
    const gutter = gutterRef.current;
    if (ta && gutter) {
      gutter.scrollTop = ta.scrollTop;
    }
  }, []);

  useLayoutEffect(() => {
    syncGutterScroll();
    const ta = textareaRef.current;
    if (ta) {
      setCursor(computeCursorPosition(source, ta.selectionStart ?? 0));
    } else {
      setCursor({ line: 1, col: 1 });
    }
  }, [source, syncGutterScroll]);

  const updateCursorFromElement = (el: HTMLTextAreaElement, textOverride?: string) => {
    const text = textOverride ?? el.value;
    setCursor(computeCursorPosition(text, el.selectionStart ?? 0));
  };

  const handleCursorEvent = (event: SyntheticEvent<HTMLTextAreaElement>) => {
    updateCursorFromElement(event.currentTarget);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const keyLower = event.key.toLowerCase();

    if ((event.metaKey || event.ctrlKey) && !event.altKey && keyLower === "s") {
      event.preventDefault();
      if (!readOnly && !saving) {
        onSave();
      }
      return;
    }

    if ((event.ctrlKey || event.metaKey) && !event.altKey && keyLower === "m") {
      event.preventDefault();
      toggleTabMovesFocus();
      return;
    }

    if (
      event.key === "Tab" &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !tabMovesFocus &&
      !readOnly
    ) {
      event.preventDefault();
      const ta = event.currentTarget;
      const start = ta.selectionStart ?? 0;
      const end = ta.selectionEnd ?? start;
      if (!event.shiftKey && start === end) {
        const prevValue = ta.value;
        let inputFired = false;
        const onInput = () => {
          inputFired = true;
        };
        ta.addEventListener("input", onInput, { once: true });
        let insertedViaExecCommand = false;
        if (typeof document !== "undefined" && typeof document.execCommand === "function") {
          try {
            insertedViaExecCommand = document.execCommand("insertText", false, INDENT);
          } catch {
            insertedViaExecCommand = false;
          }
        }
        ta.removeEventListener("input", onInput);
        if (insertedViaExecCommand && ta.value !== prevValue) {
          if (!inputFired) {
            updateCursorFromElement(ta, ta.value);
            onChange(ta.value);
          }
          syncGutterScroll();
          return;
        }
      }
      const result = applyTabIndentation(source, start, end, event.shiftKey);
      if (!result.changed) {
        return;
      }
      onChange(result.nextValue);
      requestAnimationFrame(() => {
        const currentTa = textareaRef.current;
        if (!currentTa) return;
        if (currentTa.value === result.nextValue) {
          currentTa.selectionStart = result.nextStart;
          currentTa.selectionEnd = result.nextEnd;
          setCursor(computeCursorPosition(result.nextValue, result.nextStart));
        }
        syncGutterScroll();
      });
    }
  };

  const statusBadgeState = saving ? "saving" : dirty ? "modified" : "saved";
  const statusBadgeLabel = saving ? "Saving…" : dirty ? "Modified" : "Saved";

  return (
    <div className="preview-editor" role="region" aria-label="Code editor">
      <div className="preview-editor__main">
        <div ref={gutterRef} className="preview-editor__gutter" aria-hidden="true">
          {lineNumbers.map((lineNumber) => (
            <div key={lineNumber} className="preview-editor__line-num">
              {lineNumber}
            </div>
          ))}
        </div>

        <textarea
          ref={textareaRef}
          className="preview-editor__textarea"
          aria-label={`Edit ${fileName}`}
          value={source}
          readOnly={readOnly}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(event) => {
            const nextValue = event.currentTarget.value;
            updateCursorFromElement(event.currentTarget, nextValue);
            onChange(nextValue);
          }}
          onClick={handleCursorEvent}
          onKeyUp={handleCursorEvent}
          onSelect={handleCursorEvent}
          onKeyDown={handleKeyDown}
          onScroll={syncGutterScroll}
        />
      </div>

      <footer className="preview-editor__footer" aria-label="Editor status">
        <div className="preview-editor__footer-group">
          <span className="preview-editor__status-item">
            Ln {cursor.line}, Col {cursor.col}
          </span>
          <span className="preview-editor__status-item">{lineCount} lines</span>
          <span className="preview-toolbar__badge">{displayLanguage}</span>
        </div>

        <div className="preview-editor__footer-group">
          <button
            type="button"
            className="preview-editor__status-btn"
            aria-pressed={tabMovesFocus}
            title="Toggle Tab key behavior (Ctrl+M / Cmd+M)"
            onClick={toggleTabMovesFocus}
          >
            {tabMovesFocus ? "Tab moves focus" : "Tab indents"}
          </button>
          <span className="preview-editor__badge" data-state={statusBadgeState}>
            {statusBadgeLabel}
          </span>
        </div>
      </footer>
    </div>
  );
}
