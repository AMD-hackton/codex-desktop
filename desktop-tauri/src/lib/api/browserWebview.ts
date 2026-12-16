import { invoke } from "@tauri-apps/api/core";

export type BrowserBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
};

export type BrowserWebviewStateEvent = {
  sessionId: string;
  url?: string;
  title?: string;
  loading?: boolean;
};

let cachedSupport: boolean | null = null;
let inflightSupport: Promise<boolean> | null = null;

export async function isBrowserWebviewSupported(): Promise<boolean> {
  if (cachedSupport !== null) return cachedSupport;
  if (!inflightSupport) {
    inflightSupport = invoke<boolean>("browser_webview_supported")
      .then((res) => {
        const supported = res === true;
        cachedSupport = supported;
        return supported;
      })
      .catch(() => {
        cachedSupport = false;
        return false;
      })
      .finally(() => {
        inflightSupport = null;
      });
  }
  return inflightSupport;
}

export async function syncBrowserWebview(params: {
  sessionId: string;
  url: string;
  bounds: BrowserBounds;
  visible: boolean;
}): Promise<void> {
  await invoke("browser_webview_sync", params);
}

export async function reloadBrowserWebview(sessionId: string): Promise<void> {
  await invoke("browser_webview_reload", { sessionId });
}

export async function closeBrowserWebview(sessionId: string): Promise<void> {
  await invoke("browser_webview_close", { sessionId });
}

export async function openExternalUrl(url: string): Promise<void> {
  await invoke("open_external_url", { url });
}

export async function listenBrowserWebviewState(
  handler: (event: BrowserWebviewStateEvent) => void,
): Promise<() => void> {
  try {
    const { listen } = await import("@tauri-apps/api/event");
    return await listen<BrowserWebviewStateEvent>(
      "desktop://browser-webview-state",
      (event) => {
        if (event.payload && typeof event.payload === "object") {
          handler(event.payload);
        }
      },
    );
  } catch {
    return () => {};
  }
}
