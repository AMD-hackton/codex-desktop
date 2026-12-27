import { writeConfigValue } from "./api/config";
import type { JsonValue } from "./protocol/serde_json/JsonValue";

const STORAGE_KEY = "codex.desktop.automations.v1";
const CONFIG_KEY_PATH = "desktop.automations";

export type ScheduleInterval = "manual" | "15m" | "hourly" | "daily";
export type ScheduledTaskRunStatus = "idle" | "running" | "succeeded" | "failed";

export interface ScheduledTask {
  id: string;
  name: string;
  prompt: string;
  workspace: string | null;
  schedule: ScheduleInterval;
  enabled: boolean;
  createdAt: number;
  lastRunAt: number | null;
  nextRunAt: number | null;
  lastThreadId: string | null;
  lastStatus: ScheduledTaskRunStatus;
  lastError: string | null;
}

const VALID_SCHEDULES: ReadonlySet<ScheduleInterval> = new Set([
  "manual",
  "15m",
  "hourly",
  "daily",
]);

const VALID_RUN_STATUSES: ReadonlySet<ScheduledTaskRunStatus> = new Set([
  "idle",
  "running",
  "succeeded",
  "failed",
]);

function isScheduleInterval(value: unknown): value is ScheduleInterval {
  return typeof value === "string" && VALID_SCHEDULES.has(value as ScheduleInterval);
}

function isRunStatus(value: unknown): value is ScheduledTaskRunStatus {
  return typeof value === "string" && VALID_RUN_STATUSES.has(value as ScheduledTaskRunStatus);
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonEmptyStringOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function newTaskId(nowMs: number): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const random = Math.random().toString(36).slice(2, 10);
  return `task-${nowMs.toString(36)}-${random}`;
}

export function intervalMsFor(schedule: ScheduleInterval): number | null {
  switch (schedule) {
    case "manual":
      return null;
    case "15m":
      return 15 * 60_000;
    case "hourly":
      return 60 * 60_000;
    case "daily":
      return 24 * 60 * 60_000;
  }
}

export function scheduleLabel(schedule: ScheduleInterval): string {
  switch (schedule) {
    case "manual":
      return "Manual only";
    case "15m":
      return "Every 15 minutes";
    case "hourly":
      return "Hourly";
    case "daily":
      return "Daily";
  }
}

export function computeNextRunAt(
  schedule: ScheduleInterval,
  enabled: boolean,
  fromMs?: number,
): number | null {
  if (!enabled) return null;
  const intervalMs = intervalMsFor(schedule);
  if (intervalMs === null) return null;
  const base =
    typeof fromMs === "number" && Number.isFinite(fromMs) ? fromMs : Date.now();
  return base + intervalMs;
}

function sanitizeLoadedTask(raw: unknown): ScheduledTask | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const id = nonEmptyStringOrNull(record.id);
  const name = nonEmptyStringOrNull(record.name);
  const prompt = nonEmptyStringOrNull(record.prompt);
  if (!id || !name || !prompt) {
    return null;
  }
  if (!isScheduleInterval(record.schedule)) {
    return null;
  }

  const schedule = record.schedule;
  const enabled = typeof record.enabled === "boolean" ? record.enabled : true;
  const createdAt = finiteNumberOrNull(record.createdAt) ?? Date.now();
  const lastRunAt = finiteNumberOrNull(record.lastRunAt);

  let nextRunAt = finiteNumberOrNull(record.nextRunAt);
  if (!enabled || schedule === "manual") {
    nextRunAt = null;
  } else if (nextRunAt === null) {
    nextRunAt = computeNextRunAt(schedule, true);
  }

  let lastStatus: ScheduledTaskRunStatus = isRunStatus(record.lastStatus)
    ? record.lastStatus
    : "idle";
  // Any task left marked "running" when the app closed/restarted is stale.
  if (lastStatus === "running") {
    lastStatus = "idle";
  }

  const workspace = nonEmptyStringOrNull(record.workspace);
  const lastThreadId = nonEmptyStringOrNull(record.lastThreadId);
  const lastError =
    typeof record.lastError === "string" && record.lastError.length > 0
      ? record.lastError
      : null;

  return {
    id,
    name,
    prompt,
    workspace,
    schedule,
    enabled,
    createdAt,
    lastRunAt,
    nextRunAt,
    lastThreadId,
    lastStatus,
    lastError,
  };
}

function sanitizeLoadedTasks(raw: unknown): ScheduledTask[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const tasks: ScheduledTask[] = [];
  for (const entry of raw) {
    const task = sanitizeLoadedTask(entry);
    if (!task || seen.has(task.id)) continue;
    seen.add(task.id);
    tasks.push(task);
  }
  return tasks;
}

function toConfigJsonTask(task: ScheduledTask): JsonValue {
  // TOML has no null value; omit nullable fields so config/value/write succeeds.
  const entry: Record<string, JsonValue> = {
    id: task.id,
    name: task.name,
    prompt: task.prompt,
    schedule: task.schedule,
    enabled: task.enabled,
    createdAt: finiteNumberOrNull(task.createdAt) ?? Date.now(),
    lastStatus: task.lastStatus,
  };
  if (task.workspace !== null) entry.workspace = task.workspace;
  const lastRunAt = finiteNumberOrNull(task.lastRunAt);
  if (lastRunAt !== null) entry.lastRunAt = lastRunAt;
  const nextRunAt = finiteNumberOrNull(task.nextRunAt);
  if (nextRunAt !== null) entry.nextRunAt = nextRunAt;
  if (task.lastThreadId !== null) entry.lastThreadId = task.lastThreadId;
  if (task.lastError !== null) entry.lastError = task.lastError;
  return entry;
}

export function hasSavedScheduledTasksInStorage(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) !== null;
  } catch {
    return false;
  }
}

export function loadScheduledTasks(): ScheduledTask[] {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];

  try {
    const parsed: unknown = JSON.parse(raw);
    return sanitizeLoadedTasks(parsed);
  } catch {
    return [];
  }
}

export function saveScheduledTasks(tasks: ReadonlyArray<ScheduledTask>): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(tasks));
  } catch {
    // Storage can be unavailable (privacy mode, sandboxed webview, quota).
  }
}

/**
 * Read and sanitize automations stored under `desktop.automations` in
 * `config.toml`. Returns `null` when that key is absent or malformed so
 * callers can distinguish an empty saved list from an unconfigured file.
 * Mirrors the loaded tasks into `localStorage` only when local storage has no
 * saved entry yet (for example after a WebView storage clear/rebuild).
 */
export function syncScheduledTasksFromConfig(
  configRecord: Record<string, unknown> | null | undefined,
): ScheduledTask[] | null {
  if (
    typeof configRecord !== "object" ||
    configRecord === null ||
    Array.isArray(configRecord)
  ) {
    return null;
  }
  const desktop = configRecord.desktop;
  if (typeof desktop !== "object" || desktop === null || Array.isArray(desktop)) {
    return null;
  }
  const rawAutomations = (desktop as Record<string, unknown>).automations;
  if (!Array.isArray(rawAutomations)) {
    return null;
  }
  const tasks = sanitizeLoadedTasks(rawAutomations);
  try {
    if (window.localStorage.getItem(STORAGE_KEY) === null) {
      saveScheduledTasks(tasks);
    }
  } catch {
    // Ignore unavailable storage (privacy mode, non-browser environments).
  }
  return tasks;
}

let pendingConfigPersistTasks: ScheduledTask[] | null = null;
let configPersistPromise: Promise<void> | null = null;

/**
 * Mirror automations into `config.toml` at `desktop.automations`, ignoring
 * offline or unsupported engine errors so `localStorage` remains non-blocking.
 * Serializes concurrent writes and coalesces queued snapshots to the latest one.
 */
export function persistScheduledTasksToConfig(
  tasks: ScheduledTask[],
): Promise<void> {
  pendingConfigPersistTasks = tasks.slice();
  if (configPersistPromise !== null) {
    return configPersistPromise;
  }
  configPersistPromise = (async () => {
    try {
      while (pendingConfigPersistTasks !== null) {
        const snapshot = pendingConfigPersistTasks;
        pendingConfigPersistTasks = null;
        try {
          const value: JsonValue = snapshot.map(toConfigJsonTask);
          await writeConfigValue({
            keyPath: CONFIG_KEY_PATH,
            value,
            mergeStrategy: "replace",
          });
        } catch {
          // Disconnected / unsupported engines ignore remote config persistence.
        }
      }
    } finally {
      configPersistPromise = null;
    }
  })();
  return configPersistPromise;
}

export function createScheduledTask(input: {
  name: string;
  prompt: string;
  workspace: string | null;
  schedule: ScheduleInterval;
  enabled?: boolean;
}): ScheduledTask {
  const name = input.name.trim();
  if (!name) {
    throw new Error("Task name cannot be empty.");
  }
  const prompt = input.prompt.trim();
  if (!prompt) {
    throw new Error("Task prompt cannot be empty.");
  }
  if (!isScheduleInterval(input.schedule)) {
    throw new Error("Invalid schedule interval.");
  }

  const now = Date.now();
  const enabled = input.enabled ?? true;
  const workspace = nonEmptyStringOrNull(input.workspace);

  return {
    id: newTaskId(now),
    name,
    prompt,
    workspace,
    schedule: input.schedule,
    enabled,
    createdAt: now,
    lastRunAt: null,
    nextRunAt: computeNextRunAt(input.schedule, enabled, now),
    lastThreadId: null,
    lastStatus: "idle",
    lastError: null,
  };
}

export function dueScheduledTasks(
  tasks: ReadonlyArray<ScheduledTask>,
  nowMs?: number,
): ScheduledTask[] {
  const now =
    typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  return tasks.filter(
    (task) =>
      task.enabled &&
      task.schedule !== "manual" &&
      task.lastStatus !== "running" &&
      task.nextRunAt !== null &&
      Number.isFinite(task.nextRunAt) &&
      task.nextRunAt <= now,
  );
}
