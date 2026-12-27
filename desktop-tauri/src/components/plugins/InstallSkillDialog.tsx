import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import { installSkillFromGitHub, type CuratedInstallResult } from "../../lib/curatedSkills";
import { errorMessage } from "../../lib/plugins";
import { store } from "../../store/appStore";
import { Icon } from "../icons";

export interface InstallSkillDialogProps {
  open: boolean;
  onClose(): void;
  codexHome: string | null;
  cwd: string;
  onInstalled(skillName: string, result?: CuratedInstallResult): void;
  onPartialInstall?(): void;
  returnFocusTo?: HTMLElement | null;
}

interface PendingReplaceState {
  source: string;
  customName?: string;
  skillDir: string;
  skillName: string;
}

/** Native modal dialog: installs a skill from a GitHub URL/shorthand or curated slug. */
export function InstallSkillDialog({
  open,
  onClose,
  codexHome,
  cwd,
  onInstalled,
  onPartialInstall,
  returnFocusTo = null,
}: InstallSkillDialogProps): ReactElement | null {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const returnFocusToRef = useRef(returnFocusTo);
  returnFocusToRef.current = returnFocusTo;
  const busyRef = useRef(false);
  const attemptRef = useRef(0);
  const pointerDownOnBackdropRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const restoreFocusRafRef = useRef<number | null>(null);

  const titleId = useId();
  const sourceId = useId();
  const folderId = useId();

  const [source, setSource] = useState("");
  const [customName, setCustomName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pendingReplace, setPendingReplace] = useState<PendingReplaceState | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (restoreFocusRafRef.current !== null) {
        cancelAnimationFrame(restoreFocusRafRef.current);
        restoreFocusRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    pointerDownOnBackdropRef.current = false;
    const dialog = dialogRef.current;
    if (!open || !dialog) {
      if (!open && wasOpenRef.current) {
        wasOpenRef.current = false;
        const previousFocus = returnFocusToRef.current ?? previousFocusRef.current;
        previousFocusRef.current = null;
        if (
          previousFocus &&
          previousFocus.isConnected &&
          previousFocus !== document.body &&
          previousFocus !== document.documentElement &&
          !previousFocus.closest("dialog:not([open]), [hidden], [inert]")
        ) {
          if (restoreFocusRafRef.current !== null) {
            cancelAnimationFrame(restoreFocusRafRef.current);
          }
          restoreFocusRafRef.current = requestAnimationFrame(() => {
            restoreFocusRafRef.current = null;
            if (!mounted.current || openRef.current) return;
            if (
              previousFocus.isConnected &&
              !previousFocus.closest("dialog:not([open]), [hidden], [inert]")
            ) {
              previousFocus.focus?.();
            }
          });
        }
      }
      return undefined;
    }

    if (restoreFocusRafRef.current !== null) {
      cancelAnimationFrame(restoreFocusRafRef.current);
      restoreFocusRafRef.current = null;
    }
    if (!wasOpenRef.current) {
      previousFocusRef.current =
        returnFocusToRef.current ??
        (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      wasOpenRef.current = true;
    }

    attemptRef.current += 1;
    busyRef.current = false;
    setSource("");
    setCustomName("");
    setPendingReplace(null);
    setError("");
    setBusy(false);
    if (!dialog.open) {
      if (typeof dialog.showModal === "function") {
        dialog.showModal();
      } else {
        dialog.setAttribute("open", "");
      }
    }
    const raf = requestAnimationFrame(() => {
      if (mounted.current && openRef.current) {
        inputRef.current?.focus();
      }
    });
    return () => {
      cancelAnimationFrame(raf);
      attemptRef.current += 1;
      busyRef.current = false;
      if (dialog.open) {
        if (typeof dialog.close === "function") {
          dialog.close();
        } else {
          dialog.removeAttribute("open");
        }
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      if (!busyRef.current) onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  const resolvedCodexHome =
    codexHome && codexHome.trim() && codexHome !== "unknown" ? codexHome.trim() : null;

  const runInstall = async (params: {
    source: string;
    customName?: string;
    overwrite: boolean;
  }) => {
    if (busyRef.current) return;
    const trimmedSource = params.source.trim();
    const trimmedCustomName = params.customName?.trim() || undefined;
    if (!resolvedCodexHome) {
      setError("Connect to the engine to resolve CODEX_HOME before installing skills.");
      return;
    }
    if (!trimmedSource) {
      setError("Enter a GitHub URL or curated skill slug.");
      return;
    }

    const attempt = ++attemptRef.current;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const res = await installSkillFromGitHub({
        source: trimmedSource,
        ...(trimmedCustomName ? { customName: trimmedCustomName } : {}),
        codexHome: resolvedCodexHome,
        ...(cwd ? { cwd } : {}),
        overwrite: params.overwrite,
      });
      if (!mounted.current || attempt !== attemptRef.current || !openRef.current) return;
      if (res.status === "exists") {
        setPendingReplace({
          source: trimmedSource,
          ...(trimmedCustomName ? { customName: trimmedCustomName } : {}),
          skillDir: res.skillDir,
          skillName: res.skillName,
        });
        return;
      }
      setPendingReplace(null);
      onInstalled(res.skillName, res);
    } catch (err) {
      const msg = errorMessage(err);
      if (msg.startsWith("Installed '")) {
        onPartialInstall?.();
      }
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

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      className="plugins-dialog skill-install-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!busyRef.current) onClose();
      }}
      onClose={(event) => {
        event.stopPropagation();
        if (dialogRef.current?.open) return;
        if (openRef.current && !busyRef.current) onClose();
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
        if (startedOnBackdrop && event.target === dialogRef.current) {
          event.stopPropagation();
          if (!busyRef.current) onClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          event.preventDefault();
          event.stopPropagation();
          if (!busyRef.current) onClose();
        }
      }}
    >
      <form
        className="plugins-dialog__shell"
        method="dialog"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void runInstall({
            source,
            customName,
            overwrite: false,
          });
        }}
      >
        <div className="skill-dialog__header">
          <h2 id={titleId} className="plugins-dialog__title">
            Install skill from GitHub
          </h2>
          <button
            type="button"
            className="plugins-icon-button"
            aria-label="Close install skill dialog"
            disabled={busy}
            onClick={() => {
              if (!busyRef.current) onClose();
            }}
          >
            <Icon name="x" size={16} />
          </button>
        </div>

        <p className="plugins-muted">
          Enter an <code>https://github.com/owner/repo</code> URL (or <code>/tree/…</code>{" "}
          subfolder), or an <code>openai/skills</code> curated slug.
        </p>

        <div className="plugins-dialog__field">
          <label htmlFor={sourceId} className="plugins-dialog__label">
            Skill GitHub URL or curated slug
          </label>
          <input
            id={sourceId}
            ref={inputRef}
            className="plugins-dialog__input"
            placeholder="https://github.com/openai/skills/tree/main/skills/.curated/playwright or playwright"
            value={source}
            onChange={(event) => {
              setSource(event.target.value);
              if (error) setError("");
              if (pendingReplace) setPendingReplace(null);
            }}
            disabled={busy}
            spellCheck={false}
            autoComplete="off"
          />
        </div>

        <div className="plugins-dialog__field">
          <label htmlFor={folderId} className="plugins-dialog__label">
            Install folder name (optional)
          </label>
          <input
            id={folderId}
            className="plugins-dialog__input"
            placeholder="e.g. my-skill"
            value={customName}
            onChange={(event) => {
              setCustomName(event.target.value);
              if (error) setError("");
              if (pendingReplace) setPendingReplace(null);
            }}
            disabled={busy}
            spellCheck={false}
            autoComplete="off"
          />
        </div>

        {!resolvedCodexHome && (
          <p className="plugins-dialog__hint" role="note">
            Connect to the engine to resolve CODEX_HOME before installing skills.
          </p>
        )}

        {pendingReplace && (
          <div
            className="skill-install-dialog__confirm"
            role="alertdialog"
            aria-label="Confirm skill replace"
          >
            <p className="skill-install-dialog__confirm-text">
              A skill already exists at <code>{pendingReplace.skillDir}</code>. Replace{" "}
              <strong>{pendingReplace.skillName}</strong>?
            </p>
            <div className="skill-install-dialog__confirm-actions">
              <button
                type="button"
                className="plugins-button"
                disabled={busy}
                onClick={() => setPendingReplace(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="plugins-button plugins-button--danger"
                disabled={busy}
                onClick={() =>
                  void runInstall({
                    source: pendingReplace.source,
                    customName: pendingReplace.customName,
                    overwrite: true,
                  })
                }
              >
                {busy ? "Replacing…" : "Confirm replace"}
              </button>
            </div>
          </div>
        )}

        {error && (
          <p className="plugins-dialog__error" role="alert">
            {error}
          </p>
        )}

        {!pendingReplace && (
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
              disabled={!resolvedCodexHome || busy || !source.trim()}
            >
              {busy ? "Installing…" : "Install skill"}
            </button>
          </div>
        )}
      </form>
    </dialog>
  );
}
