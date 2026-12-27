import { invoke } from "@tauri-apps/api/core";

/** Mirrors `provider::ProviderStatus` in `src-tauri/src/provider.rs`. */
export type ProviderStatus = {
  /** Router base URL (fixed by the build / environment; read-only in the UI). */
  baseUrl: string;
  loggedIn: boolean;
  /** `file`: `desktop-provider.json` (Log out clears it); `environment`: not clearable here. */
  source: "none" | "file" | "environment";
  /** Masked key such as `sk-…abcd`; the full key never leaves Rust. */
  keyMasked: string | null;
  model: string | null;
  contextLength: number | null;
  contextFromEnv?: boolean;
  autoCompactPercent?: number;
  name: string | null;
  /** Where the plaintext key is stored, when it is stored by this app. */
  keyFile: string | null;
};

/** Mirrors `router::RouterModel`. */
export type RouterModel = {
  id: string;
  ownedBy: string | null;
  contextLength: number | null;
};

/** Mirrors `router::RouterWebModel`. */
export type RouterWebModel = {
  id: string;
  kind: "webSearch" | "webFetch";
  ownedBy: string | null;
};

export type ProviderLoginResult = {
  status: ProviderStatus;
  models: RouterModel[];
};

export type ProviderErrorCode =
  | "invalid_input"
  | "invalid_key"
  | "forbidden"
  | "network"
  | "bad_response"
  | "storage"
  | "unknown";

/** Typed failure of a provider command (`RouterError` in Rust: `{ code, message }`). */
export class ProviderError extends Error {
  code: ProviderErrorCode;
  constructor(code: ProviderErrorCode, message: string) {
    super(message);
    this.name = "ProviderError";
    this.code = code;
  }
}

function toProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  if (err && typeof err === "object" && "message" in err) {
    const { code, message } = err as { code?: unknown; message?: unknown };
    return new ProviderError(
      typeof code === "string" ? (code as ProviderErrorCode) : "unknown",
      String(message),
    );
  }
  return new ProviderError("unknown", err instanceof Error ? err.message : String(err));
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (err) {
    throw toProviderError(err);
  }
}

export function providerStatus(): Promise<ProviderStatus> {
  return call<ProviderStatus>("provider_status");
}

/**
 * `GET {base}/models`, performed by Rust (the webview cannot: CORS). With no
 * arguments it uses the configured base URL and the stored key.
 */
export function providerListModels(args?: {
  baseUrl?: string;
  apiKey?: string;
}): Promise<RouterModel[]> {
  return call<RouterModel[]>("provider_list_models", {
    baseUrl: args?.baseUrl ?? null,
    apiKey: args?.apiKey ?? null,
  });
}

/**
 * `GET {base}/models/web`, performed by Rust (the webview cannot: CORS). With
 * no arguments it uses the configured base URL and the stored key.
 */
export function providerListWebModels(args?: {
  baseUrl?: string;
  apiKey?: string;
}): Promise<RouterWebModel[]> {
  return call<RouterWebModel[]>("provider_list_web_models", {
    baseUrl: args?.baseUrl ?? null,
    apiKey: args?.apiKey ?? null,
  });
}

/** Validates the key against the router, stores it and returns the model list. */
export function providerLogin(
  apiKey: string,
  baseUrl?: string,
): Promise<ProviderLoginResult> {
  const trimmedBaseUrl = baseUrl?.trim();
  return call<ProviderLoginResult>("provider_login", {
    apiKey,
    ...(trimmedBaseUrl ? { baseUrl: trimmedBaseUrl } : {}),
  });
}

export function providerSelectModel(
  model: string,
  contextLength?: number | null,
): Promise<ProviderStatus> {
  return call<ProviderStatus>("provider_select_model", {
    model,
    contextLength: contextLength ?? null,
  });
}

export function providerSetAutoCompactPercent(
  percent: number,
): Promise<ProviderStatus> {
  return call<ProviderStatus>("provider_set_auto_compact_percent", {
    percent,
  });
}

export function providerLogout(): Promise<ProviderStatus> {
  return call<ProviderStatus>("provider_logout");
}

/** Human text for a failed provider command, never containing the key. */
export function describeProviderError(err: ProviderError): string {
  switch (err.code) {
    case "invalid_key":
      return "The router rejected this API key. Check it and try again.";
    case "forbidden":
      return err.message || "This provider action is not allowed from this window.";
    case "network":
      return `Could not reach the router: ${err.message}`;
    case "bad_response":
      return `The router sent an unexpected answer: ${err.message}`;
    case "storage":
      return `The key was valid but could not be saved: ${err.message}`;
    default:
      return err.message;
  }
}

/** Human text for a failed logout command, without login-specific phrasing. */
export function describeLogoutError(err: unknown): string {
  const providerErr = toProviderError(err);
  switch (providerErr.code) {
    case "forbidden":
      return providerErr.message || "Logging out is not allowed from this window.";
    case "storage":
      return `Could not remove the stored API key: ${providerErr.message}`;
    default:
      return providerErr.message || "Could not log out.";
  }
}
