## Interactive only

This repo changes only in interactive sessions with its owner (`docs/adr/0001-repo-jen-v-interaktivni-session.md`). No loop and no queue agent works here. If you are running in a loop, change nothing, comment on the issue that the repo is interactive-only and end the iteration.

## Gate

`npm test && npm run typecheck && npx biome ci --changed --since=origin/main --no-errors-on-unmatched` (node test runner over `src/*.test.mts`, then `tsc --noEmit`, then Biome on the files the branch changes, as CI runs it). Nothing is committed while it is red.

## Tests

`src/<module>.test.mts` next to each module, node test runner. A behaviour change in a module changes or adds tests in its test file.

## Documentation

`README.md` (Config table, Operate, Prompt, Upgrade, Troubleshooting) and `CHANGELOG.md` for every behaviour or config change; `templates/` for every new config field, file or Dockerfile change. Change them in the same commit as the behaviour. Changelog entries go under a `## Unreleased` heading at the top; the release commit renames it.

## Repo rules

- `config.json` stays backward compatible: every new field is optional with a default, and `check` reports what is on.
- Never bump `version` in `package.json`, never tag, never write `release X.Y.Z` in a commit message: releases are the human's.
- The loop you run in is the pinned release of this very package installed under `.sandcastle/node_modules`. Your changes to `src/` and `prompt/` do not affect the running loop; never assume they do.
- The container has node 24 and git only. macOS Keychain, tmux, the Docker daemon and the sandcastle `docker` sandbox itself cannot be exercised there: implement what unit tests can cover, describe the manual verification in a comment on the issue and leave the issue open when that is the only check left.
- Commit messages and the batch PR title are Conventional Commits with a scope (`feat(loop): ...`, `fix(host): ...`).
