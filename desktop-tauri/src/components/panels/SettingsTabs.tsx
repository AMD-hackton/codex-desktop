import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";

export interface SettingsTabsProps {
  general: ReactNode;
  model: ReactNode;
  permissions: ReactNode;
  account: ReactNode;
  config: ReactNode;
  experimental: ReactNode;
  about: ReactNode;
  /** Tab to reveal when the dialog opens (e.g. the Help -> About menu item). */
  defaultTab?: SettingsTabKey;
  /** Monotonic counter from the parent so reopening the same default tab still resets active tab. */
  tabRequestKey?: number;
}

export type SettingsTabKey =
  | "general"
  | "model"
  | "permissions"
  | "account"
  | "config"
  | "experimental"
  | "about";

const TABS: ReadonlyArray<{ key: SettingsTabKey; label: string }> = [
  { key: "general", label: "General" },
  { key: "model", label: "Model" },
  { key: "permissions", label: "Permissions" },
  { key: "account", label: "Account" },
  { key: "config", label: "Config" },
  { key: "experimental", label: "Experimental" },
  { key: "about", label: "About" },
];

export function SettingsTabs({
  general,
  model,
  permissions,
  account,
  config,
  experimental,
  about,
  defaultTab = "general",
  tabRequestKey,
}: SettingsTabsProps) {
  const [active, setActive] = useState<SettingsTabKey>(defaultTab);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // A menu item can ask for a specific tab while the dialog is already open, so
  // follow the prop instead of only reading it once at mount.
  useEffect(() => {
    setActive(defaultTab);
  }, [defaultTab, tabRequestKey]);

  const panels: Record<SettingsTabKey, ReactNode> = {
    general,
    model,
    permissions,
    account,
    config,
    experimental,
    about,
  };

  const onKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    const last = TABS.length - 1;
    let next: number;
    switch (event.key) {
      // The rail is vertical, so Up/Down drive it; Left/Right stay as aliases.
      case "ArrowDown":
      case "ArrowRight":
        next = (index + 1) % TABS.length;
        break;
      case "ArrowUp":
      case "ArrowLeft":
        next = (index - 1 + TABS.length) % TABS.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = last;
        break;
      default:
        return;
    }

    event.preventDefault();
    setActive(TABS[next].key);
    tabRefs.current[next]?.focus();
  };

  return (
    <div className="settings-tabs">
      <div
        className="settings-tablist"
        role="tablist"
        aria-label="Settings"
        aria-orientation="vertical"
      >
        {TABS.map((tab, index) => {
          const selected = tab.key === active;
          return (
            <button
              key={tab.key}
              ref={(node) => {
                tabRefs.current[index] = node;
              }}
              type="button"
              role="tab"
              id={`settings-tab-${tab.key}`}
              aria-selected={selected}
              aria-controls={`settings-panel-${tab.key}`}
              tabIndex={selected ? 0 : -1}
              className={selected ? "settings-tab settings-tab-active" : "settings-tab"}
              onClick={() => setActive(tab.key)}
              onKeyDown={(event) => onKeyDown(index, event)}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Every panel stays mounted so switching tabs does not destroy form
          drafts, scroll position, or uncontrolled inputs. */}
      {TABS.map((tab) => (
        <div
          key={tab.key}
          className="settings-panel"
          role="tabpanel"
          id={`settings-panel-${tab.key}`}
          aria-labelledby={`settings-tab-${tab.key}`}
          tabIndex={0}
          hidden={tab.key !== active}
        >
          {panels[tab.key]}
        </div>
      ))}
    </div>
  );
}
