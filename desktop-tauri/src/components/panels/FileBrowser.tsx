import { useEffect, useId, useRef, useState } from "react";
import type { ReactElement } from "react";

import { fuzzyFileSearch, fuzzyPaths } from "../../lib/api/files";
import { Icon, type IconName } from "../icons";
import "./file-browser.css";

export type FileBrowserKind = "file" | "image" | "pdf";

export type FileBrowserSuggestion = {
  id: string;
  name: string;
  path: string;
  kind?: FileBrowserKind;
};

export type FileBrowserProps = {
  cwd: string;
  suggested: FileBrowserSuggestion[];
  onOpenFile?(path: string): void;
};

const SEARCH_DEBOUNCE_MS = 180;
const MIN_QUERY_LENGTH = 2;
const MAX_RESULTS = 40;

type SearchStatus = "idle" | "searching" | "ready" | "error";

const OPEN_TILES: ReadonlyArray<{
  id: string;
  icon: IconName;
  label: string;
  title: string;
}> = [
  {
    id: "terminal",
    icon: "terminal",
    label: "Terminal",
    title: "The terminal is not wired to this tab yet.",
  },
  {
    id: "side-chat",
    icon: "chat",
    label: "Side chat",
    title: "Side chat is not wired to this tab yet.",
  },
  {
    id: "page",
    icon: "globe",
    label: "Page",
    title: "Opening a page is not wired to this tab yet.",
  },
];

function toForwardSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

/**
 * Strip a leading `cwd` plus its separator from a result path, so the browser
 * shows `src/App.tsx` instead of the whole absolute path. The comparison is
 * boundary-aware (a sibling `cwd-extra` folder is not stripped) and
 * case-insensitive to match Windows drive-letter casing.
 */
function relativeToCwd(path: string, cwd: string): string {
  if (typeof path !== "string" || path.length === 0) return "";

  const normalisedPath = toForwardSlashes(path);
  const rawRoot = typeof cwd === "string" ? cwd.trim() : "";
  if (rawRoot.length === 0) return normalisedPath;

  let root = toForwardSlashes(rawRoot);
  while (root.length > 1 && root.endsWith("/")) root = root.slice(0, -1);
  if (root.length === 0) return normalisedPath;

  const prefix = root.endsWith("/") ? root : `${root}/`;
  if (normalisedPath.startsWith(prefix)) {
    return normalisedPath.slice(prefix.length) || normalisedPath;
  }

  const lowerPath = normalisedPath.toLowerCase();
  const lowerPrefix = prefix.toLowerCase();
  if (lowerPath.startsWith(lowerPrefix)) {
    return normalisedPath.slice(prefix.length) || normalisedPath;
  }

  return normalisedPath;
}

function baseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (trimmed.length === 0) return path;
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

function iconForKind(kind: FileBrowserKind | undefined): IconName {
  return kind === "image" ? "image" : "file";
}

type FileRowProps = {
  icon: IconName;
  name: string;
  detail: string;
  onOpen?: () => void;
};

/** One 38px result row. Renders a button only when a handler exists. */
function FileRow({ icon, name, detail, onOpen }: FileRowProps): ReactElement {
  const label = detail.length > 0 ? detail : name;
  const content = (
    <>
      <span className="file-browser__row-icon">
        <Icon name={icon} size={15} />
      </span>
      <span className="file-browser__row-text">
        <span className="file-browser__row-name">{name}</span>
        {detail.length > 0 && detail !== name ? (
          <span className="file-browser__row-path">{detail}</span>
        ) : null}
      </span>
    </>
  );

  return (
    <li className="file-browser__row-item">
      {onOpen ? (
        <button
          type="button"
          className="file-browser__row"
          title={label}
          onClick={onOpen}
        >
          {content}
        </button>
      ) : (
        <div className="file-browser__row" title={label}>
          {content}
        </div>
      )}
    </li>
  );
}

/**
 * The surface a "new tab" opens: a file search over the workspace root, the
 * three not-yet-wired Open actions, and the recent-file list. Search is
 * debounced and stale responses are dropped via a monotonically increasing
 * sequence token.
 */
export function FileBrowser({
  cwd,
  suggested,
  onOpenFile,
}: FileBrowserProps): ReactElement {
  const instanceId = useId();
  const sequenceRef = useRef(0);
  const aliveRef = useRef(true);

  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<SearchStatus>("idle");
  const [results, setResults] = useState<string[]>([]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      // Invalidate anything still in flight for this instance.
      sequenceRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    const root = typeof cwd === "string" ? cwd.trim() : "";

    // Every change bumps the sequence, so a response for an older query can
    // never overwrite newer state.
    const sequence = sequenceRef.current + 1;
    sequenceRef.current = sequence;

    if (trimmed.length < MIN_QUERY_LENGTH || root.length === 0) {
      setStatus("idle");
      setResults([]);
      return;
    }

    setStatus("searching");

    // One token per browser instance: the engine only cancels a search that
    // reused the same token, so a stable id makes each new query abort the last.
    const token = instanceId;
    const timer = window.setTimeout(() => {
      fuzzyFileSearch({ query: trimmed, roots: [root], cancellationToken: token })
        .then((response) => {
          if (!aliveRef.current || sequenceRef.current !== sequence) return;
          setResults(fuzzyPaths(response).slice(0, MAX_RESULTS));
          setStatus("ready");
        })
        .catch(() => {
          if (!aliveRef.current || sequenceRef.current !== sequence) return;
          setResults([]);
          setStatus("error");
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
    };
  }, [query, cwd, instanceId]);

  const suggestions = Array.isArray(suggested) ? suggested : [];
  const trimmedQuery = query.trim();
  const root = typeof cwd === "string" ? cwd.trim() : "";
  const showResults = trimmedQuery.length >= MIN_QUERY_LENGTH && root.length > 0;
  const needsRoot = trimmedQuery.length >= MIN_QUERY_LENGTH && root.length === 0;

  return (
    <section className="file-browser" aria-label="File browser">
      <div className="file-browser__search">
        <Icon name="search" size={16} className="file-browser__search-icon" />
        <input
          type="text"
          className="file-browser__input"
          value={query}
          placeholder="Search files in this workspace"
          aria-label="Search files in this workspace"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>

      <div className="file-browser__section">
        <h3 className="file-browser__label">Open</h3>
        <div className="file-browser__tiles">
          {OPEN_TILES.map((tile) => (
            <button
              key={tile.id}
              type="button"
              className="file-browser__tile"
              title={tile.title}
              disabled
            >
              <Icon name={tile.icon} size={20} />
              <span className="file-browser__tile-label">{tile.label}</span>
            </button>
          ))}
        </div>
      </div>

      {needsRoot ? (
        <div className="file-browser__section">
          <p className="file-browser__message" role="status">
            No workspace folder yet
          </p>
        </div>
      ) : showResults ? (
        <div className="file-browser__section">
          <h3 className="file-browser__label">Results</h3>
          {status === "searching" || status === "idle" ? (
            <p className="file-browser__message" role="status">
              Searching…
            </p>
          ) : status === "error" ? (
            <p className="file-browser__message" role="status" data-tone="error">
              Search failed
            </p>
          ) : results.length === 0 ? (
            <p className="file-browser__message" role="status">
              No matches
            </p>
          ) : (
            <ul className="file-browser__rows" role="list">
              {results.map((path, index) => {
                const relative = relativeToCwd(path, cwd);
                const name = baseName(relative) || relative;
                return (
                  <FileRow
                    key={`${path}:${index}`}
                    icon="file"
                    name={name}
                    detail={relative}
                    onOpen={onOpenFile ? () => onOpenFile(path) : undefined}
                  />
                );
              })}
            </ul>
          )}
        </div>
      ) : null}

      <div className="file-browser__section">
        <h3 className="file-browser__label">Suggested</h3>
        {suggestions.length === 0 ? (
          <p className="file-browser__message">No recent files yet</p>
        ) : (
          <ul className="file-browser__rows" role="list">
            {suggestions.map((entry, index) => {
              const name =
                typeof entry.name === "string" && entry.name.length > 0
                  ? entry.name
                  : baseName(entry.path ?? "") || "Untitled";
              // Only a real path can be handed to the OS; the title alone is
              // not a file, so such a row stays inert.
              const path =
                typeof entry.path === "string" && entry.path.length > 0 ? entry.path : "";
              return (
                <FileRow
                  key={`${entry.id}:${index}`}
                  icon={iconForKind(entry.kind)}
                  name={name}
                  detail={path || name}
                  onOpen={onOpenFile && path ? () => onOpenFile(path) : undefined}
                />
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
