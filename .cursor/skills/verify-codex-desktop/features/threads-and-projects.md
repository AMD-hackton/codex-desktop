# Threads and projects

Threads and projects let a user create, search, sort, rename, archive, and delete chats in the sidebar, switch active workspace destinations from the composer project chip or sidebar `Projects` list, and group folders into named user projects.

## Sub-features

- `thread-new` starts a new persistent chat from sidebar `New chat`, `WindowBar` `File → New Chat`, or `desktop://new-chat` menu event.
- `thread-search-sort` searches chats by title/preview and toggles `Newest first` / `Oldest first` order.
- `thread-rename-remove` renames a chat inline and removes chats via `Archive` or `Delete`.
- `workspace-switch-and-project` switches the target workspace via the composer chip / `Open folder…` and creates a named project in `Create project`.

## How to get to it (user POV)

- Click `New chat` in the sidebar, choose `WindowBar` `File → New Chat`, or activate `File → New Chat` (`CmdOrCtrl+N`).
- Click `Sort chats` (`filter` icon) in the sidebar header to toggle `Newest first` / `Oldest first` or open `Search chats…`, or click `Search chats` (`search` icon) directly to filter threads.
- Hover/focus a chat row, click `Thread options for <title>`, and choose `Rename`, `Archive`, or `Delete`.
- Click a folder in the sidebar `Projects` list or the project chip (`workspace`) in Composer `ProjectBar` above the composer to switch folders (the sidebar header `"Codex ⌄"` / `"Work ⌄"` button has accessible name `Interface mode`, tested in [Interface mode](./interface-mode.md)), or click `New project` (`+` next to `Projects` in the sidebar or inside the chip popover).

## Driving it with control-desktop

Preconditions:

- Baseline instance `$RUN_ID` is launched and `.cursor/skills/verify-codex-desktop/scripts/control-desktop doctor --run-id $RUN_ID` passes.
- Seeded threads `Audit workspace` and `Fix streaming bug` exist under the `workspace` project.

- **Search threads.** Open the sort menu and search for `Audit`. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Sort chats" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role menuitem --name "Search chats…" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser fill --run-id $RUN_ID --role textbox --name "Search threads by name or preview" --exact --value "Audit"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role button --name "Fix streaming bug" --state hidden`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Clear search" --exact`. Only `Audit workspace` remains visible during the filter, and clearing restores `Fix streaming bug`.
- **Rename a thread.** Open options for `Fix streaming bug` and rename it. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser press --run-id $RUN_ID --role textbox --name "Search threads by name or preview" --key Escape`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Thread options for Fix streaming bug" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role menuitem --name "Rename" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser fill --run-id $RUN_ID --role textbox --name "Rename thread Fix streaming bug" --exact --value "Renamed streaming fix"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser press --run-id $RUN_ID --role textbox --name "Rename thread Fix streaming bug" --key Enter`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role button --name "Renamed streaming fix" --exact`. The sidebar row displays `Renamed streaming fix`.
- **Archive a thread.** Open options for `Renamed streaming fix` and archive it. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Thread options for Renamed streaming fix" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role menuitem --name "Archive" --exact`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role button --name "Renamed streaming fix" --state hidden`. The row disappears from the active list and `archived: true` is persisted in `state.json`.
- **Create a user project.** Queue `extra-folder` for `pick_folder`, open `Create project`, and add it. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser queue-folder --run-id $RUN_ID --path /tmp/codex-desktop-verify-$RUN_ID/extra-folder`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "New project" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser fill --run-id $RUN_ID --role textbox --name "Project name" --exact --value "Client Bundle"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Add" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Create project" --exact`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role button --name "Client Bundle" --exact`. The sidebar adds the `Client Bundle` project and the composer chip switches to `extra-folder`.
- **Proof.** Capture UI and sidecar persistence evidence. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser snapshot --run-id $RUN_ID --aria --path /tmp/codex-desktop-proofs/$RUN_ID/threads-and-projects/threads.aria.txt`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser screenshot --run-id $RUN_ID --path /tmp/codex-desktop-proofs/$RUN_ID/threads-and-projects/threads.png`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop inspect-state --run-id $RUN_ID --path /tmp/codex-desktop-proofs/$RUN_ID/threads-and-projects/state.json`. `state.json` confirms the renamed and archived thread state, and the snapshot shows `Client Bundle`.

## Gotchas

- There is now a single `New chat` button in `ThreadList` (the top button in `IconRail` is `Chats`, which reveals the sidebar rather than starting a new chat). Folder switching lives in the sidebar `Projects` list and Composer `ProjectBar` (`ProjectPicker`), while the sidebar header `"Codex ⌄"` / `"Work ⌄"` button has accessible name `Interface mode` and opens `#interface-mode-menu` (tested in [Interface mode](./interface-mode.md)). Meanwhile, both `IconRail` (`--nth 0`) and `TopBar` (`--nth 1`) expose `More`.
- Two buttons carry `Add` substrings in `Create project` (`Add a folder on this computer` vs `Add`); always pass `--exact` with `--name "Add"`.
- In `ThreadList.tsx`, the inline rename input cancels on blur (`onBlur={cancelRename}`); press `Enter` without clicking away first to commit the rename.
- Creating a project groups existing folders in `localStorage` (`codex.desktop.projects`) without creating directories on disk.
- Scrolling inside `ProjectPicker`, `#interface-mode-menu`, or the thread row menu preserves the open popover while external page/sidebar scrolls dismiss it, and picking `Search chats…` while search is already open refocuses the search field.
