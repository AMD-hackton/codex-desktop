import { rpcRequest } from "../rpc";
import type { ConfigBatchWriteParams } from "../protocol/v2/ConfigBatchWriteParams";
import type { ConfigReadParams } from "../protocol/v2/ConfigReadParams";
import type { ConfigReadResponse } from "../protocol/v2/ConfigReadResponse";
import type { ConfigRequirementsReadResponse } from "../protocol/v2/ConfigRequirementsReadResponse";
import type { ConfigValueWriteParams } from "../protocol/v2/ConfigValueWriteParams";
import type { ConfigWriteResponse } from "../protocol/v2/ConfigWriteResponse";
import type { ExperimentalFeature } from "../protocol/v2/ExperimentalFeature";
import type { ExperimentalFeatureEnablementSetParams } from "../protocol/v2/ExperimentalFeatureEnablementSetParams";
import type { ExperimentalFeatureEnablementSetResponse } from "../protocol/v2/ExperimentalFeatureEnablementSetResponse";
import type { ExperimentalFeatureListParams } from "../protocol/v2/ExperimentalFeatureListParams";
import type { ExperimentalFeatureListResponse } from "../protocol/v2/ExperimentalFeatureListResponse";
import type { ExternalAgentConfigDetectParams } from "../protocol/v2/ExternalAgentConfigDetectParams";
import type { ExternalAgentConfigDetectResponse } from "../protocol/v2/ExternalAgentConfigDetectResponse";
import type { ExternalAgentConfigImportParams } from "../protocol/v2/ExternalAgentConfigImportParams";
import type { ExternalAgentConfigImportResponse } from "../protocol/v2/ExternalAgentConfigImportResponse";

const MAX_EXPERIMENTAL_FEATURE_PAGES = 50;

/**
 * Read the effective configuration, optionally including layer origins and
 * resolving project layers from a specific working directory.
 */
export function readConfig(params?: ConfigReadParams): Promise<ConfigReadResponse> {
  return rpcRequest<ConfigReadResponse>("config/read", params ?? {});
}

/**
 * Write a single value at `keyPath` using the given merge strategy.
 */
export function writeConfigValue(params: ConfigValueWriteParams): Promise<ConfigWriteResponse> {
  return rpcRequest<ConfigWriteResponse>("config/value/write", params);
}

/**
 * Apply a batch of edits to a config file, optionally reloading user config.
 */
export function batchWriteConfig(params: ConfigBatchWriteParams): Promise<ConfigWriteResponse> {
  return rpcRequest<ConfigWriteResponse>("config/batchWrite", params);
}

/**
 * Read the managed configuration requirements, if any are configured.
 */
export function readConfigRequirements(): Promise<ConfigRequirementsReadResponse> {
  return rpcRequest<ConfigRequirementsReadResponse>("configRequirements/read");
}

/**
 * List a page of experimental feature flags and their enablement status.
 */
export function listExperimentalFeatures(
  params?: ExperimentalFeatureListParams,
): Promise<ExperimentalFeatureListResponse> {
  return rpcRequest<ExperimentalFeatureListResponse>("experimentalFeature/list", params ?? {});
}

/**
 * Page through all experimental features with cursor cycle and page-count guards.
 */
export async function listAllExperimentalFeatures(
  threadId?: string | null,
): Promise<ExperimentalFeature[]> {
  const features: ExperimentalFeature[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;

  for (let page = 0; page < MAX_EXPERIMENTAL_FEATURE_PAGES; page += 1) {
    const params: ExperimentalFeatureListParams = {};
    if (cursor !== null) params.cursor = cursor;
    if (threadId !== undefined) params.threadId = threadId;

    const response = await listExperimentalFeatures(params);
    if (Array.isArray(response?.data)) {
      features.push(...response.data);
    }

    const nextCursor =
      typeof response?.nextCursor === "string" && response.nextCursor.length > 0
        ? response.nextCursor
        : null;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return features;
}

/**
 * Update runtime enablement for one or more experimental features.
 */
export function setExperimentalFeatureEnablement(
  params: ExperimentalFeatureEnablementSetParams,
): Promise<ExperimentalFeatureEnablementSetResponse> {
  return rpcRequest<ExperimentalFeatureEnablementSetResponse>(
    "experimentalFeature/enablement/set",
    params,
  );
}

/**
 * Detect external agent configurations (e.g. AGENTS.md, skills, MCP servers)
 * eligible for migration into Codex.
 */
export function detectExternalAgentConfig(
  params?: ExternalAgentConfigDetectParams,
): Promise<ExternalAgentConfigDetectResponse> {
  return rpcRequest<ExternalAgentConfigDetectResponse>("externalAgentConfig/detect", params ?? {});
}

/**
 * Import selected external agent configuration migration items.
 */
export function importExternalAgentConfig(
  params: ExternalAgentConfigImportParams,
): Promise<ExternalAgentConfigImportResponse> {
  return rpcRequest<ExternalAgentConfigImportResponse>("externalAgentConfig/import", params);
}
