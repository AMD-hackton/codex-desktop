import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import {
  cleanThreadBackgroundTerminals,
  getThreadGoal,
  listThreadBackgroundTerminals,
  setThreadGoal,
  clearThreadGoal,
  terminateThreadBackgroundTerminal,
} from "../../lib/api/tasks";
import { getAppearanceSnapshot, subscribeAppearance } from "../../lib/appearance";
import { formatDuration } from "../../lib/format/duration";
import { stripControlChars } from "../../lib/format/safeText";
import { absoluteTime, relativeTime } from "../../lib/format/relativeTime";
import { formatTokens } from "../../lib/format/tokens";
import { truncateForDisplay } from "../../lib/format/truncate";
import type { Thread } from "../../lib/protocol/v2/Thread";
import type { ThreadBackgroundTerminal } from "../../lib/protocol/v2/ThreadBackgroundTerminal";
import type { ThreadGoal } from "../../lib/protocol/v2/ThreadGoal";
import type { ThreadGoalStatus } from "../../lib/protocol/v2/ThreadGoalStatus";
import {
  scheduleLabel,
  type ScheduleInterval,
  type ScheduledTask,
} from "../../lib/scheduledTasks";
import { mergeWorkspaces, workspaceName } from "../../lib/workspaces";
import { store } from "../../store/appStore";
import { Icon } from "../icons";
import "./rail-pages.css";

interface AutomationInput {
  name: string;
  prompt: string;
  workspace: string | null;
  schedule: ScheduleInterval;
  enabled: boolean;
}

export interface TasksPageProps {
  connected: boolean;
  cwd: string;
  activeThreadId: string | null;
  threads: ReadonlyArray<Thread>;
  workspaces: ReadonlyArray<string>;
  automations: ReadonlyArray<ScheduledTask>;
  runningTaskIds: ReadonlySet<string>;
  onCreateAutomation(input: AutomationInput): void;
  onUpdateAutomation?(id: string, patch: AutomationInput): void;
  onToggleAutomation(id: string, enabled: boolean): void;
  onRunAutomation(id: string): void;
  onDeleteAutomation(id: string): void;
  onOpenThread(threadId: string): void;
  onExit(): void;
}

type TasksTab = "automations" | "goals" | "processes";
type GoalFormStatus = "active" | "paused" | "complete";

type BackgroundProcessEntry = {
  threadId: string;
  terminal: ThreadBackgroundTerminal;
};

const TASKS_TABS: ReadonlyArray<{ id: TasksTab; label: string }> = [
  { id: "automations", label: "Automations" },
  { id: "goals", label: "Thread goals" },
  { id: "processes", label: "Background processes" },
];

const MAX_RECENT_THREADS = 20;
const SCHEDULE_OPTIONS: ReadonlyArray<ScheduleInterval> = [
  "manual",
  "15m",
  "hourly",
  "daily",
];

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function normalizeTimestampMs(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value < 1e12 ? value * 1000 : value;
}

function threadRecencyValue(thread: Thread): number {
  const candidates = [thread.recencyAt, thread.updatedAt, thread.createdAt];
  for (const candidate of candidates) {
    const ms = normalizeTimestampMs(candidate);
    if (ms > 0) return ms;
  }
  return 0;
}

function threadTitle(thread: Thread | undefined, fallbackId: string): string {
  if (!thread) return fallbackId;
  const named = stripControlChars(thread.name ?? "").trim();
  if (named) return named;
  const firstLine = stripControlChars(thread.preview ?? "")
    .trim()
    .split(/\r?\n/, 1)[0];
  if (firstLine) {
    return firstLine.length > 96 ? `${firstLine.slice(0, 96)}…` : firstLine;
  }
  return "Untitled thread";
}

function goalStatusLabel(status: ThreadGoalStatus): string {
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

function goalStatusBadgeClass(status: ThreadGoalStatus): string {
  switch (status) {
    case "active":
      return "rail-badge rail-badge--accent";
    case "paused":
      return "rail-badge rail-badge--warning";
    case "complete":
      return "rail-badge rail-badge--success";
    case "blocked":
    case "usageLimited":
    case "budgetLimited":
      return "rail-badge rail-badge--danger";
  }
}

function formatGoalTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0s";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  return formatDuration(seconds * 1000) || `${Math.round(seconds)}s`;
}

function formatRssKb(rssKb: bigint | number | null | undefined): string {
  if (rssKb === null || rssKb === undefined) return "";
  const numeric = typeof rssKb === "bigint" ? Number(rssKb) : rssKb;
  if (!Number.isFinite(numeric) || numeric <= 0) return "";
  if (numeric >= 1024) {
    return `${(numeric / 1024).toFixed(1)} MB`;
  }
  return `${Math.round(numeric)} KB`;
}

function formatNextRun(timestampMs: number, nowMs: number = Date.now()): string {
  const diffMs = timestampMs - nowMs;
  if (diffMs <= 0) return "due now";
  if (diffMs < 60_000) return "in <1m";
  if (diffMs < 60 * 60_000) return `in ${Math.max(1, Math.floor(diffMs / 60_000))}m`;
  if (diffMs < 24 * 60 * 60_000) {
    return `in ${Math.max(1, Math.floor(diffMs / (60 * 60_000)))}h`;
  }
  return `in ${Math.max(1, Math.floor(diffMs / (24 * 60 * 60_000)))}d`;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function automationStatusMeta(
  task: ScheduledTask,
  running: boolean,
): { label: string; className: string } {
  if (running || task.lastStatus === "running") {
    return { label: "Running…", className: "rail-badge rail-badge--accent" };
  }
  if (task.lastStatus === "failed" || Boolean(task.lastError)) {
    return { label: "Failed", className: "rail-badge rail-badge--danger" };
  }
  if (task.lastStatus === "succeeded") {
    return { label: "Succeeded", className: "rail-badge rail-badge--success" };
  }
  return { label: "Idle", className: "rail-badge rail-badge--neutral" };
}

export function TasksPage({
  connected,
  cwd,
  activeThreadId,
  threads,
  workspaces,
  automations,
  runningTaskIds,
  onCreateAutomation,
  onUpdateAutomation,
  onToggleAutomation,
  onRunAutomation,
  onDeleteAutomation,
  onOpenThread,
  onExit,
}: TasksPageProps): ReactElement {
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const isWorkMode = appearance.interfaceMode === "work";
  const [tab, setTab] = useState<TasksTab>("automations");
  const [query, setQuery] = useState("");

  const visibleTabs = useMemo(
    () => (isWorkMode ? TASKS_TABS.filter((entry) => entry.id !== "processes") : TASKS_TABS),
    [isWorkMode],
  );
  const activeTab: TasksTab = isWorkMode && tab === "processes" ? "automations" : tab;

  useEffect(() => {
    if (isWorkMode && tab === "processes") {
      setTab("automations");
    }
  }, [isWorkMode, tab]);

  // Create / edit automation dialog state
  const [createOpen, setCreateOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<ScheduledTask | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftPrompt, setDraftPrompt] = useState("");
  const [draftWorkspace, setDraftWorkspace] = useState("");
  const [draftSchedule, setDraftSchedule] = useState<ScheduleInterval>("manual");
  const [draftEnabled, setDraftEnabled] = useState(true);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const pointerDownOnBackdropRef = useRef(false);

  const shellRevision = useSyncExternalStore(
    store.subscribeShell,
    store.getShellSnapshot,
    store.getShellSnapshot,
  );
  const storeGoals = store.goalsByThread;
  const prevStoreGoalsRef = useRef<Record<string, ThreadGoal>>({});

  // Thread goals state
  const [goals, setGoals] = useState<ThreadGoal[]>([]);
  const [goalsLoading, setGoalsLoading] = useState(false);
  const [goalsSupported, setGoalsSupported] = useState(true);
  const [goalsError, setGoalsError] = useState("");
  const [goalBusyIds, setGoalBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [goalThreadId, setGoalThreadId] = useState<string>(
    () => activeThreadId || threads[0]?.id || "",
  );
  const [goalObjective, setGoalObjective] = useState("");
  const [goalBudget, setGoalBudget] = useState("");
  const [goalStatus, setGoalStatus] = useState<GoalFormStatus>("active");
  const [savingGoal, setSavingGoal] = useState(false);
  const goalsSeqRef = useRef(0);

  // Background processes state
  const [processes, setProcesses] = useState<BackgroundProcessEntry[]>([]);
  const [processesLoading, setProcessesLoading] = useState(false);
  const [processesSupported, setProcessesSupported] = useState(true);
  const [processesError, setProcessesError] = useState("");
  const [processBusyKeys, setProcessBusyKeys] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [cleaningProcesses, setCleaningProcesses] = useState(false);
  const processesSeqRef = useRef(0);

  const mountedRef = useRef(true);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const createOpenRef = useRef(createOpen);
  createOpenRef.current = createOpen;
  const queryRef = useRef(query);
  queryRef.current = query;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      goalsSeqRef.current += 1;
      processesSeqRef.current += 1;
    };
  }, []);

  // Escape: close modal dialog -> clear search -> exit page.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (createOpenRef.current) {
        event.preventDefault();
        setCreateOpen(false);
        return;
      }
      if (document.querySelector("dialog[open], [aria-modal='true']")) return;
      if (queryRef.current) {
        event.preventDefault();
        setQuery("");
        return;
      }
      event.preventDefault();
      onExit();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onExit]);

  // Sync native <dialog> element with `createOpen`.
  useEffect(() => {
    const dialog = dialogRef.current;
    pointerDownOnBackdropRef.current = false;
    if (!dialog) return;

    if (createOpen) {
      if (!dialog.open) {
        if (typeof dialog.showModal === "function") {
          dialog.showModal();
        } else {
          dialog.setAttribute("open", "");
        }
      }
      requestAnimationFrame(() => nameInputRef.current?.focus());
    } else {
      setEditingTask(null);
      if (dialog.open || dialog.hasAttribute("open")) {
        if (typeof dialog.close === "function") {
          dialog.close();
        } else {
          dialog.removeAttribute("open");
        }
      }
    }
  }, [createOpen]);

  // Mirror live `store.goalsByThread` updates into the Goals tab without
  // dropping goals loaded from historical threads that aren't in the store.
  useEffect(() => {
    if (!connected) return;
    const prev = prevStoreGoalsRef.current;
    if (prev === storeGoals) return;
    prevStoreGoalsRef.current = storeGoals;

    const changedGoals: ThreadGoal[] = [];
    const removedIds = new Set<string>();
    for (const [threadId, goal] of Object.entries(storeGoals)) {
      if (!Object.hasOwn(prev, threadId) || prev[threadId] !== goal) {
        changedGoals.push(goal);
      }
    }
    for (const threadId of Object.keys(prev)) {
      if (!Object.hasOwn(storeGoals, threadId)) {
        removedIds.add(threadId);
      }
    }
    if (changedGoals.length === 0 && removedIds.size === 0) return;

    setGoals((current) => {
      const byThread = new Map<string, ThreadGoal>();
      for (const item of current) {
        if (!removedIds.has(item.threadId)) {
          byThread.set(item.threadId, item);
        }
      }
      for (const goal of changedGoals) {
        byThread.set(goal.threadId, goal);
      }
      const next = [...byThread.values()];
      next.sort(
        (a, b) =>
          normalizeTimestampMs(b.updatedAt) - normalizeTimestampMs(a.updatedAt),
      );
      return next;
    });
  }, [connected, shellRevision, storeGoals]);

  const workspaceOptions = useMemo(
    () => mergeWorkspaces([cwd, ...workspaces]),
    [cwd, workspaces],
  );

  const threadById = useMemo(() => {
    const map = new Map<string, Thread>();
    for (const thread of threads) {
      map.set(thread.id, thread);
    }
    return map;
  }, [threads]);

  const recentThreads = useMemo(() => {
    const sorted = [...threads].sort(
      (a, b) => threadRecencyValue(b) - threadRecencyValue(a),
    );
    return sorted;
  }, [threads]);

  const candidateThreadIds = useMemo(() => {
    const ids: string[] = [];
    const seen = new Set<string>();
    if (activeThreadId) {
      seen.add(activeThreadId);
      ids.push(activeThreadId);
    }
    for (const thread of recentThreads) {
      if (ids.length >= MAX_RECENT_THREADS) break;
      if (seen.has(thread.id)) continue;
      seen.add(thread.id);
      ids.push(thread.id);
    }
    return ids;
  }, [activeThreadId, recentThreads]);

  const candidateThreadIdsKey = candidateThreadIds.join("\0");
  const candidateThreadIdsRef = useRef(candidateThreadIds);
  candidateThreadIdsRef.current = candidateThreadIds;

  const loadedProcessThreadIds = useMemo(
    () =>
      candidateThreadIds.filter((id) => {
        const thread = threadById.get(id);
        return thread?.status?.type !== "notLoaded";
      }),
    [candidateThreadIds, threadById],
  );
  const loadedProcessThreadIdsKey = loadedProcessThreadIds.join("\0");
  const loadedProcessThreadIdsRef = useRef(loadedProcessThreadIds);
  loadedProcessThreadIdsRef.current = loadedProcessThreadIds;

  const dialogWorkspaceOptions = useMemo(() => {
    if (editingTask?.workspace && !workspaceOptions.includes(editingTask.workspace)) {
      return [editingTask.workspace, ...workspaceOptions];
    }
    return workspaceOptions;
  }, [editingTask, workspaceOptions]);

  const targetThreadOptions = useMemo(() => {
    const options: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    if (activeThreadId) {
      seen.add(activeThreadId);
      options.push({
        id: activeThreadId,
        label: threadTitle(threadById.get(activeThreadId), activeThreadId),
      });
    }
    for (const thread of recentThreads) {
      if (seen.has(thread.id)) continue;
      seen.add(thread.id);
      options.push({
        id: thread.id,
        label: threadTitle(thread, thread.id),
      });
    }
    return options;
  }, [activeThreadId, recentThreads, threadById]);

  useEffect(() => {
    if (targetThreadOptions.length === 0) {
      if (goalThreadId !== "") setGoalThreadId("");
      return;
    }
    const stillValid = targetThreadOptions.some((opt) => opt.id === goalThreadId);
    if (!goalThreadId || !stillValid) {
      setGoalThreadId(activeThreadId || targetThreadOptions[0]?.id || "");
    }
  }, [activeThreadId, goalThreadId, targetThreadOptions]);

  const loadGoals = useCallback(async () => {
    const seq = ++goalsSeqRef.current;
    const ids = candidateThreadIdsRef.current;
    if (!connected || ids.length === 0) {
      setGoals([]);
      setGoalsLoading(false);
      setGoalsError("");
      setGoalsSupported(true);
      return;
    }

    setGoalsLoading(true);
    setGoalsError("");
    try {
      const settled = await Promise.allSettled(
        ids.map(async (threadId) => ({
          threadId,
          response: await getThreadGoal(threadId),
        })),
      );
      if (!mountedRef.current || seq !== goalsSeqRef.current) return;

      const loadedGoals: ThreadGoal[] = [];
      let anySupported = false;
      let firstError = "";

      for (const entry of settled) {
        if (entry.status === "fulfilled") {
          const { goal, supported } = entry.value.response;
          if (supported) anySupported = true;
          if (goal) loadedGoals.push(goal);
        } else if (!firstError) {
          firstError = errorMessage(entry.reason);
        }
      }

      loadedGoals.sort(
        (a, b) => normalizeTimestampMs(b.updatedAt) - normalizeTimestampMs(a.updatedAt),
      );

      setGoals(loadedGoals);
      setGoalsSupported(anySupported || settled.every((e) => e.status === "rejected"));
      if (firstError && loadedGoals.length === 0) {
        setGoalsError(firstError);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== goalsSeqRef.current) return;
      setGoalsError(errorMessage(err));
    } finally {
      if (mountedRef.current && seq === goalsSeqRef.current) {
        setGoalsLoading(false);
      }
    }
  }, [connected, candidateThreadIdsKey]);

  const loadProcesses = useCallback(async () => {
    const seq = ++processesSeqRef.current;
    const ids = loadedProcessThreadIdsRef.current;
    if (!connected || ids.length === 0) {
      setProcesses([]);
      setProcessesLoading(false);
      setProcessesError("");
      setProcessesSupported(true);
      return;
    }

    setProcessesLoading(true);
    setProcessesError("");
    try {
      const settled = await Promise.allSettled(
        ids.map(async (threadId) => ({
          threadId,
          response: await listThreadBackgroundTerminals({ threadId }),
        })),
      );
      if (!mountedRef.current || seq !== processesSeqRef.current) return;

      const loaded: BackgroundProcessEntry[] = [];
      const seenKeys = new Set<string>();
      let anySupported = false;
      let firstError = "";

      for (const entry of settled) {
        if (entry.status === "fulfilled") {
          const { threadId, response } = entry.value;
          if (response.supported) anySupported = true;
          for (const terminal of response.data) {
            const key = `${threadId}:${terminal.processId}`;
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            loaded.push({ threadId, terminal });
          }
        } else if (!firstError) {
          firstError = errorMessage(entry.reason);
        }
      }

      setProcesses(loaded);
      setProcessesSupported(anySupported || settled.every((e) => e.status === "rejected"));
      if (firstError && loaded.length === 0) {
        setProcessesError(firstError);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== processesSeqRef.current) return;
      setProcessesError(errorMessage(err));
    } finally {
      if (mountedRef.current && seq === processesSeqRef.current) {
        setProcessesLoading(false);
      }
    }
  }, [connected, loadedProcessThreadIdsKey]);

  useEffect(() => {
    if (activeTab === "goals") {
      void loadGoals();
    } else if (activeTab === "processes" && !isWorkMode) {
      void loadProcesses();
    }
  }, [activeTab, isWorkMode, loadGoals, loadProcesses]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredAutomations = useMemo(() => {
    if (!normalizedQuery) return automations;
    return automations.filter((task) => {
      const wsLabel = task.workspace
        ? workspaceName(task.workspace) || task.workspace
        : "Default workspace";
      const haystack = [
        task.name,
        task.prompt,
        task.workspace ?? "",
        wsLabel,
        scheduleLabel(task.schedule),
      ]
        .join("\n")
        .toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [automations, normalizedQuery]);

  const filteredGoals = useMemo(() => {
    if (!normalizedQuery) return goals;
    return goals.filter((goal) => {
      const thread = threadById.get(goal.threadId);
      const title = threadTitle(thread, goal.threadId);
      const haystack = [
        title,
        goal.objective,
        goalStatusLabel(goal.status),
        thread?.cwd ?? "",
      ]
        .join("\n")
        .toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [goals, normalizedQuery, threadById]);

  const filteredProcesses = useMemo(() => {
    if (!normalizedQuery) return processes;
    return processes.filter(({ threadId, terminal }) => {
      const thread = threadById.get(threadId);
      const title = threadTitle(thread, threadId);
      const haystack = [
        terminal.command,
        terminal.cwd,
        isFiniteNumber(terminal.osPid) ? String(terminal.osPid) : "",
        title,
      ]
        .join("\n")
        .toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [processes, normalizedQuery, threadById]);

  const hasAnyProcessTelemetry = useMemo(
    () =>
      processes.some(
        ({ terminal }) =>
          isFiniteNumber(terminal.osPid) ||
          isFiniteNumber(terminal.cpuPercent) ||
          Boolean(formatRssKb(terminal.rssKb)),
      ),
    [processes],
  );

  const openCreateDialog = () => {
    setEditingTask(null);
    setDraftName("");
    setDraftPrompt("");
    setDraftWorkspace("");
    setDraftSchedule("manual");
    setDraftEnabled(true);
    setCreateOpen(true);
  };

  const openEditDialog = (task: ScheduledTask) => {
    setEditingTask(task);
    setDraftName(task.name);
    setDraftPrompt(task.prompt);
    setDraftWorkspace(task.workspace ?? "");
    setDraftSchedule(task.schedule);
    setDraftEnabled(task.enabled);
    setCreateOpen(true);
  };

  const submitAutomationDialog = () => {
    const name = draftName.trim();
    const prompt = draftPrompt.trim();
    if (!name || !prompt) return;
    const payload: AutomationInput = {
      name,
      prompt,
      workspace: draftWorkspace || null,
      schedule: draftSchedule,
      enabled: draftEnabled,
    };
    if (editingTask) {
      if (onUpdateAutomation) {
        onUpdateAutomation(editingTask.id, payload);
      } else {
        // Fallback until the host shell wires `onUpdateAutomation`.
        onCreateAutomation(payload);
        onDeleteAutomation(editingTask.id);
      }
    } else {
      onCreateAutomation(payload);
    }
    setCreateOpen(false);
    setEditingTask(null);
  };

  const setGoalBusy = (threadId: string, busy: boolean) => {
    setGoalBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(threadId);
      else next.delete(threadId);
      return next;
    });
  };

  const handleSaveGoal = async () => {
    if (!connected || savingGoal || !goalThreadId) return;
    const objective = goalObjective.trim();
    if (!objective) return;

    let tokenBudget: number | null = null;
    const budgetRaw = goalBudget.trim();
    if (budgetRaw) {
      const parsed = Number(budgetRaw);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setGoalsError("Token budget must be a positive number.");
        return;
      }
      tokenBudget = Math.floor(parsed);
    }

    setSavingGoal(true);
    setGoalsError("");
    try {
      const saved = await setThreadGoal({
        threadId: goalThreadId,
        objective,
        status: goalStatus,
        tokenBudget,
      });
      if (!mountedRef.current) return;
      setGoals((prev) => {
        const without = prev.filter((item) => item.threadId !== saved.threadId);
        return [saved, ...without];
      });
      setGoalObjective("");
      setGoalBudget("");
      setGoalsSupported(true);
    } catch (err) {
      if (!mountedRef.current) return;
      setGoalsError(errorMessage(err));
    } finally {
      if (mountedRef.current) setSavingGoal(false);
    }
  };

  const handleToggleGoalStatus = async (goal: ThreadGoal) => {
    if (!connected || goalBusyIds.has(goal.threadId)) return;
    const nextStatus: ThreadGoalStatus =
      goal.status === "active" ? "paused" : "active";
    setGoalBusy(goal.threadId, true);
    setGoalsError("");
    try {
      const updated = await setThreadGoal({
        threadId: goal.threadId,
        status: nextStatus,
      });
      if (!mountedRef.current) return;
      setGoals((prev) =>
        prev.map((item) => (item.threadId === updated.threadId ? updated : item)),
      );
    } catch (err) {
      if (!mountedRef.current) return;
      setGoalsError(errorMessage(err));
    } finally {
      if (mountedRef.current) setGoalBusy(goal.threadId, false);
    }
  };

  const handleClearGoal = async (threadId: string) => {
    if (!connected || goalBusyIds.has(threadId)) return;
    setGoalBusy(threadId, true);
    setGoalsError("");
    try {
      await clearThreadGoal(threadId);
      if (!mountedRef.current) return;
      setGoals((prev) => prev.filter((item) => item.threadId !== threadId));
    } catch (err) {
      if (!mountedRef.current) return;
      setGoalsError(errorMessage(err));
    } finally {
      if (mountedRef.current) setGoalBusy(threadId, false);
    }
  };

  const setProcessBusy = (key: string, busy: boolean) => {
    setProcessBusyKeys((prev) => {
      const next = new Set(prev);
      if (busy) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const handleTerminateProcess = async (
    threadId: string,
    terminal: ThreadBackgroundTerminal,
  ) => {
    const key = `${threadId}:${terminal.processId}`;
    if (!connected || processBusyKeys.has(key)) return;
    setProcessBusy(key, true);
    setProcessesError("");
    try {
      const res = await terminateThreadBackgroundTerminal({
        threadId,
        processId: terminal.processId,
      });
      if (!mountedRef.current) return;
      if (!res?.terminated) {
        setProcessesError(
          `Process ${terminal.processId} was not terminated by the engine (it may have already exited or could not be stopped).`,
        );
        return;
      }
      setProcesses((prev) =>
        prev.filter(
          (entry) =>
            !(
              entry.threadId === threadId &&
              entry.terminal.processId === terminal.processId
            ),
        ),
      );
    } catch (err) {
      if (!mountedRef.current) return;
      setProcessesError(errorMessage(err));
    } finally {
      if (mountedRef.current) setProcessBusy(key, false);
    }
  };

  const handleCleanProcesses = async () => {
    if (!connected || cleaningProcesses) return;
    const activeThreadLoaded =
      activeThreadId && threadById.get(activeThreadId)?.status?.type !== "notLoaded"
        ? [activeThreadId]
        : [];
    const targetIds = [
      ...new Set([
        ...processes.map((entry) => entry.threadId),
        ...activeThreadLoaded,
        ...(processes.length === 0 && activeThreadLoaded.length === 0
          ? loadedProcessThreadIds
          : []),
      ]),
    ].filter((id) => threadById.get(id)?.status?.type !== "notLoaded");
    if (targetIds.length === 0) return;

    setCleaningProcesses(true);
    setProcessesError("");
    try {
      const settled = await Promise.allSettled(
        targetIds.map((threadId) => cleanThreadBackgroundTerminals(threadId)),
      );
      if (!mountedRef.current) return;
      const errors: string[] = [];
      for (const entry of settled) {
        if (entry.status === "rejected") {
          const msg = errorMessage(entry.reason);
          if (msg) errors.push(msg);
        }
      }
      await loadProcesses();
      if (!mountedRef.current) return;
      if (errors.length > 0) {
        setProcessesError(
          errors.length === 1
            ? `Failed to clean finished processes: ${errors[0]}`
            : `Failed to clean finished processes on ${errors.length} threads: ${errors[0]}`,
        );
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setProcessesError(errorMessage(err));
    } finally {
      if (mountedRef.current) setCleaningProcesses(false);
    }
  };

  const onTabKeyDown = (index: number, event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (visibleTabs.length === 0) return;
    let next: number;
    switch (event.key) {
      case "ArrowRight":
        next = (index + 1) % visibleTabs.length;
        break;
      case "ArrowLeft":
        next = (index - 1 + visibleTabs.length) % visibleTabs.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = visibleTabs.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const target = visibleTabs[next];
    if (!target) return;
    setTab(target.id);
    tabRefs.current[next]?.focus();
  };

  return (
    <div className="rail-page">
      <div className="rail-scroll">
        <header className="rail-header">
          <div className="rail-header__heading">
            <h1 className="rail-title">Tasks</h1>
            <p className="rail-subtitle">
              {isWorkMode
                ? "Automations and active thread goals."
                : "Automations, active thread goals, and background terminal processes."}{" "}
              Runs while Codex Desktop is open or kept in the menu bar.
            </p>
          </div>
          <div className="rail-header__controls">
            <label className="rail-search">
              <Icon name="search" size={15} />
              <input
                type="search"
                aria-label="Search tasks"
                placeholder="Search tasks…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <button
              type="button"
              className="rail-button rail-button--primary"
              onClick={openCreateDialog}
            >
              <Icon name="plus" size={14} />
              <span>New automation</span>
            </button>
          </div>
        </header>

        <div className="rail-toolbar">
          <div className="rail-tabs" role="tablist" aria-label="Tasks sections">
            {visibleTabs.map((tabItem, index) => {
              const selected = activeTab === tabItem.id;
              const count =
                tabItem.id === "automations"
                  ? automations.length
                  : tabItem.id === "goals"
                    ? goals.length
                    : processes.length;
              return (
                <button
                  key={tabItem.id}
                  ref={(node) => {
                    tabRefs.current[index] = node;
                  }}
                  type="button"
                  role="tab"
                  id={`tasks-tab-${tabItem.id}`}
                  aria-selected={selected}
                  aria-controls="tasks-tabpanel"
                  tabIndex={selected ? 0 : -1}
                  className="rail-tab"
                  onClick={() => setTab(tabItem.id)}
                  onKeyDown={(event) => onTabKeyDown(index, event)}
                >
                  <span>{tabItem.label}</span>
                  {count > 0 && <span className="rail-tab__count">{count}</span>}
                </button>
              );
            })}
          </div>
        </div>

        <div
          id="tasks-tabpanel"
          role="tabpanel"
          aria-labelledby={`tasks-tab-${activeTab}`}
          className="rail-panel"
        >
          {activeTab === "automations" && (
            <>
              {!connected && (
                <p className="rail-notice" role="status">
                  Engine disconnected. Reconnect to run automations immediately.
                </p>
              )}
              {automations.length === 0 ? (
                <div className="rail-empty">
                  <Icon name="calendar-check" size={22} />
                  <p className="rail-empty__title">No automations yet</p>
                  <p className="rail-empty__helper">
                    Create a scheduled automation to run a prompt manually or on an interval.
                  </p>
                  <button
                    type="button"
                    className="rail-button rail-button--primary"
                    onClick={openCreateDialog}
                  >
                    <Icon name="plus" size={14} />
                    <span>New automation</span>
                  </button>
                </div>
              ) : filteredAutomations.length === 0 ? (
                <div className="rail-empty">
                  <Icon name="search" size={22} />
                  <p className="rail-empty__title">No matching automations</p>
                  <p className="rail-empty__helper">
                    Try a different search query or clear your search filter.
                  </p>
                </div>
              ) : (
                <ul className="rail-stack" aria-label="Automations">
                  {filteredAutomations.map((task) => {
                    const isRunning = runningTaskIds.has(task.id);
                    const status = automationStatusMeta(task, isRunning);
                    const wsLabel = task.workspace
                      ? workspaceName(task.workspace) || task.workspace
                      : "Default workspace";
                    const promptPreview = truncateForDisplay(
                      stripControlChars(task.prompt),
                      280,
                    );
                    const lastRunMs = normalizeTimestampMs(task.lastRunAt);
                    const lastRunAbs = lastRunMs > 0 ? absoluteTime(lastRunMs) : "";
                    const nextRunMs =
                      task.enabled && task.schedule !== "manual"
                        ? normalizeTimestampMs(task.nextRunAt)
                        : 0;
                    const nextRunAbs = nextRunMs > 0 ? absoluteTime(nextRunMs) : "";

                    return (
                      <li key={task.id} className="rail-card">
                        <div className="rail-card__head">
                          <div className="rail-card__main">
                            <div className="rail-card__title-row">
                              <h2 className="rail-card__title">{task.name}</h2>
                              <span className="rail-badge rail-badge--neutral">
                                <Icon name="clock" size={11} />
                                <span>{scheduleLabel(task.schedule)}</span>
                              </span>
                              <span
                                className="rail-badge rail-badge--neutral"
                                title={task.workspace ?? "Default workspace"}
                              >
                                <Icon name="folder" size={11} />
                                <span>{wsLabel}</span>
                              </span>
                              <span className={status.className}>{status.label}</span>
                            </div>
                            {(lastRunMs > 0 || nextRunMs > 0) && (
                              <div className="rail-card__meta">
                                {lastRunMs > 0 && (
                                  <span title={lastRunAbs || undefined}>
                                    Last run {relativeTime(lastRunMs)}
                                  </span>
                                )}
                                {nextRunMs > 0 && (
                                  <span title={nextRunAbs || undefined}>
                                    Next run {formatNextRun(nextRunMs)}
                                    {nextRunAbs ? ` (${nextRunAbs})` : ""}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                          <div className="rail-card__actions">
                            <button
                              type="button"
                              role="switch"
                              className="rail-switch"
                              aria-checked={task.enabled}
                              aria-label={`Enable ${task.name}`}
                              title={task.enabled ? "Enabled" : "Disabled"}
                              onClick={() => onToggleAutomation(task.id, !task.enabled)}
                            >
                              <span className="rail-switch__thumb" />
                            </button>
                            <button
                              type="button"
                              className="rail-button rail-button--sm"
                              aria-label={`Run ${task.name} now`}
                              disabled={!connected || isRunning || task.lastStatus === "running"}
                              onClick={() => onRunAutomation(task.id)}
                            >
                              {isRunning || task.lastStatus === "running" ? "Running…" : "Run now"}
                            </button>
                            <button
                              type="button"
                              className="rail-button rail-button--sm"
                              aria-label={`Edit ${task.name}`}
                              disabled={isRunning || task.lastStatus === "running"}
                              onClick={() => openEditDialog(task)}
                            >
                              Edit
                            </button>
                            {task.lastThreadId && (
                              <button
                                type="button"
                                className="rail-button rail-button--sm"
                                onClick={() => {
                                  if (task.lastThreadId) onOpenThread(task.lastThreadId);
                                }}
                              >
                                Open last run
                              </button>
                            )}
                            <button
                              type="button"
                              className="rail-button rail-button--sm rail-button--danger"
                              aria-label={`Delete ${task.name}`}
                              onClick={() => onDeleteAutomation(task.id)}
                            >
                              <Icon name="trash" size={13} />
                              <span>Delete</span>
                            </button>
                          </div>
                        </div>

                        <p className="rail-snippet">
                          {promptPreview.text}
                          {promptPreview.truncated ? "…" : ""}
                        </p>

                        {task.lastError && (
                          <p className="rail-error" role="alert">
                            {stripControlChars(task.lastError)}
                          </p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}

          {activeTab === "goals" && (
            <>
              {!connected && (
                <p className="rail-notice" role="status">
                  Connect to the engine to view and manage thread goals.
                </p>
              )}
              {connected && !goalsSupported && (
                <p className="rail-notice" role="status">
                  Thread goals are not supported by the connected engine version.
                </p>
              )}
              {goalsError && (
                <p className="rail-error" role="alert">
                  {goalsError}
                </p>
              )}

              <form
                className="rail-form-card"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleSaveGoal();
                }}
              >
                <div className="rail-section__header">
                  <h2 className="rail-form-card__title">Set thread goal</h2>
                  <button
                    type="button"
                    className="rail-button rail-button--sm"
                    disabled={!connected || goalsLoading}
                    onClick={() => void loadGoals()}
                  >
                    <Icon name="refresh" size={13} />
                    <span>Refresh</span>
                  </button>
                </div>

                <div className="rail-form-grid">
                  <label className="rail-field">
                    <span className="rail-field__label">Target thread</span>
                    <select
                      className="rail-select"
                      aria-label="Target thread"
                      value={goalThreadId}
                      disabled={targetThreadOptions.length === 0}
                      onChange={(event) => setGoalThreadId(event.target.value)}
                    >
                      {targetThreadOptions.length === 0 ? (
                        <option value="">No threads available</option>
                      ) : (
                        targetThreadOptions.map((option) => (
                          <option key={option.id} value={option.id}>
                            {option.label}
                          </option>
                        ))
                      )}
                    </select>
                  </label>

                  <label className="rail-field">
                    <span className="rail-field__label">Goal status</span>
                    <select
                      className="rail-select"
                      aria-label="Goal status"
                      value={goalStatus}
                      onChange={(event) =>
                        setGoalStatus(event.target.value as GoalFormStatus)
                      }
                    >
                      <option value="active">Active</option>
                      <option value="paused">Paused</option>
                      <option value="complete">Complete</option>
                    </select>
                  </label>

                  <label className="rail-field">
                    <span className="rail-field__label">Goal objective</span>
                    <input
                      type="text"
                      className="rail-input"
                      aria-label="Goal objective"
                      placeholder="Complete verification and summarize changes…"
                      value={goalObjective}
                      onChange={(event) => setGoalObjective(event.target.value)}
                    />
                  </label>

                  <label className="rail-field">
                    <span className="rail-field__label">Token budget</span>
                    <input
                      type="number"
                      min={1}
                      step={1}
                      className="rail-input"
                      aria-label="Token budget"
                      placeholder="Optional (e.g. 50000)"
                      value={goalBudget}
                      onChange={(event) => setGoalBudget(event.target.value)}
                    />
                  </label>
                </div>

                <div className="rail-form-actions">
                  <button
                    type="submit"
                    className="rail-button rail-button--primary"
                    disabled={
                      !connected ||
                      savingGoal ||
                      !goalThreadId ||
                      !goalObjective.trim()
                    }
                  >
                    {savingGoal ? "Saving…" : "Save goal"}
                  </button>
                </div>
              </form>

              {goalsLoading && goals.length === 0 ? (
                <p className="rail-muted">Loading thread goals…</p>
              ) : filteredGoals.length === 0 ? (
                <div className="rail-empty">
                  <Icon name="agent" size={22} />
                  <p className="rail-empty__title">
                    {normalizedQuery ? "No matching thread goals" : "No active thread goals"}
                  </p>
                  <p className="rail-empty__helper">
                    {normalizedQuery
                      ? "Try a different search query."
                      : "Set a goal above to track objective, status, and token budget on a thread."}
                  </p>
                </div>
              ) : (
                <ul className="rail-stack" aria-label="Thread goals">
                  {filteredGoals.map((goal) => {
                    const thread = threadById.get(goal.threadId);
                    const title = threadTitle(thread, goal.threadId);
                    const busy = goalBusyIds.has(goal.threadId);
                    const tokenUsageText =
                      goal.tokenBudget !== null
                        ? `${formatTokens(goal.tokensUsed)} / ${formatTokens(goal.tokenBudget)} tokens`
                        : `${formatTokens(goal.tokensUsed)} tokens`;

                    return (
                      <li key={goal.threadId} className="rail-card">
                        <div className="rail-card__head">
                          <div className="rail-card__main">
                            <div className="rail-card__title-row">
                              <h2 className="rail-card__title">{title}</h2>
                              <span className={goalStatusBadgeClass(goal.status)}>
                                {goalStatusLabel(goal.status)}
                              </span>
                            </div>
                            <p className="rail-card__desc">
                              {stripControlChars(goal.objective)}
                            </p>
                            <div className="rail-card__meta">
                              <span>{tokenUsageText}</span>
                              <span>Time: {formatGoalTime(goal.timeUsedSeconds)}</span>
                            </div>
                          </div>

                          <div className="rail-card__actions">
                            <button
                              type="button"
                              className="rail-button rail-button--sm"
                              disabled={!connected || busy}
                              onClick={() => void handleToggleGoalStatus(goal)}
                            >
                              {goal.status === "active"
                                ? "Pause"
                                : goal.status === "complete"
                                  ? "Reopen"
                                  : "Resume"}
                            </button>
                            <button
                              type="button"
                              className="rail-button rail-button--sm rail-button--danger"
                              aria-label={`Clear goal for ${title}`}
                              disabled={!connected || busy}
                              onClick={() => void handleClearGoal(goal.threadId)}
                            >
                              Clear goal
                            </button>
                            <button
                              type="button"
                              className="rail-button rail-button--sm"
                              onClick={() => onOpenThread(goal.threadId)}
                            >
                              Open chat
                            </button>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}

          {!isWorkMode && activeTab === "processes" && (
            <>
              <div className="rail-section__header">
                <div>
                  <h2 className="rail-section__title">Background terminal processes</h2>
                  <p className="rail-muted">
                    Inspect and terminate running background terminals across recent threads.
                  </p>
                </div>
                <div className="rail-toolbar__group">
                  <button
                    type="button"
                    className="rail-button rail-button--sm"
                    disabled={!connected || processesLoading}
                    onClick={() => void loadProcesses()}
                  >
                    <Icon name="refresh" size={13} />
                    <span>Refresh processes</span>
                  </button>
                  <button
                    type="button"
                    className="rail-button rail-button--sm"
                    disabled={
                      !connected ||
                      cleaningProcesses ||
                      (processes.length === 0 && loadedProcessThreadIds.length === 0)
                    }
                    onClick={() => void handleCleanProcesses()}
                  >
                    <span>{cleaningProcesses ? "Cleaning…" : "Clean finished"}</span>
                  </button>
                </div>
              </div>

              {!connected && (
                <p className="rail-notice" role="status">
                  Connect to the engine to inspect background terminal processes.
                </p>
              )}
              {connected && !processesSupported && (
                <p className="rail-notice" role="status">
                  Background terminal inspection is not supported by the connected engine version.
                </p>
              )}
              {processesError && (
                <p className="rail-error" role="alert">
                  {processesError}
                </p>
              )}

              {processesLoading && processes.length === 0 ? (
                <p className="rail-muted">Loading background processes…</p>
              ) : filteredProcesses.length === 0 ? (
                <div className="rail-empty">
                  <Icon name="terminal" size={22} />
                  <p className="rail-empty__title">
                    {normalizedQuery
                      ? "No matching background processes"
                      : "No active background processes"}
                  </p>
                  <p className="rail-empty__helper">
                    {normalizedQuery
                      ? "Try a different search query."
                      : "Long-running commands spawned in recent threads appear here."}
                  </p>
                </div>
              ) : (
                <>
                  {!hasAnyProcessTelemetry && (
                    <p className="rail-muted">
                      Process telemetry (PID, CPU, memory) is not reported by this engine.
                    </p>
                  )}
                  <ul className="rail-stack" aria-label="Background processes">
                    {filteredProcesses.map(({ threadId, terminal }) => {
                      const key = `${threadId}:${terminal.processId}`;
                      const busy = processBusyKeys.has(key);
                      const thread = threadById.get(threadId);
                      const title = threadTitle(thread, threadId);
                      const cleanCommand = stripControlChars(terminal.command);
                      const cleanCwd = stripControlChars(terminal.cwd);
                      const rssLabel = formatRssKb(terminal.rssKb);

                      return (
                        <li key={key} className="rail-card">
                          <div className="rail-card__head">
                            <div className="rail-card__main">
                              <div className="rail-card__title-row">
                                <code className="rail-card__title rail-mono">
                                  {cleanCommand}
                                </code>
                                {isFiniteNumber(terminal.osPid) && (
                                  <span className="rail-badge rail-badge--neutral">
                                    PID {terminal.osPid}
                                  </span>
                                )}
                                {isFiniteNumber(terminal.cpuPercent) && (
                                  <span className="rail-badge rail-badge--neutral">
                                    {terminal.cpuPercent.toFixed(1)}% CPU
                                  </span>
                                )}
                                {rssLabel && (
                                  <span className="rail-badge rail-badge--neutral">
                                    {rssLabel}
                                  </span>
                                )}
                              </div>
                              <div className="rail-card__meta">
                                <span className="rail-chip" title={cleanCwd}>
                                  <Icon name="folder" size={12} />
                                  <span>{cleanCwd}</span>
                                </span>
                                <span>Thread: {title}</span>
                              </div>
                            </div>

                            <div className="rail-card__actions">
                              <button
                                type="button"
                                className="rail-button rail-button--sm"
                                onClick={() => onOpenThread(threadId)}
                              >
                                Open chat
                              </button>
                              <button
                                type="button"
                                className="rail-button rail-button--sm rail-button--danger"
                                title={`Terminate process ${terminal.processId}`}
                                disabled={!connected || busy}
                                onClick={() => void handleTerminateProcess(threadId, terminal)}
                              >
                                <Icon name="stop" size={12} />
                                <span>{busy ? "Terminating…" : "Terminate"}</span>
                              </button>
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </>
          )}
        </div>
      </div>

      <dialog
        ref={dialogRef}
        className="rail-dialog"
        aria-modal="true"
        aria-label={editingTask ? "Edit automation" : "New automation"}
        onCancel={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setCreateOpen(false);
        }}
        onClose={(event) => {
          event.stopPropagation();
          if (createOpenRef.current) setCreateOpen(false);
        }}
        onPointerDown={(event) => {
          pointerDownOnBackdropRef.current =
            event.button === 0 && event.target === dialogRef.current;
        }}
        onPointerCancel={() => {
          pointerDownOnBackdropRef.current = false;
        }}
        onClick={(event) => {
          const startedOnBackdrop = pointerDownOnBackdropRef.current;
          pointerDownOnBackdropRef.current = false;
          if (startedOnBackdrop && event.target === dialogRef.current) {
            event.stopPropagation();
            setCreateOpen(false);
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            event.preventDefault();
            setCreateOpen(false);
          }
        }}
      >
        <form
          className="rail-dialog__shell"
          method="dialog"
          onSubmit={(event) => {
            event.preventDefault();
            submitAutomationDialog();
          }}
        >
          <div className="rail-dialog__head">
            <h2 className="rail-dialog__title">
              {editingTask ? "Edit automation" : "New automation"}
            </h2>
            <button
              type="button"
              className="rail-icon-button"
              aria-label="Close dialog"
              onClick={() => setCreateOpen(false)}
            >
              <Icon name="x" size={16} />
            </button>
          </div>

          <label className="rail-field">
            <span className="rail-field__label">Automation name</span>
            <input
              ref={nameInputRef}
              type="text"
              className="rail-input"
              aria-label="Automation name"
              placeholder={
                isWorkMode ? "Weekly progress briefing" : "Daily repository health check"
              }
              value={draftName}
              onChange={(event) => setDraftName(event.target.value)}
            />
          </label>

          <label className="rail-field">
            <span className="rail-field__label">Prompt</span>
            <textarea
              className="rail-textarea"
              aria-label="Prompt"
              placeholder={
                isWorkMode
                  ? "Summarize key updates and create a clean report…"
                  : "Run the test suite and summarize any regressions…"
              }
              value={draftPrompt}
              onChange={(event) => setDraftPrompt(event.target.value)}
            />
          </label>

          <div className="rail-form-grid">
            <label className="rail-field">
              <span className="rail-field__label">Workspace</span>
              <select
                className="rail-select"
                aria-label="Workspace"
                value={draftWorkspace}
                onChange={(event) => setDraftWorkspace(event.target.value)}
              >
                <option value="">Default workspace</option>
                {dialogWorkspaceOptions.map((path) => (
                  <option key={path} value={path}>
                    {workspaceName(path) || path}
                  </option>
                ))}
              </select>
            </label>

            <label className="rail-field">
              <span className="rail-field__label">Schedule</span>
              <select
                className="rail-select"
                aria-label="Schedule"
                value={draftSchedule}
                onChange={(event) =>
                  setDraftSchedule(event.target.value as ScheduleInterval)
                }
              >
                {SCHEDULE_OPTIONS.map((interval) => (
                  <option key={interval} value={interval}>
                    {scheduleLabel(interval)}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className="rail-checkbox">
            <input
              type="checkbox"
              checked={draftEnabled}
              onChange={(event) => setDraftEnabled(event.target.checked)}
            />
            <span>Enabled</span>
          </label>

          <div className="rail-dialog__actions">
            <button
              type="button"
              className="rail-button"
              onClick={() => setCreateOpen(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="rail-button rail-button--primary"
              disabled={!draftName.trim() || !draftPrompt.trim()}
            >
              {editingTask ? "Save changes" : "Create automation"}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
