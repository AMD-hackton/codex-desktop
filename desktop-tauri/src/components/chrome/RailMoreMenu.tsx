import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import {
  getAppearanceSnapshot,
  subscribeAppearance,
  type InterfaceMode,
} from "../../lib/appearance";
import { Icon, type IconName } from "../icons";
import type { SettingsTabKey } from "../panels/SettingsTabs";
import "./rail-more-menu.css";

export type RailMoreMenuAnchor = {
  top: number;
  right: number;
  bottom?: number;
  left?: number;
};

export type RailMoreActions = {
  onNewChat(): void;
  onNewProject(): void;
  onBrowseWorkspace(): void;
  onOpenSideChat?(): void;
  onOpenGitDiff?(): void;
  onOpenTerminal(): void;
  onOpenBrowser(): void;
  onToggleRightPanel(): void;
  onOpenSettings(tab?: SettingsTabKey): void;
  onRestart?(): void;
};

export type RailMoreMenuProps = {
  anchor: RailMoreMenuAnchor;
  actions: RailMoreActions;
  /** The element that opened the menu; clicks on it act as its own toggle. */
  trigger?: HTMLElement | null;
  /** `restoreFocus` is false for outside-pointer / viewport dismissals. */
  onDismiss(restoreFocus: boolean): void;
  initialFocus?: "first" | "last";
  id?: string;
  interfaceMode?: InterfaceMode;
  isWorkMode?: boolean;
};

type MenuEntry =
  | {
      kind: "item";
      id: string;
      label: string;
      icon: IconName;
      run(): void;
    }
  | {
      kind: "separator";
      id: string;
    };

const MARGIN = 8;
const ITEM_SELECTOR = '[role="menuitem"]:not(:disabled)';

function itemsIn(node: HTMLElement | null): HTMLElement[] {
  return Array.from(node?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []);
}

export function RailMoreMenu({
  anchor,
  actions,
  trigger = null,
  onDismiss,
  initialFocus = "first",
  id = "icon-rail-more-menu",
  interfaceMode,
  isWorkMode: isWorkModeProp,
}: RailMoreMenuProps): ReactElement {
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const isWorkMode =
    isWorkModeProp ?? (interfaceMode ?? appearance.interfaceMode) === "work";
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState({
    top: anchor.top,
    left: anchor.right + MARGIN,
  });

  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  const triggerRef = useRef(trigger);
  triggerRef.current = trigger;

  const hasSideChat = typeof actions.onOpenSideChat === "function";
  const hasGitDiff = !isWorkMode && typeof actions.onOpenGitDiff === "function";
  const hasTerminal = !isWorkMode;
  const hasRestart = !isWorkMode && typeof actions.onRestart === "function";

  useLayoutEffect(() => {
    const node = panelRef.current;
    if (!node) return;
    const width = node.offsetWidth;
    const height = node.offsetHeight;
    const top = Math.min(
      Math.max(MARGIN, anchor.top),
      Math.max(MARGIN, window.innerHeight - height - MARGIN),
    );
    const left = Math.min(
      Math.max(MARGIN, anchor.right + MARGIN),
      Math.max(MARGIN, window.innerWidth - width - MARGIN),
    );
    setPosition((prev) => (prev.top === top && prev.left === left ? prev : { top, left }));
  }, [anchor.top, anchor.right, hasSideChat, hasGitDiff, hasTerminal, hasRestart]);

  useEffect(() => {
    const items = itemsIn(panelRef.current);
    if (items.length === 0) {
      panelRef.current?.focus();
      return;
    }
    const target = initialFocus === "last" ? items[items.length - 1] : items[0];
    target?.focus();
  }, [initialFocus]);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panelRef.current?.contains(target)) return;
      if (trigger?.contains(target)) return;
      dismissRef.current(false);
    };

    const handleDocEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      triggerRef.current?.focus();
      dismissRef.current(true);
    };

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
      event.preventDefault();
      event.stopPropagation();
      triggerRef.current?.focus();
      dismissRef.current(true);
      return;
    }
    if (event.key === "Tab") {
      triggerRef.current?.focus();
      dismissRef.current(true);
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

  const openSideChat = actions.onOpenSideChat;
  const openGitDiff = actions.onOpenGitDiff;
  const entries: MenuEntry[] = [
    {
      kind: "item",
      id: "new-chat",
      label: "New chat",
      icon: "new-chat",
      run: () => actions.onNewChat(),
    },
    {
      kind: "item",
      id: "new-project",
      label: "New project…",
      icon: "folder-plus",
      run: () => actions.onNewProject(),
    },
    {
      kind: "item",
      id: "browse-workspace",
      label: "Open folder…",
      icon: "folder",
      run: () => actions.onBrowseWorkspace(),
    },
    { kind: "separator", id: "sep-workspace" },
    ...(openSideChat
      ? [
          {
            kind: "item" as const,
            id: "open-side-chat",
            label: "Open side chat",
            icon: "chat" as const,
            run: () => openSideChat(),
          },
        ]
      : []),
    ...(openGitDiff && !isWorkMode
      ? [
          {
            kind: "item" as const,
            id: "open-git-diff",
            label: "Open Git diff",
            icon: "git-branch" as const,
            run: () => openGitDiff(),
          },
        ]
      : []),
    ...(!isWorkMode
      ? [
          {
            kind: "item" as const,
            id: "open-terminal",
            label: "Open terminal",
            icon: "terminal" as const,
            run: () => actions.onOpenTerminal(),
          },
        ]
      : []),
    {
      kind: "item",
      id: "open-browser",
      label: "Open browser preview",
      icon: "monitor",
      run: () => actions.onOpenBrowser(),
    },
    {
      kind: "item",
      id: "right-panel",
      label: "Outputs and sources",
      icon: "documents",
      run: () => actions.onToggleRightPanel(),
    },
    { kind: "separator", id: "sep-tools" },
    {
      kind: "item",
      id: "web-tools",
      label: "Web tools",
      icon: "globe",
      run: () => actions.onOpenSettings("web-tools"),
    },
    {
      kind: "item",
      id: "computer-use",
      label: "Computer use",
      icon: "cursor",
      run: () => actions.onOpenSettings("computer-use"),
    },
    {
      kind: "item",
      id: "open-settings",
      label: "Settings…",
      icon: "gear",
      run: () => actions.onOpenSettings(),
    },
  ];

  if (!isWorkMode && actions.onRestart) {
    const restart = actions.onRestart;
    entries.push({
      kind: "item",
      id: "restart-engine",
      label: "Restart engine",
      icon: "refresh",
      run: () => restart(),
    });
  }

  return (
    <div
      ref={panelRef}
      id={id}
      className="rail-more-menu"
      role="menu"
      aria-label="More actions"
      tabIndex={-1}
      style={{ top: position.top, left: position.left }}
      onKeyDown={handleKeyDown}
    >
      {entries.map((entry) =>
        entry.kind === "separator" ? (
          <div key={entry.id} className="rail-more-menu__separator" role="separator" />
        ) : (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="rail-more-menu__item"
            onClick={() => {
              triggerRef.current?.focus();
              dismissRef.current(true);
              entry.run();
            }}
          >
            <Icon name={entry.icon} size={14} />
            <span className="rail-more-menu__label">{entry.label}</span>
          </button>
        ),
      )}
    </div>
  );
}
