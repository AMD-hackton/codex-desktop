import type { CSSProperties, ReactElement, SVGProps } from "react";

/**
 * One stroke icon set for the whole shell. Every glyph is drawn on a 24×24
 * grid with a 1.7px stroke so the rail, sidebar and transcript share a single
 * visual weight. Icons are decorative by default; pass `title` to expose one
 * to assistive technology.
 */

const paths = {
  "new-chat": (
    <>
      <path d="M12 4H5.5A1.5 1.5 0 0 0 4 5.5v13A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V12" />
      <path d="M14.2 4.6a2 2 0 0 1 2.8 2.8l-7 7-3.5.7.7-3.5z" />
    </>
  ),
  chat: (
    <path d="M4 6.6A2.6 2.6 0 0 1 6.6 4h10.8A2.6 2.6 0 0 1 20 6.6v6.9a2.6 2.6 0 0 1-2.6 2.6h-4.6l-4 3.1a.8.8 0 0 1-1.3-.6v-2.5h-.9A2.6 2.6 0 0 1 4 13.5z" />
  ),
  agent: (
    <>
      <path d="M11.4 3.7 13 8l4.3 1.6-4.3 1.6-1.6 4.3-1.6-4.3L5.5 9.6 9.8 8z" />
      <path d="M17.7 14.6l.8 2.1 2.1.8-2.1.8-.8 2.1-.8-2.1-2.1-.8 2.1-.8z" />
    </>
  ),
  folder: (
    <path d="M4 7.5A1.5 1.5 0 0 1 5.5 6h3.1c.4 0 .8.2 1.1.4L11.4 8h7.1A1.5 1.5 0 0 1 20 9.5v8A1.5 1.5 0 0 1 18.5 19h-13A1.5 1.5 0 0 1 4 17.5z" />
  ),
  "folder-plus": (
    <>
      <path d="M4 7.5A1.5 1.5 0 0 1 5.5 6h3.1c.4 0 .8.2 1.1.4L11.4 8h7.1A1.5 1.5 0 0 1 20 9.5v8A1.5 1.5 0 0 1 18.5 19h-13A1.5 1.5 0 0 1 4 17.5z" />
      <path d="M12 10.9v5.2M9.4 13.5h5.2" />
    </>
  ),
  plus: <path d="M12 5.4v13.2M5.4 12h13.2" />,
  ban: (
    <>
      <circle cx="12" cy="12" r="8.2" />
      <path d="m6.4 6.4 11.2 11.2" />
    </>
  ),
  monitor: (
    <>
      <rect x="3.2" y="4.6" width="17.6" height="11.6" rx="2.2" />
      <path d="M9.4 20h5.2M12 16.2V20" />
    </>
  ),
  more: (
    <>
      <circle cx="5.6" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="18.4" cy="12" r="1.3" fill="currentColor" stroke="none" />
    </>
  ),
  plug: (
    <>
      <path d="M9 3.5v5M15 3.5v5" />
      <path d="M6.5 8.5h11v2.7a5.5 5.5 0 0 1-5.5 5.5 5.5 5.5 0 0 1-5.5-5.5z" />
      <path d="M12 16.7v3.8" />
    </>
  ),
  grid: (
    <>
      <rect x="4" y="4" width="6.4" height="6.4" rx="1.6" />
      <rect x="13.6" y="4" width="6.4" height="6.4" rx="1.6" />
      <rect x="4" y="13.6" width="6.4" height="6.4" rx="1.6" />
      <rect x="13.6" y="13.6" width="6.4" height="6.4" rx="1.6" />
    </>
  ),
  help: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.8v5.4" />
      <circle cx="12" cy="16.3" r="0.95" fill="currentColor" stroke="none" />
    </>
  ),
  sliders: (
    <>
      <path d="M4 7h9.5M17.5 7H20M4 12h4M12 12h8M4 17h10.5M18.5 17H20" />
      <circle cx="15.5" cy="7" r="1.9" />
      <circle cx="10" cy="12" r="1.9" />
      <circle cx="16.5" cy="17" r="1.9" />
    </>
  ),
  search: (
    <>
      <circle cx="10.8" cy="10.8" r="6.3" />
      <path d="m15.6 15.6 4 4" />
    </>
  ),
  "chevron-down": <path d="m6.5 9.5 5.5 5.5 5.5-5.5" />,
  "chevron-up": <path d="m6.5 14.5 5.5-5.5 5.5 5.5" />,
  "chevron-right": <path d="m9.5 6.5 5.5 5.5-5.5 5.5" />,
  "chevron-left": <path d="m14.5 6.5-5.5 5.5 5.5 5.5" />,
  "panel-left": (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.2" />
      <path d="M9.6 4.5v15" />
    </>
  ),
  "panel-right": (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.2" />
      <path d="M14.4 4.5v15" />
    </>
  ),
  split: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.2" />
      <path d="M12 4.5v15" />
    </>
  ),
  expand: (
    <>
      <path d="M14.5 4.5h5v5" />
      <path d="M19.5 4.5 13.8 10.2" />
      <path d="M9.5 19.5h-5v-5" />
      <path d="M4.5 19.5 10.2 13.8" />
    </>
  ),
  collapse: (
    <>
      <path d="M14.2 4.8v5h5" />
      <path d="m19.5 4.5-5.3 5.3" />
      <path d="M4.8 14.2h5v5" />
      <path d="m4.5 19.5 5.3-5.3" />
    </>
  ),
  share: (
    <>
      <path d="M12 14.8V4.2" />
      <path d="m8.4 7.6 3.6-3.5 3.6 3.5" />
      <path d="M5 13.8v4.4a1.8 1.8 0 0 0 1.8 1.8h10.4a1.8 1.8 0 0 0 1.8-1.8v-4.4" />
    </>
  ),
  copy: (
    <>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
      <path d="M15.5 5.5v-.6a1.4 1.4 0 0 0-1.4-1.4H5.9A1.4 1.4 0 0 0 4.5 4.9v8.2a1.4 1.4 0 0 0 1.4 1.4h.6" />
    </>
  ),
  "thumb-up": (
    <>
      <path d="M7.5 10.5v8.9H5.2a1.2 1.2 0 0 1-1.2-1.2v-6.5a1.2 1.2 0 0 1 1.2-1.2z" />
      <path d="M7.5 10.5 11 3.9a1.6 1.6 0 0 1 2.9 1.2l-.7 4h4.6a1.7 1.7 0 0 1 1.7 2.1l-1.2 6.2a1.7 1.7 0 0 1-1.7 1.4H7.5" />
    </>
  ),
  "thumb-down": (
    <>
      <path d="M16.5 13.5V4.6h2.3a1.2 1.2 0 0 1 1.2 1.2v6.5a1.2 1.2 0 0 1-1.2 1.2z" />
      <path d="M16.5 13.5 13 20.1a1.6 1.6 0 0 1-2.9-1.2l.7-4H6.2a1.7 1.7 0 0 1-1.7-2.1l1.2-6.2A1.7 1.7 0 0 1 7.4 5.2h9.1" />
    </>
  ),
  speaker: (
    <>
      <path d="M4 9.8h3L11.4 6v12L7 14.2H4z" />
      <path d="M15 9.4a3.6 3.6 0 0 1 0 5.2" />
      <path d="M17.6 6.8a7.3 7.3 0 0 1 0 10.4" />
    </>
  ),
  terminal: (
    <>
      <path d="m4.8 7.4 4.4 4.6-4.4 4.6" />
      <path d="M11.6 16.6h7.6" />
    </>
  ),
  file: (
    <>
      <path d="M6.4 3.8h6.7l4.5 4.6v11.8a1 1 0 0 1-1 1H6.4a1 1 0 0 1-1-1V4.8a1 1 0 0 1 1-1z" />
      <path d="M13 3.8v4.7h4.6" />
    </>
  ),
  /** Two stacked sheets: the artifacts/right-panel toggle. */
  documents: (
    <>
      <path d="M6.9 3.6h5.4l3.3 3.4v2.7" />
      <path d="M6.9 3.6a1 1 0 0 0-1 1v10.9" />
      <path d="M9.6 7.1h5.3l3.5 3.6v8.5a1 1 0 0 1-1 1H9.6a1 1 0 0 1-1-1V8.1a1 1 0 0 1 1-1z" />
      <path d="M14.9 7.1v3.7h3.5" />
    </>
  ),
  image: (
    <>
      <rect x="3.8" y="4.8" width="16.4" height="14.4" rx="2.2" />
      <circle cx="9" cy="10" r="1.7" />
      <path d="m5.4 17.4 4.5-4.2 3.2 3 2.4-2.1 3.5 3.3" />
    </>
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="8.6" />
      <path d="M3.6 12h16.8" />
      <path d="M12 3.4c2.2 2.4 3.4 5.4 3.4 8.6S14.2 18.2 12 20.6c-2.2-2.4-3.4-5.4-3.4-8.6S9.8 5.8 12 3.4z" />
    </>
  ),
  paperclip: (
    <path d="M16.9 10.6 9.7 17.8a3.6 3.6 0 0 1-5.1-5.1l7.9-7.9a2.4 2.4 0 0 1 3.4 3.4l-7.9 7.9a1.2 1.2 0 0 1-1.7-1.7l7.2-7.2" />
  ),
  mic: (
    <>
      <rect x="9.2" y="3.4" width="5.6" height="10.2" rx="2.8" />
      <path d="M5.8 11.4a6.2 6.2 0 0 0 12.4 0" />
      <path d="M12 17.6v3" />
    </>
  ),
  "arrow-up": (
    <>
      <path d="M12 19.4V4.8" />
      <path d="m5.8 11 6.2-6.2L18.2 11" />
    </>
  ),
  stop: <rect x="6.6" y="6.6" width="10.8" height="10.8" rx="2.2" fill="currentColor" stroke="none" />,
  x: <path d="m6 6 12 12M18 6 6 18" />,
  check: <path d="m4.8 12.6 4.7 4.7L19.2 7.2" />,
  alert: (
    <>
      <path d="M12 4.2 21 19.4a1 1 0 0 1-.9 1.5H3.9a1 1 0 0 1-.9-1.5z" />
      <path d="M12 9.6v4.6" />
      <circle cx="12" cy="17.2" r="0.95" fill="currentColor" stroke="none" />
    </>
  ),
  gear: (
    <>
      <circle cx="12" cy="12" r="3.1" />
      <path d="M19.4 14.6a1.6 1.6 0 0 0 .3 1.8l.1.1a1.9 1.9 0 1 1-2.7 2.7l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5v.3a1.9 1.9 0 1 1-3.8 0v-.2a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a1.9 1.9 0 1 1-2.7-2.7l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3.3a1.9 1.9 0 1 1 0-3.8h.2a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a1.9 1.9 0 1 1 2.7-2.7l.1.1a1.6 1.6 0 0 0 1.8.3h.1a1.6 1.6 0 0 0 1-1.5V3.3a1.9 1.9 0 1 1 3.8 0v.2a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a1.9 1.9 0 1 1 2.7 2.7l-.1.1a1.6 1.6 0 0 0-.3 1.8v.1a1.6 1.6 0 0 0 1.5 1h.3a1.9 1.9 0 1 1 0 3.8h-.2a1.6 1.6 0 0 0-1.5 1z" />
    </>
  ),
  trash: (
    <>
      <path d="M4.6 6.6h14.8" />
      <path d="M9.4 6.6V4.9a1 1 0 0 1 1-1h3.2a1 1 0 0 1 1 1v1.7" />
      <path d="M6.4 6.6 7.3 19a1 1 0 0 0 1 .9h7.4a1 1 0 0 0 1-.9l.9-12.4" />
    </>
  ),
  archive: (
    <>
      <rect x="3.8" y="4.4" width="16.4" height="4.4" rx="1.4" />
      <path d="M5.4 8.8v9.8a1 1 0 0 0 1 1h11.2a1 1 0 0 0 1-1V8.8" />
      <path d="M10 12.6h4" />
    </>
  ),
  refresh: (
    <>
      <path d="M19.4 12a7.4 7.4 0 1 1-2.2-5.2" />
      <path d="M19.6 4.4v4.2h-4.2" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.4" />
      <path d="M12 7.4V12l3.2 2" />
    </>
  ),
  code: (
    <>
      <path d="m8.4 8-4.2 4 4.2 4" />
      <path d="m15.6 8 4.2 4-4.2 4" />
    </>
  ),
  external: (
    <>
      <path d="M13.5 5H19v5.5" />
      <path d="M19 5 11 13" />
      <path d="M17 14v3.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 5 17.5v-9A1.5 1.5 0 0 1 6.5 7H10" />
    </>
  ),
  link: (
    <>
      <path d="M10.4 13.6a4 4 0 0 0 5.7 0l2.6-2.6a4 4 0 0 0-5.7-5.7l-1.4 1.4" />
      <path d="M13.6 10.4a4 4 0 0 0-5.7 0l-2.6 2.6a4 4 0 0 0 5.7 5.7l1.4-1.4" />
    </>
  ),
  "file-plus": (
    <>
      <path d="M6.4 3.8h6.7l4.5 4.6v11.8a1 1 0 0 1-1 1H6.4a1 1 0 0 1-1-1V4.8a1 1 0 0 1 1-1z" />
      <path d="M13 3.8v4.7h4.6" />
      <path d="M12 12.4v5M9.5 14.9h5" />
    </>
  ),
  "home-filled": (
    <path
      d="M11.1 4.1q.9-.7 1.8 0l6.5 5q.6.5.6 1.3v8a1.6 1.6 0 0 1-1.6 1.6h-3.9v-5a1.4 1.4 0 0 0-1.4-1.4h-2.2A1.4 1.4 0 0 0 9.5 15v5H5.6A1.6 1.6 0 0 1 4 18.4v-8q0-.8.6-1.3z"
      fill="currentColor"
      stroke="none"
    />
  ),
  home: (
    <>
      <path d="M11.1 4.1q.9-.7 1.8 0l6.5 5q.6.5.6 1.3v8.1a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5v-8.1q0-.8.6-1.3z" />
      <path d="M9.6 20v-5.2a1.4 1.4 0 0 1 1.4-1.4h2a1.4 1.4 0 0 1 1.4 1.4V20" />
    </>
  ),
  pages: (
    <>
      <rect x="4.5" y="7.5" width="11.5" height="12.5" rx="2" />
      <path d="M8 7.5V6a2 2 0 0 1 2-2h7.5a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2H16" />
    </>
  ),
  "calendar-check": (
    <>
      <rect x="4" y="5.5" width="16" height="14.5" rx="2.2" />
      <path d="M8.5 3.6v3M15.5 3.6v3" />
      <path d="M4 9.8h16" />
      <path d="m9 15 2 2 4-4" />
    </>
  ),
  "history-cycle": (
    <>
      <path d="M4.2 14.5A8.2 8.2 0 1 0 6.2 6.2" />
      <path d="M6.2 3.2v3h3" />
      <circle cx="12" cy="12" r="1.45" fill="currentColor" stroke="none" />
    </>
  ),
  "git-branch": (
    <>
      <circle cx="6.5" cy="6" r="2.3" />
      <circle cx="6.5" cy="18" r="2.3" />
      <circle cx="17.5" cy="6" r="2.3" />
      <path d="M6.5 8.3v7.4" />
      <path d="M6.5 15.7c0-4.1 11-3.3 11-7.4" />
    </>
  ),
  filter: <path d="M4 7h16M7 12h10M10 17h4" />,
  sparkle: (
    <path
      d="M11.6 3Q12 2.2 12.4 3C13 7.6 16.4 11 21 11.6Q21.8 12 21 12.4C16.4 13 13 16.4 12.4 21Q12 21.8 11.6 21C11 16.4 7.6 13 3 12.4Q2.2 12 3 11.6C7.6 11 11 7.6 11.6 3Z"
      fill="currentColor"
      stroke="none"
    />
  ),
  "quota-gauge": (
    <g fill="currentColor" stroke="none">
      <circle cx="12" cy="3.7" r="1.08" />
      <circle cx="16.15" cy="4.81" r="1.08" />
      <circle cx="19.19" cy="7.85" r="1.08" />
      <circle cx="20.3" cy="12" r="1.08" />
      <circle cx="19.19" cy="16.15" r="1.08" />
      <circle cx="16.15" cy="19.19" r="1.08" />
      <circle cx="12" cy="20.3" r="1.08" />
      <circle cx="7.85" cy="19.19" r="1.08" />
      <circle cx="4.81" cy="16.15" r="1.08" />
      <circle cx="3.7" cy="12" r="1.08" />
      <circle cx="4.81" cy="7.85" r="1.08" />
      <circle cx="7.85" cy="4.81" r="1.08" />
    </g>
  ),
  user: (
    <>
      <circle cx="12" cy="8.2" r="3.5" />
      <path d="M5.2 19.6a6.8 5.6 0 0 1 13.6 0" />
    </>
  ),
  shield: (
    <path d="M12 3.6 5.2 6.3v5.4c0 4.3 2.9 7.7 6.8 9 3.9-1.3 6.8-4.7 6.8-9V6.3z" />
  ),
  flask: (
    <>
      <path d="M9 4.2h6" />
      <path d="M10.2 4.2v4.6L5.4 17.4Q4.4 19.6 6.8 19.6h10.4Q19.6 19.6 18.6 17.4L13.8 8.8V4.2" />
      <path d="M6.9 14.8h10.2" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="8.1" r="0.95" fill="currentColor" stroke="none" />
      <path d="M12 11.4v4.8" />
    </>
  ),
  cursor: (
    <path d="M5.5 4.8 18.8 10.6a.7.7 0 0 1-.05 1.3l-5.4 1.8-1.8 5.4a.7.7 0 0 1-1.3.05L4.4 5.8a.75.75 0 0 1 1.1-1z" />
  ),
  eye: (
    <>
      <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z" />
      <circle cx="12" cy="12" r="2.8" />
    </>
  ),
  "window-minimize": <path d="M6 12h12" />,
  "window-maximize": <rect x="5.5" y="5.5" width="13" height="13" rx="1.5" />,
  "window-close": <path d="M6 6l12 12M18 6 6 18" />,
  "auto-update": (
    <>
      <path d="M12 5.2v9.2" />
      <path d="m8.4 10.9 3.6 3.7 3.6-3.7" />
      <path d="M5.8 13.8v2.5a2.4 2.4 0 0 0 2.4 2.4h7.6a2.4 2.4 0 0 0 2.4-2.4v-2.5" />
    </>
  ),
} as const;

export type IconName = keyof typeof paths;

export type IconProps = {
  name: IconName;
  size?: number;
  className?: string;
  strokeWidth?: number;
  /** Accessible name. Omit for decorative icons. */
  title?: string;
};

export function Icon({
  name,
  size = 18,
  className,
  strokeWidth = 1.7,
  title,
}: IconProps): ReactElement {
  const labelled = typeof title === "string" && title.length > 0;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      role={labelled ? "img" : undefined}
      aria-hidden={labelled ? undefined : true}
      focusable="false"
    >
      {labelled ? <title>{title}</title> : null}
      {paths[name]}
    </svg>
  );
}

/**
 * The Codex mark used in the icon rail and empty transcript state: a 6-lobe
 * cloud-scallop ring with an inner terminal `>` chevron.
 */
export function CodexMark({
  size = 22,
  className,
  ...rest
}: { size?: number; className?: string } & Omit<SVGProps<SVGSVGElement>, "width" | "height">) {
  const style: CSSProperties = { display: "block" };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      style={style}
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      <path d="M16.8 3.69C18.79 4.84 18.38 7.75 18.63 8.18S21.6 9.7 21.6 12S18.88 15.39 18.63 15.82S18.79 19.16 16.8 20.31S12.5 19.65 12 19.65S9.19 21.46 7.2 20.31S5.62 16.25 5.37 15.82S2.4 14.3 2.4 12S5.12 8.61 5.37 8.18S5.21 4.84 7.2 3.69S11.5 4.35 12 4.35S14.81 2.54 16.8 3.69Z" />
      <path d="M9.8 9.2 13 12l-3.2 2.8" />
    </svg>
  );
}
