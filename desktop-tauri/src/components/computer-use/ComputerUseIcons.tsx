import { useId, type ReactElement } from "react";
import { Icon } from "../icons";

export type ComputerUseIconKind =
  | "chrome"
  | "edge"
  | "excel"
  | "word"
  | "any-app"
  | "allowed-app";

export interface ComputerUseIconProps {
  kind: ComputerUseIconKind;
  className?: string;
}

const PUZZLE_BADGE_PATH =
  "M25.5 27.5h2.7c-.5-.7-.6-2.1.2-2.9.8-.8 2.4-.8 3.2 0 .8.8.7 2.2.2 2.9h2.7a1 1 0 0 1 1 1v1.7c.7-.5 2.1-.6 2.9.2.8.8.8 2.4 0 3.2-.8.8-2.2.7-2.9.2v2.7a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1Z";

function ExtensionPuzzleBadge(): ReactElement {
  return (
    <g>
      <path
        d={PUZZLE_BADGE_PATH}
        fill="none"
        stroke="#1A1C1F"
        strokeOpacity="0.28"
        strokeWidth="2.2"
        strokeLinejoin="round"
      />
      <path d={PUZZLE_BADGE_PATH} fill="#FFFFFF" />
    </g>
  );
}

function ChromeIcon(): ReactElement {
  return (
    <svg
      className="computer-use-icon__svg"
      viewBox="0 0 40 40"
      fill="none"
      focusable="false"
    >
      <path
        d="M5.87 9.86A16 16 0 0 1 33.48 12.2L19 12.2L19 19L13.11 22.4Z"
        fill="#EA4335"
        stroke="#EA4335"
        strokeWidth="0.35"
      />
      <path
        d="M33.48 12.2A16 16 0 0 1 17.65 34.94L24.89 22.4L19 19L19 12.2Z"
        fill="#FBBC05"
        stroke="#FBBC05"
        strokeWidth="0.35"
      />
      <path
        d="M17.65 34.94A16 16 0 0 1 5.87 9.86L13.11 22.4L19 19L24.89 22.4Z"
        fill="#34A853"
        stroke="#34A853"
        strokeWidth="0.35"
      />
      <circle cx="19" cy="19" r="7.5" fill="#FFFFFF" />
      <circle cx="19" cy="19" r="5.6" fill="#1A73E8" />
      <ExtensionPuzzleBadge />
    </svg>
  );
}

function EdgeIcon(): ReactElement {
  const uid = useId();
  const baseGrad = `${uid}-edge-base`;
  const waveGrad = `${uid}-edge-wave`;
  const orbGrad = `${uid}-edge-orb`;
  return (
    <svg
      className="computer-use-icon__svg"
      viewBox="0 0 40 40"
      fill="none"
      focusable="false"
    >
      <defs>
        <linearGradient id={baseGrad} x1="6" y1="26" x2="31" y2="33" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#0C59A4" />
          <stop offset="100%" stopColor="#114A8B" />
        </linearGradient>
        <linearGradient id={waveGrad} x1="8" y1="6" x2="34" y2="23" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#65E09D" />
          <stop offset="52%" stopColor="#28B7E5" />
          <stop offset="100%" stopColor="#0D66BA" />
        </linearGradient>
        <radialGradient id={orbGrad} cx="42%" cy="40%" r="60%">
          <stop offset="0%" stopColor="#35C1F1" />
          <stop offset="65%" stopColor="#1579CB" />
          <stop offset="100%" stopColor="#0C59A4" />
        </radialGradient>
      </defs>
      <path
        d="M32.4 27.9c-2.6 4.2-7.3 7.1-12.7 7.1-8.8 0-16-7.2-16-16 0-3.4 1.1-6.6 2.9-9.2 1.2 4.6 4.5 9.1 10.6 10.7 2.8.7 5.7-.3 7.3-2.1 1.3-1.4 1.4-3.7-.2-4.8-1.4-1-3.4-.6-4.7.3 1.7-3.4 6.6-5.2 11.1-3.1 2.5 1.2 4.2 3.4 4.5 6.3.2 2.2-.3 4.3-1.3 5.9-2.8 1.6-6.9 2.4-10.9 1.6-3.4-.7-6.4-2.8-7.5-5.6-.7 3.6 1 7.4 4.6 9.1 3.7 1.7 8.4 1.4 12.5-.2Z"
        fill={`url(#${baseGrad})`}
      />
      <path
        d="M19.7 3c8.7 0 15.8 6.9 16 15.5.1 3.4-2.1 6-5.3 6.7-3.5.7-7.7-.4-10.7-2.6 2.9.2 5.6-1 6.7-3.1 1.1-2.1.4-4.7-1.6-6-2.2-1.4-5.4-1.3-7.6.2-2.6 1.8-3.8 5.2-3 8.5C9 21 5.1 16.9 4.5 11.7 7.3 6.5 13 3 19.7 3Z"
        fill={`url(#${waveGrad})`}
      />
      <circle cx="19.3" cy="20.2" r="5.5" fill={`url(#${orbGrad})`} />
      <ExtensionPuzzleBadge />
    </svg>
  );
}

function ExcelIcon(): ReactElement {
  return (
    <svg
      className="computer-use-icon__svg"
      viewBox="0 0 40 40"
      fill="none"
      focusable="false"
    >
      <rect
        x="2.5"
        y="2.5"
        width="33"
        height="33"
        rx="7.5"
        fill="#FFFFFF"
        stroke="#E5E1D8"
      />
      <rect x="13" y="7" width="17" height="24" rx="2" fill="#185C37" />
      <path d="M13 9a2 2 0 0 1 2-2h6.5v8H13V9Z" fill="#21A366" />
      <path d="M21.5 7H28a2 2 0 0 1 2 2v6h-8.5V7Z" fill="#33C481" />
      <rect x="13" y="15" width="8.5" height="8" fill="#107C41" />
      <rect x="21.5" y="15" width="8.5" height="8" fill="#21A366" />
      <path d="M21.5 23H30v6a2 2 0 0 1-2 2h-6.5v-8Z" fill="#107C41" />
      <rect x="6.5" y="12.5" width="15" height="15" rx="2.5" fill="#107C41" />
      <path
        d="M11 16.5 17 23.5M17 16.5 11 23.5"
        stroke="#FFFFFF"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <ExtensionPuzzleBadge />
    </svg>
  );
}

function WordIcon(): ReactElement {
  return (
    <svg
      className="computer-use-icon__svg"
      viewBox="0 0 40 40"
      fill="none"
      focusable="false"
    >
      <rect
        x="2.5"
        y="2.5"
        width="33"
        height="33"
        rx="7.5"
        fill="#122138"
        stroke="#223B5E"
      />
      <path d="M13 9a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v4H13V9Z" fill="#41A5EE" />
      <rect x="13" y="13" width="17" height="6" fill="#2B7CD3" />
      <rect x="13" y="19" width="17" height="6" fill="#185ABD" />
      <path d="M13 25h17v4a2 2 0 0 1-2 2H15a2 2 0 0 1-2-2v-4Z" fill="#103F91" />
      <rect x="6.5" y="12.5" width="15" height="15" rx="2.5" fill="#185ABD" />
      <path
        d="M9.8 16.8 11.4 23.2 14 18.2 16.6 23.2 18.2 16.8"
        stroke="#FFFFFF"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <ExtensionPuzzleBadge />
    </svg>
  );
}

function AnyAppIcon(): ReactElement {
  const uid = useId();
  const bgGrad = `${uid}-any-bg`;
  const glowGrad = `${uid}-any-glow`;
  const cursorGrad = `${uid}-any-cursor`;
  return (
    <svg
      className="computer-use-icon__svg"
      viewBox="0 0 40 40"
      fill="none"
      focusable="false"
    >
      <defs>
        <linearGradient id={bgGrad} x1="4" y1="4" x2="36" y2="36" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#6EC6FF" />
          <stop offset="48%" stopColor="#B8A3FF" />
          <stop offset="100%" stopColor="#F58FD1" />
        </linearGradient>
        <radialGradient id={glowGrad} cx="75%" cy="25%" r="65%">
          <stop offset="0%" stopColor="#5BE2FF" stopOpacity="0.85" />
          <stop offset="100%" stopColor="#5BE2FF" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={cursorGrad} x1="12" y1="11" x2="29" y2="28" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.98" />
          <stop offset="100%" stopColor="#E6F2FF" stopOpacity="0.82" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="36" height="36" rx="9" fill={`url(#${bgGrad})`} />
      <rect x="2" y="2" width="36" height="36" rx="9" fill={`url(#${glowGrad})`} />
      <path
        d="M12.2 11.5a1.2 1.2 0 0 1 1.55-1.15l15.4 5.7a1.15 1.15 0 0 1-.08 2.18l-6.35 1.98-1.98 6.35a1.15 1.15 0 0 1-2.18.08l-6.36-15.14Z"
        fill={`url(#${cursorGrad})`}
        stroke="#FFFFFF"
        strokeOpacity="0.9"
        strokeWidth="1"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ComputerUseIcon({ kind, className }: ComputerUseIconProps): ReactElement {
  const classes = [
    "computer-use-icon",
    kind === "allowed-app" ? "computer-use-icon--allowed-app" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  let content: ReactElement;
  switch (kind) {
    case "chrome":
      content = <ChromeIcon />;
      break;
    case "edge":
      content = <EdgeIcon />;
      break;
    case "excel":
      content = <ExcelIcon />;
      break;
    case "word":
      content = <WordIcon />;
      break;
    case "any-app":
      content = <AnyAppIcon />;
      break;
    case "allowed-app":
      content = <Icon name="monitor" size={18} />;
      break;
  }

  return (
    <span className={classes} aria-hidden="true">
      {content}
    </span>
  );
}
