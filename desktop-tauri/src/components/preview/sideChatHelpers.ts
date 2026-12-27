import {
  attachmentFromPath,
  attachmentFromSkill,
  basenameOf,
  classifyAttachmentKind,
  type ComposerAttachment,
} from "../../lib/api/attachments";
import type { Thread } from "../../lib/protocol/v2/Thread";
import type { UserInput } from "../../lib/protocol/v2/UserInput";
import type { SlashCommand } from "../composer/SlashCommandPalette";

const SAFE_RASTER_DATA_URL_RE = /^data:image\/(png|jpeg|webp|gif);base64,/i;

export const SIDE_SLASH_COMMANDS: SlashCommand[] = [
  { name: "new", description: "Start a new side chat", category: "Session" },
  { name: "fork", description: "Fork this conversation into a new thread", category: "Session" },
  { name: "plan", description: "Toggle read-only Plan mode", category: "Mode" },
  { name: "review", description: "Run a structured code review", category: "Session" },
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
  { name: "memories", description: "Configure thread memory or reset memories", category: "Settings" },
  { name: "hooks", description: "Inspect workspace lifecycle hooks", category: "Settings" },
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

function nextRestoredAttachmentId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function imageAttachmentLabel(url: string): string {
  if (url.startsWith("data:")) return "Image";
  const withoutQuery = url.split(/[?#]/, 1)[0] ?? "";
  const base = basenameOf(withoutQuery);
  return base && base !== withoutQuery ? base : base || "Image";
}

export function attachmentsFromUserInputs(
  inputs: readonly UserInput[] | undefined,
  workspaceRoot?: string | null,
): ComposerAttachment[] {
  if (!Array.isArray(inputs) || inputs.length === 0) return [];
  const restored: ComposerAttachment[] = [];
  for (const part of inputs) {
    if (!part || typeof part !== "object") continue;
    switch (part.type) {
      case "localImage": {
        const cleanPath = part.path.trim();
        if (!cleanPath || cleanPath.includes("\0")) break;
        try {
          const built = attachmentFromPath(cleanPath, workspaceRoot);
          restored.push({
            ...built,
            kind: "image",
            source: { type: "localImage", path: cleanPath },
          });
        } catch {
          restored.push({
            id: nextRestoredAttachmentId(),
            name: basenameOf(cleanPath),
            kind: "image",
            source: { type: "localImage", path: cleanPath },
          });
        }
        break;
      }
      case "image": {
        const cleanUrl = part.url.trim();
        if (!cleanUrl || cleanUrl.includes("\0")) break;
        restored.push({
          id: nextRestoredAttachmentId(),
          name: imageAttachmentLabel(cleanUrl),
          kind: "image",
          previewUrl: SAFE_RASTER_DATA_URL_RE.test(cleanUrl) ? cleanUrl : undefined,
          source: { type: "image", url: cleanUrl },
        });
        break;
      }
      case "mention": {
        const cleanPath = part.path.trim();
        if (!cleanPath || cleanPath.includes("\0")) break;
        const cleanName = part.name.trim() || basenameOf(cleanPath);
        restored.push({
          id: nextRestoredAttachmentId(),
          name: cleanName,
          kind: classifyAttachmentKind(cleanName),
          source: { type: "mention", name: cleanName, path: cleanPath },
        });
        break;
      }
      case "skill": {
        try {
          restored.push(attachmentFromSkill(part.name, part.path));
        } catch {
          // Ignore malformed skill entries during draft restoration.
        }
        break;
      }
      case "text":
      default:
        break;
    }
  }
  return restored;
}
