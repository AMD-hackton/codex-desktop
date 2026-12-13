# Approvals

Approvals let a user review and decide command execution or workspace file change requests initiated by the engine, ensuring commands and patches only take effect after explicit confirmation.

## Sub-features

- `approval-command-accept` allows a pending command request and streams its command output to the transcript.
- `approval-command-deny` declines a command request via `Deny` (or `Escape`) without executing it.
- `approval-file-accept` displays the proposed diff, enables Allow controls once patch details are loaded, and writes the file on acceptance.
- `approval-file-deny` declines a file patch so no file is created or modified in the workspace.

## How to get to it (user POV)

- Ask Codex in the `Message input` composer to run a command or edit a file in a workspace with approval-gated permissions (`Approve for me`).
- When the modal alert dialog (`Approve command` or `Approve file changes`) appears with focus on `Deny`, click `Deny`, `Allow for session`, or `Allow once`, or press `Escape` to deny.

## Driving it with control-desktop

Preconditions:

- Baseline instance `$RUN_ID` is launched and `.cursor/skills/verify-codex-desktop/scripts/control-desktop doctor --run-id $RUN_ID` passes.
- The active thread uses default `Approve for me` (`:workspace`) permissions and `workspace/verified-output.txt` does not exist yet.

- **Trigger command approval.** Send a command-approval prompt. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser fill --run-id $RUN_ID --role combobox --name "Message input" --exact --value "Please approve command"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Send message" --exact`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role heading --name "Approve command" --exact`. An `alertdialog` opens showing `$ echo verified-command`, `Deny` (focused), `Allow for session`, and `Allow once`.
- **Accept command execution.** Click `Allow once`. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Allow once" --exact` and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --text "Command executed: verified-command" --exact`. The modal closes and the transcript shows `Command executed: verified-command`.
- **Deny command via Escape.** Trigger another command approval and press Escape. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser fill --run-id $RUN_ID --role combobox --name "Message input" --exact --value "Please run command again"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Send message" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role heading --name "Approve command" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser press --run-id $RUN_ID --key Escape`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --text "Command was declined." --exact`. The command is marked declined without running.
- **Approve file change and verify disk write.** Trigger a file edit and accept it. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser fill --run-id $RUN_ID --role combobox --name "Message input" --exact --value "Please approve file change"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Send message" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --role heading --name "Approve file changes" --exact`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --text "verified-output.txt"`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser click --run-id $RUN_ID --role button --name "Allow once" --exact`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser wait --run-id $RUN_ID --text "Created verified-output.txt." --exact`. The modal closes and `verified-output.txt` appears in the workspace.
- **Proof.** Capture the transcript and verify the created file on disk. Run `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser snapshot --run-id $RUN_ID --aria --path /tmp/codex-desktop-proofs/$RUN_ID/approvals/approvals.aria.txt`, `.cursor/skills/verify-codex-desktop/scripts/control-desktop browser screenshot --run-id $RUN_ID --path /tmp/codex-desktop-proofs/$RUN_ID/approvals/approvals.png`, and `.cursor/skills/verify-codex-desktop/scripts/control-desktop inspect-state --run-id $RUN_ID --path /tmp/codex-desktop-proofs/$RUN_ID/approvals/state.json`. `workspace_files` in `state.json` includes `verified-output.txt` and `rpc_trace_tail` records the client `decision` envelopes.

## Gotchas

- `ApprovalStack` blocks `Allow once` and `Allow for session` (`disabled`) while a `fileChange` approval has no visible diff yet (`blind` guard). Wait for the diff path text (`verified-output.txt`) before clicking Allow.
- If the Settings modal `<dialog>` was open when an approval arrives, `App.tsx` hides Settings until `serverRequests` is empty so the approval `alertdialog` is never trapped behind the native top layer.
- `SettingsDialog` or popover Escape handlers ignore Escape when focus is outside them, whereas `ApprovalStack` listens on `document` and maps `Escape` to `decline` on the top request.
- Unsupported server request kinds (e.g., `item/tool/requestUserInput`) render `Decline and stop turn` instead of Allow controls.
