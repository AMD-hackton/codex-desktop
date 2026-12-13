import { useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { interruptTurn, startTurn, textInput } from "../lib/api/turns";
import { store } from "../store/appStore";
import { ComposerInput } from "./composer/ComposerInput";
import { SlashCommandPalette } from "./composer/SlashCommandPalette";
import type { SlashCommand } from "./composer/SlashCommandPalette";

/** Commands the shell can actually run; the palette never lists dead entries. */
const SLASH_COMMANDS: SlashCommand[] = [
  { name: "new", description: "Start a new chat", category: "Session" },
  { name: "model", description: "Pick the model and reasoning effort", category: "Settings" },
  { name: "approvals", description: "Change what the agent may run", category: "Settings" },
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
  // State updates are async; a ref makes the double-Enter guard airtight.
  const inFlight = useRef(false);

  const disabled = store.connection !== "ready" || !store.threadId;
  const running = store.turnStatus === "inProgress";

  // The palette owns the composer only while the draft is a bare command line.
  const paletteOpen = /^\/[^\s]*$/.test(text);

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
      {contextSlot}
      <SlashCommandPalette
        open={paletteOpen}
        query={text}
        commands={SLASH_COMMANDS}
        onPick={(command) => {
          setText("");
          runSlashCommand(command.name);
        }}
        onClose={() => setText("")}
      />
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
      />
    </div>
  );
}
