# Changelog

## 0.1.2

- Sandbox setup commands get a 10-minute timeout each (sandcastle's 60 s default aborted iterations on a cold `npm ci`).

## 0.1.1

- `sandcastle-loop` resolves its own symlink in `node_modules/.bin`, so the package's `tsx` is found.
- Template pins the harness over `git+https`, not ssh.

## 0.1.0

Initial extraction from `honzapav/portuni/.sandcastle` (state of 2026-08-30).

- Launcher `sandcastle-loop start|stop|watch|status|check` driven by `.sandcastle/config.json`.
- Tokens read from the macOS Keychain inside the tmux command; per-project tmux socket.
- Supervisor with usage-limit survival and failure backoff; tokens reach the container as env only.
- Prompt core + per-repo project section; tracking issues order the backlog and never bound it.
