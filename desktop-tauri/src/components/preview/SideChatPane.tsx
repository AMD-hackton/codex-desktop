import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import {
  MAX_ATTACHMENTS,
  attachmentFromBrowserFile,
  attachmentFromPath,
  attachmentFromSkill,
  buildTurnInputs,
  pickOsFiles,
  type ComposerAttachment,
} from "../../lib/api/attachments";
import {
  createDictationController,
  isDictationSupported,
  type DictationController,
} from "../../lib/api/dictation";
import { listCollaborationModes } from "../../lib/api/interactions";
import { runThreadShellCommand } from "../../lib/api/advanced";
import { reasoningEffortsFor } from "../../lib/api/models";
import {
  applyPermissionToThread,
  savePermissionPreference,
  toPermissionPickerOptions,
} from "../../lib/api/permissions";
import { compactThread, forkThread, updateThreadSettings } from "../../lib/api/threads";
import { createClientUserMessageId, interruptTurn, startTurn, steerTurn } from "../../lib/api/turns";
import { getAppearanceSnapshot, subscribeAppearance } from "../../lib/appearance";
import { detectActiveMention, removeMentionToken } from "../../lib/composerMentions";
import {
  activeContextTokens,
  formatTokens,
  isContextOverflowErrorText,
  resolveContextWindow,
  resolveRouterModelContextWindow,
  validContextWindow,
} from "../../lib/format/tokens";
import { WORK_MODE_DEVELOPER_INSTRUCTIONS } from "../../lib/app/workMode";
import type { CollaborationMode } from "../../lib/protocol/CollaborationMode";
import type { ModeKind } from "../../lib/protocol/ModeKind";
import type { ReasoningEffort } from "../../lib/protocol/ReasoningEffort";
import type { CollaborationModeMask } from "../../lib/protocol/v2/CollaborationModeMask";
import type { UserInput } from "../../lib/protocol/v2/UserInput";
import {
  MAX_QUEUED_MESSAGES,
  createQueuedTurnMessage,
  type QueuedTurnMessage,
} from "../../lib/turnQueue";
import { workspaceName } from "../../lib/workspaces";
import { store, type UiItem } from "../../store/appStore";
import { sideChatRegistry, type SideChatSession } from "../../store/sideChatStore";
import { TranscriptView } from "../Transcript";
import { AttachPopover } from "../composer/AttachPopover";
import { ComposerInput } from "../composer/ComposerInput";
import { ContextWindowMeter } from "../composer/ContextWindowMeter";
import { InlineMentionPalette, type InlineMentionSkill } from "../composer/InlineMentionPalette";
import {
  SlashCommandPalette,
  findExactSlashCommand,
  type SlashCommand,
} from "../composer/SlashCommandPalette";
import { Icon } from "../icons";
import { GuardianReviewBanner } from "../panels/GuardianReviewBanner";
import { GoalTrackerStrip, LiveProgressDock } from "../panels/LiveProgressDock";
import { ModelPicker, type ModelOption } from "../panels/ModelPicker";
import { PermissionPicker } from "../panels/PermissionPicker";
import type { SettingsTabKey } from "../panels/SettingsTabs";
import { UsageLimitCard } from "../panels/UsageLimitCard";
import {
  SIDE_SLASH_COMMANDS,
  WORK_MODE_HIDDEN_SLASH_COMMANDS,
  attachmentDedupKey,
  attachmentsFromUserInputs,
  clearStoppedTurnsForThread,
  errorMessage,
  stopKey,
  threadOptionLabel,
} from "./sideChatHelpers";
import "./side-chat.css";

export interface SideChatPaneProps {
  sessionId: string;
  initialThreadId?: string | null;
  initialCwd: string;
  active?: boolean;
  connected: boolean;
  onTitleChange(title: string): void;
  onPromoteToMain(threadId: string): void;
  onOpenSettings(tab?: SettingsTabKey): void;
  onOpenDiff?(cwd?: string, threadId?: string | null): void;
  onForkToThread?(threadId: string): void | Promise<void>;
  onOpenShare?(threadId: string | null): void;
  onOpenRemoteControl?(): void;
  onOpenMcpInspector?(): void;
}

const EMPTY_ITEMS: UiItem[] = [];
const EMPTY_DURATIONS: Record<string, number> = {};
const ROUTER_REASONING_EFFORTS = ["low", "medium", "high"];
const EMPTY_QUEUED_MESSAGES: QueuedTurnMessage[] = [];
const AWAITING_TURN_START_TIMEOUT_MS = 2500;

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

export function SideChatPane({
  sessionId,
  initialThreadId = null,
  initialCwd,
  active = true,
  connected,
  onTitleChange,
  onPromoteToMain,
  onOpenSettings,
  onOpenDiff,
  onForkToThread,
  onOpenShare,
  onOpenRemoteControl,
  onOpenMcpInspector,
}: SideChatPaneProps): ReactElement {
  useSyncExternalStore(store.subscribeShell, store.getShellSnapshot, store.getShellSnapshot);
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const isWorkMode = appearance.interfaceMode === "work";
  const sideSlashCommands = useMemo(
    () =>
      isWorkMode
        ? SIDE_SLASH_COMMANDS.filter(
            (command) => !WORK_MODE_HIDDEN_SLASH_COMMANDS.has(command.name),
          )
        : SIDE_SLASH_COMMANDS,
    [isWorkMode],
  );
  const sideRevision = useSyncExternalStore(
    sideChatRegistry.subscribe,
    sideChatRegistry.getSnapshot,
  );

  const session: SideChatSession | undefined = sideChatRegistry.getSession(sessionId);
  const threadId = session?.threadId ?? null;
  const loading = Boolean(session?.loading);
  const sessionCwd = session?.cwd || initialCwd;
  const items = session?.items ?? EMPTY_ITEMS;
  const turnStatus = session?.turnStatus ?? "idle";
  const activeTurnId = session?.activeTurnId ?? null;
  const turnStartedAt = session?.turnStartedAt ?? null;
  const turnDurations = session?.turnDurations ?? EMPTY_DURATIONS;
  const lastCompletedTurn = session?.lastCompletedTurn ?? null;
  const queuedMessages = session?.queuedMessages ?? EMPTY_QUEUED_MESSAGES;
  const pendingDrain = Boolean(session?.pendingDrain);
  const pendingAutoCompact = Boolean(session?.pendingAutoCompact);
  const hasStickyPlanMode = Boolean(session?.hasStickyPlanMode);
  const usage = session?.usage ?? null;
  const model = session?.model ?? null;
  const effort = session?.effort ?? null;
  const permissionProfile = session?.permissionProfile ?? null;
  const collaborationMode: ModeKind = session?.collaborationMode ?? "default";
  const errorText = session?.errorText ?? "";
  const sessionQuotaExhausted = Boolean(session?.quotaExhausted);
  const turnPlan = session?.turnPlan ?? null;
  const goal = session?.goal ?? null;
  const hookRuns = session?.hookRuns ?? [];
  const realtimeSignals = session?.realtimeSignals ?? [];
  const mcpStartup = session?.mcpStartupByName
    ? Object.values(session.mcpStartupByName)
    : [];

  const sessionIdRef = useRef(sessionId);
  const threadIdRef = useRef(threadId);
  const sectionRef = useRef<HTMLElement | null>(null);
  const usageCardRef = useRef<HTMLDivElement | null>(null);

  const [text, setTextState] = useState<string>(
    () => sideChatRegistry.getSession(sessionId)?.draftText ?? "",
  );
  const textRef = useRef(text);
  useLayoutEffect(() => {
    textRef.current = text;
  }, [text]);
  const setText = useCallback((next: string | ((prev: string) => string)) => {
    const resolved = typeof next === "function" ? next(textRef.current) : next;
    textRef.current = resolved;
    sideChatRegistry.setDraftText(sessionIdRef.current, resolved);
    setTextState(resolved);
  }, []);

  const stackRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [caret, setCaret] = useState(
    () => (sideChatRegistry.getSession(sessionId)?.draftText ?? "").length,
  );
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchOpenNonce, setSearchOpenNonce] = useState(0);
  const openTranscriptSearch = useCallback(() => {
    setSearchOpen(true);
    setSearchOpenNonce((n) => n + 1);
  }, []);
  const closeTranscriptSearch = useCallback(() => {
    setSearchOpen(false);
  }, []);

  const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [awaitingTurnStart, setAwaitingTurnStart] = useState(false);
  const [actionInFlight, setActionInFlight] = useState(false);
  const [forkInFlight, setForkInFlight] = useState(false);

  const [attachments, setAttachmentsState] = useState<ComposerAttachment[]>(
    () => sideChatRegistry.getSession(sessionId)?.attachments ?? [],
  );
  const attachmentsRef = useRef<ComposerAttachment[]>(attachments);
  const setAttachments = useCallback((next: ComposerAttachment[]) => {
    attachmentsRef.current = next;
    sideChatRegistry.setAttachments(sessionIdRef.current, next);
    setAttachmentsState(next);
  }, []);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const attachButtonRef = useRef<HTMLButtonElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [dictating, setDictating] = useState(false);
  const [dictationInterim, setDictationInterim] = useState("");
  const [dictationError, setDictationError] = useState<string | null>(null);
  const dictationRef = useRef<DictationController | null>(null);
  const [pendingShellCommand, setPendingShellCommand] = useState<string | null>(null);
  const [shellRunning, setShellRunning] = useState(false);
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

  const [compacting, setCompacting] = useState(false);
  const compactInFlight = useRef(false);
  const compactTurnSeen = useRef(false);
  const compactionsAtStart = useRef(0);
  const compactingThread = useRef<string | null>(null);

  const mountedRef = useRef(true);
  const bootedRef = useRef<Set<string>>(new Set());
  const inFlight = useRef(false);
  const actionInFlightRef = useRef(false);
  const forkInFlightRef = useRef(false);
  const sendSeqRef = useRef(0);
  const actionSeqRef = useRef(0);
  const forkSeqRef = useRef(0);
  const modelSelectSeqRef = useRef(0);
  const effortSelectSeqRef = useRef(0);
  const permSelectSeqRef = useRef(0);
  const awaitingTurnStartThreadRef = useRef<string | null>(null);
  const lastProcessedCompletedSeqRef = useRef<number>(session?.lastCompletedTurn?.seq ?? 0);
  const stoppedByUserTurnsRef = useRef<Set<string>>(new Set());
  const autoCompactedThreadsRef = useRef<Set<string>>(new Set());
  const compactionsAtTurnStartRef = useRef<Map<string, number>>(new Map());
  const draftByThreadRef = useRef(new Map<string, string>());
  const pendingDraftRestoreRef = useRef<{
    threadId: string;
    text: string;
    attachments?: ComposerAttachment[];
  } | null>(null);
  const prevDraftThreadIdRef = useRef<string | null>(threadId);
  const prevDraftSessionIdRef = useRef<string>(sessionId);
  const prevCleanupThreadIdRef = useRef<string | null>(threadId);
  const prevCleanupSessionIdRef = useRef<string>(sessionId);
  const removedThreadIdsRef = useRef<Set<string>>(new Set());
  const selfReplacedThreadRef = useRef<{ from: string; to: string } | null>(null);
  const [routerWindowByThread, setRouterWindowByThread] = useState<Record<string, number | null>>(
    {},
  );

  useEffect(() => {
    const prevId = prevDraftThreadIdRef.current;
    const prevSessionId = prevDraftSessionIdRef.current;
    if (prevId === threadId && prevSessionId === sessionId) return;
    if (
      prevSessionId === sessionId &&
      threadId &&
      pendingDraftRestoreRef.current?.threadId === threadId
    ) {
      const pending = pendingDraftRestoreRef.current;
      pendingDraftRestoreRef.current = null;
      if (prevId !== null && prevId !== threadId) {
        removedThreadIdsRef.current.delete(prevId);
        draftByThreadRef.current.delete(prevId);
      }
      removedThreadIdsRef.current.delete(threadId);
      prevDraftThreadIdRef.current = threadId;
      prevDraftSessionIdRef.current = sessionId;
      setText(pending.text);
      setCaret(pending.text.length);
      if (pending.attachments !== undefined) {
        setAttachments(pending.attachments);
      }
      return;
    }
    pendingDraftRestoreRef.current = null;
    if (prevId !== null && prevId !== threadId) {
      if (removedThreadIdsRef.current.has(prevId)) {
        removedThreadIdsRef.current.delete(prevId);
        draftByThreadRef.current.delete(prevId);
      } else {
        const prevText = textRef.current;
        draftByThreadRef.current.delete(prevId);
        if (prevText.trim().length > 0) {
          draftByThreadRef.current.set(prevId, prevText);
          while (draftByThreadRef.current.size > 50) {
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
    prevDraftSessionIdRef.current = sessionId;
    if (prevSessionId !== sessionId) {
      const nextSession = sideChatRegistry.getSession(sessionId);
      const restored = nextSession?.draftText ?? (threadId ? (draftByThreadRef.current.get(threadId) ?? "") : "");
      const restoredAttachments = nextSession?.attachments ?? [];
      textRef.current = restored;
      setTextState(restored);
      setCaret(restored.length);
      attachmentsRef.current = restoredAttachments;
      setAttachmentsState(restoredAttachments);
      return;
    }
    if (prevId !== threadId || threadId === null) {
      const restored = threadId
        ? (draftByThreadRef.current.get(threadId) ??
            sideChatRegistry.getSession(sessionId)?.draftText ??
            "")
        : "";
      setText(restored);
      setCaret(restored.length);
      if (prevId !== null && prevId !== threadId) {
        setAttachments([]);
      }
    }
  }, [sessionId, threadId, setText, setAttachments]);

  useLayoutEffect(() => {
    sessionIdRef.current = sessionId;
    threadIdRef.current = threadId;
  }, [sessionId, threadId]);

  const onTitleChangeRef = useRef(onTitleChange);
  useLayoutEffect(() => {
    onTitleChangeRef.current = onTitleChange;
  }, [onTitleChange]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dictationRef.current?.abort();
      dictationRef.current = null;
    };
  }, []);

  // Ensure session exists and boot its backing thread once connected.
  useEffect(() => {
    const current = sideChatRegistry.ensureSession(sessionId, initialCwd);
    if (!connected) {
      if (!current.threadId && !current.loading) {
        bootedRef.current.delete(sessionId);
      }
      return;
    }

    if (bootedRef.current.has(sessionId)) return;
    if (current.threadId || current.loading) {
      bootedRef.current.add(sessionId);
      return;
    }
    bootedRef.current.add(sessionId);

    const requestedThreadId =
      typeof initialThreadId === "string" && initialThreadId.trim()
        ? initialThreadId.trim()
        : null;

    if (requestedThreadId) {
      void (async () => {
        let attached = false;
        try {
          const outcome: unknown = await sideChatRegistry.attachExistingThread(
            sessionId,
            requestedThreadId,
          );
          const latest = sideChatRegistry.getSession(sessionId);
          attached = outcome !== false && Boolean(latest?.threadId);
        } catch {
          attached = false;
        }
        if (attached) return;
        if (!mountedRef.current || sessionIdRef.current !== sessionId) return;
        const latest = sideChatRegistry.getSession(sessionId);
        if (!latest || latest.threadId || latest.loading) return;
        sideChatRegistry.clearError(sessionId);
        try {
          await sideChatRegistry.startNewThread(sessionId, initialCwd);
        } catch (err) {
          if (mountedRef.current && sessionIdRef.current === sessionId) {
            sideChatRegistry.pushError(sessionId, errorMessage(err));
          }
        }
      })();
    } else {
      void Promise.resolve(
        sideChatRegistry.startNewThread(sessionId, initialCwd),
      ).catch((err: unknown) => {
        if (mountedRef.current && sessionIdRef.current === sessionId) {
          sideChatRegistry.pushError(sessionId, errorMessage(err));
        }
      });
    }
  }, [sessionId, initialThreadId, initialCwd, connected]);

  // Clean up transient composer state when switching sessions or threads.
  useEffect(() => {
    const prevSessionId = prevCleanupSessionIdRef.current;
    const prevThreadId = prevCleanupThreadIdRef.current;
    const isInitialMount = prevSessionId === sessionId && prevThreadId === threadId;
    prevCleanupSessionIdRef.current = sessionId;
    prevCleanupThreadIdRef.current = threadId;

    const prevPendingThread = awaitingTurnStartThreadRef.current;
    if (
      prevPendingThread &&
      prevPendingThread !== threadId &&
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
    const isSelfReplacement =
      selfReplacedThreadRef.current !== null &&
      selfReplacedThreadRef.current.from === prevThreadId &&
      selfReplacedThreadRef.current.to === threadId &&
      prevSessionId === sessionId;
    if (isSelfReplacement) {
      selfReplacedThreadRef.current = null;
    } else {
      actionSeqRef.current += 1;
      actionInFlightRef.current = false;
      setActionInFlight(false);
    }
    forkSeqRef.current += 1;
    forkInFlightRef.current = false;
    setForkInFlight(false);
    modelSelectSeqRef.current += 1;
    effortSelectSeqRef.current += 1;
    permSelectSeqRef.current += 1;
    awaitingTurnStartThreadRef.current = null;
    setAwaitingTurnStart(false);
    lastProcessedCompletedSeqRef.current =
      sideChatRegistry.getSession(sessionId)?.lastCompletedTurn?.seq ?? 0;
    dictationRef.current?.abort();
    dictationRef.current = null;
    setDictating(false);
    setDictationInterim("");
    setDictationError(null);
    setPendingShellCommand(null);
    setShellRunning(false);
    setShellResult(null);
    if (!isInitialMount) {
      setSearchOpen(false);
    }
    setAttachMenuOpen(false);
    setDismissedMentionKey(null);
  }, [sessionId, threadId]);

  useEffect(() => {
    return store.subscribeThreadRemoved((removedId) => {
      removedThreadIdsRef.current.add(removedId);
      draftByThreadRef.current.delete(removedId);
      setRouterWindowByThread((prev) => {
        if (!Object.hasOwn(prev, removedId)) return prev;
        const { [removedId]: _removed, ...rest } = prev;
        return rest;
      });
      clearStoppedTurnsForThread(stoppedByUserTurnsRef.current, removedId);
      autoCompactedThreadsRef.current.delete(removedId);
      compactionsAtTurnStartRef.current.delete(removedId);
      if (awaitingTurnStartThreadRef.current === removedId) {
        awaitingTurnStartThreadRef.current = null;
        setAwaitingTurnStart(false);
      }
    });
  }, []);

  // Scoped Cmd/Ctrl+F opens search inside the side chat transcript without Main Chat hijacking it.
  useEffect(() => {
    if (!active) return;
    const sectionEl = sectionRef.current;
    if (!sectionEl) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "f") return;
      if (event.defaultPrevented || event.isComposing) return;
      if (document.querySelector('dialog[open], :not(dialog)[aria-modal="true"]')) return;
      const targetEl = event.target instanceof Element ? event.target : null;
      const activeEl =
        document.activeElement instanceof Element ? document.activeElement : null;
      const inSideChat = Boolean(
        (targetEl && sectionEl.contains(targetEl)) ||
          (activeEl && sectionEl.contains(activeEl)),
      );
      if (!inSideChat) return;
      const nativeFindSelector =
        ".cm-editor, .xterm, [data-native-find], .preview-editor, .preview-editor__textarea, .file-editor, .code-editor";
      if (
        targetEl?.closest(nativeFindSelector) ||
        activeEl?.closest(nativeFindSelector)
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      openTranscriptSearch();
    };
    sectionEl.addEventListener("keydown", handleKeyDown);
    return () => sectionEl.removeEventListener("keydown", handleKeyDown);
  }, [active, openTranscriptSearch]);

  // Close popovers and stop dictation when the pane becomes hidden.
  useEffect(() => {
    if (active) return;
    setAttachMenuOpen(false);
    setSearchOpen(false);
    if (dictationRef.current?.isListening()) {
      dictationRef.current.abort();
      dictationRef.current = null;
      setDictating(false);
      setDictationInterim("");
    }
  }, [active]);

  const catalogThread = threadId
    ? (store.threads.find((t) => t.id === threadId) ?? null)
    : null;
  const resolvedTitle =
    catalogThread?.name?.trim() || session?.title?.trim() || "Side chat";

  const lastTitleRef = useRef<{ sessionId: string; title: string } | null>(null);
  useEffect(() => {
    if (
      lastTitleRef.current?.sessionId === sessionId &&
      lastTitleRef.current?.title === resolvedTitle
    ) {
      return;
    }
    lastTitleRef.current = { sessionId, title: resolvedTitle };
    onTitleChangeRef.current(resolvedTitle);
  }, [sessionId, resolvedTitle]);

  const closeAttachMenu = useCallback(() => setAttachMenuOpen(false), []);

  const composerDisabled = !connected || !threadId || loading;
  const dispatchPending = store.isTurnDispatchPending(threadId);
  const rollbackInFlight = store.isRollbackInFlight(threadId);
  const running = turnStatus === "inProgress";
  const effectiveAwaitingTurnStart =
    awaitingTurnStart &&
    awaitingTurnStartThreadRef.current === threadId &&
    !composerDisabled &&
    !running;
  const effectiveDispatchPending = dispatchPending && !composerDisabled && !running;
  const effectiveRunning = running || effectiveAwaitingTurnStart || effectiveDispatchPending;
  const composerReadOnly = actionInFlight || rollbackInFlight;
  const effectiveActionBusy =
    composerDisabled ||
    effectiveRunning ||
    sending ||
    awaitingTurnStart ||
    actionInFlight ||
    forkInFlight ||
    dispatchPending ||
    rollbackInFlight;
  const headerBusy =
    effectiveRunning ||
    sending ||
    awaitingTurnStart ||
    actionInFlight ||
    forkInFlight ||
    dispatchPending ||
    rollbackInFlight;
  const blockedByApproval = store.hasPendingServerRequestForThread(threadId);
  const workspaceRoot = sessionCwd.trim() ? sessionCwd.trim() : null;
  const workspaceLabel = workspaceName(sessionCwd);
  const slashListId = `side-slash-${sessionId}`;
  const mentionListId = `side-mention-${sessionId}`;

  const slashOpen =
    !composerDisabled &&
    !sending &&
    !actionInFlight &&
    !forkInFlight &&
    !rollbackInFlight &&
    /^\/[^\s]*$/.test(text);
  const rawMention =
    !composerDisabled &&
    !sending &&
    !actionInFlight &&
    !forkInFlight &&
    !rollbackInFlight &&
    !slashOpen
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

  const handleTextChange = (nextText: string) => {
    setText(nextText);
    if (pendingShellCommand !== null && !shellRunning) {
      setPendingShellCommand(null);
    }
  };

  useEffect(() => {
    if (
      !active ||
      isWorkMode ||
      pendingShellCommand === null ||
      slashOpen ||
      Boolean(mentionTrigger) ||
      shellRunning
    ) {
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
  }, [active, isWorkMode, pendingShellCommand, slashOpen, mentionTrigger, shellRunning, attachMenuOpen]);

  // Cancel popovers and dictation while rollback/edit locks the side chat composer.
  useEffect(() => {
    if (!composerReadOnly) return;
    setAttachMenuOpen(false);
    if (dictationRef.current?.isListening()) {
      dictationRef.current.abort();
      dictationRef.current = null;
      setDictating(false);
      setDictationInterim("");
    }
  }, [composerReadOnly]);

  const compactionCount = items.filter((item) => item.type === "contextCompaction").length;
  const provider = store.provider;
  const effectiveModelId = model ?? provider?.model ?? null;
  const fallbackModelId = provider
    ? (store.routerModels[0]?.id ?? null)
    : (store.models.find((entry) => entry.isDefault)?.id ?? store.models[0]?.id ?? null);
  const activeModelId = provider ? effectiveModelId : null;
  const matchedRouterModel =
    provider && store.routerModels.length > 0 && activeModelId
      ? store.routerModels.find((m) => m.id === activeModelId)
      : undefined;
  const cachedRouterWindow =
    provider && threadId && model && Object.hasOwn(routerWindowByThread, threadId)
      ? routerWindowByThread[threadId]
      : undefined;
  const effectiveContextWindow = provider
    ? provider.contextFromEnv
      ? validContextWindow(provider.contextLength)
      : (resolveRouterModelContextWindow(
          activeModelId,
          matchedRouterModel
            ? matchedRouterModel.contextLength
            : (cachedRouterWindow ?? provider.contextLength),
        ) ??
        cachedRouterWindow ??
        validContextWindow(provider.contextLength))
    : null;
  const providerWindow = effectiveContextWindow;

  const openThreadIdSet = new Set(sideChatRegistry.openThreadIds());
  const availableThreads = store.threads.filter((t) => {
    if (t.id === threadId) return true;
    if (t.id === store.threadId) return false;
    if (openThreadIdSet.has(t.id)) return false;
    return true;
  });

  const selectedOpenAiModel = !provider
    ? (store.models.find((entry) => entry.id === model) ?? null)
    : null;
  const efforts = provider
    ? ROUTER_REASONING_EFFORTS
    : selectedOpenAiModel
      ? reasoningEffortsFor(selectedOpenAiModel)
      : [];
  const pinnedModelId = model ?? provider?.model ?? "default";
  const routerOptions: ModelOption[] = useMemo(
    () =>
      store.routerModels.map((entry) => {
        const ctx = resolveRouterModelContextWindow(entry.id, entry.contextLength);
        return {
          id: entry.id,
          label: entry.id,
          provider: provider?.name || provider?.id,
          description:
            [
              entry.ownedBy ? `by ${entry.ownedBy}` : null,
              ctx ? `${formatTokens(ctx)} context` : null,
            ]
              .filter(Boolean)
              .join(" · ") || undefined,
        };
      }),
    [store.routerModels, provider?.name, provider?.id],
  );
  const modelOptions: ModelOption[] = provider
    ? routerOptions.length > 0
      ? routerOptions
      : [
          {
            id: pinnedModelId,
            label: model ?? provider.model ?? "provider default",
            provider: provider.name || provider.id,
            description: "Pinned by the desktop provider config",
          },
        ]
    : store.models.map((entry) => ({
        id: entry.id,
        label: entry.displayName || entry.model || entry.id,
        description: entry.description || undefined,
      }));

  const profileOptions = toPermissionPickerOptions(store.permissionProfiles);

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
      sideChatRegistry.pushError(
        sessionIdRef.current,
        `You can attach up to ${MAX_ATTACHMENTS} files per message.`,
      );
      return;
    }

    const accepted = deduped.slice(0, available);
    if (deduped.length > available) {
      sideChatRegistry.pushError(
        sessionIdRef.current,
        `You can attach up to ${MAX_ATTACHMENTS} files per message.`,
      );
    }

    const next = [...existing, ...accepted];
    attachmentsRef.current = next;
    setAttachments(next);
    if (pendingShellCommand !== null && !shellRunning) {
      setPendingShellCommand(null);
    }
  };

  const isComposerLocked = () =>
    actionInFlightRef.current || store.isRollbackInFlight(threadIdRef.current);

  const removeAttachment = (id: string) => {
    if (isComposerLocked()) return;
    const next = attachmentsRef.current.filter((item) => item.id !== id);
    attachmentsRef.current = next;
    setAttachments(next);
  };

  const handlePickFromComputer = async () => {
    const originSessionId = sessionIdRef.current;
    const originThreadId = threadIdRef.current;
    setAttachMenuOpen(false);
    if (isComposerLocked()) return;
    const picked = await pickOsFiles();
    if (
      !mountedRef.current ||
      sessionIdRef.current !== originSessionId ||
      threadIdRef.current !== originThreadId ||
      isComposerLocked()
    ) {
      return;
    }
    if (picked === null) {
      fileInputRef.current?.click();
      return;
    }
    const built: ComposerAttachment[] = [];
    for (const path of picked) {
      try {
        built.push(attachmentFromPath(path, workspaceRoot));
      } catch (err) {
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
    }
    addAttachments(built);
  };

  const handlePickWorkspaceFile = (path: string) => {
    setAttachMenuOpen(false);
    if (isComposerLocked()) return;
    try {
      addAttachments([attachmentFromPath(path, workspaceRoot)]);
    } catch (err) {
      sideChatRegistry.pushError(sessionIdRef.current, errorMessage(err));
    }
  };

  const handlePickMentionFile = (path: string) => {
    if (!mentionTrigger || isComposerLocked()) return;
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
      sideChatRegistry.pushError(sessionIdRef.current, errorMessage(err));
    }
  };

  const handlePickMentionSkill = (skill: InlineMentionSkill) => {
    if (!mentionTrigger || isComposerLocked()) return;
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
      sideChatRegistry.pushError(sessionIdRef.current, errorMessage(err));
    }
  };

  const handleBrowserFiles = async (files: File[]) => {
    if (files.length === 0 || isComposerLocked()) return;
    const originSessionId = sessionIdRef.current;
    const originThreadId = threadIdRef.current;
    const built: ComposerAttachment[] = [];
    for (const file of files) {
      try {
        const attachment = await attachmentFromBrowserFile(file);
        if (
          !mountedRef.current ||
          sessionIdRef.current !== originSessionId ||
          threadIdRef.current !== originThreadId ||
          isComposerLocked()
        ) {
          return;
        }
        built.push(attachment);
      } catch (err) {
        if (
          !mountedRef.current ||
          sessionIdRef.current !== originSessionId ||
          threadIdRef.current !== originThreadId
        ) {
          return;
        }
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
    }
    if (
      !mountedRef.current ||
      sessionIdRef.current !== originSessionId ||
      threadIdRef.current !== originThreadId ||
      isComposerLocked()
    ) {
      return;
    }
    addAttachments(built);
  };

  const handleToggleDictation = () => {
    if (dictating) {
      dictationRef.current?.stop();
      return;
    }
    if (isComposerLocked()) return;

    setDictationError(null);
    if (!isDictationSupported()) {
      setDictationError("Speech dictation is not supported in this browser.");
      return;
    }

    dictationRef.current?.abort();
    const controller = createDictationController({
      onFinal(segment) {
        if (!mountedRef.current || isComposerLocked()) return;
        const trimmed = segment.trim();
        if (trimmed) {
          setText((prev) => {
            if (!prev) return trimmed;
            return /\s$/.test(prev) ? `${prev}${trimmed}` : `${prev} ${trimmed}`;
          });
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
    const activeThreadId = threadIdRef.current;
    const originSessionId = sessionIdRef.current;
    if (
      !activeThreadId ||
      composerDisabled ||
      compacting ||
      compactInFlight.current ||
      actionInFlightRef.current ||
      sending ||
      inFlight.current ||
      awaitingTurnStart ||
      forkInFlightRef.current ||
      store.isTurnDispatchPending(activeThreadId) ||
      store.isRollbackInFlight(activeThreadId)
    ) {
      return;
    }
    if (effectiveRunning || store.isThreadRunning(activeThreadId)) {
      sideChatRegistry.pushError(
        originSessionId,
        "Can't compact while a turn is running. Wait for it to finish or stop it first.",
      );
      return;
    }
    compactInFlight.current = true;
    compactTurnSeen.current = false;
    compactionsAtStart.current = compactionCount;
    compactingThread.current = activeThreadId;
    autoCompactedThreadsRef.current.add(activeThreadId);
    sideChatRegistry.setPendingAutoCompact(originSessionId, false);
    setCompacting(true);
    try {
      await compactThread({ threadId: activeThreadId });
    } catch (err) {
      if (
        mountedRef.current &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        setCompacting(false);
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
    } finally {
      compactInFlight.current = false;
    }
  };

  useEffect(() => {
    if (!compacting) return;
    if (compactionCount > compactionsAtStart.current) {
      setCompacting(false);
    } else if (running) {
      compactTurnSeen.current = true;
    } else if (compactTurnSeen.current || threadId !== compactingThread.current) {
      setCompacting(false);
    }
  }, [compacting, compactionCount, running, threadId]);

  useEffect(() => {
    if (!compacting) return;
    const timer = window.setTimeout(() => setCompacting(false), 30000);
    return () => window.clearTimeout(timer);
  }, [compacting]);

  const handleNewSideChat = async () => {
    const originSessionId = sessionIdRef.current;
    const activeThreadId = threadIdRef.current;
    const currentSession = sideChatRegistry.getSession(originSessionId);
    if (
      !connected ||
      loading ||
      currentSession?.loading ||
      actionInFlightRef.current ||
      sending ||
      inFlight.current ||
      awaitingTurnStart ||
      forkInFlightRef.current ||
      store.isTurnDispatchPending(activeThreadId) ||
      store.isRollbackInFlight(activeThreadId)
    ) {
      return;
    }
    if (effectiveRunning || (activeThreadId && store.isThreadRunning(activeThreadId))) {
      sideChatRegistry.pushError(
        originSessionId,
        "Can't start a new side chat while a turn is running. Wait for it to finish or stop it first.",
      );
      return;
    }
    const targetCwd = sessionCwd || initialCwd;
    try {
      await sideChatRegistry.startNewThread(originSessionId, targetCwd);
    } catch (err) {
      if (mountedRef.current && sessionIdRef.current === originSessionId) {
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
    }
  };

  const handleForkSideChat = async (lastTurnId?: string | null) => {
    if (getAppearanceSnapshot().interfaceMode === "work") return;
    const originSessionId = sessionIdRef.current;
    const activeThreadId = threadIdRef.current;
    const currentSession = sideChatRegistry.getSession(originSessionId);
    if (
      !connected ||
      loading ||
      currentSession?.loading ||
      !activeThreadId ||
      actionInFlightRef.current ||
      sending ||
      inFlight.current ||
      awaitingTurnStart ||
      forkInFlightRef.current ||
      store.isTurnDispatchPending(activeThreadId) ||
      store.isRollbackInFlight(activeThreadId)
    ) {
      return;
    }
    if (effectiveRunning || store.isThreadRunning(activeThreadId)) {
      sideChatRegistry.pushError(
        originSessionId,
        "Finish or stop the active turn before forking.",
      );
      return;
    }
    const normalizedLastTurnId =
      typeof lastTurnId === "string" && lastTurnId.trim()
        ? lastTurnId.trim()
        : null;
    const seq = ++forkSeqRef.current;
    forkInFlightRef.current = true;
    setForkInFlight(true);
    try {
      let res;
      store.beginBackgroundThreadStart();
      try {
        const forkParams = normalizedLastTurnId
          ? { threadId: activeThreadId, lastTurnId: normalizedLastTurnId }
          : { threadId: activeThreadId };
        res = await forkThread(forkParams);
      } finally {
        store.endBackgroundThreadStart();
      }
      if (
        !mountedRef.current ||
        forkSeqRef.current !== seq ||
        sessionIdRef.current !== originSessionId ||
        threadIdRef.current !== activeThreadId
      ) {
        return;
      }
      const forkedId = typeof res?.thread?.id === "string" ? res.thread.id : "";
      if (!forkedId) {
        sideChatRegistry.pushError(originSessionId, "Engine did not return a forked thread id.");
        return;
      }
      store.markThreadsStale();
      await sideChatRegistry.attachExistingThread(originSessionId, forkedId);
    } catch (err) {
      if (
        mountedRef.current &&
        forkSeqRef.current === seq &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
    } finally {
      if (forkSeqRef.current === seq) {
        forkInFlightRef.current = false;
        if (mountedRef.current) setForkInFlight(false);
      }
    }
  };

  const togglePlanMode = () => {
    const originSessionId = sessionIdRef.current;
    const currentSession = sideChatRegistry.getSession(originSessionId);
    const currentMode: ModeKind = currentSession?.collaborationMode ?? "default";
    const next: ModeKind = currentMode === "plan" ? "default" : "plan";
    sideChatRegistry.setCollaborationMode(originSessionId, next);
    if (next === "plan") {
      void listCollaborationModes()
        .then((res) => {
          if (!mountedRef.current) return;
          store.setCollaborationModes(res?.data ?? []);
        })
        .catch(() => undefined);
    }
  };

  const selectModel = async (id: string) => {
    const originSessionId = sessionIdRef.current;
    const activeThreadId = threadIdRef.current;
    if (
      !activeThreadId ||
      !connected ||
      actionInFlightRef.current ||
      forkInFlightRef.current ||
      store.isRollbackInFlight(activeThreadId)
    ) {
      return;
    }
    if (store.provider && !store.routerModels.some((entry) => entry.id === id)) return;
    const seq = ++modelSelectSeqRef.current;
    try {
      await updateThreadSettings({ threadId: activeThreadId, model: id });
      if (
        mountedRef.current &&
        seq === modelSelectSeqRef.current &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        sideChatRegistry.setThreadMeta(originSessionId, { model: id });
        const activeProvider = store.provider;
        if (activeProvider) {
          const matchedModel = store.routerModels.find((entry) => entry.id === id);
          const nextWindow = activeProvider.contextFromEnv
            ? validContextWindow(activeProvider.contextLength)
            : (resolveRouterModelContextWindow(
                id,
                matchedModel ? matchedModel.contextLength : activeProvider.contextLength,
              ) ?? validContextWindow(activeProvider.contextLength));
          setRouterWindowByThread((prev) => ({
            ...prev,
            [activeThreadId]: nextWindow,
          }));
        } else {
          setRouterWindowByThread((prev) => {
            if (!Object.hasOwn(prev, activeThreadId)) return prev;
            const { [activeThreadId]: _removed, ...rest } = prev;
            return rest;
          });
        }
      }
    } catch (err) {
      if (
        mountedRef.current &&
        seq === modelSelectSeqRef.current &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
    }
  };

  const selectEffort = async (next: string | null) => {
    const originSessionId = sessionIdRef.current;
    const activeThreadId = threadIdRef.current;
    if (
      !activeThreadId ||
      !connected ||
      actionInFlightRef.current ||
      forkInFlightRef.current ||
      store.isRollbackInFlight(activeThreadId)
    ) {
      return;
    }
    const seq = ++effortSelectSeqRef.current;
    try {
      await updateThreadSettings({ threadId: activeThreadId, effort: next });
      if (
        mountedRef.current &&
        seq === effortSelectSeqRef.current &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        sideChatRegistry.setThreadMeta(originSessionId, { effort: next });
      }
    } catch (err) {
      if (
        mountedRef.current &&
        seq === effortSelectSeqRef.current &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
    }
  };

  const selectPermission = async (id: string) => {
    const originSessionId = sessionIdRef.current;
    const activeThreadId = threadIdRef.current;
    if (
      !activeThreadId ||
      !connected ||
      actionInFlightRef.current ||
      forkInFlightRef.current ||
      store.isRollbackInFlight(activeThreadId)
    ) {
      return;
    }
    const seq = ++permSelectSeqRef.current;
    try {
      await applyPermissionToThread(activeThreadId, id);
      if (
        !mountedRef.current ||
        seq !== permSelectSeqRef.current ||
        sessionIdRef.current !== originSessionId ||
        threadIdRef.current !== activeThreadId
      ) {
        return;
      }
      savePermissionPreference(id);
      sideChatRegistry.setThreadMeta(originSessionId, { permissionProfile: id });
    } catch (err) {
      if (
        mountedRef.current &&
        seq === permSelectSeqRef.current &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
    }
  };

  const openDiffViewer = () => {
    if (onOpenDiff) {
      onOpenDiff(sessionCwd, threadIdRef.current);
    } else {
      window.dispatchEvent(new CustomEvent("codex:command", { detail: { name: "diff" } }));
    }
  };

  const populateDraftAndFocus = (
    promptText: string,
    restoredAttachments?: ComposerAttachment[],
  ) => {
    const activeThreadId = threadIdRef.current;
    const currentSession = sideChatRegistry.getSession(sessionIdRef.current);
    if (
      !store.isConnected ||
      !activeThreadId ||
      !currentSession ||
      currentSession.loading ||
      inFlight.current ||
      actionInFlightRef.current ||
      forkInFlightRef.current ||
      store.isTurnDispatchPending(activeThreadId) ||
      store.isRollbackInFlight(activeThreadId)
    ) {
      return;
    }
    setText(promptText);
    setCaret(promptText.length);
    setDismissedMentionKey(null);
    if (restoredAttachments !== undefined) {
      setAttachments(restoredAttachments);
    }
    if (pendingShellCommand !== null && !shellRunning) {
      setPendingShellCommand(null);
    }
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(promptText.length, promptText.length);
      }
    });
  };

  const clearSentDraft = (sentAttachments: ComposerAttachment[]) => {
    textRef.current = "";
    setText("");
    setCaret(0);
    setDismissedMentionKey(null);
    if (sentAttachments.length > 0) {
      const sentIds = new Set(sentAttachments.map((item) => item.id));
      const remaining = attachmentsRef.current.filter((item) => !sentIds.has(item.id));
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
        setAttachments(merged);
      }
    }
  };

  const dispatchTurn = async ({
    rawText,
    sentAttachments,
    rawInputs,
    clearComposerDraft,
    rethrowOnError = false,
  }: {
    rawText: string;
    sentAttachments: ComposerAttachment[];
    rawInputs?: UserInput[];
    clearComposerDraft: boolean;
    rethrowOnError?: boolean;
  }): Promise<boolean> => {
    const value = rawText.trim();
    const hasMeaningfulRawInputs = Boolean(
      rawInputs?.some((part) => part.type !== "text" || part.text.trim().length > 0),
    );
    const activeThreadId = threadIdRef.current;
    const originSessionId = sessionIdRef.current;
    const currentSession = sideChatRegistry.getSession(originSessionId);
    if (
      (!value && sentAttachments.length === 0 && !hasMeaningfulRawInputs) ||
      composerDisabled ||
      currentSession?.turnStatus === "inProgress" ||
      awaitingTurnStart ||
      sending ||
      inFlight.current ||
      forkInFlightRef.current ||
      !activeThreadId ||
      !currentSession ||
      currentSession.threadId !== activeThreadId ||
      store.isThreadRunning(activeThreadId) ||
      store.isTurnDispatchPending(activeThreadId) ||
      store.isRollbackInFlight(activeThreadId)
    ) {
      return false;
    }

    const input = hasMeaningfulRawInputs && rawInputs
      ? rawInputs
      : buildTurnInputs(rawText, sentAttachments);
    if (input.length === 0) return false;

    if (dictating) {
      dictationRef.current?.stop();
    }
    setAttachMenuOpen(false);

    clearStoppedTurnsForThread(stoppedByUserTurnsRef.current, activeThreadId);
    sideChatRegistry.setPendingDrain(originSessionId, false);

    const sendingMode: ModeKind = currentSession.collaborationMode;
    const sendingInWorkMode = isWorkMode;
    const needExplicitMode =
      sendingInWorkMode ||
      sendingMode === "plan" ||
      Boolean(currentSession.hasStickyPlanMode) ||
      Boolean(currentSession.workModeSent);
    const sessionEffectiveModelId = currentSession.model ?? store.provider?.model ?? null;
    const collaborationModePayload = needExplicitMode
      ? buildCollaborationMode(
          sendingMode,
          store.collaborationModes,
          sessionEffectiveModelId,
          currentSession.effort,
          fallbackModelId,
          sendingInWorkMode,
        )
      : undefined;

    const completionSeqAtStart = currentSession.lastCompletedTurn?.seq ?? 0;
    const storeCompletionSeqAtStart = store.getThreadCompletionSeq(activeThreadId);
    const seq = ++sendSeqRef.current;
    inFlight.current = true;
    setSending(true);
    autoCompactedThreadsRef.current.delete(activeThreadId);
    compactionsAtTurnStartRef.current.set(activeThreadId, compactionCount);
    sideChatRegistry.setPendingAutoCompact(originSessionId, false);
    store.setTurnDispatchPending(activeThreadId, true);
    const clientUserMessageId = createClientUserMessageId();
    sideChatRegistry.addOptimisticUserMessage({
      sessionId: originSessionId,
      threadId: activeThreadId,
      clientId: clientUserMessageId,
      content: input,
      turnId: null,
    });
    if (clearComposerDraft) {
      clearSentDraft(sentAttachments);
      draftByThreadRef.current.delete(activeThreadId);
    }
    const effectiveCwd = (currentSession.cwd || sessionCwd || initialCwd).trim();
    try {
      await startTurn({
        threadId: activeThreadId,
        clientUserMessageId,
        cwd: effectiveCwd || undefined,
        input,
        ...(collaborationModePayload
          ? { collaborationMode: collaborationModePayload }
          : {
              ...(sessionEffectiveModelId ? { model: sessionEffectiveModelId } : {}),
              ...(currentSession.effort ? { effort: currentSession.effort } : {}),
            }),
      });
      if (collaborationModePayload) {
        sideChatRegistry.setWorkModeSent(originSessionId, activeThreadId, sendingInWorkMode);
        sideChatRegistry.setStickyPlanMode(
          originSessionId,
          activeThreadId,
          sendingMode === "plan",
        );
      }
      const latestSession = sideChatRegistry.getSession(originSessionId);
      const sessionAlreadyCompleted =
        latestSession?.lastCompletedTurn !== null &&
        latestSession?.lastCompletedTurn !== undefined &&
        latestSession.lastCompletedTurn.seq > completionSeqAtStart &&
        latestSession.threadId === activeThreadId;
      const storeAlreadyCompleted =
        store.getThreadCompletionSeq(activeThreadId) > storeCompletionSeqAtStart;
      const alreadyCompleted = sessionAlreadyCompleted || storeAlreadyCompleted;
      const activeNow =
        store.isThreadRunning(activeThreadId) ||
        (latestSession?.threadId === activeThreadId && latestSession.turnStatus === "inProgress");
      if (alreadyCompleted || activeNow) {
        store.setTurnDispatchPending(activeThreadId, false);
      }
      if (
        !mountedRef.current ||
        seq !== sendSeqRef.current ||
        sessionIdRef.current !== originSessionId ||
        threadIdRef.current !== activeThreadId
      ) {
        if (!alreadyCompleted && !activeNow) {
          window.setTimeout(() => {
            if (
              !store.isThreadRunning(activeThreadId) &&
              store.getThreadCompletionSeq(activeThreadId) === storeCompletionSeqAtStart
            ) {
              store.setTurnDispatchPending(activeThreadId, false);
            }
          }, AWAITING_TURN_START_TIMEOUT_MS);
        }
        return true;
      }
      if (!activeNow && !alreadyCompleted) {
        awaitingTurnStartThreadRef.current = activeThreadId;
        setAwaitingTurnStart(true);
      }
      return true;
    } catch (err) {
      sideChatRegistry.removeOptimisticUserMessage({
        sessionId: originSessionId,
        threadId: activeThreadId,
        clientId: clientUserMessageId,
      });
      store.setTurnDispatchPending(activeThreadId, false);
      if (rethrowOnError) {
        throw err;
      }
      if (
        mountedRef.current &&
        seq === sendSeqRef.current &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        if (clearComposerDraft) {
          restoreFailedDraft(rawText, sentAttachments);
        }
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
      return false;
    } finally {
      if (seq === sendSeqRef.current) {
        inFlight.current = false;
        if (mountedRef.current) {
          setSending(false);
        }
      }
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
    const activeThreadId = threadIdRef.current;
    if (!activeThreadId) {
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
      await runThreadShellCommand({ threadId: activeThreadId, command });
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

  const send = async () => {
    const value = text.trim();
    const sentAttachments = attachmentsRef.current;
    const activeThreadId = threadIdRef.current;
    if (
      sentAttachments.length === 0 &&
      !composerDisabled &&
      !actionInFlightRef.current &&
      !forkInFlightRef.current &&
      !store.isRollbackInFlight(activeThreadId) &&
      !sending &&
      !inFlight.current
    ) {
      const matched = findExactSlashCommand(value, sideSlashCommands);
      if (matched) {
        handleSlashCommand(matched);
        return;
      }
    }
    if (!isWorkMode && value.startsWith("!")) {
      if (
        composerDisabled ||
        actionInFlightRef.current ||
        forkInFlightRef.current ||
        store.isRollbackInFlight(activeThreadId) ||
        sending ||
        inFlight.current ||
        shellRunning ||
        !activeThreadId
      ) {
        return;
      }
      const currentSession = sideChatRegistry.getSession(sessionIdRef.current);
      const turnBusy =
        effectiveRunning ||
        currentSession?.turnStatus === "inProgress" ||
        awaitingTurnStart ||
        store.isThreadRunning(activeThreadId) ||
        store.isTurnDispatchPending(activeThreadId);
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
      actionInFlightRef.current ||
      forkInFlightRef.current ||
      store.isRollbackInFlight(activeThreadId)
    ) {
      return;
    }
    await dispatchTurn({
      rawText: text,
      sentAttachments,
      clearComposerDraft: true,
    });
  };

  const abortDictationForAction = () => {
    setAttachMenuOpen(false);
    if (dictationRef.current?.isListening()) {
      dictationRef.current.abort();
      dictationRef.current = null;
      setDictating(false);
      setDictationInterim("");
    }
  };

  const handleRollbackTurn = async ({
    turnId,
    turnsFromEnd,
  }: {
    turnId: string;
    turnsFromEnd: number;
  }) => {
    const originSessionId = sessionIdRef.current;
    const activeThreadId = threadIdRef.current;
    if (
      !connected ||
      loading ||
      !activeThreadId ||
      effectiveRunning ||
      sending ||
      inFlight.current ||
      awaitingTurnStart ||
      actionInFlightRef.current ||
      forkInFlightRef.current ||
      store.isThreadRunning(activeThreadId) ||
      store.isTurnDispatchPending(activeThreadId) ||
      store.isRollbackInFlight(activeThreadId)
    ) {
      return;
    }
    abortDictationForAction();
    const seq = ++actionSeqRef.current;
    actionInFlightRef.current = true;
    setActionInFlight(true);
    try {
      const updated = await sideChatRegistry.applyThreadRollback(
        originSessionId,
        turnsFromEnd,
        turnId,
      );
      if (updated.id !== activeThreadId) {
        if (
          prevDraftThreadIdRef.current !== updated.id &&
          (textRef.current.length > 0 || attachmentsRef.current.length > 0)
        ) {
          pendingDraftRestoreRef.current = {
            threadId: updated.id,
            text: textRef.current,
            attachments: attachmentsRef.current,
          };
        }
        removedThreadIdsRef.current.add(activeThreadId);
        draftByThreadRef.current.delete(activeThreadId);
      }
      if (threadIdRef.current === activeThreadId) {
        threadIdRef.current = updated.id;
      }
    } catch (err) {
      if (
        mountedRef.current &&
        actionSeqRef.current === seq &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
    } finally {
      if (actionSeqRef.current === seq) {
        actionInFlightRef.current = false;
        if (mountedRef.current) {
          setActionInFlight(false);
        }
      }
    }
  };

  const handleEditTurn = async ({
    turnId,
    turnsFromEnd,
    promptText,
    promptInputs,
  }: {
    turnId: string;
    turnsFromEnd: number;
    promptText: string;
    promptInputs?: UserInput[];
  }) => {
    const originSessionId = sessionIdRef.current;
    const activeThreadId = threadIdRef.current;
    if (
      !connected ||
      loading ||
      !activeThreadId ||
      effectiveRunning ||
      sending ||
      inFlight.current ||
      awaitingTurnStart ||
      actionInFlightRef.current ||
      forkInFlightRef.current ||
      store.isThreadRunning(activeThreadId) ||
      store.isTurnDispatchPending(activeThreadId) ||
      store.isRollbackInFlight(activeThreadId)
    ) {
      return;
    }
    abortDictationForAction();
    const restoredAttachments = attachmentsFromUserInputs(promptInputs, workspaceRoot);
    const seq = ++actionSeqRef.current;
    actionInFlightRef.current = true;
    setActionInFlight(true);
    try {
      const updated = await sideChatRegistry.applyThreadRollback(
        originSessionId,
        turnsFromEnd,
        turnId,
      );
      const effectiveThreadId = updated.id;
      if (effectiveThreadId !== activeThreadId) {
        removedThreadIdsRef.current.add(activeThreadId);
        draftByThreadRef.current.delete(activeThreadId);
      }
      if (threadIdRef.current === activeThreadId) {
        threadIdRef.current = effectiveThreadId;
      }
      if (
        !mountedRef.current ||
        actionSeqRef.current !== seq ||
        sessionIdRef.current !== originSessionId ||
        threadIdRef.current !== effectiveThreadId
      ) {
        return;
      }
      actionInFlightRef.current = false;
      setActionInFlight(false);
      if (
        effectiveThreadId !== activeThreadId &&
        prevDraftThreadIdRef.current !== effectiveThreadId
      ) {
        pendingDraftRestoreRef.current = {
          threadId: effectiveThreadId,
          text: promptText,
          attachments: restoredAttachments,
        };
      }
      populateDraftAndFocus(promptText, restoredAttachments);
    } catch (err) {
      if (
        mountedRef.current &&
        actionSeqRef.current === seq &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
    } finally {
      if (actionSeqRef.current === seq) {
        actionInFlightRef.current = false;
        if (mountedRef.current) {
          setActionInFlight(false);
        }
      }
    }
  };

  const handleRetryTurn = async ({
    turnId,
    turnsFromEnd,
    promptText,
    promptInputs,
  }: {
    turnId: string;
    turnsFromEnd: number;
    promptText: string;
    promptInputs?: UserInput[];
  }) => {
    const trimmedPrompt = promptText.trim();
    const normalizedPromptInputs =
      Array.isArray(promptInputs) && promptInputs.length > 0 ? promptInputs : undefined;
    const hasMeaningfulInputs = Boolean(
      normalizedPromptInputs?.some(
        (part) => part.type !== "text" || part.text.trim().length > 0,
      ),
    );
    const originSessionId = sessionIdRef.current;
    const activeThreadId = threadIdRef.current;
    if (
      (!trimmedPrompt && !hasMeaningfulInputs) ||
      !connected ||
      loading ||
      !activeThreadId ||
      effectiveRunning ||
      sending ||
      inFlight.current ||
      awaitingTurnStart ||
      actionInFlightRef.current ||
      forkInFlightRef.current ||
      store.isThreadRunning(activeThreadId) ||
      store.isTurnDispatchPending(activeThreadId) ||
      store.isRollbackInFlight(activeThreadId)
    ) {
      return;
    }
    abortDictationForAction();
    const restoredAttachments = attachmentsFromUserInputs(normalizedPromptInputs, workspaceRoot);
    const seq = ++actionSeqRef.current;
    actionInFlightRef.current = true;
    setActionInFlight(true);
    let rollbackSucceeded = false;
    let effectiveThreadId = activeThreadId;
    try {
      const updated = await sideChatRegistry.applyThreadRollback(
        originSessionId,
        turnsFromEnd,
        turnId,
      );
      effectiveThreadId = updated.id;
      if (effectiveThreadId !== activeThreadId) {
        selfReplacedThreadRef.current = { from: activeThreadId, to: effectiveThreadId };
        removedThreadIdsRef.current.add(activeThreadId);
        draftByThreadRef.current.delete(activeThreadId);
      }
      if (threadIdRef.current === activeThreadId) {
        threadIdRef.current = effectiveThreadId;
      }
      rollbackSucceeded = true;
      if (
        !mountedRef.current ||
        actionSeqRef.current !== seq ||
        sessionIdRef.current !== originSessionId ||
        threadIdRef.current !== effectiveThreadId
      ) {
        return;
      }
      const dispatched = await dispatchTurn({
        rawText: promptText,
        sentAttachments: restoredAttachments,
        rawInputs: hasMeaningfulInputs ? normalizedPromptInputs : undefined,
        clearComposerDraft: false,
        rethrowOnError: true,
      });
      if (
        !dispatched &&
        mountedRef.current &&
        actionSeqRef.current === seq &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === effectiveThreadId
      ) {
        actionInFlightRef.current = false;
        setActionInFlight(false);
        if (
          effectiveThreadId !== activeThreadId &&
          prevDraftThreadIdRef.current !== effectiveThreadId
        ) {
          pendingDraftRestoreRef.current = {
            threadId: effectiveThreadId,
            text: promptText,
            attachments: restoredAttachments,
          };
        }
        populateDraftAndFocus(promptText, restoredAttachments);
        sideChatRegistry.pushError(
          originSessionId,
          "Could not restart the turn; your prompt was restored to the input.",
        );
      }
    } catch (err) {
      if (!rollbackSucceeded && selfReplacedThreadRef.current?.from === activeThreadId) {
        selfReplacedThreadRef.current = null;
      }
      if (
        mountedRef.current &&
        actionSeqRef.current === seq &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === effectiveThreadId
      ) {
        if (rollbackSucceeded) {
          actionInFlightRef.current = false;
          setActionInFlight(false);
          if (
            effectiveThreadId !== activeThreadId &&
            prevDraftThreadIdRef.current !== effectiveThreadId
          ) {
            pendingDraftRestoreRef.current = {
              threadId: effectiveThreadId,
              text: promptText,
              attachments: restoredAttachments,
            };
          }
          populateDraftAndFocus(promptText, restoredAttachments);
        }
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
    } finally {
      if (
        selfReplacedThreadRef.current?.from === activeThreadId &&
        selfReplacedThreadRef.current?.to === effectiveThreadId
      ) {
        selfReplacedThreadRef.current = null;
      }
      if (actionSeqRef.current === seq) {
        actionInFlightRef.current = false;
        if (mountedRef.current) {
          setActionInFlight(false);
        }
      }
    }
  };

  const handleTranscriptFork = async (lastTurnId?: string | null) => {
    if (getAppearanceSnapshot().interfaceMode === "work") return;
    const activeThreadId = threadIdRef.current;
    if (
      !connected ||
      loading ||
      !activeThreadId ||
      effectiveRunning ||
      sending ||
      inFlight.current ||
      awaitingTurnStart ||
      actionInFlightRef.current ||
      forkInFlightRef.current ||
      store.isThreadRunning(activeThreadId) ||
      store.isTurnDispatchPending(activeThreadId) ||
      store.isRollbackInFlight(activeThreadId)
    ) {
      return;
    }
    const normalizedLastTurnId =
      typeof lastTurnId === "string" && lastTurnId.trim()
        ? lastTurnId.trim()
        : null;
    if (onForkToThread && !normalizedLastTurnId) {
      const seq = ++actionSeqRef.current;
      actionInFlightRef.current = true;
      setActionInFlight(true);
      try {
        await onForkToThread(activeThreadId);
      } finally {
        if (actionSeqRef.current === seq) {
          actionInFlightRef.current = false;
          if (mountedRef.current) {
            setActionInFlight(false);
          }
        }
      }
      return;
    }
    await handleForkSideChat(normalizedLastTurnId);
  };

  const steer = async () => {
    const rawDraft = text;
    const value = rawDraft.trim();
    const sentAttachments = attachmentsRef.current;
    const activeThreadId = threadIdRef.current;
    const currentTurnId = activeTurnId;
    const originSessionId = sessionIdRef.current;
    if (
      (!value && sentAttachments.length === 0) ||
      composerDisabled ||
      actionInFlightRef.current ||
      forkInFlightRef.current ||
      store.isRollbackInFlight(activeThreadId) ||
      !running ||
      !activeThreadId ||
      !currentTurnId ||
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
    sideChatRegistry.addOptimisticUserMessage({
      sessionId: originSessionId,
      threadId: activeThreadId,
      clientId: clientUserMessageId,
      content: input,
      turnId: currentTurnId,
    });
    clearSentDraft(sentAttachments);
    try {
      await steerTurn({
        threadId: activeThreadId,
        expectedTurnId: currentTurnId,
        clientUserMessageId,
        input,
      });
    } catch (err) {
      sideChatRegistry.removeOptimisticUserMessage({
        sessionId: originSessionId,
        threadId: activeThreadId,
        clientId: clientUserMessageId,
      });
      if (
        mountedRef.current &&
        seq === sendSeqRef.current &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        restoreFailedDraft(rawDraft, sentAttachments);
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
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
    const activeThreadId = threadIdRef.current;
    const originSessionId = sessionIdRef.current;
    const currentSession = sideChatRegistry.getSession(originSessionId);
    if (
      (!value && sentAttachments.length === 0) ||
      composerDisabled ||
      actionInFlightRef.current ||
      forkInFlightRef.current ||
      store.isRollbackInFlight(activeThreadId) ||
      sending ||
      !activeThreadId ||
      !currentSession ||
      currentSession.threadId !== activeThreadId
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

    if (currentSession.queuedMessages.length >= MAX_QUEUED_MESSAGES) {
      sideChatRegistry.pushError(
        originSessionId,
        `You can queue up to ${MAX_QUEUED_MESSAGES} follow-up messages per thread.`,
      );
      return;
    }

    if (dictating) {
      dictationRef.current?.stop();
    }
    setAttachMenuOpen(false);

    const item = createQueuedTurnMessage(text, sentAttachments);
    if (!sideChatRegistry.enqueueQueuedMessage(originSessionId, activeThreadId, item)) {
      sideChatRegistry.pushError(
        originSessionId,
        `You can queue up to ${MAX_QUEUED_MESSAGES} follow-up messages per thread.`,
      );
      return;
    }

    setText("");
    setCaret(0);
    setDismissedMentionKey(null);
    setAttachments([]);
  };

  const steerQueued = async (id: string) => {
    const activeThreadId = threadIdRef.current;
    const currentTurnId = activeTurnId;
    const originSessionId = sessionIdRef.current;
    const currentSession = sideChatRegistry.getSession(originSessionId);
    if (
      !activeThreadId ||
      !currentTurnId ||
      composerDisabled ||
      actionInFlightRef.current ||
      forkInFlightRef.current ||
      store.isRollbackInFlight(activeThreadId) ||
      sending ||
      inFlight.current ||
      !currentSession ||
      currentSession.threadId !== activeThreadId
    ) {
      return;
    }

    const item = currentSession.queuedMessages.find((entry) => entry.id === id);
    if (!item) return;

    sideChatRegistry.removeQueuedMessage(originSessionId, activeThreadId, id);

    const input = buildTurnInputs(item.text, item.attachments);
    if (input.length === 0) return;

    const seq = ++sendSeqRef.current;
    inFlight.current = true;
    setSending(true);
    const clientUserMessageId = createClientUserMessageId();
    sideChatRegistry.addOptimisticUserMessage({
      sessionId: originSessionId,
      threadId: activeThreadId,
      clientId: clientUserMessageId,
      content: input,
      turnId: currentTurnId,
    });
    try {
      await steerTurn({
        threadId: activeThreadId,
        expectedTurnId: currentTurnId,
        clientUserMessageId,
        input,
      });
    } catch (err) {
      sideChatRegistry.removeOptimisticUserMessage({
        sessionId: originSessionId,
        threadId: activeThreadId,
        clientId: clientUserMessageId,
      });
      sideChatRegistry.prependQueuedMessage(originSessionId, activeThreadId, item);
      if (
        mountedRef.current &&
        seq === sendSeqRef.current &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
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
    const activeThreadId = threadIdRef.current;
    const originSessionId = sessionIdRef.current;
    const currentSession = sideChatRegistry.getSession(originSessionId);
    if (
      !activeThreadId ||
      composerDisabled ||
      actionInFlightRef.current ||
      forkInFlightRef.current ||
      running ||
      awaitingTurnStart ||
      sending ||
      inFlight.current ||
      !currentSession ||
      currentSession.threadId !== activeThreadId ||
      store.isThreadRunning(activeThreadId) ||
      store.isTurnDispatchPending(activeThreadId) ||
      store.isRollbackInFlight(activeThreadId)
    ) {
      return;
    }

    const item = currentSession.queuedMessages.find((entry) => entry.id === id);
    if (!item) return;

    sideChatRegistry.removeQueuedMessage(originSessionId, activeThreadId, id);

    const input = buildTurnInputs(item.text, item.attachments);
    if (input.length === 0) return;

    clearStoppedTurnsForThread(stoppedByUserTurnsRef.current, activeThreadId);
    sideChatRegistry.setPendingDrain(originSessionId, false);

    const sendingMode: ModeKind = currentSession.collaborationMode;
    const sendingInWorkMode = isWorkMode;
    const needExplicitMode =
      sendingInWorkMode ||
      sendingMode === "plan" ||
      Boolean(currentSession.hasStickyPlanMode) ||
      Boolean(currentSession.workModeSent);
    const sessionEffectiveModelId = currentSession.model ?? store.provider?.model ?? null;
    const collaborationModePayload = needExplicitMode
      ? buildCollaborationMode(
          sendingMode,
          store.collaborationModes,
          sessionEffectiveModelId,
          currentSession.effort,
          fallbackModelId,
          sendingInWorkMode,
        )
      : undefined;

    const completionSeqAtStart = currentSession.lastCompletedTurn?.seq ?? 0;
    const storeCompletionSeqAtStart = store.getThreadCompletionSeq(activeThreadId);
    const seq = ++sendSeqRef.current;
    inFlight.current = true;
    setSending(true);
    autoCompactedThreadsRef.current.delete(activeThreadId);
    compactionsAtTurnStartRef.current.set(activeThreadId, compactionCount);
    sideChatRegistry.setPendingAutoCompact(originSessionId, false);
    store.setTurnDispatchPending(activeThreadId, true);
    const clientUserMessageId = createClientUserMessageId();
    sideChatRegistry.addOptimisticUserMessage({
      sessionId: originSessionId,
      threadId: activeThreadId,
      clientId: clientUserMessageId,
      content: input,
      turnId: null,
    });
    const effectiveCwd = (currentSession.cwd || sessionCwd || initialCwd).trim();
    try {
      await startTurn({
        threadId: activeThreadId,
        clientUserMessageId,
        cwd: effectiveCwd || undefined,
        input,
        ...(collaborationModePayload
          ? { collaborationMode: collaborationModePayload }
          : {
              ...(sessionEffectiveModelId ? { model: sessionEffectiveModelId } : {}),
              ...(currentSession.effort ? { effort: currentSession.effort } : {}),
            }),
      });
      if (collaborationModePayload) {
        sideChatRegistry.setWorkModeSent(originSessionId, activeThreadId, sendingInWorkMode);
        sideChatRegistry.setStickyPlanMode(
          originSessionId,
          activeThreadId,
          sendingMode === "plan",
        );
      }
      const latestSession = sideChatRegistry.getSession(originSessionId);
      const sessionAlreadyCompleted =
        latestSession?.lastCompletedTurn !== null &&
        latestSession?.lastCompletedTurn !== undefined &&
        latestSession.lastCompletedTurn.seq > completionSeqAtStart &&
        latestSession.threadId === activeThreadId;
      const storeAlreadyCompleted =
        store.getThreadCompletionSeq(activeThreadId) > storeCompletionSeqAtStart;
      const alreadyCompleted = sessionAlreadyCompleted || storeAlreadyCompleted;
      const activeNow =
        store.isThreadRunning(activeThreadId) ||
        (latestSession?.threadId === activeThreadId && latestSession.turnStatus === "inProgress");
      if (alreadyCompleted || activeNow) {
        store.setTurnDispatchPending(activeThreadId, false);
      }
      if (
        !mountedRef.current ||
        seq !== sendSeqRef.current ||
        sessionIdRef.current !== originSessionId ||
        threadIdRef.current !== activeThreadId
      ) {
        if (!alreadyCompleted && !activeNow) {
          window.setTimeout(() => {
            if (
              !store.isThreadRunning(activeThreadId) &&
              store.getThreadCompletionSeq(activeThreadId) === storeCompletionSeqAtStart
            ) {
              store.setTurnDispatchPending(activeThreadId, false);
            }
          }, AWAITING_TURN_START_TIMEOUT_MS);
        }
        return;
      }
      if (!activeNow && !alreadyCompleted) {
        awaitingTurnStartThreadRef.current = activeThreadId;
        setAwaitingTurnStart(true);
      }
    } catch (err) {
      sideChatRegistry.removeOptimisticUserMessage({
        sessionId: originSessionId,
        threadId: activeThreadId,
        clientId: clientUserMessageId,
      });
      store.setTurnDispatchPending(activeThreadId, false);
      sideChatRegistry.prependQueuedMessage(originSessionId, activeThreadId, item);
      if (
        mountedRef.current &&
        seq === sendSeqRef.current &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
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
    const activeThreadId = threadIdRef.current;
    const originSessionId = sessionIdRef.current;
    const currentSession = sideChatRegistry.getSession(originSessionId);
    if (
      !activeThreadId ||
      composerDisabled ||
      actionInFlightRef.current ||
      forkInFlightRef.current ||
      store.isRollbackInFlight(activeThreadId) ||
      sending ||
      !currentSession ||
      currentSession.threadId !== activeThreadId
    ) {
      return;
    }

    const item = currentSession.queuedMessages.find((entry) => entry.id === id);
    if (!item) return;

    sideChatRegistry.removeQueuedMessage(originSessionId, activeThreadId, id);

    const clonedAttachments = item.attachments.map((att) => ({
      ...att,
      source: { ...att.source },
    }));
    setAttachments(clonedAttachments);

    setText(item.text);
    setCaret(item.text.length);
    setDismissedMentionKey(null);
    if (pendingShellCommand !== null && !shellRunning) {
      setPendingShellCommand(null);
    }
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(item.text.length, item.text.length);
      }
    });
  };

  const removeQueued = (id: string) => {
    const activeThreadId = threadIdRef.current;
    const originSessionId = sessionIdRef.current;
    if (!activeThreadId) return;
    sideChatRegistry.removeQueuedMessage(originSessionId, activeThreadId, id);
  };

  const stop = async () => {
    const activeThreadId = threadIdRef.current;
    const currentTurnId = activeTurnId;
    const originSessionId = sessionIdRef.current;
    if (!activeThreadId || !currentTurnId) return;
    const seq = sendSeqRef.current;
    const key = stopKey(activeThreadId, currentTurnId);
    stoppedByUserTurnsRef.current.add(key);
    sideChatRegistry.setPendingDrain(originSessionId, false);
    sideChatRegistry.setPendingAutoCompact(originSessionId, false);
    try {
      await interruptTurn({ threadId: activeThreadId, turnId: currentTurnId });
    } catch (err) {
      stoppedByUserTurnsRef.current.delete(key);
      if (
        mountedRef.current &&
        seq === sendSeqRef.current &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
    }
  };

  // Clear awaitingTurnStart once turn/started arrives, connection drops, or thread switches.
  useEffect(() => {
    if (!awaitingTurnStart) return;
    if (
      composerDisabled ||
      awaitingTurnStartThreadRef.current !== threadId ||
      running
    ) {
      awaitingTurnStartThreadRef.current = null;
      setAwaitingTurnStart(false);
    }
  }, [awaitingTurnStart, composerDisabled, threadId, running]);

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

  // Watch monotonic turn completion records so <16ms rAF-coalesced turns are never
  // missed and pending drains survive temporary blockers (e.g. an in-flight steer or approval).
  useEffect(() => {
    const completed = lastCompletedTurn;
    if (!completed || completed.seq === lastProcessedCompletedSeqRef.current) {
      return;
    }
    lastProcessedCompletedSeqRef.current = completed.seq;

    const completedThreadId = threadId;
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
      !sessionQuotaExhausted &&
      completed.status === "failed" &&
      isContextOverflowErrorText(errorText);

    const failedOrStopped =
      stopped ||
      completed.status === "failed" ||
      completed.status === "interrupted" ||
      sessionQuotaExhausted;

    if (failedOrStopped) {
      sideChatRegistry.setPendingDrain(sessionId, false);
      if (
        overflowFailed &&
        completedThreadId &&
        queuedMessages.length === 0 &&
        !compacting &&
        !compactInFlight.current &&
        !autoCompactedThreadsRef.current.has(completedThreadId) &&
        compactionCount <= (compactionsAtTurnStartRef.current.get(completedThreadId) ?? compactionCount)
      ) {
        sideChatRegistry.setPendingAutoCompact(sessionId, true);
      } else {
        sideChatRegistry.setPendingAutoCompact(sessionId, false);
      }
      return;
    }

    if (completedThreadId) {
      if (queuedMessages.length > 0) {
        sideChatRegistry.setPendingDrain(sessionId, true);
        sideChatRegistry.setPendingAutoCompact(sessionId, false);
      } else if (
        completed.status === "completed" &&
        !compacting &&
        !compactInFlight.current &&
        !autoCompactedThreadsRef.current.has(completedThreadId) &&
        compactionCount <= (compactionsAtTurnStartRef.current.get(completedThreadId) ?? compactionCount)
      ) {
        const resolved = resolveContextWindow({
          providerWindow,
          usage,
          autoCompactPercent: appearance.autoCompactPercent,
        });
        const usedTokens = activeContextTokens(usage);
        if (
          resolved &&
          resolved.autoCompactLimit !== null &&
          usedTokens >= resolved.autoCompactLimit
        ) {
          sideChatRegistry.setPendingAutoCompact(sessionId, true);
        }
      } else {
        sideChatRegistry.setPendingAutoCompact(sessionId, false);
      }
    }
  }, [
    sessionId,
    lastCompletedTurn,
    threadId,
    sessionQuotaExhausted,
    errorText,
    queuedMessages.length,
    compacting,
    compactionCount,
    providerWindow,
    usage,
    appearance.autoCompactPercent,
  ]);

  // Auto-dispatch the next queued message once any temporary blockers clear.
  useEffect(() => {
    if (!threadId) return;
    if (queuedMessages.length === 0) {
      if (pendingDrain) {
        sideChatRegistry.setPendingDrain(sessionId, false);
      }
      return;
    }
    if (
      !pendingDrain ||
      composerDisabled ||
      sending ||
      inFlight.current ||
      compacting ||
      compactInFlight.current ||
      actionInFlight ||
      actionInFlightRef.current ||
      forkInFlight ||
      forkInFlightRef.current ||
      running ||
      awaitingTurnStart ||
      dispatchPending ||
      rollbackInFlight ||
      store.isThreadRunning(threadId) ||
      store.isTurnDispatchPending(threadId) ||
      store.isRollbackInFlight(threadId) ||
      sessionQuotaExhausted ||
      blockedByApproval
    ) {
      return;
    }

    const originSessionId = sessionIdRef.current;
    const activeThreadId = threadId;
    const currentSession = sideChatRegistry.getSession(originSessionId);
    if (
      !currentSession ||
      currentSession.threadId !== activeThreadId ||
      !currentSession.pendingDrain
    ) {
      sideChatRegistry.setPendingDrain(originSessionId, false);
      return;
    }

    sideChatRegistry.setPendingDrain(originSessionId, false);
    const item = sideChatRegistry.shiftQueuedMessage(originSessionId, activeThreadId);
    if (!item) return;

    const input = buildTurnInputs(item.text, item.attachments);
    if (input.length === 0) return;

    const sendingMode: ModeKind = currentSession.collaborationMode;
    const sendingInWorkMode = isWorkMode;
    const needExplicitMode =
      sendingInWorkMode ||
      sendingMode === "plan" ||
      Boolean(currentSession.hasStickyPlanMode) ||
      Boolean(currentSession.workModeSent);
    const sessionEffectiveModelId = currentSession.model ?? store.provider?.model ?? null;
    const collaborationModePayload = needExplicitMode
      ? buildCollaborationMode(
          sendingMode,
          store.collaborationModes,
          sessionEffectiveModelId,
          currentSession.effort,
          fallbackModelId,
          sendingInWorkMode,
        )
      : undefined;

    const completionSeqAtStart = currentSession.lastCompletedTurn?.seq ?? 0;
    const storeCompletionSeqAtStart = store.getThreadCompletionSeq(activeThreadId);
    const seq = ++sendSeqRef.current;
    inFlight.current = true;
    setSending(true);
    autoCompactedThreadsRef.current.delete(activeThreadId);
    compactionsAtTurnStartRef.current.set(activeThreadId, compactionCount);
    sideChatRegistry.setPendingAutoCompact(originSessionId, false);
    store.setTurnDispatchPending(activeThreadId, true);
    const clientUserMessageId = createClientUserMessageId();
    sideChatRegistry.addOptimisticUserMessage({
      sessionId: originSessionId,
      threadId: activeThreadId,
      clientId: clientUserMessageId,
      content: input,
      turnId: null,
    });
    const effectiveCwd = (currentSession.cwd || sessionCwd || initialCwd).trim();
    void startTurn({
      threadId: activeThreadId,
      clientUserMessageId,
      cwd: effectiveCwd || undefined,
      input,
      ...(collaborationModePayload
        ? { collaborationMode: collaborationModePayload }
        : {
            ...(sessionEffectiveModelId ? { model: sessionEffectiveModelId } : {}),
            ...(currentSession.effort ? { effort: currentSession.effort } : {}),
          }),
    })
      .then(() => {
        if (collaborationModePayload) {
          sideChatRegistry.setWorkModeSent(originSessionId, activeThreadId, sendingInWorkMode);
          sideChatRegistry.setStickyPlanMode(
            originSessionId,
            activeThreadId,
            sendingMode === "plan",
          );
        }
        const latestSession = sideChatRegistry.getSession(originSessionId);
        const sessionAlreadyCompleted =
          latestSession?.lastCompletedTurn !== null &&
          latestSession?.lastCompletedTurn !== undefined &&
          latestSession.lastCompletedTurn.seq > completionSeqAtStart &&
          latestSession.threadId === activeThreadId;
        const storeAlreadyCompleted =
          store.getThreadCompletionSeq(activeThreadId) > storeCompletionSeqAtStart;
        const alreadyCompleted = sessionAlreadyCompleted || storeAlreadyCompleted;
        const activeNow =
          store.isThreadRunning(activeThreadId) ||
          (latestSession?.threadId === activeThreadId && latestSession.turnStatus === "inProgress");
        if (alreadyCompleted || activeNow) {
          store.setTurnDispatchPending(activeThreadId, false);
        }
        if (
          !mountedRef.current ||
          seq !== sendSeqRef.current ||
          sessionIdRef.current !== originSessionId ||
          threadIdRef.current !== activeThreadId
        ) {
          if (!alreadyCompleted && !activeNow) {
            window.setTimeout(() => {
              if (
                !store.isThreadRunning(activeThreadId) &&
                store.getThreadCompletionSeq(activeThreadId) === storeCompletionSeqAtStart
              ) {
                store.setTurnDispatchPending(activeThreadId, false);
              }
            }, AWAITING_TURN_START_TIMEOUT_MS);
          }
          return;
        }
        if (!activeNow && !alreadyCompleted) {
          awaitingTurnStartThreadRef.current = activeThreadId;
          setAwaitingTurnStart(true);
        }
      })
      .catch((err: unknown) => {
        sideChatRegistry.removeOptimisticUserMessage({
          sessionId: originSessionId,
          threadId: activeThreadId,
          clientId: clientUserMessageId,
        });
        store.setTurnDispatchPending(activeThreadId, false);
        sideChatRegistry.prependQueuedMessage(originSessionId, activeThreadId, item);
        if (
          mountedRef.current &&
          seq === sendSeqRef.current &&
          sessionIdRef.current === originSessionId &&
          threadIdRef.current === activeThreadId
        ) {
          sideChatRegistry.pushError(originSessionId, errorMessage(err));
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
    sessionId,
    pendingDrain,
    composerDisabled,
    threadId,
    running,
    awaitingTurnStart,
    dispatchPending,
    rollbackInFlight,
    actionInFlight,
    forkInFlight,
    sending,
    compacting,
    compactionCount,
    sessionQuotaExhausted,
    blockedByApproval,
    queuedMessages.length,
    collaborationMode,
    hasStickyPlanMode,
    store.collaborationModes,
    effectiveModelId,
    effort,
    fallbackModelId,
    lastCompletedTurn,
    isWorkMode,
  ]);

  // Execute percentage-triggered auto-compaction once turn-start/running state settles cleanly.
  useEffect(() => {
    const activeThreadId = threadId;
    if (!activeThreadId || !pendingAutoCompact) return;
    if (
      queuedMessages.length > 0 ||
      sessionQuotaExhausted ||
      autoCompactedThreadsRef.current.has(activeThreadId) ||
      compactionCount >
        (compactionsAtTurnStartRef.current.get(activeThreadId) ?? compactionCount)
    ) {
      sideChatRegistry.setPendingAutoCompact(sessionId, false);
      return;
    }
    if (
      composerDisabled ||
      sending ||
      inFlight.current ||
      compacting ||
      compactInFlight.current ||
      actionInFlight ||
      actionInFlightRef.current ||
      forkInFlight ||
      forkInFlightRef.current ||
      effectiveRunning ||
      rollbackInFlight ||
      store.isThreadRunning(activeThreadId) ||
      store.isTurnDispatchPending(activeThreadId) ||
      store.isRollbackInFlight(activeThreadId) ||
      blockedByApproval
    ) {
      return;
    }
    const liveSession = sideChatRegistry.getSession(sessionId);
    if (!liveSession || liveSession.threadId !== activeThreadId || !liveSession.pendingAutoCompact) {
      return;
    }
    sideChatRegistry.setPendingAutoCompact(sessionId, false);
    void compact();
  }, [
    sessionId,
    pendingAutoCompact,
    threadId,
    queuedMessages.length,
    sessionQuotaExhausted,
    composerDisabled,
    sending,
    compacting,
    compactionCount,
    actionInFlight,
    forkInFlight,
    effectiveRunning,
    rollbackInFlight,
    blockedByApproval,
  ]);

  const handleSlashCommand = (command: SlashCommand) => {
    if (isWorkMode && WORK_MODE_HIDDEN_SLASH_COMMANDS.has(command.name)) {
      return;
    }
    const activeThreadId = threadIdRef.current;
    if (
      composerDisabled ||
      sending ||
      inFlight.current ||
      actionInFlightRef.current ||
      forkInFlightRef.current ||
      store.isRollbackInFlight(activeThreadId)
    ) {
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
    switch (command.name) {
      case "new":
        void handleNewSideChat();
        break;
      case "fork":
        void handleForkSideChat();
        break;
      case "plan":
        togglePlanMode();
        break;
      case "diff":
        openDiffViewer();
        break;
      case "compact":
        void compact();
        break;
      case "model":
        onOpenSettings("model");
        break;
      case "approvals":
      case "security":
        onOpenSettings("permissions");
        break;
      case "status":
        onOpenSettings("general");
        break;
      case "share":
        if (onOpenShare) {
          onOpenShare(activeThreadId ?? null);
        } else {
          window.dispatchEvent(
            new CustomEvent("codex:command", { detail: { name: "share" } }),
          );
        }
        break;
      case "remote":
        if (onOpenRemoteControl) {
          onOpenRemoteControl();
        } else {
          window.dispatchEvent(
            new CustomEvent("codex:command", { detail: { name: "remote" } }),
          );
        }
        break;
      case "mcp":
        if (onOpenMcpInspector) {
          onOpenMcpInspector();
        } else {
          window.dispatchEvent(
            new CustomEvent("codex:command", { detail: { name: "mcp" } }),
          );
        }
        break;
      case "review":
      case "hooks":
      case "memories":
      case "settings":
      case "config":
      case "experimental":
      case "theme":
        window.dispatchEvent(
          new CustomEvent("codex:command", { detail: { name: command.name } }),
        );
        break;
      default:
        break;
    }
  };

  return (
    <section className="side-chat" ref={sectionRef} aria-label="Side chat">
      <header className="side-chat__header">
        <div className="side-chat__identity">
          <span className="side-chat__icon" aria-hidden="true">
            <Icon name="chat" size={15} />
          </span>
          <select
            className="side-chat__select"
            aria-label="Side chat conversation"
            value={threadId ?? ""}
            disabled={!connected || loading || headerBusy}
            onChange={(event) => {
              const nextId = event.target.value;
              const currentThreadId = threadIdRef.current;
              if (
                !nextId ||
                nextId === currentThreadId ||
                headerBusy ||
                actionInFlightRef.current ||
                forkInFlightRef.current ||
                inFlight.current ||
                store.isTurnDispatchPending(currentThreadId) ||
                store.isRollbackInFlight(currentThreadId)
              ) {
                return;
              }
              void Promise.resolve(
                sideChatRegistry.attachExistingThread(sessionId, nextId),
              ).catch((err: unknown) => {
                if (mountedRef.current && sessionIdRef.current === sessionId) {
                  sideChatRegistry.pushError(sessionId, errorMessage(err));
                }
              });
            }}
          >
            {!threadId ? (
              <option value="" disabled>
                {loading ? "Starting side chat…" : "New side chat"}
              </option>
            ) : !catalogThread ? (
              <option value={threadId}>{resolvedTitle}</option>
            ) : null}
            {availableThreads.map((thread) => (
              <option key={thread.id} value={thread.id}>
                {threadOptionLabel(
                  thread,
                  thread.id === threadId ? session?.title?.trim() || "Side chat" : "Untitled thread",
                )}
              </option>
            ))}
          </select>
        </div>

        <div className="side-chat__controls">
          {workspaceLabel ? (
            <span className="side-chat__workspace" title={sessionCwd}>
              <Icon name="folder" size={12} />
              <span className="side-chat__workspace-label">{workspaceLabel}</span>
            </span>
          ) : null}

          <button
            type="button"
            className="side-chat__btn"
            aria-label="New side chat"
            title="Start a new side chat"
            disabled={!connected || Boolean(session?.loading) || headerBusy}
            onClick={() => void handleNewSideChat()}
          >
            <Icon name="new-chat" size={14} />
          </button>

          <button
            type="button"
            className="side-chat__btn"
            aria-label="Open in main chat"
            title="Open in main chat"
            disabled={!connected || !session?.threadId || Boolean(session?.loading) || headerBusy}
            onClick={() => {
              const activeThreadId = threadIdRef.current;
              if (
                !activeThreadId ||
                headerBusy ||
                actionInFlightRef.current ||
                forkInFlightRef.current ||
                inFlight.current ||
                store.isThreadRunning(activeThreadId) ||
                store.isTurnDispatchPending(activeThreadId) ||
                store.isRollbackInFlight(activeThreadId)
              ) {
                return;
              }
              onPromoteToMain(activeThreadId);
            }}
          >
            <Icon name="external" size={14} />
          </button>
        </div>
      </header>

      {errorText && !sessionQuotaExhausted ? (
        <div className="side-chat__error" role="alert">
          <Icon name="alert" size={14} className="side-chat__error-icon" />
          <span className="side-chat__error-text">{errorText}</span>
          <button
            type="button"
            className="side-chat__error-dismiss"
            aria-label="Dismiss error"
            title="Dismiss error"
            onClick={() => sideChatRegistry.clearError(sessionId)}
          >
            <Icon name="x" size={12} />
          </button>
        </div>
      ) : null}

      <GoalTrackerStrip
        compact
        scopePrefix="Side chat"
        goal={goal}
        onToggleStatus={() => sideChatRegistry.toggleSessionGoalStatus(sessionId)}
        onClear={() => sideChatRegistry.clearSessionGoal(sessionId)}
      />

      <div className="side-chat__transcript">
        <TranscriptView
          active={active}
          threadId={threadId}
          items={items}
          turnStatus={turnStatus}
          activeTurnId={activeTurnId}
          turnStartedAt={turnStartedAt}
          turnDurations={turnDurations}
          turnDispatchPending={effectiveAwaitingTurnStart || effectiveDispatchPending}
          turnDispatchStartedAt={store.getTurnDispatchStartedAt(threadId)}
          ready={connected && !loading}
          revision={sideRevision}
          workspaceName={workspaceLabel || null}
          cwd={workspaceRoot}
          emptyHeading="Ask anything in side chat"
          compact
          searchOpen={searchOpen}
          searchOpenNonce={searchOpenNonce}
          onCloseSearch={closeTranscriptSearch}
          actionBusy={effectiveActionBusy}
          onReusePrompt={populateDraftAndFocus}
          onRollbackTurn={(info) => handleRollbackTurn(info)}
          onEditTurn={(info) => handleEditTurn(info)}
          onRetryTurn={(info) => handleRetryTurn(info)}
          onForkThread={isWorkMode ? undefined : handleTranscriptFork}
        />
        {loading && items.length === 0 ? (
          <div className="side-chat__status" role="status" aria-live="polite">
            <span className="side-chat__status-spinner" aria-hidden="true" />
            <span>Starting side chat…</span>
          </div>
        ) : null}
      </div>

      {sessionQuotaExhausted ? (
        <div className="app-usage" ref={usageCardRef}>
          <UsageLimitCard
            resetsAt={store.rateLimitResetAt}
            onDismiss={() => {
              const shouldRestoreFocus = Boolean(
                document.activeElement &&
                  usageCardRef.current?.contains(document.activeElement),
              );
              sideChatRegistry.clearError(sessionId);
              if (shouldRestoreFocus) {
                requestAnimationFrame(() => textareaRef.current?.focus());
              }
            }}
            onOpenSettings={() => onOpenSettings("account")}
          />
        </div>
      ) : null}

      <LiveProgressDock
        compact
        scopePrefix="Side chat"
        turnPlan={turnPlan}
        hookRuns={hookRuns}
        signals={realtimeSignals}
        mcpStartup={mcpStartup}
        onDismissPlan={() => sideChatRegistry.dismissTurnPlan(sessionId)}
        onDismissHook={(runId) => sideChatRegistry.dismissHookRun(sessionId, runId)}
        onDismissSignal={(signalId) =>
          sideChatRegistry.dismissRealtimeSignal(sessionId, signalId)
        }
        onDismissMcpStartup={(name) =>
          sideChatRegistry.dismissMcpStartupStatus(sessionId, name)
        }
      />

      <GuardianReviewBanner
        threadId={threadId}
        reviews={threadId ? (store.guardianReviewsByThread[threadId] ?? []) : []}
        warnings={threadId ? (store.guardianWarningsByThread[threadId] ?? []) : []}
        onApproveDenied={async (record) => {
          const targetThreadId = record.threadId || threadId;
          if (!targetThreadId) return;
          await store.approveGuardianReview(targetThreadId, record);
        }}
        onDismissWarning={(id) => {
          if (threadId) {
            store.dismissGuardianWarning(threadId, id);
          }
        }}
        onDismissReview={(reviewId) => {
          if (threadId) {
            store.dismissGuardianReview(threadId, reviewId);
          }
        }}
      />

      <div className="side-chat__composer-slot">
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
            listId={mentionListId}
            onPickFile={handlePickMentionFile}
            onPickSkill={handlePickMentionSkill}
            onManageSkills={() => onOpenSettings("plugins")}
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
            commands={sideSlashCommands}
            listId={slashListId}
            onPick={handleSlashCommand}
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
                shellResult.ok
                  ? "composer-shell-result--ok"
                  : "composer-shell-result--error"
              }`}
              role={shellResult.ok ? "status" : "alert"}
              aria-live="polite"
            >
              <span className="composer-shell-result__text">
                {shellResult.message}
              </span>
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
          <ComposerInput
            textareaRef={textareaRef}
            onSelectionChange={setCaret}
            value={text}
            onChange={handleTextChange}
            onSubmit={() => void send()}
            onStop={activeTurnId ? () => void stop() : undefined}
            canSteer={Boolean(activeTurnId)}
            onSteer={() => void steer()}
            onQueue={queueFollowUp}
            queuedMessages={queuedMessages}
            onSteerQueued={(id) => void steerQueued(id)}
            onSendQueuedNow={(id) => void sendQueuedNow(id)}
            onEditQueued={editQueued}
            onRemoveQueued={removeQueued}
            disabled={composerDisabled}
            busy={sending || actionInFlight || forkInFlight || rollbackInFlight}
            readOnly={composerReadOnly}
            running={effectiveRunning}
            attachments={attachments}
            onRemoveAttachment={removeAttachment}
            onAttachFiles={(files) => void handleBrowserFiles(files)}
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
            onToggleDictation={handleToggleDictation}
            popup={{
              role: "combobox",
              expanded: slashOpen || Boolean(mentionTrigger),
              controls: slashOpen
                ? slashListId
                : mentionTrigger
                  ? mentionListId
                  : undefined,
            }}
            placeholder={composerDisabled ? "Waiting for side chat…" : "Ask in side chat"}
            inputLabel="Side chat message input"
            sendLabel="Send side chat message"
            stopLabel="Stop side chat"
            attachLabel="Attach to side chat"
            dictateLabel="Dictate in side chat"
            stopDictateLabel="Stop side chat dictation"
            attachedListLabel="Side chat attached files"
            modePillSlot={
              collaborationMode === "plan" ? (
                <span className="composer-mode-pill" role="status">
                  <span>Plan mode</span>
                  <button
                    type="button"
                    className="composer-mode-pill__exit"
                    aria-label="Exit plan mode"
                    title="Exit plan mode"
                    disabled={composerReadOnly}
                    onClick={() => sideChatRegistry.setCollaborationMode(sessionId, "default")}
                  >
                    <Icon name="x" size={11} />
                  </button>
                </span>
              ) : undefined
            }
            permissionSlot={
              <PermissionPicker
                profiles={profileOptions}
                selectedId={permissionProfile}
                onSelect={(id) => void selectPermission(id)}
                disabled={
                  !connected ||
                  !threadId ||
                  loading ||
                  actionInFlight ||
                  forkInFlight ||
                  rollbackInFlight
                }
              />
            }
            modelSlot={
              <ModelPicker
                models={modelOptions}
                selectedModel={provider ? pinnedModelId : model}
                effort={effort}
                efforts={efforts}
                onSelectModel={(id) => void selectModel(id)}
                onSelectEffort={(next) => void selectEffort(next)}
                disabled={
                  !connected ||
                  !threadId ||
                  loading ||
                  actionInFlight ||
                  forkInFlight ||
                  rollbackInFlight ||
                  (Boolean(provider) && store.routerModels.length < 2)
                }
              />
            }
            statusSlot={
              <ContextWindowMeter
                threadId={threadId}
                usage={usage}
                providerWindow={providerWindow}
                providerName={provider?.name || provider?.id || null}
                modelName={model ?? provider?.model ?? null}
                compacting={compacting}
                canCompact={Boolean(
                  threadId &&
                    usage &&
                    !composerDisabled &&
                    !sending &&
                    !actionInFlight &&
                    !forkInFlight &&
                    !dispatchPending &&
                    !rollbackInFlight &&
                    !effectiveRunning &&
                    !compacting,
                )}
                compactDisabledReason={
                  effectiveRunning
                    ? "Finish the current turn before compacting."
                    : !usage
                      ? "Context usage appears after the first turn."
                      : undefined
                }
                onCompact={() => void compact()}
              />
            }
          />
        </div>
      </div>
    </section>
  );
}
