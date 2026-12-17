import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import {
  getAppearanceSnapshot,
  subscribeAppearance,
  updateAppearance,
} from "../../lib/appearance";
import {
  AUTO_COMPACT_PERCENT_OPTIONS,
  activeContextTokens,
  contextLeftPercent,
  formatTokens,
  normalizeAutoCompactPercent,
  resolveContextWindow,
} from "../../lib/format/tokens";
import type { ThreadTokenUsage } from "../../lib/protocol/v2/ThreadTokenUsage";
import "./composer.css";

const RING_RADIUS = 5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export interface ContextWindowMeterProps {
  threadId?: string | null;
  usage: ThreadTokenUsage | null;
  providerWindow: number | null;
  providerName: string | null;
  modelName: string | null;
  compacting: boolean;
  canCompact: boolean;
  compactDisabledReason?: string;
  onCompact(): void;
}

export function ContextWindowMeter({
  threadId = null,
  usage,
  providerWindow,
  providerName,
  modelName,
  compacting,
  canCompact,
  compactDisabledReason,
  onCompact,
}: ContextWindowMeterProps) {
  const appearance = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getAppearanceSnapshot,
  );
  const [open, setOpen] = useState(false);
  const popoverId = useId();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const resolved = resolveContextWindow({
    providerWindow,
    usage,
    autoCompactPercent: appearance.autoCompactPercent,
  });
  const hasResolved = resolved !== null;

  useEffect(() => {
    setOpen(false);
  }, [threadId]);

  useEffect(() => {
    if (compacting || !hasResolved) {
      setOpen(false);
    }
  }, [compacting, hasResolved]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (!wrapRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector("dialog[open], [aria-modal='true']") !== null) return;
      const active = document.activeElement;
      if (
        wrapRef.current &&
        active instanceof Node &&
        active !== document.body &&
        !wrapRef.current.contains(active)
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open]);

  const hasUsage = usage !== null;
  const usedTokens = hasUsage ? activeContextTokens(usage) : 0;
  const contextLeft =
    resolved && hasUsage ? (contextLeftPercent(usage, resolved.tokens) ?? 100) : 100;
  const usedPercent = Math.min(100, Math.max(0, 100 - contextLeft));
  const resolvedPercent = resolved?.autoCompactPercent ?? appearance.autoCompactPercent;
  const criticalLeft = Math.max(10, 100 - resolvedPercent);
  const warningLeft = Math.max(criticalLeft + 10, 25);
  const tone =
    contextLeft <= criticalLeft ? "critical" : contextLeft <= warningLeft ? "warning" : "healthy";
  const dashOffset = RING_CIRCUMFERENCE * (1 - usedPercent / 100);

  const inputTokens = usage ? (usage.last?.inputTokens ?? usage.total?.inputTokens ?? 0) : 0;
  const cachedInputTokens = usage
    ? (usage.last?.cachedInputTokens ?? usage.total?.cachedInputTokens ?? 0)
    : 0;
  const outputTokens = usage ? (usage.last?.outputTokens ?? usage.total?.outputTokens ?? 0) : 0;
  const threadTotalTokens = usage ? (usage.total?.totalTokens ?? 0) : 0;

  return (
    <>
      <span className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
        {!compacting && resolved && hasUsage ? `${contextLeft}% of the context window left` : ""}
      </span>

      {compacting ? (
        <span className="composer-context composer-context--compacting" role="status">
          <span className="composer-context__spinner" aria-hidden="true" />
          <span className="composer-context__label">Compacting context…</span>
        </span>
      ) : resolved ? (
        <div
          className="composer-context-wrap"
          ref={wrapRef}
          onBlur={(event) => {
            if (
              event.relatedTarget instanceof Node &&
              !wrapRef.current?.contains(event.relatedTarget)
            ) {
              setOpen(false);
            }
          }}
        >
          <button
            ref={triggerRef}
            type="button"
            className="composer-context composer-context--button"
            data-tone={tone}
            aria-expanded={open}
            aria-haspopup="dialog"
            aria-controls={open ? popoverId : undefined}
            aria-label={
              hasUsage
                ? `Context window: ${contextLeft}% context left (${formatTokens(usedTokens)} of ${formatTokens(resolved.tokens)} tokens)`
                : `Context window: ${formatTokens(resolved.tokens)} context`
            }
            onClick={() => setOpen((v) => !v)}
          >
            <svg
              className="composer-context__ring"
              width="14"
              height="14"
              viewBox="0 0 14 14"
              aria-hidden="true"
              focusable="false"
            >
              <circle
                className="composer-context__ring-track"
                cx="7"
                cy="7"
                r={RING_RADIUS}
                fill="none"
                strokeWidth="1.75"
              />
              <circle
                className="composer-context__ring-fill"
                cx="7"
                cy="7"
                r={RING_RADIUS}
                fill="none"
                strokeWidth="1.75"
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={dashOffset}
                strokeLinecap={usedPercent > 0 ? "round" : undefined}
                strokeOpacity={usedPercent > 0 ? 1 : 0}
                transform="rotate(-90 7 7)"
              />
            </svg>
            <span className="composer-context__label">
              {hasUsage ? `${contextLeft}% context left` : `${formatTokens(resolved.tokens)} context`}
            </span>
          </button>

          {open && (
            <div
              id={popoverId}
              role="dialog"
              tabIndex={-1}
              aria-label="Context window details"
              className="composer-context-popover"
            >
              <div className="composer-context-popover__header">
                <span className="composer-context-popover__title">Context window</span>
                <span className="composer-context-popover__source">
                  {resolved.source === "provider" ? providerName || "Provider" : "Engine"}
                </span>
              </div>

              <div className="composer-context-popover__summary">
                <strong className="composer-context-popover__tokens">
                  {formatTokens(usedTokens)} / {formatTokens(resolved.tokens)} tokens
                </strong>
                <span className="composer-context-popover__left" data-tone={tone}>
                  {contextLeft}% left
                </span>
              </div>

              <div
                className="composer-context-popover__bar"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={resolved.tokens}
                aria-valuenow={Math.min(resolved.tokens, Math.max(0, Math.round(usedTokens)))}
                aria-label="Context window usage"
              >
                <div
                  className="composer-context-popover__bar-fill"
                  data-tone={tone}
                  style={{ width: `${usedPercent}%` }}
                />
              </div>

              <dl className="composer-context-popover__grid">
                {hasUsage && (
                  <>
                    <dt>Input</dt>
                    <dd>
                      {cachedInputTokens > 0
                        ? `${formatTokens(inputTokens)} (${formatTokens(cachedInputTokens)} cached)`
                        : formatTokens(inputTokens)}
                    </dd>
                    <dt>Output</dt>
                    <dd>{formatTokens(outputTokens)}</dd>
                    <dt>Thread total</dt>
                    <dd>{formatTokens(threadTotalTokens)}</dd>
                  </>
                )}
                {resolved.autoCompactLimit !== null && (
                  <>
                    <dt>Auto-compact</dt>
                    <dd className="composer-context-popover__autocompact">
                      <span>~{formatTokens(resolved.autoCompactLimit)}</span>
                      <select
                        className="composer-context-popover__select"
                        aria-label="Auto-compact threshold"
                        value={String(resolved.autoCompactPercent)}
                        onChange={(event) => {
                          const parsed = Number(event.target.value);
                          updateAppearance({
                            autoCompactPercent: normalizeAutoCompactPercent(parsed),
                          });
                        }}
                      >
                        {AUTO_COMPACT_PERCENT_OPTIONS.map((pct) => (
                          <option key={pct} value={String(pct)}>
                            {pct}%
                          </option>
                        ))}
                      </select>
                    </dd>
                  </>
                )}
                {modelName && (
                  <>
                    <dt>Model</dt>
                    <dd title={modelName}>{modelName}</dd>
                  </>
                )}
              </dl>

              <div className="composer-context-popover__footer">
                <button
                  type="button"
                  className="composer-context-popover__compact"
                  aria-disabled={!canCompact || undefined}
                  title={compactDisabledReason}
                  onClick={() => {
                    if (!canCompact) return;
                    wrapRef.current
                      ?.closest(".composer")
                      ?.querySelector<HTMLElement>("textarea:not(:disabled)")
                      ?.focus();
                    setOpen(false);
                    onCompact();
                  }}
                >
                  Compact context
                </button>
              </div>
            </div>
          )}
        </div>
      ) : null}
    </>
  );
}
