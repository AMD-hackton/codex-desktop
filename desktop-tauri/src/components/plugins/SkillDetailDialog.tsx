import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import { errorMessage } from "../../lib/plugins";
import { Icon } from "../icons";

function safeGitHubSourceUrl(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port) return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") return null;
  return parsed.toString();
}

export interface SkillDetailDialogProps {
  open: boolean;
  onClose(): void;
  title: string;
  skillName: string;
  description: string;
  category?: string | null;
  scopeLabel?: string | null;
  sourceUrl?: string | null;
  mcpDependencies?: string[];
  defaultPrompt?: string | null;
  installed: boolean;
  removable: boolean;
  busy: boolean;
  markdownPromise: (() => Promise<string>) | null;
  onInstall?(): void;
  onUninstall?(): void;
  onTryPrompt?(prompt: string): void;
  returnFocusTo?: HTMLElement | null;
}

/** Native modal dialog inspecting a curated or installed skill and its SKILL.md. */
export function SkillDetailDialog({
  open,
  onClose,
  title,
  skillName,
  description,
  category = null,
  scopeLabel = null,
  sourceUrl = null,
  mcpDependencies = [],
  defaultPrompt = null,
  installed,
  removable,
  busy,
  markdownPromise,
  onInstall,
  onUninstall,
  onTryPrompt,
  returnFocusTo = null,
}: SkillDetailDialogProps): ReactElement | null {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const markdownPromiseRef = useRef(markdownPromise);
  markdownPromiseRef.current = markdownPromise;
  const returnFocusToRef = useRef(returnFocusTo);
  returnFocusToRef.current = returnFocusTo;
  const loadGenRef = useRef(0);
  const pointerDownOnBackdropRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const restoreFocusRafRef = useRef<number | null>(null);
  const suppressFocusRestoreRef = useRef(false);

  const titleId = useId();
  const [markdown, setMarkdown] = useState("");
  const [loadingMarkdown, setLoadingMarkdown] = useState(false);
  const [markdownError, setMarkdownError] = useState("");
  const [confirmUninstall, setConfirmUninstall] = useState(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      loadGenRef.current += 1;
      if (restoreFocusRafRef.current !== null) {
        cancelAnimationFrame(restoreFocusRafRef.current);
        restoreFocusRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!open || !installed || !removable) {
      setConfirmUninstall(false);
    }
  }, [open, installed, removable, skillName]);

  useEffect(() => {
    pointerDownOnBackdropRef.current = false;
    const dialog = dialogRef.current;
    if (!open || !dialog) {
      if (!open && wasOpenRef.current) {
        wasOpenRef.current = false;
        const previousFocus = returnFocusToRef.current ?? previousFocusRef.current;
        previousFocusRef.current = null;
        const suppressRestore = suppressFocusRestoreRef.current;
        suppressFocusRestoreRef.current = false;
        if (
          !suppressRestore &&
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
      suppressFocusRestoreRef.current = false;
      previousFocusRef.current =
        returnFocusToRef.current ??
        (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      wasOpenRef.current = true;
    }

    if (!dialog.open) {
      if (typeof dialog.showModal === "function") {
        dialog.showModal();
      } else {
        dialog.setAttribute("open", "");
      }
    }
    const raf = requestAnimationFrame(() => {
      if (mounted.current && openRef.current) {
        closeButtonRef.current?.focus();
      }
    });
    return () => {
      cancelAnimationFrame(raf);
      if (dialog.open) {
        if (typeof dialog.close === "function") {
          dialog.close();
        } else {
          dialog.removeAttribute("open");
        }
      }
    };
  }, [open]);

  const hasMarkdownLoader = Boolean(markdownPromise);
  useEffect(() => {
    if (!open) {
      loadGenRef.current += 1;
      setMarkdown("");
      setMarkdownError("");
      setLoadingMarkdown(false);
      return undefined;
    }
    const loader = markdownPromiseRef.current;
    if (!loader) {
      setMarkdown("");
      setMarkdownError("");
      setLoadingMarkdown(false);
      return undefined;
    }
    const gen = ++loadGenRef.current;
    let cancelled = false;
    setLoadingMarkdown(true);
    setMarkdownError("");
    setMarkdown("");
    void loader()
      .then((content) => {
        if (cancelled || !mounted.current || gen !== loadGenRef.current || !openRef.current) return;
        setMarkdown(content);
        setLoadingMarkdown(false);
      })
      .catch((err) => {
        if (cancelled || !mounted.current || gen !== loadGenRef.current || !openRef.current) return;
        setMarkdownError(errorMessage(err));
        setLoadingMarkdown(false);
      });
    return () => {
      cancelled = true;
      loadGenRef.current += 1;
    };
  }, [open, skillName, sourceUrl, hasMarkdownLoader]);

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

  if (!open) return null;

  const safeSourceUrl = safeGitHubSourceUrl(sourceUrl);
  const trimmedPrompt = defaultPrompt?.trim() || "";
  const tryPromptText = trimmedPrompt || `Use $${skillName} `;

  return (
    <dialog
      ref={dialogRef}
      className="plugins-dialog skill-detail-dialog"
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
      <div className="plugins-dialog__shell skill-detail-dialog__shell">
        <div className="skill-dialog__header">
          <div className="skill-detail-dialog__title-group">
            <span className="plugin-row__icon plugin-row__icon--skill" aria-hidden="true">
              <Icon name="sparkle" size={18} />
            </span>
            <div className="skill-detail-dialog__heading">
              <h2 id={titleId} className="plugins-dialog__title">
                {title}
              </h2>
              {skillName && skillName !== title && (
                <code className="skill-detail-dialog__slug">${skillName}</code>
              )}
            </div>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="plugins-icon-button"
            aria-label="Close skill details"
            disabled={busy}
            onClick={() => {
              if (!busyRef.current) onClose();
            }}
          >
            <Icon name="x" size={16} />
          </button>
        </div>

        {(scopeLabel || category || installed || mcpDependencies.length > 0 || safeSourceUrl) && (
          <div className="skill-detail-dialog__badges">
            {scopeLabel && <span className="plugin-row__badge">{scopeLabel}</span>}
            {category && (
              <span className="plugin-row__badge skill-badge--category">{category}</span>
            )}
            {installed && (
              <span className="plugin-row__badge skill-badge--installed">Installed</span>
            )}
            {mcpDependencies.map((dep) => (
              <span key={dep} className="plugin-row__badge skill-badge--mcp">
                MCP: {dep}
              </span>
            ))}
            {safeSourceUrl && (
              <a
                className="skill-detail-dialog__source"
                href={safeSourceUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <span>GitHub source</span>
                <Icon name="external" size={12} />
              </a>
            )}
          </div>
        )}

        {description && <p className="skill-detail-dialog__desc">{description}</p>}

        {trimmedPrompt && (
          <div className="skill-detail-dialog__prompt-box">
            <span className="plugins-dialog__label">Suggested prompt</span>
            <p className="skill-detail-dialog__prompt-text">{trimmedPrompt}</p>
          </div>
        )}

        <div className="skill-detail-dialog__body">
          <div className="skill-detail-dialog__section-head">
            <Icon name="file" size={14} />
            <span className="plugins-dialog__label">SKILL.md</span>
          </div>
          {loadingMarkdown ? (
            <p className="plugins-muted skill-detail-dialog__status">Loading SKILL.md…</p>
          ) : markdownError ? (
            <p className="plugins-dialog__error" role="alert">
              {markdownError}
            </p>
          ) : markdown ? (
            <pre className="skill-detail-dialog__pre">{markdown}</pre>
          ) : (
            <p className="plugins-muted skill-detail-dialog__status">No SKILL.md preview available.</p>
          )}
        </div>

        <div className="plugins-dialog__actions skill-detail-dialog__actions">
          <button
            type="button"
            className="plugins-button"
            disabled={busy}
            onClick={() => {
              if (!busyRef.current) onClose();
            }}
          >
            Close
          </button>

          {onTryPrompt && (
            <button
              type="button"
              className="plugins-button"
              disabled={busy}
              onClick={() => {
                suppressFocusRestoreRef.current = true;
                onTryPrompt(tryPromptText);
              }}
            >
              <Icon name="chat" size={14} />
              <span>Try in chat</span>
            </button>
          )}

          {!installed && onInstall && (
            <button
              type="button"
              className="plugins-button plugins-button--primary"
              disabled={busy}
              onClick={onInstall}
            >
              {busy ? "Installing…" : "Install"}
            </button>
          )}

          {installed &&
            removable &&
            onUninstall &&
            (confirmUninstall ? (
              <span
                className="skill-detail-dialog__confirm"
                role="group"
                aria-label="Confirm skill uninstall"
              >
                <button
                  type="button"
                  className="plugins-button"
                  disabled={busy}
                  onClick={() => setConfirmUninstall(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="plugins-button plugins-button--danger"
                  disabled={busy}
                  onClick={onUninstall}
                >
                  {busy ? "Uninstalling…" : "Confirm uninstall"}
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="plugins-button plugins-button--danger"
                disabled={busy}
                onClick={() => setConfirmUninstall(true)}
              >
                Uninstall
              </button>
            ))}
        </div>
      </div>
    </dialog>
  );
}
