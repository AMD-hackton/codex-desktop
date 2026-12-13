# Settings and controls

Settings and controls let a user inspect workspace/engine details and config, switch models and reasoning efforts, and adjust the active thread permission profile from both the composer toolbars and the Settings dialog.

## Sub-features

- `settings-open-and-tabs` opens Settings from the icon rail, TopBar `More` menu, `desktop://settings`, or `/model` slash command and switches across all seven tabs (General, Model, Permissions, Account, Config, Experimental, About).
- `composer-model-effort` selects a model and reasoning effort from the composer picker and reflects the selection on the trigger.
- `composer-permission-profile` switches between `Read only`, `Approve for me`, and `Full access` and updates the thread settings in the engine.

## How to get to it (user POV)

- Click `Settings` at the bottom of the left icon rail (`help` glyph), choose `More` → `Settings` in the TopBar, trigger `desktop://settings` (`CmdOrCtrl+,`), or pick `/model`, `/approvals`, or `/status` in the composer slash palette.
- Click the model trigger (e.g., `GPT-5.3 Codex`) at the right of the composer toolbar to pick a model and reasoning effort.
- Click the permission combobox (`Approve for me`) at the left of the composer toolbar to change the thread's permission profile.

## Driving it with control-desktop

Preconditions:

- Baseline instance `$RUN_ID` is launched and `.cursor/skills/verify-codex-desktop/scripts/control-desktop doctor --run-id $RUN_ID` passes.
- Default `fake-codex-server.py` supplies models `GPT-5.3 Codex` (`gpt-5.3-codex`) and `GPT-5.2` (`gpt-5.2`) plus permission profiles `:read-only`, `:workspace`, and `:danger-full-access`.

- **Switch model and effort in composer.** Open the model picker and select `GPT-5.2` then `Medium`. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "GPT-5.3 Codex"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role menuitemradio --name "GPT-5.2" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "GPT-5.2"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role menuitemradio --name "Medium" --exact`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role button --name "GPT-5.2 Medium"`. The trigger label reads `GPT-5.2 Medium`.
- **Switch permission profile in composer.** Open the permission picker and pick `Full access`. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role combobox --name "Permission profile"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role option --name "Full access"`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role combobox --name "Permission profile: :danger-full-access" --exact`. The permission combobox updates to `Full access`.
- **Open Settings via slash command and inspect tabs.** Type `/model`, choose it, and inspect `Config` and `About`. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser fill --run-id $RUN_ID --role combobox --name "Message input" --exact --value "/model"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser press --run-id $RUN_ID --role combobox --name "Message input" --key Enter`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role dialog --name "Settings" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role tab --name "Config" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --text "workspace-write" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role tab --name "About" --exact`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --text "fake-codex-app-server/0.142.5-verify" --exact`. Both `config/read` values and engine `userAgent` appear.
- **Proof and close.** Capture the Settings dialog state, close it, and verify engine state. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser snapshot --run-id $RUN_ID --aria --path /tmp/codex-desktop-proofs/$RUN_ID/settings-and-controls/settings.aria.txt`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser screenshot --run-id $RUN_ID --path /tmp/codex-desktop-proofs/$RUN_ID/settings-and-controls/settings.png`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Close settings" --exact`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop inspect-state --run-id $RUN_ID --path /tmp/codex-desktop-proofs/$RUN_ID/settings-and-controls/state.json`. `state.json` confirms `model: "gpt-5.2"`, `effort: "medium"`, and `permissionProfile: ":danger-full-access"` on the active thread.

## Gotchas

- `PermissionPicker`'s accessible name includes the engine profile id once loaded (e.g. `Permission profile: :workspace`), so target it without `--exact` (`--name "Permission profile"`) before asserting the updated exact label.
- `ModelPicker` displays `<model> <Effort>` (e.g. `GPT-5.2 Medium`) once an effort is chosen; match without `--exact` unless including the full effort string.
- In `TopBar`, `More` → `About Codex` now opens Settings directly on the `About` tab, alongside `emit-menu --event desktop://about` (target `More` with `--nth 1` in `control-desktop`, since `IconRail` also has a disabled `More` button).
- When running against a custom router (`provider != null`), the model picker is intentionally disabled and locked to the configured provider model.
