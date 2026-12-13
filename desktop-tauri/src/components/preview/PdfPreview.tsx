import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";

import { GlobalWorkerOptions, getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist/legacy/build/pdf.mjs";
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { Icon } from "../icons";
import "./preview.css";

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export type PdfPreviewProps = {
  bytes: Uint8Array;
  fileName?: string;
};

const MIN_SCALE = 0.5;
const MAX_SCALE = 3;
const SCALE_STEP = 0.25;

export function PdfPreview({ bytes, fileName }: PdfPreviewProps): ReactElement {
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [page, setPage] = useState(1);
  const [scale, setScale] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [textLines, setTextLines] = useState<string[]>([]);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);

  useEffect(() => {
    let cancelled = false;
    let loadedDoc: PDFDocumentProxy | null = null;

    setLoading(true);
    setError(null);
    setPdfDoc(null);
    setNumPages(0);
    setPage(1);
    setTextLines([]);

    const loadingTask = getDocument({
      data: bytes.slice(),
    });

    loadingTask.promise
      .then((doc) => {
        if (cancelled) {
          void doc.loadingTask.destroy().catch(() => undefined);
          return;
        }
        loadedDoc = doc;
        setPdfDoc(doc);
        setNumPages(doc.numPages);
        setPage(1);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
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
        if (cancelled) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 3);
        const viewport = pdfPage.getViewport({ scale });
        const renderViewport = pdfPage.getViewport({ scale: scale * dpr });

        canvas.width = Math.max(1, Math.floor(renderViewport.width));
        canvas.height = Math.max(1, Math.floor(renderViewport.height));
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const renderTask = pdfPage.render({
          canvas,
          viewport: renderViewport,
        });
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
      }
    })();

    return () => {
      cancelled = true;
      cancelCurrentRender();
    };
  }, [pdfDoc, numPages, page, scale]);

  const zoomPercent = Math.round(scale * 100);

  return (
    <section
      className="preview-surface"
      aria-label="PDF preview"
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
            {numPages > 0 ? `Page ${page} of ${numPages}` : "Loading…"}
          </span>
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
            aria-label="Zoom out"
            title="Zoom out"
            disabled={loading || scale <= MIN_SCALE}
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
            disabled={loading}
            onClick={() => setScale(1)}
          >
            {zoomPercent}%
          </button>
          <button
            type="button"
            className="preview-toolbar__btn"
            aria-label="Zoom in"
            title="Zoom in"
            disabled={loading || scale >= MAX_SCALE}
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
