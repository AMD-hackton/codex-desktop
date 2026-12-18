import { rpcRequest } from "../rpc";
import type { UserInput } from "../protocol/v2/UserInput";
import type { TurnStartParams } from "../protocol/v2/TurnStartParams";
import type { TurnStartResponse } from "../protocol/v2/TurnStartResponse";
import type { TurnSteerParams } from "../protocol/v2/TurnSteerParams";
import type { TurnSteerResponse } from "../protocol/v2/TurnSteerResponse";
import type { TurnInterruptParams } from "../protocol/v2/TurnInterruptParams";
import type { TurnInterruptResponse } from "../protocol/v2/TurnInterruptResponse";

let nextClientMessageSeq = 0;

export function createClientUserMessageId(): string {
  nextClientMessageSeq += 1;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `cmsg-${crypto.randomUUID()}`;
  }
  return `cmsg-${Date.now()}-${nextClientMessageSeq}`;
}

export function userInputContentSignature(content: unknown): string {
  if (!Array.isArray(content) || content.length === 0) return "";
  const normalized: Array<Record<string, string>> = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const rec = part as Record<string, unknown>;
    const type = typeof rec.type === "string" ? rec.type : "";
    if (!type) continue;
    const entry: Record<string, string> = { type };
    if (typeof rec.text === "string") entry.text = rec.text;
    if (typeof rec.path === "string") entry.path = rec.path;
    if (typeof rec.url === "string") entry.url = rec.url;
    if (typeof rec.name === "string") entry.name = rec.name;
    normalized.push(entry);
  }
  return normalized.length > 0 ? JSON.stringify(normalized) : "";
}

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
