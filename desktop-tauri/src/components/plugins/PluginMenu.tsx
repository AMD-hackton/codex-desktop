import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";

export interface PluginMenuItem {
  id: string;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  /** Radio-style checked state (for filter menus). */
  checked?: boolean;
  onSelect(): void;
}

export interface PluginMenuProps {
  /** Accessible name of the trigger button. */
  label: string;
  trigger: ReactNode;
  items: PluginMenuItem[];
  triggerClassName?: string;
  /** Visible text label on the trigger (the button keeps `label` as its name). */
  align?: "start" | "end";
  radio?: boolean;
  disabled?: boolean;
}

/**
 * Trigger button + popover `role="menu"`. Closes on outside pointer, Escape
 * (consumed so the page itself does not also navigate back) and selection.
 */
export function PluginMenu({
  label,
  trigger,
  items,
  triggerClassName = "plugins-icon-button",
  align = "end",
  radio = false,
  disabled = false,
}: PluginMenuProps): ReactElement {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!open || !menu) return undefined;
    menu.style.transform = "";
    const rect = menu.getBoundingClientRect();
    const bounds = (
      menu.closest(".settings-panel, .plugins-scroll") ?? document.documentElement
    ).getBoundingClientRect();
    let dx = 0;
    if (rect.left < bounds.left + 8) {
      dx =
        rect.width >= bounds.width - 16
          ? bounds.left + 8 - rect.left
          : Math.min(bounds.left + 8 - rect.left, Math.max(0, bounds.right - 8 - rect.right));
    } else if (rect.right > bounds.right - 8) {
      dx = -Math.min(rect.right - (bounds.right - 8), Math.max(0, rect.left - (bounds.left + 8)));
    }
    if (dx !== 0) {
      menu.style.transform = `translateX(${Math.round(dx)}px)`;
    }
    return () => {
      menu.style.transform = "";
    };
  }, [open, align]);

  useEffect(() => {
    if (!open) return;
    rootRef.current?.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)')?.focus();
  }, [open]);

  const moveFocus = (delta: number) => {
    const nodes = [
      ...(rootRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? []),
    ];
    if (nodes.length === 0) return;
    const index = nodes.indexOf(document.activeElement as HTMLElement);
    nodes[(index + delta + nodes.length) % nodes.length]?.focus();
  };

  return (
    <span className="plugins-menu" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((current) => !current);
        }}
      >
        {trigger}
      </button>
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          className={`plugins-menu__list plugins-menu__list--${align}`}
          role="menu"
          aria-label={label}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              moveFocus(1);
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              moveFocus(-1);
            }
          }}
        >
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role={radio ? "menuitemradio" : "menuitem"}
              aria-checked={radio ? Boolean(item.checked) : undefined}
              className={`plugins-menu__item${item.danger ? " plugins-menu__item--danger" : ""}`}
              disabled={item.disabled}
              onClick={(event) => {
                event.stopPropagation();
                setOpen(false);
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
