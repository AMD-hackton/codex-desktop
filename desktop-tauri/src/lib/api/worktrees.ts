import { execCommand } from "./files";

export interface GitWorktreeInfo {
  path: string;
  head: string;
  shortHead: string;
  branch: string | null;
  isMain: boolean;
  isBare: boolean;
  isDetached: boolean;
  lockedReason: string | null;
  prunableReason: string | null;
  changedCount: number;
  statusLoaded: boolean;
}

export interface GitRepoInspection {
  isGitRepo: boolean;
  repoRoot: string | null;
  worktrees: GitWorktreeInfo[];
  branches: string[];
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const BRANCH_FORBIDDEN_CHARS_RE = /[~^:?*[\]\\]/;
const MAX_STATUS_WORKTREES = 20;

export function normalizePathForEquality(rawPath: string): string {
  if (typeof rawPath !== "string") return "";
  const rawTrimmed = rawPath.trim();
  if (!rawTrimmed) return "";
  const hasUncPrefix = rawTrimmed.startsWith("\\\\");
  const trimmed = rawTrimmed.replace(/[\\/]+/g, "/");
  if (!trimmed) return "";

  let prefix = "";
  let rest = trimmed;
  let isWindows = false;

  const driveMatch = /^([a-zA-Z]:)(\/.*)?$/.exec(trimmed);
  if (driveMatch) {
    isWindows = true;
    const drive = driveMatch[1].toLowerCase();
    const afterDrive = driveMatch[2] ?? "";
    prefix = afterDrive.startsWith("/") ? `${drive}/` : drive;
    rest = afterDrive.replace(/^\/+/, "");
  } else if (hasUncPrefix || trimmed.startsWith("//")) {
    isWindows = true;
    prefix = "//";
    rest = trimmed.replace(/^\/+/, "");
  } else if (trimmed.startsWith("/")) {
    prefix = "/";
    rest = trimmed.replace(/^\/+/, "");
  } else if (rawTrimmed.includes("\\") && !rawTrimmed.includes("/")) {
    isWindows = true;
  }

  const stack: string[] = [];
  const isAbsolute = prefix === "/" || prefix === "//" || prefix.endsWith("/");
  for (const segment of rest.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbsolute) {
        stack.push("..");
      }
      continue;
    }
    stack.push(segment);
  }

  const rawJoined = stack.join("/");
  const joined = isWindows ? rawJoined.toLowerCase() : rawJoined;
  if (!prefix) return joined || ".";
  if (!joined) return prefix;
  return `${prefix}${joined}`;
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || path.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(path);
}

export function resolveRelativeToRoot(repoRoot: string, targetPath: string): string {
  if (isAbsolutePath(targetPath) || !isAbsolutePath(repoRoot)) {
    return targetPath;
  }
  const usesBackslash =
    repoRoot.startsWith("\\\\") ||
    (repoRoot.includes("\\") && !repoRoot.startsWith("/"));
  const sep = usesBackslash ? "\\" : "/";
  const trimmedRoot =
    repoRoot === "/" || repoRoot === "\\" || /^[a-zA-Z]:[\\/]$/.test(repoRoot)
      ? repoRoot
      : repoRoot.replace(/[\\/]+$/, "");
  const hasTrailing = trimmedRoot.endsWith("/") || trimmedRoot.endsWith("\\");
  const rawCombined = hasTrailing
    ? `${trimmedRoot}${targetPath}`
    : `${trimmedRoot}${sep}${targetPath}`;

  const normalizedSeps = rawCombined.replace(/[\\/]+/g, "/");
  let prefix = "";
  let rest = normalizedSeps;
  const driveMatch = /^([a-zA-Z]:)(\/.*)?$/.exec(normalizedSeps);
  if (driveMatch) {
    const afterDrive = driveMatch[2] ?? "";
    prefix = afterDrive.startsWith("/") ? `${driveMatch[1]}/` : driveMatch[1];
    rest = afterDrive.replace(/^\/+/, "");
  } else if (trimmedRoot.startsWith("\\\\")) {
    prefix = "//";
    rest = normalizedSeps.replace(/^\/+/, "");
  } else if (normalizedSeps.startsWith("/")) {
    prefix = "/";
    rest = normalizedSeps.replace(/^\/+/, "");
  }

  const stack: string[] = [];
  for (const segment of rest.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(segment);
  }

  const out = `${prefix}${stack.join("/")}`;
  return usesBackslash ? out.replace(/\//g, "\\") : out;
}

export function validateBranchName(raw: string): string {
  if (typeof raw !== "string") {
    throw new Error("Branch name must be a string.");
  }
  if (raw.includes("\0")) {
    throw new Error("Branch name cannot contain NUL bytes.");
  }
  if (/[\t\n\r\v\f]/.test(raw)) {
    throw new Error("Branch name cannot contain control characters or whitespace.");
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Branch name cannot be empty.");
  }
  if (CONTROL_CHARS_RE.test(trimmed) || /\s/.test(trimmed)) {
    throw new Error("Branch name cannot contain control characters or whitespace.");
  }
  if (trimmed.startsWith("-")) {
    throw new Error("Branch name cannot start with '-'.");
  }
  if (trimmed.startsWith("/") || trimmed.endsWith("/")) {
    throw new Error("Branch name cannot start or end with '/'.");
  }
  if (trimmed.includes("//")) {
    throw new Error("Branch name cannot contain consecutive slashes ('//').");
  }
  if (trimmed.includes("..")) {
    throw new Error("Branch name cannot contain '..'.");
  }
  if (trimmed.includes("@{") || trimmed === "@") {
    throw new Error("Branch name cannot contain '@{' or be '@'.");
  }
  if (BRANCH_FORBIDDEN_CHARS_RE.test(trimmed)) {
    throw new Error("Branch name contains forbidden characters.");
  }
  if (trimmed.endsWith(".lock") || trimmed.endsWith(".")) {
    throw new Error("Branch name cannot end with '.' or '.lock'.");
  }
  if (
    trimmed
      .split("/")
      .some((segment) => segment.startsWith(".") || segment.endsWith(".lock"))
  ) {
    throw new Error("Branch name segments cannot start with '.' or end with '.lock'.");
  }

  return trimmed;
}

export function validateWorktreeTargetPath(raw: string): string {
  if (typeof raw !== "string") {
    throw new Error("Worktree path must be a string.");
  }
  if (raw.includes("\0")) {
    throw new Error("Worktree path cannot contain NUL bytes.");
  }
  if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(raw)) {
    throw new Error("Worktree path cannot contain control characters.");
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Worktree path cannot be empty.");
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error("Worktree path cannot contain control characters.");
  }
  if (trimmed.startsWith("-")) {
    throw new Error("Worktree path cannot start with '-'.");
  }

  return trimmed;
}

function validateOptionalBaseRef(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new Error("Base ref must be a string.");
  }
  if (raw.includes("\0") || CONTROL_CHARS_RE.test(raw)) {
    throw new Error("Base ref cannot contain NUL bytes or control characters.");
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("-")) {
    throw new Error("Base ref cannot start with '-'.");
  }
  if (/\s/.test(trimmed)) {
    throw new Error("Base ref cannot contain whitespace.");
  }
  return trimmed;
}

export function branchToWorktreeSlug(branch: string): string {
  return (
    branch
      .trim()
      .replace(/[\\/]+/g, "-")
      .replace(/\.\.+/g, "-")
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^[.-]+|[.-]+$/g, "") || "worktree"
  );
}

export function suggestWorktreePath(repoRoot: string, branch: string): string {
  const raw = repoRoot.trim();
  const useBackslash =
    raw.includes("\\") &&
    (!raw.includes("/") || raw.lastIndexOf("\\") > raw.lastIndexOf("/"));
  const sep = useBackslash ? "\\" : "/";
  const trimmed = raw.replace(/[\\/]+$/, "");
  const effectiveRoot = trimmed || (raw.startsWith("/") ? "/" : "");

  const lastSep = Math.max(
    effectiveRoot.lastIndexOf("/"),
    effectiveRoot.lastIndexOf("\\"),
  );
  const parent =
    lastSep > 0 ? effectiveRoot.slice(0, lastSep) : lastSep === 0 ? sep : "";
  const repoBase =
    (lastSep >= 0 ? effectiveRoot.slice(lastSep + 1) : effectiveRoot) || "repo";

  const slug = branchToWorktreeSlug(branch);

  const dirName = `${repoBase}-${slug}`;
  if (!parent) return dirName;
  if (parent === sep) return `${sep}${dirName}`;
  return `${parent}${sep}${dirName}`;
}

export function parseWorktreePorcelain(
  stdout: string,
  _repoRoot?: string,
): GitWorktreeInfo[] {
  const normalized = stdout.replace(/\r\n/g, "\n");
  const stanzas = normalized.split(/\n{2,}/);
  const parsed: GitWorktreeInfo[] = [];

  for (const stanza of stanzas) {
    const lines = stanza.split("\n").filter((line) => line.length > 0);
    if (lines.length === 0) continue;

    let path = "";
    let head = "";
    let branch: string | null = null;
    let isBare = false;
    let isDetached = false;
    let lockedReason: string | null = null;
    let prunableReason: string | null = null;

    for (const line of lines) {
      if (line.startsWith("worktree ")) {
        path = line.slice("worktree ".length);
      } else if (line.startsWith("HEAD ")) {
        head = line.slice("HEAD ".length).trim();
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        branch = ref.startsWith("refs/heads/")
          ? ref.slice("refs/heads/".length)
          : ref;
      } else if (line === "bare") {
        isBare = true;
      } else if (line === "detached") {
        isDetached = true;
      } else if (line === "locked") {
        lockedReason = "locked";
      } else if (line.startsWith("locked ")) {
        lockedReason = line.slice("locked ".length).trim() || "locked";
      } else if (line === "prunable") {
        prunableReason = "prunable";
      } else if (line.startsWith("prunable ")) {
        prunableReason = line.slice("prunable ".length).trim() || "prunable";
      }
    }

    if (!path) continue;

    const index = parsed.length;
    const isMain = index === 0;

    parsed.push({
      path,
      head,
      shortHead: head ? head.slice(0, 7) : "",
      branch,
      isMain,
      isBare,
      isDetached,
      lockedReason,
      prunableReason,
      changedCount: 0,
      statusLoaded: false,
    });
  }

  return parsed;
}

export async function inspectGitRepo(cwd: string): Promise<GitRepoInspection> {
  const trimmedCwd = cwd.trim();
  if (!trimmedCwd) {
    return { isGitRepo: false, repoRoot: null, worktrees: [], branches: [] };
  }

  const top = await execCommand({
    command: ["git", "rev-parse", "--show-toplevel"],
    cwd: trimmedCwd,
    timeoutMs: 10000,
  });

  const topLevel = top.stdout.trim();
  let repoCwd = topLevel;
  if (top.exitCode !== 0 || !topLevel) {
    const bareRes = await execCommand({
      command: ["git", "rev-parse", "--is-bare-repository"],
      cwd: trimmedCwd,
      timeoutMs: 10000,
    });
    if (bareRes.exitCode !== 0 || bareRes.stdout.trim() !== "true") {
      return { isGitRepo: false, repoRoot: null, worktrees: [], branches: [] };
    }
    const gitDirRes = await execCommand({
      command: ["git", "rev-parse", "--absolute-git-dir"],
      cwd: trimmedCwd,
      timeoutMs: 10000,
    });
    const gitDir = gitDirRes.stdout.trim();
    repoCwd = gitDirRes.exitCode === 0 && gitDir ? gitDir : trimmedCwd;
  }

  const wtRes = await execCommand({
    command: ["git", "worktree", "list", "--porcelain"],
    cwd: repoCwd,
    timeoutMs: 10000,
  });

  if (wtRes.exitCode !== 0) {
    throw new Error(
      (wtRes.stderr || wtRes.stdout || "git worktree list failed").trim(),
    );
  }

  const worktrees = parseWorktreePorcelain(wtRes.stdout);
  const repoRoot = worktrees[0]?.path || repoCwd;

  const branchesRes = await execCommand({
    command: ["git", "for-each-ref", "--format=%(refname:short)", "refs/heads"],
    cwd: repoRoot,
    timeoutMs: 10000,
  });

  const branches =
    branchesRes.exitCode === 0
      ? branchesRes.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
      : [];

  const statusTargets = worktrees
    .filter((wt) => !wt.isBare)
    .slice(0, MAX_STATUS_WORKTREES);

  await Promise.all(
    statusTargets.map(async (wt) => {
      try {
        const statusRes = await execCommand({
          command: ["git", "status", "--porcelain"],
          cwd: wt.path,
          timeoutMs: 8000,
        });
        if (statusRes.exitCode === 0) {
          wt.changedCount = statusRes.stdout
            .split(/\r?\n/)
            .filter((line) => line.length > 0).length;
          wt.statusLoaded = true;
        } else {
          wt.changedCount = 0;
          wt.statusLoaded = false;
        }
      } catch {
        wt.changedCount = 0;
        wt.statusLoaded = false;
      }
    }),
  );

  return {
    isGitRepo: true,
    repoRoot,
    worktrees,
    branches,
  };
}

export async function createGitWorktree(params: {
  repoRoot: string;
  targetPath: string;
  branch: string;
  createNewBranch: boolean;
  baseRef?: string;
}): Promise<void> {
  const repoRoot = validateWorktreeTargetPath(params.repoRoot);
  const targetPath = validateWorktreeTargetPath(params.targetPath);
  const branch = validateBranchName(params.branch);
  const baseRef = validateOptionalBaseRef(params.baseRef);

  const command = params.createNewBranch
    ? ["git", "worktree", "add", "-b", branch, targetPath, ...(baseRef ? [baseRef] : [])]
    : ["git", "worktree", "add", targetPath, branch];

  const res = await execCommand({
    command,
    cwd: repoRoot,
    timeoutMs: 30000,
    sandboxPolicy: { type: "dangerFullAccess" },
  });

  if (res.exitCode !== 0) {
    throw new Error((res.stderr || res.stdout || "git worktree add failed").trim());
  }
}

export async function removeGitWorktree(params: {
  repoRoot: string;
  worktreePath: string;
  force?: boolean;
  forceLocked?: boolean;
}): Promise<void> {
  const repoRoot = validateWorktreeTargetPath(params.repoRoot);
  const worktreePath = validateWorktreeTargetPath(params.worktreePath);

  const normalizedRoot = normalizePathForEquality(repoRoot);
  const normalizedWorktree = normalizePathForEquality(worktreePath);
  const normalizedResolvedWorktree = normalizePathForEquality(
    resolveRelativeToRoot(repoRoot, worktreePath),
  );

  if (
    normalizedRoot &&
    (normalizedRoot === normalizedWorktree ||
      normalizedRoot === normalizedResolvedWorktree)
  ) {
    throw new Error("Cannot remove the main repository checkout.");
  }

  const forceFlags = params.forceLocked
    ? ["--force", "--force"]
    : params.force
      ? ["--force"]
      : [];
  const command = ["git", "worktree", "remove", ...forceFlags, worktreePath];

  const res = await execCommand({
    command,
    cwd: repoRoot,
    timeoutMs: 30000,
    sandboxPolicy: { type: "dangerFullAccess" },
  });

  if (res.exitCode !== 0) {
    throw new Error(
      (res.stderr || res.stdout || "git worktree remove failed").trim(),
    );
  }
}

export async function unlockGitWorktree(
  repoRoot: string,
  worktreePath: string,
): Promise<void> {
  const validatedRoot = validateWorktreeTargetPath(repoRoot);
  const validatedWorktree = validateWorktreeTargetPath(worktreePath);

  const res = await execCommand({
    command: ["git", "worktree", "unlock", validatedWorktree],
    cwd: validatedRoot,
    timeoutMs: 15000,
    sandboxPolicy: { type: "dangerFullAccess" },
  });

  if (res.exitCode !== 0) {
    throw new Error(
      (res.stderr || res.stdout || "git worktree unlock failed").trim(),
    );
  }
}

export async function pruneGitWorktrees(repoRoot: string): Promise<void> {
  const validatedRoot = validateWorktreeTargetPath(repoRoot);
  const res = await execCommand({
    command: ["git", "worktree", "prune"],
    cwd: validatedRoot,
    timeoutMs: 15000,
    sandboxPolicy: { type: "dangerFullAccess" },
  });

  if (res.exitCode !== 0) {
    throw new Error(
      (res.stderr || res.stdout || "git worktree prune failed").trim(),
    );
  }
}
