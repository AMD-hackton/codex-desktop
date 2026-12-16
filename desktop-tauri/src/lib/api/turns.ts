import { rpcRequest } from "../rpc";
import type { UserInput } from "../protocol/v2/UserInput";
import type { TurnStartParams } from "../protocol/v2/TurnStartParams";
import type { TurnStartResponse } from "../protocol/v2/TurnStartResponse";
import type { TurnSteerParams } from "../protocol/v2/TurnSteerParams";
import type { TurnSteerResponse } from "../protocol/v2/TurnSteerResponse";
import type { TurnInterruptParams } from "../protocol/v2/TurnInterruptParams";
import type { TurnInterruptResponse } from "../protocol/v2/TurnInterruptResponse";

export function textInput(text: string): UserInput {
  return { type: "text", text, text_elements: [] };
}

export function localImageInput(path: string): UserInput {
  return { type: "localImage", path };
}

export function imageUrlInput(url: string): UserInput {
  return { type: "image", url };
}

export function mentionInput(name: string, path: string): UserInput {
  return { type: "mention", name, path };
}

export function skillInput(name: string, path: string): UserInput {
  return { type: "skill", name, path };
}

export function startTurn(params: TurnStartParams): Promise<TurnStartResponse> {
  return rpcRequest<TurnStartResponse>("turn/start", params);
}

export function steerTurn(params: TurnSteerParams): Promise<TurnSteerResponse> {
  return rpcRequest<TurnSteerResponse>("turn/steer", params);
}

export function interruptTurn(params: TurnInterruptParams): Promise<TurnInterruptResponse> {
  return rpcRequest<TurnInterruptResponse>("turn/interrupt", params);
}
