import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import {
  getAppearanceSnapshot,
  subscribeAppearance,
  type InterfaceMode,
} from "../../lib/appearance";
import { Icon } from "../icons";
import {
  RailMoreMenu,
  type RailMoreActions,
  type RailMoreMenuAnchor,
} from "./RailMoreMenu";
import "./icon-rail.css";

export type RailSectionId =
  | "chat"
  | "plugins"
  | "tasks"
  | "history"
  | "worktrees"
  | "apps";

export type RailView = RailSectionId;

export type IconRailUpdateStatus =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "downloaded"
  | "installing"
  | "error";

export type IconRailProps = {
  active?: RailSectionId | "agent" | "projects" | null;
  splitOpen?: boolean;
  tasksBadgeCount?: number;
  moreMenuActions?: RailMoreActions | null;
  moreActions?: RailMoreActions | null;
  onNewChat?(): void;
  onSelect?(id: RailSectionId): void;
  onToggleSplit?(): void;
  onOpenSettings(): void;
  onOpenAutoUpdate?(): void;
  updateAvailable?: boolean;
  updateStatus?: IconRailUpdateStatus;
  updateVersion?: string | null;
  badgeCount?: number;
  initials?: string;
  interfaceMode?: InterfaceMode;
};

const MORE_MENU_ID = "icon-rail-more-menu";

function normaliseCount(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

function normaliseInitials(value: string | undefined): string {
  const text = typeof value === "string" ? value.trim().slice(0, 2).toUpperCase() : "";
  return text.length > 0 ? text : "AS";
}

export function IconRail({
  active = null,
  splitOpen = false,
  tasksBadgeCount = 0,
  moreMenuActions = null,
  moreActions = null,
  onNewChat,
  onSelect,
  onToggleSplit,
  onOpenSettings,
  onOpenAutoUpdate,
  updateAvailable,
  updateStatus = "idle",
  updateVersion = null,
  badgeCount = 0,
  initials = "AS",
  interfaceMode,
}: IconRailProps): ReactElement {
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const resolvedInterfaceMode = interfaceMode ?? appearance.interfaceMode;
  const isWorkMode = resolvedInterfaceMode === "work";
  const unread = normaliseCount(badgeCount);
  const badgeText = unread > 99 ? "99+" : String(unread);
  const runningTasks = normaliseCount(tasksBadgeCount);
  const tasksBadgeText = runningTasks > 99 ? "99+" : String(runningTasks);
  const avatarText = normaliseInitials(initials);
  const chatSelected = active === "chat";

  const resolvedMoreActions = moreMenuActions ?? moreActions ?? null;
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const [moreState, setMoreState] = useState<{
    anchor: RailMoreMenuAnchor;
    initialFocus: "first" | "last";
  } | null>(null);

  useEffect(() => {
    if (!resolvedMoreActions && moreState !== null) {
      setMoreState(null);
    }
  }, [resolvedMoreActions, moreState]);

  const moreOpen = moreState !== null && resolvedMoreActions !== null;

  const openMoreMenu = (initialFocus: "first" | "last" = "first") => {
    if (!resolvedMoreActions) return;
    const rect = moreButtonRef.current?.getBoundingClientRect();
    if (!rect) return;
    setMoreState({
      anchor: {
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        left: rect.left,
      },
      initialFocus,
    });
  };

  return (
    <nav className="icon-rail" aria-label="Primary">
      <div className="icon-rail__group">
        <button
          type="button"
          className="icon-rail__btn"
          aria-label={unread > 0 ? `Chats, ${unread} unread` : "Chats"}
          title="Chats"
          aria-current={chatSelected ? "page" : undefined}
          onClick={() => (onSelect ? onSelect("chat") : onNewChat?.())}
        >
          <Icon name={chatSelected ? "home-filled" : "home"} size={18} />
          {unread > 0 ? (
            <span className="icon-rail__badge" aria-hidden="true">
              {badgeText}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          className="icon-rail__btn"
          aria-label="Workspace files"
          title="Workspace files"
          aria-pressed={onToggleSplit ? Boolean(splitOpen) : undefined}
          disabled={!onToggleSplit}
          onClick={onToggleSplit}
        >
          <Icon name="pages" size={18} />
        </button>

        <button
          type="button"
          className="icon-rail__btn"
          aria-label="Plugins"
          title="Plugins"
          aria-current={active === "plugins" ? "page" : undefined}
          disabled={!onSelect}
          onClick={() => onSelect?.("plugins")}
        >
          <Icon name="plug" size={18} />
        </button>

        <button
          type="button"
          className="icon-rail__btn"
          aria-label="Tasks"
          title="Tasks"
          aria-current={active === "tasks" ? "page" : undefined}
          disabled={!onSelect}
          onClick={() => onSelect?.("tasks")}
        >
          <Icon name="calendar-check" size={18} />
          {runningTasks > 0 ? (
            <span
              className="icon-rail__badge icon-rail__badge--tasks"
              aria-hidden="true"
            >
              {tasksBadgeText}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          className="icon-rail__btn"
          aria-label="History"
          title="History"
          aria-current={active === "history" ? "page" : undefined}
          disabled={!onSelect}
          onClick={() => onSelect?.("history")}
        >
          <Icon name="history-cycle" size={18} />
        </button>

        <button
          ref={moreButtonRef}
          type="button"
          className="icon-rail__btn"
          aria-label="More"
          title="More"
          aria-haspopup="menu"
          aria-expanded={moreOpen}
          aria-controls={moreOpen ? MORE_MENU_ID : undefined}
          disabled={!resolvedMoreActions}
          onClick={() => {
            if (moreOpen) {
              setMoreState(null);
            } else {
              openMoreMenu("first");
            }
          }}
          onKeyDown={(event) => {
            if (!resolvedMoreActions) return;
            if (event.key === "ArrowDown") {
              event.preventDefault();
              if (!moreOpen) openMoreMenu("first");
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              if (!moreOpen) openMoreMenu("last");
            }
          }}
        >
          <Icon name="more" size={18} />
        </button>
      </div>

      <div className="icon-rail__group icon-rail__group--mid">
        {!isWorkMode ? (
          <button
            type="button"
            className="icon-rail__btn"
            aria-label="Worktrees"
            title="Worktrees"
            aria-current={active === "worktrees" ? "page" : undefined}
            disabled={!onSelect}
            onClick={() => onSelect?.("worktrees")}
          >
            <Icon name="git-branch" size={18} />
          </button>
        ) : null}

        <button
          type="button"
          className="icon-rail__btn"
          aria-label="Apps"
          title="Apps"
          aria-current={active === "apps" ? "page" : undefined}
          disabled={!onSelect}
          onClick={() => onSelect?.("apps")}
        >
          <Icon name="grid" size={18} />
        </button>
      </div>

      <div className="icon-rail__group icon-rail__group--bottom">
        {(() => {
          const showUpdateButton =
            typeof updateAvailable === "boolean"
              ? updateAvailable
              : updateStatus === "available" ||
                updateStatus === "downloading" ||
                updateStatus === "downloaded" ||
                updateStatus === "installing";
          if (!showUpdateButton) return null;
          const versionSuffix = updateVersion ? ` ${updateVersion}` : "";
          const updateTitle =
            updateStatus === "downloaded"
              ? `Auto update · Ready to install${versionSuffix}`
              : updateStatus === "downloading"
                ? `Auto update · Downloading${versionSuffix}…`
                : updateStatus === "installing"
                  ? `Auto update · Installing${versionSuffix}…`
                  : updateStatus === "checking"
                    ? "Auto update · Checking for updates…"
                    : `Auto update · Update${versionSuffix} available`;
          const updateDescription = updateVersion
            ? `Update ${updateVersion} available`
            : "Update available";
          return (
            <button
              type="button"
              className="icon-rail__update-btn"
              data-update-status={updateStatus}
              aria-label="Auto update"
              aria-description={updateDescription}
              title={updateTitle}
              onClick={() => (onOpenAutoUpdate ? onOpenAutoUpdate() : onOpenSettings())}
            >
              <Icon name="auto-update" size={14} strokeWidth={1.9} />
            </button>
          );
        })()}

        <button
          type="button"
          className="icon-rail__avatar"
          aria-label="Settings"
          title={`Settings (${avatarText})`}
          onClick={onOpenSettings}
        >
          {avatarText}
        </button>
      </div>

      {moreOpen && moreState && resolvedMoreActions ? (
        <RailMoreMenu
          id={MORE_MENU_ID}
          anchor={moreState.anchor}
          actions={resolvedMoreActions}
          interfaceMode={resolvedInterfaceMode}
          trigger={moreButtonRef.current}
          initialFocus={moreState.initialFocus}
          onDismiss={(restoreFocus) => {
            setMoreState(null);
            if (restoreFocus) {
              moreButtonRef.current?.focus();
            }
          }}
        />
      ) : null}
    </nav>
  );
}
