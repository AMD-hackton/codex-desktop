import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import { addMarketplace } from "../../lib/api/plugins";
import { errorMessage } from "../../lib/plugins";
import { store } from "../../store/appStore";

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
  const mounted = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const busyRef = useRef(false);
  const attemptRef = useRef(0);
  const titleId = useId();
  const [source, setSource] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      attemptRef.current += 1;
      busyRef.current = false;
      setSource("");
      setError("");
      setBusy(false);
      dialog.showModal();
      requestAnimationFrame(() => inputRef.current?.focus());
    } else if (!open && dialog.open) {
      attemptRef.current += 1;
      busyRef.current = false;
      setBusy(false);
      dialog.close();
    }
  }, [open]);

  const submit = async () => {
    const value = source.trim();
    if (!value || busyRef.current) return;
    const attempt = ++attemptRef.current;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const res = await addMarketplace({ source: value });
      if (!mounted.current || attempt !== attemptRef.current || !openRef.current) return;
      onAdded(res.marketplaceName, res.alreadyAdded);
    } catch (err) {
      const msg = friendlyMarketplaceError(errorMessage(err));
      if (mounted.current && attempt === attemptRef.current && openRef.current) {
        setError(msg);
      } else {
        store.pushError(msg);
      }
    } finally {
      if (attempt === attemptRef.current) {
        busyRef.current = false;
        if (mounted.current) setBusy(false);
      }
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="plugins-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!busyRef.current) onClose();
      }}
      onClose={(event) => {
        event.stopPropagation();
        if (open && !busyRef.current) onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) {
          event.stopPropagation();
          if (!busyRef.current) onClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          if (busyRef.current) event.preventDefault();
        }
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
        <h2 id={titleId} className="plugins-dialog__title">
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
          <button
            type="button"
            className="plugins-button"
            disabled={busy}
            onClick={() => {
              if (!busyRef.current) onClose();
            }}
          >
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
