import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  MAX_ATTACHMENTS,
  attachmentFromBrowserFile,
  attachmentFromPath,
  attachmentFromSkill,
  attachmentsFromPaths,
  buildTurnInputs,
  pickOsFiles,
  type ComposerAttachment,
} from "../lib/api/attachments";
import {
  createDictationController,
  isDictationSupported,
  type DictationController,
} from "../lib/api/dictation";
import { listCollaborationModes } from "../lib/api/interactions";
import { runThreadShellCommand } from "../lib/api/advanced";
import { compactThread } from "../lib/api/threads";
import { createClientUserMessageId, interruptTurn, startTurn, steerTurn } from "../lib/api/turns";
import { getAppearanceSnapshot, subscribeAppearance } from "../lib/appearance";
import { detectActiveMention, removeMentionToken } from "../lib/composerMentions";
import {
  activeContextTokens,
  isContextOverflowErrorText,
  resolveContextWindow,
  resolveRouterModelContextWindow,
  validContextWindow,
} from "../lib/format/tokens";
import { WORK_MODE_DEVELOPER_INSTRUCTIONS } from "../lib/app/workMode";
import type { CollaborationMode } from "../lib/protocol/CollaborationMode";
import type { ModeKind } from "../lib/protocol/ModeKind";
import type { ReasoningEffort } from "../lib/protocol/ReasoningEffort";
import type { CollaborationModeMask } from "../lib/protocol/v2/CollaborationModeMask";
import {
  MAX_QUEUED_MESSAGES,
  createQueuedTurnMessage,
  enqueueForThread,
  getThreadQueue,
  loadTurnQueue,
  prependQueuedForThread,
  removeQueuedForThread,
  saveTurnQueue,
  shiftQueuedForThread,
  type QueuedTurnMessage,
} from "../lib/turnQueue";
import { store } from "../store/appStore";
import { AttachPopover } from "./composer/AttachPopover";
import { ComposerInput } from "./composer/ComposerInput";
import { ContextWindowMeter } from "./composer/ContextWindowMeter";
import { InlineMentionPalette, type InlineMentionSkill } from "./composer/InlineMentionPalette";
import {
  SlashCommandPalette,
  findExactSlashCommand,
  type SlashCommand,
} from "./composer/SlashCommandPalette";
import { Icon } from "./icons";

/** Commands the shell can actually run; the palette never lists dead entries. */
const SLASH_COMMANDS: SlashCommand[] = [
  { name: "new", description: "Start a new chat", category: "Session" },
  { name: "fork", description: "Fork this conversation into a new thread", category: "Session" },
  { name: "plan", description: "Toggle read-only Plan mode", category: "Mode" },
  { name: "review", description: "Run a structured code review", category: "Session" },
  { name: "diff", description: "Open Git diff viewer for this workspace", category: "Tools" },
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
  { name: "compact", description: "Summarize the conversation to free up context", category: "Session" },
  { name: "share", description: "Share or export this conversation", category: "Session" },
  { name: "remote", description: "Open Remote Control pairing settings", category: "Tools" },
  { name: "mcp", description: "Inspect MCP server tools and resources", category: "Tools" },
  { name: "security", description: "Open Security, Guardian & Sandbox settings", category: "Settings" },
];

const WORK_MODE_HIDDEN_SLASH_COMMANDS = new Set([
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

const AWAITING_TURN_START_TIMEOUT_MS = 2500;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Bridge to `App.tsx`, which owns thread and dialog state. */
function runSlashCommand(name: string): void {
  window.dispatchEvent(new CustomEvent("codex:command", { detail: { name } }));
}

function stopKey(threadId: string, turnId: string): string {
  return `${threadId}:${turnId}`;
}

function clearStoppedTurnsForThread(set: Set<string>, threadId: string): void {
  const prefix = `${threadId}:`;
  for (const entry of set) {
    if (entry.startsWith(prefix)) {
      set.delete(entry);
    }
  }
}

function attachmentDedupKey(attachment: ComposerAttachment): string | null {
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

function buildCollaborationMode(
  mode: ModeKind,
  modes: readonly CollaborationModeMask[],
  activeModelId: string | null,
  effort: string | null,
  fallbackModel: string | null = null,
  isWorkMode = false,
): CollaborationMode | undefined {
  const mask = modes.find((entry) => entry.mode === mode) ?? null;
  const model = (activeModelId || mask?.model || fallbackModel)?.trim();
  if (!model) {
    return undefined;
  }
  return {
    mode,
    settings: {
      model,
      reasoning_effort: (effort as ReasoningEffort | null) ?? mask?.reasoning_effort ?? null,
      developer_instructions: isWorkMode ? WORK_MODE_DEVELOPER_INSTRUCTIONS : null,
    },
  };
}

export interface ComposerDraftSignal {
  id: number;
  text: string;
  focus?: boolean;
}

export interface ComposerProps {
  /** Permission ("Approve for me") control, rendered on the composer's toolbar. */
  permissionSlot?: ReactNode;
  /** Model + effort control, rendered next to the send button. */
  modelSlot?: ReactNode;
  /** Context strip rendered above the box (this computer + project chip). */
  contextSlot?: ReactNode;
  /** True while a thread switch is in flight; the input stays disabled. */
  busy?: boolean;
  /** True while a rollback/edit transition is in flight; locks draft editing without blocking running steer/queue. */
  draftLocked?: boolean;
  /** Open the Git diff viewer for the active workspace (e.g. from `/diff`). */
  onOpenDiff?(): void;
  /** Open the share/export dialog (e.g. from `/share`). */
  onOpenShare?(): void;
  /** Open the remote control dialog (e.g. from `/remote`). */
  onOpenRemoteControl?(): void;
  /** Open the MCP inspector dialog (e.g. from `/mcp`). */
  onOpenMcpInspector?(): void;
  /** Open Security & Sandbox settings tab (e.g. from `/security`). */
  onOpenSecuritySettings?(): void;
  /** One-shot draft injection (e.g. Reuse prompt / Edit & resend). */
  draftSignal?: ComposerDraftSignal | null;
  /** Called after `draftSignal` with `id` has been applied to the composer draft. */
  onDraftApplied?(id: number): void;
}

export function Composer({
  permissionSlot,
  modelSlot,
  contextSlot,
  busy = false,
  draftLocked = false,
  onOpenDiff,
  onOpenShare,
  onOpenRemoteControl,
  onOpenMcpInspector,
  onOpenSecuritySettings,
  draftSignal = null,
  onDraftApplied,
}: ComposerProps) {
  useSyncExternalStore(store.subscribeShell, store.getShellSnapshot);
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const isWorkMode = appearance.interfaceMode === "work";
  const slashCommands = useMemo(
    () =>
      isWorkMode
        ? SLASH_COMMANDS.filter((command) => !WORK_MODE_HIDDEN_SLASH_COMMANDS.has(command.name))
        : SLASH_COMMANDS,
    [isWorkMode],
  );
  const threadId = store.threadId;
  const [text, setText] = useState("");
  const textRef = useRef(text);
  useLayoutEffect(() => {
    textRef.current = text;
  }, [text]);

  const draftLockedRef = useRef(draftLocked);
  useLayoutEffect(() => {
    draftLockedRef.current = draftLocked;
  }, [draftLocked]);

  const stackRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (el && el.id !== "composer-input") {
      el.id = "composer-input";
    }
  });
  const [caret, setCaret] = useState(0);
  const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(null);
  const [slashActiveDescendant, setSlashActiveDescendant] = useState<string | undefined>(undefined);
  const [mentionActiveDescendant, setMentionActiveDescendant] = useState<string | undefined>(undefined);
  const [sending, setSending] = useState(false);
  const [awaitingTurnStart, setAwaitingTurnStart] = useState(false);

  const [queueByThread, setQueueByThread] = useState<Record<string, QueuedTurnMessage[]>>(() =>
    loadTurnQueue(),
  );
  useEffect(() => {
    saveTurnQueue(queueByThread);
  }, [queueByThread]);

  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const attachmentsRef = useRef<ComposerAttachment[]>([]);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [nativeDragOver, setNativeDragOver] = useState(false);
  const attachButtonRef = useRef<HTMLButtonElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [dictating, setDictating] = useState(false);
  const [dictationInterim, setDictationInterim] = useState("");
  const [dictationError, setDictationError] = useState<string | null>(null);
  const dictationRef = useRef<DictationController | null>(null);
  const [pendingShellCommand, setPendingShellCommand] = useState<string | null>(null);
  const [shellRunning, setShellRunning] = useState(false);
  const shellRunningRef = useRef(shellRunning);
  useLayoutEffect(() => {
    shellRunningRef.current = shellRunning;
  }, [shellRunning]);
  const [shellResult, setShellResult] = useState<{
    ok: boolean;
    command: string;
    message: string;
  } | null>(null);

  useEffect(() => {
    if (!isWorkMode) return;
    setPendingShellCommand(null);
    setShellResult(null);
  }, [isWorkMode]);

  // State updates are async; refs make double-submit and thread-switch guards airtight.
  const inFlight = useRef(false);
  const sendSeqRef = useRef(0);
  const awaitingTurnStartThreadRef = useRef<string | null>(null);
  const pendingDrainThreadsRef = useRef<Set<string>>(new Set());
  const lastProcessedCompletedSeqRef = useRef<number>(store.lastCompletedTurn?.seq ?? 0);
  const lastSeenSeqByThreadRef = useRef<Map<string, number>>(
    new Map(Object.entries(store.lastCompletedSeqByThread)),
  );
  const stoppedByUserTurnsRef = useRef<Set<string>>(new Set());
  const autoCompactedThreadsRef = useRef<Set<string>>(new Set());
  const compactionsAtTurnStartRef = useRef<Map<string, number>>(new Map());
  const workModeSentThreadsRef = useRef<Set<string>>(new Set());
  const draftByThreadRef = useRef(new Map<string, string>());
  const prevDraftThreadIdRef = useRef<string | null>(threadId);
  const removedThreadIdsRef = useRef<Set<string>>(new Set());
  const [pendingAutoCompactThreadId, setPendingAutoCompactThreadId] = useState<string | null>(null);

  useEffect(() => {
    const prevId = prevDraftThreadIdRef.current;
    if (prevId === threadId) return;
    if (prevId !== null) {
      if (removedThreadIdsRef.current.has(prevId)) {
        removedThreadIdsRef.current.delete(prevId);
        draftByThreadRef.current.delete(prevId);
      } else {
        const prevText = textRef.current;
        draftByThreadRef.current.delete(prevId);
        if (prevText.trim().length > 0) {
          draftByThreadRef.current.set(prevId, prevText);
          while (draftByThreadRef.current.size > 100) {
            const oldest = draftByThreadRef.current.keys().next().value;
            if (oldest === undefined) break;
            draftByThreadRef.current.delete(oldest);
          }
        }
      }
    }
    if (threadId !== null) {
      removedThreadIdsRef.current.delete(threadId);
    }
    prevDraftThreadIdRef.current = threadId;
    const restored = threadId ? (draftByThreadRef.current.get(threadId) ?? "") : "";
    setText(restored);
    setCaret(restored.length);
  }, [threadId]);

  const seedNonce = store.composerSeed?.nonce ?? 0;
  const appliedSeed = useRef(seedNonce);
  useEffect(() => {
    if (seedNonce === appliedSeed.current) return;
    appliedSeed.current = seedNonce;
    const seeded = store.composerSeed?.text ?? "";
    setText(seeded);
    setCaret(seeded.length);
    setDismissedMentionKey(null);
    setPendingShellCommand((curr) => (curr !== null && !shellRunning ? null : curr));
  }, [seedNonce, shellRunning]);

  const appliedDraftId = useRef<number | null>(null);
  useEffect(() => {
    if (!draftSignal || draftLocked || draftSignal.id === appliedDraftId.current) return;
    appliedDraftId.current = draftSignal.id;
    const nextText = draftSignal.text;
    setText(nextText);
    setCaret(nextText.length);
    setDismissedMentionKey(null);
    setPendingShellCommand((curr) => (curr !== null && !shellRunning ? null : curr));
    if (draftSignal.focus !== false) {
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextText.length, nextText.length);
        }
      });
    }
    onDraftApplied?.(draftSignal.id);
  }, [draftSignal, draftLocked, onDraftApplied, shellRunning]);

  const handleTextChange = (nextText: string) => {
    setText(nextText);
    if (pendingShellCommand !== null && !shellRunning) {
      setPendingShellCommand(null);
    }
  };

  // Cancel popovers and dictation while a rollback/edit transition locks the draft.
  useEffect(() => {
    if (!draftLocked) return;
    setAttachMenuOpen(false);
    dictationRef.current?.abort();
    dictationRef.current = null;
    setDictating(false);
    setDictationInterim("");
  }, [draftLocked]);

  // Cleanup transient state when switching threads while preserving per-thread queues.
  useEffect(() => {
    const prevPendingThread = awaitingTurnStartThreadRef.current;
    if (
      prevPendingThread &&
      prevPendingThread !== store.threadId &&
      store.isTurnDispatchPending(prevPendingThread) &&
      !store.isThreadRunning(prevPendingThread)
    ) {
      const seqAtSwitch = store.getThreadCompletionSeq(prevPendingThread);
      window.setTimeout(() => {
        if (
          !store.isThreadRunning(prevPendingThread) &&
          store.getThreadCompletionSeq(prevPendingThread) === seqAtSwitch
        ) {
          store.setTurnDispatchPending(prevPendingThread, false);
        }
      }, AWAITING_TURN_START_TIMEOUT_MS);
    }
    sendSeqRef.current += 1;
    inFlight.current = false;
    setSending(false);
    awaitingTurnStartThreadRef.current = null;
    setAwaitingTurnStart(false);
    setPendingAutoCompactThreadId(null);
    dictationRef.current?.abort();
    dictationRef.current = null;
    setDictating(false);
    setDictationInterim("");
    setDictationError(null);
    setPendingShellCommand(null);
    setShellRunning(false);
    setShellResult(null);
    attachmentsRef.current = [];
    setAttachments([]);
    setAttachMenuOpen(false);
    setNativeDragOver(false);
    setDismissedMentionKey(null);
  }, [store.threadId]);

  useEffect(() => {
    return store.subscribeThreadRemoved((removedId) => {
      removedThreadIdsRef.current.add(removedId);
      draftByThreadRef.current.delete(removedId);
      workModeSentThreadsRef.current.delete(removedId);
      clearStoppedTurnsForThread(stoppedByUserTurnsRef.current, removedId);
      autoCompactedThreadsRef.current.delete(removedId);
      compactionsAtTurnStartRef.current.delete(removedId);
      pendingDrainThreadsRef.current.delete(removedId);
      lastSeenSeqByThreadRef.current.delete(removedId);
      setPendingAutoCompactThreadId((curr) => (curr === removedId ? null : curr));
      if (awaitingTurnStartThreadRef.current === removedId) {
        awaitingTurnStartThreadRef.current = null;
        setAwaitingTurnStart(false);
      }
      setQueueByThread((prev) => {
        if (!Object.hasOwn(prev, removedId)) return prev;
        const { [removedId]: _removed, ...rest } = prev;
        return rest;
      });
    });
  }, []);

  // Track mounted state and abort active dictation on unmount.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dictationRef.current?.abort();
      dictationRef.current = null;
    };
  }, []);

  const closeAttachMenu = useCallback(() => setAttachMenuOpen(false), []);

  const disabled = !store.isConnected || !store.threadId;
  const running = store.turnStatus === "inProgress";
  const dispatchPending = store.isTurnDispatchPending(store.threadId);
  const effectiveAwaitingTurnStart =
    awaitingTurnStart &&
    awaitingTurnStartThreadRef.current === store.threadId &&
    store.isConnected &&
    !running;
  const effectiveDispatchPending =
    dispatchPending && store.isConnected && !running;
  const effectiveRunning =
    running || effectiveAwaitingTurnStart || effectiveDispatchPending;
  const blockedByApproval = store.hasPendingServerRequestForThread(store.threadId);
  const workspaceRoot = store.cwd.trim() ? store.cwd : null;
  const queuedMessages = getThreadQueue(queueByThread, store.threadId);
  const dictationSupported = isDictationSupported();

  // The slash palette owns the composer while the draft is a bare command line.
  const slashOpen = !disabled && !busy && !draftLocked && !sending && /^\/[^\s]*$/.test(text);
  const rawMention =
    !disabled && !busy && !draftLocked && !sending && !slashOpen
      ? detectActiveMention(text, caret)
      : null;
  const mentionKey = rawMention
    ? `${rawMention.kind}:${rawMention.start}:${rawMention.query}`
    : null;
  const mentionTrigger =
    rawMention && mentionKey !== dismissedMentionKey ? rawMention : null;

  useEffect(() => {
    if (dismissedMentionKey !== null && mentionKey !== dismissedMentionKey) {
      setDismissedMentionKey(null);
    }
  }, [dismissedMentionKey, mentionKey]);

  useEffect(() => {
    if (isWorkMode || pendingShellCommand === null || slashOpen || Boolean(mentionTrigger) || shellRunning) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (attachMenuOpen) return;
      if (document.querySelector("dialog[open]")) return;
      const stackEl = stackRef.current;
      if (
        stackEl?.querySelector(
          '.model-picker__panel, .permission-picker__popover, .composer-context-popover, .composer-attach-popover, [aria-expanded="true"].model-picker__trigger, [aria-expanded="true"].permission-picker__trigger, [aria-expanded="true"].composer-context--button, [aria-expanded="true"].composer-attach',
        )
      ) {
        return;
      }
      const target = event.target;
      if (
        target instanceof Element &&
        Boolean(target.closest(".composer-stack")) &&
        !stackEl?.contains(target)
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setPendingShellCommand(null);
      requestAnimationFrame(() => textareaRef.current?.focus());
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isWorkMode, pendingShellCommand, slashOpen, mentionTrigger, shellRunning, attachMenuOpen]);

  const [compacting, setCompacting] = useState(false);
  const compactInFlight = useRef(false);
  // `thread/compact/start` returns at once; the compaction itself then runs as
  // a turn, so keep the transient state until that turn ends (or a timeout).
  const compactTurnSeen = useRef(false);
  const compactionsAtStart = useRef(0);
  const compactionCount = store.items.filter((item) => item.type === "contextCompaction").length;
  const effectiveModelId = store.model ?? store.provider?.model ?? null;
  const fallbackModelId = store.provider
    ? (store.routerModels[0]?.id ?? null)
    : (store.models.find((entry) => entry.isDefault)?.id ?? store.models[0]?.id ?? null);
  const activeModelId = store.provider ? effectiveModelId : null;
  const matchedRouterModel =
    store.provider && store.routerModels.length > 0 && activeModelId
      ? store.routerModels.find((m) => m.id === activeModelId)
      : undefined;
  const providerWindow = store.provider
    ? store.provider.contextFromEnv
      ? validContextWindow(store.provider.contextLength)
      : (resolveRouterModelContextWindow(
          activeModelId,
          matchedRouterModel ? matchedRouterModel.contextLength : store.provider.contextLength,
        ) ?? validContextWindow(store.provider.contextLength))
    : null;

  const addAttachments = (incoming: ComposerAttachment[]) => {
    if (incoming.length === 0) return;

    const existing = attachmentsRef.current;
    const seenKeys = new Set<string>();
    for (const att of existing) {
      const key = attachmentDedupKey(att);
      if (key) seenKeys.add(key);
    }

    const deduped: ComposerAttachment[] = [];
    for (const att of incoming) {
      const key = attachmentDedupKey(att);
      if (key) {
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
      }
      deduped.push(att);
    }

    if (deduped.length === 0) return;

    const available = MAX_ATTACHMENTS - existing.length;
    if (available <= 0) {
      store.pushError(`You can attach up to ${MAX_ATTACHMENTS} files per message.`);
      return;
    }

    const accepted = deduped.slice(0, available);
    if (deduped.length > available) {
      store.pushError(`You can attach up to ${MAX_ATTACHMENTS} files per message.`);
    }

    const next = [...existing, ...accepted];
    attachmentsRef.current = next;
    setAttachments(next);
    if (pendingShellCommand !== null && !shellRunning) {
      setPendingShellCommand(null);
    }
  };

  const removeAttachment = (id: string) => {
    if (draftLockedRef.current) return;
    const next = attachmentsRef.current.filter((item) => item.id !== id);
    attachmentsRef.current = next;
    setAttachments(next);
  };

  const handlePickFromComputer = async () => {
    const originThreadId = store.threadId;
    setAttachMenuOpen(false);
    if (draftLockedRef.current) return;
    const picked = await pickOsFiles();
    if (!mountedRef.current || store.threadId !== originThreadId || draftLockedRef.current) return;
    if (picked === null) {
      fileInputRef.current?.click();
      return;
    }
    const { attachments: built, errors } = attachmentsFromPaths(picked, workspaceRoot);
    for (const message of errors) {
      store.pushError(message);
    }
    addAttachments(built);
  };

  const dropBlocked = disabled || busy || draftLocked;
  const dropBlockedRef = useRef(dropBlocked);
  const workspaceRootRef = useRef(workspaceRoot);
  const addAttachmentsRef = useRef(addAttachments);
  useLayoutEffect(() => {
    dropBlockedRef.current = dropBlocked;
    workspaceRootRef.current = workspaceRoot;
    addAttachmentsRef.current = addAttachments;
  });

  useEffect(() => {
    if (dropBlocked) {
      setNativeDragOver(false);
    }
  }, [dropBlocked]);

  // Attach native OS file drops in Tauri WebView (supporting PDF, Office, images, code).
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void | Promise<void>) | null = null;

    const subscribeNativeDrop = async () => {
      try {
        const { getCurrentWebview } = await import("@tauri-apps/api/webview");
        if (disposed) return;
        const stop = await getCurrentWebview().onDragDropEvent((event) => {
          if (disposed || !mountedRef.current) return;
          const payload = event.payload;
          if (!payload) return;
          const modalOpen =
            typeof document !== "undefined" &&
            document.querySelector('dialog[open], :not(dialog)[aria-modal="true"]') !== null;
          if (payload.type === "enter") {
            setNativeDragOver(
              !dropBlockedRef.current &&
                !modalOpen &&
                Array.isArray(payload.paths) &&
                payload.paths.length > 0,
            );
            return;
          }
          if (payload.type === "over") {
            if (dropBlockedRef.current || modalOpen) {
              setNativeDragOver(false);
            }
            return;
          }
          if (payload.type === "leave") {
            setNativeDragOver(false);
            return;
          }
          if (payload.type === "drop") {
            setNativeDragOver(false);
            if (
              dropBlockedRef.current ||
              modalOpen ||
              !Array.isArray(payload.paths) ||
              payload.paths.length === 0
            ) {
              return;
            }
            const { attachments: built, errors } = attachmentsFromPaths(
              payload.paths,
              workspaceRootRef.current,
            );
            for (const message of errors) {
              store.pushError(message);
            }
            addAttachmentsRef.current(built);
          }
        });
        if (disposed) {
          void Promise.resolve(stop()).catch(() => undefined);
          return;
        }
        unlisten = stop;
      } catch {
        // Non-Tauri browser environments do not expose a native WebView handle.
      }
    };

    void subscribeNativeDrop();

    return () => {
      disposed = true;
      setNativeDragOver(false);
      if (unlisten) {
        const stop = unlisten;
        unlisten = null;
        void Promise.resolve(stop()).catch(() => undefined);
      }
    };
  }, []);

  const handlePickWorkspaceFile = (path: string) => {
    setAttachMenuOpen(false);
    if (draftLockedRef.current) return;
    try {
      addAttachments([attachmentFromPath(path, workspaceRoot)]);
    } catch (err) {
      store.pushError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickMentionFile = (path: string) => {
    if (!mentionTrigger || draftLockedRef.current) return;
    const removed = removeMentionToken(text, mentionTrigger);
    setText(removed.text);
    setCaret(removed.caret);
    setDismissedMentionKey(null);
    if (pendingShellCommand !== null && !shellRunning) {
      setPendingShellCommand(null);
    }
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(removed.caret, removed.caret);
      }
    });
    try {
      addAttachments([attachmentFromPath(path, workspaceRoot)]);
    } catch (err) {
      store.pushError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickMentionSkill = (skill: InlineMentionSkill) => {
    if (!mentionTrigger || draftLockedRef.current) return;
    const removed = removeMentionToken(text, mentionTrigger);
    setText(removed.text);
    setCaret(removed.caret);
    setDismissedMentionKey(null);
    if (pendingShellCommand !== null && !shellRunning) {
      setPendingShellCommand(null);
    }
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(removed.caret, removed.caret);
      }
    });
    try {
      addAttachments([attachmentFromSkill(skill.name, skill.path, skill.description)]);
    } catch (err) {
      store.pushError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleBrowserFiles = async (files: File[]) => {
    if (files.length === 0 || draftLockedRef.current) return;
    const originThreadId = store.threadId;
    const built: ComposerAttachment[] = [];
    for (const file of files) {
      try {
        const attachment = await attachmentFromBrowserFile(file);
        if (!mountedRef.current || store.threadId !== originThreadId || draftLockedRef.current) {
          return;
        }
        built.push(attachment);
      } catch (err) {
        if (!mountedRef.current || store.threadId !== originThreadId) return;
        store.pushError(err instanceof Error ? err.message : String(err));
      }
    }
    if (!mountedRef.current || store.threadId !== originThreadId || draftLockedRef.current) return;
    addAttachments(built);
  };

  const handleToggleDictation = () => {
    if (dictating) {
      dictationRef.current?.stop();
      return;
    }
    if (draftLockedRef.current) return;

    setDictationError(null);
    if (!isDictationSupported()) {
      setDictationError("Voice dictation is unavailable in this desktop WebView.");
      return;
    }

    dictationRef.current?.abort();
    const controller = createDictationController({
      onFinal(segment) {
        if (!mountedRef.current || draftLockedRef.current) return;
        const trimmed = segment.trim();
        if (trimmed) {
          const prev = textRef.current;
          const next = !prev ? trimmed : /\s$/.test(prev) ? `${prev}${trimmed}` : `${prev} ${trimmed}`;
          textRef.current = next;
          setText(next);
          setCaret(next.length);
          setPendingShellCommand((curr) => (curr !== null && !shellRunningRef.current ? null : curr));
        }
        setDictationInterim("");
      },
      onInterim(interim) {
        if (!mountedRef.current) return;
        setDictationInterim(interim);
      },
      onStateChange(state) {
        if (!mountedRef.current) return;
        setDictating(state === "listening");
        if (state !== "listening") {
          setDictationInterim("");
        }
      },
      onError(message) {
        if (!mountedRef.current) return;
        setDictationError(message);
        setDictating(false);
        setDictationInterim("");
      },
    });
    dictationRef.current = controller;
    controller.start();
  };

  const compact = async () => {
    const threadId = store.threadId;
    if (
      !threadId ||
      disabled ||
      busy ||
      draftLocked ||
      compacting ||
      compactInFlight.current ||
      store.isTurnDispatchPending(threadId) ||
      store.isRollbackInFlight(threadId)
    ) {
      return;
    }
    if (effectiveRunning) {
      store.pushError("Can't compact while a turn is running. Wait for it to finish or stop it first.");
      return;
    }
    compactInFlight.current = true;
    compactTurnSeen.current = false;
    compactionsAtStart.current = compactionCount;
    autoCompactedThreadsRef.current.add(threadId);
    setPendingAutoCompactThreadId((curr) => (curr === threadId ? null : curr));
    setCompacting(true);
    try {
      await compactThread({ threadId });
    } catch (err) {
      if (mountedRef.current) {
        setCompacting(false);
        if (store.threadId === threadId) {
          store.pushError(err instanceof Error ? err.message : String(err));
        }
      }
    } finally {
      compactInFlight.current = false;
    }
  };

  const togglePlanMode = () => {
    const next: ModeKind = store.collaborationMode === "plan" ? "default" : "plan";
    store.setCollaborationMode(next);
    if (next === "plan") {
      void listCollaborationModes()
        .then((res) => {
          if (!mountedRef.current) return;
          store.setCollaborationModes(res?.data ?? []);
        })
        .catch(() => undefined);
    }
  };

  const compactingThread = useRef<string | null>(null);
  if (compacting && compactingThread.current === null) compactingThread.current = store.threadId;
  if (!compacting) compactingThread.current = null;

  useEffect(() => {
    if (!compacting) return;
    if (compactionCount > compactionsAtStart.current) setCompacting(false);
    else if (running) compactTurnSeen.current = true;
    else if (compactTurnSeen.current || threadId !== compactingThread.current) {
      setCompacting(false);
    }
  }, [compacting, compactionCount, running, threadId]);

  useEffect(() => {
    if (!compacting) return;
    const timer = window.setTimeout(() => setCompacting(false), 30000);
    return () => window.clearTimeout(timer);
  }, [compacting]);

  const handleSlashCommand = (command: SlashCommand) => {
    if (isWorkMode && WORK_MODE_HIDDEN_SLASH_COMMANDS.has(command.name)) {
      return;
    }
    if (pendingShellCommand !== null && !shellRunning) {
      setPendingShellCommand(null);
    }
    if (command.name === "skills") {
      setText("$");
      setCaret(1);
      setDismissedMentionKey(null);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(1, 1);
        }
      });
      return;
    }
    setText("");
    setCaret(0);
    setDismissedMentionKey(null);
    if (command.name === "compact") {
      void compact();
    } else if (command.name === "plan") {
      togglePlanMode();
    } else if (command.name === "diff") {
      if (onOpenDiff) {
        onOpenDiff();
      } else {
        runSlashCommand("diff");
      }
    } else if (command.name === "share") {
      if (onOpenShare) {
        onOpenShare();
      } else {
        runSlashCommand("share");
      }
    } else if (command.name === "remote") {
      if (onOpenRemoteControl) {
        onOpenRemoteControl();
      } else {
        runSlashCommand("remote");
      }
    } else if (command.name === "mcp") {
      if (onOpenMcpInspector) {
        onOpenMcpInspector();
      } else {
        runSlashCommand("mcp");
      }
    } else if (command.name === "security") {
      if (onOpenSecuritySettings) {
        onOpenSecuritySettings();
      } else {
        runSlashCommand("security");
      }
    } else {
      runSlashCommand(command.name);
    }
  };

  const shellRejectionMessage = (
    trimmed: string,
    sentAttachments: readonly ComposerAttachment[],
    isTurnBusy: boolean,
  ): string => {
    if (sentAttachments.length > 0) {
      return "Remove file attachments before running a !shell command.";
    }
    if (trimmed.slice(1).trim().length === 0) {
      return "Enter a shell command after ! (e.g. !git status).";
    }
    if (isTurnBusy) {
      return "Finish or stop the current turn before running a !shell command.";
    }
    return "Enter a shell command after ! (e.g. !git status).";
  };

  const confirmShellCommand = async () => {
    if (isWorkMode) {
      setPendingShellCommand(null);
      return;
    }
    const command = pendingShellCommand;
    if (!command || shellRunning) return;
    const targetThreadId = store.threadId;
    if (!targetThreadId) {
      setShellResult({
        ok: false,
        command,
        message: "Start or select a conversation before running a shell command.",
      });
      setPendingShellCommand(null);
      return;
    }
    const seq = sendSeqRef.current;
    setShellRunning(true);
    try {
      await runThreadShellCommand({ threadId: targetThreadId, command });
      if (!mountedRef.current || sendSeqRef.current !== seq) return;
      setPendingShellCommand(null);
      const currentTrimmed = textRef.current.trim();
      if (currentTrimmed.startsWith("!") && currentTrimmed.slice(1).trim() === command) {
        setText("");
        setCaret(0);
        setDismissedMentionKey(null);
      }
      setShellResult({
        ok: true,
        command,
        message: `Executed via thread/shellCommand: ${command}`,
      });
      requestAnimationFrame(() => textareaRef.current?.focus());
    } catch (error) {
      if (!mountedRef.current || sendSeqRef.current !== seq) return;
      setPendingShellCommand(null);
      if (!textRef.current.trim()) {
        const restored = `!${command}`;
        setText(restored);
        setCaret(restored.length);
        setDismissedMentionKey(null);
      }
      setShellResult({
        ok: false,
        command,
        message: errorMessage(error),
      });
    } finally {
      if (mountedRef.current && sendSeqRef.current === seq) {
        setShellRunning(false);
      }
    }
  };

  const clearSentDraft = (sentAttachments: ComposerAttachment[]) => {
    textRef.current = "";
    setText("");
    setCaret(0);
    setDismissedMentionKey(null);
    if (sentAttachments.length > 0) {
      const sentIds = new Set(sentAttachments.map((item) => item.id));
      const remaining = attachmentsRef.current.filter((item) => !sentIds.has(item.id));
      attachmentsRef.current = remaining;
      setAttachments(remaining);
    }
  };

  const restoreFailedDraft = (rawDraft: string, sentAttachments: ComposerAttachment[]) => {
    if (rawDraft && textRef.current.trim().length === 0) {
      textRef.current = rawDraft;
      setText(rawDraft);
      setCaret(rawDraft.length);
      setDismissedMentionKey(null);
    }
    if (sentAttachments.length > 0) {
      const existingIds = new Set(attachmentsRef.current.map((item) => item.id));
      const missing = sentAttachments.filter((item) => !existingIds.has(item.id));
      if (missing.length > 0) {
        const merged = [...missing, ...attachmentsRef.current];
        attachmentsRef.current = merged;
        setAttachments(merged);
      }
    }
  };

  const send = async () => {
    const rawDraft = text;
    const value = rawDraft.trim();
    const sentAttachments = attachmentsRef.current;
    if (
      sentAttachments.length === 0 &&
      !disabled &&
      !busy &&
      !draftLocked &&
      !sending &&
      !inFlight.current
    ) {
      const matched = findExactSlashCommand(value, slashCommands);
      if (matched) {
        handleSlashCommand(matched);
        return;
      }
    }
    const targetThreadId = store.threadId;
    if (!isWorkMode && value.startsWith("!")) {
      if (
        disabled ||
        busy ||
        draftLocked ||
        sending ||
        inFlight.current ||
        shellRunning ||
        !targetThreadId ||
        store.isRollbackInFlight(targetThreadId)
      ) {
        return;
      }
      const turnBusy =
        effectiveRunning ||
        running ||
        awaitingTurnStart ||
        store.isThreadRunning(targetThreadId) ||
        store.isTurnDispatchPending(targetThreadId);
      const shellCandidate = value.slice(1).trim();
      if (sentAttachments.length > 0 || shellCandidate.length === 0 || turnBusy) {
        setPendingShellCommand(null);
        setShellResult({
          ok: false,
          command: value,
          message: shellRejectionMessage(value, sentAttachments, turnBusy),
        });
        return;
      }
      setPendingShellCommand(shellCandidate);
      setShellResult(null);
      return;
    }
    if (
      (!value && sentAttachments.length === 0) ||
      disabled ||
      busy ||
      draftLocked ||
      running ||
      awaitingTurnStart ||
      sending ||
      inFlight.current ||
      !targetThreadId ||
      store.isTurnDispatchPending(targetThreadId) ||
      store.isRollbackInFlight(targetThreadId)
    ) {
      return;
    }

    const input = buildTurnInputs(rawDraft, sentAttachments);
    if (input.length === 0) return;

    if (dictating) {
      dictationRef.current?.stop();
    }
    setAttachMenuOpen(false);

    clearStoppedTurnsForThread(stoppedByUserTurnsRef.current, targetThreadId);
    pendingDrainThreadsRef.current.delete(targetThreadId);

    const sendingMode: ModeKind = store.collaborationMode;
    const sendingInWorkMode = isWorkMode;
    const needExplicitMode =
      sendingInWorkMode ||
      sendingMode === "plan" ||
      store.needsDefaultCollaborationModeReset(targetThreadId) ||
      workModeSentThreadsRef.current.has(targetThreadId);
    const collaborationModePayload = needExplicitMode
      ? buildCollaborationMode(
          sendingMode,
          store.collaborationModes,
          effectiveModelId,
          store.effort,
          fallbackModelId,
          sendingInWorkMode,
        )
      : undefined;

    const completionSeqAtStart = store.getThreadCompletionSeq(targetThreadId);
    const seq = ++sendSeqRef.current;
    inFlight.current = true;
    setSending(true);
    autoCompactedThreadsRef.current.delete(targetThreadId);
    compactionsAtTurnStartRef.current.set(targetThreadId, compactionCount);
    setPendingAutoCompactThreadId((curr) => (curr === targetThreadId ? null : curr));
    store.setTurnDispatchPending(targetThreadId, true);
    const clientUserMessageId = createClientUserMessageId();
    store.addOptimisticUserMessage({
      threadId: targetThreadId,
      clientId: clientUserMessageId,
      content: input,
      turnId: null,
    });
    clearSentDraft(sentAttachments);
    draftByThreadRef.current.delete(targetThreadId);
    try {
      await startTurn({
        threadId: targetThreadId,
        clientUserMessageId,
        cwd: store.cwd.trim() || undefined,
        input,
        ...(collaborationModePayload
          ? { collaborationMode: collaborationModePayload }
          : {
              ...(effectiveModelId ? { model: effectiveModelId } : {}),
              ...(store.effort ? { effort: store.effort } : {}),
            }),
      });
      if (
        store.threadId === targetThreadId ||
        store.threads.some((entry) => entry.id === targetThreadId)
      ) {
        if (collaborationModePayload) {
          if (sendingInWorkMode) {
            workModeSentThreadsRef.current.add(targetThreadId);
          } else {
            workModeSentThreadsRef.current.delete(targetThreadId);
          }
          store.markCollaborationModeSent(targetThreadId, sendingMode);
        }
      }
      const alreadyCompleted = store.getThreadCompletionSeq(targetThreadId) > completionSeqAtStart;
      const activeNow = store.isThreadRunning(targetThreadId);
      if (alreadyCompleted || activeNow) {
        store.setTurnDispatchPending(targetThreadId, false);
      }
      if (!mountedRef.current || seq !== sendSeqRef.current || store.threadId !== targetThreadId) {
        if (!alreadyCompleted && !activeNow) {
          window.setTimeout(() => {
            if (
              !store.isThreadRunning(targetThreadId) &&
              store.getThreadCompletionSeq(targetThreadId) === completionSeqAtStart
            ) {
              store.setTurnDispatchPending(targetThreadId, false);
            }
          }, AWAITING_TURN_START_TIMEOUT_MS);
        }
        return;
      }
      if (!activeNow && !alreadyCompleted) {
        awaitingTurnStartThreadRef.current = targetThreadId;
        setAwaitingTurnStart(true);
      }
    } catch (err) {
      store.removeOptimisticUserMessage(clientUserMessageId, targetThreadId);
      store.setTurnDispatchPending(targetThreadId, false);
      if (mountedRef.current && seq === sendSeqRef.current && store.threadId === targetThreadId) {
        restoreFailedDraft(rawDraft, sentAttachments);
        store.pushError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === sendSeqRef.current) {
        inFlight.current = false;
        if (mountedRef.current) {
          setSending(false);
        }
      }
    }
  };

  const steer = async () => {
    const rawDraft = text;
    const value = rawDraft.trim();
    const sentAttachments = attachmentsRef.current;
    const threadId = store.threadId;
    const expectedTurnId = store.activeTurnId;
    if (
      (!value && sentAttachments.length === 0) ||
      disabled ||
      busy ||
      draftLocked ||
      !running ||
      !threadId ||
      !expectedTurnId ||
      sending ||
      inFlight.current
    ) {
      return;
    }
    if (!isWorkMode && value.startsWith("!")) {
      setPendingShellCommand(null);
      setShellResult({
        ok: false,
        command: value,
        message: shellRejectionMessage(value, sentAttachments, true),
      });
      return;
    }

    const input = buildTurnInputs(rawDraft, sentAttachments);
    if (input.length === 0) return;

    if (dictating) {
      dictationRef.current?.stop();
    }
    setAttachMenuOpen(false);

    const seq = ++sendSeqRef.current;
    inFlight.current = true;
    setSending(true);
    const clientUserMessageId = createClientUserMessageId();
    store.addOptimisticUserMessage({
      threadId,
      clientId: clientUserMessageId,
      content: input,
      turnId: expectedTurnId,
    });
    clearSentDraft(sentAttachments);
    try {
      await steerTurn({ threadId, expectedTurnId, clientUserMessageId, input });
    } catch (err) {
      store.removeOptimisticUserMessage(clientUserMessageId, threadId);
      if (mountedRef.current && seq === sendSeqRef.current && store.threadId === threadId) {
        restoreFailedDraft(rawDraft, sentAttachments);
        store.pushError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === sendSeqRef.current) {
        inFlight.current = false;
        if (mountedRef.current) {
          setSending(false);
        }
      }
    }
  };

  const queueFollowUp = () => {
    const value = text.trim();
    const sentAttachments = attachmentsRef.current;
    const threadId = store.threadId;
    if (
      (!value && sentAttachments.length === 0) ||
      disabled ||
      busy ||
      draftLocked ||
      sending ||
      !threadId
    ) {
      return;
    }
    if (!isWorkMode && value.startsWith("!")) {
      setPendingShellCommand(null);
      setShellResult({
        ok: false,
        command: value,
        message: shellRejectionMessage(value, sentAttachments, true),
      });
      return;
    }

    const existing = getThreadQueue(queueByThread, threadId);
    if (existing.length >= MAX_QUEUED_MESSAGES) {
      store.pushError(`You can queue up to ${MAX_QUEUED_MESSAGES} follow-up messages per thread.`);
      return;
    }

    if (dictating) {
      dictationRef.current?.stop();
    }
    setAttachMenuOpen(false);

    const item = createQueuedTurnMessage(text, sentAttachments);
    setQueueByThread((prev) => enqueueForThread(prev, threadId, item));

    setText("");
    setCaret(0);
    setDismissedMentionKey(null);
    attachmentsRef.current = [];
    setAttachments([]);
  };

  const steerQueued = async (id: string) => {
    const threadId = store.threadId;
    const expectedTurnId = store.activeTurnId;
    if (
      !threadId ||
      !expectedTurnId ||
      disabled ||
      busy ||
      draftLocked ||
      sending ||
      inFlight.current
    ) {
      return;
    }

    const currentQueue = getThreadQueue(queueByThread, threadId);
    const item = currentQueue.find((entry) => entry.id === id);
    if (!item) return;

    setQueueByThread((prev) => removeQueuedForThread(prev, threadId, id));

    const input = buildTurnInputs(item.text, item.attachments);
    if (input.length === 0) return;

    const seq = ++sendSeqRef.current;
    inFlight.current = true;
    setSending(true);
    const clientUserMessageId = createClientUserMessageId();
    store.addOptimisticUserMessage({
      threadId,
      clientId: clientUserMessageId,
      content: input,
      turnId: expectedTurnId,
    });
    try {
      await steerTurn({ threadId, expectedTurnId, clientUserMessageId, input });
    } catch (err) {
      store.removeOptimisticUserMessage(clientUserMessageId, threadId);
      if (
        mountedRef.current &&
        (store.threadId === threadId || store.threads.some((entry) => entry.id === threadId))
      ) {
        setQueueByThread((prev) => prependQueuedForThread(prev, threadId, item));
      }
      if (mountedRef.current && seq === sendSeqRef.current && store.threadId === threadId) {
        store.pushError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === sendSeqRef.current) {
        inFlight.current = false;
        if (mountedRef.current) {
          setSending(false);
        }
      }
    }
  };

  const sendQueuedNow = async (id: string) => {
    const targetThreadId = store.threadId;
    if (
      !targetThreadId ||
      disabled ||
      busy ||
      draftLocked ||
      running ||
      awaitingTurnStart ||
      sending ||
      inFlight.current ||
      store.isTurnDispatchPending(targetThreadId) ||
      store.isRollbackInFlight(targetThreadId)
    ) {
      return;
    }

    const currentQueue = getThreadQueue(queueByThread, targetThreadId);
    const item = currentQueue.find((entry) => entry.id === id);
    if (!item) return;

    setQueueByThread((prev) => removeQueuedForThread(prev, targetThreadId, id));

    const input = buildTurnInputs(item.text, item.attachments);
    if (input.length === 0) return;

    clearStoppedTurnsForThread(stoppedByUserTurnsRef.current, targetThreadId);
    pendingDrainThreadsRef.current.delete(targetThreadId);

    const sendingMode: ModeKind = store.collaborationMode;
    const sendingInWorkMode = isWorkMode;
    const needExplicitMode =
      sendingInWorkMode ||
      sendingMode === "plan" ||
      store.needsDefaultCollaborationModeReset(targetThreadId) ||
      workModeSentThreadsRef.current.has(targetThreadId);
    const collaborationModePayload = needExplicitMode
      ? buildCollaborationMode(
          sendingMode,
          store.collaborationModes,
          effectiveModelId,
          store.effort,
          fallbackModelId,
          sendingInWorkMode,
        )
      : undefined;

    const completionSeqAtStart = store.getThreadCompletionSeq(targetThreadId);
    const seq = ++sendSeqRef.current;
    inFlight.current = true;
    setSending(true);
    autoCompactedThreadsRef.current.delete(targetThreadId);
    compactionsAtTurnStartRef.current.set(targetThreadId, compactionCount);
    setPendingAutoCompactThreadId((curr) => (curr === targetThreadId ? null : curr));
    store.setTurnDispatchPending(targetThreadId, true);
    const clientUserMessageId = createClientUserMessageId();
    store.addOptimisticUserMessage({
      threadId: targetThreadId,
      clientId: clientUserMessageId,
      content: input,
      turnId: null,
    });
    try {
      await startTurn({
        threadId: targetThreadId,
        clientUserMessageId,
        cwd: store.cwd.trim() || undefined,
        input,
        ...(collaborationModePayload
          ? { collaborationMode: collaborationModePayload }
          : {
              ...(effectiveModelId ? { model: effectiveModelId } : {}),
              ...(store.effort ? { effort: store.effort } : {}),
            }),
      });
      if (
        store.threadId === targetThreadId ||
        store.threads.some((entry) => entry.id === targetThreadId)
      ) {
        if (collaborationModePayload) {
          if (sendingInWorkMode) {
            workModeSentThreadsRef.current.add(targetThreadId);
          } else {
            workModeSentThreadsRef.current.delete(targetThreadId);
          }
          store.markCollaborationModeSent(targetThreadId, sendingMode);
        }
      }
      const alreadyCompleted = store.getThreadCompletionSeq(targetThreadId) > completionSeqAtStart;
      const activeNow = store.isThreadRunning(targetThreadId);
      if (alreadyCompleted || activeNow) {
        store.setTurnDispatchPending(targetThreadId, false);
      }
      if (!mountedRef.current || seq !== sendSeqRef.current || store.threadId !== targetThreadId) {
        if (!alreadyCompleted && !activeNow) {
          window.setTimeout(() => {
            if (
              !store.isThreadRunning(targetThreadId) &&
              store.getThreadCompletionSeq(targetThreadId) === completionSeqAtStart
            ) {
              store.setTurnDispatchPending(targetThreadId, false);
            }
          }, AWAITING_TURN_START_TIMEOUT_MS);
        }
        return;
      }
      if (!activeNow && !alreadyCompleted) {
        awaitingTurnStartThreadRef.current = targetThreadId;
        setAwaitingTurnStart(true);
      }
    } catch (err) {
      store.removeOptimisticUserMessage(clientUserMessageId, targetThreadId);
      store.setTurnDispatchPending(targetThreadId, false);
      if (
        mountedRef.current &&
        (store.threadId === targetThreadId ||
          store.threads.some((entry) => entry.id === targetThreadId))
      ) {
        setQueueByThread((prev) => prependQueuedForThread(prev, targetThreadId, item));
      }
      if (mountedRef.current && seq === sendSeqRef.current && store.threadId === targetThreadId) {
        store.pushError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === sendSeqRef.current) {
        inFlight.current = false;
        if (mountedRef.current) {
          setSending(false);
        }
      }
    }
  };

  const editQueued = (id: string) => {
    const threadId = store.threadId;
    if (!threadId || disabled || busy || draftLocked || sending) return;

    const currentQueue = getThreadQueue(queueByThread, threadId);
    const item = currentQueue.find((entry) => entry.id === id);
    if (!item) return;

    if (item.attachments.length > 0) {
      const seenKeys = new Set<string>();
      for (const att of attachmentsRef.current) {
        const key = attachmentDedupKey(att);
        if (key) seenKeys.add(key);
      }
      let newUniqueCount = 0;
      for (const att of item.attachments) {
        const key = attachmentDedupKey(att);
        if (key) {
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
        }
        newUniqueCount += 1;
      }
      if (attachmentsRef.current.length + newUniqueCount > MAX_ATTACHMENTS) {
        store.pushError(`You can attach up to ${MAX_ATTACHMENTS} files per message.`);
        return;
      }
    }

    setQueueByThread((prev) => removeQueuedForThread(prev, threadId, id));

    if (item.attachments.length > 0) {
      const clonedAttachments = item.attachments.map((att) => ({
        ...att,
        source: { ...att.source },
      }));
      addAttachments(clonedAttachments);
    }

    const existingText = textRef.current;
    const nextText =
      existingText.trim().length > 0 && item.text.trim().length > 0
        ? `${existingText}\n\n${item.text}`
        : existingText.trim().length > 0
          ? existingText
          : item.text;
    textRef.current = nextText;
    setText(nextText);
    setCaret(nextText.length);
    setDismissedMentionKey(null);
    if (pendingShellCommand !== null && !shellRunning) {
      setPendingShellCommand(null);
    }
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextText.length, nextText.length);
      }
    });
  };

  const removeQueued = (id: string) => {
    const threadId = store.threadId;
    if (!threadId) return;
    setQueueByThread((prev) => removeQueuedForThread(prev, threadId, id));
  };

  const stop = async () => {
    const threadId = store.threadId;
    const turnId = store.activeTurnId;
    if (!threadId || !turnId) return;
    const seq = sendSeqRef.current;
    const key = stopKey(threadId, turnId);
    stoppedByUserTurnsRef.current.add(key);
    pendingDrainThreadsRef.current.delete(threadId);
    try {
      await interruptTurn({ threadId, turnId });
    } catch (err) {
      stoppedByUserTurnsRef.current.delete(key);
      if (mountedRef.current && seq === sendSeqRef.current && store.threadId === threadId) {
        store.pushError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  // Clear awaitingTurnStart once turn/started arrives, connection drops, or thread switches.
  useEffect(() => {
    if (!awaitingTurnStart) return;
    if (
      !store.isConnected ||
      !store.threadId ||
      awaitingTurnStartThreadRef.current !== store.threadId ||
      running
    ) {
      awaitingTurnStartThreadRef.current = null;
      setAwaitingTurnStart(false);
    }
  }, [awaitingTurnStart, store.connection, store.threadId, running]);

  // Safety timeout fallback in case turn/started and turn/completed are coalesced or dropped.
  useEffect(() => {
    if (!awaitingTurnStart) return;
    const pendingThreadId = awaitingTurnStartThreadRef.current;
    const seqAtStart = pendingThreadId ? store.getThreadCompletionSeq(pendingThreadId) : 0;
    const timer = window.setTimeout(() => {
      awaitingTurnStartThreadRef.current = null;
      setAwaitingTurnStart(false);
      if (
        pendingThreadId &&
        !store.isThreadRunning(pendingThreadId) &&
        store.getThreadCompletionSeq(pendingThreadId) === seqAtStart
      ) {
        store.setTurnDispatchPending(pendingThreadId, false);
      }
    }, AWAITING_TURN_START_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [awaitingTurnStart]);

  // Watch monotonic turn completion records (active and background threads) so
  // <16ms rAF-coalesced turns are never missed and pending drains survive both
  // temporary blockers and switching away while a thread finishes.
  useEffect(() => {
    const completed = store.lastCompletedTurn;
    if (completed && completed.seq !== lastProcessedCompletedSeqRef.current) {
      lastProcessedCompletedSeqRef.current = completed.seq;

      const completedThreadId = completed.threadId;
      if (completedThreadId) {
        lastSeenSeqByThreadRef.current.set(completedThreadId, completed.seq);
      }
      if (
        awaitingTurnStartThreadRef.current !== null &&
        (completedThreadId === null || awaitingTurnStartThreadRef.current === completedThreadId)
      ) {
        awaitingTurnStartThreadRef.current = null;
        setAwaitingTurnStart(false);
      }

      const stoppedKey =
        completedThreadId && completed.turnId
          ? stopKey(completedThreadId, completed.turnId)
          : null;
      const stopped = stoppedKey ? stoppedByUserTurnsRef.current.has(stoppedKey) : false;
      if (stoppedKey) {
        stoppedByUserTurnsRef.current.delete(stoppedKey);
      }
      if (completedThreadId && (completed.status === "interrupted" || !stopped)) {
        clearStoppedTurnsForThread(stoppedByUserTurnsRef.current, completedThreadId);
      }

      const overflowFailed =
        !stopped &&
        !store.quotaExhausted &&
        completed.status === "failed" &&
        completedThreadId === store.threadId &&
        isContextOverflowErrorText(store.errorText);

      const failedOrStopped =
        stopped ||
        completed.status === "failed" ||
        completed.status === "interrupted" ||
        store.quotaExhausted;

      if (failedOrStopped) {
        if (completedThreadId) {
          pendingDrainThreadsRef.current.delete(completedThreadId);
        }
        if (
          overflowFailed &&
          completedThreadId &&
          getThreadQueue(queueByThread, completedThreadId).length === 0 &&
          !compacting &&
          !compactInFlight.current &&
          !autoCompactedThreadsRef.current.has(completedThreadId) &&
          compactionCount <= (compactionsAtTurnStartRef.current.get(completedThreadId) ?? compactionCount)
        ) {
          setPendingAutoCompactThreadId(completedThreadId);
        } else if (completedThreadId) {
          setPendingAutoCompactThreadId((curr) => (curr === completedThreadId ? null : curr));
        }
      } else if (completedThreadId) {
        if (getThreadQueue(queueByThread, completedThreadId).length > 0) {
          pendingDrainThreadsRef.current.add(completedThreadId);
        } else if (
          completedThreadId === store.threadId &&
          completed.status === "completed" &&
          !compacting &&
          !compactInFlight.current &&
          !autoCompactedThreadsRef.current.has(completedThreadId) &&
          compactionCount <= (compactionsAtTurnStartRef.current.get(completedThreadId) ?? compactionCount)
        ) {
          const resolved = resolveContextWindow({
            providerWindow,
            usage: store.usage,
            autoCompactPercent: appearance.autoCompactPercent,
          });
          const usedTokens = activeContextTokens(store.usage);
          if (
            resolved &&
            resolved.autoCompactLimit !== null &&
            usedTokens >= resolved.autoCompactLimit
          ) {
            setPendingAutoCompactThreadId(completedThreadId);
          }
        }
      }
    }

    // Catch background thread completions that were overwritten in lastCompletedTurn
    // before React flushed (e.g. multiple threads finishing in the same frame).
    for (const [tid, seq] of Object.entries(store.lastCompletedSeqByThread)) {
      const prevSeq = lastSeenSeqByThreadRef.current.get(tid) ?? 0;
      if (seq <= prevSeq) continue;
      lastSeenSeqByThreadRef.current.set(tid, seq);
      const prefix = `${tid}:`;
      let wasStoppedByUser = false;
      for (const entry of stoppedByUserTurnsRef.current) {
        if (entry.startsWith(prefix)) {
          wasStoppedByUser = true;
          stoppedByUserTurnsRef.current.delete(entry);
        }
      }
      const terminalStatus = store.lastCompletedStatusByThread[tid] ?? "completed";
      if (wasStoppedByUser || store.quotaExhausted || terminalStatus !== "completed") {
        pendingDrainThreadsRef.current.delete(tid);
        continue;
      }
      if (getThreadQueue(queueByThread, tid).length > 0) {
        pendingDrainThreadsRef.current.add(tid);
      }
    }
  }, [
    store.lastCompletedTurn,
    store.lastCompletedSeqByThread,
    store.lastCompletedStatusByThread,
    store.threadId,
    store.quotaExhausted,
    store.errorText,
    queueByThread,
    compacting,
    compactionCount,
    providerWindow,
    store.usage,
    appearance.autoCompactPercent,
  ]);

  // Auto-dispatch the next queued message once any temporary blockers clear.
  useEffect(() => {
    const targetThreadId = store.threadId;
    if (!targetThreadId) return;
    if (queuedMessages.length === 0) {
      pendingDrainThreadsRef.current.delete(targetThreadId);
      return;
    }
    if (
      !pendingDrainThreadsRef.current.has(targetThreadId) ||
      disabled ||
      busy ||
      draftLocked ||
      sending ||
      inFlight.current ||
      compacting ||
      compactInFlight.current ||
      running ||
      awaitingTurnStart ||
      dispatchPending ||
      store.isRollbackInFlight(targetThreadId) ||
      store.quotaExhausted ||
      blockedByApproval
    ) {
      return;
    }

    const { item: head, next: nextQueue } = shiftQueuedForThread(queueByThread, targetThreadId);
    if (!head) {
      pendingDrainThreadsRef.current.delete(targetThreadId);
      return;
    }

    pendingDrainThreadsRef.current.delete(targetThreadId);
    setQueueByThread((prev) =>
      prev === queueByThread ? nextQueue : removeQueuedForThread(prev, targetThreadId, head.id),
    );

    const input = buildTurnInputs(head.text, head.attachments);
    if (input.length === 0) return;

    const sendingMode: ModeKind = store.collaborationMode;
    const sendingInWorkMode = isWorkMode;
    const needExplicitMode =
      sendingInWorkMode ||
      sendingMode === "plan" ||
      store.needsDefaultCollaborationModeReset(targetThreadId) ||
      workModeSentThreadsRef.current.has(targetThreadId);
    const collaborationModePayload = needExplicitMode
      ? buildCollaborationMode(
          sendingMode,
          store.collaborationModes,
          effectiveModelId,
          store.effort,
          fallbackModelId,
          sendingInWorkMode,
        )
      : undefined;

    const completionSeqAtStart = store.getThreadCompletionSeq(targetThreadId);
    const seq = ++sendSeqRef.current;
    inFlight.current = true;
    setSending(true);
    autoCompactedThreadsRef.current.delete(targetThreadId);
    compactionsAtTurnStartRef.current.set(targetThreadId, compactionCount);
    setPendingAutoCompactThreadId((curr) => (curr === targetThreadId ? null : curr));
    store.setTurnDispatchPending(targetThreadId, true);
    const clientUserMessageId = createClientUserMessageId();
    store.addOptimisticUserMessage({
      threadId: targetThreadId,
      clientId: clientUserMessageId,
      content: input,
      turnId: null,
    });
    void startTurn({
      threadId: targetThreadId,
      clientUserMessageId,
      cwd: store.cwd.trim() || undefined,
      input,
      ...(collaborationModePayload
        ? { collaborationMode: collaborationModePayload }
        : {
            ...(effectiveModelId ? { model: effectiveModelId } : {}),
            ...(store.effort ? { effort: store.effort } : {}),
          }),
    })
      .then(() => {
        if (
          store.threadId === targetThreadId ||
          store.threads.some((entry) => entry.id === targetThreadId)
        ) {
          if (collaborationModePayload) {
            if (sendingInWorkMode) {
              workModeSentThreadsRef.current.add(targetThreadId);
            } else {
              workModeSentThreadsRef.current.delete(targetThreadId);
            }
            store.markCollaborationModeSent(targetThreadId, sendingMode);
          }
        }
        const alreadyCompleted = store.getThreadCompletionSeq(targetThreadId) > completionSeqAtStart;
        const activeNow = store.isThreadRunning(targetThreadId);
        if (alreadyCompleted || activeNow) {
          store.setTurnDispatchPending(targetThreadId, false);
        }
        if (!mountedRef.current || seq !== sendSeqRef.current || store.threadId !== targetThreadId) {
          if (!alreadyCompleted && !activeNow) {
            window.setTimeout(() => {
              if (
                !store.isThreadRunning(targetThreadId) &&
                store.getThreadCompletionSeq(targetThreadId) === completionSeqAtStart
              ) {
                store.setTurnDispatchPending(targetThreadId, false);
              }
            }, AWAITING_TURN_START_TIMEOUT_MS);
          }
          return;
        }
        if (!activeNow && !alreadyCompleted) {
          awaitingTurnStartThreadRef.current = targetThreadId;
          setAwaitingTurnStart(true);
        }
      })
      .catch((err: unknown) => {
        store.removeOptimisticUserMessage(clientUserMessageId, targetThreadId);
        store.setTurnDispatchPending(targetThreadId, false);
        if (
          mountedRef.current &&
          (store.threadId === targetThreadId ||
            store.threads.some((entry) => entry.id === targetThreadId))
        ) {
          setQueueByThread((curr) => prependQueuedForThread(curr, targetThreadId, head));
        }
        if (mountedRef.current && seq === sendSeqRef.current && store.threadId === targetThreadId) {
          store.pushError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (seq === sendSeqRef.current) {
          inFlight.current = false;
          if (mountedRef.current) {
            setSending(false);
          }
        }
      });
  }, [
    store.connection,
    store.threadId,
    disabled,
    running,
    awaitingTurnStart,
    dispatchPending,
    store.rollbackInFlightByThread,
    busy,
    draftLocked,
    sending,
    compacting,
    compactionCount,
    store.quotaExhausted,
    blockedByApproval,
    queueByThread,
    queuedMessages,
    store.collaborationMode,
    store.collaborationModes,
    effectiveModelId,
    store.effort,
    fallbackModelId,
    store.lastCompletedTurn,
    store.lastCompletedSeqByThread,
    isWorkMode,
  ]);

  // Execute percentage-triggered auto-compaction once turn-start/running state settles cleanly.
  useEffect(() => {
    const targetThreadId = store.threadId;
    if (!targetThreadId || pendingAutoCompactThreadId !== targetThreadId) return;
    if (queuedMessages.length > 0 || store.quotaExhausted) {
      setPendingAutoCompactThreadId(null);
      return;
    }
    if (
      disabled ||
      busy ||
      draftLocked ||
      sending ||
      inFlight.current ||
      compacting ||
      compactInFlight.current ||
      effectiveRunning ||
      store.isThreadRunning(targetThreadId) ||
      store.isTurnDispatchPending(targetThreadId) ||
      store.isRollbackInFlight(targetThreadId) ||
      blockedByApproval
    ) {
      return;
    }
    setPendingAutoCompactThreadId(null);
    void compact();
  }, [
    pendingAutoCompactThreadId,
    store.threadId,
    queuedMessages.length,
    store.quotaExhausted,
    disabled,
    busy,
    draftLocked,
    sending,
    compacting,
    compactionCount,
    effectiveRunning,
    store.rollbackInFlightByThread,
    blockedByApproval,
  ]);

  return (
    <div className="composer-stack" ref={stackRef}>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        style={{ display: "none" }}
        onChange={(event) => {
          const picked = Array.from(event.target.files ?? []);
          event.target.value = "";
          void handleBrowserFiles(picked);
        }}
      />
      <InlineMentionPalette
        trigger={mentionTrigger}
        workspaceRoot={workspaceRoot}
        listId="inline-mention-list"
        onPickFile={handlePickMentionFile}
        onPickSkill={handlePickMentionSkill}
        onManageSkills={() => runSlashCommand("skills-settings")}
        onActiveOptionChange={setMentionActiveDescendant}
        onClose={() => {
          if (mentionKey) setDismissedMentionKey(mentionKey);
          requestAnimationFrame(() => {
            textareaRef.current?.focus();
          });
        }}
      />
      <SlashCommandPalette
        open={slashOpen}
        query={text}
        commands={slashCommands}
        onPick={handleSlashCommand}
        onActiveOptionChange={setSlashActiveDescendant}
        onClose={() => {
          setText("");
          setCaret(0);
          if (pendingShellCommand !== null && !shellRunning) {
            setPendingShellCommand(null);
          }
        }}
      />
      {!isWorkMode && pendingShellCommand !== null && (
        <div
          className="composer-shell-confirm"
          role="region"
          aria-label="Direct shell command confirmation"
        >
          <div className="composer-shell-confirm__head">
            <Icon name="terminal" size={14} />
            <span>Confirm direct shell command</span>
          </div>
          <p className="composer-shell-confirm__note">
            Invokes <code>thread/shellCommand</code> directly in the active workspace without starting an agent turn.
          </p>
          <code className="composer-shell-confirm__cmd">{pendingShellCommand}</code>
          <div className="composer-shell-confirm__actions">
            <button
              type="button"
              className="composer-shell-confirm__btn composer-shell-confirm__btn--secondary"
              disabled={shellRunning}
              onClick={() => setPendingShellCommand(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="composer-shell-confirm__btn composer-shell-confirm__btn--primary"
              disabled={shellRunning}
              onClick={() => void confirmShellCommand()}
            >
              {shellRunning ? "Running…" : "Confirm run shell"}
            </button>
          </div>
        </div>
      )}
      {shellResult !== null && (
        <div
          className={`composer-shell-result ${
            shellResult.ok ? "composer-shell-result--ok" : "composer-shell-result--error"
          }`}
          role={shellResult.ok ? "status" : "alert"}
          aria-live="polite"
        >
          <span className="composer-shell-result__text">{shellResult.message}</span>
          <button
            type="button"
            className="composer-shell-result__dismiss"
            aria-label="Dismiss shell result"
            onClick={() => setShellResult(null)}
          >
            <Icon name="x" size={12} />
          </button>
        </div>
      )}
      {contextSlot}
      <ComposerInput
        textareaRef={textareaRef}
        onSelectionChange={setCaret}
        value={text}
        onChange={handleTextChange}
        onSubmit={() => void send()}
        // No active turn id yet: the engine accepted the turn but has not
        // announced it, so hide Stop rather than expose a dead button.
        onStop={store.activeTurnId ? () => void stop() : undefined}
        canSteer={Boolean(store.activeTurnId)}
        onSteer={() => void steer()}
        onQueue={queueFollowUp}
        queuedMessages={queuedMessages}
        onSteerQueued={(id) => void steerQueued(id)}
        onSendQueuedNow={(id) => void sendQueuedNow(id)}
        onEditQueued={editQueued}
        onRemoveQueued={removeQueued}
        disabled={disabled}
        busy={busy || sending}
        readOnly={draftLocked}
        running={effectiveRunning}
        attachments={attachments}
        onRemoveAttachment={removeAttachment}
        onAttachFiles={(files) => void handleBrowserFiles(files)}
        externalDragOver={nativeDragOver}
        attachButtonRef={attachButtonRef}
        attachMenuOpen={attachMenuOpen}
        onToggleAttachMenu={() => setAttachMenuOpen((open) => !open)}
        attachMenuSlot={
          <AttachPopover
            open={attachMenuOpen}
            workspaceRoot={workspaceRoot}
            anchorRef={attachButtonRef}
            onPickFromComputer={() => void handlePickFromComputer()}
            onPickWorkspaceFile={handlePickWorkspaceFile}
            onClose={closeAttachMenu}
          />
        }
        dictating={dictating}
        dictationInterim={dictationInterim}
        dictationError={dictationError}
        onDismissDictationError={() => setDictationError(null)}
        onToggleDictation={dictationSupported ? handleToggleDictation : undefined}
        dictateLabel={
          dictationSupported
            ? undefined
            : "Voice dictation is unavailable in this desktop WebView"
        }
        popup={{
          role: "combobox",
          expanded: slashOpen || Boolean(mentionTrigger),
          controls: slashOpen
            ? "slash-command-list"
            : mentionTrigger
              ? "inline-mention-list"
              : undefined,
          activeDescendant: slashOpen
            ? slashActiveDescendant
            : mentionTrigger
              ? mentionActiveDescendant
              : undefined,
        }}
        placeholder={
          !store.isConnected
            ? "Waiting for engine…"
            : !store.threadId
              ? "Start or select a chat…"
              : "Do anything"
        }
        modePillSlot={
          store.collaborationMode === "plan" ? (
            <span className="composer-mode-pill" role="status">
              <span>Plan mode</span>
              <button
                type="button"
                className="composer-mode-pill__exit"
                aria-label="Exit plan mode"
                title="Exit plan mode"
                onClick={() => store.setCollaborationMode("default")}
              >
                <Icon name="x" size={11} />
              </button>
            </span>
          ) : undefined
        }
        permissionSlot={permissionSlot}
        modelSlot={modelSlot}
        statusSlot={
          <ContextWindowMeter
            threadId={store.threadId}
            usage={store.usage}
            providerWindow={providerWindow}
            providerName={store.provider?.name || store.provider?.id || null}
            modelName={store.model ?? store.provider?.model ?? null}
            compacting={compacting}
            canCompact={Boolean(
              store.threadId &&
                store.usage &&
                !disabled &&
                !busy &&
                !draftLocked &&
                !effectiveRunning &&
                !compacting,
            )}
            compactDisabledReason={
              effectiveRunning
                ? "Finish the current turn before compacting."
                : !store.usage
                  ? "Context usage appears after the first turn."
                  : undefined
            }
            onCompact={() => void compact()}
          />
        }
      />
    </div>
  );
}
