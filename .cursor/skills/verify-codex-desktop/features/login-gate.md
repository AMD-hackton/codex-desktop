# Router login gate

Before the engine starts, the app shows a full-screen **Welcome to Codex** gate until the router accepts an API key. After login the app boots with the router provider, the composer model picker lists the router's models (default: the first, e.g. `auto`), and Settings > Account shows a masked key (no base URL) and **Log out**.

## Features

- `login-gate-first-launch` — a launch with no stored key shows the gate; no router/base URL is shown, only an API key field.
- `login-gate-wrong-key` — a rejected key shows an inline `invalid_key` error and stays on the gate.
- `login-gate-right-key` — a valid key boots the app (`Connected` dot) with the router's first model selected.
- `login-model-picker` — the model picker lists every id from `GET {base}/models`.
- `login-account-logout` — Settings > Account shows `sk-…xxxx`, **Log out** returns to the gate and removes `apiKey` from `desktop-provider.json`.

## Launch modes

- Default `launch` behaves as "signed in through the environment" (no gate, no provider): all other recipes are unchanged.
- `launch --gate` starts logged out. Without `--router-url` the daemon starts a fake OpenAI-style router on loopback; its only valid key is the public constant `sk-fake-router-valid-0123456789` (`router_bridge.FAKE_VALID_KEY`), and it advertises `auto` and `fake-large`.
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
$CTL browser click --run-id $RUN_ID --role button --name "auto" --exact      # opens the picker
$CTL browser wait --run-id $RUN_ID --text "fake-large"
$CTL browser click --run-id $RUN_ID --role button --name "Settings" --exact
$CTL browser click --run-id $RUN_ID --role tab --name "Account" --exact
$CTL browser wait --run-id $RUN_ID --text "sk-…6789"
$CTL browser click --run-id $RUN_ID --role button --name "Log out" --exact
$CTL browser wait --run-id $RUN_ID --role heading --name "Welcome to Codex"
$CTL cleanup --run-id $RUN_ID
```

Expected side effects: `<codex-home>/desktop-provider.json` has mode `600` and an `apiKey` while signed in, and no `apiKey` after Log out. `logs/fake-router.jsonl` records `auth_ok` booleans only (never the key).

## Unverified here

The Rust commands (`provider_*`, `src-tauri/src/{router,provider}.rs`) are re-implemented in `scripts/router_bridge.py`; the Rust itself is not compiled in this VM.
