import { useId, useMemo, useState, type ReactElement } from "react";
import { renderMarkdown } from "../../lib/format/markdown";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { Icon } from "../icons";
import "./small-items.css";

const EXPANDABLE_THRESHOLD = 100;

export function ReviewBanner({
  item,
  cwd,
}: {
  item: Extract<ThreadItem, { type: "enteredReviewMode" | "exitedReviewMode" }>;
  cwd?: string | null;
}): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const type = typeof item?.type === "string" ? item.type : "";
  const entered = type === "enteredReviewMode";
  const review = typeof item?.review === "string" ? item.review.trim() : "";
  const previewReview = review.replace(/\s+/g, " ").trim();
  const label = entered ? "Entered review" : "Exited review";
  const isExpandable =
    review.includes("\n") || previewReview.length > EXPANDABLE_THRESHOLD;

  const renderedBody = useMemo(
    () => (expanded && review ? renderMarkdown(review, { cwd }) : null),
    [expanded, review, cwd],
  );

  if (!isExpandable) {
    return (
      <div className="review-banner" role="note">
        <Icon name={entered ? "check" : "x"} size={14} />
        <span className="review-banner__label">{label}</span>
        {previewReview ? (
          <span className="review-banner__review" title={previewReview}>
            {`· ${previewReview}`}
          </span>
        ) : null}
      </div>
    );
  }

  return (
    <div className="review-banner review-banner--expandable" role="note">
      <button
        type="button"
        className="review-banner__head"
        aria-expanded={expanded}
        aria-controls={bodyId}
        onClick={() => setExpanded((current) => !current)}
      >
        <Icon name={entered ? "check" : "x"} size={14} />
        <span className="review-banner__label">{label}</span>
        <span className="review-banner__review" title={previewReview}>
          {`· ${previewReview}`}
        </span>
        <Icon
          name="chevron-right"
          size={12}
          className={`review-banner__chevron${expanded ? " review-banner__chevron--open" : ""}`}
        />
      </button>
      {expanded ? (
        <div id={bodyId} className="review-banner__body md">
          {renderedBody}
        </div>
      ) : null}
    </div>
  );
}
