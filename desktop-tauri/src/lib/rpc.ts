import { invoke, Channel } from "@tauri-apps/api/core";
import type { PythonRuntimeStatus } from "./api/pythonRuntime";

export type JsonRpcError = {
  code: number;
  message: string;
  data?: unknown;
};

export type JsonRpcMessage = {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: JsonRpcError;
};

export type EngineProvider = {
  id: string;
  name?: string;
  /** Model the shell pinned through `-c model=...`, when it did. */
  model?: string | null;
  contextLength?: number | null;
  contextFromEnv?: boolean;
  autoCompactPercent?: number | null;
};

export type EngineBoot = {
  cwd: string;
  init?: unknown;
  /** Set when the shell spawned the sidecar against a non-default provider. */
  provider?: EngineProvider | null;
  pythonRuntime?: PythonRuntimeStatus | null;
};

let connectPromise: Promise<EngineBoot> | null = null;
let activeMessageHandler: ((msg: JsonRpcMessage) => void) | null = null;
let activeChannel: Channel<string> | null = null;
const resetListeners = new Set<() => void>();

/** Register a callback invoked whenever `resetConnection()` clears the engine boot. */
export function onConnectionReset(listener: () => void): () => void {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

/**
 * Spawns the sidecar once and wires its output stream into `onMessage`.
 * Memoized because React StrictMode runs effects twice in dev.
 */
export function connect(onMessage: (msg: JsonRpcMessage) => void): Promise<EngineBoot> {
  activeMessageHandler = onMessage;
  if (connectPromise) return connectPromise;

  const channel = new Channel<string>();
  activeChannel = channel;
  const promise = (async () => {
    channel.onmessage = (line) => {
      if (channel !== activeChannel) return;
      try {
        activeMessageHandler?.(JSON.parse(line) as JsonRpcMessage);
      } catch (err) {
        console.warn("dropping unparseable engine line", err);
      }
    };
    return await invoke<EngineBoot>("app_start", { channel });
  })().catch((err) => {
    if (connectPromise === promise) connectPromise = null;
    if (activeChannel === channel) {
      activeChannel = null;
      activeMessageHandler = null;
    }
    throw err;
  });
  connectPromise = promise;

  return promise;
}

/**
 * Sends a JSON-RPC request to the sidecar.
 *
 * `params` is omitted from the envelope entirely when `undefined`, which is
 * required for methods whose protocol type is unit (`account/logout`,
 * `configRequirements/read`): serde rejects a map where it expects `()`.
 */
export function rpcRequest<T = unknown>(method: string, params?: unknown): Promise<T> {
  const args: Record<string, unknown> = { method };
  if (params !== undefined) args.params = params;
  return invoke<T>("rpc_request", args);
}

export function rpcRespond(id: number | string, result: unknown): Promise<void> {
  return invoke("rpc_respond", { id, result });
}

export function rpcRespondError(id: number | string, code: number, message: string): Promise<void> {
  return invoke("rpc_respond_error", { id, code, message });
}

/**
 * Forgets the memoized boot so the next `connect()` spawns a fresh sidecar.
 * Required after the engine dies: a resolved `connectPromise` would otherwise
 * hand back a stale boot and never restart the child.
 */
export function resetConnection(): void {
  connectPromise = null;
  activeMessageHandler = null;
  activeChannel = null;
  for (const listener of resetListeners) {
    try {
      listener();
    } catch {
      // ignore listener errors during teardown
    }
  }
}
