import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import { errorMessage } from "../../lib/plugins";
import { store } from "../../store/appStore";

export interface AddAllowedAppDialogProps {
  open: boolean;
  onClose(): void;
  onAdd(entry: { name: string; identifier: string }): Promise<void> | void;
}

const CONTROL_CHARS_RE = /[\0\r\n]/;

/** Native modal dialog for adding an application to Always-allowed apps. */
export function AddAllowedAppDialog({
  open,
  onClose,
  onAdd,
}: AddAllowedAppDialogProps): ReactElement {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const busyRef = useRef(false);
  const attemptRef = useRef(0);

  const [name, setName] = useState("");
  const [identifier, setIdentifier] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const titleId = useId();
  const nameId = useId();
  const identifierId = useId();

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      attemptRef.current += 1;
      busyRef.current = false;
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      attemptRef.current += 1;
      busyRef.current = false;
      setName("");
      setIdentifier("");
      setError("");
      setBusy(false);
      dialog.showModal();
      requestAnimationFrame(() => {
        if (mounted.current && openRef.current) {
          nameRef.current?.focus();
        }
      });
    } else if (!open && dialog.open) {
      attemptRef.current += 1;
      busyRef.current = false;
      setBusy(false);
      dialog.close();
    }
  }, [open]);

  const submit = async () => {
    if (busyRef.current) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Application name is required.");
      return;
    }
    if (CONTROL_CHARS_RE.test(name)) {
      setError("Application name cannot contain NUL bytes or newlines.");
      return;
    }

    const trimmedIdentifier = identifier.trim();
    if (!trimmedIdentifier) {
      setError("Executable or bundle ID is required.");
      return;
    }
    if (CONTROL_CHARS_RE.test(identifier)) {
      setError("Executable or bundle ID cannot contain NUL bytes or newlines.");
      return;
    }

    const attempt = ++attemptRef.current;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await onAdd({ name: trimmedName, identifier: trimmedIdentifier });
      if (!mounted.current || attempt !== attemptRef.current || !openRef.current) return;
      setName("");
      setIdentifier("");
      onClose();
    } catch (err) {
      const msg = errorMessage(err);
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
        if (openRef.current && !busyRef.current) onClose();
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
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <h2 id={titleId} className="plugins-dialog__title">
          Add allowed app
        </h2>

        <div className="plugins-dialog__field">
          <label htmlFor={nameId} className="plugins-dialog__label">
            Application name
          </label>
          <input
            id={nameId}
            ref={nameRef}
            className="plugins-dialog__input"
            placeholder="e.g. Visual Studio Code"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              if (error) setError("");
            }}
            spellCheck={false}
            autoComplete="off"
          />
        </div>

        <div className="plugins-dialog__field">
          <label htmlFor={identifierId} className="plugins-dialog__label">
            Executable or bundle ID
          </label>
          <input
            id={identifierId}
            className="plugins-dialog__input"
            placeholder="e.g. Code.exe or com.microsoft.VSCode"
            value={identifier}
            onChange={(event) => {
              setIdentifier(event.target.value);
              if (error) setError("");
            }}
            spellCheck={false}
            autoComplete="off"
          />
        </div>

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
            disabled={busy}
          >
            {busy ? "Adding…" : "Add application"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
