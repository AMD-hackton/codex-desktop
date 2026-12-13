import type { ReactElement } from "react";
import type { ThreadItem } from "../../lib/protocol/v2/ThreadItem";
import { Icon } from "../icons";
import "./small-items.css";

export function ReviewBanner({
  item,
}: {
  item: Extract<ThreadItem, { type: "enteredReviewMode" | "exitedReviewMode" }>;
}): ReactElement {
  const type = typeof item?.type === "string" ? item.type : "";
  const entered = type === "enteredReviewMode";
  const review = typeof item?.review === "string" ? item.review.trim() : "";
  const label = entered ? "Entered review" : "Exited review";

  return (
    <div className="review-banner" role="note">
      <Icon name={entered ? "check" : "x"} size={14} />
      <span className="review-banner__label">{label}</span>
      {review ? (
        <span className="review-banner__review" title={review}>
          {`· ${review}`}
        </span>
      ) : null}
    </div>
  );
}
