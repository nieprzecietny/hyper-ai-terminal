# Privacy

Hyper AI Terminal collects no data and sends nothing off your computer.

- **No telemetry, no analytics, no accounts.** The plugin makes no network requests.
- **Session events stay local.** Claude Code and Codex hooks pass each event (which can include your
  prompts, commands and file names) to the plugin over a named pipe on your own machine. The
  plugin keeps the current state of each session in memory to draw the keys. It does not store
  the events and does not forward them anywhere.
- **Logs contain counts and outcomes, not content.** At its normal log level the plugin log
  records things such as how many sessions are in which state and whether a key press
  succeeded, not prompts, commands or code. The log is a local file in the plugin's folder.
- **What the plugin reads:** Claude Code's list of running sessions on this machine (process
  id, folder, session name, busy or idle), and the titles of Windows Terminal windows and tabs,
  so it can show sessions and bring the right tab forward. For a Codex follow-up answer or
  native voice control, the bridge reads visible rows of the target console on demand.
  It uses them in memory to recognise the current controls.
- **What the plugin changes, and only when you press the button for it:** it adds one folder,
  `~/.claude/skills/hyper-ai-terminal`, when you install the Claude Code hooks from the plugin
  settings, and removes it when you press Remove. For Codex it adds one folder,
  `~/.codex/hyper-ai-terminal`, and its own entries in `~/.codex/hooks.json`; hooks you already
  have in that file are kept, a copy of the file as it was is saved in that folder, and Remove
  takes out exactly what was added. Codex itself asks you to review those hooks (`/hooks`)
  before it runs them.
- **Voice.** Push to Talk presses a key for you. Recording and transcription are done by
  whichever voice feature you chose (Claude Code dictation, Codex voice, Windows voice typing, or another
  tool), under that product's terms. This plugin never touches the audio.

The source code is public: https://github.com/nieprzecietny/hyper-ai-terminal

Questions: open an issue at https://github.com/nieprzecietny/hyper-ai-terminal/issues
