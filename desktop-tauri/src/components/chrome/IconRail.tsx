import type { ReactElement } from "react";
import { CodexMark, Icon, type IconName } from "../icons";
import "./icon-rail.css";

export type IconRailProps = {
  active?: "chat" | "agent" | "projects" | null;
  onNewChat(): void;
  onSelect?(id: "chat" | "agent" | "projects"): void;
  onOpenSettings(): void;
  badgeCount?: number;
  initials?: string;
};

type RailId = "chat" | "agent" | "projects";

type RailEntry = {
  id: RailId;
  icon: IconName;
  label: string;
};

const PRIMARY_NAV: ReadonlyArray<RailEntry & { ready: boolean }> = [
  { id: "chat", icon: "chat", label: "Chats", ready: true },
  { id: "agent", icon: "agent", label: "Agent", ready: false },
  { id: "projects", icon: "folder", label: "Projects", ready: false },
];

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
  onNewChat,
  onSelect,
  onOpenSettings,
  badgeCount = 0,
  initials = "AS",
}: IconRailProps): ReactElement {
  const unread = normaliseCount(badgeCount);
  const badgeText = unread > 99 ? "99+" : String(unread);
  const avatarText = normaliseInitials(initials);

  return (
    <nav className="icon-rail" aria-label="Primary">
      <button
        type="button"
        className="icon-rail__logo"
        aria-label="Codex"
        title="Codex"
        onClick={onNewChat}
      >
        <CodexMark size={22} />
      </button>

      <div className="icon-rail__group">
        <button
          type="button"
          className="icon-rail__btn"
          aria-label="New chat"
          title="New chat"
          onClick={onNewChat}
        >
          <Icon name="new-chat" size={18} />
        </button>

        {PRIMARY_NAV.map((entry) => {
          const selected = active === entry.id;
          const showBadge = entry.id === "chat" && unread > 0;
          return (
            <button
              key={entry.id}
              type="button"
              className="icon-rail__btn"
              aria-label={showBadge ? `${entry.label}, ${unread} unread` : entry.label}
              title={entry.label}
              aria-current={selected ? "page" : undefined}
              disabled={!entry.ready}
              onClick={entry.ready && onSelect ? () => onSelect(entry.id) : undefined}
            >
              <Icon name={entry.icon} size={18} />
              {showBadge ? (
                <span className="icon-rail__badge" aria-hidden="true">
                  {badgeText}
                </span>
              ) : null}
            </button>
          );
        })}

        <button
          type="button"
          className="icon-rail__btn"
          aria-label="More"
          title="More"
          disabled
        >
          <Icon name="more" size={18} />
        </button>
      </div>

      <div className="icon-rail__group icon-rail__group--bottom">
        <button
          type="button"
          className="icon-rail__btn"
          aria-label="Connectors"
          title="Connectors"
          disabled
        >
          <Icon name="plug" size={18} />
        </button>
        <button
          type="button"
          className="icon-rail__btn"
          aria-label="Apps"
          title="Apps"
          disabled
        >
          <Icon name="grid" size={18} />
        </button>
        <button
          type="button"
          className="icon-rail__btn"
          aria-label="Settings"
          title="Settings"
          onClick={onOpenSettings}
        >
          <Icon name="help" size={18} />
        </button>

        <div className="icon-rail__divider" aria-hidden="true" />

        <div
          className="icon-rail__avatar"
          role="img"
          aria-label={`Account ${avatarText}`}
          title={avatarText}
        >
          {avatarText}
        </div>
      </div>
    </nav>
  );
}
