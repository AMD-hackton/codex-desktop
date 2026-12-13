import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import { rejectUnsupported, respondCommand, respondFileChange } from "../lib/api/approvals";
import { store } from "../store/appStore";
import type { PendingServerRequest } from "../store/appStore";
import { Icon } from "./icons";
import "./approval.css";

const COMMAND_APPROVAL = "item/commandExecution/requestApproval";
const FILE_APPROVAL = "item/fileChange/requestApproval";

type Decision = "accept" | "acceptForSession" | "decline";

type FileChangeView = {
  path: string;
  diff: string;
};

/** Ids arrive as either numbers or strings; keep the tag so they never collide. */
function requestKey(id: number | string): string {
  return `${typeof id}:${id}`;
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
function fileChangesFor(params: unknown): FileChangeView[] {
  const itemId = paramString(params, "itemId");
  if (!itemId) return [];
  const item = store.items.find((candidate) => candidate.id === itemId);
  const raw: unknown = item?.raw;
  if (typeof raw !== "object" || raw === null) return [];
  const changes = (raw as { changes?: unknown }).changes;
  if (!Array.isArray(changes)) return [];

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
      kind?.type === "update" && typeof kind.move_path === "string"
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
  return text.length > 200_000 ? `${text.slice(0, 200_000)}\n… truncated` : text;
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

  const requests = store.serverRequests;
  const head = requests[0];
  const headKey = head ? requestKey(head.id) : "";

  useEffect(() => {
    if (!headKey) return;
    firstActionRef.current?.focus();
  }, [headKey]);

  // Restore the element the user was on before the first approval appeared.
  const returnFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    returnFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => returnFocusRef.current?.focus?.();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (store.serverRequests.length === 0) return;
      if (event.key === "Escape") {
        event.preventDefault();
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
          firstActionRef.current?.focus();
        }
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  if (!head) return null;

  const fail = (key: string, err: unknown) => {
    setFailures((current) => ({
      ...current,
      [key]: err instanceof Error ? err.message : String(err),
    }));
  };

  const decide = async (request: PendingServerRequest, decision: Decision) => {
    const key = requestKey(request.id);
    if (inFlightRef.current.has(key)) return;
    inFlightRef.current.add(key);
    setDeciding((current) => ({ ...current, [key]: true }));
    try {
      if (request.method === COMMAND_APPROVAL) {
        await respondCommand(request.id, decision);
      } else {
        await respondFileChange(request.id, decision);
      }
      // Only drop the dialog once the engine actually received the answer.
      store.resolveServerRequest(request.id);
    } catch (err) {
      // The banner would sit under the approval backdrop, so report inline.
      fail(key, err);
    } finally {
      inFlightRef.current.delete(key);
      setDeciding((current) => ({ ...current, [key]: false }));
    }
  };

  const reject = async (request: PendingServerRequest) => {
    const key = requestKey(request.id);
    if (inFlightRef.current.has(key)) return;
    inFlightRef.current.add(key);
    setDeciding((current) => ({ ...current, [key]: true }));
    try {
      await rejectUnsupported(request.id, request.method);
      store.resolveServerRequest(request.id);
    } catch (err) {
      fail(key, err);
    } finally {
      inFlightRef.current.delete(key);
      setDeciding((current) => ({ ...current, [key]: false }));
    }
  };

  escapeRef.current = () => {
    // Escape always answers the request at the top of the stack.
    if (isDecisionMethod(head.method)) void decide(head, "decline");
    else void reject(head);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    // The approval is modal: keep Tab inside it so focus cannot reach the
    // composer behind the backdrop. `summary` and links are focusable too.
    const focusables = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(
        "button:not([disabled]), summary, a[href]",
      ),
    );
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const headTitleId = "approval-title-0";
  const headDescriptionId = "approval-desc-0";

  return (
    <div className="approval-stack">
      <div
        className="approval-stack-list"
        ref={listRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={headTitleId}
        aria-describedby={headDescriptionId}
        onKeyDown={handleKeyDown}
      >
        {requests.map((request, index) => {
          const key = requestKey(request.id);
          const busy = deciding[key] === true;
          const isCommand = request.method === COMMAND_APPROVAL;
          const isFile = request.method === FILE_APPROVAL;
          const isDecision = isCommand || isFile;
          const reason = paramString(request.params, "reason");
          const cwd = isCommand ? paramString(request.params, "cwd") : "";
          const grantRoot = isFile ? paramString(request.params, "grantRoot") : "";
          const command = isCommand ? commandText(request.params) : "";
          const changes = isFile ? fileChangesFor(request.params) : [];
          const changeText = changes.length > 0 ? fileChangeText(changes) : "";
          // Never let the user approve a file patch they cannot see.
          const blind = isFile && changes.length === 0;
          const titleId = `approval-title-${index}`;
          const descriptionId = `approval-desc-${index}`;

          return (
            <section
              key={key}
              className="approval-card"
              role="group"
              aria-labelledby={titleId}
              aria-describedby={descriptionId}
              aria-busy={busy}
            >
              <header className="approval-card-header">
                <span className="approval-card-icon">
                  <Icon name="alert" size={16} />
                </span>
                <h3 className="approval-card-title" id={titleId}>
                  {titleFor(request.method)}
                </h3>
              </header>

              <p className="approval-card-desc" id={descriptionId}>
                {descriptionFor(request.method, reason)}
              </p>

              {isCommand && (
                <pre className="approval-card-code">
                  {command ? `$ ${command}` : "(command unavailable)"}
                </pre>
              )}

              {isFile && changeText && (
                <pre className="approval-card-code approval-card-diff">{changeText}</pre>
              )}

              {isFile && changes.length === 0 && (
                <p className="approval-card-meta">
                  Changes are still loading; accepting will grant the whole patch.
                </p>
              )}

              {failures[key] && (
                <p className="approval-card-error" role="alert">
                  {failures[key]}
                </p>
              )}

              {(cwd || grantRoot) && (
                <p className="approval-card-meta">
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
                <p className="approval-card-meta">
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
