import { useId, useState } from "react";
import type { ReactElement, ReactNode } from "react";
import { Icon } from "../icons";
import type { IconName } from "../icons";
import "./tool-row.css";

export type ToolRowProps = {
  icon: IconName;
  verb?: string;
  label: string;
  mono?: boolean;
  status?: "running" | "ok" | "error";
  meta?: string;
  detail?: ReactNode;
  defaultOpen?: boolean;
  disabled?: boolean;
  /** 12.5px variant used by the sub-agent activity line. */
  small?: boolean;
};

/**
 * One dense transcript line for a tool call. Rows without `detail` are static;
 * rows with `detail` become a full-width disclosure button that reveals the
 * panel underneath. Open state is local and seeded once from `defaultOpen`.
 */
export function ToolRow({
  icon,
  verb,
  label,
  mono,
  status,
  meta,
  detail,
  defaultOpen = false,
  disabled = false,
  small = false,
}: ToolRowProps): ReactElement {
  const [open, setOpen] = useState(defaultOpen);
  const panelId = useId();

  const hasDetail = detail !== undefined && detail !== null;
  const expandable = hasDetail && !disabled;
  const expanded = expandable && open;

  const rootClassName = [
    "tool-row",
    status ? `tool-row--${status}` : null,
    expanded ? "tool-row--open" : null,
    disabled ? "tool-row--disabled" : null,
    small ? "tool-row--small" : null,
  ]
    .filter((value): value is string => value !== null)
    .join(" ");

  const content = (
    <>
      <span className="tool-row__icon">
        <Icon name={icon} size={15} />
      </span>
      {verb ? <span className="tool-row__verb">{verb}</span> : null}
      <span
        className={`tool-row__label${mono ? " tool-row__label--mono" : ""}`}
        title={label}
      >
        {label}
      </span>
      {meta ? <span className="tool-row__meta">{meta}</span> : null}
      {expandable ? (
        <Icon
          name="chevron-right"
          size={12}
          className={`tool-row__chevron${expanded ? " tool-row__chevron--open" : ""}`}
        />
      ) : null}
    </>
  );

  return (
    <div className={rootClassName}>
      {expandable ? (
        <button
          type="button"
          className="tool-row__head"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((current) => !current)}
        >
          {content}
        </button>
      ) : (
        <div className="tool-row__head tool-row__head--static">{content}</div>
      )}

      {expanded ? (
        <div className="tool-row__detail" id={panelId}>
          {detail}
        </div>
      ) : null}
    </div>
  );
}
