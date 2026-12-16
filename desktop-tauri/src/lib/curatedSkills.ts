import { unzipSync } from "fflate";
import {
  base64ToBytes,
  copyPath,
  createDirectory,
  execCommand,
  getMetadata,
  readFile,
  removePath,
  validateRelativeWorkspaceSubpath,
  validateSingleEntryName,
  writeFile,
} from "./api/files";
import { listSkills, writeSkillConfig } from "./api/plugins";
import {
  CURATED_SKILLS_BY_ID,
  type CuratedSkillCatalogEntry,
} from "./curatedSkillsCatalog";
import type { CommandExecResponse } from "./protocol/v2/CommandExecResponse";
import type { SkillScope } from "./protocol/v2/SkillScope";

export interface CuratedInstallResult {
  status: "installed" | "exists";
  skillDir: string;
  skillMdPath: string;
  skillName: string;
  fileCount?: number;
}

const BASE64_CHUNK_SIZE = 0x8000;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const NON_REMOVABLE_USER_SKILL_DIRS: ReadonlySet<string> = new Set([
  ".system",
  "_base",
  "codex-web-search",
  "codex-web-fetch",
]);

let archivePromise: Promise<Record<string, Uint8Array>> | null = null;

function requireCodexHome(codexHome: string): string {
  const trimmed = typeof codexHome === "string" ? codexHome.trim() : "";
  if (!trimmed) {
    throw new Error("CODEX_HOME is not available.");
  }
  return trimmed;
}

function assertSafePathSegment(segment: string, label = "Path segment"): void {
  if (!segment || segment.trim() !== segment) {
    throw new Error(`${label} cannot be empty or have leading/trailing whitespace.`);
  }
  if (segment.includes("\0") || CONTROL_CHARS_RE.test(segment)) {
    throw new Error(`${label} cannot contain NUL or control characters.`);
  }
  if (segment.includes("/") || segment.includes("\\")) {
    throw new Error(`${label} cannot contain path separators ('/' or '\\').`);
  }
  if (segment === "." || segment === "..") {
    throw new Error(`${label} cannot be '.' or '..'.`);
  }
  if (segment.includes(":")) {
    throw new Error(`${label} cannot contain ':' (drive prefix or alternate data stream).`);
  }
  if (WINDOWS_RESERVED_DEVICE_RE.test(segment)) {
    throw new Error(`${label} uses a reserved Windows device name ('${segment}').`);
  }
}

function validateSafeFolderName(raw: string): string {
  const valid = validateSingleEntryName(raw);
  assertSafePathSegment(valid, "Folder name");
  return valid;
}

function validateRelativeEntry(raw: string): string[] {
  const segments = validateRelativeWorkspaceSubpath(raw);
  for (const segment of segments) {
    assertSafePathSegment(segment, "Path segment");
  }
  return segments;
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const rec = err as { code?: unknown; message?: unknown };
    const parts: string[] = [];
    if (typeof rec.code === "string" || typeof rec.code === "number") {
      parts.push(String(rec.code));
    }
    if (typeof rec.message === "string") {
      parts.push(rec.message);
    }
    if (parts.length > 0) return parts.join(" ");
  }
  try {
    return JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}

function isNotFoundError(err: unknown): boolean {
  const lower = extractErrorMessage(err).toLowerCase();
  if (!lower || lower.includes("method not found")) {
    return false;
  }
  return (
    lower.includes("not found") ||
    lower.includes("enoent") ||
    lower.includes("no such file") ||
    lower.includes("cannot find the path") ||
    lower.includes("cannot find the file") ||
    lower.includes("does not exist") ||
    lower.includes("os error 2)") ||
    lower.includes("os error 3)")
  );
}

function joinHostPath(base: string, ...parts: string[]): string {
  const sep = base.includes("\\") || /^[A-Za-z]:/.test(base) ? "\\" : "/";
  const cleanBase =
    base === "/" || base === "\\\\" || /^[A-Za-z]:[\\/]*$/.test(base)
      ? base === "\\\\"
        ? "\\\\"
        : base.replace(/[\\/]+$/, sep)
      : base.replace(/[\\/]+$/, "");
  const cleanParts = parts
    .map((part) => part.replace(/^[\\/]+|[\\/]+$/g, ""))
    .filter((part) => part.length > 0);
  if (cleanParts.length === 0) return cleanBase || base;
  if (cleanBase === "/") return `/${cleanParts.join(sep)}`;
  if (cleanBase === "\\\\") return `\\\\${cleanParts.join(sep)}`;
  if (/^[A-Za-z]:[\\/]$/.test(cleanBase)) return `${cleanBase}${cleanParts.join(sep)}`;
  return [cleanBase, ...cleanParts].filter((segment) => segment.length > 0).join(sep);
}

function normalizeMacPrivateAlias(path: string): string {
  const forward = path.trim().replace(/\\/g, "/");
  if (!forward.startsWith("/") || forward.startsWith("//")) {
    return forward;
  }
  const collapsed = forward.replace(/\/+/g, "/");
  return collapsed.replace(/^\/private(?=\/(?:tmp|var|etc)(?:\/|$))/, "");
}

function splitNormalizedPath(path: string): string[] {
  const forward = normalizeMacPrivateAlias(path);
  if (!forward) return [];
  const isUnc = forward.startsWith("//");
  const stripped = forward.replace(/^\/+|\/+$/g, "");
  if (!stripped) return isUnc ? ["//"] : ["/"];
  const segments = stripped.split("/").filter((segment) => segment.length > 0);
  if (isUnc) return ["//", ...segments];
  if (forward.startsWith("/")) return ["/", ...segments];
  return segments;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(offset, offset + BASE64_CHUNK_SIZE);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function resolveCuratedArchiveUrl(): string {
  let rawBase = "/";
  try {
    rawBase = import.meta.env.BASE_URL || "/";
  } catch {
    rawBase = "/";
  }
  const normalizedBase = rawBase.endsWith("/") ? rawBase : `${rawBase}/`;
  return `${normalizedBase}curated-skills/openai-skills.zip`;
}

function loadCuratedArchive(): Promise<Record<string, Uint8Array>> {
  if (!archivePromise) {
    const archiveUrl = resolveCuratedArchiveUrl();
    archivePromise = fetch(archiveUrl)
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(
            `Failed to load bundled skills archive (${response.status} ${response.statusText || "HTTP error"}).`,
          );
        }
        const buffer = await response.arrayBuffer();
        return unzipSync(new Uint8Array(buffer));
      })
      .catch((err) => {
        archivePromise = null;
        throw err;
      });
  }
  return archivePromise;
}

export function resolveUserSkillsRoot(codexHome: string): string {
  const trimmed = typeof codexHome === "string" ? codexHome.trim() : "";
  if (!trimmed) return "";
  return joinHostPath(trimmed, "skills");
}

export function isRemovableUserSkillPath(
  skillPath: string,
  codexHome: string,
): {
  removable: boolean;
  skillDir: string;
  dirName: string;
} {
  const notRemovable = { removable: false, skillDir: "", dirName: "" };
  if (typeof skillPath !== "string" || typeof codexHome !== "string") {
    return notRemovable;
  }
  const trimmedSkillPath = skillPath.trim();
  const skillsRoot = resolveUserSkillsRoot(codexHome);
  if (!trimmedSkillPath || !skillsRoot) {
    return notRemovable;
  }

  const rootParts = splitNormalizedPath(skillsRoot);
  const skillParts = splitNormalizedPath(trimmedSkillPath);
  if (rootParts.length === 0 || skillParts.length !== rootParts.length + 2) {
    return notRemovable;
  }

  for (let i = 0; i < rootParts.length; i += 1) {
    if (skillParts[i].toLowerCase() !== rootParts[i].toLowerCase()) {
      return notRemovable;
    }
  }

  const dirName = skillParts[rootParts.length];
  const fileName = skillParts[rootParts.length + 1];
  if (fileName.toLowerCase() !== "skill.md") {
    return notRemovable;
  }

  let validatedDirName: string;
  try {
    validatedDirName = validateSafeFolderName(dirName);
  } catch {
    return notRemovable;
  }
  if (validatedDirName !== dirName) {
    return notRemovable;
  }
  if (NON_REMOVABLE_USER_SKILL_DIRS.has(dirName.toLowerCase())) {
    return notRemovable;
  }

  return {
    removable: true,
    skillDir: joinHostPath(skillsRoot, dirName),
    dirName,
  };
}

function parseRemovableUserSkillTail(
  skillPath: string,
  codexHome: string,
): { dirName: string; candidateSkillDir: string; candidateSkillMdPath: string } | null {
  if (typeof skillPath !== "string" || typeof codexHome !== "string") {
    return null;
  }
  const trimmedSkillPath = skillPath.trim();
  const trimmedHome = codexHome.trim();
  const skillsRoot = resolveUserSkillsRoot(trimmedHome);
  if (!trimmedSkillPath || !skillsRoot) {
    return null;
  }

  const normalizedSkill = normalizeMacPrivateAlias(trimmedSkillPath).replace(/\/+$/, "");
  const normalizedHome = normalizeMacPrivateAlias(trimmedHome).replace(/\/+$/, "");
  const normalizedSkillsRoot = normalizeMacPrivateAlias(skillsRoot).replace(/\/+$/, "");
  if (!normalizedSkill || !normalizedHome || !normalizedSkillsRoot) {
    return null;
  }

  if (
    /(?:^|\/)\.agents\/skills\/[^/]+\/SKILL\.md$/i.test(normalizedSkill) ||
    /(?:^|\/)plugins\/(?:cache|marketplaces)\/.+\/skills\/[^/]+\/SKILL\.md$/i.test(normalizedSkill) ||
    normalizedSkill.toLowerCase().startsWith(`${normalizedHome.toLowerCase()}/plugins/`) ||
    normalizedSkill.toLowerCase().startsWith(`${normalizedSkillsRoot.toLowerCase()}/`)
  ) {
    return null;
  }

  const tailMatch = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/i.exec(normalizedSkill);
  if (!tailMatch) {
    return null;
  }
  const dirName = tailMatch[1];
  let validatedDirName: string;
  try {
    validatedDirName = validateSafeFolderName(dirName);
  } catch {
    return null;
  }
  if (validatedDirName !== dirName) {
    return null;
  }
  if (NON_REMOVABLE_USER_SKILL_DIRS.has(dirName.toLowerCase())) {
    return null;
  }

  const candidateSkillDir = joinHostPath(skillsRoot, dirName);
  const candidateSkillMdPath = joinHostPath(candidateSkillDir, "SKILL.md");
  return { dirName, candidateSkillDir, candidateSkillMdPath };
}

export async function verifyUserSkillRemovable(
  skillPath: string,
  skillScope: SkillScope | string,
  codexHome: string,
): Promise<boolean> {
  if (isRemovableUserSkillPath(skillPath, codexHome).removable) {
    return true;
  }
  if (skillScope !== "user") {
    return false;
  }
  const parsed = parseRemovableUserSkillTail(skillPath, codexHome);
  if (!parsed) {
    return false;
  }
  try {
    const meta = await getMetadata({ path: parsed.candidateSkillMdPath });
    return Boolean(meta.isFile);
  } catch {
    return false;
  }
}

export async function checkUserSkillExists(
  skillFolderName: string,
  codexHome: string,
): Promise<{
  exists: boolean;
  skillDir: string;
  skillMdPath: string;
}> {
  const validFolderName = validateSafeFolderName(skillFolderName);
  const home = requireCodexHome(codexHome);
  const skillsRoot = joinHostPath(home, "skills");
  const skillDir = joinHostPath(skillsRoot, validFolderName);
  const skillMdPath = joinHostPath(skillDir, "SKILL.md");

  let dirExists = false;
  try {
    await getMetadata({ path: skillDir });
    dirExists = true;
  } catch (err) {
    if (!isNotFoundError(err)) {
      throw err;
    }
  }

  if (dirExists) {
    return {
      exists: true,
      skillDir,
      skillMdPath,
    };
  }

  let mdExists = false;
  try {
    await getMetadata({ path: skillMdPath });
    mdExists = true;
  } catch (err) {
    if (!isNotFoundError(err)) {
      throw err;
    }
  }

  return {
    exists: mdExists,
    skillDir,
    skillMdPath,
  };
}

function getCuratedEntry(skillId: string): CuratedSkillCatalogEntry {
  const validSkillId = validateSafeFolderName(skillId);
  if (!Object.prototype.hasOwnProperty.call(CURATED_SKILLS_BY_ID, validSkillId)) {
    throw new Error(`Unknown curated skill '${validSkillId}'.`);
  }
  return CURATED_SKILLS_BY_ID[validSkillId];
}

async function installCuratedSkillToFolder(params: {
  skillId: string;
  targetFolderName: string;
  codexHome: string;
  cwd?: string;
  overwrite?: boolean;
}): Promise<CuratedInstallResult> {
  const entry = getCuratedEntry(params.skillId);
  const targetFolderName = validateSafeFolderName(params.targetFolderName);
  if (NON_REMOVABLE_USER_SKILL_DIRS.has(targetFolderName.toLowerCase())) {
    throw new Error(`Cannot install skill into reserved directory '${targetFolderName}'.`);
  }
  const home = requireCodexHome(params.codexHome);
  const existing = await checkUserSkillExists(targetFolderName, home);

  if (existing.exists && !params.overwrite) {
    return {
      status: "exists",
      skillDir: existing.skillDir,
      skillMdPath: existing.skillMdPath,
      skillName: entry.displayName,
    };
  }

  const archive = await loadCuratedArchive();
  const prefix = `${entry.id}/`;
  const filesToWrite: Array<{ segments: string[]; bytes: Uint8Array; relPath: string }> = [];
  let hasSkillMd = false;

  for (const [entryPath, bytes] of Object.entries(archive)) {
    if (!entryPath.startsWith(prefix) || entryPath.endsWith("/")) {
      continue;
    }
    const relPath = entryPath.slice(prefix.length);
    const segments = validateRelativeEntry(relPath);
    if (segments.length === 1 && segments[0] === "SKILL.md") {
      hasSkillMd = true;
    }
    filesToWrite.push({ segments, bytes, relPath });
  }

  if (filesToWrite.length === 0 || !hasSkillMd) {
    throw new Error(`Bundled archive is missing SKILL.md for curated skill '${entry.id}'.`);
  }

  const skillsRoot = resolveUserSkillsRoot(home);
  await createDirectory({ path: skillsRoot, recursive: true });

  const uniqueSuffix = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const stagingDir = joinHostPath(skillsRoot, `.tmp-install-${targetFolderName}-${uniqueSuffix}`);
  const backupDir = joinHostPath(skillsRoot, `.backup-${targetFolderName}-${uniqueSuffix}`);

  try {
    const createdDirs = new Set<string>();
    await createDirectory({ path: stagingDir, recursive: true });
    createdDirs.add(stagingDir);

    let skillMdWritten = false;
    for (const item of filesToWrite) {
      if (item.segments.length > 1) {
        const parentDir = joinHostPath(stagingDir, ...item.segments.slice(0, -1));
        if (!createdDirs.has(parentDir)) {
          await createDirectory({ path: parentDir, recursive: true });
          createdDirs.add(parentDir);
        }
      }
      const stagedFile = joinHostPath(stagingDir, ...item.segments);
      await writeFile({ path: stagedFile, dataBase64: bytesToBase64(item.bytes) });
      if (item.segments.length === 1 && item.segments[0] === "SKILL.md") {
        skillMdWritten = true;
      }
    }

    if (!skillMdWritten) {
      throw new Error(`Bundled archive did not write SKILL.md for curated skill '${entry.id}'.`);
    }

    if (existing.exists && params.overwrite) {
      try {
        await copyPath({
          sourcePath: existing.skillDir,
          destinationPath: backupDir,
          recursive: true,
        });
      } catch (backupErr) {
        await removePath({ path: backupDir, recursive: true, force: true }).catch(() => undefined);
        throw backupErr;
      }

      try {
        await removePath({ path: existing.skillDir, recursive: true, force: true });
        await copyPath({
          sourcePath: stagingDir,
          destinationPath: existing.skillDir,
          recursive: true,
        });
      } catch (promoteErr) {
        let restored = false;
        try {
          await removePath({ path: existing.skillDir, recursive: true, force: true });
          await copyPath({
            sourcePath: backupDir,
            destinationPath: existing.skillDir,
            recursive: true,
          });
          restored = true;
        } catch {
          // Preserve backupDir if restoring back into existing.skillDir fails.
        }
        if (restored) {
          await removePath({ path: backupDir, recursive: true, force: true }).catch(() => undefined);
        }
        throw promoteErr;
      }

      await removePath({ path: backupDir, recursive: true, force: true }).catch(() => undefined);
    } else {
      try {
        await copyPath({
          sourcePath: stagingDir,
          destinationPath: existing.skillDir,
          recursive: true,
        });
      } catch (freshErr) {
        await removePath({ path: existing.skillDir, recursive: true, force: true }).catch(
          () => undefined,
        );
        throw freshErr;
      }
    }
  } finally {
    await removePath({ path: stagingDir, recursive: true, force: true }).catch(() => undefined);
  }

  await writeSkillConfig({ path: existing.skillMdPath, enabled: true }).catch(() => undefined);
  await listSkills({
    ...(params.cwd?.trim() ? { cwds: [params.cwd.trim()] } : {}),
    forceReload: true,
  }).catch(() => undefined);

  return {
    status: "installed",
    skillDir: existing.skillDir,
    skillMdPath: existing.skillMdPath,
    skillName: entry.displayName,
    fileCount: filesToWrite.length,
  };
}

export function installCuratedSkill(params: {
  skillId: string;
  codexHome: string;
  cwd?: string;
  overwrite?: boolean;
}): Promise<CuratedInstallResult> {
  const validSkillId = validateSafeFolderName(params.skillId);
  return installCuratedSkillToFolder({
    skillId: validSkillId,
    targetFolderName: validSkillId,
    codexHome: params.codexHome,
    cwd: params.cwd,
    overwrite: params.overwrite,
  });
}

export async function uninstallUserSkill(params: {
  skillPath: string;
  codexHome: string;
  skillScope?: SkillScope | string;
  cwd?: string;
}): Promise<void> {
  const home = requireCodexHome(params.codexHome);
  const check = isRemovableUserSkillPath(params.skillPath, home);
  let targetSkillDir = check.skillDir;
  let candidateMdPath = params.skillPath.trim();

  if (!check.removable) {
    const verified = await verifyUserSkillRemovable(
      params.skillPath,
      params.skillScope ?? "user",
      home,
    );
    const parsed = verified ? parseRemovableUserSkillTail(params.skillPath, home) : null;
    if (!verified || !parsed) {
      throw new Error(
        "Only user-installed skills under CODEX_HOME/skills can be removed (system, built-in web tools, plugin, and project skills cannot be uninstalled here).",
      );
    }
    targetSkillDir = parsed.candidateSkillDir;
    candidateMdPath = parsed.candidateSkillMdPath;
  }

  await writeSkillConfig({ path: params.skillPath.trim(), enabled: true }).catch(() => undefined);
  if (candidateMdPath !== params.skillPath.trim()) {
    await writeSkillConfig({ path: candidateMdPath, enabled: true }).catch(() => undefined);
  }
  await removePath({ path: targetSkillDir, recursive: true, force: true });
  await listSkills({
    ...(params.cwd?.trim() ? { cwds: [params.cwd.trim()] } : {}),
    forceReload: true,
  }).catch(() => undefined);
}

export async function readCuratedOrInstalledSkillMarkdown(params: {
  curatedId?: string | null;
  installedPath?: string | null;
}): Promise<string> {
  const installedPath = params.installedPath?.trim() ?? "";
  if (installedPath) {
    const res = await readFile({ path: installedPath });
    return new TextDecoder().decode(base64ToBytes(res.dataBase64));
  }

  const curatedId = params.curatedId?.trim() ?? "";
  if (curatedId) {
    const entry = getCuratedEntry(curatedId);
    const archive = await loadCuratedArchive();
    const skillMdBytes = archive[`${entry.id}/SKILL.md`];
    if (!skillMdBytes) {
      throw new Error(`SKILL.md was not found in bundled archive for '${entry.id}'.`);
    }
    return new TextDecoder().decode(skillMdBytes);
  }

  throw new Error("Either curatedId or installedPath is required to read SKILL.md.");
}

function isValidGitHubOwner(owner: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(owner);
}

function isValidGitHubRepo(repo: string): boolean {
  if (!repo || repo === "." || repo === ".." || /^[A-Za-z]:/.test(repo)) {
    return false;
  }
  return /^[A-Za-z0-9._-]+$/.test(repo);
}

function isValidGitRef(ref: string): boolean {
  if (!ref || ref === "." || ref === "..") return false;
  if (ref.startsWith("-") || ref.endsWith(".") || ref.endsWith(".lock")) return false;
  if (ref.includes("..") || ref.includes("@{") || /^[A-Za-z]:/.test(ref)) return false;
  if (/[\u0000-\u001f\u007f\s~^:?*[\\/]/.test(ref)) return false;
  return true;
}

export function parseGitHubSkillSource(rawSource: string): {
  kind: "curated" | "github";
  owner: string;
  repo: string;
  ref: string;
  subpath: string | null;
  curatedId: string | null;
  suggestedName: string;
} {
  if (typeof rawSource !== "string" || rawSource.includes("\0") || CONTROL_CHARS_RE.test(rawSource)) {
    throw new Error("Skill source cannot contain NUL or control characters.");
  }
  const trimmed = rawSource.trim();
  if (!trimmed) {
    throw new Error("Enter a curated skill slug or a GitHub URL.");
  }
  if (trimmed.includes("\\") || trimmed.includes("?") || trimmed.includes("#")) {
    throw new Error("Skill source cannot contain backslashes, query strings, or hash fragments.");
  }

  // Bare curated slug (e.g. "cli-creator") or "skills/.curated/<id>"
  if (!trimmed.includes("://")) {
    if (Object.prototype.hasOwnProperty.call(CURATED_SKILLS_BY_ID, trimmed)) {
      return {
        kind: "curated",
        owner: "openai",
        repo: "skills",
        ref: "main",
        subpath: `skills/.curated/${trimmed}`,
        curatedId: trimmed,
        suggestedName: trimmed,
      };
    }
    const curatedRelMatch = /^skills\/\.curated\/([^/]+)\/?$/.exec(trimmed);
    if (
      curatedRelMatch &&
      Object.prototype.hasOwnProperty.call(CURATED_SKILLS_BY_ID, curatedRelMatch[1])
    ) {
      const id = curatedRelMatch[1];
      return {
        kind: "curated",
        owner: "openai",
        repo: "skills",
        ref: "main",
        subpath: `skills/.curated/${id}`,
        curatedId: id,
        suggestedName: id,
      };
    }
  }

  const protoIdx = trimmed.indexOf("://");
  if (protoIdx === -1) {
    throw new Error("Enter a valid curated skill name or https://github.com/<owner>/<repo> URL.");
  }
  if (trimmed.slice(0, protoIdx).toLowerCase() !== "https") {
    throw new Error("Only https:// GitHub URLs are supported.");
  }

  const afterProtocol = trimmed.slice(protoIdx + 3);
  const pathStartIdx = afterProtocol.indexOf("/");
  if (pathStartIdx !== -1) {
    const rawPathPart = afterProtocol.slice(pathStartIdx + 1).replace(/\/+$/, "");
    if (rawPathPart) {
      const rawSegments = rawPathPart.split("/");
      for (const rawSeg of rawSegments) {
        let dec: string;
        try {
          dec = decodeURIComponent(rawSeg);
        } catch {
          throw new Error("GitHub URL contains malformed percent-encoding.");
        }
        if (
          !dec ||
          dec.trim() !== dec ||
          dec.includes("\0") ||
          CONTROL_CHARS_RE.test(dec) ||
          dec.includes("/") ||
          dec.includes("\\") ||
          dec.includes("?") ||
          dec.includes("#") ||
          dec.includes(":") ||
          dec === "." ||
          dec === ".."
        ) {
          throw new Error("GitHub URL contains an invalid or traversal path segment.");
        }
      }
    }
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    throw new Error("Enter a valid curated skill name or https://github.com/<owner>/<repo> URL.");
  }

  if (parsedUrl.protocol !== "https:") {
    throw new Error("Only https:// GitHub URLs are supported.");
  }
  if (parsedUrl.hostname.toLowerCase() !== "github.com") {
    throw new Error("Only github.com URLs are supported.");
  }
  if (parsedUrl.port) {
    throw new Error("Custom ports are not supported in GitHub URLs.");
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error("GitHub URLs cannot include embedded credentials.");
  }
  if (parsedUrl.search || parsedUrl.hash) {
    throw new Error("GitHub URLs cannot include query strings or hash fragments.");
  }

  const rawPath = parsedUrl.pathname.replace(/^\/+|\/+$/g, "");
  if (!rawPath) {
    throw new Error("GitHub URL must include <owner>/<repo>.");
  }

  const rawSegments = rawPath.split("/");
  const segments: string[] = [];
  for (const rawSeg of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      throw new Error("GitHub URL contains malformed percent-encoding.");
    }
    if (
      !decoded ||
      decoded.trim() !== decoded ||
      decoded.includes("\0") ||
      CONTROL_CHARS_RE.test(decoded) ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("?") ||
      decoded.includes("#") ||
      decoded.includes(":") ||
      decoded === "." ||
      decoded === ".." ||
      /^[A-Za-z]:/.test(decoded)
    ) {
      throw new Error("GitHub URL contains an invalid path segment.");
    }
    segments.push(decoded);
  }

  if (segments.length < 2) {
    throw new Error("GitHub URL must include both repository owner and name.");
  }

  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, "");
  if (!isValidGitHubOwner(owner) || !isValidGitHubRepo(repo)) {
    throw new Error("GitHub URL contains an invalid repository owner or name.");
  }

  let ref = "HEAD";
  let subpath: string | null = null;

  if (segments.length > 2) {
    const mode = segments[2];
    if (mode !== "tree" && mode !== "blob") {
      throw new Error(
        "Unsupported GitHub URL path. Use a repository URL, /tree/<ref>/..., or /blob/<ref>/.../SKILL.md.",
      );
    }
    if (segments.length < 4) {
      throw new Error(`GitHub URL is missing branch or ref after /${mode}/.`);
    }
    ref = segments[3];
    if (!isValidGitRef(ref)) {
      throw new Error("GitHub URL contains an invalid branch, tag, or commit ref.");
    }

    let rest = segments.slice(4);
    if (mode === "blob") {
      if (rest.length === 0 || rest[rest.length - 1] !== "SKILL.md") {
        throw new Error(
          "GitHub /blob/ URLs must point to SKILL.md (or use a /tree/ directory URL).",
        );
      }
      rest = rest.slice(0, -1);
    }

    if (rest.length > 0) {
      const joinedSubpath = rest.join("/");
      validateRelativeEntry(joinedSubpath);
      subpath = joinedSubpath;
    }
  }

  const rawSuggestedName = subpath
    ? subpath.split("/")[subpath.split("/").length - 1]
    : repo;
  const suggestedName = validateSafeFolderName(rawSuggestedName);

  if (
    owner.toLowerCase() === "openai" &&
    repo.toLowerCase() === "skills" &&
    ref === "main" &&
    subpath !== null
  ) {
    const curatedMatch = /^skills\/\.curated\/([^/]+)$/.exec(subpath);
    if (
      curatedMatch &&
      Object.prototype.hasOwnProperty.call(CURATED_SKILLS_BY_ID, curatedMatch[1])
    ) {
      const curatedId = curatedMatch[1];
      return {
        kind: "curated",
        owner: "openai",
        repo: "skills",
        ref: "main",
        subpath: `skills/.curated/${curatedId}`,
        curatedId,
        suggestedName: curatedId,
      };
    }
  }

  return {
    kind: "github",
    owner,
    repo,
    ref,
    subpath,
    curatedId: null,
    suggestedName,
  };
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

function shouldFallbackToPython(res: CommandExecResponse): boolean {
  if (res.exitCode === 0) return false;
  if (res.exitCode === 127) return true;
  if (res.stderr.includes("GitHub repository") || res.stderr.includes("(HTTP 404)")) {
    return false;
  }
  return /not found|no such file|is not recognized/i.test(res.stderr);
}

const GITHUB_SKILL_INSTALL_PY = `
import io
import json
import os
import re
import shutil
import stat
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import zipfile

MAX_ARCHIVE_BYTES = 50 * 1024 * 1024
MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024
MAX_FILES = 5000
CONTROL_RE = re.compile(r"[\\x00-\\x1f\\x7f]")
DRIVE_RE = re.compile(r"^[A-Za-z]:")
WINDOWS_RESERVED_RE = re.compile(
    r"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\\.|$)",
    re.IGNORECASE,
)


def fail(msg):
    sys.stderr.write(msg + "\\n")
    sys.exit(1)


class HttpsOnlyRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urllib.parse.urljoin(req.full_url, newurl)
        parsed_target = urllib.parse.urlsplit(target)
        if (
            not target.lower().startswith("https://")
            or parsed_target.scheme.lower() != "https"
            or not parsed_target.netloc
        ):
            if fp is not None:
                try:
                    fp.close()
                except Exception:
                    pass
            raise urllib.error.URLError(
                f"Refusing non-HTTPS redirect while downloading repository archive: {target}"
            )
        return super().redirect_request(req, fp, code, msg, headers, target)


def validate_segments(rel):
    if not rel or CONTROL_RE.search(rel):
        fail(f"Unsafe archive entry path: {rel!r}")
    if rel.startswith("/") or rel.startswith("\\\\") or "\\\\" in rel or ":" in rel or DRIVE_RE.match(rel):
        fail(f"Unsafe archive entry path: {rel!r}")
    parts = rel.split("/")
    for part in parts:
        if (
            not part
            or part.strip() != part
            or part in (".", "..")
            or ":" in part
            or DRIVE_RE.match(part)
            or WINDOWS_RESERVED_RE.match(part)
        ):
            fail(f"Unsafe archive entry path: {rel!r}")
    return parts


def parse_skill_name(md_bytes, fallback):
    try:
        text = md_bytes.decode("utf-8", errors="replace")
    except Exception:
        return fallback
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return fallback
    for line in lines[1:]:
        s = line.strip()
        if s == "---":
            break
        if len(line) == len(line.lstrip(" ")) and ":" in s:
            k, v = s.split(":", 1)
            if k.strip() == "name":
                val = v.strip()
                if len(val) >= 2 and ((val[0] == '"' and val[-1] == '"') or (val[0] == "'" and val[-1] == "'")):
                    val = val[1:-1]
                return val.strip() or fallback
    return fallback


def main():
    if len(sys.argv) not in (4, 5):
        fail("Expected 3 or 4 arguments: zip_url, subpath, dest_dir[, overwrite]")
    zip_url, raw_subpath, dest_dir = sys.argv[1], sys.argv[2], sys.argv[3]
    raw_overwrite = sys.argv[4].strip().lower() if len(sys.argv) >= 5 else "0"
    overwrite = raw_overwrite in ("1", "true", "yes")

    parsed = urllib.parse.urlsplit(zip_url)
    if parsed.scheme != "https" or parsed.netloc.lower() != "codeload.github.com":
        fail("Only https://codeload.github.com URLs are allowed.")
    if not dest_dir or not dest_dir.strip():
        fail("Destination directory is required.")

    dest_dir_abs = os.path.abspath(dest_dir)
    dest_name = os.path.basename(os.path.normpath(dest_dir_abs))
    if not dest_name or dest_name in (".", "..") or ":" in dest_name or WINDOWS_RESERVED_RE.match(dest_name):
        fail(f"Unsafe destination folder name: {dest_name!r}")

    skills_parent = os.path.dirname(dest_dir_abs)
    if not skills_parent:
        fail("Destination parent directory is required.")

    if (os.path.lexists(dest_dir_abs) or os.path.exists(dest_dir_abs)) and not overwrite:
        fail(f"Destination already exists: {dest_dir_abs}")

    os.makedirs(skills_parent, exist_ok=True)
    urllib.request.install_opener(urllib.request.build_opener(HttpsOnlyRedirectHandler()))

    req = urllib.request.Request(zip_url, headers={"User-Agent": "codex-desktop-skills/1.0"})
    buf = io.BytesIO()
    total_read = 0
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            if not resp.geturl().lower().startswith("https://"):
                fail("Refusing non-HTTPS redirect while downloading repository archive.")
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                total_read += len(chunk)
                if total_read > MAX_ARCHIVE_BYTES:
                    fail("GitHub archive exceeds the 50 MB size limit.")
                buf.write(chunk)
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            fail("GitHub repository, branch, or ref was not found (HTTP 404).")
        fail(f"Failed to download GitHub archive (HTTP {exc.code}).")
    except Exception as exc:
        fail(f"Failed to download GitHub archive: {exc}")

    buf.seek(0)
    sub = raw_subpath.strip("/")
    selected = []
    total_declared = 0
    skill_md_bytes = None
    top_dir = None

    staged_dir = tempfile.mkdtemp(dir=skills_parent, prefix=".tmp-skill-")
    backup_container = None
    backup_path = None
    try:
        try:
            with zipfile.ZipFile(buf, "r") as zf:
                for info in zf.infolist():
                    raw_name = info.filename
                    if not raw_name:
                        continue
                    is_dir_entry = raw_name.endswith("/") or info.is_dir()
                    clean_name = raw_name.rstrip("/")
                    if not clean_name:
                        continue
                    parts = validate_segments(clean_name)
                    if top_dir is None:
                        top_dir = parts[0]
                    elif parts[0] != top_dir:
                        fail("Unexpected archive structure (multiple root directories).")
                    if is_dir_entry:
                        continue
                    mode = info.external_attr >> 16
                    if mode != 0:
                        fmt = stat.S_IFMT(mode)
                        if stat.S_ISLNK(mode) or (fmt != 0 and not stat.S_ISREG(mode)):
                            continue
                    if len(parts) < 2:
                        continue
                    repo_rel = "/".join(parts[1:])
                    if sub:
                        prefix = sub + "/"
                        if not repo_rel.startswith(prefix):
                            continue
                        rel = repo_rel[len(prefix):]
                    else:
                        rel = repo_rel
                    if not rel:
                        continue
                    rel_parts = validate_segments(rel)
                    if info.file_size < 0:
                        fail("Invalid negative file size in archive.")
                    total_declared += info.file_size
                    if total_declared > MAX_UNCOMPRESSED_BYTES:
                        fail("Extracted skill exceeds the 100 MB size limit.")
                    if len(selected) >= MAX_FILES:
                        fail("Skill contains too many files (limit 5000).")
                    selected.append((rel, rel_parts, info))

                if not any(rel == "SKILL.md" for rel, _, _ in selected):
                    if sub:
                        fail(f"No SKILL.md found in '{sub}' of this repository.")
                    fail("No SKILL.md found at repository root. Paste a /tree/<ref>/<skill-dir> URL if the skill is in a subdirectory.")

                staged_real = os.path.realpath(staged_dir)
                actual_written = 0
                for rel, rel_parts, info in selected:
                    target = os.path.realpath(os.path.join(staged_real, *rel_parts))
                    if os.path.commonpath([staged_real, target]) != staged_real or target == staged_real:
                        fail(f"Zip-slip boundary violation for {rel!r}")
                    os.makedirs(os.path.dirname(target), exist_ok=True)
                    chunks = []
                    with zf.open(info, "r") as entry_f:
                        while True:
                            chunk = entry_f.read(65536)
                            if not chunk:
                                break
                            actual_written += len(chunk)
                            if actual_written > MAX_UNCOMPRESSED_BYTES:
                                fail("Extracted skill exceeds the 100 MB size limit.")
                            chunks.append(chunk)
                    data = b"".join(chunks)
                    if rel == "SKILL.md":
                        skill_md_bytes = data
                    with open(target, "wb") as out_f:
                        out_f.write(data)
        except zipfile.BadZipFile:
            fail("Downloaded file is not a valid ZIP archive.")

        if not os.path.isfile(os.path.join(staged_dir, "SKILL.md")):
            fail("Staged skill archive did not produce SKILL.md.")

        dest_exists = os.path.lexists(dest_dir_abs) or os.path.exists(dest_dir_abs)
        if dest_exists:
            if not overwrite:
                fail(f"Destination already exists: {dest_dir_abs}")
            backup_container = tempfile.mkdtemp(dir=skills_parent, prefix=".backup-skill-")
            backup_path = os.path.join(backup_container, "prev")
            os.replace(dest_dir_abs, backup_path)

        try:
            os.replace(staged_dir, dest_dir_abs)
            staged_dir = None
        except Exception as exc:
            if backup_path and os.path.lexists(backup_path):
                try:
                    if os.path.lexists(dest_dir_abs):
                        if os.path.isdir(dest_dir_abs) and not os.path.islink(dest_dir_abs):
                            shutil.rmtree(dest_dir_abs)
                        else:
                            os.unlink(dest_dir_abs)
                    os.replace(backup_path, dest_dir_abs)
                    backup_path = None
                except Exception:
                    pass
            fail(f"Failed to finalize skill directory: {exc}")
    finally:
        if staged_dir and os.path.lexists(staged_dir):
            shutil.rmtree(staged_dir, ignore_errors=True)
        if backup_container and os.path.lexists(backup_container):
            if staged_dir is None or not backup_path or not os.path.lexists(backup_path):
                shutil.rmtree(backup_container, ignore_errors=True)

    fallback_name = os.path.basename(os.path.normpath(dest_dir_abs))
    skill_name = parse_skill_name(skill_md_bytes or b"", fallback_name)
    sys.stdout.write(json.dumps({"fileCount": len(selected), "skillName": skill_name}))


if __name__ == "__main__":
    main()
`.trim();

function parseInstallScriptOutput(
  stdout: string,
  fallbackName: string,
): { skillName: string; fileCount?: number } {
  const trimmed = stdout.trim();
  if (!trimmed) return { skillName: fallbackName };
  try {
    const parsed = JSON.parse(trimmed) as { skillName?: unknown; fileCount?: unknown };
    const skillName =
      typeof parsed.skillName === "string" && parsed.skillName.trim()
        ? parsed.skillName.trim()
        : fallbackName;
    const fileCount =
      typeof parsed.fileCount === "number" && Number.isFinite(parsed.fileCount)
        ? parsed.fileCount
        : undefined;
    return fileCount !== undefined ? { skillName, fileCount } : { skillName };
  } catch {
    return { skillName: fallbackName };
  }
}

export async function installSkillFromGitHub(params: {
  source: string;
  customName?: string;
  codexHome: string;
  cwd?: string;
  overwrite?: boolean;
}): Promise<CuratedInstallResult> {
  const home = requireCodexHome(params.codexHome);
  const parsed = parseGitHubSkillSource(params.source);
  const targetFolderName = validateSafeFolderName(
    params.customName?.trim() ? params.customName.trim() : parsed.suggestedName,
  );
  if (NON_REMOVABLE_USER_SKILL_DIRS.has(targetFolderName.toLowerCase())) {
    throw new Error(`Cannot install skill into reserved directory '${targetFolderName}'.`);
  }

  if (parsed.kind === "curated" && parsed.curatedId) {
    if (!params.customName?.trim() || targetFolderName === parsed.curatedId) {
      return installCuratedSkill({
        skillId: parsed.curatedId,
        codexHome: home,
        cwd: params.cwd,
        overwrite: params.overwrite,
      });
    }
    return installCuratedSkillToFolder({
      skillId: parsed.curatedId,
      targetFolderName,
      codexHome: home,
      cwd: params.cwd,
      overwrite: params.overwrite,
    });
  }

  const existing = await checkUserSkillExists(targetFolderName, home);
  if (existing.exists && !params.overwrite) {
    return {
      status: "exists",
      skillDir: existing.skillDir,
      skillMdPath: existing.skillMdPath,
      skillName: targetFolderName,
    };
  }

  const skillsRoot = resolveUserSkillsRoot(home);
  await createDirectory({ path: skillsRoot, recursive: true });

  const zipUrl = `https://codeload.github.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/zip/${encodeURIComponent(parsed.ref)}`;
  const overwriteFlag = params.overwrite ? "1" : "0";
  const execParams = {
    cwd: skillsRoot,
    env: { PYTHONDONTWRITEBYTECODE: "1" },
    timeoutMs: 45_000,
    sandboxPolicy: {
      type: "workspaceWrite" as const,
      writableRoots: [skillsRoot],
      networkAccess: true,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  };

  const runWithInterpreter = (pythonBin: "python3" | "python") =>
    execCommand({
      ...execParams,
      command: [
        pythonBin,
        "-B",
        "-c",
        GITHUB_SKILL_INSTALL_PY,
        zipUrl,
        parsed.subpath ?? "",
        existing.skillDir,
        overwriteFlag,
      ],
    });

  let res: CommandExecResponse;
  try {
    res = await runWithInterpreter("python3");
    if (shouldFallbackToPython(res)) {
      res = await runWithInterpreter("python");
    }
  } catch (err) {
    const detail = extractErrorMessage(err);
    if (!looksLikeMissingPython(detail)) {
      throw err;
    }
    res = await runWithInterpreter("python");
  }

  if (res.exitCode !== 0) {
    const errText =
      res.stderr.trim() ||
      res.stdout.trim() ||
      `GitHub skill installation failed with exit code ${res.exitCode}.`;
    throw new Error(errText);
  }

  const { skillName, fileCount } = parseInstallScriptOutput(res.stdout, targetFolderName);

  await writeSkillConfig({ path: existing.skillMdPath, enabled: true }).catch(() => undefined);
  await listSkills({
    ...(params.cwd?.trim() ? { cwds: [params.cwd.trim()] } : {}),
    forceReload: true,
  }).catch(() => undefined);

  return {
    status: "installed",
    skillDir: existing.skillDir,
    skillMdPath: existing.skillMdPath,
    skillName,
    ...(fileCount !== undefined ? { fileCount } : {}),
  };
}
