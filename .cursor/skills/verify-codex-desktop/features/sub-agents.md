# Sub-agents

Built-in multi-agent collaboration lets an active Codex turn spawn focused child sub-agent threads (`spawnAgent`), send follow-up instructions (`sendInput`), wait for multiple sub-agents (`wait`), and shut them down (`closeAgent`), rendering each step inside the turn's `Worked for …` activity group via [`CollabAgentCard`](../../../desktop-tauri/src/components/items/CollabAgentCard.tsx) and [`SubAgentRow`](../../../desktop-tauri/src/components/items/SubAgentRow.tsx) while keeping child threads out of the top-level sidebar `ThreadList`.

## Sub-features

- `subagent-spawn-and-metadata`: Captures `agentNickname`, `agentRole`, and `agent_path` from child `thread/started` notifications without adding child threads to the sidebar `ThreadList` or triggering extra `thread/list` refreshes when child turns complete.
- `subagent-collab-cards`: Renders `Spawned`, `Messaged`, `Waiting for`, and `Closed` `CollabAgentCard` rows with resolved nickname (`role`) + prompt preview and expandable task prompt + per-agent status/message details.
- `subagent-activity-rows`: Renders compact `activity` lines (`SubAgentRow`) for `started` and `interacted` events inside the `Worked for …` activity group.
- `subagent-side-chat-and-themes`: Supports the full sub-agent transcript sequence inside both Main Chat and `Side chat`, across `Light` and `Dark` themes without horizontal overflow.

## How to get to it (user POV)

- Main Chat `Composer` (`combobox "Message input"`): ask Codex to use sub-agents (e.g. `"Test sub-agent parallel audit on auth and database migrations"`), then expand the turn's `Worked for …` button and click any `Spawned` / `Messaged` / `Waiting for` row.
- `Side chat`: open `Side chat` from Split View (`FileBrowser` `Side chat` tile) or `IconRail` `More`, send a sub-agent prompt in `Side chat`, and expand its `Worked for …` activity group.

## Driving it with control-desktop

Preconditions: Launch `.cursor/skills/verify-codex-desktop/scripts/control-desktop launch --run-id $RUN_ID` and confirm `doctor --run-id $RUN_ID` returns `ok: true`.

- **Run parallel sub-agent turn and verify sidebar isolation + disclosures.** Send a sub-agent prompt in Main Chat, wait for the combined findings table, expand `Worked for`, expand `Spawned`, `Messaged`, and `Waiting for` rows, and verify `Atlas` / `Curie` do not appear as sidebar threads. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser fill --run-id $RUN_ID --role combobox --name "Message input" --exact --value "Test sub-agent parallel audit on auth and database migrations"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Send message" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --text "Auth audit passed"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role button --name "Send message" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Worked for" --nth -1`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Spawned Atlas (explorer)"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Messaged Atlas (explorer)"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Waiting for Atlas (explorer), Curie (worker)"`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --text "Migration check passed: reversible down-migration & composite index verified."`.
- **Verify Dark theme and Side chat parity.** Toggle Dark theme via `/theme` in `Message input`, capture screenshot, switch back to Light theme, open `Side chat`, send `"Run sub-agent check in side chat"`, wait for `Send side chat message` to re-enable, expand `Worked for` (`--nth -1`) and `Waiting for Atlas (explorer), Curie (worker)` (`--nth -1`), and verify findings inside `Side chat`.
- **Proof.** Capture ARIA snapshot, screenshots, layout geometry, and sidecar state under `/tmp/codex-desktop-proofs/$RUN_ID/sub-agents/`. Sidecar `state.json` confirms `last_subagent_run.nicknames` (`["Atlas", "Curie"]`), `spawned`, `interacted`, `waited`, and `closed`.

## Gotchas

- `Worked for` headers collapse automatically when a turn completes in Code mode; click the last `Worked for` button (`--nth -1`) before inspecting `CollabAgentCard` disclosures.
- When `Side chat` is open alongside Main Chat, both panes share transcript button patterns; target `--nth -1` or scope after waiting for the newest response in `Side chat`.
