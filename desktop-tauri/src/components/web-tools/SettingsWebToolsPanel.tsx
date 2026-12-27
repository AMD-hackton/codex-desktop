import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import type { RouterWebModel } from "../../lib/api/provider";
import {
  defaultWebToolsState,
  loadWebToolsState,
  setWebToolEnabled,
  type WebToolKind,
  type WebToolsState,
} from "../../lib/webTools";
import { Icon } from "../icons";
import "../plugins/plugins.css";
import "./web-tools.css";

export interface SettingsWebToolsPanelProps {
  open: boolean;
  active: boolean;
  connected: boolean;
  codexHome: string | null;
  hasProvider: boolean;
  providerName?: string | null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isComboModel(model: RouterWebModel): boolean {
  return (
    (model.ownedBy ?? "").toLowerCase() === "combo" ||
    model.id.toLowerCase().includes("combo")
  );
}

export function SettingsWebToolsPanel({
  open,
  active,
  connected,
  codexHome,
  hasProvider,
  providerName = null,
}: SettingsWebToolsPanelProps): ReactElement {
  const visibleNow = open && active && connected && Boolean(codexHome);

  const [state, setState] = useState<WebToolsState>(() =>
    defaultWebToolsState(codexHome ?? ""),
  );
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyKinds, setBusyKinds] = useState<ReadonlySet<WebToolKind>>(new Set());

  const mountedRef = useRef(true);
  const sessionGenRef = useRef(0);
  const refreshingRef = useRef(false);
  const refreshGenRef = useRef(0);
  const visibleRef = useRef(visibleNow);
  visibleRef.current = visibleNow;
  const codexHomeRef = useRef(codexHome);
  codexHomeRef.current = codexHome;
  const hasProviderRef = useRef(hasProvider);
  hasProviderRef.current = hasProvider;
  const busyRef = useRef<Set<WebToolKind>>(new Set());
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const loadedHomeRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionGenRef.current += 1;
      refreshGenRef.current += 1;
      refreshingRef.current = false;
    };
  }, []);

  const enqueue = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const next = queueRef.current.then(task, task);
    queueRef.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }, []);

  const refresh = useCallback(
    async (options?: { force?: boolean }): Promise<void> => {
      const home = codexHomeRef.current;
      if (!visibleRef.current || !home) {
        return;
      }
      if (!options?.force && (refreshingRef.current || busyRef.current.size > 0)) {
        return;
      }
      const opSession = sessionGenRef.current;
      const rGen = ++refreshGenRef.current;
      refreshingRef.current = true;
      setRefreshing(true);
      setLoadError(null);
      setActionError(null);
      try {
        await enqueue(async () => {
          if (
            !mountedRef.current ||
            opSession !== sessionGenRef.current ||
            rGen !== refreshGenRef.current ||
            !visibleRef.current ||
            codexHomeRef.current !== home
          ) {
            return;
          }
          const providerActive = hasProviderRef.current;
          try {
            const next = await loadWebToolsState(home, providerActive);
            if (
              !mountedRef.current ||
              opSession !== sessionGenRef.current ||
              rGen !== refreshGenRef.current ||
              !visibleRef.current ||
              codexHomeRef.current !== home
            ) {
              return;
            }
            setState(next);
            setLoadError(null);
          } catch (err: unknown) {
            if (
              !mountedRef.current ||
              opSession !== sessionGenRef.current ||
              rGen !== refreshGenRef.current ||
              !visibleRef.current ||
              codexHomeRef.current !== home
            ) {
              return;
            }
            setLoadError(errorMessage(err));
          }
        });
      } finally {
        if (rGen === refreshGenRef.current) {
          refreshingRef.current = false;
          if (mountedRef.current) {
            setRefreshing(false);
          }
        }
      }
    },
    [enqueue],
  );

  useEffect(() => {
    if (!open || !active || !connected || !codexHome) {
      sessionGenRef.current += 1;
      refreshGenRef.current += 1;
      refreshingRef.current = false;
      setRefreshing(false);
      if (!connected || !codexHome) {
        loadedHomeRef.current = null;
        setState(defaultWebToolsState(codexHome ?? ""));
        setLoadError(null);
        setActionError(null);
      }
      return;
    }

    if (loadedHomeRef.current !== codexHome) {
      loadedHomeRef.current = codexHome;
      setState(defaultWebToolsState(codexHome));
      setLoadError(null);
      setActionError(null);
    }

    sessionGenRef.current += 1;
    void refresh({ force: true });
  }, [open, active, connected, codexHome, hasProvider, refresh]);

  const handleToggle = useCallback(
    async (kind: WebToolKind, nextEnabled: boolean): Promise<void> => {
      const home = codexHomeRef.current;
      if (!visibleRef.current || !home) return;
      if (refreshingRef.current || busyRef.current.has(kind)) return;

      busyRef.current.add(kind);
      setBusyKinds(new Set(busyRef.current));
      setActionError(null);
      const opSession = sessionGenRef.current;

      try {
        await enqueue(async () => {
          if (
            !mountedRef.current ||
            opSession !== sessionGenRef.current ||
            !visibleRef.current ||
            codexHomeRef.current !== home
          ) {
            return;
          }
          await setWebToolEnabled(home, kind, nextEnabled);
          if (
            !mountedRef.current ||
            opSession !== sessionGenRef.current ||
            !visibleRef.current ||
            codexHomeRef.current !== home
          ) {
            return;
          }
          const updated = await loadWebToolsState(home, hasProviderRef.current);
          if (
            !mountedRef.current ||
            opSession !== sessionGenRef.current ||
            !visibleRef.current ||
            codexHomeRef.current !== home
          ) {
            return;
          }
          setState(updated);
          setLoadError(null);
        });
      } catch (err: unknown) {
        if (
          mountedRef.current &&
          opSession === sessionGenRef.current &&
          visibleRef.current &&
          codexHomeRef.current === home
        ) {
          setActionError(errorMessage(err));
        }
      } finally {
        busyRef.current.delete(kind);
        if (mountedRef.current) {
          setBusyKinds(new Set(busyRef.current));
        }
      }
    },
    [enqueue],
  );

  if (!connected) {
    return (
      <div className="web-tools">
        <header className="web-tools__header">
          <div className="web-tools__header-text">
            <h3 className="web-tools__title">Web tools</h3>
            <p className="web-tools__subtitle">
              Search the web and extract page content through your connected provider
            </p>
          </div>
          <button
            type="button"
            className="web-tools__refresh"
            aria-label="Refresh"
            aria-disabled="true"
          >
            <Icon name="refresh" size={14} />
            <span>Refresh</span>
          </button>
        </header>
        <p className="muted">
          Connect to the engine to configure Web search and Web fetch tools.
        </p>
      </div>
    );
  }

  const canInteract = Boolean(codexHome);
  const anyBusy = busyKinds.size > 0;
  const refreshBlocked = !canInteract || refreshing || anyBusy;
  const searchBusy = busyKinds.has("search");
  const fetchBusy = busyKinds.has("fetch");
  const searchSwitchBlocked =
    !canInteract || (!hasProvider && !state.searchEnabled) || searchBusy || refreshing;
  const fetchSwitchBlocked =
    !canInteract || (!hasProvider && !state.fetchEnabled) || fetchBusy || refreshing;

  return (
    <div className="web-tools">
      <header className="web-tools__header">
        <div className="web-tools__header-text">
          <h3 className="web-tools__title">Web tools</h3>
          <p className="web-tools__subtitle">
            Search the web and extract page content through your connected provider
          </p>
        </div>
        <button
          type="button"
          className="web-tools__refresh"
          aria-label="Refresh"
          aria-busy={refreshing || undefined}
          aria-disabled={refreshBlocked || undefined}
          onClick={() => {
            if (refreshBlocked || refreshingRef.current || busyRef.current.size > 0) {
              return;
            }
            void refresh();
          }}
        >
          <Icon
            name="refresh"
            size={14}
            className={refreshing ? "web-tools__refresh-icon--spinning" : undefined}
          />
          <span>{refreshing ? "Refreshing…" : "Refresh"}</span>
        </button>
      </header>

      {!hasProvider && (
        <p className="web-tools__notice web-tools__notice--info" role="status">
          Sign in with a router provider to enable and use Web search and Web fetch tools.
        </p>
      )}

      {loadError && (
        <p className="web-tools__notice web-tools__notice--error" role="alert">
          {loadError}
        </p>
      )}

      {actionError && (
        <p className="web-tools__notice web-tools__notice--error" role="alert">
          {actionError}
        </p>
      )}

      {hasProvider && state.discoveryError && (
        <p className="web-tools__notice" role="status">
          Could not refresh router web providers: {state.discoveryError}
        </p>
      )}

      <section className="web-tools__section" aria-label="Router web tools">
        <div className="web-tools__section-header">
          <h4 className="web-tools__section-title">Tools</h4>
          {hasProvider && providerName ? (
            <span className="web-tools__provider-tag">{providerName}</span>
          ) : null}
        </div>

        <ul className="web-tools__list" aria-label="Web tools">
          <li className="web-tools__row">
            <div className="web-tools__row-main">
              <span className="web-tools__icon" aria-hidden="true">
                <Icon name="globe" size={18} />
              </span>
              <div className="web-tools__row-text">
                <span className="web-tools__row-name">Web search</span>
                <span className="web-tools__row-desc">
                  Search the web, news, and public posts via /v1/search
                </span>
                {hasProvider ? (
                  state.searchModels.length > 0 ? (
                    <div
                      className="web-tools__chips"
                      aria-label="Discovered web search providers"
                    >
                      {state.searchModels.map((model) => (
                        <span
                          key={model.id}
                          className={
                            isComboModel(model)
                              ? "web-tools__chip web-tools__chip--combo"
                              : "web-tools__chip"
                          }
                          title={model.id}
                        >
                          {model.id}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span className="web-tools__empty-hint">
                      No search providers enabled on router yet
                    </span>
                  )
                ) : null}
              </div>
            </div>
            <div className="web-tools__row-actions">
              <button
                type="button"
                role="switch"
                className="plugins-switch plugins-switch--warm web-tools__switch"
                aria-checked={state.searchEnabled}
                aria-label="Enable Web search"
                aria-busy={searchBusy || undefined}
                aria-disabled={searchSwitchBlocked || undefined}
                disabled={!hasProvider}
                title={
                  !hasProvider
                    ? "Sign in with a router provider to enable Web search."
                    : undefined
                }
                onClick={() => {
                  if (searchSwitchBlocked) return;
                  void handleToggle("search", !state.searchEnabled);
                }}
              >
                <span className="plugins-switch__thumb" />
              </button>
            </div>
          </li>

          <li className="web-tools__row">
            <div className="web-tools__row-main">
              <span className="web-tools__icon" aria-hidden="true">
                <Icon name="file" size={18} />
              </span>
              <div className="web-tools__row-text">
                <span className="web-tools__row-name">Web fetch</span>
                <span className="web-tools__row-desc">
                  Extract web pages as markdown, text, or HTML via /v1/web/fetch
                </span>
                {hasProvider ? (
                  state.fetchModels.length > 0 ? (
                    <div
                      className="web-tools__chips"
                      aria-label="Discovered web fetch providers"
                    >
                      {state.fetchModels.map((model) => (
                        <span
                          key={model.id}
                          className={
                            isComboModel(model)
                              ? "web-tools__chip web-tools__chip--combo"
                              : "web-tools__chip"
                          }
                          title={model.id}
                        >
                          {model.id}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span className="web-tools__empty-hint">
                      No fetch providers enabled on router yet
                    </span>
                  )
                ) : null}
              </div>
            </div>
            <div className="web-tools__row-actions">
              <button
                type="button"
                role="switch"
                className="plugins-switch plugins-switch--warm web-tools__switch"
                aria-checked={state.fetchEnabled}
                aria-label="Enable Web fetch"
                aria-busy={fetchBusy || undefined}
                aria-disabled={fetchSwitchBlocked || undefined}
                disabled={!hasProvider}
                title={
                  !hasProvider
                    ? "Sign in with a router provider to enable Web fetch."
                    : undefined
                }
                onClick={() => {
                  if (fetchSwitchBlocked) return;
                  void handleToggle("fetch", !state.fetchEnabled);
                }}
              >
                <span className="plugins-switch__thumb" />
              </button>
            </div>
          </li>
        </ul>
      </section>
    </div>
  );
}
