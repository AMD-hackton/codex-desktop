import { useCallback, useEffect, useId, useRef, useState } from "react";
import { listHooks } from "../../lib/api/interactions";
import type { HookMetadata } from "../../lib/protocol/v2/HookMetadata";
import type { HookTrustStatus } from "../../lib/protocol/v2/HookTrustStatus";
import type { HooksListEntry } from "../../lib/protocol/v2/HooksListEntry";
import { Icon } from "../icons";
import "./interaction-dialogs.css";

export interface HooksDialogProps {
  open: boolean;
  cwd: string;
  connected: boolean;
  onClose(): void;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return msg;
  }
  return String(err);
}

function trustBadgeClass(status: HookTrustStatus): string {
  switch (status) {
    case "trusted":
      return "interaction-dialog__badge interaction-dialog__badge--success";
    case "managed":
      return "interaction-dialog__badge interaction-dialog__badge--accent";
    case "untrusted":
      return "interaction-dialog__badge interaction-dialog__badge--warning";
    case "modified":
      return "interaction-dialog__badge interaction-dialog__badge--danger";
  }
}

function renderHookCard(hook: HookMetadata) {
  const sourceLabel = hook.pluginId ? `${hook.source} (${hook.pluginId})` : hook.source;
  const hasTimeout =
    typeof hook.timeoutSec === "number" || typeof hook.timeoutSec === "bigint";
  const statusMessage =
    typeof hook.statusMessage === "string" ? hook.statusMessage.trim() : "";

  return (
    <li key={hook.key} className="interaction-dialog__hook-card">
      <div className="interaction-dialog__hook-top">
        <span className="interaction-dialog__hook-event">{hook.eventName}</span>
        <div className="interaction-dialog__badges">
          <span className="interaction-dialog__badge" title="Hook source">
            {sourceLabel}
          </span>
          <span className={trustBadgeClass(hook.trustStatus)} title="Trust status">
            {hook.trustStatus}
          </span>
          <span
            className={
              hook.enabled
                ? "interaction-dialog__badge interaction-dialog__badge--success"
                : "interaction-dialog__badge interaction-dialog__badge--muted"
            }
          >
            {hook.enabled ? "Enabled" : "Disabled"}
          </span>
        </div>
      </div>

      <dl className="interaction-dialog__hook-meta">
        <dt>Handler</dt>
        <dd>
          <span>{hook.handlerType}</span>
          {hook.command ? (
            <>
              {" "}
              <code className="interaction-dialog__code">{hook.command}</code>
            </>
          ) : null}
        </dd>
        {hook.matcher ? (
          <>
            <dt>Matcher</dt>
            <dd>
              <code className="interaction-dialog__code">{hook.matcher}</code>
            </dd>
          </>
        ) : null}
        {hasTimeout ? (
          <>
            <dt>Timeout</dt>
            <dd>{`${hook.timeoutSec}s`}</dd>
          </>
        ) : null}
        <dt>Source path</dt>
        <dd>
          <code className="interaction-dialog__code" title={hook.sourcePath}>
            {hook.sourcePath}
          </code>
        </dd>
        {statusMessage ? (
          <>
            <dt>Status message</dt>
            <dd>{statusMessage}</dd>
          </>
        ) : null}
      </dl>
    </li>
  );
}

export function HooksDialog({ open, cwd, connected, onClose }: HooksDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const pointerDownOnBackdropRef = useRef(false);

  const [entries, setEntries] = useState<HooksListEntry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const titleId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadHooks = useCallback(async () => {
    if (!connected) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);

    try {
      const response = await listHooks(cwd ? { cwds: [cwd] } : undefined);
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setEntries(Array.isArray(response?.data) ? response.data : []);
      setLoaded(true);
    } catch (err) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setLoaded(false);
      setError(errorMessage(err) || "Failed to load workspace hooks.");
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [connected, cwd]);

  useEffect(() => {
    pointerDownOnBackdropRef.current = false;

    const dialog = dialogRef.current;
    if (dialog) {
      if (open && !dialog.open) {
        dialog.showModal();
      } else if (!open && dialog.open) {
        dialog.close();
      }
    }

    if (!open) {
      reqSeqRef.current += 1;
      setLoaded(false);
      setLoading(false);
      return;
    }

    setEntries([]);
    setLoaded(false);
    setError(null);

    if (!connected) {
      reqSeqRef.current += 1;
      setLoading(false);
      return;
    }

    void loadHooks();

    return () => {
      reqSeqRef.current += 1;
    };
  }, [open, connected, cwd, loadHooks]);

  useEffect(() => {
    if (open) {
      closeButtonRef.current?.focus();
    }
  }, [open]);

  const totalHooks = entries.reduce(
    (sum, entry) => sum + (Array.isArray(entry.hooks) ? entry.hooks.length : 0),
    0,
  );
  const hasAnyWarningsOrErrors = entries.some(
    (entry) =>
      (Array.isArray(entry.warnings) && entry.warnings.length > 0) ||
      (Array.isArray(entry.errors) && entry.errors.length > 0),
  );
  const showCountBadge = connected && loaded && !loading && !error;
  const showEmpty = connected && !loading && !error && totalHooks === 0;

  return (
    <dialog
      ref={dialogRef}
      className="interaction-dialog interaction-dialog--wide"
      aria-labelledby={titleId}
      onClose={() => {
        if (openRef.current) onClose();
      }}
      onCancel={(event) => {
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
      <div className="interaction-dialog__shell">
        <header className="interaction-dialog__header">
          <div className="interaction-dialog__header-main">
            <h2 id={titleId} className="interaction-dialog__title">
              Workspace hooks
            </h2>
            <span
              className="interaction-dialog__cwd-pill"
              title={cwd || "Current workspace"}
            >
              <Icon name="folder" size={12} />
              <span className="interaction-dialog__cwd-pill-text">
                {cwd || "Current workspace"}
              </span>
            </span>
          </div>
          <div className="interaction-dialog__header-actions">
            {showCountBadge && (
              <span className="interaction-dialog__count-badge">
                {totalHooks} {totalHooks === 1 ? "hook" : "hooks"}
              </span>
            )}
            <button
              type="button"
              className="interaction-dialog__btn interaction-dialog__btn--secondary interaction-dialog__btn--compact"
              onClick={() => void loadHooks()}
              disabled={!connected || loading}
            >
              <Icon name="refresh" size={13} />
              <span>{loading ? "Refreshing…" : "Refresh"}</span>
            </button>
            <button
              ref={closeButtonRef}
              type="button"
              className="interaction-dialog__close"
              onClick={onClose}
              aria-label="Close workspace hooks"
              title="Close"
            >
              <Icon name="x" size={16} />
            </button>
          </div>
        </header>

        <div className="interaction-dialog__body">
          {!connected && (
            <div className="interaction-dialog__alert interaction-dialog__alert--warning" role="status">
              <Icon name="info" size={14} />
              <div className="interaction-dialog__alert-content">
                Connect to the engine to inspect configured workspace hooks.
              </div>
            </div>
          )}

          {loading && (
            <div className="interaction-dialog__loading" role="status" aria-live="polite">
              Loading hooks…
            </div>
          )}

          {error && (
            <div className="interaction-dialog__alert interaction-dialog__alert--error" role="alert">
              <Icon name="alert" size={14} />
              <div className="interaction-dialog__alert-content">{error}</div>
            </div>
          )}

          {entries.length > 0 && (totalHooks > 0 || hasAnyWarningsOrErrors) && (
            <div className="interaction-dialog__hook-groups">
              {entries.map((entry, entryIndex) => {
                const warnings = Array.isArray(entry.warnings) ? entry.warnings : [];
                const entryErrors = Array.isArray(entry.errors) ? entry.errors : [];
                const hooks = Array.isArray(entry.hooks) ? entry.hooks : [];
                if (warnings.length === 0 && entryErrors.length === 0 && hooks.length === 0) {
                  return null;
                }
                return (
                  <section
                    key={`${entry.cwd}:${entryIndex}`}
                    className="interaction-dialog__hook-group"
                  >
                    {entries.length > 1 && (
                      <h3 className="interaction-dialog__section-title">
                        <code className="interaction-dialog__code">{entry.cwd}</code>
                      </h3>
                    )}

                    {warnings.map((warning, warningIndex) => (
                      <div
                        key={`warn-${warningIndex}`}
                        className="interaction-dialog__alert interaction-dialog__alert--warning"
                        role="status"
                      >
                        <Icon name="alert" size={14} />
                        <div className="interaction-dialog__alert-content">{warning}</div>
                      </div>
                    ))}

                    {entryErrors.map((hookErr, errIndex) => (
                      <div
                        key={`err-${errIndex}`}
                        className="interaction-dialog__alert interaction-dialog__alert--error"
                        role="alert"
                      >
                        <Icon name="alert" size={14} />
                        <div className="interaction-dialog__alert-content">
                          {hookErr.path ? (
                            <code className="interaction-dialog__code">{hookErr.path}</code>
                          ) : null}
                          <span>{hookErr.message}</span>
                        </div>
                      </div>
                    ))}

                    {hooks.length > 0 && (
                      <ul className="interaction-dialog__hook-list">
                        {hooks.map((hook) => renderHookCard(hook))}
                      </ul>
                    )}
                  </section>
                );
              })}
            </div>
          )}

          {showEmpty && (
            <div className="interaction-dialog__empty">
              <p className="interaction-dialog__empty-title">No hooks configured</p>
              <p className="interaction-dialog__muted">
                Hooks defined for this workspace, your user configuration, or active plugins will
                appear here.
              </p>
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}
