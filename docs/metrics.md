# Loop metrics

Judging the loop over time -- per project and across projects -- means
counting its output without classifying pull requests by hand. GitHub already
holds the pull requests, issues, review comments and CI runs; Grafana has a
GitHub datasource, so these metrics are read live rather than stored. What the
GitHub datasource cannot answer (tokens, cost, iterations) comes from the
OTLP export the loop sends with `telemetry` on (README -> Telemetry).

## What the harness writes down

| Convention | Written by | Where |
|---|---|---|
| `agent` label on every PR the loop opens | the agent (`gh pr create --label agent`) | config `labels.agent` |
| `closed-by-agent` label on every issue the loop closes | the agent, and the supervisor as a backstop | config `labels.closedByAgent` |
| PR number in the issue's close comment | the agent | `prompt/core.md`, workflow step 5 |
| `agent-blocked` label + a comment naming the iterations | the supervisor | config `labels.blocked` |
| `Regression of #<PR>` / `Scope cut of #<PR>` as the first line of a follow-up issue | the agent, and humans filing bugs | `prompt/core.md`, README |
| `run`, `iteration`, `project`, `profile` resource attributes | the supervisor | OTLP, per iteration |
| tokens, duration, cost, subagents per iteration | the supervisor | `.sandcastle/logs/loop.log`, `issue-done` notification |
| one record per loop start, agent session, run end and loop end, with the archived transcript and the prompt hash | the supervisor | `.sandcastle/logs/runs.jsonl`, `sessions/`, `prompts/` (README -> Run records) |

The three labels have to exist in each repo before the loop runs there:

```bash
gh label create agent --color 0e8a16 --description "Opened by the Sandcastle loop"
gh label create closed-by-agent --color 0e8a16 --description "Closed by the Sandcastle loop"
gh label create agent-blocked --color b60205 --description "Two iterations failed to close this; a human has to fix the issue"
```

## Metrics

### Agent PRs merged

GitHub datasource, one query per project, `Search` / `Issues` with:

```
repo:<owner>/<repo> is:pr label:agent is:merged merged:>now-30d
```

The same search without `is:merged` and with `is:closed` gives the rejected
ones; merged / (merged + closed-unmerged) is the acceptance rate, the single
number that says whether the loop's output is usable.

### Follow-up fixes per agent PR, within 14 days

Every follow-up issue starts with `Regression of #<PR>`:

```
repo:<owner>/<repo> is:issue "Regression of #" created:>now-14d
```

Group by the referenced PR (the number after `Regression of #`) and divide by
the count of agent PRs merged in the same window. Above ~1 the loop is
producing work for itself; the Portuni review that started this had 81
follow-up fixes for 18 PRs.

### Scope cuts per batch

```
repo:<owner>/<repo> is:issue "Scope cut of #" created:>now-30d
```

Counted per batch PR, this is how much of an issue's done-list the loop
leaves behind. A scope cut is legitimate (the prompt asks for it instead of a
partial close), so the number to watch is the trend, not the value.

### Issues closed per run

```
repo:<owner>/<repo> is:issue label:closed-by-agent closed:>now-7d
```

Against the OTLP series for the same window:

```promql
count(count by (run) (claude_code_token_usage_total{project="<project>"}))
```

Issues closed divided by runs is how much a run gets through; with one issue
per iteration it should track `iteration` counts closely, and a large gap
means iterations that end without closing anything.

### Cost per closed issue

```promql
sum(increase(claude_code_cost_usage_total{project="<project>"}[7d]))
```

divided by the count of `closed-by-agent` issues closed in the same 7 days.
The account is a subscription, so this is a comparison unit between issues,
models and projects, not an invoice -- the same caveat as the `cost=` field in
`loop.log`.

### Gate reruns per issue

From the events export, `tool_result` events whose tool is `Bash` and whose
command matches the project's gate, grouped by `session.id` (one session is
one iteration):

```promql
sum by (session_id) (increase(claude_code_tool_result_total{project="<project>",tool="Bash"}[7d]))
```

This one is an approximation: the event carries the tool, not the command, so
a project whose gate is its only long Bash command reads it directly, and one
with many Bash calls needs the count of `api_request` events per session as a
proxy for iteration length instead. The prompt asks for one gate run per
issue; a session with many is a context budget problem (README -> Context
budget).

### Subagent use

`subagents=N` on each iteration line of `loop.log` is how many subagents the
iteration spawned. With telemetry on, the same calls reach the events export
as `tool_result` events whose tool is `Agent`:

```promql
sum by (session_id) (increase(claude_code_tool_result_total{project="<project>",tool="Agent"}[7d]))
```

## Dashboards

One dashboard per project, filtered by the `project` resource attribute and
by the repo in the GitHub queries, and one across projects with `project` as
the group-by. Both read the same panels; nothing is stored by the harness
itself, so a dashboard added later still sees the whole history GitHub and
the Grafana Cloud stack hold.
