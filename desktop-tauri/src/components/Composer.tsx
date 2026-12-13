import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { compactThread } from "../lib/api/threads";
import { validContextWindow } from "../lib/format/tokens";
import { interruptTurn, startTurn, textInput } from "../lib/api/turns";
import { store } from "../store/appStore";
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
  const seedNonce = store.composerSeed?.nonce ?? 0;
  const appliedSeed = useRef(seedNonce);
  useEffect(() => {
    if (seedNonce === appliedSeed.current) return;
    appliedSeed.current = seedNonce;
    setText(store.composerSeed?.text ?? "");
  }, [seedNonce]);
  // State updates are async; a ref makes the double-Enter guard airtight.
  const inFlight = useRef(false);

  const disabled = store.connection !== "ready" || !store.threadId;
  const running = store.turnStatus === "inProgress";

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
    const threadId = store.threadId;
    if (!value || disabled || busy || inFlight.current || !threadId) return;

    inFlight.current = true;
    setSending(true);
    try {
      await startTurn({ threadId, input: [textInput(value)] });
      // Only clear what was actually sent; text typed while the request was in
      // flight must survive.
      setText((current) => (current.trim() === value ? "" : current));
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
