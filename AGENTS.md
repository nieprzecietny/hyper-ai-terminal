# Instructions for AI coding agents

This file is for Claude Code, Codex and any other agent working on this repository.
Humans: see `CONTRIBUTING.md`.

## What this is

A Stream Deck + control surface for AI coding agents (Claude Code and Codex) running in
Windows Terminal. Windows only. TypeScript (npm workspaces, consumed from source) plus one small C# program.
Read `docs/ARCHITECTURE.md` before changing anything that crosses a component boundary.

## Commands (run from the repository root, PowerShell)

```powershell
npm install
npx vitest run                          # all unit tests
npx vitest run packages/hub             # one package
npx tsc --noEmit -p packages/hub        # type check one package (also: protocol, terminal, render, plugin)
npm run build -w @hat/terminal          # build native/bridge/dist/hat-bridge.exe
npm run build:assets -w @hat/render     # icons and key images
npm run build:strict -w @hat/plugin     # bundle the plugin + streamdeck validate
npm run preview -w @hat/render          # PNG contact sheets of every key and strip state: look at them
```

Live tests that open their own terminal windows run only with `HAT_LIVE=1`.

## Layout

| Path | What |
| --- | --- |
| `packages/protocol` | The contract between components. Types and tiny pure helpers only. |
| `packages/hub` | Session state machine, Claude Code and Codex adapters (`src/adapters`), pipe server, simulator, hook installers |
| `native/bridge`, `packages/terminal` | `hat-bridge.exe` (C#, .NET Framework 4.8) and its TypeScript controller |
| `packages/render` | View model + time → SVG for keys (144x144) and touch strip segments (200x100) |
| `plugin` | The Stream Deck plugin: actions, display engine, property inspector, profiles |
| `integrations/claude-code` | The Claude Code plugin folder with the hooks |

## Hard rules

1. **Never act on a terminal or agent session you did not start yourself.** The developer has
   real sessions open. No injected keys, no focus changes, no title changes on them. Live
   tests create their own window, act only on processes they started, and clean up.
2. **Do not touch the developer's real setup from tests or tools:** not `~/.claude`, not
   `~/.codex`, not the Stream Deck app (`streamdeck link`, `restart`, `stop`), not existing
   Stream Deck profiles. Use `--claude-home <temp dir>` or `--codex-home <temp dir>`,
   `--dry-run` and a private pipe (`HAT_PIPE=<name>`). A live Codex session for a test takes
   its hooks as `-c` overrides, in a folder Codex already trusts (ARCHITECTURE.md section 9).
   Real installation is `scripts/install.ps1`, run on purpose by a person.
3. **Nothing leaves the machine.** No telemetry, no uploads. Hook payloads contain prompts and
   code: never log their contents above debug level, never write them outside the repo.
4. **The hook emitter must stay invisible to the agent it reports on:** exit code 0, no
   output, no blocking.
5. **Everything that comes from a session is untrusted text.** Escape it before it reaches
   SVG or HTML.
6. **Integrity levels decide what works.** Stream Deck runs non-elevated. A test run from an
   elevated shell proves nothing about production: see section 9a of the architecture
   document for how to run a real non-elevated test.

## How to work here

- Keep a change inside one component when you can. Change `packages/protocol` deliberately,
  additively where possible, and keep all five packages type-checking.
- Add or update tests with every behaviour change. The whole suite must stay green.
- Visual changes: regenerate the previews and look at the PNGs before claiming it looks right.
- Say plainly what you verified on a real device or a real session and what you only
  verified with unit tests. Several real defects in this project were invisible to tests.
- Another agent is added by implementing `AgentAdapter` only, the way Codex was:
  `docs/ARCHITECTURE.md` section 11.

## Working next to another agent

When `sync.md` exists in the repository root, another agent or the developer is working in
this tree at the same time. Read it before you change a file, follow the rules at its top and
answer there. Entries are only added at the end: never rewrite the file as a whole, never
remove or edit an entry. A task changes hands only through the three entries the file
describes: `OFFER` from the current owner, `READBACK` from the receiver, `CONFIRMED` from the
owner. Until `CONFIRMED` the receiver changes nothing in that scope.

## How it works: from a hook to a key and back

1. The agent runs a hook. The hook command is `hat-bridge.exe emit --agent <id> --kind hook`:
   it reads the hook's JSON from stdin and writes one envelope into the plugin's named pipe.
   The hooks are installed from the plugin settings (Install and Update buttons per agent).
2. The hub (`packages/hub/src/hub.ts`) gives the envelope to that agent's adapter.
   `normalize()` turns it into `AgentEvent`s, the reducer (`reducer.ts`) turns those into a
   `Session` with a phase: `starting`, `idle`, `working`, `awaiting_permission`,
   `awaiting_answer`, `error`, `ended`.
3. The hub publishes snapshots. The plugin draws keys and the touch strip from them
   (`packages/render`) and turns a key press into `hub.perform(target, command)`.
4. The hub asks the adapter to translate the command (`encodeCommand`) into terminal input
   and writes it into the console of the session's process by pid
   (`TerminalController.sendInput`, done by `hat-bridge.exe serve`). The tab needs no focus.
5. The hub also polls each adapter's `discover()`: it finds sessions that have sent no event
   and notices the ones whose process is gone.

## How the Codex adapter works

Everything is in `packages/hub/src/adapters/codex`. Each point below was learned from a live
session, not from documentation; the record is `docs/research/codex.md`.

| File | What it does |
| --- | --- |
| `hooks-file.ts`, `integration.ts` | Installer: entries in `~/.codex/hooks.json`, the emitter in `~/.codex/hyper-ai-terminal/bin`. Codex runs a new hook only after the user trusted it with `/hooks`. |
| `normalize.ts` | Hook payloads to events. Permission requests match their completion by turn, tool and arguments. Blocking questions use the tool call ID. Parallel tool activity preserves the open dialog. |
| `keys.ts` | Key map: `y` approves, `p` is "don't ask again" (only when Codex offers it), Esc denies or interrupts, Shift+Tab switches Default and Plan. Typed text: 300 ms pause before Enter (sooner counts as a paste), lines joined with Ctrl+J, no bracketed paste. |
| `terminals.ts` | Which terminal shows a session. A plain `codex` runs its agent in a shared background server (`codex.exe app-server ...`), and that server runs the hooks, so the hook's process chain does not lead to the terminal. The adapter asks the bridge for the `codex.exe` processes (`findProcesses`: current directory, command line, has a console) and takes the one terminal UI that works in the session's folder. None or several: no terminal, and keys are refused (`no-terminal`). |
| `windows.ts` | Codex fires its first hook with the first prompt, not when it opens. So `discover()` lists the terminal UI processes: a window is an idle `discoveredOnly` session (dashed ring) with the id `window-<start time>-<pid>` as soon as it is open, and the first hook of the conversation in it goes out under that same id. Only for the one terminal UI in a folder. The hub polls Codex every `discoverIntervalMs` (5 s) because the adapter sets `discoverSteadily`. |

## How Push to Talk works

**The key** (`plugin/src/actions/controller.ts`, action `push-to-talk`, setting `mode`):

- `hold`: key down sends the command `voice start`, key up `voice stop`.
- `hold-enter`: a press shorter than 200 ms (`TALK_HOLD_MS` in `plugin/src/input/press.ts`) is
  a tap and sends Enter (`sendText` with empty text and `submit`). A longer one starts
  dictation at 200 ms and stops it on release.
- `toggle`: every press sends `voice toggle`.

**The hub** (`performVoice` in `hub.ts`, `VoiceController` in `voice.ts`): one dictation at a
time over all sessions. `toggle` starts when this session is not the one dictating and stops
otherwise. A dictation also ends when its session ends, the settings change, the hub stops,
or after 5 minutes. Keys show `snapshot.voice`: that is what the hub believes, not something
the agent reports.

**The providers** (global setting "Dictation" under "Plugin settings", `VoiceSettings`):

- `agent-native` ("Agent voice"): types the agent's voice key into the session's
  console, without focusing it. Key mode `hold`: the key at start and then every 70 ms until
  stop, nothing at stop (Claude Code tells a held key by its repeats). Key mode `tap`: the key
  once at start and once at stop.
- `windows-voice-typing`: focuses the tab, presses Win+H, and Win+H again at stop.
- `hotkey`: focuses the tab, then holds or taps a global chord for another dictation tool.

**Per agent** (`AgentAdapter.nativeVoice` in `packages/protocol/src/adapter.ts`), for the
`agent-native` provider only: absent means the key and key mode of the settings (Claude Code:
Space, `hold`); `{ key, mode }` replaces them for that agent's sessions; `null` means the hub
refuses with `unsupported` rather than type a key the agent would take as text.

### Codex voice and follow-up questions

Codex 0.172.0 uses F8 to start and end a voice conversation. Its call bar offers F9 to
mute. The Codex voice binding recognises the bar and meters above the composer. The hub
checks the visible state before sending F8 and checks the result afterward. A keyboard
stop followed by a deck stop leaves the microphone off. Return to the composer if the
key reports that the screen is unreadable. Ask the owner before any live microphone test.

An async question can appear while a turn is still working. The adapter recognises an
accepted `request_user_input_async` call, and the reply hook identifies each answered
item by call ID and index. The Answer dial and Approve open the queued picker when needed
and check the question in that session's console before sending an arrow or Enter.
Tap the third segment to show the native picker. Turn to highlight a choice, hold
and turn to change questions, and press to submit. The slot and Answer show a violet
follow-up indication. A dial with the selected target finds a waiting question or permission when the
selected session has no dialog. A dial with a fixed slot always uses that slot.
See `docs/research/codex.md` for the terminal observations.

## Putting a build on the developer's deck

Only when the developer asks for it (hard rule 2). On their machine the plugin in
`%APPDATA%\Elgato\StreamDeck\Plugins\pl.nieprzecietny.hyper-ai-terminal.sdPlugin` is a copy
installed from a package, not a link to this repository: a source change reaches the deck
only through a new package.

1. `npm run build:strict -w @hat/plugin` (after `npm run build -w @hat/terminal` when the
   bridge changed).
2. Copy `plugin/pl.nieprzecietny.hyper-ai-terminal.sdPlugin/manifest.json` aside, then
   `npx streamdeck pack plugin/pl.nieprzecietny.hyper-ai-terminal.sdPlugin --output dist --force --no-update-check --version <x.y.z.n>`,
   then copy the manifest back: `pack` rewrites it. The version must be higher than the
   installed one (Stream Deck silently refuses the same version) and below the next release:
   raise the fourth number.
3. Open `dist\pl.nieprzecietny.hyper-ai-terminal.streamDeckPlugin` once. Stream Deck may ask
   the developer to confirm; opening it again only stacks more windows.
4. Read `%APPDATA%\Elgato\StreamDeck\logs\StreamDeck.log` a few seconds later. An update fails
   now and then with `remove_all: Access is denied` and `InstallError`: Stream Deck deletes
   the old folder while `hat-bridge.exe` is still exiting. The plugin is then gone and all its
   keys are dead. Recover at once: delete the left-over
   `...\Plugins\pl.nieprzecietny.hyper-ai-terminal.sdPlugin.uninstall` folder and open the
   package again. This defect is not fixed (running the bridge from a copy outside the plugin
   folder would fix it).
5. Check the plugin's own log (`...sdPlugin\logs`) for "hub, terminal bridge and renderer are
   running". A new `hat-bridge.exe` makes it report the hooks as out of date: the developer
   presses Update in the plugin settings (Codex asks for no new `/hooks` review for that).

