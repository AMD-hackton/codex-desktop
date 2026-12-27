import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactElement } from "react";

import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import {
  getAppearanceSnapshot,
  subscribeAppearance,
} from "../../lib/appearance";
import { base64ToBytes } from "../../lib/api/files";
import {
  onTerminalDisconnected,
  onTerminalOutputDelta,
  resizeTerminal,
  startTerminalSession,
  terminateTerminal,
  writeTerminal,
} from "../../lib/api/terminal";
import { Icon } from "../icons";
import "@xterm/xterm/css/xterm.css";
import "./preview.css";

export type TerminalPaneProps = {
  sessionKey: string;
  active: boolean;
  connected: boolean;
  cwd: string;
  platformOs?: string | null;
};

type TerminalStatus =
  | { kind: "connecting" }
  | { kind: "running" }
  | { kind: "exited"; code: number }
  | { kind: "disconnected" };

let terminalProcessCounter = 0;

function readCssToken(styles: CSSStyleDeclaration | null, name: string): string | undefined {
  if (!styles) return undefined;
  const value = styles.getPropertyValue(name).trim();
  return value.length > 0 ? value : undefined;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function isReducedMotion(motion: string): boolean {
  if (motion === "reduced") return true;
  return prefersReducedMotion();
}

function terminalFontSize(fontScale: string): number {
  return fontScale === "sm" ? 11.5 : fontScale === "lg" ? 13.5 : 12.5;
}

function buildTerminalTheme(styles: CSSStyleDeclaration | null): ITheme {
  return {
    background: readCssToken(styles, "--bg-inset"),
    foreground: readCssToken(styles, "--text"),
    cursor: readCssToken(styles, "--accent"),
    cursorAccent: readCssToken(styles, "--bg"),
    selectionBackground: readCssToken(styles, "--bg-selected"),
    selectionForeground: readCssToken(styles, "--text"),
    black: readCssToken(styles, "--text"),
    red: readCssToken(styles, "--danger"),
    green: readCssToken(styles, "--success"),
    yellow: readCssToken(styles, "--warning"),
    blue: readCssToken(styles, "--accent"),
    magenta: readCssToken(styles, "--banner-fatal-text"),
    cyan: readCssToken(styles, "--accent-hover"),
    white: readCssToken(styles, "--text-secondary"),
    brightBlack: readCssToken(styles, "--text-muted"),
    brightRed: readCssToken(styles, "--danger"),
    brightGreen: readCssToken(styles, "--success"),
    brightYellow: readCssToken(styles, "--banner-warning-text"),
    brightBlue: readCssToken(styles, "--accent-hover"),
    brightMagenta: readCssToken(styles, "--danger"),
    brightCyan: readCssToken(styles, "--accent-hover"),
    brightWhite: readCssToken(styles, "--text"),
  };
}

export function TerminalPane({
  sessionKey,
  active,
  connected,
  cwd,
  platformOs,
}: TerminalPaneProps): ReactElement {
  const [status, setStatus] = useState<TerminalStatus>(() =>
    connected ? { kind: "running" } : { kind: "connecting" },
  );
  const [restartSeq, setRestartSeq] = useState(0);

  const appearanceSnapshot = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
  );
  const appearanceRef = useRef(appearanceSnapshot);
  appearanceRef.current = appearanceSnapshot;

  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const activeProcessIdRef = useRef<string | null>(null);
  const activeRef = useRef(active);
  const everConnectedRef = useRef(connected);
  const resizeTimerRef = useRef<number | null>(null);
  const platformOsRef = useRef<string | null>(platformOs ?? null);
  platformOsRef.current = platformOs ?? null;
  const lastSpawnRef = useRef<{ term: Terminal; cwd: string } | null>(null);
  const lastAppliedAppearanceRef = useRef<{
    resolvedTheme: string;
    fontScale: string;
    reducedMotion: boolean;
  } | null>(null);

  useLayoutEffect(() => {
    activeRef.current = active;
  }, [active]);

  // Mount xterm.js + FitAddon once per sessionKey.
  useEffect(() => {
    const hostEl = hostRef.current;
    if (!hostEl) return;

    const styles =
      typeof window !== "undefined" ? window.getComputedStyle(document.documentElement) : null;
    const initialAppearance = appearanceRef.current;
    const reducedMotion = isReducedMotion(initialAppearance.motion);

    const term = new Terminal({
      screenReaderMode: true,
      cursorBlink: !reducedMotion,
      scrollback: 5000,
      fontFamily: readCssToken(styles, "--font-mono") ?? "ui-monospace, monospace",
      fontSize: terminalFontSize(initialAppearance.fontScale),
      lineHeight: 1.4,
      theme: buildTerminalTheme(styles),
    });

    lastAppliedAppearanceRef.current = {
      resolvedTheme: initialAppearance.resolvedTheme,
      fontScale: initialAppearance.fontScale,
      reducedMotion,
    };

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(hostEl);

    const helperTextarea = hostEl.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea");
    if (helperTextarea) {
      helperTextarea.setAttribute("aria-label", "Terminal input");
    }

    if (activeRef.current && hostEl.clientWidth > 20 && hostEl.clientHeight > 20) {
      try {
        fitAddon.fit();
      } catch {
        // Ignore initial measurement issues before layout settles.
      }
    }

    termRef.current = term;
    fitAddonRef.current = fitAddon;

    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (!activeRef.current) return;
            if (hostEl.clientWidth <= 20 || hostEl.clientHeight <= 20) return;
            try {
              fitAddon.fit();
            } catch {
              return;
            }
            const pid = activeProcessIdRef.current;
            if (!pid) return;
            if (resizeTimerRef.current !== null) {
              window.clearTimeout(resizeTimerRef.current);
            }
            resizeTimerRef.current = window.setTimeout(() => {
              resizeTimerRef.current = null;
              const currentPid = activeProcessIdRef.current;
              if (!currentPid) return;
              void resizeTerminal(currentPid, term.cols, term.rows).catch(() => undefined);
            }, 60);
          })
        : null;

    observer?.observe(hostEl);

    return () => {
      observer?.disconnect();
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
      lastAppliedAppearanceRef.current = null;
      lastSpawnRef.current = null;
      termRef.current = null;
      fitAddonRef.current = null;
      term.dispose();
    };
  }, [sessionKey]);

  // Sync live theme, font scale and motion changes onto the mounted Terminal
  // on the next animation frame (once root data-* CSS tokens have settled)
  // without restarting the active PTY session.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const reducedMotion = isReducedMotion(appearanceSnapshot.motion);
    const prev = lastAppliedAppearanceRef.current;
    if (
      prev &&
      prev.resolvedTheme === appearanceSnapshot.resolvedTheme &&
      prev.fontScale === appearanceSnapshot.fontScale &&
      prev.reducedMotion === reducedMotion
    ) {
      return;
    }

    const raf = window.requestAnimationFrame(() => {
      const mountedTerm = termRef.current;
      if (!mountedTerm) return;
      const styles =
        typeof window !== "undefined" ? window.getComputedStyle(document.documentElement) : null;
      mountedTerm.options.theme = buildTerminalTheme(styles);
      mountedTerm.options.cursorBlink = !reducedMotion;
      mountedTerm.options.fontSize = terminalFontSize(appearanceSnapshot.fontScale);
      mountedTerm.options.fontFamily =
        readCssToken(styles, "--font-mono") ?? "ui-monospace, monospace";
      lastAppliedAppearanceRef.current = {
        resolvedTheme: appearanceSnapshot.resolvedTheme,
        fontScale: appearanceSnapshot.fontScale,
        reducedMotion,
      };

      const hostEl = hostRef.current;
      const fitAddon = fitAddonRef.current;
      if (fitAddon && hostEl && activeRef.current && hostEl.clientWidth > 20 && hostEl.clientHeight > 20) {
        try {
          fitAddon.fit();
          const pid = activeProcessIdRef.current;
          if (pid) {
            void resizeTerminal(pid, mountedTerm.cols, mountedTerm.rows).catch(() => undefined);
          }
        } catch {
          // Ignore layout measurement failures while hidden.
        }
      }
    });

    return () => window.cancelAnimationFrame(raf);
  }, [sessionKey, appearanceSnapshot]);

  // Re-fit when the tab becomes active.
  useEffect(() => {
    if (!active) return;
    const raf = window.requestAnimationFrame(() => {
      const hostEl = hostRef.current;
      const fitAddon = fitAddonRef.current;
      const term = termRef.current;
      if (!hostEl || !fitAddon || !term) return;
      if (hostEl.clientWidth <= 20 || hostEl.clientHeight <= 20) return;
      try {
        fitAddon.fit();
      } catch {
        return;
      }
      const pid = activeProcessIdRef.current;
      if (pid) {
        void resizeTerminal(pid, term.cols, term.rows).catch(() => undefined);
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [active]);

  // Start and manage PTY session lifecycle.
  useEffect(() => {
    const term = termRef.current;
    const hostEl = hostRef.current;
    const fitAddon = fitAddonRef.current;
    if (!term) return;

    if (!connected) {
      activeProcessIdRef.current = null;
      setStatus(everConnectedRef.current ? { kind: "disconnected" } : { kind: "connecting" });
      return;
    }

    everConnectedRef.current = true;
    let disposed = false;

    const prevSpawn = lastSpawnRef.current;
    if (prevSpawn && prevSpawn.term === term && prevSpawn.cwd !== cwd) {
      term.reset();
    }
    lastSpawnRef.current = { term, cwd };

    if (activeRef.current && hostEl && fitAddon && hostEl.clientWidth > 20 && hostEl.clientHeight > 20) {
      try {
        fitAddon.fit();
      } catch {
        // Keep current cols/rows if fit fails.
      }
    }

    terminalProcessCounter += 1;
    const processId = `term-${sessionKey}-${terminalProcessCounter}`;
    activeProcessIdRef.current = processId;
    setStatus({ kind: "running" });

    // Subscribe BEFORE starting the session so early PTY output is never missed.
    const offDelta = onTerminalOutputDelta(processId, (delta) => {
      if (disposed || activeProcessIdRef.current !== processId) return;
      if (delta && typeof delta.deltaBase64 === "string" && delta.deltaBase64.length > 0) {
        term.write(base64ToBytes(delta.deltaBase64));
      }
    });

    const offDisconnect = onTerminalDisconnected(() => {
      if (disposed || activeProcessIdRef.current !== processId) return;
      activeProcessIdRef.current = null;
      setStatus({ kind: "disconnected" });
    });

    const onDataDisposable = term.onData((data) => {
      if (disposed || activeProcessIdRef.current !== processId) return;
      void writeTerminal(processId, data).catch(() => undefined);
    });

    void Promise.resolve(
      startTerminalSession({
        processId,
        cwd,
        cols: term.cols,
        rows: term.rows,
        platformOs: platformOsRef.current ?? undefined,
        isCancelled: () => disposed,
      }),
    ).then(
      (res: unknown) => {
        if (disposed || activeProcessIdRef.current !== processId) return;
        activeProcessIdRef.current = null;
        const code =
          res &&
          typeof res === "object" &&
          "exitCode" in res &&
          typeof (res as { exitCode?: unknown }).exitCode === "number"
            ? (res as { exitCode: number }).exitCode
            : 0;
        setStatus({ kind: "exited", code });
      },
      (err: unknown) => {
        if (disposed || activeProcessIdRef.current !== processId) return;
        activeProcessIdRef.current = null;
        const message = err instanceof Error ? err.message : String(err);
        setStatus({ kind: "disconnected" });
        term.writeln(`\r\n[Terminal error: ${message}]`);
      },
    );

    return () => {
      disposed = true;
      offDelta();
      offDisconnect();
      onDataDisposable.dispose();
      if (activeProcessIdRef.current === processId) {
        activeProcessIdRef.current = null;
        void terminateTerminal(processId).catch(() => undefined);
      }
    };
  }, [sessionKey, connected, cwd, restartSeq]);

  const handleClear = () => {
    termRef.current?.clear();
  };

  const handleRestart = () => {
    const pid = activeProcessIdRef.current;
    if (pid) {
      activeProcessIdRef.current = null;
      void terminateTerminal(pid).catch(() => undefined);
    }
    termRef.current?.reset();
    setRestartSeq((n) => n + 1);
  };

  const handleKill = () => {
    const pid = activeProcessIdRef.current;
    if (!pid) return;
    void terminateTerminal(pid).catch(() => undefined);
  };

  const statusLabel =
    status.kind === "running"
      ? "Running"
      : status.kind === "exited"
        ? `Exited (${status.code})`
        : status.kind === "disconnected"
          ? "Disconnected"
          : "Connecting…";

  return (
    <section className="terminal-pane" aria-label="Terminal">
      <div className="terminal-pane__toolbar">
        <div className="terminal-pane__info">
          <span className="terminal-pane__icon">
            <Icon name="terminal" size={14} />
          </span>
          <span className="terminal-pane__title">Terminal</span>
          {cwd ? (
            <span className="terminal-pane__cwd" title={cwd}>
              {cwd}
            </span>
          ) : null}
        </div>

        <div className="terminal-pane__controls">
          <span className="terminal-pane__status" data-status={status.kind} role="status">
            {statusLabel}
          </span>
          <button
            type="button"
            className="terminal-pane__btn"
            aria-label="Clear terminal"
            title="Clear terminal"
            onClick={handleClear}
          >
            Clear
          </button>
          <button
            type="button"
            className="terminal-pane__btn"
            aria-label="Restart terminal"
            title="Restart terminal"
            disabled={!connected}
            onClick={handleRestart}
          >
            Restart
          </button>
          <button
            type="button"
            className="terminal-pane__btn"
            aria-label="Kill terminal"
            title="Kill terminal"
            disabled={status.kind !== "running"}
            onClick={handleKill}
          >
            Kill
          </button>
        </div>
      </div>

      <div
        ref={hostRef}
        className="terminal-pane__host"
        onMouseDown={() => {
          termRef.current?.focus();
        }}
      />
    </section>
  );
}
