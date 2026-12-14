import { useEffect, useId, useMemo, useRef, useState } from "react";
import "./slash-palette.css";

export type SlashCommand = {
  name: string;
  description: string;
  category?: string;
};

export interface SlashCommandPaletteProps {
  open: boolean;
  query: string;
  commands: SlashCommand[];
  onPick(command: SlashCommand): void;
  onClose(): void;
  /** DOM id of the listbox, so the textarea can point `aria-controls` at it. */
  listId?: string;
}

export function SlashCommandPalette({
  open,
  query,
  commands,
  onPick,
  onClose,
  listId = "slash-command-list",
}: SlashCommandPaletteProps) {
  const idPrefix = useId();
  const [active, setActive] = useState(0);
  const optionRefs = useRef<Array<HTMLLIElement | null>>([]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase().replace(/^\//, "");
    if (!needle) return commands;
    return commands.filter(
      (command) =>
        command.name.toLowerCase().includes(needle) ||
        command.description.toLowerCase().includes(needle),
    );
  }, [commands, query]);

  // Reset the cursor whenever the palette opens or the query changes: a
  // same-length filter result must not keep a stale row selected.
  useEffect(() => {
    if (open) setActive(0);
  }, [open, query]);

  // Keep the cursor in range when the filtered list shrinks.
  useEffect(() => {
    setActive((previous) =>
      filtered.length === 0 ? 0 : Math.min(previous, filtered.length - 1),
    );
  }, [filtered.length]);

  // The list is capped at ~9 rows, so the arrow keys must scroll the active
  // option into view instead of selecting something off-screen.
  useEffect(() => {
    if (!open) return;
    optionRefs.current[active]?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      // An Enter that commits an IME composition belongs to the textarea.
      if (event.isComposing || event.keyCode === 229) return;
      // Only own keys that originate inside the composer textarea targeting this
      // palette when no nested picker popover is open. A global handler that
      // swallows Arrow/Enter/Escape would hijack dialogs, other inputs, or
      // open Model/Permission pickers.
      const target = event.target;
      if (!(target instanceof Element)) return;
      const textarea = target.closest(".composer-textarea");
      if (!textarea) return;
      const controls = textarea.getAttribute("aria-controls");
      if (controls !== listId) return;
      const composer = textarea.closest(".composer");
      if (
        composer?.querySelector(
          '.model-picker__panel, .permission-picker__popover, .composer-context-popover, [aria-expanded="true"].model-picker__trigger, [aria-expanded="true"].permission-picker__trigger, [aria-expanded="true"].composer-context--button',
        )
      ) {
        return;
      }

      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          event.stopPropagation();
          setActive((previous) =>
            filtered.length === 0 ? 0 : (previous + 1) % filtered.length,
          );
          break;
        case "ArrowUp":
          event.preventDefault();
          event.stopPropagation();
          setActive((previous) =>
            filtered.length === 0
              ? 0
              : (previous - 1 + filtered.length) % filtered.length,
          );
          break;
        case "Enter": {
          const command = filtered[active];
          if (command) {
            event.preventDefault();
            event.stopPropagation();
            onPick(command);
          } else {
            // Nothing to pick: close instead of letting the raw `/text` submit.
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
          break;
        }
        case "Escape":
          event.preventDefault();
          event.stopPropagation();
          onClose();
          break;
        default:
          break;
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [open, filtered, active, onPick, onClose, listId]);

  if (!open) return null;

  const optionId = (index: number) => `${idPrefix}-option-${index}`;

  return (
    <div className="slash-palette">
      <ul
        id={listId}
        className="slash-palette-list"
        role="listbox"
        aria-label="Slash commands"
      >
        {filtered.length === 0 ? (
          <li className="slash-palette-empty" role="presentation">
            No matching commands
          </li>
        ) : (
          filtered.map((command, index) => {
            const selected = index === active;
            return (
              <li
                key={`${command.name}-${index}`}
                id={optionId(index)}
                ref={(node) => {
                  optionRefs.current[index] = node;
                }}
                className={
                  selected
                    ? "slash-palette-item is-active"
                    : "slash-palette-item"
                }
                role="option"
                aria-selected={selected}
                onMouseEnter={() => setActive(index)}
                onMouseDown={(event) => {
                  event.preventDefault();
                  onPick(command);
                }}
              >
                <span className="slash-palette-name">/{command.name}</span>
                {command.category ? (
                  <span className="slash-palette-category">
                    {command.category}
                  </span>
                ) : null}
                <span className="slash-palette-description">
                  {command.description}
                </span>
              </li>
            );
          })
        )}
      </ul>
    </div>
  );
}
