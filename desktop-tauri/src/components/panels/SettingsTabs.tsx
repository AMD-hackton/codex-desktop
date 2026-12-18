import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { getAppearanceSnapshot, subscribeAppearance } from "../../lib/appearance";
import { Icon } from "../icons";
import type { IconName } from "../icons";

export interface SettingsTabsProps {
  general: ReactNode;
  model: ReactNode;
  permissions: ReactNode;
  account: ReactNode;
  config: ReactNode;
  experimental: ReactNode;
  about: ReactNode;
  plugins: ReactNode;
  webTools: ReactNode;
  computerUse: ReactNode;
  /** Controlled active tab; when omitted, internal state follows defaultTab/tabRequestKey. */
  activeTab?: SettingsTabKey;
  /** Tab to reveal when the dialog opens (e.g. the Help -> About menu item). */
  defaultTab?: SettingsTabKey;
  /** Monotonic counter from the parent so reopening the same default tab still resets active tab. */
  tabRequestKey?: number;
  onTabChange?: (tab: SettingsTabKey) => void;
}

export type SettingsTabKey =
  | "general"
  | "model"
  | "permissions"
  | "account"
  | "config"
  | "experimental"
  | "about"
  | "plugins"
  | "web-tools"
  | "computer-use";

interface TabEntry {
  key: SettingsTabKey;
  label: string;
  icon: IconName;
}

interface TabGroup {
  title: string;
  tabs: ReadonlyArray<TabEntry>;
}

const TAB_GROUPS: ReadonlyArray<TabGroup> = [
  {
    title: "Account",
    tabs: [{ key: "account", label: "Account", icon: "user" }],
  },
  {
    title: "App",
    tabs: [
      { key: "general", label: "General", icon: "sliders" },
      { key: "model", label: "Model", icon: "sparkle" },
      { key: "permissions", label: "Permissions", icon: "shield" },
      { key: "config", label: "Config", icon: "code" },
      { key: "experimental", label: "Experimental", icon: "flask" },
      { key: "about", label: "About", icon: "info" },
    ],
  },
  {
    title: "Integrations",
    tabs: [
      { key: "plugins", label: "Plugins", icon: "plug" },
      { key: "web-tools", label: "Web tools", icon: "globe" },
      { key: "computer-use", label: "Computer use", icon: "cursor" },
    ],
  },
];

const WORK_HIDDEN_TABS = new Set<SettingsTabKey>(["config", "experimental"]);

function isHiddenInWorkMode(tab: SettingsTabKey): boolean {
  return WORK_HIDDEN_TABS.has(tab);
}

export function SettingsTabs({
  general,
  model,
  permissions,
  account,
  config,
  experimental,
  about,
  plugins,
  webTools,
  computerUse,
  activeTab,
  defaultTab = "general",
  tabRequestKey,
  onTabChange,
}: SettingsTabsProps) {
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const isWorkMode = appearance.interfaceMode === "work";

  const [internalActive, setInternalActive] = useState<SettingsTabKey>(() =>
    isWorkMode && isHiddenInWorkMode(defaultTab) ? "general" : defaultTab,
  );
  const isControlled = activeTab !== undefined;
  const rawActive = isControlled ? activeTab : internalActive;
  const active: SettingsTabKey =
    isWorkMode && isHiddenInWorkMode(rawActive) ? "general" : rawActive;
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const onTabChangeRef = useRef(onTabChange);
  onTabChangeRef.current = onTabChange;

  const visibleGroups = useMemo(
    () =>
      isWorkMode
        ? TAB_GROUPS.map((group) => ({
            ...group,
            tabs: group.tabs.filter((tab) => !isHiddenInWorkMode(tab.key)),
          })).filter((group) => group.tabs.length > 0)
        : TAB_GROUPS,
    [isWorkMode],
  );

  const visibleTabs = useMemo(
    () => visibleGroups.flatMap((group) => group.tabs),
    [visibleGroups],
  );

  const visibleTabIndex = useMemo(
    () => new Map<SettingsTabKey, number>(visibleTabs.map((tab, index) => [tab.key, index])),
    [visibleTabs],
  );

  const selectTab = (nextTab: SettingsTabKey) => {
    const resolvedTab = isWorkMode && isHiddenInWorkMode(nextTab) ? "general" : nextTab;
    if (!isControlled) {
      setInternalActive(resolvedTab);
    }
    onTabChange?.(resolvedTab);
  };

  // In uncontrolled mode, a menu item can ask for a specific tab while the
  // dialog is already open, so follow the prop instead of only reading it once at mount.
  useEffect(() => {
    if (isControlled) return;
    const nextTab = isWorkMode && isHiddenInWorkMode(defaultTab) ? "general" : defaultTab;
    setInternalActive(nextTab);
    onTabChangeRef.current?.(nextTab);
  }, [isControlled, defaultTab, tabRequestKey, isWorkMode]);

  useEffect(() => {
    if (isWorkMode && isHiddenInWorkMode(rawActive)) {
      if (!isControlled) {
        setInternalActive("general");
      }
      onTabChangeRef.current?.("general");
    }
  }, [isWorkMode, rawActive, isControlled]);

  const panels: Record<SettingsTabKey, ReactNode> = {
    general,
    model,
    permissions,
    account,
    config,
    experimental,
    about,
    plugins,
    "web-tools": webTools,
    "computer-use": computerUse,
  };

  const onKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    if (visibleTabs.length === 0) return;
    const last = visibleTabs.length - 1;
    let next: number;
    switch (event.key) {
      // The rail is vertical, so Up/Down drive it; Left/Right stay as aliases.
      case "ArrowDown":
      case "ArrowRight":
        next = (index + 1) % visibleTabs.length;
        break;
      case "ArrowUp":
      case "ArrowLeft":
        next = (index - 1 + visibleTabs.length) % visibleTabs.length;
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
    const nextTab = visibleTabs[next];
    if (!nextTab) return;
    selectTab(nextTab.key);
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
        {visibleGroups.map((group) => (
          <div key={group.title} role="none" className="settings-tab-group">
            <div className="settings-tab-group__label" aria-hidden="true">
              {group.title}
            </div>
            {group.tabs.map((tab) => {
              const index = visibleTabIndex.get(tab.key) ?? 0;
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
                  onClick={() => selectTab(tab.key)}
                  onKeyDown={(event) => onKeyDown(index, event)}
                >
                  <Icon name={tab.icon} size={15} />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        ))}
      </div>

      {/* Every visible panel stays mounted so switching tabs does not destroy
          form drafts, scroll position, or uncontrolled inputs. */}
      {visibleTabs.map((tab) => (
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
