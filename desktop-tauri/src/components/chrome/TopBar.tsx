import { useEffect, useId, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Icon } from "../icons";
import "./top-bar.css";

export type TopBarProps = {
  title: string;
  connected: boolean;
  providerName?: string | null;
  quietTitle?: boolean;
  rightPanelOpen: boolean;
  splitOpen: boolean;
  hideSplitButton?: boolean;
  isWorkMode?: boolean;
  onToggleRightPanel(): void;
  onToggleSplit(): void;
  onOpenSettings(): void;
  onRestart?(): void;
  onShare?(): void;
  onOpenAbout?(): void;
};

export function TopBar({
  title,
  connected,
  providerName,
  quietTitle = false,
  rightPanelOpen,
  splitOpen,
  hideSplitButton = false,
  isWorkMode = false,
  onToggleRightPanel,
  onToggleSplit,
  onOpenSettings,
  onRestart,
  onShare,
  onOpenAbout,
}: TopBarProps): ReactElement {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuId = useId();
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const openFocusTargetRef = useRef<"first" | "last">("first");

  const restartDisabled = !onRestart;
  const provider = typeof providerName === "string" ? providerName.trim() : "";

  useEffect(() => {
    if (!menuOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (anchorRef.current?.contains(event.target)) return;
      setMenuOpen(false);
      // The browser applies its own focus after pointerdown. Only pull focus back
      // here when the click landed on something that cannot take it, otherwise
      // the two focus moves race and the clicked control ends up unfocused.
      const target =
        event.target instanceof Element
          ? event.target
          : event.target.parentElement;
      const focusable = target?.closest(
        "button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex], [contenteditable]:not([contenteditable='false'])",
      );
      if (!focusable) triggerRef.current?.focus();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // The menu owns Escape while it is open; do not also close an ancestor
      // dialog.
      event.preventDefault();
      event.stopPropagation();
      setMenuOpen(false);
      triggerRef.current?.focus();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [menuOpen]);

  // Land focus on the first (or last, when opened via ArrowUp) enabled command
  // so the menu is keyboard-navigable the moment it opens.
  useEffect(() => {
    if (!menuOpen) return;
    const target = openFocusTargetRef.current;
    openFocusTargetRef.current = "first";
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>(
      '[role="menuitem"]:not([disabled])',
    );
    if (!items || items.length === 0) {
      menuRef.current?.focus();
      return;
    }
    const item = target === "last" ? items[items.length - 1] : items[0];
    item?.focus();
  }, [menuOpen]);

  const moveFocus = (direction: 1 | -1 | "first" | "last") => {
    const root = menuRef.current;
    if (!root) return;
    const items = Array.from(
      root.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])'),
    );
    if (items.length === 0) return;

    if (direction === "first") {
      items[0]?.focus();
      return;
    }
    if (direction === "last") {
      items[items.length - 1]?.focus();
      return;
    }

    const index = items.findIndex((item) => item === document.activeElement);
    const next =
      index < 0
        ? direction === 1
          ? 0
          : items.length - 1
        : (index + direction + items.length) % items.length;
    items[next]?.focus();
  };

  const closeMenu = (restoreFocus: boolean) => {
    setMenuOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  };

  const openSettings = () => {
    closeMenu(true);
    onOpenSettings();
  };

  const restart = () => {
    if (restartDisabled || isWorkMode) return;
    closeMenu(true);
    onRestart?.();
  };

  const openAbout = () => {
    if (!onOpenAbout) return;
    closeMenu(true);
    onOpenAbout();
  };

  return (
    <header className="top-bar" data-split-open={splitOpen ? "true" : undefined}>
      <span
        className={quietTitle ? "top-bar__dot top-bar__dot--quiet" : "top-bar__dot"}
        data-connected={connected ? "true" : "false"}
        role="img"
        aria-label={connected ? "Connected" : "Disconnected"}
        title={connected ? "Connected" : "Disconnected"}
      />

      <h1
        className={quietTitle ? "top-bar__title visually-hidden" : "top-bar__title"}
        title={title}
      >
        {title}
      </h1>

      {provider ? (
        <span className="top-bar__provider" title={provider}>
          {provider}
        </span>
      ) : null}

      <div className="top-bar__actions">
        <div className="top-bar__menu-anchor" ref={anchorRef}>
          <button
            ref={triggerRef}
            type="button"
            className="top-bar__btn"
            aria-label="More"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
            title="More"
            onClick={() => {
              openFocusTargetRef.current = "first";
              setMenuOpen((open) => !open);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                if (menuOpen) {
                  moveFocus("first");
                } else {
                  openFocusTargetRef.current = "first";
                  setMenuOpen(true);
                }
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                if (menuOpen) {
                  moveFocus("last");
                } else {
                  openFocusTargetRef.current = "last";
                  setMenuOpen(true);
                }
              }
            }}
          >
            <Icon name="more" size={16} />
          </button>

          {menuOpen ? (
            <div
              id={menuId}
              ref={menuRef}
              className="top-bar__menu"
              role="menu"
              aria-label="More actions"
              tabIndex={-1}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  moveFocus(1);
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  moveFocus(-1);
                } else if (event.key === "Home") {
                  event.preventDefault();
                  moveFocus("first");
                } else if (event.key === "End") {
                  event.preventDefault();
                  moveFocus("last");
                } else if (event.key === "Tab") {
                  // Move focus to the trigger before the menu unmounts, then let
                  // the browser continue the tab move from there.
                  closeMenu(true);
                }
              }}
            >
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="top-bar__menu-item"
                onClick={openSettings}
              >
                Settings
              </button>
              {!isWorkMode ? (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="top-bar__menu-item"
                  disabled={restartDisabled}
                  onClick={restart}
                >
                  Restart
                </button>
              ) : null}
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="top-bar__menu-item"
                disabled={!onOpenAbout}
                onClick={openAbout}
              >
                About Codex
              </button>
            </div>
          ) : null}
        </div>

        <button
          type="button"
          className="top-bar__btn"
          aria-label="Share"
          title="Share"
          disabled={!onShare}
          onClick={onShare}
        >
          <Icon name="share" size={16} />
        </button>

        <button
          type="button"
          className="top-bar__btn"
          aria-label={rightPanelOpen ? "Close right panel" : "Open right panel"}
          title="Toggle right panel"
          aria-pressed={rightPanelOpen}
          onClick={onToggleRightPanel}
        >
          <Icon name="panel-right" size={16} />
        </button>

        {!hideSplitButton ? (
          <button
            type="button"
            className="top-bar__btn"
            aria-label="Split view"
            title="Split view"
            aria-pressed={splitOpen}
            onClick={onToggleSplit}
          >
            <Icon name="split" size={16} />
          </button>
        ) : null}
      </div>
    </header>
  );
}
