# Claude Code facts for the integration (digest)

Collected 2026-11-29 from code.claude.com/docs (hooks, hooks-guide, env-vars, permissions,
permission-modes, interactive-mode, keybindings, voice-dictation, statusline, agent-view,
terminal-config, plugins/create, plugins/install, settings, sessions) and from this machine
(Claude Code 2.1.332). Items marked UNCONFIRMED were not found in the docs: verify them
empirically before relying on them.

## Hook events

SessionStart, Setup, UserPromptSubmit, UserPromptExpansion, PreSkillShellCommand, PreToolUse,
PermissionRequest, PermissionDenied, PostToolUse, PostToolUseFailure, PostToolBatch,
Notification, MessageDisplay, SubagentStart, SubagentStop, TaskCreated, TaskCompleted, Stop,
StopFailure, TeammateIdle, InstructionsLoaded, ConfigChange, CwdChanged, DirectoryAdded,
FileChanged, WorktreeCreate, WorktreeRemove, PreCompact, PostCompact, PreModelSwitch,
PostModelSwitch, Elicitation, ElicitationResult, SessionEnd.

Common stdin fields: `session_id`, `prompt_id`, `transcript_path`, `cwd`, `scratchpad_dir`,
`permission_mode` (`default` | `plan` | `acceptEdits` | `auto` | `dontAsk` | `bypassPermissions`),
`effort` (`{level}`), `hook_event_name`. Sub-agent contexts add `agent_id`, `agent_type`.

| Event | Extra fields |
| --- | --- |
| PreToolUse | `tool_name`, `tool_input`, `tool_use_id` |
| PostToolUse | `tool_name`, `tool_input`, `tool_use_id`; `tool_response` UNCONFIRMED |
| PostToolUseFailure | `tool_name`, `tool_input`, `tool_use_id`, `error`, `is_interrupt?`, `duration_ms?`; not fired for permission denials |
| PermissionRequest | `tool_name`, `tool_input`, `permission_suggestions?`, `mcp_server?`; no `tool_use_id` |
| UserPromptSubmit | `prompt`, `session_title?` |
| Notification | `message`, `title?`, `notification_type`: `permission_prompt`, `idle_prompt`, `auth_success`, `auth_storage_failure`, `elicitation_dialog`, `elicitation_url_dialog`, `elicitation_complete`, `elicitation_response`, `agent_needs_input`, `agent_completed`, `quota_auto_resume_*`, `plugin_notification` |
| Stop | `stop_hook_active`, `last_assistant_message`, `background_tasks`, `session_crons`. **Not fired on user interrupt.** |
| StopFailure | matcher: `rate_limit`, `authentication_failed`, `billing_error`, `invalid_request`, `model_not_found`, `server_error`, `max_output_tokens`, `unknown`, ... |
| SessionStart | matcher / `source`: `startup`, `resume`, `clear`, `compact`, `fork` |
| SessionEnd | `reason`: `clear`, `resume`, `logout`, `prompt_input_exit`, `other` |
| PreCompact / PostCompact | `trigger` (`manual` | `auto`), `custom_instructions` / `compact_summary` |

`Notification` with `permission_prompt` fires only after the prompt has waited about 6 s.
The only documented interrupt signal is `PostToolUseFailure` with `is_interrupt: true`.

Verified on this machine (2.1.332, plugin hooks in exec form, fixtures in
`packages/hub/test/fixtures/claude-code`):

- Around a permission dialog: `PreToolUse` → `PermissionRequest` (about 30–50 ms later) →
  `Notification permission_prompt` (6 s later, only if still open). No hook fires when the dialog
  is answered: after "yes" the next event is the tool's `PostToolUse` (which for a long tool
  comes only when it finishes).
- `AskUserQuestion` and `ExitPlanMode` follow the same order (`PreToolUse` → `PermissionRequest`
  → `Notification permission_prompt`), then `PostToolUse` when answered.
- Esc on a permission dialog rejects the tool and ends the turn ("Interrupted · What should
  Claude do instead?"). Esc while a turn or tool runs interrupts it. In both cases no hook
  fires at all: `is_interrupt: true` was never observed. `claude agents --json` reports `idle`
  right after.
- `SessionEnd` fires on `/exit` (`reason: prompt_input_exit`) and at the end of `claude -p`
  (`reason: other`), but an `async` SessionEnd hook may be cut off at exit; a synchronous one
  arrived every time.
- `SubagentStop` fires twice for a background sub-agent (the second with
  `stop_hook_active: true`), and also for internal helpers (prompt suggestions, `agent_type: ""`)
  that never sent `SubagentStart`. `Stop` fires while background sub-agents still run.
- `PostToolUse` does carry `tool_response`. `UserPromptSubmit` also fires for synthetic prompts
  such as `<agent-message from=...>` (background sub-agent reports).
- Hook processes inherit `WT_SESSION` (the pane's own GUID). Exec-form hooks are direct children
  of `claude.exe`; shell-form hooks and the status line run under `bash.exe > bash.exe > claude.exe`.

## Hook handlers

Types: `command`, `http`, `mcp_tool`, `prompt`, `agent`.

- `command`: `command`, `args` (exec form, no shell, needs a real `.exe`; verified:
  `${CLAUDE_PLUGIN_ROOT}` is interpolated in `command`), `async`,
  `asyncRewake`, `shell` (`bash` | `powershell`), `timeout`, `onFailure`. On Windows a
  shell-form command runs in Git Bash when installed, otherwise PowerShell.
  `async: true` runs in the background and cannot block or alter anything.
- `http`: `url`, `headers` (with `$VAR` interpolation limited to `allowedEnvVars`), `timeout`.
  Connection failure is a non-blocking error.
- Hook processes inherit the environment of the Claude process (so `WT_SESSION` is present;
  confirmed for tool child processes on this machine), plus `CLAUDE_PROJECT_DIR`,
  `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA`, `CLAUDECODE=1`.
- Hook stdout can be interpreted by Claude Code (JSON control output, and added context on
  some events). The emitter must print nothing.

## PermissionRequest decisions (not used in v1)

```
{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}
{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"why"}}}
```

Whether the terminal dialog stays answerable while such a hook is still running is
UNCONFIRMED, which is why v1 answers dialogs by injecting keys instead.

## Packaging hooks as a Claude Code plugin

```
<name>/.claude-plugin/plugin.json     {"name":"<name>","description":"...","version":"1.0.0"}
<name>/hooks/hooks.json               {"hooks":{"<Event>":[{"matcher":"...","hooks":[{"type":"command","command":"..."}]}]}}
```

- One session only: `claude --plugin-dir <dir>` (use this for tests). Validate: `claude plugin validate <dir>`.
- Every session: a folder in `~/.claude/skills/<name>/` that contains `.claude-plugin/plugin.json`
  loads as `<name>@skills-dir` (verified with a temporary `CLAUDE_CONFIG_DIR`: listed by
  `claude plugin list`, enabled by default, its hooks fire; this is what the installer uses); or a local marketplace (`claude plugin marketplace add <path>`,
  `claude plugin install <plugin>@<marketplace>`); marketplace.json schema UNCONFIRMED.
- Alternative: a `hooks` block of the same shape in `~/.claude/settings.json`.

## Keys (Windows)

- Permission dialog (verified): options are "1. Yes", "2. Yes, and don't ask again …" (only when
  Claude can offer a rule; the `PermissionRequest` then has `permission_suggestions`), sometimes
  "3. Yes, and switch to auto mode", and "No" last. Number keys pick an option directly ("1" =
  yes). Up/Down move, Enter confirms the highlighted option, Esc rejects and ends the turn.
  Tab, and also Shift+Tab, toggle the "amend" field ("Yes, and tell Claude what to do next");
  Shift+Tab is NOT "allow for the rest of the session". `y`/`n` are not bound by default.
- Questions (`AskUserQuestion`, verified): Up/Down + Enter; the list ends with "Type something"
  and "Chat about this". Plan approval offers "Yes, and use auto mode", "Yes, manually approve
  edits", "Tell Claude what to change".
- Shift+Tab cycles the permission mode in the prompt (`default` → `acceptEdits` → `plan` → optional modes;
  verified: "manual" → "accept edits" → "plan"). Hooks report the "manual" mode as `permission_mode: "default"`.
- Esc or Ctrl+C interrupts a running turn. Esc Esc clears the draft / opens rewind.
- Ctrl+O toggles the transcript viewer. In fullscreen rendering PageUp/PageDown scroll and
  Ctrl+Home/Ctrl+End jump; in classic rendering the terminal's own scrollback is used.

## Voice dictation

`/voice` (toggle), `/voice hold`, `/voice tap`, `/voice off`; settings
`{"voice":{"enabled":true,"mode":"tap","autoSubmit":true}}`. Action `voice:pushToTalk`, context
`Chat`, default key Space; rebind in `~/.claude/keybindings.json`. Hold mode detects the hold
through key repeat. Tap mode: tap to start, tap to send. Needs a claude.ai sign-in. Supported
on native Windows.

## Status line payload (optional data source)

`session_id`, `session_name?`, `cwd`, `model{id, display_name}`, `workspace{current_dir, project_dir}`,
`cost{total_cost_usd, total_duration_ms, total_lines_added, total_lines_removed}`,
`context_window{context_window_size, used_percentage, remaining_percentage}`,
`rate_limits{five_hour{used_percentage, resets_at}, seven_day{...}}`, `effort{level}`.
Configured with `"statusLine": {"type":"command","command":"...","refreshInterval":N}` in
settings. Refreshes after each assistant message, on mode change, and on the interval.

## Reading session state from outside

`claude agents --json` (also `--all`, `--cwd <path>`): documented as the supported way.
Fields: `cwd`, `kind` (`interactive` | `background`), `startedAt`, `pid`, `status`
(`busy` | `waiting` | `idle`), `waitingFor` (`permission prompt` | `input needed` |
`sandbox request` | `worker request` | `dialog open`), `sessionId`, `name`.
Measured here: about 1.3 s per call, so poll sparingly and never overlap calls.
Verified: `status` is `waiting` / `waitingFor: "permission prompt"` while a dialog is open, `busy`
after it is approved, `idle` right after an Esc interrupt. Sessions started with an inherited
`CLAUDE_CODE_CHILD_SESSION` (for example launched from inside another Claude Code session) are
absent from the list (and show "Transcript saving is off").

**Integrity levels.** When the Claude sessions (and their Windows Terminal) run elevated (high
integrity) and the caller runs at medium integrity (the Stream Deck app and its plugin),
`claude agents --json` prints `[]` (`--all` showed only a background job), while an elevated
shell lists all interactive sessions. `process.kill(pid, 0)` still works across levels (EPERM
means alive, ESRCH means gone).

**Live-session registry** (internal, undocumented; observed on 2.1.331 and 2.1.332): one file per
running session, `<claude home>/sessions/<pid>.json`, next to `<pid>.<hash>.key` files (never read
or touch those). Readable at medium integrity. Fields seen: `pid`, `sessionId`, `cwd`,
`startedAt` (epoch ms), `procStart` (process creation time as a Windows FILETIME, about 2 s
before `startedAt`), `version`, `peerProtocol`, `peerFeatures`, `kind` (`interactive`),
`entrypoint` (`cli`), `pidDomain`, `asksForConvertedSkills`, `messagingSocketPath`
(`\\.\pipe\LOCAL\cc-msg-<hex>`), `name`, `nameSource`, `nameSince`, `status`
(`busy` | `waiting` | `idle`), `waitingFor` (only while waiting), `updatedAt`, `statusUpdatedAt`.
Timing measured on a throwaway session (100 ms polling):

| Moment | Registry |
| --- | --- |
| launch | file appears after about 2.8 s, `idle` about 0.5 s later |
| prompt submitted | `busy` within 80 ms |
| permission dialog open | `waiting`, `waitingFor: "permission prompt"` when it opens |
| Esc on the dialog | `idle` within 120 ms |
| AskUserQuestion pending | `waiting`, `waitingFor: "input needed"` |
| answered / approved ("1") | `busy` within 80 to 450 ms |
| Esc while a tool runs | `idle` within 140 ms |
| `/exit` | file deleted within about 1 s |

There is no heartbeat: an idle session keeps its old `updatedAt` for days. A crashed session
leaves its file behind; its messaging pipe disappears with the process, which lets a reader tell
a reused pid from the session (pipe names are listed with a directory read of `\\.\pipe\`,
without connecting).

Terminal title: `CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1` disables Claude Code's title updates.
The exact title strings are UNCONFIRMED; do not parse them for state.
