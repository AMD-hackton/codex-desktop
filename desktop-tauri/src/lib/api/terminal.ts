import { rpcRequest } from "../rpc";
import { utf8ToBase64 } from "./files";
import type { CommandExecOutputDeltaNotification } from "../protocol/v2/CommandExecOutputDeltaNotification";
import type { CommandExecParams } from "../protocol/v2/CommandExecParams";
import type { CommandExecResizeParams } from "../protocol/v2/CommandExecResizeParams";
import type { CommandExecResizeResponse } from "../protocol/v2/CommandExecResizeResponse";
import type { CommandExecResponse } from "../protocol/v2/CommandExecResponse";
import type { CommandExecTerminateParams } from "../protocol/v2/CommandExecTerminateParams";
import type { CommandExecTerminateResponse } from "../protocol/v2/CommandExecTerminateResponse";
import type { CommandExecWriteParams } from "../protocol/v2/CommandExecWriteParams";
import type { CommandExecWriteResponse } from "../protocol/v2/CommandExecWriteResponse";

export type TerminalDeltaListener = (delta: CommandExecOutputDeltaNotification) => void;

const deltaListeners = new Map<string, Set<TerminalDeltaListener>>();
const disconnectedListeners = new Set<() => void>();
const writeQueues = new Map<string, Promise<void>>();

/**
 * Dispatch a `command/exec/outputDelta` notification to active listeners for `delta.processId`.
 */
export function emitTerminalOutputDelta(delta: CommandExecOutputDeltaNotification): void {
  const listeners = deltaListeners.get(delta.processId);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    try {
      listener(delta);
    } catch (err) {
      console.warn("terminal delta listener failed:", err);
    }
  }
}

/**
 * Notify all terminal listeners that the underlying RPC sidecar disconnected.
 */
export function emitTerminalDisconnected(): void {
  if (disconnectedListeners.size === 0) return;
  for (const listener of [...disconnectedListeners]) {
    try {
      listener();
    } catch (err) {
      console.warn("terminal disconnect listener failed:", err);
    }
  }
}

/**
 * Subscribe to output delta chunks for a single `processId`.
 */
export function onTerminalOutputDelta(
  processId: string,
  listener: TerminalDeltaListener,
): () => void {
  let listeners = deltaListeners.get(processId);
  if (!listeners) {
    listeners = new Set();
    deltaListeners.set(processId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = deltaListeners.get(processId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      deltaListeners.delete(processId);
    }
  };
}

/**
 * Subscribe to sidecar disconnect notifications for active terminal sessions.
 */
export function onTerminalDisconnected(listener: () => void): () => void {
  disconnectedListeners.add(listener);
  return () => {
    disconnectedListeners.delete(listener);
  };
}

function clampCols(cols: number): number {
  return Math.max(2, Math.floor(Number.isFinite(cols) ? cols : 80));
}

function clampRows(rows: number): number {
  return Math.max(1, Math.floor(Number.isFinite(rows) ? rows : 24));
}

const POSIX_LOGIN_SHELL_SCRIPT =
  'if [ -n "${SHELL:-}" ] && [ -f "$SHELL" ] && [ -x "$SHELL" ]; then case "$SHELL" in */zsh|*/bash|*/ksh|*/fish|*/sh|*/dash|*/ash) exec "$SHELL" -l ;; *) exec "$SHELL" ;; esac; fi; if [ -x /bin/zsh ]; then exec /bin/zsh -l; fi; if [ -x /bin/bash ]; then exec /bin/bash -l; fi; exec /bin/sh';

/**
 * Launch an interactive PTY shell session via `command/exec`, falling back to a
 * secondary default shell if the primary shell fails to spawn before producing output.
 */
export async function startTerminalSession(options: {
  processId: string;
  cwd?: string | null;
  platformOs?: string | null;
  cols: number;
  rows: number;
  isCancelled?: () => boolean;
}): Promise<CommandExecResponse> {
  const isWindows =
    typeof options.platformOs === "string" &&
    options.platformOs.trim().toLowerCase().startsWith("win");
  const candidates = isWindows
    ? [["powershell.exe", "-NoLogo"], ["cmd.exe"]]
    : [
        ["/bin/sh", "-c", POSIX_LOGIN_SHELL_SCRIPT],
        ["/bin/bash"],
        ["/bin/sh"],
      ];

  const cols = clampCols(options.cols);
  const rows = clampRows(options.rows);
  const cwd = options.cwd && options.cwd.trim() ? options.cwd : undefined;

  for (let i = 0; i < candidates.length; i += 1) {
    if (options.isCancelled?.()) {
      throw new Error("Terminal session cancelled");
    }
    const command = candidates[i];
    let emittedOutput = false;
    const unsubscribe = onTerminalOutputDelta(options.processId, () => {
      emittedOutput = true;
    });

    try {
      const params: CommandExecParams = {
        command,
        processId: options.processId,
        tty: true,
        cwd,
        disableTimeout: true,
        disableOutputCap: true,
        size: { rows, cols },
        env: { TERM: "xterm-256color", COLORTERM: "truecolor" },
        sandboxPolicy: { type: "dangerFullAccess" },
      };
      const res = await rpcRequest<CommandExecResponse>("command/exec", params);
      if (
        !options.isCancelled?.() &&
        !emittedOutput &&
        i < candidates.length - 1 &&
        (res?.exitCode === 126 || res?.exitCode === 127)
      ) {
        continue;
      }
      return res;
    } catch (err) {
      if (options.isCancelled?.() || emittedOutput || i === candidates.length - 1) {
        throw err;
      }
    } finally {
      unsubscribe();
    }
  }

  throw new Error("Failed to start terminal session");
}

/**
 * Serialize stdin writes per `processId` in strict FIFO order.
 */
export function writeTerminal(processId: string, text: string): Promise<void> {
  const prev = writeQueues.get(processId) ?? Promise.resolve();
  const task = prev
    .catch(() => {
      // Keep subsequent writes flowing if an earlier write rejected.
    })
    .then(async () => {
      const params: CommandExecWriteParams = {
        processId,
        deltaBase64: utf8ToBase64(text),
      };
      await rpcRequest<CommandExecWriteResponse>("command/exec/write", params);
    });

  const tail = task
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      if (writeQueues.get(processId) === tail) {
        writeQueues.delete(processId);
      }
    });

  writeQueues.set(processId, tail);
  return task;
}

/**
 * Resize a running PTY-backed `command/exec` session.
 */
export async function resizeTerminal(
  processId: string,
  cols: number,
  rows: number,
): Promise<void> {
  const params: CommandExecResizeParams = {
    processId,
    size: {
      cols: clampCols(cols),
      rows: clampRows(rows),
    },
  };
  await rpcRequest<CommandExecResizeResponse>("command/exec/resize", params);
}

/**
 * Clear pending write queue state and terminate a running `command/exec` session.
 */
export async function terminateTerminal(processId: string): Promise<void> {
  writeQueues.delete(processId);
  const params: CommandExecTerminateParams = { processId };
  try {
    await rpcRequest<CommandExecTerminateResponse>("command/exec/terminate", params);
  } catch {
    // Process may have already exited or engine disconnected.
  }
}
