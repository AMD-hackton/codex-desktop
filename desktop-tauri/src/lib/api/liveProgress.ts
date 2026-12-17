import type { HookEventName } from "../protocol/v2/HookEventName";
import type { HookRunStatus } from "../protocol/v2/HookRunStatus";
import type { HookScope } from "../protocol/v2/HookScope";
import type { McpServerStartupState } from "../protocol/v2/McpServerStartupState";
import type { ModelRerouteReason } from "../protocol/v2/ModelRerouteReason";
import type { ThreadGoal } from "../protocol/v2/ThreadGoal";
import type { ThreadGoalStatus } from "../protocol/v2/ThreadGoalStatus";
import type { TurnPlanStep } from "../protocol/v2/TurnPlanStep";
import type { TurnPlanStepStatus } from "../protocol/v2/TurnPlanStepStatus";
import { stripControlChars } from "../format/safeText";

export type {
  ThreadGoal,
  ThreadGoalStatus,
  TurnPlanStep,
  TurnPlanStepStatus,
  HookRunStatus,
  McpServerStartupState,
};

export type TurnPlanState = {
  threadId: string;
  turnId: string;
  explanation: string | null;
  plan: TurnPlanStep[];
  updatedAt: number;
};

export type HookRunRecord = {
  id: string;
  threadId: string;
  turnId: string | null;
  eventName: HookEventName | string;
  scope: HookScope | string;
  sourcePath: string;
  status: HookRunStatus;
  statusMessage: string | null;
  durationMs: number | null;
  updatedAt: number;
};

export type McpStartupStatusRecord = {
  name: string;
  threadId: string | null;
  status: McpServerStartupState;
  error: string | null;
  updatedAt: number;
};

export type RealtimeSignalKind =
  | "modelRerouted"
  | "safetyBuffering"
  | "warning"
  | "contextCompacted";

export type RealtimeSignal = {
  id: string;
  kind: RealtimeSignalKind;
  threadId: string | null;
  turnId: string | null;
  title: string;
  detail: string | null;
  tone: "info" | "warning" | "error";
  createdAt: number;
};

export type TerminalInteractionEntry = {
  processId: string;
  stdin: string;
};

const VALID_PLAN_STEP_STATUSES = new Set<TurnPlanStepStatus>([
  "pending",
  "inProgress",
  "completed",
]);

const VALID_HOOK_RUN_STATUSES = new Set<HookRunStatus>([
  "running",
  "completed",
  "failed",
  "blocked",
  "stopped",
]);

const VALID_GOAL_STATUSES = new Set<ThreadGoalStatus>([
  "active",
  "paused",
  "blocked",
  "usageLimited",
  "budgetLimited",
  "complete",
]);

const VALID_MCP_STARTUP_STATES = new Set<McpServerStartupState>([
  "starting",
  "ready",
  "failed",
  "cancelled",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "bigint") {
    const converted = Number(value);
    return Number.isFinite(converted) ? converted : null;
  }
  return null;
}

function toNonNegativeNumber(value: unknown): number | null {
  const n = toFiniteNumber(value);
  return n !== null && n >= 0 ? n : null;
}

export function normalizeTurnPlanNotification(
  params: Record<string, unknown>,
  fallbackThreadId: string | null,
): TurnPlanState | null {
  const rawThreadId =
    typeof params.threadId === "string" && params.threadId.trim()
      ? params.threadId.trim()
      : fallbackThreadId;
  if (!rawThreadId) return null;
  if (!Array.isArray(params.plan)) return null;

  const turnId = typeof params.turnId === "string" ? stripControlChars(params.turnId).trim() : "";
  const explanation =
    typeof params.explanation === "string"
      ? stripControlChars(params.explanation).trim() || null
      : null;

  const plan: TurnPlanStep[] = [];
  for (const entry of params.plan) {
    if (!isRecord(entry)) continue;
    const step = typeof entry.step === "string" ? stripControlChars(entry.step).trim() : "";
    const status = entry.status;
    if (!step || typeof status !== "string" || !VALID_PLAN_STEP_STATUSES.has(status as TurnPlanStepStatus)) {
      continue;
    }
    plan.push({ step, status: status as TurnPlanStepStatus });
  }

  return {
    threadId: rawThreadId,
    turnId,
    explanation,
    plan,
    updatedAt: Date.now(),
  };
}

export function normalizeHookRunNotification(
  params: Record<string, unknown>,
  fallbackThreadId: string | null,
): HookRunRecord | null {
  const threadId =
    typeof params.threadId === "string" && params.threadId.trim()
      ? params.threadId.trim()
      : fallbackThreadId;
  if (!threadId) return null;

  const run = isRecord(params.run) ? params.run : null;
  if (!run) return null;

  const id = typeof run.id === "string" ? stripControlChars(run.id).trim() : "";
  if (!id) return null;

  const status = run.status;
  if (typeof status !== "string" || !VALID_HOOK_RUN_STATUSES.has(status as HookRunStatus)) {
    return null;
  }

  const turnId =
    typeof params.turnId === "string" && params.turnId.trim()
      ? stripControlChars(params.turnId).trim()
      : null;
  const eventName =
    typeof run.eventName === "string" && run.eventName.trim()
      ? stripControlChars(run.eventName).trim()
      : "hook";
  const scope =
    typeof run.scope === "string" && run.scope.trim()
      ? stripControlChars(run.scope).trim()
      : "turn";
  const sourcePath =
    typeof run.sourcePath === "string" ? stripControlChars(run.sourcePath).trim() : "";
  const statusMessage =
    typeof run.statusMessage === "string"
      ? stripControlChars(run.statusMessage).trim() || null
      : null;
  const durationMs = toNonNegativeNumber(run.durationMs);

  return {
    id,
    threadId,
    turnId,
    eventName,
    scope,
    sourcePath,
    status: status as HookRunStatus,
    statusMessage,
    durationMs,
    updatedAt: Date.now(),
  };
}

export function normalizeThreadGoal(raw: unknown): ThreadGoal | null {
  if (!isRecord(raw)) return null;

  const threadId = typeof raw.threadId === "string" ? raw.threadId.trim() : "";
  const objective =
    typeof raw.objective === "string" ? stripControlChars(raw.objective).trim() : "";
  const status = raw.status;

  if (
    !threadId ||
    !objective ||
    typeof status !== "string" ||
    !VALID_GOAL_STATUSES.has(status as ThreadGoalStatus)
  ) {
    return null;
  }

  const now = Date.now();
  const tokenBudget =
    raw.tokenBudget === null || raw.tokenBudget === undefined
      ? null
      : toNonNegativeNumber(raw.tokenBudget);
  const tokensUsed = toNonNegativeNumber(raw.tokensUsed) ?? 0;
  const timeUsedSeconds = toNonNegativeNumber(raw.timeUsedSeconds) ?? 0;
  const createdAt = toFiniteNumber(raw.createdAt) ?? now;
  const updatedAt = toFiniteNumber(raw.updatedAt) ?? now;

  return {
    threadId,
    objective,
    status: status as ThreadGoalStatus,
    tokenBudget,
    tokensUsed,
    timeUsedSeconds,
    createdAt,
    updatedAt,
  };
}

export function normalizeMcpStartupStatus(
  params: Record<string, unknown>,
): McpStartupStatusRecord | null {
  const name = typeof params.name === "string" ? stripControlChars(params.name).trim() : "";
  const status = params.status;
  if (
    !name ||
    typeof status !== "string" ||
    !VALID_MCP_STARTUP_STATES.has(status as McpServerStartupState)
  ) {
    return null;
  }

  const threadId =
    typeof params.threadId === "string" && params.threadId.trim()
      ? params.threadId.trim()
      : null;
  const error =
    typeof params.error === "string" ? stripControlChars(params.error).trim() || null : null;

  return {
    name,
    threadId,
    status: status as McpServerStartupState,
    error,
    updatedAt: Date.now(),
  };
}

const INTERNAL_SYSTEM_MCP_SERVERS = new Set([
  "node_repl",
  "cua_repl",
  "codex_apps",
]);

export function isInternalSystemMcpServer(name: string): boolean {
  return INTERNAL_SYSTEM_MCP_SERVERS.has(name.trim().toLowerCase());
}

export function isActionableMcpStartupStatus(
  rec: Pick<McpStartupStatusRecord, "name" | "status">,
): boolean {
  return rec.status === "failed" && !isInternalSystemMcpServer(rec.name);
}

export function formatModelRerouteReason(
  reason: ModelRerouteReason | string | null | undefined,
): string {
  if (reason === "highRiskCyberActivity") {
    return "High-risk cyber activity policy";
  }
  if (typeof reason === "string") {
    const cleaned = stripControlChars(reason).trim();
    if (cleaned) return cleaned;
  }
  return "Policy reroute";
}

const SYNTHETIC_MODEL_METADATA_WARNING_RE =
  /^Model metadata for `[^`]+` not found\. Defaulting to fallback metadata\b/i;
const SKILLS_BUDGET_WARNING_RE = /^Exceeded skills context budget\b/i;
export const MULTI_AGENT_DEPRECATION_WARNING_RE =
  /`\[features\]\.multi_agent`\s+is deprecated\b/i;
const DEPRECATED_CONFIG_KEY_WARNING_RE = /^`\[[^\]]+\][^`]*`\s+is deprecated\b/i;
const IGNORED_MANAGED_CONFIG_WARNING_RE = /^Ignoring deprecated managed config file\b/i;
const UNRECOGNIZED_CONFIG_WARNING_RE =
  /^Codex is ignoring \d+ unrecognized configuration settings?\b/i;

export function isSyntheticModelMetadataWarning(message: string): boolean {
  return SYNTHETIC_MODEL_METADATA_WARNING_RE.test(message.trim());
}

export function isMultiAgentDeprecationWarning(message: string): boolean {
  return MULTI_AGENT_DEPRECATION_WARNING_RE.test(stripControlChars(message).trim());
}

export function isDeprecatedConfigStartupWarning(message: string): boolean {
  const cleaned = stripControlChars(message).trim();
  if (!cleaned) return false;
  return (
    DEPRECATED_CONFIG_KEY_WARNING_RE.test(cleaned) ||
    IGNORED_MANAGED_CONFIG_WARNING_RE.test(cleaned) ||
    UNRECOGNIZED_CONFIG_WARNING_RE.test(cleaned)
  );
}

export function isConfigStartupWarningMessage(
  message: string,
  knownConfigWarnings?: ReadonlyArray<{ summary: string }>,
): boolean {
  const cleaned = stripControlChars(message).trim();
  if (!cleaned) return false;
  if (isDeprecatedConfigStartupWarning(cleaned)) return true;
  return Boolean(knownConfigWarnings?.some((entry) => entry.summary.trim() === cleaned));
}

export function normalizeEngineWarningSignal(params: {
  message: unknown;
  threadId: string | null;
  hasCustomProvider: boolean;
}): RealtimeSignal | null {
  const cleaned =
    typeof params.message === "string" ? stripControlChars(params.message).trim() : "";
  if (!cleaned) return null;

  if (params.hasCustomProvider && isSyntheticModelMetadataWarning(cleaned)) {
    return null;
  }

  const isSkillsBudget = SKILLS_BUDGET_WARNING_RE.test(cleaned);
  return {
    id: `warning:${params.threadId ?? ""}:${cleaned}`,
    kind: "warning",
    threadId: params.threadId,
    turnId: null,
    title: cleaned,
    detail: isSkillsBudget
      ? "Tip: Disable unused skills in Settings → Integrations → Plugins → Skills, or invoke any skill on demand with $skill-name."
      : null,
    tone: isSkillsBudget ? "info" : "warning",
    createdAt: Date.now(),
  };
}

export function warningDismissalKeys(signal: Pick<RealtimeSignal, "id" | "kind" | "title">): string[] {
  if (signal.kind !== "warning" && !signal.id.startsWith("warning:")) {
    return [];
  }
  const keys = [signal.id];
  if (SKILLS_BUDGET_WARNING_RE.test(signal.title)) {
    keys.push(`warning::${signal.title}`);
  }
  return keys;
}

export function computePlanProgress(plan: TurnPlanStep[]): {
  completed: number;
  inProgress: number;
  pending: number;
  total: number;
  percent: number;
} {
  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  for (const step of plan) {
    if (step.status === "completed") completed += 1;
    else if (step.status === "inProgress") inProgress += 1;
    else pending += 1;
  }
  const total = plan.length;
  const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
  return { completed, inProgress, pending, total, percent };
}

export function computeGoalProgressPercent(goal: ThreadGoal): number | null {
  if (!goal.tokenBudget || goal.tokenBudget <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((goal.tokensUsed / goal.tokenBudget) * 100)));
}

export function formatGoalTokens(count: number): string {
  const n = Math.max(0, Number.isFinite(count) ? count : 0);
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return `${Math.round(n)}`;
}

export function formatGoalDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  if (total < 60) return `${total}s`;
  if (total < 3600) {
    const minutes = Math.floor(total / 60);
    const remSeconds = total % 60;
    return remSeconds > 0 ? `${minutes}m ${remSeconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(total / 3600);
  const remMinutes = Math.floor((total % 3600) / 60);
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

export function goalStatusLabel(status: ThreadGoalStatus): string {
  switch (status) {
    case "active":
      return "Active";
    case "paused":
      return "Paused";
    case "blocked":
      return "Blocked";
    case "usageLimited":
      return "Usage limited";
    case "budgetLimited":
      return "Budget limited";
    case "complete":
      return "Complete";
  }
}
