import { useEffect, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent, ReactElement } from "react";

// Use the legacy PDF.js build and worker so WebKit/WKWebView runtimes that lack
// ES2026 Map/WeakMap.prototype.getOrInsertComputed (and similar polyfilled APIs)
// can render PDFs reliably.
import { GlobalWorkerOptions, PasswordResponses, getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist/legacy/build/pdf.mjs";
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { Icon } from "../icons";
import "./preview.css";

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export type PdfPreviewProps = {
  bytes: Uint8Array;
  fileName?: string;
};

type CopyStatus = "idle" | "copied" | "error";

type PasswordPromptState = {
  incorrect: boolean;
};

const MIN_SCALE = 0.5;
const MAX_SCALE = 3;
const SCALE_STEP = 0.25;
const MAX_CANVAS_PIXELS = 16_000_000;

export function PdfPreview({ bytes, fileName }: PdfPreviewProps): ReactElement {
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [page, setPage] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [scale, setScale] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [textLines, setTextLines] = useState<string[]>([]);
  const [copyStatus, setCopyStatus] = useState<CopyStatus>("idle");
  const [passwordPrompt, setPasswordPrompt] = useState<PasswordPromptState | null>(null);
  const [passwordInput, setPasswordInput] = useState("");

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const copySeqRef = useRef(0);
  const mountedRef = useRef(true);
  const loadingTaskRef = useRef<ReturnType<typeof getDocument> | null>(null);
  const updatePasswordRef = useRef<((password: string) => void) | null>(null);
  const passwordCanceledRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    copySeqRef.current += 1;
    setPageInput(String(page));
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyStatus("idle");
  }, [page]);

  useEffect(() => {
    let cancelled = false;
    let loadedDoc: PDFDocumentProxy | null = null;

    copySeqRef.current += 1;
    passwordCanceledRef.current = false;
    updatePasswordRef.current = null;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }

    setLoading(true);
    setError(null);
    setPasswordPrompt(null);
    setPasswordInput("");
    setPdfDoc(null);
    setNumPages(0);
    setPage(1);
    setPageInput("1");
    setTextLines([]);
    setCopyStatus("idle");

    const loadingTask = getDocument({
      data: bytes.slice(),
    });
    loadingTaskRef.current = loadingTask;

    loadingTask.onPassword = (
      updatePassword: (password: string) => void,
      reason: number,
    ) => {
      if (cancelled || passwordCanceledRef.current) return;
      updatePasswordRef.current = updatePassword;
      setPasswordInput("");
      setPasswordPrompt({
        incorrect: reason === PasswordResponses.INCORRECT_PASSWORD,
      });
      setLoading(false);
    };

    loadingTask.promise
      .then((doc) => {
        if (cancelled || passwordCanceledRef.current) {
          void doc.loadingTask.destroy().catch(() => undefined);
          return;
        }
        updatePasswordRef.current = null;
        setPasswordPrompt(null);
        setPasswordInput("");
        loadedDoc = doc;
        setPdfDoc(doc);
        setNumPages(doc.numPages);
        setPage(1);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled || passwordCanceledRef.current) return;
        updatePasswordRef.current = null;
        setPasswordPrompt(null);
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
      updatePasswordRef.current = null;
      if (loadingTaskRef.current === loadingTask) {
        loadingTaskRef.current = null;
      }
      void loadingTask.destroy().catch(() => undefined);
      if (loadedDoc) {
        void loadedDoc.cleanup().catch(() => undefined);
        void loadedDoc.loadingTask.destroy().catch(() => undefined);
      }
    };
  }, [bytes]);

  useEffect(() => {
    if (!pdfDoc || numPages < 1) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    let cancelled = false;
    let activePdfPage: PDFPageProxy | null = null;
    let myRenderTask: RenderTask | null = null;
    const activePage = Math.max(1, Math.min(numPages, page));

    const cancelCurrentRender = () => {
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          // Ignore cancellation errors on already-finished tasks.
        }
        renderTaskRef.current = null;
      }
    };

    cancelCurrentRender();

    void (async () => {
      try {
        const pdfPage = await pdfDoc.getPage(activePage);
        activePdfPage = pdfPage;
        if (cancelled) return;

        const baseDpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));
        const viewport = pdfPage.getViewport({ scale });
        const viewportPixels = viewport.width * viewport.height;
        const maxDpr =
          viewportPixels > 0 ? Math.sqrt(MAX_CANVAS_PIXELS / viewportPixels) : baseDpr;
        let dpr = Math.max(0.05, Math.min(baseDpr, maxDpr));
        let renderViewport = pdfPage.getViewport({ scale: scale * dpr });
        let width = Math.max(1, Math.floor(renderViewport.width));
        let height = Math.max(1, Math.floor(renderViewport.height));
        if (width * height > MAX_CANVAS_PIXELS) {
          dpr *= Math.sqrt(MAX_CANVAS_PIXELS / (width * height));
          renderViewport = pdfPage.getViewport({ scale: scale * dpr });
          width = Math.max(1, Math.floor(renderViewport.width));
          height = Math.max(1, Math.floor(renderViewport.height));
        }

        canvas.width = width;
        canvas.height = height;
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const renderTask = pdfPage.render({
          canvas,
          viewport: renderViewport,
        });
        myRenderTask = renderTask;
        renderTaskRef.current = renderTask;

        await renderTask.promise;
        if (cancelled) return;

        const content = await pdfPage.getTextContent();
        if (cancelled) return;

        const extracted: string[] = [];
        let line = "";
        for (const item of content.items) {
          if (!("str" in item)) continue;
          const piece = item.str;
          if (piece.length > 0) {
            if (line.length > 0 && !line.endsWith(" ") && !piece.startsWith(" ")) {
              line += " ";
            }
            line += piece;
          }
          if (item.hasEOL) {
            const trimmed = line.trim();
            if (trimmed.length > 0) extracted.push(trimmed);
            line = "";
          }
        }
        const tail = line.trim();
        if (tail.length > 0) extracted.push(tail);
        setTextLines(extracted);
      } catch (err: unknown) {
        if (cancelled) return;
        const name = err instanceof Error ? err.name : "";
        if (name === "RenderingCancelledException") return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (myRenderTask && renderTaskRef.current === myRenderTask) {
          renderTaskRef.current = null;
        }
        if (activePdfPage) {
          try {
            activePdfPage.cleanup();
          } catch {
            // Ignore cleanup errors if document was already destroyed.
          }
          activePdfPage = null;
        }
      }
    })();

    return () => {
      cancelled = true;
      cancelCurrentRender();
    };
  }, [pdfDoc, numPages, page, scale]);

  const zoomPercent = Math.round(scale * 100);
  const pageText = textLines.join("\n").trim();

  const commitPageJump = () => {
    if (numPages <= 0) return;
    const parsed = Number.parseInt(pageInput.trim(), 10);
    if (Number.isFinite(parsed)) {
      const clamped = Math.max(1, Math.min(numPages, parsed));
      setPage(clamped);
      setPageInput(String(clamped));
    } else {
      setPageInput(String(page));
    }
  };

  const handleCopyPageText = async () => {
    if (!pageText) return;
    const scheduleReset = () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) {
          setCopyStatus("idle");
        }
        copyTimerRef.current = null;
      }, 2000);
    };
    const copySeq = ++copySeqRef.current;
    const writeText = navigator.clipboard?.writeText;
    if (typeof writeText !== "function") {
      setCopyStatus("error");
      scheduleReset();
      return;
    }
    try {
      await writeText.call(navigator.clipboard, pageText);
      if (!mountedRef.current || copySeq !== copySeqRef.current) return;
      setCopyStatus("copied");
      scheduleReset();
    } catch {
      if (!mountedRef.current || copySeq !== copySeqRef.current) return;
      setCopyStatus("error");
      scheduleReset();
    }
  };

  const handlePasswordSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const updatePassword = updatePasswordRef.current;
    if (!updatePassword || passwordInput.length === 0) return;
    updatePasswordRef.current = null;
    setPasswordPrompt(null);
    setLoading(true);
    updatePassword(passwordInput);
    setPasswordInput("");
  };

  const handlePasswordCancel = () => {
    passwordCanceledRef.current = true;
    updatePasswordRef.current = null;
    setPasswordPrompt(null);
    setPasswordInput("");
    setLoading(false);
    setError("Password entry canceled.");
    const task = loadingTaskRef.current;
    loadingTaskRef.current = null;
    if (task) {
      void task.destroy().catch(() => undefined);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (loading || passwordPrompt || numPages <= 1) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable)
    ) {
      return;
    }

    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setPage((p) => Math.max(1, p - 1));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setPage((p) => Math.min(numPages, p + 1));
    }
  };

  return (
    <section
      className="preview-surface pdf-preview"
      aria-label="PDF preview"
      tabIndex={0}
      onKeyDown={handleKeyDown}
      data-file-name={fileName || undefined}
    >
      <div className="preview-toolbar">
        <div className="preview-toolbar__group">
          <button
            type="button"
            className="preview-toolbar__btn preview-toolbar__btn--icon"
            aria-label="Previous page"
            title="Previous page"
            disabled={loading || page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
          >
            <Icon name="chevron-left" size={14} />
          </button>
          <span className="preview-toolbar__meta">
            {numPages > 0
              ? `Page ${page} of ${numPages}`
              : passwordPrompt
                ? "Password required"
                : error
                  ? "Unable to open"
                  : "Loading…"}
          </span>
          {numPages > 0 ? (
            <input
              type="text"
              inputMode="numeric"
              aria-label="Go to page"
              title="Go to page"
              value={pageInput}
              disabled={loading}
              onChange={(event) => setPageInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitPageJump();
                } else if (event.key === "Escape") {
                  setPageInput(String(page));
                  event.currentTarget.blur();
                }
              }}
              onBlur={commitPageJump}
              style={{
                width: "44px",
                height: "26px",
                padding: "0 6px",
                border: "1px solid var(--border-input)",
                borderRadius: "var(--radius-sm)",
                background: "var(--bg)",
                color: "var(--text)",
                fontFamily: "var(--font-ui)",
                fontSize: "12px",
                textAlign: "center",
              }}
            />
          ) : null}
          <button
            type="button"
            className="preview-toolbar__btn preview-toolbar__btn--icon"
            aria-label="Next page"
            title="Next page"
            disabled={loading || page >= numPages}
            onClick={() => setPage((p) => Math.min(numPages, p + 1))}
          >
            <Icon name="chevron-right" size={14} />
          </button>
        </div>

        <div className="preview-toolbar__group">
          <button
            type="button"
            className="preview-toolbar__btn"
            aria-label="Copy page text"
            title="Copy page text"
            disabled={loading || Boolean(passwordPrompt) || !pageText}
            onClick={() => void handleCopyPageText()}
          >
            <Icon
              name={copyStatus === "copied" ? "check" : copyStatus === "error" ? "alert" : "copy"}
              size={12}
            />
            <span>
              {copyStatus === "copied"
                ? "Copied"
                : copyStatus === "error"
                  ? "Copy failed"
                  : "Copy page text"}
            </span>
          </button>
          <button
            type="button"
            className="preview-toolbar__btn"
            aria-label="Zoom out"
            title="Zoom out"
            disabled={loading || numPages <= 0 || scale <= MIN_SCALE}
            onClick={() =>
              setScale((s) => Math.max(MIN_SCALE, Math.round((s - SCALE_STEP) * 100) / 100))
            }
          >
            -
          </button>
          <button
            type="button"
            className="preview-toolbar__btn"
            aria-label="Reset zoom"
            title="Reset zoom"
            disabled={loading || numPages <= 0}
            onClick={() => setScale(1)}
          >
            {zoomPercent}%
          </button>
          <button
            type="button"
            className="preview-toolbar__btn"
            aria-label="Zoom in"
            title="Zoom in"
            disabled={loading || numPages <= 0 || scale >= MAX_SCALE}
            onClick={() =>
              setScale((s) => Math.min(MAX_SCALE, Math.round((s + SCALE_STEP) * 100) / 100))
            }
          >
            +
          </button>
        </div>
      </div>

      {error ? (
        <div className="preview-state">
          <div className="preview-state__card" role="alert">
            <span className="preview-state__icon">
              <Icon name="alert" size={18} />
            </span>
            <h3 className="preview-state__title">Could not preview PDF</h3>
            <p className="preview-state__meta">{error}</p>
          </div>
        </div>
      ) : passwordPrompt ? (
        <div className="preview-state">
          <form
            className="preview-state__card"
            onSubmit={handlePasswordSubmit}
            aria-label="Unlock password-protected PDF"
          >
            <span className="preview-state__icon">
              <Icon name={passwordPrompt.incorrect ? "alert" : "shield"} size={18} />
            </span>
            <h3 className="preview-state__title">Password required</h3>
            <p
              className="preview-state__meta"
              role={passwordPrompt.incorrect ? "alert" : undefined}
              style={passwordPrompt.incorrect ? { color: "var(--danger)" } : undefined}
            >
              {passwordPrompt.incorrect
                ? "Incorrect password. Please try again."
                : "This PDF is password-protected. Enter the password to preview it."}
            </p>
            <input
              type="password"
              autoFocus
              autoComplete="current-password"
              aria-label="PDF password"
              placeholder="Enter password"
              value={passwordInput}
              onChange={(event) => setPasswordInput(event.target.value)}
              style={{
                width: "100%",
                height: "32px",
                padding: "0 10px",
                border: "1px solid var(--border-input)",
                borderRadius: "var(--radius-sm)",
                background: "var(--bg)",
                color: "var(--text)",
                fontFamily: "var(--font-ui)",
                fontSize: "13px",
              }}
            />
            <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end", width: "100%" }}>
              <button
                type="button"
                className="preview-toolbar__btn"
                onClick={handlePasswordCancel}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="preview-toolbar__btn"
                disabled={passwordInput.length === 0}
                style={{
                  background: "var(--accent-soft)",
                  borderColor: "transparent",
                  color: "var(--accent)",
                }}
              >
                Unlock
              </button>
            </div>
          </form>
        </div>
      ) : loading ? (
        <div className="preview-state" role="status">
          <p className="preview-state__meta">Loading PDF…</p>
        </div>
      ) : (
        <div className="preview-pdf__stage">
          <div className="preview-pdf__canvas-wrap">
            <canvas ref={canvasRef} className="preview-pdf__canvas" />
            <div className="preview-pdf__accessible-text visually-hidden" aria-label="PDF page text">
              {textLines.map((line, idx) => (
                <p key={idx}>{line}</p>
              ))}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
