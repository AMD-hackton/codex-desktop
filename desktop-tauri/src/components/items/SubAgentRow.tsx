import { useSyncExternalStore } from "react";
import type { ReactElement } from "react";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { store } from "../../store/appStore";
import { ToolRow } from "./ToolRow";

type SubAgentItem = Extract<ThreadItem, { type: "subAgentActivity" }>;

function shortId(id: string): string {
  return id.length <= 12 ? id : `${id.slice(0, 8)}…`;
}

function shortPath(path: string): string {
  if (!path) return "";
  const separator = path.includes("\\") ? "\\" : "/";
  const segments = path.split(/[\\/]+/).filter(Boolean);
  if (segments.length <= 2) return path;
  // Keep a leading marker so a truncated absolute path does not read as
  // relative; the full path stays available via `title`.
  const rooted = path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:/.test(path);
  const lead = rooted ? (separator === "\\" ? "…\\" : "…/") : "…/";
  return `${lead}${segments.slice(-2).join(separator)}`;
}

/** Prefer the agent's path/name, then store nickname, then thread id, then neutral fallback. */
function agentNameOf(item: SubAgentItem): string {
  const agentPath = typeof item.agentPath === "string" ? item.agentPath.trim() : "";
  if (agentPath) {
    const shortened = shortPath(agentPath);
    if (shortened) return shortened;
  }
  const threadId = typeof item.agentThreadId === "string" ? item.agentThreadId : "";
  if (threadId) {
    const meta = store.getSubAgentMeta(threadId);
    if (meta?.nickname) {
      return meta.role ? `${meta.nickname} (${meta.role})` : meta.nickname;
    }
    return shortId(threadId);
  }
  return "sub-agent";
}

/**
 * `started` is the common case and needs no explainer; anything else keeps the
 * protocol's kind visible at the end of the row so an interruption is not lost.
 */
function kindOf(kind: unknown): string | undefined {
  if (typeof kind !== "string" || kind.length === 0 || kind === "started") return undefined;
  return kind;
}

/**
 * A single compact line for an agent activity event: muted `activity`, the
 * agent in the secondary colour. No card, no tag, no expandable state.
 */
export function SubAgentRow({ item }: { item: SubAgentItem }): ReactElement {
  useSyncExternalStore(store.subscribeSubAgents, store.getSubAgentsSnapshot);

  return (
    <ToolRow
      small
      icon="agent"
      verb="activity"
      label={agentNameOf(item)}
      meta={kindOf(item.kind)}
    />
  );
}
