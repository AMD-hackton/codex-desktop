import type { PythonRuntimeStatus } from "../api/pythonRuntime";
import { normalizePathForEquality } from "../api/worktrees";
import { decodeFileUrl, extractDocumentPathsFromMarkdown } from "../format/documentFiles";
import type { EngineInfo, ThreadMeta, UiItem } from "../../store/appStore";
import type { PanelEntry } from "../../components/panels/RightPanel";

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const uaDataPlatform = (
    navigator as Navigator & { userAgentData?: { platform?: string } }
  ).userAgentData?.platform;
  const platform = uaDataPlatform || navigator.platform;
  if (platform) return /mac/i.test(platform);
  return /Macintosh|Mac OS/i.test(navigator.userAgent);
}

export function findClosestHistoryIndex(
  stack: string[],
  targetId: string,
  preferredIndex: number,
): number {
  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i < stack.length; i += 1) {
    if (stack[i] !== targetId) continue;
    const distance =
      preferredIndex >= 0 ? Math.abs(i - preferredIndex) : stack.length - 1 - i;
    if (distance < bestDistance || (distance === bestDistance && i > bestIndex)) {
      bestDistance = distance;
      bestIndex = i;
    }
  }
  return bestIndex;
}

export function normalizeHostPath(raw: string): string {
  if (/^\\\\\?\\unc\\/i.test(raw)) {
    return `\\\\${raw.slice(8)}`;
  }
  if (/^\\\\\?\\[A-Za-z]:\\/.test(raw)) {
    return raw.slice(4);
  }
  return raw;
}

export function engineInfo(
  init: unknown,
  pythonRuntime?: PythonRuntimeStatus | null,
): EngineInfo | null {
  if (!init || typeof init !== "object") return null;
  const record = init as Record<string, unknown>;
  const text = (value: unknown): string =>
    typeof value === "string" && value ? value : "unknown";
  return {
    userAgent: text(record.userAgent),
    codexHome: normalizeHostPath(text(record.codexHome)),
    platformOs: text(record.platformOs),
    platformFamily: text(record.platformFamily),
    pythonRuntime: pythonRuntime ?? null,
  };
}

export function metaOf(result: {
  model?: string;
  reasoningEffort?: string | null;
  activePermissionProfile?: { id?: string } | null;
}): ThreadMeta {
  return {
    model: result?.model,
    effort: result?.reasoningEffort ?? null,
    permissionProfile: result?.activePermissionProfile?.id ?? null,
  };
}

export function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : path;
}

export function dirname(path: string): string {
  const normalized = path.replace(/[\\/]+$/, "");
  const index = Math.max(normalized.lastIndexOf("\\"), normalized.lastIndexOf("/"));
  return index > 0 ? normalized.slice(0, index) : "";
}

export function isSameOrSubpath(
  candidate: string | null | undefined,
  root: string,
): boolean {
  if (typeof candidate !== "string") return false;
  const normR = normalizePathForEquality(root);
  if (!normR) return false;
  const normC = normalizePathForEquality(candidate);
  if (!normC) return false;
  const prefix = normR.endsWith("/") ? normR : `${normR}/`;
  return normC === normR || normC.startsWith(prefix);
}

export function rebaseFilePath(
  candidate: string,
  oldPath: string,
  newPath: string,
): string | null {
  const normOld = normalizePathForEquality(oldPath);
  const normCandidate = normalizePathForEquality(candidate);
  if (!normOld || !normCandidate) return null;
  if (normCandidate === normOld) return newPath;
  const prefix = normOld.endsWith("/") ? normOld : `${normOld}/`;
  if (!normCandidate.startsWith(prefix)) return null;

  const trimmedOld = oldPath.replace(/[\\/]+$/, "");
  const trimmedNew = newPath.replace(/[\\/]+$/, "");
  const sep = trimmedNew.includes("\\") && !trimmedNew.includes("/") ? "\\" : "/";
  const cleanCandidate = candidate.replace(/[\\/]+$/, "");
  const oldSlash = trimmedOld.replace(/\\/g, "/");
  const candSlash = cleanCandidate.replace(/\\/g, "/");
  const rel = candSlash.toLowerCase().startsWith(`${oldSlash.toLowerCase()}/`)
    ? cleanCandidate.slice(trimmedOld.length + 1)
    : normCandidate.slice(prefix.length);
  if (!rel) return trimmedNew;
  const normalizedRel = sep === "\\" ? rel.replace(/\//g, "\\") : rel.replace(/\\/g, "/");
  return `${trimmedNew}${sep}${normalizedRel}`;
}

export type SourcePanelEntry = PanelEntry & {
  /** Validated http(s) URL, when the search item references a web page. */
  url?: string;
};

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".avif",
  ".svg",
  ".ico",
]);

const IMAGE_EXT_SOURCE = "png|jpe?g|gif|webp|bmp|avif|svg|ico";
const NON_FILE_SCHEME_RE = /^(?!file:\/\/)[a-zA-Z][a-zA-Z0-9+.-]+:/;
const NON_FILE_URL_RE = /\b(?!file:\/\/)[a-zA-Z][a-zA-Z0-9+.-]+:(?:\/\/)?(?:[^\s<>"'`()\[\]{}]+|\([^\s<>"'`()\[\]{}]*\))+/gi;
const BARE_IMAGE_PATH_RE = new RegExp(
  `(?:file:\\/\\/[^\\s<>"'()\\[\\]\`]+|[A-Za-z]:[\\\\/][^\\s<>"'()\\[\\]\`]+|\\.{0,2}\\/[^\\s<>"'()\\[\\]\`]+|[^\\s<>"'()\\[\\]\`:]+[\\\\/][^\\s<>"'()\\[\\]\`]+)\\.(?:${IMAGE_EXT_SOURCE})(?=$|[\\s,;:)\\]}>'"!?\`]|\\.(?:$|[\\s,;:)\\]}>'"!?\`]))`,
  "gi",
);

function isImagePath(path: string): boolean {
  const clean = path.split(/[?#]/, 1)[0].trim().toLowerCase();
  const name = basename(clean);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return false;
  return IMAGE_EXTENSIONS.has(name.slice(dot));
}

function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const kept: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (fenceChar === null) {
      const open = line.match(/^\s*(`{3,})[^`\n]*$/) ?? line.match(/^\s*(~{3,})/);
      if (open) {
        fenceChar = open[1][0] as "`" | "~";
        fenceLen = open[1].length;
        continue;
      }
      kept.push(line);
      continue;
    }
    const closePattern = fenceChar === "`" ? /^\s*(`{3,})\s*$/ : /^\s*(~{3,})\s*$/;
    const close = line.match(closePattern);
    if (close && close[1].length >= fenceLen) {
      fenceChar = null;
      fenceLen = 0;
    }
  }
  return kept.join("\n");
}

function normalizeLocalImageCandidate(raw: string): string | null {
  let candidate = raw.trim();
  if (!candidate) return null;
  if (candidate.startsWith("<") && candidate.endsWith(">")) {
    candidate = candidate.slice(1, -1).trim();
  }
  if (/^file:\/\//i.test(candidate)) {
    const decoded = decodeFileUrl(candidate);
    if (!decoded) return null;
    candidate = decoded;
  } else {
    if (NON_FILE_SCHEME_RE.test(candidate) && !/^[A-Za-z]:[\\/]/.test(candidate)) return null;
    candidate = candidate.split(/[?#]/, 1)[0].trim();
  }
  if (!candidate || /[\u0000-\u001f\u007f-\u009f]/.test(candidate)) return null;
  if (/^(?:\/\/|\\\\|\/\\)/.test(candidate)) return null;
  if (!/[\\/]/.test(candidate)) return null;
  if (!isImagePath(candidate)) return null;
  return candidate;
}

function extractImagePathsFromMarkdown(markdown: string): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const path = normalizeLocalImageCandidate(raw);
    if (!path || seen.has(path)) return;
    seen.add(path);
    results.push(path);
  };

  let text = stripFencedCodeBlocks(markdown);
  text = text.replace(/\]\(((?:[^()\r\n]+|\([^()\r\n]*\))+)\)/g, (_match, rawTarget: string) => {
    const target = rawTarget.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "");
    add(target);
    return " ";
  });
  text = text.replace(NON_FILE_URL_RE, " ");
  text = text.replace(/`([^`\r\n]+)`/g, (_match, code: string) => {
    add(code);
    return " ";
  });
  for (const match of text.matchAll(BARE_IMAGE_PATH_RE)) {
    add(match[0]);
  }
  return results;
}

function parseHttpUrl(value: unknown): { url: string; hostname: string } | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    const hostname = parsed.hostname.replace(/^www\./i, "");
    return { url: trimmed, hostname: hostname || parsed.hostname };
  } catch {
    return null;
  }
}

function sourceUrlOf(item: UiItem): { url: string; hostname: string } | null {
  const raw = item.raw;
  if (!raw || typeof raw !== "object") return null;
  const direct = parseHttpUrl(raw.url);
  if (direct) return direct;

  const action = raw.action;
  if (action && typeof action === "object") {
    const record = action as Record<string, unknown>;
    const actionUrl = parseHttpUrl(record.url) ?? parseHttpUrl(record.query);
    if (actionUrl) return actionUrl;
    if (Array.isArray(record.queries)) {
      for (const entry of record.queries) {
        const parsed = parseHttpUrl(entry);
        if (parsed) return parsed;
      }
    }
  }

  const queryUrl = parseHttpUrl(raw.query);
  if (queryUrl) return queryUrl;

  if (Array.isArray(raw.results)) {
    for (const entry of raw.results) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      const parsed =
        parseHttpUrl(record.url) ?? parseHttpUrl(record.href) ?? parseHttpUrl(record.link);
      if (parsed) return parsed;
    }
  }
  return null;
}

/** Files the agent wrote, newest last, deduplicated by path. */
export function outputsOf(items: UiItem[]): PanelEntry[] {
  const seen = new Map<string, PanelEntry>();
  for (const item of items) {
    if (item.type === "fileChange") {
      const changes = item.raw?.changes;
      if (!Array.isArray(changes)) continue;
      for (const change of changes) {
        if (change?.kind?.type === "delete") continue;
        const movePath =
          change?.kind?.type === "update" && typeof change.kind.move_path === "string"
            ? change.kind.move_path.trim()
            : "";
        const rawPath = typeof change?.path === "string" ? change.path.trim() : "";
        const path = movePath || rawPath;
        if (!path || seen.has(path)) continue;
        seen.set(path, {
          id: `out:${path}`,
          title: basename(path),
          detail: dirname(path),
          path,
          kind: isImagePath(path) ? "image" : "file",
        });
      }
      continue;
    }
    if (item.type === "imageGeneration") {
      const savedPath = typeof item.raw?.savedPath === "string" ? item.raw.savedPath.trim() : "";
      if (!savedPath || seen.has(savedPath)) continue;
      seen.set(savedPath, {
        id: `out:${savedPath}`,
        title: basename(savedPath),
        detail: dirname(savedPath),
        path: savedPath,
        kind: "image",
      });
      continue;
    }
    if (item.type === "agentMessage") {
      const text =
        typeof item.agentText === "string" && item.agentText
          ? item.agentText
          : typeof item.raw?.text === "string"
            ? item.raw.text
            : "";
      if (!text) continue;
      for (const doc of extractDocumentPathsFromMarkdown(text)) {
        if (!doc.path || seen.has(doc.path)) continue;
        seen.set(doc.path, {
          id: `out:${doc.path}`,
          title: doc.fileName || basename(doc.path),
          detail: doc.directory || dirname(doc.path),
          path: doc.path,
          kind: isImagePath(doc.path) ? "image" : "file",
        });
      }
      for (const imagePath of extractImagePathsFromMarkdown(text)) {
        if (seen.has(imagePath)) continue;
        seen.set(imagePath, {
          id: `out:${imagePath}`,
          title: basename(imagePath),
          detail: dirname(imagePath),
          path: imagePath,
          kind: "image",
        });
      }
    }
  }
  return [...seen.values()];
}

/** The search text a `webSearch` item actually carries, whichever shape it used. */
export function searchTextOf(item: UiItem): string {
  const raw = item.raw;
  const direct = typeof raw?.query === "string" ? raw.query.trim() : "";
  if (direct) return direct;

  const action = raw?.action;
  if (!action || typeof action !== "object") return "";
  const record = action as Record<string, unknown>;
  for (const key of ["query", "url", "pattern"] as const) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const queries = record.queries;
  if (Array.isArray(queries)) {
    for (const entry of queries) {
      if (typeof entry === "string" && entry.trim()) return entry.trim();
    }
  }
  return "";
}

/** Pages and searches the agent looked at, deduplicated by text. */
export function sourcesOf(items: UiItem[]): SourcePanelEntry[] {
  const seen = new Map<string, SourcePanelEntry>();
  for (const item of items) {
    if (item.type !== "webSearch") continue;
    const urlInfo = sourceUrlOf(item);
    const query = searchTextOf(item) || urlInfo?.url || "";
    if (!query) continue;
    const key = query.toLowerCase();
    const existing = seen.get(key);
    if (existing) {
      if (!existing.url && urlInfo) {
        seen.set(key, {
          ...existing,
          detail: urlInfo.hostname,
          url: urlInfo.url,
        });
      }
      continue;
    }
    seen.set(key, {
      id: `src:${key}`,
      title: query,
      detail: urlInfo ? urlInfo.hostname : "Web search",
      kind: "web",
      ...(urlInfo ? { url: urlInfo.url } : {}),
    });
  }
  return [...seen.values()].reverse();
}
