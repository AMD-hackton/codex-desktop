import { useEffect, useRef, useState, type ReactElement } from "react";
import { addMarketplace } from "../../lib/api/plugins";
import { errorMessage } from "../../lib/plugins";

export interface AddMarketplaceDialogProps {
  open: boolean;
  onClose(): void;
  /** Called after the marketplace was added (or was already present). */
  onAdded(name: string, alreadyAdded: boolean): void;
}

/** Turns engine wording into something a user can act on. */
export function friendlyMarketplaceError(message: string): string {
  if (/reserved/i.test(message)) {
    return "That marketplace name is reserved by Codex and can't be added from this source. Use a different marketplace.";
  }
  return message;
}

/** Native modal dialog: git URL or local path -> `marketplace/add`. */
export function AddMarketplaceDialog({
  open,
  onClose,
  onAdded,
}: AddMarketplaceDialogProps): ReactElement {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [source, setSource] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setSource("");
      setError("");
      setBusy(false);
      dialog.showModal();
      requestAnimationFrame(() => inputRef.current?.focus());
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const submit = async () => {
    const value = source.trim();
    if (!value || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await addMarketplace({ source: value });
      onAdded(res.marketplaceName, res.alreadyAdded);
    } catch (err) {
      setError(friendlyMarketplaceError(errorMessage(err)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="plugins-dialog"
      aria-labelledby="plugins-add-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClose={() => {
        if (open) onClose();
      }}
    >
      <form
        className="plugins-dialog__shell"
        method="dialog"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <h2 id="plugins-add-title" className="plugins-dialog__title">
          Add marketplace
        </h2>
        <p className="plugins-muted">Enter a git URL or a local folder that contains a plugin marketplace.</p>
        <input
          ref={inputRef}
          className="plugins-dialog__input"
          aria-label="Marketplace source"
          placeholder="https://github.com/owner/repo.git or /path/to/marketplace"
          value={source}
          onChange={(event) => setSource(event.target.value)}
          spellCheck={false}
        />
        {error && (
          <p className="plugins-dialog__error" role="alert">
            {error}
          </p>
        )}
        <div className="plugins-dialog__actions">
          <button type="button" className="plugins-button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="plugins-button plugins-button--primary"
            disabled={busy || !source.trim()}
          >
            {busy ? "Adding…" : "Add marketplace"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
