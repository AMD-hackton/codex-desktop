import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import { uploadFeedback } from "../../lib/api/interactions";
import {
  clearTtsError,
  getSpeakingId,
  getTtsError,
  isTtsSupported,
  speakText,
  stopSpeaking,
  stripMarkdownForSpeech,
  subscribeTts,
} from "../../lib/api/tts";
import { Icon } from "../icons";
import type { UserInput } from "../../lib/protocol/v2/UserInput";
import "./message-actions.css";

export type MessageActionsProps = {
  text: string;
  messageId?: string;
  threadId?: string | null;
  turnId?: string | null;
  turnsFromEnd?: number;
  userPromptText?: string;
  userPromptInputs?: UserInput[];
  busy?: boolean;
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
  onForkThread?(lastTurnId?: string | null): void | Promise<void>;
};

/** How long the copy button keeps its confirmation icon before reverting. */
const COPY_FEEDBACK_MS = 1200;
const ERROR_FEEDBACK_MS = 4000;
const VOTE_CACHE_MAX_ENTRIES = 500;
const VIEWPORT_MARGIN = 8;
const PANEL_GAP = 6;
const MENU_ITEM_SELECTOR = '[role="menuitem"]:not(:disabled)';

const voteCache = new Map<string, "up" | "down">();
const voteCacheSeq = new Map<string, number>();

function bumpVoteCacheSeq(key: string): number {
  const next = (voteCacheSeq.get(key) ?? 0) + 1;
  voteCacheSeq.set(key, next);
  if (voteCacheSeq.size > VOTE_CACHE_MAX_ENTRIES * 2) {
    const oldest = voteCacheSeq.keys().next().value;
    if (oldest !== undefined) voteCacheSeq.delete(oldest);
  }
  return next;
}

function setCachedVote(key: string, value: "up" | "down"): void {
  if (voteCache.has(key)) {
    voteCache.delete(key);
  }
  voteCache.set(key, value);
  if (voteCache.size > VOTE_CACHE_MAX_ENTRIES) {
    const oldest = voteCache.keys().next().value;
    if (oldest !== undefined) {
      voteCache.delete(oldest);
    }
  }
}

function menuItemsIn(node: HTMLElement | null): HTMLElement[] {
  return Array.from(node?.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR) ?? []);
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message;
  if (typeof err === "string" && err.trim()) return err;
  if (typeof err === "object" && err !== null && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim()) return msg;
  }
  return "Failed to send feedback.";
}

function computeAnchoredPosition(
  trigger: HTMLElement | null,
  panel: HTMLElement | null,
): { top: number; left: number } {
  if (!trigger) return { top: VIEWPORT_MARGIN, left: VIEWPORT_MARGIN };
  const tr = trigger.getBoundingClientRect();
  const width = panel?.offsetWidth || 220;
  const height = panel?.offsetHeight || 180;
  const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN);
  const left = Math.min(Math.max(VIEWPORT_MARGIN, tr.left), maxLeft);
  const spaceBelow = window.innerHeight - tr.bottom - PANEL_GAP - VIEWPORT_MARGIN;
  const spaceAbove = tr.top - PANEL_GAP - VIEWPORT_MARGIN;

  let top: number;
  if (spaceBelow >= height || spaceBelow >= spaceAbove) {
    top = Math.min(
      tr.bottom + PANEL_GAP,
      Math.max(VIEWPORT_MARGIN, window.innerHeight - height - VIEWPORT_MARGIN),
    );
  } else {
    top = Math.max(VIEWPORT_MARGIN, tr.top - height - PANEL_GAP);
  }
  return { top, left };
}

/**
 * The row of actions under a finished agent answer: Copy, Good/Bad response
 * (with feedback upload), Read aloud (Web Speech TTS), and More actions menu
 * (Retry, Edit & resend, Fork, 2-step Rollback, and detailed feedback popover).
 */
export function MessageActions({
  text,
  messageId,
  threadId = null,
  turnId = null,
  turnsFromEnd,
  userPromptText,
  userPromptInputs,
  busy = false,
  onRetryTurn,
  onEditTurn,
  onRollbackTurn,
  onForkThread,
}: MessageActionsProps): ReactElement {
  const voteCacheKey = threadId && turnId ? `${threadId}:${turnId}` : null;
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [vote, setVote] = useState<"up" | "down" | null>(() =>
    voteCacheKey ? (voteCache.get(voteCacheKey) ?? null) : null,
  );
  const [voteError, setVoteError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuInitialFocus, setMenuInitialFocus] = useState<"first" | "last">("first");
  const [confirmingRollback, setConfirmingRollback] = useState(false);
  const [menuPos, setMenuPos] = useState({ top: VIEWPORT_MARGIN, left: VIEWPORT_MARGIN });

  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackPos, setFeedbackPos] = useState({ top: VIEWPORT_MARGIN, left: VIEWPORT_MARGIN });
  const [reason, setReason] = useState("");
  const [includeLogs, setIncludeLogs] = useState(false);
  const [feedbackSending, setFeedbackSending] = useState(false);
  const [feedbackSent, setFeedbackSent] = useState(false);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);

  const menuId = useId();
  const feedbackId = useId();

  const copyTimer = useRef<number | null>(null);
  const copyErrorTimer = useRef<number | null>(null);
  const voteErrorTimer = useRef<number | null>(null);
  const copySeqRef = useRef(0);
  const voteSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const feedbackRef = useRef<HTMLDivElement | null>(null);
  const feedbackInputRef = useRef<HTMLTextAreaElement | null>(null);
  const feedbackCancelRef = useRef<HTMLButtonElement | null>(null);
  const feedbackSendingRef = useRef(false);
  const feedbackSeqRef = useRef(0);
  const rollbackTriggerRef = useRef<HTMLButtonElement | null>(null);
  const confirmRollbackRef = useRef<HTMLButtonElement | null>(null);
  const rollbackTransitionRef = useRef<"to-confirm" | "to-normal" | null>(null);

  const utteranceKey = `${threadId ?? ""}:${messageId || (turnId ? `turn:${turnId}` : text.slice(0, 64))}`;
  const activeSpeakingId = useSyncExternalStore(subscribeTts, getSpeakingId);
  const ttsError = useSyncExternalStore(subscribeTts, getTtsError);
  const speaking = activeSpeakingId === utteranceKey;
  const visibleTtsError = ttsError?.id === utteranceKey ? ttsError.message : null;
  const ttsSupported = isTtsSupported();
  const speakableText = useMemo(() => stripMarkdownForSpeech(text), [text]);
  const readAloudDisabled = !speaking && (!ttsSupported || !speakableText);

  const utteranceKeyRef = useRef(utteranceKey);
  utteranceKeyRef.current = utteranceKey;

  const hasPromptContent = Boolean(
    userPromptText?.trim() ||
      userPromptInputs?.some((part) => part.type !== "text" || part.text.trim().length > 0),
  );
  const canRetry = Boolean(
    turnId && turnsFromEnd && turnsFromEnd >= 1 && hasPromptContent && onRetryTurn && !busy,
  );
  const canEdit = Boolean(
    turnId && turnsFromEnd && turnsFromEnd >= 1 && hasPromptContent && onEditTurn && !busy,
  );
  const canFork = Boolean(onForkThread && !busy);
  const canRollback = Boolean(
    turnId && turnsFromEnd && turnsFromEnd >= 1 && onRollbackTurn && !busy,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimer.current !== null) {
        window.clearTimeout(copyTimer.current);
      }
      if (copyErrorTimer.current !== null) {
        window.clearTimeout(copyErrorTimer.current);
      }
      if (voteErrorTimer.current !== null) {
        window.clearTimeout(voteErrorTimer.current);
      }
      stopSpeaking(utteranceKeyRef.current);
    };
  }, []);

  // Stop speech and clear errors belonging to an old utteranceKey when identity changes.
  const prevUtteranceKeyRef = useRef(utteranceKey);
  useEffect(() => {
    const prevKey = prevUtteranceKeyRef.current;
    if (prevKey !== utteranceKey) {
      prevUtteranceKeyRef.current = utteranceKey;
      stopSpeaking(prevKey);
    }
  }, [utteranceKey]);

  // Reset message-scoped UI state when switching to a different thread, message, or turn.
  const prevContextRef = useRef({ threadId, messageId, voteCacheKey });
  useEffect(() => {
    const prev = prevContextRef.current;
    if (
      prev.threadId === threadId &&
      prev.messageId === messageId &&
      prev.voteCacheKey === voteCacheKey
    ) {
      return;
    }
    prevContextRef.current = { threadId, messageId, voteCacheKey };
    if (copyTimer.current !== null) {
      window.clearTimeout(copyTimer.current);
      copyTimer.current = null;
    }
    if (copyErrorTimer.current !== null) {
      window.clearTimeout(copyErrorTimer.current);
      copyErrorTimer.current = null;
    }
    if (voteErrorTimer.current !== null) {
      window.clearTimeout(voteErrorTimer.current);
      voteErrorTimer.current = null;
    }
    copySeqRef.current += 1;
    voteSeqRef.current += 1;
    feedbackSeqRef.current += 1;
    feedbackSendingRef.current = false;
    rollbackTransitionRef.current = null;
    setCopied(false);
    setCopyError(null);
    setVote(voteCacheKey ? (voteCache.get(voteCacheKey) ?? null) : null);
    setVoteError(null);
    setMenuOpen(false);
    setConfirmingRollback(false);
    setFeedbackOpen(false);
    setReason("");
    setIncludeLogs(false);
    setFeedbackSending(false);
    setFeedbackSent(false);
    setFeedbackError(null);
  }, [threadId, messageId, voteCacheKey]);

  // Reset inline rollback confirmation whenever the menu closes, target changes, or rollback becomes unavailable.
  const prevRollbackTargetRef = useRef({ turnId, turnsFromEnd });
  useEffect(() => {
    const targetChanged =
      prevRollbackTargetRef.current.turnId !== turnId ||
      prevRollbackTargetRef.current.turnsFromEnd !== turnsFromEnd;
    prevRollbackTargetRef.current = { turnId, turnsFromEnd };
    if (!menuOpen || !canRollback || targetChanged) {
      rollbackTransitionRef.current = null;
      setConfirmingRollback(false);
    }
  }, [menuOpen, canRollback, turnId, turnsFromEnd]);

  const closeMenu = useCallback((restoreFocus: boolean) => {
    setMenuOpen(false);
    setConfirmingRollback(false);
    rollbackTransitionRef.current = null;
    if (restoreFocus) {
      moreTriggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const closeFeedback = useCallback((restoreFocus: boolean) => {
    feedbackSeqRef.current += 1;
    feedbackSendingRef.current = false;
    setFeedbackSending(false);
    setFeedbackOpen(false);
    if (restoreFocus) {
      moreTriggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const updateMenuPosition = useCallback(() => {
    const next = computeAnchoredPosition(moreTriggerRef.current, menuRef.current);
    setMenuPos((prev) => (prev.top === next.top && prev.left === next.left ? prev : next));
  }, []);

  const updateFeedbackPosition = useCallback(() => {
    const next = computeAnchoredPosition(moreTriggerRef.current, feedbackRef.current);
    setFeedbackPos((prev) => (prev.top === next.top && prev.left === next.left ? prev : next));
  }, []);

  useLayoutEffect(() => {
    if (!menuOpen) return;
    updateMenuPosition();
  }, [menuOpen, confirmingRollback, updateMenuPosition]);

  useLayoutEffect(() => {
    if (!feedbackOpen) return;
    updateFeedbackPosition();
  }, [feedbackOpen, feedbackSent, feedbackError, updateFeedbackPosition]);

  // Focus first/last item when the menu opens.
  useEffect(() => {
    if (!menuOpen) return;
    const items = menuItemsIn(menuRef.current);
    if (items.length === 0) {
      menuRef.current?.focus({ preventScroll: true });
      return;
    }
    const target = menuInitialFocus === "last" ? items[items.length - 1] : items[0];
    target?.focus({ preventScroll: true });
  }, [menuOpen, menuInitialFocus]);

  // Keep focus inside the menu when toggling between Rollback turn and Confirm/Cancel.
  useEffect(() => {
    if (!menuOpen) return;
    if (rollbackTransitionRef.current === "to-confirm" && confirmingRollback) {
      rollbackTransitionRef.current = null;
      confirmRollbackRef.current?.focus({ preventScroll: true });
    } else if (rollbackTransitionRef.current === "to-normal" && !confirmingRollback) {
      rollbackTransitionRef.current = null;
      rollbackTriggerRef.current?.focus({ preventScroll: true });
    }
  }, [menuOpen, confirmingRollback]);

  // Focus the textarea when the feedback dialog opens.
  useEffect(() => {
    if (!feedbackOpen) return;
    feedbackInputRef.current?.focus({ preventScroll: true });
  }, [feedbackOpen]);

  // Ensure focus stays inside the feedback dialog if submitting/sent disables the active control.
  useEffect(() => {
    if (!feedbackOpen || (!feedbackSending && !feedbackSent)) return;
    const active = document.activeElement;
    if (!active || active === document.body || !feedbackRef.current?.contains(active)) {
      feedbackCancelRef.current?.focus({ preventScroll: true });
    }
  }, [feedbackOpen, feedbackSending, feedbackSent]);

  // Dismiss menu on outside pointerdown or Escape; keep position synced on resize/scroll.
  useEffect(() => {
    if (!menuOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (menuRef.current?.contains(target)) return;
      if (moreTriggerRef.current?.contains(target)) return;
      closeMenu(false);
    };

    const handleDocKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector("dialog[open], [aria-modal='true']") !== null) return;
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleDocKeyDown, true);
    window.addEventListener("resize", updateMenuPosition);
    window.addEventListener("scroll", updateMenuPosition, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleDocKeyDown, true);
      window.removeEventListener("resize", updateMenuPosition);
      window.removeEventListener("scroll", updateMenuPosition, true);
    };
  }, [menuOpen, closeMenu, updateMenuPosition]);

  // Dismiss feedback popover on outside pointerdown or Escape; keep position synced.
  useEffect(() => {
    if (!feedbackOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (feedbackRef.current?.contains(target)) return;
      if (moreTriggerRef.current?.contains(target)) return;
      closeFeedback(false);
    };

    const handleDocKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector("dialog[open], [aria-modal='true']") !== null) return;
      event.preventDefault();
      event.stopPropagation();
      closeFeedback(true);
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleDocKeyDown, true);
    window.addEventListener("resize", updateFeedbackPosition);
    window.addEventListener("scroll", updateFeedbackPosition, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleDocKeyDown, true);
      window.removeEventListener("resize", updateFeedbackPosition);
      window.removeEventListener("scroll", updateFeedbackPosition, true);
    };
  }, [feedbackOpen, closeFeedback, updateFeedbackPosition]);

  function openMenu(focusTarget: "first" | "last"): void {
    setFeedbackOpen(false);
    setConfirmingRollback(false);
    rollbackTransitionRef.current = null;
    setMenuInitialFocus(focusTarget);
    setMenuOpen(true);
  }

  function openFeedbackDialog(): void {
    feedbackSeqRef.current += 1;
    feedbackSendingRef.current = false;
    setMenuOpen(false);
    setConfirmingRollback(false);
    rollbackTransitionRef.current = null;
    setReason("");
    setIncludeLogs(false);
    setFeedbackSending(false);
    setFeedbackSent(false);
    setFeedbackError(null);
    setFeedbackOpen(true);
  }

  function showBriefCopyError(message: string): void {
    setCopied(false);
    setCopyError(message);
    if (copyErrorTimer.current !== null) {
      window.clearTimeout(copyErrorTimer.current);
    }
    copyErrorTimer.current = window.setTimeout(() => {
      copyErrorTimer.current = null;
      if (mountedRef.current) {
        setCopyError(null);
      }
    }, ERROR_FEEDBACK_MS);
  }

  function showBriefVoteError(message: string): void {
    setVoteError(message);
    if (voteErrorTimer.current !== null) {
      window.clearTimeout(voteErrorTimer.current);
    }
    voteErrorTimer.current = window.setTimeout(() => {
      voteErrorTimer.current = null;
      if (mountedRef.current) {
        setVoteError(null);
      }
    }, ERROR_FEEDBACK_MS);
  }

  function handleCopy(): void {
    const seq = ++copySeqRef.current;
    if (copyErrorTimer.current !== null) {
      window.clearTimeout(copyErrorTimer.current);
      copyErrorTimer.current = null;
    }
    setCopyError(null);

    try {
      const clipboard = navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== "function") {
        showBriefCopyError("Clipboard unavailable.");
        return;
      }

      void clipboard.writeText(text).then(
        () => {
          if (!mountedRef.current || copySeqRef.current !== seq) return;
          setCopyError(null);
          setCopied(true);
          if (copyTimer.current !== null) {
            window.clearTimeout(copyTimer.current);
          }
          copyTimer.current = window.setTimeout(() => {
            copyTimer.current = null;
            if (mountedRef.current) {
              setCopied(false);
            }
          }, COPY_FEEDBACK_MS);
        },
        () => {
          if (!mountedRef.current || copySeqRef.current !== seq) return;
          showBriefCopyError("Failed to copy to clipboard.");
        },
      );
    } catch {
      showBriefCopyError("Failed to copy to clipboard.");
    }
  }

  function handleVote(target: "up" | "down"): void {
    const prevVote = vote;
    const nextVote = vote === target ? null : target;
    const seq = ++voteSeqRef.current;
    const keyAtRequest = voteCacheKey;

    if (voteErrorTimer.current !== null) {
      window.clearTimeout(voteErrorTimer.current);
      voteErrorTimer.current = null;
    }
    setVoteError(null);
    setVote(nextVote);
    const cacheSeq = keyAtRequest ? bumpVoteCacheSeq(keyAtRequest) : 0;
    if (keyAtRequest) {
      if (nextVote === null) {
        voteCache.delete(keyAtRequest);
      } else {
        setCachedVote(keyAtRequest, nextVote);
      }
    }
    if (nextVote === null) return;

    const revert = (err: unknown) => {
      if (keyAtRequest && voteCacheSeq.get(keyAtRequest) === cacheSeq) {
        bumpVoteCacheSeq(keyAtRequest);
        if (prevVote === null) {
          voteCache.delete(keyAtRequest);
        } else {
          setCachedVote(keyAtRequest, prevVote);
        }
      }
      if (!mountedRef.current || voteSeqRef.current !== seq) return;
      setVote(prevVote);
      showBriefVoteError(formatErrorMessage(err));
    };

    try {
      void uploadFeedback({
        classification: nextVote === "up" ? "good_response" : "bad_response",
        threadId: threadId ?? null,
        includeLogs: false,
        tags: turnId ? { turn_id: turnId } : null,
      }).catch(revert);
    } catch (err) {
      revert(err);
    }
  }

  function handleReadAloud(): void {
    if (speaking) {
      stopSpeaking(utteranceKey);
      return;
    }
    clearTtsError(utteranceKey);
    speakText(utteranceKey, text, threadId);
  }

  function handleMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (event.key === "Tab") {
      closeMenu(true);
      return;
    }

    const items = menuItemsIn(menuRef.current);
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLElement);

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (current < 0) {
        items[event.key === "ArrowUp" ? items.length - 1 : 0]?.focus({ preventScroll: true });
        return;
      }
      const delta = event.key === "ArrowDown" ? 1 : -1;
      items[(current + delta + items.length) % items.length]?.focus({ preventScroll: true });
      return;
    }

    if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus({ preventScroll: true });
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus({ preventScroll: true });
    }
  }

  async function handleSubmitFeedback(): Promise<void> {
    if (feedbackSendingRef.current || feedbackSending || feedbackSent) return;
    feedbackSendingRef.current = true;
    feedbackSeqRef.current += 1;
    const seq = feedbackSeqRef.current;

    const active = document.activeElement;
    if (
      active &&
      feedbackRef.current?.contains(active) &&
      active !== feedbackCancelRef.current
    ) {
      feedbackCancelRef.current?.focus({ preventScroll: true });
    }

    setFeedbackSending(true);
    setFeedbackError(null);
    try {
      const classification =
        vote === "up" ? "good_response" : vote === "down" ? "bad_response" : "other";
      await uploadFeedback({
        classification,
        reason: reason.trim() || null,
        threadId: threadId ?? null,
        includeLogs,
        tags: turnId ? { turn_id: turnId } : null,
      });
      if (!mountedRef.current || feedbackSeqRef.current !== seq) return;
      feedbackSendingRef.current = false;
      setFeedbackSent(true);
      setFeedbackSending(false);
    } catch (err) {
      if (!mountedRef.current || feedbackSeqRef.current !== seq) return;
      feedbackSendingRef.current = false;
      setFeedbackError(formatErrorMessage(err));
      setFeedbackSending(false);
    }
  }

  return (
    <div className="message-actions" role="group" aria-label="Message actions">
      <button
        type="button"
        className={`message-actions__button${copied ? " message-actions__button--copied" : ""}`}
        aria-label="Copy"
        title="Copy"
        onClick={handleCopy}
      >
        <Icon name={copied ? "check" : "copy"} size={15} />
      </button>

      <button
        type="button"
        className="message-actions__button"
        aria-label="Good response"
        aria-pressed={vote === "up"}
        title="Good response"
        onClick={() => handleVote("up")}
      >
        <Icon name="thumb-up" size={15} />
      </button>

      <button
        type="button"
        className="message-actions__button"
        aria-label="Bad response"
        aria-pressed={vote === "down"}
        title="Bad response"
        onClick={() => handleVote("down")}
      >
        <Icon name="thumb-down" size={15} />
      </button>

      <button
        type="button"
        className="message-actions__button"
        aria-label={speaking ? "Stop reading" : "Read aloud"}
        aria-pressed={speaking}
        title={speaking ? "Stop reading" : "Read aloud"}
        disabled={readAloudDisabled}
        onClick={handleReadAloud}
      >
        <Icon name={speaking ? "stop" : "speaker"} size={15} />
      </button>

      <div className="message-actions__wrap">
        <button
          ref={moreTriggerRef}
          type="button"
          className="message-actions__button"
          aria-label="More actions"
          title="More actions"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? menuId : undefined}
          onClick={() => {
            if (menuOpen) {
              closeMenu(false);
            } else {
              openMenu("first");
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              openMenu("first");
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              openMenu("last");
            }
          }}
        >
          <Icon name="more" size={15} />
        </button>

        {menuOpen ? (
          <div
            ref={menuRef}
            id={menuId}
            className="message-actions__menu"
            role="menu"
            aria-label="Message options"
            tabIndex={-1}
            style={{ top: menuPos.top, left: menuPos.left }}
            onKeyDown={handleMenuKeyDown}
          >
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="message-actions__menu-item"
              disabled={!canRetry}
              onClick={() => {
                if (!canRetry || !turnId || !turnsFromEnd || !hasPromptContent || !onRetryTurn) return;
                const promptText = userPromptText ?? "";
                const promptInputs =
                  userPromptInputs && userPromptInputs.length > 0 ? userPromptInputs : undefined;
                closeMenu(false);
                void Promise.resolve(
                  onRetryTurn({
                    turnId,
                    turnsFromEnd,
                    promptText,
                    ...(promptInputs ? { promptInputs } : {}),
                  }),
                ).catch(() => undefined);
              }}
            >
              <Icon name="refresh" size={14} />
              <span>Retry turn</span>
            </button>

            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="message-actions__menu-item"
              disabled={!canEdit}
              onClick={() => {
                if (!canEdit || !turnId || !turnsFromEnd || !hasPromptContent || !onEditTurn) return;
                const promptText = userPromptText ?? "";
                const promptInputs =
                  userPromptInputs && userPromptInputs.length > 0 ? userPromptInputs : undefined;
                closeMenu(false);
                void Promise.resolve(
                  onEditTurn({
                    turnId,
                    turnsFromEnd,
                    promptText,
                    ...(promptInputs ? { promptInputs } : {}),
                  }),
                ).catch(() => undefined);
              }}
            >
              <Icon name="new-chat" size={14} />
              <span>Edit &amp; resend</span>
            </button>

            {onForkThread ? (
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="message-actions__menu-item"
                disabled={!canFork}
                onClick={() => {
                  if (!canFork || !onForkThread) return;
                  closeMenu(false);
                  void Promise.resolve(onForkThread(turnId ?? null)).catch(() => undefined);
                }}
              >
                <Icon name="git-branch" size={14} />
                <span>Fork from chat</span>
              </button>
            ) : null}

            {confirmingRollback && canRollback && turnId && turnsFromEnd ? (
              <>
                <button
                  ref={confirmRollbackRef}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="message-actions__menu-item message-actions__menu-item--danger"
                  onClick={() => {
                    closeMenu(false);
                    void Promise.resolve(
                      onRollbackTurn?.({ turnId, turnsFromEnd }),
                    ).catch(() => undefined);
                  }}
                >
                  <Icon name="check" size={14} />
                  <span>
                    Confirm rollback ({turnsFromEnd} {turnsFromEnd === 1 ? "turn" : "turns"})
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="message-actions__menu-item"
                  onClick={() => {
                    rollbackTransitionRef.current = "to-normal";
                    setConfirmingRollback(false);
                  }}
                >
                  <Icon name="x" size={14} />
                  <span>Cancel rollback</span>
                </button>
              </>
            ) : (
              <button
                ref={rollbackTriggerRef}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="message-actions__menu-item"
                disabled={!canRollback}
                onClick={() => {
                  if (!canRollback) return;
                  rollbackTransitionRef.current = "to-confirm";
                  setConfirmingRollback(true);
                }}
              >
                <Icon name="history-cycle" size={14} />
                <span>Rollback turn</span>
              </button>
            )}

            <div className="message-actions__menu-sep" role="separator" />

            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="message-actions__menu-item"
              onClick={openFeedbackDialog}
            >
              <Icon name="chat" size={14} />
              <span>Send detailed feedback…</span>
            </button>
          </div>
        ) : null}

        {feedbackOpen ? (
          <div
            ref={feedbackRef}
            id={feedbackId}
            className="message-actions__feedback"
            role="dialog"
            aria-label="Send feedback"
            tabIndex={-1}
            style={{ top: feedbackPos.top, left: feedbackPos.left }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                closeFeedback(true);
              }
            }}
          >
            <div className="message-actions__feedback-header">
              <span className="message-actions__feedback-title">Send feedback</span>
              <button
                type="button"
                className="message-actions__feedback-close"
                aria-label="Close"
                title="Close"
                onClick={() => closeFeedback(true)}
              >
                <Icon name="x" size={14} />
              </button>
            </div>

            <textarea
              ref={feedbackInputRef}
              className="message-actions__feedback-input"
              aria-label="Feedback details"
              placeholder="What worked or went wrong?"
              rows={3}
              value={reason}
              disabled={feedbackSending || feedbackSent}
              onChange={(event) => {
                setReason(event.target.value);
                if (feedbackError) setFeedbackError(null);
              }}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                  event.preventDefault();
                  void handleSubmitFeedback();
                }
              }}
            />

            <label className="message-actions__feedback-check">
              <input
                type="checkbox"
                checked={includeLogs}
                disabled={feedbackSending || feedbackSent}
                onChange={(event) => setIncludeLogs(event.target.checked)}
              />
              <span>Include session logs</span>
            </label>

            {feedbackSent ? (
              <div className="message-actions__feedback-status" role="status">
                Feedback sent
              </div>
            ) : null}

            {feedbackError ? (
              <div className="message-actions__feedback-error" role="alert">
                {feedbackError}
              </div>
            ) : null}

            <div className="message-actions__feedback-actions">
              <button
                ref={feedbackCancelRef}
                type="button"
                className="message-actions__feedback-btn"
                onClick={() => closeFeedback(true)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="message-actions__feedback-btn message-actions__feedback-btn--primary"
                disabled={feedbackSending || feedbackSent}
                onClick={() => void handleSubmitFeedback()}
              >
                {feedbackSending ? "Sending…" : "Send feedback"}
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {visibleTtsError ? (
        <div className="message-actions__error" role="alert">
          {visibleTtsError}
        </div>
      ) : null}

      {voteError || copyError ? (
        <div className="message-actions__error" role="status" aria-live="polite">
          {voteError ?? copyError}
        </div>
      ) : null}

      <span className="visually-hidden" role="status" aria-live="polite">
        {copied ? "Copied to clipboard" : ""}
      </span>
    </div>
  );
}
