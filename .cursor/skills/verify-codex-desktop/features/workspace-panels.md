# Workspace panels

Workspace panels let a user open the Outputs & Sources right inspector to view sources and open modified workspace files, and toggle the split-view File browser to fuzzy-search workspace files and hand a file to the OS opener.

## Sub-features

- `right-panel-outputs-sources` toggles `Outputs and sources`, displays web searches and modified files produced during the conversation, and triggers `open_path` when a file `Outputs` row is clicked.
- `split-view-tabbar` opens the split-view pane alongside the conversation column and renders the `Open tabs` strip.
- `file-browser-fuzzy-open` searches workspace files via `fuzzyFileSearch` and triggers `open_path` when a result row is clicked.

## How to get to it (user POV)

- Click `Open right panel` (`panel-right` icon) in the `TopBar`, or trigger `View → Toggle Right Panel` (`CmdOrCtrl+Shift+B` / `desktop://toggle-panel`).
- Click `Workspace files` (`pages` icon) in the `IconRail` or `Split view` (`split` icon) in the `TopBar` (or `View → Toggle Split View`) to toggle the `Open tabs` bar and `File browser` split view.
- Type a filename query (at least 2 characters) into `Search files in this workspace` and click a matching file row.

## Driving it with control-desktop

Preconditions:

- Baseline instance `$RUN_ID` is launched and `.cursor/skills/verify-codex-desktop/scripts/control-desktop doctor --run-id $RUN_ID` passes.
- `workspace/src/hello.ts` and `workspace/README.md` exist in the seeded workspace.

- **Populate Sources and open Right panel.** Send a prompt so `webSearch` populates Sources, then toggle the right panel. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser fill --run-id $RUN_ID --role combobox --name "Message input" --exact --value "Check docs"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Send message" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role group --name "Message actions" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Open right panel" --exact`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role complementary --name "Outputs and sources" --exact`. The `Outputs and sources` panel opens and displays `docs: Check docs` under `Sources`.
- **Open Split view and search workspace files.** Click `Split view` and search for `hello`. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Split view" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role textbox --name "Search files in this workspace" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser fill --run-id $RUN_ID --role textbox --name "Search files in this workspace" --exact --value "hello"`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role button --name "hello.ts src/hello.ts"`. The fuzzy search result `hello.ts` (`src/hello.ts`) renders under `Results`.
- **Open file result.** Click the matched file row. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "hello.ts src/hello.ts"`. The backend `open_path` command runs without error.
- **Proof.** Capture panel ARIA/visual proof and verify `opened-paths.jsonl`. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser snapshot --run-id $RUN_ID --aria --path /tmp/codex-desktop-proofs/$RUN_ID/workspace-panels/panels.aria.txt`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser screenshot --run-id $RUN_ID --path /tmp/codex-desktop-proofs/$RUN_ID/workspace-panels/panels.png`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop inspect-state --run-id $RUN_ID --path /tmp/codex-desktop-proofs/$RUN_ID/workspace-panels/state.json`. `opened_paths` in `state.json` records `src/hello.ts`.

## Gotchas

- `FileBrowser` ignores queries shorter than 2 characters (`MIN_QUERY_LENGTH = 2`) and debounces for 180 ms; always wait for the result button rather than clicking immediately.
- At viewport widths `< 1280px`, opening `Split view` automatically closes `RightPanel` (`App.tsx` width threshold); the harness launches at `1280×820` so both panels can coexist.
- `Terminal`, `Side chat`, and `Page` tiles inside `FileBrowser` remain `disabled`; in `RightPanel`, file `Outputs` rows invoke `open_path` with workspace root containment when clicked, whereas `Sources` web-search rows stay non-clickable without a file `path`.
- Starting a new thread or switching threads automatically closes `Split view` (`setSplitOpen(false)`).
