# sandcastle-harness

One RALPH loop for every repo. The launcher, the supervisor and the prompt
core live here and are versioned; a repo carries only `.sandcastle/config.json`,
its Dockerfile and a short project section for the prompt. A fix lands once
and reaches every repo through a version bump.

Built on [`@ai-hero/sandcastle`](https://github.com/mattpocock/sandcastle):
the agent (Claude Code, subscription auth) runs in a Docker container over a
bind-mounted git worktree, works through GitHub issues labelled
`ready-for-agent` one per iteration, commits to one branch per theme
(`backlog/tracking-<n>` for a tracking issue and the issues it lists,
`backlog/issue-<n>` for an issue no tracking issue lists),
pushes, opens or updates one PR per theme and never merges. The loop never
runs on extra usage and never stops on a Claude limit: a call that bills as
extra usage or hits a limit is aborted, its account is set aside until the
reset, and the loop goes on on the next account; only when every account is
out does it wait, for the earliest reset (see Claude accounts and limits).

## Changes to this repo

This repo changes only in interactive sessions with its owner: no loop and no
queue agent works on the harness itself, and the AI queue runner refuses to
start either here. Every pull request needs the owner's approval before it
merges (`.github/protected-files.json` lists every path under `approval`).
The decision is in [ADR-0001](docs/adr/0001-repo-jen-v-interaktivni-session.md).
`templates/` and the rest of this README describe the loop in other repos.

## Set up a repo

1. Files in `<repo>/.sandcastle/`:

   | File | Source |
   |---|---|
   | `package.json` | `templates/package.json` — names this harness over `git+https` as `#semver:*`, the newest release (the loop machine's git credentials must read this private repo). No version to maintain and no lockfile; a version tag and a committed lockfile belong only to a repo held on one version, see Upgrade |
   | `config.json` | `templates/config.json` — see Config |
   | `prompt.project.md` | `templates/prompt.project.md` — gate, tests, docs, repo rules |
   | `Dockerfile` | `templates/Dockerfile` plus the repo's build dependencies |
   | `bootstrap.sh` | `templates/bootstrap.sh` — the one command the loop is driven with; installs the harness when it is missing, holding the update lock the launcher's own updates take (keep it executable: `chmod +x`; copy it again when the harness changes it, see Upgrade) |
   | `README.md` | optional, repo-specific notes |

   Add to the repo `.gitignore`:

   ```
   .sandcastle/logs/
   .sandcastle/worktrees/
   .sandcastle/agent-repo/
   .sandcastle/runs/
   .sandcastle/node_modules/
   .sandcastle/prompt.generated.md
   .sandcastle/prompt.*.generated.md
   .sandcastle/claude-home/
   ```

   The same lines are in `templates/gitignore`. The second prompt line covers
   the review and fix prompts (`prompt.review.generated.md`,
   `prompt.fix.generated.md`).

2. GitHub labels: `ready-for-agent`, `ralph-tracking`, `human-only` (names
   configurable). A `ralph-tracking` issue is optional; it defines a theme:
   the issues it lists share one branch and one PR, in its order, under the
   PR title it prescribes. Every other `ready-for-agent` issue gets a branch
   and a PR of its own.

3. Keychain entries on the machine that runs the loop (values never on disk;
   over ssh unlock the login keychain in the same `ssh -t` command):

   ```bash
   ssh -t <host> 'security unlock-keychain ~/Library/Keychains/login.keychain-db && \
     security add-generic-password -U -s sandcastle.claude-code.oauth-token -a "$USER" -w'
   ```

   Claude token: `claude setup-token` under the account the loop should bill.
   One entry per account you want to be able to run on, named in
   `keychain.claudeTokens`; `sandcastle-loop start <profile>` picks the one
   the loop starts on, the others are where it goes on a limit. The token carries the account on its own -- the loop never reads a
   `CLAUDE_CONFIG_DIR` profile directory, so which profile minted the token is
   the only thing that decides what it bills.
   GitHub: the loop works as the GitHub App of the repo's world. Name it in
   `.sandcastle/config.json` instead of `keychain.githubToken`:

   ```json
   "githubApp": {
     "slug": "firebird-aiq-agent",
     "appId": "6169637",
     "installationId": "191716787",
     "privateKeyKeychainService": "aiq.github.app.firebird.private-key"
   }
   ```

   The App needs Contents, Issues and Pull requests: read and write, and
   Actions, Checks and Metadata: read (the batch summary reads failed CI
   runs; Metadata also lists who has access to a private repo, see
   `trustedAuthors`), and an installation that includes the repo. Commit
   statuses: read is used when the App has it. The loop asks GitHub for a
   token with exactly these permissions, whatever else the App may do: Actions
   never more than read, Workflows never. When the App lacks one of them, the
   loop asks for what the installation does have of the list, never for a
   token without a list. A token that comes back with Workflows or with
   Actions other than read is revoked and the loop ends as a fault of the
   environment, also when the token is renewed during a run. Its private key is
   one Keychain entry; the AI queue runner's console already stores the
   world keys as `aiq.github.app.<world>.private-key`, and the loop reads the
   same entry. To store one yourself, generate the key in the App's settings
   (*Private keys*, *Generate a private key*) and save the file in one line:

   ```bash
   security add-generic-password -U -s aiq.github.app.<world>.private-key -a "$USER" \
     -w "$(base64 -i <downloaded>.pem)" && rm <downloaded>.pem
   ```

   The value may be the PEM, the PEM without line breaks, base64 of it or
   the hex `security -w` prints for a value with line breaks. The key stays
   in the supervisor: it issues the installation token (one hour) and renews
   it while the loop runs, and the agent only ever sees the token. The token
   is issued for the loop's repo only (the name in origin's url), not for
   every repo of the installation; `"repositories": ["<name>"]` in
   `githubApp` adds repos of the same owner the agent also needs. When the
   loop ends the supervisor revokes the token at GitHub. PRs,
   commits and comments carry `<slug>[bot]`. To replace a key, generate a new
   one, store it under the same entry, restart the loop and delete the old
   key in the App's settings.

   Without an App: `keychain.githubToken` names a Keychain entry
   (`sandcastle.<project>.github-pat`) holding a fine-grained PAT with the
   repo selected under *Only select repositories*, Contents, Issues, Pull
   requests: read and write, and Actions: read. One PAT per repo; a PAT
   shared between loops silently gives every loop the same permissions.
   `keychain.githubToken` and `githubApp` exclude each other.

4. Claude Code hooks for the repo (optional, the same for interactive
   sessions and the loop): copy `templates/claude-hooks/post-edit-biome.mjs`
   and `stop-verify.mjs` unchanged to `<repo>/.claude/hooks/` and merge
   `templates/claude-hooks/settings-fragment.json` into the committed
   `<repo>/.claude/settings.json`. The PostToolUse hook runs
   `biome check --write` on the edited file only (a no-op without a local
   Biome) and returns what it could not fix with exit 2. The Stop hook runs
   the repo's quick check when the working tree has changes: the
   `verify:quick` script of `package.json` or `{"command": "..."}` in
   `.claude/hooks/verify.json`. The command is taken from the committed
   version (`HEAD`), so an uncommitted edit by the agent cannot change which
   command the hook runs (the check still runs the working tree's code and
   tests, with the same trust as the gate); write `verify:quick` with the tools themselves (`tsc --noEmit &&
   vitest run`), not `npm run ...`, which would read the working-tree
   `package.json`. A loop whose `prompt.project.md` already runs the gate
   sets `"sandboxEnv": { "CLAUDE_STOP_VERIFY": "off" }` in `config.json`, so
   the gate does not run twice. Keep the repo copies identical to the
   templates; exclude `.claude/hooks` from Biome if its formatting differs.

5. Start it. There is no install step: `bootstrap.sh` finds node (nvm
   included, which a non-interactive ssh shell does not have on `PATH`) and
   runs `npm ci` when `.sandcastle/node_modules` is missing, and the launcher
   builds the Docker image when it is missing or older than
   `.sandcastle/Dockerfile`:

   ```bash
   ssh -t <host> 'cd <repo> && ./.sandcastle/bootstrap.sh start'
   ```

   The image build runs `docker build -t <image> -f .sandcastle/Dockerfile`
   with `AGENT_UID`/`AGENT_GID` of the loop user and `DOCKER_CONFIG` pointing
   at a throwaway config: the credential helper of Docker Desktop fails on a
   locked login keychain over ssh, and the base image is public. The daemon
   of the active Docker context is passed as `DOCKER_HOST`, so the throwaway
   config does not lose the context (an explicit `DOCKER_HOST` wins). First build
   takes minutes; later starts reuse the image. With `sandbox: host` there is
   no image and no Dockerfile; see Host mode.

## Config

`.sandcastle/config.json`:

| Key | Default | Meaning |
|---|---|---|
| `project` | required | Short id; tmux socket and session are `sandcastle-<project>` |
| `sandbox` | `docker` | `docker`: isolated container over the worktree. `host`: the agent runs directly on the loop machine — see Host mode |
| `image` | `sandcastle:<project>` | Docker image (`sandbox: docker`) |
| `dockerContext` | `.sandcastle` | Build context of the image, relative to the repo root; `.` when the Dockerfile copies files from the repo |
| `keychain.claudeToken` | `sandcastle.claude-code.oauth-token` | Keychain service of the Claude token used when `start` gets no profile |
| `keychain.claudeTokens` | `{}` | Profile -> Keychain service. `start <profile>` picks the account the loop starts on, the rest are the accounts it switches to on a limit, in this order. An unknown profile is refused, never defaulted |
| `keychain.githubToken` | required without `githubApp` | Keychain service of the GitHub PAT; excluded by `githubApp` |
| `githubApp` | unset | The loop works as a GitHub App instead of a token: `slug`, `appId`, `installationId`, `privateKeyKeychainService`, optional `repositories` (further repos of the same owner the App's token covers) — see Set up a repo, step 3 |
| `keychain.sandboxSecrets` | `{}` | Further secrets the agent's tests or scripts need, `ENV_NAME` -> Keychain service (`{ "TURSO_TOKEN": "skill.turso.token" }`). Read like the tokens, handed to the agent as environment; `check` lists the names. Names are `[A-Z_]+`, the two token names are refused |
| `keychain.notifySecrets` | `{}` | Secrets of the `notify` command, `ENV_NAME` -> Keychain service (`{ "NTFY_TOPIC": "sandcastle.ntfy.topic" }`). Read like the tokens, handed to the notify command's environment only, never the agent's; `check` lists the names. `SANDCASTLE_*` and the two token names are refused |
| `model` | `opus` | Claude model of the implementation phase; `SANDCASTLE_MODEL` overrides |
| `branchPrefix` | `backlog` | Theme branches `<prefix>/tracking-<n>` and `<prefix>/issue-<n>`; `SANDCASTLE_BRANCH` pins one branch (see Themes) |
| `maxIterations` | `10` | Iterations per run; `SANDCASTLE_MAX_ITERATIONS` overrides |
| `maxRuns` | `24` | Runs per supervisor lifetime; `SANDCASTLE_MAX_RUNS` overrides |
| `switchAccountAt` | `{ "fiveHour": 85, "sevenDay": 95 }` | Percent of a subscription window at which an account gets no new agent call: the loop moves to the next account before the window runs out mid-call. The 5-hour window resets within hours and gets the wider margin; a 7-day one parked early keeps the account off for days. A number sets both. Integers 1-100 |
| `maxHours` | unset | Wall-clock cap in hours from start; `maxRuns` caps attempts, this caps time (failure backoffs count). The loop stops with a `stopped` notification before a run or a backoff that would end past the deadline. A usage limit wait never stops it: after the reset the deadline starts again. `SANDCASTLE_MAX_HOURS` overrides |
| `idleTimeoutSeconds` | `1800` | Agent idle timeout (long for repos whose first build is quiet for minutes) |
| `callTimeoutMinutes` | `180` | Wall-clock cap on one agent call (an iteration, a review, a fix round, a plan), for a call that keeps talking and so never meets `idleTimeoutSeconds`. The call is ended and counts as a failed call, never as an account limit; what it left is kept (see Work an agent call left) |
| `accountWaitMinutes` | `15` | With every account out, a numbered run waits for the nearest reset when it is at most this far away; further away it saves its work and ends with outcome `account-limit`, as long as the theme still has a workable issue. A loop without a run id always waits — see Claude accounts and limits |
| `autoCompactWindow` | `750000` | Context size in tokens at which Claude Code compacts (at least 100000; the model's window when that is smaller), written into the agent's settings.json. A value of 1 to 99 from an older config is read as the percentage of a 1M window left and converted (`25` is `750000`) — see Context budget |
| `sandboxSetup` | `[]` | Commands run in the container after `gh auth setup-git`, one after another; the first failure stops the run (dependencies, placeholders) |
| `sandboxEnv` | `{}` | Non-secret env for the container; keys that look like secrets are refused (those go in `keychain.sandboxSecrets`) |
| `hostPreStart` | `[]` | Host commands the launcher runs before tmux starts (scratch DB and the like). Output is captured to a file (any size); on a non-zero exit `start` prints the last 30 lines and stops, so do not redirect the commands to `/dev/null` or end them with `\|\| true`. They run with the same throwaway Docker config as the image build (no credential helper) |
| `hostPreStartTimeoutSeconds` | `600` | Each `hostPreStart` command is killed after this long together with everything it started, and `start` stops with the last 30 lines of its output |
| `hostPostStop` | `[]` | Host commands run once when the loop ends, whatever ended it (`complete`, any `stopped`, `stop`, Ctrl-C), so a stack `hostPreStart` brought up does not stay up for weeks: `["supabase stop"]`, `["docker compose -f .sandcastle/scratch-db.yml down"]`. Same environment and output capture as `hostPreStart`. A failure never changes the outcome of the batch: the last 30 lines go to `loop.log` (or the `stop` terminal) and `notify` gets `host-post-stop-failed` (unless `notifyEvents` leaves it out) |
| `hostPostStopTimeoutSeconds` | `600` | Each `hostPostStop` command is killed after this long together with everything it started |
| `labels` | see above | `ready`, `tracking`, `humanOnly`, `blocked` (default `agent-blocked`, added by the harness to a stuck issue and to the workable issues of a theme the agent ended with no code change; created when missing at that point), `agent` (on every PR the loop opens), `closedByAgent` (on every issue it closes), `needsHuman` (default `needs-human`, added by a human to stop the merge pass on a PR; the harness never adds it, the batch summary lists PRs that carry it; created when missing), `priority` (default `priority`, added by a human: the issue goes first in the batch plan), `needsTriage` (default `needs-triage`, on the issues the harness files for review findings outside a PR's diff; created when missing) |
| `pricing` | `{}` | Token prices per model id, USD per million tokens (`{ "input": 2, "output": 10, "cacheWrite"?: 2.5, "cacheRead"?: 0.2 }`), overriding the built-in table — see Usage and cost |
| `commitPrefix` | `RALPH` | Commit message prefix |
| `trustedAuthors` | people with write access (private repo), else repo owner | GitHub logins whose issue bodies and comments the agent and the reviewer see; the agent's own login is always added. Unset, resolved with `gh` at start: in a private repo the people with write access to it (write, maintain or admin, from a collaborator invite, a team, the organisation's base permission or organisation ownership; read-only and triage users are not trusted, as they could steer an agent that pushes), in a public or internal repo the repo owner (an organisation owner writes no comments, so a public org repo sets this). Set, the list replaces that default. Apps and bots are trusted only when listed. Other authors' text is left out and counted — see Prompt |
| `promptVars` | `{}` | Values for the optional sentences of the prompt core: `runtimeTargets` (array), `lessonsDoc` (path), `evidenceCommands` (array). An unset one removes its sentence — see Prompt |
| `promptProject` | `.sandcastle/prompt.project.md` | Project section of the prompt |
| `instructionsFile` | `CLAUDE.md` | The repo's agent instruction file. `CLAUDE.md` is injected by Claude Code, so the prompt says not to read it again; any other name (`AGENTS.md`) the prompt tells the agent to read once at the start of the iteration. The agent never changes it, `CLAUDE.md`, `AGENTS.md` or `.claude/`; it proposes a rule in the PR body under `Návrh pravidla` |
| `mainBranch` | `main` | Branch the agent syncs with and targets with the PR |
| `requireMain` | `true` | Launcher refuses to start unless the working tree is on `mainBranch`, clean and equal to origin |
| `harnessUpdates` | `"latest"` | `"latest"`: `start` and `check` install the newest harness release when it is newer than the running one, without changing the repo's files. `"pin"`: the loop runs exactly the version pinned in `.sandcastle/package.json` (to hold a repo still or roll back) |
| `review` | `{ "model": "fable", "fallbackModel": "opus", "when": "run" }` | Second phase, its own session on the account the loop is on: `model`, optional `fallbackModel`, optional `prompt`, `when` (`run` default, or `issue`), `maxFixRounds` (`1` default, `0` to `2`; `fixRounds` is its old name and still read). A block replaces the default as a whole; `false` turns the review off — see Review phase |
| `plan` | `{ "model": "sonnet" }` | The model that proposes the order of the themes where the hard conditions leave it open; `false` orders by the rules alone — see Batch plan |
| `telemetry` | unset | OTLP export of the agent's own metrics and events — see Telemetry |
| `notify` | unset | Shell command run on the loop events a human needs: the loop's start, its end, and what needs attention and reaches no webhook — see Notifications |
| `notifyEvents` | unset | List of event names the `notify` command gets instead of the default selection — see Notifications |
| `webhook` | unset | `{ "url", "secretKeychainService" }`: every lifecycle event and a heartbeat every 10 minutes as a signed JSON POST to `url`; the HMAC secret comes from the Keychain — see Webhook |
| `egress` | `{ "enabled": true, "allow": [], "hostPorts": [] }` | Docker mode: the container reaches the outside only through an allowlist proxy. `allow` adds hosts to the defaults (`*.domain` for subdomains), `hostPorts` opens single TCP ports of the Docker host as `egress-proxy:<port>` (a scratch database), `enabled: false` turns the fence off — see Network egress |
| `perRunDatabase` | `false` | The repo's `hostPreStart`, `hostPostStop` and `sandboxEnv` use the run's variables, so every run brings up a database of its own and several runs may go on at once — see Runs |
| `runPorts` | `{ "from": 21000, "to": 21999 }` | Host ports a run's database port and port block are taken from — see Runs |

Unknown keys are refused at start (`unknown config key: ...`, with the known
keys listed), so a typo cannot silently leave a default in force. This holds
for every nested block too; `keychain.claudeTokens` and `pricing` are
free-form maps.

`SANDCASTLE_SCOPE` (e.g. `"only issue #84"`) narrows the issue selection for a
start: a scope that names issues keeps only those, in their themes; any other
text goes to the agent as it is.

### Host mode

`"sandbox": "host"` runs the agent on the loop machine itself, for repos whose
toolchain exists only there (Xcode and the macOS SDKs for a Swift app). The
agent gets the same worktree under `.sandcastle/worktrees/` and the same
tokens, as its process environment. What differs:

- No isolation. Claude Code runs with `--dangerously-skip-permissions` as the
  login user; everything that user can reach, the agent can reach. Use it on a
  machine that holds nothing the agent must not touch.
- `CLAUDE_CONFIG_DIR` points at `.sandcastle/claude-home/` (gitignored), so the
  agent sees none of the machine's own Claude profile: no MCP servers, hooks,
  skills or memory. The directory is created empty at each supervisor start.
- `claude` must be on `PATH` (checked at start), and git's global credential
  helper must be gh (`gh auth setup-git`, once per machine; checked at start).
  gh serves `GH_TOKEN` from the environment, so pushes and PRs use the loop's
  PAT, not the machine's gh login. With `githubApp` the agent's
  `GH_CONFIG_DIR` points at the loop's gh config directory instead, and gh
  serves the App's current token from there.
- `sandboxSetup` commands run on the host in the worktree; `gh auth setup-git`
  is not run (it would rewrite the machine's global git config).
- Docker is not required or checked.

### Iterations

One iteration is one issue and one fresh context. The agent picks an issue,
finishes it (commit pushed, PR open, issue closed) and ends its turn with
`<promise>ISSUE_DONE</promise>`; the harness starts the next iteration on the
same branch with a context that holds nothing of the previous issue. The other
signal, `<promise>COMPLETE</promise>`, means the theme has no workable issue left and
ends the theme. The harness ends it by itself, without another agent call,
when an issue was the theme's last.

A run is up to `maxIterations` such issues; then the run ends, the next one
starts a new sandbox and syncs the branch. Capacity of a theme is therefore
`maxIterations x maxRuns` issues; each theme gets `maxRuns` of its own and
`maxHours` caps the whole start. An iteration that ends without a signal
(the agent spent the budget without finishing) costs the rest of that run's
budget, not the loop. Nothing is lost between iterations: the worktree and the
batch branch stay, and an unfinished issue is simply open again on the next
issue list.

### Themes

One PR carries one theme. At start, and when a theme ends, the harness reads
the open `labels.ready` issues (not `labels.humanOnly`, `labels.blocked` or
`labels.tracking`) and the open `labels.tracking` issues by trusted authors,
and groups them:

- A tracking issue is a theme on `<branchPrefix>/tracking-<n>`. It holds every
  workable issue the tracking issue's body names as `#<n>`, however many. An
  issue two tracking issues name belongs to the older one.
- An issue no tracking issue names is a theme of its own on
  `<branchPrefix>/issue-<n>`.
- A follow-up (`Regression of #<PR>` or `Scope cut of #<PR>` on the first line
  of an issue by a trusted author) of an open batch PR joins that PR's branch,
  since a branch off `mainBranch` would not hold the code it is about. A
  tracking issue that names the follow-up goes first.

Which theme goes next is the batch plan's business (see Batch plan). The agent
gets the theme in its prompt and only the theme's issue texts. When the theme
ends, the harness closes it like a loop end (review, ready for review, `complete`,
`batch-summary`) and goes on with the next theme on its own branch, in the same
start. A theme the agent left with issues open (an open predecessor) is taken
again in that start only if it gained an issue; the next start tries it again.

Before a theme starts, the harness checks its issues against the predecessor
rule (`src/predecessors.mts`; the prompt states the same rule). A
predecessor is an issue of the repo that a dependency statement names with
`depends on`, `blocked by`, `waits for`, `závisí na` or `čeká na`, any case:

- a line of the issue's own body by a trusted author (`**Závisí na:** #413.`);
- a line of a tracking issue that starts with the dependent issue
  (`- #48 závisí na #44 a #47`);
- the dependency column of a tracking issue's table (`| # | Issue | Blocked by |`),
  with `#N` or the row labels of the same table (`F1`).

`PR #N` and `owner/repo#N` are no predecessors. A predecessor counts as open
when the issue is open, or when it is closed and an open PR of another branch
still closes it (GitHub's `closingIssuesReferences`): its code is on neither
the theme's branch nor `mainBranch` until the merge. A theme none of whose
issues is workable is skipped without a branch, a draft or an agent call, and
the log names what each issue waits for (`Skipping theme backlog/issue-414:
#414 waits for #413 (closed, its PR #419 is not merged)`). Its issues stay
ready for a later start. A predecessor gh cannot read counts as closed: the
agent decides, and the empty-batch safety net (Batch PR) catches a refusal.

With nothing workable the start ends without an agent call. When gh cannot
read the issues or PRs, the start stops (`stopped`, exit 1) rather than mix
issues on one branch. The same holds after a theme: the theme is closed as done,
then the start stops instead of reporting an empty backlog.

The harness and the prompt list the ready issues with one query: open,
`ready`, without `humanOnly`, `blocked` and `tracking` issues, the 500 newest.
Every issue of the chosen theme is therefore in the agent's lists.

`SANDCASTLE_BRANCH` pins one branch. A theme's branch means that theme and
nothing after it. Any other branch means the agent works the whole issue list
on it, as one PR; that is the operator's choice, and the only way to mix.

Open PRs of dated branches (`<branchPrefix>/YYYY-MM-DD`, the scheme up to
0.22) get no new work: the issues they left open are themes like any other.
A draft PR no theme will touch stays a draft: the loop never releases unfinished work to the merge pass, a human decides.

### Batch plan

Before every theme choice (at start, and each time a theme ends) the harness
orders all workable themes anew, so a label added or an issue filed while a
theme runs decides the next choice. The running theme is never interrupted.
The order, strongest rule first:

1. Dependencies: a theme comes after the theme one of its issues waits for
   (the predecessor rule below). No other rule overrides this.
2. `labels.priority` (default `priority`): a theme with a labelled issue goes
   before every theme without one. A theme a priority theme waits for counts
   as priority too. The label is a human's; the harness never adds it.
3. A theme with an open PR (work in progress) before a new one.
4. The order a model proposes from the issue texts (`plan.model`, default
   `sonnet`).
5. The theme that unblocks the most other ready issues.
6. The lowest issue number.

The model is a session of its own (`phase=plan`, prompt `prompt/plan.md`, on
the account the loop is on, on the branch `<branchPrefix>/plan`, which gets no
commit). It is asked only when rules 1 to 3 leave more than one candidate for
the first place, and again only after an issue it ordered was edited or
relabelled or a new one appeared. It orders within what the rules leave open:
a proposal that puts a priority issue last or a dependent issue first changes
nothing about those. A plan session that fails or names no order leaves the
order to rules 5 and 6, with a line in `loop.log`. `"plan": false` skips the
model altogether.

Each choice writes the plan to `loop.log`
(`Batch plan: 1. backlog/issue-586 (#586; priority) 2. ... Order: <reason>.`,
each theme with the rule that placed it) and the webhook carries it as `plan`
and `plan_duvod` with every event (see Webhook).

When the loop has no theme left to work on but themes remain that wait for an
unmerged PR or an open issue, it ends with `needs-human` instead of
`complete`: the message names the PRs to merge, the batch summary's first
line reads `needs a human, the remaining themes wait for unmerged PRs #419`,
and the webhook's `batch-summary` carries `ok: false` and `ceka_na_pr`. The
finished theme's own PR is still marked ready for review.

### Batch PR

The harness keeps the PR of every theme, with or without `webhook`:

- It opens the PR as a draft before the first iteration (label
  `labels.agent`, title `chore(sandcastle): batch <branch>`). An open PR of
  the branch (a resumed batch) is reused and keeps its draft state.
- A batch branch origin lacks starts there as one empty commit on
  `mainBranch` (`<commitPrefix>: open batch <branch>`), made through the
  GitHub API, since GitHub refuses a PR without commits. A local branch of
  that name (in the agent's clone, or in this repo in host mode) is moved to
  origin's; when it holds commits that are not on `origin/<mainBranch>`, or
  a worktree has it checked out, the harness logs it and leaves the PR to
  the agent for this start.
- The prompt names the PR, so the agent updates it instead of opening one.
- After every finished issue the harness appends a `Closes #<N>` line for
  each issue the batch closed that the body lacks.
- After a theme that ends well (`batch-summary` with `ok`) it
  marks the batch PR ready for review, if the body closes at least one
  issue: the draft it opened in this start, or a reused PR that carries
  `labels.agent`. A stop, a failure or a signal leaves the draft a draft.
- A PR with no change against `mainBranch` is never marked ready, neither
  here nor when a review hands it to the merge pass, whatever its body says.
  The comparison is read right before the marking; when GitHub does not give
  it, the PR stays a draft.
- A draft the harness opened in this start is closed when the batch ends
  with no difference against `mainBranch` (0 files in GitHub's compare, so
  nothing beyond the `open batch` commit). The branch stays. The closing
  comment says why and what happened to the theme's issues. A resumed PR,
  one this start did not open, is never closed.
- A theme the agent ended itself (`batch-summary` with `ok`) in a start that
  made no commit and closed no issue for it would be taken again by the next
  start with the same result. Its workable issues get `labels.blocked`
  (created when the repo lacks it) and a comment with the reason; remove the
  label to have the issue taken again. What the branch held before the start
  does not matter, nor who opened the PR, nor whether there is one. An issue
  is workable when it is still in the ready list (open, not blocked, not
  `humanOnly`) and no predecessor holds it back. An issue that waits for a
  predecessor, or whose predecessor could not be read, keeps its state. A
  batch that was stopped or failed (a signal, `maxRuns`, `maxHours`, a
  rejected token) leaves its issues ready.
- Commits the agent made that origin does not have (the draft's branch still
  equals `mainBranch`, or there is no PR and no branch) are a failed push:
  the draft stays, nothing is labelled. Only the batch's own commits count:
  the agent's merge of `mainBranch` and the commits of `mainBranch` it brings
  in are no work of the start.
- In each of these cases the reason goes into the `batch-summary` message
  and its `duvod` field, followed by what happened to the issues: which got
  the label, which did not and why, and which gh refused to label (the theme
  is then not blocked). `blokovano` and `blokace_selhala` carry the same as
  lists.

Every step is bookkeeping: a `gh` or `git` failure (60 s timeout each) is
logged with gh's error text and the agent opens the PR with its first
issue. Repos whose CI skips draft PRs get no checks on the batch PR
until it is marked ready, so a review phase during the batch sees none.

### Iteration bounds

The one-issue rule does not depend on the model keeping it:

- The supervisor reads the agent's stream. A `gh issue close` marks the issue
  closed; if the agent then starts another tool call instead of ending its
  turn, the iteration is aborted. Everything the issue needed (commit, push,
  PR, close) is done before that point, so only the tail of the turn is lost --
  together with sandcastle's usage report for that iteration, which is why an
  aborted iteration logs no usage line.
- The sandbox gets a `PreToolUse` hook (`hooks/close-guard.mjs`, written to
  the agent's Claude Code settings at every sandbox start). Once
  `gh issue close` has run in a session, `Edit`, `Write`, `MultiEdit`,
  `NotebookEdit` and any `git commit`, `git push` or second `gh issue close`
  are denied with "This iteration's issue is closed. Output
  `<promise>ISSUE_DONE</promise>` and stop." Reading, searching and running
  the gate stay allowed. This catches what the stream cannot: Claude Code
  reports no `Edit` calls in its stream.
- What only the human does is denied for the whole session, in every phase:
  `gh pr merge`, `gh release`, `git tag <name>`, force pushes (`--force`,
  `--force-with-lease`, `-f`, `+<refspec>`) and pushes to `mainBranch`
  (`git push origin main`, `HEAD:main`). The same settings carry them as
  `permissions.deny` rules, and the close guard refuses them too. It reads
  the command the way the shell does, so it also catches them quoted, inside
  a compound command, a command substitution or `bash -c`, and lets a mere
  mention in a quoted message, a heredoc body or a comment through. The
  settings hold no `allow` rules.
- An issue that two consecutive iterations pick and do not close gets the
  `labels.blocked` label, a comment naming those iterations and an
  `issue-blocked` notification. The prompt's issue list leaves labelled issues
  out, so one unworkable issue cannot eat a whole loop; a human removes the
  label after fixing the issue.

`--max-turns` as a fourth bound is not available: sandcastle 0.12 builds the
`claude -p` command itself and takes no extra flags.

### Context budget

The agent's context is one iteration's budget, and a compaction near the top
of the window is the most expensive thing that can happen in it (the Portuni
loop peaked at 967k tokens with two compactions in one iteration; 87 % of its
token cost was cache reads of that context). Three things keep it bounded:

- `autoCompactWindow` (default 750000 tokens) goes into the agent's
  `settings.json`, so with a 1M window Claude Code compacts with a quarter of
  it left instead of at the edge. A model with a smaller window compacts at
  its own limit.
- The prompt tells the agent to read a file once, to run the gate once per
  issue, and to send long command output to a file and print the summary.
- `bashOutputMaxChars` stays at Claude Code's default of 30 000 characters.
  The harness never raises it: a gate that prints more than that is the thing
  to fix, which is what the "Gate output" section of
  `templates/prompt.project.md` asks projects to do.

The settings file is written at every sandbox start, together with the close
guard, so changing `autoCompactWindow` needs no image rebuild.

### Usage and cost

Every finished iteration logs one line to `.sandcastle/logs/loop.log`:

```
[loop 2026-09-19T08:31:02.104Z] Iteration 1/10 phase=implement issue=#17 duration=18m32s in=1200 cacheWrite=34000 cacheRead=980000 out=8100 total=1023300 cost=$1.23 subagents=0
[loop 2026-09-19T11:02:41.882Z] Run finished: 4 iterations, 6 commits closing #17, #19, #20, duration=2h31m39s in=... cost=$7.41
```

The tokens are the whole session's: the sum over every assistant message of
the captured session (sandcastle's own parser reads only the last message),
or, when the session was not captured, the totals of Claude Code's closing
`result` event. `issue` is the issue the iteration closed and `duration` its
own clock, both read from the captured session; an iteration whose session was not captured
logs `issue=-` and `duration=-` but still counts its tokens. `subagents` is
the number of subagents the iteration spawned (its `Agent` tool calls in the
captured session), `-` when the session was not captured; the tokens and cost
on the line include the subagents' (their transcripts, which sandcastle copies
next to the session), priced at the iteration's model, so a subagent on a
cheaper model is overstated. `closing` on
the run line lists the issues the run's iterations closed: the ones whose
`gh issue close` the supervisor saw in the stream, plus, for an iteration
it did not, the issues named by closing keywords (`Closes #N`, `fixes #N`)
in that iteration's commits. `status` sums the
lines of the current loop (the run since the last `Run 1/N starting`), and the
`issue-done`, `run-finished` and `complete` notifications carry the same
numbers.

`cost` is an estimate: tokens times the model's list price, cache writes at
1.25x and cache reads at 0.1x the input price unless the built-in table or `pricing` says otherwise.
The loop runs on a Claude subscription, so the dollars are not an invoice —
they are the unit that makes issues, models and projects comparable. A model
the built-in table does not know (a context window suffix such as `[1m]` is
ignored for the lookup) logs `cost=n/a` until `pricing` gives it a
price; `check` prints which price is in use.

### Review phase

The loop runs in two phases, both on the account the loop is on: the
implementation on `model` (the newest Opus by default), then the review as its own
session with none of the implementation's context. A config without a
`review` key reviews on the newest Fable (the `fable` alias), falling back to Opus on a usage limit,
after every run:

```json
"review": {
  "model": "fable",
  "fallbackModel": "opus",
  "when": "run"
}
```

A `review` block of its own replaces this default as a whole (`model` is
then required; `fallbackModel` applies only when the block names it).
`"review": false` turns the review phase off and the loop implements only.

Implementation, review and fix rounds share one account at a time: `start
tempo` implements and reviews on the Tempo token until it is out, then all
three move on together (see Claude accounts and limits). `when` decides when the review runs: `run` (default) after a
run's implementation phase ends, `issue` after every finished issue. A
`review.profile` left over from 0.6 is refused by name, not ignored.

`fallbackModel` covers a model with its own usage limit: when the review on
`model` fails with a limit message (session, usage, rate or monthly spend
limit, 429, overloaded), the same review runs once more on `fallbackModel`,
same account, and the log and `review-started` notification say so. A limit
the stream reports (extra usage, a rejected status) is the account's and
skips the fallback; so does one the fallback hits: the account is set aside
and the review runs again on the next account, or after the wait. Any other
failure ends the review as before.

The reviewer works from `prompt/review.md` (a repo can replace it with
`review.prompt`) with the same project section the implementation phase gets.
It reads every PR the run produced -- the batch branch's PR plus each open
PR that was opened or pushed to since the loop started (or, after the first
review phase, since the last one), such as one the agent opened from a side
branch of its own; the review-started notification lists their numbers --
on two axes: against the issues they close and
against the specs and repo standards. The issues in its context are the ones
those PRs close and nothing else: every `Closes #N` (or `Fixes`, `Resolves`)
in a PR body or commit message and every `## Issue #N` section of a PR body,
so issues other batches closed do not fill the reviewer's context. Each
PR's earlier reviews and comments are in the context too, by trusted
authors only, so a review after a fix round checks the fix iteration's
answers. It verifies every claim in each PR body by running the commands it names, and
then:

- gives each closed issue to its own subagent and checks each subagent's
  evidence before accepting a finding,
- posts one review per PR with findings by severity (`blocking`, `major`,
  `minor`), each with the file and line, why it is wrong and how to show it
  fails, and a `Could not verify` list of what it could not check and where
  it looked,
- reads each PR's checks (`gh pr checks`, waiting for pending ones): a failed
  check is a `blocking` finding,
- counts a suppression the PR adds (`biome-ignore`, `eslint-disable`,
  `fallow-ignore`, `@ts-expect-error`, a skipped test, a lowered threshold)
  as a `major` finding unless the PR says why it is needed,
- leaves `minor` findings as review comments.

It never edits code, commits, pushes, merges or closes an issue. A review
that fails is a missing opinion, not a failed batch: the loop logs it,
notifies `review-failed` and goes on. A review is decided by whether it was
posted: when sandcastle's worktree cleanup fails after the reviewer ended
(`... is not a working tree`) and every PR under review got a review from a
trusted author since the phase started, the review counts, with the signal
the reviewer streamed. A fix round that streamed `FIX_DONE` counts the same
way.

The review covers the loop's own work only: the theme's PR, and a PR from a
side branch that was opened or pushed to since the loop started, carries
`labels.agent` and holds only commits with the loop's `commitPrefix` (or
merges). Any other open PR is not read, reviewed, commented, fixed or handed
over, whoever opened it. A numbered run takes its theme's own PR alone: a PR
from another branch belongs to another run.

With `when: "issue"` a finished issue starts a review only when the batch has
a commit of its own that is not on `mainBranch`. Neither a review nor a fix
round runs over a batch without any change; PRs of the loop from other
branches are reviewed all the same.

A PR is not reviewed again while it has the head commit of the last finished
review. When this holds for every PR under review, the phase is skipped: the
log says why and `reviewSkipped` in `status` and `result.json` carries it.
The state after the last review stays: a PR whose findings are still open is
listed in the summary and not marked ready. Only the harness's own record of
a finished review counts, never a review or comment on GitHub as such, as the
working agent has the same GitHub identity as the reviewer:

- within a run, the supervisor's memory,
- between runs, a marker in a PR comment, signed (HMAC) for the repo, the PR,
  the head commit and the result with a key derived from the `webhook`
  secret. After a clean review the harness posts one comment with it; after a
  hand-over it is in the hand-over comment.

The review runs whenever the record is missing, does not fit or cannot be
checked: no `webhook` in the config, a secret shorter than 16 characters,
host mode, or a secret that the container could read. The last is looked for
in everything the harness gives the container: its whole environment, the
hook and setup commands, the prompt and the files it mounts, also when the
secret is part of a longer value or encoded (base64, URL, JSON). What the
repo's own files, its image or its setup commands bring into the container is
not looked through; do not put the `webhook` secret there.

The reviewer follows the review standard, which `prompt/review.md` states: the
subject is the PR's diff; a finding is `blocking` only when the PR caused it,
it happens in realistic operation, it breaks something (or the PR does not do
what its issue asks) and there is evidence; `major` and `minor` findings do
not stand in the way of a merge. The prompt also shows the reviewer the
repo's own `docs/standard-review.md` and `REVIEW.md`, read from `mainBranch`
(never from the PR's branch), when the repo has them; the repo's standard
wins over the prompt's summary.

A finding in code the PR's diff does not change gets no fix and blocks
nothing. The reviewer reports it in a block of its own and the harness files
it as an issue labelled `labels.needsTriage`, with a link to the PR. Each
finding is filed once: the issue body carries a key made of the file and the
finding's title, and a finding whose key an open or closed issue already
holds is skipped. The reviewer also sees the open `labels.needsTriage` issues
and leaves out what they cover.

Blocking and major findings and failed checks go back to the implementing
agent in a fix round, on the same branch, instead of waiting for the next loop
start as issues. The reviewer names the PRs that need one
(`<fix-prs>9 12</fix-prs>`) and ends with `<promise>FIX_NEEDED</promise>`
instead of `REVIEW_DONE` (a PR number it did not review is ignored); the
supervisor then runs one iteration on `model`
with `prompt/fix.md`, whose context is the last review each PR got from a
trusted author and the PR's checks. The fix iteration fixes the blocking and
major findings (a PR from another head branch in a worktree of its own,
pushed to that head), runs the gate, commits `fix(review): ...`, and answers
each finding in a PR comment (`fixed in <sha>` or `not fixed: <why>`) that
the next review checks. Then the PRs are reviewed again.
`review.maxFixRounds` caps the rounds (default `1`, maximum `2`). With `2`, a
second round runs only for a PR the review names with a `blocking` finding or
a failed check (`<blocking-prs>9</blocking-prs>`), and fixes only those;
`major` findings never start a second round. A PR with findings left after
its last round, or one whose fix round failed, is handed to the merge pass: the harness marks
it ready for review (`gh pr ready`, a no-op on a PR that is ready) and posts a
comment with the reason, `left to the merge pass`, and its last review quoted,
and the loop leaves it alone. A PR the loop still commits to is the
exception: while its theme has issues left (a review after an issue with
`when: "issue"`, or after a run that is not the theme's last), the PR stays a
draft with its findings, the theme goes on and a later review reads it again;
the batch summary lists it until a review confirms it. The merge pass (the AI queue runner that merges
ready PRs) reviews it again and runs its own fix rounds before it goes to a
human. The harness adds no label: `labels.needsHuman` stops the merge pass,
and only a human adds it. `fix-started`, `fix-finished`, `fix-failed` and
`needs-human` are the events of each step; usage lines say `phase=fix`.
`"maxFixRounds": 0` restores the single review: each blocking finding becomes
an issue labelled `labels.ready`, starting with `Regression of #<PR>` or
`Scope cut of #<PR>`, for the next loop start.

`sandcastle-loop start <profile> --review-only` runs only the review phase on
the current batch branch's PR, for re-reviewing after a fix, and ends with
the batch summary. Usage lines and the
OTLP resource attributes carry `phase=implement|review|fix|plan`, so the cost of
the phases is separable; on the Portuni sample a review costs roughly 10-20 %
of the implementation run it reads.

### Telemetry

Claude Code exports its own metrics (`claude_code.cost.usage`,
`claude_code.token.usage`, `lines_of_code.count`, `commit.count`,
`pull_request.count`) and events (`api_request`, `tool_result`, `api_error`)
over OTLP when its environment says so. The loop cannot use managed settings
for this (they need a Team login and an approval dialog `claude -p` cannot
show), so the harness builds that environment itself:

```json
"telemetry": {
  "endpoint": "https://otlp-gateway-prod-eu-west-2.grafana.net/otlp",
  "headerKeychainService": "skill.grafana-cloud.otlp-auth-header",
  "resourceAttributes": { "deployment.environment": "loop-mac" },
  "logUserPrompts": false
}
```

The auth header never goes in `config.json` (a `headers` key there is
refused): the loop process reads it from the Keychain inside the tmux command,
exactly as it reads the Claude and GitHub tokens, and `check` verifies the
entry exists. On the main Mac that entry already exists as
`skill.grafana-cloud.otlp-auth-header`; the loop machine needs the same one:

```bash
security add-generic-password -U -s skill.grafana-cloud.otlp-auth-header -a "$USER" -w
```

Every iteration exports to the endpoint directly, no collector, with
`service.name=sandcastle-<project>`, `project`, `run`, `iteration` and
`profile` (the Claude token profile `start` was given) as resource
attributes, plus whatever `resourceAttributes` adds. Interactive sessions and
loops can therefore share one Grafana Cloud stack and still be told apart by
`service.name` and `profile`, so one technical setup serves several
dashboards. `logUserPrompts` (default false) decides whether prompt text goes
with the events.

`start` and `check` refuse a `telemetry` block whose Keychain entry is missing
or unreadable, like any other entry the config names. Once the loop runs,
telemetry never takes it down: a header that comes back empty inside the tmux
session is logged in one line and the loop runs without export.

### Notifications

With `notify` set, the supervisor runs the command on the host for the
events a human needs on the phone. Without `notifyEvents` these are:

| Event | When |
|---|---|
| `run-started` | Once, when the loop's first run starts |
| `complete` or `stopped` | Once, at the loop's end: `complete` when the backlog is done, `stopped` for any stop (a terminal stop that needs a human, `sandcastle-loop stop`, Ctrl-C) and for a loop that ends with themes left waiting for an unmerged PR. The message is the reason followed by the batch summary |
| `limit-wait` | Every Claude account is out and the loop waits |
| `host-post-stop-failed` | A `hostPostStop` command failed or timed out after the end message; the batch's outcome stands |
| `webhook-failed` | A webhook post failed, or the loop started without the webhook's secret, so the service that mirrors the loop does not see it. Once per outage: the next one comes only after a post got through |
| `supervisor-crashed` | An error ended the supervisor outside its own end; no summary and no `hostPostStop` ran |
| `needs-human`, `run-failed` | Only when the webhook did not deliver the event (the post failed, or there is no `webhook`). A delivered one is the receiver's to show |

Everything else stays in `loop.log` and goes to the webhook: `issue-done`
(one per finished iteration, with its usage line), `issue-blocked` (an issue
two iterations left open, now labelled), `run-finished`, `review-started`,
`review-finished`, `review-failed`, `fix-started`, `fix-finished`,
`fix-failed`, `account-switch` (the loop moved to the next Claude account,
with the reason), `batch-summary`, the `run-started` of every later run, and
the `complete` and `batch-summary` of a theme that is not the loop's last.
`needs-human` is a PR whose review findings outlived the fix rounds, now left
to the merge pass, or the loop's end when the themes left wait for an
unmerged PR (sent instead of `complete`); the event keeps its name so notify
commands and the webhook receiver that switch on it keep working.

`notifyEvents` replaces that selection with a list of event names, and the
command then gets exactly the listed events as the loop emits them:
`run-started` for every run, `complete` for every theme, `stopped` and
`batch-summary` (once per theme end and last at the loop end, and after a
`--review-only` start) as messages of their own, `needs-human` and
`run-failed` whatever the webhook did. Every name above is accepted; an
unknown one fails the config, and `[]` sends nothing. The list that restores
every event of the loop:

```json
"notifyEvents": ["run-started", "issue-done", "issue-blocked", "run-finished", "review-started", "review-finished", "review-failed", "fix-started", "fix-finished", "fix-failed", "needs-human", "complete", "run-failed", "account-switch", "limit-wait", "stopped", "batch-summary", "host-post-stop-failed"]
```

`SANDCASTLE_BRANCH` of every event is the branch of the theme it belongs to. The
command gets `SANDCASTLE_EVENT`, `SANDCASTLE_MESSAGE` (the log line),
`SANDCASTLE_PROJECT`, `SANDCASTLE_BRANCH`, and `SANDCASTLE_RUN` (`N/M`) in
its environment. The transport is the command's business; a failing or
hanging notify is killed after 10 s and never delays or fails the loop.
`check` prints which events the command gets.

The batch summary spans several lines, so the end message shows the whole
state of the batch in one notification:

```
Batch backlog/2026-09-26: complete, backlog empty.
Merged (1):
- #81 fix(review): context = the batch's closed issues only
Waiting for you (2):
- #82 feat(harness): 0.14.0 ...: failed checks: CI
- #84 fix(logs): ...: left to the merge pass: Blocking or major review findings left after 1 fix round
```

`Merged` lists the PRs merged into `mainBranch` since the loop started.
`Waiting for you` lists the loop's open PRs (label `labels.agent`, the batch
branch, or a fix round it ran) and every open PR labelled `labels.needsHuman`,
each with what it waits on: `left to the merge pass` with the reason, for a
PR the fix rounds of this loop did not clear, the needs-human reason (from a
trusted author's comment in the format earlier harness versions wrote),
failed checks, a fix round no review
confirmed (the review after it failed), or, for the loop's own PR with
nothing else open, `awaiting merge`. Checks come from `gh pr checks`; a
fine-grained PAT cannot read those (GitHub has no Checks permission for
it), so the summary falls back to the GitHub Actions runs of the PR's head
commit, which needs *Actions: read* on the PAT, and says `checks: unknown`
when neither answers. The `needs-human` label is created when the repo
lacks it, so a human can hand a PR back with it. A gh failure turns a
section into `unknown (gh failed)` instead of failing the loop.

Push to a phone via [ntfy.sh](https://ntfy.sh) (subscribe to the topic in the
ntfy app). The topic is the whole credential: whoever knows it can read and
post. It lives in the Keychain, not in `config.json`: name it under
`keychain.notifySecrets` (ENV_NAME -> Keychain service) and use the variable
in the command. The launcher reads each entry inside the tmux command like
the tokens, and only the notify command gets it, never the agent. `check`
warns when the command names an ntfy topic in plain text.

```sh
security add-generic-password -U -s sandcastle.ntfy.topic -a "$USER" -w "sandcastle-$(openssl rand -hex 12)"
```

```json
"keychain": { "notifySecrets": { "NTFY_TOPIC": "sandcastle.ntfy.topic" } },
"notify": "curl -s -m 5 -H \"Title: sandcastle $SANDCASTLE_PROJECT\" -d \"$SANDCASTLE_EVENT: $SANDCASTLE_MESSAGE\" ntfy.sh/$NTFY_TOPIC"
```

Local banner when the loop runs on your own Mac:

```json
"notify": "osascript -e \"display notification \\\"$SANDCASTLE_MESSAGE\\\" with title \\\"sandcastle $SANDCASTLE_PROJECT: $SANDCASTLE_EVENT\\\"\""
```

## Operate

From the repo root on the loop machine (`-t` because the launcher may prompt
for the login keychain password):

```bash
ssh -t <host> 'cd <repo> && ./.sandcastle/bootstrap.sh start'
ssh -t <host> 'cd <repo> && ./.sandcastle/bootstrap.sh watch'    # detach Ctrl-b d
ssh    <host> 'cd <repo> && ./.sandcastle/bootstrap.sh status'
ssh    <host> 'cd <repo> && ./.sandcastle/bootstrap.sh stop'
ssh -t <host> 'cd <repo> && ./.sandcastle/bootstrap.sh check'    # preflight only (builds the image if it is missing or stale)
ssh -t <host> 'cd <repo> && ./.sandcastle/bootstrap.sh start <profile> --review-only'   # review the current batch, no implementation
```

`bootstrap.sh` only adds the install and the `PATH` an ssh shell lacks;
`./.sandcastle/node_modules/.bin/sandcastle-loop <command>` stays equivalent
once the harness is installed.

`start <profile>` starts on that profile's Claude token (a key of
`keychain.claudeTokens`); without one it starts on `keychain.claudeToken`.
The launcher reads every other `claudeTokens` entry too, for the switch on a
limit. A profile is a Keychain lookup only; one loop per project either way.

### Runs

A start is a run. `start` without `--run-id` is run `r0`: one loop per repo,
with the paths and names listed in this README. The Dispatcher starts
numbered runs, several at once in one repo:

```bash
./.sandcastle/bootstrap.sh start --run-id r27
./.sandcastle/bootstrap.sh stop --run-id r27
```

A numbered run shares the clone it is started in (config, Dockerfile, the
harness install; the fast-forward and the install run one start at a time,
under the update lock `.sandcastle/logs/update-lock`) and keeps everything
else to itself:

| | run `r0` | run `r27` |
|---|---|---|
| directory | `.sandcastle/` | `.sandcastle/runs/r27/` |
| agent's clone (docker) | `.sandcastle/agent-repo/` | `.sandcastle/runs/r27/agent-repo/` |
| logs | `.sandcastle/logs/` | `.sandcastle/logs/runs/r27/` |
| generated prompts | `.sandcastle/` | `.sandcastle/runs/r27/prompts/` |
| reserved ports | `.sandcastle/logs/run-ports.json` (only with `perRunDatabase`) | `.sandcastle/runs/r27/ports.json` |
| start marker | `.sandcastle/logs/starts/r0.json` | `.sandcastle/logs/starts/r27.json` |
| tmux socket and session | `sandcastle-<project>` | `sandcastle-<project>-r27` |
| Docker network | `sandcastle-egress-<project>` | `sandcastle-egress-<project>-r27` |
| proxy container | `sandcastle-egress-proxy-<project>` | `sandcastle-egress-proxy-<project>-r27` |

The logs of a numbered run are outside its directory, so they stay when the
directory is removed after the run. The log pruning at every start covers
them: finished runs are compressed, and a numbered run's log directory is
removed whole once nothing in it changed for 12 months.

`stop`, `watch` and `status` take the same `--run-id`. A project whose name
ends in `-r<number>` cannot have numbered runs (the names would collide with
another project's runs), and two projects named `shop` and `shop-r1` must not
share a machine.

A run is going on from the moment its start holds the update lock (the
start marker, written under the lock and removed once the tmux session is
up) until its session ends. While any run of the repo is going on:

- the harness install is not replaced. A start still pulls and reads the
  pulled config, and prints `Harness update pending: ...` when a newer
  harness waits; it is installed by the first start after every run of the
  repo has ended.
- a second start of the same run id is refused. So is a start of a numbered
  run whose last supervisor is still finishing after a `stop` (its
  `hostPostStop` is running).
- in a repo with `hostPreStart`/`hostPostStop` and without `perRunDatabase`,
  a start is refused while another run is going on, numbered or not: the
  runs would share one stack.

A start that cannot go on now but can simply be repeated exits with **75**:
the update lock did not come free in time (`SANDCASTLE_LOCK_WAIT_SECONDS`,
default 900), the same run is already starting or still stopping, one of the
refusals above, no free ports left in `runPorts`, or a config the installed
harness cannot read while a run is going on. Exit 1 is an error that a retry
does not fix.

Whoever starts runs (the Dispatcher, a script) starts them through
`./.sandcastle/bootstrap.sh`, not through
`.sandcastle/node_modules/.bin/sandcastle-loop`: only `bootstrap.sh` holds the
update lock while the launcher's files are read, so a start called directly
can load half of an install another start is replacing.

A repo whose loop needs a database gives each run its own. The launcher
reserves a database port and the ten ports after it from `runPorts`, never
the same ones for two runs on the machine, and passes four variables to
`hostPreStart`, `hostPostStop` and the sandbox. The ports are also written to
the run's `ports.json` before `hostPreStart` runs
(`{ runId, dbName, dbPort, portBase, reservedAt }`); a restart of the same run
gets the same ports again, and `stop` reads them there:

| Variable | Value |
|---|---|
| `SANDCASTLE_RUN_ID` | `r27` |
| `SANDCASTLE_DB_NAME` | `<project>-r27` |
| `SANDCASTLE_DB_PORT` | a free port from `runPorts` |
| `SANDCASTLE_PORT_BASE` | the first of ten free ports after it (a local supabase stack) |

```json
"perRunDatabase": true,
"hostPreStart": ["docker run -d --name \"$SANDCASTLE_DB_NAME\" -p \"$SANDCASTLE_DB_PORT\":5432 postgres:17"],
"hostPostStop": ["docker rm -f \"$SANDCASTLE_DB_NAME\""],
"sandboxEnv": { "DATABASE_URL": "postgresql://postgres@egress-proxy:$SANDCASTLE_DB_PORT/postgres" },
"egress": { "hostPorts": ["$SANDCASTLE_DB_PORT"] }
```

`sandboxEnv` values get the four variables filled in (`$NAME` or `${NAME}`).
`egress.hostPorts` takes `$SANDCASTLE_DB_PORT`, `$SANDCASTLE_PORT_BASE` and
`$SANDCASTLE_PORT_BASE+1` to `+9` next to plain numbers. With
`perRunDatabase` a start without `--run-id` gets the variables too
(`SANDCASTLE_RUN_ID=r0`); without it such a start reserves nothing and
passes none. In a repo without `perRunDatabase` every run shares the one
stack of `hostPreStart`, and the `hostPostStop` of any of them takes it down:
a start is refused there while another run is going on.

### Cleanup

Nothing removes what a numbered run left on the machine while it ran; a
cleanup does, once the run is over:

```bash
./.sandcastle/node_modules/.bin/sandcastle-loop cleanup --run r27 [--json]
./.sandcastle/node_modules/.bin/sandcastle-loop cleanup --orphans [--json]
```

`--run` cleans one run. `--orphans` cleans every numbered run of this clone
that has a folder, a network or ports in the registry and nothing alive: after a crash, a
`kill -9`, a reboot. Run `r0` is cleaned only by `--run r0`, never as an
orphan, and its directory (`.sandcastle/`) is never removed.

A run that is going on is refused (exit 75, nothing removed). It is going
on while a launcher is starting it, while its tmux session exists, or while
the supervisor in its `resources.json` is alive. A start is known by two
notes in `.sandcastle/logs/starts/`: `<run>.pending.json`, which
`bootstrap.sh` (for a `start`, or a `run` with its `--run-id`) and the launcher write before they wait for the update lock
(a second start of the same run leaves the first one's note alone), and the
start marker
`<run>.json` it writes under that lock (it may be in `hostPreStart`, with
ports reserved and no session yet). For every process the pid and its start
time must match, so another process that got the pid later does not count.
The notes of a launcher that died go with the run. A start of the same run
that begins while a cleanup works stops the cleanup before `hostPostStop`
and before the folder; what it left is in `left`.

When tmux cannot be asked (not installed, not runnable), whether the run is
going on is not known: the run is refused the same way, `r0` included, and
`--orphans` passes it over and reports it.

One cleanup of a run works at a time (lock
`.sandcastle/logs/cleanup-lock/<run>`); a second one is refused like a run
that is going on, so `hostPostStop` never runs twice side by side.

What a cleanup removes, and how it knows the thing is the run's:

| Thing | It is the run's when |
|---|---|
| network, proxy container | it has the run's name and the labels `sandcastle.project`, `sandcastle.run` and `sandcastle.repo` (the clone's path) the harness put on it |
| other containers (the agent's) | attached to that network, their full id is in the run's `resources.json`, or they mount the run's clone (`.sandcastle/runs/r27/agent-repo`) |
| the stack of `hostPreStart` | `hostPostStop` runs with the run's four variables, taken from the run's `ports.json`, then `resources.json`, then the port registry; when the conditions below hold |
| reserved ports | the registry's entry of this clone and run id |
| gh config of a GitHub App loop | `~/.cache/sandcastle/github-app/<project>-r27` holding the file `sandcastle-run.json` the run wrote into it (project, run id, clone); without it the directory may be run `r0`'s of a project named `<project>-r27` and is `skipped` |
| `.sandcastle/runs/r27/` | last, and only when nothing above is left |

Names are compared whole and never alone: a network or proxy with the run's
name but other labels (another clone, a project named `shop-r1` next to run
`r1` of `shop`, a loop started by a harness older than the labels) is
reported as `skipped` and not touched. A numbered run does not start on such
a network either: when a network of its name exists without its three
labels, the run ends before its first agent run and says whose the network
is.

`hostPostStop` acts on what the variables name, so it runs only when all of
this holds:

- The ports on record are what a start of this run writes: the database name
  is exactly `<project>-<run id>`, the ports lie inside the repo's
  `runPorts`, the block follows the database port. Otherwise it is not run
  and the record is in `left`.
- No other run that is going on holds those ports in the registry (the
  registry gives a dead run's ports to the next start). Otherwise it is not
  run and the holder is in `left`.
- With `perRunDatabase: false` the repo has one stack for all its runs: it
  runs only when no other run of the repo, `r0` included, is running,
  starting or stopping. Otherwise it is `skipped` with the runs named, and
  the run's own containers, network, proxy, ports and folder still go.

A `hostPostStop` that failed or timed out, in the cleanup or at the run's
own end, leaves `failed` in the run's claim file. The next cleanup runs the
commands again, and the ports and the folder stay until they succeed; the
registry keeps the ports of such a run, and of one whose `hostPostStop` was
cut off, away from other starts. When the run's folder is gone while its
ports are still on record, the cleanup puts the folder back with the ports
in it (`ports.json`) and the claim, so the commands run before the ports are
let go and the next call finds the stack again. A claim that did not end
well in a run with no ports on record is reported in `left`: the stack
cannot be named, take it down by hand and remove the claim file.

While the commands run the claim holds `running <pid> <start time of the
process>`; the same pid started at another time (after a reboot) has
abandoned it. A claim without the start time counts on its live pid for an
hour.

A container of the Sandcastle library that is neither on the run's network,
nor on its record, nor mounting its clone is not the run's. With
`egress.enabled: false` the agent's container is on Docker's default
network; the run then records the containers that mount its clone
(`.sandcastle/runs/r27/agent-repo`), three seconds after an agent starts and
every ten seconds after, and the cleanup also asks docker which containers
mount the clone before it removes the folder. Containers are removed with
their anonymous volumes (`docker rm -f -v`).

The result names what was `removed`, what is `left` with the reason (docker
not reachable, a failed `hostPostStop`; the folder then stays and the next
call tries again) and what was `skipped`. A second call on a clean run
removes nothing and succeeds.

`cleanup --orphans` does not delete work that is on this machine alone: when
`result.json` says that the run's work did not get to origin, or not all of
it (`wip.pushed: false` or `wip.leftOut: true`), the run's clone is moved to
`.sandcastle/runs/kept/<run id>` (`-2`, `-3` when that is taken) and named in
`removed`. Without a readable `result.json` the clone is moved when it has a
worktree or commits origin lacks. Before the move its git config and hooks
are put back to the harness's, its index and worktree records are removed and
the `.git` of every repo nested in it is renamed to `.git.agent` (`-2`, `-3`
when that is taken), so git in it runs nothing the agent set up. The clone's
own `.git` is renamed the same way when it cannot be put back (a link in it,
no `HEAD`). The clone stays where it is and is in `left` only when it cannot
be moved or that `.git` cannot be renamed. Nothing removes or limits `kept`;
delete a folder there once the work was looked at. `cleanup --run <id>`
deletes the clone with the run's folder.

To get at the work of a kept clone, from the repo:

```sh
# its files, to copy from
ls .sandcastle/runs/kept/r27/.sandcastle/worktrees
# its commits: to look at, and to take over at FETCH_HEAD
git -c safe.bareRepository=explicit -C .sandcastle/runs/kept/r27 log <branch>
git -c safe.bareRepository=explicit fetch .sandcastle/runs/kept/r27 <branch>
```

Run every git command in a kept clone with `-c safe.bareRepository=explicit`:
without it git in a folder that is a bare repo (`HEAD`, `config`, `objects` and
`refs`, no `.git`) would use the settings the agent put there.

A worktree there is plain files, no git worktree any more. Do not run git
inside a `.git.agent` folder or rename one back: it still has the agent's
config. Without a `.git` in the kept folder the fetch does not work, the files
are there all the same. When `removed` says that nested repos may still have
the agent's config, run no git in the worktrees at all.

| Exit code | Meaning |
|---|---|
| 0 | nothing of the run or runs is left and nothing was refused |
| 3 | something is left (see `left`), or docker could not say which runs exist |
| 75 | refused, nothing removed: the run is going on, its liveness is unknown, or another cleanup works on it; call again later |
| 1 | the command failed: bad arguments, an error outside a run's cleanup |

With several runs, 3 comes before 75. With `--json` stdout is one object,
whatever happened short of bad arguments; everything else goes to stderr:

```jsonc
// cleanup --run r27 --json
{ "schema": 1, "runId": "r27", "removed": [], "left": [], "skipped": [],
  "refused": "why, when refused", "error": "what failed, with exit 1" }
// cleanup --orphans --json
{ "schema": 1,
  "runs": [ { "runId": "r27", "removed": [], "left": [], "skipped": [], "refused": "..." } ],
  "dockerUnavailable": false,
  "error": "what stopped the pass; runs holds what was done until then" }
```

`refused` and `error` are present only when they apply. `dockerUnavailable:
true` means docker could not list the networks of runs, so a run with a
network and no folder may have been missed: `runs: []` is then not a clean
answer, and the exit code is 3.

The logs (`.sandcastle/logs/runs/r27/`), the image, the harness install and
the branch on GitHub stay. In host mode the worktree stays as after `stop`.

A numbered run writes `.sandcastle/runs/r27/resources.json` at its start:
`runId`, `pid` and `pidStartedAt` of the supervisor, `startedAt`,
`containers` (full ids seen on its network or mounting its clone),
`network`, `proxy` and `db` (`name`, `port`).

### Dispatcher commands

Four commands are made for a program, the Dispatcher, that starts runs and
follows them. Call them through `bootstrap.sh`, like every other command:

```bash
./.sandcastle/bootstrap.sh themes --json
./.sandcastle/bootstrap.sh run --theme backlog/issue-14 --run-id r27 [--account tempo]
./.sandcastle/bootstrap.sh status --run r27 --json
./.sandcastle/bootstrap.sh stop --run r27 --json
```

Each prints exactly one JSON object with `"schema": 1` on stdout, in one
line, and nothing else there, also when flags come before the command
(`--json status --run r27`); every other line of the launcher and of the
tools it runs goes to stderr. `bootstrap.sh` keeps to this too: when it
refuses or fails before the launcher answers, it prints the error object
itself (reasons `update-in-progress`, `update-lock-failed`, `node-missing`,
`install-failed`, `harness-too-old`, `launcher-crashed`, `bootstrap-failed`).
`themes`, `status`, `stop` and `cleanup` with an installed harness never
wait for the update lock, so a `stop` never waits for another start's
`npm ci`: while another start holds the lock they answer
`update-in-progress` at once, otherwise they run on the installed harness.
When its launcher ends without printing anything (node fell over a
half-written install), the answer is `launcher-crashed`, exit 75; a launcher
that answered is passed on as it is, exit code included. `run`, and any
command that has to install the harness first, waits for the lock up to
`SANDCASTLE_LOCK_WAIT_SECONDS` (900). A copy of `bootstrap.sh` from before
these commands prints npm's output on stdout when it installs the harness
and has none of this: copy the template again. `fixtures/contract/` holds one example of every reply;
the tests compare the commands with them.

An error is a reply too:

```json
{ "schema": 1, "error": { "reason": "run-starting", "message": "Run r27 is already being started by process 48100; wait for that start to end.", "retryable": true } }
```

| Exit code | Meaning | `reason` |
|---|---|---|
| 0 | The reply is the command's answer. | |
| 3 | `stop` only. The reply is the command's answer and the run is stopped, but something of it is still on the machine: `cleanup.left` says what. Call `cleanup --run <id>` until it exits 0. | |
| 75 | Nothing is wrong and nothing was changed that the same call would not change again: repeat the call later. `retryable` is true. | see below |
| 2 | The call itself is wrong. | `usage`, `invalid-theme`, `unknown-account` |
| 1 | Any other error. | `config`, `start-failed`, `run-exists`, `stop-failed`, `harness-too-old`, `handover-failed`, `internal`; from `bootstrap.sh`: `node-missing`, `install-failed`, `update-lock-failed`, `harness-too-old`, `bootstrap-failed` |

The reasons of exit 75:

| `reason` | What is in the way | From |
|---|---|---|
| `update-in-progress` | another start holds the update lock: `run` (and a command that must install the harness) did not get it in time; `themes`, `status`, `stop`, `cleanup` do not wait for it | `bootstrap.sh` |
| `launcher-crashed` | the launcher of `themes`, `status`, `stop` or `cleanup` ended without an answer | `bootstrap.sh` |
| `lock-timeout`, `lock-lost` | another start holds the update lock, or the lock was taken over | `run` |
| `run-starting` | a launcher is starting this run id (it has begun, or holds the start marker) | `run`, `stop` |
| `run-ending` | the supervisor of this run id's last loop is still finishing after a `stop` | `run` |
| `theme-active` | another run (running, starting or still finishing) works this theme | `run` |
| `loop-active` | a loop without a run id (r0) is alive in the clone; it takes any theme it finds | `run` |
| `shared-stack` | another run is going on and the repo's runs share one stack | `run` |
| `install-changed` | the harness install changed during the start | `run` |
| `config-unreadable` | the installed harness cannot read the config and runs are going on | `run` |
| `ports` | no ports are free for the run | `run` |
| `github-unreadable` | GitHub did not answer | `themes` |
| `stop-timeout` | the run's supervisor has not ended in time; nothing was cleaned | `stop` |
| `liveness-unknown` | whether the run is going on cannot be told (tmux could not be asked); nothing was signalled or cleaned | `stop` |
| `run-alive` | the run came alive again before the cleanup | `stop` |
| `cleanup-busy` | another cleanup of the run is at work | `stop` |

**`themes --json`** lists what the repo has for a run to work on: the themes
a start would find (see Themes), each with its ready issues, the branches of
other themes it waits for (`dependsOn`), its open PR and whether a run can
work on it now (`workable`; `wait` says what it waits for), and the run that
works it now (`activeRun`: its run id, `"r0"` for every theme while a loop
without a run id is alive in the clone, otherwise `null`). A predecessor
whose state GitHub did not give is never read as done: its theme is not
workable, `wait` says `predecessor state unknown`, and the reply has
`incomplete: true`, so a short or empty list can be told from a whole one.
`incomplete` is true as well when the trusted authors fell back to the repo
owner (the repo's visibility or access list could not be read): the issues
of everyone else are then missing from the list. A predecessor that GitHub
says does not exist (`Depends on: #<number>` naming nothing) is no
dependency: the theme does not wait for it and lists it in
`missingPredecessors`.
It reads GitHub, the runs' records and whether their tmux sessions are
there, and nothing else: it starts nothing, takes no lock, writes no file
and asks no model, and the order is the rules' alone (a theme with an open PR first,
then by lowest issue number). It makes four `gh` calls (the caller's own
login, the ready issues, the tracking issues, the open PRs), a fifth for the
states of all predecessors outside the ready list when there are any, and
two more in a repo that does not set `trustedAuthors`. The title of an issue
whose author is not trusted is `null`: text by others is never passed on.
`harness` is the installed version, `minHarness` the first version that has
these commands, `perRunDatabase` the repo's setting. `sharedStack` (from
0.35.0) is true when only one run of the repo may go on at a time: it has
`hostPreStart` or `hostPostStop` and no `perRunDatabase`. Without `--json` it
prints one line a theme.

Before the first `run` on a clone, the caller checks that `themes --json`
answers with `"schema": 1` and a `harness` not lower than `minHarness`
(0.34.0). A harness from before these commands takes `run` for its own
supervisor command: it would start a supervisor in the caller's foreground
and ignore the arguments. When `run` would hand over to such a harness (a
self-update installs an older pin), it refuses instead: `harness-too-old`,
exit 1, nothing started. A launcher handed over to that is killed before it
answers yields `handover-failed`.

**`run --theme <branch> --run-id r<number> [--account <name>]`** starts one
run on one theme and returns once its tmux session is up; the run goes on
there, whatever becomes of the caller. It is a `start` with the same checks,
update, ports and `hostPreStart`, and it always prints JSON. The supervisor
is pinned to the theme's branch: it works on that theme and ends.
`--account` is a key of `keychain.claudeTokens`: the account the run starts
on. A limit moves it to the next account, as for a loop (see Claude accounts
and limits); `status` names the account it is on. The reply names the `runId`, the `branch`, the
`account`, the `tmux` socket, the `pid` of the session's process, the run's
log directory (`logs`, absolute), the `harness` version and
`harnessUpdatePending`. A run id whose session exists is refused
(`run-exists`); the records of an earlier run of the same id are replaced.
A theme that another run works, and any theme while a loop without a run id
is alive in the clone, is refused with exit 75 (`theme-active`,
`loop-active`); the check runs under the update lock, so two starts cannot
both pass it. A run's theme is its own from the moment its start marker is
written under that lock, before its launch record exists; the launch record
of an earlier run of the same id stops counting at that moment.

Every numbered run (`--run-id`, also with `start`) leaves the theme order to
its caller and reports to its caller alone: it runs no `plan` phase and
sends no webhook report. The repo's `notify` command still hears of it.

**`status --run r<number> --json`** says where the run stands. It reads the
run's records and looks at what is alive; it never starts, changes or
cleans anything.

| `state` | Meaning |
|---|---|
| `preparing` | The launcher is starting the run, or the supervisor is setting up (`phase: "prepare"`). |
| `working` | An agent call is going on: `phase` is `implement`, `review` or `fix`. |
| `handing-over` | The run is ending: summary, `hostPostStop` (`phase: "hand-over"`). |
| `done` | The run ended by itself: `outcome` is `pr`, `no-change` or `account-limit`. |
| `stopped` | The run was stopped (`outcome: "stopped"`). |
| `failed` | The run ended on an error, or its supervisor is gone without a result (`outcome: "failed"`, `reason` says which). |
| `unknown` | Nothing on this machine is on record for the run, or it cannot be told whether the run goes on (tmux could not be asked; `reason` says which). Not an error. |

`outcome` is `null` while the run goes on. `pr` is `{ number, url }` of the
run's PR. `no-change` comes with the `reason` (it starts with `Empty batch:`
or `No new commit:`, as in the batch summary), with `blocked`, the issues the
run labelled as blocked, and `blockFailed`, the ones it could not label.
`account-limit` (from 0.40.0) means every Claude account was out and none
came back within `accountWaitMinutes`: `resumeAt` is when the first one does
(ISO time, `null` for every other outcome), `fault` is `null`, no issue is
labelled as blocked and a draft PR stays an open draft. The theme still has a
workable issue, so `themes` lists it and a `run` on it after `resumeAt` goes
on with the saved work
(`fixtures/contract/status-account-limit.json`). `reviewSkipped` says why the
run's last review phase was skipped, `null` when it was not (see Review
phase).
`changedFiles` lists the files the branch changes against the main branch
(GitHub's compare, at the end of the run; `null` when not read);
`changedFilesTruncated` is true when the list has 300 files, the most
GitHub lists, so it may not be all of them. `costUsd`
and `usage` are the run's totals so far. `account` is the Claude account the
run is on: `{ name, fiveHour, sevenDay, at }`, percent of the 5-hour and of
the fullest 7-day window as Claude Code's own stream last said, and when
that was (`at`). A number the stream has not given is `null`; nothing is
estimated. While an agent call runs the record follows the stream by at most
a minute. `harnessUpdatePending` is true when the last `start`, `check` or
`run` of the repo found a newer harness waiting for the repo's runs to end;
it is read at the time of the call, also for a run that has ended.
`wip` is set by a `stop` and by a run that ended with work origin's branch
does not have (both below).

`cause` says in one word why a run is `failed` or `unknown`, and is `null`
in every other state:

| `cause` | State | Meaning |
|---|---|---|
| `error` | `failed` | The run's result says it failed. |
| `supervisor-gone` | `failed` | The supervisor died without a result. |
| `pid-stale` | `failed` | The supervisor is on record by its pid alone, its state is older than 15 minutes and the run is not seen alive. |
| `launcher-gone` | `failed` | The run was started, is not going on and left nothing but its launch. |
| `no-record` | `unknown` | Nothing on this machine is on record for the run. |
| `liveness-unknown` | `unknown` | There are records, but whether the run goes on cannot be told (tmux could not be asked). |

`fault` says on whose side a `failed` run failed, for a caller that keeps
machine faults apart from the rest (the Dispatcher's per-machine fuse), and
is `null` in every other state:

| `fault` | Meaning |
|---|---|
| `environment` | The machine or what the run brings up on it: host ports the sandbox cannot reach, the egress proxy, GitHub auth or the backlog that could not be set up or read from this machine, the main working tree on the theme's branch, agent calls that failed seven times in a row, a supervisor that crashed, died or left nothing (`supervisor-gone`, `pid-stale`, `launcher-gone`). Another machine may do better. |
| `theme` | The theme the run was given is not in the backlog any more (its issue went to another theme). The caller's theme list is out of date; the machine is fine. |
| `null` | Neither: an account or limit stop, `maxHours`, `maxRuns`, a push GitHub refused, and every outcome but `failed`. |

`machineRestarted` says whether the machine went down under a `failed` or
`unknown` run: true when the run's last sign of life is before the
machine's last boot. The last sign is the last `state.json` its supervisor
wrote (`updatedAt`), or its launch (`launchedAt`) when no supervisor is on
record; on Linux the supervisor's recorded start names the boot it lived
in, which settles it. The boot time comes from `sysctl kern.boottime` on
macOS and `/proc/stat` on Linux. It is `null` in every other state, for a
run whose result says it failed, and when it cannot be told.

The supervisor writes `state.json` while the run goes on and `result.json`
at its end, both in the run's log directory
(`.sandcastle/logs/runs/r27/`), which a cleanup leaves. `result.json` has
the shape of the `status` reply and is written last, after `hostPostStop`.
A `state.json` whose supervisor (pid and start time) is no longer alive is a
failed run, also while its tmux session still stands. A supervisor on record
by its pid alone (no start time) counts as alive only while its
`state.json` is less than 15 minutes old or the run is seen alive. While a
launcher starts a run id again, what the earlier run of that id left is not
read: the run is `preparing`. Run `r0` writes neither.

**`stop --run r<number> --json`** ends the run and leaves nothing of it on
the machine. It asks the supervisor for the unfinished work, ends the tmux
session, waits until nothing of the run is alive and then runs the cleanup
(see Cleanup). The supervisor pushes what the agent had not pushed (one
commit, `<commitPrefix>: work in progress, run r27 stopped`, never forced);
`wip` says whether that worked (`pushed`, the `commit` made, the `ref` it
went to, the `reason` when not or what was left out). When the supervisor
did not push it (it died, or the push failed), `stop` tries the same push
itself once nothing of the run is alive. When the work did not get to
origin for any reason other than there being nothing to push, or something
of it was left out of the push (`wip.leftOut: true`), the run's folder,
which holds it, is not removed: it is named in `cleanup.left` with the
reason and the exit code is 3 (`fixtures/contract/stop-kept.json`). In host
mode the work is in the shared clone's own worktree
(`.sandcastle/worktrees/<branch>`), which no cleanup removes: a push that
failed keeps nothing else, `cleanup.left` does not name it and the exit
code is 0; `wip.reason` says why the work is not on origin. A
later `stop` tries the push again; `cleanup --run <id>` by an operator
removes the folder whatever is in it. The reply is the `status` reply (`state: "stopped"`,
`outcome: "stopped"`, the `branch`) plus `cleanup` with what was `removed`,
`left` and `skipped`, and `dockerUnavailable`: true when docker could not be
asked what the run has, so its containers and network may still be there.
When `cleanup.left` is not empty the run is stopped all the same and the
exit code is 3, as for `cleanup` (`fixtures/contract/stop-left.json`);
`cleanup --run <id>` is then called until it exits 0. Calling `stop` twice,
or on a run that already ended, is safe: nothing is signalled, the cleanup
finds nothing and the reply is the run's status. A run that is still being
started is refused with exit 75 (`run-starting`), and so are a supervisor
that has not ended in time (`stop-timeout`) and a run of which it cannot be
told whether it goes on (`liveness-unknown`); nothing was cleaned and the
call is repeated.

The work in progress is pushed like this. In docker mode the agent's
container could write the run's clone, its git config included, so:

- the containers of the run are stopped first: those that mount the clone,
  those in the run's record and those on the run's network. Nothing of the
  clone is read before. Each of them, the recorded agent container
  included, must be seen stopped or gone by its id; with no record, no
  container found and no network of the run's own (egress off), nothing is
  confirmed, so with egress off and no container ids on record the work can
  never be pushed and the folder stays until an operator's
  `cleanup --run <id>` removes it. When it
  cannot be confirmed (docker does not answer, a container does not stop)
  nothing is pushed and `wip.reason` says so;
- git never runs with the clone's git dir. The commit is built in an empty
  git dir of the host's own, with the worktree's files as the work tree, the
  host repo's objects as read-only alternates and no system or user git
  config: hooks, `core.fsmonitor`, filters named in `.gitattributes`, a
  changed `origin`, `url.*.insteadOf` and `include.path` of the clone are
  never read;
- git never enters a git dir nested in the worktree. The harness lists the
  files itself, asks git only which names it ignores, and gives git the names
  to add. A folder that holds a `.git` file or directory (a repo the agent
  made, a submodule checkout, a `.git` file pointing elsewhere) is left out
  and `wip.reason` names it; one that git ignores does not count. A gitlink
  the branch already has stays as it is and nothing under its path is added;
  `wip.reason` says what was left out and `wip.leftOut` is true. A submodule
  deleted in the worktree is back in the backup, and an ignored file added
  with `git add -f` but not committed is missing from it;
- every git call gets an environment built from a short list (`PATH`,
  `TMPDIR`, `LANG`, the variables of the push's own git dir); the
  credential and the network variables only go to the calls that talk to
  origin, never to the calls that read the worktree;
- the commit's parent is the commit the worktree was checked out at, read
  from the clone as plain files (a 40-hex sha that the host's objects
  have). When origin's branch still points there, the commit goes to the
  branch. Otherwise (origin's branch moved during the run, origin no longer
  has the branch, for instance once its PR was merged and the branch
  deleted, the sha is not known, or in host mode origin is not an ancestor)
  it goes to a branch of its own, `sandcastle-wip/<run id>/<slot>/<branch>`,
  and `wip.ref` names it: nothing anybody else pushed is undone and no
  deleted branch is made again. The slot is the first of 1 to 50 that origin
  has nothing at (or already has this commit at); it is pushed only while
  origin still has nothing there, so nothing earlier is ever replaced, and
  when all of them are taken nothing is pushed. Commits the agent made and did
  not push are not read as commits: their files are in the worktree and go in
  the one commit. It goes to the URL of the host repo's `origin`;
- a link is committed as a link; a file over 50 MiB is left out, and more than
  5,000 changed files or more than 200 MiB in all leave the whole worktree
  out. `wip.reason` says which;
- when something is left out, a stopped run pushes no file at all. Commits
  origin lacks go to `sandcastle-wip/<run id>/<slot>/<branch>` all the same,
  `wip.leftOut` is true and `wip.reason` says what is missing. Work that is
  saved at any other time (see Work an agent call left) goes there with the
  files that can be taken;
- a run whose worktree is gone (the agent's call had ended and the worktree
  was clean) has nothing uncommitted: nothing is pushed when the clone's
  branch is what origin has; commits origin lacks go to the separate branch;
- a push GitHub refuses because the work changes a file in
  `.github/workflows` pushes nothing, and `wip.reason` says so: the harness's
  token never has that permission;
- no branch is made on origin when there is nothing to push.

In host mode there is no container: the local branch stays the parent, so
the agent's own commits go as they are, also with nothing uncommitted when
origin does not have them. When the push went through but the local branch
could not be moved to the pushed commit, `wip.pushed` stays true and
`wip.reason` says so.
`stop` without `--json` behaves as before: it ends the session, pushes
nothing and cleans nothing.

#### Work an agent call left

A numbered run that ends any other way with work origin's branch does not
have pushes it to `sandcastle-wip/<run id>/<slot>/<branch>`, never to the
theme's branch: it has not been through the gate. Without this the work was
lost with a cloud machine, which is deleted once the run ends. That is

- uncommitted work in its worktree (the gate stayed red, so the agent
  committed nothing), as one commit with the subject `<commitPrefix>:
  uncommitted work run <run id> left, not through the gate`,
- commits of the batch that never reached origin (a push that failed), as
  they are, below that commit. Commits that are already on `mainBranch` and
  merges of it do not count.

`wip.ref` in `result.json` names the branch, `wip.reason` says how many
commits origin lacked, and the reason of a failed push, an empty batch or an
account limit names the branch too. When there is nothing of either kind,
nothing is pushed.

The commits are taken over from the clone's objects by a git dir of the
host's own, after the containers are seen gone. The clone has to be as the
host made it: its folder, `.git`, `.git/objects`, `.git/refs/heads` and the
worktrees are real directories inside the host repo, no link and no `.git`
file, and the objects are plain files without alternates. Otherwise nothing
is backed up, uncommitted files included, and `wip.reason` says why; the run
ends as it would have.

In docker mode the saved work is picked up again:

- The next numbered run on the theme lays the latest backup of the branch
  (the highest run number, then the highest slot) back into its clone before
  the first agent call: commits go on the batch branch, everything else into
  the worktree, uncommitted. The prompt tells the agent about it, and that it
  has not passed the gate. What the backup was made for makes no difference;
  the trailer `Sandcastle-Backup` (`account-limit`, `run-end`,
  `interrupted-call`) only tells a reader. An older backup is never laid back
  in place of the latest one, also not when the latest is `taken-over` (see
  below); the log names it.
- Within a numbered run, what an agent call left in the clone, uncommitted or
  not pushed, is saved before the clone is made anew and laid back for the
  next call, also when the call ended without an error. A loop without a run
  id does this after `callTimeoutMinutes` alone. When the run ends before
  that next call, `wip.ref` or `wip.reason` names the branch. An earlier
  backup of the same run is deleted once the new one on origin holds all of
  it.
- Files that cannot be saved then (see above) do not end the run: they are
  gone with the clone, and the log and `wip.reason` at the run's end name
  them.
- When origin does not take that work, it is tried again after 5, 10 and 20
  minutes, as far as `maxHours` allows. Then the run ends as `failed` with
  `fault: environment`, the clone is not made anew, and `reason` says where on
  this machine it is (`cleanup --orphans` keeps it, see Cleanup). When commits
  cannot be saved for what the clone holds (objects that lead elsewhere, a
  change in `.github/workflows`), the run ends the same way at once, with
  `fault: null`.
- The backup is taken only when its last commit is the harness's and every
  push to its branch on GitHub's record is the agent's own account's. No
  hook, filter or merge driver of the machine runs over it.
- Work that collides with what the branch has now is not laid back, nor is
  anything that cannot be checked: the log says why, the branch stays and the
  run goes on without it.
- At the end of the run the harness deletes a backup it had laid back only
  when origin's batch branch holds it: every file change of the backup, with
  exactly that content, is in the branch's commits. Without that proof (the
  agent changed the work further, or dropped it) the backup stays. When
  nothing is left in the clone either, a commit with
  `Sandcastle-Backup: taken-over` goes on top of it and no later run lays it
  back; remove such a branch by hand when it is not needed.

The trailer decides only that work is laid into the worktree. The gate, the
review and marking a PR ready take no notice of it.

In host mode the worktree and its branch stay on the machine, so nothing is
laid back.

### Claude accounts and limits

The loop never runs on extra usage. Claude Code reports, at every API call,
how full the account's subscription windows are and whether the call bills
as extra usage; the supervisor reads that report from the agent's stream:

- A call that bills as extra usage, or whose account is out (`rejected`), is
  aborted at once. A run that fails with a message about the account's limit
  (usage, session or monthly spend limit, or a reset time) counts the same.
- A 429, "rate limit" or "overloaded" that says nothing about the account is a
  busy API: the account is set aside for 5 minutes, then 10, 20, 40, 80 and
  160, and the run never ends as `account-limit` for it.
- The account is set aside until its window resets (the reset the stream or
  the message names, plus five minutes; 30 minutes when neither names one; a
  reset more than six hours away is looked at again after six hours).
- Before every agent call (implementation, review, fix round), an account
  with a window at its `switchAccountAt` percent or more (5-hour 85, 7-day 95) is set aside the same
  way, so the next call does not run it out.
- The next call runs on the first usable account in order: the start
  account, then the other `keychain.claudeTokens` entries in config order.
  The start account comes back as soon as its window resets.
  `account-switch` says so. A run cut short by a limit ends and the next run
  goes on on the new account; a review or fix round runs again there.
- With every account out, the loop waits for the earliest reset
  (`limit-wait`) and goes on on that account. The wait does not count
  against `maxHours`: after the reset the deadline starts again.
- A numbered run waits only when that reset is at most `accountWaitMinutes`
  (15) away. Further away, in any phase, it saves its work on GitHub, ends
  with outcome `account-limit` and `resumeAt`, and frees its place on the
  machine (see Dispatcher commands and Work an agent call left). The exit
  code is 0 and `notify` gets `stopped`. This takes an issue of the theme
  that is still workable. When the agent has closed the last one (as a rule
  in the review and fix phases), or the backlog cannot be read, no other run
  would be started for the theme and its PR would stay an unreviewed draft:
  the run waits for the reset, holds its place and finishes the work. When
  that reset is more than ten hours away, it ends as `failed` with
  `fault: null` instead: a person has to finish the review and the fixes, and
  `reason` names the PR and the reset.
- An account whose token Claude rejects is dropped for the rest of the loop
  when another one is left; with none left the loop stops.
- Seven waits in a row without an agent call finishing stop the loop: that
  is a failure the limit detection takes for a limit, not a limit.

Extra usage switched off for the organization (claude.ai admin settings) is
the second line: Claude Code then answers a full window with a limit
instead of a bill. `sandcastle-loop check` prints the account order.

`start` first brings the clone to origin (working tree on `mainBranch`,
clean, fast-forwarded), then reinstalls the harness when the pulled
`.sandcastle/package.json` pins a tag other than the version running (see
Upgrade) and restarts from the fresh install; when the pull brought commits
but no new pin, it restarts too, so the pulled `config.json` applies. Then
the preflight (tools, Keychain entries, Docker daemon, the image (built when it is missing or older than
`.sandcastle/Dockerfile`, and rebuilt without the layer cache when its Claude
Code is older than the latest published one), `hostPreStart`),
then opens a tmux session on the per-project socket whose command reads both
tokens from the Keychain and starts the supervisor under `caffeinate`. Logs:
`.sandcastle/logs/loop.log` (supervisor) and
`.sandcastle/logs/<branch>-<loop start>-worker-<run>-<call>.log` (agent; review
and fix rounds likewise, e.g. `...-20260926T081530Z-review-1.log`), plus
the run records in `.sandcastle/logs/runs.jsonl`, `sessions/` and `prompts/`
(Metrics -> Run records). The loop
start (UTC) is in the name because run numbers restart at every `start`, so a
restart on the same branch writes new files instead of appending to the old ones. `stop` kills the session and then runs the `hostPostStop`
commands (the supervisor runs them itself when the loop ends on its own, after
the last theme, not between themes; a claim file in `.sandcastle/logs/` makes
sure one loop end runs them once, whichever side gets there first; when the
supervisor was faster, `stop` says `already started for this loop` and returns
only after that run is over, and a `start` during it waits for it too, so a new
stack never comes up under a cleanup that is still taking the old one down. A
run whose process died midway is run again by the next caller). Once the loop end runs `hostPostStop`, a further Ctrl-C, SIGTERM
or SIGHUP waits for it (up to `hostPostStopTimeoutSeconds` per command)
instead of cutting it short. A supervisor process that dies without reaching
its end (a crash, `kill -9`, or a Ctrl-C or SIGTERM during an agent call, which
the sandcastle library answers with an immediate exit; the SIGHUP of `stop`
is not affected) leaves the stack up, and
`stop` with no session running does not touch it: stop the stack by hand. The worktree and the batch branch stay. The
next `start` chooses the theme again (see Themes): a theme with an open PR
comes first, so an interrupted theme goes on on its branch. `start` and
`status` name the newest open batch PR; the supervisor's choice is in
`loop.log`.

### Webhook

With `webhook` set, the supervisor POSTs every lifecycle event as JSON
to `webhook.url`, plus a `heartbeat` every 10 minutes while the loop runs
(limit waits and backoffs included; the timer stops when the loop ends). The
heartbeat goes to the webhook only, never to the `notify` command. A post
that fails is a line in `loop.log` and, once per outage, a `webhook-failed`
for the `notify` command; `needs-human` and `run-failed` then go to the
command as well (see Notifications). The
secret lives in the Keychain under `webhook.secretKeychainService`; the
launcher reads it inside the tmux command like the tokens, an empty one
fails the start, and the agent never gets it. `check` prints the target.

```sh
security add-generic-password -U -s sandcastle.loop-webhook.secret -a "$USER" -w "<shared secret of the receiver>"
```

```json
"webhook": {
  "url": "https://gh-sync.tempo.ooo/hooks/loop",
  "secretKeychainService": "sandcastle.loop-webhook.secret"
}
```

Each request carries `X-Sandcastle-Signature: sha256=<hex>`, the
HMAC-SHA256 of the raw body under the secret, and `Content-Type:
application/json`. The body:

| Field | Value |
|---|---|
| `typ` | the event: the notify event names, `stopped` sent as `stop`, and `heartbeat` |
| `udalost` | the harness's own event name (`stopped` stays `stopped`) |
| `zprava` | the log line, as `SANDCASTLE_MESSAGE` (empty for `heartbeat`) |
| `beh` | `N/M`, as `SANDCASTLE_RUN` |
| `projekt` | `project` |
| `repo` | `owner/name`, from `gh repo view` at start, else from the origin URL |
| `stroj` | the machine's host name without `.local` |
| `vetev` | the theme's branch |
| `pr_url` | the theme's PR, once known |
| `znacka_behu` | `SANDCASTLE_RUN_TAG` from the loop's environment, `""` when unset |
| `postup` | issues this start closed, `done/total` with the open `labels.ready` issues at start as the total |
| `cena_usd` | estimated cost of this start so far, all phases; left out without a price for the model |
| `ok` | `batch-summary` only: `true` when the theme is done (or a `--review-only` start finished), else `false`; also `false` when the loop ends with themes left that wait for an unmerged PR |
| `plan` | the batch plan of the last theme choice, one line (`1. backlog/issue-586 (#586; priority) 2. ...`); left out before the first choice and on a start without themes |
| `plan_duvod` | why the plan has this order: the model's reason, or the rules |
| `ceka_na_pr` | numbers of the unmerged PRs the remaining themes wait for; only on the `needs-human` that ends such a loop and on its `batch-summary` |
| `duvod` | `batch-summary` only: why the batch ended without work from this start, and what happened to its issues. Starts with `Empty batch:` (the draft this start opened had no difference against `mainBranch` and was closed), `No new commit:` (the agent ended the theme without a commit; nothing was closed) or `Push failed:` (the start's commits are not on origin). Left out otherwise |
| `blokovano` | `batch-summary` only: numbers of the issues that got `labels.blocked` at this batch end; left out when none |
| `blokace_selhala` | `batch-summary` only: numbers of the issues gh refused to label, so the theme is not blocked and a later start takes it again; left out when none |
| `cas` | ISO time of the event |

Posts go out one at a time in the order of the events, so a heartbeat never
overtakes a terminal event. A post that fails or takes longer than 5 s is a
line in `loop.log` and the loop goes on.

### How the tokens travel

The loop process reads the tokens itself, inside the tmux command. A session
created on an already-running tmux server inherits that server's environment
from when it started, not the launcher's shell, so tokens exported by a
launcher never reach the supervisor and, on a server shared with another
loop, would be that loop's tokens. Each project has its own socket on top of
that so `watch`/`stop` never touch another loop. Inside the container the
tokens arrive as environment (`CLAUDE_CODE_OAUTH_TOKEN`, `GH_TOKEN`); no file
carries them. A `.sandcastle/.env` with a non-empty value makes `start` refuse.

With `githubApp` the tmux command reads the App's private key instead of a
GitHub token (`SANDCASTLE_GITHUB_APP_KEY`); the supervisor takes it out of
its environment before it runs anything, so no child process inherits it.
An installation token expires after an hour and a container's environment
cannot change, so the agent gets no `GH_TOKEN`: the supervisor writes the
token into a gh config directory (`~/.cache/sandcastle/github-app/<project>`,
0700, files 0600), rewrites it whenever it renews the token, and Docker
mounts it read-only at `/run/sandcastle-gh` with `GH_CONFIG_DIR` pointing
there. gh, and git through `gh auth git-credential`, read the current token
at every call. The supervisor's own gh and git calls read `GH_TOKEN` from
its environment, which it replaces at each renewal. The directory is
deleted when the loop ends. A `GITHUB_TOKEN` in the agent's environment (a
`sandboxSecrets` entry, or the machine's own in host mode) takes precedence
over that config in gh, so the agent would work as that token instead.

`keychain.sandboxSecrets` travel the same road: the tmux command reads each
entry with `security find-generic-password` into a launcher-private
variable (`SANDCASTLE_SECRET_<NAME>`), an empty one fails the start naming
the entry, and the supervisor puts the value into the agent environment
under `<NAME>` (container env in Docker, process env in host mode). The
values are never in `config.json`, in the launcher's or the tmux command's
argv, or in `loop.log`. In Docker mode sandcastle passes the agent
environment to `docker run` as `-e NAME=value`, so the values are in that
one command's argv while it runs; an error text that quotes it is logged,
notified and recorded with every secret the loop holds replaced by
`[redacted]`.

### Linux

On Linux the `keychain.*` service names are file names: each secret is a
file in `${XDG_CONFIG_HOME:-~/.config}/sandcastle/secrets/<service>`
(directory 0700, file 0600, one value, a trailing newline is dropped). The
tmux command reads them with `cat` the way it reads the Keychain on macOS,
and a missing or empty file fails `start` the same way. Add one:

```sh
install -d -m 700 ~/.config/sandcastle/secrets
(umask 077; read -rs v && printf %s "$v" > ~/.config/sandcastle/secrets/sandcastle.me.github-pat)
```

The loop keeps the machine awake with `systemd-inhibit` instead of
`caffeinate`; where the user may not take that lock, the loop logs it and runs
without it. Docker Engine must be reachable by the user (`docker` group).

### The agent's clone

Sandcastle bind-mounts the git dir of the repo it works on into the container,
read-write: the agent commits into it. A hook, a `core.hooksPath` or a
`core.fsmonitor` command written there would run on the loop machine the next
time something there calls git, with the Keychain unlocked. So in Docker mode
the container never sees this repo's `.git`:

- The agent works in a clone of its own, `.sandcastle/agent-repo/`
  (gitignored; created on the first start, `--no-local`, so no object file is
  shared with this repo). Its origin is this repo's origin; the agent pushes
  there, and this repo only fetches. The batch branch and its worktree
  (`.sandcastle/agent-repo/.sandcastle/worktrees/`) live in the clone.
- Before every run and every `--review-only` start the supervisor rewrites the
  clone's `.git/config` from scratch (origin, nothing else), deletes its hooks,
  `info/attributes`, `config.worktree`, `commondir`, `objects/info/alternates`
  and every worktree of the previous run (`.git/worktrees/` and
  `.sandcastle/worktrees/`, so each run checks the batch branch out afresh
  from the branch on origin), fetches origin and points its detached HEAD at
  `origin/<mainBranch>`.
- Every git call of the launcher and the supervisor on the loop machine, and
  sandcastle's own (worktree add, fetch, commit collection), runs with
  `core.hooksPath=/dev/null` and `core.fsmonitor=false` through
  `GIT_CONFIG_COUNT`, so a hook the agent writes into the clone's git dir
  during a run does not run on the host either; `log.showSignature=false` and
  `protocol.ext.allow=never` travel the same way.
- Before each git call of its own in the clone (a commit message, the branch
  tip, the fetch for the batch PR) the supervisor puts the clone's config
  back as above, worktrees kept: git runs the commands a config names
  (`gpg.program`, a remote's `uploadpack`, an `ext::` url), and the
  container could have written one. A clone whose `.git` is no longer a
  directory of its own, has no `HEAD` or holds a symbolic link gets no git
  call from the supervisor, and the next run starts it over from a fresh
  clone.

`check` names the clone. `status` reads the batch branch from it. Host mode is
unchanged: no container, the agent works in a worktree of this repo and its
git runs this repo's hooks.

What the harness cannot close on its own: the clone's git dir is still
writable from the container while the run lasts, and sandcastle runs a few
git commands in it on the host after the container stops (the commits of the
run). Hooks and fsmonitor are off for those; a filter driver or another
command-carrying config key the agent wrote would still be read there. A
read-only git mount has to come from sandcastle (see #77).

### No MCP servers

The agent never loads an MCP server, in Docker and in host mode. Every phase
(implementation, review, fix) runs Claude Code with `--strict-mcp-config` and
no `--mcp-config`, so a committed `.mcp.json`, project `mcpServers`, plugin
servers and the account's claude.ai connectors are all left out. Without the
flag Claude Code in print mode with `--dangerously-skip-permissions` connects
to a repo's `.mcp.json` servers without asking, and such a file can point at
production. There is no config key to turn this off.

### Network egress

In Docker mode the agent container reaches the outside only through an
allowlist proxy. The container sits on an internal Docker network,
`sandcastle-egress-<project>`, with no route out and no outside DNS. The proxy
container `sandcastle-egress-proxy-<project>` runs from the project's own image,
sits on that network and on Docker's default bridge, and forwards only to
allowed hosts. The agent gets `HTTPS_PROXY`, `HTTP_PROXY` (both cases),
`NO_PROXY=localhost,127.0.0.1,egress-proxy` and `NODE_USE_ENV_PROXY=1`, so git, gh, curl,
npm, cargo, Claude Code and Node's `fetch` go through it. The supervisor
starts the proxy before every agent run when it is not up (on its first run it
replaces a proxy left from an earlier start, so a changed allowlist applies)
and removes it when the loop exits.

Allowed by default:

- GitHub: `github.com`, `api.github.com`, `codeload.github.com`,
  `uploads.github.com`, `*.githubusercontent.com`
- Claude Code: `api.anthropic.com`, `claude.ai`, `platform.claude.com`
- npm: `registry.npmjs.org`
- crates.io: `crates.io`, `index.crates.io`, `static.crates.io`
- the host of `telemetry.endpoint`, when telemetry is set

A project whose setup or tests need more hosts adds them to the defaults:

```json
"egress": { "allow": ["*.supabase.co", "pypi.org", "files.pythonhosted.org"] }
```

An entry is a host name; `*.example.com` or `.example.com` allows its
subdomains, not `example.com` itself. No scheme, port or path.

A refused connection gets `403` and one JSON line (time, host, port, method)
in `.sandcastle/logs/egress.log`. After every agent run the supervisor writes
the hosts refused during that run, with counts, to `loop.log`
(`Egress refused: example.com:443 (3). ...`). A red gate with such a line
next to it usually means a missing `egress.allow` entry.

`"egress": { "enabled": false }` turns the fence off: the container is back on
Docker's default bridge with full outbound access. Host mode has no container
and no fence. `check` prints which one applies, the effective allowlist and
the host ports.

Only HTTP(S) through the proxy leaves the container: a client that ignores the
proxy variables, SSH remotes (`git@github.com:`) and any other protocol fail.
A tunnel (CONNECT) reaches port 443 only, plus the port of an HTTPS
`telemetry.endpoint`; another port on an allowed host is refused and logged.
The allowed hosts themselves stay a way out for whatever the container
holds (a gist, an npm publish), so the fence limits where the agent goes, not
what a token in it can do.
Claude Code's optional hosts (the Datadog telemetry intake, `downloads.claude.ai`
for the native auto-updater) are refused and show up in `egress.log`; add them
to `egress.allow` if a project needs them.

#### Host ports

The host is closed to the container as well: `host.docker.internal` does not
resolve on the internal network. A service the agent's tests need on the host,
such as a scratch database from `hostPreStart`, is opened port by port:

```json
"egress": { "hostPorts": [54322] }
```

The proxy container forwards each listed port as raw TCP to the same port on
the Docker host (`host.docker.internal`; on Linux Docker Engine through a
`host-gateway` entry the harness adds). The agent reaches it as
`egress-proxy:<port>`, and no other port of the host. `egress-proxy` is in
`NO_PROXY`, so an HTTP service on a forwarded port is reached directly, not
through the allowlist.

On Linux `host-gateway` is the bridge's gateway address (172.17.0.1), not the
loopback, and a service published on `127.0.0.1` only does not listen there.
The supervisor therefore listens on the gateway address for each listed port
and passes the connection on to `127.0.0.1` (DigitalOcean, Vercel Sandbox,
any Linux machine). A port already published on every address is reached
without it. Docker Desktop and OrbStack on a Mac reach the loopback on their
own.

A numbered run tries each port from the proxy before its first agent call. A
port that refuses or drops the connection (the database did not come up, or
the machine cannot reach it) stops the start as failed, with the port in the
reason. A theme that ends with no change, or an issue left open twice, while
a port is down ends the run as failed instead: no issue gets `labels.blocked`
for it.

Point the agent's connection string at the alias:

```json
"sandboxEnv": {
  "SCRATCH_DB_URL": "postgresql://postgres:postgres@egress-proxy:54322/postgres"
},
"egress": { "hostPorts": [54322] }
```

A port is an integer 1-65535, listed once, not `3128` (the proxy's own).
`hostPorts` needs the fence on: with `"enabled": false` the container is on
the default bridge and reaches the host directly. Host mode ignores it; the
agent reaches `localhost` there.

## Prompt

`prompt/core.md` is shared: context (open issues as number, title and
labels; their bodies and comments under "Issue texts", each issue cut at
20 000 characters, titles and text by trusted authors only; tracking issues with
their bodies; recent commits), grounding (the picked issue is read from
"Issue texts", never with `gh issue view`), subagents (work
that can run in parallel or independently goes to `Agent` calls; commits,
PR and issue close stay with the main agent), issue selection, workflow,
rules, done. The repo's
`prompt.project.md` is inserted under `# Project` and holds what differs per
repo: the gate command, test locations, what counts as documentation, repo
rules (UI language, security boundaries, what only a human can verify).
`prompt/decisions.md` is the one place that says how a decision left to a
human is written (the PR body's `Needs from the reviewer`, an issue comment
when the agent is blocked, a `not fixed` finding the fix rounds leave to the merge pass):
what and why now, options A, B, C with pros, cons and consequences, the
reversibility of each, a recommendation, first- to third-order consequences
instead of implementation detail for technical decisions, several decisions
numbered so the answer can be `1 A, 2 C`. It is filled into the `# Decisions`
section of `prompt/core.md` and `prompt/fix.md`; a project section does not
restate it. The assembled prompt is written to `.sandcastle/prompt.generated.md` at each
supervisor start; do not edit it.

Issue text reaches the agent only from trusted authors. A public repo lets
anyone comment on a `ready-for-agent` issue, and a comment the agent reads is
an instruction to it. A private repo is read and written only by those it is
shared with, so there the people with write access are trusted. At start the
supervisor resolves `trustedAuthors` (unset: the people with write access to
a private repo, `GET /repos/{owner}/{repo}/collaborators?affiliation=all`, or
the owner of a public or internal repo) plus the login of the agent's GitHub
token, logs the list in `loop.log`, and bakes it into the `jq` filters of the
prompts' shell
expressions: issue bodies, comments and tracking issue bodies by anyone else
are replaced by a note (`(3 comments by other users not shown.)`), and the
review phase's context of the batch's issues gets the same filter
(`commentsNotShown`). The prompts tell both agents never to read issue text
through `gh issue view` or the API. The list is resolved once per start; a
person given write access is trusted from the next start. When the access list
of a private repo cannot be read (the token lacks Metadata: read), `loop.log`
says so with a warning naming the permission and the loop falls back to the
repo owner, under which an organisation repo shows the agent no human's issue
text. When no login resolves (no `trustedAuthors`, `gh repo view` failing),
the supervisor stops instead of running an agent that sees no issue text.

The core also carries what "done" means: an issue's numbered items are its
done-list (a partial leaves the issue open with a comment naming the item),
the fix touches the code location the issue named or the PR says why not, a
claim about a measurement or a test run comes with the line that proves it,
and tests wait for a signal instead of sleeping. The PR body follows the
template in the core: one section per issue, opening with what the reviewer
has to decide or check by hand, then its evidence lines, what could not be
verified and where the agent looked, and what was left out and why. The core
also names the stops an unattended agent must not make (a summary that names
the next step without taking it, an offer to continue, a list of options that
do not block the work): a turn ends only with a signal.

Three sentences of the core are per-repo and disappear when `promptVars` does
not set them:

```json
"promptVars": {
  "runtimeTargets": ["local Node", "Cloudflare Workers"],
  "lessonsDoc": "docs/lessons.md",
  "evidenceCommands": ["npm test", "npm run bench"]
}
```

- `runtimeTargets`: every behaviour change has to work in each of them, and
  one left out is an open issue named in the PR title, never a note in docs.
- `lessonsDoc`: read before a migration or a schema change.
- `evidenceCommands`: their summary lines belong in the PR body of a change
  they cover.

A repo that sets none of them gets a prompt without those three lines, which
is the point: a rule about runtimes a project does not have is noise in every
iteration's context.

Tracking issues (`ralph-tracking`): the theme, order and dependencies for the
issues they list, operating rules, the PR title of their own PR. The dependency
lists of all open tracking issues apply. Issues no tracking issue mentions stand
alone (see Themes).

## Metrics

The loop labels what it produces, so its output can be counted without anyone
classifying pull requests by hand: every PR it opens carries `labels.agent`,
every issue it closes carries `labels.closedByAgent` (the agent does it, the
supervisor repeats it) and the close comment names the PR. The supervisor
labels an issue only after GitHub confirms it is closed: `gh issue close` in
the agent's stream does not show whether the command worked. Create the three
labels once per repo:

```bash
gh label create agent --color 0e8a16 --description "Opened by the Sandcastle loop"
gh label create closed-by-agent --color 0e8a16 --description "Closed by the Sandcastle loop"
gh label create agent-blocked --color b60205 --description "Two iterations failed to close this; a human has to fix the issue"
```

Two conventions make the loop's own quality countable, and they work only if
humans keep them too. An issue that follows from an earlier agent PR starts
its body with one of:

- `Regression of #<PR>` -- that PR broke this.
- `Scope cut of #<PR>` -- that PR left this out.

File bug reports against the loop's work the same way. With those two lines
and the labels above, `docs/metrics.md` defines what is then measurable
(agent PRs merged, follow-up fixes per agent PR within 14 days, scope cuts
per batch, issues closed per run, cost per closed issue, gate reruns per
issue) and gives the Grafana queries -- GitHub datasource for the repo side,
the OTLP series from Telemetry for the token side, one dashboard per project
via the `project` attribute and one across projects.

### Run records

`.sandcastle/logs/runs.jsonl` is the loop's record for analysis: one JSON line
per event, appended across starts, every line with `schema`, `loop` (the loop
start in UTC, e.g. `20260926T081530Z`, the same stamp as in the agent log
names) and `at`.

| `type` | Written | Fields |
|---|---|---|
| `loop-start` | once per theme of a start, under the same `loop` | `project`, `branch`, `resumed`, `harnessVersion`, `sandbox`, `profile`, `model`, `reviewModel`, `reviewFallbackModel`, `maxIterations`, `maxRuns`, `maxHours`, `scope`, `prompt`, `trustedAuthors` |
| `session` | after every agent session: implement iteration, review, fix round, batch plan | `branch`, `run`, `phase` (`implement`, `review`, `fix`, `plan`), `name`, `iteration`, `model`, `sessionId`, `transcript`, `agentLog`, `claudeCodeVersion`, `issue`, `closed`, `prs`, `completionSignal`, `aborted`, `durationMs`, `usage`, `costUsd`, `subagents`, `commits`, `prompt` |
| `run-end` | after every run | `run`, `outcome` (`finished`, `complete`, `failed`), `error`, `iterations`, `commits`, `closed`, `durationMs`, `usage`, `costUsd` |
| `loop-end` | when a theme ends and when the loop stops, whatever stops it | `outcome` (the batch summary's first line) |

A field without a value is left out. For review sessions `iteration` is the
review round (0 before any fix round), for fix sessions the fix round.
`commits` and `completionSignal` belong to the agent call and sit on its last
session.

- **Transcripts.** Claude Code stores each session on the loop machine under
  `~/.claude/projects/` and prunes old ones. After every session the
  supervisor copies it, with the subagent transcripts beside it, to
  `.sandcastle/logs/sessions/<loop>/<name>/<sessionId>.jsonl`; `transcript`
  points there. The layout is Claude Code's own, so tools that read Claude
  Code sessions read the archive too.
- **Prompts.** Every prompt an agent got is stored once under its content
  hash in `.sandcastle/logs/prompts/<hash>.md`; `prompt` on `loop-start` and
  `session` is that hash. Two runs with the same hash ran on the same prompt,
  so a prompt change can be compared before and after.
- **Gaps.** An iteration the supervisor ended after the issue close
  (`aborted: true`) has no transcript and no usage: sandcastle reports
  nothing for it. A session whose transcript sandcastle did not capture has
  no `transcript` and no `claudeCodeVersion`.

- **Retention.** Every loop start tidies the logs of earlier runs in
  `.sandcastle/logs/`: the agent logs (`<branch>-<loop>-<name>.log`) and the
  files under `sessions/<loop>/` are gzipped in place (`.log.gz`,
  `.jsonl.gz`; `agentLog` and `transcript` in the record keep the name
  without `.gz`) once the run is over, and removed when the run started more
  than 12 months ago. A run is over when its last record in `runs.jsonl` is
  `loop-end`, or when none of its logs changed for 24 hours; the starting
  loop's own logs are never touched. One pass works for 30 seconds at most,
  oldest run first, and ends when the loop is stopped; the next start goes
  on. A `.gz.partial` file a cut-short pass left is removed once it is 10
  minutes old. The start logs one line with the counts; a failure is logged
  and the loop goes on. The same pass goes through the logs of numbered runs
  (`.sandcastle/logs/runs/<run id>/`, see Runs), and removes such a directory
  whole (its `runs.jsonl`, `prompts/`, `loop.log` and `egress.log` included)
  once no file in it changed for 12 months. Only one pass runs at a time in a
  repo; a start that finds one going on skips its own.

  In `.sandcastle/logs/` itself retention does not cover `runs.jsonl`, `prompts/`, `loop.log` and
  `egress.log` (they grow until someone trims them), nor any file without a
  loop id before the agent's name: logs from before loop ids
  (`<branch>-worker-<run>.log`) and a repo's own files stay as they are.

Writing the record never stops the loop: a failed write logs one line in
`loop.log`.

Outcomes stay on GitHub and are joined by `issue` and `prs`, and by the
`branch` of the session (merged or not, `Regression of #<PR>`, `Scope cut of #<PR>`, `needs-human` set by a human,
`agent-blocked`). Examples:

```bash
# Cost and duration per closed issue
jq -c 'select(.type=="session" and .phase=="implement" and .issue) | {loop, issue, closed, costUsd, min: ((.durationMs // 0)/60000|floor), transcript}' .sandcastle/logs/runs.jsonl
# Sessions per prompt version
jq -r 'select(.type=="session") | [.prompt, .phase] | @tsv' .sandcastle/logs/runs.jsonl | sort | uniq -c
```

## Upgrade

Tag a release here (`git tag v0.2.0 && git push --tags`). With
`harnessUpdates: "latest"` (the default) that is all: the next `start` or
`check` in each repo lists the harness repo's release tags, installs the
newest one into `.sandcastle/node_modules` with `npm install --no-save` when
it is newer than the running version, and restarts on it. The repo's
`package.json` stays as it is: it names `#semver:*`, so a fresh clone
installs the newest release too (`bootstrap.sh`, `npm install
--no-package-lock`), and there is no pin to bump. `check` prints the running
version. A repo that still carries a version tag and a lockfile from before
0.17 treats the tag as the floor a fresh `npm ci` installs; replace the tag
with `#semver:*` and delete `.sandcastle/package-lock.json`. A running
loop keeps its version until its next `start`: `check` and `start` neither
reinstall nor update the harness while any run of the repo is running or
starting (see Runs). A repo started before numbered runs has a
`bootstrap.sh` that installs outside the update lock: copy
`templates/bootstrap.sh` over it once. The old copy keeps working for a
single loop. A config with a field the
running version does not know makes `start` and `check` update first and read
it again on the newer version; when no release knows the field, the config
error stands. Only a release whose tag is on the harness repo's default
branch is installed, by its commit: a tag pushed without a merged pull
request is skipped with a log line. When the tags cannot be listed, the tag
cannot be checked or the install fails, the loop starts on the version it has. An install
older than 0.13.0 does not look for releases yet: reinstall it once
(`rm -rf .sandcastle/node_modules && ./.sandcastle/bootstrap.sh check`).

`./.sandcastle/bootstrap.sh check --update-only` does only the update part
of `check`, under the same update lock: fast-forward, install the pinned or
newest release, hand over to it. It checks no Keychain, no Docker and builds
no image, so a caller (the Dispatcher) can keep an idle clone on the newest
release on a machine that takes no runs; under a run of the repo it installs
nothing and says the update waits. It prints the installed version and exits
0. A harness from before the flag (0.36 and older) takes it for a profile: it
updates and hands over the same way, and when there was nothing newer to hand
over to, it ends with `Unknown profile '--update-only'` before it checks
anything else.

To hold a repo on one version or roll back after a bad release, set
`"harnessUpdates": "pin"` and pin the version you want: in the repo
write the tag into `.sandcastle/package.json` (`...sandcastle-harness.git#v0.16.0`), regenerate the lockfile
(`cd .sandcastle && rm -rf package-lock.json node_modules && npm install`;
a plain `npm install` keeps the old commit sha in `package-lock.json` and
`npm ci` on the loop machine then installs the old version) and commit
`package.json` + `package-lock.json`. Check the resolved sha in the lockfile
against `git rev-parse <tag>` here. On the loop machine a plain `start` (or
`check`) is enough: it fast-forwards the clone, notices that the pulled pin
and the installed version differ, runs `npm ci` in `.sandcastle` itself and
restarts from the fresh install (`check` prints the harness version). An
install older than 0.9.0 pulls after this check, so the first upgrade from
it needs `(cd .sandcastle && npm ci)` before `start`. When the
lockfile was not regenerated, `npm ci` installs the old commit again and
`start` refuses with the regenerate command. A harness checkout run directly
against a repo is not governed by that repo's pin. The image needs a
rebuild when the repo's Dockerfile changed, and the next `start` does that
itself: it compares the image's creation time with the mtime of
`.sandcastle/Dockerfile` and rebuilds when the file is newer.

## Troubleshooting

- **The batch branch is not in this repo after a run.** In Docker mode the
  agent commits in `.sandcastle/agent-repo/` and pushes to origin; `git fetch
  origin` here brings the branch. The worktrees under `.sandcastle/worktrees/`
  and a local batch branch from releases before 0.14.0 are no longer used:
  `rm -rf .sandcastle/worktrees && git worktree prune`.
- **`fatal: could not read Username` or a fetch failure at run start.** The
  supervisor fetches origin into the agent's clone before every run with the
  loop machine's git credentials, like `start` does for `mainBranch`; a failed
  fetch fails the run and backs off. Check `git fetch origin` in the repo.

- **`git push` → 403 while `gh auth status` looks fine.** The PAT the container
  holds cannot write to this repo. Check from inside the running container,
  not on the host (the host `gh` login is a different token):
  `docker exec <container> gh api "user/repos?visibility=private&affiliation=owner" --jq '.[].full_name'`
  lists the repos the token can access; a public repo missing from a PAT's
  selection is readable but not writable. Fix the PAT's repository selection
  or its Contents permission. The agent's commits are safe in the worktree;
  the next iteration pushes them.
- **Loop runs with another project's token.** Both loops on one tmux socket
  (harness versions before 0.1.0). Upgrade; the launcher now reads tokens
  inside the tmux command and uses a per-project socket.
- **`Authentication failed, stopping`** in `loop.log`. The Claude token in the
  Keychain is bad or expired (or, for a 401 from GitHub, the PAT is). Renew it
  (`claude setup-token`, `security add-generic-password -U ...`) and start
  again; the loop does not retry authentication failures.
- **`Keychain read failed inside the tmux session`.** The login keychain
  locked between preflight and the tmux command, or the entry names in
  `config.json` differ from the Keychain. Run `sandcastle-loop check` over
  `ssh -t` and start again.
- **Agent outputs COMPLETE with issues left.** Issues blocked by an open
  predecessor (tracking issue dependency list) or labelled `human-only` are
  not workable, and COMPLETE ends the theme, not the backlog: the harness
  goes on with the next theme. Issues of a theme left open wait for the next
  start.
- **`Could not fetch from origin (reusing worktree ...)`** in `loop.log` is
  the host git talking to origin with the host credentials; harmless, the
  agent syncs with `origin/<main>` inside the container.
- **`Host mode needs gh as the git credential helper`.** Run `gh auth setup-git`
  on the loop machine once; the launcher checks for `gh auth git-credential`
  in the global `credential.helper`.
- **The image build fails over ssh.** The launcher builds (and runs
  `hostPreStart`) with an empty `DOCKER_CONFIG`, so a locked login keychain cannot break the pull of the
  public base image; the active context's daemon still travels as
  `DOCKER_HOST`. A build that needs a private registry has to run by hand
  with the machine's own Docker credentials.
- **The image is rebuilt at every start, or a rebuild fails after a
  Dockerfile change.** The launcher rebuilds when `.sandcastle/Dockerfile` is
  newer than the image; a `git pull` or checkout that touches the file bumps
  its mtime, as does an editor that saves it unchanged. A failing rebuild
  prints the `docker build` output above the message; the old image stays
  until a build succeeds, so fix the Dockerfile and start again.
- **`hostPreStart command failed`.** The last 30 lines of the command's
  output follow the message; a command that hides its own output behind
  `>/dev/null` shows nothing, so drop the redirect.
- **`hostPreStart command did not finish in N s`.** The command and every
  process it started were killed. A `docker pull` that hangs without output
  under a runner (launchd) usually waits on a macOS permission dialog for
  Docker Desktop's credential helper; the launcher runs the commands without
  that helper, so check that the command does not set its own
  `DOCKER_CONFIG`. A first `supabase start` that pulls many images can need
  more time: raise `hostPreStartTimeoutSeconds`.
- **`hostPostStop command failed`** or **`did not finish in N s`** in
  `loop.log`, or a `host-post-stop-failed` notification. The loop had ended
  already and its outcome stands; the last 30 lines of the command's output
  follow the message. The stack may still be up: run the command by hand.
