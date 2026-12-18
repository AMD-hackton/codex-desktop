import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";

import { Icon } from "../icons";
import {
  DESKTOP_WORKSPACE_PERMISSION_DESCRIPTION,
  isWorkspacePermissionId,
} from "../../lib/api/permissions";
import "./permission-picker.css";

export type PermissionProfileOption = {
  id: string;
  label: string;
  description?: string;
  risk?: "low" | "medium" | "high";
};

export type PermissionPickerProps = {
  profiles: PermissionProfileOption[];
  selectedId: string | null;
  onSelect(id: string): void;
  disabled?: boolean;
};

/** The control is the composer's "Approve for me" affordance. */
const FALLBACK_LABEL = "Approve for me";

function lastPathSegment(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "";
  const segments = trimmed.split(/[\\/]+/).filter((segment) => segment.length > 0);
  return segments.length > 0 ? segments[segments.length - 1] : trimmed;
}

/**
 * Profile ids are engine presets with a leading colon (`:read-only`). The app
 * speaks plain English, and the engine sends no names or descriptions, so the
 * copy for the built-ins and `desktop-workspace` lives here. Unknown ids fall
 * back to the id itself, humanised, so a new preset still reads as words.
 */
const PROFILE_COPY: Record<string, { label: string; description: string }> = {
  ":read-only": {
    label: "Read only",
    description: "Codex can read files but cannot edit them or run commands.",
  },
  ":workspace": {
    label: "Approve for me",
    description: "Codex can edit files in this workspace and asks before running commands.",
  },
  "desktop-workspace": {
    label: "Approve for me",
    description: DESKTOP_WORKSPACE_PERMISSION_DESCRIPTION,
  },
  ":danger-full-access": {
    label: "Full access",
    description: "Codex can edit any file and run commands without asking.",
  },
};

function humanize(value: string): string {
  const words = value
    .replace(/^:+/, "")
    .split(/[\\/_-]+/)
    .filter((word) => word.length > 0);
  if (words.length === 0) return "";
  const sentence = words.join(" ");
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

function visibleLabel(profile: PermissionProfileOption): string {
  const copy = PROFILE_COPY[profile.id];
  if (copy) return copy.label;
  const label = typeof profile.label === "string" ? profile.label.trim() : "";
  const source = label.length > 0 ? label : typeof profile.id === "string" ? profile.id : "";
  // A namespaced id ("workspace/read-only") reads best as its final segment.
  return lastPathSegment(source);
}

function visibleDescription(profile: PermissionProfileOption): string {
  const description =
    typeof profile.description === "string" ? profile.description.trim() : "";
  return description || PROFILE_COPY[profile.id]?.description || "";
}

function matchesSelectedProfile(
  profileId: string,
  selectedId: string | null,
  hasExactMatch: boolean,
): boolean {
  if (!selectedId) return false;
  if (profileId === selectedId) return true;
  if (!hasExactMatch && isWorkspacePermissionId(selectedId) && isWorkspacePermissionId(profileId)) {
    return true;
  }
  return false;
}

export function PermissionPicker({
  profiles: rawProfiles,
  selectedId,
  onSelect,
  disabled = false,
}: PermissionPickerProps) {
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const optionRefs = useRef<Array<HTMLLIElement | null>>([]);

  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  // The engine can answer with `undefined` before the catalogue loads.
  const profiles = Array.isArray(rawProfiles) ? rawProfiles.filter(Boolean) : [];

  const exactSelectedProfile = profiles.find((profile) => profile.id === selectedId) ?? null;
  const hasExactMatch = exactSelectedProfile !== null;
  const selectedProfile =
    exactSelectedProfile ??
    (selectedId
      ? profiles.find((profile) =>
          matchesSelectedProfile(profile.id, selectedId, false),
        ) ?? null
      : null);

  const selectedSegment = selectedProfile ? visibleLabel(selectedProfile) : "";
  const unlistedSegment = typeof selectedId === "string" ? lastPathSegment(selectedId) : "";
  const triggerLabel =
    selectedSegment ||
    (isWorkspacePermissionId(selectedId) ? FALLBACK_LABEL : "") ||
    humanize(unlistedSegment) ||
    FALLBACK_LABEL;

  const openList = (preferredIndex?: number) => {
    if (disabled) return;
    const selectedIndex = profiles.findIndex((profile) =>
      matchesSelectedProfile(profile.id, selectedId, hasExactMatch),
    );
    const requested = preferredIndex ?? (selectedIndex >= 0 ? selectedIndex : 0);
    const nextIndex =
      profiles.length === 0 ? -1 : Math.min(Math.max(requested, 0), profiles.length - 1);
    setActiveIndex(nextIndex);
    setOpen(true);
  };

  const closeList = (restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  };

  const commit = (index: number) => {
    if (disabled) return;
    const profile = profiles[index];
    if (!profile) return;
    onSelect(profile.id);
    closeList(true);
  };

  const moveActive = (delta: number) => {
    if (profiles.length === 0) return;
    setActiveIndex((current) => {
      if (current < 0) return delta > 0 ? 0 : profiles.length - 1;
      return (current + delta + profiles.length) % profiles.length;
    });
  };

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: MouseEvent) => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && !root.contains(event.target)) {
        setOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Only the popover whose trigger owns focus may consume Escape, and it
      // must not also close an ancestor dialog.
      const root = rootRef.current;
      const active = document.activeElement;
      if (!root || !(active instanceof Node) || !root.contains(active)) return;
      event.preventDefault();
      event.stopPropagation();
      closeList(true);
    };

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const node = optionRefs.current[activeIndex];
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [open, activeIndex]);

  // A disabled control must not keep an interactive list open.
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;

    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        if (open) moveActive(1);
        else openList(profiles.length > 0 ? 0 : -1);
        break;
      case "ArrowUp":
        event.preventDefault();
        if (open) moveActive(-1);
        else openList(profiles.length - 1);
        break;
      case "Home":
        if (!open) break;
        event.preventDefault();
        if (profiles.length > 0) setActiveIndex(0);
        break;
      case "End":
        if (!open) break;
        event.preventDefault();
        if (profiles.length > 0) setActiveIndex(profiles.length - 1);
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        if (open) commit(activeIndex);
        else openList();
        break;
      case "Tab":
        if (open) setOpen(false);
        break;
      default:
        break;
    }
  };

  const activeOption =
    activeIndex >= 0 && activeIndex < profiles.length ? profiles[activeIndex] : undefined;

  return (
    <div className="permission-picker" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="permission-picker__trigger"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={
          open && activeOption ? `${baseId}-option-${activeIndex}` : undefined
        }
        aria-label={
          exactSelectedProfile
            ? `Permission profile: ${exactSelectedProfile.label?.trim() || exactSelectedProfile.id}`
            : selectedId
              ? `Permission profile: ${selectedId}`
              : "Permission profile"
        }
        title={
          exactSelectedProfile
            ? exactSelectedProfile.label?.trim() || exactSelectedProfile.id
            : selectedId || undefined
        }
        disabled={disabled}
        onClick={() => {
          if (open) setOpen(false);
          else openList();
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="permission-picker__trigger-label">{triggerLabel}</span>
        <Icon name="chevron-down" size={12} className="permission-picker__chevron" />
      </button>

      {open && (
        <div className="permission-picker__popover">
          <ul
            id={listboxId}
            role="listbox"
            aria-label="Permission profiles"
            className="permission-picker__list"
          >
            {profiles.length === 0 ? (
              <li
                role="option"
                aria-selected="false"
                aria-disabled="true"
                className="permission-picker__empty"
              >
                No permission profiles available.
              </li>
            ) : (
              profiles.map((profile, index) => {
                const isSelected = matchesSelectedProfile(
                  profile.id,
                  selectedId,
                  hasExactMatch,
                );
                const isActive = index === activeIndex;
                const description = visibleDescription(profile);
                const label = visibleLabel(profile) || FALLBACK_LABEL;
                const rawLabel =
                  typeof profile.label === "string" && profile.label.trim().length > 0
                    ? profile.label.trim()
                    : typeof profile.id === "string"
                      ? profile.id
                      : "";

                return (
                  <li
                    key={`${profile.id}:${index}`}
                    id={`${baseId}-option-${index}`}
                    ref={(node) => {
                      optionRefs.current[index] = node;
                    }}
                    role="option"
                    aria-selected={isSelected}
                    className="permission-picker__option"
                    data-active={isActive ? "true" : undefined}
                    data-selected={isSelected ? "true" : undefined}
                    title={rawLabel && rawLabel !== label ? rawLabel : undefined}
                    onMouseMove={() => setActiveIndex(index)}
                    onClick={() => commit(index)}
                  >
                    <span className="permission-picker__option-text">
                      <span className="permission-picker__option-label">{label}</span>
                      {description && (
                        <span className="permission-picker__option-description">
                          {description}
                        </span>
                      )}
                    </span>
                    {isSelected && (
                      <span className="permission-picker__check" aria-hidden="true">
                        <Icon name="check" size={14} />
                      </span>
                    )}
                  </li>
                );
              })
            )}
          </ul>
        </div>
      )}
    </div>
  );
}
