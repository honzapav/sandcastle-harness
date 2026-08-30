## Gate

`scripts/agent-gate.sh` (the same checks CI runs). Nothing is committed while it is red.

## Tests

- Server: `test/*.test.ts`, node test runner.
- Web: typecheck + build.

## Documentation

`CLAUDE.md`, `docs/`, and the public docs site `sites/docs/` for any behaviour, tool or API change. Change them in the same commits as the behaviour.

## Repo rules

- UI strings in Czech with diacritics.
- Never add secrets to webview code; the webview reaches the host only through Tauri commands.
- macOS-only verification (signed builds, end-to-end desktop tests) is not yours: describe the fix and how to verify it in a comment on the issue and leave it open.
