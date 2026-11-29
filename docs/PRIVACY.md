# Privacy

Hyper AI Terminal collects no data and sends nothing off your computer.

- **No telemetry, no analytics, no accounts.** The plugin makes no network requests.
- **Session events stay local.** Claude Code hooks pass each event (which can include your
  prompts, commands and file names) to the plugin over a named pipe on your own machine. The
  plugin keeps the current state of each session in memory to draw the keys. It does not store
  the events and does not forward them anywhere.
- **Logs contain counts and outcomes, not content.** At its normal log level the plugin log
  records things such as how many sessions are in which state and whether a key press
  succeeded, not prompts, commands or code. The log is a local file in the plugin's folder.
- **What the plugin reads:** Claude Code's list of running sessions on this machine (process
  id, folder, session name, busy or idle), and the titles of Windows Terminal windows and tabs,
  so it can show sessions and bring the right tab forward.
- **What the plugin changes, and only when you press the button for it:** it adds one folder,
  `~/.claude/skills/hyper-ai-terminal`, when you install the Claude Code hooks from the plugin
  settings, and removes it when you press Remove.
- **Voice.** Push to Talk presses a key for you. Recording and transcription are done by
  whichever dictation feature you chose (Claude Code's own, Windows voice typing, or another
  tool), under that product's terms. This plugin never touches the audio.

The source code is public: https://github.com/nieprzecietny/hyper-ai-terminal

Questions: open an issue at https://github.com/nieprzecietny/hyper-ai-terminal/issues
