# Workspace panels

Workspace panels let a user open the Outputs & Sources right inspector to view sources and open modified workspace files, and toggle the split-view File browser to browse/fuzzy-search workspace files, open in-app previews, and hand a file to the OS opener.

## Sub-features

- `right-panel-outputs-sources` toggles `Outputs and sources`, displays web searches and modified files produced during the conversation, triggers `open_path` directly when a file `Outputs` row is clicked, and offers a `Preview <title>` button to open the file in the split-view preview.
- `split-view-tabbar` opens the split-view pane alongside the conversation column and renders the `Open tabs` strip (`New tab` launcher plus opened preview/browser/terminal/side chat tabs).
- `file-browser-fuzzy-open` searches workspace files via `fuzzyFileSearch`, opens the in-app file preview tab when a result row is clicked, and invokes `open_path` from the preview's `Open externally` button.

## How to get to it (user POV)

- Click `Open right panel` (`panel-right` icon) in the `TopBar`, or trigger `View → Toggle Right Panel` (`CmdOrCtrl+Shift+B` / `desktop://toggle-panel`).
- Click `Workspace files` (`pages` icon) in the `IconRail` or `Split view` (`split` icon) in the `TopBar` (or `View → Toggle Split View`) to toggle the `Open tabs` bar and `File browser` split view.
- Type a filename query (at least 2 characters) into `Search files in this workspace`, click a matching file row to open its in-app Code preview tab, and click `Open externally` in the preview header to hand the file to the OS opener (clicking a file row under `Outputs` in `Outputs and sources` still calls `open_path` directly).

## Driving it with control-desktop

Preconditions:

- Baseline instance `$RUN_ID` is launched and `.cursor/skills/verify-codex-desktop/scripts/control-desktop doctor --run-id $RUN_ID` passes.
- `workspace/src/hello.ts` and `workspace/README.md` exist in the seeded workspace.

- **Populate Sources and open Right panel.** Send a prompt so `webSearch` populates Sources, then toggle the right panel. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser fill --run-id $RUN_ID --role combobox --name "Message input" --exact --value "Check docs"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Send message" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role group --name "Message actions" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Open right panel" --exact`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role complementary --name "Outputs and sources" --exact`. The `Outputs and sources` panel opens and displays `docs: Check docs` under `Sources`.
- **Open Split view and search workspace files.** Click `Split view` and search for `hello`. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Split view" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role textbox --name "Search files in this workspace" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser fill --run-id $RUN_ID --role textbox --name "Search files in this workspace" --exact --value "hello"`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role button --name "hello.ts src/hello.ts"`. The fuzzy search result `hello.ts` (`src/hello.ts`) renders under `Results`.
- **Open file result in Code preview and open externally.** Click the matched file row to open the in-app Code preview (`hello.ts`), confirm its contents render, then click `Open externally`. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "hello.ts src/hello.ts"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --text "export const hello = 'codex';"`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Open externally" --exact`. The in-app Code preview displays `src/hello.ts` and `Open externally` runs `open_path` without error.
- **Proof.** Capture panel ARIA/visual proof and verify `opened-paths.jsonl`. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser snapshot --run-id $RUN_ID --aria --path /tmp/codex-desktop-proofs/$RUN_ID/workspace-panels/panels.aria.txt`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser screenshot --run-id $RUN_ID --path /tmp/codex-desktop-proofs/$RUN_ID/workspace-panels/panels.png`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop inspect-state --run-id $RUN_ID --path /tmp/codex-desktop-proofs/$RUN_ID/workspace-panels/state.json`. `opened_paths` in `state.json` records `src/hello.ts`.

## Gotchas

- `FileBrowser` ignores queries shorter than 2 characters (`MIN_QUERY_LENGTH = 2`) and debounces for 180 ms; always wait for the result button rather than clicking immediately.
- At viewport widths `< 1280px`, opening `Split view` automatically closes `RightPanel` (`App.tsx` width threshold); the harness launches at `1280×820` so both panels can coexist.
- `Terminal`, `Side chat`, and `Page` in `FileBrowser` launch the Integrated Terminal, Side chat ([Side chat](./side-chat.md)), and Browser preview tabs when wired (`Side chat` is only `disabled` if `onOpenSideChat` is omitted); clicking a file row in `FileBrowser` opens the in-app preview (`fs/readFile`) and `Open externally` calls `open_path`, while in `RightPanel` clicking a file `Outputs` row still triggers `open_path` directly (its trailing `Preview <title>` button opens the in-app preview, and `Sources` web-search rows stay non-clickable without a file `path`).
- Switching or creating a thread in Main Chat (`ThreadList` or `New chat`) hides Split View (`setSplitOpen(false)`) when **no** `Side chat` tab is open; when at least one `Side chat` tab is open, Split View remains open (preserving active split tabs and the `Side chat` conversation) across Main Chat thread switches and `New chat`.
