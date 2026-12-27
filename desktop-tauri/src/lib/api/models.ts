import { rpcRequest } from "../rpc";
import type { Model } from "../protocol/v2/Model";
import type { ModelListParams } from "../protocol/v2/ModelListParams";
import type { ModelListResponse } from "../protocol/v2/ModelListResponse";

const MAX_MODEL_LIST_PAGES = 10;

/**
 * List the models available to the current account.
 *
 * Omit `params` (or pass an empty object) to let the engine apply its
 * own defaults for pagination and hidden models. When `params.cursor` is not
 * explicitly provided, follows `nextCursor` across up to 10 pages with a
 * cycle guard.
 */
export async function listModels(params?: ModelListParams): Promise<ModelListResponse> {
  const baseParams: ModelListParams = params ?? {};
  const hasExplicitCursor =
    params !== undefined && params.cursor !== undefined && params.cursor !== null;
  if (hasExplicitCursor) {
    return rpcRequest<ModelListResponse>("model/list", baseParams);
  }

  const models: Model[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;

  for (let page = 0; page < MAX_MODEL_LIST_PAGES; page += 1) {
    const requestParams: ModelListParams =
      cursor !== null ? { ...baseParams, cursor } : baseParams;
    const response = await rpcRequest<ModelListResponse>("model/list", requestParams);
    if (Array.isArray(response?.data)) {
      models.push(...response.data);
    }
    const nextCursor = response?.nextCursor ?? null;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      return { data: models, nextCursor: null };
    }
    if (page === MAX_MODEL_LIST_PAGES - 1) {
      return { data: models, nextCursor };
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return { data: models, nextCursor: cursor };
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
