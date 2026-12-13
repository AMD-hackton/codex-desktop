import type { ReactElement } from "react";
import { Icon } from "../icons";
import "./icon-rail.css";

export type IconRailProps = {
  active?: "chat" | "agent" | "projects" | "plugins" | null;
  splitOpen?: boolean;
  onNewChat?(): void;
  onSelect?(id: "chat" | "agent" | "projects" | "plugins"): void;
  onToggleSplit?(): void;
  onOpenSettings(): void;
  badgeCount?: number;
  initials?: string;
};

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
  onNewChat,
  onSelect,
  onToggleSplit,
  onOpenSettings,
  badgeCount = 0,
  initials = "AS",
}: IconRailProps): ReactElement {
  const unread = normaliseCount(badgeCount);
  const badgeText = unread > 99 ? "99+" : String(unread);
  const avatarText = normaliseInitials(initials);
  const chatSelected = active === "chat";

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
          title="Tasks (coming soon)"
          disabled
        >
          <Icon name="calendar-check" size={18} />
        </button>

        <button
          type="button"
          className="icon-rail__btn"
          aria-label="History"
          title="History (coming soon)"
          disabled
        >
          <Icon name="history-cycle" size={18} />
        </button>

        <button
          type="button"
          className="icon-rail__btn"
          aria-label="More"
          title="More (coming soon)"
          disabled
        >
          <Icon name="more" size={18} />
        </button>
      </div>

      <div className="icon-rail__group icon-rail__group--mid">
        <button
          type="button"
          className="icon-rail__btn"
          aria-label="Worktrees"
          title="Worktrees (coming soon)"
          disabled
        >
          <Icon name="git-branch" size={18} />
        </button>

        <button
          type="button"
          className="icon-rail__btn"
          aria-label="Apps"
          title="Apps (coming soon)"
          disabled
        >
          <Icon name="grid" size={18} />
        </button>
      </div>

      <div className="icon-rail__group icon-rail__group--bottom">
        <button
          type="button"
          className="icon-rail__btn"
          aria-label="Settings"
          title="Settings"
          onClick={onOpenSettings}
        >
          <Icon name="help" size={18} />
        </button>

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
