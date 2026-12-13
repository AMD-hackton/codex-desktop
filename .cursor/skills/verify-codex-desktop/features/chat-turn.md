# Chat turn

Chat turn lets a user compose a prompt, send it via the button or Enter key, stream the reasoning and final answer live into the transcript, interrupt an in-flight turn, copy or rate the finished response, and confirm the turn persists when switching threads.

## Sub-features

- `turn-send-button` submits a prompt with the `Send message` button and clears the composer draft.
- `turn-send-enter` submits a prompt with `Enter` (while `Shift+Enter` inserts a newline without submitting).
- `turn-stream-and-activity` folds reasoning/tool work into a collapsible `Worked for …` group and renders the streamed answer with `Message actions`.
- `turn-interrupt` stops an in-flight turn via `Stop generating` and leaves partial output intact.
- `compact-and-context-left` shows `NN% context left` after a turn and runs `/compact` from the slash palette.
- `turn-persist-switch` reloads the completed turn from sidecar storage after switching to another thread and back.

## How to get to it (user POV)

- Focus the `Message input` combobox at the bottom of the conversation column, type a prompt, and click `Send message` or press `Enter`.
- Click `Stop generating` while a turn is streaming to cancel it.
- Click `Copy` or `Good response` under the completed answer.
- Click a different chat row in the `Chats by project` sidebar and then click back to reopen the thread.

## Driving it with control-desktop

Preconditions:

- Baseline instance `$RUN_ID` is launched and `.cursor/skills/verify-codex-desktop/scripts/control-desktop doctor --run-id $RUN_ID` reports `connected: true` and `composer_enabled: true`.
- The active thread is a blank `New chat` and the sidebar contains seeded threads `Audit workspace` and `Fix streaming bug`.

- **Compose and send prompt.** Enter a prompt and submit with the send button. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser fill --run-id $RUN_ID --role combobox --name "Message input" --exact --value "Reply with exactly: pong"` and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Send message" --exact`. The composer clears and the user bubble `Reply with exactly: pong` appears in the transcript.
- **Observe streamed completion.** Wait for the agent message and actions toolbar. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --text "pong" --exact` and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role group --name "Message actions" --exact`. The transcript shows `pong`, a collapsed `Worked for` activity toggle, and the `Message actions` buttons; the TopBar heading updates to `Reply with exactly: pong`.
- **Inspect activity and message actions.** Expand the work summary and click Good response. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Worked for"` and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Good response" --exact`. The reasoning summary (`Checked workspace context.`) becomes visible and `Good response` remains pressed.
- **Confirm persistence across thread switch.** Switch to `Audit workspace` and switch back. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Audit workspace" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --text "Workspace audit completed. Checked README.md and src/hello.ts." --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Reply with exactly: pong" --exact`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --text "pong" --exact`. Both the user message and `pong` replay from disk.
- **Interrupt an in-flight turn.** Send a slow prompt and press Stop. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser fill --run-id $RUN_ID --role combobox --name "Message input" --exact --value "Run slow stream"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser press --run-id $RUN_ID --role combobox --name "Message input" --key Enter`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role button --name "Stop generating" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Stop generating" --exact`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role button --name "Send message" --exact`. Streaming halts and `Send message` returns.
- **Proof.** Capture UI and sidecar persistence evidence. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser snapshot --run-id $RUN_ID --aria --path /tmp/codex-desktop-proofs/$RUN_ID/chat-turn/turn.aria.txt`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser screenshot --run-id $RUN_ID --path /tmp/codex-desktop-proofs/$RUN_ID/chat-turn/turn.png`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop inspect-state --run-id $RUN_ID --path /tmp/codex-desktop-proofs/$RUN_ID/chat-turn/state.json`. The artifacts confirm the UI transcript and persisted turn records in `state.json` and `rpc-trace.jsonl`.
- **Context indicator and `/compact`.** After the `pong` turn the fake engine reports `last.totalTokens=48000` of `modelContextWindow=200000`. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --text "76% context left" --exact` (status line above the composer, labelled `76% of the context window left`). Then `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser fill --run-id $RUN_ID --role combobox --name "Message input" --exact --value "/comp"` and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser press --run-id $RUN_ID --role combobox --name "Message input" --key Enter`; `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --text "Compacting context…" --exact` (transient, ~1.2 s), then `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role separator --name "Context compacted" --exact` and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --text "94% context left" --exact`. Screenshot to `/tmp/codex-desktop-proofs/$RUN_ID/chat-turn/compact.png`; `rpc-trace.jsonl` contains `thread/compact/start`, `thread/compacted`, and a `contextCompaction` item.

## Gotchas

- `Stop generating` only replaces `Send message` once the engine announces `turn/started` (`activeTurnId` non-null). Wait for `Stop generating` before clicking it.
- Pressing `Enter` while a turn is already `inProgress` inserts a newline rather than starting a second turn; wait for `Send message` to reappear before sending another message.
- Prompts containing `"pong"` trigger the short `"pong"` reply in `fake-codex-server.py`, and `"slow"` triggers a ~6-second chunked stream for testing interruption.
- Typing a bare `/` at the start of the composer opens `Slash commands` (`SlashCommandPalette`), where `Enter` activates the highlighted slash command instead of sending a prompt.
- `/compact` while a turn is running does not call the engine and sets `store.errorText` (red banner); it is also a no-op while already compacting. The `NN% context left` line only renders when `modelContextWindow` is non-null.
