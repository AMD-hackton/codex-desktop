# Plugins

The Plugins page is a full-page view (sidebar `Plugins` item in the `IconRail`) that lists plugins from the engine's marketplaces, opens a plugin detail page, installs/uninstalls plugins, manages skills, and adds marketplaces. Anything that needs a ChatGPT login (connector/app-only plugins, the `Apps` section, a `Manage` link) is never shown.

## Sub-features

- `plugins-home` shows `Popular` and per-category sections of plugins with `+` / `Actions for <name>` controls, and hides connector-only plugins.
- `plugins-search-filter` filters by name/description/category via `Search plugins` and by install state via `Filter plugins`.
- `plugin-detail` opens the detail page (hero example prompts, `MCP servers`, `Skills`, `Information`) and `Try now` seeds the composer.
- `plugin-install-uninstall` installs from `+` or `Install` and uninstalls from `Actions for <name>`; failures surface in the error banner.
- `plugin-mcp-signin` shows `Sign-in required` and starts OAuth through `Sign in to <server>`.
- `skills-tab` lists skills with `Enable <name>` switches and a search filter.
- `add-marketplace` adds a marketplace from a git URL/path and shows a friendly error for reserved names.

## How to get to it (user POV)

- Click `Plugins` (`plug` icon) in the `IconRail`; click it again, `Chats`, a thread, `New chat`, or press `Escape` to return to chat.
- Click a plugin row to open its detail; click the `Plugins` breadcrumb or press `Escape` to return to the list.
- Use `Add` → `Add marketplace…`, `Refresh plugins`, the `Skills` tab, and `Filter plugins`.

## Driving it with control-desktop

Preconditions:

- Baseline instance `$RUN_ID` is launched (fake engine; it serves marketplace `openai-api-curated` with 13 plugins: skills-only `notes-helper`, `docs-writer`, `code-review-kit`, `data-viz`, `terraform-helper` (install always fails); MCP `github-mcp` (pre-installed), `sentry-mcp`, `linear-mcp` (OAuth); mixed `figma-bundle`, `calendar-plus`, `sec-scanner`; apps-only `slack-connector`, `gmail-connector` which must stay hidden) and `doctor` passes.
- Shorthand: `B=".cursor/skills/verify-codex-desktop/scripts/control-desktop browser"` and `P=/tmp/codex-desktop-proofs/$RUN_ID/plugins`.

- **Open the page.** `$B click --run-id $RUN_ID --role button --name Plugins --exact`, then `$B wait --run-id $RUN_ID --role heading --name Popular --exact`. `Notes Helper`, `Code Review Kit`, `GitHub Tools` (with `Actions for GitHub Tools`) render; `$B snapshot --run-id $RUN_ID --aria --path $P/home.aria.txt` contains no `Slack`/`Gmail`. `$B count --run-id $RUN_ID --role button --name Slack` returns `0`.
- **Search.** `$B fill --run-id $RUN_ID --role searchbox --name "Search plugins" --exact --value review` leaves only `Code Review Kit` under `Results`; `--value slack` shows `No matching plugins`.
- **Detail and install.** `$B click --run-id $RUN_ID --role button --name "Notes Helper" --exact`, `$B wait --run-id $RUN_ID --role heading --name Information --exact`, `$B click --run-id $RUN_ID --role button --name Install --exact`, `$B wait --run-id $RUN_ID --role button --name "Try now" --exact`. The header now shows `Actions for Notes Helper` and `Try now`. `inspect-state` shows `state.plugins.installed` containing `notes-helper@openai-api-curated`.
- **Return and uninstall.** `$B click --run-id $RUN_ID --role button --name Plugins --exact --nth 1` (breadcrumb; index 0 is the rail), then `$B click --run-id $RUN_ID --role button --name "Actions for Notes Helper" --exact`, `$B click --run-id $RUN_ID --role menuitem --name Uninstall --exact`, `$B wait --run-id $RUN_ID --role button --name "Install Notes Helper" --exact`.
- **Try now.** Open an installed plugin with prompts (e.g. `Linear` after `Install Linear`), click `Try now`; the view switches to chat and `combobox "Message input"` holds the first default prompt.
- **MCP sign-in.** Install `Linear`, open it, `$B wait --run-id $RUN_ID --role button --name "Sign in to linear" --exact`, click it. A `Open sign-in page` link appears; after ~3 s the row reads `Signed in · 2 tools`.
- **Skills.** `$B click --run-id $RUN_ID --role tab --name Skills --exact`, `$B click --run-id $RUN_ID --role switch --name "Enable release-notes" --exact`; `state.plugins.skills_off` gains the skill path and the switch turns off.
- **Add marketplace.** `Add` → `Add marketplace…`, fill `Marketplace source` with `https://github.com/openai/plugins.git`, click `Add marketplace`: an `alert` explains the name is reserved. Fill `https://github.com/acme/team-tools.git` instead: the dialog closes and `Team-Tools Lint` is listed.
- **Error banner.** `Install Terraform Helper` fails; the red banner `failed to install terraform-helper…` appears at the top of the Plugins page.
- **Narrow width.** `$B resize --run-id $RUN_ID --width 760 --height 800`: the grid collapses to one column and the search box wraps below the title. Restore with `--width 1280 --height 820`.
- **Proof.** Save `$B snapshot --aria` and `$B screenshot` for each step under `$P`, plus `inspect-state --path $P/state.json`; `rpc-trace.jsonl` shows `plugin/list` returning `slack-connector` while the DOM never contains it.

Live engine (optional): wrap the real binary so it uses an isolated home, e.g. a script exporting `CODEX_HOME=/tmp/plugin-test/home2` then `exec .../vendor/.../codex "$@"`, and run `launch --run-id $RUN_ID --codex-bin /path/to/wrapper.sh`. `plugin/list` needs no login; the page renders the engine's real marketplace and logos.

## Gotchas

- `Plugins` names three controls: the rail button (`--nth 0`), the detail breadcrumb (`--nth 1` while a detail is open) and the `Plugins` tab (`--role tab`). `Add` is also the name of a `Create project` button; pass `--exact` and run it on the Plugins page.
- Plugins appear only after their `plugin/read` classification finishes; wait for a heading, not a fixed delay.
- The chat stays mounted but `hidden` while Plugins is open, so chat controls (`More`, `workspace`, `Connected`) are absent from the ARIA tree until you return; regressions for `More --nth 1`, `workspace --nth 1` and `Connected` must run on the chat view.
- The shell has no external-URL opener: OAuth and website links are plain `<a target="_blank">` links; the fake `authorizationUrl` is not reachable.
- `terraform-helper` install failure and the 3 s OAuth flip are fixture behaviours in `scripts/plugins_fixture.py`, not engine behaviour.
