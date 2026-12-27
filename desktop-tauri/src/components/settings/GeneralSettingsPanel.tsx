import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
import { detectExternalAgentConfig, importExternalAgentConfig } from "../../lib/api/config";
import {
  getAppearanceSnapshot,
  resetAppearance,
  subscribeAppearance,
  updateAppearance,
  type ContentWidth,
  type FontScale,
  type InterfaceMode,
  type MotionMode,
  type ThemeMode,
  type TranscriptWindowLimit,
} from "../../lib/appearance";
import {
  AUTO_COMPACT_PERCENT_OPTIONS,
  normalizeAutoCompactPercent,
} from "../../lib/format/tokens";
import type { ExternalAgentConfigMigrationItem } from "../../lib/protocol/v2/ExternalAgentConfigMigrationItem";
import type { EngineProvider } from "../../lib/rpc";
import type { EngineInfo } from "../../store/appStore";
import { Icon } from "../icons";

export type ExternalImportStatusMap = Record<
  string,
  { status: "inProgress" | "completed"; results?: unknown[] }
>;

export interface GeneralSettingsPanelProps {
  connected: boolean;
  cwd: string;
  engine: EngineInfo | null;
  provider: EngineProvider | null;
  externalImportStatus?: ExternalImportStatusMap;
  onOpenCommandPalette?: () => void;
}

const INTERFACE_MODE_OPTIONS: ReadonlyArray<{ value: InterfaceMode; label: string }> = [
  { value: "code", label: "Code" },
  { value: "work", label: "Work" },
];

const THEME_OPTIONS: ReadonlyArray<{ value: ThemeMode; label: string }> = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

const FONT_SCALE_OPTIONS: ReadonlyArray<{ value: FontScale; label: string }> = [
  { value: "sm", label: "Small" },
  { value: "md", label: "Default" },
  { value: "lg", label: "Large" },
];

const CONTENT_WIDTH_OPTIONS: ReadonlyArray<{ value: ContentWidth; label: string }> = [
  { value: "standard", label: "Standard" },
  { value: "wide", label: "Wide" },
  { value: "full", label: "Full" },
];

const MOTION_OPTIONS: ReadonlyArray<{ value: MotionMode; label: string }> = [
  { value: "system", label: "System" },
  { value: "reduced", label: "Reduced motion" },
];

const SHORTCUTS: ReadonlyArray<{ keys: string; label: string }> = [
  { keys: "Ctrl/Cmd+K", label: "Command Palette" },
  { keys: "Ctrl/Cmd+Shift+D", label: "Toggle Dark Mode" },
  { keys: "Ctrl/Cmd+=/−/0", label: "Font scale" },
  { keys: "Ctrl/Cmd+,", label: "Settings" },
  { keys: "Ctrl/Cmd+N", label: "New Chat" },
  { keys: "Ctrl/Cmd+B", label: "Sidebar" },
  { keys: "Ctrl/Cmd+Shift+B", label: "Inspector" },
  { keys: "Ctrl/Cmd+F", label: "Find in conversation" },
];

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === "object" && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return msg;
  }
  return String(err);
}

function itemKey(item: ExternalAgentConfigMigrationItem, index: number): string {
  return `${item.itemType}::${item.cwd ?? ""}::${index}`;
}

type ExtendedMigrationDetails = NonNullable<ExternalAgentConfigMigrationItem["details"]> & {
  skills?: unknown[];
  memory?: unknown[];
};

type ExtendedDetectResponse = {
  items?: ExternalAgentConfigMigrationItem[];
  connectors?: unknown[];
};

function summarizeDetails(item: ExternalAgentConfigMigrationItem): string | null {
  const details = item.details as ExtendedMigrationDetails | null;
  if (!details) return null;
  const parts: string[] = [];
  if (Array.isArray(details.plugins) && details.plugins.length > 0) {
    const pluginCount = details.plugins.reduce(
      (sum, entry) =>
        sum + (entry && Array.isArray(entry.pluginNames) ? entry.pluginNames.length : 0),
      0,
    );
    parts.push(`${pluginCount} plugin${pluginCount === 1 ? "" : "s"}`);
  }
  if (Array.isArray(details.skills) && details.skills.length > 0) {
    parts.push(`${details.skills.length} skills`);
  }
  if (Array.isArray(details.mcpServers) && details.mcpServers.length > 0) {
    parts.push(`${details.mcpServers.length} MCP servers`);
  }
  if (Array.isArray(details.hooks) && details.hooks.length > 0) {
    parts.push(`${details.hooks.length} hooks`);
  }
  if (Array.isArray(details.subagents) && details.subagents.length > 0) {
    parts.push(`${details.subagents.length} subagents`);
  }
  if (Array.isArray(details.commands) && details.commands.length > 0) {
    parts.push(`${details.commands.length} commands`);
  }
  if (Array.isArray(details.sessions) && details.sessions.length > 0) {
    parts.push(`${details.sessions.length} sessions`);
  }
  if (Array.isArray(details.memory) && details.memory.length > 0) {
    parts.push(`${details.memory.length} memory`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function GeneralSettingsPanel({
  connected,
  cwd,
  engine,
  provider,
  externalImportStatus,
  onOpenCommandPalette,
}: GeneralSettingsPanelProps): ReactElement {
  const appearance = useSyncExternalStore(subscribeAppearance, getAppearanceSnapshot);

  const [scanning, setScanning] = useState(false);
  const [scannedOnce, setScannedOnce] = useState(false);
  const [detectedItems, setDetectedItems] = useState<ExternalAgentConfigMigrationItem[]>([]);
  const [detectedConnectorCount, setDetectedConnectorCount] = useState(0);
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(new Set());
  const [importing, setImporting] = useState(false);
  const [migrationError, setMigrationError] = useState<string | null>(null);
  const [lastImportId, setLastImportId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const scanGenRef = useRef(0);
  const importGenRef = useRef(0);
  const prevCwdRef = useRef(cwd);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scanGenRef.current += 1;
      importGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!connected) {
      scanGenRef.current += 1;
      importGenRef.current += 1;
      prevCwdRef.current = cwd;
      setDetectedItems([]);
      setDetectedConnectorCount(0);
      setSelectedKeys(new Set());
      setScannedOnce(false);
      setMigrationError(null);
      setLastImportId(null);
      setScanning(false);
      setImporting(false);
      return;
    }

    if (prevCwdRef.current !== cwd) {
      prevCwdRef.current = cwd;
      scanGenRef.current += 1;
      importGenRef.current += 1;
      setDetectedItems([]);
      setDetectedConnectorCount(0);
      setSelectedKeys(new Set());
      setScannedOnce(false);
      setMigrationError(null);
      setLastImportId(null);
      setScanning(false);
      setImporting(false);
    }
  }, [connected, cwd]);

  const handleScan = async () => {
    if (!connected || scanning || importing) return;
    const gen = ++scanGenRef.current;
    setScanning(true);
    setMigrationError(null);
    try {
      const response = await detectExternalAgentConfig({
        includeHome: true,
        cwds: cwd ? [cwd] : null,
      });
      if (!mountedRef.current || gen !== scanGenRef.current) return;
      const typedResponse = response as ExtendedDetectResponse | undefined;
      const items = Array.isArray(typedResponse?.items) ? typedResponse.items : [];
      const connectorCount = Array.isArray(typedResponse?.connectors)
        ? typedResponse.connectors.length
        : 0;
      setDetectedItems(items);
      setDetectedConnectorCount(connectorCount);
      setSelectedKeys(new Set(items.map((item, idx) => itemKey(item, idx))));
      setScannedOnce(true);
    } catch (err) {
      if (!mountedRef.current || gen !== scanGenRef.current) return;
      setMigrationError(errorMessage(err));
    } finally {
      if (mountedRef.current && gen === scanGenRef.current) {
        setScanning(false);
      }
    }
  };

  const selectedItems = useMemo(
    () => detectedItems.filter((item, idx) => selectedKeys.has(itemKey(item, idx))),
    [detectedItems, selectedKeys],
  );

  const handleImport = async () => {
    if (!connected || scanning || importing || selectedItems.length === 0) return;
    const gen = ++importGenRef.current;
    setImporting(true);
    setMigrationError(null);
    setLastImportId(null);
    try {
      const response = await importExternalAgentConfig({
        migrationItems: selectedItems,
      });
      if (!mountedRef.current || gen !== importGenRef.current) return;
      setLastImportId(response.importId);
    } catch (err) {
      if (!mountedRef.current || gen !== importGenRef.current) return;
      setMigrationError(errorMessage(err));
    } finally {
      if (mountedRef.current && gen === importGenRef.current) {
        setImporting(false);
      }
    }
  };

  const trackedImport =
    lastImportId &&
    externalImportStatus &&
    Object.hasOwn(externalImportStatus, lastImportId)
      ? (externalImportStatus[lastImportId] ?? null)
      : null;

  const failures = useMemo(() => {
    if (!trackedImport || !Array.isArray(trackedImport.results)) return [];
    const list: Array<{ message?: string; path?: string }> = [];
    for (const entry of trackedImport.results) {
      if (!entry || typeof entry !== "object" || !("failures" in entry)) continue;
      const rawFailures = (entry as { failures?: unknown }).failures;
      if (!Array.isArray(rawFailures)) continue;
      for (const item of rawFailures) {
        if (!item || typeof item !== "object") continue;
        const rec = item as {
          message?: unknown;
          path?: unknown;
          source?: unknown;
          cwd?: unknown;
        };
        list.push({
          message: typeof rec.message === "string" ? rec.message : undefined,
          path:
            typeof rec.path === "string"
              ? rec.path
              : typeof rec.source === "string"
                ? rec.source
                : typeof rec.cwd === "string"
                  ? rec.cwd
                  : undefined,
        });
      }
    }
    return list;
  }, [trackedImport]);

  return (
    <div className="settings-stack">
      <section className="settings-section">
        <div className="settings-section-header">
          <div>
            <h3 className="settings-section-title">Appearance</h3>
            <p className="muted">
              Customize interface mode, theme, typography scale, layout width, and motion.
            </p>
          </div>
          <button
            type="button"
            className="settings-btn settings-btn--secondary"
            aria-label="Reset appearance"
            onClick={() => resetAppearance()}
          >
            Reset appearance
          </button>
        </div>

        <div className="settings-control-list">
          <div className="settings-control-row">
            <div className="settings-control-row__label">
              <span className="settings-control-row__title">Interface mode</span>
              <span className="settings-control-row__hint">
                Code shows developer tools, diffs, terminal, and worktrees; Work focuses on documents and chat.
              </span>
            </div>
            <div className="settings-segmented" role="radiogroup" aria-label="Interface mode">
              {INTERFACE_MODE_OPTIONS.map((option) => {
                const checked = appearance.interfaceMode === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    className={
                      checked
                        ? "settings-segment settings-segment--active"
                        : "settings-segment"
                    }
                    onClick={() => updateAppearance({ interfaceMode: option.value })}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="settings-control-row">
            <div className="settings-control-row__label">
              <span className="settings-control-row__title">Color theme</span>
              <span className="settings-control-row__hint">
                Resolved: {appearance.resolvedTheme}
              </span>
            </div>
            <div className="settings-segmented" role="radiogroup" aria-label="Color theme">
              {THEME_OPTIONS.map((option) => {
                const checked = appearance.theme === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    className={
                      checked
                        ? "settings-segment settings-segment--active"
                        : "settings-segment"
                    }
                    onClick={() => updateAppearance({ theme: option.value })}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="settings-control-row">
            <div className="settings-control-row__label">
              <span className="settings-control-row__title">Font size</span>
            </div>
            <div className="settings-segmented" role="radiogroup" aria-label="Font size">
              {FONT_SCALE_OPTIONS.map((option) => {
                const checked = appearance.fontScale === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    className={
                      checked
                        ? "settings-segment settings-segment--active"
                        : "settings-segment"
                    }
                    onClick={() => updateAppearance({ fontScale: option.value })}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="settings-control-row">
            <div className="settings-control-row__label">
              <span className="settings-control-row__title">Conversation width</span>
            </div>
            <div
              className="settings-segmented"
              role="radiogroup"
              aria-label="Conversation width"
            >
              {CONTENT_WIDTH_OPTIONS.map((option) => {
                const checked = appearance.contentWidth === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    className={
                      checked
                        ? "settings-segment settings-segment--active"
                        : "settings-segment"
                    }
                    onClick={() => updateAppearance({ contentWidth: option.value })}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="settings-control-row">
            <div className="settings-control-row__label">
              <span className="settings-control-row__title">Motion</span>
            </div>
            <div
              className="settings-segmented"
              role="radiogroup"
              aria-label="Motion preference"
            >
              {MOTION_OPTIONS.map((option) => {
                const checked = appearance.motion === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    className={
                      checked
                        ? "settings-segment settings-segment--active"
                        : "settings-segment"
                    }
                    onClick={() => updateAppearance({ motion: option.value })}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="settings-control-row">
            <div className="settings-control-row__label">
              <span className="settings-control-row__title">Transcript history window</span>
              <span className="settings-control-row__hint">
                Maximum items rendered at once before loading older history.
              </span>
            </div>
            <div className="settings-control-row__select">
              <select
                aria-label="Transcript history window"
                value={String(appearance.transcriptWindowLimit)}
                onChange={(event) => {
                  const parsed = Number(event.target.value);
                  if (parsed === 40 || parsed === 80 || parsed === 200 || parsed === 0) {
                    updateAppearance({
                      transcriptWindowLimit: parsed as TranscriptWindowLimit,
                    });
                  }
                }}
              >
                <option value="40">40</option>
                <option value="80">80</option>
                <option value="200">200</option>
                <option value="0">All messages</option>
              </select>
            </div>
          </div>

          <div className="settings-control-row">
            <div className="settings-control-row__label">
              <span className="settings-control-row__title">Auto-compact threshold</span>
              <span className="settings-control-row__hint">
                Automatically summarize conversation history when context usage reaches this
                percentage ({100 - appearance.autoCompactPercent}% context left). Applies to
                mutable router providers and takes effect on new threads.
              </span>
            </div>
            <div className="settings-control-row__select">
              <select
                aria-label="Auto-compact threshold"
                value={String(appearance.autoCompactPercent)}
                onChange={(event) => {
                  const parsed = Number(event.target.value);
                  updateAppearance({
                    autoCompactPercent: normalizeAutoCompactPercent(parsed),
                  });
                }}
              >
                {AUTO_COMPACT_PERCENT_OPTIONS.map((pct) => (
                  <option key={pct} value={String(pct)}>
                    {pct}% ({100 - pct}% left)
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="settings-control-row">
            <div className="settings-control-row__label">
              <span className="settings-control-row__title">Keep in menu bar</span>
              <span className="settings-control-row__hint">
                Keep the app accessible from the menu bar and running in the background when all
                windows are closed.
              </span>
            </div>
            <button
              type="button"
              role="switch"
              className="settings-switch"
              aria-label="Keep in menu bar"
              aria-checked={appearance.keepInMenuBar}
              onClick={() =>
                updateAppearance({ keepInMenuBar: !appearance.keepInMenuBar })
              }
            >
              <span className="settings-switch__thumb" />
            </button>
          </div>

          <div className="settings-control-row">
            <div className="settings-control-row__label">
              <span className="settings-control-row__title">Desktop notifications</span>
              <span className="settings-control-row__hint">
                Notify when a task finishes or needs approval while Codex Desktop is in the
                background.
              </span>
            </div>
            <button
              type="button"
              role="switch"
              className="settings-switch"
              aria-label="Desktop notifications"
              aria-checked={appearance.desktopNotifications}
              onClick={() =>
                updateAppearance({
                  desktopNotifications: !appearance.desktopNotifications,
                })
              }
            >
              <span className="settings-switch__thumb" />
            </button>
          </div>
        </div>
      </section>

      <section className="settings-section settings-section--divided">
        <h3 className="settings-section-title">Workspace</h3>
        <dl className="settings-grid">
          <Field label="Working directory">
            <code>{cwd || "not started"}</code>
          </Field>
          <Field label="Engine">{connected ? "connected" : "disconnected"}</Field>
          <Field label="Platform">
            {engine ? `${engine.platformOs} (${engine.platformFamily})` : "unknown"}
          </Field>
          <Field label="Provider">
            {provider ? (
              <>
                {provider.name || provider.id}
                {provider.model ? ` · ${provider.model}` : ""}
              </>
            ) : (
              "OpenAI (default)"
            )}
          </Field>
        </dl>
      </section>

      <section className="settings-section settings-section--divided">
        <div className="settings-section-header">
          <div>
            <h3 className="settings-section-title">External agent config migration</h3>
            <p className="muted">
              Scan your home directory and active workspace for external agent instructions,
              skills, or MCP definitions to import into Codex.
            </p>
          </div>
          <button
            type="button"
            className="settings-btn settings-btn--secondary"
            disabled={!connected || scanning || importing}
            onClick={() => void handleScan()}
          >
            <Icon name="search" size={13} />
            <span>{scanning ? "Scanning…" : "Scan external configs"}</span>
          </button>
        </div>

        {migrationError && (
          <p role="alert" className="settings-error">
            {migrationError}
          </p>
        )}

        {scannedOnce && detectedItems.length === 0 && !migrationError && (
          <p className="muted">
            {detectedConnectorCount > 0
              ? `No importable configuration files were found (${detectedConnectorCount} connector${detectedConnectorCount === 1 ? "" : "s"} detected separately).`
              : "No external agent configurations were found."}
          </p>
        )}

        {detectedItems.length > 0 && (
          <div className="settings-migration">
            <div className="settings-migration__toolbar">
              <span className="muted">
                {selectedItems.length} of {detectedItems.length} selected
                {detectedConnectorCount > 0
                  ? ` · ${detectedConnectorCount} connector${detectedConnectorCount === 1 ? "" : "s"} detected`
                  : ""}
              </span>
              <div className="settings-actions">
                <button
                  type="button"
                  className="settings-link-btn"
                  disabled={!connected || scanning || importing}
                  onClick={() =>
                    setSelectedKeys(
                      new Set(detectedItems.map((item, idx) => itemKey(item, idx))),
                    )
                  }
                >
                  Select all
                </button>
                <button
                  type="button"
                  className="settings-link-btn"
                  disabled={!connected || scanning || importing}
                  onClick={() => setSelectedKeys(new Set())}
                >
                  Clear
                </button>
              </div>
            </div>

            <ul className="settings-migration__list" aria-label="Detected external configurations">
              {detectedItems.map((item, idx) => {
                const key = itemKey(item, idx);
                const checked = selectedKeys.has(key);
                const isWorkspace = Boolean(item.cwd && item.cwd.trim());
                const detailSummary = summarizeDetails(item);
                return (
                  <li key={key} className="settings-migration__item">
                    <label className="settings-migration__row">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!connected || scanning || importing}
                        onChange={(event) => {
                          setSelectedKeys((prev) => {
                            const next = new Set(prev);
                            if (event.target.checked) next.add(key);
                            else next.delete(key);
                            return next;
                          });
                        }}
                      />
                      <span className="settings-migration__body">
                        <span className="settings-migration__head">
                          <code>{item.itemType}</code>
                          <span
                            className="settings-badge"
                            title={item.cwd ?? "Home directory"}
                          >
                            {isWorkspace ? "Workspace" : "Home"}
                          </span>
                        </span>
                        <span className="settings-migration__desc">{item.description}</span>
                        {detailSummary && (
                          <span className="settings-migration__meta">{detailSummary}</span>
                        )}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>

            <div className="settings-actions">
              <button
                type="button"
                className="settings-btn settings-btn--primary"
                disabled={!connected || scanning || importing || selectedItems.length === 0}
                onClick={() => void handleImport()}
              >
                {importing ? "Importing…" : "Import selected"}
              </button>
            </div>
          </div>
        )}

        {(lastImportId || trackedImport) && (
          <div className="settings-status-wrap">
            <p role="status" className="settings-status">
              <span>
                Import <code>{lastImportId}</code>:{" "}
                {trackedImport?.status === "completed" ? "Completed" : "In progress…"}
              </span>
              {(() => {
                if (!trackedImport || !Array.isArray(trackedImport.results)) return "";
                let succeeded = 0;
                let failed = 0;
                let hasNestedCounts = false;
                for (const entry of trackedImport.results) {
                  if (!entry || typeof entry !== "object") continue;
                  const rec = entry as { successes?: unknown; failures?: unknown };
                  if (Array.isArray(rec.successes)) {
                    succeeded += rec.successes.length;
                    hasNestedCounts = true;
                  }
                  if (Array.isArray(rec.failures)) {
                    failed += rec.failures.length;
                    hasNestedCounts = true;
                  }
                }
                const total = hasNestedCounts ? succeeded + failed : trackedImport.results.length;
                if (hasNestedCounts && failed > 0) {
                  return ` (${succeeded} succeeded, ${failed} failed)`;
                }
                return ` (${total} item${total === 1 ? "" : "s"})`;
              })()}
            </p>
            {trackedImport?.status === "completed" && failures.length > 0 && (
              <div role="alert" className="settings-error">
                {failures.map((f, i) => (
                  <div key={i}>{f.message || f.path || "Import failure"}</div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      <section className="settings-section settings-section--divided">
        <div className="settings-section-header">
          <div>
            <h3 className="settings-section-title">Shortcuts &amp; navigation</h3>
            <p className="muted">Keyboard shortcuts across the desktop shell.</p>
          </div>
          <button
            type="button"
            className="settings-btn settings-btn--secondary"
            disabled={!onOpenCommandPalette}
            onClick={() => onOpenCommandPalette?.()}
          >
            Open Command Palette
          </button>
        </div>

        <table className="config-table settings-shortcuts-table">
          <thead>
            <tr>
              <th scope="col">Shortcut</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            {SHORTCUTS.map((entry) => (
              <tr key={entry.keys}>
                <th scope="row">
                  <kbd className="settings-kbd">{entry.keys}</kbd>
                </th>
                <td>{entry.label}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
