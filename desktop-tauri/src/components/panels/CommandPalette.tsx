import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { Icon } from "../icons";
import "./command-palette.css";

export type CommandPaletteItem = {
  id: string;
  label: string;
  category: string;
  description?: string;
  shortcut?: string;
  keywords?: string[];
  disabled?: boolean;
  active?: boolean;
  onSelect(): void;
};

export type CommandPaletteProps = {
  open: boolean;
  onClose(): void;
  items: CommandPaletteItem[];
};

type CommandGroup = {
  category: string;
  entries: Array<{ item: CommandPaletteItem; flatIndex: number }>;
};

const WORD_BOUNDARY_RE = /[\s\-_/:.]/;

function fuzzySubsequenceScore(needle: string, target: string): number | null {
  if (!needle) return 0;
  if (needle.length > target.length) return null;

  let needleIndex = 0;
  let score = 0;
  let lastMatch = -2;

  for (let i = 0; i < target.length && needleIndex < needle.length; i += 1) {
    if (target[i] !== needle[needleIndex]) continue;
    score += 10;
    if (i === 0 || WORD_BOUNDARY_RE.test(target[i - 1] ?? "")) {
      score += 20;
    }
    if (i === lastMatch + 1) {
      score += 15;
    } else if (lastMatch >= 0) {
      score -= Math.min(8, i - lastMatch - 1);
    }
    lastMatch = i;
    needleIndex += 1;
  }

  if (needleIndex !== needle.length) return null;
  return score - Math.min(20, Math.floor((target.length - needle.length) / 3));
}

function scoreCommand(
  item: CommandPaletteItem,
  trimmedQuery: string,
  tokens: string[],
  compactQuery: string,
): number | null {
  if (!trimmedQuery) return 0;

  const label = item.label.toLowerCase();
  const category = item.category.toLowerCase();
  const description = (item.description ?? "").toLowerCase();
  const keywords = (item.keywords ?? []).map((entry) => entry.toLowerCase());
  const keywordsText = keywords.join(" ");
  const haystack = `${label} ${category} ${description} ${keywordsText}`;

  const allTokensMatch = tokens.every((token) => haystack.includes(token));
  if (allTokensMatch) {
    let score = 100;
    if (label === trimmedQuery) {
      score += 1000;
    } else if (label.startsWith(trimmedQuery)) {
      score += 600;
    } else if (label.includes(trimmedQuery)) {
      const idx = label.indexOf(trimmedQuery);
      score += idx === 0 || WORD_BOUNDARY_RE.test(label[idx - 1] ?? "") ? 450 : 350;
    }

    for (const token of tokens) {
      if (label.includes(token)) {
        const idx = label.indexOf(token);
        score += idx === 0 || WORD_BOUNDARY_RE.test(label[idx - 1] ?? "") ? 160 : 120;
      } else if (keywordsText.includes(token)) {
        score += 80;
      } else if (category.includes(token)) {
        score += 60;
      } else if (description.includes(token)) {
        score += 30;
      }
    }
    return score;
  }

  if (!compactQuery) return null;

  const labelScore = fuzzySubsequenceScore(compactQuery, label);
  if (labelScore !== null && labelScore > 0) {
    return 50 + labelScore;
  }

  let bestKeywordScore: number | null = null;
  for (const keyword of keywords) {
    const kScore = fuzzySubsequenceScore(compactQuery, keyword);
    if (kScore !== null && kScore > 0) {
      bestKeywordScore =
        bestKeywordScore === null ? kScore : Math.max(bestKeywordScore, kScore);
    }
  }
  if (bestKeywordScore !== null) {
    return 30 + bestKeywordScore;
  }

  const combinedScore = fuzzySubsequenceScore(
    compactQuery,
    `${category} ${label}`,
  );
  if (combinedScore !== null && combinedScore > 10) {
    return 15 + combinedScore;
  }

  return null;
}

const FALLBACK_FOCUS_SELECTORS = [
  ".composer-textarea:not(:disabled)",
  "[data-open-settings]:not(:disabled)",
  '.icon-rail__avatar[aria-label="Settings"]:not(:disabled)',
  '.icon-rail__update-btn:not(:disabled)',
  '.icon-rail__btn[aria-label="Settings"]:not(:disabled)',
  ".top-bar__btn:not(:disabled)",
  ".window-bar__icon-btn:not(:disabled)",
  ".app-chat[tabindex]",
] as const;

function isElementFocusableOutsideDialog(
  el: unknown,
  currentDialog: HTMLDialogElement | null,
): el is HTMLElement {
  if (!(el instanceof HTMLElement) || !el.isConnected) return false;
  if (el === document.body || el === document.documentElement) return false;
  if (currentDialog && currentDialog.contains(el)) return false;
  if (el.closest("dialog")) return false;
  if (el.closest("[hidden], [inert]")) return false;
  if ("disabled" in el && (el as HTMLButtonElement).disabled) return false;
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return typeof el.focus === "function";
}

function findFallbackFocusTarget(
  currentDialog: HTMLDialogElement | null,
): HTMLElement | null {
  if (typeof document === "undefined") return null;
  for (const selector of FALLBACK_FOCUS_SELECTORS) {
    const candidates = document.querySelectorAll(selector);
    for (const candidate of candidates) {
      if (isElementFocusableOutsideDialog(candidate, currentDialog)) {
        return candidate;
      }
    }
  }
  return null;
}

function isActiveFocusInOtherModal(currentDialog: HTMLDialogElement | null): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement;
  if (active instanceof Element) {
    const modal = active.closest('dialog[open], :not(dialog)[aria-modal="true"]');
    if (modal && modal !== currentDialog) return true;
  }
  const openModals = document.querySelectorAll('dialog[open], :not(dialog)[aria-modal="true"]');
  for (const modal of openModals) {
    if (modal !== currentDialog) return true;
  }
  return false;
}

export function CommandPalette({ open, onClose, items }: CommandPaletteProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const priorFocusRef = useRef<HTMLElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pointerDownInsideRef = useRef(false);
  const closingProgrammaticallyRef = useRef(false);
  const focusRafRef = useRef<number | null>(null);
  const openRef = useRef(open);
  openRef.current = open;

  const idPrefix = useId();
  const listId = `${idPrefix}-list`;
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState<number>(-1);

  const { orderedItems, groups } = useMemo(() => {
    const trimmedQuery = query.trim().toLowerCase();
    const tokens = trimmedQuery ? trimmedQuery.split(/\s+/).filter(Boolean) : [];
    const compactQuery = tokens.join("");

    let matched: CommandPaletteItem[];
    if (!trimmedQuery) {
      matched = items;
    } else {
      const scored: Array<{
        item: CommandPaletteItem;
        score: number;
        index: number;
      }> = [];
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        const score = scoreCommand(item, trimmedQuery, tokens, compactQuery);
        if (score !== null) {
          scored.push({ item, score, index });
        }
      }
      scored.sort((a, b) => b.score - a.score || a.index - b.index);
      matched = scored.map((entry) => entry.item);
    }

    const groupedByCategory = new Map<string, CommandPaletteItem[]>();
    for (const item of matched) {
      const category = item.category || "General";
      const list = groupedByCategory.get(category);
      if (list) {
        list.push(item);
      } else {
        groupedByCategory.set(category, [item]);
      }
    }

    const nextOrdered: CommandPaletteItem[] = [];
    const nextGroups: CommandGroup[] = [];
    for (const [category, categoryItems] of groupedByCategory) {
      const entries: CommandGroup["entries"] = [];
      for (const item of categoryItems) {
        const flatIndex = nextOrdered.length;
        nextOrdered.push(item);
        entries.push({ item, flatIndex });
      }
      nextGroups.push({ category, entries });
    }

    return { orderedItems: nextOrdered, groups: nextGroups };
  }, [items, query]);

  const resetPaletteState = () => {
    setQuery("");
    setActiveIndex(-1);
  };

  const focusElement = (target: HTMLElement | null) => {
    if (!target) return;
    try {
      target.focus({ preventScroll: true });
    } catch {
      target.focus();
    }
  };

  const hasValidPostCloseFocus = (dialog: HTMLDialogElement | null): boolean => {
    if (typeof document === "undefined") return true;
    if (isActiveFocusInOtherModal(dialog)) return true;
    return isElementFocusableOutsideDialog(document.activeElement, dialog);
  };

  const cancelPendingFocusCheck = () => {
    if (focusRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(focusRafRef.current);
      focusRafRef.current = null;
    }
  };

  const restoreFocus = () => {
    const dialog = dialogRef.current;
    const candidate = priorFocusRef.current;
    priorFocusRef.current = null;
    if (hasValidPostCloseFocus(dialog)) return;
    const target = isElementFocusableOutsideDialog(candidate, dialog)
      ? candidate
      : findFallbackFocusTarget(dialog);
    focusElement(target);
  };

  const schedulePostSelectFocusCheck = () => {
    cancelPendingFocusCheck();
    if (typeof requestAnimationFrame !== "function") return;
    focusRafRef.current = requestAnimationFrame(() => {
      focusRafRef.current = null;
      if (openRef.current) return;
      const dialog = dialogRef.current;
      if (!dialog?.isConnected) return;
      if (hasValidPostCloseFocus(dialog)) return;
      focusElement(findFallbackFocusTarget(dialog));
    });
  };

  useEffect(() => () => cancelPendingFocusCheck(), []);

  useEffect(() => {
    const dialog = dialogRef.current;
    pointerDownInsideRef.current = false;

    if (open) {
      cancelPendingFocusCheck();
      closingProgrammaticallyRef.current = false;
      if (dialog && !dialog.open) {
        const active = document.activeElement;
        priorFocusRef.current = isElementFocusableOutsideDialog(active, dialog)
          ? active
          : findFallbackFocusTarget(dialog);
        setQuery("");
        dialog.showModal();
      }
      inputRef.current?.focus();
    } else {
      if (dialog && dialog.open) {
        closingProgrammaticallyRef.current = true;
        dialog.close();
        restoreFocus();
      }
      resetPaletteState();
    }
  }, [open]);

  // Reset highlighted option to the first enabled item whenever palette opens or query changes.
  useEffect(() => {
    if (!open) return;
    const firstEnabled = orderedItems.findIndex((item) => !item.disabled);
    setActiveIndex(firstEnabled);
  }, [open, query]);

  // Keep activeIndex valid if items change while palette stays open.
  useEffect(() => {
    if (!open) return;
    setActiveIndex((prev) => {
      if (prev >= 0 && prev < orderedItems.length && !orderedItems[prev]?.disabled) {
        return prev;
      }
      return orderedItems.findIndex((item) => !item.disabled);
    });
  }, [open, orderedItems]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    optionRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  const closePalette = () => {
    const dialog = dialogRef.current;
    if (dialog && dialog.open) {
      closingProgrammaticallyRef.current = true;
      dialog.close();
    }
    resetPaletteState();
    restoreFocus();
    onClose();
  };

  const executeItem = (item: CommandPaletteItem) => {
    if (item.disabled) return;
    const dialog = dialogRef.current;
    if (dialog && dialog.open) {
      closingProgrammaticallyRef.current = true;
      dialog.close();
    }
    resetPaletteState();
    restoreFocus();
    onClose();
    item.onSelect();
    if (!hasValidPostCloseFocus(dialogRef.current)) {
      focusElement(findFallbackFocusTarget(dialogRef.current));
    }
    schedulePostSelectFocusCheck();
  };

  const moveSelection = (step: 1 | -1 | "first" | "last") => {
    if (orderedItems.length === 0) return;
    if (step === "first") {
      const idx = orderedItems.findIndex((item) => !item.disabled);
      setActiveIndex(idx);
      return;
    }
    if (step === "last") {
      for (let i = orderedItems.length - 1; i >= 0; i -= 1) {
        if (!orderedItems[i]?.disabled) {
          setActiveIndex(i);
          return;
        }
      }
      setActiveIndex(-1);
      return;
    }

    const total = orderedItems.length;
    const start = activeIndex >= 0 ? activeIndex : step === 1 ? -1 : 0;
    for (let offset = 1; offset <= total; offset += 1) {
      const candidate = (start + step * offset + total * 2) % total;
      if (!orderedItems[candidate]?.disabled) {
        setActiveIndex(candidate);
        return;
      }
    }
    setActiveIndex(-1);
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }

    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        event.stopPropagation();
        moveSelection(1);
        break;
      case "ArrowUp":
        event.preventDefault();
        event.stopPropagation();
        moveSelection(-1);
        break;
      case "Home":
        event.preventDefault();
        event.stopPropagation();
        moveSelection("first");
        break;
      case "End":
        event.preventDefault();
        event.stopPropagation();
        moveSelection("last");
        break;
      case "Enter": {
        event.preventDefault();
        event.stopPropagation();
        const item = activeIndex >= 0 ? orderedItems[activeIndex] : undefined;
        if (item && !item.disabled) {
          executeItem(item);
        }
        break;
      }
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        closePalette();
        break;
      default:
        break;
    }
  };

  const optionId = (index: number) => `${idPrefix}-option-${index}`;
  const activeOptionId =
    activeIndex >= 0 && activeIndex < orderedItems.length
      ? optionId(activeIndex)
      : undefined;

  return (
    <dialog
      ref={dialogRef}
      className="command-palette"
      aria-label="Command palette"
      onClose={() => {
        if (closingProgrammaticallyRef.current) {
          closingProgrammaticallyRef.current = false;
          return;
        }
        resetPaletteState();
        if (openRef.current) {
          restoreFocus();
          onClose();
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        closePalette();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closePalette();
        }
      }}
      onPointerDown={(event) => {
        pointerDownInsideRef.current = event.target !== dialogRef.current;
      }}
      onPointerCancel={() => {
        pointerDownInsideRef.current = false;
      }}
      onClick={(event) => {
        const startedInside = pointerDownInsideRef.current;
        pointerDownInsideRef.current = false;
        if (!startedInside && event.target === dialogRef.current) {
          closePalette();
        }
      }}
    >
      <div className="command-palette__shell">
        <div className="command-palette__search">
          <span className="command-palette__search-icon" aria-hidden="true">
            <Icon name="search" size={16} />
          </span>
          <input
            ref={inputRef}
            type="text"
            className="command-palette__input"
            role="combobox"
            aria-label="Search commands"
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={activeOptionId}
            placeholder="Type a command or search…"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleInputKeyDown}
          />
          {query ? (
            <button
              type="button"
              tabIndex={-1}
              className="command-palette__clear"
              aria-label="Clear search"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              <Icon name="x" size={14} />
            </button>
          ) : null}
        </div>

        <div
          id={listId}
          role="listbox"
          aria-label="Commands"
          className="command-palette__list"
        >
          {orderedItems.length === 0 ? (
            <div className="command-palette__empty" role="status">
              No matching commands
            </div>
          ) : (
            groups.map((group, groupIndex) => {
              const groupLabelId = `${idPrefix}-group-${groupIndex}`;
              return (
                <div
                  key={group.category}
                  role="group"
                  aria-labelledby={groupLabelId}
                  className="command-palette__group"
                >
                  <div
                    id={groupLabelId}
                    role="presentation"
                    className="command-palette__group-label"
                  >
                    {group.category}
                  </div>
                  {group.entries.map(({ item, flatIndex }) => {
                    const isSelected = flatIndex === activeIndex;
                    return (
                      <button
                        key={item.id}
                        ref={(node) => {
                          optionRefs.current[flatIndex] = node;
                        }}
                        type="button"
                        role="option"
                        id={optionId(flatIndex)}
                        tabIndex={-1}
                        aria-selected={isSelected}
                        aria-disabled={item.disabled ? true : undefined}
                        className={[
                          "command-palette__item",
                          isSelected ? "is-active" : "",
                          item.disabled ? "is-disabled" : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        onMouseEnter={() => {
                          if (!item.disabled) setActiveIndex(flatIndex);
                        }}
                        onMouseDown={(event) => {
                          event.preventDefault();
                        }}
                        onClick={() => {
                          if (!item.disabled) executeItem(item);
                        }}
                      >
                        <span className="command-palette__item-main">
                          <span className="command-palette__item-title-row">
                            <span className="command-palette__item-label">
                              {item.label}
                            </span>
                            {item.active ? (
                              <span className="command-palette__active-pill">
                                Active
                              </span>
                            ) : null}
                          </span>
                          {item.description ? (
                            <span className="command-palette__item-desc">
                              {item.description}
                            </span>
                          ) : null}
                        </span>
                        {item.shortcut ? (
                          <kbd className="command-palette__shortcut">
                            {item.shortcut}
                          </kbd>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              );
            })
          )}
        </div>

        <footer className="command-palette__footer" aria-hidden="true">
          <span className="command-palette__hint">
            <kbd className="command-palette__key">↑↓</kbd> Navigate
          </span>
          <span className="command-palette__hint">
            <kbd className="command-palette__key">↵</kbd> Run
          </span>
          <span className="command-palette__hint">
            <kbd className="command-palette__key">Esc</kbd> Close
          </span>
        </footer>
      </div>
    </dialog>
  );
}
