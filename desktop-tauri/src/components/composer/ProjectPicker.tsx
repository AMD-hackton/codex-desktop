import {
  useEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Icon } from "../icons";
import {
  findUserProjectForWorkspace,
  loadProjects,
  type UserProject,
} from "../../lib/projects";
import { sameWorkspace, workspaceDetail, workspaceName } from "../../lib/workspaces";
import "./project-bar.css";

export interface ProjectPickerProps {
  /** Folders the chat can run in: picked ones plus every folder with chats. */
  workspaces: string[];
  /** Folder new chats go to; checked in the list. */
  activePath: string | null;
  /** Optional user-created projects; falls back to `loadProjects()` when omitted. */
  userProjects?: ReadonlyArray<UserProject>;
  /** The chip that opened the picker; presses on it must not dismiss. */
  trigger?: HTMLElement | null;
  onPick(path: string): void;
  onBrowse(): void;
  onNewProject(): void;
  /** Stops pinning a project: new chats fall back to the engine folder. */
  onClear(): void;
  onDismiss(restoreFocus: boolean): void;
}

/**
 * The popover behind the composer's project chip: search, one row per folder,
 * then the actions that create or leave a project. It opens upward because the
 * composer sits at the bottom of the window.
 */
export function ProjectPicker({
  workspaces,
  activePath,
  userProjects,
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
  const resolvedProjects = userProjects ?? loadProjects();

  // The dismiss callback changes identity on every composer render; keep it in
  // a ref so the listeners install exactly once.
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  useEffect(() => {
    // Capture-phase Escape on document ensures dismissal still restores focus
    // even if clicking non-focusable interior chrome dropped focus onto <body>.
    const onDocKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      dismissRef.current(true);
    };
    document.addEventListener("keydown", onDocKeyDown, true);
    return () => document.removeEventListener("keydown", onDocKeyDown, true);
  }, []);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (rootRef.current?.contains(target)) return;
      // The chip toggles the picker itself; treating its press as an outside
      // click would close and reopen in one gesture.
      if (trigger?.contains(target)) return;
      dismissRef.current(false);
    };
    // A popover pinned to a scrolling composer would drift, so external scrolls
    // and resizes close it while scrolling the list inside it does not.
    const handleResize = () => dismissRef.current(false);
    const handleScroll = (event: Event) => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target)) return;
      dismissRef.current(false);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("resize", handleResize);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [trigger]);

  const needle = query.trim().toLowerCase();
  const projectNameByPath = new Map<string, string | null>();
  for (const path of workspaces) {
    projectNameByPath.set(
      path,
      findUserProjectForWorkspace(path, resolvedProjects)?.name ?? null,
    );
  }
  const rows = needle
    ? workspaces.filter((path) => {
        const projectName = projectNameByPath.get(path) ?? "";
        return `${projectName} ${workspaceName(path)} ${path}`
          .toLowerCase()
          .includes(needle);
      })
    : workspaces;

  const checkedIndex = rows.findIndex((path) => sameWorkspace(path, activePath));
  const defaultRovingIndex = checkedIndex >= 0 ? checkedIndex : 0;
  const listKey = `${needle}\0${activePath ?? ""}\0${rows.join("\0")}`;
  const [roving, setRoving] = useState<{ key: string; index: number } | null>(null);
  const rovingIndex =
    roving && roving.key === listKey && roving.index >= 0 && roving.index < rows.length
      ? roving.index
      : defaultRovingIndex;

  const radios = () =>
    Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? []);

  const moveFocus = (direction: 1 | -1) => {
    const items = radios();
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      current < 0
        ? direction === 1
          ? 0
          : items.length - 1
        : (current + direction + items.length) % items.length;
    setRoving({ key: listKey, index: next });
    items[next]?.focus();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moveFocus(event.key === "ArrowDown" ? 1 : -1);
    }
  };

  const handleBlur = (event: ReactFocusEvent<HTMLDivElement>) => {
    if (
      event.relatedTarget instanceof Node &&
      !rootRef.current?.contains(event.relatedTarget) &&
      !trigger?.contains(event.relatedTarget)
    ) {
      dismissRef.current(false);
    }
  };

  return (
    <div
      ref={rootRef}
      className="project-picker"
      role="dialog"
      aria-label="Projects"
      onKeyDown={handleKeyDown}
      onBlur={handleBlur}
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
          onChange={(event) => {
            setQuery(event.target.value);
            setRoving(null);
          }}
        />
      </div>

      {rows.length > 0 && (
        <div className="project-picker__list" role="radiogroup" aria-label="Projects">
          {rows.map((path, index) => {
            const active = sameWorkspace(path, activePath);
            const folderLabel = workspaceName(path) || path;
            const projectName = projectNameByPath.get(path) ?? null;
            const name = projectName || folderLabel;
            const detail =
              projectName && projectName !== folderLabel
                ? path
                : workspaceDetail(path) || path;
            return (
              <button
                key={path}
                type="button"
                role="radio"
                aria-checked={active}
                tabIndex={index === rovingIndex ? 0 : -1}
                className="project-picker__row"
                title={path}
                onFocus={() => {
                  if (rovingIndex !== index) setRoving({ key: listKey, index });
                }}
                onClick={() => onPick(path)}
              >
                <Icon name="folder" size={14} className="project-picker__row-icon" />
                <span className="project-picker__text">
                  <span className="project-picker__label">{name}</span>
                  <span className="project-picker__detail">{detail}</span>
                </span>
                {active && <Icon name="check" size={13} className="project-picker__check" />}
              </button>
            );
          })}
        </div>
      )}

      <div
        className={rows.length === 0 ? "project-picker__empty" : undefined}
        role="status"
        aria-live="polite"
      >
        {rows.length === 0
          ? needle
            ? `No projects match “${query.trim()}”.`
            : "No projects yet."
          : null}
      </div>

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
