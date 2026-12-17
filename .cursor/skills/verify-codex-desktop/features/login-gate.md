# Router login gate

Before the engine starts, the app shows a full-screen **Welcome to Codex** gate until the router accepts an API key. After login the app boots with the router provider, the composer model picker lists the router's models (default: the first, e.g. `auto`), the selected model's `contextLength` is persisted in `desktop-provider.json` (and unpinned file-backed logins clear any stale global `model_context_window` / `model_auto_compact_token_limit` overrides to `null` at boot via `config/batchWrite` with `reloadUserConfig: true`, so each thread resolves the active model's per-model `context_window` and `auto_compact_token_limit` cleanly from `desktop-router-catalog.json` even across mid-thread model switches), switching models calls `provider_select_model` plus `thread/settings/update`, and Settings > Account shows a masked key (no base URL) and **Log out** (clearing those config overrides with `reloadUserConfig: false` before `provider_logout`).

## Features

- `login-gate-first-launch` — a launch with no stored key shows the gate; no router/base URL is shown, only an API key field.
- `login-gate-wrong-key` — a rejected key shows an inline `invalid_key` error and stays on the gate.
- `login-gate-right-key` — a valid key boots the app (`Connected` dot) with the router's first model (`auto`) and its `contextLength` (`200000`) selected.
- `login-model-picker` — the model picker lists every id from `GET {base}/models`; selecting another model calls `provider_select_model` to persist `model` and `contextLength` in `desktop-provider.json` (for unpinned file-backed logins) and updates the thread model via `thread/settings/update` without locking global `model_context_window` overrides.
- `login-context-window` — a fresh chat immediately shows `200k context` on the `ContextWindowMeter` pill after login; switching to `fake-large` updates the pill to `1M context` and recalculates `% context left` and the percentage-based `Auto-compact` token target (`85%` default) against the updated context window.
- `login-account-logout` — Settings > Account (`AccountPanel`) shows `sk-…xxxx`; **Log out** clears `model_context_window` and `model_auto_compact_token_limit` via `config/batchWrite` (`reloadUserConfig: false`) before calling `provider_logout`, returns to the gate, and removes `apiKey`, `model`, and `contextLength` from `desktop-provider.json`.

## Launch modes

- Default `launch` behaves as "signed in through the environment" (no gate, no provider): all other recipes are unchanged.
- `launch --gate` starts logged out. Without `--router-url` the daemon starts a fake OpenAI-style router on loopback; its only valid key is the public constant `sk-fake-router-valid-0123456789` (`router_bridge.FAKE_VALID_KEY`), and it advertises `auto` (`context_length: 200000`) and `fake-large` (`context_length: 1000000`). `router_bridge.py` reads `context_length` (falling back across `context_window`, `max_context_length`, `max_model_len`, `input_token_limit`), persists `contextLength` and `autoCompactPercent` (default `85`) in `desktop-provider.json`, exposes `contextFromEnv` (`True` only when `CODEX_DESKTOP_CONTEXT_WINDOW` is set to a positive signed 64-bit integer), and handles `provider_select_model` and `provider_set_auto_compact_percent`. Matching `provider.rs::overrides()`, `router_bridge.engine_env()` passes `CODEX_FAKE_CONTEXT_WINDOW` and percentage-derived `CODEX_FAKE_AUTO_COMPACT_TOKEN_LIMIT` to `fake-codex-server.py` only when `contextFromEnv` is `True`; for normal file-backed gate logins (`contextFromEnv: False`), the frontend clears global `model_context_window` and `model_auto_compact_token_limit` (`null`) at boot via `config/batchWrite` (`reloadUserConfig: true`) so per-model windows switch cleanly mid-thread.
- `launch --gate --router-url https://router.mesosfer.cloud/v1` runs against the real router. Keep real keys out of argv, logs and proofs: use `browser fill --value-file <path>` (reads and strips the file) and never `--value`.

## Recipe (CI-style, fake router)

```bash
CTL=.cursor/skills/verify-codex-desktop/scripts/control-desktop
RUN_ID=gate-$(date +%s)
$CTL launch --run-id $RUN_ID --gate
$CTL browser wait --run-id $RUN_ID --role heading --name "Welcome to Codex"
$CTL browser fill --run-id $RUN_ID --role textbox --name "API key" --value "sk-wrong-key-123456"
$CTL browser click --run-id $RUN_ID --role button --name "Continue"
$CTL browser wait --run-id $RUN_ID --text "The router rejected this API key"
printf %s sk-fake-router-valid-0123456789 > /tmp/fake-router.key
$CTL browser fill --run-id $RUN_ID --role textbox --name "API key" --value-file /tmp/fake-router.key
$CTL browser click --run-id $RUN_ID --role button --name "Continue"
$CTL browser wait --run-id $RUN_ID --role img --name "Connected" --exact
$CTL browser wait --run-id $RUN_ID --text "200k context" --exact          # fresh chat pill from auto's contextLength
$CTL browser click --run-id $RUN_ID --role button --name "auto" --exact  # opens the picker
$CTL browser wait --run-id $RUN_ID --text "fake-large"
$CTL browser click --run-id $RUN_ID --role menuitemradio --name "fake-large" --exact
$CTL browser wait --run-id $RUN_ID --text "1M context" --exact            # per-model 1M window without global config lock
$CTL browser fill --run-id $RUN_ID --role combobox --name "Message input" --exact --value "Reply with exactly: pong"
$CTL browser click --run-id $RUN_ID --role button --name "Send message" --exact
$CTL browser wait --run-id $RUN_ID --text "pong" --exact
$CTL browser wait --run-id $RUN_ID --text "95% context left" --exact      # 48k / 1M recalculated cleanly
$CTL browser click --run-id $RUN_ID --role button --name "Settings" --exact
$CTL browser click --run-id $RUN_ID --role tab --name "Account" --exact
$CTL browser wait --run-id $RUN_ID --text "sk-…6789"
$CTL browser click --run-id $RUN_ID --role button --name "Log out" --exact
$CTL browser wait --run-id $RUN_ID --role heading --name "Welcome to Codex"
$CTL cleanup --run-id $RUN_ID
```

Expected side effects: `<codex-home>/desktop-provider.json` has mode `600` and `apiKey`, `model`, and `contextLength` while signed in (`"auto"` / `200000` after login, updated via `provider_select_model` to `"fake-large"` / `1000000` after switching), plus `autoCompactPercent` when adjusted via `provider_set_auto_compact_percent`. `state.json` `config_overrides` clears global `model_context_window` and `model_auto_compact_token_limit` to `null` via `config/batchWrite` (`reloadUserConfig: true`) at boot (when `contextFromEnv` is `false`), and `AccountPanel` **Log out** writes `null` to both keys via `config/batchWrite` (`reloadUserConfig: false`) before `provider_logout` removes `apiKey`, `model`, and `contextLength` from `desktop-provider.json`. `logs/fake-router.jsonl` records `auth_ok` booleans only (never the key).

## Unverified here

The Rust commands (`provider_*`, including `provider_select_model` and `provider_set_auto_compact_percent`, `src-tauri/src/{router,provider}.rs`) are re-implemented in `scripts/router_bridge.py`; the Rust itself is not compiled in this VM.
