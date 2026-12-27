import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { classifyAttachmentKind, type FileAttachmentKind } from "../../lib/api/attachments";
import { fuzzyFileSearch, fuzzyPaths, readDirectory } from "../../lib/api/files";
import { listSkills } from "../../lib/api/plugins";
import type { MentionTrigger } from "../../lib/composerMentions";
import type { SkillMetadata } from "../../lib/protocol/v2/SkillMetadata";
import { store } from "../../store/appStore";
import { Icon, type IconName } from "../icons";
import "./slash-palette.css";

const MAX_ROOT_FILES = 12;
const MAX_SEARCH_RESULTS = 15;
const SEARCH_DEBOUNCE_MS = 100;
const IME_ENTER_GRACE_MS = 60;

const FILE_KIND_ICONS: Record<FileAttachmentKind, IconName> = {
  image: "image",
  pdf: "file",
  doc: "file",
  code: "code",
  other: "file",
};

export interface InlineMentionSkill {
  name: string;
  path: string;
  description?: string;
}

export interface InlineMentionPaletteProps {
  trigger: MentionTrigger | null;
  workspaceRoot: string | null;
  listId: string;
  onPickFile(path: string): void;
  onPickSkill(skill: InlineMentionSkill): void;
  onManageSkills?(): void;
  onClose(): void;
  /** Called with the DOM id of the active option (or undefined when closed/empty). */
  onActiveOptionChange?(id: string | undefined): void;
}

export function joinWorkspacePath(root: string, fileName: string): string {
  const separator = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  const trimmed = root.endsWith("/") || root.endsWith("\\") ? root.slice(0, -1) : root;
  return `${trimmed}${separator}${fileName}`;
}

export function displayRelativePath(fullPath: string, root: string | null): string {
  if (!root) return fullPath;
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

function skillDescription(skill: SkillMetadata): string {
  return (
    skill.interface?.shortDescription?.trim() ||
    skill.shortDescription?.trim() ||
    skill.description?.trim() ||
    ""
  );
}

export function InlineMentionPalette({
  trigger,
  workspaceRoot,
  listId,
  onPickFile,
  onPickSkill,
  onManageSkills,
  onClose,
  onActiveOptionChange,
}: InlineMentionPaletteProps) {
  const idPrefix = useId();
  const cancellationToken = `inline-mention-${idPrefix}`;
  const [active, setActive] = useState(0);
  const optionRefs = useRef<Array<HTMLLIElement | null>>([]);
  const composingRef = useRef(false);
  const composedAtRef = useRef(0);

  const [files, setFiles] = useState<string[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);

  const [allSkills, setAllSkills] = useState<SkillMetadata[]>([]);
  const [skillsLoading, setSkillsLoading] = useState(false);

  const open = trigger !== null;
  const triggerKind = trigger?.kind ?? null;
  const triggerQuery = trigger?.query ?? "";
  const isFile = triggerKind === "file";
  const isSkill = triggerKind === "skill";

  // Load workspace files when `@file` trigger is active.
  useEffect(() => {
    if (!isFile) {
      setFiles([]);
      setFilesLoading(false);
      return;
    }
    if (!workspaceRoot) {
      setFiles([]);
      setFilesLoading(false);
      return;
    }

    let cancelled = false;
    const trimmed = triggerQuery.trim();

    if (trimmed === "") {
      setFilesLoading(true);
      setFiles([]);
      void readDirectory({ path: workspaceRoot })
        .then((res) => {
          if (cancelled) return;
          const entries = Array.isArray(res?.entries) ? res.entries : [];
          const topFiles = entries
            .filter((entry) => entry.isFile && !entry.fileName.startsWith("."))
            .sort((a, b) => a.fileName.localeCompare(b.fileName))
            .slice(0, MAX_ROOT_FILES)
            .map((entry) => joinWorkspacePath(workspaceRoot, entry.fileName));
          setFiles(topFiles);
        })
        .catch(() => {
          if (!cancelled) setFiles([]);
        })
        .finally(() => {
          if (!cancelled) setFilesLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }

    setFilesLoading(true);
    setFiles([]);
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
          if (!cancelled) setFilesLoading(false);
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isFile, workspaceRoot, triggerQuery, cancellationToken]);

  const storeRevision = useSyncExternalStore(store.subscribeShell, store.getShellSnapshot);
  void storeRevision;
  const skillsRevision = store.skillsRevision;
  const codexHome = store.engine?.codexHome?.trim() || "";
  const lastReloadedSkillsRevRef = useRef(0);

  // Fetch enabled skills once when `$skill` trigger opens (or workspace/skillsRevision changes).
  useEffect(() => {
    if (!isSkill) {
      setAllSkills([]);
      setSkillsLoading(false);
      return;
    }

    let cancelled = false;
    setSkillsLoading(true);
    const cwds = [codexHome, workspaceRoot ?? ""].filter((v) => v.length > 0);
    const shouldForceReload = skillsRevision > lastReloadedSkillsRevRef.current;
    lastReloadedSkillsRevRef.current = skillsRevision;
    void listSkills({
      ...(cwds.length > 0 ? { cwds } : {}),
      ...(shouldForceReload ? { forceReload: true } : {}),
    })
      .then((res) => {
        if (cancelled) return;
        const entries = Array.isArray(res?.data) ? res.data : [];
        const seen = new Set<string>();
        const flat: SkillMetadata[] = [];
        for (const entry of entries) {
          const entrySkills = Array.isArray(entry?.skills) ? entry.skills : [];
          for (const skill of entrySkills) {
            if (skill.enabled === false) continue;
            const key = skill.path?.trim() || skill.name;
            if (seen.has(key)) continue;
            seen.add(key);
            flat.push(skill);
          }
        }
        flat.sort((a, b) => a.name.localeCompare(b.name));
        setAllSkills(flat);
      })
      .catch(() => {
        if (!cancelled) setAllSkills([]);
      })
      .finally(() => {
        if (!cancelled) setSkillsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [codexHome, isSkill, skillsRevision, workspaceRoot]);

  const filteredSkills = useMemo(() => {
    if (!isSkill) return [];
    const needle = triggerQuery.trim().toLowerCase();
    if (!needle) return allSkills;
    return allSkills.filter((skill) => {
      const haystack = [
        skill.name,
        skill.shortDescription ?? "",
        skill.interface?.shortDescription ?? "",
        skill.description ?? "",
      ]
        .join("\n")
        .toLowerCase();
      return haystack.includes(needle);
    });
  }, [isSkill, allSkills, triggerQuery]);

  const itemCount = isFile ? files.length : isSkill ? filteredSkills.length : 0;

  useEffect(() => {
    if (open) setActive(0);
  }, [open, triggerKind, triggerQuery]);

  useEffect(() => {
    setActive((previous) => (itemCount === 0 ? 0 : Math.min(previous, itemCount - 1)));
  }, [itemCount]);

  const activeOptionId =
    open && itemCount > 0 && active >= 0 && active < itemCount
      ? `${idPrefix}-option-${active}`
      : undefined;

  useEffect(() => {
    onActiveOptionChange?.(activeOptionId);
  }, [activeOptionId, onActiveOptionChange]);

  useEffect(() => {
    return () => {
      onActiveOptionChange?.(undefined);
    };
  }, [onActiveOptionChange]);

  useEffect(() => {
    if (!open || itemCount === 0) return;
    optionRefs.current[active]?.scrollIntoView({ block: "nearest" });
  }, [open, active, itemCount]);

  const pickAt = useCallback(
    (index: number) => {
      if (isFile) {
        const path = files[index];
        if (path) onPickFile(path);
      } else if (isSkill) {
        const skill = filteredSkills[index];
        if (skill) {
          onPickSkill({
            name: skill.name,
            path: skill.path,
            description: skillDescription(skill) || undefined,
          });
        }
      }
    },
    [isFile, isSkill, files, filteredSkills, onPickFile, onPickSkill],
  );

  // WKWebView fires `compositionend` before `keydown` with `isComposing === false`
  // and `keyCode === 13`, so track the textarea's composition lifecycle directly.
  useEffect(() => {
    if (!open) {
      composingRef.current = false;
      return;
    }

    const matchesTarget = (target: EventTarget | null): boolean =>
      target instanceof Element &&
      target.closest(".composer-textarea")?.getAttribute("aria-controls") === listId;

    const handleCompositionStart = (event: CompositionEvent) => {
      if (!matchesTarget(event.target)) return;
      composingRef.current = true;
    };

    const handleCompositionEnd = (event: CompositionEvent) => {
      if (!matchesTarget(event.target)) return;
      composingRef.current = false;
      composedAtRef.current = performance.now();
    };

    window.addEventListener("compositionstart", handleCompositionStart, true);
    window.addEventListener("compositionend", handleCompositionEnd, true);
    return () => {
      composingRef.current = false;
      window.removeEventListener("compositionstart", handleCompositionStart, true);
      window.removeEventListener("compositionend", handleCompositionEnd, true);
    };
  }, [open, listId]);

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        event.keyCode === 229 ||
        composingRef.current ||
        performance.now() - composedAtRef.current < IME_ENTER_GRACE_MS
      ) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      const target = event.target;
      if (!(target instanceof Element)) return;
      const textarea = target.closest(".composer-textarea");
      if (!textarea) return;
      const controls = textarea.getAttribute("aria-controls");
      if (controls !== listId) return;
      const composer = textarea.closest(".composer");
      if (
        composer?.querySelector(
          '.model-picker__panel, .permission-picker__popover, .composer-context-popover, .composer-attach-popover, [aria-expanded="true"].model-picker__trigger, [aria-expanded="true"].permission-picker__trigger, [aria-expanded="true"].composer-context--button, [aria-expanded="true"].composer-attach',
        )
      ) {
        return;
      }

      switch (event.key) {
        case "ArrowDown":
          if (itemCount === 0) return;
          event.preventDefault();
          event.stopPropagation();
          setActive((previous) => (previous + 1) % itemCount);
          break;
        case "ArrowUp":
          if (itemCount === 0) return;
          event.preventDefault();
          event.stopPropagation();
          setActive((previous) => (previous - 1 + itemCount) % itemCount);
          break;
        case "Enter":
        case "Tab":
          if (event.shiftKey || itemCount === 0) return;
          event.preventDefault();
          event.stopPropagation();
          pickAt(active);
          break;
        case "Escape":
          event.preventDefault();
          event.stopPropagation();
          onClose();
          break;
        default:
          break;
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [open, listId, itemCount, active, pickAt, onClose]);

  if (!open) return null;

  const optionId = (index: number) => `${idPrefix}-option-${index}`;

  return (
    <div className="mention-palette">
      <div className="mention-palette-header">
        <span>{isFile ? "Workspace files" : "Skills"}</span>
        <span className="mention-palette-hint">↑↓ navigate · Enter/Tab select · Esc close</span>
      </div>
      <ul
        id={listId}
        className="mention-palette-list"
        role="listbox"
        aria-label={isFile ? "Workspace files" : "Skills"}
      >
        {isFile ? (
          !workspaceRoot ? (
            <li className="mention-palette-empty" role="presentation">
              Select a workspace to mention files
            </li>
          ) : filesLoading && files.length === 0 ? (
            <li className="mention-palette-empty" role="presentation">
              Loading files…
            </li>
          ) : files.length === 0 ? (
            <li className="mention-palette-empty" role="presentation">
              {triggerQuery.trim() ? "No matching files" : "No files in workspace root"}
            </li>
          ) : (
            files.map((fullPath, index) => {
              const selected = index === active;
              const rel = displayRelativePath(fullPath, workspaceRoot);
              const { name, dir } = splitNameAndDir(rel);
              const kind = classifyAttachmentKind(name);
              return (
                <li
                  key={fullPath}
                  id={optionId(index)}
                  ref={(node) => {
                    optionRefs.current[index] = node;
                  }}
                  className={
                    selected
                      ? "mention-palette-item mention-palette-item--file is-active"
                      : "mention-palette-item mention-palette-item--file"
                  }
                  role="option"
                  aria-selected={selected}
                  title={rel}
                  onMouseEnter={() => setActive(index)}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    onPickFile(fullPath);
                  }}
                >
                  <span className="mention-palette-icon" aria-hidden="true">
                    <Icon name={FILE_KIND_ICONS[kind]} size={14} />
                  </span>
                  <span className="mention-palette-name">{name}</span>
                  {dir ? <span className="mention-palette-dir">{dir}</span> : null}
                </li>
              );
            })
          )
        ) : skillsLoading && allSkills.length === 0 ? (
          <li className="mention-palette-empty" role="presentation">
            Loading skills…
          </li>
        ) : filteredSkills.length === 0 ? (
          <li className="mention-palette-empty" role="presentation">
            {triggerQuery.trim() ? "No matching skills" : "No enabled skills found"}
          </li>
        ) : (
          filteredSkills.map((skill, index) => {
            const selected = index === active;
            const desc = skillDescription(skill);
            return (
              <li
                key={skill.path || `${skill.name}-${index}`}
                id={optionId(index)}
                ref={(node) => {
                  optionRefs.current[index] = node;
                }}
                className={
                  selected
                    ? "mention-palette-item mention-palette-item--skill is-active"
                    : "mention-palette-item mention-palette-item--skill"
                }
                role="option"
                aria-selected={selected}
                title={desc || skill.path}
                onMouseEnter={() => setActive(index)}
                onMouseDown={(event) => {
                  event.preventDefault();
                  onPickSkill({
                    name: skill.name,
                    path: skill.path,
                    description: desc || undefined,
                  });
                }}
              >
                <span className="mention-palette-icon" aria-hidden="true">
                  <Icon name="sparkle" size={14} />
                </span>
                <span className="mention-palette-name">${skill.name}</span>
                {desc ? <span className="mention-palette-description">{desc}</span> : null}
              </li>
            );
          })
        )}
      </ul>

      {isSkill && onManageSkills ? (
        <div className="mention-palette-footer">
          <button
            type="button"
            className="mention-palette-footer-btn"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onManageSkills()}
          >
            <Icon name="sparkle" size={13} />
            <span>Browse all skills…</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
