import { invoke } from "@tauri-apps/api/core";
import { getAppearanceSnapshot } from "../appearance";
import { stripControlChars } from "../format/safeText";

export interface DesktopNotificationRequest {
  title: string;
  body: string;
  onlyWhenUnfocused?: boolean;
  tag?: string;
}

export interface DesktopNotificationResult {
  delivered: boolean;
  skippedReason: string | null;
  backend: string;
}

const MAX_TITLE_LENGTH = 80;
const MAX_SUMMARY_LENGTH = 140;
const MAX_DETAIL_LENGTH = 120;
const MAX_BODY_LENGTH = 240;
const MAX_TAG_LENGTH = 128;
const DEFAULT_NOTIFICATION_TITLE = "Codex Desktop";

// DEL plus Unicode bidi isolate/embedding/override/mark controls; C0/C1 controls
// are stripped via stripControlChars after whitespace normalization.
const UNSAFE_NOTIFICATION_CHARS =
  /[\u007F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

const APPROVAL_METHOD_CONFIG: Record<string, { title: string; body: string }> = {
  "item/commandExecution/requestApproval": {
    title: "Approval needed",
    body: "Command execution requires approval",
  },
  "item/fileChange/requestApproval": {
    title: "Approval needed",
    body: "File changes require approval",
  },
  "item/permissions/requestApproval": {
    title: "Approval needed",
    body: "Additional permissions require approval",
  },
  "item/tool/requestUserInput": {
    title: "Input needed",
    body: "Codex is waiting for your input",
  },
  "mcpServer/elicitation/request": {
    title: "Input needed",
    body: "An MCP server requested input",
  },
};

function normalizeText(value: string | null | undefined, maxLength: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const cleaned = stripControlChars(value.replace(/\s+/g, " "))
    .replace(UNSAFE_NOTIFICATION_CHARS, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    return null;
  }
  const chars = Array.from(cleaned);
  if (chars.length <= maxLength) {
    return cleaned;
  }
  if (maxLength <= 1) {
    return chars.slice(0, Math.max(0, maxLength)).join("");
  }
  return `${chars.slice(0, maxLength - 1).join("").trimEnd()}…`;
}

export function formatTurnCompletedNotification(params: {
  status: string;
  threadTitle?: string | null;
  summary?: string | null;
}): { title: string; body: string; tag: string } {
  const isFailed = params.status.trim().toLowerCase() === "failed";
  const threadTitle = normalizeText(params.threadTitle, MAX_TITLE_LENGTH);
  const summary = normalizeText(params.summary, MAX_SUMMARY_LENGTH);

  const title = isFailed ? "Task failed" : "Task finished";
  let body: string;
  if (threadTitle && summary) {
    body = `${threadTitle} — ${summary}`;
  } else if (threadTitle) {
    body = isFailed ? `${threadTitle} encountered an error.` : `${threadTitle} is done.`;
  } else if (summary) {
    body = summary;
  } else {
    body = isFailed ? "A Codex task failed." : "Your Codex task is complete.";
  }

  return {
    title,
    body,
    tag: isFailed ? "codex-turn-failed" : "codex-turn-completed",
  };
}

export function formatApprovalNotification(params: {
  method: string;
  detail?: string | null;
}): { title: string; body: string; tag: string } {
  const method = typeof params.method === "string" ? params.method.trim() : "";
  const config = APPROVAL_METHOD_CONFIG[method] ?? {
    title: "Approval needed",
    body: "Action requires your approval",
  };
  const detail = normalizeText(params.detail, MAX_DETAIL_LENGTH);
  const body = detail ? `${config.body}: ${detail}` : `${config.body}.`;
  const tagSuffix = method.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");

  return {
    title: config.title,
    body,
    tag: tagSuffix ? `codex-approval-${tagSuffix}` : "codex-approval-request",
  };
}

function isWindowFocused(): boolean {
  return (
    typeof document !== "undefined" &&
    document.visibilityState === "visible" &&
    typeof document.hasFocus === "function" &&
    document.hasFocus()
  );
}

export async function sendDesktopNotification(
  request: DesktopNotificationRequest,
): Promise<DesktopNotificationResult> {
  try {
    if (!getAppearanceSnapshot().desktopNotifications) {
      return { delivered: false, skippedReason: "disabled", backend: "none" };
    }

    if (request.onlyWhenUnfocused !== false && isWindowFocused()) {
      return { delivered: false, skippedReason: "window_focused", backend: "none" };
    }

    if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
      return await invoke<DesktopNotificationResult>("desktop_notify", { request });
    }
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      const title = normalizeText(request.title, MAX_TITLE_LENGTH);
      const body = normalizeText(request.body, MAX_BODY_LENGTH);
      if (!title && !body) {
        return { delivered: false, skippedReason: "empty", backend: "none" };
      }
      const tag = normalizeText(request.tag, MAX_TAG_LENGTH) ?? undefined;
      new Notification(title ?? DEFAULT_NOTIFICATION_TITLE, {
        body: body ?? undefined,
        tag,
      });
      return { delivered: true, skippedReason: null, backend: "web" };
    }
    return { delivered: false, skippedReason: "unsupported", backend: "none" };
  } catch {
    return { delivered: false, skippedReason: "error", backend: "none" };
  }
}
