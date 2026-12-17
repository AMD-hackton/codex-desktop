# Web tools

Web tools in **Settings > Integrations > Web tools** exposes 9Router-backed **Web search** and **Web fetch** integrations for router-authenticated sessions. On router-authenticated boot (`launch --gate` after sign-in), Codex Desktop automatically installs `$CODEX_HOME/web-tools/bin/web_tools.py`, `$CODEX_HOME/skills/codex-web-search/SKILL.md`, `$CODEX_HOME/skills/codex-web-fetch/SKILL.md`, and built-in skills (`$CODEX_HOME/skills/academic-research-suite/` with `.builtin-skills.json` stamp; leaving non-gate baseline launches and their `Skills 3` count untouched), discovers available search and fetch providers via `GET {base}/models/web`, lets the user toggle `Enable Web search` / `Enable Web fetch` in sync with **Settings > Plugins > Skills**, and keeps the router base URL and API key hidden from the UI and logs.

## Sub-features

- `web-tools-auto-install` installs `$CODEX_HOME/web-tools/bin/web_tools.py`, `$CODEX_HOME/skills/codex-web-search/SKILL.md`, and `$CODEX_HOME/skills/codex-web-fetch/SKILL.md` automatically on router-authenticated boot (`--gate` only, alongside built-in `$CODEX_HOME/skills/academic-research-suite/`); non-gate baseline runs do not install these files and keep `Skills 3`.
- `web-tools-panel` opens **Settings > Integrations > Web tools** (`Web tools` rail tab under `Integrations`), lists discovered `webSearch` (`search-combo`, `tavily/search`) and `webFetch` (`fetch-combo`, `jina-reader/fetch`) provider chips from `provider_list_web_models` (`GET {base}/models/web`), provides a `Refresh` button to re-query providers, and never displays the router base URL or API key.
- `web-tools-toggles-sync` provides `Enable Web search` and `Enable Web fetch` `role="switch"` controls persisted via `skills/config/write` and kept bidirectionally in sync with `codex-web-search` and `codex-web-fetch` under **Settings > Plugins > Skills**.
- `web-tools-cli-execution` runs the generated `$CODEX_HOME/web-tools/bin/web_tools.py` CLI (`models`, `search`, `fetch`) directly against the fake 9Router loopback server using `CODEX_PROVIDER_BASE_URL` and `CODEX_PROVIDER_API_KEY` (`CODEX_PROVIDER_API_KEY_ENV`), verifying auto-discovery (`search-combo` / `fetch-combo`), response JSON shapes, and zero key leakage in stdout, stderr, or `logs/fake-router.jsonl`.

## How to get to it (user POV)

- Sign in through the **Welcome to Codex** router gate (`launch --gate`), then open `Settings` from `IconRail` (`Settings`), TopBar (`More` → `Settings`), or `desktop://settings` (`CmdOrCtrl+,`), and select `Web tools` under `Integrations`.
- In **Settings > Integrations > Web tools**, inspect the discovered provider chips (`search-combo`, `tavily/search`, `fetch-combo`, `jina-reader/fetch`), click `Refresh` to re-fetch `/v1/models/web`, and toggle `Enable Web search` or `Enable Web fetch`.
- Switch to **Settings > Integrations > Plugins** → **Skills** to confirm `codex-web-search` and `codex-web-fetch` appear with `User` scope and mirror the switch state set in **Web tools**.

## Driving it with control-desktop

Preconditions:

- Gate instance `$RUN_ID` is launched with `.cursor/skills/verify-codex-desktop/scripts/control-desktop launch --run-id $RUN_ID --gate` (which starts the fake 9Router loopback server serving `/v1/models`, `/v1/models/web`, `POST /v1/search`, and `POST /v1/web/fetch` and exports `CODEX_PROVIDER_BASE_URL`, `CODEX_PROVIDER_API_KEY`, and `CODEX_PROVIDER_API_KEY_ENV` to the engine once logged in).
- Non-gate baseline isolation is verified separately with a default `launch` (without `--gate`) confirming `$CODEX_HOME/web-tools/` is not created and **Settings > Integrations > Plugins** still reports `Skills 3`.
- Shorthand: `CTL=.cursor/skills/verify-codex-desktop/scripts/control-desktop`, `B="$CTL browser"`, and `P=/tmp/codex-desktop-proofs/$RUN_ID/web-tools`.

- **Sign in through the router gate and verify auto-install on disk.** Sign in using `router_bridge.FAKE_VALID_KEY`: write the key to `/tmp/fake-router.key` (`printf %s sk-fake-router-valid-0123456789 > /tmp/fake-router.key`), run `$B wait --run-id $RUN_ID --role heading --name "Welcome to Codex"`, `$B fill --run-id $RUN_ID --role textbox --name "API key" --value-file /tmp/fake-router.key`, `$B click --run-id $RUN_ID --role button --name "Continue"`, and `$B wait --run-id $RUN_ID --role img --name "Connected" --exact`. Verify the auto-installed files exist under `/tmp/codex-desktop-verify-$RUN_ID/codex-home/`:
  - `web-tools/bin/web_tools.py`
  - `skills/codex-web-search/SKILL.md`
  - `skills/codex-web-fetch/SKILL.md`
- **Open Settings > Integrations > Web tools and verify discovered providers.** Run `$B click --run-id $RUN_ID --role button --name "Settings" --exact`, `$B click --run-id $RUN_ID --role tab --name "Web tools" --exact`, and wait for `$B wait --run-id $RUN_ID --role switch --name "Enable Web search" --exact` and `$B wait --run-id $RUN_ID --role switch --name "Enable Web fetch" --exact`. Confirm discovered provider chips render (`search-combo`, `tavily/search`, `fetch-combo`, `jina-reader/fetch`), click `$B click --run-id $RUN_ID --role button --name "Refresh" --exact` to re-query `GET /v1/models/web`, and verify the ARIA snapshot contains neither the loopback base URL (`127.0.0.1` / `router.mesosfer.cloud`) nor the API key.
- **Verify toggle sync with Settings > Plugins > Skills.** Toggle `$B click --run-id $RUN_ID --role switch --name "Enable Web search" --exact` (switches OFF via `skills/config/write`). Switch to Plugins (`$B click --run-id $RUN_ID --role tab --name "Plugins" --exact`) and open the counted Skills sub-tab (`$B click --run-id $RUN_ID --role tab --name Skills`): confirm `codex-web-search` is switched OFF and `codex-web-fetch` is switched ON. Toggle `$B click --run-id $RUN_ID --role switch --name "Enable codex-web-search" --exact` back ON in Skills, return to `$B click --run-id $RUN_ID --role tab --name "Web tools" --exact`, and verify `Enable Web search` is checked again.
- **Execute generated `web_tools.py` CLI directly against the fake loopback router.** Read `baseUrl` from `/tmp/codex-desktop-verify-$RUN_ID/codex-home/desktop-provider.json` and run `web_tools.py` with `CODEX_PROVIDER_BASE_URL="$BASE_URL"`, `CODEX_PROVIDER_API_KEY="sk-fake-router-valid-0123456789"`, and `CODEX_PROVIDER_API_KEY_ENV="CODEX_PROVIDER_API_KEY"` (`WT=/tmp/codex-desktop-verify-$RUN_ID/codex-home/web-tools/bin/web_tools.py`):
  - `python3 -B "$WT" models` → returns discovered `webSearch` (`search-combo`, `tavily/search`) and `webFetch` (`fetch-combo`, `jina-reader/fetch`) models.
  - `python3 -B "$WT" search --query "codex desktop"` → auto-discovers `search-combo`, calls `POST /v1/search`, and returns JSON with `provider: "search-combo"`, `query: "codex desktop"`, and `results[0].title == "Result for codex desktop"`.
  - `python3 -B "$WT" fetch --url "https://example.com"` → auto-discovers `fetch-combo`, calls `POST /v1/web/fetch`, and returns JSON with `provider: "fetch-combo"`, `url: "https://example.com"`, `title: "Example Domain"`, and `content.text` containing `"Fetched content from https://example.com"`.
  - Confirm stdout, stderr, and `/tmp/codex-desktop-verify-$RUN_ID/logs/fake-router.jsonl` never contain `sk-fake-router-valid-0123456789` (only `auth_ok` booleans appear in `fake-router.jsonl`).
- **Verify non-gate baseline isolation.** On a non-gate `launch --run-id $BASE_ID`, confirm `/tmp/codex-desktop-verify-$BASE_ID/codex-home/web-tools` does not exist and **Settings > Integrations > Plugins** still shows `Skills 3` (only the three baseline skills).
- **Proof.** Before `cleanup`, capture `$B snapshot --run-id $RUN_ID --aria --path $P/web-tools.aria.txt`, `$B screenshot --run-id $RUN_ID --path $P/web-tools.png`, `$CTL inspect-state --run-id $RUN_ID --path $P/state.json`, and save the `web_tools.py` CLI JSON outputs and `fake-router.jsonl` excerpt under `$P/`.

## Gotchas

- Auto-install of `web-tools/bin/web_tools.py` and `skills/codex-web-{search,fetch}/SKILL.md` only runs on router-authenticated boot (`--gate` with a valid login); a default non-gate `launch` intentionally skips auto-install so baseline recipes continue to observe `Skills 3`.
- `cleanup --run-id $RUN_ID` deletes `/tmp/codex-desktop-verify-$RUN_ID/` and stops the fake loopback router; inspect `$CODEX_HOME/web-tools/`, `$CODEX_HOME/skills/`, `logs/fake-router.jsonl`, and run the direct `web_tools.py` CLI checks **before** calling `cleanup`.
- Keep `--exact` on `--role tab --name "Web tools" --exact` and `--role tab --name "Plugins" --exact` (Settings rail tabs), and omit `--exact` on `--role tab --name Skills` (counted `Skills <N>` sub-tab).
- Never pass a real router API key via `--value` or echo it in logs/proofs; use `--value-file` for login and pass `CODEX_PROVIDER_API_KEY` via environment variables when invoking `web_tools.py`.
