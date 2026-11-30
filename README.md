# Hyper AI Terminal

A Stream Deck + control surface for Claude Code and Codex sessions running in Windows Terminal.

- Every session on a key: what it is doing, for how long, with which tool.
- Keys and the touch strip animate when a session needs you: a permission prompt, a
  question, a finished turn, an error.
- Jump to a session's terminal window and tab; move between tabs and windows with a dial.
- Answer from the deck: approve, deny, interrupt, pick an option with a dial, change the
  permission mode, send a canned prompt or key chord.
- Push-to-talk into the session you choose.

Everything runs locally. Nothing is uploaded anywhere.

![A session waiting for a permission answer: its key is amber, Approve and Deny are lit, and an amber band runs across the touch strip](docs/images/device-permission.png)

*Rendered mock-up of the default layout while one session waits for a permission answer.*

This is an independent project. It is not affiliated with Anthropic, OpenAI or Elgato.

## Requirements

- Windows 10 or 11, Windows Terminal, a Stream Deck + with Stream Deck 7.1 or newer
- Claude Code 2.1 or newer, or the Codex CLI (built and tested against 0.172.0), or both
- To build: Node.js 24+, the .NET SDK (the bridge targets .NET Framework 4.8, which Windows already has)

## Important: run your terminals as a normal user

Stream Deck runs as a normal (non-elevated) program. Windows does not let a normal program
type into, read the tabs of, or list the sessions of a terminal that runs **as Administrator**.

| Terminal runs | Stream Deck runs | What works |
| --- | --- | --- |
| normal | normal | Everything |
| as Administrator | normal | Display only: sessions, state and attention animations. No approve/deny/typing, no tab switching, no voice. |
| as Administrator | as Administrator | Everything, but every Stream Deck plugin then runs elevated. Not recommended. |

So: start Windows Terminal without "Run as administrator" for the sessions you want to
control. Sessions that keep running in an elevated terminal still show up on the deck; a
key press on them fails with "runs elevated".

The same rule applies to bringing a window forward. While a window that runs as
Administrator is in front, Windows does not let a normal program take the focus away from
it, so a slot key cannot switch to another terminal at that moment. The key then shows a
warning and the log says why. With a non-elevated window in front, switching works.

## Install

From an ordinary PowerShell window in this folder:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

It builds everything, links the plugin into the Stream Deck app, and installs the Claude
Code hooks as a plugin folder at `~/.claude/skills/hyper-ai-terminal`. Flags: `-SkipBuild`,
`-SkipStreamDeck`, `-SkipClaude`, `-WithStatusLine` (adds context window, cost and rate
limit data to the deck by routing Claude Code's status line through the bridge; your
existing status line keeps working).

Two things to know:

1. **Developer mode.** Stream Deck accepts the command that starts or restarts a plugin
   only in developer mode, and otherwise looks for new plugins only when the app itself
   starts. The script therefore turns developer mode on (`npx streamdeck dev`; undo with
   `npx streamdeck dev --disable`). With developer mode off, restarting the Stream Deck app
   is the way to load a newly linked plugin (not verified).
2. **Profiles.** Stream Deck installs bundled profiles automatically only for packaged
   plugins. For a linked plugin, double-click
   `plugin\pl.nieprzecietny.hyper-ai-terminal.sdPlugin\profiles\Agent Deck.streamDeckProfile`
   (and `Agent Focus.streamDeckProfile` if you want the single-session layout).

Claude Code sessions started after the install report live events. Sessions that were
already running show coarse state until you restart them or run `/reload-plugins` in them.

The hooks can also be managed from Stream Deck itself, without this repository: open the
settings of any Hyper AI Terminal key, expand "Plugin settings", and use the "Claude Code
hooks" block. It shows whether the hooks are installed, missing or out of date, with
Install, Update and Remove buttons. Nothing is installed or updated until you press one.
After a plugin update the block offers Update when the bundled hooks are newer than the
installed ones.

### Codex

The same panel has a "Codex hooks" block. Install adds one entry per hook event to
`~/.codex/hooks.json` (hooks you already have there are kept, and a copy of the file as it was
goes to `~/.codex/hyper-ai-terminal/backups`) and puts the emitter in
`~/.codex/hyper-ai-terminal/bin`. Remove takes exactly that out again.

One step is yours: **Codex does not run a new or changed hook until you have reviewed it.**
Start Codex, run `/hooks`, and trust the Hyper AI Terminal entries. Until then Codex skips
them. The deck can still discover a unique terminal window by its process. Trusting the
hooks lets it show the conversation's activity and dialogs.

What is different from Claude Code:

- Codex says nothing until its first prompt, so the deck finds a Codex window by its process:
  it appears within a few seconds of opening, idle and with a dashed ring, and the ring turns
  solid when the first prompt arrives. What it shows before that is only that the window is
  open: a Codex that was already working when the plugin started looks idle until its next
  step.
- A plain `codex` runs its agent in a shared background process, so the deck finds the
  session's terminal by the folder Codex was started in. Run one Codex terminal per folder:
  with two in the same folder the deck cannot tell them apart. They then appear with their
  first prompt only, and the deck refuses to type into either (the key shows a warning).
  `codex --no-daemon` has no such limit once a session has reported.
- Approve presses `y`, Deny and Stop press Esc (Codex then ends the turn), the Mode key
  switches between Default and Plan mode. "Allow for the session" presses `p`, which Codex
  offers for some commands only; when the dialog has no such option nothing happens and the
  key stays lit.
- After a proposed plan Codex shows its "Implement this plan?" menu without telling anyone,
  so the deck shows a finished turn. Enter picks "Yes, implement this plan": a tap on Talk in
  "tap to send" mode sends it, or a Send Keys key set to `enter`. The Answer dial does not,
  because it only acts while the deck knows a dialog is open.
- No context window, cost or rate limit data, and no session name: the key shows the folder.
- **Follow-up questions.** The session key glows violet. The third touch segment shows
  **FOLLOW-UP**, the session name, the question and its current choice. Tap the segment
  to open the picker in that terminal. Turn the third dial to highlight an answer on both
  screens, then press it to submit. Hold and turn to move between queued questions.
  When the selected session has no dialog, Answer shows the highest-priority waiting
  dialog from another session, including permission requests.
  An Answer dial assigned to a fixed slot always controls that slot. For a free-text
  answer, type in the terminal. If you change the highlighted option with the keyboard,
  tap Answer to refresh the strip before submitting from the deck.
- **Talk.** Agent voice controls Codex's voice conversation (F8). For dictation into the
  prompt, choose Windows voice typing or your dictation tool's hotkey.

Uninstall: `powershell -ExecutionPolicy Bypass -File scripts\uninstall.ps1`. It removes the
hooks folder and the Stream Deck link. Imported profiles stay in Stream Deck until you
delete them there.

## The default layout

"Agent Deck", page 1:

```
[ Slot 1 ] [ Slot 2 ] [ Slot 3 ] [ Slot 4 ]     one session per key
[ Approve] [  Deny  ] [  Stop  ] [  Talk  ]     act on the selected session
( Session )( Tabs   )( Answer )( Activity )     dials and touch strip
```

Page 2 (swipe the touch strip): Next waiting, New session, Mode, Overview, and three prompt
keys (`continue`, `/compact`, `/clear`) plus a Transcript key. Transcript and a press on
the Activity dial both use the selected agent's shortcut (Claude Code `Ctrl+O`, Codex
`Ctrl+T`). On a previously imported profile, open the Transcript key's settings and set
**Send** to **Transcript (agent shortcut)** to enable this behaviour.

| Control | What it does |
| --- | --- |
| Slot key | Press: select the session and bring its terminal tab to the front. Hold: bring it to the front without selecting. |
| Approve / Deny | Answer the dialog of the selected session. Lit only while a dialog is open. |
| Stop | Interrupt the running turn. Lit only while the session is working. |
| Talk | Hold to dictate into the selected session. With the key setting "Hold to talk, tap to send (Enter)", a short press also sends Enter to submit the prompt. |
| Session dial | Turn: move the selection. Push or touch: focus that terminal. Long touch: jump to the next session that waits. |
| Tabs dial | Turn: previous/next tab. Push: next terminal window. |
| Answer dial | Turn to choose and press to confirm. Tap to open a Codex follow-up. Hold and turn to change questions. In other dialogs, holding and turning moves left or right, and long touch sends Esc. |
| Activity dial | Turn: scroll. Push: toggle the transcript view. The strip shows what the session is doing. |

What the animations mean:

| Look | Meaning |
| --- | --- |
| Dim ring | Idle |
| Cyan rotating arc, tool name, clock | Working |
| Solid amber blink, shield; amber tape running across the strip | Waiting for a permission answer |
| Violet pulse, question mark | The agent asked you something (question or plan) |
| Green disc with a check, breathing | Turn finished, your move |
| Red double flash | The turn failed |
| White outline | Selected |

Every action is also in the Stream Deck action list under "Hyper AI Terminal", so you can
build your own layout. Each action has settings (which session it targets: the selected
one, the one waiting longest, or a fixed slot; prompt text; key chords). Plugin-wide
settings are at the bottom of any action's settings panel: motion and intensity of
animations, whether selecting also focuses the terminal, voice, the new-session command.

## Voice

Three ways, chosen in the plugin settings:

- **Agent voice** (default). In Claude Code, enable dictation with `/voice hold` (or
  `/voice tap`), then hold the Talk key. The deck presses Claude Code's push-to-talk key
  inside that session, so it works without the terminal being in front. Needs a claude.ai
  sign-in. If you rebind `voice:pushToTalk`, set the same key in the plugin settings.
  In Codex the key starts and ends a voice conversation. Its call bar shows the microphone
  meter and offers F9 to mute. The deck checks the bar before changing voice. If a dialog
  hides the controls, close it and try again. A keyboard stop followed by a deck stop
  leaves voice off. Choose **Press to start, press to stop** on the Talk key for a
  hands-free conversation. In either hold mode, release ends the call. The deck
  attempts to stop a conversation after five minutes.
- **Windows voice typing**: the deck focuses the session and presses Win+H.
- **Hotkey**: the deck focuses the session and presses or holds a chord of your choice
  (for third-party dictation tools; modifier-only chords such as `ctrl+win` are allowed).

## When something looks wrong

- Plugin log: `plugin\pl.nieprzecietny.hyper-ai-terminal.sdPlugin\logs\pl.nieprzecietny.hyper-ai-terminal.0.log`.
  A healthy start says `hub, terminal bridge and renderer are running`. Each change in the
  mix of sessions adds one line such as
  `sessions: 2 (working 1, idle 1); with live events: 2; waiting on user: 0; ingest listening, terminal ok`.
- Stream Deck's own log: `%APPDATA%\Elgato\StreamDeck\logs\StreamDeck.log`.
- Hooks: `npx tsx packages/hub/src/cli.ts integration status`, and `claude plugin list`
  should show `hyper-ai-terminal@skills-dir`. For Codex:
  `npx tsx packages/hub/src/cli.ts integration status --agent codex`, and `/hooks` inside
  Codex shows whether the entries are trusted. A Codex session that never appears on the deck
  usually means the hooks are installed but not yet trusted.
- A key shows a warning triangle: the command could not be applied. The log line says why
  (`no-session`, `wrong-phase`, or the terminal runs elevated).
- See it move without a real session: the simulator feeds fake sessions to the deck.
  `npx tsx packages/hub/src/cli.ts simulate demo --default-pipe --duration 120`

## How it works

Claude Code and Codex hooks run a tiny native program (`hat-bridge.exe emit`) that forwards each event
over a local named pipe to a hub inside the Stream Deck plugin. The hub keeps the state of
every session. When you press a key, the hub translates it into key presses and a second
instance of the bridge (`hat-bridge.exe serve`) writes them into that session's console, or
brings its window and tab forward.

`docs/ARCHITECTURE.md` has the full design, including how to add support for another agent:
one `AgentAdapter` implementation, which is how Codex was added.

## Development

```powershell
npm install
npx vitest run                         # all unit tests
npm run typecheck
npm run build:strict -w @hat/plugin    # bundle + streamdeck validate
npm run preview -w @hat/render         # PNG contact sheets and a browser gallery of every key and strip state
npx tsx packages/hub/src/cli.ts monitor   # a hub in the terminal, without Stream Deck (set HAT_PIPE first)
```

Live tests that open their own terminal windows run only with `HAT_LIVE=1`.

Continuous integration (`.github/workflows`): every push and pull request is type-checked,
tested, built, validated and packed on Windows. Pushing a tag such as `v0.2.0` publishes a
GitHub release with the packaged `.streamDeckPlugin`. The package carries everything it
needs: the Claude Code and Codex hooks are installed from the plugin's settings panel.

| Path | What |
| --- | --- |
| `packages/protocol` | The contract: session model, events, adapter, hub, terminal and render interfaces |
| `packages/hub` | Hub, Claude Code and Codex adapters, simulator, hook installers |
| `packages/terminal`, `native/bridge` | Terminal control and `hat-bridge.exe` (C#) |
| `packages/render` | Key and touch strip graphics |
| `plugin` | The Stream Deck plugin, property inspector, bundled profiles |
| `integrations/claude-code` | The Claude Code plugin folder with the hooks |

## Contributing

This project was built by AI agents directed by a person, and contributions made the same
way are welcome: if you build things by talking to Claude Code, Codex or a similar agent,
come and add to it. Adapters for more agents, layouts for other Stream Deck models, more
terminals and a local voice provider are all open. `CONTRIBUTING.md` has the list and the ground
rules; `AGENTS.md` is what your agent should read first.

Po polsku też można: zgłoszenia i pull requesty po polsku są mile widziane.

## License

Apache License 2.0. See `LICENSE` and `NOTICE`.
