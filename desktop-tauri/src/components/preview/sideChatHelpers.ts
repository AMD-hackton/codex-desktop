import type { ComposerAttachment } from "../../lib/api/attachments";
import type { Thread } from "../../lib/protocol/v2/Thread";
import type { SlashCommand } from "../composer/SlashCommandPalette";

export const SIDE_SLASH_COMMANDS: SlashCommand[] = [
  { name: "new", description: "Start a new side chat", category: "Session" },
  { name: "fork", description: "Fork this conversation into a new thread", category: "Session" },
  { name: "plan", description: "Toggle read-only Plan mode", category: "Mode" },
  { name: "diff", description: "Open Git diff viewer for this workspace", category: "Tools" },
  {
    name: "compact",
    description: "Summarize this side chat to free up context",
    category: "Session",
  },
  { name: "skills", description: "Insert a skill via $ autocomplete", category: "Tools" },
  { name: "settings", description: "Open application settings", category: "Settings" },
  { name: "config", description: "Inspect and edit Codex configuration", category: "Settings" },
  { name: "experimental", description: "Manage experimental engine features", category: "Settings" },
  { name: "model", description: "Pick the model and reasoning effort", category: "Settings" },
  { name: "approvals", description: "Change what the agent may run", category: "Settings" },
  { name: "status", description: "Show workspace, engine and usage", category: "Settings" },
  { name: "theme", description: "Switch between Light and Dark theme", category: "Appearance" },
  { name: "share", description: "Share or export this conversation", category: "Session" },
  { name: "remote", description: "Open Remote Control pairing settings", category: "Tools" },
  { name: "mcp", description: "Inspect MCP server tools and resources", category: "Tools" },
  { name: "security", description: "Open Security, Guardian & Sandbox settings", category: "Settings" },
];

export const WORK_MODE_HIDDEN_SLASH_COMMANDS = new Set([
  "diff",
  "review",
  "hooks",
  "config",
  "experimental",
  "mcp",
  "remote",
  "security",
  "fork",
]);

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function stopKey(threadId: string, turnId: string): string {
  return `${threadId}:${turnId}`;
}

export function clearStoppedTurnsForThread(set: Set<string>, threadId: string): void {
  const prefix = `${threadId}:`;
  for (const entry of set) {
    if (entry.startsWith(prefix)) {
      set.delete(entry);
    }
  }
}

export function firstLine(text: string | null | undefined): string {
  const value = typeof text === "string" ? text : "";
  const line = value.trim().split(/\r?\n/, 1)[0] ?? "";
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

export function threadOptionLabel(thread: Thread, fallback = "Untitled thread"): string {
  const name = thread.name?.trim();
  if (name) return name;
  return firstLine(thread.preview) || fallback;
}

export function attachmentDedupKey(attachment: ComposerAttachment): string | null {
  switch (attachment.source.type) {
    case "localImage":
      return `localImage:${attachment.source.path}`;
    case "mention":
      return `mention:${attachment.source.path}`;
    case "skill":
      return `skill:${attachment.source.path}`;
    default:
      return null;
  }
}
