import { rpcRequest } from "../rpc";
import type { ConfigBatchWriteParams } from "../protocol/v2/ConfigBatchWriteParams";
import type { ConfigReadParams } from "../protocol/v2/ConfigReadParams";
import type { ConfigReadResponse } from "../protocol/v2/ConfigReadResponse";
import type { ConfigRequirementsReadResponse } from "../protocol/v2/ConfigRequirementsReadResponse";
import type { ConfigValueWriteParams } from "../protocol/v2/ConfigValueWriteParams";
import type { ConfigWriteResponse } from "../protocol/v2/ConfigWriteResponse";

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
