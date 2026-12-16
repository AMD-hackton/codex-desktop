import { stripControlChars } from "../format/safeText";
import { rpcRequest } from "../rpc";
import type { JsonValue } from "../protocol/serde_json/JsonValue";
import type { AutoReviewDecisionSource } from "../protocol/v2/AutoReviewDecisionSource";
import type { FileSystemSandboxEntry } from "../protocol/v2/FileSystemSandboxEntry";
import type { GuardianApprovalReview } from "../protocol/v2/GuardianApprovalReview";
import type { GuardianApprovalReviewAction } from "../protocol/v2/GuardianApprovalReviewAction";
import type { GuardianApprovalReviewStatus } from "../protocol/v2/GuardianApprovalReviewStatus";
import type { GuardianCommandSource } from "../protocol/v2/GuardianCommandSource";
import type { GuardianRiskLevel } from "../protocol/v2/GuardianRiskLevel";
import type { GuardianUserAuthorization } from "../protocol/v2/GuardianUserAuthorization";
import type { GuardianWarningNotification } from "../protocol/v2/GuardianWarningNotification";
import type { ItemGuardianApprovalReviewCompletedNotification } from "../protocol/v2/ItemGuardianApprovalReviewCompletedNotification";
import type { ItemGuardianApprovalReviewStartedNotification } from "../protocol/v2/ItemGuardianApprovalReviewStartedNotification";
import type { NetworkApprovalProtocol } from "../protocol/v2/NetworkApprovalProtocol";
import type { RequestPermissionProfile } from "../protocol/v2/RequestPermissionProfile";
import type { ThreadApproveGuardianDeniedActionParams } from "../protocol/v2/ThreadApproveGuardianDeniedActionParams";
import type { ThreadApproveGuardianDeniedActionResponse } from "../protocol/v2/ThreadApproveGuardianDeniedActionResponse";
import type { WindowsSandboxReadiness } from "../protocol/v2/WindowsSandboxReadiness";
import type { WindowsSandboxReadinessResponse } from "../protocol/v2/WindowsSandboxReadinessResponse";
import type { WindowsSandboxSetupCompletedNotification } from "../protocol/v2/WindowsSandboxSetupCompletedNotification";
import type { WindowsSandboxSetupMode } from "../protocol/v2/WindowsSandboxSetupMode";
import type { WindowsSandboxSetupStartParams } from "../protocol/v2/WindowsSandboxSetupStartParams";
import type { WindowsSandboxSetupStartResponse } from "../protocol/v2/WindowsSandboxSetupStartResponse";
import type { WindowsWorldWritableWarningNotification } from "../protocol/v2/WindowsWorldWritableWarningNotification";

export type {
  AutoReviewDecisionSource,
  GuardianApprovalReview,
  GuardianApprovalReviewAction,
  GuardianApprovalReviewStatus,
  GuardianCommandSource,
  GuardianRiskLevel,
  GuardianUserAuthorization,
  GuardianWarningNotification,
  ItemGuardianApprovalReviewCompletedNotification,
  ItemGuardianApprovalReviewStartedNotification,
  NetworkApprovalProtocol,
  RequestPermissionProfile,
  ThreadApproveGuardianDeniedActionParams,
  ThreadApproveGuardianDeniedActionResponse,
  WindowsSandboxReadiness,
  WindowsSandboxReadinessResponse,
  WindowsSandboxSetupCompletedNotification,
  WindowsSandboxSetupMode,
  WindowsSandboxSetupStartParams,
  WindowsSandboxSetupStartResponse,
  WindowsWorldWritableWarningNotification,
};

export type GuardianReviewRecord = {
  reviewId: string;
  threadId: string;
  turnId: string;
  targetItemId: string | null;
  startedAtMs: number;
  completedAtMs: number | null;
  status: GuardianApprovalReviewStatus;
  riskLevel: GuardianRiskLevel | null;
  userAuthorization: GuardianUserAuthorization | null;
  rationale: string | null;
  decisionSource?: AutoReviewDecisionSource | null;
  action: GuardianApprovalReviewAction;
  overridden?: boolean;
};

export type GuardianWarningRecord = {
  id: string;
  threadId: string;
  message: string;
  receivedAtMs: number;
};

export type GuardianActionDescription = {
  kind: string;
  title: string;
  detail: string;
  target: string;
  summary: string;
};

type WriteStdinActionCompat = {
  type: "writeStdin";
  approvalId: string;
  processId: string;
  stdin: string;
  cwd: string;
};

/**
 * Sends a user override for a Guardian-denied action on a thread.
 */
export function approveGuardianDeniedAction(
  params: ThreadApproveGuardianDeniedActionParams,
): Promise<ThreadApproveGuardianDeniedActionResponse> {
  return rpcRequest<ThreadApproveGuardianDeniedActionResponse>(
    "thread/approveGuardianDeniedAction",
    params,
  );
}

/**
 * Queries Windows sandbox readiness from the app server.
 * Protocol params are unit (`Option<()>`), so `params` must be omitted.
 */
export function readWindowsSandboxReadiness(): Promise<WindowsSandboxReadinessResponse> {
  return rpcRequest<WindowsSandboxReadinessResponse>("windowsSandbox/readiness");
}

/**
 * Starts asynchronous Windows sandbox setup in the requested mode (`unelevated` or `elevated`).
 */
export function startWindowsSandboxSetup(
  mode: WindowsSandboxSetupMode,
  cwd?: string | null,
): Promise<WindowsSandboxSetupStartResponse> {
  const params: WindowsSandboxSetupStartParams =
    typeof cwd === "string" && cwd.trim().length > 0 ? { mode, cwd } : { mode };
  return rpcRequest<WindowsSandboxSetupStartResponse>("windowsSandbox/setupStart", params);
}

function cleanText(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  return stripControlChars(value).trim();
}

function formatCommandSource(source: GuardianCommandSource): string {
  return source === "unifiedExec" ? "Unified exec" : "Shell command";
}

function formatProtocol(protocol: NetworkApprovalProtocol): string {
  switch (protocol) {
    case "http":
      return "HTTP";
    case "https":
      return "HTTPS";
    case "socks5Tcp":
      return "SOCKS5 TCP";
    case "socks5Udp":
      return "SOCKS5 UDP";
  }
}

function formatFileSystemEntry(entry: FileSystemSandboxEntry): string {
  const access = entry.access;
  const path = entry.path;
  switch (path.type) {
    case "path":
      return `${access}:${cleanText(path.path)}`;
    case "glob_pattern":
      return `${access}:glob(${cleanText(path.pattern)})`;
    case "special": {
      const special = path.value;
      switch (special.kind) {
        case "root":
          return `${access}:<root>`;
        case "minimal":
          return `${access}:<minimal>`;
        case "tmpdir":
          return `${access}:<tmpdir>`;
        case "slash_tmp":
          return `${access}:/tmp`;
        case "project_roots": {
          const subpath = cleanText(special.subpath);
          return `${access}:${subpath ? `<project>/${subpath}` : "<project>"}`;
        }
        case "unknown": {
          const base = cleanText(special.path);
          const subpath = cleanText(special.subpath);
          const label = base && subpath ? `${base}/${subpath}` : base || subpath || "<unknown>";
          return `${access}:${label}`;
        }
      }
    }
  }
}

export function summarizePermissionProfile(
  permissions: RequestPermissionProfile | null | undefined,
): {
  detail: string;
  target: string;
} {
  if (!permissions || typeof permissions !== "object") {
    return {
      detail: "Permissions requested",
      target: "",
    };
  }

  const parts: string[] = [];
  const targets: string[] = [];

  if (permissions.network?.enabled === true) {
    parts.push("network access");
    targets.push("network:enabled");
  } else if (permissions.network?.enabled === false) {
    parts.push("network disabled");
  }

  const fs = permissions.fileSystem;
  if (fs) {
    const entries = Array.isArray(fs.entries) ? fs.entries : [];
    const readPaths = Array.isArray(fs.read) ? fs.read.map((p) => cleanText(p)).filter(Boolean) : [];
    const writePaths = Array.isArray(fs.write) ? fs.write.map((p) => cleanText(p)).filter(Boolean) : [];

    if (entries.length > 0) {
      const formatted = entries.map(formatFileSystemEntry);
      parts.push(`${entries.length} filesystem ${entries.length === 1 ? "rule" : "rules"}`);
      targets.push(...formatted.slice(0, 3));
      if (formatted.length > 3) {
        targets.push(`+${formatted.length - 3} more`);
      }
    } else {
      if (readPaths.length > 0) {
        parts.push(`read (${readPaths.length})`);
        targets.push(...readPaths.slice(0, 2).map((p) => `read:${p}`));
      }
      if (writePaths.length > 0) {
        parts.push(`write (${writePaths.length})`);
        targets.push(...writePaths.slice(0, 2).map((p) => `write:${p}`));
      }
    }

    if (typeof fs.globScanMaxDepth === "number" && Number.isFinite(fs.globScanMaxDepth)) {
      parts.push(`glob depth ${fs.globScanMaxDepth}`);
    }
  }

  return {
    detail: parts.length > 0 ? parts.join(", ") : "additional sandbox permissions",
    target: targets.join(", "),
  };
}

/**
 * Produces structured human-readable metadata (`title`, `detail`, `target`, `summary`)
 * for any `GuardianApprovalReviewAction`.
 */
export function describeGuardianAction(
  action: GuardianApprovalReviewAction,
): GuardianActionDescription {
  const rawAction = action as GuardianApprovalReviewAction | WriteStdinActionCompat | null | undefined;
  if (!rawAction || typeof rawAction !== "object" || typeof rawAction.type !== "string") {
    return {
      kind: "unknown",
      title: "Unknown action",
      detail: "Unrecognized action payload",
      target: "",
      summary: "Unknown action",
    };
  }

  switch (rawAction.type) {
    case "command": {
      const title = formatCommandSource(rawAction.source);
      const command = cleanText(rawAction.command) || "(empty command)";
      const cwd = cleanText(rawAction.cwd);
      const summary = cwd ? `${title}: ${command} (in ${cwd})` : `${title}: ${command}`;
      return {
        kind: "command",
        title,
        detail: command,
        target: cwd,
        summary,
      };
    }

    case "execve": {
      const sourceLabel = rawAction.source === "unifiedExec" ? "Unified execve" : "Process exec";
      const program = cleanText(rawAction.program);
      const restArgs = Array.isArray(rawAction.argv)
        ? rawAction.argv.slice(1).map((arg) => cleanText(arg)).filter(Boolean)
        : [];
      const commandLine = [program, ...restArgs].filter(Boolean).join(" ") || "(unknown binary)";
      const cwd = cleanText(rawAction.cwd);
      const summary = cwd
        ? `${sourceLabel}: ${commandLine} (in ${cwd})`
        : `${sourceLabel}: ${commandLine}`;
      return {
        kind: "execve",
        title: sourceLabel,
        detail: commandLine,
        target: cwd,
        summary,
      };
    }

    case "applyPatch": {
      const files = Array.isArray(rawAction.files)
        ? rawAction.files.map((file) => cleanText(file)).filter(Boolean)
        : [];
      const cwd = cleanText(rawAction.cwd);
      const sample = files.slice(0, 3).join(", ");
      const remainder = files.length > 3 ? ` +${files.length - 3} more` : "";
      const fileCountLabel = `${files.length} ${files.length === 1 ? "file" : "files"}`;
      const detail =
        files.length > 0 ? `${fileCountLabel}: ${sample}${remainder}` : "Patch changes";
      const summary = cwd
        ? `Apply patch (${detail}) in ${cwd}`
        : `Apply patch (${detail})`;
      return {
        kind: "applyPatch",
        title: "Apply patch",
        detail,
        target: cwd || sample,
        summary,
      };
    }

    case "networkAccess": {
      const protocolLabel = formatProtocol(rawAction.protocol);
      const host = cleanText(rawAction.host);
      const targetRaw = cleanText(rawAction.target);
      const port =
        typeof rawAction.port === "number" && Number.isFinite(rawAction.port)
          ? rawAction.port
          : null;
      const hostPort = host ? (port !== null ? `${host}:${port}` : host) : "";
      const target =
        targetRaw && targetRaw !== host && hostPort
          ? `${targetRaw} (${hostPort})`
          : hostPort || targetRaw || "(unknown host)";
      const title = `Network access (${protocolLabel})`;
      return {
        kind: "networkAccess",
        title,
        detail: target,
        target,
        summary: `${title}: ${target}`,
      };
    }

    case "mcpToolCall": {
      const server = cleanText(rawAction.server) || "unknown-server";
      const toolName = cleanText(rawAction.toolName) || "unknown-tool";
      const toolTitle = cleanText(rawAction.toolTitle);
      const connectorName = cleanText(rawAction.connectorName);
      const toolDisplay =
        toolTitle && toolTitle !== toolName ? `${toolTitle} (${toolName})` : toolName;
      const target = connectorName ? `${connectorName} (${server})` : server;
      return {
        kind: "mcpToolCall",
        title: "MCP tool call",
        detail: toolDisplay,
        target,
        summary: `MCP tool call: ${target} · ${toolDisplay}`,
      };
    }

    case "requestPermissions": {
      const reason = cleanText(rawAction.reason);
      const perms = summarizePermissionProfile(rawAction.permissions);
      const detail = reason ? `${perms.detail} — ${reason}` : perms.detail;
      const target = perms.target || "permission profile";
      return {
        kind: "requestPermissions",
        title: "Request permissions",
        detail,
        target,
        summary: perms.target
          ? `Request permissions (${perms.target}): ${detail}`
          : `Request permissions: ${detail}`,
      };
    }

    case "writeStdin": {
      const processId = cleanText(rawAction.processId) || "process";
      const cwd = cleanText(rawAction.cwd);
      const stdinPreview = cleanText(rawAction.stdin);
      const detail = stdinPreview ? `${processId}: ${stdinPreview}` : `Terminal ${processId}`;
      const summary = cwd
        ? `Terminal input (${detail}) in ${cwd}`
        : `Terminal input (${detail})`;
      return {
        kind: "writeStdin",
        title: "Terminal input",
        detail,
        target: cwd || processId,
        summary,
      };
    }

    default: {
      const fallbackType = cleanText((rawAction as { type?: string }).type) || "unknown";
      return {
        kind: fallbackType,
        title: `Action (${fallbackType})`,
        detail: fallbackType,
        target: "",
        summary: `Action (${fallbackType})`,
      };
    }
  }
}

/**
 * Formats a `GuardianApprovalReviewAction` into a concise, single-line human-readable
 * title/detail/target string.
 */
export function formatGuardianAction(action: GuardianApprovalReviewAction): string {
  return describeGuardianAction(action).summary;
}

function toCoreStatus(status: GuardianApprovalReviewStatus): string {
  switch (status) {
    case "inProgress":
      return "in_progress";
    case "timedOut":
      return "timed_out";
    case "approved":
    case "denied":
    case "aborted":
      return status;
  }
}

function toCoreCommandSource(source: GuardianCommandSource): string {
  return source === "unifiedExec" ? "unified_exec" : "shell";
}

function toCoreNetworkProtocol(protocol: NetworkApprovalProtocol): string {
  switch (protocol) {
    case "http":
      return "http";
    case "https":
      return "https";
    case "socks5Tcp":
      return "socks5_tcp";
    case "socks5Udp":
      return "socks5_udp";
  }
}

function encodeFileUriPath(path: string): string {
  return encodeURI(path).replace(/#/g, "%23").replace(/\?/g, "%3F");
}

export function toFileUriIfNeeded(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (/^file:/i.test(trimmed)) {
    return trimmed.replace(/#/g, "%23").replace(/\?/g, "%3F");
  }
  if (/^(?:\\\\|\/\/)[^/\\]/.test(trimmed)) {
    const normalized = trimmed.replace(/\\/g, "/");
    return `file://${encodeFileUriPath(normalized.slice(2))}`;
  }
  if (trimmed.startsWith("/")) {
    return `file://${encodeFileUriPath(trimmed)}`;
  }
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return `file:///${encodeFileUriPath(trimmed.replace(/\\/g, "/"))}`;
  }
  return trimmed;
}

function toCoreFileSystemPath(path: FileSystemSandboxEntry["path"]): JsonValue {
  switch (path.type) {
    case "path":
      return { type: "path", path: path.path };
    case "glob_pattern":
      return { type: "glob_pattern", pattern: path.pattern };
    case "special":
      return { type: "special", value: path.value as unknown as JsonValue };
  }
}

function toCoreRequestPermissionProfile(
  permissions: RequestPermissionProfile | null | undefined,
): JsonValue {
  if (!permissions || typeof permissions !== "object") {
    return {
      network: null,
      file_system: null,
    };
  }

  const network: JsonValue = permissions.network
    ? { enabled: permissions.network.enabled }
    : null;

  let fileSystem: JsonValue = null;
  if (permissions.fileSystem) {
    const fs = permissions.fileSystem;
    const entries: JsonValue[] = [];
    if (Array.isArray(fs.entries)) {
      for (const entry of fs.entries) {
        entries.push({
          path: toCoreFileSystemPath(entry.path),
          access: entry.access,
        });
      }
    } else {
      if (Array.isArray(fs.read)) {
        for (const readPath of fs.read) {
          entries.push({
            path: { type: "path", path: readPath },
            access: "read",
          });
        }
      }
      if (Array.isArray(fs.write)) {
        for (const writePath of fs.write) {
          entries.push({
            path: { type: "path", path: writePath },
            access: "write",
          });
        }
      }
    }
    const fsPayload: Record<string, JsonValue> = { entries };
    if (typeof fs.globScanMaxDepth === "number" && Number.isFinite(fs.globScanMaxDepth)) {
      fsPayload.glob_scan_max_depth = fs.globScanMaxDepth;
    }
    fileSystem = fsPayload;
  }

  return {
    network,
    file_system: fileSystem,
  };
}

function toCoreGuardianAction(
  action: GuardianApprovalReviewAction | WriteStdinActionCompat,
): JsonValue {
  switch (action.type) {
    case "command":
      return {
        type: "command",
        source: toCoreCommandSource(action.source),
        command: action.command,
        cwd: action.cwd,
      };
    case "execve":
      return {
        type: "execve",
        source: toCoreCommandSource(action.source),
        program: action.program,
        argv: [...action.argv],
        cwd: action.cwd,
      };
    case "applyPatch":
      return {
        type: "apply_patch",
        cwd: action.cwd,
        files: [...action.files],
      };
    case "networkAccess":
      return {
        type: "network_access",
        target: action.target,
        host: action.host,
        protocol: toCoreNetworkProtocol(action.protocol),
        port: action.port,
      };
    case "mcpToolCall":
      return {
        type: "mcp_tool_call",
        server: action.server,
        tool_name: action.toolName,
        connector_id: action.connectorId,
        connector_name: action.connectorName,
        tool_title: action.toolTitle,
      };
    case "requestPermissions":
      return {
        type: "request_permissions",
        reason: action.reason,
        permissions: toCoreRequestPermissionProfile(action.permissions),
      };
    case "writeStdin":
      return {
        type: "write_stdin",
        approval_id: action.approvalId,
        process_id: action.processId,
        stdin: action.stdin,
        cwd: toFileUriIfNeeded(action.cwd),
      };
    default:
      return action as unknown as JsonValue;
  }
}

/**
 * Constructs the serialized `codex_protocol::protocol::GuardianAssessmentEvent`
 * `JsonValue` expected by `thread/approveGuardianDeniedAction` (`thread_processor.rs`).
 */
export function buildGuardianEventPayload(record: GuardianReviewRecord): JsonValue {
  const payload: Record<string, JsonValue> = {
    id: record.reviewId,
    turn_id: record.turnId,
    started_at_ms: record.startedAtMs,
    status: toCoreStatus(record.status),
    action: toCoreGuardianAction(record.action),
  };

  if (record.targetItemId !== null && record.targetItemId !== undefined) {
    payload.target_item_id = record.targetItemId;
  }
  if (typeof record.completedAtMs === "number" && Number.isFinite(record.completedAtMs)) {
    payload.completed_at_ms = record.completedAtMs;
  }
  if (record.riskLevel !== null && record.riskLevel !== undefined) {
    payload.risk_level = record.riskLevel;
  }
  if (record.userAuthorization !== null && record.userAuthorization !== undefined) {
    payload.user_authorization = record.userAuthorization;
  }
  if (record.rationale !== null && record.rationale !== undefined) {
    payload.rationale = record.rationale;
  }
  if (record.decisionSource !== null && record.decisionSource !== undefined) {
    payload.decision_source = record.decisionSource;
  }

  return payload;
}
