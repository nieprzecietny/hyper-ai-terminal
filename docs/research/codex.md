# Codex CLI facts for the integration (digest)

Collected 2026-11-30 from the Codex hooks documentation (developers.openai.com/codex/hooks) and
from this machine: Codex CLI 0.172.0 on Windows 11, installed with npm, run in Windows
Terminal. Everything under "Verified" was observed on sessions started for the purpose, with
hooks passed as `-c` config overrides and `--dangerously-bypass-hook-trust`, so that the
developer's `~/.codex` was not edited. Items marked UNCONFIRMED come from the documentation
or from the user interface only.

## Hook events

Documented: SessionStart, SubagentStart, UserPromptSubmit, PreToolUse, PermissionRequest,
PostToolUse, PreModelRequest, PostModelRequest, PreCompact, PostCompact, SubagentStop, Stop,
Interrupt, SessionEnd. There is no notification event, and no event for the user answering or
declining an approval.

Every command hook gets one JSON object on stdin and runs with the session's working
directory. Common fields: `session_id`, `transcript_path` (null for `--ephemeral`), `cwd`,
`hook_event_name`, `model` (a slug such as `gpt-6.2-astra`; absent on SessionEnd),
`permission_mode`, and `turn_id` on the turn-scoped events.

Verified payloads (fixture: `packages/hub/test/fixtures/codex/interactive-session.jsonl`):

| Event | Extra fields | Notes |
| --- | --- | --- |
| SessionStart | `source` (`startup`) | In the terminal UI it fires with the **first prompt**, not when Codex opens. |
| UserPromptSubmit | `prompt` | |
| PreToolUse | `tool_name`, `tool_input`, `tool_use_id` | Shell commands are `tool_name: "Bash"` with `tool_input.command`, also on Windows, where the command is PowerShell. |
| PermissionRequest | `tool_name`, `tool_input` | `tool_input.description` is the reason shown in the dialog ("Allow PowerShell to create x in the read-only workspace?"). No `tool_use_id`. |
| PostToolUse | `tool_name`, `tool_input`, `tool_response`, `tool_use_id` | `tool_response` is the output as a string. No exit status. |
| Stop | `stop_hook_active`, `last_assistant_message` | `last_assistant_message` is null when the turn ended with a proposed plan. |
| Interrupt | | Fires for Esc during a turn **and** for Esc on an approval dialog. |
| SessionEnd | `reason` (always `other`) | Fires on Ctrl+C in the terminal UI and at the end of `codex exec`. |

- **Questions** (`request_user_input`, seen in Plan mode) are a tool call: PreToolUse with
  `tool_input.questions[{header, id, question, options[{label, description}]}]`, then
  PostToolUse with `tool_response` `{"answers": {...}}` once answered. No PermissionRequest.
- `permission_mode` was `default` in the terminal UI, **also in Plan mode** (Plan is a
  collaboration mode, not a permission mode), and `bypassPermissions` under `codex exec`.
- **PreToolUse and PermissionRequest of one call start at the same moment.** With background
  hooks their emitter times came out 5 ms apart in one order, equal in another run, and the
  lines reached the pipe in either order. The recorded PermissionRequest omitted the tool
  call ID. Its PostToolUse had the same turn, tool and input, with the approval reason
  present only on the permission request. The adapter uses those shared fields to identify
  which completion clears a dialog. A regression test interleaves a second shell call.
- Sub-agent hooks carry the parent's `session_id`; SubagentStart/SubagentStop add `agent_id`
  and `agent_type`. UNCONFIRMED: whether tool events of a sub-agent carry `agent_id` (the
  adapter treats them as sub-agent activity when they do).
- UNCONFIRMED: `apply_patch` approvals. In a read-only sandbox Codex said that apply_patch
  cannot request write approval, so no dialog appeared. The adapter summarizes the patch by
  the files its `*** Add/Update/Delete File:` lines name.

## Where the agent runs: in the terminal, or in a background server

Found on the developer's own session, after everything above had been verified on sessions
started with config overrides (which run the first way):

- **In the terminal UI process.** `codex --no-daemon`, or a `codex` started with `-c` overrides,
  or any `codex` while no background server exists. Codex's log shows `rpc.transport="in-process"`.
  Hooks are children of the terminal's `codex.exe`: chain `powershell.exe < codex.exe < node.exe`.
- **In the shared background server.** A plain `codex`, once the server is installed
  (`~/.codex/packages/app-server-daemon`; it is started by the first `codex` and outlives it).
  The terminal UI is then a client (`rpc.transport="unix_socket"`) and the server runs the agent
  **and the hooks**. Its command line is
  `"...\app-server-daemon\releases\<version>\bin\codex.exe" app-server --listen unix:// --analytics-default-enabled --managed-daemon`.
  The emitter's chain is `powershell.exe < codex.exe (server)` and ends there; `WT_SESSION` is
  whatever the server inherited when it was first started. Nothing in the hook payload or the
  environment names the client. Reproduced in isolation with
  `codex app-server --listen ws://127.0.0.1:<port>` and `codex --remote ws://127.0.0.1:<port>`.

What identifies the terminal in the second case: the `codex.exe` processes themselves. A
terminal UI has no subcommand (or `resume`, `fork`, `agents`), a server has `app-server`, and
`exec`, `mcp-server` and the rest are neither. A terminal UI's current directory is the folder it
was started in, which is the session's `cwd` (or its `--cd` argument is). The bridge reads both
from the process (`findProcesses`). The adapter maps a session to the one terminal UI that works
in the session's folder and to nothing when there are none or several (`terminals.ts`).

Also seen there: Codex's own log (`~/.codex/logs_2.sqlite`) has a `thread_id` column, but the
terminal UI process writes its rows without one, so it does not link a session to its client.
After the user trusted the hooks, `config.toml` gained `[hooks.state.'<hooks.json path>:<event>:0:0']`
tables with a `trusted_hash` each: trust is per hook definition, so a new bridge executable at
the same path needs no new review.

## How hooks run on Windows

- The command line is run by **Windows PowerShell**: the emitter's parent is
  `powershell.exe`, whose parent is `codex.exe`, then `node.exe` (the npm launcher).
  A plain path works as written; a path with spaces needs the call operator
  (`& 'C:\with space\hat-bridge.exe' emit ...`). Both forms verified.
- Each hook start costs about 0.3 s (PowerShell). Synchronous hooks hold Codex up for that
  long per event, so all hooks are `"async": true` except SessionEnd: Codex cancels
  unfinished background hooks when a session ends. With `codex exec` a background Stop hook is
  therefore lost; the synchronous SessionEnd still arrives. SessionEnd's limit is 3 s.
- A hook that prints nothing and exits 0 leaves no trace in the terminal UI. `codex exec`
  prints `hook: <Event>` lines for synchronous hooks and nothing for background ones.
- Hook sources: `~/.codex/hooks.json` (user), `[hooks]` in `config.toml`, the same pair in a
  trusted project's `.codex`, plugins (`hooks/hooks.json`), managed policy. All matching hooks
  run; Codex warns at startup when one layer declares hooks in both files.
- **Trust.** Codex skips a new or changed hook until the user has reviewed it with `/hooks`.
  Verified later with the developer's own install: the installer's `hooks.json` was read, the
  developer trusted its 12 entries, and they then fired through the installed emitter.

## Terminal UI: keys (verified by typing into the console and reading the screen)

| Situation | Keys |
| --- | --- |
| Approval dialog ("Would you like to run the following command?") | `y` = "Yes, proceed"; Enter confirms the highlighted option (Yes first); Esc = "No, and tell Codex what to do differently", which interrupts the turn |
| "Yes, and don't ask again for commands that start with ..." | `p`, when the dialog offers it. It is offered for some commands only, the hook does not say when, and `p` is ignored otherwise |
| Question dialog | Up/Down, Enter submits, Esc interrupts, Tab adds notes |
| Running turn | Esc interrupts ("Working (9s • esc to interrupt)") |
| Prompt | Shift+Tab switches Default and Plan mode; Ctrl+J is a new line; Ctrl+C quits (once is enough on an idle prompt) |
| Transcript | Ctrl+T opens the transcript, and a second press returns to the composer |
| Queued follow-up during a turn | Shift+Left opens the picker. Down and Up highlight options. In the picker, Shift+Left moves to the next question and Shift+Right to the previous one when offered. Enter submits the current answer. |
| Voice | F8 showed the connecting call with mic and Codex meters. A second F8 closed it. The call bar offered F9 to mute. |
| From the `?` help, not exercised | Ctrl+R history, `@`, `!` |

- **Typed text then Enter.** Codex takes a rapid burst of characters for a paste and an Enter
  that follows closely for a line break of it: Enter 60 ms after injected text did not submit,
  120 ms and more did. The adapter waits 300 ms.
- **Bracketed paste is not understood**: the markers arrived as literal `[200~ ... [201~` text.
  Multi-line prompts are typed line by line with Ctrl+J.
- After a proposed plan Codex shows an "Implement this plan?" menu. The turn has already
  stopped and no hook reports the menu, so the hub sees a finished turn. Enter picks "Yes,
  implement this plan".
- One terminal UI process can hold several conversations (the "Agents" view, Left arrow).
  They would share one console; the deck's keys go to whichever is in front. Not exercised.
- Codex renames the terminal tab to the conversation's title.

## What the adapter does not have

- **No list of live sessions, and nothing before the first prompt.** The first version of the
  adapter therefore showed a Codex session from its first hook event only. On the real deck
  that read as a defect twice in one evening ("I opened a Codex terminal and it is not on the
  deck"), so `discover()` now lists the terminal UI processes themselves (`windows.ts`): a
  window is an idle session without an event stream as soon as it is open, and the first hook
  of the conversation in it continues that session under the same id. A window is listed
  only when it is the one terminal UI in its folder (two in one folder appear with their
  first prompt, as before), and never gets a status from the listing. The process must have a
  console (`hasConsole` from the bridge), so that a windowed program called `codex.exe` is
  not taken for a terminal. Sessions the listing does not cover are still ended through
  their process (verified earlier by killing one: "Session ended (gone)").
- **No session name, context window, cost or rate limits** in the hook payloads.
- **Native voice is a conversation.** The offline test reached the connecting state and
  closed it. Audio exchange, account requirements and transcription after a connected call
  were outside that test. For text dictation into the composer use Windows voice typing or
  the hotkey provider. The hub reads the call bar at start and stop to account for keyboard
  changes between deck presses.
- Sessions that are not in a terminal (the desktop app, `codex exec` in a script) fire the
  same user hooks and would appear on the deck without a console to type into. UNCONFIRMED how
  much of that shows up in practice. A desktop-app conversation in a folder where a terminal UI
  also runs would be mapped to that terminal.
- Two terminal UIs in one folder, with the agent in the background server: the adapter cannot
  tell which shows which conversation, so neither window is listed before its first prompt
  and both sessions then appear without a terminal (display only). `codex --no-daemon`
  avoids the question once a session has reported.
- What a window does before its first hook reaches this hub. A Codex that is in the middle of
  a turn when the plugin starts is listed idle until its next hook.
- `/new` and other ways to start a second conversation in an open terminal UI were not
  exercised: whether the first one fires SessionEnd then is UNCONFIRMED. If it does, the
  window continues with the next conversation; if not, the second conversation shows as a
  session of its own with the same terminal.

## Verified end to end (2026-11-30)

With a private Codex home, local model-response fixture, real CLI, emitter, hub and terminal
bridge, the plugin's Answer action opened a queued picker and selected Blue for the first
of two questions. Its Approve action submitted Large for the second. Both answers reached
Codex as UserPromptSubmit events carrying `<send_user_message_question_reply>` with
`questionItemId` encoding the tool name, call ID and zero-based index. PostToolUse had
already returned `{"accepted":true}` before either answer. The trial used the production
action handlers invoked in software. In a separate run, touching Answer opened the
first question, holding and turning highlighted the second, and turning selected Small.
Pushing the dial submitted Small for item 1. Approve then submitted Green for item 0.
A single long Polish question also returned its expected answer through the same bridge.
The same CLI offered `/clear` and `/compact`
in its command picker.

The real hub with this adapter and the real bridge, on a private pipe, against a Codex
session in its own window: approval request shown with command and reason; approve, deny and
interrupt through the hub; a prompt and a two-line prompt typed and submitted; Enter alone
submitting a draft; Shift+Tab switching modes; agent-native voice refused; a killed process
detected.

The same against the background-server layout (a server and a `--remote` terminal started for
the purpose, hooks from the installed and trusted `~/.codex/hooks.json`): the session was mapped
to the terminal UI's pid and not the server's; approve, a typed prompt, deny and focus through
the hub reached that terminal; closing the terminal ended the session in the hub although the
conversation lives on in the server.

Not verified: two terminals in different folders at once on a real deck, sessions of the Codex
desktop app (same hooks, no terminal), and a server older than the CLI (the developer's was
0.167.0 next to CLI 0.172.0 when the problem was found; it had updated itself to 0.172.0 by the
time the fix was tested).
