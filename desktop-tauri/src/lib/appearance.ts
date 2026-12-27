import { writeConfigValue } from "./api/config";
import { providerSetAutoCompactPercent } from "./api/provider";
import { desktopSetKeepInMenuBar } from "./api/tray";
import {
  DEFAULT_AUTO_COMPACT_PERCENT,
  normalizeAutoCompactPercent,
  type AutoCompactPercent,
} from "./format/tokens";
import type { JsonValue } from "./protocol/serde_json/JsonValue";

export type ThemeMode = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";
export type FontScale = "sm" | "md" | "lg";
export type ContentWidth = "standard" | "wide" | "full";
export type MotionMode = "system" | "reduced";
export type TranscriptWindowLimit = 40 | 80 | 200 | 0;
export type InterfaceMode = "code" | "work";

export type AppearanceSettings = {
  theme: ThemeMode;
  fontScale: FontScale;
  contentWidth: ContentWidth;
  motion: MotionMode;
  transcriptWindowLimit: TranscriptWindowLimit;
  interfaceMode: InterfaceMode;
  autoCompactPercent: AutoCompactPercent;
  keepInMenuBar: boolean;
  desktopNotifications: boolean;
};

export type AppearanceSnapshot = AppearanceSettings & {
  resolvedTheme: ResolvedTheme;
};

export const DEFAULT_APPEARANCE: AppearanceSettings = Object.freeze({
  theme: "light",
  fontScale: "md",
  contentWidth: "standard",
  motion: "system",
  transcriptWindowLimit: 80,
  interfaceMode: "code",
  autoCompactPercent: DEFAULT_AUTO_COMPACT_PERCENT,
  keepInMenuBar: true,
  desktopNotifications: true,
});

const STORAGE_KEY = "codex.desktop.appearance.v1";

const THEME_MODES = new Set<ThemeMode>(["light", "dark", "system"]);
const FONT_SCALES = new Set<FontScale>(["sm", "md", "lg"]);
const CONTENT_WIDTHS = new Set<ContentWidth>(["standard", "wide", "full"]);
const MOTION_MODES = new Set<MotionMode>(["system", "reduced"]);
const TRANSCRIPT_LIMITS = new Set<TranscriptWindowLimit>([40, 80, 200, 0]);
const INTERFACE_MODES = new Set<InterfaceMode>(["code", "work"]);
const AUTO_COMPACT_PERCENTS = new Set<AutoCompactPercent>([60, 70, 75, 80, 85, 90]);

const THEME_CYCLE: readonly ThemeMode[] = ["light", "dark", "system"];
const FONT_SCALE_ORDER: readonly FontScale[] = ["sm", "md", "lg"];

type Listener = () => void;

let initialized = false;
let mediaListenersAttached = false;
let hasLocalOverride = false;
let currentSettings: AppearanceSettings = { ...DEFAULT_APPEARANCE };
let systemPrefersDark = false;
let systemPrefersReducedMotion = false;
let darkMediaQuery: MediaQueryList | null = null;
let reducedMotionQuery: MediaQueryList | null = null;
let cachedSnapshot: AppearanceSnapshot = Object.freeze({
  ...DEFAULT_APPEARANCE,
  resolvedTheme: "light",
});

const listeners = new Set<Listener>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sanitizeAppearance(
  raw: unknown,
  fallback: AppearanceSettings,
): AppearanceSettings {
  if (!isPlainObject(raw)) {
    return { ...fallback };
  }

  const theme =
    typeof raw.theme === "string" && THEME_MODES.has(raw.theme as ThemeMode)
      ? (raw.theme as ThemeMode)
      : fallback.theme;

  const fontScale =
    typeof raw.fontScale === "string" &&
    FONT_SCALES.has(raw.fontScale as FontScale)
      ? (raw.fontScale as FontScale)
      : fallback.fontScale;

  const contentWidth =
    typeof raw.contentWidth === "string" &&
    CONTENT_WIDTHS.has(raw.contentWidth as ContentWidth)
      ? (raw.contentWidth as ContentWidth)
      : fallback.contentWidth;

  const motion =
    typeof raw.motion === "string" &&
    MOTION_MODES.has(raw.motion as MotionMode)
      ? (raw.motion as MotionMode)
      : fallback.motion;

  const transcriptWindowLimit =
    typeof raw.transcriptWindowLimit === "number" &&
    TRANSCRIPT_LIMITS.has(raw.transcriptWindowLimit as TranscriptWindowLimit)
      ? (raw.transcriptWindowLimit as TranscriptWindowLimit)
      : fallback.transcriptWindowLimit;

  const interfaceMode =
    typeof raw.interfaceMode === "string" &&
    INTERFACE_MODES.has(raw.interfaceMode as InterfaceMode)
      ? (raw.interfaceMode as InterfaceMode)
      : fallback.interfaceMode;

  const autoCompactPercent =
    typeof raw.autoCompactPercent === "number" &&
    Number.isFinite(raw.autoCompactPercent) &&
    raw.autoCompactPercent >= 50 &&
    raw.autoCompactPercent <= 90
      ? normalizeAutoCompactPercent(raw.autoCompactPercent)
      : fallback.autoCompactPercent;

  const keepInMenuBar =
    typeof raw.keepInMenuBar === "boolean"
      ? raw.keepInMenuBar
      : fallback.keepInMenuBar;

  const desktopNotifications =
    typeof raw.desktopNotifications === "boolean"
      ? raw.desktopNotifications
      : fallback.desktopNotifications;

  return {
    theme,
    fontScale,
    contentWidth,
    motion,
    transcriptWindowLimit,
    interfaceMode,
    autoCompactPercent,
    keepInMenuBar,
    desktopNotifications,
  };
}

function hasRecognizedAppearanceField(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  return (
    (typeof raw.theme === "string" && THEME_MODES.has(raw.theme as ThemeMode)) ||
    (typeof raw.fontScale === "string" &&
      FONT_SCALES.has(raw.fontScale as FontScale)) ||
    (typeof raw.contentWidth === "string" &&
      CONTENT_WIDTHS.has(raw.contentWidth as ContentWidth)) ||
    (typeof raw.motion === "string" && MOTION_MODES.has(raw.motion as MotionMode)) ||
    (typeof raw.transcriptWindowLimit === "number" &&
      TRANSCRIPT_LIMITS.has(raw.transcriptWindowLimit as TranscriptWindowLimit)) ||
    (typeof raw.interfaceMode === "string" &&
      INTERFACE_MODES.has(raw.interfaceMode as InterfaceMode)) ||
    (typeof raw.autoCompactPercent === "number" &&
      AUTO_COMPACT_PERCENTS.has(raw.autoCompactPercent as AutoCompactPercent)) ||
    typeof raw.keepInMenuBar === "boolean" ||
    typeof raw.desktopNotifications === "boolean"
  );
}

function readStorageRecord(): Record<string, unknown> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeStorageRecord(settings: AppearanceSettings): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Storage can be unavailable in privacy mode or restricted webviews.
  }
}

function clearStorageRecord(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage can be unavailable in privacy mode or restricted webviews.
  }
}

function queryMediaMatch(query: string): {
  mql: MediaQueryList | null;
  matches: boolean;
} {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return { mql: null, matches: false };
  }
  try {
    const mql = window.matchMedia(query);
    return { mql, matches: Boolean(mql?.matches) };
  } catch {
    return { mql: null, matches: false };
  }
}

function attachMediaListener(
  mql: MediaQueryList | null,
  handler: () => void,
): void {
  if (!mql) return;
  if (typeof mql.addEventListener === "function") {
    mql.addEventListener("change", handler);
  } else if (typeof mql.addListener === "function") {
    mql.addListener(handler);
  }
}

function resolveThemeFor(theme: ThemeMode): ResolvedTheme {
  if (theme === "dark") return "dark";
  if (theme === "light") return "light";
  return systemPrefersDark ? "dark" : "light";
}

function resolveMotionFor(motion: MotionMode): "normal" | "reduced" {
  if (motion === "reduced") return "reduced";
  return systemPrefersReducedMotion ? "reduced" : "normal";
}

function applyAppearanceToDom(
  settings: AppearanceSettings,
  resolvedTheme: ResolvedTheme,
): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (!root) return;
  root.setAttribute("data-theme", resolvedTheme);
  root.setAttribute("data-font-scale", settings.fontScale);
  root.setAttribute("data-content-width", settings.contentWidth);
  root.setAttribute("data-motion", resolveMotionFor(settings.motion));
  root.setAttribute("data-interface-mode", settings.interfaceMode);
}

function snapshotsEqual(
  a: AppearanceSnapshot,
  b: AppearanceSnapshot,
): boolean {
  return (
    a.theme === b.theme &&
    a.fontScale === b.fontScale &&
    a.contentWidth === b.contentWidth &&
    a.motion === b.motion &&
    a.transcriptWindowLimit === b.transcriptWindowLimit &&
    a.interfaceMode === b.interfaceMode &&
    a.autoCompactPercent === b.autoCompactPercent &&
    a.keepInMenuBar === b.keepInMenuBar &&
    a.desktopNotifications === b.desktopNotifications &&
    a.resolvedTheme === b.resolvedTheme
  );
}

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

function handleMediaChange(): void {
  const prevResolvedTheme = cachedSnapshot.resolvedTheme;
  const prevMotion =
    typeof document !== "undefined"
      ? document.documentElement?.getAttribute("data-motion")
      : null;

  systemPrefersDark = darkMediaQuery
    ? Boolean(darkMediaQuery.matches)
    : queryMediaMatch("(prefers-color-scheme: dark)").matches;
  systemPrefersReducedMotion = reducedMotionQuery
    ? Boolean(reducedMotionQuery.matches)
    : queryMediaMatch("(prefers-reduced-motion: reduce)").matches;

  const nextResolvedTheme = resolveThemeFor(currentSettings.theme);
  applyAppearanceToDom(currentSettings, nextResolvedTheme);

  const nextMotion = resolveMotionFor(currentSettings.motion);
  const themeChanged =
    currentSettings.theme === "system" && nextResolvedTheme !== prevResolvedTheme;
  const motionChanged =
    currentSettings.motion === "system" && prevMotion !== nextMotion;

  if (themeChanged || motionChanged) {
    cachedSnapshot = Object.freeze({
      ...currentSettings,
      resolvedTheme: nextResolvedTheme,
    });
    notifyListeners();
  }
}

function ensureMediaListeners(): void {
  if (mediaListenersAttached) return;
  mediaListenersAttached = true;

  const darkQuery = queryMediaMatch("(prefers-color-scheme: dark)");
  darkMediaQuery = darkQuery.mql;
  systemPrefersDark = darkQuery.matches;

  const motionQuery = queryMediaMatch("(prefers-reduced-motion: reduce)");
  reducedMotionQuery = motionQuery.mql;
  systemPrefersReducedMotion = motionQuery.matches;

  attachMediaListener(darkMediaQuery, handleMediaChange);
  attachMediaListener(reducedMotionQuery, handleMediaChange);
}

function ensureInitialized(): void {
  if (initialized) return;
  initialized = true;

  ensureMediaListeners();

  const stored = readStorageRecord();
  if (stored !== null && hasRecognizedAppearanceField(stored)) {
    hasLocalOverride = true;
    currentSettings = sanitizeAppearance(stored, DEFAULT_APPEARANCE);
  } else {
    hasLocalOverride = false;
    currentSettings = { ...DEFAULT_APPEARANCE };
  }

  const resolvedTheme = resolveThemeFor(currentSettings.theme);
  cachedSnapshot = Object.freeze({
    ...currentSettings,
    resolvedTheme,
  });
  applyAppearanceToDom(currentSettings, resolvedTheme);
}

function commitAppearance(next: AppearanceSettings): void {
  currentSettings = { ...next };
  const resolvedTheme = resolveThemeFor(currentSettings.theme);
  applyAppearanceToDom(currentSettings, resolvedTheme);

  const nextSnapshot: AppearanceSnapshot = Object.freeze({
    ...currentSettings,
    resolvedTheme,
  });

  if (!snapshotsEqual(cachedSnapshot, nextSnapshot)) {
    cachedSnapshot = nextSnapshot;
    notifyListeners();
  }
}

let remoteResetGen = 0;

function persistRemoteAppearance(
  settings: AppearanceSettings,
  onCommitted?: () => void,
): void {
  try {
    const value: JsonValue = {
      theme: settings.theme,
      fontScale: settings.fontScale,
      contentWidth: settings.contentWidth,
      motion: settings.motion,
      transcriptWindowLimit: settings.transcriptWindowLimit,
      interfaceMode: settings.interfaceMode,
      autoCompactPercent: settings.autoCompactPercent,
      keepInMenuBar: settings.keepInMenuBar,
      desktopNotifications: settings.desktopNotifications,
    };
    void writeConfigValue({
      keyPath: "desktop.appearance",
      value,
      mergeStrategy: "replace",
    })
      .then((res) => {
        if (onCommitted && res?.status === "ok") {
          onCommitted();
        }
      })
      .catch(() => {});
  } catch {
    // Disconnected / non-Tauri environments ignore remote config persistence.
  }
}

function syncProviderAutoCompact(percent: AutoCompactPercent): void {
  try {
    void providerSetAutoCompactPercent(percent).catch(() => {});
  } catch {
    // Disconnected / non-Tauri environments ignore provider IPC.
  }
}

function syncDesktopKeepInMenuBar(enabled: boolean): void {
  try {
    void desktopSetKeepInMenuBar(enabled).catch(() => {});
  } catch {
    // Disconnected / non-Tauri environments ignore tray IPC.
  }
}

export function initAppearance(): AppearanceSnapshot {
  ensureInitialized();
  applyAppearanceToDom(currentSettings, cachedSnapshot.resolvedTheme);
  return cachedSnapshot;
}

export function getAppearance(): AppearanceSettings {
  ensureInitialized();
  return { ...currentSettings };
}

export function getResolvedTheme(): ResolvedTheme {
  ensureInitialized();
  return cachedSnapshot.resolvedTheme;
}

export function getAppearanceSnapshot(): AppearanceSnapshot {
  ensureInitialized();
  return cachedSnapshot;
}

export function subscribeAppearance(listener: () => void): () => void {
  ensureInitialized();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function updateAppearance(
  patch: Partial<AppearanceSettings>,
  options?: { persistRemote?: boolean; localOverride?: boolean },
): AppearanceSettings {
  ensureInitialized();
  const prevAutoCompactPercent = currentSettings.autoCompactPercent;
  const prevKeepInMenuBar = currentSettings.keepInMenuBar;
  const next = sanitizeAppearance(
    isPlainObject(patch) ? { ...currentSettings, ...patch } : currentSettings,
    currentSettings,
  );
  if (options?.localOverride !== false) {
    remoteResetGen += 1;
    hasLocalOverride = true;
    writeStorageRecord(next);
  }
  commitAppearance(next);
  if (options?.persistRemote !== false) {
    persistRemoteAppearance(next);
    if (
      next.autoCompactPercent !== prevAutoCompactPercent ||
      (isPlainObject(patch) && "autoCompactPercent" in patch)
    ) {
      syncProviderAutoCompact(next.autoCompactPercent);
    }
    if (
      next.keepInMenuBar !== prevKeepInMenuBar ||
      (isPlainObject(patch) && "keepInMenuBar" in patch)
    ) {
      syncDesktopKeepInMenuBar(next.keepInMenuBar);
    }
  }
  return { ...currentSettings };
}

export function resetAppearance(options?: {
  persistRemote?: boolean;
}): AppearanceSettings {
  ensureInitialized();
  const prevAutoCompactPercent = currentSettings.autoCompactPercent;
  const prevKeepInMenuBar = currentSettings.keepInMenuBar;
  const next = { ...DEFAULT_APPEARANCE };
  const resetGen = ++remoteResetGen;
  const shouldPersistRemote = options?.persistRemote !== false;
  hasLocalOverride = shouldPersistRemote;
  clearStorageRecord();
  commitAppearance(next);
  if (shouldPersistRemote) {
    persistRemoteAppearance(next, () => {
      if (resetGen === remoteResetGen) {
        hasLocalOverride = false;
      }
    });
    if (next.autoCompactPercent !== prevAutoCompactPercent) {
      syncProviderAutoCompact(next.autoCompactPercent);
    }
    if (next.keepInMenuBar !== prevKeepInMenuBar) {
      syncDesktopKeepInMenuBar(next.keepInMenuBar);
    }
  }
  return { ...currentSettings };
}

export function syncAppearanceFromDesktopConfig(desktopObj: unknown): void {
  ensureInitialized();
  if (hasLocalOverride) return;
  if (!isPlainObject(desktopObj)) return;
  const rawAppearance = desktopObj.appearance;
  if (!isPlainObject(rawAppearance)) return;
  const prevKeepInMenuBar = currentSettings.keepInMenuBar;
  const synced = sanitizeAppearance(rawAppearance, currentSettings);
  commitAppearance(synced);
  if (synced.keepInMenuBar !== prevKeepInMenuBar) {
    syncDesktopKeepInMenuBar(synced.keepInMenuBar);
  }
}

export function hasLocalAppearanceOverride(): boolean {
  ensureInitialized();
  return hasLocalOverride;
}

export function cycleTheme(): ThemeMode {
  ensureInitialized();
  const currentIndex = THEME_CYCLE.indexOf(currentSettings.theme);
  const nextTheme =
    THEME_CYCLE[(currentIndex + 1) % THEME_CYCLE.length] ?? "light";
  updateAppearance({ theme: nextTheme });
  return nextTheme;
}

export function stepFontScale(delta: -1 | 0 | 1): FontScale {
  ensureInitialized();
  let nextScale: FontScale;
  if (delta === 0) {
    nextScale = "md";
  } else {
    const currentIndex = FONT_SCALE_ORDER.indexOf(currentSettings.fontScale);
    const baseIndex = currentIndex >= 0 ? currentIndex : 1;
    const nextIndex = Math.max(
      0,
      Math.min(FONT_SCALE_ORDER.length - 1, baseIndex + delta),
    );
    nextScale = FONT_SCALE_ORDER[nextIndex] ?? "md";
  }
  updateAppearance({ fontScale: nextScale });
  return nextScale;
}
