import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import {
  addAllowedApp,
  computerUseExtensionUrl,
  defaultComputerUseState,
  installBrowserExtension,
  loadComputerUseState,
  removeAllowedApp,
  setBrowserEnabled,
  setToolEnabled,
  testBrowserExtensionConnection,
  uninstallBrowserExtension,
  type BrowserConnectionTestResult,
  type BrowserId,
  type ComputerUseState,
  type ComputerUseToolKey,
} from "../../lib/computerUse";
import { browserBridgePort } from "../../lib/computerUseRuntimeAssets";
import { errorMessage } from "../../lib/plugins";
import { store } from "../../store/appStore";
import { AddAllowedAppDialog } from "./AddAllowedAppDialog";
import { ComputerUseIcon } from "./ComputerUseIcons";
import { ManageExtensionDialog } from "./ManageExtensionDialog";
import "../plugins/plugins.css";
import "./computer-use.css";

export interface SettingsComputerUsePanelProps {
  open: boolean;
  active: boolean;
  connected: boolean;
  codexHome: string | null;
  platformOs?: string | null;
}

const BROWSER_LABELS: Record<BrowserId, string> = {
  chrome: "Google Chrome",
  edge: "Microsoft Edge",
};

function browserStatusText(
  installed: boolean,
  enabled: boolean,
  policyLocked: boolean,
  result?: BrowserConnectionTestResult | null,
): string {
  if (!installed) {
    return "Browser extension not installed";
  }
  if (policyLocked) {
    return "Disabled by managed requirements";
  }
  if (!enabled) {
    return "Extension installed (disabled)";
  }
  if (result?.connected) {
    if (typeof result.tabCount === "number") {
      return `Bridge connected · ${result.tabCount} open ${
        result.tabCount === 1 ? "tab" : "tabs"
      }`;
    }
    return "Bridge connected";
  }
  return "Extension files unpacked (load in browser & test connection)";
}

export function SettingsComputerUsePanel({
  open,
  active,
  connected,
  codexHome,
  platformOs = null,
}: SettingsComputerUsePanelProps): ReactElement {
  const visibleNow = open && active && connected && Boolean(codexHome);

  const [state, setState] = useState<ComputerUseState>(() =>
    defaultComputerUseState(codexHome ?? ""),
  );
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const [addAppOpen, setAddAppOpen] = useState(false);
  const [manageBrowser, setManageBrowser] = useState<BrowserId | null>(null);
  const [connectionResults, setConnectionResults] = useState<
    Partial<Record<BrowserId, BrowserConnectionTestResult | null>>
  >({});
  const [testingBrowser, setTestingBrowser] = useState<BrowserId | null>(null);

  const mounted = useRef(true);
  const genRef = useRef(0);
  const visibleRef = useRef(visibleNow);
  visibleRef.current = visibleNow;
  const codexHomeRef = useRef(codexHome);
  codexHomeRef.current = codexHome;
  const platformOsRef = useRef(platformOs);
  platformOsRef.current = platformOs;
  const stateRef = useRef(state);
  stateRef.current = state;
  const manageBrowserRef = useRef<BrowserId | null>(manageBrowser);
  manageBrowserRef.current = manageBrowser;
  const testingBrowserRef = useRef<BrowserId | null>(null);
  const busyRef = useRef<Set<string>>(new Set());
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const loadedHomeRef = useRef<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const installButtonRefs = useRef<Record<BrowserId, HTMLButtonElement | null>>({
    chrome: null,
    edge: null,
  });
  const restoreInstallFocusRef = useRef<BrowserId | null>(null);
  const testAttemptRef = useRef<Record<BrowserId, number>>({
    chrome: 0,
    edge: 0,
  });

  const invalidateConnectionTests = useCallback((browser?: BrowserId) => {
    if (browser) {
      testAttemptRef.current[browser] += 1;
      if (testingBrowserRef.current === browser) {
        testingBrowserRef.current = null;
      }
      setTestingBrowser((current) => (current === browser ? null : current));
      return;
    }
    testAttemptRef.current.chrome += 1;
    testAttemptRef.current.edge += 1;
    testingBrowserRef.current = null;
    setTestingBrowser(null);
  }, []);

  const clearBrowserConnectionResult = useCallback((browser: BrowserId) => {
    setConnectionResults((current) => {
      if (!(browser in current)) return current;
      const next = { ...current };
      delete next[browser];
      return next;
    });
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      genRef.current += 1;
      testAttemptRef.current.chrome += 1;
      testAttemptRef.current.edge += 1;
      testingBrowserRef.current = null;
      manageBrowserRef.current = null;
      restoreInstallFocusRef.current = null;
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

  const refresh = useCallback(async (): Promise<void> => {
    const home = codexHomeRef.current;
    if (!visibleRef.current || !home) return;
    const gen = ++genRef.current;
    setLoading(true);
    setLoadError("");
    try {
      await enqueue(async () => {
        if (
          !mounted.current ||
          gen !== genRef.current ||
          !visibleRef.current ||
          codexHomeRef.current !== home
        ) {
          return;
        }
        try {
          const next = await loadComputerUseState(home);
          if (
            !mounted.current ||
            gen !== genRef.current ||
            !visibleRef.current ||
            codexHomeRef.current !== home
          ) {
            return;
          }
          stateRef.current = next;
          setState(next);
          if (next.policyLocked) {
            invalidateConnectionTests();
          }
          setConnectionResults((current) => {
            let changed = false;
            const updated = { ...current };
            for (const b of ["chrome", "edge"] as const) {
              if (
                updated[b] &&
                (next.policyLocked ||
                  !next.browsers[b].installed ||
                  !next.browsers[b].enabled)
              ) {
                delete updated[b];
                changed = true;
              }
            }
            return changed ? updated : current;
          });
          setLoadError("");
          setLoading(false);
        } catch (err) {
          if (
            !mounted.current ||
            gen !== genRef.current ||
            !visibleRef.current ||
            codexHomeRef.current !== home
          ) {
            return;
          }
          setLoadError(errorMessage(err));
          setLoading(false);
        }
      });
    } finally {
      if (mounted.current && gen === genRef.current) {
        setLoading(false);
      }
    }
  }, [enqueue, invalidateConnectionTests]);

  useEffect(() => {
    if (!open || !active || !connected || !codexHome) {
      genRef.current += 1;
      invalidateConnectionTests();
      restoreInstallFocusRef.current = null;
      manageBrowserRef.current = null;
      setAddAppOpen(false);
      setManageBrowser(null);
      setLoading(false);
      if (!connected || !codexHome) {
        loadedHomeRef.current = null;
        const fallback = defaultComputerUseState(codexHome ?? "");
        stateRef.current = fallback;
        setState(fallback);
        setConnectionResults({});
        setLoadError("");
      }
      return;
    }

    if (loadedHomeRef.current !== codexHome) {
      loadedHomeRef.current = codexHome;
      invalidateConnectionTests();
      restoreInstallFocusRef.current = null;
      manageBrowserRef.current = null;
      const fallback = defaultComputerUseState(codexHome);
      stateRef.current = fallback;
      setState(fallback);
      setConnectionResults({});
      setAddAppOpen(false);
      setManageBrowser(null);
      setLoadError("");
    }
    void refresh();
  }, [open, active, connected, codexHome, invalidateConnectionTests, refresh]);

  const runMutation = useCallback(
    async (
      busyKey: string,
      op: (home: string, current: ComputerUseState) => Promise<ComputerUseState>,
      options?: { rethrow?: boolean; allowWhenLocked?: boolean },
    ): Promise<void> => {
      const home = codexHomeRef.current;
      if (!home) return;
      if (busyRef.current.has(busyKey)) return;
      if (!options?.allowWhenLocked && stateRef.current.policyLocked) {
        if (options?.rethrow) {
          throw new Error(
            stateRef.current.policyReason?.trim() ||
              "Computer use is disabled by managed requirements.",
          );
        }
        return;
      }

      busyRef.current.add(busyKey);
      setBusyKeys((current) => new Set(current).add(busyKey));
      const targetHome = home;
      const queuedAtGen = genRef.current;
      let mutationGen: number | null = null;
      try {
        await enqueue(async () => {
          if (!mounted.current || codexHomeRef.current !== targetHome) return;
          if (!options?.allowWhenLocked && stateRef.current.policyLocked) {
            if (options?.rethrow) {
              throw new Error(
                stateRef.current.policyReason?.trim() ||
                  "Computer use is disabled by managed requirements.",
              );
            }
            return;
          }
          if (genRef.current === queuedAtGen) {
            mutationGen = ++genRef.current;
          }
          const next = await op(targetHome, stateRef.current);
          if (!mounted.current || codexHomeRef.current !== targetHome) return;
          stateRef.current = next;
          setState(next);
          setLoadError("");
        });
      } catch (err) {
        if (options?.rethrow) {
          throw err;
        }
        store.pushError(errorMessage(err));
      } finally {
        busyRef.current.delete(busyKey);
        if (mounted.current) {
          setBusyKeys((current) => {
            if (!current.has(busyKey)) return current;
            const next = new Set(current);
            next.delete(busyKey);
            return next;
          });
          if (
            visibleRef.current &&
            mutationGen !== null &&
            mutationGen === genRef.current
          ) {
            setLoading(false);
          }
        }
      }
    },
    [enqueue],
  );

  const handleInstallBrowser = (browser: BrowserId): Promise<void> => {
    invalidateConnectionTests(browser);
    clearBrowserConnectionResult(browser);
    return runMutation(browser, (home, current) =>
      installBrowserExtension(home, current, browser),
    );
  };

  const handleUninstallBrowser = async (browser: BrowserId): Promise<void> => {
    const home = codexHomeRef.current;
    invalidateConnectionTests(browser);
    clearBrowserConnectionResult(browser);
    await runMutation(
      browser,
      (targetHome, current) => uninstallBrowserExtension(targetHome, current, browser),
      { rethrow: true, allowWhenLocked: true },
    );
    if (
      mounted.current &&
      visibleRef.current &&
      home &&
      codexHomeRef.current === home &&
      manageBrowserRef.current === browser &&
      !stateRef.current.browsers[browser].installed
    ) {
      restoreInstallFocusRef.current = browser;
    }
  };

  const handleToggleBrowser = (browser: BrowserId, enabled: boolean): Promise<void> => {
    if (!enabled) {
      invalidateConnectionTests(browser);
      clearBrowserConnectionResult(browser);
    }
    return runMutation(browser, (home, current) =>
      setBrowserEnabled(home, current, browser, enabled),
    );
  };

  const handleTestConnection = useCallback(async (browser: BrowserId): Promise<void> => {
    const home = codexHomeRef.current;
    if (!home || stateRef.current.policyLocked || testingBrowserRef.current !== null) {
      return;
    }
    const attempt = ++testAttemptRef.current[browser];
    testingBrowserRef.current = browser;
    setTestingBrowser(browser);
    try {
      const result = await testBrowserExtensionConnection(
        home,
        stateRef.current,
        browser,
        platformOsRef.current,
      );
      if (
        !mounted.current ||
        codexHomeRef.current !== home ||
        attempt !== testAttemptRef.current[browser] ||
        stateRef.current.policyLocked
      ) {
        return;
      }
      setConnectionResults((current) => ({
        ...current,
        [browser]: result,
      }));
    } catch (err) {
      if (
        !mounted.current ||
        codexHomeRef.current !== home ||
        attempt !== testAttemptRef.current[browser] ||
        stateRef.current.policyLocked
      ) {
        return;
      }
      const failedResult: BrowserConnectionTestResult = {
        connected: false,
        browser,
        port: browserBridgePort(browser),
        tabCount: null,
        activeTabTitle: null,
        activeTabUrl: null,
        extensionVersion: null,
        latencyMs: null,
        message: errorMessage(err),
      };
      setConnectionResults((current) => ({
        ...current,
        [browser]: failedResult,
      }));
    } finally {
      if (attempt === testAttemptRef.current[browser]) {
        if (testingBrowserRef.current === browser) {
          testingBrowserRef.current = null;
        }
        if (mounted.current) {
          setTestingBrowser((current) => (current === browser ? null : current));
        }
      }
    }
  }, []);

  const openManageDialog = useCallback((browser: BrowserId) => {
    restoreInstallFocusRef.current = null;
    manageBrowserRef.current = browser;
    setManageBrowser(browser);
  }, []);

  const handleCloseManageDialog = useCallback(() => {
    const closingBrowser = manageBrowserRef.current;
    if (closingBrowser) {
      invalidateConnectionTests(closingBrowser);
    } else {
      invalidateConnectionTests();
    }
    if (!visibleRef.current || restoreInstallFocusRef.current !== closingBrowser) {
      restoreInstallFocusRef.current = null;
    }
    manageBrowserRef.current = null;
    setManageBrowser(null);
  }, [invalidateConnectionTests]);

  useEffect(() => {
    if (manageBrowser !== null) return;
    const browserToFocus = restoreInstallFocusRef.current;
    if (!browserToFocus) return;
    restoreInstallFocusRef.current = null;
    if (!visibleRef.current) return;
    const installButton = installButtonRefs.current[browserToFocus];
    if (installButton && !installButton.disabled) {
      installButton.focus();
      return;
    }
    panelRef.current?.closest<HTMLElement>('[role="tabpanel"]')?.focus();
  }, [manageBrowser]);

  const handleToggleTool = (tool: ComputerUseToolKey, enabled: boolean): Promise<void> =>
    runMutation(tool, (home, current) => setToolEnabled(home, current, tool, enabled));

  const handleAddApp = (entry: { name: string; identifier: string }): Promise<void> =>
    runMutation("apps", (home, current) => addAllowedApp(home, current, entry), {
      rethrow: true,
    });

  const handleRemoveApp = (id: string): Promise<void> =>
    runMutation("apps", (home, current) => removeAllowedApp(home, current, id));

  if (!connected || !codexHome) {
    return (
      <div className="computer-use">
        <header className="computer-use__header">
          <h3 className="computer-use__title">Computer use</h3>
          <p className="computer-use__subtitle">
            Manage how Codex uses other applications on your computer
          </p>
        </header>
        <p className="muted">Connect to the engine to configure Computer use.</p>
      </div>
    );
  }

  const { policyLocked } = state;
  const chrome = state.browsers.chrome;
  const edge = state.browsers.edge;
  const chromeConnection = connectionResults.chrome ?? null;
  const edgeConnection = connectionResults.edge ?? null;
  const busyApps = busyKeys.has("apps");
  const busyChrome = busyKeys.has("chrome");
  const busyEdge = busyKeys.has("edge");
  const busyExcel = busyKeys.has("excel");
  const busyWord = busyKeys.has("word");
  const busyAnyApp = busyKeys.has("anyApp");

  const activeManageBrowser = manageBrowser ?? "chrome";
  const manageBrowserState = state.browsers[activeManageBrowser];

  return (
    <div ref={panelRef} className="computer-use">
      <header className="computer-use__header">
        <h3 className="computer-use__title">Computer use</h3>
        <p className="computer-use__subtitle">
          Manage how Codex uses other applications on your computer
        </p>
      </header>

      {loadError ? (
        <div className="plugins-state plugins-state--error" role="alert">
          <p>{loadError}</p>
          <button
            type="button"
            className="plugins-button"
            onClick={() => void refresh()}
          >
            Retry
          </button>
        </div>
      ) : (
        <>
          {policyLocked && (
            <p className="computer-use__notice" role="status">
              {state.policyReason?.trim() ||
                "Computer use is disabled by managed requirements."}
            </p>
          )}

          <section className="computer-use__section" aria-label="Always-allowed apps">
            <div className="computer-use__section-header">
              <h4 className="computer-use__section-title">Always-allowed apps</h4>
              <button
                type="button"
                className="plugins-button computer-use__add-app"
                disabled={policyLocked || loading || busyApps}
                onClick={() => setAddAppOpen(true)}
              >
                Add app
              </button>
            </div>
            <p className="computer-use__section-desc">
              Enforced by Codex&apos;s helper scripts (not OS TCC permissions or sandbox isolation).
            </p>

            {state.alwaysAllowedApps.length === 0 ? (
              <div className="computer-use__empty-apps">None yet</div>
            ) : (
              <ul
                className="computer-use__list computer-use__list--apps"
                aria-label="Always-allowed apps"
              >
                {state.alwaysAllowedApps.map((app) => (
                  <li key={app.id} className="computer-use__row">
                    <div className="computer-use__row-main">
                      <ComputerUseIcon kind="allowed-app" />
                      <div className="computer-use__row-text">
                        <span className="computer-use__row-name">{app.name}</span>
                        <span className="computer-use__row-desc computer-use__row-desc--mono">
                          <span className="computer-use__row-desc-text">
                            {app.identifier}
                          </span>
                        </span>
                      </div>
                    </div>
                    <div className="computer-use__row-actions">
                      <button
                        type="button"
                        className="plugins-button"
                        aria-label={`Remove ${app.name}`}
                        disabled={busyApps || policyLocked || loading}
                        onClick={() => void handleRemoveApp(app.id)}
                      >
                        Remove
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="computer-use__section" aria-label="Control">
            <div className="computer-use__section-header computer-use__section-header--control">
              <h4 className="computer-use__section-title">Control</h4>
            </div>

            <ul className="computer-use__list" aria-label="Application controls">
              <li className="computer-use__row">
                <div className="computer-use__row-main">
                  <ComputerUseIcon kind="chrome" />
                  <div className="computer-use__row-text">
                    <span className="computer-use__row-name">Google Chrome</span>
                    <span className="computer-use__row-desc">
                      <span
                        className={`computer-use__status-dot ${
                          !chrome.installed || policyLocked || !chrome.enabled
                            ? "computer-use__status-dot--missing"
                            : chromeConnection?.connected
                              ? "computer-use__status-dot--installed"
                              : "computer-use__status-dot--unpacked"
                        }`}
                        aria-hidden="true"
                      />
                      <span className="computer-use__row-desc-text">
                        {browserStatusText(
                          chrome.installed,
                          chrome.enabled,
                          policyLocked,
                          policyLocked || !chrome.enabled ? null : chromeConnection,
                        )}
                      </span>
                    </span>
                  </div>
                </div>
                <div className="computer-use__row-actions">
                  {chrome.installed ? (
                    <>
                      <button
                        type="button"
                        className="plugins-button"
                        aria-label="Manage Google Chrome extension"
                        disabled={busyChrome || loading}
                        onClick={() => openManageDialog("chrome")}
                      >
                        Manage
                      </button>
                      <button
                        type="button"
                        role="switch"
                        className="plugins-switch plugins-switch--warm"
                        aria-checked={chrome.enabled}
                        aria-label="Enable Google Chrome"
                        disabled={busyChrome || policyLocked || loading}
                        onClick={() =>
                          void handleToggleBrowser("chrome", !chrome.enabled)
                        }
                      >
                        <span className="plugins-switch__thumb" />
                      </button>
                    </>
                  ) : (
                    <button
                      ref={(node) => {
                        installButtonRefs.current.chrome = node;
                      }}
                      type="button"
                      className="plugins-button"
                      aria-label="Install Google Chrome extension"
                      disabled={busyChrome || policyLocked || loading}
                      onClick={() => void handleInstallBrowser("chrome")}
                    >
                      {busyChrome ? "Installing…" : "Install"}
                    </button>
                  )}
                </div>
              </li>

              <li className="computer-use__row">
                <div className="computer-use__row-main">
                  <ComputerUseIcon kind="edge" />
                  <div className="computer-use__row-text">
                    <span className="computer-use__row-name">Microsoft Edge</span>
                    <span className="computer-use__row-desc">
                      <span
                        className={`computer-use__status-dot ${
                          !edge.installed || policyLocked || !edge.enabled
                            ? "computer-use__status-dot--missing"
                            : edgeConnection?.connected
                              ? "computer-use__status-dot--installed"
                              : "computer-use__status-dot--unpacked"
                        }`}
                        aria-hidden="true"
                      />
                      <span className="computer-use__row-desc-text">
                        {browserStatusText(
                          edge.installed,
                          edge.enabled,
                          policyLocked,
                          policyLocked || !edge.enabled ? null : edgeConnection,
                        )}
                      </span>
                    </span>
                  </div>
                </div>
                <div className="computer-use__row-actions">
                  {edge.installed ? (
                    <>
                      <button
                        type="button"
                        className="plugins-button"
                        aria-label="Manage Microsoft Edge extension"
                        disabled={busyEdge || loading}
                        onClick={() => openManageDialog("edge")}
                      >
                        Manage
                      </button>
                      <button
                        type="button"
                        role="switch"
                        className="plugins-switch plugins-switch--warm"
                        aria-checked={edge.enabled}
                        aria-label="Enable Microsoft Edge"
                        disabled={busyEdge || policyLocked || loading}
                        onClick={() => void handleToggleBrowser("edge", !edge.enabled)}
                      >
                        <span className="plugins-switch__thumb" />
                      </button>
                    </>
                  ) : (
                    <button
                      ref={(node) => {
                        installButtonRefs.current.edge = node;
                      }}
                      type="button"
                      className="plugins-button"
                      aria-label="Install Microsoft Edge extension"
                      disabled={busyEdge || policyLocked || loading}
                      onClick={() => void handleInstallBrowser("edge")}
                    >
                      {busyEdge ? "Installing…" : "Install"}
                    </button>
                  )}
                </div>
              </li>

              <li className="computer-use__row">
                <div className="computer-use__row-main">
                  <ComputerUseIcon kind="excel" />
                  <div className="computer-use__row-text">
                    <span className="computer-use__row-name">Microsoft Excel</span>
                    <span className="computer-use__row-desc">
                      <span className="computer-use__row-desc-text">
                        Offline .xlsx file read/write (no live COM desktop control)
                      </span>
                    </span>
                  </div>
                </div>
                <div className="computer-use__row-actions">
                  <button
                    type="button"
                    role="switch"
                    className="plugins-switch plugins-switch--warm"
                    aria-checked={state.excelEnabled}
                    aria-label="Enable Microsoft Excel"
                    disabled={busyExcel || policyLocked || loading}
                    onClick={() => void handleToggleTool("excel", !state.excelEnabled)}
                  >
                    <span className="plugins-switch__thumb" />
                  </button>
                </div>
              </li>

              <li className="computer-use__row">
                <div className="computer-use__row-main">
                  <ComputerUseIcon kind="word" />
                  <div className="computer-use__row-text">
                    <span className="computer-use__row-name">Microsoft Word</span>
                    <span className="computer-use__row-desc">
                      <span className="computer-use__row-desc-text">
                        Offline .docx file read/write (no live COM desktop control)
                      </span>
                    </span>
                  </div>
                </div>
                <div className="computer-use__row-actions">
                  <button
                    type="button"
                    role="switch"
                    className="plugins-switch plugins-switch--warm"
                    aria-checked={state.wordEnabled}
                    aria-label="Enable Microsoft Word"
                    disabled={busyWord || policyLocked || loading}
                    onClick={() => void handleToggleTool("word", !state.wordEnabled)}
                  >
                    <span className="plugins-switch__thumb" />
                  </button>
                </div>
              </li>

              <li className="computer-use__row">
                <div className="computer-use__row-main">
                  <ComputerUseIcon kind="any-app" />
                  <div className="computer-use__row-text">
                    <span className="computer-use__row-name">Any App</span>
                    <span className="computer-use__row-desc">
                      <span className="computer-use__row-desc-text">
                        Let Codex control apps on your computer
                      </span>
                    </span>
                  </div>
                </div>
                <div className="computer-use__row-actions">
                  <button
                    type="button"
                    role="switch"
                    className="plugins-switch plugins-switch--warm"
                    aria-checked={state.anyAppEnabled}
                    aria-label="Enable Any App"
                    disabled={busyAnyApp || policyLocked || loading}
                    onClick={() => void handleToggleTool("anyApp", !state.anyAppEnabled)}
                  >
                    <span className="plugins-switch__thumb" />
                  </button>
                </div>
              </li>
            </ul>
          </section>
        </>
      )}

      <AddAllowedAppDialog
        open={addAppOpen}
        onClose={() => setAddAppOpen(false)}
        onAdd={handleAddApp}
      />

      <ManageExtensionDialog
        open={manageBrowser !== null}
        browserLabel={BROWSER_LABELS[activeManageBrowser]}
        extensionUrl={computerUseExtensionUrl(activeManageBrowser)}
        extensionDir={manageBrowserState.extensionDir}
        connectionResult={
          manageBrowser && !policyLocked
            ? (connectionResults[manageBrowser] ?? null)
            : null
        }
        testingConnection={
          !policyLocked && manageBrowser !== null && testingBrowser === manageBrowser
        }
        onTestConnection={() =>
          manageBrowser ? handleTestConnection(manageBrowser) : Promise.resolve()
        }
        policyLocked={policyLocked}
        bridgePort={browserBridgePort(activeManageBrowser)}
        codexHome={codexHome}
        onUninstall={() =>
          manageBrowser ? handleUninstallBrowser(manageBrowser) : Promise.resolve()
        }
        onClose={handleCloseManageDialog}
      />
    </div>
  );
}
