import { useCallback, useEffect, useId, useRef, useState } from "react";
import { batchWriteConfig, readConfig } from "../../lib/api/config";
import { listHooks } from "../../lib/api/interactions";
import type { HookMetadata } from "../../lib/protocol/v2/HookMetadata";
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

function trustBadgeClass(status: string): string {
  switch (status) {
    case "trusted":
      return "interaction-dialog__badge interaction-dialog__badge--success";
    case "managed":
      return "interaction-dialog__badge interaction-dialog__badge--accent";
    case "untrusted":
      return "interaction-dialog__badge interaction-dialog__badge--warning";
    case "modified":
      return "interaction-dialog__badge interaction-dialog__badge--danger";
    default:
      return "interaction-dialog__badge";
  }
}

function readHooksFeatureEnabled(config: unknown): boolean {
  if (!config || typeof config !== "object") return true;
  const features = (config as Record<string, unknown>).features;
  if (!features || typeof features !== "object") return true;
  const record = features as Record<string, unknown>;
  if (typeof record.hooks === "boolean") return record.hooks;
  if (typeof record.codex_hooks === "boolean") return record.codex_hooks;
  return true;
}

function formatContextLimit(limit: number | bigint): string {
  if (limit === 0 || limit === 0n) return "0 (no spill)";
  return `${limit.toLocaleString()} tokens`;
}

function openHookSourceFile(sourcePath: string, cwd: string): void {
  const trimmedPath = sourcePath.trim();
  if (!trimmedPath) return;
  const trimmedCwd = cwd.trim();
  window.dispatchEvent(
    new CustomEvent("codex:open-file", {
      detail: {
        path: trimmedPath,
        edit: true,
        cwd: trimmedCwd || undefined,
      },
    }),
  );
}

function renderHookCard(hook: HookMetadata, cwd: string) {
  const raw = hook as unknown as Record<string, unknown>;
  const sourceLabel = hook.pluginId ? `${hook.source} (${hook.pluginId})` : hook.source;
  const hasTimeout =
    typeof hook.timeoutSec === "number" || typeof hook.timeoutSec === "bigint";
  const statusMessage =
    typeof hook.statusMessage === "string" ? hook.statusMessage.trim() : "";

  const handlerType =
    typeof raw.handlerType === "string" ? raw.handlerType : String(hook.handlerType);
  const command = typeof raw.command === "string" && raw.command ? raw.command : null;
  const mcpServer = typeof raw.server === "string" && raw.server ? raw.server : null;
  const mcpTool = typeof raw.tool === "string" && raw.tool ? raw.tool : null;
  const isAsync = raw.async === true;
  const isManaged = raw.isManaged === true;
  const rawContextLimit = raw.additionalContextLimit;
  const hasContextLimit =
    typeof rawContextLimit === "number" || typeof rawContextLimit === "bigint";
  const sourcePath = typeof hook.sourcePath === "string" ? hook.sourcePath : "";

  return (
    <li key={hook.key} className="interaction-dialog__hook-card">
      <div className="interaction-dialog__hook-top">
        <span className="interaction-dialog__hook-event">{hook.eventName}</span>
        <div className="interaction-dialog__badges">
          <span className="interaction-dialog__badge" title="Hook source">
            {sourceLabel}
          </span>
          {isManaged && (
            <span
              className="interaction-dialog__badge interaction-dialog__badge--accent"
              title="Managed hook"
            >
              Managed
            </span>
          )}
          {isAsync && (
            <span
              className="interaction-dialog__badge"
              title="Runs asynchronously"
            >
              Async
            </span>
          )}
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
          <span>{handlerType}</span>
          {command ? (
            <>
              {" "}
              <code className="interaction-dialog__code">{command}</code>
            </>
          ) : null}
        </dd>
        {handlerType === "mcpTool" && mcpServer ? (
          <>
            <dt>Server</dt>
            <dd>
              <code className="interaction-dialog__code">{mcpServer}</code>
            </dd>
          </>
        ) : null}
        {handlerType === "mcpTool" && mcpTool ? (
          <>
            <dt>Tool</dt>
            <dd>
              <code className="interaction-dialog__code">{mcpTool}</code>
            </dd>
          </>
        ) : null}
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
        {hasContextLimit ? (
          <>
            <dt>Context limit</dt>
            <dd>{formatContextLimit(rawContextLimit)}</dd>
          </>
        ) : null}
        <dt>Source path</dt>
        <dd>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <code className="interaction-dialog__code" title={sourcePath}>
              {sourcePath}
            </code>
            {sourcePath.trim() ? (
              <button
                type="button"
                className="interaction-dialog__btn interaction-dialog__btn--secondary interaction-dialog__btn--compact"
                onClick={() => openHookSourceFile(sourcePath, cwd)}
              >
                <Icon name="external" size={12} />
                <span>Open source file</span>
              </button>
            ) : null}
          </div>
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
  const configReadSeqRef = useRef(0);
  const configWriteSeqRef = useRef(0);
  const pointerDownOnBackdropRef = useRef(false);

  const [entries, setEntries] = useState<HooksListEntry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [hooksFeatureEnabled, setHooksFeatureEnabled] = useState<boolean | null>(null);
  const [loadingFeature, setLoadingFeature] = useState(false);
  const [savingFeature, setSavingFeature] = useState(false);
  const [featureError, setFeatureError] = useState<string | null>(null);
  const [featureWarning, setFeatureWarning] = useState<string | null>(null);

  const titleId = useId();
  const featureToggleId = useId();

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

  const loadHooksFeature = useCallback(async (preserveWarning = false) => {
    if (!connected) return;
    const seq = ++configReadSeqRef.current;
    setLoadingFeature(true);
    setFeatureError(null);
    if (!preserveWarning) {
      setFeatureWarning(null);
    }

    try {
      const response = await readConfig(cwd ? { cwd } : undefined);
      if (!mountedRef.current || seq !== configReadSeqRef.current) return;
      setHooksFeatureEnabled(readHooksFeatureEnabled(response?.config));
    } catch (err) {
      if (!mountedRef.current || seq !== configReadSeqRef.current) return;
      setHooksFeatureEnabled(null);
      setFeatureError(errorMessage(err) || "Failed to read [features].hooks setting.");
    } finally {
      if (mountedRef.current && seq === configReadSeqRef.current) {
        setLoadingFeature(false);
      }
    }
  }, [connected, cwd]);

  const handleToggleHooksFeature = async (nextEnabled: boolean) => {
    if (!connected || savingFeature) return;
    const seq = ++configWriteSeqRef.current;
    // Invalidate any older in-flight read so it cannot overwrite the pending save.
    configReadSeqRef.current += 1;
    setLoadingFeature(false);
    setSavingFeature(true);
    setFeatureError(null);
    setFeatureWarning(null);

    try {
      const response = await batchWriteConfig({
        edits: [
          {
            keyPath: "features.hooks",
            value: nextEnabled,
            mergeStrategy: "replace",
          },
        ],
        reloadUserConfig: true,
      });
      if (!mountedRef.current || seq !== configWriteSeqRef.current) return;
      if (response?.status === "okOverridden") {
        const detail = response.overriddenMetadata?.message
          ? ` (${response.overriddenMetadata.message})`
          : "";
        setFeatureWarning(
          `[features].hooks was updated in config.toml, but a higher-precedence layer overrides it${detail}.`,
        );
        void loadHooksFeature(true);
      } else {
        setHooksFeatureEnabled(nextEnabled);
      }
      void loadHooks();
    } catch (err) {
      if (!mountedRef.current || seq !== configWriteSeqRef.current) return;
      setFeatureError(errorMessage(err) || "Failed to update [features].hooks setting.");
    } finally {
      if (mountedRef.current && seq === configWriteSeqRef.current) {
        setSavingFeature(false);
      }
    }
  };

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
      configReadSeqRef.current += 1;
      configWriteSeqRef.current += 1;
      setLoaded(false);
      setLoading(false);
      setLoadingFeature(false);
      setSavingFeature(false);
      return;
    }

    setEntries([]);
    setLoaded(false);
    setError(null);
    setHooksFeatureEnabled(null);
    setLoadingFeature(false);
    setSavingFeature(false);
    setFeatureError(null);
    setFeatureWarning(null);

    if (!connected) {
      reqSeqRef.current += 1;
      configReadSeqRef.current += 1;
      configWriteSeqRef.current += 1;
      setLoading(false);
      return;
    }

    void loadHooks();
    void loadHooksFeature();

    return () => {
      reqSeqRef.current += 1;
      configReadSeqRef.current += 1;
      configWriteSeqRef.current += 1;
    };
  }, [open, connected, cwd, loadHooks, loadHooksFeature]);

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
              onClick={() => {
                void loadHooks();
                void loadHooksFeature();
              }}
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

          {connected && (
            <section className="interaction-dialog__section" aria-label="Hooks feature toggle">
              <label
                htmlFor={featureToggleId}
                className="interaction-dialog__radio-row"
                style={{ alignItems: "center" }}
              >
                <input
                  id={featureToggleId}
                  type="checkbox"
                  className="interaction-dialog__radio-input"
                  style={{ marginTop: 0 }}
                  checked={hooksFeatureEnabled ?? false}
                  disabled={!connected || loadingFeature || savingFeature || hooksFeatureEnabled === null}
                  onChange={(event) => void handleToggleHooksFeature(event.target.checked)}
                />
                <span className="interaction-dialog__radio-title">
                  Enable hooks (<code className="interaction-dialog__code">[features].hooks</code>)
                </span>
                {savingFeature ? (
                  <span className="interaction-dialog__muted">Saving…</span>
                ) : loadingFeature ? (
                  <span className="interaction-dialog__muted">Loading…</span>
                ) : null}
              </label>
              {featureWarning && (
                <div className="interaction-dialog__alert interaction-dialog__alert--warning" role="status">
                  <Icon name="alert" size={14} />
                  <div className="interaction-dialog__alert-content">{featureWarning}</div>
                </div>
              )}
              {featureError && (
                <div className="interaction-dialog__alert interaction-dialog__alert--error" role="alert">
                  <Icon name="alert" size={14} />
                  <div className="interaction-dialog__alert-content">{featureError}</div>
                </div>
              )}
            </section>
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
                        {hooks.map((hook) => renderHookCard(hook, entry.cwd || cwd))}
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
