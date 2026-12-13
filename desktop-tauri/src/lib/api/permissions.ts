import { rpcRequest } from "../rpc";
import type { PermissionProfileListParams } from "../protocol/v2/PermissionProfileListParams";
import type { PermissionProfileListResponse } from "../protocol/v2/PermissionProfileListResponse";

/**
 * Where new chats start: workspace edits allowed, commands still ask first.
 * The profile ids are engine presets, so this is the only place the app names
 * one; the picker maps each id to its visible name.
 */
export const DEFAULT_PERMISSION_ID = ":workspace";

/**
 * List the permission profiles the engine will accept for this working
 * directory. Profiles that managed requirements forbid come back with
 * `allowed: false`; callers must not offer them for selection.
 */
export function listPermissionProfiles(
  params: PermissionProfileListParams = {},
): Promise<PermissionProfileListResponse> {
  return rpcRequest<PermissionProfileListResponse>("permissionProfile/list", params);
}
