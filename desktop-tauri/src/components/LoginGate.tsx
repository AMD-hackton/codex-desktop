import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  describeProviderError,
  providerLogin,
  ProviderError,
} from "../lib/api/provider";
import type { ProviderStatus } from "../lib/api/provider";
import { CodexMark } from "./icons";
import "./login-gate.css";

export type LoginGateProps = {
  status: ProviderStatus;
  onLoggedIn(status: ProviderStatus): void;
};

/**
 * Full-screen sign-in shown until the router accepts an API key. The router
 * base URL is fixed by the build and intentionally never shown here.
 */
export function LoginGate({ onLoggedIn }: LoginGateProps) {
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const key = apiKey.trim();
    if (!key) {
      setError("Enter your API key.");
      inputRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await providerLogin(key);
      // Drop the secret from component state before the app mounts.
      setApiKey("");
      onLoggedIn(result.status);
    } catch (err) {
      setError(
        describeProviderError(
          err instanceof ProviderError ? err : new ProviderError("unknown", String(err)),
        ),
      );
      setBusy(false);
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  };

  return (
    <main className="login-gate">
      <div className="login-backdrop" aria-hidden="true" inert>
        <div className="lb-side">
          <span className="lb-pill lb-w60" />
          <span className="lb-row lb-w80" />
          <span className="lb-row lb-w70 lb-active" />
          <span className="lb-row lb-w85" />
          <span className="lb-row lb-w60" />
          <span className="lb-row lb-w75" />
          <span className="lb-row lb-w50" />
        </div>
        <div className="lb-main">
          <div className="lb-bar" />
          <div className="lb-transcript">
            <span className="lb-bubble lb-user" />
            <span className="lb-bubble lb-bot lb-l1" />
            <span className="lb-bubble lb-bot lb-l2" />
            <span className="lb-bubble lb-user lb-short" />
            <span className="lb-bubble lb-bot lb-l3" />
          </div>
          <div className="lb-composer">
            <span className="lb-line" />
            <span className="lb-send" />
          </div>
        </div>
      </div>
      <div className="login-veil" aria-hidden="true" />
      <div className="login-drag" data-tauri-drag-region aria-hidden="true" />
      <form className="login-card" onSubmit={submit} aria-labelledby="login-title" noValidate>
        <div className="login-mark">
          <CodexMark size={30} />
        </div>
        <h1 id="login-title" className="login-title">
          Welcome to Codex
        </h1>
        <p className="login-lead">Enter your API key to get started.</p>

        <label className="login-label" htmlFor="login-api-key">
          API key
        </label>
        <div className="login-field">
          <input
            id="login-api-key"
            ref={inputRef}
            className="login-input"
            type={reveal ? "text" : "password"}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="sk-…"
            value={apiKey}
            onChange={(event) => {
              setApiKey(event.target.value);
              if (error) setError(null);
            }}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "login-error login-note" : "login-note"}
            disabled={busy}
          />
          <button
            type="button"
            className="login-eye"
            onClick={() => setReveal((v) => !v)}
            aria-label={reveal ? "Hide API key" : "Show API key"}
            aria-pressed={reveal}
            disabled={busy}
          >
            <svg
              width="17"
              height="17"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
              <circle cx="12" cy="12" r="3" />
              {reveal && <path d="M4 20 20 4" />}
            </svg>
          </button>
        </div>

        {error && (
          <p id="login-error" role="alert" className="login-error">
            {error}
          </p>
        )}

        <button type="submit" className="login-submit" disabled={busy} aria-busy={busy}>
          {busy && <span className="login-spinner" aria-hidden="true" />}
          {busy ? "Signing in…" : "Continue"}
        </button>

        <p id="login-note" className="login-note">
          Stored on this computer in plaintext (owner-only file permissions).
          Log out in Settings to remove it.
        </p>
      </form>
    </main>
  );
}
