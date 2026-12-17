import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { initAppearance } from "./lib/appearance";
import { LoginGate } from "./components/LoginGate";
import { providerStatus } from "./lib/api/provider";
import type { ProviderStatus } from "./lib/api/provider";
import "./app.css";
import "./styles/tokens.css";
import "./styles/motion.css";

/**
 * Decides between the sign-in gate and the app. The engine is only started
 * (`app_start`, inside `App`) once the router accepts a key. Plain `vite`
 * outside the Tauri shell has no `provider_status` command; there the gate is
 * skipped and the app behaves as before.
 */
function Root() {
  const [status, setStatus] = useState<ProviderStatus | "unavailable" | null>(null);

  useEffect(() => {
    let cancelled = false;
    providerStatus()
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch((err: unknown) => {
        console.warn("provider_status failed; skipping the login gate:", err);
        if (!cancelled) setStatus("unavailable");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (status === null) return null;
  if (status !== "unavailable" && !status.loggedIn) {
    return <LoginGate status={status} onLoggedIn={setStatus} />;
  }
  return <App />;
}

initAppearance();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>,
);
