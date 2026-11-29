# Instructions for AI coding agents

This file is for Claude Code, Codex and any other agent working on this repository.
Humans: see `CONTRIBUTING.md`.

## What this is

A Stream Deck + control surface for AI coding agents running in Windows Terminal. Windows
only. TypeScript (npm workspaces, consumed from source) plus one small C# program.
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
| `packages/hub` | Session state machine, Claude Code adapter, pipe server, simulator, hook installer |
| `native/bridge`, `packages/terminal` | `hat-bridge.exe` (C#, .NET Framework 4.8) and its TypeScript controller |
| `packages/render` | View model + time → SVG for keys (144x144) and touch strip segments (200x100) |
| `plugin` | The Stream Deck plugin: actions, display engine, property inspector, profiles |
| `integrations/claude-code` | The Claude Code plugin folder with the hooks |

## Hard rules

1. **Never act on a terminal or agent session you did not start yourself.** The developer has
   real sessions open. No injected keys, no focus changes, no title changes on them. Live
   tests create their own window, act only on processes they started, and clean up.
2. **Do not touch the developer's real setup from tests or tools:** not `~/.claude`, not the
   Stream Deck app (`streamdeck link`, `restart`, `stop`), not existing Stream Deck profiles.
   Use `--claude-home <temp dir>`, `--dry-run` and a private pipe (`HAT_PIPE=<name>`).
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
- Another agent (for example Codex) is added by implementing `AgentAdapter` only:
  `docs/ARCHITECTURE.md` section 11.
