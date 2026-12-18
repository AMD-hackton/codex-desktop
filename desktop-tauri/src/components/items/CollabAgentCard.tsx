import { useSyncExternalStore } from "react";
import type { ReactElement } from "react";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { store } from "../../store/appStore";
import { ToolRow } from "./ToolRow";
import "./collab-agent-card.css";

type CollabAgentItem = Extract<ThreadItem, { type: "collabAgentToolCall" }>;

const MAX_PROMPT_CHARS = 80;

function shortId(id: string): string {
  return id.length <= 12 ? id : `${id.slice(0, 8)}…`;
}

function oneLine(value: string, limit: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length <= limit ? collapsed : `${collapsed.slice(0, limit - 1).trimEnd()}…`;
}

function lastSegment(path: string): string {
  const segments = path.split(/[\\/]+/).filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1] : path;
}

function formatAgentDisplayName(threadId: string): string {
  const meta = store.getSubAgentMeta(threadId);
  if (meta?.nickname) {
    return meta.role ? `${meta.nickname} (${meta.role})` : meta.nickname;
  }
  if (meta?.agentPath) {
    const base = lastSegment(meta.agentPath);
    if (base) {
      return meta.role ? `${base} (${meta.role})` : base;
    }
  }
  return shortId(threadId);
}

/** The collab call verb; spawn is the common case the spec names. */
function verbFor(tool: string, status?: string): string {
  switch (tool) {
    case "spawnAgent":
      return "Spawned";
    case "resumeAgent":
      return "Resumed";
    case "sendInput":
    case "sendMessage":
      return "Messaged";
    case "followupTask":
      return "Assigned follow-up";
    case "wait":
      return status === "completed" ? "Waited for" : "Waiting for";
    case "interruptAgent":
      return "Interrupted";
    case "listAgents":
      return "Listed agents";
    case "closeAgent":
      return "Closed";
    default:
      return "Sub-agent";
  }
}

function rowStatus(status: string): "running" | "ok" | "error" | undefined {
  switch (status) {
    case "inProgress":
      return "running";
    case "completed":
      return "ok";
    case "failed":
      return "error";
    case "interrupted":
    default:
      return undefined;
  }
}

type AgentEntry = { threadId: string; status: string; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * The protocol reports agent state as an id-keyed map; read it defensively
 * because older payloads omit fields. Receivers keep their declared order.
 */
function collectAgents(
  states: CollabAgentItem["agentsStates"] | undefined,
  receivers: ReadonlyArray<string>,
): AgentEntry[] {
  if (!isRecord(states)) return [];

  const byId = new Map<string, AgentEntry>();
  for (const [threadId, state] of Object.entries(states)) {
    if (!isRecord(state)) continue;
    byId.set(threadId, {
      threadId,
      status: typeof state.status === "string" && state.status ? state.status : "unknown",
      message: typeof state.message === "string" ? state.message.trim() : "",
    });
  }

  const ordered: AgentEntry[] = [];
  for (const threadId of receivers) {
    const entry = byId.get(threadId);
    if (!entry) continue;
    ordered.push(entry);
    byId.delete(threadId);
  }
  return [...ordered, ...byId.values()];
}

/**
 * One transcript line per collab call: who was spawned, with the task prompt
 * and per-agent status list available behind the chevron.
 */
export function CollabAgentCard({ item }: { item: CollabAgentItem }): ReactElement {
  useSyncExternalStore(store.subscribeSubAgents, store.getSubAgentsSnapshot);

  const receivers: string[] = Array.isArray(item.receiverThreadIds)
    ? item.receiverThreadIds.filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      )
    : [];
  const agents = collectAgents(item.agentsStates, receivers);
  const tool = typeof item.tool === "string" && item.tool ? item.tool : "spawnAgent";
  const status = typeof item.status === "string" && item.status ? item.status : "unknown";
  const prompt = typeof item.prompt === "string" ? item.prompt : "";
  const trimmedPrompt = prompt.trim();

  const receiverNames = receivers.map(formatAgentDisplayName).join(", ");
  const hasPromptTool =
    tool === "spawnAgent" ||
    tool === "sendInput" ||
    tool === "sendMessage" ||
    tool === "followupTask";
  const label =
    receivers.length > 0
      ? hasPromptTool && trimmedPrompt
        ? `${receiverNames} — ${oneLine(trimmedPrompt, MAX_PROMPT_CHARS)}`
        : receiverNames
      : trimmedPrompt
        ? oneLine(trimmedPrompt, MAX_PROMPT_CHARS)
        : tool === "listAgents"
          ? "active sub-agents"
          : tool === "wait"
            ? "sub-agents"
            : "no agents";

  const modelName = typeof item.model === "string" ? item.model.trim() : "";
  const meta =
    tool === "wait" && receivers.length > 1
      ? `${receivers.length} agents`
      : tool === "spawnAgent" && modelName
        ? modelName
        : status === "interrupted"
          ? "Interrupted"
          : undefined;

  const hasDetail = trimmedPrompt.length > 0 || agents.length > 0;
  const detail = hasDetail ? (
    <div className="collab-agent__list">
      {trimmedPrompt ? <div className="collab-agent__prompt">{trimmedPrompt}</div> : null}
      {agents.map((agent) => (
        <div key={agent.threadId}>
          <div className="collab-agent__row">
            <span className="collab-agent__name" title={agent.threadId}>
              {formatAgentDisplayName(agent.threadId)}
            </span>
            <span className="collab-agent__status" data-status={agent.status}>
              {agent.status}
            </span>
          </div>
          {agent.message ? (
            <div className="collab-agent__message">{agent.message}</div>
          ) : null}
        </div>
      ))}
    </div>
  ) : undefined;

  return (
    <ToolRow
      icon="agent"
      verb={verbFor(tool, status)}
      label={label}
      status={rowStatus(status)}
      meta={meta}
      detail={detail}
    />
  );
}
