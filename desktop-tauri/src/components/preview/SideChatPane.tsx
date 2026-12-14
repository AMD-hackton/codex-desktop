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
  buildTurnInputs,
  pickOsFiles,
  type ComposerAttachment,
} from "../../lib/api/attachments";
import {
  createDictationController,
  isDictationSupported,
  type DictationController,
} from "../../lib/api/dictation";
import { reasoningEffortsFor } from "../../lib/api/models";
import { compactThread, updateThreadSettings } from "../../lib/api/threads";
import { interruptTurn, startTurn } from "../../lib/api/turns";
import { formatTokens, validContextWindow } from "../../lib/format/tokens";
import type { Thread } from "../../lib/protocol/v2/Thread";
import { workspaceName } from "../../lib/workspaces";
import { store, type UiItem } from "../../store/appStore";
import { sideChatRegistry, type SideChatSession } from "../../store/sideChatStore";
import { TranscriptView } from "../Transcript";
import { AttachPopover } from "../composer/AttachPopover";
import { ComposerInput } from "../composer/ComposerInput";
import { ContextWindowMeter } from "../composer/ContextWindowMeter";
import { SlashCommandPalette, type SlashCommand } from "../composer/SlashCommandPalette";
import { Icon } from "../icons";
import { ModelPicker, type ModelOption } from "../panels/ModelPicker";
import { PermissionPicker } from "../panels/PermissionPicker";
import type { SettingsTabKey } from "../panels/SettingsTabs";
import "./side-chat.css";

export interface SideChatPaneProps {
  sessionId: string;
  initialThreadId?: string | null;
  initialCwd: string;
  active: boolean;
  connected: boolean;
  onTitleChange(title: string): void;
  onPromoteToMain(threadId: string): void;
  onOpenSettings(tab?: SettingsTabKey): void;
}

const EMPTY_ITEMS: UiItem[] = [];
const EMPTY_DURATIONS: Record<string, number> = {};

const SIDE_SLASH_COMMANDS: SlashCommand[] = [
  { name: "new", description: "Start a new side chat", category: "Session" },
  {
    name: "compact",
    description: "Summarize this side chat to free up context",
    category: "Session",
  },
  { name: "model", description: "Pick the model and reasoning effort", category: "Settings" },
  { name: "approvals", description: "Change what the agent may run", category: "Settings" },
  { name: "status", description: "Show workspace, engine and usage", category: "Settings" },
];

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function firstLine(text: string | null | undefined): string {
  const value = typeof text === "string" ? text : "";
  const line = value.trim().split(/\r?\n/, 1)[0] ?? "";
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

function threadOptionLabel(thread: Thread, fallback = "Untitled thread"): string {
  const name = thread.name?.trim();
  if (name) return name;
  return firstLine(thread.preview) || fallback;
}

function attachmentDedupKey(attachment: ComposerAttachment): string | null {
  switch (attachment.source.type) {
    case "localImage":
      return `localImage:${attachment.source.path}`;
    case "mention":
      return `mention:${attachment.source.path}`;
    default:
      return null;
  }
}

export function SideChatPane({
  sessionId,
  initialThreadId = null,
  initialCwd,
  active,
  connected,
  onTitleChange,
  onPromoteToMain,
  onOpenSettings,
}: SideChatPaneProps): ReactElement {
  useSyncExternalStore(store.subscribe, store.getSnapshot);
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
  const usage = session?.usage ?? null;
  const model = session?.model ?? null;
  const effort = session?.effort ?? null;
  const permissionProfile = session?.permissionProfile ?? null;
  const errorText = session?.errorText ?? "";

  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);

  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const attachmentsRef = useRef<ComposerAttachment[]>([]);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const attachButtonRef = useRef<HTMLButtonElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [dictating, setDictating] = useState(false);
  const [dictationInterim, setDictationInterim] = useState("");
  const [dictationError, setDictationError] = useState<string | null>(null);
  const dictationRef = useRef<DictationController | null>(null);

  const [compacting, setCompacting] = useState(false);
  const compactInFlight = useRef(false);
  const compactTurnSeen = useRef(false);
  const compactionsAtStart = useRef(0);
  const compactingThread = useRef<string | null>(null);

  const mountedRef = useRef(true);
  const sessionIdRef = useRef(sessionId);
  const threadIdRef = useRef(threadId);
  const bootedRef = useRef<Set<string>>(new Set());
  const inFlight = useRef(false);
  const sendSeqRef = useRef(0);
  const modelSelectSeqRef = useRef(0);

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
    sendSeqRef.current += 1;
    inFlight.current = false;
    setSending(false);
    dictationRef.current?.abort();
    dictationRef.current = null;
    setDictating(false);
    setDictationInterim("");
    setDictationError(null);
    attachmentsRef.current = [];
    setAttachments([]);
    setAttachMenuOpen(false);
  }, [sessionId, threadId]);

  // Close popovers and stop dictation when the pane becomes hidden.
  useEffect(() => {
    if (active) return;
    setAttachMenuOpen(false);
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
  const running = turnStatus === "inProgress";
  const workspaceRoot = sessionCwd.trim() ? sessionCwd.trim() : null;
  const workspaceLabel = workspaceName(sessionCwd);
  const slashListId = `side-slash-${sessionId}`;
  const paletteOpen = !composerDisabled && !sending && /^\/[^\s]*$/.test(text);

  const compactionCount = items.filter((item) => item.type === "contextCompaction").length;
  const provider = store.provider;
  const activeModelId = provider ? (model ?? provider.model ?? null) : null;
  const matchedRouterModel =
    provider && store.routerModels.length > 0 && activeModelId
      ? store.routerModels.find((m) => m.id === activeModelId)
      : undefined;
  const providerWindow = provider
    ? provider.contextFromEnv
      ? validContextWindow(provider.contextLength)
      : store.routerModels.length > 0
        ? validContextWindow(matchedRouterModel?.contextLength)
        : validContextWindow(provider.contextLength)
    : null;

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
  const efforts = selectedOpenAiModel ? reasoningEffortsFor(selectedOpenAiModel) : [];
  const pinnedModelId = model ?? provider?.model ?? "default";
  const routerOptions: ModelOption[] = useMemo(
    () =>
      store.routerModels.map((entry) => {
        const ctx = validContextWindow(entry.contextLength);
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

  const profileOptions = store.permissionProfiles
    .filter((profile) => profile.allowed)
    .map((profile) => ({
      id: profile.id,
      label: profile.id,
      description: profile.description ?? undefined,
    }));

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
  };

  const removeAttachment = (id: string) => {
    const next = attachmentsRef.current.filter((item) => item.id !== id);
    attachmentsRef.current = next;
    setAttachments(next);
  };

  const handlePickFromComputer = async () => {
    const originSessionId = sessionIdRef.current;
    const originThreadId = threadIdRef.current;
    setAttachMenuOpen(false);
    const picked = await pickOsFiles();
    if (
      !mountedRef.current ||
      sessionIdRef.current !== originSessionId ||
      threadIdRef.current !== originThreadId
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
    try {
      addAttachments([attachmentFromPath(path, workspaceRoot)]);
    } catch (err) {
      sideChatRegistry.pushError(sessionIdRef.current, errorMessage(err));
    }
  };

  const handleBrowserFiles = async (files: File[]) => {
    if (files.length === 0) return;
    const originSessionId = sessionIdRef.current;
    const originThreadId = threadIdRef.current;
    const built: ComposerAttachment[] = [];
    for (const file of files) {
      try {
        const attachment = await attachmentFromBrowserFile(file);
        if (
          !mountedRef.current ||
          sessionIdRef.current !== originSessionId ||
          threadIdRef.current !== originThreadId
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
      threadIdRef.current !== originThreadId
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

    setDictationError(null);
    if (!isDictationSupported()) {
      setDictationError("Speech dictation is not supported in this browser.");
      return;
    }

    dictationRef.current?.abort();
    const controller = createDictationController({
      onFinal(segment) {
        if (!mountedRef.current) return;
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
    if (!activeThreadId || composerDisabled || compacting || compactInFlight.current) return;
    if (running) {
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
    setCompacting(true);
    try {
      await compactThread({ threadId: activeThreadId });
    } catch (err) {
      if (mountedRef.current && sessionIdRef.current === originSessionId) {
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
    if (!connected || loading) return;
    if (running) {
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

  const selectModel = async (id: string) => {
    const originSessionId = sessionIdRef.current;
    const activeThreadId = threadIdRef.current;
    if (!activeThreadId || !connected) return;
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
      }
    } catch (err) {
      if (
        mountedRef.current &&
        seq === modelSelectSeqRef.current &&
        sessionIdRef.current === originSessionId
      ) {
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
    }
  };

  const selectEffort = async (next: string | null) => {
    const originSessionId = sessionIdRef.current;
    const activeThreadId = threadIdRef.current;
    if (!activeThreadId || !connected || store.provider) return;
    try {
      await updateThreadSettings({ threadId: activeThreadId, effort: next });
      if (
        mountedRef.current &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        sideChatRegistry.setThreadMeta(originSessionId, { effort: next });
      }
    } catch (err) {
      if (mountedRef.current && sessionIdRef.current === originSessionId) {
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
    }
  };

  const selectPermission = async (id: string) => {
    const originSessionId = sessionIdRef.current;
    const activeThreadId = threadIdRef.current;
    if (!activeThreadId || !connected) return;
    try {
      await updateThreadSettings({ threadId: activeThreadId, permissions: id });
      if (
        mountedRef.current &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        sideChatRegistry.setThreadMeta(originSessionId, { permissionProfile: id });
      }
    } catch (err) {
      if (mountedRef.current && sessionIdRef.current === originSessionId) {
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
    }
  };

  const send = async () => {
    const value = text.trim();
    const sentAttachments = attachmentsRef.current;
    const activeThreadId = threadIdRef.current;
    const originSessionId = sessionIdRef.current;
    if (
      (!value && sentAttachments.length === 0) ||
      composerDisabled ||
      inFlight.current ||
      !activeThreadId
    ) {
      return;
    }

    const input = buildTurnInputs(text, sentAttachments);
    if (input.length === 0) return;

    if (dictating) {
      dictationRef.current?.stop();
    }
    setAttachMenuOpen(false);

    const seq = ++sendSeqRef.current;
    inFlight.current = true;
    setSending(true);
    try {
      await startTurn({ threadId: activeThreadId, input });
      if (
        mountedRef.current &&
        seq === sendSeqRef.current &&
        sessionIdRef.current === originSessionId &&
        threadIdRef.current === activeThreadId
      ) {
        setText((current) => (current.trim() === value ? "" : current));
        if (sentAttachments.length > 0) {
          const sentIds = new Set(sentAttachments.map((item) => item.id));
          const remaining = attachmentsRef.current.filter((item) => !sentIds.has(item.id));
          attachmentsRef.current = remaining;
          setAttachments(remaining);
        }
      }
    } catch (err) {
      if (
        mountedRef.current &&
        seq === sendSeqRef.current &&
        sessionIdRef.current === originSessionId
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

  const stop = async () => {
    const activeThreadId = threadIdRef.current;
    const currentTurnId = activeTurnId;
    const originSessionId = sessionIdRef.current;
    if (!activeThreadId || !currentTurnId) return;
    try {
      await interruptTurn({ threadId: activeThreadId, turnId: currentTurnId });
    } catch (err) {
      if (mountedRef.current && sessionIdRef.current === originSessionId) {
        sideChatRegistry.pushError(originSessionId, errorMessage(err));
      }
    }
  };

  const handleSlashCommand = (command: SlashCommand) => {
    setText("");
    switch (command.name) {
      case "new":
        void handleNewSideChat();
        break;
      case "compact":
        void compact();
        break;
      case "model":
        onOpenSettings("model");
        break;
      case "approvals":
        onOpenSettings("permissions");
        break;
      case "status":
        onOpenSettings("general");
        break;
      default:
        break;
    }
  };

  return (
    <section className="side-chat" aria-label="Side chat">
      <header className="side-chat__header">
        <div className="side-chat__identity">
          <span className="side-chat__icon" aria-hidden="true">
            <Icon name="chat" size={15} />
          </span>
          <select
            className="side-chat__select"
            aria-label="Side chat conversation"
            value={threadId ?? ""}
            disabled={!connected || loading}
            onChange={(event) => {
              const nextId = event.target.value;
              if (!nextId || nextId === threadId) return;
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
            disabled={!connected || Boolean(session?.loading) || running}
            onClick={() => void handleNewSideChat()}
          >
            <Icon name="new-chat" size={14} />
          </button>

          <button
            type="button"
            className="side-chat__btn"
            aria-label="Open in main chat"
            title="Open in main chat"
            disabled={!connected || !session?.threadId || Boolean(session?.loading)}
            onClick={() => {
              if (threadId) onPromoteToMain(threadId);
            }}
          >
            <Icon name="external" size={14} />
          </button>
        </div>
      </header>

      {errorText ? (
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

      <div className="side-chat__transcript">
        <TranscriptView
          threadId={threadId}
          items={items}
          turnStatus={turnStatus}
          activeTurnId={activeTurnId}
          turnStartedAt={turnStartedAt}
          turnDurations={turnDurations}
          ready={connected && !loading}
          revision={sideRevision}
          workspaceName={workspaceLabel || null}
          emptyHeading="Ask anything in side chat"
          compact
        />
        {loading && items.length === 0 ? (
          <div className="side-chat__status" role="status" aria-live="polite">
            <span className="side-chat__status-spinner" aria-hidden="true" />
            <span>Starting side chat…</span>
          </div>
        ) : null}
      </div>

      <div className="side-chat__composer-slot">
        <div className="composer-stack">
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
          <SlashCommandPalette
            open={paletteOpen}
            query={text}
            commands={SIDE_SLASH_COMMANDS}
            listId={slashListId}
            onPick={handleSlashCommand}
            onClose={() => setText("")}
          />
          <ComposerInput
            value={text}
            onChange={setText}
            onSubmit={() => void send()}
            onStop={activeTurnId ? () => void stop() : undefined}
            disabled={composerDisabled}
            busy={sending}
            running={running}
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
              expanded: paletteOpen,
              controls: paletteOpen ? slashListId : undefined,
            }}
            placeholder={composerDisabled ? "Waiting for side chat…" : "Ask in side chat"}
            inputLabel="Side chat message input"
            sendLabel="Send side chat message"
            stopLabel="Stop side chat"
            attachLabel="Attach to side chat"
            dictateLabel="Dictate in side chat"
            stopDictateLabel="Stop side chat dictation"
            attachedListLabel="Side chat attached files"
            permissionSlot={
              <PermissionPicker
                profiles={profileOptions}
                selectedId={permissionProfile}
                onSelect={(id) => void selectPermission(id)}
                disabled={!connected || !threadId || loading}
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
                  threadId && usage && !composerDisabled && !sending && !running && !compacting,
                )}
                compactDisabledReason={
                  running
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
