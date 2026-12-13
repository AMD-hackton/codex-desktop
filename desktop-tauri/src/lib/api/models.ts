import { rpcRequest } from "../rpc";
import type { Model } from "../protocol/v2/Model";
import type { ModelListParams } from "../protocol/v2/ModelListParams";
import type { ModelListResponse } from "../protocol/v2/ModelListResponse";

/**
 * List the models available to the current account.
 *
 * Omit `params` (or pass an empty object) to let the engine apply its
 * own defaults for pagination and hidden models.
 */
export function listModels(params?: ModelListParams): Promise<ModelListResponse> {
  return rpcRequest<ModelListResponse>("model/list", params ?? {});
}

/**
 * Return the reasoning effort values the given model supports, in the order
 * the engine reports them. Models with no reported options (or callers
 * holding a partial model object) yield an empty array.
 */
export function reasoningEffortsFor(model: Model): string[] {
  const options = model.supportedReasoningEfforts ?? [];
  return options.map((option) => option.reasoningEffort);
}
