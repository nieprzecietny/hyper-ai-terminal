# Contributing

This project was built by AI agents directed by a person, and it is meant to keep growing
that way. If you build software by talking to Claude Code, Codex or a similar agent, you are
exactly who this invitation is for. Hand-written code is just as welcome.

Po polsku też można: zgłoszenia i pull requesty po polsku są mile widziane.

## Ideas that need someone

- **More agents.** Claude Code and Codex are supported. The next one is one `AgentAdapter`
  implementation (`docs/ARCHITECTURE.md` section 11 says what the Codex one took). For Codex
  itself: its own voice key (F8), the "Implement this plan?" menu, and showing which agent a
  session belongs to are open.
- **More devices.** Layouts and profiles for Stream Deck XL, MK.2, Neo and Mini. The renderer
  and actions are device-independent; profiles and slot paging are not.
- **More terminals and platforms.** Everything terminal-specific sits behind
  `TerminalController`. Other Windows terminals, then macOS.
- **Voice.** A local speech-to-text provider that types the transcript into the chosen session.
- **Elevated terminals.** Today they are display-only. An opt-in elevated helper is a real
  security trade-off and needs a careful design before any code.
- **Usage on the deck.** Context window, cost and rate limits, without requiring the status
  line wrapper.
- **Polish.** Graphics on real hardware, animation timing, property inspector, translations.

Open an issue first for anything large, so effort is not wasted.

## Getting started

Requirements: Windows 10 or 11, Node.js 24+, the .NET SDK, Windows Terminal. A Stream Deck +
is needed only to try the result on hardware.

```powershell
git clone https://github.com/nieprzecietny/hyper-ai-terminal
cd hyper-ai-terminal
npm install
npx vitest run
```

See the result without hardware: `npm run preview -w @hat/render` writes PNG mock-ups of the
whole device and a browser gallery into `packages/render/dist/preview/`.

Install it on your own Stream Deck: `scripts\install.ps1` (read `README.md` first, in
particular the part about elevated terminals).

## Working with an AI agent

- `AGENTS.md` (also loaded by Claude Code through `CLAUDE.md`) gives the agent the commands,
  the layout and the hard rules. Keep it accurate when you change how things work.
- Point the agent at `docs/ARCHITECTURE.md` and at the component you want changed. One
  component per change works best.
- The safety rules are not optional. This software types into terminals and moves window
  focus; an agent testing carelessly can type into your real sessions. The rules in
  `AGENTS.md` prevent that.
- Ask the agent to state what it verified for real and what it only unit-tested. Then check
  the real thing yourself: several defects in this project were invisible to tests and showed
  up only on an actual Stream Deck.

## Pull requests

- All tests pass (`npx vitest run`) and all packages type-check (`npm run typecheck`).
- New behaviour comes with tests.
- Say in the description how you verified the change, and on what (unit tests, simulator,
  real session, real device).
- No telemetry, no network calls, no new runtime dependencies without discussion.
- By contributing you agree that your contribution is licensed under the Apache License 2.0.
