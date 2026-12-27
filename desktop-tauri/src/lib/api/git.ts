import type { GitDiffToRemoteResponse } from "../protocol/GitDiffToRemoteResponse";
import type { FsGetMetadataResponse } from "../protocol/v2/FsGetMetadataResponse";
import { rpcRequest } from "../rpc";
import { base64ToBytes, execCommand, getMetadata, readFile, removePath } from "./files";
import { normalizePathForEquality } from "./worktrees";

export type GitDiffScope = "head" | "unstaged" | "staged" | "remote" | "turn";

export interface GitStatusFileEntry {
  path: string;
  origPath?: string;
  indexStatus: string;
  workTreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  deleted: boolean;
  unmerged: boolean;
}

export interface GitStatusSnapshot {
  isGitRepo: boolean;
  repoRoot: string | null;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitStatusFileEntry[];
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const NOT_FOUND_ERROR_RE =
  /not found|no such file|enoent|cannot find the (?:file|path)|does not exist/i;
const MAX_UNTRACKED_DIFF_FILES = 15;
const MAX_UNTRACKED_FILE_BYTES = 64 * 1024;
const GIT_COMMAND_TIMEOUT_MS = 15_000;
const GIT_DIFF_TIMEOUT_MS = 20_000;

function isAbsoluteGitPath(value: string): boolean {
  return (
    value.startsWith("/") ||
    value.startsWith("\\\\") ||
    /^[a-zA-Z]:[\\/]/.test(value)
  );
}

export function validateGitCwd(raw: string): string {
  if (typeof raw !== "string") {
    throw new Error("Working directory must be a string.");
  }
  if (raw.includes("\0") || CONTROL_CHARS_RE.test(raw)) {
    throw new Error("Working directory cannot contain NUL bytes or control characters.");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Working directory cannot be empty.");
  }
  if (trimmed.startsWith("-")) {
    throw new Error("Working directory cannot start with '-'.");
  }
  if (trimmed.split(/[\\/]/).some((segment) => segment === "..")) {
    throw new Error("Working directory cannot contain '..' path traversal segments.");
  }
  if (!isAbsoluteGitPath(trimmed)) {
    throw new Error("Working directory must be an absolute path.");
  }
  return trimmed;
}

export function validateGitRelativePath(raw: string): string {
  if (typeof raw !== "string") {
    throw new Error("File path must be a string.");
  }
  if (raw.includes("\0") || CONTROL_CHARS_RE.test(raw)) {
    throw new Error("File path cannot contain NUL bytes or control characters.");
  }
  if (raw.trim().length === 0) {
    throw new Error("File path cannot be empty.");
  }
  if (raw.startsWith("-") || raw.trimStart().startsWith("-")) {
    throw new Error("File path cannot start with '-'.");
  }
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[a-zA-Z]:/.test(raw)) {
    throw new Error("File path must be relative to the repository root.");
  }
  const segments = raw.split(/[\\/]/);
  if (segments.some((segment) => segment === "..")) {
    throw new Error("File path cannot contain '..' path traversal segments.");
  }
  if (segments.every((segment) => segment === "" || segment === ".")) {
    throw new Error("File path cannot refer to the repository root.");
  }
  return raw;
}

export function resolveRepoFilePath(repoRoot: string, relPath: string): string {
  const cleanRoot = validateGitCwd(repoRoot);
  const cleanRel = validateGitRelativePath(relPath);

  const usesBackslash =
    cleanRoot.startsWith("\\\\") ||
    (cleanRoot.includes("\\") && !cleanRoot.startsWith("/"));
  const sep = usesBackslash ? "\\" : "/";
  const normalizedRoot = usesBackslash ? cleanRoot.replace(/\//g, "\\") : cleanRoot;

  const trimmedRoot =
    normalizedRoot === "/" ||
    normalizedRoot === "\\" ||
    /^[a-zA-Z]:[\\/]$/.test(normalizedRoot)
      ? normalizedRoot
      : normalizedRoot.replace(/[\\/]+$/, "");

  const relSegments = cleanRel
    .split(/[\\/]/)
    .filter((segment) => segment.length > 0 && segment !== ".");
  if (relSegments.length === 0) {
    throw new Error("File path cannot be empty.");
  }

  const hasTrailingSep = trimmedRoot.endsWith("/") || trimmedRoot.endsWith("\\");
  const joined = hasTrailingSep
    ? `${trimmedRoot}${relSegments.join(sep)}`
    : `${trimmedRoot}${sep}${relSegments.join(sep)}`;

  const normRoot = normalizePathForEquality(cleanRoot);
  const normJoined = normalizePathForEquality(joined);
  const rootPrefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;
  if (
    !normRoot ||
    !normJoined ||
    normRoot === "." ||
    (normJoined !== normRoot && !normJoined.startsWith(rootPrefix))
  ) {
    throw new Error("Resolved file path escapes repository root.");
  }

  return joined;
}

function unquoteGitPorcelainPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith("\"") || !raw.endsWith("\"")) {
    return raw;
  }

  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let out = "";

  const flushBytes = () => {
    if (bytes.length > 0) {
      out += decoder.decode(new Uint8Array(bytes));
      bytes.length = 0;
    }
  };

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner.charAt(i);
    if (ch !== "\\") {
      flushBytes();
      out += ch;
      continue;
    }

    if (i + 1 >= inner.length) {
      flushBytes();
      out += "\\";
      break;
    }

    const next = inner.charAt(i + 1);
    if (next >= "0" && next <= "7") {
      const octMatch = /^[0-7]{1,3}/.exec(inner.slice(i + 1));
      if (octMatch) {
        bytes.push(Number.parseInt(octMatch[0], 8) & 0xff);
        i += octMatch[0].length;
        continue;
      }
    }

    flushBytes();
    switch (next) {
      case "a":
        out += "\x07";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "v":
        out += "\v";
        break;
      case "\\":
        out += "\\";
        break;
      case "\"":
        out += "\"";
        break;
      default:
        out += next;
        break;
    }
    i += 1;
  }

  flushBytes();
  return out;
}

function readPorcelainToken(
  text: string,
  startIndex: number,
  stopAtArrow: boolean,
): { value: string; nextIndex: number } {
  if (text.charAt(startIndex) === "\"") {
    let i = startIndex + 1;
    while (i < text.length) {
      const ch = text.charAt(i);
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "\"") {
        return {
          value: unquoteGitPorcelainPath(text.slice(startIndex, i + 1)),
          nextIndex: i + 1,
        };
      }
      i += 1;
    }
    return {
      value: text.slice(startIndex),
      nextIndex: text.length,
    };
  }

  if (stopAtArrow) {
    const arrowIndex = text.indexOf(" -> ", startIndex);
    if (arrowIndex !== -1) {
      return {
        value: text.slice(startIndex, arrowIndex),
        nextIndex: arrowIndex,
      };
    }
  }

  return {
    value: text.slice(startIndex),
    nextIndex: text.length,
  };
}

function parsePorcelainBranchLine(line: string): {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
} {
  const rest = line.slice(3).trim();
  if (!rest || rest === "HEAD (no branch)") {
    return { branch: null, upstream: null, ahead: 0, behind: 0 };
  }

  const unbornMatch = /^(?:No commits yet on|Initial commit on)\s+(.+)$/.exec(rest);
  if (unbornMatch) {
    return {
      branch: unbornMatch[1].trim() || null,
      upstream: null,
      ahead: 0,
      behind: 0,
    };
  }

  const bracketMatch = /^(.*?)(?:\s+\[([^\]]+)\])?$/.exec(rest);
  const headPart = (bracketMatch ? bracketMatch[1] : rest).trim();
  const trackPart = bracketMatch?.[2] ?? "";

  let branch: string | null = headPart || null;
  let upstream: string | null = null;
  const dotsIndex = headPart.indexOf("...");
  if (dotsIndex !== -1) {
    branch = headPart.slice(0, dotsIndex).trim() || null;
    upstream = headPart.slice(dotsIndex + 3).trim() || null;
  }

  const aheadMatch = /\bahead\s+(\d+)\b/.exec(trackPart);
  const behindMatch = /\bbehind\s+(\d+)\b/.exec(trackPart);

  return {
    branch,
    upstream,
    ahead: aheadMatch ? Number.parseInt(aheadMatch[1], 10) : 0,
    behind: behindMatch ? Number.parseInt(behindMatch[1], 10) : 0,
  };
}

function parsePorcelainFileLine(line: string): GitStatusFileEntry | null {
  if (line.length < 4) return null;
  const indexStatus = line.charAt(0);
  const workTreeStatus = line.charAt(1);
  if (indexStatus === "!" && workTreeStatus === "!") {
    return null;
  }

  const rawRest = line.slice(3);
  const isRenameOrCopy =
    indexStatus === "R" ||
    indexStatus === "C" ||
    workTreeStatus === "R" ||
    workTreeStatus === "C";

  let path = "";
  let origPath: string | undefined;

  if (isRenameOrCopy) {
    const first = readPorcelainToken(rawRest, 0, true);
    if (rawRest.slice(first.nextIndex, first.nextIndex + 4) === " -> ") {
      const second = readPorcelainToken(rawRest, first.nextIndex + 4, false);
      origPath = first.value;
      path = second.value;
    } else {
      path = first.value;
    }
  } else {
    path = readPorcelainToken(rawRest, 0, false).value;
  }

  if (!path) return null;

  const untracked = indexStatus === "?" && workTreeStatus === "?";
  const isUnmerged =
    indexStatus === "U" ||
    workTreeStatus === "U" ||
    (indexStatus === "A" && workTreeStatus === "A") ||
    (indexStatus === "D" && workTreeStatus === "D");

  const staged = !untracked && !isUnmerged && indexStatus !== " " && indexStatus !== "!";
  const unstaged =
    !untracked && (isUnmerged || (workTreeStatus !== " " && workTreeStatus !== "!"));
  const deleted = indexStatus === "D" || workTreeStatus === "D";

  return {
    path,
    ...(origPath ? { origPath } : {}),
    indexStatus,
    workTreeStatus,
    staged,
    unstaged,
    untracked,
    deleted,
    unmerged: isUnmerged,
  };
}

function buildUntrackedUnifiedBlock(relPath: string, text: string): string {
  const header = [
    `diff --git a/${relPath} b/${relPath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${relPath}`,
  ];

  if (text.length === 0) {
    return header.join("\n");
  }

  const hasTrailingNewline = text.endsWith("\n") || text.endsWith("\r");
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const body = hasTrailingNewline ? normalized.slice(0, -1) : normalized;
  const lines = body.split("\n");
  const hunkLines = [
    ...header,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
  ];

  if (!hasTrailingNewline) {
    hunkLines.push("\\ No newline at end of file");
  }

  return hunkLines.join("\n");
}

export function gitDiffToRemote(cwd: string): Promise<GitDiffToRemoteResponse> {
  const cleanCwd = validateGitCwd(cwd);
  return rpcRequest<GitDiffToRemoteResponse>("gitDiffToRemote", { cwd: cleanCwd });
}

export async function inspectGitStatus(cwd: string): Promise<GitStatusSnapshot> {
  const cleanCwd = validateGitCwd(cwd);

  const top = await execCommand({
    command: ["git", "-C", cleanCwd, "rev-parse", "--show-toplevel"],
    cwd: cleanCwd,
    timeoutMs: 10_000,
  });

  const repoRoot = top.stdout.trim();
  if (top.exitCode !== 0 || !repoRoot) {
    return {
      isGitRepo: false,
      repoRoot: null,
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      files: [],
    };
  }

  const statusRes = await execCommand({
    command: [
      "git",
      "--no-optional-locks",
      "-C",
      cleanCwd,
      "status",
      "--porcelain=v1",
      "-b",
      "-uall",
    ],
    cwd: cleanCwd,
    timeoutMs: 10_000,
  });

  if (statusRes.exitCode !== 0) {
    throw new Error((statusRes.stderr || statusRes.stdout || "git status failed").trim());
  }

  const lines = statusRes.stdout.split(/\r?\n/);
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: GitStatusFileEntry[] = [];

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("## ")) {
      const branchInfo = parsePorcelainBranchLine(line);
      branch = branchInfo.branch;
      upstream = branchInfo.upstream;
      ahead = branchInfo.ahead;
      behind = branchInfo.behind;
      continue;
    }
    const entry = parsePorcelainFileLine(line);
    if (entry) {
      files.push(entry);
    }
  }

  return {
    isGitRepo: true,
    repoRoot,
    branch,
    upstream,
    ahead,
    behind,
    files,
  };
}

export async function loadGitDiff(
  cwd: string,
  scope: Exclude<GitDiffScope, "turn">,
  statusFiles?: GitStatusFileEntry[],
  repoRoot?: string | null,
): Promise<{ diff: string; baseSha: string | null; omittedUntrackedCount: number }> {
  const cleanCwd = validateGitCwd(cwd);
  const effectiveRoot = repoRoot?.trim() ? validateGitCwd(repoRoot) : cleanCwd;

  if (scope === "remote") {
    const res = await gitDiffToRemote(cleanCwd);
    return { diff: res.diff, baseSha: res.sha, omittedUntrackedCount: 0 };
  }

  if (scope === "unstaged") {
    const res = await execCommand({
      command: ["git", "-C", effectiveRoot, "diff", "--no-ext-diff"],
      cwd: effectiveRoot,
      timeoutMs: GIT_DIFF_TIMEOUT_MS,
      disableOutputCap: true,
    });
    if (res.exitCode !== 0) {
      throw new Error((res.stderr || res.stdout || "git diff failed").trim());
    }
    return { diff: res.stdout, baseSha: null, omittedUntrackedCount: 0 };
  }

  if (scope === "staged") {
    const res = await execCommand({
      command: ["git", "-C", effectiveRoot, "diff", "--no-ext-diff", "--cached"],
      cwd: effectiveRoot,
      timeoutMs: GIT_DIFF_TIMEOUT_MS,
      disableOutputCap: true,
    });
    if (res.exitCode !== 0) {
      throw new Error((res.stderr || res.stdout || "git diff --cached failed").trim());
    }
    return { diff: res.stdout, baseSha: null, omittedUntrackedCount: 0 };
  }

  // scope === "head"
  const headRes = await execCommand({
    command: ["git", "-C", effectiveRoot, "diff", "--no-ext-diff", "HEAD"],
    cwd: effectiveRoot,
    timeoutMs: GIT_DIFF_TIMEOUT_MS,
    disableOutputCap: true,
  });

  let diffText = "";
  if (headRes.exitCode === 0) {
    diffText = headRes.stdout;
  } else {
    // Fall back for repositories with an unborn HEAD (no commits yet).
    const [stagedRes, unstagedRes] = await Promise.all([
      execCommand({
        command: ["git", "-C", effectiveRoot, "diff", "--no-ext-diff", "--cached"],
        cwd: effectiveRoot,
        timeoutMs: GIT_DIFF_TIMEOUT_MS,
        disableOutputCap: true,
      }),
      execCommand({
        command: ["git", "-C", effectiveRoot, "diff", "--no-ext-diff"],
        cwd: effectiveRoot,
        timeoutMs: GIT_DIFF_TIMEOUT_MS,
        disableOutputCap: true,
      }),
    ]);

    if (stagedRes.exitCode !== 0 && unstagedRes.exitCode !== 0) {
      throw new Error(
        (headRes.stderr || headRes.stdout || stagedRes.stderr || "git diff HEAD failed").trim(),
      );
    }

    diffText = [stagedRes.stdout, unstagedRes.stdout]
      .filter((part) => part.length > 0)
      .join("\n");
  }

  const allUntrackedEntries = (statusFiles ?? []).filter(
    (entry) => entry.untracked && !entry.path.endsWith("/"),
  );
  const untrackedEntries = allUntrackedEntries.slice(0, MAX_UNTRACKED_DIFF_FILES);
  let omittedUntrackedCount = Math.max(
    0,
    allUntrackedEntries.length - untrackedEntries.length,
  );

  if (untrackedEntries.length === 0) {
    return { diff: diffText, baseSha: null, omittedUntrackedCount: 0 };
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const untrackedBlocks: string[] = [];

  for (const entry of untrackedEntries) {
    try {
      const cleanRel = validateGitRelativePath(entry.path);
      const absPath = resolveRepoFilePath(effectiveRoot, cleanRel);
      const meta = await getMetadata({ path: absPath });
      if (meta.isSymlink || !meta.isFile) {
        omittedUntrackedCount += 1;
        continue;
      }
      const sizeBytes = (meta as FsGetMetadataResponse & { sizeBytes?: unknown }).sizeBytes;
      if (typeof sizeBytes === "number" && sizeBytes > MAX_UNTRACKED_FILE_BYTES) {
        omittedUntrackedCount += 1;
        continue;
      }

      const fileRes = await readFile({ path: absPath });
      const bytes = base64ToBytes(fileRes.dataBase64);
      if (bytes.byteLength > MAX_UNTRACKED_FILE_BYTES) {
        omittedUntrackedCount += 1;
        continue;
      }
      if (bytes.includes(0)) {
        omittedUntrackedCount += 1;
        continue;
      }

      const text = decoder.decode(bytes);
      untrackedBlocks.push(buildUntrackedUnifiedBlock(cleanRel, text));
    } catch {
      // Skip unreadable or non-regular entries without breaking the rest of the diff.
      omittedUntrackedCount += 1;
    }
  }

  if (untrackedBlocks.length === 0) {
    return { diff: diffText, baseSha: null, omittedUntrackedCount };
  }

  const combined = [diffText.replace(/\n+$/, ""), ...untrackedBlocks]
    .filter((part) => part.length > 0)
    .join("\n");

  return { diff: combined, baseSha: null, omittedUntrackedCount };
}

export async function stageGitFile(cwd: string, relPath: string): Promise<void> {
  const cleanCwd = validateGitCwd(cwd);
  const cleanPath = validateGitRelativePath(relPath);

  const res = await execCommand({
    command: ["git", "-C", cleanCwd, "add", "--", cleanPath],
    cwd: cleanCwd,
    timeoutMs: GIT_COMMAND_TIMEOUT_MS,
    sandboxPolicy: { type: "dangerFullAccess" },
  });

  if (res.exitCode !== 0) {
    throw new Error((res.stderr || res.stdout || "git add failed").trim());
  }
}

export async function unstageGitFile(
  cwd: string,
  relPath: string,
  origPath?: string,
): Promise<void> {
  const cleanCwd = validateGitCwd(cwd);
  const cleanPath = validateGitRelativePath(relPath);
  const paths = origPath ? [validateGitRelativePath(origPath), cleanPath] : [cleanPath];

  const resetRes = await execCommand({
    command: ["git", "-C", cleanCwd, "reset", "HEAD", "--", ...paths],
    cwd: cleanCwd,
    timeoutMs: GIT_COMMAND_TIMEOUT_MS,
    sandboxPolicy: { type: "dangerFullAccess" },
  });

  if (resetRes.exitCode === 0) return;

  const combinedErr = `${resetRes.stderr}\n${resetRes.stdout}`;
  const maybeUnbornHead =
    /ambiguous argument 'HEAD'|unknown revision|Failed to resolve 'HEAD'|bad revision/i.test(
      combinedErr,
    );

  if (maybeUnbornHead) {
    const rmRes = await execCommand({
      command: ["git", "-C", cleanCwd, "rm", "--cached", "-f", "--", ...paths],
      cwd: cleanCwd,
      timeoutMs: GIT_COMMAND_TIMEOUT_MS,
      sandboxPolicy: { type: "dangerFullAccess" },
    });
    if (rmRes.exitCode === 0) return;
    throw new Error(
      (rmRes.stderr || rmRes.stdout || resetRes.stderr || "git rm --cached failed").trim(),
    );
  }

  throw new Error((resetRes.stderr || resetRes.stdout || "git reset HEAD failed").trim());
}

export async function stageAllGitFiles(cwd: string): Promise<void> {
  const cleanCwd = validateGitCwd(cwd);

  const res = await execCommand({
    command: ["git", "-C", cleanCwd, "add", "-A"],
    cwd: cleanCwd,
    timeoutMs: GIT_DIFF_TIMEOUT_MS,
    sandboxPolicy: { type: "dangerFullAccess" },
  });

  if (res.exitCode !== 0) {
    throw new Error((res.stderr || res.stdout || "git add -A failed").trim());
  }
}

export async function unstageAllGitFiles(cwd: string): Promise<void> {
  const cleanCwd = validateGitCwd(cwd);

  const resetRes = await execCommand({
    command: ["git", "-C", cleanCwd, "reset", "HEAD", "--"],
    cwd: cleanCwd,
    timeoutMs: GIT_DIFF_TIMEOUT_MS,
    sandboxPolicy: { type: "dangerFullAccess" },
  });

  if (resetRes.exitCode === 0) return;

  const combinedErr = `${resetRes.stderr}\n${resetRes.stdout}`;
  const maybeUnbornHead =
    /ambiguous argument 'HEAD'|unknown revision|Failed to resolve 'HEAD'|bad revision/i.test(
      combinedErr,
    );

  if (maybeUnbornHead) {
    const rmRes = await execCommand({
      command: ["git", "-C", cleanCwd, "rm", "--cached", "-r", "-f", "--", "."],
      cwd: cleanCwd,
      timeoutMs: GIT_DIFF_TIMEOUT_MS,
      sandboxPolicy: { type: "dangerFullAccess" },
    });
    if (rmRes.exitCode === 0) return;
    throw new Error(
      (rmRes.stderr || rmRes.stdout || resetRes.stderr || "git rm --cached -r -f . failed").trim(),
    );
  }

  throw new Error((resetRes.stderr || resetRes.stdout || "git reset HEAD failed").trim());
}

export async function commitGitChanges(cwd: string, message: string): Promise<void> {
  const cleanCwd = validateGitCwd(cwd);
  if (typeof message !== "string") {
    throw new Error("Commit message must be a string.");
  }
  if (message.includes("\0")) {
    throw new Error("Commit message cannot contain NUL bytes.");
  }
  const trimmedMessage = message.trim();
  if (!trimmedMessage) {
    throw new Error("Commit message cannot be empty.");
  }

  const res = await execCommand({
    command: ["git", "-C", cleanCwd, "commit", "-m", trimmedMessage],
    cwd: cleanCwd,
    timeoutMs: GIT_DIFF_TIMEOUT_MS,
    sandboxPolicy: { type: "dangerFullAccess" },
  });

  if (res.exitCode !== 0) {
    throw new Error((res.stderr || res.stdout || "git commit failed").trim());
  }
}

export async function discardGitFile(
  cwd: string,
  entry: GitStatusFileEntry,
  repoRoot?: string | null,
): Promise<void> {
  const cleanCwd = validateGitCwd(cwd);
  const cleanRoot = repoRoot?.trim() ? validateGitCwd(repoRoot) : cleanCwd;
  const cleanPath = validateGitRelativePath(entry.path);
  if (entry.unmerged) {
    throw new Error(`Cannot discard unmerged conflict file: ${cleanPath}`);
  }

  if (entry.untracked) {
    const absTarget = resolveRepoFilePath(cleanRoot, cleanPath);
    let meta: FsGetMetadataResponse;
    try {
      meta = await getMetadata({ path: absTarget });
    } catch (err) {
      if (NOT_FOUND_ERROR_RE.test(err instanceof Error ? err.message : String(err))) {
        return;
      }
      throw err;
    }

    if (meta.isSymlink || !meta.isDirectory) {
      await removePath({ path: absTarget, recursive: false });
      return;
    }

    if (!cleanPath.endsWith("/")) {
      throw new Error(
        `Refusing to recursively remove directory entry without trailing '/': ${cleanPath}`,
      );
    }

    await removePath({ path: absTarget, recursive: true });
    return;
  }

  const res = await execCommand({
    command: ["git", "-C", cleanRoot, "checkout", "--", cleanPath],
    cwd: cleanRoot,
    timeoutMs: GIT_COMMAND_TIMEOUT_MS,
    sandboxPolicy: { type: "dangerFullAccess" },
  });

  if (res.exitCode !== 0) {
    throw new Error((res.stderr || res.stdout || "git checkout -- failed").trim());
  }
}
