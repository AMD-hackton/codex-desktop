import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { createPortal } from "react-dom";
import { formatByteSize } from "../../lib/preview/fileTypes";
import { store } from "../../store/appStore";
import { Icon } from "../icons";
import "./image-view.css";

export type ImageLightboxPayload = {
  title: string;
  displayPath: string;
  fsPath?: string | null;
  cwd?: string | null;
  bytes?: Uint8Array | null;
  mimeType?: string | null;
  directSrc?: string | null;
  initialDimensions?: { width: number; height: number } | null;
};

type Listener = () => void;

const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

let currentPayload: ImageLightboxPayload | null = null;
const listeners = new Set<Listener>();

function subscribeLightbox(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getLightboxSnapshot(): ImageLightboxPayload | null {
  return currentPayload;
}

function notifyLightbox(): void {
  for (const listener of listeners) listener();
}

export function openImageLightbox(payload: ImageLightboxPayload): void {
  currentPayload = payload;
  notifyLightbox();
}

export function closeImageLightbox(): void {
  if (currentPayload === null) return;
  currentPayload = null;
  notifyLightbox();
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function nextZoomStep(current: number, direction: 1 | -1): number {
  if (direction > 0) {
    for (const step of ZOOM_STEPS) {
      if (step > current + 0.001) return step;
    }
    return Math.max(current, ZOOM_STEPS[ZOOM_STEPS.length - 1]);
  }
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (ZOOM_STEPS[i] < current - 0.001) return ZOOM_STEPS[i];
  }
  return Math.min(current, ZOOM_STEPS[0]);
}

function ImageLightboxModal({ payload }: { payload: ImageLightboxPayload }): ReactElement {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const pointerDownOnBackdropRef = useRef(false);

  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [imgError, setImgError] = useState<string | null>(null);
  const [zoomMode, setZoomMode] = useState<"fit" | "manual">("fit");
  const [zoomScale, setZoomScale] = useState<number>(1);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(
    payload.initialDimensions ?? null,
  );

  useEffect(() => {
    setImgError(null);
    setZoomMode("fit");
    setZoomScale(1);
    setDimensions(payload.initialDimensions ?? null);
  }, [payload]);

  useEffect(() => {
    if (!payload.bytes) {
      setBlobUrl(null);
      return;
    }
    const blob = new Blob([new Uint8Array(payload.bytes)], {
      type: payload.mimeType || "image/png",
    });
    const url = URL.createObjectURL(blob);
    setBlobUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [payload.bytes, payload.mimeType]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    try {
      dialog.showModal();
    } catch {
      // jsdom / non-dialog fallback
      dialog.setAttribute("open", "");
    }
    return () => {
      if (dialog.open) {
        try {
          dialog.close();
        } catch {
          dialog.removeAttribute("open");
        }
      }
    };
  }, []);

  const src = blobUrl ?? payload.directSrc ?? null;

  const measureFitScale = useCallback((): number => {
    const img = imgRef.current;
    if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
      const rect = img.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const ratio = Math.min(
          rect.width / img.naturalWidth,
          rect.height / img.naturalHeight,
        );
        if (Number.isFinite(ratio) && ratio > 0) {
          return Math.min(1, ratio);
        }
      }
      const stage = stageRef.current;
      if (stage) {
        const styles = window.getComputedStyle(stage);
        const padX =
          (Number.parseFloat(styles.paddingLeft) || 0) +
          (Number.parseFloat(styles.paddingRight) || 0);
        const padY =
          (Number.parseFloat(styles.paddingTop) || 0) +
          (Number.parseFloat(styles.paddingBottom) || 0);
        const availW = stage.clientWidth - padX;
        const availH = stage.clientHeight - padY;
        if (availW > 0 && availH > 0) {
          return Math.min(1, availW / img.naturalWidth, availH / img.naturalHeight);
        }
      }
    }
    return 1;
  }, []);

  const handleZoomOut = useCallback(() => {
    const base = zoomMode === "fit" ? measureFitScale() : zoomScale;
    const next = nextZoomStep(base, -1);
    if (next >= base - 0.001) return;
    setZoomMode("manual");
    setZoomScale(next);
  }, [zoomMode, zoomScale, measureFitScale]);

  const handleZoomIn = useCallback(() => {
    const base = zoomMode === "fit" ? measureFitScale() : zoomScale;
    const next = nextZoomStep(base, 1);
    if (next <= base + 0.001) return;
    setZoomMode("manual");
    setZoomScale(next);
  }, [zoomMode, zoomScale, measureFitScale]);

  const handleToggleFitOrReset = useCallback(() => {
    if (zoomMode === "fit") {
      setZoomMode("manual");
      setZoomScale(1);
    } else {
      setZoomMode("fit");
      setZoomScale(1);
    }
  }, [zoomMode]);

  const handleOpenInSplitView = useCallback(() => {
    const fsPath = payload.fsPath?.trim();
    if (!fsPath) return;
    const cwd = payload.cwd?.trim() || "";
    closeImageLightbox();
    window.dispatchEvent(
      new CustomEvent("codex:open-file", {
        detail: {
          path: fsPath,
          ...(cwd ? { cwd } : {}),
        },
      }),
    );
  }, [payload.fsPath, payload.cwd]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeImageLightbox();
        return;
      }
      if (isEditableTarget(event.target)) return;
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        event.stopPropagation();
        handleZoomIn();
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        event.stopPropagation();
        handleZoomOut();
      } else if (event.key === "0") {
        event.preventDefault();
        event.stopPropagation();
        setZoomMode("fit");
        setZoomScale(1);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [handleZoomIn, handleZoomOut]);

  const metaParts: string[] = [];
  if (dimensions && dimensions.width > 0 && dimensions.height > 0) {
    metaParts.push(`${dimensions.width} × ${dimensions.height}`);
  }
  if (payload.bytes) {
    metaParts.push(formatByteSize(payload.bytes.byteLength));
  }
  if (payload.displayPath) {
    metaParts.push(payload.displayPath);
  }
  const metaText = metaParts.join(" · ");

  const minZoomReached = zoomMode === "manual" && zoomScale <= ZOOM_STEPS[0] + 0.001;
  const maxZoomReached =
    zoomMode === "manual" && zoomScale >= ZOOM_STEPS[ZOOM_STEPS.length - 1] - 0.001;

  const manualStyle =
    zoomMode === "manual" && dimensions && dimensions.width > 0 && dimensions.height > 0
      ? {
          width: `${Math.max(1, Math.round(dimensions.width * zoomScale))}px`,
          height: `${Math.max(1, Math.round(dimensions.height * zoomScale))}px`,
          maxWidth: "none",
          maxHeight: "none",
          flex: "0 0 auto",
          margin: "auto",
        }
      : zoomMode === "manual"
        ? {
            transform: `scale(${zoomScale})`,
            transformOrigin: "center center",
          }
        : undefined;

  return (
    <dialog
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="image-lightbox"
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        closeImageLightbox();
      }}
      onClose={() => {
        if (dialogRef.current?.open) return;
        closeImageLightbox();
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
          event.stopPropagation();
          closeImageLightbox();
        }
      }}
    >
      <div className="image-lightbox__shell">
        <header className="image-lightbox__header">
          <div className="image-lightbox__identity">
            <h2 id={titleId} className="image-lightbox__title" title={payload.title}>
              {payload.title}
            </h2>
            {metaText ? (
              <div className="image-lightbox__meta" dir="ltr" title={payload.displayPath}>
                {metaText}
              </div>
            ) : null}
          </div>

          <div className="image-lightbox__controls">
            <button
              type="button"
              className="image-lightbox__btn"
              aria-label="Zoom out"
              title="Zoom out (-)"
              disabled={minZoomReached}
              onClick={handleZoomOut}
            >
              −
            </button>
            <button
              type="button"
              className="image-lightbox__btn image-lightbox__btn--zoom"
              aria-label="Reset zoom"
              title="Toggle Fit / 100% (0)"
              onClick={handleToggleFitOrReset}
            >
              {zoomMode === "fit" ? "Fit" : `${Math.round(zoomScale * 100)}%`}
            </button>
            <button
              type="button"
              className="image-lightbox__btn"
              aria-label="Zoom in"
              title="Zoom in (+)"
              disabled={maxZoomReached}
              onClick={handleZoomIn}
            >
              <Icon name="plus" size={14} />
            </button>

            {payload.fsPath ? (
              <button
                type="button"
                className="image-lightbox__btn"
                aria-label="Open in split view"
                title="Open in split view"
                onClick={handleOpenInSplitView}
              >
                <Icon name="split" size={14} />
                <span>Split view</span>
              </button>
            ) : null}

            <button
              type="button"
              className="image-lightbox__btn image-lightbox__btn--icon"
              aria-label="Close image preview"
              title="Close (Esc)"
              onClick={closeImageLightbox}
            >
              <Icon name="x" size={15} />
            </button>
          </div>
        </header>

        <div
          ref={stageRef}
          className="image-lightbox__stage"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              closeImageLightbox();
            }
          }}
        >
          {src && !imgError ? (
            <img
              ref={imgRef}
              className={
                zoomMode === "fit"
                  ? "image-lightbox__img image-lightbox__img--fit"
                  : "image-lightbox__img"
              }
              style={manualStyle}
              src={src}
              alt={payload.title}
              draggable={false}
              onLoad={(event) => {
                const img = event.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setDimensions((prev) =>
                    prev &&
                    prev.width === img.naturalWidth &&
                    prev.height === img.naturalHeight
                      ? prev
                      : { width: img.naturalWidth, height: img.naturalHeight },
                  );
                }
              }}
              onError={() => setImgError("Could not display image.")}
              onClick={handleToggleFitOrReset}
            />
          ) : (
            <div className="image-lightbox__error" role="status">
              <Icon name="image" size={24} />
              <span>{imgError || "Image unavailable"}</span>
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}

export function ImageLightboxHost(): ReactElement | null {
  const payload = useSyncExternalStore(
    subscribeLightbox,
    getLightboxSnapshot,
    getLightboxSnapshot,
  );
  const hasServerRequest = useSyncExternalStore(
    store.subscribeShell,
    () => store.serverRequests.length > 0,
    () => false,
  );

  useEffect(() => {
    if (hasServerRequest && payload !== null) {
      closeImageLightbox();
    }
  }, [hasServerRequest, payload]);

  if (!payload || hasServerRequest) return null;
  return createPortal(<ImageLightboxModal payload={payload} />, document.body);
}
