import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import { Icon } from "../icons";
import { sameWorkspace, workspaceDetail, workspaceName } from "../../lib/workspaces";
import "./workspace-menu.css";

export type WorkspaceMenuAnchor = {
  /** Viewport y where the menu opens (just below the trigger). */
  top: number;
  /** Viewport y used when the menu has to flip above the trigger. */
  bottom: number;
  left: number;
  /** Trigger width; the menu never renders narrower. */
  width: number;
};

export type WorkspaceMenuProps = {
  anchor: WorkspaceMenuAnchor;
  workspaces: string[];
  /** Workspace the sidebar is currently showing, or the thread's folder. */
  activePath: string | null;
  /** The element that opened the menu; clicks on it are its own toggle. */
  trigger?: HTMLElement | null;
  onPick(path: string): void;
  onBrowse(): void;
  /** `restoreFocus` is false for backdrop clicks, which move focus themselves. */
  onDismiss(restoreFocus: boolean): void;
};

const MARGIN = 8;
const MIN_WIDTH = 248;
const ITEM_SELECTOR = '[role="menuitem"], [role="menuitemradio"]';

function itemsIn(node: HTMLElement | null): HTMLElement[] {
  return Array.from(node?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []);
}

export function WorkspaceMenu({
  anchor,
  workspaces,
  activePath,
  onPick,
  onBrowse,
  onDismiss,
  trigger = null,
}: WorkspaceMenuProps): ReactElement {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState({ top: anchor.top, left: anchor.left });
  const width = Math.max(anchor.width, MIN_WIDTH);

  // The dismiss callback comes from the sidebar and changes identity on every
  // render; keep it in a ref so the listeners are installed exactly once.
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  // Measure after mount: the menu flips above the trigger when it would run
  // past the bottom of the window, and never leaves the viewport sideways.
  useLayoutEffect(() => {
    const node = panelRef.current;
    if (!node) return;
    const height = node.offsetHeight;
    const top =
      anchor.top + height > window.innerHeight - MARGIN
        ? Math.max(MARGIN, anchor.bottom - height)
        : anchor.top;
    const left = Math.min(
      Math.max(MARGIN, anchor.left),
      Math.max(MARGIN, window.innerWidth - width - MARGIN),
    );
    setPosition((prev) => (prev.top === top && prev.left === left ? prev : { top, left }));
  }, [anchor.top, anchor.bottom, anchor.left, width, workspaces.length]);

  useEffect(() => {
    const node = panelRef.current;
    // Land on the checked workspace, falling back to the first action.
    const checked = node?.querySelector<HTMLElement>('[aria-checked="true"]');
    (checked ?? itemsIn(node)[0])?.focus();
  }, []);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panelRef.current?.contains(target)) return;
      // The trigger toggles the menu itself, so a press there must not be
      // treated as an outside dismissal (that would close and reopen it).
      if (trigger?.contains(target)) return;
      dismissRef.current(false);
    };
    // Capture Escape at the document level so it still closes the menu and does
    // not leak to ApprovalStack even if focus landed on non-focusable space.
    const handleDocEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      dismissRef.current(true);
    };
    // A fixed-position menu would detach from its trigger while the window or
    // the sidebar scrolls, so external scrolls close it while internal scroll does not.
    const handleResize = () => dismissRef.current(false);
    const handleScroll = (event: Event) => {
      if (event.target instanceof Node && panelRef.current?.contains(event.target)) return;
      dismissRef.current(false);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleDocEscape, true);
    window.addEventListener("resize", handleResize);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleDocEscape, true);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [trigger]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      // Keep the dialog / approval handlers behind the sidebar from also
      // reacting to this Escape.
      event.preventDefault();
      event.stopPropagation();
      onDismiss(true);
      return;
    }
    if (event.key === "Tab") {
      // Hand focus back to the trigger before the menu unmounts, then let the
      // browser continue the Tab move from there.
      onDismiss(true);
      return;
    }

    const items = itemsIn(panelRef.current);
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLElement);

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (current < 0) {
        items[event.key === "ArrowUp" ? items.length - 1 : 0]?.focus();
        return;
      }
      const delta = event.key === "ArrowDown" ? 1 : -1;
      items[(current + delta + items.length) % items.length]?.focus();
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  return (
    <div
      className="workspace-menu"
      role="menu"
      id="thread-list-workspace-menu"
      aria-label="Workspaces"
      aria-describedby={workspaces.length === 0 ? "thread-list-workspace-menu-empty" : undefined}
      tabIndex={-1}
      ref={panelRef}
      style={{ top: position.top, left: position.left, width }}
      onKeyDown={handleKeyDown}
    >
      {workspaces.map((path) => {
        const active = sameWorkspace(path, activePath);
        const name = workspaceName(path) || path;
        const detail = workspaceDetail(path);
        return (
          <button
            key={path}
            type="button"
            role="menuitemradio"
            aria-checked={active}
            className="workspace-menu__item"
            title={path}
            onClick={() => onPick(path)}
          >
            <Icon name="folder" size={14} />
            <span className="workspace-menu__text">
              <span className="workspace-menu__label">{name}</span>
              <span className="workspace-menu__detail">{detail || path}</span>
            </span>
            {active && <Icon name="check" size={13} className="workspace-menu__check" />}
          </button>
        );
      })}

      {workspaces.length === 0 && (
        <p className="workspace-menu__empty" id="thread-list-workspace-menu-empty">
          No projects yet. Open a folder to add one.
        </p>
      )}

      <div className="workspace-menu__separator" role="separator" />

      <button
        type="button"
        role="menuitem"
        className="workspace-menu__item"
        onClick={onBrowse}
      >
        <Icon name="folder-plus" size={14} />
        <span className="workspace-menu__text">
          <span className="workspace-menu__label">Open folder…</span>
        </span>
      </button>
    </div>
  );
}
