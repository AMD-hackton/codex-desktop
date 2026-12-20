import { useEffect, useRef } from "react";
import type { JSX, KeyboardEvent } from "react";
import { Icon } from "../icons";
import "./transcript-search.css";

export interface TranscriptSearchBarProps {
  query: string;
  caseSensitive: boolean;
  matchCount: number;
  activeMatchIndex: number;
  totalOccurrences: number;
  openNonce: number;
  onQueryChange(next: string): void;
  onToggleCaseSensitive(): void;
  onNext(): void;
  onPrev(): void;
  onClose(): void;
}

export function TranscriptSearchBar({
  query,
  caseSensitive,
  matchCount,
  activeMatchIndex,
  totalOccurrences,
  openNonce,
  onQueryChange,
  onToggleCaseSensitive,
  onNext,
  onPrev,
  onClose,
}: TranscriptSearchBarProps): JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [openNonce]);

  const hasQuery = query.trim().length > 0;
  const clampedActiveIndex =
    matchCount > 0 ? Math.min(Math.max(0, activeMatchIndex), matchCount - 1) : 0;

  let statusLabel = "";
  if (hasQuery) {
    statusLabel =
      matchCount === 0 ? "No matches" : `${clampedActiveIndex + 1} / ${matchCount}`;
  }

  const statusTitle =
    hasQuery && matchCount > 0 && totalOccurrences !== matchCount
      ? `${totalOccurrences} occurrence${totalOccurrences === 1 ? "" : "s"}`
      : undefined;

  const handleContainerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (matchCount === 0) return;
      if (event.shiftKey) {
        onPrev();
      } else {
        onNext();
      }
    }
  };

  return (
    <div
      className="transcript-search-anchor"
      role="search"
      aria-label="Find in conversation"
      onKeyDown={handleContainerKeyDown}
    >
      <Icon name="search" size={14} className="transcript-search__icon" />
      <input
        ref={inputRef}
        type="text"
        className="transcript-search__input"
        value={query}
        aria-label="Search messages"
        placeholder="Find in conversation…"
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={handleInputKeyDown}
      />
      {statusLabel ? (
        <span
          className={
            matchCount === 0
              ? "transcript-search__status transcript-search__status--empty"
              : "transcript-search__status"
          }
          title={statusTitle}
          aria-live="polite"
          aria-atomic="true"
        >
          {statusLabel}
        </span>
      ) : null}
      <button
        type="button"
        className={
          caseSensitive
            ? "transcript-search__btn transcript-search__btn--toggle is-active"
            : "transcript-search__btn transcript-search__btn--toggle"
        }
        aria-pressed={caseSensitive}
        aria-label="Match case"
        title="Match case"
        onClick={onToggleCaseSensitive}
      >
        Aa
      </button>
      <span className="transcript-search__divider" aria-hidden="true" />
      <button
        type="button"
        className="transcript-search__btn"
        disabled={matchCount === 0}
        aria-label="Previous match"
        title="Previous match (Shift+Enter)"
        onClick={onPrev}
      >
        <Icon name="chevron-up" size={14} />
      </button>
      <button
        type="button"
        className="transcript-search__btn"
        disabled={matchCount === 0}
        aria-label="Next match"
        title="Next match (Enter)"
        onClick={onNext}
      >
        <Icon name="chevron-down" size={14} />
      </button>
      <button
        type="button"
        className="transcript-search__btn"
        aria-label="Close find bar"
        title="Close (Escape)"
        onClick={onClose}
      >
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}
