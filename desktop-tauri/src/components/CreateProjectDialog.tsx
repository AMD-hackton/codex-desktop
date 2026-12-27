import { useEffect, useRef, useState } from "react";
import { Icon } from "./icons";
import { MAX_FOLDERS } from "../lib/projects";
import { sameWorkspace, workspaceDetail, workspaceName } from "../lib/workspaces";
import "./create-project.css";

export interface CreateProjectDialogProps {
  open: boolean;
  onClose(): void;
  /** Saves the project; the dialog only owns its draft state. */
  onCreate(name: string, folders: string[]): void;
  /** Native folder dialog; resolves to null when the user cancels. */
  onPickFolder(): Promise<string | null>;
}

/**
 * "Create project": name the project and attach the folders it spans. No folder
 * is created on disk — the reference dialog adds existing source folders, so a
 * project here is a named group of folders the sidebar and picker both honour.
 */
export function CreateProjectDialog({
  open,
  onClose,
  onCreate,
  onPickFolder,
}: CreateProjectDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const addTriggerRef = useRef<HTMLButtonElement | null>(null);
  const removeButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const sessionRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;
  const pickingRef = useRef(false);
  const pointerDownOnBackdropRef = useRef(false);
  const [name, setName] = useState("");
  const [folders, setFolders] = useState<string[]>([]);
  const foldersRef = useRef(folders);
  foldersRef.current = folders;
  const [picking, setPicking] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);
  const maxFoldersMessage = `A project can include up to ${MAX_FOLDERS} folders.`;
  const atFolderLimit = folders.length >= MAX_FOLDERS;

  useEffect(() => {
    sessionRef.current += 1;
    pickingRef.current = false;
    setPicking(false);
    pointerDownOnBackdropRef.current = false;

    if (open) {
      setName("");
      setFolders([]);
      setPickError(null);
    }

    const dialog = dialogRef.current;
    if (dialog) {
      if (open && !dialog.open) {
        dialog.showModal();
      } else if (!open && dialog.open) {
        dialog.close();
      }
    }

    return () => {
      sessionRef.current += 1;
    };
  }, [open]);

  // The name is the first thing to fill in, so start there.
  useEffect(() => {
    if (open) nameRef.current?.focus();
  }, [open]);

  const addFolder = async () => {
    if (picking || pickingRef.current) return;
    if (foldersRef.current.length >= MAX_FOLDERS) {
      setPickError(maxFoldersMessage);
      return;
    }
    const session = sessionRef.current;
    pickingRef.current = true;
    setPicking(true);
    setPickError(null);
    try {
      const raw = await onPickFolder();
      if (session !== sessionRef.current) return;
      const folder = raw?.trim();
      if (!folder) return;
      if (foldersRef.current.some((entry) => sameWorkspace(entry, folder))) {
        return;
      }
      if (foldersRef.current.length >= MAX_FOLDERS) {
        setPickError(maxFoldersMessage);
        return;
      }
      setFolders((current) =>
        current.some((entry) => sameWorkspace(entry, folder)) ||
        current.length >= MAX_FOLDERS
          ? current
          : [...current, folder],
      );
    } catch (err) {
      if (session !== sessionRef.current) return;
      const message =
        err instanceof Error
          ? (err.message ?? "")
          : err == null
            ? ""
            : String(err);
      setPickError(message.trim() || "Could not open folder picker.");
    } finally {
      if (session === sessionRef.current) {
        pickingRef.current = false;
        setPicking(false);
      }
    }
  };

  const removeFolder = (path: string, index: number) => {
    const nextPath = folders[index + 1] ?? folders[index - 1];
    setFolders((current) => current.filter((entry) => entry !== path));
    setPickError((current) => (current === maxFoldersMessage ? null : current));
    if (nextPath) {
      removeButtonRefs.current.get(nextPath)?.focus();
    } else {
      addTriggerRef.current?.focus();
    }
  };

  const trimmed = name.trim();
  const canCreate =
    trimmed.length > 0 && folders.length > 0 && folders.length <= MAX_FOLDERS;
  const displayedError = pickError || (atFolderLimit ? maxFoldersMessage : null);

  return (
    <dialog
      ref={dialogRef}
      className="create-project"
      aria-labelledby="create-project-title"
      onClose={() => {
        if (openRef.current) onClose();
      }}
      onCancel={(event) => {
        // One close path: tell React, and let the [open] effect close the
        // element so the two never disagree.
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => {
        pointerDownOnBackdropRef.current =
          event.button === 0 && event.target === dialogRef.current;
      }}
      onPointerCancel={() => {
        pointerDownOnBackdropRef.current = false;
      }}
      onClick={(event) => {
        const startedOnBackdrop = pointerDownOnBackdropRef.current;
        pointerDownOnBackdropRef.current = false;
        if (startedOnBackdrop && event.target === dialogRef.current) onClose();
      }}
    >
      <form
        className="create-project__shell"
        method="dialog"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canCreate) return;
          onCreate(trimmed, folders);
        }}
      >
        <header className="create-project__header">
          <h2 id="create-project-title" className="create-project__title">
            Create project
          </h2>
        </header>

        <div className="create-project__body">
          <label className="create-project__field">
            <Icon name="folder" size={15} className="create-project__field-icon" />
            <input
              ref={nameRef}
              className="create-project__input"
              placeholder="Project name"
              aria-label="Project name"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>

          <h3 className="create-project__section">Source folders</h3>

          {folders.length > 0 && (
            <ul className="create-project__folders">
              {folders.map((path, index) => {
                const label = workspaceName(path) || path;
                const removeLabel = `Remove ${label}`;
                return (
                  <li key={path} className="create-project__folder" title={path}>
                    <Icon name="folder" size={14} className="create-project__folder-icon" />
                    <span className="create-project__folder-text">
                      <span className="create-project__folder-name">{label}</span>
                      <span className="create-project__folder-path">
                        {workspaceDetail(path) || path}
                      </span>
                    </span>
                    <button
                      ref={(node) => {
                        if (node) removeButtonRefs.current.set(path, node);
                        else removeButtonRefs.current.delete(path);
                      }}
                      type="button"
                      className="create-project__folder-remove"
                      aria-label={removeLabel}
                      title={removeLabel}
                      onClick={() => removeFolder(path, index)}
                    >
                      <Icon name="x" size={11} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="create-project__add-row">
            <button
              type="button"
              className="create-project__add"
              aria-label="Add a folder on this computer"
              aria-disabled={picking || atFolderLimit || undefined}
              aria-busy={picking || undefined}
              onClick={() => void addFolder()}
            >
              <Icon name="folder-plus" size={14} />
              <span className="create-project__add-label">
                Add a folder on this computer
              </span>
            </button>
            <button
              ref={addTriggerRef}
              type="button"
              className="create-project__add-button"
              aria-disabled={picking || atFolderLimit || undefined}
              aria-busy={picking || undefined}
              onClick={() => void addFolder()}
            >
              {picking ? "Adding…" : "Add"}
            </button>
          </div>

          {displayedError && (
            <p className="create-project__error" role="alert">
              {displayedError}
            </p>
          )}
        </div>

        <footer className="create-project__footer">
          <button type="button" className="create-project__cancel" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="create-project__submit" disabled={!canCreate}>
            Create project
          </button>
        </footer>
      </form>
    </dialog>
  );
}
