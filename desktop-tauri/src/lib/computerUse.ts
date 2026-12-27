import { readConfig, readConfigRequirements, writeConfigValue } from "./api/config";
import {
  createDirectory,
  execCommand,
  getMetadata,
  readFile,
  removePath,
  writeTextFile,
} from "./api/files";
import { listSkills, writeSkillConfig } from "./api/plugins";
import {
  EXTENSION_VERSION,
  browserBridgePort,
  buildBrowserExtensionAssets,
  buildBrowserHelperPy,
  buildComputerUseHelperPy,
  buildExcelHelperPy,
  buildSkillMarkdown,
  buildWordHelperPy,
  type ComputerUseSkillKind,
} from "./computerUseRuntimeAssets";
import type { JsonValue } from "./protocol/serde_json/JsonValue";
import { store } from "../store/appStore";

export type BrowserId = "chrome" | "edge";

export type AllowedAppEntry = {
  id: string;
  name: string;
  identifier: string;
};

export type BrowserControlState = {
  installed: boolean;
  enabled: boolean;
  extensionDir: string;
};

export type ComputerUseState = {
  alwaysAllowedApps: AllowedAppEntry[];
  dismissedConfigApps?: string[];
  browsers: Record<BrowserId, BrowserControlState>;
  excelEnabled: boolean;
  wordEnabled: boolean;
  anyAppEnabled: boolean;
  policyLocked: boolean;
  policyReason: string | null;
};

export type ComputerUseToolKey = "excel" | "word" | "anyApp";

export interface BrowserConnectionTestResult {
  connected: boolean;
  browser: BrowserId;
  port: number;
  tabCount: number | null;
  activeTabTitle: string | null;
  activeTabUrl: string | null;
  extensionVersion: string | null;
  latencyMs: number | null;
  message: string;
}

export interface EnsureExtensionAssetsResult {
  extensionDir: string;
  helperPath: string;
  binDir: string;
  port: number;
  updated: boolean;
  extensionUpdated: boolean;
}

const BROWSER_LABELS: Record<BrowserId, string> = {
  chrome: "Google Chrome",
  edge: "Microsoft Edge",
};

const SKILL_NAMES: Record<ComputerUseSkillKind, string> = {
  browser: "codex-browser-use",
  excel: "codex-excel-control",
  word: "codex-word-control",
  computer: "codex-computer-use",
};

const HELPER_FILENAMES: Record<ComputerUseSkillKind, string> = {
  browser: "browser_ctl.py",
  excel: "excel_helper.py",
  word: "word_helper.py",
  computer: "computer_use_helper.py",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function joinHostPath(base: string, ...parts: string[]): string {
  const sep = base.includes("\\") || /^[A-Za-z]:/.test(base) ? "\\" : "/";
  const cleanBase =
    base === "/" || /^[A-Za-z]:[\\/]*$/.test(base)
      ? base.replace(/[\\/]+$/, sep)
      : base.replace(/[\\/]+$/, "");
  const cleanParts = parts
    .map((part) => part.replace(/^[\\/]+|[\\/]+$/g, ""))
    .filter((part) => part.length > 0);
  if (cleanParts.length === 0) return cleanBase || base;
  if (cleanBase === "/") return `/${cleanParts.join(sep)}`;
  if (/^[A-Za-z]:[\\/]$/.test(cleanBase)) return `${cleanBase}${cleanParts.join(sep)}`;
  return [cleanBase, ...cleanParts].filter((segment) => segment.length > 0).join(sep);
}

export function computerUseExtensionUrl(browser: BrowserId): string {
  return browser === "chrome" ? "chrome://extensions" : "edge://extensions";
}

function extensionDirFor(codexHome: string, browser: BrowserId): string {
  if (!codexHome.trim()) return "";
  return joinHostPath(codexHome, "computer-use", "extensions", browser);
}

function helperPathFor(codexHome: string, kind: ComputerUseSkillKind): string {
  return joinHostPath(codexHome, "computer-use", "bin", HELPER_FILENAMES[kind]);
}

function skillMdPathFor(codexHome: string, kind: ComputerUseSkillKind): string {
  return joinHostPath(codexHome, "skills", SKILL_NAMES[kind], "SKILL.md");
}

function requireCodexHome(codexHome: string): string {
  const trimmed = codexHome.trim();
  if (!trimmed) {
    throw new Error("CODEX_HOME is not available.");
  }
  return trimmed;
}

function assertPolicyUnlocked(state: ComputerUseState): void {
  if (state.policyLocked) {
    throw new Error(state.policyReason ?? "Disabled by managed requirements.");
  }
}

async function pathIsFile(path: string): Promise<boolean> {
  if (!path.trim()) return false;
  try {
    const meta = await getMetadata({ path });
    return Boolean(meta.isFile);
  } catch {
    return false;
  }
}

function generateBridgeToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function createAllowedAppId(identifier: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const slug = identifier
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug || "app"}-${Date.now().toString(36)}`;
}

function buildHelperScript(kind: ComputerUseSkillKind): string {
  switch (kind) {
    case "browser":
      return buildBrowserHelperPy();
    case "excel":
      return buildExcelHelperPy();
    case "word":
      return buildWordHelperPy();
    case "computer":
      return buildComputerUseHelperPy();
  }
}

async function ensureHelperAndSkill(
  codexHome: string,
  kind: ComputerUseSkillKind,
): Promise<{ helperPath: string; skillMdPath: string }> {
  const home = requireCodexHome(codexHome);
  const binDir = joinHostPath(home, "computer-use", "bin");
  const skillDir = joinHostPath(home, "skills", SKILL_NAMES[kind]);
  const helperPath = helperPathFor(home, kind);
  const skillMdPath = skillMdPathFor(home, kind);

  await createDirectory({ path: binDir, recursive: true });
  await createDirectory({ path: skillDir, recursive: true });
  await writeTextFile(helperPath, buildHelperScript(kind));
  await writeTextFile(skillMdPath, buildSkillMarkdown(kind, helperPath));

  return { helperPath, skillMdPath };
}

export function defaultComputerUseState(codexHome: string): ComputerUseState {
  return {
    alwaysAllowedApps: [],
    dismissedConfigApps: [],
    browsers: {
      chrome: {
        installed: false,
        enabled: false,
        extensionDir: extensionDirFor(codexHome, "chrome"),
      },
      edge: {
        installed: false,
        enabled: false,
        extensionDir: extensionDirFor(codexHome, "edge"),
      },
    },
    excelEnabled: false,
    wordEnabled: false,
    anyAppEnabled: false,
    policyLocked: false,
    policyReason: null,
  };
}

function normalizeDismissedConfigApps(rawList: unknown): {
  list: string[];
  set: Set<string>;
} {
  const list: string[] = [];
  const set = new Set<string>();
  if (!Array.isArray(rawList)) {
    return { list, set };
  }
  for (const item of rawList) {
    if (typeof item !== "string") continue;
    const norm = item.trim().toLowerCase();
    if (!norm || set.has(norm)) continue;
    set.add(norm);
    list.push(norm);
  }
  return { list, set };
}

function parseDesktopAllowedApps(rawList: unknown): {
  entries: AllowedAppEntry[];
  seenIdentifiers: Set<string>;
} {
  const entries: AllowedAppEntry[] = [];
  const seenIdentifiers = new Set<string>();
  if (!Array.isArray(rawList)) {
    return { entries, seenIdentifiers };
  }
  for (let idx = 0; idx < rawList.length; idx += 1) {
    const item = rawList[idx];
    if (!isPlainObject(item)) continue;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const identifier = typeof item.identifier === "string" ? item.identifier.trim() : "";
    if (!name || !identifier) continue;
    const norm = identifier.toLowerCase();
    if (seenIdentifiers.has(norm)) continue;
    seenIdentifiers.add(norm);
    const rawId = typeof item.id === "string" ? item.id.trim() : "";
    entries.push({
      id: rawId || `app:${norm}`,
      name,
      identifier,
    });
  }
  return { entries, seenIdentifiers };
}

function mergeEngineComputerUseApps(
  rawEngineComputerUse: unknown,
  entries: AllowedAppEntry[],
  seenIdentifiers: Set<string>,
  dismissedIdentifiers: ReadonlySet<string>,
): void {
  if (!isPlainObject(rawEngineComputerUse)) return;

  const pushIfAllow = (idPrefix: string, name: string, identifier: string) => {
    const cleanId = identifier.trim();
    const cleanName = name.trim() || cleanId;
    if (!cleanId) return;
    const norm = cleanId.toLowerCase();
    if (dismissedIdentifiers.has(norm) || seenIdentifiers.has(norm)) return;
    seenIdentifiers.add(norm);
    entries.push({
      id: `${idPrefix}:${norm}`,
      name: cleanName,
      identifier: cleanId,
    });
  };

  if (isPlainObject(rawEngineComputerUse.macos)) {
    const bundleIds = rawEngineComputerUse.macos.bundle_ids;
    if (isPlainObject(bundleIds)) {
      for (const [bundleId, access] of Object.entries(bundleIds)) {
        if (access === "allow") {
          pushIfAllow("config:macos", bundleId, bundleId);
        }
      }
    }
  }

  if (isPlainObject(rawEngineComputerUse.windows)) {
    const aumids = rawEngineComputerUse.windows.aumids;
    if (isPlainObject(aumids)) {
      for (const [aumid, access] of Object.entries(aumids)) {
        if (access === "allow") {
          pushIfAllow("config:windows-aumid", aumid, aumid);
        }
      }
    }
    const exes = rawEngineComputerUse.windows.exes;
    if (Array.isArray(exes)) {
      for (const exe of exes) {
        if (!isPlainObject(exe) || exe.access !== "allow") continue;
        const binaryName = typeof exe.binary_name === "string" ? exe.binary_name.trim() : "";
        const productName = typeof exe.product_name === "string" ? exe.product_name.trim() : "";
        const identifier = binaryName || productName;
        const name = productName || binaryName;
        if (identifier) {
          pushIfAllow("config:windows-exe", name, identifier);
        }
      }
    }
  }
}

function serializePolicyFile(state: ComputerUseState): string {
  return (
    JSON.stringify(
      {
        version: 1,
        policyLocked: state.policyLocked,
        anyApp: { enabled: state.anyAppEnabled },
        alwaysAllowedApps: state.alwaysAllowedApps.map((entry) => ({
          id: entry.id,
          name: entry.name,
          identifier: entry.identifier,
        })),
        excel: { enabled: state.excelEnabled },
        word: { enabled: state.wordEnabled },
        browsers: {
          chrome: {
            installed: state.browsers.chrome.installed,
            enabled: state.browsers.chrome.enabled,
            extensionDir: state.browsers.chrome.extensionDir,
          },
          edge: {
            installed: state.browsers.edge.installed,
            enabled: state.browsers.edge.enabled,
            extensionDir: state.browsers.edge.extensionDir,
          },
        },
      },
      null,
      2,
    ) + "\n"
  );
}

async function writePolicyFile(home: string, state: ComputerUseState): Promise<void> {
  const cleanHome = requireCodexHome(home);
  const computerUseDir = joinHostPath(cleanHome, "computer-use");
  await createDirectory({ path: computerUseDir, recursive: true });
  await writeTextFile(joinHostPath(computerUseDir, "policy.json"), serializePolicyFile(state));
}

export async function loadComputerUseState(codexHome: string): Promise<ComputerUseState> {
  const home = codexHome.trim();
  const chromeExtDir = extensionDirFor(home, "chrome");
  const edgeExtDir = extensionDirFor(home, "edge");
  const chromeManifest = chromeExtDir ? joinHostPath(chromeExtDir, "manifest.json") : "";
  const edgeManifest = edgeExtDir ? joinHostPath(edgeExtDir, "manifest.json") : "";
  const policyPath = home ? joinHostPath(home, "computer-use", "policy.json") : "";

  const [configRes, reqRes, chromeInstalled, edgeInstalled, existingPolicyRaw] = await Promise.all([
    readConfig({ includeLayers: false }),
    readConfigRequirements().catch(() => ({ requirements: null })),
    pathIsFile(chromeManifest),
    pathIsFile(edgeManifest),
    tryReadTextFile(policyPath),
  ]);

  const configRecord = configRes.config as Record<string, unknown> | undefined;
  const desktopSection = isPlainObject(configRecord?.desktop) ? configRecord.desktop : null;
  const saved = isPlainObject(desktopSection?.computerUse) ? desktopSection.computerUse : null;

  const { list: dismissedConfigApps, set: dismissedSet } = normalizeDismissedConfigApps(
    saved?.dismissedConfigApps,
  );
  const { entries: alwaysAllowedApps, seenIdentifiers } = parseDesktopAllowedApps(
    saved?.alwaysAllowedApps,
  );
  mergeEngineComputerUseApps(
    configRecord?.computer_use,
    alwaysAllowedApps,
    seenIdentifiers,
    dismissedSet,
  );

  const savedBrowsers = isPlainObject(saved?.browsers) ? saved.browsers : null;
  const savedChrome = isPlainObject(savedBrowsers?.chrome) ? savedBrowsers.chrome : null;
  const savedEdge = isPlainObject(savedBrowsers?.edge) ? savedBrowsers.edge : null;

  const reqRecord = isPlainObject(reqRes.requirements)
    ? (reqRes.requirements as Record<string, unknown>)
    : null;
  const policyLocked = reqRecord?.allowBrowserAndComputerUse === false;
  const policyReason = policyLocked ? "Disabled by managed requirements." : null;

  const state: ComputerUseState = {
    alwaysAllowedApps,
    dismissedConfigApps,
    browsers: {
      chrome: {
        installed: chromeInstalled,
        enabled: chromeInstalled ? savedChrome?.enabled === true : false,
        extensionDir: chromeExtDir,
      },
      edge: {
        installed: edgeInstalled,
        enabled: edgeInstalled ? savedEdge?.enabled === true : false,
        extensionDir: edgeExtDir,
      },
    },
    excelEnabled: saved?.excelEnabled === true,
    wordEnabled: saved?.wordEnabled === true,
    anyAppEnabled: saved?.anyAppEnabled === true,
    policyLocked,
    policyReason,
  };

  if (home) {
    const expectedPolicyRaw = serializePolicyFile(state);
    if (
      existingPolicyRaw !== expectedPolicyRaw &&
      (state.policyLocked || existingPolicyRaw !== null)
    ) {
      await writePolicyFile(home, state);
    }

    if (!state.policyLocked) {
      for (const browser of ["chrome", "edge"] as const) {
        if (state.browsers[browser].installed) {
          await ensureLatestExtensionAssets(home, state, browser);
        }
      }
    }
  }

  return state;
}

/**
 * Syncs computer-use policy state on startup: ensures `policy.json` exists and
 * disables all four computer-use skills when managed requirements lock them.
 */
export async function syncComputerUseOnBoot(codexHome?: string | null): Promise<void> {
  const home = codexHome?.trim() || store.engine?.codexHome?.trim() || "";
  if (!home) return;

  const state = await loadComputerUseState(home);
  const policyPath = joinHostPath(home, "computer-use", "policy.json");
  if (!(await pathIsFile(policyPath))) {
    await writePolicyFile(home, state);
  }
  if (!state.policyLocked) return;

  const managedSkillNames = new Set<string>(Object.values(SKILL_NAMES));
  const pathsToDisable = new Map<string, string>();
  const addPath = (rawPath: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    const key = trimmed.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (!pathsToDisable.has(key)) {
      pathsToDisable.set(key, trimmed);
    }
  };

  const kinds: ComputerUseSkillKind[] = ["browser", "computer", "excel", "word"];
  const existingPaths = await Promise.all(
    kinds.map(async (kind) => {
      const skillPath = skillMdPathFor(home, kind);
      return (await pathIsFile(skillPath)) ? skillPath : null;
    }),
  );
  for (const skillPath of existingPaths) {
    if (skillPath) addPath(skillPath);
  }

  const skillsRes = await listSkills({ cwds: [home], forceReload: true }).catch(() => null);
  for (const entry of skillsRes?.data ?? []) {
    for (const skill of entry.skills ?? []) {
      if (managedSkillNames.has(skill.name) && skill.enabled) {
        addPath(skill.path);
      }
    }
  }

  for (const skillPath of pathsToDisable.values()) {
    await writeSkillConfig({ path: skillPath, enabled: false }).catch(() => undefined);
  }
}

export async function persistComputerUseState(
  codexHome: string,
  next: ComputerUseState,
): Promise<void> {
  const home = requireCodexHome(codexHome);
  const serializedApps: JsonValue = next.alwaysAllowedApps.map((entry) => ({
    id: entry.id,
    name: entry.name,
    identifier: entry.identifier,
  }));
  const { list: dismissedConfigApps } = normalizeDismissedConfigApps(next.dismissedConfigApps);

  await writeConfigValue({
    keyPath: "desktop.computerUse",
    mergeStrategy: "replace",
    value: {
      version: 1,
      alwaysAllowedApps: serializedApps,
      dismissedConfigApps,
      browsers: {
        chrome: { enabled: next.browsers.chrome.enabled },
        edge: { enabled: next.browsers.edge.enabled },
      },
      excelEnabled: next.excelEnabled,
      wordEnabled: next.wordEnabled,
      anyAppEnabled: next.anyAppEnabled,
    },
  });

  await writePolicyFile(home, next);
}

function base64ToUtf8(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

async function tryReadTextFile(path: string): Promise<string | null> {
  if (!path.trim()) return null;
  try {
    const res = await readFile({ path });
    return base64ToUtf8(res.dataBase64);
  } catch {
    return null;
  }
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseLastJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const direct = parseJsonObject(trimmed);
  if (direct) return direct;
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const candidate = parseJsonObject(lines[i].trim());
    if (candidate) return candidate;
  }
  return null;
}

function pythonCommandForPlatform(platformOs?: string | null): string {
  if (typeof platformOs === "string" && platformOs.trim().toLowerCase().startsWith("win")) {
    return "python";
  }
  return "python3";
}

function pythonCandidatesForPlatform(
  platformOs?: string | null,
  bundledPython?: string | null,
): string[] {
  const isWin =
    typeof platformOs === "string" && platformOs.trim().toLowerCase().startsWith("win");
  const raw = [
    bundledPython?.trim() || "",
    pythonCommandForPlatform(platformOs),
    isWin ? "python3" : "python",
  ];
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const candidate of raw) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    candidates.push(candidate);
  }
  return candidates;
}

function looksLikeMissingPython(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("enoent") ||
    lower.includes("no such file or directory") ||
    lower.includes("cannot find the file") ||
    lower.includes("is not recognized as an internal or external command") ||
    lower.includes("program not found") ||
    (lower.includes("python") && lower.includes("not found")) ||
    (lower.includes("failed to spawn") &&
      (lower.includes("python") || lower.includes("os error 2")))
  );
}

const extensionAssetsLocks = new Map<string, Promise<void>>();

function normalizeCodexHomeKey(codexHome: string): string {
  const home = requireCodexHome(codexHome);
  if (home === "/" || /^[A-Za-z]:[\\/]*$/.test(home)) {
    return home;
  }
  return home.replace(/[\\/]+$/, "");
}

async function withExtensionAssetsLock<T>(
  codexHome: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = normalizeCodexHomeKey(codexHome);
  const previous = extensionAssetsLocks.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  extensionAssetsLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (extensionAssetsLocks.get(key) === tail) {
      extensionAssetsLocks.delete(key);
    }
  }
}

export async function ensureLatestExtensionAssets(
  codexHome: string,
  current: ComputerUseState,
  browser: BrowserId,
  platformOs?: string | null,
): Promise<EnsureExtensionAssetsResult> {
  void platformOs;
  const home = requireCodexHome(codexHome);
  return withExtensionAssetsLock(home, async () => {
    const expectedPort = browserBridgePort(browser);
    const extDir = current.browsers[browser].extensionDir || extensionDirFor(home, browser);
    const binDir = joinHostPath(home, "computer-use", "bin");
    const helperPath = helperPathFor(home, "browser");
    const skillMdPath = skillMdPathFor(home, "browser");

    const manifestPath = joinHostPath(extDir, "manifest.json");
    const backgroundPath = joinHostPath(extDir, "background.js");
    const contentPath = joinHostPath(extDir, "content.js");
    const tokenPath = joinHostPath(extDir, "bridge-token.json");
    const readmePath = joinHostPath(extDir, "README.md");

    const [
      manifestRaw,
      tokenRaw,
      existingBackground,
      existingContent,
      hasReadme,
      existingHelper,
      existingSkillMd,
    ] = await Promise.all([
      tryReadTextFile(manifestPath),
      tryReadTextFile(tokenPath),
      tryReadTextFile(backgroundPath),
      tryReadTextFile(contentPath),
      pathIsFile(readmePath),
      tryReadTextFile(helperPath),
      tryReadTextFile(skillMdPath),
    ]);

    const manifestObj = parseJsonObject(manifestRaw);
    const tokenObj = parseJsonObject(tokenRaw);

    const manifestVersion =
      manifestObj && typeof manifestObj.version === "string"
        ? manifestObj.version.trim()
        : null;
    const existingToken =
      tokenObj && typeof tokenObj.token === "string" && tokenObj.token.trim().length > 0
        ? tokenObj.token.trim()
        : null;
    const existingPort =
      tokenObj && typeof tokenObj.port === "number" ? tokenObj.port : null;
    const existingBrowser =
      tokenObj && typeof tokenObj.browser === "string" ? tokenObj.browser : null;

    const token = existingToken ?? generateBridgeToken();
    const assets = buildBrowserExtensionAssets(browser, token);

    const extensionNeedsUpdate =
      manifestObj === null ||
      tokenObj === null ||
      manifestVersion !== EXTENSION_VERSION ||
      existingPort !== expectedPort ||
      existingBrowser !== browser ||
      existingToken === null ||
      existingBackground !== assets.backgroundJs ||
      existingContent !== assets.contentJs;

    let extensionUpdated = false;
    let updated = false;

    if (extensionNeedsUpdate) {
      await createDirectory({ path: extDir, recursive: true });
      await writeTextFile(backgroundPath, assets.backgroundJs);
      await writeTextFile(contentPath, assets.contentJs);
      await writeTextFile(tokenPath, assets.tokenJson);
      await writeTextFile(readmePath, assets.readmeMd);
      await writeTextFile(manifestPath, assets.manifestJson);
      extensionUpdated = true;
      updated = true;
    } else if (!hasReadme) {
      await writeTextFile(readmePath, assets.readmeMd);
      updated = true;
    }

    const expectedHelper = buildBrowserHelperPy();
    const expectedSkillMd = buildSkillMarkdown("browser", helperPath);
    if (
      extensionNeedsUpdate ||
      existingHelper !== expectedHelper ||
      existingSkillMd !== expectedSkillMd
    ) {
      await ensureHelperAndSkill(home, "browser");
      updated = true;
    }

    return {
      extensionDir: extDir,
      helperPath,
      binDir,
      port: expectedPort,
      updated,
      extensionUpdated,
    };
  });
}

export async function testBrowserExtensionConnection(
  codexHome: string,
  current: ComputerUseState,
  browser: BrowserId,
  platformOs?: string | null,
): Promise<BrowserConnectionTestResult> {
  const browserLabel = BROWSER_LABELS[browser];
  const extensionsUrl = computerUseExtensionUrl(browser);
  const expectedPort = browserBridgePort(browser);

  const makeFailure = (
    message: string,
    overrides?: Partial<BrowserConnectionTestResult>,
  ): BrowserConnectionTestResult => ({
    connected: false,
    browser,
    port: expectedPort,
    tabCount: null,
    activeTabTitle: null,
    activeTabUrl: null,
    extensionVersion: null,
    latencyMs: null,
    message,
    ...overrides,
  });

  if (current.policyLocked) {
    return makeFailure(
      current.policyReason?.trim() || "Browser automation is disabled by managed requirements.",
    );
  }

  let assetsInfo: EnsureExtensionAssetsResult;
  try {
    assetsInfo = await ensureLatestExtensionAssets(codexHome, current, browser, platformOs);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return makeFailure(
      `Failed to prepare ${browserLabel} extension files: ${detail || "unknown error"}`,
    );
  }

  const bundledPython = store.engine?.pythonRuntime?.pythonBin?.trim();
  const pythonCandidates = pythonCandidatesForPlatform(platformOs, bundledPython);
  const missingPythonMessage = `Python (${pythonCandidates.join(", ")}) was not found. Prepare portable Python in Settings > About or install Python 3 on PATH to test or use the ${browserLabel} bridge.`;

  const extractExecError = (res: { stdout: string; stderr: string }) => {
    const out = parseLastJsonObject(res.stdout);
    const err = parseLastJsonObject(res.stderr);
    return (
      (err && typeof err.error === "string" && err.error.trim()) ||
      (out && typeof out.error === "string" && out.error.trim()) ||
      res.stderr.trim() ||
      res.stdout.trim()
    );
  };

  let execResult: Awaited<ReturnType<typeof execCommand>> | null = null;
  for (let i = 0; i < pythonCandidates.length; i += 1) {
    const candidate = pythonCandidates[i];
    const hasNext = i < pythonCandidates.length - 1;
    try {
      const attempt = await execCommand({
        command: [
          candidate,
          "-B",
          assetsInfo.helperPath,
          "serve-once",
          "--browser",
          browser,
          "--action",
          "ping",
          "--timeout",
          "3.5",
          "--allow-disabled-probe",
        ],
        cwd: assetsInfo.binDir,
        env: { PYTHONDONTWRITEBYTECODE: "1" },
        timeoutMs: 8000,
        sandboxPolicy: { type: "readOnly", networkAccess: true },
      });
      if (attempt.exitCode !== 0) {
        const errMsg = extractExecError(attempt);
        if ((attempt.exitCode === 127 || looksLikeMissingPython(errMsg)) && hasNext) {
          continue;
        }
      }
      execResult = attempt;
      break;
    } catch (err) {
      const detail =
        err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err);
      if (looksLikeMissingPython(detail)) {
        if (hasNext) continue;
        return makeFailure(missingPythonMessage, { port: assetsInfo.port });
      }
      return makeFailure(
        `Failed to run ${browserLabel} connection test: ${detail || "RPC request failed"}`,
        { port: assetsInfo.port },
      );
    }
  }

  if (!execResult) {
    return makeFailure(missingPythonMessage, { port: assetsInfo.port });
  }

  const stdoutObj = parseLastJsonObject(execResult.stdout);
  const stderrObj = parseLastJsonObject(execResult.stderr);

  const extractPort = (obj: Record<string, unknown> | null): number => {
    if (!obj) return assetsInfo.port;
    if (typeof obj.port === "number" && Number.isFinite(obj.port)) return obj.port;
    if (
      isPlainObject(obj.result) &&
      typeof obj.result.port === "number" &&
      Number.isFinite(obj.result.port)
    ) {
      return obj.result.port;
    }
    return assetsInfo.port;
  };

  const extractLatency = (obj: Record<string, unknown> | null): number | null => {
    if (!obj) return null;
    if (typeof obj.latencyMs === "number" && Number.isFinite(obj.latencyMs)) {
      return Math.round(obj.latencyMs);
    }
    if (
      isPlainObject(obj.result) &&
      typeof obj.result.latencyMs === "number" &&
      Number.isFinite(obj.result.latencyMs)
    ) {
      return Math.round(obj.result.latencyMs);
    }
    return null;
  };

  if (execResult.exitCode === 0) {
    if (!stdoutObj || stdoutObj.ok === false) {
      const errText =
        (stdoutObj && typeof stdoutObj.error === "string" && stdoutObj.error.trim()) ||
        (stderrObj && typeof stderrObj.error === "string" && stderrObj.error.trim()) ||
        "Unexpected empty or invalid response from browser bridge.";
      return makeFailure(
        `${browserLabel} connection check returned an invalid response: ${errText}`,
        {
          port: extractPort(stdoutObj ?? stderrObj),
          latencyMs: extractLatency(stdoutObj ?? stderrObj),
        },
      );
    }

    const inner = isPlainObject(stdoutObj.result) ? stdoutObj.result : stdoutObj;
    const resolvedPort = extractPort(stdoutObj);
    const latencyMs = extractLatency(stdoutObj);
    const tabCount =
      typeof inner.tabCount === "number" && Number.isFinite(inner.tabCount)
        ? inner.tabCount
        : null;
    const activeTab = isPlainObject(inner.activeTab) ? inner.activeTab : null;
    const activeTabTitle =
      activeTab && typeof activeTab.title === "string" && activeTab.title.trim().length > 0
        ? activeTab.title.trim()
        : null;
    const activeTabUrl =
      activeTab && typeof activeTab.url === "string" && activeTab.url.trim().length > 0
        ? activeTab.url.trim()
        : null;
    const extensionVersion =
      typeof inner.extensionVersion === "string" && inner.extensionVersion.trim().length > 0
        ? inner.extensionVersion.trim()
        : null;

    const tabSummary =
      tabCount !== null
        ? ` · ${tabCount} ${tabCount === 1 ? "open tab" : "open tabs"}`
        : "";

    return {
      connected: true,
      browser,
      port: resolvedPort,
      tabCount,
      activeTabTitle,
      activeTabUrl,
      extensionVersion,
      latencyMs,
      message: `Connected to ${browserLabel}${tabSummary}`,
    };
  }

  const resolvedPort = extractPort(stderrObj ?? stdoutObj);
  const latencyMs = extractLatency(stderrObj ?? stdoutObj);
  const parsedError =
    (stderrObj && typeof stderrObj.error === "string" && stderrObj.error.trim()) ||
    (stdoutObj && typeof stdoutObj.error === "string" && stdoutObj.error.trim()) ||
    execResult.stderr.trim() ||
    execResult.stdout.trim();

  if (execResult.exitCode === 3) {
    const reloadHint = assetsInfo.extensionUpdated
      ? `Extension files were updated to v${EXTENSION_VERSION}. Reload the extension in ${extensionsUrl}, ensure ${browserLabel} is open, and try again.`
      : `No response from the ${browserLabel} extension on port ${resolvedPort}. Ensure ${browserLabel} is open and the extension is loaded and enabled in ${extensionsUrl} (reload it if needed), then test again.`;
    return makeFailure(reloadHint, { port: resolvedPort, latencyMs });
  }

  if (execResult.exitCode === 4) {
    return makeFailure(
      `Port ${resolvedPort} (127.0.0.1:${resolvedPort}) is already in use by another process or active ${browserLabel} bridge command. Close the conflicting listener or retry in a moment.`,
      { port: resolvedPort, latencyMs },
    );
  }

  if (execResult.exitCode === 124) {
    return makeFailure(
      `Timed out waiting for the ${browserLabel} connection test on port ${resolvedPort}. Ensure ${browserLabel} is open and try again.`,
      { port: resolvedPort, latencyMs },
    );
  }

  if (execResult.exitCode === 127 || looksLikeMissingPython(parsedError)) {
    return makeFailure(missingPythonMessage, { port: resolvedPort, latencyMs });
  }

  if (parsedError.toLowerCase().includes("unsupported bridge action")) {
    return makeFailure(
      `An older ${browserLabel} extension is still loaded in the browser. Reload the extension in ${extensionsUrl} to activate v${EXTENSION_VERSION}, then test again.`,
      { port: resolvedPort, latencyMs },
    );
  }

  return makeFailure(
    parsedError
      ? `${browserLabel} connection check failed: ${parsedError}`
      : `${browserLabel} connection check failed with exit code ${execResult.exitCode}.`,
    { port: resolvedPort, latencyMs },
  );
}

export async function installBrowserExtension(
  codexHome: string,
  current: ComputerUseState,
  browser: BrowserId,
): Promise<ComputerUseState> {
  assertPolicyUnlocked(current);
  const home = requireCodexHome(codexHome);
  const extDir = extensionDirFor(home, browser);
  const token = generateBridgeToken();
  const assets = buildBrowserExtensionAssets(browser, token);

  const { skillMdPath } = await withExtensionAssetsLock(home, async () => {
    await createDirectory({ path: extDir, recursive: true });
    await writeTextFile(joinHostPath(extDir, "background.js"), assets.backgroundJs);
    await writeTextFile(joinHostPath(extDir, "content.js"), assets.contentJs);
    await writeTextFile(joinHostPath(extDir, "bridge-token.json"), assets.tokenJson);
    await writeTextFile(joinHostPath(extDir, "README.md"), assets.readmeMd);
    await writeTextFile(joinHostPath(extDir, "manifest.json"), assets.manifestJson);

    return ensureHelperAndSkill(home, "browser");
  });

  const next: ComputerUseState = {
    ...current,
    browsers: {
      ...current.browsers,
      [browser]: {
        installed: true,
        enabled: true,
        extensionDir: extDir,
      },
    },
  };

  await persistComputerUseState(home, next);
  await listSkills({ forceReload: true }).catch(() => undefined);
  await writeSkillConfig({ path: skillMdPath, enabled: true }).catch(() => undefined);
  return next;
}

export async function uninstallBrowserExtension(
  codexHome: string,
  current: ComputerUseState,
  browser: BrowserId,
): Promise<ComputerUseState> {
  const home = requireCodexHome(codexHome);
  const extDir = current.browsers[browser].extensionDir || extensionDirFor(home, browser);
  await withExtensionAssetsLock(home, async () => {
    await removePath({ path: extDir, recursive: true, force: true });
  });

  const next: ComputerUseState = {
    ...current,
    browsers: {
      ...current.browsers,
      [browser]: {
        installed: false,
        enabled: false,
        extensionDir: extensionDirFor(home, browser),
      },
    },
  };

  await persistComputerUseState(home, next);

  const anyBrowserActive =
    (next.browsers.chrome.installed && next.browsers.chrome.enabled) ||
    (next.browsers.edge.installed && next.browsers.edge.enabled);
  if (!anyBrowserActive) {
    const browserSkillPath = skillMdPathFor(home, "browser");
    if (await pathIsFile(browserSkillPath)) {
      await writeSkillConfig({ path: browserSkillPath, enabled: false }).catch(() => undefined);
    }
  }

  return next;
}

export async function setBrowserEnabled(
  codexHome: string,
  current: ComputerUseState,
  browser: BrowserId,
  enabled: boolean,
): Promise<ComputerUseState> {
  if (enabled) {
    assertPolicyUnlocked(current);
    if (!current.browsers[browser].installed) {
      return installBrowserExtension(codexHome, current, browser);
    }
  }

  const home = requireCodexHome(codexHome);
  const extDir = current.browsers[browser].extensionDir || extensionDirFor(home, browser);
  const next: ComputerUseState = {
    ...current,
    browsers: {
      ...current.browsers,
      [browser]: {
        ...current.browsers[browser],
        enabled: current.browsers[browser].installed ? enabled : false,
        extensionDir: extDir,
      },
    },
  };

  const browserSkillPath = skillMdPathFor(home, "browser");
  if (enabled) {
    await ensureLatestExtensionAssets(home, next, browser);
  }

  await persistComputerUseState(home, next);

  const nextChrome = next.browsers.chrome.installed && next.browsers.chrome.enabled;
  const nextEdge = next.browsers.edge.installed && next.browsers.edge.enabled;
  const anyBrowserActive = nextChrome || nextEdge;
  if (anyBrowserActive) {
    await listSkills({ forceReload: true }).catch(() => undefined);
  }
  if (await pathIsFile(browserSkillPath)) {
    await writeSkillConfig({ path: browserSkillPath, enabled: anyBrowserActive }).catch(
      () => undefined,
    );
  }

  return next;
}

export async function setToolEnabled(
  codexHome: string,
  current: ComputerUseState,
  tool: ComputerUseToolKey,
  enabled: boolean,
): Promise<ComputerUseState> {
  if (enabled) {
    assertPolicyUnlocked(current);
  }
  const home = requireCodexHome(codexHome);

  const next: ComputerUseState = {
    ...current,
    excelEnabled: tool === "excel" ? enabled : current.excelEnabled,
    wordEnabled: tool === "word" ? enabled : current.wordEnabled,
    anyAppEnabled: tool === "anyApp" ? enabled : current.anyAppEnabled,
  };

  const skillKind: ComputerUseSkillKind = tool === "anyApp" ? "computer" : tool;
  const skillMdPath = skillMdPathFor(home, skillKind);
  const shouldEnableSkill =
    tool === "anyApp" ? next.anyAppEnabled || next.alwaysAllowedApps.length > 0 : enabled;

  if (shouldEnableSkill) {
    await ensureHelperAndSkill(home, skillKind);
  }

  await persistComputerUseState(home, next);

  if (shouldEnableSkill) {
    await listSkills({ forceReload: true }).catch(() => undefined);
    await writeSkillConfig({ path: skillMdPath, enabled: true }).catch(() => undefined);
  } else if (await pathIsFile(skillMdPath)) {
    await writeSkillConfig({ path: skillMdPath, enabled: false }).catch(() => undefined);
  }

  return next;
}

export async function addAllowedApp(
  codexHome: string,
  current: ComputerUseState,
  entry: { name: string; identifier: string; id?: string },
): Promise<ComputerUseState> {
  assertPolicyUnlocked(current);
  const home = requireCodexHome(codexHome);
  const name = entry.name.trim();
  const identifier = entry.identifier.trim();
  if (!name || !identifier) {
    throw new Error("App name and identifier are required.");
  }

  const normalizedIdentifier = identifier.toLowerCase();
  const existing = current.alwaysAllowedApps.find(
    (item) => item.identifier.trim().toLowerCase() === normalizedIdentifier,
  );
  const nextApps: AllowedAppEntry[] = existing
    ? current.alwaysAllowedApps.map((item) =>
        item === existing ? { ...item, name, identifier } : item,
      )
    : [
        ...current.alwaysAllowedApps,
        {
          id: entry.id?.trim() || createAllowedAppId(identifier),
          name,
          identifier,
        },
      ];

  const { skillMdPath } = await ensureHelperAndSkill(home, "computer");
  const { list: currentDismissed } = normalizeDismissedConfigApps(current.dismissedConfigApps);
  const next: ComputerUseState = {
    ...current,
    alwaysAllowedApps: nextApps,
    dismissedConfigApps: currentDismissed.filter((item) => item !== normalizedIdentifier),
  };

  await persistComputerUseState(home, next);
  await listSkills({ forceReload: true }).catch(() => undefined);
  await writeSkillConfig({ path: skillMdPath, enabled: true }).catch(() => undefined);
  return next;
}

export async function removeAllowedApp(
  codexHome: string,
  current: ComputerUseState,
  id: string,
): Promise<ComputerUseState> {
  const home = requireCodexHome(codexHome);
  const removed = current.alwaysAllowedApps.find((entry) => entry.id === id);
  const { list: currentDismissed, set: dismissedSet } = normalizeDismissedConfigApps(
    current.dismissedConfigApps,
  );
  const nextDismissed = [...currentDismissed];
  if (removed) {
    const norm = removed.identifier.trim().toLowerCase();
    if (norm && !dismissedSet.has(norm)) {
      nextDismissed.push(norm);
    }
  }
  const next: ComputerUseState = {
    ...current,
    alwaysAllowedApps: current.alwaysAllowedApps.filter((entry) => entry.id !== id),
    dismissedConfigApps: nextDismissed,
  };

  await persistComputerUseState(home, next);

  const shouldEnable = next.anyAppEnabled || next.alwaysAllowedApps.length > 0;
  const computerSkillMdPath = skillMdPathFor(home, "computer");
  if (await pathIsFile(computerSkillMdPath)) {
    await writeSkillConfig({ path: computerSkillMdPath, enabled: shouldEnable }).catch(
      () => undefined,
    );
  }

  return next;
}
