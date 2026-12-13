import { useEffect, useState } from "react";
import type { CSSProperties, KeyboardEvent, ReactElement } from "react";

import { parsePptx, type ParsedPptx, type PptxSlide } from "../../lib/preview/pptxParser";
import { Icon } from "../icons";
import "./preview.css";

export type PptxPreviewProps = {
  bytes: Uint8Array;
  fileName?: string;
};

type ParseState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; deck: ParsedPptx };

const SAFE_IMAGE_SRC_RE = /^(blob:|data:image\/)/i;

function isSafeImageSrc(url: string): boolean {
  const trimmed = url.trim();
  return trimmed.length > 0 && SAFE_IMAGE_SRC_RE.test(trimmed);
}

export function PptxPreview({ bytes, fileName }: PptxPreviewProps): ReactElement {
  const [state, setState] = useState<ParseState>({ status: "loading" });
  const [slideIndex, setSlideIndex] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let parsed: ParsedPptx | null = null;
    setState({ status: "loading" });
    setSlideIndex(0);

    Promise.resolve()
      .then(() => parsePptx(bytes))
      .then((deck) => {
        if (cancelled) {
          deck.revokeUrls();
          return;
        }
        parsed = deck;
        setState({ status: "ready", deck });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setState({
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      });

    return () => {
      cancelled = true;
      parsed?.revokeUrls();
    };
  }, [bytes]);

  const slides: PptxSlide[] = state.status === "ready" ? state.deck.slides : [];
  const idx = slides.length > 0 ? Math.max(0, Math.min(slides.length - 1, slideIndex)) : 0;
  const activeSlide = slides[idx] ?? null;

  const warnings: string[] = [];
  if (state.status === "ready") {
    const rawWarnings = (state.deck as { warnings?: unknown }).warnings;
    if (Array.isArray(rawWarnings)) {
      for (const w of rawWarnings) {
        if (typeof w === "string" && w.trim().length > 0) warnings.push(w);
      }
    }
  }

  const aspectRatio =
    state.status === "ready" &&
    typeof state.deck.aspectRatio === "number" &&
    Number.isFinite(state.deck.aspectRatio) &&
    state.deck.aspectRatio >= 0.5 &&
    state.deck.aspectRatio <= 3
      ? state.deck.aspectRatio
      : 16 / 9;

  const stageStyle: CSSProperties = {
    aspectRatio: String(aspectRatio),
  };

  const title = activeSlide ? activeSlide.title.trim() : "";
  const subtitleLines = activeSlide
    ? activeSlide.lines.filter((line) => line.role === "subtitle" && line.text.trim().length > 0)
    : [];
  const extraTitleLines = activeSlide
    ? activeSlide.lines.filter(
        (line) =>
          line.role === "title" &&
          line.text.trim().length > 0 &&
          line.text.trim() !== title,
      )
    : [];
  const bodyLines = activeSlide
    ? activeSlide.lines.filter((line) => line.role === "body" && line.text.trim().length > 0)
    : [];
  const tables = activeSlide ? activeSlide.tables : [];
  const images = activeSlide
    ? activeSlide.images.filter((img) => isSafeImageSrc(img.url))
    : [];
  const notes = activeSlide ? activeSlide.notes.trim() : "";

  const hasContent =
    title.length > 0 ||
    extraTitleLines.length > 0 ||
    subtitleLines.length > 0 ||
    bodyLines.length > 0 ||
    tables.length > 0 ||
    images.length > 0;

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (slides.length <= 1) return;
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;

    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setSlideIndex((current) => Math.max(0, current - 1));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setSlideIndex((current) => Math.min(slides.length - 1, current + 1));
    }
  };

  return (
    <section
      className="preview-surface"
      aria-label="PPTX preview"
      tabIndex={0}
      onKeyDown={handleKeyDown}
      data-file-name={fileName || undefined}
    >
      <div className="preview-toolbar">
        <div className="preview-toolbar__group">
          <button
            type="button"
            className="preview-toolbar__btn preview-toolbar__btn--icon"
            aria-label="Previous slide"
            title="Previous slide"
            disabled={state.status !== "ready" || idx <= 0}
            onClick={() => setSlideIndex((current) => Math.max(0, current - 1))}
          >
            <Icon name="chevron-left" size={14} />
          </button>
          <span className="preview-toolbar__meta">
            {slides.length > 0 ? `Slide ${idx + 1} of ${slides.length}` : "Slide 0 of 0"}
          </span>
          <button
            type="button"
            className="preview-toolbar__btn preview-toolbar__btn--icon"
            aria-label="Next slide"
            title="Next slide"
            disabled={state.status !== "ready" || idx >= slides.length - 1}
            onClick={() => setSlideIndex((current) => Math.min(slides.length - 1, current + 1))}
          >
            <Icon name="chevron-right" size={14} />
          </button>
        </div>
      </div>

      {state.status === "loading" ? (
        <div className="preview-state" role="status">
          <p className="preview-state__meta">Parsing presentation…</p>
        </div>
      ) : state.status === "error" ? (
        <div className="preview-state">
          <div className="preview-state__card" role="alert">
            <span className="preview-state__icon">
              <Icon name="alert" size={18} />
            </span>
            <h3 className="preview-state__title">Could not preview PPTX</h3>
            <p className="preview-state__meta">{state.message}</p>
          </div>
        </div>
      ) : slides.length === 0 ? (
        <div className="preview-state">
          <p className="preview-state__meta">No slides found in this presentation.</p>
        </div>
      ) : (
        <>
          {warnings.length > 0 ? (
            <div className="preview-banner preview-banner--warning" role="status">
              <Icon name="alert" size={15} />
              <ul className="preview-banner__list">
                {warnings.map((warning, wIdx) => (
                  <li key={wIdx}>{warning}</li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="preview-pptx__pills" aria-label="Slide selector">
            {slides.map((slide, sIdx) => {
              const label = `Slide ${sIdx + 1}`;
              const slideTitle = slide.title.trim();
              return (
                <button
                  key={`${slide.index}-${sIdx}`}
                  type="button"
                  className="preview-pptx__pill"
                  aria-pressed={sIdx === idx}
                  title={slideTitle ? `${label}: ${slideTitle}` : label}
                  onClick={() => setSlideIndex(sIdx)}
                >
                  {label}
                </button>
              );
            })}
          </div>

          <div className="preview-pptx__body">
            <article
              className="preview-pptx__stage"
              aria-label={`Slide ${idx + 1}`}
              style={stageStyle}
            >
              {title ? <h2 className="preview-pptx__slide-title">{title}</h2> : null}
              {extraTitleLines.map((line, tIdx) => (
                <h2 key={`t-${tIdx}`} className="preview-pptx__slide-title">
                  {line.text}
                </h2>
              ))}
              {subtitleLines.map((line, sIdx) => (
                <p key={`sub-${sIdx}`} className="preview-pptx__slide-subtitle">
                  {line.text}
                </p>
              ))}

              {bodyLines.length > 0 ? (
                <ul className="preview-pptx__lines">
                  {bodyLines.map((line, lIdx) => {
                    const level = Math.max(0, Math.min(3, Math.trunc(line.level)));
                    return (
                      <li
                        key={lIdx}
                        className="preview-pptx__line"
                        data-bullet="true"
                        data-level={level > 0 ? level : undefined}
                      >
                        {line.text}
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              {tables.map((table, tIdx) => (
                <div key={tIdx} className="preview-pptx__table-wrap">
                  <table className="preview-pptx__table">
                    <tbody>
                      {table.rows.map((row, rIdx) => (
                        <tr key={rIdx}>
                          {row.map((cell, cIdx) =>
                            rIdx === 0 ? (
                              <th key={cIdx}>{cell}</th>
                            ) : (
                              <td key={cIdx}>{cell}</td>
                            ),
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}

              {images.length > 0 ? (
                <div className="preview-pptx__images">
                  {images.map((image, imgIdx) => (
                    <img
                      key={imgIdx}
                      className="preview-pptx__image"
                      src={image.url}
                      alt={image.alt || "Slide image"}
                    />
                  ))}
                </div>
              ) : null}

              {!hasContent ? <p className="preview-state__meta">Blank slide</p> : null}
            </article>

            {notes.length > 0 ? (
              <div className="preview-pptx__notes" aria-label="Speaker notes">
                <h3 className="preview-pptx__notes-label">Speaker notes</h3>
                <p className="preview-pptx__notes-body">{notes}</p>
              </div>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}
