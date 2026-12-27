import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from "react";
import { desktopCloseWindow, desktopQuit } from "../../lib/api/tray";
import { Icon } from "../icons";
import "./window-bar.css";

export type WindowBarProps = {
  sidebarOpen: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  rightPanelOpen: boolean;
  splitOpen: boolean;
  darkMode?: boolean;
  isWorkMode?: boolean;
  onToggleSidebar(): void;
  onGoBack(): void;
  onGoForward(): void;
  onNewChat(): void;
  onExportConversation?(): void;
  canExportConversation?: boolean;
  onOpenSettings(): void;
  onCheckForUpdates?(): void;
  onOpenAbout(): void;
  onRestart(): void;
  onToggleRightPanel(): void;
  onToggleSplit(): void;
  onReload(): void;
  onOpenCommandPalette?(): void;
  onToggleDarkMode?(): void;
  onZoomIn?(): void;
  onZoomOut?(): void;
  onResetZoom?(): void;
};

type MenuId = "file" | "edit" | "view" | "help";
type OpenFocusMode = "container" | "first" | "last";
type WindowAction = "minimize" | "toggleMaximize" | "close";
type EditCommand = "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll";

type MenuEntry =
  | {
      type: "item";
      id: string;
      label: string;
      shortcut?: string;
      keyShortcut?: string;
      checked?: boolean;
      disabled?: boolean;
      onSelect(): void;
    }
  | {
      type: "separator";
      id: string;
    };

type MenuDefinition = {
  id: MenuId;
  label: string;
  hasChecks?: boolean;
  entries: MenuEntry[];
};

const MENU_ORDER: readonly MenuId[] = ["file", "edit", "view", "help"];

const FOCUSABLE_SELECTOR =
  "button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex], [contenteditable]:not([contenteditable='false'])";

const MENU_ITEM_SELECTOR =
  '[role="menuitem"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled])';

async function callWindow(action: WindowAction): Promise<void> {
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    if (!win) return;
    if (action === "minimize") {
      await win.minimize();
    } else if (action === "toggleMaximize") {
      await win.toggleMaximize();
    } else {
      await win.close();
    }
  } catch {
    // Plain browser / Playwright Chromium has no Tauri runtime.
  }
}

async function requestWindowClose(): Promise<void> {
  try {
    await desktopCloseWindow();
  } catch {
    await callWindow("close");
  }
}

async function requestAppQuit(): Promise<void> {
  try {
    await desktopQuit();
  } catch {
    await callWindow("close");
  }
}

function isEditableElement(node: Element | null): node is HTMLElement {
  if (!(node instanceof HTMLElement) || !node.isConnected) return false;
  if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
    return !node.disabled && !node.readOnly;
  }
  return node.isContentEditable;
}

function isTextInput(
  node: Element | null,
): node is HTMLInputElement | HTMLTextAreaElement {
  return (
    node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
  );
}

function selectedTextFor(target: HTMLElement | null): string {
  if (target && target.isConnected && isTextInput(target)) {
    const start = target.selectionStart ?? 0;
    const end = target.selectionEnd ?? 0;
    if (end > start) return target.value.slice(start, end);
  }
  try {
    return window.getSelection?.()?.toString() ?? "";
  } catch {
    return "";
  }
}

function RestoreGlyph(): ReactElement {
  return (
    <svg
      width={13}
      height={13}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="5" y="8" width="11" height="11" rx="1.5" />
      <path d="M8.5 8V6.5A1.5 1.5 0 0 1 10 5h7.5A1.5 1.5 0 0 1 19 6.5V14a1.5 1.5 0 0 1-1.5 1.5H16" />
    </svg>
  );
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const uaDataPlatform = (
    navigator as Navigator & { userAgentData?: { platform?: string } }
  ).userAgentData?.platform;
  const platform = uaDataPlatform || navigator.platform;
  if (platform) return /mac/i.test(platform);
  return /Macintosh|Mac OS/i.test(navigator.userAgent);
}

export function WindowBar({
  sidebarOpen,
  canGoBack,
  canGoForward,
  rightPanelOpen,
  splitOpen,
  darkMode = false,
  isWorkMode = false,
  onToggleSidebar,
  onGoBack,
  onGoForward,
  onNewChat,
  onExportConversation,
  canExportConversation = true,
  onOpenSettings,
  onCheckForUpdates,
  onOpenAbout,
  onRestart,
  onToggleRightPanel,
  onToggleSplit,
  onReload,
  onOpenCommandPalette,
  onToggleDarkMode,
  onZoomIn,
  onZoomOut,
  onResetZoom,
}: WindowBarProps): ReactElement {
  const [openMenu, setOpenMenu] = useState<MenuId | null>(null);
  const [activeBarIndex, setActiveBarIndex] = useState(0);
  const [maximized, setMaximized] = useState(false);

  const baseId = useId();
  const menubarRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const triggerRefs = useRef<Map<MenuId, HTMLButtonElement>>(new Map());
  const openFocusModeRef = useRef<OpenFocusMode>("container");
  const hoverSwitchedRef = useRef<{ id: MenuId; time: number } | null>(null);
  const lastExternalFocusRef = useRef<HTMLElement | null>(null);

  // Track window maximized state inside Tauri while staying inert in Chromium.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    const syncMaximized = async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const win = getCurrentWindow();
        if (!win || disposed) return;

        const refresh = async () => {
          try {
            const next = await win.isMaximized();
            if (!disposed) setMaximized(Boolean(next));
          } catch {
            // Ignore when window state query is unavailable.
          }
        };

        await refresh();
        const detach = await win.onResized(() => {
          void refresh();
        });
        if (disposed) {
          detach();
        } else {
          unlisten = detach;
        }
      } catch {
        // Default safely to false outside Tauri.
      }
    };

    void syncMaximized();

    return () => {
      disposed = true;
      try {
        unlisten?.();
      } catch {
        // Ignore cleanup failures outside Tauri.
      }
    };
  }, []);

  // Remember the most recent focus target outside the menubar so Edit menu
  // commands can act on the user's input or selection after closing the menu.
  useEffect(() => {
    const recordFocus = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (menubarRef.current?.contains(target)) return;
      lastExternalFocusRef.current = target;
    };
    document.addEventListener("focusin", recordFocus, true);
    return () => {
      document.removeEventListener("focusin", recordFocus, true);
    };
  }, []);

  // Capture-phase outside click, Escape, external focusin, and window blur dismissal.
  useEffect(() => {
    if (!openMenu) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (menubarRef.current?.contains(event.target)) return;
      const currentMenu = openMenu;
      hoverSwitchedRef.current = null;
      setOpenMenu(null);
      const target =
        event.target instanceof Element
          ? event.target
          : event.target.parentElement;
      const focusable = target?.closest(FOCUSABLE_SELECTOR);
      if (!focusable) {
        triggerRefs.current.get(currentMenu)?.focus();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // The open menu owns Escape; prevent ancestor dialogs from also closing.
      event.preventDefault();
      event.stopPropagation();
      const currentMenu = openMenu;
      hoverSwitchedRef.current = null;
      setOpenMenu(null);
      triggerRefs.current.get(currentMenu)?.focus();
    };

    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (menubarRef.current?.contains(target)) return;
      hoverSwitchedRef.current = null;
      setOpenMenu(null);
    };

    const handleWindowBlur = () => {
      if (menubarRef.current?.contains(document.activeElement)) {
        triggerRefs.current.get(openMenu)?.focus({ preventScroll: true });
      }
      hoverSwitchedRef.current = null;
      setOpenMenu(null);
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    document.addEventListener("focusin", handleFocusIn, true);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      document.removeEventListener("focusin", handleFocusIn, true);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [openMenu]);

  // Apply requested focus inside the newly opened menu dropdown.
  useEffect(() => {
    if (!openMenu) return;
    const mode = openFocusModeRef.current;
    openFocusModeRef.current = "container";
    const root = menuRef.current;
    if (!root) return;

    if (mode === "container") {
      root.focus();
      return;
    }

    const items = root.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR);
    if (items.length === 0) {
      root.focus();
      return;
    }
    const target = mode === "last" ? items[items.length - 1] : items[0];
    target?.focus();
  }, [openMenu]);

  const openMenuAt = (id: MenuId, focusMode: OpenFocusMode) => {
    const index = MENU_ORDER.indexOf(id);
    if (index >= 0) setActiveBarIndex(index);
    openFocusModeRef.current = focusMode;
    setOpenMenu(id);
  };

  const closeMenu = (restoreFocus: boolean, targetId?: MenuId) => {
    const returnId = targetId ?? openMenu;
    hoverSwitchedRef.current = null;
    setOpenMenu(null);
    if (restoreFocus && returnId) {
      triggerRefs.current.get(returnId)?.focus();
    }
  };

  const moveMenuItemFocus = (direction: 1 | -1 | "first" | "last") => {
    const root = menuRef.current;
    if (!root) return;
    const items = Array.from(
      root.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR),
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

  const stepMenubar = (delta: 1 | -1, keepOpen: boolean) => {
    const currentId = openMenu;
    const currentIndex = currentId
      ? MENU_ORDER.indexOf(currentId)
      : activeBarIndex;
    const nextIndex =
      (currentIndex + delta + MENU_ORDER.length) % MENU_ORDER.length;
    const nextId = MENU_ORDER[nextIndex] ?? "file";
    setActiveBarIndex(nextIndex);
    if (keepOpen) {
      hoverSwitchedRef.current = null;
      openMenuAt(nextId, "first");
    } else {
      triggerRefs.current.get(nextId)?.focus();
    }
  };

  const runAction = (menuId: MenuId, callback: () => void) => {
    closeMenu(true, menuId);
    callback();
  };

  const runEdit = (command: EditCommand) => {
    const previous = lastExternalFocusRef.current;
    hoverSwitchedRef.current = null;
    setOpenMenu(null);

    const editable = isEditableElement(previous) ? previous : null;
    const selectionTarget =
      previous && previous.isConnected && isTextInput(previous)
        ? previous
        : null;

    if (editable) {
      try {
        editable.focus({ preventScroll: true });
      } catch {
        // Ignore focus errors.
      }
    } else {
      triggerRefs.current.get("edit")?.focus();
    }

    const textBefore = selectedTextFor(editable ?? selectionTarget);

    if (command === "copy") {
      try {
        document.execCommand("copy");
      } catch {
        // Ignore execCommand failures.
      }
      if (textBefore) {
        try {
          void navigator.clipboard?.writeText(textBefore).catch(() => undefined);
        } catch {
          // Ignore clipboard errors.
        }
      }
      return;
    }

    if (command === "cut") {
      let cutOk = false;
      try {
        cutOk = document.execCommand("cut");
      } catch {
        cutOk = false;
      }
      if (!cutOk && editable && textBefore) {
        const clipboard = navigator.clipboard;
        if (clipboard && typeof clipboard.writeText === "function") {
          const capturedStart = isTextInput(editable) ? editable.selectionStart : null;
          const capturedEnd = isTextInput(editable) ? editable.selectionEnd : null;
          const capturedRange =
            !isTextInput(editable) && editable.isContentEditable
              ? (() => {
                  const sel = window.getSelection?.();
                  if (!sel || sel.rangeCount === 0) return null;
                  const r = sel.getRangeAt(0);
                  return editable.contains(r.commonAncestorContainer) ? r.cloneRange() : null;
                })()
              : null;
          try {
            void clipboard
              .writeText(textBefore)
              .then(() => {
                if (!isEditableElement(editable)) return;
                if (isTextInput(editable)) {
                  const start = editable.selectionStart ?? 0;
                  const end = editable.selectionEnd ?? 0;
                  if (
                    capturedStart !== null &&
                    capturedEnd !== null &&
                    start === capturedStart &&
                    end === capturedEnd &&
                    end > start
                  ) {
                    editable.setRangeText("", start, end, "end");
                    editable.dispatchEvent(new Event("input", { bubbles: true }));
                  }
                } else if (editable.isContentEditable && capturedRange && !capturedRange.collapsed) {
                  const sel = window.getSelection?.();
                  if (
                    sel &&
                    sel.rangeCount > 0 &&
                    editable.contains(sel.getRangeAt(0).commonAncestorContainer) &&
                    sel.toString() === textBefore
                  ) {
                    try {
                      if (!document.execCommand("delete")) {
                        capturedRange.deleteContents();
                        sel.removeAllRanges();
                        sel.addRange(capturedRange);
                      }
                    } catch {
                      capturedRange.deleteContents();
                    }
                    editable.dispatchEvent(new Event("input", { bubbles: true }));
                  }
                }
              })
              .catch(() => undefined);
          } catch {
            // Ignore clipboard errors; do not delete uncopied text.
          }
        }
      }
      return;
    }

    if (command === "paste") {
      let pasted = false;
      try {
        pasted = document.execCommand("paste");
      } catch {
        pasted = false;
      }
      if (!pasted && editable) {
        try {
          const clipboard = navigator.clipboard;
          if (clipboard && typeof clipboard.readText === "function") {
            void clipboard
              .readText()
              .then((text) => {
                if (!text || !isEditableElement(editable)) return;
                const activeEl = document.activeElement;
                if (
                  activeEl &&
                  activeEl !== document.body &&
                  activeEl !== editable &&
                  !editable.contains(activeEl)
                ) {
                  return;
                }
                if (isTextInput(editable)) {
                  const start = editable.selectionStart ?? editable.value.length;
                  const end = editable.selectionEnd ?? editable.value.length;
                  editable.setRangeText(text, start, end, "end");
                  editable.dispatchEvent(new Event("input", { bubbles: true }));
                } else if (editable.isContentEditable) {
                  const selection = window.getSelection?.();
                  const hasSelectionInside =
                    selection &&
                    selection.rangeCount > 0 &&
                    editable.contains(selection.getRangeAt(0).commonAncestorContainer);
                  if (!hasSelectionInside && activeEl !== editable && !editable.contains(activeEl)) {
                    return;
                  }
                  let inserted = false;
                  try {
                    if (hasSelectionInside) {
                      inserted = document.execCommand("insertText", false, text);
                    }
                  } catch {
                    inserted = false;
                  }
                  if (!inserted) {
                    const node = document.createTextNode(text);
                    if (selection && hasSelectionInside) {
                      const range = selection.getRangeAt(0);
                      range.deleteContents();
                      range.insertNode(node);
                      range.setStartAfter(node);
                      range.collapse(true);
                      selection.removeAllRanges();
                      selection.addRange(range);
                    } else {
                      editable.appendChild(node);
                    }
                    editable.dispatchEvent(new Event("input", { bubbles: true }));
                  }
                }
              })
              .catch(() => undefined);
          }
        } catch {
          // Ignore clipboard read failures.
        }
      }
      return;
    }

    if (command === "selectAll") {
      let selected = false;
      try {
        selected = document.execCommand("selectAll");
      } catch {
        selected = false;
      }
      if (!selected && editable) {
        try {
          if (isTextInput(editable)) {
            editable.select();
          } else if (editable.isContentEditable) {
            const selection = window.getSelection?.();
            if (selection) {
              const range = document.createRange();
              range.selectNodeContents(editable);
              selection.removeAllRanges();
              selection.addRange(range);
            }
          }
        } catch {
          // Ignore selection failures.
        }
      }
      return;
    }

    try {
      document.execCommand(command);
    } catch {
      // Ignore undo/redo execCommand failures.
    }
  };

  const isMac = isMacPlatform();
  const modLabel = isMac ? "Cmd" : "Ctrl";
  const modAria = isMac ? "Meta" : "Control";

  const menus: readonly MenuDefinition[] = [
    {
      id: "file",
      label: "File",
      entries: [
        {
          type: "item",
          id: "new-chat",
          label: "New Chat",
          shortcut: `${modLabel}+N`,
          keyShortcut: `${modAria}+N`,
          onSelect: () => runAction("file", onNewChat),
        },
        {
          type: "item",
          id: "export-conversation",
          label: "Export Conversation…",
          shortcut: isMac ? "⌘⇧E" : "Ctrl+Shift+E",
          keyShortcut: `${modAria}+Shift+E`,
          disabled: !onExportConversation || !canExportConversation,
          onSelect: () => {
            if (onExportConversation && canExportConversation) {
              runAction("file", onExportConversation);
            }
          },
        },
        {
          type: "item",
          id: "settings",
          label: "Settings…",
          shortcut: `${modLabel}+,`,
          keyShortcut: `${modAria}+,`,
          onSelect: () => runAction("file", onOpenSettings),
        },
        ...(!isWorkMode
          ? [
              {
                type: "item" as const,
                id: "restart",
                label: "Restart Engine",
                onSelect: () => runAction("file", onRestart),
              },
            ]
          : []),
        { type: "separator", id: "file-sep" },
        {
          type: "item",
          id: "quit",
          label: "Quit",
          shortcut: `${modLabel}+Q`,
          keyShortcut: `${modAria}+Q`,
          onSelect: () => {
            closeMenu(false);
            void requestAppQuit();
          },
        },
      ],
    },
    {
      id: "edit",
      label: "Edit",
      entries: [
        {
          type: "item",
          id: "undo",
          label: "Undo",
          onSelect: () => runEdit("undo"),
        },
        {
          type: "item",
          id: "redo",
          label: "Redo",
          onSelect: () => runEdit("redo"),
        },
        {
          type: "item",
          id: "cut",
          label: "Cut",
          onSelect: () => runEdit("cut"),
        },
        {
          type: "item",
          id: "copy",
          label: "Copy",
          onSelect: () => runEdit("copy"),
        },
        {
          type: "item",
          id: "paste",
          label: "Paste",
          onSelect: () => runEdit("paste"),
        },
        {
          type: "item",
          id: "select-all",
          label: "Select All",
          onSelect: () => runEdit("selectAll"),
        },
      ],
    },
    {
      id: "view",
      label: "View",
      hasChecks: true,
      entries: [
        {
          type: "item",
          id: "command-palette",
          label: "Command Palette…",
          shortcut: `${modLabel}+K`,
          keyShortcut: `${modAria}+K`,
          onSelect: () => runAction("view", () => onOpenCommandPalette?.()),
        },
        { type: "separator", id: "view-sep-palette" },
        {
          type: "item",
          id: "toggle-sidebar",
          label: "Toggle Sidebar",
          shortcut: `${modLabel}+B`,
          keyShortcut: `${modAria}+B`,
          checked: sidebarOpen,
          onSelect: () => runAction("view", onToggleSidebar),
        },
        {
          type: "item",
          id: "toggle-right-panel",
          label: "Toggle Right Panel",
          shortcut: `${modLabel}+Shift+B`,
          keyShortcut: `${modAria}+Shift+B`,
          checked: rightPanelOpen,
          onSelect: () => runAction("view", onToggleRightPanel),
        },
        {
          type: "item",
          id: "toggle-split",
          label: "Toggle Split View",
          checked: splitOpen,
          onSelect: () => runAction("view", onToggleSplit),
        },
        {
          type: "item",
          id: "dark-mode",
          label: "Dark Mode",
          shortcut: `${modLabel}+Shift+D`,
          keyShortcut: `${modAria}+Shift+D`,
          checked: Boolean(darkMode),
          onSelect: () => runAction("view", () => onToggleDarkMode?.()),
        },
        { type: "separator", id: "view-sep-zoom" },
        {
          type: "item",
          id: "zoom-in",
          label: "Zoom In",
          shortcut: `${modLabel}+=`,
          keyShortcut: `${modAria}+=`,
          onSelect: () => runAction("view", () => onZoomIn?.()),
        },
        {
          type: "item",
          id: "zoom-out",
          label: "Zoom Out",
          shortcut: `${modLabel}+-`,
          keyShortcut: `${modAria}+-`,
          onSelect: () => runAction("view", () => onZoomOut?.()),
        },
        {
          type: "item",
          id: "reset-zoom",
          label: "Reset Zoom",
          shortcut: `${modLabel}+0`,
          keyShortcut: `${modAria}+0`,
          onSelect: () => runAction("view", () => onResetZoom?.()),
        },
        { type: "separator", id: "view-sep" },
        {
          type: "item",
          id: "reload",
          label: "Reload",
          shortcut: `${modLabel}+R`,
          keyShortcut: `${modAria}+R`,
          onSelect: () => runAction("view", onReload),
        },
      ],
    },
    {
      id: "help",
      label: "Help",
      entries: [
        ...(onCheckForUpdates
          ? [
              {
                type: "item" as const,
                id: "check-updates",
                label: "Check for Updates…",
                onSelect: () => runAction("help", onCheckForUpdates),
              },
              {
                type: "separator" as const,
                id: "help-sep",
              },
            ]
          : []),
        {
          type: "item",
          id: "about",
          label: "About Codex",
          onSelect: () => runAction("help", onOpenAbout),
        },
      ],
    },
  ];

  const handleTriggerKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    menuId: MenuId,
  ) => {
    const isOpen = openMenu === menuId;
    switch (event.key) {
      case "ArrowRight":
        event.preventDefault();
        stepMenubar(1, openMenu !== null);
        break;
      case "ArrowLeft":
        event.preventDefault();
        stepMenubar(-1, openMenu !== null);
        break;
      case "Home":
        if (openMenu !== null) break;
        event.preventDefault();
        setActiveBarIndex(0);
        triggerRefs.current.get("file")?.focus();
        break;
      case "End":
        if (openMenu !== null) break;
        event.preventDefault();
        setActiveBarIndex(MENU_ORDER.length - 1);
        triggerRefs.current.get("help")?.focus();
        break;
      case "ArrowDown":
        event.preventDefault();
        if (isOpen) {
          moveMenuItemFocus("first");
        } else {
          openMenuAt(menuId, "first");
        }
        break;
      case "ArrowUp":
        event.preventDefault();
        if (isOpen) {
          moveMenuItemFocus("last");
        } else {
          openMenuAt(menuId, "last");
        }
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        hoverSwitchedRef.current = null;
        if (isOpen) {
          closeMenu(true, menuId);
        } else {
          openMenuAt(menuId, "first");
        }
        break;
      default:
        break;
    }
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        moveMenuItemFocus(1);
        break;
      case "ArrowUp":
        event.preventDefault();
        moveMenuItemFocus(-1);
        break;
      case "Home":
        event.preventDefault();
        moveMenuItemFocus("first");
        break;
      case "End":
        event.preventDefault();
        moveMenuItemFocus("last");
        break;
      case "ArrowRight":
        event.preventDefault();
        stepMenubar(1, true);
        break;
      case "ArrowLeft":
        event.preventDefault();
        stepMenubar(-1, true);
        break;
      case "Tab":
        closeMenu(true);
        break;
      default:
        break;
    }
  };

  return (
    <header className="window-bar" aria-label="Window bar" data-tauri-drag-region>
      <div className="window-bar__controls">
        <button
          type="button"
          className="window-bar__icon-btn"
          aria-label={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
          aria-pressed={sidebarOpen}
          title="Toggle sidebar"
          onClick={onToggleSidebar}
        >
          <Icon name="panel-left" size={15} />
        </button>

        <button
          type="button"
          className="window-bar__icon-btn"
          aria-label="Back"
          title="Back"
          disabled={!canGoBack}
          onClick={onGoBack}
        >
          <Icon name="chevron-left" size={14} />
        </button>

        <button
          type="button"
          className="window-bar__icon-btn"
          aria-label="Forward"
          title="Forward"
          disabled={!canGoForward}
          onClick={onGoForward}
        >
          <Icon name="chevron-right" size={14} />
        </button>
      </div>

      <div
        ref={menubarRef}
        className="window-bar__menubar"
        role="menubar"
        aria-label="Application menu"
      >
        {menus.map((menu, index) => {
          const isOpen = openMenu === menu.id;
          const menuId = `${baseId}-${menu.id}-menu`;
          return (
            <div key={menu.id} className="window-bar__menu-wrap" role="none">
              <button
                ref={(node) => {
                  if (node) triggerRefs.current.set(menu.id, node);
                  else triggerRefs.current.delete(menu.id);
                }}
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={isOpen}
                aria-controls={isOpen ? menuId : undefined}
                tabIndex={activeBarIndex === index ? 0 : -1}
                className="window-bar__menu-trigger"
                onFocus={() => setActiveBarIndex(index)}
                onMouseEnter={() => {
                  if (openMenu !== null && openMenu !== menu.id) {
                    hoverSwitchedRef.current = {
                      id: menu.id,
                      time: performance.now(),
                    };
                    openMenuAt(menu.id, "container");
                  }
                }}
                onClick={() => {
                  const switched = hoverSwitchedRef.current;
                  hoverSwitchedRef.current = null;
                  if (
                    isOpen &&
                    switched &&
                    switched.id === menu.id &&
                    performance.now() - switched.time < 350
                  ) {
                    return;
                  }
                  if (isOpen) {
                    closeMenu(false);
                  } else {
                    openMenuAt(menu.id, "container");
                  }
                }}
                onKeyDown={(event) => handleTriggerKeyDown(event, menu.id)}
              >
                {menu.label}
              </button>

              {isOpen ? (
                <div
                  id={menuId}
                  ref={menuRef}
                  className="window-bar__menu"
                  role="menu"
                  aria-label={`${menu.label} menu`}
                  tabIndex={-1}
                  onKeyDown={handleMenuKeyDown}
                >
                  {menu.entries.map((entry) => {
                    if (entry.type === "separator") {
                      return (
                        <div
                          key={entry.id}
                          className="window-bar__menu-separator"
                          role="separator"
                        />
                      );
                    }
                    const isCheckable = entry.checked !== undefined;
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        role={isCheckable ? "menuitemcheckbox" : "menuitem"}
                        aria-checked={
                          isCheckable ? Boolean(entry.checked) : undefined
                        }
                        tabIndex={-1}
                        className="window-bar__menu-item"
                        aria-keyshortcuts={entry.keyShortcut}
                        data-checked={entry.checked ? "true" : undefined}
                        disabled={entry.disabled}
                        onClick={entry.onSelect}
                      >
                        {menu.hasChecks ? (
                          <span
                            className="window-bar__menu-check"
                            aria-hidden="true"
                          >
                            {entry.checked ? <Icon name="check" size={13} /> : null}
                          </span>
                        ) : null}
                        <span className="window-bar__menu-label">
                          {entry.label}
                        </span>
                        {entry.shortcut ? (
                          <span
                            className="window-bar__menu-shortcut"
                            aria-hidden="true"
                          >
                            {entry.shortcut}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      <div className="window-bar__drag" data-tauri-drag-region />

      <div className="window-bar__caption">
        <button
          type="button"
          className="window-bar__caption-btn"
          aria-label="Minimize window"
          title="Minimize window"
          onClick={() => void callWindow("minimize")}
        >
          <Icon name="window-minimize" size={13} />
        </button>

        <button
          type="button"
          className="window-bar__caption-btn"
          aria-label={maximized ? "Restore window" : "Maximize window"}
          title={maximized ? "Restore window" : "Maximize window"}
          onClick={() => void callWindow("toggleMaximize")}
        >
          {maximized ? (
            <RestoreGlyph />
          ) : (
            <Icon name="window-maximize" size={13} />
          )}
        </button>

        <button
          type="button"
          className="window-bar__caption-btn window-bar__caption-btn--close"
          aria-label="Close window"
          title="Close window"
          onClick={() => void requestWindowClose()}
        >
          <Icon name="window-close" size={13} />
        </button>
      </div>
    </header>
  );
}
