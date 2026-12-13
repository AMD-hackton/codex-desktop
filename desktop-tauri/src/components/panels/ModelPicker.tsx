import { useEffect, useRef, useState } from "react";
import { Icon } from "../icons";
import "./model-picker.css";

export type ModelOption = {
  id: string;
  label: string;
  provider?: string;
  description?: string;
};

export type ModelPickerProps = {
  models: ModelOption[];
  selectedModel: string | null;
  effort: string | null;
  efforts: string[];
  onSelectModel(id: string): void;
  onSelectEffort(effort: string | null): void;
  disabled?: boolean;
};

const UNGROUPED = "Models";

/**
 * Model ids often arrive as provider paths (`openai/gpt-6.2-sol`). The
 * composer only has room for the model's own name, so fall back to the last
 * path segment when a distinct human label was not supplied.
 */
function lastPathSegment(value: string): string {
  const trimmed = value.trim();
  const slash = trimmed.lastIndexOf("/");
  if (slash < 0) return trimmed;
  const segment = trimmed.slice(slash + 1).trim();
  return segment || trimmed;
}

function modelDisplayLabel(model: ModelOption): string {
  const id = typeof model.id === "string" ? model.id.trim() : "";
  const provided = typeof model.label === "string" ? model.label.trim() : "";
  // A label that merely repeats the id is a fallback, not a display name.
  if (provided && provided !== id) return provided;
  return lastPathSegment(id || provided);
}

function unknownModelLabel(id: string): string {
  const name = lastPathSegment(id);
  return name ? `${name} (unknown)` : "Select model";
}

/** Effort values arrive lower-case (`high`); the trigger reads `High`. */
function formatEffort(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function ModelPicker({
  models,
  selectedModel,
  effort,
  efforts,
  onSelectModel,
  onSelectEffort,
  disabled = false,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const modelList = Array.isArray(models) ? models.filter(Boolean) : [];
  const effortList = Array.isArray(efforts)
    ? efforts.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (!(event.target instanceof Node)) return;
      if (!rootRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // The picker owns Escape while it is open; do not also close an
      // ancestor dialog.
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  // A disabled trigger must not leave an interactive panel open.
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  // On open, move focus onto the checked item (or the first one) so the menu
  // is keyboard-navigable straight away.
  useEffect(() => {
    if (!open) return;
    const root = panelRef.current;
    if (!root) return;
    const checked =
      root.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]') ??
      root.querySelector<HTMLButtonElement>('[role="menuitemradio"]');
    checked?.focus();
  }, [open]);

  const moveFocus = (direction: 1 | -1 | "first" | "last") => {
    const root = panelRef.current;
    if (!root) return;
    const items = Array.from(
      root.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ).filter((item) => !item.disabled);
    if (items.length === 0) return;

    if (direction === "first") {
      items[0]?.focus();
      return;
    }
    if (direction === "last") {
      items[items.length - 1]?.focus();
      return;
    }

    const current = document.activeElement;
    const index = items.indexOf(current as HTMLButtonElement);
    const next =
      index < 0
        ? direction === 1
          ? 0
          : items.length - 1
        : (index + direction + items.length) % items.length;
    items[next]?.focus();
  };

  const selected = modelList.find((model) => model.id === selectedModel) ?? null;

  const groups = new Map<string, ModelOption[]>();
  for (const model of modelList) {
    const provider =
      typeof model.provider === "string" && model.provider.trim()
        ? model.provider.trim()
        : UNGROUPED;
    const bucket = groups.get(provider);
    if (bucket) {
      bucket.push(model);
    } else {
      groups.set(provider, [model]);
    }
  }

  const chooseModel = (id: string) => {
    onSelectModel(id);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const chooseEffort = (next: string | null) => {
    onSelectEffort(next);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const triggerLabel = selected
    ? modelDisplayLabel(selected)
    : selectedModel
      ? unknownModelLabel(selectedModel)
      : "Select model";

  // Group headers only earn their space when there is more than one group to
  // distinguish between.
  const showGroupLabels = groups.size > 1;

  const toggle = () => {
    if (disabled) return;
    setOpen((value) => !value);
  };

  return (
    <div
      className="model-picker"
      ref={rootRef}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && rootRef.current?.contains(next)) return;
        setOpen(false);
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="model-picker__trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        title={selected?.description}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          if (!open) {
            setOpen(true);
            return;
          }
          moveFocus(event.key === "ArrowDown" ? 1 : -1);
        }}
      >
        <span className="model-picker__model">{triggerLabel}</span>
        {effort && <span className="model-picker__effort">{formatEffort(effort)}</span>}
        <Icon name="chevron-up" size={12} className="model-picker__chevron" />
      </button>

      {open && !disabled && (
        <div
          ref={panelRef}
          className="model-picker__panel"
          role="menu"
          aria-label="Model and reasoning effort"
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              moveFocus(1);
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              moveFocus(-1);
            } else if (event.key === "Home") {
              event.preventDefault();
              moveFocus("first");
            } else if (event.key === "End") {
              event.preventDefault();
              moveFocus("last");
            }
          }}
        >
          {modelList.length === 0 && (
            <div className="model-picker__empty">No models available</div>
          )}

          {[...groups.entries()].map(([provider, options]) => (
            <div key={provider} role="group" aria-label={provider}>
              {showGroupLabels && (
                <div className="model-picker__group-label">{provider}</div>
              )}
              {options.map((model, index) => {
                const checked = model.id === selectedModel;
                return (
                  <button
                    key={`${provider}:${model.id}:${index}`}
                    type="button"
                    role="menuitemradio"
                    aria-checked={checked}
                    title={model.description}
                    tabIndex={-1}
                    className="model-picker__row"
                    onClick={() => chooseModel(model.id)}
                  >
                    <span className="model-picker__row-label">{modelDisplayLabel(model)}</span>
                    {checked && (
                      <span className="model-picker__check" aria-hidden="true">
                        <Icon name="check" size={14} />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))}

          {modelList.length > 0 && (
            <div role="separator" className="model-picker__separator" />
          )}

          <div role="group" aria-label="Reasoning effort">
            <div className="model-picker__group-label">Reasoning effort</div>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={effort === null}
              tabIndex={-1}
              className="model-picker__row"
              onClick={() => chooseEffort(null)}
            >
              <span className="model-picker__row-label">Default</span>
              {effort === null && (
                <span className="model-picker__check" aria-hidden="true">
                  <Icon name="check" size={14} />
                </span>
              )}
            </button>
            {effortList.map((value, index) => {
              const checked = effort === value;
              return (
                <button
                  key={`${value}:${index}`}
                  type="button"
                  role="menuitemradio"
                  aria-checked={checked}
                  tabIndex={-1}
                  className="model-picker__row"
                  onClick={() => chooseEffort(value)}
                >
                  <span className="model-picker__row-label">{formatEffort(value)}</span>
                  {checked && (
                    <span className="model-picker__check" aria-hidden="true">
                      <Icon name="check" size={14} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
