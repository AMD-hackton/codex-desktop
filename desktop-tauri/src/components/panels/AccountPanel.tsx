import { useEffect, useState } from "react";
import { batchWriteConfig } from "../../lib/api/config";
import {
  describeProviderError,
  providerLogout,
  providerStatus,
  ProviderError,
} from "../../lib/api/provider";
import type { ProviderStatus } from "../../lib/api/provider";

/**
 * Settings > Account: masked key and Log out. Logging out clears the stored key in Rust, stops the engine and
 * reloads the webview so the sign-in gate takes over from a clean slate.
 */
export function AccountPanel({ open }: { open: boolean }) {
  const [status, setStatus] = useState<ProviderStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    providerStatus()
      .then((next) => {
        if (cancelled) return;
        setStatus(next);
        setUnavailable(false);
      })
      .catch(() => {
        if (!cancelled) setUnavailable(true);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const logout = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await batchWriteConfig({
        reloadUserConfig: false,
        edits: [
          { keyPath: "model_context_window", value: null, mergeStrategy: "replace" },
          { keyPath: "model_auto_compact_token_limit", value: null, mergeStrategy: "replace" },
        ],
      }).catch(() => {});
      await providerLogout();
      window.location.reload();
    } catch (err) {
      setError(
        describeProviderError(
          err instanceof ProviderError ? err : new ProviderError("unknown", String(err)),
        ),
      );
      setBusy(false);
    }
  };

  return (
    <div className="settings-section">
      <h3 className="settings-section-title">Account</h3>
      {unavailable && (
        <p className="muted">Account management is only available in the desktop shell.</p>
      )}
      {status && (
        <>
          <dl className="settings-grid">
            <dt>API key</dt>
            <dd>
              <code>{status.keyMasked ?? (status.loggedIn ? "set in environment" : "not set")}</code>
            </dd>
          </dl>
          {status.source === "file" && (
            <p className="muted">
              The key is stored on this computer in plaintext, readable only by your
              user account. Logging out deletes it.
            </p>
          )}
          {status.source === "environment" ? (
            <p className="muted">
              The key comes from <code>CODEX_DESKTOP_API_KEY</code>; unset it to sign out.
            </p>
          ) : (
            <button
              type="button"
              className="settings-danger-button"
              onClick={() => void logout()}
              disabled={busy || !status.loggedIn}
            >
              {busy ? "Logging out…" : "Log out"}
            </button>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="settings-error">
          {error}
        </p>
      )}
    </div>
  );
}
