import { invoke } from "@tauri-apps/api/core";
import { rpcRequest } from "../rpc";
import type { FsReadFileParams } from "../protocol/v2/FsReadFileParams";
import type { FsReadFileResponse } from "../protocol/v2/FsReadFileResponse";
import type { FuzzyFileSearchParams } from "../protocol/FuzzyFileSearchParams";
import type { FuzzyFileSearchResponse } from "../protocol/FuzzyFileSearchResponse";

/**
 * Read a file from the host filesystem.
 *
 * `params.path` is an `AbsolutePathBuf`, i.e. a plain string that is
 * guaranteed absolute and normalized by the engine. The response carries the
 * file contents base64-encoded in `dataBase64`.
 */
export function readFile(params: FsReadFileParams): Promise<FsReadFileResponse> {
  return rpcRequest<FsReadFileResponse>("fs/readFile", params);
}

/**
 * Hands a workspace file to the OS default handler. Used by the split-view
 * file browser, which lists real files but has no editor of its own.
 */
export function openPath(path: string, root?: string | null): Promise<void> {
  const args: Record<string, unknown> = { path };
  if (typeof root === "string") {
    const trimmed = root.trim();
    if (!trimmed) {
      return Promise.reject(new Error("workspace root cannot be empty"));
    }
    args.root = trimmed;
  }
  return invoke("open_path", args);
}

/**
 * Run a one-shot fuzzy file search across the given roots.
 *
 * Pass a `cancellationToken` to cancel a previous search that used the same
 * token; an empty `query` short-circuits to no matches. Results come back as
 * `response.files`, where each entry's `path` is relative to its `root`.
 */
export function fuzzyFileSearch(
  params: FuzzyFileSearchParams,
): Promise<FuzzyFileSearchResponse> {
  return rpcRequest<FuzzyFileSearchResponse>("fuzzyFileSearch", params);
}

function isAbsolutePath(path: string): boolean {
  if (path.startsWith("/") || path.startsWith("\\\\")) return true;
  if (path.length >= 3) {
    const code = path.charCodeAt(0);
    const isLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (isLetter && path.charAt(1) === ":" && (path.charAt(2) === "/" || path.charAt(2) === "\\")) {
      return true;
    }
  }
  return false;
}

/**
 * Extract usable candidate paths from a fuzzy search response.
 *
 * The engine reports each match's `path` relative to the search `root`, so
 * the two are joined here; paths that already look absolute are left alone.
 * Malformed input never throws: a missing response, a non-array `files`
 * value, null entries, or non-string/empty fields are skipped, and duplicate
 * joined paths are collapsed while preserving result order.
 */
export function fuzzyPaths(
  response: FuzzyFileSearchResponse | null | undefined,
): string[] {
  if (!response) return [];
  const files: unknown = response.files;
  if (!Array.isArray(files)) return [];

  const seen = new Set<string>();
  const paths: string[] = [];

  for (const entry of files as unknown[]) {
    if (typeof entry !== "object" || entry === null) continue;
    const { root, path } = entry as { root?: unknown; path?: unknown };
    if (typeof path !== "string" || path.length === 0) continue;

    let candidate = path;
    if (!isAbsolutePath(path)) {
      if (typeof root !== "string" || root.length === 0) continue;
      const separator = root.includes("\\") && !root.includes("/") ? "\\" : "/";
      const trimmedRoot = root.endsWith("/") || root.endsWith("\\") ? root.slice(0, -1) : root;
      candidate = `${trimmedRoot}${separator}${path}`;
    }

    if (seen.has(candidate)) continue;
    seen.add(candidate);
    paths.push(candidate);
  }

  return paths;
}
