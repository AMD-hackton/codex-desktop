import { useEffect, useLayoutEffect, useRef } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from "react";

import { Icon } from "../icons";
import "./tab-bar.css";

export type TabBarTab = {
  id: string;
  title: string;
};

export type TabBarProps = {
  tabs: TabBarTab[];
  activeTabId: string;
  onSelect(id: string): void;
  onClose?(id: string): void;
  onNewTab(): void;
  splitOpen?: boolean;
  onToggleSplit?(): void;
  splitExpanded?: boolean;
  onToggleExpand?(): void;
};

type ClosedFocusTarget = {
  closedTabId: string;
  fallbackTabId: string | null;
};

function tabTitle(tab: TabBarTab): string {
  const title = typeof tab.title === "string" ? tab.title.trim() : "";
  return title.length > 0 ? title : "Untitled";
}

/**
 * The 52px header strip at the top of the split-view preview pane, aligned
 * with TopBar. Tabs scroll horizontally when they overflow; the strip itself
 * never shows a scrollbar. The close affordance is hidden until the tab is
 * hovered, focused or active.
 */
export function TabBar({
  tabs,
  activeTabId,
  onSelect,
  onClose,
  onNewTab,
  splitOpen,
  onToggleSplit,
  splitExpanded,
  onToggleExpand,
}: TabBarProps): ReactElement {
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const tabItemRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const newTabRef = useRef<HTMLButtonElement | null>(null);
  const lastClosedFocusTargetRef = useRef<ClosedFocusTarget | null>(null);

  // Keep the selected tab in view when tabs are opened, closed or switched.
  // Only the strip's horizontal scroll is touched, never the page itself.
  useEffect(() => {
    const scroller = scrollerRef.current;
    const node = tabItemRefs.current.get(activeTabId) ?? tabRefs.current.get(activeTabId);
    if (!scroller || !node) return;

    const nodeRect = node.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    if (nodeRect.left < scrollerRect.left) {
      scroller.scrollLeft -= scrollerRect.left - nodeRect.left;
    } else if (nodeRect.right > scrollerRect.right) {
      scroller.scrollLeft += nodeRect.right - scrollerRect.right;
    }
  }, [activeTabId, tabs.length]);

  // Restore focus to the next active tab button when closing a tab while focus
  // lived inside that tab (e.g. activating its Close button via keyboard).
  useLayoutEffect(() => {
    const pending = lastClosedFocusTargetRef.current;
    if (!pending) return;

    if (tabs.some((tab) => tab.id === pending.closedTabId)) {
      const activeEl = document.activeElement;
      const stillInsideClosedTab = Boolean(
        activeEl && tabItemRefs.current.get(pending.closedTabId)?.contains(activeEl),
      );
      if (!stillInsideClosedTab) {
        lastClosedFocusTargetRef.current = null;
      }
      return;
    }

    lastClosedFocusTargetRef.current = null;

    const activeEl = document.activeElement;
    const shouldRestoreFocus =
      activeEl === null ||
      activeEl === document.body ||
      activeEl === document.documentElement ||
      Boolean(scrollerRef.current?.contains(activeEl));
    if (!shouldRestoreFocus) return;

    const target =
      tabRefs.current.get(activeTabId) ??
      (pending.fallbackTabId ? tabRefs.current.get(pending.fallbackTabId) : undefined) ??
      (tabs[0] ? tabRefs.current.get(tabs[0].id) : undefined) ??
      newTabRef.current;
    target?.focus({ preventScroll: true });
  }, [tabs, activeTabId]);

  const handleClose = (tabId: string) => {
    if (!onClose) return;

    const tabItem = tabItemRefs.current.get(tabId);
    const activeEl = document.activeElement;
    const focusInsideClosedTab = Boolean(activeEl && tabItem?.contains(activeEl));

    if (focusInsideClosedTab) {
      const closedIndex = tabs.findIndex((tab) => tab.id === tabId);
      const remaining = tabs.filter((tab) => tab.id !== tabId);
      const fallbackTab =
        closedIndex >= 0 && remaining.length > 0
          ? (remaining[Math.min(closedIndex, remaining.length - 1)] ?? remaining[0])
          : (remaining[0] ?? null);

      lastClosedFocusTargetRef.current = {
        closedTabId: tabId,
        fallbackTabId: fallbackTab ? fallbackTab.id : null,
      };
    } else {
      lastClosedFocusTargetRef.current = null;
    }

    onClose(tabId);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const list = Array.isArray(tabs) ? tabs : [];
    if (list.length === 0) return;

    const key = event.key;
    if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") {
      return;
    }

    const currentIndex = list.findIndex((tab) => tab.id === activeTabId);
    const from = currentIndex >= 0 ? currentIndex : 0;
    let nextIndex = from;

    switch (key) {
      case "ArrowLeft":
        nextIndex = (from - 1 + list.length) % list.length;
        break;
      case "ArrowRight":
        nextIndex = (from + 1) % list.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = list.length - 1;
        break;
      default:
        return;
    }

    const next = list[nextIndex];
    if (!next) return;

    event.preventDefault();
    lastClosedFocusTargetRef.current = null;
    onSelect(next.id);
    tabRefs.current.get(next.id)?.focus();
  };

  return (
    <div className="tab-bar">
      {/* The listbox owns the tab roles: the strip also holds the "+" button and
          must not claim to be a tablist itself. */}
      <div
        className="tab-bar__tabs"
        ref={scrollerRef}
        role="tablist"
        aria-label="Open tabs"
        onKeyDown={handleKeyDown}
      >
        {tabs.map((tab) => {
          const title = tabTitle(tab);
          const active = tab.id === activeTabId;
          return (
            <div
              key={tab.id}
              className="tab-bar__tab"
              role="presentation"
              data-active={active ? "true" : undefined}
              ref={(node) => {
                if (node) tabItemRefs.current.set(tab.id, node);
                else tabItemRefs.current.delete(tab.id);
              }}
              onBlur={(event) => {
                const related = event.relatedTarget;
                if (
                  lastClosedFocusTargetRef.current?.closedTabId === tab.id &&
                  event.currentTarget.isConnected &&
                  (!(related instanceof Node) || !event.currentTarget.contains(related))
                ) {
                  lastClosedFocusTargetRef.current = null;
                }
              }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                className="tab-bar__select"
                title={title}
                onClick={() => {
                  lastClosedFocusTargetRef.current = null;
                  onSelect(tab.id);
                }}
                ref={(node) => {
                  if (node) tabRefs.current.set(tab.id, node);
                  else tabRefs.current.delete(tab.id);
                }}
              >
                <span className="tab-bar__title">{title}</span>
              </button>

              {onClose ? (
                <button
                  type="button"
                  className="tab-bar__close"
                  aria-label={`Close ${title}`}
                  title={`Close ${title}`}
                  onClick={() => handleClose(tab.id)}
                >
                  <Icon name="x" size={12} />
                </button>
              ) : null}
            </div>
          );
        })}
      </div>

      <button
        ref={newTabRef}
        type="button"
        className="tab-bar__new"
        aria-label="New tab"
        title="New tab"
        onClick={() => {
          lastClosedFocusTargetRef.current = null;
          onNewTab();
        }}
      >
        <span aria-hidden="true">+</span>
      </button>

      {onToggleExpand || onToggleSplit ? (
        <div className="tab-bar__actions">
          {onToggleExpand ? (
            <button
              type="button"
              className="tab-bar__action"
              aria-label={splitExpanded ? "Restore split view" : "Expand preview"}
              title={splitExpanded ? "Restore split view" : "Expand preview"}
              aria-pressed={Boolean(splitExpanded)}
              onClick={onToggleExpand}
            >
              <Icon name={splitExpanded ? "collapse" : "expand"} size={15} />
            </button>
          ) : null}

          {onToggleSplit ? (
            <button
              type="button"
              className="tab-bar__action"
              aria-label="Split view"
              title="Split view"
              aria-pressed={Boolean(splitOpen)}
              onClick={onToggleSplit}
            >
              <Icon name="split" size={16} />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
