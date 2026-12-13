import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";

import { base64ToBytes, readFile } from "../../lib/api/files";
import { baseName } from "../../lib/format/paths";
import {
  classifyPreviewFile,
  formatByteSize,
} from "../../lib/preview/fileTypes";
import { Icon } from "../icons";
import { CodePreview } from "./CodePreview";
import { DocxPreview } from "./DocxPreview";
import { MarkdownPreview } from "./MarkdownPreview";
import { PdfPreview } from "./PdfPreview";
import { PptxPreview } from "./PptxPreview";
import { XlsxPreview } from "./XlsxPreview";
import "./preview.css";

export type FilePreviewPaneProps = {
  path: string;
  cwd: string;
  onOpenExternal?(path: string): void;
  onOpenInBrowser?(info: { title: string; htmlPath: string }): void;
};

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; bytes: Uint8Array };

const MAX_BINARY_PREVIEW_BYTES = 32 * 1024 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;

function toForwardSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function relativeToCwd(path: string, cwd: string): string {
  if (!path) return "";
  const normPath = toForwardSlashes(path);
  const rawCwd = typeof cwd === "string" ? cwd.trim() : "";
  if (!rawCwd) return normPath;

  let root = toForwardSlashes(rawCwd);
  while (root.length > 1 && root.endsWith("/")) {
    root = root.slice(0, -1);
  }
  if (!root) return normPath;

  const prefix = root.endsWith("/") ? root : `${root}/`;
  if (normPath.startsWith(prefix)) {
    return normPath.slice(prefix.length) || normPath;
  }
  if (normPath.toLowerCase().startsWith(prefix.toLowerCase())) {
    return normPath.slice(prefix.length) || normPath;
  }
  return normPath;
}

function ImagePreviewSurface({
  bytes,
  mimeType,
  fileName,
}: {
  bytes: Uint8Array;
  mimeType: string;
  fileName: string;
}): ReactElement {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setImgError(false);
    const blob = new Blob([new Uint8Array(bytes)], { type: mimeType });
    const url = URL.createObjectURL(blob);
    setObjectUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [bytes, mimeType]);

  return (
    <section className="preview-surface" aria-label="Image preview">
      {imgError || !objectUrl ? (
        <div className="preview-state">
          <div className="preview-state__card" role="alert">
            <span className="preview-state__icon">
              <Icon name="image" size={18} />
            </span>
            <h3 className="preview-state__title">Could not render image</h3>
            <p className="preview-state__meta">{fileName}</p>
          </div>
        </div>
      ) : (
        <div className="preview-image__wrap">
          <img
            className="preview-image__img"
            src={objectUrl}
            alt={fileName}
            onError={() => setImgError(true)}
          />
        </div>
      )}
    </section>
  );
}

export function FilePreviewPane({
  path,
  cwd,
  onOpenExternal,
  onOpenInBrowser,
}: FilePreviewPaneProps): ReactElement {
  const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const [reloadTick, setReloadTick] = useState(0);

  const seqRef = useRef(0);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      seqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const seq = ++seqRef.current;
    setLoadState({ status: "loading" });

    readFile({ path })
      .then((res) => {
        if (!aliveRef.current || seq !== seqRef.current) return;
        const bytes = base64ToBytes(res.dataBase64);
        setLoadState({ status: "ready", bytes });
      })
      .catch((err: unknown) => {
        if (!aliveRef.current || seq !== seqRef.current) return;
        setLoadState({
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      });
  }, [path, reloadTick]);

  const fileName = baseName(path) || path || "Untitled";
  const relativePath = relativeToCwd(path, cwd);
  const bytes = loadState.status === "ready" ? loadState.bytes : null;

  const classification = useMemo(
    () => classifyPreviewFile(path, bytes ?? undefined),
    [path, bytes],
  );

  const isTextPreview =
    classification.kind === "markdown" ||
    classification.kind === "code" ||
    classification.isDelimitedTable;
  const tooLargeBinary = bytes !== null && bytes.byteLength > MAX_BINARY_PREVIEW_BYTES;
  const tooLargeText = bytes !== null && isTextPreview && bytes.byteLength > MAX_TEXT_PREVIEW_BYTES;

  const decodedText = useMemo(() => {
    if (!bytes || tooLargeBinary || tooLargeText) return "";
    if (classification.kind !== "markdown" && classification.kind !== "code") return "";
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }, [bytes, tooLargeBinary, tooLargeText, classification.kind]);

  const sizeLabel = bytes !== null ? formatByteSize(bytes.byteLength) : null;

  return (
    <section className="file-preview" aria-label={`File preview: ${fileName}`}>
      <header className="file-preview__header">
        <div className="file-preview__identity">
          <div className="file-preview__title-row">
            <h2 className="file-preview__title" title={fileName}>
              {fileName}
            </h2>
            <span className="file-preview__badge">{classification.badge}</span>
            {sizeLabel ? <span className="file-preview__size">{sizeLabel}</span> : null}
          </div>
          {relativePath ? (
            <div className="file-preview__path" title={path}>
              {relativePath}
            </div>
          ) : null}
        </div>

        <div className="file-preview__actions">
          {classification.isHtml && !tooLargeText && onOpenInBrowser ? (
            <button
              type="button"
              className="file-preview__btn file-preview__btn--primary"
              onClick={() => onOpenInBrowser({ title: fileName, htmlPath: path })}
            >
              <Icon name="globe" size={13} />
              <span>Preview in Browser</span>
            </button>
          ) : null}

          <button
            type="button"
            className="file-preview__btn file-preview__btn--icon"
            aria-label="Reload preview"
            title="Reload preview"
            onClick={() => setReloadTick((n) => n + 1)}
          >
            <Icon name="refresh" size={14} />
          </button>

          {onOpenExternal ? (
            <button
              type="button"
              className="file-preview__btn file-preview__btn--icon"
              aria-label="Open externally"
              title="Open externally"
              onClick={() => onOpenExternal(path)}
            >
              <Icon name="external" size={14} />
            </button>
          ) : null}
        </div>
      </header>

      <div className="file-preview__body">
        {loadState.status === "loading" ? (
          <div className="preview-state" role="status">
            <p className="preview-state__meta">Loading file…</p>
          </div>
        ) : loadState.status === "error" ? (
          <div className="preview-state">
            <div className="preview-state__card" role="alert">
              <span className="preview-state__icon">
                <Icon name="alert" size={18} />
              </span>
              <h3 className="preview-state__title">Could not read file</h3>
              <p className="preview-state__meta">{loadState.message}</p>
            </div>
          </div>
        ) : tooLargeBinary || tooLargeText ? (
          <div className="preview-state">
            <div className="preview-state__card">
              <span className="preview-state__icon">
                <Icon name="file" size={18} />
              </span>
              <h3 className="preview-state__title">File too large for inline preview</h3>
              <p className="preview-state__meta">
                {fileName} ({formatByteSize(loadState.bytes.byteLength)}) exceeds the{" "}
                {tooLargeText ? "2 MB text" : "32 MB binary"} preview limit.
              </p>
              {onOpenExternal ? (
                <button
                  type="button"
                  className="file-preview__btn file-preview__btn--primary"
                  onClick={() => onOpenExternal(path)}
                >
                  <Icon name="external" size={13} />
                  <span>Open externally</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : classification.kind === "docx" ? (
          <DocxPreview bytes={loadState.bytes} fileName={fileName} />
        ) : classification.kind === "pdf" ? (
          <PdfPreview bytes={loadState.bytes} fileName={fileName} />
        ) : classification.kind === "pptx" ? (
          <PptxPreview bytes={loadState.bytes} fileName={fileName} />
        ) : classification.kind === "xlsx" ? (
          <XlsxPreview
            bytes={loadState.bytes}
            classification={classification}
            fileName={fileName}
          />
        ) : classification.kind === "markdown" ? (
          <MarkdownPreview text={decodedText} fileName={fileName} />
        ) : classification.kind === "code" ? (
          <CodePreview
            code={decodedText}
            language={classification.language}
            fileName={fileName}
          />
        ) : classification.kind === "image" ? (
          <ImagePreviewSurface
            bytes={loadState.bytes}
            mimeType={classification.mimeType}
            fileName={fileName}
          />
        ) : (
          <div className="preview-state">
            <div className="preview-state__card">
              <span className="preview-state__icon">
                <Icon name="file" size={18} />
              </span>
              <h3 className="preview-state__title">{fileName}</h3>
              <p className="preview-state__meta">
                {classification.badge} · {formatByteSize(loadState.bytes.byteLength)} — Binary file
                cannot be previewed inline.
              </p>
              {onOpenExternal ? (
                <button
                  type="button"
                  className="file-preview__btn file-preview__btn--primary"
                  onClick={() => onOpenExternal(path)}
                >
                  <Icon name="external" size={13} />
                  <span>Open externally</span>
                </button>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
