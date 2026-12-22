# Changelog

## 0.40.0

- A numbered run whose Claude accounts are all out no longer holds its place for hours: when the nearest reset is more than `accountWaitMinutes` (default 15) away it saves its work on GitHub and ends with outcome `account-limit`, `resumeAt` (the nearest reset) and `fault: null`, in every phase, as long as the theme still has a workable issue. With none left (the agent closed the last one before the review was done) no other run would be started for it, so the run waits and finishes the review itself; with the reset more than ten hours away it ends as `failed` with `fault: null` and leaves the PR to a person. No issue is labelled `labels.blocked` and the draft PR stays an open draft. A loop without a run id waits as before. New fixture `fixtures/contract/status-account-limit.json`. Deploy the Dispatcher that knows this outcome (ai-queue-runner #418) first, then this version.
- A 429, "rate limit" or "overloaded" without a word about the account's own limit no longer sets the account aside until its window resets: the waits are 5, 10, 20, 40, 80 and 160 minutes, and such a run never ends as `account-limit`.
- The next numbered run on the theme goes on with that work (docker mode): commits origin lacks go back on the batch branch, uncommitted files into the worktree, and the prompt says that none of it passed the gate. Work that collides, or whose branch the agent's account did not push, is left where it is and the log says why. The latest backup of the branch is taken, whatever it was made for; an older one never in its place. The `sandcastle-wip/…` branch is deleted only when the batch branch on origin holds every file change of it; otherwise it stays, and neither it nor an older one is laid back again.
- A numbered run saves what an agent call left in the clone before the clone is made anew, also when the call ended without an error; before, the clone was wiped. When origin does not take that work for 35 minutes, the clone is kept and the run ends with `fault: environment` and the path in `reason`. `cleanup --orphans` moves the clone of a run whose work is not all on origin, or of which nothing is known, to `.sandcastle/runs/kept/<run id>`, without the agent's git config, and does not delete it.
- Fix: a nested git dir, a file over the size limit or too many files in the worktree no longer keep the run's commits from being saved, nor, outside of `stop`, the other files. What is left out is in `wip.reason`; a folder git ignores never counts. A push GitHub refuses because of `.github/workflows` says that too.
- Fix: a run that ends with commits of the batch that never reached origin saves them on `sandcastle-wip/<run>/<slot>/<branch>` too; before, only uncommitted files were saved and the commits were lost with the machine. `wip.reason` says how many there were.
- New `callTimeoutMinutes` (default 180): a wall-clock cap on one agent call. `idleTimeoutSeconds` sees only silence. The call is ended as a failed call, not as an account limit, and its work is laid back for the next call.
- Fix: a PR with no change against `mainBranch` is never marked ready, also not when a review hands it to the merge pass, and a batch without a change starts no review and no fix round. PRs of the loop from other branches are still reviewed then. When GitHub does not say what a PR changes, it stays a draft.
- Fix: the review and fix rounds of a numbered run take the theme's own PR alone. A run reviewed and fixed PRs of other runs.
- The review is skipped when every PR under review still has the head commit of its last finished review (#159). The log and the new field `reviewSkipped` say why; open findings stay open. The record is the supervisor's own: in memory within a run, and between runs a marker in a PR comment signed with a key derived from the `webhook` secret, which the container never gets. Without that secret the review runs every time. A clean review therefore leaves one comment on the PR.
- Security: the GitHub App token is requested with the permissions the loop needs and nothing more (Contents, Issues, Pull requests: write; Actions, Checks, Commit statuses, Metadata: read), at the start and at every renewal. A token that comes back with Workflows or with Actions other than read is revoked and the run fails with `fault: environment`. An App with fewer permissions gets a token with the ones it has.
- Security: the harness reads the agent's clone for a backup only when it is as the host made it. A `.git` or `.git/objects` replaced by a link to another repo of the machine, or a `.git` file naming one, would have put that repo's objects on GitHub.

## 0.39.1

- Fix: the agent's merge of `mainBranch` into the batch branch (step 0 of every iteration) and the commits of `mainBranch` it brings in no longer count as the start's commits. A theme whose iterations only merged `mainBranch` and left their work uncommitted (a red gate) ended as "Push failed: this start made 2 commits …, but origin's branch has none of them" with the empty draft kept open and `blocked` empty, instead of an empty batch: draft closed, issues left open twice named in `blocked`, the uncommitted work on `sandcastle-wip/…`. A call whose only commits are such merges also no longer starts the review of `review.when: "issue"` at the theme's end.

## 0.39.0

- The implementation phase defaults to the Claude Code alias `opus` instead of the pinned `claude-opus-5-6`, so a loop without its own `model` runs on the newest Opus.
- Fix: the alias `fable` had the price of Fable 5 ($10 / $50). `fable` and `claude-fable-5-2` now cost $8 / $40 per million tokens and $0.20 for cache reads, so the `cost` of a review drops for the same work.

## 0.38.0

- The implementation phase runs on `claude-opus-5-6` by default (was `claude-opus-5-5`). A repo with its own `model` keeps it.
- Fix: Opus 5.5 was priced as Opus 5 ($5 / $25). `claude-opus-5-6`, `claude-opus-5-5` and the alias `opus` now cost $4 / $20 per million tokens and $0.20 for cache reads, so `cost` drops for the same work.

## 0.37.0

- `status` and `result.json` have `fault`: on whose side a `failed` run failed. `environment` for the machine or what the run brings up on it (host ports down, egress or GitHub auth that could not be set up, a backlog GitHub did not give, agent calls that failed seven times in a row, a crashed or vanished supervisor), `theme` for a run pinned to a theme that is not in the backlog any more, `null` for any other failure (account, limit, deadline, refused push) and every other outcome. The Dispatcher counts only `environment` against a machine.
- `check --update-only` does only what `check` does under the update lock (fast-forward, install the pinned or newest release, hand over to it) and checks no Keychain, no Docker and builds no image. The Dispatcher keeps idle clones on the newest release with it, also on a machine that takes no runs. A harness from 0.36 or older updates the same way and then fails on the flag as an unknown profile, before any other check.

## 0.36.0

- Fix: `egress.hostPorts` works on Linux. The proxy forwarded to `host-gateway` (the bridge's gateway, 172.17.0.1), where a service published on `127.0.0.1` only does not listen, so every connection to the scratch database was dropped ("server closed the connection unexpectedly") on DigitalOcean and Vercel Sandbox. The supervisor now listens on the gateway address for each host port and passes the connection on to the loopback, from the egress proxy's address only, and only while that address is still the running proxy's (docker is asked for each connection): any other container on the bridge has its connection closed. Docker Desktop and OrbStack are unchanged.
- A numbered run tries its host ports from the proxy before the first agent call and does not start when one refuses or drops the connection: the run is failed, with the port in the reason, instead of spending the agent's time on a gate that cannot pass. A theme that ends without a change, or an issue left open twice, while a host port is down ends the run as failed: no issue is labelled `labels.blocked` for it.
- A numbered run that ends with uncommitted work in its worktree pushes it to `sandcastle-wip/<run>/<slot>/<branch>` (never to the theme's branch, it has not passed the gate) and names the branch in `wip.ref` and in the empty-batch reason. Before, the work was lost with the cloud machine.
- Fix: a trusted App login from `trustedAuthors` (`<slug>[bot]`) also trusts `app/<slug>`, the form gh prints for issue and PR authors. `themes` (gh of the operator) ignored a tracking issue the App had opened while the loop (gh of the App) counted it, so the Dispatcher started `backlog/issue-<n>` for an issue the loop placed under `backlog/tracking-<m>`.
- Security: the bare `<slug>` of an App login is no longer trusted. A GitHub User may hold that login, and gh does not mark a comment's author as a bot, so such a User's issue text and comments were shown to the agent. The agent no longer sees the App's own comments.
- Fix: the reason of an empty batch no longer says "No issue labelled `agent-blocked`" when this start labelled one for being left open twice; it names those issues, and `result.json` lists them under `blocked`.
- A run pinned to a theme whose issue now belongs to another theme ends as failed ("Theme … is not in the backlog: issue #n now belongs to theme …"), not as "complete, backlog empty".

## 0.35.0

- `themes --json` has `sharedStack`: true when the repo has `hostPreStart` or `hostPostStop` and no `perRunDatabase`, so only one run may go on at a time. A repo without these hooks can have several runs at once, and the Dispatcher can now tell.
- Prompt: a push GitHub refuses because the token may not change workflow files is handed to a human. The agent pushes the rest, puts the workflow change as a patch in the PR body, labels the PR `labels.needsHuman` and the issue `labels.blocked`, and the next run does not take the issue again.
- Fix: an issue left open by two iterations in a row gets `labels.blocked` also when an iteration named the issue in no command. Such an iteration used to reset the count, so the loop kept trying an issue it could not finish. With one issue left in the theme, an iteration that ends with ISSUE_DONE, no commit and no named issue counts for that one.
- Fix: `loop.log`, `issue-done` and the session records name the issue from the agent's commands when the final message does not. About a third of the iterations had `issue=-`.

## 0.34.3

- Fix: on a Linux machine that denies `systemd-inhibit` to the loop's user ("Failed to inhibit: Access denied", a cloud server) the loop ended right after its start. It now notes this in `loop.log` and runs without keeping the machine awake. The start error for a loop that ends at once points to `loop.log` and no longer names the tokens as the cause.

## 0.34.2

- Fix: `run --account <name>` names the account the run starts on, not the only one. A limit moves the run to the next `keychain.claudeTokens` account, as for a loop; before, the run waited up to six hours for the reset while another account was free.

## 0.34.1

- Review: a limit of the review model alone (the CLI's "You've hit your Fable limit", which the stream reports as rejected) hands the review to `review.fallbackModel` on the same account instead of setting the account aside until the reset. A limit the fallback model hits too is the account's, as before.

## 0.34.0

- Runs: `start --run-id r<number>` starts a numbered run. Several numbered runs may go on in one repo at once; each has its own directory (`.sandcastle/runs/<run>/`), agent clone, logs (`.sandcastle/logs/runs/<run>/`), tmux session, Docker network, proxy and gh config. A start without `--run-id` is run `r0` with the paths and names as before. See README -> Runs.
- Update lock: the fast-forward of the shared clone, the harness install and the image build run one start at a time under `.sandcastle/logs/update-lock`. While any run of the repo is going on the install is not replaced; a start prints `Harness update pending:` instead. A start that can simply be repeated exits with 75.
- `bootstrap.sh` takes the same update lock, writes the start marker before it waits, and answers the Dispatcher's commands with one JSON object on every path (npm output goes to stderr). Copy `templates/bootstrap.sh` over `.sandcastle/bootstrap.sh` in every repo once; the old copy keeps working for a single loop but installs outside the lock and breaks the JSON answers. Add `.sandcastle/runs/` to the repo `.gitignore` (`templates/gitignore`).
- Config: `perRunDatabase` (default `false`) gives `hostPreStart`, `hostPostStop` and `sandboxEnv` the run's variables (`SANDCASTLE_RUN_ID`, `SANDCASTLE_DB_NAME`, `SANDCASTLE_DB_PORT`, `SANDCASTLE_PORT_BASE`), so every run brings up a database of its own. `runPorts` (default `21000` to `21999`) is the range the ports are reserved from. In a repo with hooks and without `perRunDatabase` a start is refused while another run is going on.
- Dispatcher commands: `themes --json`, `run --theme --run-id [--account]`, `status --run --json` and `stop --run --json` print one JSON object with `schema: 1`; errors are JSON with a stable `reason`. `themes` names `minHarness` (0.34.0). A numbered run writes `state.json` and `result.json`, runs no plan phase and posts nothing to the webhook. `stop --json` pushes unfinished work to the run's branch (or a `sandcastle-wip/...` branch) and cleans up. See README -> Dispatcher commands and ADR-0004.
- Cleanup: `cleanup --run <id>` and `cleanup --orphans` remove what a run left on the machine (containers, network, proxy, the `hostPreStart` stack through `hostPostStop`, port reservation, gh config, run directory); logs stay. A running run is refused. See README -> Cleanup and ADR-0003.
- Batch PR: the harness opens the theme's draft PR whenever the branch has work, with or without a webhook.
- A theme the agent ended on its own without a commit or a closed issue: the harness closes its own draft and labels each workable open issue of the theme `labels.blocked` with a comment giving the reason from the batch summary. A stopped or crashed batch blocks nothing.
- Logs: every start compresses the logs of finished runs (gzip) and deletes run logs older than 12 months. `runs.jsonl`, `prompts/`, `loop.log`, `egress.log` and the starting run's logs stay.

## 0.33.3

- Fix: a usage limit wait no longer stops the loop at `maxHours`. After the reset the deadline starts again from that moment, so a loop that waited for its window goes on instead of stopping with the backlog unfinished. Failure backoffs still count against the deadline; `maxRuns` and the stop after seven limit waits in a row still cap a loop.

## 0.33.2

- Fix: the close guard arms only once the close has run and GitHub reports the issue closed. A close that failed (`gh issue edit … && gh issue close …` with a missing label) no longer blocks the retry, which left the loop repeating an iteration on an issue that was done. When the guard cannot tell which issue or repo the close is about (`GH_REPO`, `GH_HOST`, `GITHUB_*`, `env`, a repeated or attached `-R`, no or several issue numbers) or the lookup fails, it arms as before.
- Fix: the supervisor no longer aborts the call after a failed close; when that call is the retry, it counts as the close.

## 0.33.1

- Security: a PR from a fork no longer counts as the loop's in the batch summary by its branch name, and its closing keywords no longer hold a theme back as an open PR for the issue.

## 0.33.0

- Batch plan: before every theme choice the harness orders all workable themes anew. Dependencies and the new `labels.priority` label (default `priority`) are hard conditions; then a theme with an open PR, the order a model proposes from the issue texts (`plan.model`, default `sonnet`, its own session with `phase=plan`; `"plan": false` turns it off), what unblocks the most issues, and the lowest number. A label or an issue added while a theme runs decides the next choice. The plan and its reason go to `loop.log` and to the webhook (`plan`, `plan_duvod`).
- Review: only the loop's own PRs are under review: the theme's PR, and a side PR that carries `labels.agent` and only commits with the loop's `commitPrefix`. Before, every PR opened or pushed to during the run was reviewed, fixed and handed over, a human's included.
- Review: the prompt states the review standard (a finding blocks only when the PR caused it, with evidence) and shows the repo's `docs/standard-review.md` and `REVIEW.md` from `mainBranch`. A finding in code the diff does not change is fixed by nobody; the harness files it once as an issue labelled `labels.needsTriage` (default `needs-triage`), with a link to the PR.
- `review.fixRounds` is now `review.maxFixRounds`, default `1` (was `2`). With `2`, the second round runs only for a PR with a blocking finding or a failed check. The old key is still read.
- Security: a PR from a fork is never taken for the loop's by its branch name. The open PRs, the batch PR lookup and the resumed branch are read with `isCrossRepository` and PRs from another repo are left out before any comparison, so a fork's branch named like a theme branch is not reviewed, resumed or given a follow-up.
- Security: text a model wrote is redacted before it leaves the machine: the issues filed for findings outside a diff, the batch plan's reason, and every string of a webhook body before it is signed. Every GitHub App token issued stays redacted, the one before a renewal included. The OTLP header (whole, each header's value and the credential after `Basic`/`Bearer`), the webhook secret, the notify secrets and the App's private key are redacted too. Only an issue by a trusted author, with the finding key as its last line, keeps a finding from being filed again.
- A loop that ends because the remaining themes wait for an unmerged PR sends `needs-human` with the PRs instead of `complete ... backlog empty`; its `batch-summary` carries `ok: false` and `ceka_na_pr`.
- The `notify` command gets only what a human needs on the phone: `run-started` once per loop, one message at the loop's end (`complete` or `stopped`, the reason followed by the batch summary), `limit-wait`, `host-post-stop-failed`, and two new events, `webhook-failed` (a webhook post failed; once per outage) and `supervisor-crashed` (an error ended the supervisor outside its own end). `needs-human` and `run-failed` go to the command only when the webhook did not deliver them (the post failed, or no `webhook` is set). Before, the command got every event. `issue-done`, `issue-blocked`, `run-finished`, `review-*`, `fix-*`, `account-switch`, the `run-started` of later runs and the `complete` and `batch-summary` between themes no longer reach it; the webhook gets every event as before. A notify command that switches on `batch-summary` gets the summary inside the end message instead.
- Config: `notifyEvents` (a list of event names) replaces that selection; the command then gets exactly the listed events as the loop emits them, and the list of all of them restores the earlier behaviour (README -> Notifications). `check` prints the selection.

## 0.32.1

- An issue counts as closed only when it is closed. The supervisor read `gh issue close` in the agent's stream and took the issue for closed, though the stream never shows whether the command worked: after a failed gh or a refusal of the close guard the still open issue got the `closed-by-agent` label and a place in the run's closed list, and the agent's second attempt ended the iteration as "new work after the close". The supervisor now asks GitHub for the issue's state; an issue that is still open is not counted, not labelled, and the iteration goes on.
- `start --review-only`: a clone that cannot be prepared ends the start with a log line and the loop's ordinary end (summary, `hostPostStop`, token revoked) instead of an uncaught error.

## 0.32.0

- `autoCompactWindow` is a size in tokens (default 750000, at least 100000), which is what Claude Code reads the setting as. The harness wrote a percentage (default 25), a value Claude Code does not accept, so the agent compacted at Claude Code's own default. A config that still holds a percentage of 1 to 99 keeps working: it is converted to the size it stood for on a 1M window (`25` becomes `750000`).
- Security: before each git call of its own in the agent's clone (reading a commit message, the branch tip, the fetch for the batch PR) the supervisor puts the clone's git config back to the one it wrote, worktrees kept. A container could write `gpg.program`, a remote's `uploadpack` or an `ext::` url there, and the supervisor's git ran it on the host. Host git calls also run with `log.showSignature=false` and `protocol.ext.allow=never`.
- Security: the GitHub App's installation token is issued for the loop's repo only, instead of every repo of the installation. `githubApp.repositories` (optional, repo names of the same owner) adds repos the agent also needs. A loop whose origin is not a GitHub url does not start as an App. The supervisor revokes the token when the loop ends.
- Security: `harnessUpdates: "latest"` installs a release only when its tag is on the harness repo's default branch, and installs the checked commit instead of the tag. A tag outside the default branch is skipped with a log line.
- Security: the egress proxy tunnels to port 443 only (and to the port of an HTTPS `telemetry.endpoint`); `CONNECT github.com:22` is refused and logged.
- `.gitignore`: the rule `.sandcastle/prompt.*.generated.md` covers the review and fix prompts the harness writes; before, only `prompt.generated.md` was ignored and `prompt.fix.generated.md` showed up as an untracked file. `templates/gitignore` holds the lines a repo adds (README -> Set up a repo, step 1).
- Secrets the loop holds (Claude tokens, the GitHub token, `sandboxSecrets`) are replaced by `[redacted]` in `loop.log` and in the error text of notifications and run records. README no longer says the values are never in argv: sandcastle passes them to `docker run` as `-e` arguments.
- Config: labels and `mainBranch` must be one word of letters, digits and `. _ : / @ + -`, and `commitPrefix` holds no whitespace, quotes, backtick, `$` or backslash. The prompt puts them into shell commands; a label with a space passed the config and then failed every run at the prompt.
- Config: `sandboxEnv` and `telemetry.resourceAttributes` refuse a name only when `TOKEN`, `SECRET`, `PASSWORD` or `KEY` is a whole word of it, so `MAX_THINKING_TOKENS` and `CLAUDE_CODE_MAX_OUTPUT_TOKENS` are accepted.
- Pricing: a context window suffix (`opus[1m]`, `claude-sonnet-4-6[1m]`) is ignored for the price lookup; `claude-opus-4-5` and `claude-sonnet-4-5` are in the table. Before, these models logged `cost=n/a`.
- `sandcastle-loop <name of an object method>` (`constructor`) prints the usage instead of exiting silently.
- Tests no longer call the real `gh`: a supervisor test without an injected `gh` ran `gh issue edit 17 --add-label closed-by-agent` against the repo the tests ran in.
- README: `githubApp` is in the Config table, `keychain.githubToken` is required only without it, a missing telemetry Keychain entry refuses `start` (it said the loop runs without export), the usage line example carries `phase=implement`.
- A PR the loop still commits to is no longer released to the merge pass: findings left after the fix rounds while the theme has issues open (`review.when: "issue"`, or a run that is not the theme's last) keep the PR a draft, the theme goes on and a later review reads it again. Before, the PR was marked ready with half a theme and the loop went on committing to it.
- `review.when: "issue"`: an iteration the harness ended after its close, and the commits of the call that ends a theme with `COMPLETE`, get their review. Before, the theme's last issue could reach a ready PR unreviewed.
- `prompt/review.md` reads the diff against `origin/<mainBranch>` (the local branch of the agent's clone stays at the commit of the first clone), and says the PRs under review may be someone else's.
- The stuck-issue counter follows the issue the iteration commented on or edited; a `gh issue view <N> --json state` of a predecessor is not a pick, and a later comment or edit wins over an earlier view. Before, the first `gh issue view` decided, so `agent-blocked` could land on a closed predecessor.
- Every gh and git call of the supervisor has a time limit (60 s; 10 min for the clone and fetch of the agent's clone) and a 64 MiB output cap. A stalled call no longer stops the heartbeat, `maxHours` and the stop signals, and a backlog over 1 MiB of JSON no longer fails the start.
- `check` and `start` neither reinstall nor update the harness while the loop's session is alive; the running loop read its prompt templates from the new install with the old code in memory.
- The loop stops after the seventh consecutive failure without branch movement, as before; the message said "Sixth".

## 0.31.0

- Without `trustedAuthors`, a private repo trusts the people with write access to it (write, maintain or admin, from a collaborator invite, a team, the organisation's base permission or organisation ownership; read-only and triage users are not trusted), read at start from `GET /repos/{owner}/{repo}/collaborators?affiliation=all`, plus the agent's own login. Before, the default was the repo owner, so in an organisation repo with the loop on a GitHub App the agent saw no human's issue text and blocked the issue as empty. A public or internal repo keeps the owner default, and a configured `trustedAuthors` still replaces the default. When the access list cannot be read (the App lacks Metadata: read), `loop.log` says so and names the permission, and the loop falls back to the owner.

## 0.30.0

- `sandboxSetup` commands run one after another, after `gh auth setup-git`, and stop at the first failure. Sandcastle starts all setup hooks at once, so a command that needs an earlier one (`astro sync` after `npm ci --prefix sites/docs`) failed before the install finished.
- When the launcher cannot list the harness release tags, the log line says why (the last line of git's error output), instead of only that it could not.

## 0.29.0

- The loop can work as a GitHub App instead of a token: `githubApp` (`slug`, `appId`, `installationId`, `privateKeyKeychainService`) replaces `keychain.githubToken`. The launcher reads the App's private key from the Keychain, the supervisor issues the installation token (one hour) and renews it every time less than 20 minutes are left. The supervisor's own gh and git calls use it as `GH_TOKEN`; the agent reads it from a gh config directory (`~/.cache/sandcastle/github-app/<project>`, mounted read-only at `/run/sandcastle-gh` in Docker), so a run longer than an hour keeps a valid token. PRs, commits and comments carry `<slug>[bot]`. Without `githubApp` the loop runs on `keychain.githubToken` as before; the two exclude each other.
- The agent's own login comes from GraphQL `viewer` instead of `GET /user`, which an installation token may not call. An App's login is trusted in every form gh prints it (`app/<slug>`, `<slug>`, `<slug>[bot]`), so the agent reads back its own issue and PR text.

## 0.28.0

- `prompt/core.md`: a code comment carries only a reason the code cannot show (a constraint of an external system, a security assumption, an invariant, a deliberately unintuitive choice); no what-it-does, no names or types, no history or origin of the code and no issue or PR links. `prompt/review.md` reports an added comment that breaks the rule as `minor`.

## 0.27.0

- The agent never changes the agent instruction files: `CLAUDE.md`, `AGENTS.md` (in any directory), the configured `instructionsFile` and anything under `.claude/`, in every phase and with no exception, also when an issue or a review asks for it. A missing or wrong rule goes in the PR body under `Návrh pravidla` for the human to decide. The review never asks for an instruction-file update and treats a change to one as `blocking`; the fix answers such a finding `not fixed` and reverts a change already on the branch. Before, the core allowed an edit when the issue asked for it, and the review could ask for one.
- The agent's Claude Code settings deny what only the human does, for the whole session and in every phase: `gh pr merge`, `gh release`, `git tag <name>`, force pushes and pushes to `mainBranch`. They are `permissions.deny` rules in the settings the harness writes, and the close guard refuses the same commands after reading them the way the shell does: quoted (`git push origin "HEAD:main"`), inside a compound command, a command substitution or `bash -c`; a mention in a quoted commit message, a heredoc body or a comment stays allowed. Before, these were only rules in the prompt.
- `templates/Dockerfile` starts from `node:24-bookworm`, the Node version CI runs on. An existing repo changes the `FROM` line of its `.sandcastle/Dockerfile`; the next `start` rebuilds the image.
- `templates/claude-hooks/`: the shared PostToolUse Biome hook and Stop hook for a repo's `.claude/settings.json` (README -> Set up a repo, step 4). A loop whose prompt runs the gate turns the Stop hook off with `"sandboxEnv": { "CLAUDE_STOP_VERIFY": "off" }`.
- `prompt/core.md` is shorter: rules stated twice are stated once, and rules the close guard or the deny rules enforce are one sentence each.

## 0.26.0

- The loop runs on Linux. Each `keychain.*` service name is a file in `${XDG_CONFIG_HOME:-~/.config}/sandcastle/secrets/<service>` (directory 0700, file 0600), read the way the Keychain is read on macOS; a missing or empty file fails `start` with the commands to add it. The machine is kept awake with `systemd-inhibit` instead of `caffeinate`, and a Docker daemon the user cannot reach names the `docker` group. macOS behaves as before.
- Secret names in `keychain.*` must be plain words (`[A-Za-z0-9._-]`, starting with a letter or digit).

## 0.25.0

- Theme selection knows the predecessor rule the prompt states. A predecessor is an issue named in a dependency phrase (`depends on`, `blocked by`, `waits for`, `závisí na`, `čeká na`) in the issue body, a tracking issue line or the `Blocked by` column of a tracking table; it counts as open while the issue is open or a PR from another branch that closes it is still open. A theme with no workable issue is skipped without a branch push, draft PR or agent run, and the log says what it waits for; its issues stay ready. One module (`src/predecessors.mts`) holds the rule and the prompt takes the phrases from it.
- A batch that ends with no file changed against main closes the draft PR it opened in this start, with a comment giving the reason, and keeps the branch. A batch PR resumed from an earlier start is left alone.
- The `batch-summary` webhook event carries the reason in the new field `duvod`.

## 0.24.0

- The review phase defaults to the Claude Code alias `fable` instead of the pinned `claude-fable-5-1`, so a loop without its own `review` block reviews on the newest Fable. The price table knows the aliases `fable`, `opus`, `sonnet` and `haiku`, so the review and its `opus` fallback still get a cost estimate.
- New config `hostPostStop`: host commands that take down what `hostPreStart` brought up (`supabase stop`, `docker compose down`). They run after the batch summary at every loop end and after `stop` kills the session, once per loop end. A failure is logged with the output tail and notified as `host-post-stop-failed`; the batch's outcome never depends on it.

## 0.23.1

- A batch PR no longer counts as closing an issue that is still open. An agent explaining why it left an issue open wrote `Closes #<n>` in that sentence: the empty PR was marked ready for review, merged, and its commit message closed the unfinished issue. Before marking a PR ready the harness turns the closing keywords of open issues into a plain mention, so such a PR stays a draft, and the prompt forbids them. A PR of the batch handed to the merge pass loses them too; a human's PR the review covered keeps its closing keywords.
- New config `dockerContext` (default `.sandcastle`): the build context of the image. A Dockerfile that copies files from the repo sets `.`; with the fixed context its rebuild failed at every new Claude Code version.

## 0.23.0

- One PR carries one theme. A tracking issue and the issues it lists share the branch `<branchPrefix>/tracking-<n>` and one PR, with no cap on their number; an issue no tracking issue lists gets `<branchPrefix>/issue-<n>` and a PR of its own. The harness chooses the theme, the agent gets only its issue texts, and when a theme ends the loop reviews it, marks its PR ready and goes on with the next theme in the same start. Before, a dated branch took every `ready-for-agent` issue, so one PR mixed unrelated work.
- A follow-up (`Regression of #<PR>`, `Scope cut of #<PR>`) of an open batch PR joins that PR's branch, which holds the code it is about.
- `maxRuns` now counts per theme; `maxHours` still caps the whole start. `complete`, `batch-summary`, `loop-start` and `loop-end` come once per theme, and `session` records carry `branch`.
- Open PRs of dated branches get no new work. A draft PR no theme will touch stays a draft until a human decides.
- A start stops when gh cannot read the issues or PRs, instead of falling back to today's branch, and ends without an agent call when nothing is workable. `--review-only` reviews the newest open batch PR.
- The prompt lists the ready issues with the harness's own query (search without `humanOnly`, `blocked` and `tracking` issues, up to 500 newest), so every issue of the chosen theme is in the agent's lists. Before, the prompt read only the 100 newest and could miss an older theme issue. The lists in the prompt now leave out `humanOnly` and `tracking`-labelled issues too.
- When the issues or PRs cannot be read after a theme, the start stops (`stopped`, loop end `theme done, backlog unreadable`, exit 1) instead of reporting an empty backlog with exit 0.

## 0.22.1

- A batch that ends well marks its PR ready for review also when an earlier start opened the draft and this start resumed it. Before, only a draft opened in the same start was marked ready, so a batch restarted after a failure stayed a draft and the merge pass never took it. A reused PR qualifies only with the agent label; one the agent or a human opened without it keeps its state.

## 0.22.0

- A fix round fixes the class of bug a finding belongs to, not only the
  reported input: it names the broken assumption, covers the other cases
  with a table test checked against an independent source, replaces a
  hand-written heuristic with a parser where one exists, and has a subagent
  without its context look for an input that breaks the fix before pushing.
  Fix rounds that patched one input at a time kept drawing a new finding
  for the next case of the same bug.

## 0.21.1

- The egress proxy no longer exits when a client hangs up on a refused
  CONNECT. One such client (the Supabase CLI's telemetry does it) took the
  proxy down, the agent lost its route to the API mid-run and the run
  failed with `EAI_AGAIN`.

## 0.21.0

- A PR whose blocking or major review findings outlive the last fix round,
  or whose fix round failed, is handed to the merge pass instead of labelled
  `needs-human`: the harness marks it ready for review and comments the
  reason, `left to the merge pass`, with its last review quoted, then leaves
  it alone. The merge pass (the AI queue runner) treats `needs-human` as a
  human's stop, so labelled PRs skipped its own review and fix rounds.
  `labels.needsHuman` stays: a human adds it to stop the merge pass, and the
  batch summary still lists PRs that carry it. The batch summary lists a PR
  handed over by this loop as `left to the merge pass: <reason>`. The notify
  and webhook event keeps its name, `needs-human`; its message now ends in
  `left to the merge pass.` instead of `labelled needs-human.`.

## 0.20.0

- The agent never loads an MCP server, in Docker and in host mode. Every
  phase runs Claude Code with `--strict-mcp-config` and no `--mcp-config`,
  so a repo's committed `.mcp.json`, plugin servers and the account's
  claude.ai connectors are left out. Before, a `.mcp.json` pointing at a
  production service was connected without approval.
- New config `egress.hostPorts` (default `[]`). Docker mode with the fence on:
  the proxy container forwards each listed port as raw TCP to the same port
  on the Docker host, and the agent reaches it as `egress-proxy:<port>`,
  no other host port. For a scratch database from `hostPreStart`:
  `"egress": { "hostPorts": [54322] }` and
  `postgresql://...@egress-proxy:54322/postgres` in `sandboxEnv` instead of
  `host.docker.internal`, which does not resolve on the internal network.
  Ports are validated (1-65535, once each, not the proxy's 3128, fence on);
  `check` prints them.
- `egress-proxy` is in the agent's `NO_PROXY`.

## 0.19.0

- `hostPreStart` commands run with the same throwaway Docker config as the
  image build, without Docker Desktop's credential helper. Under a runner
  (launchd, node as the responsible process) the helper waits on a macOS
  "access data from other apps" dialog that nobody answers, so a
  `supabase start` that had to pull a new image hung forever. The throwaway
  config now links the user's CLI plugins.
- New config `hostPreStartTimeoutSeconds` (default `600`). Each
  `hostPreStart` command runs in its own process group; past the timeout, or
  when the launcher itself is stopped, the whole group is killed and `start`
  stops with the tail of the command's output.

## 0.18.0

- The prompt tells the agent that the repo's instructions file (`CLAUDE.md` or
  the configured `instructionsFile`) is not documentation and is edited only
  when the issue asks for it. `templates/prompt.project.md` no longer lists
  `CLAUDE.md` under Documentation. New prompt placeholder
  `{{INSTRUCTIONS_FILE}}`.

## 0.17.0

- The loop never runs on extra usage and never stops on a Claude limit. The
  supervisor reads Claude Code's `rate_limit_event` from the agent stream: a
  call that bills as extra usage or whose account is out is aborted, the
  account is set aside until its window resets, and the loop goes on on the
  next account (`account-switch`), waiting for the earliest reset only when
  every account is out (`limit-wait`). Implementation, review and fix rounds
  all follow the current account. A monthly spend limit no longer stops the
  loop: it sets the account aside like any limit, until the reset the
  message names. New optional config `switchAccountAt` (percent per
  window, default `{ "fiveHour": 85, "sevenDay": 95 }`, a number sets both):
  an account with a window that full gets no new call. The launcher
  reads every `keychain.claudeTokens` entry (start profile first, then the
  rest in config order); an entry whose token comes back empty is skipped
  with a log line. A rejected token drops that account when another one is
  left. The seven-waits-in-a-row stop stays, counted between finished agent
  calls instead of commits. `check` prints the account order.

- Batch branch `backlog/YYYY-MM-DD` instead of `ralph/backlog-YYYY-MM-DD`.
  The batch branch is now `<branchPrefix>/YYYY-MM-DD` and `branchPrefix`
  defaults to `backlog`; a start resumes only an open PR whose head has that
  form. No compatibility with the old names: an open `ralph/backlog-*` batch
  PR is not resumed, finish or close it before upgrading. Existing repos:
  set `branchPrefix` to `backlog` in `.sandcastle/config.json` or remove it.

- Decision format. A decision the agent leaves to a human (the PR body's
  `Needs from the reviewer`, an issue comment when blocked, a `not fixed`
  finding of a fix round that ends in `needs-human`) is written as a
  decision, not a question: what and why now, options A, B, C with pros, cons
  and consequences, the reversibility of each, a recommendation, and for
  technical decisions first- to third-order consequences instead of
  implementation detail. The format lives once in `prompt/decisions.md` and
  is filled into a new `# Decisions` section of the implementation and the
  fix prompt. Project sections do not restate it.
- No harness pin in a repo. `templates/package.json` names the harness as
  `#semver:*` (the newest release) and `templates/bootstrap.sh` installs
  without writing a lockfile, so a fresh clone starts on the newest release
  and no repo carries a version to bump. A version tag plus a committed
  lockfile remain the way to hold a repo on one version
  (`harnessUpdates: "pin"`). Existing repos: replace the tag with
  `#semver:*`, delete `.sandcastle/package-lock.json` and copy the new
  `bootstrap.sh`.

## 0.16.0

- Loop webhook. New optional config `webhook: { url, secretKeychainService }`:
  every lifecycle event also goes out as a JSON POST to `url`, signed with
  `X-Sandcastle-Signature: sha256=<hex HMAC-SHA256 of the raw body>`, with
  `repo`, `stroj`, `vetev`, `pr_url`, `znacka_behu`, `postup`, `cena_usd`
  and `cas` next to the event (`stopped` goes out as `typ: "stop"`). A
  `heartbeat` goes to the webhook only, every 10 minutes while the loop
  runs. The secret is read from the Keychain inside the tmux command; an
  empty one fails the start. A failing or slow webhook (5 s) is logged and
  never stops the loop. `check` prints the target.
- `SANDCASTLE_RUN_TAG` in the loop's environment goes into every webhook
  event as `znacka_behu`.
- With `webhook` set and a backlog at start, the batch PR opens as a draft
  when the batch starts; without the webhook the agent opens it as before,
  prompt unchanged. A new batch branch starts on origin with one empty
  commit on `mainBranch` (`<commitPrefix>: open batch <branch>`), because
  GitHub refuses a PR without commits; a stale local branch of that name is
  moved to origin's, or, when it holds its own commits, the start leaves
  the PR to the agent. After every finished issue the harness appends
  `Closes #<N>` to the PR body. After a batch that ends well it marks the
  draft it opened ready for review; a stop leaves it a draft. The prompt
  names the PR. Repos whose CI skips drafts get no checks on the batch PR
  until the end. No new config.

## 0.15.0

- Run records for analysis. `.sandcastle/logs/runs.jsonl` gets one JSON
  line per loop start (harness version, models, profile, prompt hash),
  agent session (phase, issue, PRs, usage, cost, duration, subagents,
  commits, Claude Code version, session id), run end and loop end. After
  every session the supervisor copies its transcript and subagent
  transcripts out of Claude Code's own store, which prunes old sessions, to
  `.sandcastle/logs/sessions/<loop>/<name>/`, and every prompt an agent got
  is stored once by content hash in `.sandcastle/logs/prompts/`. Nothing to
  configure; `.sandcastle/logs/` is already gitignored.

## 0.14.0

- Docker mode: the container reaches the outside only through an allowlist
  proxy, on by default. It holds the Claude and GitHub tokens, and so does
  every dependency `npm ci` or the gate runs. The container now sits on an
  internal network, `sandcastle-egress-<project>`, and gets `HTTPS_PROXY` and
  friends pointing at `sandcastle-egress-proxy-<project>`, a proxy container
  run from the project's own image that forwards only to GitHub, the Claude
  API and sign-in hosts, npm, crates.io and the telemetry endpoint. Refusals
  are a `403`, a line in `.sandcastle/logs/egress.log` and a per-run
  `Egress refused: ...` line in `loop.log`. New optional config
  `egress: { enabled, allow }`: a project whose setup or tests call other
  hosts (a database, PyPI) lists them under `egress.allow` before the next
  start, or its gate fails on the network. `check` prints the effective
  allowlist. Host mode is unchanged.
- Docker mode: the container no longer gets the host repo's `.git`.
  Sandcastle mounts the git dir of its repo read-write, so a hook or a
  `core.fsmonitor` the agent wrote there ran on the loop machine at the next
  git call. The agent now works in a clone of its own,
  `.sandcastle/agent-repo/` (`--no-local`, origin = the repo's origin;
  before every run its config is rewritten, its hooks are deleted and its
  worktrees removed, so each run checks the batch branch out afresh from
  origin and uncommitted leftovers of a previous run do not carry over),
  and every git call
  of the launcher, the supervisor and sandcastle on the host runs with
  `core.hooksPath=/dev/null` and `core.fsmonitor=false`. Add
  `.sandcastle/agent-repo/` to the repo's `.gitignore`; the old
  `.sandcastle/worktrees/` can go (`git worktree prune`). The batch branch
  reaches this repo through `git fetch origin`. `check` names the clone,
  `status` reads the branch from it. Host mode is unchanged. No new config.
- Worker, review and fix logs carry the loop start in their name:
  `.sandcastle/logs/<branch>-<YYYYMMDDTHHMMSSZ>-worker-<run>-<call>.log`.
  Run numbers restart at every loop start and sandcastle appends, so a
  restart on the same branch used to mix two starts' sessions in one file.
  Older logs keep their names. No new config.
- Usage counts the whole session. sandcastle's `parseSessionUsage` read
  only the last assistant message, so a 30-minute review logged ~700
  output tokens and $0.14. Usage lines, run totals, notifications and
  `status` now sum every assistant message of the captured session (each
  message once) plus its subagents' transcripts (priced at the iteration's
  model) and fall back to the totals
  of the stream's `result` event when no session was captured. Costs in
  `loop.log` jump accordingly from this release on; older lines keep their
  last-message numbers. No new config.
- Batch summary at every loop end: a new notify event `batch-summary`, sent
  once after `complete` or `stopped`, lists the PRs merged into
  `mainBranch` since the loop started and what waits for a human and on
  what: PRs labelled `needs-human` with the reason, failed checks (from
  `gh pr checks`, or the head commit's GitHub Actions runs when the PAT
  cannot read checks: add *Actions: read* to the PAT; otherwise the summary
  says `checks: unknown`), fix rounds no review confirmed, and the loop's
  own green PRs as `awaiting merge`. One multi-line message, readable on
  the phone; `needs-human` is created when missing. No new config.
- Review fix rounds on the same branch. Blocking and major findings and
  failed checks no longer become issues for the next loop start: the
  reviewer ends with `<fix-prs>N ...</fix-prs>` and the new
  `<promise>FIX_NEEDED</promise>`, the supervisor runs a fix iteration on
  `model` with the new `prompt/fix.md` (context: each PR's last review by a
  trusted author and its checks) on the same branch, and the PRs are
  reviewed again. After the new optional `review.fixRounds` rounds (default
  and maximum `2`; `0` restores the old issue per blocking finding) a PR
  with findings left gets the new `labels.needsHuman` (`needs-human`,
  created when missing) and a comment quoting its last review. Minor
  findings stay in the review. The reviewer reads `gh pr checks` (a failed
  check is blocking) and counts an added suppression (`biome-ignore`,
  `fallow-ignore`, a skipped test, ...) as a major finding unless the PR
  justifies it. New notify events `fix-started`, `fix-finished`,
  `fix-failed`, `needs-human`; usage lines and OTLP attributes carry
  `phase=fix`. `check` reports the fix rounds.
- The review context is the batch's issues only: the reviewer reads the
  issues the PRs under review close (`Closes #N`, `Fixes #N`, `Resolves #N`
  in a PR body or commit message, and every `## Issue #N` section of a PR
  body) instead of the last 20 `closed-by-agent` issues repo-wide, which
  pulled other batches into the context. A repo with its own
  `review.prompt` gets the list through the new `{{REVIEW_ISSUES}}`
  placeholder.
- The review phase covers every PR the run produced, not only the batch
  branch's: open PRs are listed at supervisor start, and a review reads the
  batch PR plus every open PR that is new or whose head moved since then
  (a PR the agent opened from a side branch); after each review phase the
  baseline moves on, so a later phase does not review an untouched PR
  again. The reviewer posts one review per PR; `review-started` names the
  PRs. `--review-only` reads the batch PR. A `<fix-prs>` number the reviewer
  did not review gets no fix round and no label; the fix signal wins over
  an echoed done signal. The review context carries each PR's earlier
  reviews and comments by trusted authors (and the PR body only when a
  trusted author wrote the PR).
- A monthly spend limit ("You've hit your monthly spend limit") counts as a
  limit error in the review: it falls back to `review.fallbackModel` as it
  does on a usage limit. The worker loop stops on it (`stopped`, then the
  batch summary): it resets with the billing period, not in minutes.
- A review or fix round whose work is done no longer reads as failed when
  sandcastle's worktree cleanup fails afterwards (`... is not a working
  tree`, #82): the review counts when every PR under review got a trusted
  review since the phase started, the fix round when it streamed
  `FIX_DONE`. The reviewer and the fix iteration are told to remove only
  their own `/tmp/pr-<PR>` worktree and never run `git worktree prune`.
- The ntfy topic leaves `config.json` (#79): the new optional
  `keychain.notifySecrets` (ENV_NAME -> Keychain service) is read inside the
  tmux command like the tokens and handed to the notify command only, never
  to the agent. The template and this repo's config use
  `"NTFY_TOPIC": "sandcastle.ntfy.topic"` and `ntfy.sh/$NTFY_TOPIC`; `start`
  fails when the entry is empty. `check` lists the names and warns about a
  topic still written in the command. Create the Keychain entry with a new
  topic before the next start and subscribe to it: the old topic is public.
- `sandcastle-loop stop`, Ctrl-C and SIGTERM send `stopped` and the batch
  summary; so does the end of a `--review-only` start.
- Issue text from trusted authors only. The worker prompt carries the open
  `ready-for-agent` issues' bodies and comments itself, under "Issue texts",
  instead of sending the agent to `gh issue view <N> --comments`; tracking
  issue bodies and the review phase's closed issues go through the same
  filter. Only text by the new optional config field `trustedAuthors`
  (default: the repo owner, resolved at start) and by the agent's own login
  is shown, titles included; the rest is counted ("3 comments by other
  users not shown"). Each issue's text is cut at 20 000 characters.
  `check` says who is trusted; the supervisor logs the resolved list and
  stops when none resolves.

## 0.13.1

- `start` and `check` update the harness before giving up on a config they
  cannot load: a field from a newer release no longer stops the loop on the
  older install. With `harnessUpdates: "latest"` the launcher installs the
  newest release and reads the config again there; when nothing newer exists,
  the config error stands.

## 0.13.0

- New config field `harnessUpdates`, default `"latest"`: `start` and `check`
  install the newest harness release tag when it is newer than the running
  version (`npm install --no-save`, the repo's `package.json` and lockfile
  stay unchanged) and restart on it. The pin in `.sandcastle/package.json`
  becomes the floor: a running version older than the pin is still
  reinstalled from the lockfile. `"pin"` keeps the previous behaviour, the
  loop runs exactly the pinned version. `check` says which mode is on.

## 0.12.0

- The worker prompt names the stops an unattended run must not make: a
  summary that names the next step without taking it, an offer to continue,
  a list of options that do not block the work. Status notes go with the
  next action; a turn ends only with a signal.
- The PR body template opens each issue section with `Needs from the
  reviewer` (open decisions, checks only a human can run) and adds
  `Not verified` (what, why, where the agent looked).
- The review prompt gives each closed issue to its own subagent and checks
  its evidence before accepting a finding. Every finding gives the file and
  line, why it is wrong and how to show it fails; a problem that cannot be
  shown failing is not `blocking`. The review ends with a `Could not verify`
  list.

## 0.11.0

- The implementation phase runs on `claude-opus-5-5` by default (was
  `claude-sonnet-5`).
- The review phase is on by default: a config without a `review` key
  reviews on `claude-fable-5-1`, falling back to `opus` on a usage limit,
  after every run. A `review` block of its own replaces the default as a
  whole. `"review": false` turns the review off, which is what a config
  without the key meant before; `check` reports it.

## 0.10.0

- Every iteration line in `loop.log` (and the `issue-done` and
  `review-finished` notifications) ends with `subagents=N`: the subagents the
  iteration spawned, counted from the `Agent` tool calls in its captured
  session, or `-` when the session was not captured. `status` reads older
  lines without the field as before.
- The worker prompt tells the agent to hand work that can run in parallel
  or independently of its context to subagents, started together in one
  message and never in the background. The gate run that decides the
  commit, the commits, the PR and the issue close stay with the main agent.

## 0.9.1

- `start` and `check` rebuild the Docker image without the layer cache when
  the Claude Code inside it is older than the latest published version. A
  newer model can need a newer Claude Code (the CLI refuses it with a 400),
  and the cached install layer never picked up a new release on its own.
  When either version cannot be read (offline), the image stays as it is.

## 0.9.0

- `start` and `check` fast-forward the clone before comparing the pinned
  harness with the installed one, so a pin bump that arrives with the pull
  is installed (`npm ci`) in the same `start`. When the pull brought commits
  but no new pin, the launcher restarts itself so the pulled `config.json`
  applies. A pin bump no longer needs a manual install on the loop machine.

## 0.8.0

- Optional `review.fallbackModel`: when the review model fails on a usage
  limit, the review runs once more on the fallback model on the same
  account (for example Fable, falling back to Opus). Any other failure ends
  the review as before. The review's usage line names the model it ran on.

## 0.7.0

- The review phase runs on the profile `start` was given, as its own
  session without the implementation phase's context. `review.profile` is
  gone: a config that still has it is refused with a message naming the
  field (delete it from `.sandcastle/config.json`). The launcher no longer
  reads a second Claude token, and `check` shows the review on the start
  profile.

## 0.6.0

- Optional `keychain.sandboxSecrets` (`{ "ENV_NAME": "<keychain service>" }`):
  further secrets the agent's tests need, read by the launcher inside the
  tmux command like the two tokens and handed to the agent as environment
  under `ENV_NAME` in both sandbox modes. `check` verifies the entries and
  lists the names; an empty value fails `start` naming the entry. Values
  never appear in `config.json`, argv or the log. Names must be `[A-Z_]+`
  and cannot be the two token names.
- Optional `instructionsFile` config field (default `CLAUDE.md`). With the
  default the prompt keeps saying the file is already in the context; with
  another name (`AGENTS.md`) the grounding section tells the agent to read
  that file once at the start of the iteration, since Claude Code injects
  only `CLAUDE.md`.
- A start continues on the newest `<branchPrefix>-YYYY-MM-DD` branch whose
  PR into `mainBranch` is still open (`gh pr list --state open`), and opens
  today's branch only when no batch PR is open. A restart the next day no
  longer opens a second branch and PR beside the one under review.
  `SANDCASTLE_BRANCH` still pins one and skips the lookup; a failing `gh`
  falls back to today's branch. The supervisor logs `Continuing on <branch>`,
  and `start` and `status` show `(resumed, its PR is open)`.
- Optional `maxHours` config field (`SANDCASTLE_MAX_HOURS` overrides; the
  template sets 12): a wall-clock deadline from the supervisor's start, shown
  in the `run-started` message. The loop stops with `stopped` before a run,
  a limit wait or a backoff that would end past it. `maxRuns` capped
  attempts, not time; with waits and backoffs a loop could run for days.
- The `Run finished:` line and the `run-finished` notification name the
  issues the run closed (`6 commits closing #17, #19`): the closes the
  supervisor saw in the agent's stream, and for an iteration without one,
  the closing keywords in that iteration's commit messages.
- `prompt/core.md` lists the backlog as number, title and labels only; the
  agent reads the body and comments of the issue it picked with
  `gh issue view <N> --comments`. Bodies and comments of every ready issue
  no longer enter every iteration's context. Tracking issues keep their
  bodies, they carry the rules.
- `start` and `check` rebuild the Docker image when `.sandcastle/Dockerfile`
  is newer than the image (`docker image inspect --format {{.Created}}`
  against the file's mtime), not only when the image is missing. The manual
  `docker image rm` after a Dockerfile change goes away.
- `start` and `check` compare the tag pinned in `.sandcastle/package.json`
  with the version of the harness running from `.sandcastle/node_modules`.
  On a mismatch they run `npm ci` there and restart from the fresh install;
  when the lockfile still resolves the old commit they refuse with the
  regenerate command. The manual `npm ci` after a pin bump goes away, and
  `check` prints the harness version. A sha or branch pin is not compared,
  and a harness checkout driving a repo directly is never reinstalled.
- `config.json` refuses unknown keys at every level (`unknown config key:
  maxIteration (known: ...)`), so a typo no longer leaves a default silently
  in force. `keychain.claudeTokens` and `pricing` stay free-form maps. A test
  validates `templates/config.json` against the known-key lists.
- A run failing on authentication (401, invalid or expired token, `not logged
  in`) stops the loop at once with a `stopped` notification instead of
  walking the 5+10+20+40+80+160 minute failure backoff.
- Usage-limit detection reads only the error of a failed run (stderr or the
  final `result` event of the iteration that exited non-zero), never the
  output of a finished run. An issue about rate limiting or a test printing
  429 no longer parks the loop for 30 minutes.

## 0.5.1

- The iteration watcher reads only typed `toolCall` events. Sandcastle emits
  every agent stdout line twice, verbatim as `raw` and then parsed as
  `toolCall`, so the watcher armed itself on the raw line of the
  `gh issue close` call and killed the iteration on that same call's typed
  event -- every iteration that closed its issue was aborted at the close
  instead of ending on `ISSUE_DONE`. Effects in 0.5.0: no usage line and no
  commit count for any such iteration (`Run finished: N iterations, 0
  commits`), the `issue-done` notification never sent, the OTLP iteration
  attributes never closed out, and the close itself raced the kill: the
  comment landed and the issue stayed open, so a later iteration picked it
  again and re-verified it end to end. Prose that mentions the close command
  cannot arm the watcher either; text is read for the completion signal only.

## 0.5.0

- Optional `review` config block (`profile`, `model`, `prompt?`, `when`): a
  second phase that reads the batch on another account and another model,
  after every run (default) or after every issue. The reviewer works from the
  new `prompt/review.md` with the repo's project section, reviews against the
  issues and against the specs, verifies the PR body's claims by running the
  commands it names, posts one PR review with severities, files an issue per
  blocking finding and never edits code. `start --review-only` runs just that
  phase on the current batch branch. Usage lines and OTLP attributes carry
  `phase=implement|review`, and a failed review never fails the loop.
- Labels and conventions the loop metrics are counted from: every PR the agent
  opens carries `labels.agent` (default `agent`), every issue it closes
  carries `labels.closedByAgent` (default `closed-by-agent`, added by the
  agent and by the supervisor as a backstop) and the close comment names the
  PR. A follow-up issue starts its body with `Regression of #<PR>` or
  `Scope cut of #<PR>`. New `docs/metrics.md` defines the metrics those
  conventions enable and the Grafana queries for them.
- Optional `telemetry` config field: the agent exports Claude Code's own
  metrics and events over OTLP to the configured endpoint, with
  `service.name=sandcastle-<project>`, `project`, `run`, `iteration` and
  `profile` as resource attributes. The auth header is read from the Keychain
  inside the tmux command like the tokens and is refused in `config.json`;
  `check` verifies the entry and reports telemetry on or off. A missing
  header turns telemetry off, never the loop.
- `prompt/core.md` states what done means: the numbered items of an issue are
  its done-list and a partial leaves the issue open, the fix touches the code
  location the issue named or the PR says why not, a measurement or test run
  the issue asked for comes with its line in the PR body, and tests wait for a
  signal instead of a fixed sleep. The PR body is now a template (one section
  per issue, evidence lines, what was left out) instead of a fixed one-liner.
- New optional `promptVars` config field with `runtimeTargets`, `lessonsDoc`
  and `evidenceCommands`. Each fills one sentence of the core; a value that is
  not set removes its sentence from the prompt entirely.
- Context budget. The agent's `settings.json` carries `autoCompactWindow`
  (new optional config field, default 25, percentage of the context window
  left when Claude Code compacts); `bashOutputMaxChars` stays at Claude
  Code's default of 30 000 and the harness never raises it. `prompt/core.md`
  no longer tells the agent to read `CLAUDE.md` (Claude Code injects it
  already, so it entered the context twice) and asks it to read a file once,
  run the gate once per issue and send long output to a file.
  `templates/prompt.project.md` gained a "Gate output" section stating the
  contract for gate scripts.
- Hard bounds for an iteration, so one issue per iteration holds without the
  model's cooperation: the supervisor aborts an iteration whose agent starts a
  new tool call after `gh issue close`; the sandbox gets a `PreToolUse` hook
  (`hooks/close-guard.mjs`) that denies edits, commits, pushes and a second
  close once the issue is closed; and an issue two consecutive iterations
  leave open is labelled `labels.blocked` (default `agent-blocked`, new
  optional config field), commented on, announced as the new `issue-blocked`
  notify event and skipped by the prompt's issue list from then on.
- The agent's Claude Code settings are now the harness's in both modes:
  written into the container at every sandbox start, and into
  `.sandcastle/claude-home/` in host mode.
- One issue per iteration. `prompt/core.md` tells the agent to end its turn
  with `<promise>ISSUE_DONE</promise>` once the issue's commit is pushed, its
  PR exists and the issue is closed (or it is blocked and commented on); the
  supervisor takes that as the end of an iteration, not of the backlog, and
  starts the next one with a fresh context on the same branch. `COMPLETE`
  keeps its meaning. A run is up to `maxIterations` issues, so a loop's
  capacity stays `maxIterations x maxRuns`.
- Token usage, duration and an estimated cost per iteration in `loop.log`
  (`Iteration 1/10 issue=#17 duration=18m32s in=... cost=$1.23`), with the run
  totals on the `Run finished:` line. The issue number and the iteration's
  clock come from the captured Claude Code session; an iteration without a
  captured session logs `issue=-`/`duration=-` and still counts its tokens.
- New `notify` event `issue-done` carrying the per-iteration line;
  `run-finished` and `complete` carry the run totals.
- `status` prints the totals of the current loop from `loop.log`; `check`
  prints the price the cost estimate uses.
- Optional `pricing` config field: token prices in USD per million tokens per
  model id, overriding the built-in table (`src/pricing.mts`). Cache writes
  cost 1.25x and cache reads 0.1x the input price unless given explicitly.
  The account is a subscription, so the USD figure is a comparison unit, not
  an invoice.
- `start` and `check` build a missing Docker image themselves (`docker build`
  with the loop user's `AGENT_UID`/`AGENT_GID`, `.sandcastle` as the context)
  instead of printing the command for a human. The build runs with
  `DOCKER_CONFIG` on a throwaway config so Docker Desktop's credential helper
  cannot fail it on a locked login keychain; the base image is public. The
  active Docker context's daemon is passed as `DOCKER_HOST` so the throwaway
  config does not lose it.
- `templates/bootstrap.sh`: the one command a clean clone is driven with
  (`./.sandcastle/bootstrap.sh start`). It finds node the way the launcher
  does (nvm included) and runs `npm ci`/`npm install` when
  `.sandcastle/node_modules` is missing.
- A failing `hostPreStart` command prints the last 30 lines of its output;
  before, its output was inherited and a silenced command failed with no
  visible cause. The output goes to a file, so a chatty command is not
  killed by the 1 MiB pipe limit.
- `bin/sandcastle-loop` no longer exits silently (`set -e` on the nvm lookup)
  on a machine that has neither node on `PATH` nor nvm.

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
