import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  MAX_ATTACHMENTS,
  attachmentFromBrowserFile,
  attachmentFromPath,
  buildTurnInputs,
  pickOsFiles,
  type ComposerAttachment,
} from "../lib/api/attachments";
import {
  createDictationController,
  isDictationSupported,
  type DictationController,
} from "../lib/api/dictation";
import { compactThread } from "../lib/api/threads";
import { validContextWindow } from "../lib/format/tokens";
import { interruptTurn, startTurn } from "../lib/api/turns";
import { store } from "../store/appStore";
import { AttachPopover } from "./composer/AttachPopover";
import { ComposerInput } from "./composer/ComposerInput";
import { ContextWindowMeter } from "./composer/ContextWindowMeter";
import { SlashCommandPalette } from "./composer/SlashCommandPalette";
import type { SlashCommand } from "./composer/SlashCommandPalette";

/** Commands the shell can actually run; the palette never lists dead entries. */
const SLASH_COMMANDS: SlashCommand[] = [
  { name: "new", description: "Start a new chat", category: "Session" },
  { name: "model", description: "Pick the model and reasoning effort", category: "Settings" },
  { name: "approvals", description: "Change what the agent may run", category: "Settings" },
  { name: "compact", description: "Summarize the conversation to free up context", category: "Session" },
  { name: "status", description: "Show workspace, engine and usage", category: "Settings" },
];

/** Bridge to `App.tsx`, which owns thread and dialog state. */
function runSlashCommand(name: string): void {
  window.dispatchEvent(new CustomEvent("codex:command", { detail: { name } }));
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

export interface ComposerProps {
  /** Permission ("Approve for me") control, rendered on the composer's toolbar. */
  permissionSlot?: ReactNode;
  /** Model + effort control, rendered next to the send button. */
  modelSlot?: ReactNode;
  /** Context strip rendered above the box (this computer + project chip). */
  contextSlot?: ReactNode;
  /** True while a thread switch is in flight; the input stays disabled. */
  busy?: boolean;
}

export function Composer({
  permissionSlot,
  modelSlot,
  contextSlot,
  busy = false,
}: ComposerProps) {
  useSyncExternalStore(store.subscribe, store.getSnapshot);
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

  const seedNonce = store.composerSeed?.nonce ?? 0;
  const appliedSeed = useRef(seedNonce);
  useEffect(() => {
    if (seedNonce === appliedSeed.current) return;
    appliedSeed.current = seedNonce;
    setText(store.composerSeed?.text ?? "");
  }, [seedNonce]);

  // Cleanup attachments, popover, and dictation when switching threads.
  useEffect(() => {
    dictationRef.current?.abort();
    dictationRef.current = null;
    setDictating(false);
    setDictationInterim("");
    setDictationError(null);
    attachmentsRef.current = [];
    setAttachments([]);
    setAttachMenuOpen(false);
  }, [store.threadId]);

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

  // State updates are async; a ref makes the double-Enter guard airtight.
  const inFlight = useRef(false);

  const disabled = store.connection !== "ready" || !store.threadId;
  const running = store.turnStatus === "inProgress";
  const workspaceRoot = store.cwd.trim() ? store.cwd : null;

  // The palette owns the composer only while the draft is a bare command line.
  const paletteOpen = !disabled && !busy && !sending && /^\/[^\s]*$/.test(text);

  const [compacting, setCompacting] = useState(false);
  const compactInFlight = useRef(false);
  // `thread/compact/start` returns at once; the compaction itself then runs as
  // a turn, so keep the transient state until that turn ends (or a timeout).
  const compactTurnSeen = useRef(false);
  const compactionsAtStart = useRef(0);
  const compactionCount = store.items.filter((item) => item.type === "contextCompaction").length;
  const activeModelId = store.provider ? (store.model ?? store.provider.model ?? null) : null;
  const matchedRouterModel =
    store.provider && store.routerModels.length > 0 && activeModelId
      ? store.routerModels.find((m) => m.id === activeModelId)
      : undefined;
  const providerWindow = store.provider
    ? store.provider.contextFromEnv
      ? validContextWindow(store.provider.contextLength)
      : store.routerModels.length > 0
        ? validContextWindow(matchedRouterModel?.contextLength)
        : validContextWindow(store.provider.contextLength)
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
  };

  const removeAttachment = (id: string) => {
    const next = attachmentsRef.current.filter((item) => item.id !== id);
    attachmentsRef.current = next;
    setAttachments(next);
  };

  const handlePickFromComputer = async () => {
    const originThreadId = store.threadId;
    setAttachMenuOpen(false);
    const picked = await pickOsFiles();
    if (!mountedRef.current || store.threadId !== originThreadId) return;
    if (picked === null) {
      fileInputRef.current?.click();
      return;
    }
    const built: ComposerAttachment[] = [];
    for (const path of picked) {
      try {
        built.push(attachmentFromPath(path, workspaceRoot));
      } catch (err) {
        store.pushError(err instanceof Error ? err.message : String(err));
      }
    }
    addAttachments(built);
  };

  const handlePickWorkspaceFile = (path: string) => {
    setAttachMenuOpen(false);
    try {
      addAttachments([attachmentFromPath(path, workspaceRoot)]);
    } catch (err) {
      store.pushError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleBrowserFiles = async (files: File[]) => {
    if (files.length === 0) return;
    const originThreadId = store.threadId;
    const built: ComposerAttachment[] = [];
    for (const file of files) {
      try {
        const attachment = await attachmentFromBrowserFile(file);
        if (!mountedRef.current || store.threadId !== originThreadId) return;
        built.push(attachment);
      } catch (err) {
        if (!mountedRef.current || store.threadId !== originThreadId) return;
        store.pushError(err instanceof Error ? err.message : String(err));
      }
    }
    if (!mountedRef.current || store.threadId !== originThreadId) return;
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
        setDictationInterim(interim);
      },
      onStateChange(state) {
        setDictating(state === "listening");
        if (state !== "listening") {
          setDictationInterim("");
        }
      },
      onError(message) {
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
    if (!threadId || disabled || busy || compacting || compactInFlight.current) return;
    if (running) {
      store.pushError("Can't compact while a turn is running. Wait for it to finish or stop it first.");
      return;
    }
    compactInFlight.current = true;
    compactTurnSeen.current = false;
    compactionsAtStart.current = compactionCount;
    setCompacting(true);
    try {
      await compactThread({ threadId });
    } catch (err) {
      setCompacting(false);
      store.pushError(err instanceof Error ? err.message : String(err));
    } finally {
      compactInFlight.current = false;
    }
  };

  const compactingThread = useRef<string | null>(null);
  if (compacting && compactingThread.current === null) compactingThread.current = store.threadId;
  if (!compacting) compactingThread.current = null;

  useEffect(() => {
    if (!compacting) return;
    if (compactionCount > compactionsAtStart.current) setCompacting(false);
    else if (running) compactTurnSeen.current = true;
    else if (compactTurnSeen.current || store.threadId !== compactingThread.current) {
      setCompacting(false);
    }
  });

  useEffect(() => {
    if (!compacting) return;
    const timer = window.setTimeout(() => setCompacting(false), 30000);
    return () => window.clearTimeout(timer);
  }, [compacting]);

  const send = async () => {
    const value = text.trim();
    const sentAttachments = attachmentsRef.current;
    const threadId = store.threadId;
    if ((!value && sentAttachments.length === 0) || disabled || busy || inFlight.current || !threadId) {
      return;
    }

    const input = buildTurnInputs(text, sentAttachments);
    if (input.length === 0) return;

    if (dictating) {
      dictationRef.current?.stop();
    }
    setAttachMenuOpen(false);

    inFlight.current = true;
    setSending(true);
    try {
      await startTurn({ threadId, input });
      // Only clear what was actually sent; text typed or files attached while
      // the request was in flight must survive.
      setText((current) => (current.trim() === value ? "" : current));
      if (sentAttachments.length > 0) {
        const sentIds = new Set(sentAttachments.map((item) => item.id));
        const remaining = attachmentsRef.current.filter((item) => !sentIds.has(item.id));
        attachmentsRef.current = remaining;
        setAttachments(remaining);
      }
    } catch (err) {
      store.pushError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };

  const stop = async () => {
    const threadId = store.threadId;
    const turnId = store.activeTurnId;
    if (!threadId || !turnId) return;
    try {
      await interruptTurn({ threadId, turnId });
    } catch (err) {
      store.pushError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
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
        commands={SLASH_COMMANDS}
        onPick={(command) => {
          setText("");
          if (command.name === "compact") void compact();
          else runSlashCommand(command.name);
        }}
        onClose={() => setText("")}
      />
      {contextSlot}
      <ComposerInput
        value={text}
        onChange={setText}
        onSubmit={() => void send()}
        // No active turn id yet: the engine accepted the turn but has not
        // announced it, so hide Stop rather than expose a dead button.
        onStop={store.activeTurnId ? () => void stop() : undefined}
        disabled={disabled}
        busy={busy || sending}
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
          controls: paletteOpen ? "slash-command-list" : undefined,
        }}
        placeholder={disabled ? "Waiting for engine…" : "Do anything"}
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
              store.threadId && store.usage && !disabled && !busy && !running && !compacting,
            )}
            compactDisabledReason={
              running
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
