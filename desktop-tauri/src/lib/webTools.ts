import {
  createDirectory,
  getMetadata,
  readFile,
  utf8ToBase64,
  writeTextFile,
} from "./api/files";
import { listSkills, writeSkillConfig } from "./api/plugins";
import {
  ProviderError,
  describeProviderError,
  providerListWebModels,
  type RouterWebModel,
} from "./api/provider";
import {
  WEB_FETCH_SKILL_NAME,
  WEB_SEARCH_SKILL_NAME,
  WEB_TOOLS_HELPER_FILENAME,
  WEB_TOOLS_PS1_FILENAME,
  buildWebFetchSkillMd,
  buildWebSearchSkillMd,
  buildWebToolsHelperPs1,
  buildWebToolsHelperPy,
} from "./webToolsAssets";

export type WebToolKind = "search" | "fetch";

export type WebToolsState = {
  installed: boolean;
  searchEnabled: boolean;
  fetchEnabled: boolean;
  searchSkillPath: string;
  fetchSkillPath: string;
  helperPath: string;
  searchModels: RouterWebModel[];
  fetchModels: RouterWebModel[];
  discoveryError: string | null;
};

export type EnsureWebToolsInstalledResult = {
  helperPath: string;
  ps1HelperPath: string;
  searchSkillPath: string;
  fetchSkillPath: string;
  updated: boolean;
};

function joinHostPath(base: string, ...parts: string[]): string {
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

function requireCodexHome(codexHome: string): string {
  const trimmed = codexHome.trim();
  if (!trimmed) {
    throw new Error("CODEX_HOME is not available.");
  }
  return trimmed;
}

function webToolsPaths(codexHome: string): {
  binDir: string;
  helperPath: string;
  ps1HelperPath: string;
  searchSkillDir: string;
  searchSkillPath: string;
  fetchSkillDir: string;
  fetchSkillPath: string;
} {
  if (!codexHome.trim()) {
    return {
      binDir: "",
      helperPath: "",
      ps1HelperPath: "",
      searchSkillDir: "",
      searchSkillPath: "",
      fetchSkillDir: "",
      fetchSkillPath: "",
    };
  }
  const binDir = joinHostPath(codexHome, "web-tools", "bin");
  const helperPath = joinHostPath(binDir, WEB_TOOLS_HELPER_FILENAME);
  const ps1HelperPath = joinHostPath(binDir, WEB_TOOLS_PS1_FILENAME);
  const searchSkillDir = joinHostPath(codexHome, "skills", WEB_SEARCH_SKILL_NAME);
  const searchSkillPath = joinHostPath(searchSkillDir, "SKILL.md");
  const fetchSkillDir = joinHostPath(codexHome, "skills", WEB_FETCH_SKILL_NAME);
  const fetchSkillPath = joinHostPath(fetchSkillDir, "SKILL.md");
  return {
    binDir,
    helperPath,
    ps1HelperPath,
    searchSkillDir,
    searchSkillPath,
    fetchSkillDir,
    fetchSkillPath,
  };
}

export function defaultWebToolsState(codexHome: string): WebToolsState {
  const paths = webToolsPaths(codexHome);
  return {
    installed: false,
    searchEnabled: false,
    fetchEnabled: false,
    searchSkillPath: paths.searchSkillPath,
    fetchSkillPath: paths.fetchSkillPath,
    helperPath: paths.helperPath,
    searchModels: [],
    fetchModels: [],
    discoveryError: null,
  };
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

async function writeTextFileIfChanged(path: string, content: string): Promise<boolean> {
  const desiredBase64 = utf8ToBase64(content);
  try {
    const existing = await readFile({ path });
    if (existing.dataBase64 === desiredBase64) {
      return false;
    }
  } catch {
    // Missing or unreadable file — proceed to write.
  }
  await writeTextFile(path, content);
  return true;
}

const installQueues = new Map<string, Promise<void>>();

function runSerializedByHome<T>(codexHome: string, task: () => Promise<T>): Promise<T> {
  const prev = installQueues.get(codexHome) ?? Promise.resolve();
  const next = prev.then(task, task);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  installQueues.set(codexHome, tail);
  void tail.finally(() => {
    if (installQueues.get(codexHome) === tail) {
      installQueues.delete(codexHome);
    }
  });
  return next;
}

/**
 * Ensures the router-backed web tools helpers (`web_tools.py`, `web_tools.ps1`)
 * and both skills (`codex-web-search`, `codex-web-fetch`) exist and match the
 * current version. Serialized per `codexHome` and idempotent.
 */
export function ensureWebToolsInstalled(
  codexHome: string,
): Promise<EnsureWebToolsInstalledResult> {
  const home = requireCodexHome(codexHome);
  return runSerializedByHome(home, async () => {
    const paths = webToolsPaths(home);
    await createDirectory({ path: paths.binDir, recursive: true });
    await createDirectory({ path: paths.searchSkillDir, recursive: true });
    await createDirectory({ path: paths.fetchSkillDir, recursive: true });

    const helperChanged = await writeTextFileIfChanged(
      paths.helperPath,
      buildWebToolsHelperPy(),
    );
    const ps1Changed = await writeTextFileIfChanged(
      paths.ps1HelperPath,
      buildWebToolsHelperPs1(),
    );
    const searchChanged = await writeTextFileIfChanged(
      paths.searchSkillPath,
      buildWebSearchSkillMd(paths.helperPath, paths.ps1HelperPath),
    );
    const fetchChanged = await writeTextFileIfChanged(
      paths.fetchSkillPath,
      buildWebFetchSkillMd(paths.helperPath, paths.ps1HelperPath),
    );

    return {
      helperPath: paths.helperPath,
      ps1HelperPath: paths.ps1HelperPath,
      searchSkillPath: paths.searchSkillPath,
      fetchSkillPath: paths.fetchSkillPath,
      updated: helperChanged || ps1Changed || searchChanged || fetchChanged,
    };
  });
}

function normalizePathForCompare(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * Loads on-disk installation state, skill enablement flags (via `skills/list`),
 * and router-advertised web search / web fetch models (via `provider_list_web_models`).
 */
export async function loadWebToolsState(
  codexHome: string,
  hasProvider: boolean,
): Promise<WebToolsState> {
  const home = requireCodexHome(codexHome);
  const paths = webToolsPaths(home);

  const pendingInstall = installQueues.get(home);
  if (pendingInstall) {
    await pendingInstall;
  }

  const [helperExists, searchExists, fetchExists] = await Promise.all([
    pathIsFile(paths.helperPath),
    pathIsFile(paths.searchSkillPath),
    pathIsFile(paths.fetchSkillPath),
  ]);
  const installed = helperExists && searchExists && fetchExists;

  let searchEnabled = false;
  let fetchEnabled = false;
  const searchTarget = normalizePathForCompare(paths.searchSkillPath);
  const fetchTarget = normalizePathForCompare(paths.fetchSkillPath);

  const skillsResponse = await listSkills({ cwds: [home], forceReload: true });
  for (const entry of skillsResponse.data ?? []) {
    for (const skill of entry.skills ?? []) {
      const skillPathNorm = normalizePathForCompare(skill.path);
      if (skill.name === WEB_SEARCH_SKILL_NAME || skillPathNorm === searchTarget) {
        searchEnabled = Boolean(skill.enabled);
      } else if (skill.name === WEB_FETCH_SKILL_NAME || skillPathNorm === fetchTarget) {
        fetchEnabled = Boolean(skill.enabled);
      }
    }
  }

  let searchModels: RouterWebModel[] = [];
  let fetchModels: RouterWebModel[] = [];
  let discoveryError: string | null = null;

  if (hasProvider) {
    try {
      const models = await providerListWebModels();
      searchModels = models.filter((model) => model.kind === "webSearch");
      fetchModels = models.filter((model) => model.kind === "webFetch");
    } catch (err: unknown) {
      const rawError =
        err instanceof ProviderError
          ? describeProviderError(err)
          : err instanceof Error
            ? err.message
            : String(err);
      discoveryError = rawError.replace(/https?:\/\/\S+/gi, "the router");
    }
  }

  return {
    installed,
    searchEnabled,
    fetchEnabled,
    searchSkillPath: paths.searchSkillPath,
    fetchSkillPath: paths.fetchSkillPath,
    helperPath: paths.helperPath,
    searchModels,
    fetchModels,
    discoveryError,
  };
}

/**
 * Toggles the `codex-web-search` or `codex-web-fetch` skill via `skills/config/write`,
 * ensuring the helper and skill files are installed on disk before enabling.
 */
export async function setWebToolEnabled(
  codexHome: string,
  kind: WebToolKind,
  enabled: boolean,
): Promise<void> {
  const home = requireCodexHome(codexHome);
  if (enabled) {
    await ensureWebToolsInstalled(home);
  }
  const paths = webToolsPaths(home);
  const skillPath = kind === "search" ? paths.searchSkillPath : paths.fetchSkillPath;
  await writeSkillConfig({ path: skillPath, enabled });
}
