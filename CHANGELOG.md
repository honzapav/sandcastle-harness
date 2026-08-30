# Changelog

## 0.1.0

Initial extraction from `honzapav/portuni/.sandcastle` (state of 2026-08-30).

- Launcher `sandcastle-loop start|stop|watch|status|check` driven by `.sandcastle/config.json`.
- Tokens read from the macOS Keychain inside the tmux command; per-project tmux socket.
- Supervisor with usage-limit survival and failure backoff; tokens reach the container as env only.
- Prompt core + per-repo project section; tracking issues order the backlog and never bound it.
