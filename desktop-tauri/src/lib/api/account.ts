import { rpcRequest } from "../rpc";
import type {
  CancelLoginAccountParams,
  CancelLoginAccountResponse,
  GetAccountParams,
  GetAccountRateLimitsResponse,
  GetAccountResponse,
  LoginAccountParams,
  LoginAccountResponse,
  LogoutAccountResponse,
} from "../protocol/v2";

/** Reads the current account state, optionally forcing a proactive token refresh. */
export function readAccount(params: GetAccountParams = {}): Promise<GetAccountResponse> {
  return rpcRequest<GetAccountResponse>("account/read", params);
}

/** Starts an API-key, ChatGPT, device-code, or externally supplied token login. */
export function startLogin(params: LoginAccountParams): Promise<LoginAccountResponse> {
  return rpcRequest<LoginAccountResponse>("account/login/start", params);
}

/** Cancels an in-flight login by its login id. */
export function cancelLogin(
  params: CancelLoginAccountParams,
): Promise<CancelLoginAccountResponse> {
  return rpcRequest<CancelLoginAccountResponse>("account/login/cancel", params);
}

/** Clears the active account credentials. */
export function logout(): Promise<LogoutAccountResponse> {
  // Unit params: omit the params member entirely.
  return rpcRequest<LogoutAccountResponse>("account/logout", undefined);
}

/** Reads the current rate-limit snapshot, per-bucket limits, and reset credits. */
export function readRateLimits(): Promise<GetAccountRateLimitsResponse> {
  return rpcRequest<GetAccountRateLimitsResponse>("account/rateLimits/read");
}
