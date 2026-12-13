import type { ReactElement } from "react";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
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

/** The collab call verb; spawn is the common case the spec names. */
function verbFor(tool: string): string {
  switch (tool) {
    case "resumeAgent":
      return "Resumed";
    case "sendInput":
      return "Messaged";
    case "wait":
      return "Waiting for";
    case "closeAgent":
      return "Closed";
    default:
      return "Spawned";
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
 * One transcript line per collab call: who was spawned, with the per-agent
 * status list available behind the chevron.
 */
export function CollabAgentCard({ item }: { item: CollabAgentItem }): ReactElement {
  const receivers: string[] = Array.isArray(item.receiverThreadIds)
    ? item.receiverThreadIds.filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      )
    : [];
  const agents = collectAgents(item.agentsStates, receivers);
  const tool = typeof item.tool === "string" && item.tool ? item.tool : "spawnAgent";
  const status = typeof item.status === "string" && item.status ? item.status : "unknown";
  const prompt = typeof item.prompt === "string" ? item.prompt : "";

  const label =
    receivers.length > 0
      ? receivers.map(shortId).join(", ")
      : prompt
        ? oneLine(prompt, MAX_PROMPT_CHARS)
        : "no agents";

  const detail =
    agents.length > 0 ? (
      <div className="collab-agent__list">
        {agents.map((agent) => (
          <div key={agent.threadId}>
            <div className="collab-agent__row">
              <span className="collab-agent__name" title={agent.threadId}>
                {shortId(agent.threadId)}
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
      verb={verbFor(tool)}
      label={label}
      status={rowStatus(status)}
      detail={detail}
    />
  );
}
