import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { getAppearanceSnapshot, subscribeAppearance } from "../lib/appearance";
import { formatDuration } from "../lib/format/duration";
import { stripControlChars } from "../lib/format/safeText";
import { stopSpeakingForThread } from "../lib/api/tts";
import { store } from "../store/appStore";
import type { UiItem } from "../store/appStore";
import { ThreadItemView } from "./items/registry";
import { ActivityGroup } from "./transcript/ActivityGroup";
import { shouldShowPendingActivity } from "./transcript/pendingActivity";
import "./transcript/activity-group.css";
import {
  computeWindowSizeForSegment,
  findTranscriptMatches,
  type TranscriptSearchMatch,
} from "./transcript/transcriptSearch";
import { TranscriptSearchBar } from "./transcript/TranscriptSearchBar";
import "./transcript/transcript-search.css";
import { MessageActions } from "./message/MessageActions";
import { UserPromptActions } from "./message/UserPromptActions";
import { CodexMark, Icon } from "./icons";
import type { ImageDetail } from "../lib/protocol/ImageDetail";
import type { TextElement } from "../lib/protocol/v2/TextElement";
import type { UserInput } from "../lib/protocol/v2/UserInput";

/**
 * Item kinds that belong to the collapsed "Worked for …" block: the tools,
 * reasoning and progress the agent used before it produced an answer.
 */
const ACTIVITY_TYPES = new Set([
  "reasoning",
  "plan",
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "subAgentActivity",
  "webSearch",
  "imageView",
  "imageGeneration",
  "sleep",
  "hookPrompt",
  "functionCallOutput",
]);

const WINDOW_EXPAND_STEP = 50;

const EMPTY_SEARCH_RESULT: {
  matches: TranscriptSearchMatch[];
  totalOccurrences: number;
} = { matches: [], totalOccurrences: 0 };

const WORK_STARTER_PROMPTS = [
  "Summarize a document",
  "Draft a PDF report",
  "Analyze files in this folder",
] as const;

function summarizeAssistantReply(text: string): string {
  const collapsed = stripControlChars(text).replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  const maxChars = 240;
  if (collapsed.length <= maxChars) {
    return `Assistant replied: ${collapsed}`;
  }
  return `Assistant replied: ${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

type Segment =
  | { kind: "item"; key: string; item: UiItem }
  | {
      kind: "activity";
      key: string;
      turnId: string | null;
      items: UiItem[];
    };

type TurnMeta = {
  turnsFromEnd: number;
  userPromptText: string;
  userPromptInputs: UserInput[];
};

const VALID_IMAGE_DETAILS = new Set<ImageDetail>(["auto", "low", "high", "original"]);

function extractUserPromptText(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const content = (raw as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const typed = part as { type?: unknown; text?: unknown };
    if (typed.type === "text" && typeof typed.text === "string" && typed.text.length > 0) {
      texts.push(typed.text);
    }
  }
  return texts.join("\n");
}

export function extractUserPromptInputs(item: UiItem): UserInput[] {
  const raw = item?.raw;
  if (!raw || typeof raw !== "object") return [];
  const content = (raw as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];
  const inputs: UserInput[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const typed = part as Record<string, unknown>;
    switch (typed.type) {
      case "text":
        if (typeof typed.text === "string" && typed.text.length > 0) {
          inputs.push({
            type: "text",
            text: typed.text,
            text_elements: Array.isArray(typed.text_elements)
              ? (typed.text_elements as Array<TextElement>)
              : [],
          });
        }
        break;
      case "image":
        if (typeof typed.url === "string" && typed.url.length > 0) {
          const detail =
            typeof typed.detail === "string" && VALID_IMAGE_DETAILS.has(typed.detail as ImageDetail)
              ? (typed.detail as ImageDetail)
              : undefined;
          inputs.push(
            detail !== undefined
              ? { type: "image", url: typed.url, detail }
              : { type: "image", url: typed.url },
          );
        }
        break;
      case "localImage":
        if (typeof typed.path === "string" && typed.path.length > 0) {
          const detail =
            typeof typed.detail === "string" && VALID_IMAGE_DETAILS.has(typed.detail as ImageDetail)
              ? (typed.detail as ImageDetail)
              : undefined;
          inputs.push(
            detail !== undefined
              ? { type: "localImage", path: typed.path, detail }
              : { type: "localImage", path: typed.path },
          );
        }
        break;
      case "skill":
        if (
          typeof typed.name === "string" &&
          typed.name.length > 0 &&
          typeof typed.path === "string" &&
          typed.path.length > 0
        ) {
          inputs.push({ type: "skill", name: typed.name, path: typed.path });
        }
        break;
      case "mention":
        if (
          typeof typed.name === "string" &&
          typed.name.length > 0 &&
          typeof typed.path === "string" &&
          typed.path.length > 0
        ) {
          inputs.push({ type: "mention", name: typed.name, path: typed.path });
        }
        break;
      default:
        break;
    }
  }
  return inputs;
}

function computeTurnMeta(items: UiItem[]): Map<string, TurnMeta> {
  const orderedTurnIds: string[] = [];
  const seenTurnIds = new Set<string>();
  const promptByTurnId = new Map<string, string>();
  const inputsByTurnId = new Map<string, UserInput[]>();

  for (const item of items) {
    if (!item.turnId) continue;
    if (!seenTurnIds.has(item.turnId)) {
      seenTurnIds.add(item.turnId);
      orderedTurnIds.push(item.turnId);
    }
    if (item.type === "userMessage") {
      const prompt = extractUserPromptText(item.raw);
      if (prompt) {
        const existing = promptByTurnId.get(item.turnId);
        promptByTurnId.set(item.turnId, existing ? `${existing}\n${prompt}` : prompt);
      }
      const promptInputs = extractUserPromptInputs(item);
      if (promptInputs.length > 0) {
        const existingInputs = inputsByTurnId.get(item.turnId);
        if (existingInputs) {
          existingInputs.push(...promptInputs);
        } else {
          inputsByTurnId.set(item.turnId, [...promptInputs]);
        }
      }
    }
  }

  const meta = new Map<string, TurnMeta>();
  const total = orderedTurnIds.length;
  for (let i = 0; i < total; i += 1) {
    const turnId = orderedTurnIds[i];
    meta.set(turnId, {
      turnsFromEnd: total - i,
      userPromptText: promptByTurnId.get(turnId) ?? "",
      userPromptInputs: inputsByTurnId.get(turnId) ?? [],
    });
  }
  return meta;
}

/**
 * Turns the flat item stream into the transcript's visual rhythm: messages
 * stand alone, while a run of tool/reasoning items is folded into one
 * activity group per contiguous run.
 */
function segmentItems(items: UiItem[]): Segment[] {
  const segments: Segment[] = [];
  let run: UiItem[] = [];
  let runTurn: string | null = null;

  const flush = () => {
    if (run.length === 0) return;
    segments.push({
      kind: "activity",
      key: `activity:${run[0].id}`,
      turnId: runTurn,
      items: run,
    });
    run = [];
    runTurn = null;
  };

  for (const item of items) {
    // Reasoning/plan rows render nothing when they carry no text, so they must
    // not open a group of their own.
    const empty =
      (item.type === "reasoning" && !item.reasoningText.trim()) ||
      (item.type === "plan" && !item.planText.trim());
    if (ACTIVITY_TYPES.has(item.type) && !empty) {
      if (run.length > 0 && runTurn !== item.turnId) flush();
      if (run.length === 0) runTurn = item.turnId;
      run.push(item);
      continue;
    }
    flush();
    if (!empty) segments.push({ kind: "item", key: item.renderKey ?? item.id, item });
  }
  flush();
  return segments;
}

/**
 * The duration belongs to the last activity group of a turn; earlier groups
 * would otherwise repeat the whole turn's elapsed time verbatim.
 */
function lastActivityKeys(segments: Segment[]): Set<string> {
  const last = new Map<string, string>();
  for (const segment of segments) {
    if (segment.kind !== "activity") continue;
    last.set(segment.turnId ?? "none", segment.key);
  }
  return new Set(last.values());
}

/** The last agent message of a turn is the one that carries message actions. */
function lastAgentMessageIds(items: UiItem[]): Set<string> {
  const lastByTurn = new Map<string, UiItem>();
  for (const item of items) {
    if (item.type !== "agentMessage" || !item.agentText.trim()) continue;
    lastByTurn.set(item.turnId ?? "none", item);
  }
  return new Set([...lastByTurn.values()].map((item) => item.id));
}

export interface TranscriptActionProps {
  actionBusy?: boolean;
  onRetryTurn?(info: {
    turnId: string;
    turnsFromEnd: number;
    promptText: string;
    promptInputs?: UserInput[];
  }): void | Promise<void>;
  onEditTurn?(info: {
    turnId: string;
    turnsFromEnd: number;
    promptText: string;
    promptInputs?: UserInput[];
  }): void | Promise<void>;
  onRollbackTurn?(info: { turnId: string; turnsFromEnd: number }): void | Promise<void>;
  onReusePrompt?(promptText: string): void;
  onForkThread?(beforeTurnId?: string | null): void | Promise<void>;
  onPickStarterPrompt?(text: string): void;
}

type TranscriptItemRowProps = {
  item: UiItem;
  streaming: boolean;
  cwd?: string | null;
  showMessageActions: boolean;
  showUserPromptActions: boolean;
  threadId: string | null;
  turnsFromEnd: number | undefined;
  userPromptText: string | undefined;
  userPromptInputs: UserInput[] | undefined;
  actionBusy: boolean;
  onRetryTurn?: TranscriptActionProps["onRetryTurn"];
  onEditTurn?: TranscriptActionProps["onEditTurn"];
  onRollbackTurn?: TranscriptActionProps["onRollbackTurn"];
  onReusePrompt?: TranscriptActionProps["onReusePrompt"];
  onForkThread?: TranscriptActionProps["onForkThread"];
};

const TranscriptItemRow = memo(
  function TranscriptItemRow({
    item,
    streaming,
    cwd,
    showMessageActions,
    showUserPromptActions,
    threadId,
    turnsFromEnd,
    userPromptText,
    userPromptInputs,
    actionBusy,
    onRetryTurn,
    onEditTurn,
    onRollbackTurn,
    onReusePrompt,
    onForkThread,
  }: TranscriptItemRowProps) {
    const promptText = showUserPromptActions
      ? extractUserPromptText(item.raw)
      : undefined;

    return (
      <div className="transcript-entry" data-item-type={item.type}>
        <ThreadItemView item={item.raw} streaming={streaming} cwd={cwd} />
        {showMessageActions ? (
          <MessageActions
            text={item.agentText}
            messageId={item.id}
            threadId={threadId}
            turnId={item.turnId}
            turnsFromEnd={turnsFromEnd}
            userPromptText={userPromptText}
            userPromptInputs={userPromptInputs}
            busy={actionBusy}
            onRetryTurn={onRetryTurn}
            onEditTurn={onEditTurn}
            onRollbackTurn={onRollbackTurn}
            onForkThread={onForkThread}
          />
        ) : null}
        {showUserPromptActions ? (
          <UserPromptActions
            promptText={promptText ?? ""}
            turnId={item.turnId}
            turnsFromEnd={turnsFromEnd}
            busy={actionBusy}
            onReusePrompt={onReusePrompt}
            onRollbackTurn={onRollbackTurn}
          />
        ) : null}
      </div>
    );
  },
  (prev, next) => {
    if (
      prev.item !== next.item ||
      prev.item.id !== next.item.id ||
      prev.item.type !== next.item.type ||
      prev.item.raw !== next.item.raw ||
      prev.item.completed !== next.item.completed ||
      prev.item.agentText !== next.item.agentText ||
      prev.item.turnId !== next.item.turnId ||
      prev.streaming !== next.streaming ||
      prev.cwd !== next.cwd ||
      prev.showMessageActions !== next.showMessageActions ||
      prev.showUserPromptActions !== next.showUserPromptActions
    ) {
      return false;
    }
    if (next.showMessageActions) {
      if (
        prev.threadId !== next.threadId ||
        prev.userPromptText !== next.userPromptText ||
        prev.userPromptInputs !== next.userPromptInputs ||
        prev.turnsFromEnd !== next.turnsFromEnd ||
        prev.actionBusy !== next.actionBusy ||
        prev.onRetryTurn !== next.onRetryTurn ||
        prev.onEditTurn !== next.onEditTurn ||
        prev.onRollbackTurn !== next.onRollbackTurn ||
        prev.onForkThread !== next.onForkThread
      ) {
        return false;
      }
    }
    if (next.showUserPromptActions) {
      if (
        prev.turnsFromEnd !== next.turnsFromEnd ||
        prev.actionBusy !== next.actionBusy ||
        prev.onReusePrompt !== next.onReusePrompt ||
        prev.onRollbackTurn !== next.onRollbackTurn
      ) {
        return false;
      }
    }
    return true;
  },
);

const PendingActivityRow = memo(function PendingActivityRow({
  startedAt,
}: {
  startedAt: number | null;
}) {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (startedAt === null) return;
    const id = window.setInterval(() => setTick((value) => value + 1), 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);

  const formatted =
    startedAt !== null ? formatDuration(Math.max(0, Date.now() - startedAt)) : "";
  const label = formatted ? `Working for ${formatted}` : "Working";

  return (
    <div
      className="activity-group"
      role="status"
      aria-live="off"
      data-testid="pending-activity-indicator"
    >
      <div className="activity-group-header activity-group-header--pending">
        <span className="activity-group-label">{label}</span>
        <span className="activity-group-summary"> · Thinking</span>
        <span className="activity-group-dot" aria-hidden="true" />
      </div>
    </div>
  );
});

export interface TranscriptViewProps extends TranscriptActionProps {
  threadId: string | null;
  items: UiItem[];
  turnStatus: "idle" | "inProgress";
  activeTurnId: string | null;
  turnStartedAt: number | null;
  turnDurations: Record<string, number>;
  turnDispatchPending?: boolean;
  turnDispatchStartedAt?: number | null;
  ready: boolean;
  revision?: number;
  workspaceName?: string | null;
  cwd?: string | null;
  emptyHeading?: string | null;
  compact?: boolean;
  active?: boolean;
  windowLimitOverride?: number;
  searchOpen?: boolean;
  searchOpenNonce?: number;
  onCloseSearch?(): void;
}

export function TranscriptView({
  threadId,
  items,
  turnStatus,
  activeTurnId,
  turnStartedAt,
  turnDurations,
  turnDispatchPending = false,
  turnDispatchStartedAt = null,
  ready,
  revision,
  workspaceName = null,
  cwd = null,
  emptyHeading = null,
  compact = false,
  active = true,
  windowLimitOverride,
  searchOpen = false,
  searchOpenNonce = 0,
  onCloseSearch,
  actionBusy = false,
  onRetryTurn,
  onEditTurn,
  onRollbackTurn,
  onReusePrompt,
  onForkThread,
  onPickStarterPrompt,
}: TranscriptViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const lastScrollTopRef = useRef(0);
  const jumpingToBottomRef = useRef(false);
  const pendingScrollAdjustRef = useRef<{
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);

  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
  );
  const [extraVisible, setExtraVisible] = useState(0);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [searchJumpSeq, setSearchJumpSeq] = useState(0);
  const lastSearchJumpSeqRef = useRef(0);
  const [prevWindowThreadId, setPrevWindowThreadId] = useState(threadId);
  if (prevWindowThreadId !== threadId) {
    setPrevWindowThreadId(threadId);
    lastSearchJumpSeqRef.current = searchJumpSeq;
    if (extraVisible !== 0) setExtraVisible(0);
    if (scrolledUp) setScrolledUp(false);
    if (activeMatchIndex !== 0) setActiveMatchIndex(0);
  }
  let shouldBumpJumpSeq = false;
  const [prevSearchOpen, setPrevSearchOpen] = useState(searchOpen);
  if (prevSearchOpen !== searchOpen) {
    setPrevSearchOpen(searchOpen);
    if (!searchOpen) {
      lastSearchJumpSeqRef.current = searchJumpSeq;
      if (activeMatchIndex !== 0) setActiveMatchIndex(0);
    } else if (searchQuery.trim()) {
      shouldBumpJumpSeq = true;
    }
  }
  const [prevSearchOpenNonce, setPrevSearchOpenNonce] = useState(searchOpenNonce);
  if (prevSearchOpenNonce !== searchOpenNonce) {
    setPrevSearchOpenNonce(searchOpenNonce);
    if (searchOpen && searchQuery.trim()) {
      shouldBumpJumpSeq = true;
    }
  }
  if (shouldBumpJumpSeq) {
    setSearchJumpSeq((seq) => seq + 1);
  }
  if (items.length === 0 && scrolledUp) {
    setScrolledUp(false);
  }

  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const liveThreadRef = useRef<string | null | undefined>(undefined);
  const liveSeededRef = useRef(false);
  const announcedAgentIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (liveThreadRef.current !== threadId) {
      liveThreadRef.current = threadId;
      announcedAgentIdsRef.current.clear();
      setLiveAnnouncement("");
      const hasCompletedOnEntry =
        turnStatus !== "inProgress" &&
        items.some(
          (item) =>
            item.type === "agentMessage" &&
            item.completed &&
            item.agentText.trim().length > 0,
        );
      if (hasCompletedOnEntry) {
        for (const item of items) {
          if (item.type === "agentMessage" && item.completed) {
            announcedAgentIdsRef.current.add(item.id);
          }
        }
        liveSeededRef.current = true;
      } else {
        liveSeededRef.current = items.length > 0 || turnStatus === "inProgress";
      }
      return;
    }

    if (!liveSeededRef.current) {
      if (turnStatus === "inProgress") {
        liveSeededRef.current = true;
      } else if (items.length > 0) {
        const allCompletedHydration = items.every((item) => item.completed);
        if (allCompletedHydration) {
          for (const item of items) {
            if (item.type === "agentMessage" && item.completed) {
              announcedAgentIdsRef.current.add(item.id);
            }
          }
          liveSeededRef.current = true;
          return;
        }
        liveSeededRef.current = true;
      }
    }

    let latestSummary = "";
    for (const item of items) {
      if (item.type !== "agentMessage" || !item.completed) continue;
      if (announcedAgentIdsRef.current.has(item.id)) continue;
      announcedAgentIdsRef.current.add(item.id);
      const summary = summarizeAssistantReply(item.agentText);
      if (summary) latestSummary = summary;
    }
    if (latestSummary) {
      setLiveAnnouncement(latestSummary);
    }
  }, [threadId, items, revision, turnStatus]);

  const segments = useMemo(() => segmentItems(items), [items, revision]);
  const activityTails = useMemo(() => lastActivityKeys(segments), [segments]);
  const actionTargets = useMemo(() => lastAgentMessageIds(items), [items, revision]);
  const turnMetaById = useMemo(() => computeTurnMeta(items), [items, revision]);

  // Switching threads must jump to the newest message even if the user had
  // scrolled up in the previous one.
  const previousThread = useRef(threadId);
  const prevSegmentLenRef = useRef(segments.length);
  if (previousThread.current !== threadId) {
    previousThread.current = threadId;
    stickToBottom.current = true;
    jumpingToBottomRef.current = false;
    lastScrollTopRef.current = 0;
    pendingScrollAdjustRef.current = null;
    prevSegmentLenRef.current = segments.length;
  }

  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;

  const actionsRef = useRef({
    onRetryTurn,
    onEditTurn,
    onRollbackTurn,
    onReusePrompt,
    onForkThread,
  });
  useLayoutEffect(() => {
    actionsRef.current = {
      onRetryTurn,
      onEditTurn,
      onRollbackTurn,
      onReusePrompt,
      onForkThread,
    };
  }, [onRetryTurn, onEditTurn, onRollbackTurn, onReusePrompt, onForkThread]);

  const stableOnRetryTurn = useCallback(
    (info: {
      turnId: string;
      turnsFromEnd: number;
      promptText: string;
      promptInputs?: UserInput[];
    }) => actionsRef.current.onRetryTurn?.(info),
    [],
  );
  const stableOnEditTurn = useCallback(
    (info: {
      turnId: string;
      turnsFromEnd: number;
      promptText: string;
      promptInputs?: UserInput[];
    }) => actionsRef.current.onEditTurn?.(info),
    [],
  );
  const stableOnRollbackTurn = useCallback(
    (info: { turnId: string; turnsFromEnd: number }) =>
      actionsRef.current.onRollbackTurn?.(info),
    [],
  );
  const stableOnReusePrompt = useCallback(
    (promptText: string) => actionsRef.current.onReusePrompt?.(promptText),
    [],
  );
  const stableOnForkThread = useCallback(
    (beforeTurnId?: string | null) =>
      actionsRef.current.onForkThread?.(beforeTurnId),
    [],
  );

  const memoRetryTurn = onRetryTurn ? stableOnRetryTurn : undefined;
  const memoEditTurn = onEditTurn ? stableOnEditTurn : undefined;
  const memoRollbackTurn = onRollbackTurn ? stableOnRollbackTurn : undefined;
  const memoReusePrompt = onReusePrompt ? stableOnReusePrompt : undefined;
  const memoForkThread = onForkThread ? stableOnForkThread : undefined;

  const prevThreadForTts = useRef(threadId);
  useEffect(() => {
    const prevThreadId = prevThreadForTts.current;
    if (prevThreadId !== threadId) {
      prevThreadForTts.current = threadId;
      stopSpeakingForThread(prevThreadId);
    }
  }, [threadId]);

  const prevActiveForTts = useRef(active);
  useEffect(() => {
    const wasActive = prevActiveForTts.current;
    prevActiveForTts.current = active;
    if (wasActive && !active) {
      stopSpeakingForThread(threadIdRef.current);
    }
  }, [active]);

  useEffect(() => {
    return () => {
      stopSpeakingForThread(threadIdRef.current);
    };
  }, []);

  const rawLimit =
    windowLimitOverride !== undefined
      ? windowLimitOverride
      : appearance.transcriptWindowLimit;
  const limit =
    typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.floor(rawLimit)
      : 0;
  const baseEffectiveLimit = limit > 0 ? limit + extraVisible : 0;
  const isWindowed = baseEffectiveLimit > 0 && segments.length > baseEffectiveLimit;
  const scrolledUpDelta =
    isWindowed && !stickToBottom.current && segments.length > prevSegmentLenRef.current
      ? segments.length - prevSegmentLenRef.current
      : 0;
  const effectiveExtraVisible = extraVisible + scrolledUpDelta;
  const effectiveLimit = limit > 0 ? limit + effectiveExtraVisible : 0;
  const visibleSegments =
    effectiveLimit > 0 && segments.length > effectiveLimit
      ? segments.slice(segments.length - effectiveLimit)
      : segments;
  const hiddenCount = segments.length - visibleSegments.length;

  const expandWindow = (next: number | ((current: number) => number)) => {
    const el = containerRef.current;
    if (el) {
      pendingScrollAdjustRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
      stickToBottom.current = false;
    }
    setExtraVisible(next);
  };

  const searchResult = useMemo(
    () =>
      searchOpen && searchQuery.trim()
        ? findTranscriptMatches(segments, searchQuery, { caseSensitive })
        : EMPTY_SEARCH_RESULT,
    [searchOpen, searchQuery, caseSensitive, segments],
  );
  const matchCount = searchResult.matches.length;
  const safeActiveMatchIndex =
    matchCount > 0 ? Math.min(activeMatchIndex, matchCount - 1) : 0;
  const activeMatch =
    matchCount > 0 ? searchResult.matches[safeActiveMatchIndex] : null;
  const activeMatchSegmentKey = activeMatch?.segmentKey ?? null;
  const activeMatchSegmentIndex = activeMatch?.segmentIndex ?? -1;
  const matchedSegmentKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const match of searchResult.matches) {
      keys.add(match.segmentKey);
    }
    return keys;
  }, [searchResult.matches]);

  const handleSearchQueryChange = useCallback((next: string) => {
    setSearchQuery(next);
    setActiveMatchIndex(0);
    if (next.trim()) {
      setSearchJumpSeq((seq) => seq + 1);
    }
  }, []);

  const handleToggleCaseSensitive = useCallback(() => {
    setCaseSensitive((prev) => !prev);
    setActiveMatchIndex(0);
    if (searchQuery.trim()) {
      setSearchJumpSeq((seq) => seq + 1);
    }
  }, [searchQuery]);

  const handleNextMatch = useCallback(() => {
    if (matchCount === 0) return;
    setActiveMatchIndex((safeActiveMatchIndex + 1) % matchCount);
    setSearchJumpSeq((seq) => seq + 1);
  }, [matchCount, safeActiveMatchIndex]);

  const handlePrevMatch = useCallback(() => {
    if (matchCount === 0) return;
    setActiveMatchIndex((safeActiveMatchIndex - 1 + matchCount) % matchCount);
    setSearchJumpSeq((seq) => seq + 1);
  }, [matchCount, safeActiveMatchIndex]);

  const handleCloseSearch = useCallback(() => {
    onCloseSearch?.();
  }, [onCloseSearch]);

  useEffect(() => {
    if (!searchOpen || activeMatchSegmentKey === null || activeMatchSegmentIndex < 0) return;
    if (lastSearchJumpSeqRef.current === searchJumpSeq) return;

    stickToBottom.current = false;
    jumpingToBottomRef.current = false;

    if (limit > 0 && hiddenCount > 0 && activeMatchSegmentIndex < hiddenCount) {
      expandWindow((prev) => {
        const currentWindow = limit + prev;
        const targetWindow = computeWindowSizeForSegment(
          segments.length,
          activeMatchSegmentIndex,
          currentWindow,
        );
        if (targetWindow <= 0) return prev;
        return Math.max(prev, targetWindow - limit);
      });
      return;
    }

    const scrollEl = containerRef.current;
    if (!scrollEl) return;

    const targetKey = activeMatchSegmentKey;
    const targetSeq = searchJumpSeq;
    const rafId = requestAnimationFrame(() => {
      let target: HTMLElement | null = null;
      const candidates = scrollEl.querySelectorAll<HTMLElement>("[data-segment-key]");
      for (const candidate of candidates) {
        if (candidate.getAttribute("data-segment-key") === targetKey) {
          target = candidate;
          break;
        }
      }
      lastSearchJumpSeqRef.current = targetSeq;
      if (target && typeof target.scrollIntoView === "function") {
        const reducedMotion =
          appearance.motion === "reduced" ||
          (typeof window !== "undefined" &&
            typeof window.matchMedia === "function" &&
            window.matchMedia("(prefers-reduced-motion: reduce)").matches);
        target.scrollIntoView({
          behavior: reducedMotion ? "auto" : "smooth",
          block: "center",
        });
      }
    });

    return () => {
      cancelAnimationFrame(rafId);
    };
  }, [
    searchOpen,
    activeMatchSegmentKey,
    activeMatchSegmentIndex,
    searchJumpSeq,
    limit,
    hiddenCount,
    segments.length,
    appearance.motion,
  ]);

  useLayoutEffect(() => {
    prevSegmentLenRef.current = segments.length;
    if (scrolledUpDelta > 0) {
      setExtraVisible(effectiveExtraVisible);
    }
  }, [segments.length, scrolledUpDelta, effectiveExtraVisible]);

  const running = turnStatus === "inProgress";
  const showPendingActivity = shouldShowPendingActivity({
    segments,
    running,
    turnDispatchPending,
    activeTurnId,
  });
  const pendingStartedAt = turnStartedAt ?? turnDispatchStartedAt ?? null;

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const pending = pendingScrollAdjustRef.current;
    if (pending) {
      pendingScrollAdjustRef.current = null;
      el.scrollTop = pending.scrollTop + (el.scrollHeight - pending.scrollHeight);
      return;
    }
    if (stickToBottom.current) {
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
    }
  }, [revision, threadId, items.length, segments.length, extraVisible, limit, showPendingActivity]);

  const handleJumpToBottom = () => {
    const el = containerRef.current;
    stickToBottom.current = true;
    setScrolledUp(false);
    if (!el) return;
    jumpingToBottomRef.current = true;
    if (typeof el.scrollTo === "function") {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      el.scrollTop = el.scrollHeight;
      jumpingToBottomRef.current = false;
    }
  };

  const isEmpty = items.length === 0 && !running && !turnDispatchPending && ready;
  const projectLabel = workspaceName?.trim() || null;
  const customEmptyHeading = emptyHeading && emptyHeading.trim().length > 0 ? emptyHeading : null;
  const showPromptActions = !compact || Boolean(onRollbackTurn || onReusePrompt);

  const scrollClassName = compact
    ? "transcript-scroll transcript-scroll--compact"
    : "transcript-scroll";
  const transcriptClassName = [
    "transcript",
    isEmpty ? "transcript--empty" : "",
    compact ? "transcript--compact" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className="transcript-scroll-wrap"
      style={{
        position: "relative",
        display: "flex",
        flexDirection: "column",
        flex: "1 1 auto",
        minWidth: 0,
        minHeight: 0,
      }}
    >
      {searchOpen ? (
        <TranscriptSearchBar
          query={searchQuery}
          caseSensitive={caseSensitive}
          matchCount={matchCount}
          activeMatchIndex={safeActiveMatchIndex}
          totalOccurrences={searchResult.totalOccurrences}
          openNonce={searchOpenNonce}
          onQueryChange={handleSearchQueryChange}
          onToggleCaseSensitive={handleToggleCaseSensitive}
          onNext={handleNextMatch}
          onPrev={handlePrevMatch}
          onClose={handleCloseSearch}
        />
      ) : null}
      <div
        className={scrollClassName}
        ref={containerRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
          const scrolledBackUp = el.scrollTop < lastScrollTopRef.current;
          lastScrollTopRef.current = el.scrollTop;
          if (jumpingToBottomRef.current) {
            if (distanceFromBottom < 40) {
              jumpingToBottomRef.current = false;
              stickToBottom.current = true;
              setScrolledUp(false);
            } else if (scrolledBackUp) {
              jumpingToBottomRef.current = false;
              stickToBottom.current = false;
              setScrolledUp(distanceFromBottom > 120);
            }
            return;
          }
          stickToBottom.current = distanceFromBottom < 40;
          const nextScrolledUp = distanceFromBottom > 120;
          setScrolledUp((prev) => (prev === nextScrolledUp ? prev : nextScrolledUp));
        }}
      >
        <div
          className={transcriptClassName}
          role="log"
          aria-label={compact ? "Side chat messages" : "Conversation messages"}
          aria-live="off"
        >
          {isEmpty && (
            <div className="transcript-empty">
              <div className="transcript-empty__mark" aria-hidden="true">
                <CodexMark size={compact ? 38 : 48} />
              </div>
              <h2 className="transcript-empty__heading">
                {customEmptyHeading ? (
                  customEmptyHeading
                ) : projectLabel ? (
                  <>
                    What should we work on in{" "}
                    <span className="transcript-empty__project">{projectLabel}</span>?
                  </>
                ) : (
                  "What should we work on?"
                )}
              </h2>
              {!compact && appearance.interfaceMode === "work" ? (
                <div
                  className="transcript-empty__starters"
                  role="group"
                  aria-label="Starter prompts"
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    justifyContent: "center",
                    gap: "8px",
                    marginTop: "6px",
                    maxWidth: "560px",
                  }}
                >
                  {WORK_STARTER_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      className="transcript-empty__starter"
                      onClick={() => onPickStarterPrompt?.(prompt)}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        padding: "7px 13px",
                        border: "1px solid var(--border-strong)",
                        borderRadius: "var(--radius-pill)",
                        background: "var(--bg-elevated)",
                        color: "var(--text-secondary)",
                        fontFamily: "var(--font-ui)",
                        fontSize: "13px",
                        fontWeight: 500,
                        lineHeight: 1.3,
                        cursor: "pointer",
                      }}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          )}

          {hiddenCount > 0 ? (
            <div
              className="transcript-window-bar"
              role="region"
              aria-label="Transcript history controls"
            >
              <span className="transcript-window-bar__label">
                Showing latest {visibleSegments.length} of {segments.length} blocks
              </span>
              <div className="transcript-window-bar__actions">
                <button
                  type="button"
                  className="transcript-window-bar__btn"
                  aria-label="Show earlier messages"
                  onClick={() => expandWindow((prev) => prev + WINDOW_EXPAND_STEP)}
                >
                  Show earlier messages ({hiddenCount} hidden)
                </button>
                <button
                  type="button"
                  className="transcript-window-bar__btn"
                  aria-label="Show all"
                  onClick={() => expandWindow(segments.length)}
                >
                  Show all ({segments.length})
                </button>
              </div>
            </div>
          ) : null}

          {visibleSegments.map((segment) => {
            const matchState =
              activeMatchSegmentKey === segment.key
                ? "active"
                : matchedSegmentKeys.has(segment.key)
                  ? "hit"
                  : undefined;

            if (segment.kind === "activity") {
              const isTail = activityTails.has(segment.key);
              const duration =
                isTail && segment.turnId !== null
                  ? turnDurations[segment.turnId]
                  : undefined;
              const isActiveTurnTail =
                isTail &&
                running &&
                segment.turnId !== null &&
                segment.turnId === activeTurnId;
              return (
                <div
                  key={segment.key}
                  className="transcript-segment"
                  data-segment-key={segment.key}
                  data-search-match={matchState}
                  style={{ display: "flex", flexDirection: "column", minWidth: 0 }}
                >
                  <ActivityGroup
                    items={segment.items}
                    durationMs={duration ?? null}
                    running={isActiveTurnTail}
                    turnStartedAt={isActiveTurnTail ? turnStartedAt : null}
                    cwd={cwd}
                    forceOpen={matchState === "active" || matchState === "hit"}
                    isActiveMatch={matchState === "active"}
                  />
                </div>
              );
            }

            const { item } = segment;
            // Delta-first items always have a synthetic payload, but never let an
            // unexpected shape take the whole transcript down.
            if (!item.raw || typeof item.raw.type !== "string") return null;
            const isLastAgentMessage = actionTargets.has(item.id);
            const turnMeta = item.turnId ? turnMetaById.get(item.turnId) : undefined;
            const isHistoricalCompletedTurn =
              item.completed && (activeTurnId === null || item.turnId !== activeTurnId);
            const showMessageActions =
              isLastAgentMessage && (!running || isHistoricalCompletedTurn);
            const showUserPromptActions =
              !item.optimistic &&
              item.type === "userMessage" &&
              showPromptActions &&
              (!running || isHistoricalCompletedTurn);

            return (
              <div
                key={segment.key}
                className="transcript-segment"
                data-segment-key={segment.key}
                data-search-match={matchState}
                style={{ display: "flex", flexDirection: "column", minWidth: 0 }}
              >
                <TranscriptItemRow
                  item={item}
                  streaming={!item.completed && running}
                  cwd={cwd}
                  showMessageActions={showMessageActions}
                  showUserPromptActions={showUserPromptActions}
                  threadId={threadId}
                  turnsFromEnd={turnMeta?.turnsFromEnd}
                  userPromptText={turnMeta?.userPromptText}
                  userPromptInputs={turnMeta?.userPromptInputs}
                  actionBusy={actionBusy || running}
                  onRetryTurn={memoRetryTurn}
                  onEditTurn={memoEditTurn}
                  onRollbackTurn={memoRollbackTurn}
                  onReusePrompt={memoReusePrompt}
                  onForkThread={memoForkThread}
                />
              </div>
            );
          })}
          {showPendingActivity ? <PendingActivityRow startedAt={pendingStartedAt} /> : null}
        </div>
      </div>

      {scrolledUp ? (
        <button
          type="button"
          className="transcript-jump-bottom"
          aria-label="Jump to latest"
          title="Jump to latest"
          onClick={handleJumpToBottom}
          style={{
            position: "absolute",
            left: "50%",
            bottom: compact ? "10px" : "16px",
            transform: "translateX(-50%)",
            zIndex: 10,
            display: "inline-flex",
            alignItems: "center",
            gap: "6px",
            height: compact ? "28px" : "32px",
            padding: compact ? "0 10px" : "0 12px",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius-pill)",
            background: "var(--bg-overlay)",
            color: "var(--text)",
            boxShadow: "var(--shadow-menu)",
            fontFamily: "var(--font-ui)",
            fontSize: "12px",
            fontWeight: 500,
            lineHeight: 1,
            cursor: "pointer",
          }}
        >
          <Icon name="chevron-down" size={14} />
          <span>Jump to latest</span>
        </button>
      ) : null}

      <div
        className="visually-hidden"
        aria-live="polite"
        aria-atomic="true"
        style={{
          position: "absolute",
          width: 1,
          height: 1,
          padding: 0,
          margin: -1,
          overflow: "hidden",
          clip: "rect(0, 0, 0, 0)",
          whiteSpace: "nowrap",
          border: 0,
        }}
      >
        {liveAnnouncement}
      </div>
    </div>
  );
}

export interface TranscriptProps extends TranscriptActionProps {
  workspaceName?: string | null;
  active?: boolean;
  windowLimitOverride?: number;
  searchOpen?: boolean;
  searchOpenNonce?: number;
  onCloseSearch?(): void;
}

export function Transcript({
  workspaceName = null,
  active = true,
  windowLimitOverride,
  searchOpen = false,
  searchOpenNonce = 0,
  onCloseSearch,
  actionBusy,
  onRetryTurn,
  onEditTurn,
  onRollbackTurn,
  onReusePrompt,
  onForkThread,
  onPickStarterPrompt,
}: TranscriptProps = {}) {
  // The revision changes on every streamed chunk, so the layout effect below
  // follows text appended to an existing item, not just new items.
  const revision = useSyncExternalStore(store.subscribe, store.getSnapshot);

  return (
    <TranscriptView
      threadId={store.threadId}
      items={store.items}
      turnStatus={store.turnStatus}
      activeTurnId={store.activeTurnId}
      turnStartedAt={store.turnStartedAt}
      turnDispatchPending={store.isTurnDispatchPending(store.threadId)}
      turnDispatchStartedAt={store.getTurnDispatchStartedAt(store.threadId)}
      turnDurations={store.turnDurations}
      ready={store.isConnected}
      revision={revision}
      workspaceName={workspaceName}
      cwd={store.cwd}
      active={active}
      windowLimitOverride={windowLimitOverride}
      searchOpen={searchOpen}
      searchOpenNonce={searchOpenNonce}
      onCloseSearch={onCloseSearch}
      actionBusy={actionBusy}
      onRetryTurn={onRetryTurn}
      onEditTurn={onEditTurn}
      onRollbackTurn={onRollbackTurn}
      onReusePrompt={onReusePrompt}
      onForkThread={onForkThread}
      onPickStarterPrompt={onPickStarterPrompt}
    />
  );
}
