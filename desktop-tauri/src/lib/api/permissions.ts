import { rpcRequest } from "../rpc";
import { updateThreadSettings } from "./threads";
import type { AskForApproval } from "../protocol/v2/AskForApproval";
import type { PermissionProfileListParams } from "../protocol/v2/PermissionProfileListParams";
import type { PermissionProfileListResponse } from "../protocol/v2/PermissionProfileListResponse";
import type { PermissionProfileSummary } from "../protocol/v2/PermissionProfileSummary";
import type { PermissionProfileOption } from "../../components/panels/PermissionPicker";

export const BUILTIN_READ_ONLY_PERMISSION_ID = ":read-only";
export const BUILTIN_WORKSPACE_PERMISSION_ID = ":workspace";
export const BUILTIN_FULL_ACCESS_PERMISSION_ID = ":danger-full-access";
export const DESKTOP_WORKSPACE_PERMISSION_ID = "desktop-workspace";

/**
 * Legacy fallback profile id for engines without `desktop-workspace`.
 */
export const DEFAULT_PERMISSION_ID = BUILTIN_WORKSPACE_PERMISSION_ID;
export const PREFERRED_PERMISSION_STORAGE_KEY = "codex.desktop.defaultPermissionProfile";

export const DESKTOP_WORKSPACE_PERMISSION_DESCRIPTION =
  "Codex can edit files in this workspace, use network and local tool caches, and asks before running outside commands.";

const PROFILE_ORDER = new Map<string, number>([
  [BUILTIN_READ_ONLY_PERMISSION_ID, 0],
  [DESKTOP_WORKSPACE_PERMISSION_ID, 1],
  [BUILTIN_WORKSPACE_PERMISSION_ID, 1],
  [BUILTIN_FULL_ACCESS_PERMISSION_ID, 2],
]);

export function isWorkspacePermissionId(id: string | null | undefined): boolean {
  return (
    id === BUILTIN_WORKSPACE_PERMISSION_ID || id === DESKTOP_WORKSPACE_PERMISSION_ID
  );
}

export function approvalPolicyForPermissionId(id: string): AskForApproval | undefined {
  if (id === BUILTIN_FULL_ACCESS_PERMISSION_ID) return "never";
  return "on-request";
}

export function readSavedPermissionPreference(): string | null {
  try {
    const raw = window.localStorage.getItem(PREFERRED_PERMISSION_STORAGE_KEY);
    if (!raw) return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export function savePermissionPreference(id: string): void {
  const trimmed = id.trim();
  if (!trimmed) return;
  const canonical = isWorkspacePermissionId(trimmed)
    ? DESKTOP_WORKSPACE_PERMISSION_ID
    : trimmed;
  try {
    window.localStorage.setItem(PREFERRED_PERMISSION_STORAGE_KEY, canonical);
  } catch {
    // Storage disabled/quota exceeded; non-fatal.
  }
}

export function filterVisiblePermissionProfiles(
  profiles: PermissionProfileSummary[],
): PermissionProfileSummary[] {
  const list = Array.isArray(profiles) ? profiles.filter(Boolean) : [];
  const hasAllowedDesktopWorkspace = list.some(
    (profile) => profile.id === DESKTOP_WORKSPACE_PERMISSION_ID && profile.allowed,
  );
  const filtered = hasAllowedDesktopWorkspace
    ? list.filter((profile) => profile.id !== BUILTIN_WORKSPACE_PERMISSION_ID)
    : list;

  return filtered
    .map((profile, index) => ({ profile, index }))
    .sort((a, b) => {
      const rankA = PROFILE_ORDER.get(a.profile.id) ?? 100;
      const rankB = PROFILE_ORDER.get(b.profile.id) ?? 100;
      if (rankA !== rankB) return rankA - rankB;
      return a.index - b.index;
    })
    .map((entry) => entry.profile);
}

export function toPermissionPickerOptions(
  profiles: PermissionProfileSummary[],
): PermissionProfileOption[] {
  return filterVisiblePermissionProfiles(profiles)
    .filter((profile) => profile.allowed)
    .map((profile) => ({
      id: profile.id,
      label: profile.id,
      description: profile.description ?? undefined,
    }));
}

export function resolvePreferredPermissionCandidates(
  profiles: PermissionProfileSummary[],
  savedPreference: string | null = readSavedPermissionPreference(),
): string[] {
  const normalizedSaved = savedPreference?.trim() || null;
  const wantsWorkspace =
    !normalizedSaved || isWorkspacePermissionId(normalizedSaved);
  const allowed = (Array.isArray(profiles) ? profiles : []).filter(
    (profile) => profile && profile.allowed,
  );

  const candidates: string[] = [];
  const pushUnique = (id: string | null | undefined) => {
    if (!id) return;
    if (!candidates.includes(id)) candidates.push(id);
  };

  if (allowed.length > 0) {
    const preferredWorkspaceId = allowed.some(
      (profile) => profile.id === DESKTOP_WORKSPACE_PERMISSION_ID,
    )
      ? DESKTOP_WORKSPACE_PERMISSION_ID
      : allowed.some((profile) => profile.id === BUILTIN_WORKSPACE_PERMISSION_ID)
        ? BUILTIN_WORKSPACE_PERMISSION_ID
        : null;

    if (
      !wantsWorkspace &&
      normalizedSaved &&
      allowed.some((profile) => profile.id === normalizedSaved)
    ) {
      pushUnique(normalizedSaved);
    }
    pushUnique(preferredWorkspaceId);
    pushUnique(allowed[0].id);
    return candidates;
  }

  if (!wantsWorkspace && normalizedSaved) {
    pushUnique(normalizedSaved);
  }
  pushUnique(DESKTOP_WORKSPACE_PERMISSION_ID);
  pushUnique(BUILTIN_WORKSPACE_PERMISSION_ID);
  return candidates;
}

const profileArrayCwd = new WeakMap<PermissionProfileSummary[], string | null>();
let lastListedProfilesCwd: string | null = null;
let listRequestSeq = 0;

function normalizeCwd(cwd: string | null | undefined): string | null {
  if (typeof cwd !== "string") return null;
  const trimmed = cwd.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function requestPermissionProfiles(
  params: PermissionProfileListParams,
  updateLastCwd: boolean,
): Promise<PermissionProfileListResponse> {
  const reqCwd = normalizeCwd(params.cwd);
  const seq = updateLastCwd ? ++listRequestSeq : 0;
  const response = await rpcRequest<PermissionProfileListResponse>(
    "permissionProfile/list",
    params,
  );
  if (Array.isArray(response?.data)) {
    profileArrayCwd.set(response.data, reqCwd);
  }
  if (updateLastCwd && seq === listRequestSeq) {
    lastListedProfilesCwd = reqCwd;
  }
  return response;
}

export async function applyPermissionToThread(
  threadId: string,
  id: string,
): Promise<string> {
  const approvalPolicy = approvalPolicyForPermissionId(id);
  if (approvalPolicy === undefined) {
    await updateThreadSettings({
      threadId,
      permissions: id,
    });
    return id;
  }
  try {
    await updateThreadSettings({
      threadId,
      permissions: id,
      approvalPolicy,
    });
  } catch (err) {
    // If managed requirements constrain `approval_policy` while allowing the
    // permission profile, apply the profile on its own rather than failing.
    try {
      await updateThreadSettings({
        threadId,
        permissions: id,
      });
    } catch {
      throw err;
    }
  }
  return id;
}

export async function applyPreferredPermissionToThread(options: {
  threadId: string;
  profiles: PermissionProfileSummary[];
  cwd?: string | null;
  cachedCwd?: string | null;
  onProfilesLoaded?: (profiles: PermissionProfileSummary[]) => void;
}): Promise<string | null> {
  const { threadId, cwd, cachedCwd, onProfilesLoaded } = options;
  let effectiveProfiles = Array.isArray(options.profiles) ? options.profiles : [];
  const requestedCwd = normalizeCwd(cwd);
  const effectiveCachedCwd =
    cachedCwd !== undefined
      ? normalizeCwd(cachedCwd)
      : Array.isArray(options.profiles) && profileArrayCwd.has(options.profiles)
        ? (profileArrayCwd.get(options.profiles) ?? null)
        : lastListedProfilesCwd;
  const needsFetch =
    effectiveProfiles.length === 0 ||
    (requestedCwd !== null && requestedCwd !== effectiveCachedCwd);

  if (needsFetch) {
    const crossCwd = requestedCwd !== null && requestedCwd !== effectiveCachedCwd;
    try {
      const response = await requestPermissionProfiles(
        { cwd: requestedCwd ?? undefined },
        effectiveProfiles.length === 0,
      );
      if (Array.isArray(response?.data) && response.data.length > 0) {
        effectiveProfiles = response.data;
        onProfilesLoaded?.(effectiveProfiles);
      } else if (crossCwd) {
        effectiveProfiles = [];
      }
    } catch {
      if (crossCwd) {
        effectiveProfiles = [];
      }
      // Fall back to deterministic candidate probe order below.
    }
  }

  const candidates = resolvePreferredPermissionCandidates(effectiveProfiles);
  let lastError: unknown = null;
  for (const candidate of candidates) {
    try {
      return await applyPermissionToThread(threadId, candidate);
    } catch (err) {
      lastError = err;
    }
  }

  if (lastError !== null) {
    console.warn("default permission profile failed:", lastError);
  }
  return null;
}

/**
 * List the permission profiles the engine will accept for this working
 * directory. Profiles that managed requirements forbid come back with
 * `allowed: false`; callers must not offer them for selection.
 */
export function listPermissionProfiles(
  params: PermissionProfileListParams = {},
): Promise<PermissionProfileListResponse> {
  return requestPermissionProfiles(params, true);
}
