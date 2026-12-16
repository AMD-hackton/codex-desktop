import { rpcRespond, rpcRespondError } from "../rpc";
import type { CommandExecutionApprovalDecision } from "../protocol/v2/CommandExecutionApprovalDecision";
import type { CommandExecutionRequestApprovalResponse } from "../protocol/v2/CommandExecutionRequestApprovalResponse";
import type { FileChangeApprovalDecision } from "../protocol/v2/FileChangeApprovalDecision";
import type { FileChangeRequestApprovalResponse } from "../protocol/v2/FileChangeRequestApprovalResponse";
import type { McpServerElicitationRequestResponse } from "../protocol/v2/McpServerElicitationRequestResponse";
import type { PermissionsRequestApprovalResponse } from "../protocol/v2/PermissionsRequestApprovalResponse";
import type { ToolRequestUserInputResponse } from "../protocol/v2/ToolRequestUserInputResponse";

type RpcId = number | string;

/**
 * Replies to `item/commandExecution/requestApproval`.
 *
 * Sends exactly the decision supplied by the caller; it never upgrades a
 * decision to an accepting one on its own.
 */
export function respondCommand(
  id: RpcId,
  decision: CommandExecutionApprovalDecision,
): Promise<void> {
  const response: CommandExecutionRequestApprovalResponse = { decision };
  return rpcRespond(id, response);
}

/**
 * Replies to `item/fileChange/requestApproval`.
 *
 * Sends exactly the decision supplied by the caller.
 */
export function respondFileChange(
  id: RpcId,
  decision: FileChangeApprovalDecision,
): Promise<void> {
  const response: FileChangeRequestApprovalResponse = { decision };
  return rpcRespond(id, response);
}

/**
 * Replies to `item/permissions/requestApproval`.
 *
 * The response payload is the `PermissionsRequestApprovalResponse` object
 * itself, not a wrapped `{ decision }` envelope.
 */
export function respondPermissions(
  id: RpcId,
  response: PermissionsRequestApprovalResponse,
): Promise<void> {
  return rpcRespond(id, response);
}

/**
 * Replies to `item/tool/requestUserInput`.
 *
 * Sends exactly the answers supplied by the caller.
 */
export function respondUserInput(
  id: RpcId,
  response: ToolRequestUserInputResponse,
): Promise<void> {
  return rpcRespond(id, response);
}

/**
 * Replies to `mcpServer/elicitation/request`.
 *
 * Sends the `McpServerElicitationRequestResponse` object (`action`,
 * `content`, and `_meta`).
 */
export function respondMcpElicitation(
  id: RpcId,
  response: McpServerElicitationRequestResponse,
): Promise<void> {
  return rpcRespond(id, response);
}

/**
 * Rejects a server request the desktop client cannot handle.
 *
 * Uses JSON-RPC "method not found" (-32601) so the engine does not mistake
 * the request for an approval.
 */
export function rejectUnsupported(id: RpcId, method: string): Promise<void> {
  return rpcRespondError(
    id,
    -32601,
    `Codex Desktop does not support server request: ${method}`,
  );
}
