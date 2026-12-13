import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { ConfigReadResponse } from "../lib/protocol/v2/ConfigReadResponse";
import type { Model } from "../lib/protocol/v2/Model";
import type { PermissionProfileSummary } from "../lib/protocol/v2/PermissionProfileSummary";
import type { EngineProvider } from "../lib/rpc";
import { readConfig } from "../lib/api/config";
import { reasoningEffortsFor } from "../lib/api/models";
import type { EngineInfo } from "../store/appStore";
import { Icon } from "./icons";
import { ModelPicker } from "./panels/ModelPicker";
import { AccountPanel } from "./panels/AccountPanel";
import { PermissionPicker } from "./panels/PermissionPicker";
import { SettingsTabs } from "./panels/SettingsTabs";
import type { SettingsTabKey } from "./panels/SettingsTabs";
import { SettingsPluginsPanel } from "./plugins/SettingsPluginsPanel";
import { SettingsWebToolsPanel } from "./web-tools/SettingsWebToolsPanel";
import { SettingsComputerUsePanel } from "./computer-use/SettingsComputerUsePanel";
import "./settings.css";

export type SettingsDialogProps = {
  open: boolean;
  onClose(): void;
  connected: boolean;
  cwd: string;
  engine: EngineInfo | null;
  models: Model[];
  model: string | null;
  effort: string | null;
  onSelectModel(id: string): void;
  onSelectEffort(effort: string | null): void;
  profiles: PermissionProfileSummary[];
  permissionProfile: string | null;
  onSelectPermission(id: string): void;
  provider: EngineProvider | null;
  /** Tab to reveal on open (Help -> About asks for the About panel). */
  initialTab?: SettingsTabKey;
  tabRequestKey?: number;
  onBrowsePlugins?: () => void;
  onTryPluginPrompt?: (prompt: string) => void;
};

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    return JSON.stringify(value, (_key, inner) =>
      typeof inner === "bigint" ? inner.toString() : inner,
    );
  } catch {
    return String(value);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

export function SettingsDialog({
  open,
  onClose,
  connected,
  cwd,
  engine,
  models,
  model,
  effort,
  onSelectModel,
  onSelectEffort,
  profiles,
  permissionProfile,
  onSelectPermission,
  provider,
  initialTab,
  tabRequestKey,
  onBrowsePlugins,
  onTryPluginPrompt,
}: SettingsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [activeTab, setActiveTab] = useState<SettingsTabKey>(initialTab ?? "general");
  const [prevSync, setPrevSync] = useState({ initialTab, tabRequestKey });
  if (prevSync.initialTab !== initialTab || prevSync.tabRequestKey !== tabRequestKey) {
    setPrevSync({ initialTab, tabRequestKey });
    setActiveTab(initialTab ?? "general");
  }
  const [config, setConfig] = useState<ConfigReadResponse | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [configLoading, setConfigLoading] = useState(false);

  // Native <dialog> gives focus trapping, Escape handling and a top-layer
  // backdrop without a dependency.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    if (!open || !connected) return;
    let cancelled = false;
    setConfigLoading(true);
    setConfigError(null);
    readConfig({ cwd: cwd || null, includeLayers: false })
      .then((response) => {
        if (!cancelled) setConfig(response);
      })
      .catch((err: unknown) => {
        if (!cancelled) setConfigError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setConfigLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, connected, cwd]);

  const selectedModel = models.find((entry) => entry.id === model) ?? null;
  const efforts = selectedModel ? reasoningEffortsFor(selectedModel) : [];
  const configEntries = config
    ? Object.entries(config.config).filter(([, value]) => value !== null && value !== undefined)
    : [];

  return (
    <dialog
      ref={dialogRef}
      className="settings-dialog"
      aria-labelledby="settings-title"
      onClose={onClose}
      onCancel={(event) => {
        // One close path: tell React, and let the [open] effect close the
        // element so the two never disagree.
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        // A click on the backdrop targets the dialog element itself; the inner
        // shell fills the dialog so content clicks never match.
        if (event.target === dialogRef.current) onClose();
      }}
    >
      <div className="settings-shell">
        <header className="settings-header">
          <h2 id="settings-title" className="settings-title">
            Settings
          </h2>
          <button
            type="button"
            className="settings-close"
            onClick={onClose}
            aria-label="Close settings"
            title="Close settings"
          >
            <Icon name="x" size={16} />
          </button>
        </header>

        <div className="settings-body">
          <SettingsTabs
            activeTab={activeTab}
            onTabChange={setActiveTab}
            general={
              <div className="settings-section">
                <h3 className="settings-section-title">Workspace</h3>
                <dl className="settings-grid">
                  <Field label="Working directory">
                    <code>{cwd || "not started"}</code>
                  </Field>
                  <Field label="Engine">
                    {connected ? "connected" : "disconnected"}
                  </Field>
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
              </div>
            }
            model={
              <div className="settings-section">
                <h3 className="settings-section-title">
                  {provider ? "Provider model" : "Model and reasoning"}
                </h3>
                {provider ? (
                  <>
                    <p className="muted">
                      This build runs against the external provider{" "}
                      <code>{provider.name || provider.id}</code>. Pick the
                      model in the composer; the list comes from the router
                      itself, not the OpenAI catalogue.
                    </p>
                    <dl className="settings-grid">
                      <Field label="Model">
                        <code>{model ?? provider.model ?? "provider default"}</code>
                      </Field>
                      <Field label="Reasoning effort">
                        <code>{effort ?? "default"}</code>
                      </Field>
                    </dl>
                  </>
                ) : (
                  <>
                    <p className="muted">
                      Changes apply to subsequent turns of this thread.
                    </p>
                    <ModelPicker
                      models={models.map((entry) => ({
                        id: entry.id,
                        label: entry.displayName || entry.model || entry.id,
                        description: entry.description || undefined,
                      }))}
                      selectedModel={model}
                      effort={effort}
                      efforts={efforts}
                      onSelectModel={onSelectModel}
                      onSelectEffort={onSelectEffort}
                      disabled={!connected}
                    />
                  </>
                )}
              </div>
            }
            permissions={
              <div className="settings-section">
                <h3 className="settings-section-title">Access profiles</h3>
                <p className="muted">
                  Named profiles come from the engine and can be restricted by
                  managed requirements.
                </p>
                <PermissionPicker
                  profiles={profiles
                    .filter((profile) => profile.allowed)
                    .map((profile) => ({
                      id: profile.id,
                      label: profile.id,
                      description: profile.description ?? undefined,
                    }))}
                  selectedId={permissionProfile}
                  onSelect={onSelectPermission}
                  disabled={!connected}
                />
                <ul className="profile-list">
                  {profiles.map((profile) => (
                    <li key={profile.id} className="profile-item">
                      <code>{profile.id}</code>
                      <span className="muted">
                        {profile.description ?? "No description"}
                        {profile.allowed ? "" : " · blocked by requirements"}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            }
            account={<AccountPanel open={open} />}
            config={
              <div className="settings-section">
                <h3 className="settings-section-title">Effective configuration</h3>
                {!connected && (
                  <p className="muted">Connect to the engine to read config.</p>
                )}
                {connected && (configLoading || (!config && !configError)) && (
                  <p className="muted">Reading config…</p>
                )}
                {configError && (
                  <p role="alert" className="settings-error">
                    {configError}
                  </p>
                )}
                {config && !configLoading && configEntries.length === 0 && (
                  <p className="muted">No config values are set.</p>
                )}
                {configEntries.length > 0 && (
                  <table className="config-table">
                    <thead>
                      <tr>
                        <th scope="col">Key</th>
                        <th scope="col">Effective value</th>
                      </tr>
                    </thead>
                    <tbody>
                      {configEntries.map(([key, value]) => (
                        <tr key={key}>
                          <th scope="row">{key}</th>
                          <td>{formatValue(value)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                <p className="muted">
                  Read-only in this build: edit <code>config.toml</code> directly.
                </p>
              </div>
            }
            experimental={
              <div className="settings-section">
                <h3 className="settings-section-title">Experimental features</h3>
                <p className="muted">
                  No experimental toggles are exposed in this build. The engine
                  still honours <code>experimental_*</code> keys in your config.
                </p>
              </div>
            }
            about={
              <div className="settings-section">
                <h3 className="settings-section-title">Build information</h3>
                <dl className="settings-grid">
                  <Field label="Codex Desktop">MVP — core chat</Field>
                  <Field label="Engine">
                    {engine?.userAgent || "not connected"}
                  </Field>
                  <Field label="CODEX_HOME">
                    {engine?.codexHome || "unknown"}
                  </Field>
                  <Field label="Binary resolution">
                    <code>CODEX_BIN</code> if set, otherwise <code>codex</code> on{" "}
                    <code>PATH</code>.
                  </Field>
                  <Field label="Provider source">
                    {provider ? (
                      <>
                        <code>$CODEX_HOME/desktop-provider.json</code> or{" "}
                        <code>CODEX_DESKTOP_*</code> environment variables
                      </>
                    ) : (
                      "built-in OpenAI backend"
                    )}
                  </Field>
                </dl>
              </div>
            }
            plugins={
              <SettingsPluginsPanel
                open={open}
                active={activeTab === "plugins"}
                cwd={cwd}
                connected={connected}
                onBrowseDirectory={() => onBrowsePlugins?.()}
                onTryPrompt={(prompt) => onTryPluginPrompt?.(prompt)}
              />
            }
            webTools={
              <SettingsWebToolsPanel
                open={open}
                active={activeTab === "web-tools"}
                connected={connected}
                codexHome={engine?.codexHome ?? null}
                hasProvider={Boolean(provider)}
                providerName={provider?.name || provider?.id || null}
              />
            }
            computerUse={
              <SettingsComputerUsePanel
                open={open}
                active={activeTab === "computer-use"}
                connected={connected}
                codexHome={engine?.codexHome ?? null}
                platformOs={engine?.platformOs ?? null}
              />
            }
          />
        </div>
      </div>
    </dialog>
  );
}
