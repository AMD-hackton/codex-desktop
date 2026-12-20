import { rpcRequest } from "../rpc";
import {
  getMetadata,
  joinWorkspaceSubpath,
  validateSingleEntryName,
  writeTextFile,
} from "./files";
import type { ConversationGitInfo } from "../protocol/ConversationGitInfo";
import type { ConversationSummary } from "../protocol/ConversationSummary";
import type { GetConversationSummaryParams } from "../protocol/GetConversationSummaryParams";
import type { GetConversationSummaryResponse } from "../protocol/GetConversationSummaryResponse";
import type { SessionSource as LegacySessionSource } from "../protocol/SessionSource";
import type { GitInfo } from "../protocol/v2/GitInfo";
import type { SessionSource as V2SessionSource } from "../protocol/v2/SessionSource";
import type { Thread } from "../protocol/v2/Thread";
import type { ThreadItem } from "../protocol/v2/ThreadItem";
import type { Turn } from "../protocol/v2/Turn";
import type { UiItem } from "../../store/appStore";
import {
  redactJsonSecrets,
  redactText,
  safeJsonStringify,
  type RedactionReport,
} from "../security/redaction";

export type ExportFormat = "markdown" | "json" | "html";

export interface ConversationExportInput {
  thread: Thread;
  summary?: ConversationSummary | null;
  redact?: boolean;
  items?: ReadonlyArray<UiItem>;
}

export interface JsonConversationExportInput extends ConversationExportInput {
  appVersion?: string | null;
}

export interface ConversationExportResult {
  content: string;
  redaction: RedactionReport;
  suggestedFilename: string;
}

export interface SaveWorkspaceExportInput {
  workspaceRoot: string;
  filename: string;
  content: string;
  overwrite?: boolean;
}

export interface SaveWorkspaceExportResult {
  status: "saved" | "exists";
  path: string;
}

export interface BuildDiagnosticBundleInput {
  appVersion?: string | null;
  osPlatform?: string | null;
  transportStatus?: string | null;
  activeThreadId?: string | null;
  diagnostics?: unknown;
  redact?: boolean;
}

export interface DiagnosticBundleResult {
  content: string;
  redaction: RedactionReport;
  redacted: number;
  bundle: Record<string, unknown>;
  suggestedFilename: string;
}

const NOT_FOUND_ERROR_RE =
  /not\s*found|no such (?:file|path)|enoent|cannot find the (?:file|path)|does not exist|os error 2\b/i;

class RedactionTracker {
  private count = 0;
  private categories = new Set<string>();
  private readonly enabled: boolean;

  constructor(redact: boolean) {
    this.enabled = redact;
  }

  text(input: string | null | undefined): string {
    const raw = typeof input === "string" ? input : "";
    if (!this.enabled || raw.length === 0) return raw;
    const res = redactText(raw);
    if (res.count > 0) {
      this.count += res.count;
      for (const cat of res.categories) {
        this.categories.add(cat);
      }
    }
    return res.text;
  }

  json<T>(input: T): unknown {
    if (!this.enabled) return input;
    const res = redactJsonSecrets(input);
    if (res.count > 0) {
      this.count += res.count;
      for (const cat of res.categories) {
        this.categories.add(cat);
      }
    }
    return res.value;
  }

  report(): RedactionReport {
    return {
      count: this.count,
      categories: Array.from(this.categories),
    };
  }
}

export function fetchConversationSummary(
  params: GetConversationSummaryParams,
): Promise<GetConversationSummaryResponse> {
  return rpcRequest<GetConversationSummaryResponse>("getConversationSummary", params);
}

export function exportExtensionForFormat(format: ExportFormat): string {
  switch (format) {
    case "markdown":
      return "md";
    case "json":
      return "json";
    case "html":
      return "html";
  }
}

export function suggestExportFilename(
  thread: Thread | null | undefined,
  summary: ConversationSummary | null | undefined,
  format: ExportFormat,
): string {
  const rawTitle =
    thread?.name?.trim() ||
    summary?.preview?.trim() ||
    thread?.preview?.trim() ||
    thread?.id?.trim() ||
    "codex-conversation";

  const slug = rawTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");

  const safeBase = slug && slug !== "." && slug !== ".." ? slug : "codex-conversation";
  return `${safeBase}-export.${exportExtensionForFormat(format)}`;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return msg;
  }
  return String(err);
}

function formatUnixSeconds(seconds: number | null | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return "";
  }
  return new Date(seconds * 1000).toISOString();
}

function formatIsoOrUnix(
  iso: string | null | undefined,
  unixSeconds: number | null | undefined,
): string {
  if (typeof iso === "string" && iso.trim().length > 0) {
    return iso.trim();
  }
  return formatUnixSeconds(unixSeconds);
}

function formatSource(
  source: V2SessionSource | LegacySessionSource | null | undefined,
): string {
  if (!source) return "";
  if (typeof source === "string") return source;
  if (typeof source === "object") {
    if ("custom" in source && typeof source.custom === "string") {
      return `custom:${source.custom}`;
    }
    if ("subAgent" in source) {
      return `subAgent:${safeJsonStringify(source.subAgent)}`;
    }
    if ("subagent" in source) {
      return `subagent:${safeJsonStringify(source.subagent)}`;
    }
    if ("internal" in source) {
      return `internal:${safeJsonStringify(source.internal)}`;
    }
  }
  return safeJsonStringify(source);
}

function extractGitMeta(
  thread: Thread,
  summary: ConversationSummary | null | undefined,
): { branch: string | null; sha: string | null; originUrl: string | null } | null {
  const sGit: ConversationGitInfo | null | undefined = summary?.gitInfo;
  const tGit: GitInfo | null | undefined = thread.gitInfo;
  const branch = sGit?.branch ?? tGit?.branch ?? null;
  const sha = sGit?.sha ?? tGit?.sha ?? null;
  const originUrl = sGit?.origin_url ?? tGit?.originUrl ?? null;
  if (!branch && !sha && !originUrl) return null;
  return { branch, sha, originUrl };
}

function uiItemToThreadItem(ui: UiItem): ThreadItem {
  const raw =
    ui.raw && typeof ui.raw === "object"
      ? ({ ...ui.raw } as Record<string, unknown>)
      : ({ id: ui.id, type: ui.type } as Record<string, unknown>);

  if (typeof raw.id !== "string" || !raw.id) raw.id = ui.id;
  if (typeof raw.type !== "string" || !raw.type) raw.type = ui.type;

  switch (ui.type) {
    case "agentMessage":
      if (ui.agentText && (typeof raw.text !== "string" || ui.agentText.length > raw.text.length)) {
        raw.text = ui.agentText;
      }
      break;
    case "plan":
      if (ui.planText && (typeof raw.text !== "string" || ui.planText.length > raw.text.length)) {
        raw.text = ui.planText;
      }
      break;
    case "commandExecution":
      if (
        ui.outputText &&
        (typeof raw.aggregatedOutput !== "string" || ui.outputText.length > raw.aggregatedOutput.length)
      ) {
        raw.aggregatedOutput = ui.outputText;
      }
      break;
    case "reasoning":
      if (ui.reasoningText) {
        const existingSummary = Array.isArray(raw.summary)
          ? raw.summary.filter((s): s is string => typeof s === "string").join("\n")
          : "";
        if (ui.reasoningText.length > existingSummary.length) {
          raw.summary = [ui.reasoningText];
          raw.content = [];
        }
      }
      break;
    default:
      break;
  }

  return raw as unknown as ThreadItem;
}

interface NormalizedTurn {
  id: string;
  status: string;
  startedAt: string;
  completedAt: string;
  durationMs: number | null;
  error: string | null;
  items: ThreadItem[];
}

function resolveTurns(
  thread: Thread,
  liveItems?: ReadonlyArray<UiItem>,
): NormalizedTurn[] {
  const liveById = new Map<string, ThreadItem>();
  if (Array.isArray(liveItems)) {
    for (const ui of liveItems) {
      if (ui && typeof ui.id === "string") {
        liveById.set(ui.id, uiItemToThreadItem(ui));
      }
    }
  }

  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  if (turns.length > 0) {
    const seenItemIds = new Set<string>();
    const normalized: NormalizedTurn[] = turns.map((turn: Turn, idx: number) => {
      const turnItems = Array.isArray(turn.items) ? turn.items : [];
      const mergedItems = turnItems.map((item) => {
        if (item && typeof item.id === "string") {
          seenItemIds.add(item.id);
          return liveById.get(item.id) ?? item;
        }
        return item;
      });
      const errMsg = turn.error
        ? [turn.error.message, turn.error.additionalDetails].filter(Boolean).join(" ")
        : null;
      return {
        id: turn.id || `turn-${idx + 1}`,
        status: turn.status || "completed",
        startedAt: formatUnixSeconds(turn.startedAt),
        completedAt: formatUnixSeconds(turn.completedAt),
        durationMs: typeof turn.durationMs === "number" ? turn.durationMs : null,
        error: errMsg || null,
        items: mergedItems,
      };
    });

    if (Array.isArray(liveItems) && liveItems.length > 0) {
      const extraByTurn = new Map<string, ThreadItem[]>();
      const extraOrder: string[] = [];
      for (const ui of liveItems) {
        if (!ui || !ui.id || seenItemIds.has(ui.id)) continue;
        seenItemIds.add(ui.id);
        const converted = uiItemToThreadItem(ui);
        const key = ui.turnId || "__live__";
        let bucket = extraByTurn.get(key);
        if (!bucket) {
          bucket = [];
          extraByTurn.set(key, bucket);
          extraOrder.push(key);
        }
        bucket.push(converted);
      }

      for (const key of extraOrder) {
        const extraItems = extraByTurn.get(key) ?? [];
        const existingTurn = normalized.find((t) => t.id === key);
        if (existingTurn) {
          existingTurn.items.push(...extraItems);
        } else {
          normalized.push({
            id: key === "__live__" ? `turn-${normalized.length + 1}` : key,
            status: "inProgress",
            startedAt: "",
            completedAt: "",
            durationMs: null,
            error: null,
            items: extraItems,
          });
        }
      }
    }

    return normalized;
  }

  if (Array.isArray(liveItems) && liveItems.length > 0) {
    const groups = new Map<string, ThreadItem[]>();
    const order: string[] = [];
    for (let i = 0; i < liveItems.length; i += 1) {
      const ui = liveItems[i];
      if (!ui) continue;
      const key = ui.turnId || "__default__";
      let bucket = groups.get(key);
      if (!bucket) {
        bucket = [];
        groups.set(key, bucket);
        order.push(key);
      }
      bucket.push(uiItemToThreadItem(ui));
    }

    return order.map((key, idx) => ({
      id: key === "__default__" ? `turn-${idx + 1}` : key,
      status: "completed",
      startedAt: "",
      completedAt: "",
      durationMs: null,
      error: null,
      items: groups.get(key) ?? [],
    }));
  }

  return [];
}

interface FormattedItem {
  role: "User" | "Assistant" | "Tool" | "System";
  heading: string;
  body: string;
  codeBlock?: { lang: string; content: string };
}

function summarizeUserMessage(
  item: Record<string, unknown>,
  tracker: RedactionTracker,
): FormattedItem {
  const parts = Array.isArray(item.content) ? item.content : [];
  const textSegments: string[] = [];
  const attachments: string[] = [];

  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const rec = part as Record<string, unknown>;
    const type = typeof rec.type === "string" ? rec.type : "";
    if (type === "text" && typeof rec.text === "string" && rec.text.length > 0) {
      textSegments.push(tracker.text(rec.text));
    } else if (type === "image" && typeof rec.url === "string") {
      attachments.push(`[Image: ${tracker.text(rec.url)}]`);
    } else if (type === "localImage" && typeof rec.path === "string") {
      attachments.push(`[Local image: ${tracker.text(rec.path)}]`);
    } else if (type === "skill") {
      const name = typeof rec.name === "string" ? rec.name : "skill";
      const path = typeof rec.path === "string" ? ` (${tracker.text(rec.path)})` : "";
      attachments.push(`[Skill: ${tracker.text(name)}${path}]`);
    } else if (type === "mention") {
      const name = typeof rec.name === "string" ? rec.name : "mention";
      const path = typeof rec.path === "string" ? ` (${tracker.text(rec.path)})` : "";
      attachments.push(`[Mention: ${tracker.text(name)}${path}]`);
    }
  }

  const combined = [...textSegments, ...attachments].filter(Boolean).join("\n\n");
  return {
    role: "User",
    heading: "User",
    body: combined || "(empty user message)",
  };
}

function formatThreadItem(
  rawItem: ThreadItem,
  tracker: RedactionTracker,
): FormattedItem {
  const item = rawItem as unknown as Record<string, unknown>;
  const type = typeof item.type === "string" ? item.type : "unknown";

  switch (type) {
    case "userMessage":
      return summarizeUserMessage(item, tracker);

    case "agentMessage": {
      const text = typeof item.text === "string" ? tracker.text(item.text) : "";
      const phase = typeof item.phase === "string" && item.phase ? ` (${item.phase})` : "";
      return {
        role: "Assistant",
        heading: `Assistant${phase}`,
        body: text || "(empty response)",
      };
    }

    case "plan": {
      const text = typeof item.text === "string" ? tracker.text(item.text) : "";
      return {
        role: "Assistant",
        heading: "Plan",
        body: text || "(empty plan)",
      };
    }

    case "reasoning": {
      const chunks: string[] = [];
      for (const listKey of ["summary", "content"] as const) {
        const list = item[listKey];
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
          if (typeof entry === "string" && entry.trim().length > 0) {
            chunks.push(tracker.text(entry));
          }
        }
      }
      return {
        role: "Assistant",
        heading: "Reasoning",
        body: chunks.join("\n\n") || "(reasoning step)",
      };
    }

    case "commandExecution": {
      const command = typeof item.command === "string" ? tracker.text(item.command) : "";
      const status = typeof item.status === "string" ? item.status : "unknown";
      const exitCode = typeof item.exitCode === "number" ? `, exit ${item.exitCode}` : "";
      const durationMs =
        typeof item.durationMs === "number" ? `, ${item.durationMs}ms` : "";
      const cwd = typeof item.cwd === "string" && item.cwd ? ` in ${tracker.text(item.cwd)}` : "";
      const output =
        typeof item.aggregatedOutput === "string" && item.aggregatedOutput.trim().length > 0
          ? tracker.text(item.aggregatedOutput)
          : "";
      const header = `$ ${command || "(command)"} (${status}${exitCode}${durationMs})${cwd}`;
      return {
        role: "Tool",
        heading: "Command execution",
        body: header,
        codeBlock: output ? { lang: "text", content: output } : undefined,
      };
    }

    case "fileChange": {
      const status = typeof item.status === "string" ? item.status : "unknown";
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const lines: string[] = [`Status: ${status}`];
      const diffs: string[] = [];
      for (const entry of changes) {
        if (!entry || typeof entry !== "object") continue;
        const change = entry as Record<string, unknown>;
        const path = typeof change.path === "string" ? tracker.text(change.path) : "(unknown)";
        const kindObj = change.kind as Record<string, unknown> | undefined;
        const kindType = typeof kindObj?.type === "string" ? kindObj.type : "update";
        const movePath =
          typeof kindObj?.move_path === "string" ? ` -> ${tracker.text(kindObj.move_path)}` : "";
        lines.push(`- [${kindType}] ${path}${movePath}`);
        if (typeof change.diff === "string" && change.diff.trim().length > 0) {
          diffs.push(`--- ${path}\n${tracker.text(change.diff)}`);
        }
      }
      return {
        role: "Tool",
        heading: "File changes",
        body: lines.join("\n"),
        codeBlock: diffs.length > 0 ? { lang: "diff", content: diffs.join("\n\n") } : undefined,
      };
    }

    case "mcpToolCall": {
      const server = typeof item.server === "string" ? tracker.text(item.server) : "mcp";
      const tool = typeof item.tool === "string" ? tracker.text(item.tool) : "tool";
      const status = typeof item.status === "string" ? item.status : "unknown";
      const parts: string[] = [`Tool: ${server}.${tool} (${status})`];
      if (item.arguments !== undefined && item.arguments !== null) {
        parts.push(`Arguments: ${safeJsonStringify(tracker.json(item.arguments), 2)}`);
      }
      if (item.result !== undefined && item.result !== null) {
        parts.push(`Result: ${safeJsonStringify(tracker.json(item.result), 2)}`);
      }
      if (item.error !== undefined && item.error !== null) {
        parts.push(`Error: ${safeJsonStringify(tracker.json(item.error), 2)}`);
      }
      return {
        role: "Tool",
        heading: `MCP tool: ${server}.${tool}`,
        body: parts[0],
        codeBlock:
          parts.length > 1 ? { lang: "json", content: parts.slice(1).join("\n\n") } : undefined,
      };
    }

    case "dynamicToolCall": {
      const tool = typeof item.tool === "string" ? tracker.text(item.tool) : "dynamicTool";
      const status = typeof item.status === "string" ? item.status : "unknown";
      const sections: string[] = [];
      if (item.arguments !== undefined && item.arguments !== null) {
        sections.push(safeJsonStringify(tracker.json(item.arguments), 2));
      }
      if (Array.isArray(item.contentItems)) {
        for (const contentItem of item.contentItems) {
          if (!contentItem || typeof contentItem !== "object") continue;
          const ci = contentItem as Record<string, unknown>;
          if (ci.type === "inputText" && typeof ci.text === "string") {
            sections.push(tracker.text(ci.text));
          } else if (ci.type === "inputImage" && typeof ci.imageUrl === "string") {
            sections.push(`[Image: ${tracker.text(ci.imageUrl)}]`);
          }
        }
      }
      return {
        role: "Tool",
        heading: `Tool call: ${tool}`,
        body: `Status: ${status}`,
        codeBlock:
          sections.length > 0 ? { lang: "text", content: sections.join("\n\n") } : undefined,
      };
    }

    case "collabAgentToolCall": {
      const tool = typeof item.tool === "string" ? item.tool : "collab";
      const status = typeof item.status === "string" ? item.status : "unknown";
      const prompt = typeof item.prompt === "string" ? tracker.text(item.prompt) : "";
      const summary = [`Collab tool: ${tool} (${status})`];
      if (prompt) summary.push(prompt);
      return {
        role: "Tool",
        heading: `Collab: ${tool}`,
        body: summary.join("\n\n"),
      };
    }

    case "subAgentActivity": {
      const kind = typeof item.kind === "string" ? item.kind : "activity";
      const agentId =
        typeof item.agentThreadId === "string" ? tracker.text(item.agentThreadId) : "";
      return {
        role: "System",
        heading: "Sub-agent activity",
        body: `Sub-agent ${kind}${agentId ? ` (${agentId})` : ""}`,
      };
    }

    case "webSearch": {
      const query = typeof item.query === "string" ? tracker.text(item.query) : "";
      const action =
        item.action && typeof item.action === "object"
          ? safeJsonStringify(tracker.json(item.action))
          : "";
      return {
        role: "Tool",
        heading: "Web search",
        body: [query ? `Query: ${query}` : "", action ? `Action: ${action}` : ""]
          .filter(Boolean)
          .join("\n") || "Web search",
      };
    }

    case "hookPrompt": {
      const fragments = Array.isArray(item.fragments) ? item.fragments : [];
      const text = fragments
        .map((f) =>
          f && typeof f === "object" && typeof (f as { text?: unknown }).text === "string"
            ? tracker.text((f as { text: string }).text)
            : "",
        )
        .filter(Boolean)
        .join("\n");
      return {
        role: "System",
        heading: "Hook prompt",
        body: text || "(hook prompt)",
      };
    }

    case "imageView": {
      const path = typeof item.path === "string" ? tracker.text(item.path) : "";
      return {
        role: "Tool",
        heading: "Viewed image",
        body: path || "(image)",
      };
    }

    case "imageGeneration": {
      const status = typeof item.status === "string" ? item.status : "completed";
      const prompt =
        typeof item.revisedPrompt === "string" ? tracker.text(item.revisedPrompt) : "";
      const savedPath =
        typeof item.savedPath === "string" ? tracker.text(item.savedPath) : "";
      return {
        role: "Tool",
        heading: "Image generation",
        body: [
          `Status: ${status}`,
          prompt ? `Prompt: ${prompt}` : "",
          savedPath ? `Saved: ${savedPath}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      };
    }

    case "enteredReviewMode":
    case "exitedReviewMode": {
      const review = typeof item.review === "string" ? tracker.text(item.review) : "";
      return {
        role: "System",
        heading: type === "enteredReviewMode" ? "Entered review mode" : "Exited review mode",
        body: review || type,
      };
    }

    case "sleep": {
      const durationMs = typeof item.durationMs === "number" ? item.durationMs : 0;
      return {
        role: "System",
        heading: "Sleep",
        body: `Paused for ${durationMs}ms`,
      };
    }

    case "contextCompaction":
      return {
        role: "System",
        heading: "Context compaction",
        body: "Conversation context was compacted.",
      };

    default:
      return {
        role: "System",
        heading: `Item (${tracker.text(type)})`,
        body: safeJsonStringify(tracker.json(item), 2),
      };
  }
}

function markdownCodeFence(content: string, lang = ""): string {
  const matches = content.match(/`+/g);
  let maxBackticks = 2;
  if (matches) {
    for (const run of matches) {
      if (run.length > maxBackticks) maxBackticks = run.length;
    }
  }
  const fence = "`".repeat(maxBackticks + 1);
  return `${fence}${lang}\n${content}\n${fence}`;
}

export function buildMarkdownExport({
  thread,
  summary = null,
  redact = true,
  items,
}: ConversationExportInput): ConversationExportResult {
  const tracker = new RedactionTracker(redact !== false);
  const title = tracker.text(
    thread.name?.trim() ||
      summary?.preview?.trim() ||
      thread.preview?.trim() ||
      "Codex Conversation",
  );
  const threadId = tracker.text(thread.id);
  const cwd = tracker.text(summary?.cwd || thread.cwd);
  const modelProvider = tracker.text(summary?.modelProvider || thread.modelProvider);
  const cliVersion = tracker.text(summary?.cliVersion || thread.cliVersion);
  const source = tracker.text(formatSource(summary?.source ?? thread.source));
  const createdAt = formatIsoOrUnix(summary?.timestamp, thread.createdAt);
  const updatedAt = formatIsoOrUnix(summary?.updatedAt, thread.updatedAt);
  const git = extractGitMeta(thread, summary);
  const turns = resolveTurns(thread, items);

  const lines: string[] = [`# ${title}`, "", "## Metadata", ""];
  lines.push(`- **Thread ID:** \`${threadId}\``);
  if (createdAt) lines.push(`- **Created:** ${createdAt}`);
  if (updatedAt) lines.push(`- **Updated:** ${updatedAt}`);
  if (cwd) lines.push(`- **Workspace:** \`${cwd}\``);
  if (modelProvider) lines.push(`- **Model Provider:** \`${modelProvider}\``);
  if (cliVersion) lines.push(`- **CLI Version:** \`${cliVersion}\``);
  if (source) lines.push(`- **Source:** \`${source}\``);
  if (git) {
    const gitParts = [
      git.branch ? `branch \`${tracker.text(git.branch)}\`` : "",
      git.sha ? `commit \`${tracker.text(git.sha)}\`` : "",
      git.originUrl ? `origin \`${tracker.text(git.originUrl)}\`` : "",
    ].filter(Boolean);
    if (gitParts.length > 0) {
      lines.push(`- **Git:** ${gitParts.join(", ")}`);
    }
  }

  const summaryPreview = summary?.preview?.trim() || thread.preview?.trim();
  if (summaryPreview) {
    lines.push("", "## Summary", "", tracker.text(summaryPreview));
  }

  lines.push("", "## Transcript", "");

  if (turns.length === 0) {
    lines.push("_No turns recorded in this thread._");
  } else {
    turns.forEach((turn, idx) => {
      const metaBits = [
        turn.status ? `status: ${turn.status}` : "",
        turn.startedAt ? `started: ${turn.startedAt}` : "",
        turn.durationMs !== null ? `duration: ${turn.durationMs}ms` : "",
      ].filter(Boolean);
      lines.push(`### Turn ${idx + 1}${metaBits.length > 0 ? ` (${metaBits.join(", ")})` : ""}`, "");

      if (turn.error) {
        lines.push(`> **Error:** ${tracker.text(turn.error)}`, "");
      }

      for (const item of turn.items) {
        const formatted = formatThreadItem(item, tracker);
        lines.push(`#### ${formatted.heading}`, "");
        if (formatted.body) {
          lines.push(formatted.body, "");
        }
        if (formatted.codeBlock) {
          lines.push(
            markdownCodeFence(formatted.codeBlock.content, formatted.codeBlock.lang),
            "",
          );
        }
      }
    });
  }

  const redaction = tracker.report();
  if (redact !== false && redaction.count > 0) {
    lines.splice(
      lines.indexOf("## Metadata") + 2,
      0,
      `- **Redaction:** ${redaction.count} secret(s) redacted (${redaction.categories.join(", ")})`,
    );
  }

  return {
    content: lines.join("\n").trimEnd() + "\n",
    redaction,
    suggestedFilename: suggestExportFilename(thread, summary, "markdown"),
  };
}

export function buildJsonExport({
  thread,
  summary = null,
  redact = true,
  appVersion = null,
  items,
}: JsonConversationExportInput): ConversationExportResult {
  const shouldRedact = redact !== false;
  const tracker = new RedactionTracker(shouldRedact);
  const turns = resolveTurns(thread, items);
  const git = extractGitMeta(thread, summary);

  const rawBody = {
    thread: {
      id: thread.id,
      sessionId: thread.sessionId,
      name: thread.name,
      preview: thread.preview,
      modelProvider: thread.modelProvider,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      cwd: thread.cwd,
      cliVersion: thread.cliVersion,
      source: thread.source,
      status: thread.status,
      gitInfo: git,
    },
    summary: summary ?? null,
    turns: turns.map((turn) => ({
      id: turn.id,
      status: turn.status,
      startedAt: turn.startedAt || null,
      completedAt: turn.completedAt || null,
      durationMs: turn.durationMs,
      error: turn.error,
      items: turn.items,
    })),
  };

  const processedBody = tracker.json(rawBody) as Record<string, unknown>;
  const redaction = tracker.report();

  const payload = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    appVersion: appVersion ?? null,
    redactionEnabled: shouldRedact,
    redaction,
    ...processedBody,
  };

  return {
    content: safeJsonStringify(payload, 2) + "\n",
    redaction,
    suggestedFilename: suggestExportFilename(thread, summary, "json"),
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildHtmlExport({
  thread,
  summary = null,
  redact = true,
  items,
}: ConversationExportInput): ConversationExportResult {
  const shouldRedact = redact !== false;
  const tracker = new RedactionTracker(shouldRedact);
  const title = tracker.text(
    thread.name?.trim() ||
      summary?.preview?.trim() ||
      thread.preview?.trim() ||
      "Codex Conversation",
  );
  const threadId = tracker.text(thread.id);
  const cwd = tracker.text(summary?.cwd || thread.cwd);
  const modelProvider = tracker.text(summary?.modelProvider || thread.modelProvider);
  const cliVersion = tracker.text(summary?.cliVersion || thread.cliVersion);
  const source = tracker.text(formatSource(summary?.source ?? thread.source));
  const createdAt = formatIsoOrUnix(summary?.timestamp, thread.createdAt);
  const updatedAt = formatIsoOrUnix(summary?.updatedAt, thread.updatedAt);
  const git = extractGitMeta(thread, summary);
  const summaryPreview = summary?.preview?.trim() || thread.preview?.trim();
  const redactedPreview = summaryPreview ? tracker.text(summaryPreview) : "";
  const turns = resolveTurns(thread, items);

  const turnsHtml =
    turns.length === 0
      ? `<p class="empty">No turns recorded in this thread.</p>`
      : turns
          .map((turn, idx) => {
            const metaBadges = [
              turn.status ? `<span>${escapeHtml(turn.status)}</span>` : "",
              turn.startedAt ? `<span>${escapeHtml(turn.startedAt)}</span>` : "",
              turn.durationMs !== null ? `<span>${escapeHtml(`${turn.durationMs}ms`)}</span>` : "",
            ]
              .filter(Boolean)
              .join("");

            const errorHtml = turn.error
              ? `<div class="turn-error"><strong>Error:</strong> ${escapeHtml(tracker.text(turn.error))}</div>`
              : "";

            const itemsHtml = turn.items
              .map((rawItem) => {
                const formatted = formatThreadItem(rawItem, tracker);
                const roleClass = formatted.role.toLowerCase();
                const bodyHtml = formatted.body
                  ? `<div class="item-body">${escapeHtml(formatted.body)}</div>`
                  : "";
                const codeHtml = formatted.codeBlock
                  ? `<pre class="item-code"><code>${escapeHtml(formatted.codeBlock.content)}</code></pre>`
                  : "";
                return `<article class="item item--${escapeHtml(roleClass)}"><header class="item-header"><span class="item-role">${escapeHtml(formatted.role)}</span><h4 class="item-title">${escapeHtml(formatted.heading)}</h4></header>${bodyHtml}${codeHtml}</article>`;
              })
              .join("\n");

            return `<section class="turn"><header class="turn-header"><h3>Turn ${idx + 1}</h3><div class="turn-meta">${metaBadges}</div></header>${errorHtml}<div class="turn-items">${itemsHtml}</div></section>`;
          })
          .join("\n");

  const redaction = tracker.report();

  const metaRows: Array<[string, string]> = [
    ["Thread ID", threadId],
    ...(createdAt ? ([["Created", createdAt]] as Array<[string, string]>) : []),
    ...(updatedAt ? ([["Updated", updatedAt]] as Array<[string, string]>) : []),
    ...(cwd ? ([["Workspace", cwd]] as Array<[string, string]>) : []),
    ...(modelProvider ? ([["Provider", modelProvider]] as Array<[string, string]>) : []),
    ...(cliVersion ? ([["CLI Version", cliVersion]] as Array<[string, string]>) : []),
    ...(source ? ([["Source", source]] as Array<[string, string]>) : []),
    ...(git?.branch ? ([["Git Branch", tracker.text(git.branch)]] as Array<[string, string]>) : []),
    ...(git?.sha ? ([["Git SHA", tracker.text(git.sha)]] as Array<[string, string]>) : []),
    ...(git?.originUrl
      ? ([["Git Origin", tracker.text(git.originUrl)]] as Array<[string, string]>)
      : []),
    [
      "Redaction",
      shouldRedact
        ? redaction.count > 0
          ? `Redacted ${redaction.count} secret(s): ${redaction.categories.join(", ")}`
          : "Enabled (no secrets detected)"
        : "Disabled (unredacted export)",
    ],
  ];

  const metaHtml = metaRows
    .map(
      ([label, val]) =>
        `<div class="meta-row"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(val)}</dd></div>`,
    )
    .join("\n");

  const summaryHtml = redactedPreview
    ? `<section class="summary"><h2>Summary</h2><p>${escapeHtml(redactedPreview)}</p></section>`
    : "";

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
  <title>${escapeHtml(title)} — Codex Export</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #ffffff;
      --bg-subtle: #f6f4f1;
      --bg-user: #f4f1ea;
      --border: #e2ddd3;
      --text: #1a1c1f;
      --text-muted: #59554d;
      --accent: #2164dc;
      --danger-bg: #fdf2f2;
      --danger-border: #f3c8c8;
      --danger-text: #9e2020;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #17181c;
        --bg-subtle: #1e2026;
        --bg-user: #23262f;
        --border: #2e323d;
        --text: #eceef2;
        --text-muted: #a6acb8;
        --accent: #6ba3ff;
        --danger-bg: #2d1618;
        --danger-border: #63282c;
        --danger-text: #f99791;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 28px 18px 48px;
      background: var(--bg);
      color: var(--text);
      font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 14px;
      line-height: 1.55;
    }
    main {
      max-width: 860px;
      margin: 0 auto;
    }
    h1 {
      margin: 0 0 16px;
      font-size: 22px;
      line-height: 1.3;
      overflow-wrap: anywhere;
    }
    h2 {
      margin: 24px 0 10px;
      font-size: 15px;
      font-weight: 600;
    }
    .meta {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      gap: 8px 16px;
      margin: 0;
      padding: 12px 14px;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--bg-subtle);
    }
    .meta-row {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }
    .meta-row dt {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--text-muted);
    }
    .meta-row dd {
      margin: 0;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      overflow-wrap: anywhere;
    }
    .summary p {
      margin: 0;
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--bg-subtle);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .turn {
      margin-top: 18px;
      padding: 14px;
      border: 1px solid var(--border);
      border-radius: 10px;
    }
    .turn-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 10px;
      padding-bottom: 8px;
      border-bottom: 1px solid var(--border);
    }
    .turn-header h3 {
      margin: 0;
      font-size: 14px;
    }
    .turn-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .turn-meta span {
      padding: 1px 8px;
      border: 1px solid var(--border);
      border-radius: 999px;
      background: var(--bg-subtle);
      color: var(--text-muted);
      font-size: 11.5px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .turn-error {
      margin-bottom: 10px;
      padding: 8px 10px;
      border: 1px solid var(--danger-border);
      border-radius: 8px;
      background: var(--danger-bg);
      color: var(--danger-text);
      font-size: 13px;
      overflow-wrap: anywhere;
    }
    .turn-items {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .item {
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--bg);
    }
    .item--user {
      background: var(--bg-user);
    }
    .item--tool, .item--system {
      background: var(--bg-subtle);
    }
    .item-header {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 6px;
    }
    .item-role {
      padding: 1px 7px;
      border-radius: 999px;
      border: 1px solid var(--border);
      font-size: 11px;
      font-weight: 600;
      color: var(--accent);
    }
    .item-title {
      margin: 0;
      font-size: 13px;
      font-weight: 600;
    }
    .item-body {
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .item-code {
      margin: 8px 0 0;
      padding: 10px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--bg-subtle);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      line-height: 1.45;
      overflow-x: auto;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .empty {
      color: var(--text-muted);
      font-style: italic;
    }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    <dl class="meta">
      ${metaHtml}
    </dl>
    ${summaryHtml}
    <section class="transcript">
      <h2>Transcript</h2>
      ${turnsHtml}
    </section>
  </main>
</body>
</html>
`;

  return {
    content: html,
    redaction,
    suggestedFilename: suggestExportFilename(thread, summary, "html"),
  };
}

export async function saveExportToWorkspace({
  workspaceRoot,
  filename,
  content,
  overwrite = false,
}: SaveWorkspaceExportInput): Promise<SaveWorkspaceExportResult> {
  const trimmedRoot = typeof workspaceRoot === "string" ? workspaceRoot.trim() : "";
  if (!trimmedRoot) {
    throw new Error("A workspace folder is required to save an export.");
  }

  const cleanName = validateSingleEntryName(filename);
  const targetPath = joinWorkspaceSubpath(trimmedRoot, [cleanName]);

  if (!overwrite) {
    try {
      const meta = await getMetadata({ path: targetPath });
      if (meta?.isDirectory) {
        throw new Error(`Cannot overwrite directory "${cleanName}".`);
      }
      return { status: "exists", path: targetPath };
    } catch (err) {
      if (!NOT_FOUND_ERROR_RE.test(errorMessage(err))) {
        throw err;
      }
    }
  }

  await writeTextFile(targetPath, content);
  return { status: "saved", path: targetPath };
}

export function buildDiagnosticBundle({
  appVersion = "0.2.10",
  osPlatform = null,
  transportStatus = "unknown",
  activeThreadId = null,
  diagnostics = {},
  redact = true,
}: BuildDiagnosticBundleInput = {}): DiagnosticBundleResult {
  const shouldRedact = redact !== false;
  const rawPayload = {
    appVersion: appVersion ?? "0.2.10",
    osPlatform: osPlatform ?? null,
    transportStatus: transportStatus ?? "unknown",
    activeThreadId: activeThreadId ?? null,
    diagnostics: diagnostics ?? {},
  };

  let redaction: RedactionReport = { count: 0, categories: [] };
  let processedPayload: Record<string, unknown>;

  if (shouldRedact) {
    const res = redactJsonSecrets(rawPayload);
    redaction = { count: res.count, categories: res.categories };
    processedPayload =
      res.value && typeof res.value === "object" && !Array.isArray(res.value)
        ? (res.value as Record<string, unknown>)
        : { payload: res.value };
  } else {
    processedPayload = rawPayload;
  }

  const generatedAt = new Date().toISOString();
  const bundle: Record<string, unknown> = {
    schemaVersion: 1,
    generatedAt,
    redactionEnabled: shouldRedact,
    redacted: redaction.count,
    redaction,
    ...processedPayload,
  };

  const stamp = generatedAt.replace(/[:.]/g, "-").slice(0, 19);
  return {
    content: safeJsonStringify(bundle, 2) + "\n",
    redaction,
    redacted: redaction.count,
    bundle,
    suggestedFilename: `codex-diagnostics-${stamp}.json`,
  };
}
