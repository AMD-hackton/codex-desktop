import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { fuzzyFileSearch, fuzzyPaths, readDirectory } from "../../lib/api/files";
import { Icon } from "../icons";
import "./composer.css";

const MAX_ROOT_FILES = 12;
const MAX_SEARCH_RESULTS = 20;
const SEARCH_DEBOUNCE_MS = 120;

export interface AttachPopoverProps {
  open: boolean;
  workspaceRoot: string | null;
  anchorRef: RefObject<HTMLElement | null>;
  onPickFromComputer(): void;
  onPickWorkspaceFile(path: string): void;
  onClose(): void;
}

function joinPath(root: string, fileName: string): string {
  const separator = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  const trimmed = root.endsWith("/") || root.endsWith("\\") ? root.slice(0, -1) : root;
  return `${trimmed}${separator}${fileName}`;
}

function displayRelativePath(fullPath: string, root: string): string {
  const trimmed = root.endsWith("/") || root.endsWith("\\") ? root.slice(0, -1) : root;
  if (
    fullPath.startsWith(trimmed) &&
    (fullPath[trimmed.length] === "/" || fullPath[trimmed.length] === "\\")
  ) {
    return fullPath.slice(trimmed.length + 1);
  }
  return fullPath;
}

function splitNameAndDir(relPath: string): { name: string; dir: string } {
  const idx = Math.max(relPath.lastIndexOf("/"), relPath.lastIndexOf("\\"));
  if (idx < 0) return { name: relPath, dir: "" };
  return { name: relPath.slice(idx + 1), dir: relPath.slice(0, idx) };
}

export function AttachPopover({
  open,
  workspaceRoot,
  anchorRef,
  onPickFromComputer,
  onPickWorkspaceFile,
  onClose,
}: AttachPopoverProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const computerBtnRef = useRef<HTMLButtonElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const tokenId = useId();
  const listId = `${tokenId}-list`;
  const cancellationToken = `attach-popover-${tokenId}`;

  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  // Reset search state and autofocus when opened.
  useEffect(() => {
    if (!open) {
      setQuery("");
      setFiles([]);
      setLoading(false);
      setActiveIndex(0);
      return;
    }
    setActiveIndex(0);
    const frame = window.requestAnimationFrame(() => {
      if (workspaceRoot) {
        searchInputRef.current?.focus();
      } else {
        computerBtnRef.current?.focus();
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, workspaceRoot]);

  // Reset selection when search query changes.
  useEffect(() => {
    if (open) setActiveIndex(0);
  }, [open, query]);

  // Clamp selection when filtered list shrinks.
  useEffect(() => {
    setActiveIndex((prev) => (files.length === 0 ? 0 : Math.min(prev, files.length - 1)));
  }, [files.length]);

  // Keep the active option scrolled into view during keyboard navigation.
  useEffect(() => {
    if (!open || files.length === 0) return;
    optionRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex, files.length]);

  // Dismiss on outside click or Escape, returning focus to the `+` trigger on Escape.
  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (popoverRef.current?.contains(event.target)) return;
      if (anchorRef.current?.contains(event.target)) return;
      onClose();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector("dialog[open], [aria-modal='true']") !== null) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      anchorRef.current?.focus();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open, anchorRef, onClose]);

  // Load workspace files: top-level files when query is empty, fuzzy search when non-empty.
  useEffect(() => {
    if (!open || !workspaceRoot) return;

    let cancelled = false;
    const trimmed = query.trim();

    if (trimmed.length === 0) {
      setLoading(true);
      void readDirectory({ path: workspaceRoot })
        .then((res) => {
          if (cancelled) return;
          const entries = Array.isArray(res?.entries) ? res.entries : [];
          const topFiles = entries
            .filter((entry) => entry.isFile && !entry.fileName.startsWith("."))
            .sort((a, b) => a.fileName.localeCompare(b.fileName))
            .slice(0, MAX_ROOT_FILES)
            .map((entry) => joinPath(workspaceRoot, entry.fileName));
          setFiles(topFiles);
        })
        .catch(() => {
          if (!cancelled) setFiles([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }

    setFiles([]);
    setLoading(true);
    const timer = window.setTimeout(() => {
      void fuzzyFileSearch({
        query: trimmed,
        roots: [workspaceRoot],
        cancellationToken,
      })
        .then((res) => {
          if (cancelled) return;
          setFiles(fuzzyPaths(res).slice(0, MAX_SEARCH_RESULTS));
        })
        .catch(() => {
          if (!cancelled) setFiles([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, workspaceRoot, query, cancellationToken]);

  if (!open) return null;

  const optionId = (index: number) => `${tokenId}-option-${index}`;
  const activeOptionId = files.length > 0 && files[activeIndex] ? optionId(activeIndex) : undefined;

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="Attach files"
      className="composer-attach-popover"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (document.querySelector("dialog[open], [aria-modal='true']") !== null) return;
        if (!workspaceRoot) return;

        if (event.key === "ArrowDown" && event.target === computerBtnRef.current) {
          event.preventDefault();
          event.stopPropagation();
          searchInputRef.current?.focus();
          setActiveIndex(0);
          return;
        }
        if (event.target !== searchInputRef.current || loading || files.length === 0) return;

        switch (event.key) {
          case "ArrowDown":
            event.preventDefault();
            event.stopPropagation();
            setActiveIndex((prev) => (prev + 1) % files.length);
            break;
          case "ArrowUp":
            event.preventDefault();
            event.stopPropagation();
            setActiveIndex((prev) => (prev - 1 + files.length) % files.length);
            break;
          case "Enter": {
            const chosen = files[activeIndex];
            if (!chosen) return;
            event.preventDefault();
            event.stopPropagation();
            onPickWorkspaceFile(chosen);
            onClose();
            break;
          }
          default:
            break;
        }
      }}
    >
      <button
        ref={computerBtnRef}
        type="button"
        className="composer-attach-popover__action"
        onClick={() => onPickFromComputer()}
      >
        <Icon name="folder" size={15} />
        <span>Attach from computer…</span>
      </button>

      {workspaceRoot ? (
        <>
          <div className="composer-attach-popover__divider" role="separator" />
          <div className="composer-attach-popover__section-label">Workspace files</div>
          <div className="composer-attach-popover__search-wrap">
            <Icon name="search" size={13} className="composer-attach-popover__search-icon" />
            <input
              ref={searchInputRef}
              type="search"
              role="combobox"
              aria-expanded={true}
              aria-controls={listId}
              aria-activedescendant={activeOptionId}
              aria-autocomplete="list"
              className="composer-attach-popover__search"
              placeholder="Search workspace files…"
              aria-label="Search workspace files"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <div
            id={listId}
            className="composer-attach-popover__list"
            role="listbox"
            aria-label="Workspace files"
          >
            {loading && files.length === 0 ? (
              <div className="composer-attach-popover__empty">Loading…</div>
            ) : files.length === 0 ? (
              <div className="composer-attach-popover__empty">
                {query.trim() ? "No matching files" : "No files in workspace root"}
              </div>
            ) : (
              files.map((fullPath, index) => {
                const selected = index === activeIndex;
                const rel = displayRelativePath(fullPath, workspaceRoot);
                const { name, dir } = splitNameAndDir(rel);
                return (
                  <button
                    key={fullPath}
                    id={optionId(index)}
                    ref={(node) => {
                      optionRefs.current[index] = node;
                    }}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className="composer-attach-popover__item"
                    style={selected ? { background: "var(--bg-hover)" } : undefined}
                    title={rel}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => {
                      onPickWorkspaceFile(fullPath);
                      onClose();
                    }}
                  >
                    <Icon name="file" size={14} className="composer-attach-popover__item-icon" />
                    <span className="composer-attach-popover__item-name">{name}</span>
                    {dir ? (
                      <span className="composer-attach-popover__item-dir">{dir}</span>
                    ) : null}
                  </button>
                );
              })
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
