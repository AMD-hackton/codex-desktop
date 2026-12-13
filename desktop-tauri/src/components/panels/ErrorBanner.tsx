import "./error-banner.css";

export type ErrorSeverity = "warning" | "error" | "fatal";

export interface ErrorBannerProps {
  message: string;
  severity?: ErrorSeverity;
  onDismiss?(): void;
  onRestart?(): void;
}

/** Never rely on colour alone: each severity keeps a visible word. */
const LABELS: Record<ErrorSeverity, string> = {
  warning: "Warning:",
  error: "Error:",
  fatal: "Fatal:",
};

export function ErrorBanner({ message, severity = "error", onDismiss, onRestart }: ErrorBannerProps) {
  const isAlert = severity !== "warning";

  return (
    <div className={`error-banner error-banner-${severity}`}>
      {/* The live region wraps only the text so the buttons are not re-announced. */}
      <span className="error-banner-text" role={isAlert ? "alert" : "status"}>
        <strong>{LABELS[severity]}</strong> {message}
      </span>
      {onRestart && (
        <button type="button" className="error-banner-button" onClick={onRestart}>
          Restart engine
        </button>
      )}
      {onDismiss && (
        <button
          type="button"
          className="error-banner-button"
          onClick={onDismiss}
          aria-label="Dismiss message"
        >
          Dismiss
        </button>
      )}
    </div>
  );
}
