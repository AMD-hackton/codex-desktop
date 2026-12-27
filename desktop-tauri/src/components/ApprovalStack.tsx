import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  rejectUnsupported,
  respondCommand,
  respondFileChange,
  respondMcpElicitation,
  respondPermissions,
  respondUserInput,
} from "../lib/api/approvals";
import type { JsonValue } from "../lib/protocol/serde_json/JsonValue";
import type { CommandExecutionApprovalDecision } from "../lib/protocol/v2/CommandExecutionApprovalDecision";
import type { ExecPolicyAmendment } from "../lib/protocol/v2/ExecPolicyAmendment";
import type { FileSystemAccessMode } from "../lib/protocol/v2/FileSystemAccessMode";
import type { FileSystemPath } from "../lib/protocol/v2/FileSystemPath";
import type { FileSystemSandboxEntry } from "../lib/protocol/v2/FileSystemSandboxEntry";
import type { FileSystemSpecialPath } from "../lib/protocol/v2/FileSystemSpecialPath";
import type { GrantedPermissionProfile } from "../lib/protocol/v2/GrantedPermissionProfile";
import type { McpServerElicitationRequestResponse } from "../lib/protocol/v2/McpServerElicitationRequestResponse";
import type { NetworkPolicyAmendment } from "../lib/protocol/v2/NetworkPolicyAmendment";
import type { PermissionGrantScope } from "../lib/protocol/v2/PermissionGrantScope";
import type { ToolRequestUserInputAnswer } from "../lib/protocol/v2/ToolRequestUserInputAnswer";
import { clampText, stripControlChars } from "../lib/format/safeText";
import { store } from "../store/appStore";
import type { PendingServerRequest } from "../store/appStore";
import { Icon } from "./icons";
import type { IconName } from "./icons";
import "./approval.css";

const COMMAND_APPROVAL = "item/commandExecution/requestApproval";
const FILE_APPROVAL = "item/fileChange/requestApproval";
const USER_INPUT_REQUEST = "item/tool/requestUserInput";
const PERMISSIONS_APPROVAL = "item/permissions/requestApproval";
const MCP_ELICITATION = "mcpServer/elicitation/request";
const FOCUSABLE_SELECTOR =
  "button:not([disabled]), summary, a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled])";
const UNSET_SELECT = "\u0000__unset__";

type Decision = "accept" | "acceptForSession" | "decline";
type PermissionDecision = PermissionGrantScope | "decline";

type FileChangeView = {
  path: string;
  diff: string;
};

type PermissionFsEntryView = {
  access: FileSystemAccessMode;
  label: string;
  kindLabel?: string;
};

type PermissionsView = {
  networkEnabled: boolean;
  fsEntries: PermissionFsEntryView[];
  globScanMaxDepth: number | null;
  grantedProfile: GrantedPermissionProfile;
  hasNetwork: boolean;
  hasFs: boolean;
  blind: boolean;
};

type NetworkApprovalContextView = {
  host: string;
  protocol: string;
};

type CommandApprovalView = {
  networkContext: NetworkApprovalContextView | null;
  additionalPermissions: PermissionsView | null;
  canAccept: boolean;
  canAcceptForSession: boolean;
  canDecline: boolean;
  canCancel: boolean;
  execpolicyAmendments: ExecPolicyAmendment[];
  networkPolicyAmendments: NetworkPolicyAmendment[];
};

type UserInputOptionView = {
  label: string;
  description: string;
};

type UserInputQuestionView = {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options: UserInputOptionView[] | null;
};

type UserInputQuestionDraft = {
  choice: "none" | "option" | "other";
  selectedLabel: string;
  otherText: string;
  text: string;
  revealed: boolean;
};

type McpFieldOption = {
  value: string;
  label: string;
};

type McpFormField =
  | {
      kind: "boolean";
      name: string;
      label: string;
      description: string;
      required: boolean;
      defaultValue: boolean;
    }
  | {
      kind: "number";
      name: string;
      label: string;
      description: string;
      required: boolean;
      integer: boolean;
      minimum?: number;
      maximum?: number;
      defaultValue: string;
    }
  | {
      kind: "select";
      name: string;
      label: string;
      description: string;
      required: boolean;
      options: McpFieldOption[];
      defaultValue: string;
    }
  | {
      kind: "multiselect";
      name: string;
      label: string;
      description: string;
      required: boolean;
      options: McpFieldOption[];
      minItems?: number;
      maxItems?: number;
      defaultValue: string[];
    }
  | {
      kind: "string";
      name: string;
      label: string;
      description: string;
      required: boolean;
      inputType: "text" | "email" | "url" | "date" | "datetime-local";
      format?: string;
      minLength?: number;
      maxLength?: number;
      defaultValue: string;
    };

type McpFormFieldValue = string | boolean | string[];

type McpElicitationView =
  | {
      mode: "url";
      serverName: string;
      message: string;
      url: string;
      safeHttpHref: string | null;
      elicitationId: string;
    }
  | {
      mode: "form";
      serverName: string;
      message: string;
      fields: McpFormField[];
      useJsonFallback: boolean;
      requestedSchema: unknown;
    }
  | {
      mode: "userVerification";
      serverName: string;
      title: string;
      message: string;
      challenge: string;
    }
  | {
      mode: "unsupported";
      serverName: string;
      message: string;
      rawMode: string;
    };

/** Ids arrive as either numbers or strings; keep the tag so they never collide. */
function requestKey(id: number | string): string {
  return `${typeof id}:${id}`;
}

function ownRecordGet<T>(
  record: Record<string, T> | undefined,
  key: string,
): T | undefined {
  if (!record || !Object.hasOwn(record, key)) return undefined;
  return record[key];
}

function defineOwnProperty(
  obj: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function withOwnProperty<T>(
  record: Record<string, T>,
  key: string,
  value: T,
): Record<string, T> {
  const next: Record<string, T> = {};
  for (const [existingKey, existingValue] of Object.entries(record)) {
    defineOwnProperty(next, existingKey, existingValue);
  }
  defineOwnProperty(next, key, value);
  return next;
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!Object.hasOwn(record, key)) return record;
  const next: Record<string, T> = {};
  for (const [existingKey, existingValue] of Object.entries(record)) {
    if (existingKey !== key) {
      defineOwnProperty(next, existingKey, existingValue);
    }
  }
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstLine(text: string, maxChars = 100): string {
  const line = text.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!line) return "";
  const { text: sliced, truncated } = clampText(line, maxChars);
  return truncated ? `${sliced}…` : sliced;
}

function paramString(params: unknown, field: string): string {
  if (!isRecord(params)) return "";
  const value = ownRecordGet(params, field);
  return typeof value === "string" ? value : "";
}

function commandText(params: unknown): string {
  if (!isRecord(params)) return "";
  const command = params.command;
  if (Array.isArray(command)) {
    return command.filter((part): part is string => typeof part === "string").join(" ");
  }
  return typeof command === "string" ? command : "";
}

function payloadText(params: unknown): string {
  try {
    return JSON.stringify(params, null, 2) ?? "null";
  } catch {
    return String(params);
  }
}

function iconFor(method: string): IconName {
  if (method === PERMISSIONS_APPROVAL) return "shield";
  if (method === USER_INPUT_REQUEST) return "help";
  if (method === MCP_ELICITATION) return "plug";
  return "alert";
}

function titleFor(
  method: string,
  mcpServerName = "",
  isNetworkAccess = false,
  mcpMode = "",
): string {
  if (method === COMMAND_APPROVAL) {
    return isNetworkAccess ? "Approve network access" : "Approve command";
  }
  if (method === FILE_APPROVAL) return "Approve file changes";
  if (method === PERMISSIONS_APPROVAL) return "Approve additional permissions";
  if (method === USER_INPUT_REQUEST) return "Input requested";
  if (method === MCP_ELICITATION) {
    if (mcpMode === "userVerification") {
      return mcpServerName ? `MCP verification: ${mcpServerName}` : "MCP server verification";
    }
    return mcpServerName ? `MCP input: ${mcpServerName}` : "MCP server input";
  }
  return "Engine needs input";
}

function descriptionFor(
  method: string,
  reason: string,
  mcpMessage = "",
  isNetworkAccess = false,
): string {
  if (method === USER_INPUT_REQUEST) {
    return "Codex needs your input to continue this turn.";
  }
  if (method === MCP_ELICITATION) {
    return mcpMessage || "An MCP server requested input to continue.";
  }
  if (reason) return reason;
  if (method === COMMAND_APPROVAL) {
    return isNetworkAccess
      ? "Codex wants network access for this request."
      : "Codex wants to run a command in your workspace.";
  }
  if (method === FILE_APPROVAL) return "Codex wants to apply file changes in your workspace.";
  if (method === PERMISSIONS_APPROVAL) {
    return "Codex wants additional sandbox permissions to continue.";
  }
  return "This request kind has no UI yet, so the only safe action is to decline and let the turn stop.";
}

async function openExternalUrlSafe(url: string): Promise<void> {
  const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  try {
    await invoke<void>("open_external_url", { url });
  } catch (err) {
    if (inTauri) throw err;
    if (typeof window !== "undefined") {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }
}

function isDecisionMethod(method: string): boolean {
  return method === COMMAND_APPROVAL || method === FILE_APPROVAL;
}

function isElementFocusable(el: HTMLElement, checkLayoutRects: boolean): boolean {
  if (el.closest("[hidden]")) return false;
  if (el.closest("fieldset[disabled]")) return false;
  if (el instanceof HTMLInputElement && el.type === "hidden") return false;
  if ("disabled" in el && Boolean((el as HTMLButtonElement).disabled)) return false;
  const details = el.closest("details");
  if (details && !details.open && !el.closest("summary")) return false;
  if (typeof getComputedStyle === "function") {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  if (checkLayoutRects && el.offsetParent === null && el.getClientRects().length === 0) {
    return false;
  }
  return true;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const checkLayoutRects = container.getClientRects().length > 0;
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) =>
    isElementFocusable(el, checkLayoutRects),
  );
}

/**
 * File-change approvals only carry the `itemId`; the actual paths and diffs
 * live on the thread item. Read them defensively and never assume the item
 * has arrived yet.
 */
function fileChangesFor(params: unknown, threadId: string | null): FileChangeView[] {
  const itemId = paramString(params, "itemId");
  if (!itemId) return [];
  const changes = store.getFileChanges(itemId, threadId);
  if (!Array.isArray(changes) || changes.length === 0) return [];

  const views: FileChangeView[] = [];
  for (const change of changes) {
    if (!isRecord(change)) continue;
    if (typeof change.path !== "string" || change.path.length === 0) continue;

    const kind = isRecord(change.kind) ? change.kind : null;
    const symbol = kind?.type === "add" ? "+" : kind?.type === "delete" ? "-" : "~";
    const move =
      kind?.type === "update" &&
      typeof kind.move_path === "string" &&
      kind.move_path.length > 0
        ? ` \u2192 ${kind.move_path}`
        : "";
    const diff = typeof change.diff === "string" ? change.diff : "";
    views.push({ path: `${symbol} ${change.path}${move}`, diff });
  }
  return views;
}

function fileChangeText(changes: ReadonlyArray<FileChangeView>): string {
  const text = changes
    .map((change) => (change.diff ? `${change.path}\n${change.diff}` : change.path))
    .join("\n\n");
  // A pathological patch must not freeze the modal.
  const { text: clamped, truncated } = clampText(text, 200_000);
  return truncated ? `${clamped}\n… truncated` : clamped;
}

function parseSpecialPath(
  raw: unknown,
): { formatted: string; validValue: FileSystemSpecialPath } | null {
  if (!isRecord(raw) || typeof raw.kind !== "string") return null;
  switch (raw.kind) {
    case "root":
      return { formatted: "root (/)", validValue: { kind: "root" } };
    case "minimal":
      return { formatted: "minimal system paths", validValue: { kind: "minimal" } };
    case "tmpdir":
      return { formatted: "<tmpdir>", validValue: { kind: "tmpdir" } };
    case "slash_tmp":
      return { formatted: "/tmp", validValue: { kind: "slash_tmp" } };
    case "project_roots": {
      const subpath = typeof raw.subpath === "string" ? raw.subpath : null;
      const cleanSubpath = subpath ? stripControlChars(subpath).trim() : "";
      return {
        formatted: cleanSubpath ? `<project>/${cleanSubpath}` : "<project roots>",
        validValue: { kind: "project_roots", subpath },
      };
    }
    case "unknown": {
      if (typeof raw.path !== "string") return null;
      const subpath = typeof raw.subpath === "string" ? raw.subpath : null;
      const cleanPath = stripControlChars(raw.path).trim();
      const cleanSubpath = subpath ? stripControlChars(subpath).trim() : "";
      const formatted =
        cleanPath && cleanSubpath
          ? `${cleanPath}/${cleanSubpath}`
          : cleanPath || cleanSubpath || "<unknown>";
      return {
        formatted,
        validValue: { kind: "unknown", path: raw.path, subpath },
      };
    }
    default:
      return null;
  }
}

function parseFileSystemPath(
  raw: unknown,
): { label: string; kindLabel?: string; validPath: FileSystemPath } | null {
  if (!isRecord(raw) || typeof raw.type !== "string") return null;
  switch (raw.type) {
    case "path": {
      if (typeof raw.path !== "string") return null;
      const label = stripControlChars(raw.path).trim();
      if (!label) return null;
      return { label, validPath: { type: "path", path: raw.path } };
    }
    case "glob_pattern": {
      if (typeof raw.pattern !== "string") return null;
      const label = stripControlChars(raw.pattern).trim();
      if (!label) return null;
      return {
        label,
        kindLabel: "glob",
        validPath: { type: "glob_pattern", pattern: raw.pattern },
      };
    }
    case "special": {
      const special = parseSpecialPath(raw.value);
      if (!special) return null;
      return {
        label: special.formatted,
        kindLabel: "special",
        validPath: { type: "special", value: special.validValue },
      };
    }
    default:
      return null;
  }
}

function isAccessMode(value: unknown): value is FileSystemAccessMode {
  return value === "read" || value === "write" || value === "deny";
}

function normalizePermissionPaths(raw: unknown[] | null): string[] | null {
  if (!raw) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = stripControlChars(item).trim();
    if (clean.length > 0) out.push(clean);
  }
  return out;
}

function parsePermissionProfile(rawPerms: unknown): PermissionsView {
  const perms = isRecord(rawPerms) ? rawPerms : null;
  const network = perms && isRecord(perms.network) ? perms.network : null;
  const networkEnabled = network?.enabled === true;

  const fs = perms && isRecord(perms.fileSystem) ? perms.fileSystem : null;
  const rawRead = fs && Array.isArray(fs.read) ? fs.read : null;
  const rawWrite = fs && Array.isArray(fs.write) ? fs.write : null;
  const rawEntries = fs && Array.isArray(fs.entries) ? fs.entries : null;

  const readStrings = normalizePermissionPaths(rawRead);
  const writeStrings = normalizePermissionPaths(rawWrite);

  const validEntries: FileSystemSandboxEntry[] = [];
  const fsEntries: PermissionFsEntryView[] = [];
  const seen = new Set<string>();

  const pushEntryView = (item: PermissionFsEntryView) => {
    const dedupKey = `${item.access}\0${item.kindLabel ?? ""}\0${item.label}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    fsEntries.push(item);
  };

  if (rawEntries) {
    for (const entry of rawEntries) {
      if (!isRecord(entry) || !isAccessMode(entry.access)) continue;
      const parsedPath = parseFileSystemPath(entry.path);
      if (!parsedPath) continue;
      validEntries.push({ path: parsedPath.validPath, access: entry.access });
      pushEntryView({
        access: entry.access,
        label: parsedPath.label,
        kindLabel: parsedPath.kindLabel,
      });
    }
  }

  if (readStrings) {
    for (const label of readStrings) {
      pushEntryView({ access: "read", label });
    }
  }

  if (writeStrings) {
    for (const label of writeStrings) {
      pushEntryView({ access: "write", label });
    }
  }

  const globScanMaxDepth =
    fs &&
    typeof fs.globScanMaxDepth === "number" &&
    Number.isInteger(fs.globScanMaxDepth) &&
    fs.globScanMaxDepth > 0
      ? fs.globScanMaxDepth
      : null;

  const grantedProfile: GrantedPermissionProfile = {};
  if (networkEnabled) {
    grantedProfile.network = { enabled: true };
  }

  const hasRead = rawRead !== null && readStrings !== null && readStrings.length > 0;
  const hasWrite = rawWrite !== null && writeStrings !== null && writeStrings.length > 0;
  const hasEntries = validEntries.length > 0;
  const hasDepth = globScanMaxDepth !== null;

  if (hasRead || hasWrite || hasEntries || hasDepth) {
    grantedProfile.fileSystem = {
      read: readStrings !== null ? [...readStrings] : null,
      write: writeStrings !== null ? [...writeStrings] : null,
      ...(globScanMaxDepth !== null ? { globScanMaxDepth } : {}),
      ...(hasEntries ? { entries: validEntries } : {}),
    };
  }

  const hasNetwork = networkEnabled;
  const hasFs = fsEntries.length > 0;
  const blind = !hasNetwork && !hasFs;

  return {
    networkEnabled,
    fsEntries,
    globScanMaxDepth,
    grantedProfile,
    hasNetwork,
    hasFs,
    blind,
  };
}

function parsePermissionsView(params: unknown): PermissionsView {
  return parsePermissionProfile(isRecord(params) ? params.permissions : null);
}

function parseNetworkApprovalContext(params: unknown): NetworkApprovalContextView | null {
  if (!isRecord(params) || !isRecord(params.networkApprovalContext)) return null;
  const ctx = params.networkApprovalContext;
  const host = typeof ctx.host === "string" ? stripControlChars(ctx.host).trim() : "";
  const protocol = typeof ctx.protocol === "string" ? stripControlChars(ctx.protocol).trim() : "";
  if (!host && !protocol) return null;
  return { host, protocol };
}

function parseExecPolicyAmendment(raw: unknown): ExecPolicyAmendment | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const parts: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    parts.push(item);
  }
  return parts.some((part) => stripControlChars(part).trim().length > 0) ? parts : null;
}

function parseNetworkPolicyAmendment(raw: unknown): NetworkPolicyAmendment | null {
  if (!isRecord(raw) || typeof raw.host !== "string") return null;
  if (raw.action !== "allow" && raw.action !== "deny") return null;
  if (stripControlChars(raw.host).trim().length === 0) return null;
  return { host: raw.host, action: raw.action };
}

function parseCommandApprovalView(params: unknown): CommandApprovalView {
  const networkContext = parseNetworkApprovalContext(params);
  const additionalPermissions =
    isRecord(params) && isRecord(params.additionalPermissions)
      ? parsePermissionProfile(params.additionalPermissions)
      : null;

  const available =
    isRecord(params) && Array.isArray(params.availableDecisions) && params.availableDecisions.length > 0
      ? params.availableDecisions
      : null;

  const execpolicyAmendments: ExecPolicyAmendment[] = [];
  const seenExecRules = new Set<string>();
  const pushExecAmendment = (candidate: unknown) => {
    const parsed = parseExecPolicyAmendment(candidate);
    if (!parsed) return;
    const key = JSON.stringify(parsed);
    if (seenExecRules.has(key)) return;
    seenExecRules.add(key);
    execpolicyAmendments.push(parsed);
  };

  const networkPolicyAmendments: NetworkPolicyAmendment[] = [];
  const seenNetworkRules = new Set<string>();
  const pushNetworkAmendment = (candidate: unknown) => {
    const parsed = parseNetworkPolicyAmendment(candidate);
    if (!parsed) return;
    const key = `${parsed.action}\0${parsed.host}`;
    if (seenNetworkRules.has(key)) return;
    seenNetworkRules.add(key);
    networkPolicyAmendments.push(parsed);
  };

  if (available) {
    const canDecline = available.includes("decline");
    const canCancel = !canDecline && available.includes("cancel");
    const canAccept = available.includes("accept");
    const canAcceptForSession = available.includes("acceptForSession");

    for (const entry of available) {
      if (!isRecord(entry)) continue;
      if (isRecord(entry.acceptWithExecpolicyAmendment)) {
        pushExecAmendment(entry.acceptWithExecpolicyAmendment.execpolicy_amendment);
      }
      if (isRecord(entry.applyNetworkPolicyAmendment)) {
        pushNetworkAmendment(entry.applyNetworkPolicyAmendment.network_policy_amendment);
      }
    }

    return {
      networkContext,
      additionalPermissions,
      canAccept,
      canAcceptForSession,
      canDecline,
      canCancel,
      execpolicyAmendments,
      networkPolicyAmendments,
    };
  }

  if (isRecord(params)) {
    pushExecAmendment(params.proposedExecpolicyAmendment);
    if (Array.isArray(params.proposedNetworkPolicyAmendments)) {
      for (const item of params.proposedNetworkPolicyAmendments) {
        pushNetworkAmendment(item);
      }
    }
  }

  return {
    networkContext,
    additionalPermissions,
    canAccept: true,
    canAcceptForSession: true,
    canDecline: true,
    canCancel: false,
    execpolicyAmendments,
    networkPolicyAmendments,
  };
}

function parseAutoResolutionMs(params: unknown): number | null {
  if (!isRecord(params)) return null;
  const raw = params.autoResolutionMs;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
  return raw;
}

function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function parseUserInputQuestions(params: unknown): UserInputQuestionView[] {
  if (!isRecord(params) || !Array.isArray(params.questions)) return [];
  const questions: UserInputQuestionView[] = [];
  const seenIds = new Set<string>();
  for (const raw of params.questions) {
    if (!isRecord(raw) || typeof raw.id !== "string" || raw.id.trim().length === 0) continue;
    if (seenIds.has(raw.id)) continue;
    seenIds.add(raw.id);
    const header = typeof raw.header === "string" ? stripControlChars(raw.header).trim() : "";
    const question =
      typeof raw.question === "string" ? stripControlChars(raw.question).trim() : "";
    const isOther = raw.isOther === true;
    const isSecret = raw.isSecret === true;
    let options: UserInputOptionView[] | null = null;
    if (Array.isArray(raw.options)) {
      const parsedOptions: UserInputOptionView[] = [];
      for (const opt of raw.options) {
        if (!isRecord(opt) || typeof opt.label !== "string") continue;
        const label = stripControlChars(opt.label);
        if (!label || !label.trim()) continue;
        const description =
          typeof opt.description === "string" ? stripControlChars(opt.description).trim() : "";
        parsedOptions.push({ label, description });
      }
      if (parsedOptions.length > 0) {
        options = parsedOptions;
      }
    }
    questions.push({
      id: raw.id,
      header,
      question,
      isOther,
      isSecret,
      options,
    });
  }
  return questions;
}

function emptyQuestionDraft(): UserInputQuestionDraft {
  return {
    choice: "none",
    selectedLabel: "",
    otherText: "",
    text: "",
    revealed: false,
  };
}

function userInputAnswerValue(
  question: UserInputQuestionView,
  draft: UserInputQuestionDraft | undefined,
): string {
  if (!draft || typeof draft !== "object") return "";
  if (question.options && question.options.length > 0) {
    if (draft.choice === "option") {
      return typeof draft.selectedLabel === "string" ? draft.selectedLabel : "";
    }
    if (draft.choice === "other") {
      return typeof draft.otherText === "string" ? draft.otherText : "";
    }
    return "";
  }
  return typeof draft.text === "string" ? draft.text : "";
}

function parseOptionalBound(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "bigint") {
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function parseConstOptions(rawList: unknown): McpFieldOption[] {
  if (!Array.isArray(rawList)) return [];
  const out: McpFieldOption[] = [];
  const seenValues = new Set<string>();
  for (const item of rawList) {
    if (!isRecord(item) || typeof item.const !== "string") continue;
    if (seenValues.has(item.const)) continue;
    seenValues.add(item.const);
    const cleanTitle = typeof item.title === "string" ? stripControlChars(item.title).trim() : "";
    const label = cleanTitle || stripControlChars(item.const);
    out.push({ value: item.const, label });
  }
  return out;
}

function parseEnumOptions(rawEnum: unknown, rawEnumNames?: unknown): McpFieldOption[] {
  if (!Array.isArray(rawEnum)) return [];
  const names = Array.isArray(rawEnumNames) ? rawEnumNames : null;
  const out: McpFieldOption[] = [];
  const seenValues = new Set<string>();
  rawEnum.forEach((value, i) => {
    if (typeof value !== "string") return;
    if (seenValues.has(value)) return;
    seenValues.add(value);
    const rawName = names?.[i];
    const cleanName = typeof rawName === "string" ? stripControlChars(rawName).trim() : "";
    const label = cleanName || stripControlChars(value);
    out.push({ value, label });
  });
  return out;
}

function parseMcpFormFields(schema: unknown): { fields: McpFormField[]; supported: boolean } {
  if (!isRecord(schema) || schema.type !== "object" || !isRecord(schema.properties)) {
    return { fields: [], supported: false };
  }
  const props = schema.properties;
  if (
    schema.required !== undefined &&
    schema.required !== null &&
    !Array.isArray(schema.required)
  ) {
    return { fields: [], supported: false };
  }
  const requiredList = Array.isArray(schema.required) ? schema.required : [];
  const requiredSet = new Set<string>();
  for (const reqKey of requiredList) {
    if (typeof reqKey !== "string" || !Object.hasOwn(props, reqKey)) {
      return { fields: [], supported: false };
    }
    requiredSet.add(reqKey);
  }

  const fields: McpFormField[] = [];
  for (const [name, rawProp] of Object.entries(props)) {
    if (!isRecord(rawProp)) return { fields: [], supported: false };
    const cleanTitle =
      typeof rawProp.title === "string" ? stripControlChars(rawProp.title).trim() : "";
    const label = cleanTitle || stripControlChars(name);
    const description =
      typeof rawProp.description === "string" ? stripControlChars(rawProp.description).trim() : "";
    const required = requiredSet.has(name);

    if (rawProp.type === "boolean") {
      fields.push({
        kind: "boolean",
        name,
        label,
        description,
        required,
        defaultValue: typeof rawProp.default === "boolean" ? rawProp.default : false,
      });
      continue;
    }

    if (rawProp.type === "number" || rawProp.type === "integer") {
      fields.push({
        kind: "number",
        name,
        label,
        description,
        required,
        integer: rawProp.type === "integer",
        minimum:
          typeof rawProp.minimum === "number" && Number.isFinite(rawProp.minimum)
            ? rawProp.minimum
            : undefined,
        maximum:
          typeof rawProp.maximum === "number" && Number.isFinite(rawProp.maximum)
            ? rawProp.maximum
            : undefined,
        defaultValue:
          typeof rawProp.default === "number" && Number.isFinite(rawProp.default)
            ? String(rawProp.default)
            : "",
      });
      continue;
    }

    if (rawProp.type === "array") {
      if (!isRecord(rawProp.items)) return { fields: [], supported: false };
      let options: McpFieldOption[] = [];
      if (Array.isArray(rawProp.items.anyOf)) {
        options = parseConstOptions(rawProp.items.anyOf);
      } else if (Array.isArray(rawProp.items.enum)) {
        options = parseEnumOptions(rawProp.items.enum);
      } else {
        return { fields: [], supported: false };
      }
      if (options.length === 0) return { fields: [], supported: false };
      const optionSet = new Set(options.map((opt) => opt.value));
      const defaultValue = Array.isArray(rawProp.default)
        ? rawProp.default.filter((v): v is string => typeof v === "string" && optionSet.has(v))
        : [];
      fields.push({
        kind: "multiselect",
        name,
        label,
        description,
        required,
        options,
        minItems: parseOptionalBound(rawProp.minItems),
        maxItems: parseOptionalBound(rawProp.maxItems),
        defaultValue,
      });
      continue;
    }

    if (
      rawProp.type === "string" ||
      (rawProp.type === undefined && (Array.isArray(rawProp.oneOf) || Array.isArray(rawProp.enum)))
    ) {
      if (Array.isArray(rawProp.oneOf)) {
        const options = parseConstOptions(rawProp.oneOf);
        if (options.length === 0) return { fields: [], supported: false };
        const hasDefault =
          typeof rawProp.default === "string" && options.some((o) => o.value === rawProp.default);
        fields.push({
          kind: "select",
          name,
          label,
          description,
          required,
          options,
          defaultValue: hasDefault ? (rawProp.default as string) : UNSET_SELECT,
        });
        continue;
      }

      if (Array.isArray(rawProp.enum)) {
        const options = parseEnumOptions(rawProp.enum, rawProp.enumNames);
        if (options.length === 0) return { fields: [], supported: false };
        const hasDefault =
          typeof rawProp.default === "string" && options.some((o) => o.value === rawProp.default);
        fields.push({
          kind: "select",
          name,
          label,
          description,
          required,
          options,
          defaultValue: hasDefault ? (rawProp.default as string) : UNSET_SELECT,
        });
        continue;
      }

      if (rawProp.type === "string") {
        const format = typeof rawProp.format === "string" ? rawProp.format : undefined;
        const inputType =
          format === "email"
            ? "email"
            : format === "uri"
              ? "url"
              : format === "date"
                ? "date"
                : format === "date-time"
                  ? "datetime-local"
                  : "text";
        fields.push({
          kind: "string",
          name,
          label,
          description,
          required,
          inputType,
          format,
          minLength:
            typeof rawProp.minLength === "number" && Number.isFinite(rawProp.minLength)
              ? rawProp.minLength
              : undefined,
          maxLength:
            typeof rawProp.maxLength === "number" && Number.isFinite(rawProp.maxLength)
              ? rawProp.maxLength
              : undefined,
          defaultValue: typeof rawProp.default === "string" ? rawProp.default : "",
        });
        continue;
      }
    }

    return { fields: [], supported: false };
  }

  return { fields, supported: true };
}

function toDateTimeInputValue(value: string): string {
  const match =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?(?:[zZ]|[+-]\d{2}:\d{2})?$/.exec(
      value,
    );
  return match ? match[1] : value;
}

function parseMcpElicitationView(params: unknown): McpElicitationView {
  const serverName = stripControlChars(paramString(params, "serverName")).trim();
  const message = stripControlChars(paramString(params, "message")).trim();
  const mode = paramString(params, "mode");

  if (mode === "url") {
    const rawUnstripped = paramString(params, "url").trim();
    const rawUrl = stripControlChars(rawUnstripped).trim();
    const elicitationId = stripControlChars(paramString(params, "elicitationId")).trim();
    let safeHttpHref: string | null = null;
    if (rawUnstripped && !/[\u0000-\u001f\u007f-\u009f\s]/.test(rawUnstripped)) {
      try {
        const parsed = new URL(rawUnstripped);
        const schemeRest = rawUnstripped.replace(/^https?:\/\//i, "");
        const authority = schemeRest.split(/[/?#]/, 1)[0] ?? "";
        if (
          (parsed.protocol === "http:" || parsed.protocol === "https:") &&
          !parsed.username &&
          !parsed.password &&
          authority &&
          !authority.includes("@") &&
          !authority.includes("\\")
        ) {
          safeHttpHref = parsed.href;
        }
      } catch {
        safeHttpHref = null;
      }
    }
    return {
      mode: "url",
      serverName,
      message,
      url: rawUrl,
      safeHttpHref,
      elicitationId,
    };
  }

  if (mode === "form" || mode === "openai/form" || mode === "openaiForm") {
    const requestedSchema = isRecord(params) ? params.requestedSchema : undefined;
    const parsed = parseMcpFormFields(requestedSchema);
    if (parsed.supported) {
      return {
        mode: "form",
        serverName,
        message,
        fields: parsed.fields,
        useJsonFallback: false,
        requestedSchema,
      };
    }
    return {
      mode: "form",
      serverName,
      message,
      fields: [],
      useJsonFallback: true,
      requestedSchema,
    };
  }

  if (mode === "openai/userVerification") {
    const title = stripControlChars(paramString(params, "title")).trim();
    const description = stripControlChars(paramString(params, "description")).trim();
    const challenge = stripControlChars(paramString(params, "challenge")).trim();
    return {
      mode: "userVerification",
      serverName,
      title,
      message: description || message || "User verification requested by this MCP server.",
      challenge,
    };
  }

  return {
    mode: "unsupported",
    serverName,
    message,
    rawMode: mode,
  };
}

function validateAndBuildMcpFormContent(
  fields: ReadonlyArray<McpFormField>,
  draft: Record<string, McpFormFieldValue>,
): { ok: true; content: Record<string, JsonValue> } | { ok: false; error: string } {
  const content: Record<string, JsonValue> = {};

  for (const field of fields) {
    const draftValue = ownRecordGet(draft, field.name);
    const hasDraft = draftValue !== undefined;

    switch (field.kind) {
      case "boolean": {
        const value = hasDraft ? Boolean(draftValue) : field.defaultValue;
        defineOwnProperty(content, field.name, value);
        break;
      }
      case "number": {
        const raw = String(hasDraft ? draftValue : field.defaultValue).trim();
        if (raw === "") {
          if (field.required) {
            return { ok: false, error: `${field.label} is required.` };
          }
          break;
        }
        const num = Number(raw);
        if (!Number.isFinite(num)) {
          return { ok: false, error: `${field.label} must be a valid number.` };
        }
        if (field.integer && !Number.isInteger(num)) {
          return { ok: false, error: `${field.label} must be an integer.` };
        }
        if (field.minimum !== undefined && num < field.minimum) {
          return { ok: false, error: `${field.label} must be at least ${field.minimum}.` };
        }
        if (field.maximum !== undefined && num > field.maximum) {
          return { ok: false, error: `${field.label} must be at most ${field.maximum}.` };
        }
        defineOwnProperty(content, field.name, num);
        break;
      }
      case "select": {
        const value = hasDraft ? String(draftValue) : field.defaultValue;
        if (value === UNSET_SELECT || !field.options.some((opt) => opt.value === value)) {
          if (field.required) {
            return { ok: false, error: `${field.label} is required.` };
          }
          break;
        }
        defineOwnProperty(content, field.name, value);
        break;
      }
      case "multiselect": {
        const rawList = Array.isArray(draftValue) ? draftValue : field.defaultValue;
        const validValues = new Set(field.options.map((opt) => opt.value));
        const selected = rawList.filter((item) => validValues.has(item));

        if (selected.length === 0) {
          if (field.required) {
            if (field.minItems !== undefined && field.minItems > 0) {
              return {
                ok: false,
                error: `${field.label} requires at least ${field.minItems} selection${field.minItems === 1 ? "" : "s"}.`,
              };
            }
            return { ok: false, error: `${field.label} is required.` };
          }
          break;
        }
        if (field.minItems !== undefined && selected.length < field.minItems) {
          return {
            ok: false,
            error: `${field.label} requires at least ${field.minItems} selection${field.minItems === 1 ? "" : "s"}.`,
          };
        }
        if (field.maxItems !== undefined && selected.length > field.maxItems) {
          return {
            ok: false,
            error: `${field.label} allows at most ${field.maxItems} selection${field.maxItems === 1 ? "" : "s"}.`,
          };
        }
        defineOwnProperty(content, field.name, selected);
        break;
      }
      case "string": {
        const value = hasDraft ? String(draftValue) : field.defaultValue;
        if (value.length === 0) {
          if (field.required) {
            return { ok: false, error: `${field.label} is required.` };
          }
          break;
        }
        if (field.required && value.trim().length === 0) {
          return { ok: false, error: `${field.label} is required.` };
        }
        if (field.minLength !== undefined && value.length < field.minLength) {
          return {
            ok: false,
            error: `${field.label} must be at least ${field.minLength} character${field.minLength === 1 ? "" : "s"}.`,
          };
        }
        if (field.maxLength !== undefined && value.length > field.maxLength) {
          return {
            ok: false,
            error: `${field.label} must be at most ${field.maxLength} character${field.maxLength === 1 ? "" : "s"}.`,
          };
        }
        if (field.format === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
          return { ok: false, error: `${field.label} must be a valid email address.` };
        }
        if (field.format === "uri") {
          try {
            new URL(value);
          } catch {
            return { ok: false, error: `${field.label} must be a valid URI.` };
          }
        }
        if (field.format === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
          return { ok: false, error: `${field.label} must be a valid date.` };
        }
        if (
          field.format === "date-time" &&
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?([zZ]|[+-]\d{2}:\d{2})?$/.test(value)
        ) {
          return { ok: false, error: `${field.label} must be a valid date and time.` };
        }
        defineOwnProperty(content, field.name, value);
        break;
      }
    }
  }

  return { ok: true, content };
}

export function ApprovalStack() {
  useSyncExternalStore(store.subscribeShell, store.getShellSnapshot);
  const [deciding, setDeciding] = useState<Record<string, boolean>>({});
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [userInputDrafts, setUserInputDrafts] = useState<
    Record<string, Record<string, UserInputQuestionDraft>>
  >({});
  const [mcpFormDrafts, setMcpFormDrafts] = useState<
    Record<string, Record<string, McpFormFieldValue>>
  >({});
  const [mcpJsonDrafts, setMcpJsonDrafts] = useState<Record<string, string>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  // One answer per request: a second click must not race the first.
  const inFlightRef = useRef<Set<string>>(new Set());
  const seenAtRef = useRef<Record<string, number>>({});
  const firstActionRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  // Escape must work even when a click on the backdrop left focus on <body>,
  // so the handler lives on the document and reads the latest closure.
  const escapeRef = useRef<() => void>(() => {});
  // Restore the element the user was on before the first approval appeared.
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const headKeyRef = useRef("");

  const requests = store.serverRequests;
  const open = requests.length > 0;
  const head = requests[0];
  const headKey = head ? requestKey(head.id) : "";
  headKeyRef.current = headKey;

  const autoResolutionKeys = JSON.stringify(
    requests
      .filter((req) => req.method === USER_INPUT_REQUEST && parseAutoResolutionMs(req.params) !== null)
      .map((req) => requestKey(req.id)),
  );

  useEffect(() => {
    if (!open) return;
    returnFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      if (target && target.isConnected) target.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!headKey) return;
    const firstBtn = firstActionRef.current;
    if (firstBtn && !firstBtn.disabled) {
      firstBtn.focus();
    } else {
      const list = listRef.current;
      const firstFocusable = list ? getFocusableElements(list)[0] : undefined;
      if (firstFocusable) firstFocusable.focus();
      else list?.focus();
    }
  }, [headKey]);

  useEffect(() => {
    const active = new Set(requests.map((request) => requestKey(request.id)));
    const prune = <T,>(current: Record<string, T>): Record<string, T> => {
      const keys = Object.keys(current);
      if (keys.every((key) => active.has(key))) return current;
      const next: Record<string, T> = {};
      for (const key of keys) {
        if (active.has(key)) {
          defineOwnProperty(next, key, current[key]);
        }
      }
      return next;
    };
    const seen = seenAtRef.current;
    for (const key of Object.keys(seen)) {
      if (!active.has(key)) delete seen[key];
    }
    setFailures(prune);
    setDeciding(prune);
    setUserInputDrafts(prune);
    setMcpFormDrafts(prune);
    setMcpJsonDrafts(prune);
  }, [requests]);

  useEffect(() => {
    const keys = JSON.parse(autoResolutionKeys) as string[];
    if (keys.length === 0) return undefined;
    const now = Date.now();
    for (const key of keys) {
      if (key && ownRecordGet(seenAtRef.current, key) === undefined) {
        defineOwnProperty(seenAtRef.current, key, now);
      }
    }
    setNowMs(now);
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [autoResolutionKeys]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (store.serverRequests.length === 0) return;
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (document.querySelector("dialog[open]") !== null) return;
      if (event.key === "Escape") {
        if (event.repeat || !listRef.current) return;
        const liveHead = store.serverRequests[0];
        if (!liveHead || requestKey(liveHead.id) !== headKeyRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        escapeRef.current();
        return;
      }
      // A click on the backdrop can leave focus on <body>, where the list's own
      // Tab handler never runs. Pull focus back into the card first.
      if (event.key === "Tab") {
        const list = listRef.current;
        const active = document.activeElement;
        if (list && !(active instanceof Node && list.contains(active))) {
          event.preventDefault();
          event.stopPropagation();
          const firstBtn = firstActionRef.current;
          if (firstBtn && !firstBtn.disabled) {
            firstBtn.focus();
          } else {
            const firstFocusable = getFocusableElements(list)[0];
            if (firstFocusable) firstFocusable.focus();
            else list.focus();
          }
        }
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, []);

  escapeRef.current = () => {};
  if (!head) return null;

  const fail = (key: string, err: unknown) => {
    if (!store.serverRequests.some((entry) => requestKey(entry.id) === key)) return;
    setFailures((current) =>
      withOwnProperty(current, key, err instanceof Error ? err.message : String(err)),
    );
  };

  const clearFailure = (key: string) => {
    setFailures((current) => omitKey(current, key));
  };

  const setValidationError = (key: string, message: string) => {
    if (!store.serverRequests.some((entry) => requestKey(entry.id) === key)) return;
    setFailures((current) => withOwnProperty(current, key, message));
  };

  const runRequestAction = async (
    request: PendingServerRequest,
    send: () => Promise<void>,
  ) => {
    const key = requestKey(request.id);
    if (!store.serverRequests.some((entry) => requestKey(entry.id) === key)) return;
    if (inFlightRef.current.has(key)) return;
    inFlightRef.current.add(key);
    setDeciding((current) => withOwnProperty(current, key, true));
    clearFailure(key);
    try {
      await send();
      clearFailure(key);
      // Only drop the dialog once the engine actually received the answer.
      store.resolveServerRequest(request.id);
    } catch (err) {
      // The banner would sit under the approval backdrop, so report inline.
      fail(key, err);
    } finally {
      inFlightRef.current.delete(key);
      setDeciding((current) => omitKey(current, key));
    }
  };

  const decide = (request: PendingServerRequest, decision: Decision) =>
    runRequestAction(request, () =>
      request.method === COMMAND_APPROVAL
        ? respondCommand(request.id, decision)
        : respondFileChange(request.id, decision),
    );

  const decideCommand = (
    request: PendingServerRequest,
    decision: CommandExecutionApprovalDecision,
  ) => runRequestAction(request, () => respondCommand(request.id, decision));

  const decidePermissions = (
    request: PendingServerRequest,
    decision: PermissionDecision,
    grantedProfile?: GrantedPermissionProfile,
  ) => {
    if (decision === "decline") {
      return runRequestAction(request, () =>
        respondPermissions(request.id, { permissions: {}, scope: "turn" }),
      );
    }
    return runRequestAction(request, () =>
      respondPermissions(request.id, {
        permissions: grantedProfile ?? {},
        scope: decision,
      }),
    );
  };

  const cancelUserInput = (request: PendingServerRequest) =>
    runRequestAction(request, () => respondUserInput(request.id, { answers: {} }));

  const submitUserInput = (
    request: PendingServerRequest,
    questions: ReadonlyArray<UserInputQuestionView>,
  ) => {
    const key = requestKey(request.id);
    const cardDraft = ownRecordGet(userInputDrafts, key) ?? {};
    const answers: { [key in string]?: ToolRequestUserInputAnswer } = {};
    for (const q of questions) {
      const raw = userInputAnswerValue(q, ownRecordGet(cardDraft, q.id));
      if (typeof raw !== "string" || raw.trim().length === 0) return;
      defineOwnProperty(answers, q.id, { answers: [raw] });
    }
    return runRequestAction(request, () => respondUserInput(request.id, { answers }));
  };

  const decideMcpElicitation = (
    request: PendingServerRequest,
    response: McpServerElicitationRequestResponse,
  ) => runRequestAction(request, () => respondMcpElicitation(request.id, response));

  const submitMcpForm = (request: PendingServerRequest, view: Extract<McpElicitationView, { mode: "form" }>) => {
    const key = requestKey(request.id);
    if (view.useJsonFallback) {
      const rawJson = ownRecordGet(mcpJsonDrafts, key) ?? "{}";
      let parsed: JsonValue;
      try {
        parsed = JSON.parse(rawJson) as JsonValue;
      } catch (err) {
        const message = err instanceof Error ? err.message : "Invalid JSON.";
        setValidationError(key, `Invalid JSON: ${message}`);
        return;
      }
      return decideMcpElicitation(request, {
        action: "accept",
        content: parsed,
        _meta: null,
      });
    }

    const result = validateAndBuildMcpFormContent(
      view.fields,
      ownRecordGet(mcpFormDrafts, key) ?? {},
    );
    if (!result.ok) {
      setValidationError(key, result.error);
      return;
    }
    return decideMcpElicitation(request, {
      action: "accept",
      content: result.content,
      _meta: null,
    });
  };

  const reject = (request: PendingServerRequest) =>
    runRequestAction(request, () => rejectUnsupported(request.id, request.method));

  escapeRef.current = () => {
    // Escape always answers the request at the top of the stack.
    if (head.method === COMMAND_APPROVAL) {
      const cmdView = parseCommandApprovalView(head.params);
      void decideCommand(head, !cmdView.canDecline && cmdView.canCancel ? "cancel" : "decline");
    } else if (isDecisionMethod(head.method)) void decide(head, "decline");
    else if (head.method === PERMISSIONS_APPROVAL) void decidePermissions(head, "decline");
    else if (head.method === USER_INPUT_REQUEST) void cancelUserInput(head);
    else if (head.method === MCP_ELICITATION) {
      void decideMcpElicitation(head, { action: "cancel", content: null, _meta: null });
    } else void reject(head);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      return;
    }
    if (event.key !== "Tab") return;
    event.preventDefault();
    // The approval is modal: keep Tab inside it so focus cannot reach the
    // composer behind the backdrop. `summary` and links are focusable too.
    const focusables = getFocusableElements(event.currentTarget);
    if (focusables.length === 0) {
      listRef.current?.focus();
      return;
    }
    const active = document.activeElement;
    const index = active instanceof HTMLElement ? focusables.indexOf(active) : -1;
    if (index === -1) {
      (event.shiftKey ? focusables[focusables.length - 1] : focusables[0]).focus();
      return;
    }
    const nextIndex = event.shiftKey
      ? (index - 1 + focusables.length) % focusables.length
      : (index + 1) % focusables.length;
    focusables[nextIndex].focus();
  };

  const updateUserInputQuestion = (
    key: string,
    questionId: string,
    updater: (prev: UserInputQuestionDraft) => UserInputQuestionDraft,
  ) => {
    clearFailure(key);
    setUserInputDrafts((current) => {
      const cardDraft = ownRecordGet(current, key) ?? {};
      const prev = ownRecordGet(cardDraft, questionId) ?? emptyQuestionDraft();
      return withOwnProperty(
        current,
        key,
        withOwnProperty(cardDraft, questionId, updater(prev)),
      );
    });
  };

  const updateMcpField = (key: string, fieldName: string, value: McpFormFieldValue) => {
    clearFailure(key);
    setMcpFormDrafts((current) =>
      withOwnProperty(
        current,
        key,
        withOwnProperty(ownRecordGet(current, key) ?? {}, fieldName, value),
      ),
    );
  };

  const renderPermissionRows = (view: PermissionsView) => (
    <div className="approval-permissions">
      {view.networkEnabled && (
        <div className="approval-permission-row">
          <span className="approval-badge approval-badge--network">network</span>
          <span className="approval-permission-label">Network access</span>
        </div>
      )}
      {view.fsEntries.map((entry, entryIdx) => (
        <div
          key={`${entry.access}-${entry.kindLabel ?? ""}-${entry.label}-${entryIdx}`}
          className="approval-permission-row"
        >
          <span className={`approval-badge approval-badge--${entry.access}`}>
            {entry.access}
          </span>
          {entry.kindLabel && (
            <span className="approval-badge approval-badge--neutral">
              {entry.kindLabel}
            </span>
          )}
          <code className="approval-permission-path">{entry.label}</code>
        </div>
      ))}
      {view.globScanMaxDepth !== null && (
        <div className="approval-permission-row">
          <span className="approval-badge approval-badge--neutral">depth</span>
          <span className="approval-permission-label">
            Glob scan max depth: {view.globScanMaxDepth}
          </span>
        </div>
      )}
    </div>
  );

  const cards = requests.map((request, index) => {
    const key = requestKey(request.id);
    const busy = ownRecordGet(deciding, key) === true;
    const isCommand = request.method === COMMAND_APPROVAL;
    const isFile = request.method === FILE_APPROVAL;
    const isPermissions = request.method === PERMISSIONS_APPROVAL;
    const isUserInput = request.method === USER_INPUT_REQUEST;
    const isMcpElicitation = request.method === MCP_ELICITATION;
    const isSupported = isCommand || isFile || isPermissions || isUserInput || isMcpElicitation;

    const reason = paramString(request.params, "reason");
    const cwd = isCommand || isPermissions ? paramString(request.params, "cwd") : "";
    const grantRoot = isFile ? paramString(request.params, "grantRoot") : "";
    const command = isCommand ? commandText(request.params) : "";
    const commandView = isCommand ? parseCommandApprovalView(request.params) : null;
    const isNetworkAccessOnly = Boolean(
      isCommand && !command && commandView?.networkContext,
    );
    const changes = isFile ? fileChangesFor(request.params, request.threadId) : [];
    const changeText = changes.length > 0 ? fileChangeText(changes) : "";
    const permissionsView = isPermissions ? parsePermissionsView(request.params) : null;
    const userQuestions = isUserInput ? parseUserInputQuestions(request.params) : [];
    const autoResolutionMs = isUserInput ? parseAutoResolutionMs(request.params) : null;
    const mcpView = isMcpElicitation ? parseMcpElicitationView(request.params) : null;

    // Never let the user approve a file patch or empty permission profile they cannot see.
    const blind =
      (isFile && changes.length === 0) || (isPermissions && Boolean(permissionsView?.blind));

    const isOtherThread = Boolean(request.threadId && request.threadId !== store.threadId);
    const otherThread = isOtherThread
      ? (store.threads.find((t) => t.id === request.threadId) ?? null)
      : null;
    const rawOtherThreadLabel = isOtherThread
      ? (otherThread?.name?.trim() || otherThread?.preview?.trim() || request.threadId || "")
      : "";
    const otherThreadLabel = rawOtherThreadLabel ? firstLine(rawOtherThreadLabel, 100) : "";

    const elicitationId = mcpView?.mode === "url" ? mcpView.elicitationId : "";

    const titleId = `approval-title-${index}`;
    const descId = `approval-desc-${index}`;
    const otherThreadId = otherThreadLabel ? `approval-thread-${index}` : "";
    const blindId = blind ? `approval-blind-${index}` : "";
    const metaId =
      cwd || grantRoot || elicitationId || !isSupported ? `approval-meta-${index}` : "";
    const describedBy = [descId, otherThreadId, blindId, metaId].filter(Boolean).join(" ");

    return {
      request,
      index,
      key,
      busy,
      isCommand,
      isFile,
      isPermissions,
      isUserInput,
      isMcpElicitation,
      isSupported,
      reason,
      cwd,
      grantRoot,
      command,
      commandView,
      isNetworkAccessOnly,
      changeText,
      permissionsView,
      userQuestions,
      autoResolutionMs,
      mcpView,
      elicitationId,
      blind,
      isOtherThread,
      rawOtherThreadLabel,
      otherThreadLabel,
      titleId,
      descId,
      otherThreadId,
      blindId,
      metaId,
      describedBy,
    };
  });

  const headCard = cards[0];

  return (
    <div className="approval-stack">
      <div
        className="approval-stack-list"
        ref={listRef}
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={headCard.titleId}
        aria-describedby={headCard.describedBy}
        onKeyDown={handleKeyDown}
      >
        {cards.map((card) => {
          const {
            request,
            index,
            key,
            busy,
            isCommand,
            isFile,
            isPermissions,
            isUserInput,
            isMcpElicitation,
            isSupported,
            reason,
            cwd,
            grantRoot,
            command,
            commandView,
            isNetworkAccessOnly,
            changeText,
            permissionsView,
            userQuestions,
            autoResolutionMs,
            mcpView,
            elicitationId,
            blind,
            isOtherThread,
            rawOtherThreadLabel,
            otherThreadLabel,
            titleId,
            descId,
            otherThreadId,
            blindId,
            metaId,
            describedBy,
          } = card;

          const userCardDraft = ownRecordGet(userInputDrafts, key) ?? {};
          const userInputReady =
            userQuestions.length > 0 &&
            userQuestions.every((q) => {
              const raw = userInputAnswerValue(q, ownRecordGet(userCardDraft, q.id));
              return typeof raw === "string" && raw.trim().length > 0;
            });
          const autoResolutionRemainingMs =
            autoResolutionMs !== null
              ? Math.max(
                  0,
                  autoResolutionMs -
                    (nowMs - (ownRecordGet(seenAtRef.current, key) ?? nowMs)),
                )
              : null;
          const mcpCardDraft = ownRecordGet(mcpFormDrafts, key) ?? {};
          const mcpJsonValue = ownRecordGet(mcpJsonDrafts, key) ?? "{}";
          const failureMessage = ownRecordGet(failures, key);

          const iconClassName =
            isUserInput || isMcpElicitation
              ? "approval-card-icon approval-card-icon--accent"
              : "approval-card-icon";

          return (
            <section
              key={key}
              className="approval-card"
              role="group"
              aria-labelledby={titleId}
              aria-describedby={describedBy}
              aria-busy={busy}
            >
              <header className="approval-card-header">
                <span className={iconClassName}>
                  <Icon name={iconFor(request.method)} size={16} />
                </span>
                <h2 className="approval-card-title" id={titleId}>
                  {titleFor(
                    request.method,
                    mcpView?.serverName ?? "",
                    isNetworkAccessOnly,
                    mcpView?.mode ?? "",
                  )}
                </h2>
              </header>

              <p className="approval-card-desc" id={descId}>
                {descriptionFor(
                  request.method,
                  reason,
                  mcpView?.message ?? "",
                  isNetworkAccessOnly,
                )}
              </p>

              {otherThreadLabel && (
                <p className="approval-card-meta" id={otherThreadId}>
                  <span>from another chat</span>
                  <code className="approval-card-thread-label" title={rawOtherThreadLabel}>
                    {otherThreadLabel}
                  </code>
                </p>
              )}

              {isCommand && (command || !commandView?.networkContext) && (
                <pre className="approval-card-code">
                  {command ? `$ ${command}` : "(command unavailable)"}
                </pre>
              )}

              {isCommand && commandView?.networkContext && (
                <div className="approval-permissions">
                  <div className="approval-permission-row">
                    <span className="approval-badge approval-badge--network">network</span>
                    {commandView.networkContext.protocol && (
                      <span className="approval-badge approval-badge--neutral">
                        {commandView.networkContext.protocol}
                      </span>
                    )}
                    <code className="approval-permission-path">
                      {commandView.networkContext.host || "(host unavailable)"}
                    </code>
                  </div>
                </div>
              )}

              {isCommand &&
                commandView?.additionalPermissions &&
                !commandView.additionalPermissions.blind && (
                  <>
                    <p className="approval-card-meta">
                      <span>additional permissions</span>
                    </p>
                    {renderPermissionRows(commandView.additionalPermissions)}
                  </>
                )}

              {isCommand &&
                commandView &&
                commandView.execpolicyAmendments.map((rule, ruleIdx) => {
                  const displayRule = stripControlChars(rule.join(" ")).trim();
                  return (
                    <p key={`execrule-${ruleIdx}-${displayRule}`} className="approval-card-meta">
                      <span>
                        {commandView.execpolicyAmendments.length > 1
                          ? `proposed rule ${ruleIdx + 1}`
                          : "proposed rule"}
                      </span>
                      <code>{displayRule}</code>
                    </p>
                  );
                })}

              {isFile && changeText && (
                <pre className="approval-card-code approval-card-diff">{changeText}</pre>
              )}

              {isPermissions &&
                permissionsView &&
                !permissionsView.blind &&
                renderPermissionRows(permissionsView)}

              {isUserInput && autoResolutionRemainingMs !== null && (
                <p className="approval-card-meta">
                  <span>
                    {autoResolutionRemainingMs > 0
                      ? `Auto-resolves in ${formatCountdown(autoResolutionRemainingMs)}`
                      : "Auto-resolution pending…"}
                  </span>
                </p>
              )}

              {isUserInput && (
                <div className="approval-questions">
                  {userQuestions.map((q, qIdx) => {
                    const qDraft = ownRecordGet(userCardDraft, q.id) ?? emptyQuestionDraft();
                    const radioName = `approval-radio-${key}-${qIdx}`;
                    const inputId = `approval-input-${key}-${qIdx}`;
                    const otherInputId = `approval-other-${key}-${qIdx}`;
                    const hasOptions = Array.isArray(q.options) && q.options.length > 0;

                    return (
                      <div key={`${q.id}-${qIdx}`} className="approval-question">
                        <div className="approval-question-head">
                          {q.header && (
                            <span className="approval-badge approval-badge--neutral">
                              {q.header}
                            </span>
                          )}
                          {q.question && (
                            <label
                              className="approval-question-prompt"
                              htmlFor={hasOptions ? undefined : inputId}
                            >
                              {q.question}
                            </label>
                          )}
                        </div>

                        {hasOptions && q.options ? (
                          <div
                            className="approval-choices"
                            role="radiogroup"
                            aria-label={q.header || q.question || "Options"}
                          >
                            {q.options.map((opt, optIdx) => {
                              const checked =
                                qDraft.choice === "option" && qDraft.selectedLabel === opt.label;
                              return (
                                <label
                                  key={`${opt.label}-${optIdx}`}
                                  className={
                                    checked
                                      ? "approval-choice approval-choice--selected"
                                      : "approval-choice"
                                  }
                                >
                                  <input
                                    type="radio"
                                    name={radioName}
                                    value={opt.label}
                                    checked={checked}
                                    disabled={busy}
                                    onChange={() =>
                                      updateUserInputQuestion(key, q.id, (prev) => ({
                                        ...prev,
                                        choice: "option",
                                        selectedLabel: opt.label,
                                      }))
                                    }
                                  />
                                  <span className="approval-choice-body">
                                    <span className="approval-choice-label">{opt.label}</span>
                                    {opt.description && (
                                      <span className="approval-choice-desc">
                                        {opt.description}
                                      </span>
                                    )}
                                  </span>
                                </label>
                              );
                            })}

                            {q.isOther && (
                              <label
                                className={
                                  qDraft.choice === "other"
                                    ? "approval-choice approval-choice--selected"
                                    : "approval-choice"
                                }
                              >
                                <input
                                  type="radio"
                                  name={radioName}
                                  value="__other__"
                                  checked={qDraft.choice === "other"}
                                  disabled={busy}
                                  onChange={() =>
                                    updateUserInputQuestion(key, q.id, (prev) => ({
                                      ...prev,
                                      choice: "other",
                                    }))
                                  }
                                />
                                <span className="approval-choice-body">
                                  <span className="approval-choice-label">Other</span>
                                </span>
                              </label>
                            )}

                            {q.isOther && qDraft.choice === "other" && (
                              <div className="approval-input-row">
                                <input
                                  id={otherInputId}
                                  className="approval-input"
                                  type={q.isSecret && !qDraft.revealed ? "password" : "text"}
                                  value={qDraft.otherText}
                                  disabled={busy}
                                  placeholder={
                                    q.isSecret ? "Enter custom secret…" : "Enter custom answer…"
                                  }
                                  aria-label={
                                    q.header ? `${q.header} other answer` : "Other answer"
                                  }
                                  autoComplete="off"
                                  onChange={(e) => {
                                    const nextText = e.currentTarget.value;
                                    updateUserInputQuestion(key, q.id, (prev) => ({
                                      ...prev,
                                      choice: "other",
                                      otherText: nextText,
                                    }));
                                  }}
                                />
                                {q.isSecret && (
                                  <button
                                    type="button"
                                    className="approval-secret-toggle"
                                    aria-label={qDraft.revealed ? "Hide secret" : "Show secret"}
                                    aria-pressed={qDraft.revealed}
                                    disabled={busy}
                                    onClick={() =>
                                      updateUserInputQuestion(key, q.id, (prev) => ({
                                        ...prev,
                                        revealed: !prev.revealed,
                                      }))
                                    }
                                  >
                                    <Icon name="eye" size={14} />
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        ) : (
                          <div className="approval-input-row">
                            <input
                              id={inputId}
                              className="approval-input"
                              type={q.isSecret && !qDraft.revealed ? "password" : "text"}
                              value={qDraft.text}
                              disabled={busy}
                              placeholder={q.isSecret ? "Enter secret…" : "Enter response…"}
                              aria-label={q.question ? undefined : q.header || "Answer"}
                              autoComplete="off"
                              onChange={(e) => {
                                const nextText = e.currentTarget.value;
                                updateUserInputQuestion(key, q.id, (prev) => ({
                                  ...prev,
                                  text: nextText,
                                }));
                              }}
                            />
                            {q.isSecret && (
                              <button
                                type="button"
                                className="approval-secret-toggle"
                                aria-label={qDraft.revealed ? "Hide secret" : "Show secret"}
                                aria-pressed={qDraft.revealed}
                                disabled={busy}
                                onClick={() =>
                                  updateUserInputQuestion(key, q.id, (prev) => ({
                                    ...prev,
                                    revealed: !prev.revealed,
                                  }))
                                }
                              >
                                <Icon name="eye" size={14} />
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {isMcpElicitation && mcpView && (
                <div className="approval-mcp">
                  {mcpView.mode === "url" && (
                    <div className="approval-url-container">
                      <div className="approval-url-box">
                        {mcpView.safeHttpHref ? (
                          <a
                            href={mcpView.safeHttpHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => {
                              const href = mcpView.safeHttpHref;
                              if (!href) return;
                              e.preventDefault();
                              void openExternalUrlSafe(href).catch((err) => fail(key, err));
                            }}
                          >
                            {mcpView.url}
                          </a>
                        ) : (
                          <span>{mcpView.url || "(URL unavailable)"}</span>
                        )}
                      </div>
                      {!mcpView.safeHttpHref && (
                        <div className="approval-url-warning">
                          <span className="approval-badge approval-badge--warning">
                            Unverified URL scheme
                          </span>
                          <span className="approval-url-warning-text">
                            Only http: and https: URLs can be opened as links.
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  {mcpView.mode === "userVerification" && (
                    <div className="approval-url-container">
                      <div className="approval-url-box">
                        {mcpView.title && (
                          <p className="approval-field-label">{mcpView.title}</p>
                        )}
                        <p className="approval-field-desc">{mcpView.message}</p>
                      </div>
                      <div className="approval-url-warning">
                        <span className="approval-badge approval-badge--warning">
                          Verification proof unavailable
                        </span>
                        <span className="approval-url-warning-text">
                          This request requires a device-authenticated challenge response, which is not supported in this client. Decline or cancel to continue safely.
                        </span>
                      </div>
                    </div>
                  )}

                  {mcpView.mode === "form" && mcpView.useJsonFallback && (
                    <div className="approval-form">
                      <div className="approval-field">
                        <label
                          className="approval-field-label"
                          htmlFor={`approval-mcp-json-${key}`}
                        >
                          Response JSON
                        </label>
                        <textarea
                          id={`approval-mcp-json-${key}`}
                          className="approval-textarea"
                          value={mcpJsonValue}
                          disabled={busy}
                          rows={5}
                          spellCheck={false}
                          onChange={(e) => {
                            const nextValue = e.currentTarget.value;
                            clearFailure(key);
                            setMcpJsonDrafts((current) =>
                              withOwnProperty(current, key, nextValue),
                            );
                          }}
                        />
                      </div>
                      {mcpView.requestedSchema != null && (
                        <details className="approval-card-details">
                          <summary>Requested schema</summary>
                          <pre className="approval-card-code">
                            {payloadText(mcpView.requestedSchema)}
                          </pre>
                        </details>
                      )}
                    </div>
                  )}

                  {mcpView.mode === "form" && !mcpView.useJsonFallback && (
                    <div className="approval-form">
                      {mcpView.fields.map((field) => {
                        const fieldId = `approval-mcp-field-${key}-${field.name}`;
                        const fieldDraft = ownRecordGet(mcpCardDraft, field.name);
                        const hasDraft = fieldDraft !== undefined;

                        if (field.kind === "boolean") {
                          const checked = hasDraft ? Boolean(fieldDraft) : field.defaultValue;
                          return (
                            <div key={field.name} className="approval-field">
                              <label
                                className={
                                  checked
                                    ? "approval-check-option approval-choice--selected"
                                    : "approval-check-option"
                                }
                                htmlFor={fieldId}
                              >
                                <input
                                  id={fieldId}
                                  type="checkbox"
                                  checked={checked}
                                  disabled={busy}
                                  onChange={(e) =>
                                    updateMcpField(key, field.name, e.currentTarget.checked)
                                  }
                                />
                                <span className="approval-field-label">
                                  {field.label}
                                  {field.required && (
                                    <span className="approval-required" aria-hidden="true">
                                      *
                                    </span>
                                  )}
                                </span>
                              </label>
                              {field.description && (
                                <p className="approval-field-desc">{field.description}</p>
                              )}
                            </div>
                          );
                        }

                        if (field.kind === "number") {
                          const rawValue = String(hasDraft ? fieldDraft : field.defaultValue);
                          return (
                            <div key={field.name} className="approval-field">
                              <label className="approval-field-label" htmlFor={fieldId}>
                                {field.label}
                                {field.required && (
                                  <span className="approval-required" aria-hidden="true">
                                    *
                                  </span>
                                )}
                              </label>
                              {field.description && (
                                <p className="approval-field-desc">{field.description}</p>
                              )}
                              <input
                                id={fieldId}
                                className="approval-input"
                                type="number"
                                step={field.integer ? 1 : "any"}
                                min={field.minimum}
                                max={field.maximum}
                                value={rawValue}
                                disabled={busy}
                                onChange={(e) =>
                                  updateMcpField(key, field.name, e.currentTarget.value)
                                }
                              />
                            </div>
                          );
                        }

                        if (field.kind === "select") {
                          const currentValue = hasDraft ? String(fieldDraft) : field.defaultValue;
                          const showPlaceholder =
                            !field.required || field.defaultValue === UNSET_SELECT;
                          return (
                            <div key={field.name} className="approval-field">
                              <label className="approval-field-label" htmlFor={fieldId}>
                                {field.label}
                                {field.required && (
                                  <span className="approval-required" aria-hidden="true">
                                    *
                                  </span>
                                )}
                              </label>
                              {field.description && (
                                <p className="approval-field-desc">{field.description}</p>
                              )}
                              <select
                                id={fieldId}
                                className="approval-select"
                                value={currentValue}
                                disabled={busy}
                                onChange={(e) =>
                                  updateMcpField(key, field.name, e.currentTarget.value)
                                }
                              >
                                {showPlaceholder && (
                                  <option value={UNSET_SELECT}>Select an option…</option>
                                )}
                                {field.options.map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                          );
                        }

                        if (field.kind === "multiselect") {
                          const selectedValues = Array.isArray(fieldDraft)
                            ? fieldDraft
                            : field.defaultValue;
                          const selectedSet = new Set(selectedValues);
                          return (
                            <div key={field.name} className="approval-field">
                              <span className="approval-field-label" id={`${fieldId}-label`}>
                                {field.label}
                                {field.required && (
                                  <span className="approval-required" aria-hidden="true">
                                    *
                                  </span>
                                )}
                              </span>
                              {field.description && (
                                <p className="approval-field-desc">{field.description}</p>
                              )}
                              <div
                                className="approval-check-group"
                                role="group"
                                aria-labelledby={`${fieldId}-label`}
                              >
                                {field.options.map((opt) => {
                                  const checked = selectedSet.has(opt.value);
                                  return (
                                    <label
                                      key={opt.value}
                                      className={
                                        checked
                                          ? "approval-check-option approval-choice--selected"
                                          : "approval-check-option"
                                      }
                                    >
                                      <input
                                        type="checkbox"
                                        checked={checked}
                                        disabled={busy}
                                        onChange={(e) => {
                                          const isChecked = e.currentTarget.checked;
                                          const nextSet = new Set(selectedSet);
                                          if (isChecked) nextSet.add(opt.value);
                                          else nextSet.delete(opt.value);
                                          const nextValues = field.options
                                            .map((o) => o.value)
                                            .filter((v) => nextSet.has(v));
                                          updateMcpField(key, field.name, nextValues);
                                        }}
                                      />
                                      <span>{opt.label}</span>
                                    </label>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        }

                        const rawValue = hasDraft ? String(fieldDraft) : field.defaultValue;
                        const displayValue =
                          field.inputType === "datetime-local"
                            ? toDateTimeInputValue(rawValue)
                            : rawValue;
                        return (
                          <div key={field.name} className="approval-field">
                            <label className="approval-field-label" htmlFor={fieldId}>
                              {field.label}
                              {field.required && (
                                <span className="approval-required" aria-hidden="true">
                                  *
                                </span>
                              )}
                            </label>
                            {field.description && (
                              <p className="approval-field-desc">{field.description}</p>
                            )}
                            <input
                              id={fieldId}
                              className="approval-input"
                              type={field.inputType}
                              minLength={field.minLength}
                              maxLength={field.maxLength}
                              value={displayValue}
                              disabled={busy}
                              onChange={(e) =>
                                updateMcpField(key, field.name, e.currentTarget.value)
                              }
                            />
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {mcpView.mode === "unsupported" && (
                    <p className="approval-card-meta">
                      <span>unsupported elicitation mode</span>
                      <code>{mcpView.rawMode || "(missing)"}</code>
                    </p>
                  )}
                </div>
              )}

              {blind && (
                <p className="approval-card-meta" id={blindId}>
                  {isPermissions
                    ? "Permission details are unavailable; approval stays disabled until details are visible."
                    : isOtherThread
                      ? "Diff details from another chat have not arrived yet; approval stays disabled until the patch is visible."
                      : "Diff details have not arrived yet; approval stays disabled until the patch is visible."}
                </p>
              )}

              {failureMessage && (
                <p className="approval-card-error" role="alert">
                  {failureMessage}
                </p>
              )}

              {(cwd || grantRoot || elicitationId) && (
                <p className="approval-card-meta" id={metaId}>
                  {cwd && (
                    <>
                      <span>cwd</span>
                      <code>{cwd}</code>
                    </>
                  )}
                  {grantRoot && (
                    <>
                      <span>allow writes under</span>
                      <code>{grantRoot}</code>
                    </>
                  )}
                  {elicitationId && (
                    <>
                      <span>elicitation</span>
                      <code>{elicitationId}</code>
                    </>
                  )}
                </p>
              )}

              {!isSupported && (
                <p className="approval-card-meta" id={metaId}>
                  <code>{request.method}</code>
                </p>
              )}

              {!isSupported && (
                <details className="approval-card-details">
                  <summary>Request payload</summary>
                  <pre className="approval-card-code">{payloadText(request.params)}</pre>
                </details>
              )}

              <div className="approval-card-actions">
                {isCommand && commandView && (
                  <>
                    {commandView.canDecline && (
                      <button
                        ref={index === 0 ? firstActionRef : undefined}
                        type="button"
                        className="approval-card-deny"
                        disabled={busy}
                        onClick={() => void decideCommand(request, "decline")}
                      >
                        Deny
                      </button>
                    )}
                    {commandView.canCancel && (
                      <button
                        ref={index === 0 ? firstActionRef : undefined}
                        type="button"
                        className="approval-card-deny"
                        disabled={busy}
                        onClick={() => void decideCommand(request, "cancel")}
                      >
                        Cancel
                      </button>
                    )}
                    {commandView.execpolicyAmendments.map((rule, ruleIdx) => {
                      const displayRule = stripControlChars(rule.join(" ")).trim();
                      return (
                        <button
                          key={`exec-amend-${ruleIdx}-${displayRule}`}
                          type="button"
                          className="approval-card-session"
                          disabled={busy || blind}
                          title={displayRule}
                          onClick={() =>
                            void decideCommand(request, {
                              acceptWithExecpolicyAmendment: { execpolicy_amendment: rule },
                            })
                          }
                        >
                          {commandView.execpolicyAmendments.length > 1
                            ? `Allow rule ${ruleIdx + 1}`
                            : "Allow & save rule"}
                        </button>
                      );
                    })}
                    {commandView.networkPolicyAmendments.map((amendment, amendIdx) => {
                      const cleanHost = stripControlChars(amendment.host).trim();
                      const hostPreview = firstLine(cleanHost, 32);
                      const isAllow = amendment.action === "allow";
                      return (
                        <button
                          key={`net-amend-${amendment.action}-${cleanHost}-${amendIdx}`}
                          type="button"
                          className={isAllow ? "approval-card-session" : "approval-card-deny"}
                          disabled={busy || (isAllow && blind)}
                          title={`${amendment.action} ${cleanHost}`}
                          onClick={() =>
                            void decideCommand(request, {
                              applyNetworkPolicyAmendment: {
                                network_policy_amendment: amendment,
                              },
                            })
                          }
                        >
                          {isAllow ? `Always allow ${hostPreview}` : `Always deny ${hostPreview}`}
                        </button>
                      );
                    })}
                    {commandView.canAcceptForSession && (
                      <button
                        type="button"
                        className="approval-card-session"
                        disabled={busy || blind}
                        onClick={() => void decideCommand(request, "acceptForSession")}
                      >
                        Allow for session
                      </button>
                    )}
                    {commandView.canAccept && (
                      <button
                        type="button"
                        className="approval-card-allow"
                        disabled={busy || blind}
                        onClick={() => void decideCommand(request, "accept")}
                      >
                        Allow once
                      </button>
                    )}
                  </>
                )}

                {isFile && (
                  <>
                    <button
                      ref={index === 0 ? firstActionRef : undefined}
                      type="button"
                      className="approval-card-deny"
                      disabled={busy}
                      onClick={() => void decide(request, "decline")}
                    >
                      Deny
                    </button>
                    <button
                      type="button"
                      className="approval-card-session"
                      disabled={busy || blind}
                      onClick={() => void decide(request, "acceptForSession")}
                    >
                      Allow for session
                    </button>
                    <button
                      type="button"
                      className="approval-card-allow"
                      disabled={busy || blind}
                      onClick={() => void decide(request, "accept")}
                    >
                      Allow once
                    </button>
                  </>
                )}

                {isPermissions && permissionsView && (
                  <>
                    <button
                      ref={index === 0 ? firstActionRef : undefined}
                      type="button"
                      className="approval-card-deny"
                      disabled={busy}
                      onClick={() => void decidePermissions(request, "decline")}
                    >
                      Deny
                    </button>
                    <button
                      type="button"
                      className="approval-card-session"
                      disabled={busy || blind}
                      onClick={() =>
                        void decidePermissions(
                          request,
                          "session",
                          permissionsView.grantedProfile,
                        )
                      }
                    >
                      Allow for session
                    </button>
                    <button
                      type="button"
                      className="approval-card-allow"
                      disabled={busy || blind}
                      onClick={() =>
                        void decidePermissions(request, "turn", permissionsView.grantedProfile)
                      }
                    >
                      Allow once
                    </button>
                  </>
                )}

                {isUserInput && (
                  <>
                    <button
                      ref={index === 0 ? firstActionRef : undefined}
                      type="button"
                      className="approval-card-deny"
                      disabled={busy}
                      onClick={() => void cancelUserInput(request)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="approval-card-allow"
                      disabled={busy || !userInputReady}
                      onClick={() => void submitUserInput(request, userQuestions)}
                    >
                      Submit
                    </button>
                  </>
                )}

                {isMcpElicitation && mcpView && (
                  <>
                    <button
                      ref={index === 0 ? firstActionRef : undefined}
                      type="button"
                      className="approval-card-deny"
                      disabled={busy}
                      onClick={() =>
                        void decideMcpElicitation(request, {
                          action: "cancel",
                          content: null,
                          _meta: null,
                        })
                      }
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="approval-card-deny"
                      disabled={busy}
                      onClick={() =>
                        void decideMcpElicitation(request, {
                          action: "decline",
                          content: null,
                          _meta: null,
                        })
                      }
                    >
                      Decline
                    </button>
                    {mcpView.mode === "url" && (
                      <button
                        type="button"
                        className="approval-card-allow"
                        disabled={busy || !mcpView.safeHttpHref}
                        onClick={() =>
                          void decideMcpElicitation(request, {
                            action: "accept",
                            content: null,
                            _meta: null,
                          })
                        }
                      >
                        Approve &amp; continue
                      </button>
                    )}
                    {mcpView.mode === "userVerification" && (
                      <button
                        type="button"
                        className="approval-card-allow"
                        disabled={true}
                        title="Device-authenticated verification proof is unavailable in this client"
                        onClick={() =>
                          void decideMcpElicitation(request, {
                            action: "accept",
                            content: null,
                            _meta: null,
                          })
                        }
                      >
                        Accept
                      </button>
                    )}
                    {mcpView.mode === "form" && (
                      <button
                        type="button"
                        className="approval-card-allow"
                        disabled={busy}
                        onClick={() => void submitMcpForm(request, mcpView)}
                      >
                        Submit
                      </button>
                    )}
                  </>
                )}

                {!isSupported && (
                  <button
                    ref={index === 0 ? firstActionRef : undefined}
                    type="button"
                    className="approval-card-deny"
                    disabled={busy}
                    onClick={() => void reject(request)}
                  >
                    Decline and stop turn
                  </button>
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
