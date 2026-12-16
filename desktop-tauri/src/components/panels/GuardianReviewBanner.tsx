import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { stripControlChars } from "../../lib/format/safeText";
import {
  describeGuardianAction,
  formatGuardianAction,
  type GuardianApprovalReviewStatus,
  type GuardianReviewRecord,
  type GuardianRiskLevel,
  type GuardianUserAuthorization,
  type GuardianWarningRecord,
} from "../../lib/api/security";
import { Icon } from "../icons";
import type { IconName } from "../icons";
import "./guardian-banner.css";

export type GuardianReviewBannerProps = {
  threadId: string | null;
  reviews: GuardianReviewRecord[];
  warnings: GuardianWarningRecord[];
  onApproveDenied: (record: GuardianReviewRecord) => Promise<void>;
  onDismissWarning?: (id: string) => void;
  onDismissReview?: (reviewId: string) => void;
};

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return stripControlChars(err.message);
  if (err && typeof err === "object" && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return stripControlChars(msg);
  }
  return stripControlChars(String(err));
}

function statusMeta(
  status: GuardianApprovalReviewStatus,
  overridden: boolean,
): {
  label: string;
  cardClass: string;
  badgeClass: string;
  icon: IconName;
} {
  if (overridden) {
    return {
      label: "Approved",
      cardClass: "guardian-banner--overridden",
      badgeClass: "guardian-badge--overridden",
      icon: "check",
    };
  }

  switch (status) {
    case "inProgress":
      return {
        label: "Reviewing...",
        cardClass: "guardian-banner--in-progress",
        badgeClass: "guardian-badge--in-progress",
        icon: "clock",
      };
    case "denied":
      return {
        label: "Blocked by Guardian",
        cardClass: "guardian-banner--denied",
        badgeClass: "guardian-badge--denied",
        icon: "alert",
      };
    case "approved":
      return {
        label: "Approved",
        cardClass: "guardian-banner--approved",
        badgeClass: "guardian-badge--approved",
        icon: "check",
      };
    case "timedOut":
      return {
        label: "Timed out",
        cardClass: "guardian-banner--timed-out",
        badgeClass: "guardian-badge--warning",
        icon: "clock",
      };
    case "aborted":
      return {
        label: "Aborted",
        cardClass: "guardian-banner--aborted",
        badgeClass: "guardian-badge--warning",
        icon: "ban",
      };
  }
}

function riskBadgeClass(level: GuardianRiskLevel): string {
  switch (level) {
    case "low":
      return "guardian-badge guardian-badge--risk-low";
    case "medium":
      return "guardian-badge guardian-badge--risk-medium";
    case "high":
      return "guardian-badge guardian-badge--risk-high";
    case "critical":
      return "guardian-badge guardian-badge--risk-critical";
  }
}

function authBadgeClass(auth: GuardianUserAuthorization): string {
  switch (auth) {
    case "high":
      return "guardian-badge guardian-badge--auth guardian-badge--auth-high";
    case "medium":
      return "guardian-badge guardian-badge--auth guardian-badge--auth-medium";
    case "low":
      return "guardian-badge guardian-badge--auth guardian-badge--auth-low";
    case "unknown":
      return "guardian-badge guardian-badge--auth guardian-badge--auth-unknown";
  }
}

export function GuardianReviewBanner({
  threadId,
  reviews,
  warnings,
  onApproveDenied,
  onDismissWarning,
  onDismissReview,
}: GuardianReviewBannerProps): ReactElement | null {
  const [confirmingReviewId, setConfirmingReviewId] = useState<string | null>(null);
  const [submittingReviewIds, setSubmittingReviewIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [overrideErrors, setOverrideErrors] = useState<Record<string, string>>({});
  const [confirmedOverrideIds, setConfirmedOverrideIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [dismissedReviewIds, setDismissedReviewIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [dismissedWarningIds, setDismissedWarningIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [nonBlockingCollapsed, setNonBlockingCollapsed] = useState(false);

  const mountedRef = useRef(true);
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Clear ephemeral confirmation prompt when switching threads.
  useEffect(() => {
    setConfirmingReviewId(null);
    setNonBlockingCollapsed(false);
  }, [threadId]);

  const { blockingReviews, nonBlockingReviews, activeWarnings } = useMemo(() => {
    if (!threadId) {
      return {
        blockingReviews: [] as GuardianReviewRecord[],
        nonBlockingReviews: [] as GuardianReviewRecord[],
        activeWarnings: [] as GuardianWarningRecord[],
      };
    }

    const blocking: GuardianReviewRecord[] = [];
    const nonBlocking: GuardianReviewRecord[] = [];

    for (const review of reviews) {
      if (review.threadId !== threadId) continue;
      if (dismissedReviewIds.has(review.reviewId)) continue;

      const isOverridden =
        review.overridden === true || confirmedOverrideIds.has(review.reviewId);

      if (review.status === "inProgress" && !isOverridden) {
        blocking.push(review);
      } else if (review.status === "denied" && !isOverridden) {
        blocking.push(review);
      } else if (
        isOverridden ||
        review.status === "timedOut" ||
        review.status === "aborted"
      ) {
        nonBlocking.push(review);
      }
    }

    const threadWarnings = warnings.filter(
      (warning) => warning.threadId === threadId && !dismissedWarningIds.has(warning.id),
    );

    return {
      blockingReviews: blocking,
      nonBlockingReviews: nonBlocking,
      activeWarnings: threadWarnings,
    };
  }, [
    threadId,
    reviews,
    warnings,
    confirmedOverrideIds,
    dismissedReviewIds,
    dismissedWarningIds,
  ]);

  const nonBlockingCount = nonBlockingReviews.length + activeWarnings.length;
  const totalCount = blockingReviews.length + nonBlockingCount;

  if (!threadId || totalCount === 0) {
    return null;
  }

  const handleConfirmOverride = async (record: GuardianReviewRecord) => {
    if (submittingReviewIds.has(record.reviewId)) return;
    const startThreadId = threadId;

    setSubmittingReviewIds((prev) => {
      const next = new Set(prev);
      next.add(record.reviewId);
      return next;
    });
    setOverrideErrors((prev) => {
      if (!(record.reviewId in prev)) return prev;
      const next = { ...prev };
      delete next[record.reviewId];
      return next;
    });

    try {
      await onApproveDenied(record);
      if (!mountedRef.current) return;
      setConfirmedOverrideIds((prev) => {
        const next = new Set(prev);
        next.add(record.reviewId);
        return next;
      });
      if (threadIdRef.current === startThreadId) {
        setConfirmingReviewId((current) =>
          current === record.reviewId ? null : current,
        );
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setOverrideErrors((prev) => ({
        ...prev,
        [record.reviewId]: errorMessage(err) || "Failed to approve denied action.",
      }));
    } finally {
      if (mountedRef.current) {
        setSubmittingReviewIds((prev) => {
          if (!prev.has(record.reviewId)) return prev;
          const next = new Set(prev);
          next.delete(record.reviewId);
          return next;
        });
      }
    }
  };

  const handleDismissReview = (reviewId: string) => {
    setDismissedReviewIds((prev) => {
      const next = new Set(prev);
      next.add(reviewId);
      return next;
    });
    setConfirmingReviewId((current) => (current === reviewId ? null : current));
    setOverrideErrors((prev) => {
      if (!(reviewId in prev)) return prev;
      const next = { ...prev };
      delete next[reviewId];
      return next;
    });
    onDismissReview?.(reviewId);
  };

  const handleDismissWarning = (warningId: string) => {
    setDismissedWarningIds((prev) => {
      const next = new Set(prev);
      next.add(warningId);
      return next;
    });
    onDismissWarning?.(warningId);
  };

  const renderReviewCard = (review: GuardianReviewRecord, dismissible: boolean) => {
    const isOverridden =
      review.overridden === true || confirmedOverrideIds.has(review.reviewId);
    const meta = statusMeta(review.status, isOverridden);
    const actionDesc = describeGuardianAction(review.action);
    const actionSummary = formatGuardianAction(review.action);
    const rationaleText = review.rationale ? stripControlChars(review.rationale).trim() : "";
    const isConfirming = confirmingReviewId === review.reviewId;
    const isSubmitting = submittingReviewIds.has(review.reviewId);
    const overrideError = overrideErrors[review.reviewId] ?? null;
    const canOverride = review.status === "denied" && !isOverridden;

    return (
      <article
        key={review.reviewId}
        className={`guardian-banner ${meta.cardClass}`}
        aria-label={`Guardian review: ${meta.label}`}
      >
        <div className="guardian-banner__header">
          <div className="guardian-banner__badges">
            <span
              className={`guardian-badge ${meta.badgeClass}`}
              role={canOverride ? "alert" : "status"}
            >
              <Icon name={meta.icon} size={12} />
              <span>{meta.label}</span>
            </span>

            {review.riskLevel ? (
              <span
                className={riskBadgeClass(review.riskLevel)}
                aria-label={`Risk level: ${review.riskLevel}`}
              >
                {`Risk: ${review.riskLevel}`}
              </span>
            ) : null}

            {review.userAuthorization ? (
              <span
                className={authBadgeClass(review.userAuthorization)}
                aria-label={`User authorization: ${review.userAuthorization}`}
              >
                {`Auth: ${review.userAuthorization}`}
              </span>
            ) : null}
          </div>

          {dismissible ? (
            <div className="guardian-banner__controls">
              <button
                type="button"
                className="guardian-banner__btn guardian-banner__btn--ghost"
                aria-label="Dismiss Guardian notice"
                onClick={() => handleDismissReview(review.reviewId)}
              >
                <Icon name="x" size={12} />
                <span>Dismiss</span>
              </button>
            </div>
          ) : null}
        </div>

        <div className="guardian-banner__body">
          <div className="guardian-banner__action-row">
            <span className="guardian-banner__action-title">{actionDesc.title}</span>
            {actionDesc.detail ? (
              <code className="guardian-banner__code">{actionDesc.detail}</code>
            ) : null}
          </div>

          {actionSummary && actionSummary !== `${actionDesc.title}: ${actionDesc.detail}` ? (
            <p className="guardian-banner__action-summary">{actionSummary}</p>
          ) : actionDesc.target && actionDesc.target !== actionDesc.detail ? (
            <p className="guardian-banner__rationale">
              Target: <code className="guardian-banner__code">{actionDesc.target}</code>
            </p>
          ) : null}

          {rationaleText ? (
            <p className="guardian-banner__rationale">{rationaleText}</p>
          ) : review.status === "inProgress" ? (
            <p className="guardian-banner__rationale">
              Guardian is evaluating safety and user authorization for this action.
            </p>
          ) : null}

          {isOverridden ? (
            <p className="guardian-banner__success-note" role="status">
              <Icon name="shield" size={13} />
              <span>Override confirmed — this denied action was approved for the thread.</span>
            </p>
          ) : null}
        </div>

        {canOverride ? (
          isConfirming ? (
            <div className="guardian-banner__confirm" role="group" aria-label="Confirm action override">
              <p className="guardian-banner__confirm-text">
                Override Guardian and allow this blocked action to proceed in the thread?
              </p>
              <div className="guardian-banner__actions">
                <button
                  type="button"
                  className="guardian-banner__btn guardian-banner__btn--danger-solid"
                  disabled={isSubmitting}
                  onClick={() => void handleConfirmOverride(review)}
                >
                  {isSubmitting ? "Approving..." : "Confirm override"}
                </button>
                <button
                  type="button"
                  className="guardian-banner__btn"
                  disabled={isSubmitting}
                  onClick={() => {
                    setConfirmingReviewId(null);
                  }}
                >
                  Cancel
                </button>
              </div>
              {overrideError ? (
                <p className="guardian-banner__error" role="alert">
                  {overrideError}
                </p>
              ) : null}
            </div>
          ) : (
            <>
              <div className="guardian-banner__actions">
                <button
                  type="button"
                  className="guardian-banner__btn guardian-banner__btn--danger-outline"
                  onClick={() => {
                    setConfirmingReviewId(review.reviewId);
                  }}
                >
                  <Icon name="shield" size={13} />
                  <span>Approve denied action</span>
                </button>
              </div>
              {overrideError ? (
                <p className="guardian-banner__error" role="alert">
                  {overrideError}
                </p>
              ) : null}
            </>
          )
        ) : null}
      </article>
    );
  };

  return (
    <section className="guardian-banner-stack" aria-label="Guardian review and security alerts">
      {blockingReviews.map((review) => renderReviewCard(review, false))}

      {nonBlockingCount > 0 ? (
        nonBlockingCollapsed ? (
          <div className="guardian-banner__collapsed-bar">
            <span>
              {`${nonBlockingCount} Guardian ${nonBlockingCount === 1 ? "notice" : "notices"} collapsed`}
            </span>
            <button
              type="button"
              className="guardian-banner__btn"
              onClick={() => setNonBlockingCollapsed(false)}
            >
              <Icon name="chevron-down" size={12} />
              <span>Show notices</span>
            </button>
          </div>
        ) : (
          <>
            {nonBlockingCount > 1 ? (
              <div className="guardian-banner__collapsed-bar">
                <span>{`${nonBlockingCount} Guardian notices`}</span>
                <button
                  type="button"
                  className="guardian-banner__btn guardian-banner__btn--ghost"
                  onClick={() => setNonBlockingCollapsed(true)}
                >
                  <Icon name="chevron-up" size={12} />
                  <span>Collapse notices</span>
                </button>
              </div>
            ) : null}

            {nonBlockingReviews.map((review) => renderReviewCard(review, true))}

            {activeWarnings.map((warning) => (
              <article
                key={warning.id}
                className="guardian-banner guardian-banner--warning"
                aria-label="Guardian warning"
              >
                <div className="guardian-banner__header">
                  <div className="guardian-banner__badges">
                    <span className="guardian-badge guardian-badge--warning" role="status">
                      <Icon name="alert" size={12} />
                      <span>Warning</span>
                    </span>
                  </div>
                  <div className="guardian-banner__controls">
                    {nonBlockingCount === 1 ? (
                      <button
                        type="button"
                        className="guardian-banner__btn guardian-banner__btn--ghost"
                        onClick={() => setNonBlockingCollapsed(true)}
                      >
                        <Icon name="chevron-up" size={12} />
                        <span>Collapse</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="guardian-banner__btn guardian-banner__btn--ghost"
                      aria-label="Dismiss Guardian warning"
                      onClick={() => handleDismissWarning(warning.id)}
                    >
                      <Icon name="x" size={12} />
                      <span>Dismiss</span>
                    </button>
                  </div>
                </div>
                <div className="guardian-banner__body">
                  <p className="guardian-banner__warning-text">
                    {stripControlChars(warning.message)}
                  </p>
                </div>
              </article>
            ))}
          </>
        )
      ) : null}
    </section>
  );
}
