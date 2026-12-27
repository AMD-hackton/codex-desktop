import { useEffect, useId, useRef, useState } from "react";
import { startReview } from "../../lib/api/interactions";
import { archiveThread, deleteThread, startThread } from "../../lib/api/threads";
import type { ReviewDelivery } from "../../lib/protocol/v2/ReviewDelivery";
import type { ReviewStartResponse } from "../../lib/protocol/v2/ReviewStartResponse";
import type { ReviewTarget } from "../../lib/protocol/v2/ReviewTarget";
import { Icon } from "../icons";
import "./interaction-dialogs.css";

export interface ReviewDialogProps {
  open: boolean;
  threadId: string | null;
  running: boolean;
  cwd?: string | null;
  initialTarget?: ReviewTarget["type"];
  onClose(): void;
  onStarted(result: ReviewStartResponse, delivery: ReviewDelivery): void;
}

type TargetPreset = ReviewTarget["type"];

const TARGET_PRESETS: Array<{
  type: TargetPreset;
  label: string;
  description: string;
}> = [
  {
    type: "uncommittedChanges",
    label: "Uncommitted changes",
    description: "Review staged, unstaged, and untracked changes in workspace.",
  },
  {
    type: "baseBranch",
    label: "Base branch",
    description: "Compare working tree against a git branch.",
  },
  {
    type: "commit",
    label: "Commit",
    description: "Review a specific commit SHA.",
  },
  {
    type: "custom",
    label: "Custom instructions",
    description: "Provide custom instructions for the reviewer.",
  },
];

const DELIVERY_OPTIONS: Array<{
  value: ReviewDelivery;
  label: string;
  description: string;
}> = [
  {
    value: "inline",
    label: "Inline — run in current chat",
    description: "Append the review directly to this conversation.",
  },
  {
    value: "detached",
    label: "Detached — open new review thread",
    description: "Start the review in a separate background thread.",
  },
];

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return msg;
  }
  return String(err);
}

export function ReviewDialog({
  open,
  threadId,
  running,
  cwd,
  initialTarget,
  onClose,
  onStarted,
}: ReviewDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const initialRadioRef = useRef<HTMLInputElement | null>(null);
  const branchInputRef = useRef<HTMLInputElement | null>(null);
  const shaInputRef = useRef<HTMLInputElement | null>(null);
  const instructionsRef = useRef<HTMLTextAreaElement | null>(null);

  const openRef = useRef(open);
  openRef.current = open;
  const initialTargetRef = useRef(initialTarget);
  initialTargetRef.current = initialTarget;
  const mountedRef = useRef(true);
  const sessionRef = useRef(0);
  const submittingRef = useRef(false);
  const branchDirtyRef = useRef(false);
  const pointerDownOnBackdropRef = useRef(false);

  const [targetType, setTargetType] = useState<TargetPreset>(
    initialTarget ?? "uncommittedChanges",
  );
  const [branch, setBranch] = useState("main");
  const [sha, setSha] = useState("");
  const [commitTitle, setCommitTitle] = useState("");
  const [instructions, setInstructions] = useState("");
  const [delivery, setDelivery] = useState<ReviewDelivery>("inline");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const titleId = useId();
  const targetLegendId = useId();
  const deliveryLegendId = useId();
  const branchId = useId();
  const shaId = useId();
  const commitTitleId = useId();
  const instructionsId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    sessionRef.current += 1;
    submittingRef.current = false;
    setSubmitting(false);
    pointerDownOnBackdropRef.current = false;

    if (open) {
      branchDirtyRef.current = false;
      setTargetType(initialTargetRef.current ?? "uncommittedChanges");
      setBranch("main");
      setSha("");
      setCommitTitle("");
      setInstructions("");
      setDelivery("inline");
      setError(null);
    }

    const dialog = dialogRef.current;
    if (dialog) {
      if (open && !dialog.open) {
        dialog.showModal();
      } else if (!open && dialog.open) {
        dialog.close();
      }
    }

    return () => {
      sessionRef.current += 1;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    // Keep "main" as the default base branch rather than prefilling the current
    // checked-out HEAD branch (which would compare HEAD against itself).
  }, [open, cwd]);

  useEffect(() => {
    if (open) {
      initialRadioRef.current?.focus();
    }
  }, [open]);

  const missingInlineThread = delivery === "inline" && !threadId;
  const inlineBlockedByRunning = delivery === "inline" && running;
  const canSubmit = !missingInlineThread && !inlineBlockedByRunning && !submitting;

  const handleTargetChange = (next: TargetPreset) => {
    setTargetType(next);
    setError(null);
  };

  const handleDeliveryChange = (next: ReviewDelivery) => {
    setDelivery(next);
    setError(null);
  };

  const handleSubmit = async () => {
    if (submitting || submittingRef.current) return;
    if (delivery === "inline" && !threadId) {
      setError("Start or select a chat before starting an inline review.");
      return;
    }
    if (delivery === "inline" && running) {
      return;
    }

    let target: ReviewTarget;
    switch (targetType) {
      case "uncommittedChanges":
        target = { type: "uncommittedChanges" };
        break;
      case "baseBranch": {
        const trimmedBranch = branch.trim();
        if (!trimmedBranch) {
          setError("Base branch is required.");
          branchInputRef.current?.focus();
          return;
        }
        target = { type: "baseBranch", branch: trimmedBranch };
        break;
      }
      case "commit": {
        const trimmedSha = sha.trim();
        if (!trimmedSha) {
          setError("Commit SHA is required.");
          shaInputRef.current?.focus();
          return;
        }
        const trimmedTitle = commitTitle.trim();
        target = {
          type: "commit",
          sha: trimmedSha,
          title: trimmedTitle || null,
        };
        break;
      }
      case "custom": {
        const trimmedInstructions = instructions.trim();
        if (!trimmedInstructions) {
          setError("Custom instructions are required.");
          instructionsRef.current?.focus();
          return;
        }
        target = { type: "custom", instructions: trimmedInstructions };
        break;
      }
    }

    const session = sessionRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);

    try {
      let result: ReviewStartResponse;
      if (delivery === "detached") {
        // codex-rs ReviewDelivery only accepts "inline"; emulate detached delivery
        // by creating a fresh thread and running an inline review on it.
        const trimmedCwd = cwd?.trim();
        const created = await startThread({
          ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
        });
        const createdThreadId = created.thread.id;
        const cleanupCreated = () => {
          void deleteThread({ threadId: createdThreadId }).catch(() =>
            archiveThread({ threadId: createdThreadId }).catch(() => undefined),
          );
        };
        if (!mountedRef.current || session !== sessionRef.current) {
          cleanupCreated();
          return;
        }
        try {
          const reviewRes = await startReview({
            threadId: createdThreadId,
            target,
            delivery: "inline",
          });
          result = { ...reviewRes, reviewThreadId: createdThreadId };
        } catch (reviewErr) {
          cleanupCreated();
          throw reviewErr;
        }
      } else {
        result = await startReview({ threadId: threadId!, target, delivery: "inline" });
      }
      if (!mountedRef.current || session !== sessionRef.current) return;
      onStarted(result, delivery);
      onClose();
    } catch (err) {
      if (!mountedRef.current || session !== sessionRef.current) return;
      setError(errorMessage(err) || "Could not start review.");
    } finally {
      if (mountedRef.current && session === sessionRef.current) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="interaction-dialog"
      aria-labelledby={titleId}
      onClose={() => {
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
        if (startedOnBackdrop && event.target === dialogRef.current) onClose();
      }}
    >
      <form
        className="interaction-dialog__shell"
        method="dialog"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        <header className="interaction-dialog__header">
          <div className="interaction-dialog__header-main">
            <h2 id={titleId} className="interaction-dialog__title">
              Start review
            </h2>
          </div>
          <div className="interaction-dialog__header-actions">
            <button
              type="button"
              className="interaction-dialog__close"
              onClick={onClose}
              aria-label="Close review dialog"
              title="Close"
            >
              <Icon name="x" size={16} />
            </button>
          </div>
        </header>

        <div className="interaction-dialog__body">
          {missingInlineThread && (
            <div className="interaction-dialog__alert interaction-dialog__alert--warning" role="status">
              <Icon name="info" size={14} />
              <div className="interaction-dialog__alert-content">
                Start or select a conversation before running an inline code review, or choose Detached delivery.
              </div>
            </div>
          )}

          <fieldset className="interaction-dialog__fieldset">
            <legend id={targetLegendId} className="interaction-dialog__legend">
              Review target
            </legend>
            <div
              className="interaction-dialog__radios"
              role="radiogroup"
              aria-labelledby={targetLegendId}
            >
              {TARGET_PRESETS.map((preset, index) => {
                const selected = targetType === preset.type;
                return (
                  <div
                    key={preset.type}
                    className={`interaction-dialog__radio-card${
                      selected ? " interaction-dialog__radio-card--selected" : ""
                    }`}
                  >
                    <label className="interaction-dialog__radio-row">
                      <input
                        ref={index === 0 ? initialRadioRef : undefined}
                        type="radio"
                        name="review-target"
                        value={preset.type}
                        checked={selected}
                        onChange={() => handleTargetChange(preset.type)}
                        className="interaction-dialog__radio-input"
                      />
                      <span className="interaction-dialog__radio-content">
                        <span className="interaction-dialog__radio-title">{preset.label}</span>
                        <span className="interaction-dialog__radio-desc">{preset.description}</span>
                      </span>
                    </label>

                    {selected && preset.type === "baseBranch" && (
                      <div className="interaction-dialog__option-fields">
                        <div className="interaction-dialog__field">
                          <label htmlFor={branchId} className="interaction-dialog__label">
                            Base branch
                          </label>
                          <input
                            ref={branchInputRef}
                            id={branchId}
                            type="text"
                            className="interaction-dialog__input interaction-dialog__input--mono"
                            placeholder="main"
                            value={branch}
                            onChange={(event) => {
                              branchDirtyRef.current = true;
                              setBranch(event.target.value);
                              if (error) setError(null);
                            }}
                          />
                        </div>
                      </div>
                    )}

                    {selected && preset.type === "commit" && (
                      <div className="interaction-dialog__option-fields">
                        <div className="interaction-dialog__field">
                          <label htmlFor={shaId} className="interaction-dialog__label">
                            Commit SHA
                          </label>
                          <input
                            ref={shaInputRef}
                            id={shaId}
                            type="text"
                            className="interaction-dialog__input interaction-dialog__input--mono"
                            placeholder="e.g. a1b2c3d"
                            value={sha}
                            onChange={(event) => {
                              setSha(event.target.value);
                              if (error) setError(null);
                            }}
                          />
                        </div>
                        <div className="interaction-dialog__field">
                          <label htmlFor={commitTitleId} className="interaction-dialog__label">
                            Title (optional)
                          </label>
                          <input
                            id={commitTitleId}
                            type="text"
                            className="interaction-dialog__input"
                            placeholder="Commit summary"
                            value={commitTitle}
                            onChange={(event) => setCommitTitle(event.target.value)}
                          />
                        </div>
                      </div>
                    )}

                    {selected && preset.type === "custom" && (
                      <div className="interaction-dialog__option-fields">
                        <div className="interaction-dialog__field">
                          <label htmlFor={instructionsId} className="interaction-dialog__label">
                            Instructions
                          </label>
                          <textarea
                            ref={instructionsRef}
                            id={instructionsId}
                            className="interaction-dialog__textarea"
                            placeholder="Describe what the reviewer should focus on..."
                            value={instructions}
                            onChange={(event) => {
                              setInstructions(event.target.value);
                              if (error) setError(null);
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </fieldset>

          <fieldset className="interaction-dialog__fieldset">
            <legend id={deliveryLegendId} className="interaction-dialog__legend">
              Delivery
            </legend>
            <div
              className="interaction-dialog__delivery-grid"
              role="radiogroup"
              aria-labelledby={deliveryLegendId}
            >
              {DELIVERY_OPTIONS.map((option) => {
                const selected = delivery === option.value;
                return (
                  <div
                    key={option.value}
                    className={`interaction-dialog__radio-card${
                      selected ? " interaction-dialog__radio-card--selected" : ""
                    }`}
                  >
                    <label className="interaction-dialog__radio-row">
                      <input
                        type="radio"
                        name="review-delivery"
                        value={option.value}
                        checked={selected}
                        onChange={() => handleDeliveryChange(option.value)}
                        className="interaction-dialog__radio-input"
                      />
                      <span className="interaction-dialog__radio-content">
                        <span className="interaction-dialog__radio-title">{option.label}</span>
                        <span className="interaction-dialog__radio-desc">{option.description}</span>
                      </span>
                    </label>
                  </div>
                );
              })}
            </div>
          </fieldset>

          {inlineBlockedByRunning && (
            <div
              className="interaction-dialog__alert interaction-dialog__alert--warning"
              role="status"
            >
              <Icon name="alert" size={14} />
              <div className="interaction-dialog__alert-content">
                Wait for the current turn to finish or choose Detached delivery.
              </div>
            </div>
          )}

          {error && (
            <div className="interaction-dialog__alert interaction-dialog__alert--error" role="alert">
              <Icon name="alert" size={14} />
              <div className="interaction-dialog__alert-content">{error}</div>
            </div>
          )}
        </div>

        <footer className="interaction-dialog__footer">
          <button
            type="button"
            className="interaction-dialog__btn interaction-dialog__btn--secondary"
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="interaction-dialog__btn interaction-dialog__btn--primary"
            disabled={!canSubmit}
          >
            {submitting ? "Starting…" : "Start review"}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
