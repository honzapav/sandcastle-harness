# Changelog

## Unreleased

- `instructionsFile` config field (default `CLAUDE.md`): the instruction file the prompt core tells the agent to read first, so a repo driven by `AGENTS.md` does not point the agent at a file it does not have.
- The loop continues on the newest batch branch whose PR into `mainBranch` is still open instead of opening a new dated branch and PR every day; a new dated branch starts only when no batch is under review. `SANDCASTLE_BRANCH` still pins one. `start` and `status` show which branch applies.
- Optional `maxHours` config field (`SANDCASTLE_MAX_HOURS` overrides): a wall-clock deadline from supervisor start. Past it the loop stops with a `stopped` notification instead of starting another run or entering a limit wait or backoff that would end after the deadline.
- The `run-finished` message names the issues the run's commits close (`3 commits closing #12, #15`), read from the commit messages' closing keywords.
- Token consumption is logged per iteration in `loop.log` (summed over the captured session JSONL, deduplicated by message id) and the run total goes into the `run-finished` message.
- Prompt core lists the backlog as number, title and labels only; the agent reads the issue it picked with `gh issue view <N> --comments`. Bodies and comments of the whole backlog no longer enter the context every iteration.
- `start` and `check` build the Docker image when it is missing or `.sandcastle/Dockerfile` is newer than the image (same `sandcastle docker build-image` call the README documented as a manual step).
- `start` and `check` compare the harness tag pinned in `.sandcastle/package.json` with the installed version; on a mismatch they run `npm ci` in `.sandcastle` and restart from the fresh install. A lockfile still resolving the old commit is reported with the regenerate command instead of looping.
- `config.json` validation rejects unknown keys (top level, `keychain`, `labels`) with the list of known ones; a typo no longer silently leaves a default in force.
- A run failing on authentication (401, invalid or expired token, `not logged in`) stops the loop at once with a `stopped` notification instead of walking the 5+10+20+40+80+160 minute failure backoff.
- Usage-limit detection reads only the error of a failed run (stderr or the final `result` event of the iteration that exited non-zero), never the output of a finished run. An issue about rate limiting or a test printing 429 no longer parks the loop for 30 minutes.

## 0.3.2

- Host-mode preflight accepts gh as the credential helper under `credential.https://github.com.helper` (what `gh auth setup-git` writes), not only `credential.helper`.

## 0.3.1

- Host-mode supervisor test typechecks (v0.3.0 shipped with a `tsc` error in the test file only).

## 0.3.0

- `sandbox` config field: `docker` (default, unchanged) or `host`, which runs
  the agent directly on the loop machine through sandcastle's `noSandbox()`
  for repos whose toolchain only exists there (Xcode, macOS SDKs). Host mode
  gives the agent a private `CLAUDE_CONFIG_DIR` (`.sandcastle/claude-home/`),
  requires `claude` on `PATH` and gh as git's credential helper, skips the
  Docker checks and does not run `gh auth setup-git`.

## 0.2.0

- Optional `notify` config field: a shell command the supervisor runs on loop
  lifecycle events (`run-started`, `run-finished`, `complete`, `run-failed`,
  `limit-wait`, `stopped`) with the event in `SANDCASTLE_EVENT`/`MESSAGE`/
  `PROJECT`/`BRANCH`/`RUN`. Transport-agnostic; unset means no notifications.
  A failing or hanging notify is killed after 10 s and never affects the loop.
  (#1)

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
