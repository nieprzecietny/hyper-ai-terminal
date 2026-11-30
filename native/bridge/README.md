# hat-bridge.exe

Native helper of Hyper AI Terminal. C# on .NET Framework 4.8 (x64), so it runs on any Windows 10/11
machine without installing a runtime. One file, no DLLs: UI Automation comes from the .NET Framework
that ships with Windows.

```
powershell -NoProfile -ExecutionPolicy Bypass -File native/bridge/build.ps1     # or: npm run build -w @hat/terminal
```

Output: `native/bridge/dist/hat-bridge.exe` (about 85 KB). The build needs a .NET SDK (8, 10 or 11) and
the .NET Framework 4.8 targeting pack. It uses no NuGet packages. If a running bridge holds the exe,
the build fails with a clear message.

## Commands

| Command | Purpose |
| --- | --- |
| `emit --agent <id> --kind <kind> [--payload-arg <json>] [--pipe <name>] [--wait <ms>]` | Hook to pipe (ARCHITECTURE.md 5.2) |
| `statusline --agent <id> [--pipe <name>] [-- <command> [args...]]` | Forwards the status line JSON, then runs the original command |
| `serve` | JSON lines on stdin/stdout, driven by `packages/terminal` |
| `list-windows`, `console-info`, `focus`, `send-keys`, `send-text`, `send-paste`, `select-tab`, `focus-window`, `cycle-tab`, `cycle-window`, `open`, `scroll`, `global-keys`, `is-alive`, `find-processes`, `pipe-name`, `version` | One-shot debug versions of the serve operations; they print JSON |
| `readkeys`, `read-screen`, `set-title`, `send-records`, `foreground`, `activate`, `minimize`, `uia-dump` | Test and diagnostic helpers. Use them only on consoles and windows you started. |

`hat-bridge help` lists the arguments.

### emit and statusline

- Pipe: `\\.\pipe\` + (`--pipe`, else `HAT_PIPE`, else `hyper-ai-terminal.v1.` + `USERNAME` lower-cased
  with everything outside `[a-z0-9]` replaced by `_`, `user` when empty). This matches `resolvePipePath`
  (see `hat-bridge pipe-name`). A name that already starts with `\\.\pipe\` is used as is.
- Payload: stdin is read only when it is a pipe or a file. An interactive console counts as no payload.
  A UTF-8 BOM is dropped, CR/LF bytes become spaces, and valid JSON is embedded verbatim. Anything else
  goes in as a JSON string, and empty input becomes `null`. A line over 8 MiB is not sent, since the
  hub would drop it anyway.
- `env` carries `WT_SESSION`, `WT_PROFILE_ID` and `TERM_PROGRAM` when they are set. `process` carries
  the emitter pid and up to 8 ancestors from one Toolhelp snapshot. The chain stops where a parent is
  younger than its child (a reused pid).
- Never disturbs the agent: if the pipe does not exist, emit leaves at once. A busy pipe is retried
  for 150 ms. Exit code is always 0, and nothing is printed except the reply's `stdout` with `--wait`.
  A watchdog thread ends the process after 2 s, plus `--wait`, whatever happens (for example a stdin
  that never closes).
- `statusline`: the envelope is sent in parallel with the original command, which gets the same stdin.
  Its stdout and exit code are relayed and its stderr is inherited. With exactly one argument after
  `--`, that argument is a shell command line, run by the kind of shell that started the bridge:
  Git Bash/sh `-c`, PowerShell `-Command`, otherwise `cmd /d /s /c`. With several arguments it is an
  argv: the first is resolved on PATH/PATHEXT, `.cmd`/`.bat` run through cmd, `.ps1` through PowerShell.

Measured (Node `spawnSync`, warm, 15 runs): **hub absent median 72 ms, hub present median 74 ms
(max 86 ms)**. A bare `cmd.exe /c exit` costs 37 ms on the same machine, so the bridge adds about
35 ms, mostly .NET Framework start-up. Claude Code hooks should be `async: true`.

## serve protocol

The child is started hidden with pipes for stdin, stdout and stderr. stdout carries protocol lines
only; stderr carries diagnostics (`[hat-bridge] ...`). The bridge exits when stdin closes and releases
held keys first. Every message is one UTF-8 JSON object per line.

```
<- {"event":"ready","version":"0.1.0","protocol":1,"pid":1234}            once, at start
-> {"id":1,"op":"sendInput","pid":4321,"input":[...],"timeoutMs":4000}     request (timeoutMs optional)
<- {"id":1,"ok":true,"result":{"records":12}}
<- {"id":2,"ok":false,"error":{"code":"target-not-found","message":"Process 4321 does not exist"}}
<- {"event":"error","message":"unparseable request: ..."}                  unparseable line
```

Error codes are the protocol's `TerminalErrorCode` values: `target-not-found`, `access-denied`,
`not-supported`, `timeout`, `failed`. Invalid arguments are reported as `failed`.

| op | params | result |
| --- | --- | --- |
| `ping` | | `{version, protocol, pid}` |
| `isAlive` | `pid` | `{alive, name, startedAtFileTime}` (name lower-cased, FILETIME as a decimal string, null when unknown) |
| `findProcesses` | `name` (an image file name such as `codex.exe`, never a path) | `[{pid, parentPid, name, startedAtFileTime, cwd, commandLine, hasConsole}]`; `cwd`, `commandLine` and `hasConsole` are null for a process that cannot be read |
| `sendInput` | `pid`, `input`: `[{kind:"keys",keys:[chord]}, {kind:"text",text}, {kind:"paste",text}, {kind:"delay",ms}]` | `{records}` |
| `focus` | `pid` | `{windowFocused, tabSelected, windowId, tabIndex, method, elapsedMs}` |
| `listWindows` | | `[{id, title, isForeground, tabs:[{index,title,isSelected}], zOrder, minimized, elevated}]`, sorted by handle (stable) |
| `cycleTab` / `cycleWindow` | `delta` | window as above, or null when there is no terminal window |
| `selectTab` | `windowId`, `tabIndex` | true |
| `focusWindow` | `windowId` | true |
| `open` | `command`, `cwd?`, `placement` (`tab` / `window`), `profile?`, `title?` | `{commandLine, removedEnvironment}` |
| `scroll` | `pid?`, `direction` (`up` / `down`), `amount` (`line` / `page` / `end`) | `{method, windowId, value, maximum}` |
| `globalKeys` | `keys` (modifier-only chords allowed), `phase` (`tap` / `down` / `up`), `maxHoldMs?` | true |
| `releaseKeys` | | true |
| `consoleInfo` / `readScreen` | `pid` | diagnostics (title, console window, owner window, input mode, process list) / visible screen rows |
| `shutdown` | | true, then exit |

Requests run on three lanes, so a slow UI Automation call never delays typing. The `console` lane
runs sendInput, consoleInfo and readScreen. The `ui` lane runs focus, windows, tabs, open and scroll.
The `keys` lane runs globalKeys. ping, isAlive and shutdown are answered at once. Each request has a
timeout: the default per op, or `timeoutMs` clamped to 100 ms to 60 s. A request past its deadline is
answered with `timeout`. A lane stuck while attached to a console makes the bridge exit, and the
controller restarts it; any other stuck lane is replaced by a fresh thread.

`packages/terminal` validates chords with the protocol's `parseKeyChord` and sends them in canonical
form. It serializes sendInput calls and adds 1.5 s of grace to every bridge timeout. It restarts a dead
bridge with backoff (250 ms, doubling up to 30 s, reset after 30 s of uptime). It releases global
chords that a crashed bridge held down. On stop() it closes stdin, then kills the bridge after 1.5 s.

## How each capability works

**Typing without focus.** `FreeConsole` / `AttachConsole(pid)`, then `CreateFile("CONIN$")` and
`WriteConsoleInputW`, then detach. The bridge is attached for about 1 ms per operation, under one
lock (a process can be attached to one console at a time). The records mimic what conhost produces
for a real key press:
- Modifier key-down and key-up records around the chord.
- The virtual key and its `MapVirtualKey` scan code.
- `ENHANCED_KEY` for the navigation keys.
- The produced character: `\r`, ESC, `\t`, Ctrl+letter control codes; Alt+char comes with `LEFT_ALT_PRESSED`.

Text is sent per UTF-16 unit. Characters the layout produces with at most Shift carry their VK and
scan code; every other character, surrogate halves included, uses VK 0, like VK_PACKET input. Paste is
`ESC[200~` + text (line breaks as CR) + `ESC[201~`, with an embedded end marker stripped. For a
program in VT input mode (Claude Code runs with `ENABLE_VIRTUAL_TERMINAL_INPUT`), conhost turns the
records into VT sequences, for example `ESC[A`, `ESC[Z`, `ESC[5~`. Delays inside one request detach
from the console while waiting (10 s at most each). A `SetConsoleCtrlHandler` routine swallows Ctrl+C
and Ctrl+Break, so a Ctrl+C typed in the target console while the bridge is attached does not kill it.
Proven through Windows Terminal's pseudo console for four kinds of reader: classic records, VT records,
VT ReadConsole, and cooked line input. Also proven against Claude Code 2.1.332. Round trip from Node
through serve: about 1 ms.

**Window of a console.** The console window of a Windows Terminal pane is a `PseudoConsoleWindow`
whose root owner (`GetAncestor(GA_ROOTOWNER)`) is the terminal window. Windows Terminal reparents it,
so this is exact even with many windows in one `WindowsTerminal.exe`. A classic conhost window is
focused directly.

**Tab of a console.** Windows Terminal exposes its tabs to UI Automation (TabView, then TabItem with
SelectionItem) by title only.
1. If the window has one tab and one pane, there is nothing to identify.
2. Otherwise the bridge appends a unique marker such as ` [hat:1a2b3c4d]` to the console title. The
   tab whose header shows it hosts the target as its active pane. The bridge selects that tab and
   restores the title, unless the program changed its title meanwhile; it re-marks if the program
   overwrites the marker.
3. If no header shows the marker within 0.5 s, the target is probably an inactive split pane (a tab
   header shows only the active pane's title). For `focus` only, the bridge brings the window forward
   and moves the keyboard focus through the panes (TermControl elements, UIA `SetFocus`) of the
   selected tab, then of the other tabs, until the header shows the marker. If nothing matches, it
   puts the original tab and pane back.

Measured: marker about 100 to 200 ms, inactive split pane about 0.9 to 1.2 s.
Live tests prove the right tab among identically titled tabs, and a Claude Code tab next to a decoy
tab titled "✳ Claude Code". The marker is briefly visible in the tab header (about 0.1 s).

**Foreground.** The window is restored if minimized, then the bridge tries `SetForegroundWindow`, then
`AttachThreadInput` to the foreground thread with `BringWindowToTop` + `SetForegroundWindow`, then
`SwitchToThisWindow`. It never synthesizes an Alt press to unlock the foreground. These worked every
time in testing while another Windows Terminal window was in front.

**Windows, tabs, cycling.** Windows are the visible `CASCADIA_HOSTING_WINDOW_CLASS` top-level windows.
`listWindows` takes about 130 ms for 6 windows. `cycleTab` acts on the foreground terminal window, or
the most recently active one (z-order), and brings it forward. `cycleWindow` moves through the stable
handle order relative to that window.

**Open.** `wt.exe -w new|0 new-tab [--profile] [--startingDirectory] [--title] -- <command>`, with `;`
escaped as `\;`. `placement:"tab"` uses `-w 0`, Windows Terminal's most recently used window.

Windows Terminal starts a tab opened through wt.exe with the environment of the wt.exe caller. A hub
running inside a Claude Code session would therefore make the new session a "child session"; for
example, transcript saving is then off. `open` starts wt.exe without these variables
(`src/SessionEnvironment.cs`). The list comes from comparing the environment of a process started
by Claude Code 2.1.332 with one started by Explorer:

| Group | Variables | Rule |
| --- | --- | --- |
| Session markers | `CLAUDECODE`, `AI_AGENT`, `CLAUDE_PID`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_CHILD_*` (`CHILD_SESSION`, `CHILD_NOTES_DIR`), `CLAUDE_CODE_SESSION_*` (`SESSION_ID`, `SESSION_ATTENDED`), `CLAUDE_CODE_MESSAGING_*` (`MESSAGING_SOCKET`, `MESSAGING_TOKEN`); for hooks and plugins `CLAUDE_PROJECT_DIR`, `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA`, `CLAUDE_EFFORT`, `CLAUDE_ENV_FILE` | always removed |
| Tool-shell settings Claude Code adds | `GIT_EDITOR`, `GIT_TERMINAL_PROMPT`, `GCM_INTERACTIVE`, `GIT_ASKPASS`, `NO_COLOR`, `COREPACK_ENABLE_AUTO_PIN`, `PYTHONIOENCODING`, `NoDefaultCurrentDirectoryInExePath`, `PSExecutionPolicyPreference` | removed only when a session marker is present and the variable is not set in the persistent user or machine environment (registry) |
| Caller's pane identity | `WT_SESSION`, `WT_PROFILE_ID` | removed; Windows Terminal assigns fresh values to the new pane |

Kept on purpose: `HAT_PIPE` (sessions opened from a hub on a private pipe report to that hub),
`CLAUDE_CONFIG_DIR`, every other `CLAUDE_CODE_*` setting (`CLAUDE_CODE_USE_BEDROCK`,
`CLAUDE_CODE_DISABLE_TERMINAL_TITLE`, ...), `ANTHROPIC_*`, proxies and certificates
(`NODE_EXTRA_CA_CERTS`). The `open` result lists what was removed (`removedEnvironment`), and the
names go to stderr.

**Scroll.** Each visible pane exposes its vertical ScrollBar (RangeValue). `line` and `page` set the
value by SmallChange or LargeChange, and `end` sets Minimum or Maximum. If the range is read-only, the
bridge invokes the repeat buttons instead. If no scroll bar is exposed and the terminal is in front, it
falls back to the default key bindings (Ctrl+Shift+Up/Down/PgUp/PgDn/Home/End) as global keys.

**Global keys.** `SendInput` with VK, scan code and the extended flag. Win is `VK_LWIN`, and a
character the layout cannot produce uses `KEYEVENTF_UNICODE`. Modifier-only chords (`"ctrl+win"`,
`"alt"`), meant for the hold-to-talk hotkeys of dictation tools, press and release just the
modifiers. When a held modifier-only chord with Win or Alt is released, and whenever Win or Alt is
released during cleanup, an unassigned key (VK 0xE8) is tapped first, so the release does not open
the Start menu or a menu bar. `sendInput` rejects modifier-only chords (`not-supported`), and the
controller rejects them before the bridge sees them. Keys pressed with `down` are tracked and
released by `up`, by `releaseKeys`, on stdin close or any exit path the process controls, and
automatically after `maxHoldMs` (default 120 s). The controller also re-releases them through a
restarted bridge after a crash. Proven live: a held Ctrl+F13 was released when the bridge stopped.

**isAlive.** `OpenProcess(QUERY_LIMITED)` + `GetExitCodeProcess`, plus `QueryFullProcessImageNameW` and `GetProcessTimes` for the image name and creation time. Access denied counts as alive, and the name then comes from a Toolhelp snapshot.

**findProcesses.** A Toolhelp snapshot filtered by image name. For each match the current directory
and the command line come from the process parameters: `NtQueryInformationProcess` gives the PEB
address, `ReadProcessMemory` reads `PEB.ProcessParameters` (offset 0x20 on x64), then the
`CurrentDirectory.DosPath` (0x38) and `CommandLine` (0x70) strings. `hasConsole` is the
`ConsoleHandle` field (0x10) of the same structure: non-zero for a process attached to a
console, zero for a windowed program and for a detached process. Checked on a real machine: true
for `powershell.exe`, `claude.exe` and a Codex terminal UI; false for `explorer.exe`,
`notepad.exe`, `chrome.exe`, `WindowsTerminal.exe`, `OpenConsole.exe` and Codex's background
server. All of that needs `PROCESS_QUERY_INFORMATION | PROCESS_VM_READ`, which a medium-integrity
bridge gets on the same user's non-elevated processes only; for anything else, and for 32-bit
processes, the three values are null. The Codex adapter uses the operation to list Codex windows
before their first prompt and to find the terminal of a session whose agent runs in Codex's
background server: nothing is written to the other process. Measured: about 2 ms for three
`codex.exe` processes.

## Integrity levels (elevated terminals)

In production, Stream Deck, the plugin and `hat-bridge.exe serve` run at **medium** integrity. A user
may run Windows Terminal and Claude Code **elevated** (high integrity). The coordinator measured this
from a genuinely medium-integrity process against an elevated console, and I reproduced it (task token
S-1-16-8192 against an elevated process of my own):

| Operation against an elevated console or window | Result at medium integrity |
| --- | --- |
| `is-alive` / `processInfo` | works: alive, image name and creation time (PROCESS_QUERY_LIMITED_INFORMATION is granted across integrity levels) |
| `console-info`, `send-keys` / `sendInput`, `focus` by pid, `scroll` by pid | `access-denied`: "Process N runs elevated; the bridge cannot reach its console" (AttachConsole is refused) |
| `list-windows` | elevated windows are listed with `elevated: true` and `tabs: []` (UI Automation cannot read across the integrity boundary) |
| `emit` from an elevated hook into a medium-integrity hub | works: the line arrives |

So the deck cannot type into, or select tabs of, elevated sessions today. How to allow that, for
example with an elevated helper, is an open security decision; nothing like it is built.

**Pipe client hardening.** `emit` (the only pipe client) opens the pipe with
`SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS`, so a pipe server cannot identify or impersonate the
client. This matters when an elevated emitter connects to a pipe owned by a medium-integrity process,
or to a squatted pipe name. Measured with a .NET pipe server calling `RunAsClient`: the previous build
let the server impersonate at level `Impersonation`; the current build gives "cannot open an
anonymous level security token".

**Stale pids.** The serve op `isAlive` returns `{alive, name, startedAtFileTime}`: the lower-cased image
file name, and the creation time as a decimal FILETIME string (100 ns units since 1601-01-01 UTC). Both
are null when not alive or unknown. The controller keeps `isAlive(pid): Promise<boolean>` and adds
`processInfo(pid)` (on `WindowsTerminalController`, outside the protocol), so a caller can reject a
pid whose name or start time no longer matches what it recorded.

**Reproducing a medium-integrity test from an elevated shell.** `runas /trustlevel` from an elevated
shell stays high. Use a temporary scheduled task with the limited run level instead; it runs in your
session with your medium-integrity token:

```
schtasks /create /tn hat-medium-probe /tr "\"C:\path\probe.cmd\"" /sc once /st 23:59 /rl LIMITED /f
schtasks /run /tn hat-medium-probe
schtasks /delete /tn hat-medium-probe /f
```

`probe.cmd` writes its output to files, for example
`whoami /groups /fo csv > il.csv` (look for S-1-16-8192) and
`hat-bridge.exe is-alive --pid <elevated pid> > facts.json`. It can also start a hub stand-in on a
private pipe, to test an elevated `emit --pipe <name>` against it. Target only elevated processes you
started yourself.

## Known limits

- **Elevated targets**: see "Integrity levels" above. A medium-integrity bridge cannot reach the console of an elevated session (`access-denied`), and it cannot read the tabs of an elevated Windows Terminal (`elevated: true`, no tabs). Only liveness and process facts work.
- **Renamed tabs** and profiles with `suppressApplicationTitle` never show the marker. `focus` then
  focuses the window only (`tabSelected: false`, method `window-only`). Pane search does not help,
  because the header text never changes.
- **Split panes**: found only by moving the focus between panes, which is visible and needs the window
  in front. `scroll` with a pid cannot target an inactive pane (`not-supported`). Pane names in UIA
  are fixed at creation and do not track titles.
- **selectTab, cycleTab and scroll activate the terminal window.** Windows Terminal moves the focus to
  the terminal control when its tabs or scroll bar are driven through UI Automation, so the window
  comes to the front a moment later. There is no focus-free way to switch tabs or scroll.
- **Title churn**: a program that rewrites its title many times a second can delay identification. The
  marker is re-applied every 250 ms.
- `open` with `placement:"tab"` goes to Windows Terminal's most recently used window, which may not be
  the one the user expects.
- `emit` costs about 35 ms over a bare process start; .NET Framework start-up dominates.
- A console that closes during the ~1 ms the bridge is attached to it can take the bridge down
  (CTRL_CLOSE). The controller restarts it.
- A bridge killed hard (TerminateProcess) cannot release keys it held. The controller releases them
  through the restarted bridge, and the automatic release after `maxHoldMs` bounds the rest.
