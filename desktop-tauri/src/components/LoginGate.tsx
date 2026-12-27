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
 * Full-screen sign-in shown until the router accepts an API key. Users may
 * optionally override the router base URL before signing in.
 */
export function LoginGate({ status, onLoggedIn }: LoginGateProps) {
  const defaultBaseUrl = (status.baseUrl || "").trim();
  const [apiKey, setApiKey] = useState("");
  const [routerUrl, setRouterUrl] = useState(defaultBaseUrl);
  const [showRouterUrl, setShowRouterUrl] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorTarget, setErrorTarget] = useState<"apiKey" | "routerUrl" | null>(null);
  const [pendingFocus, setPendingFocus] = useState<"apiKey" | "routerUrl" | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const routerUrlRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    setRouterUrl(defaultBaseUrl);
  }, [defaultBaseUrl]);

  useEffect(() => {
    if (busy || !pendingFocus) return;
    if (pendingFocus === "routerUrl" && !showRouterUrl) return;
    const el = pendingFocus === "routerUrl" ? routerUrlRef.current : inputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
    setPendingFocus(null);
  }, [busy, pendingFocus, showRouterUrl]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const key = apiKey.trim();
    if (!key) {
      setError("Enter your API key.");
      setErrorTarget("apiKey");
      setPendingFocus("apiKey");
      return;
    }
    const trimmedUrl = routerUrl.trim();
    const customUrl =
      trimmedUrl && trimmedUrl !== defaultBaseUrl ? trimmedUrl : undefined;
    setBusy(true);
    setError(null);
    setErrorTarget(null);
    try {
      const result = customUrl
        ? await providerLogin(key, customUrl)
        : await providerLogin(key);
      // Drop the secret from component state before the app mounts.
      setApiKey("");
      onLoggedIn(result.status);
    } catch (err) {
      const providerErr =
        err instanceof ProviderError ? err : new ProviderError("unknown", String(err));
      const isUrlError =
        providerErr.code === "invalid_input" && /\bbase url\b/i.test(providerErr.message);
      setError(describeProviderError(providerErr));
      setErrorTarget(isUrlError ? "routerUrl" : "apiKey");
      if (isUrlError) {
        setShowRouterUrl(true);
      }
      setBusy(false);
      setPendingFocus(isUrlError ? "routerUrl" : "apiKey");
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
              if (error) {
                setError(null);
                setErrorTarget(null);
              }
            }}
            aria-invalid={error && errorTarget !== "routerUrl" ? true : undefined}
            aria-describedby={error && errorTarget !== "routerUrl" ? "login-error login-note" : "login-note"}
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

        <button
          type="button"
          onClick={() => setShowRouterUrl((prev) => !prev)}
          aria-expanded={showRouterUrl}
          aria-controls="login-router-url-panel"
          disabled={busy}
          style={{
            alignSelf: "flex-start",
            marginTop: 10,
            padding: "4px 0",
            border: 0,
            background: "transparent",
            color: "var(--text-muted)",
            font: "inherit",
            fontSize: 12,
            cursor: busy ? "default" : "pointer",
          }}
        >
          {showRouterUrl ? "Hide router URL" : "Router URL"}
        </button>

        {showRouterUrl && (
          <div id="login-router-url-panel" style={{ marginTop: 6 }}>
            <label
              className="login-label"
              htmlFor="login-router-url"
              style={{ display: "block" }}
            >
              Router URL
            </label>
            <input
              id="login-router-url"
              ref={routerUrlRef}
              className="login-input"
              style={{ paddingRight: 12 }}
              type="url"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="https://router.example/v1"
              value={routerUrl}
              onChange={(event) => {
                setRouterUrl(event.target.value);
                if (error) {
                  setError(null);
                  setErrorTarget(null);
                }
              }}
              aria-invalid={error && errorTarget === "routerUrl" ? true : undefined}
              aria-describedby={
                error && errorTarget === "routerUrl"
                  ? "login-error login-router-url-hint"
                  : "login-router-url-hint"
              }
              disabled={busy}
            />
            <p
              id="login-router-url-hint"
              style={{
                margin: "4px 0 0",
                color: "var(--text-faint)",
                fontSize: 12,
                lineHeight: 1.4,
              }}
            >
              Optional. Leave as default or enter an https:// endpoint (http:// is allowed for localhost).
            </p>
          </div>
        )}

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
