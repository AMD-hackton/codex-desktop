import { invoke } from "@tauri-apps/api/core";
import { rpcRequest } from "../rpc";
import type { CommandExecParams } from "../protocol/v2/CommandExecParams";
import type { CommandExecResponse } from "../protocol/v2/CommandExecResponse";
import type { FsCreateDirectoryParams } from "../protocol/v2/FsCreateDirectoryParams";
import type { FsCreateDirectoryResponse } from "../protocol/v2/FsCreateDirectoryResponse";
import type { FsGetMetadataParams } from "../protocol/v2/FsGetMetadataParams";
import type { FsGetMetadataResponse } from "../protocol/v2/FsGetMetadataResponse";
import type { FsReadDirectoryParams } from "../protocol/v2/FsReadDirectoryParams";
import type { FsReadDirectoryResponse } from "../protocol/v2/FsReadDirectoryResponse";
import type { FsReadFileParams } from "../protocol/v2/FsReadFileParams";
import type { FsReadFileResponse } from "../protocol/v2/FsReadFileResponse";
import type { FsRemoveParams } from "../protocol/v2/FsRemoveParams";
import type { FsRemoveResponse } from "../protocol/v2/FsRemoveResponse";
import type { FsWriteFileParams } from "../protocol/v2/FsWriteFileParams";
import type { FsWriteFileResponse } from "../protocol/v2/FsWriteFileResponse";
import type { FuzzyFileSearchParams } from "../protocol/FuzzyFileSearchParams";
import type { FuzzyFileSearchResponse } from "../protocol/FuzzyFileSearchResponse";

const UTF8_CHUNK_SIZE = 0x8000;

/**
 * Encode a UTF-8 string into standard base64 in 32 KiB byte slices so large
 * payloads never trigger call-stack overflow or non-ASCII `btoa` errors.
 */
export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += UTF8_CHUNK_SIZE) {
    const slice = bytes.subarray(offset, offset + UTF8_CHUNK_SIZE);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Decode a base64 string into bytes without call-stack spread overflow.
 */
export function base64ToBytes(base64: string): Uint8Array {
  const cleaned = base64.replace(/\s+/g, "");
  if (cleaned.length === 0) return new Uint8Array(0);
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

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
 * List direct child entries for an absolute directory path on the host filesystem.
 */
export function readDirectory(params: FsReadDirectoryParams): Promise<FsReadDirectoryResponse> {
  return rpcRequest<FsReadDirectoryResponse>("fs/readDirectory", params);
}

/**
 * Write raw base64-encoded bytes to an absolute path on the host filesystem.
 */
export function writeFile(params: FsWriteFileParams): Promise<FsWriteFileResponse> {
  return rpcRequest<FsWriteFileResponse>("fs/writeFile", params);
}

/**
 * Write a UTF-8 text file to an absolute path on the host filesystem.
 */
export function writeTextFile(path: string, content: string): Promise<FsWriteFileResponse> {
  return writeFile({ path, dataBase64: utf8ToBase64(content) });
}

/**
 * Create a directory on the host filesystem (creating parents by default).
 */
export function createDirectory(
  params: FsCreateDirectoryParams,
): Promise<FsCreateDirectoryResponse> {
  return rpcRequest<FsCreateDirectoryResponse>("fs/createDirectory", params);
}

/**
 * Read filesystem metadata for an absolute path on the host filesystem.
 */
export function getMetadata(params: FsGetMetadataParams): Promise<FsGetMetadataResponse> {
  return rpcRequest<FsGetMetadataResponse>("fs/getMetadata", params);
}

/**
 * Remove a file or directory tree from the host filesystem.
 */
export function removePath(params: FsRemoveParams): Promise<FsRemoveResponse> {
  return rpcRequest<FsRemoveResponse>("fs/remove", params);
}

/**
 * Execute a standalone command on the host via the `command/exec` RPC.
 */
export function execCommand(params: CommandExecParams): Promise<CommandExecResponse> {
  return rpcRequest<CommandExecResponse>("command/exec", params);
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
