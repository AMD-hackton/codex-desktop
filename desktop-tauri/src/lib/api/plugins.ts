import { rpcRequest } from "../rpc";
import { readFile } from "./files";
import type { PluginListParams } from "../protocol/v2/PluginListParams";
import type { PluginListResponse } from "../protocol/v2/PluginListResponse";
import type { PluginReadParams } from "../protocol/v2/PluginReadParams";
import type { PluginReadResponse } from "../protocol/v2/PluginReadResponse";
import type { PluginInstallParams } from "../protocol/v2/PluginInstallParams";
import type { PluginInstallResponse } from "../protocol/v2/PluginInstallResponse";
import type { PluginUninstallParams } from "../protocol/v2/PluginUninstallParams";
import type { PluginUninstallResponse } from "../protocol/v2/PluginUninstallResponse";
import type { SkillsListParams } from "../protocol/v2/SkillsListParams";
import type { SkillsListResponse } from "../protocol/v2/SkillsListResponse";
import type { SkillsConfigWriteParams } from "../protocol/v2/SkillsConfigWriteParams";
import type { SkillsConfigWriteResponse } from "../protocol/v2/SkillsConfigWriteResponse";
import type { ListMcpServerStatusParams } from "../protocol/v2/ListMcpServerStatusParams";
import type { ListMcpServerStatusResponse } from "../protocol/v2/ListMcpServerStatusResponse";
import type { McpServerOauthLoginParams } from "../protocol/v2/McpServerOauthLoginParams";
import type { McpServerOauthLoginResponse } from "../protocol/v2/McpServerOauthLoginResponse";
import type { McpServerRefreshResponse } from "../protocol/v2/McpServerRefreshResponse";
import type { MarketplaceAddParams } from "../protocol/v2/MarketplaceAddParams";
import type { MarketplaceAddResponse } from "../protocol/v2/MarketplaceAddResponse";
import type { MarketplaceRemoveParams } from "../protocol/v2/MarketplaceRemoveParams";
import type { MarketplaceRemoveResponse } from "../protocol/v2/MarketplaceRemoveResponse";
import type { MarketplaceUpgradeParams } from "../protocol/v2/MarketplaceUpgradeParams";
import type { MarketplaceUpgradeResponse } from "../protocol/v2/MarketplaceUpgradeResponse";

/** Extended request shape matching `codex-rs` `McpServerOauthLoginParams`. */
export type McpServerOauthLoginRequest = McpServerOauthLoginParams & {
  threadId?: string | null;
};

/** Extended response shape matching `codex-rs` `McpServerOauthLoginResponse`. */
export type McpServerOauthLoginResult = McpServerOauthLoginResponse & {
  loginId?: string | null;
};

/** Marketplaces (and their plugins) the engine knows about. */
export function listPlugins(params: PluginListParams = {}): Promise<PluginListResponse> {
  return rpcRequest<PluginListResponse>("plugin/list", params);
}

/** Full detail (skills, MCP servers, apps) for one plugin. */
export function readPlugin(params: PluginReadParams): Promise<PluginReadResponse> {
  return rpcRequest<PluginReadResponse>("plugin/read", params);
}

export function installPlugin(params: PluginInstallParams): Promise<PluginInstallResponse> {
  return rpcRequest<PluginInstallResponse>("plugin/install", params);
}

export function uninstallPlugin(params: PluginUninstallParams): Promise<PluginUninstallResponse> {
  return rpcRequest<PluginUninstallResponse>("plugin/uninstall", params);
}

/** `forceReload` re-scans skills from disk instead of using the engine cache. */
export function listSkills(params: SkillsListParams = {}): Promise<SkillsListResponse> {
  return rpcRequest<SkillsListResponse>("skills/list", params);
}

export function writeSkillConfig(
  params: SkillsConfigWriteParams,
): Promise<SkillsConfigWriteResponse> {
  return rpcRequest<SkillsConfigWriteResponse>("skills/config/write", params);
}

export function listMcpServerStatus(
  params: ListMcpServerStatusParams = {},
): Promise<ListMcpServerStatusResponse> {
  return rpcRequest<ListMcpServerStatusResponse>("mcpServerStatus/list", params);
}

/** Starts browser OAuth; the caller must open `authorizationUrl`. */
export function mcpServerOauthLogin(
  params: McpServerOauthLoginRequest,
): Promise<McpServerOauthLoginResult> {
  return rpcRequest<McpServerOauthLoginResult>("mcpServer/oauth/login", params);
}

export function reloadMcpServers(): Promise<McpServerRefreshResponse> {
  return rpcRequest<McpServerRefreshResponse>("config/mcpServer/reload");
}

export function addMarketplace(params: MarketplaceAddParams): Promise<MarketplaceAddResponse> {
  return rpcRequest<MarketplaceAddResponse>("marketplace/add", params);
}

export function removeMarketplace(
  params: MarketplaceRemoveParams,
): Promise<MarketplaceRemoveResponse> {
  return rpcRequest<MarketplaceRemoveResponse>("marketplace/remove", params);
}

export function upgradeMarketplace(
  params: MarketplaceUpgradeParams = {},
): Promise<MarketplaceUpgradeResponse> {
  return rpcRequest<MarketplaceUpgradeResponse>("marketplace/upgrade", params);
}

const IMAGE_MIME: Record<string, string> = {
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

const assetCache = new Map<string, Promise<string | null>>();

/**
 * Loads a local plugin asset (logo) as a `data:` URL through `fs/readFile`.
 * Results are cached per path; failures resolve to `null` so callers can fall
 * back to a letter avatar. No remote URL is ever fetched.
 */
export function loadPluginAsset(path: string): Promise<string | null> {
  let pending = assetCache.get(path);
  if (!pending) {
    const ext = path.split(".").pop()?.toLowerCase() ?? "";
    const mime = IMAGE_MIME[ext];
    pending = mime
      ? readFile({ path })
          .then((res) => (res.dataBase64 ? `data:${mime};base64,${res.dataBase64}` : null))
          .catch(() => null)
      : Promise.resolve(null);
    assetCache.set(path, pending);
  }
  return pending;
}
