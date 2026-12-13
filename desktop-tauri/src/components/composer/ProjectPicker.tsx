import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Icon } from "../icons";
import { sameWorkspace, workspaceDetail, workspaceName } from "../../lib/workspaces";
import "./project-bar.css";

export interface ProjectPickerProps {
  /** Folders the chat can run in: picked ones plus every folder with chats. */
  workspaces: string[];
  /** Folder new chats go to; checked in the list. */
  activePath: string | null;
  /** The chip that opened the picker; presses on it must not dismiss. */
  trigger?: HTMLElement | null;
  onPick(path: string): void;
  onBrowse(): void;
  onNewProject(): void;
  /** Stops pinning a project: new chats fall back to the engine folder. */
  onClear(): void;
  onDismiss(): void;
}

/**
 * The popover behind the composer's project chip: search, one row per folder,
 * then the actions that create or leave a project. It opens upward because the
 * composer sits at the bottom of the window.
 */
export function ProjectPicker({
  workspaces,
  activePath,
  trigger = null,
  onPick,
  onBrowse,
  onNewProject,
  onClear,
  onDismiss,
}: ProjectPickerProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");

  // The dismiss callback changes identity on every composer render; keep it in
  // a ref so the listeners install exactly once.
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (rootRef.current?.contains(target)) return;
      // The chip toggles the picker itself; treating its press as an outside
      // click would close and reopen in one gesture.
      if (trigger?.contains(target)) return;
      dismissRef.current();
    };
    // A popover pinned to a scrolling composer would drift, so it closes.
    const handleViewportChange = () => dismissRef.current();
    document.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleViewportChange, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleViewportChange, true);
    };
  }, [trigger]);

  const needle = query.trim().toLowerCase();
  const rows = needle
    ? workspaces.filter((path) =>
        `${workspaceName(path)} ${path}`.toLowerCase().includes(needle),
      )
    : workspaces;

  const radios = () =>
    Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? []);

  const moveFocus = (direction: 1 | -1) => {
    const items = radios();
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    if (current < 0) {
      items[direction === 1 ? 0 : items.length - 1]?.focus();
      return;
    }
    items[(current + direction + items.length) % items.length]?.focus();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onDismiss();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moveFocus(event.key === "ArrowDown" ? 1 : -1);
    }
  };

  return (
    <div
      ref={rootRef}
      className="project-picker"
      role="dialog"
      aria-label="Projects"
      onKeyDown={handleKeyDown}
    >
      <div className="project-picker__search">
        <Icon name="search" size={14} className="project-picker__search-icon" />
        <input
          ref={searchRef}
          type="search"
          className="project-picker__search-input"
          placeholder="Search projects"
          aria-label="Search projects"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>

      {rows.length > 0 ? (
        <div className="project-picker__list" role="radiogroup" aria-label="Projects">
          {rows.map((path) => {
            const active = sameWorkspace(path, activePath);
            const name = workspaceName(path) || path;
            const detail = workspaceDetail(path);
            return (
              <button
                key={path}
                type="button"
                role="radio"
                aria-checked={active}
                tabIndex={-1}
                className="project-picker__row"
                title={path}
                onClick={() => onPick(path)}
              >
                <Icon name="folder" size={14} className="project-picker__row-icon" />
                <span className="project-picker__text">
                  <span className="project-picker__label">{name}</span>
                  <span className="project-picker__detail">{detail || path}</span>
                </span>
                {active && <Icon name="check" size={13} className="project-picker__check" />}
              </button>
            );
          })}
        </div>
      ) : (
        <p className="project-picker__empty" role="status">
          {needle ? `No projects match “${query.trim()}”.` : "No projects yet."}
        </p>
      )}

      <div className="project-picker__separator" role="separator" />

      <button
        type="button"
        className="project-picker__action"
        onClick={onNewProject}
      >
        <Icon name="plus" size={14} className="project-picker__action-icon" />
        <span className="project-picker__action-label">New project</span>
      </button>

      <button type="button" className="project-picker__action" onClick={onBrowse}>
        <Icon name="folder-plus" size={14} className="project-picker__action-icon" />
        <span className="project-picker__action-label">Open folder…</span>
      </button>

      <button type="button" className="project-picker__action" onClick={onClear}>
        <Icon name="ban" size={14} className="project-picker__action-icon" />
        <span className="project-picker__action-label">Don’t work in a project</span>
      </button>
    </div>
  );
}
