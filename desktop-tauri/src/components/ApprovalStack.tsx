import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import { rejectUnsupported, respondCommand, respondFileChange } from "../lib/api/approvals";
import { clampText } from "../lib/format/safeText";
import { store } from "../store/appStore";
import type { PendingServerRequest } from "../store/appStore";
import { Icon } from "./icons";
import "./approval.css";

const COMMAND_APPROVAL = "item/commandExecution/requestApproval";
const FILE_APPROVAL = "item/fileChange/requestApproval";
const FOCUSABLE_SELECTOR = "button:not([disabled]), summary, a[href]";

type Decision = "accept" | "acceptForSession" | "decline";

type FileChangeView = {
  path: string;
  diff: string;
};

/** Ids arrive as either numbers or strings; keep the tag so they never collide. */
function requestKey(id: number | string): string {
  return `${typeof id}:${id}`;
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!Object.hasOwn(record, key)) return record;
  const { [key]: _omitted, ...rest } = record;
  return rest;
}

function firstLine(text: string, maxChars = 100): string {
  const line = text.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!line) return "";
  const { text: sliced, truncated } = clampText(line, maxChars);
  return truncated ? `${sliced}…` : sliced;
}

function paramString(params: unknown, field: string): string {
  if (typeof params !== "object" || params === null) return "";
  const value = (params as Record<string, unknown>)[field];
  return typeof value === "string" ? value : "";
}

function commandText(params: unknown): string {
  if (typeof params !== "object" || params === null) return "";
  const command = (params as { command?: unknown }).command;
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

function titleFor(method: string): string {
  if (method === COMMAND_APPROVAL) return "Approve command";
  if (method === FILE_APPROVAL) return "Approve file changes";
  return "Engine needs input";
}

function descriptionFor(method: string, reason: string): string {
  if (reason) return reason;
  if (method === COMMAND_APPROVAL) return "Codex wants to run a command in your workspace.";
  if (method === FILE_APPROVAL) return "Codex wants to apply file changes in your workspace.";
  return "This request kind has no UI yet, so the only safe action is to decline and let the turn stop.";
}

function isDecisionMethod(method: string): boolean {
  return method === COMMAND_APPROVAL || method === FILE_APPROVAL;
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
    if (typeof change !== "object" || change === null) continue;
    const record = change as { path?: unknown; kind?: unknown; diff?: unknown };
    if (typeof record.path !== "string" || record.path.length === 0) continue;

    const kind =
      typeof record.kind === "object" && record.kind !== null
        ? (record.kind as { type?: unknown; move_path?: unknown })
        : null;
    const symbol = kind?.type === "add" ? "+" : kind?.type === "delete" ? "-" : "~";
    const move =
      kind?.type === "update" &&
      typeof kind.move_path === "string" &&
      kind.move_path.length > 0
        ? ` \u2192 ${kind.move_path}`
        : "";
    const diff = typeof record.diff === "string" ? record.diff : "";
    views.push({ path: `${symbol} ${record.path}${move}`, diff });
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

export function ApprovalStack() {
  useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [deciding, setDeciding] = useState<Record<string, boolean>>({});
  const [failures, setFailures] = useState<Record<string, string>>({});
  // One answer per request: a second click must not race the first.
  const inFlightRef = useRef<Set<string>>(new Set());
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
      const firstFocusable = list?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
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
        if (active.has(key)) next[key] = current[key];
      }
      return next;
    };
    setFailures(prune);
    setDeciding(prune);
  }, [requests]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (store.serverRequests.length === 0) return;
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
            const firstFocusable = list.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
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
    setFailures((current) => ({
      ...current,
      [key]: err instanceof Error ? err.message : String(err),
    }));
  };

  const clearFailure = (key: string) => {
    setFailures((current) => omitKey(current, key));
  };

  const decide = async (request: PendingServerRequest, decision: Decision) => {
    const key = requestKey(request.id);
    if (!store.serverRequests.some((entry) => requestKey(entry.id) === key)) return;
    if (inFlightRef.current.has(key)) return;
    inFlightRef.current.add(key);
    setDeciding((current) => ({ ...current, [key]: true }));
    clearFailure(key);
    try {
      if (request.method === COMMAND_APPROVAL) {
        await respondCommand(request.id, decision);
      } else {
        await respondFileChange(request.id, decision);
      }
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

  const reject = async (request: PendingServerRequest) => {
    const key = requestKey(request.id);
    if (!store.serverRequests.some((entry) => requestKey(entry.id) === key)) return;
    if (inFlightRef.current.has(key)) return;
    inFlightRef.current.add(key);
    setDeciding((current) => ({ ...current, [key]: true }));
    clearFailure(key);
    try {
      await rejectUnsupported(request.id, request.method);
      clearFailure(key);
      store.resolveServerRequest(request.id);
    } catch (err) {
      fail(key, err);
    } finally {
      inFlightRef.current.delete(key);
      setDeciding((current) => omitKey(current, key));
    }
  };

  escapeRef.current = () => {
    // Escape always answers the request at the top of the stack.
    if (isDecisionMethod(head.method)) void decide(head, "decline");
    else void reject(head);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    event.preventDefault();
    // The approval is modal: keep Tab inside it so focus cannot reach the
    // composer behind the backdrop. `summary` and links are focusable too.
    const focusables = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
    );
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

  const cards = requests.map((request, index) => {
    const key = requestKey(request.id);
    const busy = deciding[key] === true;
    const isCommand = request.method === COMMAND_APPROVAL;
    const isFile = request.method === FILE_APPROVAL;
    const isDecision = isCommand || isFile;
    const reason = paramString(request.params, "reason");
    const cwd = isCommand ? paramString(request.params, "cwd") : "";
    const grantRoot = isFile ? paramString(request.params, "grantRoot") : "";
    const command = isCommand ? commandText(request.params) : "";
    const changes = isFile ? fileChangesFor(request.params, request.threadId) : [];
    const changeText = changes.length > 0 ? fileChangeText(changes) : "";
    // Never let the user approve a file patch they cannot see.
    const blind = isFile && changes.length === 0;
    const isOtherThread = Boolean(request.threadId && request.threadId !== store.threadId);
    const otherThread = isOtherThread
      ? (store.threads.find((t) => t.id === request.threadId) ?? null)
      : null;
    const rawOtherThreadLabel = isOtherThread
      ? (otherThread?.name?.trim() || otherThread?.preview?.trim() || request.threadId || "")
      : "";
    const otherThreadLabel = rawOtherThreadLabel ? firstLine(rawOtherThreadLabel, 100) : "";

    const titleId = `approval-title-${index}`;
    const descId = `approval-desc-${index}`;
    const otherThreadId = otherThreadLabel ? `approval-thread-${index}` : "";
    const blindId = blind ? `approval-blind-${index}` : "";
    const metaId = cwd || grantRoot || !isDecision ? `approval-meta-${index}` : "";
    const describedBy = [descId, otherThreadId, blindId, metaId].filter(Boolean).join(" ");

    return {
      request,
      index,
      key,
      busy,
      isCommand,
      isFile,
      isDecision,
      reason,
      cwd,
      grantRoot,
      command,
      changeText,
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
            isDecision,
            reason,
            cwd,
            grantRoot,
            command,
            changeText,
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
                <span className="approval-card-icon">
                  <Icon name="alert" size={16} />
                </span>
                <h2 className="approval-card-title" id={titleId}>
                  {titleFor(request.method)}
                </h2>
              </header>

              <p className="approval-card-desc" id={descId}>
                {descriptionFor(request.method, reason)}
              </p>

              {otherThreadLabel && (
                <p className="approval-card-meta" id={otherThreadId}>
                  <span>from another chat</span>
                  <code className="approval-card-thread-label" title={rawOtherThreadLabel}>
                    {otherThreadLabel}
                  </code>
                </p>
              )}

              {isCommand && (
                <pre className="approval-card-code">
                  {command ? `$ ${command}` : "(command unavailable)"}
                </pre>
              )}

              {isFile && changeText && (
                <pre className="approval-card-code approval-card-diff">{changeText}</pre>
              )}

              {blind && (
                <p className="approval-card-meta" id={blindId}>
                  {isOtherThread
                    ? "Diff details from another chat have not arrived yet; approval stays disabled until the patch is visible."
                    : "Diff details have not arrived yet; approval stays disabled until the patch is visible."}
                </p>
              )}

              {failures[key] && (
                <p className="approval-card-error" role="alert">
                  {failures[key]}
                </p>
              )}

              {(cwd || grantRoot) && (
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
                </p>
              )}

              {!isDecision && (
                <p className="approval-card-meta" id={metaId}>
                  <code>{request.method}</code>
                </p>
              )}

              {!isDecision && (
                <details className="approval-card-details">
                  <summary>Request payload</summary>
                  <pre className="approval-card-code">{payloadText(request.params)}</pre>
                </details>
              )}

              <div className="approval-card-actions">
                {isDecision ? (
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
                ) : (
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
