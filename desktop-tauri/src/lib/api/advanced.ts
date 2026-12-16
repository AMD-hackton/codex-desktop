import { rpcRequest } from "../rpc";
import type { McpResourceReadParams } from "../protocol/v2/McpResourceReadParams";
import type { McpResourceReadResponse } from "../protocol/v2/McpResourceReadResponse";
import type { McpServerStatus } from "../protocol/v2/McpServerStatus";
import type { McpServerToolCallParams } from "../protocol/v2/McpServerToolCallParams";
import type { McpServerToolCallResponse } from "../protocol/v2/McpServerToolCallResponse";
import type { RemoteControlClientsListParams } from "../protocol/v2/RemoteControlClientsListParams";
import type { RemoteControlClientsListResponse } from "../protocol/v2/RemoteControlClientsListResponse";
import type { RemoteControlClientsRevokeParams } from "../protocol/v2/RemoteControlClientsRevokeParams";
import type { RemoteControlClientsRevokeResponse } from "../protocol/v2/RemoteControlClientsRevokeResponse";
import type { RemoteControlDisableParams } from "../protocol/v2/RemoteControlDisableParams";
import type { RemoteControlDisableResponse } from "../protocol/v2/RemoteControlDisableResponse";
import type { RemoteControlEnableParams } from "../protocol/v2/RemoteControlEnableParams";
import type { RemoteControlEnableResponse } from "../protocol/v2/RemoteControlEnableResponse";
import type { RemoteControlPairingStartParams } from "../protocol/v2/RemoteControlPairingStartParams";
import type { RemoteControlPairingStartResponse } from "../protocol/v2/RemoteControlPairingStartResponse";
import type { RemoteControlPairingStatusParams } from "../protocol/v2/RemoteControlPairingStatusParams";
import type { RemoteControlPairingStatusResponse } from "../protocol/v2/RemoteControlPairingStatusResponse";
import type { RemoteControlStatusReadResponse } from "../protocol/v2/RemoteControlStatusReadResponse";
import type { ThreadShellCommandParams } from "../protocol/v2/ThreadShellCommandParams";
import type { ThreadShellCommandResponse } from "../protocol/v2/ThreadShellCommandResponse";

// ChatGPT-account-only cloud connectors (slack-connector, gmail-connector, etc.)
// and the codex_apps connector gateway never apply to local/router desktop usage.
const CLOUD_CONNECTOR_RE = /^(?:codex[_-]apps|.*[-_]connector)$/i;

/** Read current remote control status and identity. */
export function readRemoteControlStatus(): Promise<RemoteControlStatusReadResponse> {
  // Unit params: omit the params member entirely.
  return rpcRequest<RemoteControlStatusReadResponse>("remoteControl/status/read", undefined);
}

/** Enable remote control (persisted unless `ephemeral` is true). */
export function enableRemoteControl(
  params: RemoteControlEnableParams = {},
): Promise<RemoteControlEnableResponse> {
  return rpcRequest<RemoteControlEnableResponse>("remoteControl/enable", params);
}

/** Disable remote control and return the updated status payload. */
export function disableRemoteControl(
  params: RemoteControlDisableParams = {},
): Promise<RemoteControlDisableResponse> {
  return rpcRequest<RemoteControlDisableResponse>("remoteControl/disable", params);
}

/** Start a remote control device pairing session. */
export function startRemoteControlPairing(
  params: RemoteControlPairingStartParams = {},
): Promise<RemoteControlPairingStartResponse> {
  return rpcRequest<RemoteControlPairingStartResponse>("remoteControl/pairing/start", params);
}

/**
 * Poll whether a pairing code or manual pairing code has been claimed.
 * Protocol requires exactly one of `pairingCode` or `manualPairingCode`.
 */
export function readRemoteControlPairingStatus(
  params: RemoteControlPairingStatusParams,
): Promise<RemoteControlPairingStatusResponse> {
  return rpcRequest<RemoteControlPairingStatusResponse>("remoteControl/pairing/status", params);
}

/**
 * List paired remote control clients for an enrolled `environmentId`.
 * Protocol requires a non-empty `environmentId`.
 */
export function listRemoteControlClients(
  params: RemoteControlClientsListParams,
): Promise<RemoteControlClientsListResponse> {
  return rpcRequest<RemoteControlClientsListResponse>("remoteControl/client/list", params);
}

/** Revoke a paired remote control client by `environmentId` and `clientId`. */
export function revokeRemoteControlClient(
  params: RemoteControlClientsRevokeParams,
): Promise<RemoteControlClientsRevokeResponse> {
  return rpcRequest<RemoteControlClientsRevokeResponse>("remoteControl/client/revoke", params);
}

/** Invoke an MCP server tool directly against a thread. */
export function callMcpServerTool(
  params: McpServerToolCallParams,
): Promise<McpServerToolCallResponse> {
  return rpcRequest<McpServerToolCallResponse>("mcpServer/tool/call", params);
}

/** Read an MCP resource by URI from an MCP server. */
export function readMcpResource(
  params: McpResourceReadParams,
): Promise<McpResourceReadResponse> {
  return rpcRequest<McpResourceReadResponse>("mcpServer/resource/read", params);
}

/** Execute an unsandboxed shell command within a thread's configured shell. */
export function runThreadShellCommand(
  params: ThreadShellCommandParams,
): Promise<ThreadShellCommandResponse> {
  return rpcRequest<ThreadShellCommandResponse>("thread/shellCommand", params);
}

/**
 * Format a Unix timestamp in seconds or milliseconds into a locale date/time string.
 * Safely coerces `bigint` inputs without ever passing `bigint` directly to `Date`.
 */
export function formatTimestampMsOrSec(raw: bigint | number | null | undefined): string {
  if (raw === null || raw === undefined) return "—";
  const num = typeof raw === "bigint" ? Number(raw) : raw;
  if (!Number.isFinite(num) || num <= 0) return "—";
  const ms = Math.abs(num) < 1_000_000_000_000 ? num * 1000 : num;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "—";
  try {
    return date.toLocaleString();
  } catch {
    return date.toISOString();
  }
}

/**
 * Filter out ChatGPT-account cloud connectors and the `codex_apps` gateway
 * so only local/router-usable MCP servers are shown.
 */
export function isVisibleMcpServer(server: McpServerStatus): boolean {
  const name = typeof server?.name === "string" ? server.name.trim() : "";
  if (!name) return false;
  return !CLOUD_CONNECTOR_RE.test(name);
}
