import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import {
  buildSections,
  matchesQuery,
  pluginBlurb,
  pluginTitle,
  type PluginEntry,
} from "../../lib/plugins";
import { store } from "../../store/appStore";
import { Icon } from "../icons";
import { AddMarketplaceDialog } from "./AddMarketplaceDialog";
import { PluginDetailView } from "./PluginDetailView";
import { PluginLogo } from "./PluginLogo";
import { PluginMenu } from "./PluginMenu";
import { SkillsTab } from "./SkillsTab";
import { usePlugins, type PluginsData } from "./usePlugins";
import "./plugins.css";

export interface PluginsPageProps {
  cwd: string;
  /** Leave the page and return to the chat. */
  onExit(): void;
  /** Puts a prompt into the chat composer and returns to the chat. */
  onTryPrompt(prompt: string): void;
}

type Tab = "plugins" | "skills";
type InstallFilter = "all" | "installed" | "available";

interface PluginRowProps {
  entry: PluginEntry;
  data: PluginsData;
  onOpen(): void;
}

function PluginRow({ entry, data, onOpen }: PluginRowProps): ReactElement {
  const { summary } = entry;
  const title = pluginTitle(summary);
  const busy = data.busy.has(entry.key);
  return (
    <li className="plugin-row">
      <button type="button" className="plugin-row__open" aria-label={title} onClick={onOpen}>
        <PluginLogo summary={summary} size={40} />
        <span className="plugin-row__text">
          <span className="plugin-row__name">{title}</span>
          <span className="plugin-row__desc">{pluginBlurb(summary)}</span>
        </span>
      </button>
      {summary.installed ? (
        <PluginMenu
          label={`Actions for ${title}`}
          trigger={<Icon name="more" size={16} />}
          items={[
            { id: "details", label: "View details", onSelect: onOpen },
            {
              id: "uninstall",
              label: "Uninstall",
              danger: true,
              disabled: busy,
              onSelect: () => void data.uninstall(entry),
            },
          ]}
          disabled={busy}
        />
      ) : (
        <button
          type="button"
          className="plugins-icon-button plugins-icon-button--add"
          aria-label={busy ? `Installing ${title}` : `Install ${title}`}
          title={`Install ${title}`}
          disabled={busy || summary.availability !== "AVAILABLE"}
          onClick={() => void data.install(entry)}
        >
          {busy ? <span className="plugins-spinner" aria-hidden="true" /> : <Icon name="plus" size={16} />}
        </button>
      )}
    </li>
  );
}

export function PluginsPage({ cwd, onExit, onTryPrompt }: PluginsPageProps): ReactElement {
  const storeRevision = useSyncExternalStore(store.subscribeShell, store.getShellSnapshot);
  void storeRevision;
  const codexHome = store.engine?.codexHome ?? null;

  const data = usePlugins(cwd);
  const [tab, setTab] = useState<Tab>("plugins");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<InstallFilter>("all");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [installSkillOpen, setInstallSkillOpen] = useState(false);
  const [skillsNonce, setSkillsNonce] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);

  const selected = selectedKey ? data.entries.find((entry) => entry.key === selectedKey) ?? null : null;

  // Esc: detail -> list, list -> chat. Menus and dialogs consume their own Esc.
  const stateRef = useRef({ selectedKey, query, addOpen, installSkillOpen });
  stateRef.current = { selectedKey, query, addOpen, installSkillOpen };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector("dialog[open]")) return;
      const current = stateRef.current;
      if (current.selectedKey) {
        event.preventDefault();
        setSelectedKey(null);
      } else if (current.query) {
        event.preventDefault();
        setQuery("");
      } else {
        event.preventDefault();
        onExit();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onExit]);

  const filtered = useMemo(() => {
    return data.visible.filter((entry) => {
      if (filter === "installed" && !entry.summary.installed) return false;
      if (filter === "available" && entry.summary.installed) return false;
      return matchesQuery(entry, query);
    });
  }, [data.visible, filter, query]);

  const searching = query.trim().length > 0 || filter !== "all";
  const sections = useMemo(
    () =>
      searching
        ? filtered.length > 0
          ? [{ id: "results", title: "Results", entries: filtered }]
          : []
        : buildSections(filtered, data.featuredIds),
    [searching, filtered, data.featuredIds],
  );

  const refresh = () => {
    void data.refresh();
    setSkillsNonce((n) => n + 1);
  };

  if (selected) {
    return (
      <div className="plugins-page">
        <div className="plugins-scroll">
          <PluginDetailView
            entry={selected}
            data={data}
            onBack={() => setSelectedKey(null)}
            onTryPrompt={onTryPrompt}
          />
        </div>
      </div>
    );
  }

  const waiting = data.loading || (data.classifying && data.visible.length === 0);

  return (
    <div className="plugins-page">
      <div className="plugins-scroll">
        <header className="plugins-header">
          <h1 className="plugins-title">Plugins</h1>
          <label className="plugins-search">
            <Icon name="search" size={15} />
            <input
              ref={searchRef}
              type="search"
              role="searchbox"
              aria-label={tab === "plugins" ? "Search plugins" : "Search skills"}
              placeholder={tab === "plugins" ? "Search plugins" : "Search skills"}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <button
            type="button"
            className="plugins-icon-button"
            aria-label="Refresh plugins"
            title="Refresh plugins"
            disabled={data.loading}
            onClick={refresh}
          >
            <Icon name="refresh" size={16} />
          </button>
          <PluginMenu
            label="Add"
            triggerClassName="plugins-button"
            trigger={
              <>
                <Icon name="plus" size={14} />
                <span>Add</span>
                <Icon name="chevron-down" size={12} />
              </>
            }
            items={[
              { id: "marketplace", label: "Add marketplace…", onSelect: () => setAddOpen(true) },
              {
                id: "install-skill",
                label: "Install skill from GitHub…",
                onSelect: () => {
                  if (tab !== "skills") {
                    setTab("skills");
                    setQuery("");
                  }
                  setInstallSkillOpen(true);
                },
              },
            ]}
          />
        </header>

        <div className="plugins-toolbar">
          <div className="plugins-tabs" role="tablist" aria-label="Plugins and skills">
            {(["plugins", "skills"] as const).map((id) => (
              <button
                key={id}
                type="button"
                role="tab"
                id={`plugins-tab-${id}`}
                aria-selected={tab === id}
                aria-controls="plugins-tabpanel"
                className="plugins-tab"
                onClick={() => {
                  setTab(id);
                  setQuery("");
                }}
              >
                {id === "plugins" ? "Plugins" : "Skills"}
              </button>
            ))}
          </div>
          {tab === "plugins" && (
            <PluginMenu
              label="Filter plugins"
              radio
              trigger={<Icon name="filter" size={16} />}
              items={(
                [
                  ["all", "All plugins"],
                  ["installed", "Installed"],
                  ["available", "Not installed"],
                ] as const
              ).map(([id, label]) => ({
                id,
                label,
                checked: filter === id,
                onSelect: () => setFilter(id),
              }))}
            />
          )}
        </div>

        <div
          id="plugins-tabpanel"
          role="tabpanel"
          aria-labelledby={`plugins-tab-${tab}`}
          className="plugins-panel"
        >
          {tab === "skills" ? (
            <SkillsTab
              query={query}
              cwd={cwd}
              refreshNonce={skillsNonce}
              codexHome={codexHome}
              onTryPrompt={onTryPrompt}
              installOpen={installSkillOpen}
              onInstallOpenChange={setInstallSkillOpen}
            />
          ) : data.error ? (
            <div className="plugins-state plugins-state--error" role="alert">
              <p>{data.error}</p>
              <button type="button" className="plugins-button" onClick={refresh}>
                Retry
              </button>
            </div>
          ) : waiting ? (
            <p className="plugins-muted plugins-state">Loading plugins…</p>
          ) : (
            <>
              {data.loadErrors.length > 0 && (
                <p className="plugins-notice" role="status">
                  Some marketplaces could not be loaded: {data.loadErrors.map((e) => e.message).join("; ")}
                </p>
              )}
              {sections.length === 0 ? (
                <div className="plugins-empty">
                  <Icon name="plug" size={22} />
                  <p className="plugins-empty__title">
                    {searching ? "No matching plugins" : "No plugins available"}
                  </p>
                  <p className="plugins-muted">
                    {searching
                      ? "Try a different search or filter."
                      : "Add a marketplace to browse plugins."}
                  </p>
                </div>
              ) : (
                sections.map((section) => (
                  <section key={section.id} className="plugins-section" aria-labelledby={`plugins-sec-${section.id}`}>
                    <h2 id={`plugins-sec-${section.id}`} className="plugins-section__title">
                      {section.title}
                    </h2>
                    <ul className="plugins-grid">
                      {section.entries.map((entry) => (
                        <PluginRow
                          key={entry.key}
                          entry={entry}
                          data={data}
                          onOpen={() => setSelectedKey(entry.key)}
                        />
                      ))}
                    </ul>
                  </section>
                ))
              )}
            </>
          )}
        </div>
      </div>

      <AddMarketplaceDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onAdded={() => {
          setAddOpen(false);
          void data.refresh();
        }}
      />
    </div>
  );
}
