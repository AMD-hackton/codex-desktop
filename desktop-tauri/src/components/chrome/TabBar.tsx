import { useEffect, useRef } from "react";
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
};

function tabTitle(tab: TabBarTab): string {
  const title = typeof tab.title === "string" ? tab.title.trim() : "";
  return title.length > 0 ? title : "Untitled";
}

/**
 * The 44px strip above the conversation column. Tabs scroll horizontally when
 * they overflow; the strip itself never shows a scrollbar. The close affordance
 * is hidden until the tab is hovered, focused or active.
 */
export function TabBar({
  tabs,
  activeTabId,
  onSelect,
  onClose,
  onNewTab,
}: TabBarProps): ReactElement {
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  // Keep the selected tab in view when tabs are opened, closed or switched.
  // Only the strip's horizontal scroll is touched, never the page itself.
  useEffect(() => {
    const scroller = scrollerRef.current;
    const node = tabRefs.current.get(activeTabId);
    if (!scroller || !node) return;

    const nodeRect = node.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    if (nodeRect.left < scrollerRect.left) {
      scroller.scrollLeft -= scrollerRect.left - nodeRect.left;
    } else if (nodeRect.right > scrollerRect.right) {
      scroller.scrollLeft += nodeRect.right - scrollerRect.right;
    }
  }, [activeTabId, tabs.length]);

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
            >
              <button
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                className="tab-bar__select"
                title={title}
                onClick={() => onSelect(tab.id)}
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
                  onClick={() => onClose(tab.id)}
                >
                  <Icon name="x" size={12} />
                </button>
              ) : null}
            </div>
          );
        })}
      </div>

      <button
        type="button"
        className="tab-bar__new"
        aria-label="New tab"
        title="New tab"
        onClick={onNewTab}
      >
        <span aria-hidden="true">+</span>
      </button>
    </div>
  );
}
