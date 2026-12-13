import { useEffect, useRef, useState } from "react";
import { Icon } from "./icons";
import { workspaceDetail, workspaceName } from "../lib/workspaces";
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
  const [name, setName] = useState("");
  const [folders, setFolders] = useState<string[]>([]);
  const [picking, setPicking] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setName("");
      setFolders([]);
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // The name is the first thing to fill in, so start there.
  useEffect(() => {
    if (open) nameRef.current?.focus();
  }, [open]);

  const addFolder = async () => {
    if (picking) return;
    setPicking(true);
    try {
      const folder = await onPickFolder();
      if (!folder) return;
      setFolders((current) =>
        current.some((entry) => entry.toLowerCase() === folder.toLowerCase())
          ? current
          : [...current, folder],
      );
    } finally {
      setPicking(false);
    }
  };

  const trimmed = name.trim();
  const canCreate = trimmed.length > 0 && folders.length > 0;

  return (
    <dialog
      ref={dialogRef}
      className="create-project"
      aria-labelledby="create-project-title"
      onClose={onClose}
      onCancel={(event) => {
        // One close path: tell React, and let the [open] effect close the
        // element so the two never disagree.
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose();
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
              {folders.map((path) => (
                <li key={path} className="create-project__folder">
                  <Icon name="folder" size={14} className="create-project__folder-icon" />
                  <span className="create-project__folder-text">
                    <span className="create-project__folder-name">
                      {workspaceName(path) || path}
                    </span>
                    <span className="create-project__folder-path">
                      {workspaceDetail(path) || path}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="create-project__folder-remove"
                    aria-label={`Remove ${workspaceName(path) || path}`}
                    onClick={() =>
                      setFolders((current) => current.filter((entry) => entry !== path))
                    }
                  >
                    <Icon name="x" size={11} />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="create-project__add-row">
            <button
              type="button"
              className="create-project__add"
              aria-label="Add a folder on this computer"
              disabled={picking}
              onClick={() => void addFolder()}
            >
              <Icon name="folder-plus" size={14} />
              <span className="create-project__add-label">
                Add a folder on this computer
              </span>
              <Icon name="chevron-down" size={12} className="create-project__add-chevron" />
            </button>
            <button
              type="button"
              className="create-project__add-button"
              disabled={picking}
              onClick={() => void addFolder()}
            >
              {picking ? "Adding…" : "Add"}
            </button>
          </div>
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
