# Hyper AI Terminal — architecture and build plan

A Stream Deck + control surface for AI coding agents that run in Windows Terminal.
Two agents are supported: **Claude Code**, the first and the reference, and **Codex**
(OpenAI's Codex CLI). One seam, `AgentAdapter`, keeps the rest of the system agent-agnostic:
Codex was added as an adapter, without touching the terminal layer, the renderer or the
plugin's actions (section 11).

Nothing in this project is published or uploaded anywhere. Everything runs on the local machine.

## 1. What the product does

- Shows every running agent session on the Stream Deck +: on the 8 LCD keys and on the touch strip.
- Animates keys and the touch strip when a session needs the user: a permission prompt, a
  question, a finished turn that waits for the next prompt, or an error.
- Jumps to the terminal window and tab of a session, and moves between tabs and windows.
- Answers from the deck: approve, deny, interrupt, pick an option with a dial, cycle the
  permission mode, send a canned prompt or key chord.
- Push-to-talk: the mic (Elgato XLR Dock via Wave Link, a normal Windows input device) dictates
  into the chosen session.
- Ships ready to use: bundled profiles for the Stream Deck +, and every action is also in the
  action list with a property inspector so the layout can be rearranged.

Out of scope: any cloud service, macOS support.

## 2. Reference environment (verified 2026-11-29)

| Item | Value |
| --- | --- |
| OS | Windows 11 Pro, PowerShell 5.1, Git Bash available |
| Stream Deck app | 7.6.1, running; profiles stored in `%APPDATA%\Elgato\StreamDeck\ProfilesV3` |
| Device | Stream Deck + (`Model` `20GBD9901`, SDK `DeviceType` 7): 8 keys (4x2), 4 dials, touch strip |
| Windows Terminal | 1.25.3131.0 (`wt.exe` on PATH) |
| Claude Code | 2.1.332 native `claude.exe` |
| Node.js / npm | 24.19.0 / 12.0.2 |
| .NET | SDKs 8, 10, 11; .NET Framework 4.8 targeting pack installed |
| `@elgato/streamdeck` / `@elgato/cli` | 3.0.6 / 1.10.5 |

`claude agents --json` works here, takes about 1.3 s, and returns one object per session:
`pid`, `cwd`, `kind`, `startedAt`, `sessionId`, `name`, `status` (`busy` | `waiting` | `idle`),
and `waitingFor` when waiting. Hook child processes inherit `WT_SESSION` from the terminal.

**Assume real agent sessions are running on any machine you develop on. See the safety rules in section 9.**

## 3. Components

```
 Claude Code session (in a Windows Terminal tab)
   │  hooks (async command hooks)                         ▲ keystrokes written into the
   ▼                                                      │ session's console (no focus needed)
 hat-bridge.exe emit ──► named pipe ──► HUB ──────────────┤
 (native, exits in ms)   JSON lines     │  session store  │
                                        │  state machine  ▼
 claude agents --json ──► discover() ──►│  adapters     hat-bridge.exe serve  (native, persistent)
 (slow poll, safety net)                │  commands      focus window/tab, list tabs, send keys
                                        ▼
                             Stream Deck plugin (Node.js, hosts the hub in-process)
                               actions ─► view models ─► RENDERER ─► SVG ─► keys + touch strip
```

| Component | Path | Language | Role |
| --- | --- | --- | --- |
| Protocol | `packages/protocol` | TypeScript, types + tiny pure helpers | The contract. Everything else depends on it. |
| Hub | `packages/hub` | TypeScript | Named-pipe ingest, session state machine, adapter registry, command routing, voice, discovery/reconciliation, simulator. Contains the Claude Code and Codex adapters (`src/adapters`), each with its hook installer. |
| Claude integration | `integrations/claude-code` | JSON + scripts | Claude Code plugin folder with the hooks, plus install/uninstall/doctor. (Codex needs no folder here: its installer writes entries into Codex's own `hooks.json`.) |
| Native bridge | `native/bridge` | C#, .NET Framework 4.8 | `hat-bridge.exe`: `emit` (hook → pipe), `serve` (console input injection, window/tab focus and enumeration, global keys). |
| Terminal controller | `packages/terminal` | TypeScript | `TerminalController` implementation that drives `hat-bridge.exe serve`. |
| Renderer | `packages/render` | TypeScript | Pure functions: view model + time → SVG for keys (144x144) and strip segments (200x100). Static icon assets. |
| Stream Deck plugin | `plugin` | TypeScript, `@elgato/streamdeck` v3 | Manifest, actions, frame scheduler, property inspectors, bundled profiles. |

The hub runs inside the plugin process. When the Stream Deck app is not running there is no
hub, the pipe does not exist, and the hook emitter exits silently.

## 4. Repository layout

```
package.json            npm workspaces (packages/*, plugin)
tsconfig.base.json, vitest.config.ts
docs/                   this file, research digests
scripts/                install / uninstall
packages/protocol/      the contract
packages/hub/           hub + Claude Code and Codex adapters + simulator
integrations/           Claude Code plugin with hooks, installer
native/bridge/          hat-bridge.exe
packages/terminal/      TerminalController over the bridge
packages/render/        renderer + static assets
plugin/                 Stream Deck plugin
.tmp/                   scratch space, never committed
```

The first version was built by four AI agents working in parallel, one per component
(hub, bridge, renderer, plugin), against the contract in `packages/protocol`. That split
still works well for changes: keep a change inside one component when you can, and change
the contract deliberately, in its own step.

Rules of the road:

- `packages/protocol` is the contract between components. Change it on purpose, additively
  where possible, and keep every package type-checking.
- TypeScript packages are consumed **from source** (`main` points at `src/index.ts`). There is no
  per-package build step for libraries; the plugin bundles everything with esbuild.
- Shared dev tools are installed at the root: `typescript`, `vitest`, `tsx`, `esbuild`,
  `@types/node`. Avoid new dependencies. If one is truly needed, add it to the workspace that
  uses it with `npm install <pkg> -w <workspace>`.
- Tests: `vitest` (`npx vitest run packages/<name>` from the root). Type check: `npx tsc --noEmit -p <dir>`.

## 5. Cross-component contracts

The TypeScript contract is `packages/protocol/src`. Read it first. Factory functions that the
plugin composes are already stubbed with their final signatures:

- `createHub(options: HubOptions): Hub`, `createClaudeCodeAdapter(): AgentAdapter` and `createCodexAdapter(): AgentAdapter` in `@hat/hub`
- `createWindowsTerminalController(options): TerminalController` in `@hat/terminal`
- `createRenderer(): Renderer` in `@hat/render`

Contracts that are not TypeScript:

### 5.1 Pipe

- Full path: `\\.\pipe\` + name. Name = env `HAT_PIPE` if set, otherwise
  `hyper-ai-terminal.v1.` + `USERNAME` lower-cased with every character outside `[a-z0-9]`
  replaced by `_`. (`resolvePipePath` in the protocol implements this; the C# side must match.)
- Framing: UTF-8, one JSON object per line (`\n`). The client writes one `IngestEnvelope` line.
  The hub may answer with one `IngestReply` line. Maximum line size 8 MiB; larger lines are dropped.
- Tests and simulators must set `HAT_PIPE` to a private name so they never collide with a real hub.
- The pipe carries data only. No command that types into a terminal is ever reachable through it.
  Everything received is untrusted text: escape it before it reaches SVG or HTML.

### 5.2 Emitter command line (`hat-bridge.exe`)

```
hat-bridge.exe emit --agent <id> --kind <kind> [--payload-arg <json>] [--pipe <name>] [--wait <ms>]
hat-bridge.exe statusline --agent <id> [--pipe <name>] [-- <original command> [args...]]
hat-bridge.exe serve          (JSON lines on stdin/stdout, private to packages/terminal)
```

- `emit` reads the agent's raw JSON from stdin (or from `--payload-arg` for agents that pass
  JSON as an argument), wraps it in an `IngestEnvelope` (the raw JSON goes in `payload`
  unparsed, with literal CR/LF replaced by spaces), adds `env` (`WT_SESSION`, `WT_PROFILE_ID`,
  `TERM_PROGRAM`) and `process` (its own pid and up to 8 ancestors, nearest first, as
  `{pid, name}` with `name` the lower-cased executable file name), and writes one line.
- `emit` must never disturb the agent: connect timeout about 150 ms, exit code always 0,
  nothing on stdout or stderr. Only with `--wait` does it print the `stdout` field of the reply.
- `statusline` forwards stdin as an envelope of kind `statusline`, then runs the original
  status line command (if any) with the same stdin and relays its stdout and exit code.
- The Claude Code integration (opt-in `integration statusline-install`) does not use `--`:
  Claude Code runs status line commands in its shell (Git Bash here), and a user's status line
  is usually a shell string, while `bash` on PATH may be WSL's. The installed command chains in
  that shell instead: `input=$(cat); printf '%s' "$input" | '<plugin>/bin/hat-bridge.exe'
  statusline --agent claude-code >/dev/null 2>&1; printf '%s' "$input" | ( <original command> )`.
  The original `statusLine` is kept in `<claude home>/backups/hyper-ai-terminal/statusline.json`
  and restored on removal.
- The Claude Code plugin's manifest and hooks are embedded in `@hat/hub`
  (`packages/hub/src/adapters/claude-code/plugin-files.ts`, the single source of truth;
  `integrations/claude-code/plugin` is generated from it and checked by a test), so the packaged
  Stream Deck plugin installs them with only its bundle and `bin/bridge/hat-bridge.exe`.
- Hooks (`integrations/claude-code/plugin/hooks/hooks.json`) call
  `${CLAUDE_PLUGIN_ROOT}/bin/hat-bridge.exe emit --agent claude-code --kind hook` in exec form,
  `async` with a 10 s timeout, except `SessionEnd`, which is synchronous (5 s timeout) because an
  async SessionEnd can be cut off when Claude Code exits.
- The Codex integration (`packages/hub/src/adapters/codex`) adds one entry per hook event to
  Codex's user hooks file, `<codex home>/hooks.json`, and copies the bridge to
  `<codex home>/hyper-ai-terminal/bin/`. The file may hold the user's own hooks: only entries
  whose command is this project's emitter are added, replaced or removed, and the file as it
  was is saved under `<codex home>/hyper-ai-terminal/backups/` before every change. The
  entries run `<that folder>\hat-bridge.exe emit --agent codex --kind hook` (Codex runs hook
  commands through PowerShell on Windows; a path with spaces is written with the call
  operator). All are `async` with a 10 s timeout except `SessionEnd`, which is synchronous
  (3 s, Codex's maximum) because Codex cancels background hooks when a session ends.
  **Codex skips a new or changed hook until the user has trusted it with `/hooks`**; the
  installer cannot do that step and every report says so.

### 5.3 Build outputs that other components consume

| Producer | Output | Consumer |
| --- | --- | --- |
| `native/bridge` | `native/bridge/dist/` (self-contained folder: `hat-bridge.exe` plus any DLLs), built by `npm run build -w @hat/terminal` or `native/bridge/build.ps1` | plugin copies it to `<sdPlugin>/bin/bridge/`; Claude integration copies it to its own `bin/` |
| `packages/render` | `packages/render/dist/assets/` built by `npm run build:assets -w @hat/render` | plugin copies it to `<sdPlugin>/imgs/` |

Asset file names (no other names are part of the contract):

```
plugin/marketplace.png (256x256)   plugin/marketplace@2x.png (512x512)   plugin/category.svg (28x28, white on transparent)
actions/<action-id>/icon.svg       20x20, white on transparent, every action
actions/<action-id>/key.svg        144x144 default key image, key actions
actions/<action-id>/encoder.svg    72x72 dial icon, dial actions
```

`<action-id>` is one of `ACTION_IDS` in the protocol.

## 6. Session model

A session is one running agent conversation (`Session` in the protocol). Agent-specific input
is normalized into `AgentEvent`s by the adapter; one agent-agnostic reducer in the hub turns
events into session state.

Phases: `starting`, `idle`, `working`, `awaiting_permission`, `awaiting_answer`, `error`, `ended`.

Attention is separate from phase:

| Reason | Blocking | Raised by | Cleared by |
| --- | --- | --- | --- |
| `permission` | yes | permission dialog opened | the dialog being answered (from anywhere) |
| `question` | yes | agent asked a question, plan approval, elicitation | the answer |
| `turn_complete` | no | turn finished, agent waits for the next prompt | select/focus from the deck, next prompt, or timeout (`turnCompleteAttentionMs`) |
| `error` | no | turn failed | select/focus, next prompt |

Blocking attention animates until resolved. Non-blocking attention animates until acknowledged.

Claude Code specifics the adapter must handle (details in `docs/research/claude-code.md`):

- `Stop` does not fire when the user interrupts with Esc. A session would look `working`
  forever, so the hub reconciles through `discover()`, which is also how sessions that started
  before the hooks were installed appear at all. The Claude Code adapter reads Claude's
  session registry (`<claude home>/sessions/<pid>.json`, readable even when the sessions run
  elevated and the plugin does not) and uses `claude agents --json` as fallback and as a
  cross-check at most once a minute (it sees nothing across integrity levels). The cadence is
  adaptive and per adapter, from that agent's own sessions: `discoverIntervalMs` while any is
  `awaiting_*` or `discoveredOnly`, 2x while streamed sessions are `working`, 6x when
  everything is idle or there is no session; a phase change that needs a faster cadence
  brings the next run forward at once. An adapter that sets `discoverSteadily` (Codex) is
  asked at `discoverIntervalMs` always.
- `PreToolUse` fires before the permission dialog. Sub-agent events arrive interleaved with
  the main conversation (`agent_id` present); they must not resolve a pending permission.
- The `Notification` hook with `permission_prompt` fires only after about 6 s, so the
  `PermissionRequest` hook is the primary signal.

Codex specifics (details in `docs/research/codex.md`):

- There is no list of live sessions, and in the terminal UI `SessionStart` fires with the
  first prompt, not when Codex opens. So `discover()` lists the terminal UI processes
  themselves (`windows.ts`, from the bridge's `findProcesses`): a Codex window is a
  `discoveredOnly` idle session as soon as it is open, under an id made from the process.
  When the first hook of the conversation in that window arrives, the adapter sends its
  events under that same id, so the deck keeps one key for it. A window is listed only when
  it is the one terminal UI in its folder, the same certainty rule as below. The entries
  carry no status: what a session does comes from hooks alone. Polling is the only way a new
  window is found, hence `discoverSteadily`; a listing costs a few milliseconds. Sessions
  that are not listed are checked by the hub through their process, as before.
- **The process that runs the hooks is not always the terminal.** A plain `codex` uses a
  shared background server (`codex.exe app-server ...`) once one is installed; the terminal UI
  is then a client, and the server runs the agent and the hooks. The emitter's process chain
  leads to the server, which has no console, and its `WT_SESSION` is not the user's tab. The
  adapter therefore asks the bridge for the `codex.exe` processes (`findProcesses`: command
  line and current directory) and reports as the session's terminal the one terminal UI
  process that works in the session's folder. None or several: no terminal, so keys are
  refused (`no-terminal`) rather than typed into the wrong session. With `codex --no-daemon`
  the terminal runs the agent itself and the hook's own chain is used (`terminals.ts`).
- Codex reports interruptions itself: the `Interrupt` hook fires for Esc during a turn and for
  Esc on an approval dialog. Nothing reports an approval that was granted at the keyboard; the
  `PostToolUse` of the approved call resolves it.
- `PreToolUse` and `PermissionRequest` of one call start at the same moment and the hooks run
  in the background, so they arrive in either order with emitter times a few milliseconds
  apart or equal. The adapter matches an approval to its completion using the turn, agent,
  tool and arguments. The reducer keeps the request on the deck while parallel tools run.
  Blocking question completions carry their tool call ID.
- Questions (`request_user_input`, Plan mode) arrive as a tool call with their options.
  For `request_user_input_async`, PostToolUse acknowledges delivery. The hub keeps
  the offered questions in call and index order while normal tool activity continues.
  A blocking permission or question takes priority on the deck. A structured
  UserPromptSubmit removes the answered IDs, and turn end retires the queue.
  The "Implement this plan?" menu that follows a proposed plan is reported by no hook.
- Hook payloads carry no session name, context window, cost or rate limits.

## 7. Commands and input

Deck actions call `hub.perform(target, command)`. The hub resolves the target session, asks
that session's adapter to translate the semantic command into terminal input
(`adapter.encodeCommand`), and hands it to `TerminalController.sendInput`, which writes it
into the session's console by process id. The terminal does not need focus.

Claude Code key map as built (v2.1.332, verified by injecting keys into a session started for
the test): `approve` sends "1" (picks "Yes" directly); `approve` with scope `session` sends "2"
("Yes, and don't ask again …"), only when the dialog offers it (the `PermissionRequest` had
`permission_suggestions`), otherwise it returns `unsupported`; for questions and plans
`approve` and `confirm` send Enter. `deny`, `cancel` and `interrupt` send Esc; on a permission
dialog Esc also ends the turn. `navigate` sends Up/Down/Left/Right. `cycleMode` sends Shift+Tab
(in the prompt only: inside a dialog Shift+Tab toggles the "amend" field). `toggleTranscript`
sends Ctrl+O (not verified). `scroll` uses `TerminalController.scroll` (the terminal's own
scrollback).

Codex key map as built (v0.172.0, verified the same way): `approve` sends "y" ("Yes,
proceed"); `approve` with scope `session` sends "p" ("Yes, and don't ask again for commands
that start with …"), which Codex offers for some commands only and ignores otherwise (the
hook does not say which, so no effect is assumed); for questions `approve` and `confirm` send
Enter. `deny`, `cancel` and `interrupt` send Esc; on an approval dialog Esc also ends the turn.
`cycleMode` sends Shift+Tab (Default and Plan mode). `toggleTranscript` sends Ctrl+T.
For queued questions the adapter reads the visible input panel, opens it with Shift+Left
when collapsed and checks the question title before sending Up, Down or Enter. It reports
the highlighted option to the Answer strip after rotation. `sendText` differs from Claude Code in two ways that only
a live session showed: Codex takes an Enter that follows typed text within about 100 ms for a
line break of a paste, so the adapter waits 300 ms before Enter; and bracketed paste is not
understood, so multi-line text is typed line by line with Ctrl+J between the lines.

Guards: `approve`, `deny`, `confirm` and `navigate` act only while the target is in an
`awaiting_*` phase, and `interrupt` only while it is `working`. `sendText` and `cycleMode` are
refused while a dialog is open (typed digits would pick options). Ended sessions accept only
`focus`. Otherwise the command returns `wrong-phase` and the key shows an alert. This keeps a
stale key press from typing Enter into a prompt draft. `CommandResult.sessionId` is set
whenever the target resolved, also on failure.

Claude Code fires no hook when a dialog is answered or declined with Esc, or a turn is
interrupted, so after a delivered command the hub applies the adapter's `commandEffects`
(approve: dialog resolved; deny on a permission dialog: resolved and turn ended; interrupt:
turn ended) and asks `discover()` to confirm soon. The Codex adapter applies the same effects
so that the deck reacts at once; Codex's own `PostToolUse` or `Interrupt` hook confirms them.

Voice (`VoiceSettings`), three providers behind one interface:

- `agent-native` (default): the session agent's voice control. For Claude Code the hub injects the push-to-talk key
  (default Space) into the session's console: repeatedly while held in `hold` mode, once at
  start and once at stop in `tap` mode. Works without focusing the tab. Needs `/voice`
  enabled in Claude Code and a claude.ai sign-in. An adapter can bring its own key and mode
  (`AgentAdapter.nativeVoice`) or declare voice unsupported (`null`). The Codex binding
  uses F8 and a screen-state check. Start and stop inspect its composer, toggle only when
  needed and verify the resulting state. The visible call controls distinguish an active
  conversation from an idle composer. An unreadable screen or failed stop alerts the user.
- `windows-voice-typing`: focus the session's tab, then Win+H.
- `hotkey`: focus the tab, then press or hold a configurable global chord (for third-party
  dictation tools). Modifier-only chords such as "ctrl+win" are allowed here; they are never
  passed to `sendInput` (agent-native voice and `sendKeys` refuse them with `unsupported`).

The hold-mode repeat (about every 70 ms) always stops: on stop, a second start, session end,
provider change, hub stop, a failed send, and after 5 minutes at the latest.

## 8. Deck experience

### 8.1 Actions

Keys (`Controllers: ["Keypad"]`):

| Action id | Press | Shows |
| --- | --- | --- |
| `session-slot` | select the session and focus its terminal; long press: focus without selecting | project name, phase animation, elapsed time, current tool, mode badge, selected marker |
| `next-attention` | select + focus the next session that needs the user | waiting count, name of the next one; animates while anything waits |
| `approve` | confirm the pending dialog; variant `once` or `session` | lit and pulsing with the tool name when the target waits for permission |
| `deny` | decline the pending dialog | lit when the target waits |
| `interrupt` | interrupt the running turn | lit when the target is working |
| `push-to-talk` | hold (or toggle) to dictate into the target; mode `hold-enter`: a press shorter than 200 ms sends Enter to the prompt instead (`sendText` with no text, so it is refused while a dialog is open), and dictation starts once the press has lasted 200 ms | mic with level animation while listening; invites when the target waits for a prompt |
| `cycle-mode` | cycle the permission mode | current mode |
| `send-prompt` | type a configured prompt, optionally submit | label and icon |
| `send-keys` | send a configured key chord sequence | label and icon |
| `new-session` | open a new terminal tab or window running the agent | label |
| `terminal-nav` | previous/next tab or window | direction |
| `overview` | select the next session | every session as a state dot |
| `usage` | nothing | context window, cost, rate limits of the target when known |

Dials (`Controllers: ["Encoder"]`), each draws its own 200x100 touch strip segment:

| Action id | Rotate | Push | Touch | Segment shows |
| --- | --- | --- | --- | --- |
| `session-dial` | move the selection | focus the selected session | focus; long touch: next waiting | selected session card, position `2/5` |
| `terminal-dial` | previous/next tab | next window | focus that window | window and tab titles, tab position |
| `answer-dial` | select an option, hold and turn to change Codex follow-up questions or move horizontally in other dialogs | submit the choice | tap to open a follow-up, long touch to cancel a regular dialog | session, question position and highlighted choice for follow-ups, or the pending dialog |
| `activity-dial` | scroll the transcript | toggle transcript view | none | live activity ticker, context bar when known |

Targets: actions that act on a session take a `target` setting: `selected` (default),
`attention` (head of the attention queue) or a fixed slot.
When the selected session has no dialog, Answer displays the first question or permission request
in the attention queue. Its display and input handlers use the same target. The hub
serializes navigation per session and checks the pending question before sending keys.

A plugin cannot draw across the whole strip, only inside each dial's segment. A strip-wide
attention effect is produced by all four dial actions rendering the same time-based band
with a phase offset derived from their column (`StripState` in the protocol).

### 8.2 Bundled profiles (Stream Deck +, DeviceType 7)

"Agent Deck" — page 1, monitor and respond:

```
[ Slot 1 ] [ Slot 2 ] [ Slot 3 ] [ Slot 4 ]
[ Approve] [  Deny  ] [  Stop  ] [  Mic   ]
( Session )( Tabs   )( Answer )( Activity )     dials + strip
```

"Agent Deck" — page 2, commands (swipe the strip to change page):

```
[ Next waiting ] [ New session ] [ Mode ] [ Overview ]
[ "continue"   ] [ /compact    ] [ /clear ] [ Transcript ]
( Session )( Tabs   )( Answer )( Activity )
```

"Agent Focus" — single-session layout:

```
[ Approve ] [ Approve for session ] [ Deny ] [ Stop ]
[ Mic     ] [ Mode ] [ "continue" ] [ Next waiting ]
( Session )( Tabs   )( Answer )( Activity )
```

### 8.3 Visual language

State is encoded by shape and motion as well as colour, so it reads at a glance and for
colour-blind users.

| State | Look |
| --- | --- |
| idle | dim, static |
| working | calm cyan, rotating arc, elapsed time, current tool |
| waiting for permission | amber, strong blink, shield glyph, tool name; amber band marching across the strip |
| question / plan | violet pulse, question glyph |
| turn complete, your turn | green breathing pulse, check glyph; settles to a steady glow once acknowledged |
| error | red double flash |
| listening | mic with moving level bars |
| selected | bright outline |

Animation budget: at most 10 frames per second per key or segment, and only for things that
are actually animating. Identical frames are not re-sent.

## 9. Safety rules (every contributor, human or agent)

This product types into terminals and changes window focus, so its tests can do real damage
on a developer's machine. These rules apply to people and to AI agents working on the code.

1. **Never touch a terminal or agent session you did not start yourself.** A developer of
   this project usually has real Claude Code sessions open. No injected keys, no focus
   changes, no title changes on them. Live tests spawn their own Windows Terminal window
   (`wt -w <unique name> ...`), act only on processes they started, and close what they opened.
2. Global key simulation (`SendInput`) only when the foreground window is the test's own window.
3. Tests and tools must not modify the real `~/.claude` (settings, plugins, key bindings) or
   the real `~/.codex` (`hooks.json`, `config.toml`, trusted folders), must not install into
   the Stream Deck app, restart or quit it, or change existing Stream Deck profiles. Use a
   temporary home (`--claude-home`, `--codex-home`), a private pipe (`HAT_PIPE`) and
   `--dry-run`. A live Codex session for a test gets its hooks as `-c hooks.<Event>=...`
   overrides with `--dangerously-bypass-hook-trust`, in a folder Codex already trusts (a new
   folder makes Codex ask, and saves the answer in the real config). Installing for real is a
   deliberate step: `scripts/install.ps1`, or the Install button in the plugin settings.
4. The product sends nothing off the machine: no telemetry, no uploads. Keep it that way.
   Hook payloads contain prompts and code; never log their contents above debug level.
5. The hook emitter must be invisible to Claude Code: exit code 0, no output, no blocking.
6. Do not kill processes you did not start.

## 9a. Integrity levels (measured 2026-11-29)

Stream Deck, the plugin and its `hat-bridge.exe serve` run at medium integrity. A terminal
started "as Administrator" and everything inside it run at high integrity. Windows separates
the two, and that shapes what the product can do:

| Direction | Operation | Result |
| --- | --- | --- |
| elevated session → plugin | hook emitter writes to the hub's pipe | works |
| plugin → elevated session | write console input (`sendInput`) | `access-denied` |
| plugin → elevated terminal | read tabs through UI Automation | window visible, tab list empty |
| plugin → elevated session | `claude agents --json` | returns `[]`: elevated sessions are not listed |
| plugin → elevated session | process liveness | works |
| plugin → any session | read `~/.claude/sessions/<pid>.json` | works |
| plugin → any terminal | bring its window forward while an elevated window is in front | refused by Windows; reported as a failed command |

Consequences:

- Sessions in an elevated terminal are display-only. Control needs the terminal and Stream
  Deck at the same integrity level. The supported setup is a non-elevated terminal.
- Discovery cannot rely on `claude agents --json` alone; the Claude Code adapter also reads
  the session registry files.
- An elevated helper that accepts commands from the medium-integrity plugin was considered
  and not built: the supported setup is a non-elevated terminal instead. The helper's cost
  would be that any program running under the user's account could drive elevated terminals
  through it.
- Tests that run from an elevated shell prove nothing about production. A real
  medium-integrity test needs a process started at limited run level (for example a
  temporary scheduled task with `/rl LIMITED`); `runas /trustlevel:0x20000` from an elevated
  shell keeps high integrity.

Also learned at integration:

- Stream Deck accepts the plugin start/restart command (`streamdeck restart`) only in
  developer mode, and otherwise scans for plugins only at app start.
- Bundled profiles are installed automatically only for packaged plugins. For a linked
  plugin the `.streamDeckProfile` files are imported by opening them; the generated
  "Agent Deck" profile imported correctly into Stream Deck 7.6.1.

## 10. How the first version was built

Phase 1: four AI agents in parallel, one per component in section 4, each working against
the contract and its own tests. Phase 2: integration on a real Stream Deck +: bundling the
plugin with the real hub, bridge and renderer, linking it into the Stream Deck app,
installing the Claude Code hooks, and testing with real sessions. Most of what section 9a
records was found in phase 2, which is the argument for testing on the real thing.

## 11. Adding another agent

1. Implement `AgentAdapter` (`packages/protocol/src/adapter.ts`): `normalize` raw events into
   `AgentEvent`s, `encodeCommand` for that agent's key map, optionally `commandEffects`,
   `discover`, `nativeVoice` and an `integration` that installs the agent-side hooks.
2. Make the agent call `hat-bridge.exe emit --agent <id> --kind <kind>` from whatever hook or
   notify mechanism it has (`--payload-arg` covers agents that pass JSON as an argument).
3. Register the adapter where the plugin creates the hub (`plugin/src/plugin.ts`). Hub,
   terminal layer, renderer and actions need no change: they only see `Session` and
   `AgentEvent`. The plugin settings show an install block for every adapter that has an
   `integration`.

Codex was added this way on 2026-11-30 (`packages/hub/src/adapters/codex`). What it took
beyond the three steps is worth knowing before the next agent:

- One additive field in the contract, `AgentAdapter.nativeVoice`, because the global voice
  key (Space, Claude Code's) means plain text to another agent.
- Time with real sessions. The hook documentation gave the events; the key map, the shell
  that runs hooks on Windows, the pause Codex needs between typed text and Enter, the fact
  that bracketed paste is not understood, and the race between two hooks of one call came
  only from driving a live session and reading its screen (`hat-bridge.exe read-screen`).
  Record such findings in `docs/research/<agent>.md` and keep a recorded session as a fixture.
- A test on the developer's own session, started the way they start it. Every session above
  was started by a test with config overrides, and those happen to run the agent inside the
  terminal. A plain `codex` runs it in a background server, so on the real deck the session
  had no terminal at all. That took one more bridge operation (`findProcesses`) and
  `terminals.ts`.
- The developer opening a window and looking at the deck. Codex reports nothing before the
  first prompt, which the research had written down as a limitation; in use it read as "the
  session is missing". That took `windows.ts`, a second additive field
  (`AgentAdapter.discoverSteadily`) and a per-adapter discovery cadence in the hub.
