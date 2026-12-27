import { invoke } from "@tauri-apps/api/core";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import {
  buildHtmlExport,
  buildJsonExport,
  buildMarkdownExport,
  exportExtensionForFormat,
  fetchConversationSummary,
  saveExportToWorkspace,
  type ConversationExportResult,
  type ExportFormat,
} from "../../lib/api/distribution";
import { validateSingleEntryName } from "../../lib/api/files";
import { readThread } from "../../lib/api/threads";
import { desktopUpdaterInfo, normalizeDesktopVersion } from "../../lib/api/updater";
import type { ConversationSummary } from "../../lib/protocol/ConversationSummary";
import type { Thread } from "../../lib/protocol/v2/Thread";
import { store } from "../../store/appStore";
import { Icon } from "../icons";
import "./share-dialog.css";

export interface ShareConversationDialogProps {
  open: boolean;
  onClose: () => void;
  thread: Thread | null;
  workspaceRoot: string | null;
  appVersion?: string | null;
}

type DialogExportFormat = ExportFormat | "text";

const FORMAT_OPTIONS: ReadonlyArray<{
  id: DialogExportFormat;
  label: string;
  mimeType: string;
}> = [
  { id: "markdown", label: "Markdown", mimeType: "text/markdown;charset=utf-8" },
  { id: "text", label: "Plain text", mimeType: "text/plain;charset=utf-8" },
  { id: "json", label: "JSON", mimeType: "application/json;charset=utf-8" },
  { id: "html", label: "HTML", mimeType: "text/html;charset=utf-8" },
];

const COPY_FEEDBACK_MS = 1600;

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return msg;
  }
  return String(err);
}

function replaceExportExtension(
  currentName: string,
  nextFormat: DialogExportFormat,
): string {
  const nextExt =
    nextFormat === "text" ? "txt" : exportExtensionForFormat(nextFormat);
  const trimmed = currentName.trim();
  if (!trimmed) return "";
  if (/\.(?:md|markdown|txt|json|html|htm)$/i.test(trimmed)) {
    return trimmed.replace(/\.(?:md|markdown|txt|json|html|htm)$/i, `.${nextExt}`);
  }
  return `${trimmed}.${nextExt}`;
}

function markdownToPlainText(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*`{3,}/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    const cleaned = line
      .replace(/^#{1,6}[ \t]+/, "")
      .replace(/^>[ \t]?/, "")
      .replace(/\[([^\]\r\n]+)\]\(([^)\r\n]+)\)/g, "$1 ($2)")
      .replace(/\*\*([^*\r\n]+)\*\*/g, "$1")
      .replace(/`([^`\r\n]+)`/g, "$1");
    out.push(cleaned);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

export function ShareConversationDialog({
  open,
  onClose,
  thread,
  workspaceRoot,
  appVersion = null,
}: ShareConversationDialogProps): ReactElement | null {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const firstTabRef = useRef<HTMLButtonElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const pointerDownOnBackdropRef = useRef(false);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const sessionRef = useRef(0);

  const subscribeStore = useCallback(
    (listener: () => void) => (open ? store.subscribe(listener) : () => {}),
    [open],
  );
  const getStoreSnapshot = useCallback(
    () => (open ? store.getSnapshot() : 0),
    [open],
  );
  useSyncExternalStore(subscribeStore, getStoreSnapshot);
  const [format, setFormat] = useState<DialogExportFormat>("markdown");
  const [redact, setRedact] = useState(true);
  const [summary, setSummary] = useState<ConversationSummary | null>(null);
  const [hydratedThread, setHydratedThread] = useState<Thread | null>(null);
  const [loadingMeta, setLoadingMeta] = useState(false);
  const [fetchedVersion, setFetchedVersion] = useState<string | null>(null);

  const [filename, setFilename] = useState("");
  const [filenameEdited, setFilenameEdited] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const downloadingRef = useRef(false);
  const [downloading, setDownloading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pendingOverwritePath, setPendingOverwritePath] = useState<string | null>(null);
  const [saveSuccessPath, setSaveSuccessPath] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const titleId = useId();
  const filenameId = useId();
  const previewLabelId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!open || appVersion || fetchedVersion) return;
    let cancelled = false;
    desktopUpdaterInfo()
      .then((info) => {
        if (!cancelled && info?.currentVersion) {
          setFetchedVersion(info.currentVersion);
        }
      })
      .catch(() => {
        // Running outside Tauri shell falls back to FALLBACK_DESKTOP_VERSION.
      });
    return () => {
      cancelled = true;
    };
  }, [open, appVersion, fetchedVersion]);

  const resolvedAppVersion = normalizeDesktopVersion(appVersion ?? fetchedVersion);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const threadRef = useRef(thread);
  threadRef.current = thread;
  const threadId = thread?.id ?? null;

  useEffect(() => {
    let cancelled = false;
    sessionRef.current += 1;
    const session = sessionRef.current;
    pointerDownOnBackdropRef.current = false;

    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }

    downloadingRef.current = false;
    setDownloading(false);
    setCopied(false);
    setCopyError(null);
    setSaving(false);
    setPendingOverwritePath(null);
    setSaveSuccessPath(null);
    setSaveError(null);

    const currentThread = threadRef.current;
    if (!open || !currentThread) {
      setSummary(null);
      setHydratedThread(null);
      setLoadingMeta(false);
      return () => {
        cancelled = true;
      };
    }

    setFormat("markdown");
    setRedact(true);
    setFilename("");
    setFilenameEdited(false);
    setSummary(null);
    setHydratedThread(null);

    const needsTurns =
      !Array.isArray(currentThread.turns) || currentThread.turns.length === 0;
    setLoadingMeta(true);

    const summaryPromise = fetchConversationSummary({
      conversationId: currentThread.id,
    }).catch(() => null);
    const turnsPromise = needsTurns
      ? readThread({ threadId: currentThread.id, includeTurns: true }).catch(() => null)
      : Promise.resolve(null);

    void Promise.all([summaryPromise, turnsPromise]).then(([summaryRes, readRes]) => {
      if (cancelled || !mountedRef.current || sessionRef.current !== session) return;
      if (summaryRes?.summary) {
        setSummary(summaryRes.summary);
      }
      if (
        readRes?.thread &&
        Array.isArray(readRes.thread.turns) &&
        readRes.thread.turns.length > 0
      ) {
        setHydratedThread(readRes.thread);
      }
      setLoadingMeta(false);
    });

    return () => {
      cancelled = true;
    };
  }, [open, threadId]);

  useEffect(() => {
    if (open) {
      firstTabRef.current?.focus();
    }
  }, [open]);

  const activeFormat: DialogExportFormat = format;

  const effectiveThread = hydratedThread ?? thread;
  const liveItems =
    open && effectiveThread && store.threadId === effectiveThread.id
      ? store.items
      : undefined;

  const exportResult: ConversationExportResult | null = useMemo(() => {
    if (!open || !effectiveThread) return null;
    switch (activeFormat) {
      case "markdown":
        return buildMarkdownExport({
          thread: effectiveThread,
          summary,
          redact,
          items: liveItems,
        });
      case "text": {
        const mdExport = buildMarkdownExport({
          thread: effectiveThread,
          summary,
          redact,
          items: liveItems,
        });
        return {
          content: markdownToPlainText(mdExport.content),
          redaction: mdExport.redaction,
          suggestedFilename: mdExport.suggestedFilename.replace(/\.md$/i, ".txt"),
        };
      }
      case "json":
        return buildJsonExport({
          thread: effectiveThread,
          summary,
          redact,
          appVersion: resolvedAppVersion,
          items: liveItems,
        });
      case "html":
        return buildHtmlExport({
          thread: effectiveThread,
          summary,
          redact,
          items: liveItems,
        });
    }
  }, [open, effectiveThread, summary, redact, activeFormat, liveItems, resolvedAppVersion]);

  useEffect(() => {
    if (!open || !exportResult) return;
    if (!filenameEdited) {
      setFilename(exportResult.suggestedFilename);
    }
  }, [open, exportResult, filenameEdited]);

  if (!open) {
    return null;
  }

  const handleFormatChange = (nextFormat: DialogExportFormat) => {
    setFormat(nextFormat);
    setCopied(false);
    setCopyError(null);
    setPendingOverwritePath(null);
    setSaveSuccessPath(null);
    setSaveError(null);
    if (filenameEdited) {
      setFilename((prev) => replaceExportExtension(prev, nextFormat));
    }
  };

  const handleTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" ? 1 : -1;
    const nextIndex = (index + delta + FORMAT_OPTIONS.length) % FORMAT_OPTIONS.length;
    const nextOption = FORMAT_OPTIONS[nextIndex];
    if (nextOption) {
      handleFormatChange(nextOption.id);
    }
  };

  const handleCopy = async () => {
    if (!exportResult) return;
    setCopyError(null);
    try {
      const clipboard = navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== "function") {
        setCopyError("Clipboard access is unavailable in this environment.");
        return;
      }
      await clipboard.writeText(exportResult.content);
      if (!mountedRef.current) return;
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) {
          setCopied(false);
        }
      }, COPY_FEEDBACK_MS);
    } catch (err) {
      if (!mountedRef.current) return;
      setCopyError(errorMessage(err) || "Could not copy export to clipboard.");
    }
  };

  const handleDownload = async () => {
    if (!exportResult || downloadingRef.current) return;
    const option =
      FORMAT_OPTIONS.find((item) => item.id === activeFormat) ?? FORMAT_OPTIONS[0];
    let targetName = exportResult.suggestedFilename;
    try {
      targetName = validateSingleEntryName(filename);
    } catch {
      targetName = exportResult.suggestedFilename;
    }

    const session = sessionRef.current;
    downloadingRef.current = true;
    setDownloading(true);
    setSaveError(null);
    setSaveSuccessPath(null);

    try {
      const isTauri =
        typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
      if (isTauri) {
        try {
          const savedPath = await invoke<string | null>("save_export_file", {
            defaultName: targetName,
            content: exportResult.content,
          });
          if (!mountedRef.current || sessionRef.current !== session) return;
          if (
            savedPath === null ||
            savedPath === undefined ||
            (typeof savedPath === "string" && !savedPath.trim())
          ) {
            return;
          }
          setSaveSuccessPath(savedPath);
          return;
        } catch (err) {
          if (!mountedRef.current || sessionRef.current !== session) return;
          setSaveError(errorMessage(err) || "Failed to save export file.");
          return;
        }
      }

      if (!mountedRef.current || sessionRef.current !== session) return;
      const blob = new Blob([exportResult.content], { type: option.mimeType });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = targetName;
      link.style.display = "none";
      document.body.appendChild(link);
      try {
        link.click();
      } finally {
        link.remove();
        window.setTimeout(() => {
          URL.revokeObjectURL(url);
        }, 1000);
      }
    } finally {
      if (mountedRef.current && sessionRef.current === session) {
        downloadingRef.current = false;
        setDownloading(false);
      }
    }
  };

  const trimmedWorkspaceRoot =
    typeof workspaceRoot === "string" ? workspaceRoot.trim() : "";
  const hasWorkspaceRoot = trimmedWorkspaceRoot.length > 0;

  const performSaveToWorkspace = async (overwrite: boolean) => {
    if (!exportResult || !hasWorkspaceRoot || saving) return;
    const session = sessionRef.current;
    setSaving(true);
    setSaveError(null);
    setSaveSuccessPath(null);
    if (overwrite) {
      setPendingOverwritePath(null);
    }

    try {
      const result = await saveExportToWorkspace({
        workspaceRoot: trimmedWorkspaceRoot,
        filename,
        content: exportResult.content,
        overwrite,
      });
      if (!mountedRef.current || sessionRef.current !== session) return;
      if (result.status === "exists") {
        setPendingOverwritePath(result.path);
      } else {
        setPendingOverwritePath(null);
        setSaveSuccessPath(result.path);
      }
    } catch (err) {
      if (!mountedRef.current || sessionRef.current !== session) return;
      setSaveError(errorMessage(err) || "Failed to save export to workspace.");
    } finally {
      if (mountedRef.current && sessionRef.current === session) {
        setSaving(false);
      }
    }
  };

  const threadTitle =
    effectiveThread?.name?.trim() ||
    summary?.preview?.trim() ||
    effectiveThread?.preview?.trim() ||
    "Untitled conversation";

  const lineCount = exportResult ? exportResult.content.split("\n").length : 0;
  const charCount = exportResult ? exportResult.content.length : 0;

  return (
    <dialog
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="share-dialog"
      onClose={() => {
        if (dialogRef.current?.open) return;
        if (openRef.current) onClose();
      }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => {
        pointerDownOnBackdropRef.current =
          event.button === 0 && event.target === dialogRef.current;
      }}
      onPointerCancel={() => {
        pointerDownOnBackdropRef.current = false;
      }}
      onClick={(event) => {
        const startedOnBackdrop = pointerDownOnBackdropRef.current;
        pointerDownOnBackdropRef.current = false;
        if (startedOnBackdrop && event.target === dialogRef.current) {
          onClose();
        }
      }}
    >
      <div className="share-dialog__shell">
        <header className="share-dialog__header">
          <div className="share-dialog__header-main">
            <span className="share-dialog__header-icon">
              <Icon name="share" size={15} />
            </span>
            <div className="share-dialog__title-group">
              <h2 id={titleId} className="share-dialog__title">
                Export Conversation
              </h2>
              <p className="share-dialog__subtitle" title={threadTitle}>
                {effectiveThread ? threadTitle : "No conversation selected"}
                {loadingMeta ? " · Updating summary…" : ""}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="share-dialog__close"
            onClick={onClose}
            aria-label="Close export dialog"
            title="Close"
          >
            <Icon name="x" size={16} />
          </button>
        </header>

        <div className="share-dialog__body">
          {!effectiveThread || !exportResult ? (
            <div className="share-dialog__empty" role="status">
              <Icon name="info" size={18} />
              <span>Select or start a conversation to preview and export it.</span>
            </div>
          ) : (
            <>
              <div className="share-dialog__controls">
                <div
                  className="share-dialog__tabs"
                  role="tablist"
                  aria-label="Export format"
                >
                  {FORMAT_OPTIONS.map((option, index) => {
                    const selected = activeFormat === option.id;
                    return (
                      <button
                        key={option.id}
                        ref={index === 0 ? firstTabRef : undefined}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        tabIndex={selected ? 0 : -1}
                        className={`share-dialog__tab${
                          selected ? " share-dialog__tab--active" : ""
                        }`}
                        onClick={() => handleFormatChange(option.id)}
                        onKeyDown={(event) => handleTabKeyDown(event, index)}
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="share-dialog__redaction-bar">
                <label className="share-dialog__checkbox-label">
                  <input
                    type="checkbox"
                    className="share-dialog__checkbox"
                    checked={redact}
                    onChange={(event) => {
                      setRedact(event.target.checked);
                      setPendingOverwritePath(null);
                      setSaveSuccessPath(null);
                    }}
                  />
                  <span>Redact secrets before export</span>
                </label>

                <div className="share-dialog__pills" aria-live="polite">
                  {!redact ? (
                    <span className="share-dialog__pill share-dialog__pill--warning">
                      <Icon name="alert" size={13} />
                      <span>Warning: secret redaction disabled</span>
                    </span>
                  ) : exportResult.redaction.count > 0 ? (
                    <>
                      <span className="share-dialog__pill share-dialog__pill--redacted">
                        <Icon name="shield" size={13} />
                        <span>
                          Redacted {exportResult.redaction.count}{" "}
                          {exportResult.redaction.count === 1 ? "secret" : "secrets"}
                        </span>
                      </span>
                      {exportResult.redaction.categories.map((category) => (
                        <span key={category} className="share-dialog__category-chip">
                          {category}
                        </span>
                      ))}
                    </>
                  ) : (
                    <span className="share-dialog__pill share-dialog__pill--safe">
                      <Icon name="shield" size={13} />
                      <span>No secrets detected</span>
                    </span>
                  )}
                </div>
              </div>

              {!redact && (
                <div
                  className="share-dialog__alert share-dialog__alert--warning"
                  role="status"
                >
                  <Icon name="alert" size={14} />
                  <span>
                    API keys, tokens, credentials, and private keys will be exported
                    in plain text.
                  </span>
                </div>
              )}

              <div className="share-dialog__preview-section">
                <div className="share-dialog__preview-header">
                  <span id={previewLabelId} className="share-dialog__preview-label">
                    {activeFormat === "html"
                      ? "Preview (escaped HTML source)"
                      : activeFormat === "json"
                        ? "Preview (JSON)"
                        : activeFormat === "text"
                          ? "Preview (Plain text)"
                          : "Preview (Markdown)"}
                  </span>
                  <span className="share-dialog__preview-meta">
                    {lineCount} lines · {charCount.toLocaleString()} chars
                  </span>
                </div>
                <div
                  className="share-dialog__preview-box"
                  role="region"
                  aria-labelledby={previewLabelId}
                  tabIndex={0}
                >
                  <pre className="share-dialog__preview-code">
                    {exportResult.content}
                  </pre>
                </div>
              </div>

              <div className="share-dialog__workspace-box">
                <div className="share-dialog__workspace-row">
                  <div className="share-dialog__field">
                    <label htmlFor={filenameId} className="share-dialog__label">
                      <Icon name="folder" size={13} />
                      <span>Export filename</span>
                      {hasWorkspaceRoot && (
                        <span
                          className="share-dialog__workspace-path"
                          title={trimmedWorkspaceRoot}
                        >
                          ({trimmedWorkspaceRoot})
                        </span>
                      )}
                    </label>
                    <input
                      id={filenameId}
                      type="text"
                      className="share-dialog__input"
                      value={filename}
                      placeholder={exportResult.suggestedFilename}
                      onChange={(event) => {
                        setFilename(event.target.value);
                        setFilenameEdited(true);
                        setPendingOverwritePath(null);
                        setSaveError(null);
                        setSaveSuccessPath(null);
                      }}
                    />
                  </div>
                  <button
                    type="button"
                    className="share-dialog__btn share-dialog__btn--secondary"
                    disabled={!hasWorkspaceRoot || saving || !filename.trim()}
                    onClick={() => void performSaveToWorkspace(false)}
                  >
                    <Icon name="file-plus" size={14} />
                    <span>{saving ? "Saving…" : "Save to workspace"}</span>
                  </button>
                </div>

                {!hasWorkspaceRoot && (
                  <div
                    className="share-dialog__alert share-dialog__alert--info"
                    role="status"
                  >
                    <Icon name="info" size={14} />
                    <span>
                      Select or open a workspace folder to save this export directly
                      to disk. You can still Copy or Download.
                    </span>
                  </div>
                )}

                {pendingOverwritePath && (
                  <div
                    className="share-dialog__confirm"
                    role="alertdialog"
                    aria-label="Confirm file overwrite"
                  >
                    <p className="share-dialog__confirm-text">
                      File exists at <code>{pendingOverwritePath}</code>. Overwrite?
                    </p>
                    <div className="share-dialog__confirm-actions">
                      <button
                        type="button"
                        className="share-dialog__btn share-dialog__btn--compact share-dialog__btn--secondary"
                        disabled={saving}
                        onClick={() => setPendingOverwritePath(null)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="share-dialog__btn share-dialog__btn--compact share-dialog__btn--warning"
                        disabled={saving}
                        onClick={() => void performSaveToWorkspace(true)}
                      >
                        Confirm overwrite
                      </button>
                    </div>
                  </div>
                )}

                {saveSuccessPath && (
                  <div
                    className="share-dialog__alert share-dialog__alert--success"
                    role="status"
                  >
                    <Icon name="check" size={14} />
                    <span>Saved export to {saveSuccessPath}</span>
                  </div>
                )}

                {saveError && (
                  <div
                    className="share-dialog__alert share-dialog__alert--error"
                    role="alert"
                  >
                    <Icon name="alert" size={14} />
                    <span>{saveError}</span>
                  </div>
                )}

                {copyError && (
                  <div
                    className="share-dialog__alert share-dialog__alert--error"
                    role="alert"
                  >
                    <Icon name="alert" size={14} />
                    <span>{copyError}</span>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        <footer className="share-dialog__footer">
          <button
            type="button"
            className="share-dialog__btn share-dialog__btn--secondary"
            onClick={onClose}
          >
            Close
          </button>
          <div className="share-dialog__footer-actions">
            <button
              type="button"
              className="share-dialog__btn share-dialog__btn--secondary"
              disabled={!exportResult}
              onClick={() => void handleCopy()}
            >
              <Icon name={copied ? "check" : "copy"} size={14} />
              <span>{copied ? "Copied" : "Copy to clipboard"}</span>
            </button>
            <button
              type="button"
              className="share-dialog__btn share-dialog__btn--primary"
              disabled={!exportResult || downloading}
              onClick={() => void handleDownload()}
            >
              <Icon name="documents" size={14} />
              <span>{downloading ? "Saving…" : "Download"}</span>
            </button>
          </div>
        </footer>
      </div>
    </dialog>
  );
}
