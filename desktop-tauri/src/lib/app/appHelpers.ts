import type { PythonRuntimeStatus } from "../api/pythonRuntime";
import { normalizePathForEquality } from "../api/worktrees";
import { extractDocumentPathsFromMarkdown } from "../format/documentFiles";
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
          kind: "file",
        });
      }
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
          kind: "file",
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
export function sourcesOf(items: UiItem[]): PanelEntry[] {
  const seen = new Map<string, PanelEntry>();
  for (const item of items) {
    if (item.type !== "webSearch") continue;
    const query = searchTextOf(item);
    if (!query) continue;
    const key = query.toLowerCase();
    if (seen.has(key)) continue;
    seen.set(key, { id: `src:${key}`, title: query, detail: "Web search", kind: "web" });
  }
  return [...seen.values()].reverse();
}
