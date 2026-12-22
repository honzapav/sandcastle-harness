import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { Backlog } from "./batch.mts";
import { type HarnessConfig, normalizeConfig } from "./config.mts";
import { ALL_NOTIFY_EVENTS } from "./notifygate.mts";
import {
  COMPLETE_SIGNAL,
  FIX_DONE_SIGNAL,
  FIX_NEEDED_SIGNAL,
  ISSUE_DONE_SIGNAL,
  PLAN_DONE_SIGNAL,
  REVIEW_DONE_SIGNAL,
} from "./prompt.mts";
import type { Restored } from "./restore.mts";
import { ReviewRecords, type ReviewVerdict } from "./review-record.mts";
import { runPaths } from "./run-dir.mts";
import type { WipResult } from "./run-result.mts";
import { RUNS_LOG_PATH } from "./runlog.mts";
import {
  type AgentRunResult,
  agentLogPath,
  batchOwnCommits,
  installStopSignals,
  runSupervisor,
  runSupervisorReportingCrash,
  type SupervisorDeps,
  surviveClosedOutput,
} from "./supervisor.mts";
import { acquireDirLock } from "./update-lock.mts";
import { worktreeOf } from "./wip.mts";

// The supervisor is exercised with injected deps: a stubbed agent run, a
// throwing exit and an instant sleep. The notify command appends each event
// to a file, so the test asserts the exact event sequence and env.

// Most tests here assert the loop's whole event sequence, so their notify
// command gets every loop event (notifyEvents) instead of the default selection.
const EVERY_LOOP_EVENT = ALL_NOTIFY_EVENTS.filter(
  (event) => event !== "webhook-failed" && event !== "supervisor-crashed",
);

class ExitError extends Error {
  code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

function makeRepoRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "supervisor-"));
  mkdirSync(join(root, ".sandcastle"), { recursive: true });
  writeFileSync(
    join(root, ".sandcastle", "prompt.project.md"),
    "## Project\ntest project section\n",
  );
  return root;
}

function makeConfig(root: string, maxRuns: number) {
  const events = join(root, "events.txt");
  const config = normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns,
    notify: `printf '%s %s %s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_RUN" "$SANDCASTLE_PROJECT" >> ${events}`,
    notifyEvents: EVERY_LOOP_EVENT,
  });
  return { config, events };
}

function runRecords(root: string): Record<string, unknown>[] {
  return readFileSync(join(root, RUNS_LOG_PATH), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

function eventLines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
}

const okResult = (): AgentRunResult => ({
  stdout: "",
  completionSignal: COMPLETE_SIGNAL,
  iterations: [{}],
  commits: [],
});
const incompleteResult = (): AgentRunResult => ({
  stdout: "",
  completionSignal: undefined,
  iterations: [{}],
  commits: [],
});
const issueDoneResult = (): AgentRunResult => ({
  stdout: "",
  completionSignal: ISSUE_DONE_SIGNAL,
  iterations: [{}],
  commits: [],
});

const baseDeps = {
  exit: (code: number): never => {
    throw new ExitError(code);
  },
  sleep: async () => {},
  // Never the real gh: it would label an issue of whatever repo the tests run in.
  gh: () => {},
  openPullRequestHeads: () => [] as string[],
  ghOutput: (args: string[]) =>
    args[0] === "api"
      ? "sandcastle-bot"
      : args.includes("body,labels,headRefName")
        ? '{"body":"","labels":[]}'
        : args.includes("changedFiles")
          ? "1"
          : "honzapav",
  // Docker mode clones the repo; agentrepo.test.mts covers the clone itself.
  prepareAgentRepo: (root: string) => root,
  // Docker mode fences the container behind a proxy; egress.test.mts covers it.
  egress: {
    network: "sandcastle-egress-test",
    ensure: () => {},
    stop: () => {},
    mark: () => 0,
    refusalsSince: () => undefined,
    unreachableHostPorts: async () => [],
  },
  // Never the real docker: a numbered run asks which containers are its own.
  runContainers: async () => [] as string[],
};

process.env.CLAUDE_CODE_OAUTH_TOKEN ??= "test-claude-token";
process.env.GH_TOKEN ??= "test-gh-token";
// The supervisor refuses to start when the main working tree holds the batch
// branch, and it asks the git repo the gate runs in. When the harness runs
// its own loop, that branch is today's batch branch and every test here would
// fail on it, so pin a branch no worktree holds.
process.env.SANDCASTLE_BRANCH = "test/supervisor-batch";
// The tests are run r0 unless one says otherwise (asRun), wherever they run.
for (const name of [
  "SANDCASTLE_RUN_ID",
  "SANDCASTLE_DB_NAME",
  "SANDCASTLE_DB_PORT",
  "SANDCASTLE_PORT_BASE",
])
  delete process.env[name];

test("notifies run-started, run-finished and complete before exiting 0", async () => {
  const root = makeRepoRoot();
  const { config, events } = makeConfig(root, 2);
  await assert.rejects(
    runSupervisor(config, root, { ...baseDeps, runAgent: async () => okResult() }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(eventLines(events), [
    "run-started 1/2 testproj",
    "issue-done 1/2 testproj",
    "run-finished 1/2 testproj",
    "complete 1/2 testproj",
    "batch-summary 1/2 testproj",
  ]);
});

test("notifies stopped when maxRuns is exhausted", async () => {
  const root = makeRepoRoot();
  const { config, events } = makeConfig(root, 1);
  await assert.rejects(
    runSupervisor(config, root, { ...baseDeps, runAgent: async () => incompleteResult() }),
    (e: unknown) => e instanceof ExitError && e.code === 1,
  );
  assert.deepEqual(eventLines(events), [
    "run-started 1/1 testproj",
    "issue-done 1/1 testproj",
    "run-finished 1/1 testproj",
    "stopped 1/1 testproj",
    "batch-summary 1/1 testproj",
  ]);
});

test("notifies run-failed and limit-wait, then continues", async () => {
  const root = makeRepoRoot();
  const { config, events } = makeConfig(root, 3);
  let calls = 0;
  const runAgent = async (): Promise<AgentRunResult> => {
    calls++;
    if (calls === 1) throw new Error("Claude usage limit reached");
    return okResult();
  };
  await assert.rejects(
    runSupervisor(config, root, { ...baseDeps, runAgent }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(eventLines(events), [
    "run-started 1/3 testproj",
    "run-failed 1/3 testproj",
    "limit-wait 1/3 testproj",
    "run-started 2/3 testproj",
    "issue-done 2/3 testproj",
    "run-finished 2/3 testproj",
    "complete 2/3 testproj",
    "batch-summary 2/3 testproj",
  ]);
});

test("an authentication failure stops the loop at once instead of backing off", async () => {
  const root = makeRepoRoot();
  const { config, events } = makeConfig(root, 3);
  const sleeps: number[] = [];
  const runAgent = async (): Promise<AgentRunResult> => {
    throw new Error("claude-code exited with code 1:\nInvalid API key · Please run /login");
  };
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      runAgent,
    }),
    (e: unknown) => e instanceof ExitError && e.code === 1,
  );
  assert.deepEqual(eventLines(events), [
    "run-started 1/3 testproj",
    "run-failed 1/3 testproj",
    "stopped 1/3 testproj",
    "batch-summary 1/3 testproj",
  ]);
  assert.deepEqual(sleeps, []);
});

test("limit wording in the output of a finished run is not a limit", async () => {
  const root = makeRepoRoot();
  const { config, events } = makeConfig(root, 2);
  let calls = 0;
  const runAgent = async (): Promise<AgentRunResult> => {
    calls++;
    // The agent worked on an issue about rate limiting; the run itself finished.
    if (calls === 1)
      return {
        ...incompleteResult(),
        stdout: "Implemented retry on 429 Too Many Requests and rate limit headers.",
      };
    return okResult();
  };
  await assert.rejects(
    runSupervisor(config, root, { ...baseDeps, runAgent }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(eventLines(events), [
    "run-started 1/2 testproj",
    "issue-done 1/2 testproj",
    "run-finished 1/2 testproj",
    "run-started 2/2 testproj",
    "issue-done 2/2 testproj",
    "run-finished 2/2 testproj",
    "complete 2/2 testproj",
    "batch-summary 2/2 testproj",
  ]);
});

test("maxHours stops the loop instead of starting a run past the deadline", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 5,
    maxHours: 2,
    notify: `printf '%s %s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_RUN" >> ${events}`,
    notifyEvents: EVERY_LOOP_EVENT,
  });
  let clock = 0;
  const runAgent = async (): Promise<AgentRunResult> => {
    clock += 1.5 * 3_600_000; // each run takes 90 minutes
    return incompleteResult();
  };
  await assert.rejects(
    runSupervisor(config, root, { ...baseDeps, runAgent, now: () => clock }),
    (e: unknown) => e instanceof ExitError && e.code === 1,
  );
  assert.deepEqual(eventLines(events), [
    "run-started 1/5",
    "issue-done 1/5",
    "run-finished 1/5",
    "run-started 2/5",
    "issue-done 2/5",
    "run-finished 2/5",
    "stopped 3/5",
    "batch-summary 3/5",
  ]);
});

test("maxHours starts again after a limit wait instead of stopping the loop", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 5,
    maxHours: 1,
    notify: `printf '%s %s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_RUN" >> ${events}`,
    notifyEvents: EVERY_LOOP_EVENT,
  });
  const sleeps: number[] = [];
  let clock = 0;
  let calls = 0;
  const runAgent = async (): Promise<AgentRunResult> => {
    clock += 50 * 60_000;
    calls++;
    if (calls === 1) {
      throw new Error("claude-code exited with code 1:\nYou've hit your usage limit, try later");
    }
    return okResult();
  };
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.equal(calls, 2, "the run after the wait starts although the first deadline has passed");
  assert.ok(sleeps.length > 0, "the loop waits for the reset instead of stopping");
  assert.ok(
    !eventLines(events).some((line) => line.startsWith("stopped")),
    eventLines(events).join("\n"),
  );
});

test("maxHours still stops a loop whose clock runs out without a limit wait after the reset", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 5,
    maxHours: 1,
    notify: `printf '%s %s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_RUN" >> ${events}`,
    notifyEvents: EVERY_LOOP_EVENT,
  });
  let clock = 0;
  let calls = 0;
  const runAgent = async (): Promise<AgentRunResult> => {
    clock += 50 * 60_000;
    calls++;
    if (calls === 1) {
      throw new Error("claude-code exited with code 1:\nYou've hit your usage limit, try later");
    }
    return incompleteResult();
  };
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 1,
  );
  assert.equal(
    calls,
    3,
    "two 50-minute runs after the reset: the second ends past the restarted deadline",
  );
  assert.ok(eventLines(events).some((line) => line.startsWith("stopped")));
});

// The file-level pin (see the top) skips the theme choice; these tests are about it.
async function unpinned<T>(body: () => Promise<T>): Promise<T> {
  const pinned = process.env.SANDCASTLE_BRANCH;
  delete process.env.SANDCASTLE_BRANCH;
  try {
    return await body();
  } finally {
    process.env.SANDCASTLE_BRANCH = pinned;
  }
}

function themeConfig(root: string, maxRuns = 3, plan: false | { model: string } = false) {
  const out = join(root, "events.txt");
  const config = normalizeConfig({
    review: false,
    plan,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns,
    notify: `printf '%s %s %s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_RUN" "$SANDCASTLE_BRANCH" >> ${out}`,
    notifyEvents: EVERY_LOOP_EVENT,
  });
  return { config, out };
}

const DRAFT_VIEW = JSON.stringify({
  isDraft: true,
  body: "Closes #1",
  labels: [{ name: "agent" }],
});

/** gh with the given open PRs, each a draft of the loop; everything else answers like baseDeps. */
const ghWithPrs =
  (prs: unknown[], calls: string[][] = []) =>
  (args: string[]): string => {
    calls.push(args);
    const answers: Record<string, string> = {
      "pr list": JSON.stringify(prs),
      "pr view": DRAFT_VIEW,
    };
    return answers[args.slice(0, 2).join(" ")] ?? baseDeps.ghOutput(args);
  };

test("one theme after the other: own branch, own scope, own prompt, own summary", async () => {
  const root = makeRepoRoot();
  const { config, out } = themeConfig(root);
  // #3 and #5 are one theme, #4 stands alone. Closing an issue takes it off the backlog.
  const open = new Set([3, 4, 5]);
  const tracking = [{ number: 20, body: "#3 then #5" }];
  const seen: { branch: string; scope: string; prompt: string }[] = [];
  await unpinned(() =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: ghWithPrs([]),
        backlog: () => ({ ready: [...open].map((number) => ({ number })), tracking }),
        runAgent: async (options) => {
          const strategy = options.branchStrategy as { branch: string };
          seen.push({
            branch: strategy.branch,
            scope: String(options.promptArgs?.SCOPE),
            prompt: readFileSync(String(options.promptFile), "utf8"),
          });
          const issue = strategy.branch.endsWith("issue-4") ? 4 : open.has(3) ? 3 : 5;
          open.delete(issue);
          return issueDoneResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  assert.deepEqual(
    seen.map((s) => s.branch),
    ["backlog/tracking-20", "backlog/tracking-20", "backlog/issue-4"],
  );
  assert.match(seen[0].scope, /#3, #5\. It is defined by tracking issue #20/);
  assert.match(seen[2].scope, /carry one theme: #4\./);
  assert.match(seen[0].prompt, /any\(\[3,5\]\[\]; \. == \$n\)/);
  assert.match(seen[2].prompt, /any\(\[4\]\[\]; \. == \$n\)/);
  const lines = eventLines(out);
  assert.ok(lines.includes("batch-summary 1/3 backlog/tracking-20"), lines.join("\n"));
  assert.ok(lines.includes("run-started 2/4 backlog/issue-4"), lines.join("\n"));
  assert.equal(lines.at(-1), "batch-summary 2/4 backlog/issue-4");
  const records = runRecords(root);
  assert.deepEqual(
    records.filter((r) => r.type === "loop-start").map((r) => r.branch),
    ["backlog/tracking-20", "backlog/issue-4"],
  );
  assert.deepEqual(
    records.filter((r) => r.type === "loop-end").map((r) => r.outcome),
    ["complete, theme done", "complete, backlog empty"],
  );
  assert.deepEqual(
    records.filter((r) => r.type === "session").map((r) => r.branch),
    ["backlog/tracking-20", "backlog/tracking-20", "backlog/issue-4"],
  );
});

test("a theme the agent leaves with blocked issues is not taken again in this start", async () => {
  const root = makeRepoRoot();
  const { config } = themeConfig(root);
  const branches: string[] = [];
  await unpinned(() =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: ghWithPrs([]),
        backlog: () => ({ ready: [{ number: 3 }, { number: 4 }], tracking: [] }),
        runAgent: async (options) => {
          branches.push((options.branchStrategy as { branch: string }).branch);
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  assert.deepEqual(branches, ["backlog/issue-3", "backlog/issue-4"]);
});

// After a theme, gh failing on the issues or on the PRs is no empty backlog:
// themes may be left, so the start stops (exit 1) instead of reporting done.
for (const failing of ["issues", "prs"] as const) {
  test(`after a theme, unreadable ${failing} stop the start instead of an empty backlog`, async () => {
    const root = makeRepoRoot();
    const { config, out } = themeConfig(root);
    const branches: string[] = [];
    const prs = ghWithPrs([]);
    await unpinned(() =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          ghOutput: (args) => {
            if (
              failing === "prs" &&
              branches.length > 0 &&
              args.slice(0, 2).join(" ") === "pr list"
            )
              throw new Error("gh: offline");
            return prs(args);
          },
          backlog: () =>
            failing === "issues" && branches.length > 0
              ? undefined
              : { ready: [{ number: 3 }, { number: 4 }], tracking: [] },
          runAgent: async (options) => {
            branches.push((options.branchStrategy as { branch: string }).branch);
            return okResult();
          },
        }),
        (e: unknown) => e instanceof ExitError && e.code === 1,
      ),
    );
    assert.deepEqual(branches, ["backlog/issue-3"]);
    const lines = eventLines(out);
    assert.ok(lines.includes("stopped 1/3 backlog/issue-3"), lines.join("\n"));
    assert.ok(!lines.some((line) => line.startsWith("complete ")), lines.join("\n"));
    assert.deepEqual(
      runRecords(root)
        .filter((r) => r.type === "loop-end")
        .map((r) => r.outcome),
      ["theme done, backlog unreadable"],
    );
  });
}

test("a theme that gained an issue during the start is taken again", async () => {
  const root = makeRepoRoot();
  const { config } = themeConfig(root);
  const branches: string[] = [];
  let ready: Backlog["ready"] = [{ number: 3 }];
  await unpinned(() =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: ghWithPrs([
          { number: 40, headRefName: "backlog/issue-3", headRefOid: "a", isCrossRepository: false },
        ]),
        backlog: () => ({ ready, tracking: [] }),
        runAgent: async (options) => {
          branches.push((options.branchStrategy as { branch: string }).branch);
          ready = branches.length === 1 ? [{ number: 6, followsPr: 40 }] : [];
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  assert.deepEqual(branches, ["backlog/issue-3", "backlog/issue-3"]);
});

test("each theme gets maxRuns of its own", async () => {
  const root = makeRepoRoot();
  const { config } = themeConfig(root, 1);
  const open = new Set([3, 4, 5]);
  let calls = 0;
  await unpinned(() =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: ghWithPrs([]),
        backlog: () => ({ ready: [...open].map((number) => ({ number })), tracking: [] }),
        runAgent: async () => {
          calls++;
          open.delete([...open][0]);
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  assert.equal(calls, 3);
});

test("a stop leaves the theme: no next theme, a restart resumes it", async () => {
  const root = makeRepoRoot();
  const { config, out } = themeConfig(root, 1);
  await unpinned(() =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: ghWithPrs([
          { number: 40, headRefName: "backlog/issue-4", headRefOid: "a", isCrossRepository: false },
        ]),
        backlog: () => ({ ready: [{ number: 3 }, { number: 4 }], tracking: [] }),
        runAgent: async () => incompleteResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 1,
    ),
  );
  assert.equal(eventLines(out)[0], "run-started 1/1 backlog/issue-4");
  assert.equal(eventLines(out).at(-1), "batch-summary 1/1 backlog/issue-4");
});

test("an open dated PR gets no new work and its draft stays a draft", async () => {
  const root = makeRepoRoot();
  const { config } = themeConfig(root);
  const calls: string[][] = [];
  const branches: string[] = [];
  await unpinned(() =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: ghWithPrs(
          [
            {
              number: 40,
              headRefName: "backlog/2000-01-01",
              headRefOid: "a",
              isCrossRepository: false,
            },
            { number: 41, headRefName: "feature/x", headRefOid: "b", isCrossRepository: false },
          ],
          calls,
        ),
        backlog: () => ({
          ready: branches.length === 0 ? [{ number: 3 }] : [],
          tracking: [],
        }),
        runAgent: async (options) => {
          branches.push((options.branchStrategy as { branch: string }).branch);
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  assert.deepEqual(branches, ["backlog/issue-3"]);
  assert.deepEqual(
    calls.filter((c) => c[0] === "pr" && c[1] === "ready" && c[2] === "40"),
    [],
  );
});

test("an empty backlog runs no agent and ends well", async () => {
  const root = makeRepoRoot();
  const { config, out } = themeConfig(root);
  await unpinned(() =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: ghWithPrs([]),
        backlog: () => ({ ready: [], tracking: [] }),
        runAgent: async () => assert.fail("no agent without a theme"),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  assert.deepEqual(
    eventLines(out).map((line) => line.split(" ")[0]),
    ["complete", "batch-summary"],
  );
});

test("an unreadable backlog stops the start instead of mixing issues on one branch", async () => {
  const root = makeRepoRoot();
  const { config, out } = themeConfig(root);
  await unpinned(() =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: ghWithPrs([]),
        backlog: () => undefined,
        runAgent: async () => assert.fail("no agent without a theme"),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 1,
    ),
  );
  assert.deepEqual(
    eventLines(out).map((line) => line.split(" ")[0]),
    ["stopped", "batch-summary"],
  );
});

test("SANDCASTLE_SCOPE naming an issue keeps the start on that issue", async () => {
  const root = makeRepoRoot();
  const { config } = themeConfig(root);
  const seen: string[] = [];
  process.env.SANDCASTLE_SCOPE = "only issue #5";
  try {
    await unpinned(() =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          ghOutput: ghWithPrs([]),
          backlog: () => ({
            ready: [{ number: 3 }, { number: 4 }, { number: 5 }],
            tracking: [{ number: 20, body: "#4 #5" }],
          }),
          runAgent: async (options) => {
            seen.push(String(options.promptArgs?.SCOPE));
            return okResult();
          },
        }),
        (e: unknown) => e instanceof ExitError && e.code === 0,
      ),
    );
  } finally {
    delete process.env.SANDCASTLE_SCOPE;
  }
  assert.equal(seen.length, 1);
  assert.match(seen[0], /carry one theme: #5\./);
  assert.match(seen[0], /only issue #5$/);
});

test("a pin to a theme's branch works on that theme and stops there", async () => {
  const root = makeRepoRoot();
  const { config } = themeConfig(root);
  const pin = process.env.SANDCASTLE_BRANCH;
  process.env.SANDCASTLE_BRANCH = "backlog/issue-4";
  const branches: string[] = [];
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: ghWithPrs([]),
        backlog: () => ({ ready: [{ number: 3 }, { number: 4 }], tracking: [] }),
        runAgent: async (options) => {
          branches.push((options.branchStrategy as { branch: string }).branch);
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    process.env.SANDCASTLE_BRANCH = pin;
  }
  assert.deepEqual(branches, ["backlog/issue-4"]);
});

test("a pin to a theme whose issue a tracking issue took in fails instead of an empty backlog", async () => {
  const root = makeRepoRoot();
  const { config } = themeConfig(root);
  const pin = process.env.SANDCASTLE_BRANCH;
  process.env.SANDCASTLE_BRANCH = "backlog/issue-4";
  const lines: string[] = [];
  let agentCalls = 0;
  const originalLog = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: ghWithPrs([]),
        backlog: () => ({
          ready: [{ number: 3 }, { number: 4 }],
          tracking: [{ number: 20, body: "#4" }],
        }),
        runAgent: async () => {
          agentCalls++;
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 1,
    );
  } finally {
    console.log = originalLog;
    process.env.SANDCASTLE_BRANCH = pin;
  }
  assert.equal(agentCalls, 0);
  const text = lines.join("\n");
  assert.match(
    text,
    /Theme backlog\/issue-4 is not in the backlog: issue #4 now belongs to theme backlog\/tracking-20/,
  );
  assert.doesNotMatch(text, /backlog empty/);
});

test("with the webhook each theme opens its own draft PR and marks it ready", async () => {
  const root = makeRepoRoot();
  const { config } = webhookConfig(root);
  process.env.SANDCASTLE_WEBHOOK_SECRET = "hook-secret";
  const calls: string[][] = [];
  const posted: Posted[] = [];
  const base = batchGh(calls);
  const open = new Set([3, 4]);
  try {
    await unpinned(() =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          gh: () => {},
          every: () => () => {},
          fetch: captureFetch(posted),
          ghOutput: (args) =>
            args[0] === "pr" && args[1] === "list" && !args.includes("--head") ? "[]" : base(args),
          backlog: () => ({ ready: [...open].map((number) => ({ number })), tracking: [] }),
          commitMessage: () => "",
          runAgent: async () => {
            open.delete([...open][0]);
            return okResult();
          },
        }),
        (e: unknown) => e instanceof ExitError && e.code === 0,
      ),
    );
  } finally {
    delete process.env.SANDCASTLE_WEBHOOK_SECRET;
  }
  const heads = calls
    .filter((c) => c[0] === "pr" && c[1] === "create")
    .map((c) => c[c.indexOf("--head") + 1]);
  assert.deepEqual(heads, ["backlog/issue-3", "backlog/issue-4"]);
  assert.equal(calls.filter((c) => c[0] === "pr" && c[1] === "ready").length, 2);
  const summaries = posted
    .filter((p) => p.body.udalost === "batch-summary")
    .map((p) => [p.body.vetev, p.body.ok]);
  assert.deepEqual(summaries, [
    ["backlog/issue-3", true],
    ["backlog/issue-4", true],
  ]);
});

test("without notify in config the supervisor behaves as before", async () => {
  const root = makeRepoRoot();
  const config = normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
  });
  await assert.rejects(
    runSupervisor(config, root, { ...baseDeps, runAgent: async () => okResult() }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
});

// The default selection (no notifyEvents): what a phone gets from one batch.
function defaultNotifyConfig(root: string, extra: Record<string, unknown> = {}) {
  const messages = join(root, "messages.txt");
  const config = normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 3,
    notify: `printf '%s %s|%s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_RUN" "$SANDCASTLE_MESSAGE" | head -1 >> ${messages}`,
    ...extra,
  });
  return { config, messages };
}

test("one batch sends the notify command exactly its start and its end", async () => {
  const root = makeRepoRoot();
  const { config, messages } = defaultNotifyConfig(root);
  const full = join(root, "full.txt");
  config.notify = `${config.notify}; printf '%s\\n' "$SANDCASTLE_MESSAGE" >> ${full}`;
  let calls = 0;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      // Two runs: the second run's start is no second notification.
      runAgent: async () => (++calls === 1 ? incompleteResult() : okResult()),
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  const lines = eventLines(messages);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^run-started 1\/3\|Run 1\/3 starting/);
  assert.match(lines[1], /^complete 2\/3\|Agent reported COMPLETE/);
  // The end message carries the batch summary.
  assert.match(
    readFileSync(full, "utf8"),
    /\n\nBatch test\/supervisor-batch: complete, backlog empty\./,
  );
});

test("a stopped batch ends with one stopped message, and failed runs stay off the phone only with a webhook", async () => {
  const root = makeRepoRoot();
  const { config, messages } = defaultNotifyConfig(root, { maxRuns: 1 });
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async () => {
        throw new Error("boom");
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 1,
  );
  // No webhook, so nothing else files the failed run where a human sees it.
  assert.deepEqual(
    eventLines(messages).map((line) => line.split("|")[0]),
    ["run-started 1/1", "run-failed 1/1", "stopped 1/1"],
  );
});

test("a crash of the supervisor reaches the notify command and still fails the process", async () => {
  const root = makeRepoRoot();
  const { config, messages } = defaultNotifyConfig(root);
  await assert.rejects(
    runSupervisorReportingCrash(config, root, {
      ...baseDeps,
      runAgent: async () => {
        throw new Error("boom");
      },
      // The backoff after a failed run is outside every handler of the loop.
      sleep: async () => {
        throw new Error("timer broke");
      },
    }),
    /timer broke/,
  );
  assert.deepEqual(eventLines(messages).slice(1), [
    "run-failed 1/3|Run failed: boom",
    "supervisor-crashed 1/3|The supervisor crashed: timer broke",
  ]);
});

test("host mode runs the agent without a container, with a private Claude config dir and no gh auth setup-git", async () => {
  const root = makeRepoRoot();
  const config = normalizeConfig({
    review: false,
    project: "hostproj",
    keychain: { githubToken: "test.github" },
    sandbox: "host",
    maxRuns: 1,
  });
  let seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0] | undefined;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      prepareAgentRepo: () => assert.fail("host mode must not clone"),
      runAgent: async (options) => {
        seen = options;
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.ok(seen);
  const sandbox = seen.sandbox as unknown as { tag: string; env: Record<string, string> };
  assert.equal(sandbox.tag, "none");
  // No container, no clone: the agent works in the host repo.
  assert.equal(seen.cwd, root);
  assert.equal(sandbox.env.CLAUDE_CONFIG_DIR, join(root, ".sandcastle", "claude-home"));
  assert.equal(sandbox.env.GH_TOKEN, process.env.GH_TOKEN);
  assert.ok(existsSync(join(root, ".sandcastle", "claude-home")));
  // Host mode writes the same settings into the private Claude config dir.
  assert.ok(existsSync(join(root, ".sandcastle", "claude-home", "settings.json")));
  assert.ok(existsSync(join(root, ".sandcastle", "claude-home", "close-guard.mjs")));
  const commands = (seen.hooks?.sandbox?.onSandboxReady ?? []).map(
    (h: { command: string }) => h.command,
  );
  assert.deepEqual(commands, []);
});

test("docker mode keeps the container sandbox and gh auth setup-git", async () => {
  const root = makeRepoRoot();
  const config = normalizeConfig({
    review: false,
    project: "dockerproj",
    keychain: { githubToken: "test.github" },
    sandboxSetup: ["npm ci"],
    maxRuns: 1,
  });
  let seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0] | undefined;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async (options) => {
        seen = options;
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.ok(seen);
  const sandbox = seen.sandbox as unknown as { tag: string; env: Record<string, string> };
  assert.notEqual(sandbox.tag, "none");
  assert.equal(sandbox.env.CLAUDE_CONFIG_DIR, undefined);
  const commands = (seen.hooks?.sandbox?.onSandboxReady ?? []).map(
    (h: { command: string }) => h.command,
  );
  // One hook: Sandcastle starts hooks at once, the setup must run in order.
  assert.equal(commands.length, 1);
  assert.match(commands[0], /^\(gh auth setup-git\) && \(mkdir -p \$HOME\/\.claude && /);
  // The container gets the harness's Claude Code settings (the close guard).
  assert.match(commands[0], /\$HOME\/\.claude\/settings\.json/);
  assert.match(commands[0], /\$HOME\/\.claude\/close-guard\.mjs/);
  assert.match(commands[0], / && \(npm ci\)$/);
  assert.ok(!existsSync(join(root, ".sandcastle", "claude-home")));
});

test("docker mode runs the agent in its own clone, host git hardened", async () => {
  const root = makeRepoRoot();
  const { config } = makeConfig(root, 1);
  const clone = join(root, "clone");
  const prepared: string[] = [];
  let seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0] | undefined;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      prepareAgentRepo: (repoRoot, mainBranch) => {
        prepared.push(`${repoRoot} ${mainBranch}`);
        return clone;
      },
      runAgent: async (options) => {
        seen = options;
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(prepared, [`${root} main`]);
  assert.equal(seen?.cwd, clone);
  const count = Number(process.env.GIT_CONFIG_COUNT);
  const pairs = Array.from(
    { length: count },
    (_, i) => `${process.env[`GIT_CONFIG_KEY_${i}`]}=${process.env[`GIT_CONFIG_VALUE_${i}`]}`,
  );
  assert.ok(pairs.includes("core.hooksPath=/dev/null"));
  assert.ok(pairs.includes("core.fsmonitor=false"));
});

test("logs one usage line per iteration and totals the run", async () => {
  const root = makeRepoRoot();
  const messages = join(root, "messages.txt");
  const config = normalizeConfig({
    review: false,
    project: "usageproj",
    keychain: { githubToken: "test.github" },
    model: "claude-sonnet-5",
    maxRuns: 1,
    notify: `printf '%s|%s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_MESSAGE" >> ${messages}`,
    notifyEvents: EVERY_LOOP_EVENT,
  });
  const session = join(root, "session.jsonl");
  writeFileSync(
    session,
    [
      '{"type":"user","timestamp":"2026-09-19T08:00:00.000Z"}',
      '{"type":"assistant","timestamp":"2026-09-19T08:05:00.000Z","message":{"content":[{"type":"tool_use","id":"toolu_1","name":"Agent","input":{}}]}}',
      '{"type":"assistant","timestamp":"2026-09-19T08:10:00.000Z","command":"gh issue close 17"}',
    ].join("\n"),
  );
  const result: AgentRunResult = {
    stdout: "",
    completionSignal: COMPLETE_SIGNAL,
    iterations: [
      {
        sessionFilePath: session,
        usage: {
          inputTokens: 1000,
          cacheCreationInputTokens: 2000,
          cacheReadInputTokens: 3000,
          outputTokens: 4000,
        },
      },
      {
        usage: {
          inputTokens: 1000,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          outputTokens: 0,
        },
      },
    ],
    commits: [{ sha: "abc" }],
  };
  await assert.rejects(
    runSupervisor(config, root, { ...baseDeps, runAgent: async () => result }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  const lines = eventLines(messages);
  assert.equal(lines.filter((l) => l.startsWith("issue-done|")).length, 2);
  assert.equal(
    lines[1],
    "issue-done|Iteration 1/2 phase=implement issue=#17 duration=10m00s in=1000 cacheWrite=2000 cacheRead=3000 out=4000 total=10000 cost=$0.05 subagents=1",
  );
  // No session file: no issue, no clock and no subagent count, but the tokens still count.
  assert.equal(
    lines[2],
    "issue-done|Iteration 2/2 phase=implement issue=- duration=- in=1000 cacheWrite=0 cacheRead=0 out=0 total=1000 cost=$0.00 subagents=-",
  );
  const finished = lines.find((l) => l.startsWith("run-finished|"));
  assert.ok(finished?.includes("2 iterations, 1 commits,"));
  assert.ok(
    finished?.includes("in=2000 cacheWrite=2000 cacheRead=3000 out=4000 total=11000 cost=$0.05"),
  );
  assert.ok(
    lines
      .find((l) => l.startsWith("complete|"))
      ?.startsWith("complete|Agent reported COMPLETE, backlog empty. in=2000"),
  );
});

test("runs.jsonl records the loop, each session with its archived transcript, the run and the loop end", async () => {
  const root = makeRepoRoot();
  const config = normalizeConfig({
    review: false,
    project: "recordproj",
    keychain: { githubToken: "test.github" },
    model: "claude-sonnet-5",
    maxRuns: 1,
  });
  // Claude Code's store: the session and its subagent transcripts beside it.
  const store = mkdtempSync(join(tmpdir(), "claude-projects-"));
  const session = join(store, "sess-1.jsonl");
  writeFileSync(
    session,
    [
      '{"type":"user","version":"2.1.283","timestamp":"2026-09-19T08:00:00.000Z"}',
      '{"type":"assistant","version":"2.1.283","timestamp":"2026-09-19T08:10:00.000Z","command":"gh issue close 17"}',
    ].join("\n"),
  );
  mkdirSync(join(store, "sess-1", "subagents"), { recursive: true });
  writeFileSync(join(store, "sess-1", "subagents", "agent-a.jsonl"), '{"type":"user"}\n');
  const usage = {
    inputTokens: 10,
    cacheCreationInputTokens: 20,
    cacheReadInputTokens: 30,
    outputTokens: 40,
  };
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      now: () => Date.parse("2026-09-19T07:59:00.000Z"),
      runAgent: async () => ({
        stdout: "",
        completionSignal: COMPLETE_SIGNAL,
        iterations: [{ sessionId: "sess-1", sessionFilePath: session, usage }],
        commits: [{ sha: "abc" }],
      }),
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  const records = runRecords(root);
  assert.deepEqual(
    records.map((r) => r.type),
    ["loop-start", "session", "run-end", "loop-end"],
  );
  for (const r of records) {
    assert.equal(r.schema, 1);
    assert.equal(r.loop, "20260919T075900Z");
  }
  const [start, rec, end, loopEnd] = records;
  assert.equal(start.project, "recordproj");
  assert.equal(start.model, "claude-sonnet-5");
  assert.match(String(start.harnessVersion), /^\d+\.\d+\.\d+$/);
  assert.deepEqual(start.trustedAuthors, ["honzapav", "sandcastle-bot"]);
  assert.ok(existsSync(join(root, ".sandcastle/logs/prompts", `${start.prompt}.md`)));
  const dir = ".sandcastle/logs/sessions/20260919T075900Z/worker-1-1";
  assert.equal(rec.phase, "implement");
  assert.equal(rec.run, 1);
  assert.equal(rec.sessionId, "sess-1");
  assert.equal(rec.transcript, `${dir}/sess-1.jsonl`);
  assert.equal(rec.claudeCodeVersion, "2.1.283");
  assert.equal(rec.issue, 17);
  assert.equal(rec.durationMs, 600_000);
  assert.deepEqual(rec.usage, usage);
  assert.deepEqual(rec.commits, ["abc"]);
  assert.equal(rec.completionSignal, COMPLETE_SIGNAL);
  assert.equal(rec.prompt, start.prompt);
  assert.match(String(rec.agentLog), /-20260919T075900Z-worker-1-1\.log$/);
  assert.ok(existsSync(join(root, dir, "sess-1", "subagents", "agent-a.jsonl")));
  assert.equal(end.outcome, "complete");
  assert.equal(end.iterations, 1);
  assert.equal(loopEnd.outcome, "complete, backlog empty");
});

test("ISSUE_DONE starts the next iteration inside the same run, COMPLETE ends the loop", async () => {
  const root = makeRepoRoot();
  const { config, events } = makeConfig(root, 2);
  const budgets: (number | undefined)[] = [];
  let calls = 0;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async (options) => {
        calls++;
        budgets.push(options.maxIterations);
        return calls < 3 ? issueDoneResult() : okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.equal(calls, 3);
  // One run, three iterations of it: the budget shrinks with every issue.
  assert.deepEqual(budgets, [10, 9, 8]);
  assert.deepEqual(eventLines(events), [
    "run-started 1/2 testproj",
    "issue-done 1/2 testproj",
    "issue-done 1/2 testproj",
    "issue-done 1/2 testproj",
    "run-finished 1/2 testproj",
    "complete 1/2 testproj",
    "batch-summary 1/2 testproj",
  ]);
});

test("a run ends when maxIterations issues are done, and the next run starts", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxIterations: 2,
    maxRuns: 2,
    notify: `printf '%s %s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_RUN" >> ${events}`,
    notifyEvents: EVERY_LOOP_EVENT,
  });
  let calls = 0;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async () => {
        calls++;
        return issueDoneResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 1,
  );
  assert.equal(calls, 4);
  assert.deepEqual(
    eventLines(events).filter((l) => !l.startsWith("issue-done")),
    [
      "run-started 1/2",
      "run-finished 1/2",
      "run-started 2/2",
      "run-finished 2/2",
      "stopped 2/2",
      "batch-summary 2/2",
    ],
  );
});

test("both signals are handed to the agent run", async () => {
  const root = makeRepoRoot();
  const config = normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
  });
  let seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0] | undefined;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async (options) => {
        seen = options;
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(seen?.completionSignal, [COMPLETE_SIGNAL, ISSUE_DONE_SIGNAL]);
});

test("agent log names carry the loop start, so a restart on the same branch opens new files", async () => {
  assert.equal(
    agentLogPath("/repo", "backlog/2026-09-26", new Date("2026-09-26T08:15:30.123Z"), "worker-1-1"),
    "/repo/.sandcastle/logs/backlog-2026-09-26-20260926T081530Z-worker-1-1.log",
  );
  const root = makeRepoRoot();
  const config = normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
  });
  const loopStart = async (clock: number): Promise<string[]> => {
    const paths: string[] = [];
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        now: () => clock,
        runAgent: async (options) => {
          paths.push((options.logging as { path: string }).path);
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
    return paths;
  };
  const first = await loopStart(Date.parse("2026-09-26T08:00:00Z"));
  const second = await loopStart(Date.parse("2026-09-26T09:30:00Z"));
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.match(first[0], /-20260926T080000Z-worker-1-1\.log$/);
  assert.match(second[0], /-20260926T093000Z-worker-1-1\.log$/);
});

// The stream callback and the abort signal are sandcastle's; the stub below
// plays the part: it feeds the supervisor's watcher a few events and then
// behaves like an aborted run() (a rejected promise).
function emit(
  options: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0],
  events: { type: "text" | "toolCall"; message?: string; name?: string; formattedArgs?: string }[],
): void {
  const logging = options.logging as { onAgentStreamEvent?: (event: unknown) => void } | undefined;
  for (const event of events)
    logging?.onAgentStreamEvent?.({ ...event, iteration: 1, timestamp: new Date() });
}

test("an agent that keeps working after closing its issue is aborted, and the loop goes on", async () => {
  const root = makeRepoRoot();
  const { config, events } = makeConfig(root, 1);
  let calls = 0;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async (options) => {
        calls++;
        if (calls > 1) return okResult();
        emit(options, [
          { type: "toolCall", name: "Bash", formattedArgs: "gh issue view 17" },
          { type: "toolCall", name: "Bash", formattedArgs: "gh issue close 17 --comment done" },
          { type: "toolCall", name: "Bash", formattedArgs: "gh issue view 19" },
        ]);
        assert.equal(options.signal?.aborted, true);
        throw new Error("The operation was aborted");
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.equal(calls, 2);
  const aborted = runRecords(root).find((r) => r.type === "session" && r.aborted === true);
  assert.equal(aborted?.issue, 17);
  assert.equal(aborted?.closed, true);
  assert.equal(aborted?.transcript, undefined);
  // The abort is an ended iteration, not a failed run.
  assert.deepEqual(eventLines(events), [
    "run-started 1/1 testproj",
    "issue-done 1/1 testproj",
    "run-finished 1/1 testproj",
    "complete 1/1 testproj",
    "batch-summary 1/1 testproj",
  ]);
});

test("a close command that left the issue open is not a close: no abort, no label, not counted", async () => {
  const root = makeRepoRoot();
  const { config } = makeConfig(root, 1);
  const labelled: string[][] = [];
  let aborted: boolean | undefined;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: (args: string[]) => {
        labelled.push(args);
      },
      // GitHub still shows the issue open: gh failed, or the close guard refused the command.
      ghOutput: (args: string[]) =>
        args.slice(0, 3).join(" ") === "issue view 17" && args.includes(".state")
          ? "OPEN\n"
          : baseDeps.ghOutput(args),
      runAgent: async (options) => {
        emit(options, [
          { type: "toolCall", name: "Bash", formattedArgs: "gh issue close 17 --comment done" },
          { type: "toolCall", name: "Bash", formattedArgs: "gh issue close 17 --comment again" },
        ]);
        aborted = options.signal?.aborted;
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError,
  );
  assert.equal(aborted, false);
  assert.deepEqual(
    labelled.filter((args) => args.includes("closed-by-agent")),
    [],
  );
  // Neither a session nor the run record counts #17 as closed.
  for (const record of runRecords(root)) {
    assert.notEqual(record.closed, true);
    if (Array.isArray(record.closed)) assert.deepEqual(record.closed, []);
  }
});

test("a failure that is not our abort is still a failed run", async () => {
  const root = makeRepoRoot();
  const { config, events } = makeConfig(root, 1);
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async () => {
        throw new Error("sandbox died");
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 1,
  );
  assert.deepEqual(eventLines(events), [
    "run-started 1/1 testproj",
    "run-failed 1/1 testproj",
    "stopped 1/1 testproj",
    "batch-summary 1/1 testproj",
  ]);
});

test("an issue two consecutive iterations leave open is labelled and announced", async () => {
  const root = makeRepoRoot();
  const messages = join(root, "messages.txt");
  const config = normalizeConfig({
    review: false,
    project: "stuckproj",
    keychain: { githubToken: "test.github" },
    maxIterations: 3,
    maxRuns: 1,
    notify: `printf '%s|%s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_MESSAGE" >> ${messages}`,
    notifyEvents: EVERY_LOOP_EVENT,
  });
  const ghCalls: string[][] = [];
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: (args) => ghCalls.push(args),
      runAgent: async (options) => {
        emit(options, [
          { type: "toolCall", name: "Bash", formattedArgs: "gh issue view 20 --json body" },
        ]);
        return issueDoneResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 1,
  );
  assert.deepEqual(ghCalls[0], ["issue", "edit", "20", "--add-label", "agent-blocked"]);
  assert.equal(ghCalls[1][0], "issue");
  assert.equal(ghCalls[1][1], "comment");
  assert.equal(ghCalls[1][2], "20");
  assert.match(ghCalls[1][4], /two consecutive iterations|2 consecutive iterations/);
  // Labelled once, at the second iteration; the third starts a fresh count.
  assert.equal(ghCalls.length, 2);
  const blocked = eventLines(messages).filter((l) => l.startsWith("issue-blocked|"));
  assert.equal(blocked.length, 1);
  assert.match(
    blocked[0],
    /Issue #20 left open by 2 consecutive iterations \(run 1\/1 iteration 1, run 1\/1 iteration 2\)/,
  );
});

test("the only issue left in the theme is labelled when the second iteration names no issue", async () => {
  const root = makeRepoRoot();
  const { config } = themeConfig(root, 1);
  const ghCalls: string[][] = [];
  const open = new Set([3]);
  let calls = 0;
  await unpinned(() =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: ghWithPrs([]),
        backlog: () => ({ ready: [...open].map((number) => ({ number })), tracking: [] }),
        gh: (args) => {
          ghCalls.push(args);
          if (args.includes("--add-label") && args.includes("agent-blocked")) open.clear();
        },
        runAgent: async (options) => {
          calls++;
          if (calls === 1)
            emit(options, [
              { type: "toolCall", name: "Bash", formattedArgs: "gh issue comment 3 --body x" },
            ]);
          return issueDoneResult();
        },
      }),
      (e: unknown) => e instanceof ExitError,
    ),
  );
  assert.equal(calls, 2);
  assert.ok(ghCalls.some((c) => c.join(" ") === "issue edit 3 --add-label agent-blocked"));
});

test("sandboxSecrets reach the agent environment under their names and nowhere else", async () => {
  const root = makeRepoRoot();
  const config = normalizeConfig({
    review: false,
    project: "secretproj",
    keychain: { githubToken: "test.github", sandboxSecrets: { TURSO_TOKEN: "skill.turso.token" } },
    maxRuns: 1,
  });
  process.env.SANDCASTLE_SECRET_TURSO_TOKEN = "turso-secret-value";
  let seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0] | undefined;
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        runAgent: async (options) => {
          seen = options;
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    delete process.env.SANDCASTLE_SECRET_TURSO_TOKEN;
  }
  assert.ok(seen);
  const { sandbox, ...rest } = seen;
  assert.equal(
    (sandbox as unknown as { env: Record<string, string> }).env.TURSO_TOKEN,
    "turso-secret-value",
  );
  assert.doesNotMatch(JSON.stringify(rest), /turso-secret-value/);
  assert.doesNotMatch(
    readFileSync(join(root, ".sandcastle", "prompt.generated.md"), "utf8"),
    /turso-secret-value/,
  );
});

test("a sandboxSecrets entry the launcher could not read stops the supervisor before any run", async () => {
  const root = makeRepoRoot();
  const { config, events } = makeConfig(root, 1);
  const withSecret = {
    ...config,
    keychain: { ...config.keychain, sandboxSecrets: { TURSO_TOKEN: "skill.turso.token" } },
  };
  delete process.env.SANDCASTLE_SECRET_TURSO_TOKEN;
  await assert.rejects(
    runSupervisor(withSecret, root, { ...baseDeps, runAgent: async () => okResult() }),
    /sandboxSecrets\.TURSO_TOKEN/,
  );
  assert.deepEqual(eventLines(events), []);
});

test("with telemetry configured the agent gets the OTLP environment, with the header from the launcher", async () => {
  const root = makeRepoRoot();
  const config = normalizeConfig({
    review: false,
    project: "teleproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
    telemetry: { endpoint: "https://otlp.example.net/otlp", headerKeychainService: "otlp.header" },
  });
  process.env.SANDCASTLE_OTLP_HEADER = "Authorization=Basic abc";
  process.env.SANDCASTLE_PROFILE = "tempo";
  let seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0] | undefined;
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        runAgent: async (options) => {
          seen = options;
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    delete process.env.SANDCASTLE_OTLP_HEADER;
    delete process.env.SANDCASTLE_PROFILE;
  }
  assert.ok(seen);
  const env = (seen.sandbox as unknown as { env: Record<string, string> }).env;
  assert.equal(env.CLAUDE_CODE_ENABLE_TELEMETRY, "1");
  assert.equal(env.OTEL_EXPORTER_OTLP_ENDPOINT, "https://otlp.example.net/otlp");
  assert.equal(env.OTEL_EXPORTER_OTLP_HEADERS, "Authorization=Basic abc");
  assert.equal(
    env.OTEL_RESOURCE_ATTRIBUTES,
    "service.name=sandcastle-teleproj,project=teleproj,run=1,iteration=1,profile=tempo,phase=implement",
  );
  // The tokens are still there; telemetry is added, not substituted.
  assert.equal(env.GH_TOKEN, process.env.GH_TOKEN);
});

test("without telemetry the agent environment is untouched", async () => {
  const root = makeRepoRoot();
  const { config } = makeConfig(root, 1);
  let seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0] | undefined;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async (options) => {
        seen = options;
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.ok(seen);
  const env = (seen.sandbox as unknown as { env: Record<string, string> }).env;
  assert.equal(env.CLAUDE_CODE_ENABLE_TELEMETRY, undefined);
  assert.equal(env.OTEL_EXPORTER_OTLP_HEADERS, undefined);
});

test("run-finished names the issues the run closed, from the stream or from the commits", async () => {
  const root = makeRepoRoot();
  const messages = join(root, "messages.txt");
  const config = normalizeConfig({
    review: false,
    project: "closedproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
    notify: `printf '%s|%s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_MESSAGE" >> ${messages}`,
    notifyEvents: EVERY_LOOP_EVENT,
  });
  let calls = 0;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: () => {},
      commitMessage: (sha) =>
        ({ b2: "RALPH: auth fail-fast\n\nCloses #15", c3: "RALPH: docs\n\nRefs #40" })[sha] ?? "",
      runAgent: async (options) => {
        calls++;
        // First iteration: the stream shows the close. Second: no stream
        // event, the commit message says what it closed. Third: nothing.
        if (calls === 1) {
          emit(options, [
            { type: "toolCall", name: "Bash", formattedArgs: "gh issue close 17 --comment done" },
          ]);
          return { ...issueDoneResult(), commits: [{ sha: "a1" }] };
        }
        if (calls === 2) return { ...issueDoneResult(), commits: [{ sha: "b2" }] };
        return { ...okResult(), commits: [{ sha: "c3" }] };
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  const finished = eventLines(messages).find((l) => l.startsWith("run-finished|"));
  assert.match(
    finished ?? "",
    /^run-finished\|Run finished: 3 iterations, 3 commits closing #15, #17, duration=/,
  );
});

test("an issue the agent closed gets the closed-by-agent label from the harness too", async () => {
  const root = makeRepoRoot();
  const { config } = makeConfig(root, 1);
  const ghCalls: string[][] = [];
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: (args) => ghCalls.push(args),
      runAgent: async (options) => {
        emit(options, [
          { type: "toolCall", name: "Bash", formattedArgs: "gh issue close 17 --comment done" },
        ]);
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(ghCalls, [["issue", "edit", "17", "--add-label", "closed-by-agent"]]);
});

test("an iteration that closed nothing labels nothing", async () => {
  const root = makeRepoRoot();
  const { config } = makeConfig(root, 1);
  const ghCalls: string[][] = [];
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: (args) => ghCalls.push(args),
      runAgent: async (options) => {
        emit(options, [{ type: "toolCall", name: "Bash", formattedArgs: "gh issue view 17" }]);
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(ghCalls, []);
});

const reviewConfig = (
  _root: string,
  when: "run" | "issue",
  events: string,
  fallbackModel?: string,
  maxFixRounds?: number,
) =>
  normalizeConfig({
    project: "reviewproj",
    keychain: {
      githubToken: "test.github",
      claudeTokens: { tempo: "s.tempo", osobni: "s.osobni" },
    },
    maxIterations: 2,
    maxRuns: 1,
    review: {
      model: "claude-opus-5",
      when,
      ...(fallbackModel ? { fallbackModel } : {}),
      ...(maxFixRounds === undefined ? {} : { maxFixRounds }),
    },
    notify: `printf '%s|%s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_MESSAGE" >> ${events}`,
    notifyEvents: EVERY_LOOP_EVENT,
  });

test("the review phase runs as its own session on the start token, with its own model, after the run", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events);
  const seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0][] = [];
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async (options) => {
        seen.push(options);
        return options.promptFile?.includes("review")
          ? { stdout: "", completionSignal: REVIEW_DONE_SIGNAL, iterations: [{}], commits: [] }
          : okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.equal(seen.length, 2);
  const review = seen[1];
  assert.match(review.promptFile ?? "", /prompt\.review\.generated\.md$/);
  // The fix signal first: sandcastle takes the first one the output contains.
  assert.deepEqual(review.completionSignal, [FIX_NEEDED_SIGNAL, REVIEW_DONE_SIGNAL]);
  assert.equal(review.maxIterations, 1);
  const env = (review.sandbox as unknown as { env: Record<string, string> }).env;
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, process.env.CLAUDE_CODE_OAUTH_TOKEN);
  const lines = eventLines(events);
  assert.ok(lines.some((l) => l.startsWith("review-started|")));
  assert.ok(lines.some((l) => l.startsWith("review-finished|Iteration 1/1 phase=review")));
  // The review comes after the implementation phase of the run, before the loop ends.
  assert.ok(
    lines.findIndex((l) => l.startsWith("review-started|")) >
      lines.findIndex((l) => l.startsWith("run-finished|")),
  );
});

// What `gh pr view <N> --json labels,commits` says of a side PR (madeByLoop).
const prMadeBy = (labels: string[], commits: string[]) => JSON.stringify({ labels, commits });
const LOOP_PR = prMadeBy(["agent"], ["RALPH: side work", "Merge branch 'main' into side"]);

test("the review covers the loop's own PRs only: nobody else's PR is read, fixed or handed over", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events);
  let branch = "";
  let reviewPrompt = "";
  let fixPrompt = "";
  let listed = 0;
  let reviews = 0;
  const ghCalls: string[][] = [];
  // #3: a human's PR nobody touched. #4: a human's PR pushed to during the
  // run. #9: the batch PR. #12: the agent's own side PR. #13: opened during
  // the run by another agent under the same login and label.
  const views: Record<string, string> = {
    "4": prMadeBy([], ["feat: by a human"]),
    "12": LOOP_PR,
    "13": prMadeBy(["agent"], ["feat(queue): by another agent"]),
  };
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: (args) => void ghCalls.push(args),
      ghOutput: (args) => {
        const call = args.join(" ");
        if (call.startsWith("pr view") && args.includes("labels,commits")) return views[args[2]];
        return call.startsWith("pr list") ? openPrs() : baseDeps.ghOutput(args);
      },
      runAgent: async (options) => {
        const phase = phaseOf(options);
        if (phase === "implement") {
          branch = (options.branchStrategy as { branch: string }).branch;
          return okResult();
        }
        if (phase === "fix") {
          fixPrompt = readFileSync(options.promptFile ?? "", "utf8");
          return fixDone();
        }
        reviewPrompt = readFileSync(options.promptFile ?? "", "utf8");
        // The reviewer names PRs it was never given; they get no fix round.
        return ++reviews === 1 ? fixNeeded("4 9 13") : fixNeeded("4 9 12 13");
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  function openPrs(): string {
    listed += 1;
    const open = [
      { number: 3, headRefName: "feature/human", headRefOid: "h1", isCrossRepository: false },
      {
        number: 4,
        headRefName: "feature/human-pushed",
        headRefOid: listed === 1 ? "p1" : "p2",
        isCrossRepository: false,
      },
    ];
    if (listed > 1) {
      open.push({ number: 9, headRefName: branch, headRefOid: "b1", isCrossRepository: false });
      open.push({
        number: 12,
        headRefName: "agent/side-462",
        headRefOid: "s1",
        isCrossRepository: false,
      });
      open.push({
        number: 13,
        headRefName: "aiq/task-77",
        headRefOid: "q1",
        isCrossRepository: false,
      });
    }
    return JSON.stringify(open);
  }
  assert.match(reviewPrompt, /for pr in 9 12; do gh pr view/);
  assert.ok(
    eventLines(events).some((l) => l.startsWith("review-started|") && l.includes("PRs #9 #12")),
  );
  assert.match(fixPrompt, /for pr in 9; do gh pr view/);
  // Handed to the merge pass after the round: the loop's PRs, never #4 or #13.
  assert.deepEqual(
    ghCalls.filter((c) => c[0] === "pr").map((c) => c.slice(0, 3)),
    [
      ["pr", "ready", "9"],
      ["pr", "comment", "9"],
      ["pr", "ready", "12"],
      ["pr", "comment", "12"],
    ],
  );
});

test("a failed review is a missing opinion, not a failed run", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events);
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async (options) => {
        if (options.promptFile?.includes("review")) throw new Error("reviewer ran out of turns");
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  const lines = eventLines(events);
  assert.ok(
    lines.some((l) => l.startsWith("review-failed|Review failed: reviewer ran out of turns")),
  );
  assert.ok(lines.some((l) => l.startsWith("complete|")));
});

test("the review runs on the account the loop was started with", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events);
  process.env.SANDCASTLE_PROFILE = "tempo";
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        runAgent: async (options) =>
          options.promptFile?.includes("review")
            ? { stdout: "", completionSignal: REVIEW_DONE_SIGNAL, iterations: [{}], commits: [] }
            : okResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    delete process.env.SANDCASTLE_PROFILE;
  }
  assert.ok(
    eventLines(events).some((l) => l.startsWith("review-started|") && l.includes("account=tempo")),
  );
});

test("a usage limit on the review model hands the review to the fallback model", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events, "opus");
  const reviewModels: string[] = [];
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async (options) => {
        if (!options.promptFile?.includes("review")) return okResult();
        const model =
          /--model '([^']+)'/.exec(
            options.agent.buildPrintCommand({ prompt: "", dangerouslySkipPermissions: true })
              .command,
          )?.[1] ?? "";
        reviewModels.push(model);
        if (reviewModels.length === 1)
          throw new Error("You've hit your session limit · resets 11:30pm (UTC)");
        return { stdout: "", completionSignal: REVIEW_DONE_SIGNAL, iterations: [{}], commits: [] };
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.equal(reviewModels.length, 2);
  assert.equal(reviewModels[1], "opus");
  const lines = eventLines(events);
  assert.ok(lines.some((l) => l.includes("hit a usage limit; reviewing on opus instead")));
  assert.ok(lines.some((l) => l.startsWith("review-finished|")));
  assert.ok(!lines.some((l) => l.startsWith("review-failed|")));
});

test("a limit the stream reports on the review model hands the review to the fallback model", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events, "opus");
  const reviewModels: string[] = [];
  const rejected = JSON.stringify({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "rejected",
      resetsAt: Math.floor(Date.now() / 1000) + 6 * 3600,
      rateLimitType: "seven_day_overage_included",
      isUsingOverage: false,
    },
  });
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async (options) => {
        if (!options.promptFile?.includes("review")) return okResult();
        const model =
          /--model '([^']+)'/.exec(
            options.agent.buildPrintCommand({ prompt: "", dangerouslySkipPermissions: true })
              .command,
          )?.[1] ?? "";
        reviewModels.push(model);
        if (reviewModels.length === 1) {
          const logging = options.logging as {
            onAgentStreamEvent?: (e: { type: string; line?: string }) => void;
          };
          logging.onAgentStreamEvent?.({ type: "raw", line: rejected });
          throw new Error("You've hit your Fable limit · resets Dec 23, 11am (UTC)");
        }
        return { stdout: "", completionSignal: REVIEW_DONE_SIGNAL, iterations: [{}], commits: [] };
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(reviewModels.slice(1), ["opus"]);
  const lines = eventLines(events);
  assert.ok(lines.some((l) => l.includes("hit a usage limit; reviewing on opus instead")));
  assert.ok(lines.some((l) => l.startsWith("review-finished|")));
  assert.ok(!lines.some((l) => l.startsWith("limit-wait|")), "no wait for the account's reset");
});

test("a review failure that is not a limit does not fall back", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events, "opus");
  let reviews = 0;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async (options) => {
        if (!options.promptFile?.includes("review")) return okResult();
        reviews++;
        throw new Error("reviewer ran out of turns");
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.equal(reviews, 1);
  assert.ok(
    eventLines(events).some((l) =>
      l.startsWith("review-failed|Review failed: reviewer ran out of turns"),
    ),
  );
});

test("without a fallback model a usage limit waits for the reset and reviews again", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events);
  let reviews = 0;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async (options) => {
        if (!options.promptFile?.includes("review")) return okResult();
        reviews++;
        if (reviews === 1) throw new Error("usage limit reached");
        return { stdout: "", completionSignal: REVIEW_DONE_SIGNAL, iterations: [{}], commits: [] };
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.equal(reviews, 2);
  const lines = eventLines(events);
  assert.ok(lines.some((l) => l.startsWith("limit-wait|")));
  assert.ok(lines.some((l) => l.startsWith("review-finished|")));
  assert.ok(!lines.some((l) => l.startsWith("review-failed|")));
});

test("review.when=issue reviews after every issue", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "issue", events);
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async (options) => {
        if (options.promptFile?.includes("review"))
          return {
            stdout: "",
            completionSignal: REVIEW_DONE_SIGNAL,
            iterations: [{}],
            commits: [],
          };
        return issueDoneResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 1,
  );
  // Two issues in the run (maxIterations), a review after each of them.
  assert.equal(eventLines(events).filter((l) => l.startsWith("review-started|")).length, 2);
});

const fixNeeded = (prs: string, blocking = ""): AgentRunResult => ({
  stdout: `review posted\n<fix-prs>${prs}</fix-prs>\n<blocking-prs>${blocking}</blocking-prs>\n${FIX_NEEDED_SIGNAL}`,
  completionSignal: FIX_NEEDED_SIGNAL,
  iterations: [{}],
  commits: [],
});
const reviewDone = (): AgentRunResult => ({
  stdout: "",
  completionSignal: REVIEW_DONE_SIGNAL,
  iterations: [{}],
  commits: [],
});
const fixDone = (): AgentRunResult => ({
  stdout: "",
  completionSignal: FIX_DONE_SIGNAL,
  iterations: [{}],
  commits: [],
});
const phaseOf = (options: { promptFile?: string }) =>
  options.promptFile?.includes("review")
    ? "review"
    : options.promptFile?.includes("fix")
      ? "fix"
      : "implement";

test("blocking or major findings start a fix round on the same branch, then a new review", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events);
  const seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0][] = [];
  const ghCalls: string[][] = [];
  let fixPrompt = "";
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: (args) => void ghCalls.push(args),
      runAgent: async (options) => {
        seen.push(options);
        const phase = phaseOf(options);
        if (phase === "implement") return okResult();
        if (phase === "fix") {
          fixPrompt = readFileSync(options.promptFile ?? "", "utf8");
          return fixDone();
        }
        return seen.filter((o) => phaseOf(o) === "review").length === 1
          ? fixNeeded("9")
          : reviewDone();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(seen.map(phaseOf), ["implement", "review", "fix", "review"]);
  const fix = seen[2];
  assert.match(fix.promptFile ?? "", /prompt\.fix\.generated\.md$/);
  assert.equal(fix.completionSignal, FIX_DONE_SIGNAL);
  assert.equal(fix.maxIterations, 1);
  assert.deepEqual(fix.branchStrategy, seen[0].branchStrategy);
  assert.match(
    fix.agent.buildPrintCommand({ prompt: "", dangerouslySkipPermissions: true }).command,
    /--model '?opus'?( |$)/,
  );
  // Implementation, review and fix: no phase loads an MCP server.
  for (const call of seen)
    assert.match(
      call.agent.buildPrintCommand({ prompt: "", dangerouslySkipPermissions: true }).command,
      /^claude --strict-mcp-config /,
    );
  assert.match(fixPrompt, /for pr in 9; do gh pr view/);
  assert.match(fixPrompt, /fix round 1 of 1/);
  // The batch summary spans several lines; only each event's first one has the separator.
  const lines = eventLines(events)
    .filter((l) => l.includes("|"))
    .map((l) => l.split("|")[0]);
  assert.deepEqual(lines.slice(lines.indexOf("run-finished")), [
    "run-finished",
    "review-started",
    "review-finished",
    "fix-started",
    "fix-finished",
    "review-started",
    "review-finished",
    "complete",
    "batch-summary",
  ]);
  assert.ok(eventLines(events).some((l) => l.startsWith("fix-finished|Iteration 1/1 phase=fix")));
  assert.deepEqual(ghCalls, []);
  const sessions = runRecords(root).filter((r) => r.type === "session");
  assert.deepEqual(
    sessions.map((r) => [r.phase, r.name, r.iteration]),
    [
      ["implement", "worker-1-1", 1],
      ["review", "review-1", 0],
      ["fix", "fix-1-1", 1],
      ["review", "review-1-after-fix-1", 1],
    ],
  );
  assert.deepEqual(sessions[2].prs, [9]);
  // Each phase's prompt is stored, and the record names it.
  for (const r of sessions)
    assert.ok(existsSync(join(root, ".sandcastle/logs/prompts", `${r.prompt}.md`)));
});

test("findings left after the last fix round hand the PR to the merge pass, ready and unlabelled", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events, undefined, 2);
  const phases: string[] = [];
  const ghCalls: string[][] = [];
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: (args) => void ghCalls.push(args),
      ghOutput: (args) =>
        args[0] === "pr" && args[1] === "view" && args.includes("reviews")
          ? "blocking: src/a.ts:3 still wrong\nminor: naming"
          : baseDeps.ghOutput(args),
      runAgent: async (options) => {
        const phase = phaseOf(options);
        phases.push(phase);
        if (phase === "implement") return okResult();
        return phase === "fix" ? fixDone() : fixNeeded("12 9", "12 9");
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  // Two fix rounds (blocking findings left after the first), a review after each, and no third.
  assert.deepEqual(phases, ["implement", "review", "fix", "review", "fix", "review"]);
  // No label: the merge pass treats needs-human as a human's stop.
  assert.ok(!ghCalls.some((c) => c.includes("--add-label") || c[0] === "label"));
  assert.deepEqual(
    ghCalls.filter((c) => c[1] === "ready"),
    [
      ["pr", "ready", "9"],
      ["pr", "ready", "12"],
    ],
  );
  const comment = ghCalls.find((c) => c[1] === "comment" && c[2] === "9");
  assert.ok(comment);
  assert.match(
    comment[4],
    /after 2 fix rounds; left to the merge pass, the loop leaves this PR alone\./,
  );
  assert.match(comment[4], /> blocking: src\/a\.ts:3 still wrong\n> minor: naming/);
  assert.doesNotMatch(comment[4], /needs-human/);
  // The PR is marked ready before the comment says it is handed over.
  const at = (c: string[]) => ghCalls.indexOf(c);
  assert.ok(
    at(ghCalls.find((c) => c.join(" ") === "pr ready 9") ?? []) < at(comment),
    "ready before comment",
  );
  const lines = eventLines(events);
  assert.ok(
    lines.some(
      (l) => l.startsWith("needs-human|") && l.includes("PRs #9 #12 left to the merge pass."),
    ),
  );
});

test("findings left while the theme has issues open do not release its PR to the merge pass", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "issue", events, undefined, 1);
  const phases: string[] = [];
  const ghCalls: string[][] = [];
  const openPrs = JSON.stringify([
    {
      number: 9,
      headRefName: "test/supervisor-batch",
      headRefOid: "aaa",
      isCrossRepository: false,
    },
  ]);
  let implemented = 0;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: (args) => void ghCalls.push(args),
      ghOutput: (args) =>
        args[0] === "pr" &&
        args[1] === "list" &&
        args.includes("number,headRefName,headRefOid,isCrossRepository")
          ? openPrs
          : baseDeps.ghOutput(args),
      runAgent: async (options) => {
        const phase = phaseOf(options);
        phases.push(phase);
        if (phase === "implement") return ++implemented === 1 ? issueDoneResult() : okResult();
        return phase === "fix" ? fixDone() : fixNeeded("9");
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  // The first issue's review runs out of fix rounds with the theme still open.
  assert.deepEqual(phases, ["implement", "review", "fix", "review", "implement"]);
  assert.ok(!ghCalls.some((c) => c[0] === "pr" && (c[1] === "ready" || c[1] === "comment")));
  assert.ok(!eventLines(events).some((l) => l.startsWith("needs-human|")));
});

test("an iteration aborted after its close gets the review of review.when=issue", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "issue", events);
  const phases: string[] = [];
  let implemented = 0;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: () => {},
      runAgent: async (options) => {
        const phase = phaseOf(options);
        phases.push(phase);
        if (phase === "review") return reviewDone();
        if (++implemented > 1) return okResult();
        emit(options, [
          { type: "toolCall", name: "Bash", formattedArgs: "gh issue close 17 --comment done" },
          { type: "toolCall", name: "Bash", formattedArgs: "gh issue view 19" },
        ]);
        throw new Error("The operation was aborted");
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(phases, ["implement", "review", "implement"]);
});

test("commits of the call that ends the theme with COMPLETE are reviewed with review.when=issue", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "issue", events);
  const phases: string[] = [];
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: () => {},
      commitMessage: () => "feat: last",
      runAgent: async (options) => {
        const phase = phaseOf(options);
        phases.push(phase);
        return phase === "review" ? reviewDone() : { ...okResult(), commits: [{ sha: "abc" }] };
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(phases, ["implement", "review"]);
});

test("the hand-over drops a false close from the batch's PR and leaves a human's PR as it is", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events, undefined, 1);
  const ghCalls: string[][] = [];
  const edits: string[][] = [];
  // #9: the agent's PR naming an issue it left open; #12: a human's PR that
  // closes issue #59 on merge, open until then.
  const views: Record<string, unknown> = {
    "9": { body: "nemá řádek `Closes #60`", labels: [{ name: "agent" }] },
    "12": { body: "Fixes #59", labels: [] },
  };
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: (args) => void ghCalls.push(args),
      ghOutput: (args) => {
        const answers: [string[], () => string][] = [
          [["view", "body,labels,headRefName"], () => JSON.stringify(views[args[2]])],
          [["issue", "view"], () => "OPEN"],
          [["pr", "edit"], () => String(edits.push(args) && "")],
        ];
        const hit = answers.find(([words]) => words.every((w) => args.includes(w)));
        return hit ? hit[1]() : baseDeps.ghOutput(args);
      },
      runAgent: async (options) => {
        const phase = phaseOf(options);
        if (phase === "implement") return okResult();
        return phase === "fix" ? fixDone() : fixNeeded("12 9");
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(edits, [["pr", "edit", "9", "--body", "nemá řádek `issue #60`"]]);
  // Both are handed over; the human's PR keeps its keyword for the merge.
  assert.deepEqual(
    ghCalls.filter((c) => c[1] === "ready"),
    [
      ["pr", "ready", "9"],
      ["pr", "ready", "12"],
    ],
  );
});

test("a PR that cannot be marked ready still gets the hand-off comment", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events, undefined, 1);
  const ghCalls: string[][] = [];
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: (args) => {
        ghCalls.push(args);
        if (args[1] === "ready") throw new Error("HTTP 502");
      },
      runAgent: async (options) => {
        const phase = phaseOf(options);
        if (phase === "implement") return okResult();
        return phase === "fix" ? fixDone() : fixNeeded("9");
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(
    ghCalls.map((c) => c.slice(0, 3)),
    [
      ["pr", "ready", "9"],
      ["pr", "comment", "9"],
    ],
  );
  assert.ok(
    eventLines(events).some(
      (l) => l.startsWith("needs-human|") && l.includes("after 1 fix round;"),
    ),
  );
});

test("a failed fix round hands the PR to the merge pass instead of reviewing again", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events);
  const phases: string[] = [];
  const ghCalls: string[][] = [];
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: (args) => void ghCalls.push(args),
      runAgent: async (options) => {
        const phase = phaseOf(options);
        phases.push(phase);
        if (phase === "implement") return okResult();
        if (phase === "fix") throw new Error("container died");
        return fixNeeded("9");
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(phases, ["implement", "review", "fix"]);
  const lines = eventLines(events);
  assert.ok(lines.some((l) => l.startsWith("fix-failed|Fix round 1 failed: container died")));
  assert.ok(
    lines.some((l) => l.startsWith("needs-human|Fix round 1 failed with review findings open")),
  );
  assert.ok(ghCalls.some((c) => c.join(" ") === "pr ready 9"));
  assert.ok(!ghCalls.some((c) => c.includes("--add-label")));
  const comment = ghCalls.find((c) => c[1] === "comment" && c[2] === "9");
  assert.match(
    comment?.[4] ?? "",
    /^Fix round 1 failed with review findings open; left to the merge pass/,
  );
});

test("the loop ends with one batch summary: what merged, what waits and on what", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events);
  let reviews = 0;
  const ghOutput = (args: string[]): string => {
    const call = args.join(" ");
    if (call.startsWith("pr list --state merged"))
      return JSON.stringify([{ number: 5, title: "fix(x): earlier batch" }]);
    if (call.startsWith("pr list --state open"))
      return JSON.stringify([
        {
          number: 9,
          title: "feat(y): this batch",
          headRefName: "test/supervisor-batch",
          headRefOid: "a",
          isCrossRepository: false,
          labels: [{ name: "agent" }],
        },
        {
          number: 12,
          title: "docs: by a human",
          headRefName: "docs",
          headRefOid: "b",
          isCrossRepository: false,
          labels: [],
        },
      ]);
    if (call.startsWith("pr checks 9"))
      throw Object.assign(new Error("exit 1"), {
        stdout: JSON.stringify([{ name: "test", bucket: "fail" }]),
      });
    return baseDeps.ghOutput(args);
  };
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      ghOutput,
      gh: () => {},
      runAgent: async (options) => {
        const phase = phaseOf(options);
        if (phase === "implement") return okResult();
        if (phase === "fix") return fixDone();
        reviews++;
        if (reviews === 1) return fixNeeded("9");
        throw new Error("container died");
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  const text = readFileSync(events, "utf8");
  assert.equal(text.split("\n").filter((l) => l.startsWith("batch-summary|")).length, 1);
  const summary = text.slice(text.indexOf("batch-summary|"));
  assert.equal(
    summary.trim(),
    [
      "batch-summary|Batch test/supervisor-batch: complete, backlog empty.",
      "Merged (1):",
      "- #5 fix(x): earlier batch",
      "Waiting for you (1):",
      "- #9 feat(y): this batch: failed checks: test; fix round 1/1 not confirmed by a review",
    ].join("\n"),
  );
});

test("maxFixRounds 0 keeps the review single: one signal, no fix round", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events, undefined, 0);
  const seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0][] = [];
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async (options) => {
        seen.push(options);
        return phaseOf(options) === "implement" ? okResult() : reviewDone();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(seen.map(phaseOf), ["implement", "review"]);
  assert.equal(seen[1].completionSignal, REVIEW_DONE_SIGNAL);
});

test("--review-only reviews the batch and exits without implementing", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events);
  process.env.SANDCASTLE_REVIEW_ONLY = "1";
  const seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0][] = [];
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        runAgent: async (options) => {
          seen.push(options);
          return {
            stdout: "",
            completionSignal: REVIEW_DONE_SIGNAL,
            iterations: [{}],
            commits: [],
          };
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    delete process.env.SANDCASTLE_REVIEW_ONLY;
  }
  assert.equal(seen.length, 1);
  assert.match(seen[0].promptFile ?? "", /prompt\.review\.generated\.md$/);
  // The summary spans several lines; only each event's first one has the separator.
  assert.deepEqual(
    eventLines(events)
      .filter((l) => l.includes("|"))
      .map((l) => l.split("|")[0]),
    ["review-started", "review-finished", "batch-summary"],
  );
});

test("the prompts filter issue text to the repo owner and the agent's own login", async () => {
  const root = makeRepoRoot();
  const { config } = makeConfig(root, 1);
  let agentRuns = 0;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      runAgent: async () => {
        agentRuns++;
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.equal(agentRuns, 1);
  const prompt = readFileSync(join(root, ".sandcastle/prompt.generated.md"), "utf8");
  assert.match(prompt, /any\(\["honzapav","sandcastle-bot"\]\[\]; \. == \$l\)/);
});

// gh as a private org repo sees it: `collaborators` is the access list, or
// a throw when the token may not read it.
function privateRepoGh(collaborators: () => string): (args: string[]) => string {
  const answers: [string, () => string][] = [
    ["/collaborators", collaborators],
    ["api graphql", () => "tempo-aiq-agent[bot]"],
    ["repo view --json visibility", () => "PRIVATE"],
    ["repo view --json owner", () => "Tempo-Ventures"],
  ];
  return (args) => {
    const answer = answers.find(([part]) => args.join(" ").includes(part))?.[1];
    return answer ? answer() : baseDeps.ghOutput(args);
  };
}

async function promptAndLog(
  ghOutput: (args: string[]) => string,
): Promise<{ prompt: string; lines: string[] }> {
  const root = makeRepoRoot();
  const { config } = makeConfig(root, 1);
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    await assert.rejects(
      runSupervisor(config, root, { ...baseDeps, ghOutput, runAgent: async () => okResult() }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    console.log = originalLog;
  }
  return { prompt: readFileSync(join(root, ".sandcastle/prompt.generated.md"), "utf8"), lines };
}

test("in a private repo the prompts let through the people with write access, not readers", async () => {
  const user = (login: string, push: boolean) =>
    JSON.stringify({ login, type: "User", permissions: { admin: false, push, pull: true } });
  const { prompt, lines } = await promptAndLog(
    privateRepoGh(() =>
      [user("honzapav", true), user("reader", false), user("honzajelinek", true)].join("\n"),
    ),
  );
  assert.match(
    prompt,
    /any\(\["honzapav","honzajelinek","app\/tempo-aiq-agent","tempo-aiq-agent\[bot\]"\]\[\]; \. == \$l\)/,
  );
  assert.ok(lines.some((l) => l.includes("(everyone with write access to the private repo;")));
});

test("an unreadable access list falls back to the owner and loop.log says why", async () => {
  const { prompt, lines } = await promptAndLog(
    privateRepoGh(() => {
      throw new Error("HTTP 403");
    }),
  );
  assert.match(prompt, /any\(\["tempo-ventures","app\/tempo-aiq-agent",/);
  assert.ok(lines.some((l) => l.includes("access list of the private repo could not be read")));
  assert.ok(lines.some((l) => l.includes("Metadata: read")));
});

test("refuses to start an agent when no trusted issue author resolves", async () => {
  const root = makeRepoRoot();
  const { config } = makeConfig(root, 1);
  let agentRuns = 0;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      ghOutput: () => {
        throw new Error("gh: not logged in");
      },
      runAgent: async () => {
        agentRuns++;
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 1,
  );
  assert.equal(agentRuns, 0);
});

type RunOptions = Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0];

/** Feeds the agent's streamed text to the supervisor, as sandcastle does while the agent runs. */
function stream(options: RunOptions, message: string): void {
  const logging = options.logging as { onAgentStreamEvent?: (event: unknown) => void } | undefined;
  logging?.onAgentStreamEvent?.({ type: "text", message, iteration: 1, timestamp: new Date() });
}

const batchPrList = (prs: { number: number; head: string; oid: string }[]) =>
  JSON.stringify(
    prs.map((pr) => ({
      number: pr.number,
      headRefName: pr.head,
      headRefOid: pr.oid,
      isCrossRepository: false,
    })),
  );

test("a posted review whose worktree cleanup fails counts as finished, not failed", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events, undefined, 0);
  const ghOutput = (args: string[]) => {
    const call = args.join(" ");
    if (call.startsWith("pr list --state open"))
      return batchPrList([{ number: 9, head: "test/supervisor-batch", oid: "a" }]);
    if (call.startsWith("pr view 9 --json reviews"))
      return new Date(Date.now() + 1000).toISOString();
    return baseDeps.ghOutput(args);
  };
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      ghOutput,
      runAgent: async (options) => {
        if (phaseOf(options) === "implement") return okResult();
        stream(options, `Review posted.\n${REVIEW_DONE_SIGNAL}`);
        throw new Error(
          "fatal: '/r/.sandcastle/agent-repo/.sandcastle/worktrees/test-supervisor-batch' is not a working tree",
        );
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  const lines = eventLines(events);
  assert.ok(lines.some((l) => l.startsWith("review-finished|")));
  assert.ok(!lines.some((l) => l.startsWith("review-failed|")));
});

test("a cleanup failure without a posted review is still a failed review", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events, undefined, 0);
  const ghOutput = (args: string[]) => {
    const call = args.join(" ");
    if (call.startsWith("pr list --state open"))
      return batchPrList([{ number: 9, head: "test/supervisor-batch", oid: "a" }]);
    if (call.startsWith("pr view 9 --json reviews")) return "2020-01-01T00:00:00Z";
    return baseDeps.ghOutput(args);
  };
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      ghOutput,
      runAgent: async (options) => {
        if (phaseOf(options) === "implement") return okResult();
        stream(options, REVIEW_DONE_SIGNAL);
        throw new Error("fatal: '/r/wt' is not a working tree");
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.ok(eventLines(events).some((l) => l.startsWith("review-failed|")));
});

test("a fix round whose worktree cleanup fails after FIX_DONE counts", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events);
  const phases: string[] = [];
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: () => {},
      runAgent: async (options) => {
        const phase = phaseOf(options);
        phases.push(phase);
        if (phase === "implement") return okResult();
        if (phase === "fix") {
          stream(options, FIX_DONE_SIGNAL);
          throw new Error("fatal: '/r/wt' is not a working tree");
        }
        return phases.filter((p) => p === "review").length === 1 ? fixNeeded("9") : reviewDone();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(phases, ["implement", "review", "fix", "review"]);
  assert.ok(!eventLines(events).some((l) => l.startsWith("fix-failed|")));
});

test("a PR number the reviewer did not review gets no fix round", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events);
  const ghOutput = (args: string[]) =>
    args.join(" ").startsWith("pr list --state open")
      ? batchPrList([{ number: 9, head: "test/supervisor-batch", oid: "a" }])
      : baseDeps.ghOutput(args);
  let fixPrompt = "";
  let reviews = 0;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      ghOutput,
      gh: () => {},
      runAgent: async (options) => {
        const phase = phaseOf(options);
        if (phase === "implement") return okResult();
        if (phase === "fix") {
          fixPrompt = readFileSync(options.promptFile ?? "", "utf8");
          return fixDone();
        }
        reviews++;
        return reviews === 1 ? fixNeeded("9 9999") : reviewDone();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.match(fixPrompt, /for pr in 9; do gh pr view/);
});

test("a later review phase does not review a side PR again that nobody touched", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "issue", events);
  let listed = 0;
  let issues = 0;
  const ghOutput = (args: string[]) => {
    if (args.join(" ").startsWith("pr view 12 --json labels,commits")) return LOOP_PR;
    if (!args.join(" ").startsWith("pr list --state open")) return baseDeps.ghOutput(args);
    listed++;
    // Start: batch PR only. From the first review phase on: PR 12 opened in
    // run 1, its head unchanged ever since.
    return batchPrList(
      listed === 1
        ? [{ number: 9, head: "test/supervisor-batch", oid: "a" }]
        : [
            // Every issue pushes a commit of its own to the batch PR.
            { number: 9, head: "test/supervisor-batch", oid: `a${issues}` },
            { number: 12, head: "side", oid: "s" },
          ],
    );
  };
  const reviewPrompts: string[] = [];
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      ghOutput,
      runAgent: async (options) => {
        if (phaseOf(options) !== "review") {
          issues++;
          return issueDoneResult();
        }
        reviewPrompts.push(readFileSync(options.promptFile ?? "", "utf8"));
        return reviewDone();
      },
    }),
    (e: unknown) => e instanceof ExitError,
  );
  assert.equal(reviewPrompts.length, 2);
  assert.match(reviewPrompts[0], /for pr in 9 12; do gh pr view/);
  assert.match(reviewPrompts[1], /for pr in 9; do gh pr view/);
});

test("a monthly spend limit waits for the session reset it names instead of stopping", async () => {
  const root = makeRepoRoot();
  const { config, events } = makeConfig(root, 5);
  const sleeps: number[] = [];
  const clock = Date.parse("2026-10-07T18:13:13Z");
  let calls = 0;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      now: () => clock,
      sleep: async (ms) => void sleeps.push(ms),
      runAgent: async () => {
        calls++;
        if (calls === 1)
          throw new Error(
            "claude-code exited with code 1:\nYou've hit your org's monthly spend limit · ask your admin to raise it at https://claude.ai/admin-settings/usage · your session limit resets 8pm (UTC)",
          );
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  // 18:13:13 -> 20:00 UTC plus the 5-minute buffer.
  assert.deepEqual(sleeps, [(106 * 60 + 47 + 5 * 60) * 1000]);
  assert.deepEqual(eventLines(events), [
    "run-started 1/5 testproj",
    "run-failed 1/5 testproj",
    "limit-wait 1/5 testproj",
    "run-started 2/5 testproj",
    "issue-done 2/5 testproj",
    "run-finished 2/5 testproj",
    "complete 2/5 testproj",
    "batch-summary 2/5 testproj",
  ]);
});

test("a stop by signal sends stopped and the batch summary", async () => {
  const root = makeRepoRoot();
  const { config, events } = makeConfig(root, 2);
  let onStop: ((signal: string) => Promise<void>) | undefined;
  let stopExit: unknown;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      onStopSignal: (handler) => {
        onStop = handler;
      },
      runAgent: async () => {
        // In production exit() ends the process inside the handler.
        await onStop?.("SIGHUP").catch((e: unknown) => {
          stopExit = e;
        });
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError,
  );
  assert.ok(stopExit instanceof ExitError && stopExit.code === 143);
  assert.deepEqual(eventLines(events).slice(0, 3), [
    "run-started 1/2 testproj",
    "stopped 1/2 testproj",
    "batch-summary 1/2 testproj",
  ]);
});

test("hostPostStop runs once after the batch summary, whichever way the loop ends", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const mark = join(root, "post-stop.txt");
  const config = normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
    hostPostStop: [`echo "$SANDCASTLE_EVENT" >> ${mark}; echo down >> ${mark}`],
    notify: `printf '%s %s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_RUN" >> ${events}`,
    notifyEvents: EVERY_LOOP_EVENT,
  });
  // COMPLETE ends the loop.
  await assert.rejects(
    runSupervisor(config, root, { ...baseDeps, runAgent: async () => okResult() }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.equal(readFileSync(mark, "utf8"), "\ndown\n");
  assert.deepEqual(eventLines(events).slice(-2), ["complete 1/1", "batch-summary 1/1"]);

  // maxRuns exhausted ends it with stopped; the new loop gets its own run.
  await assert.rejects(
    runSupervisor(config, root, { ...baseDeps, runAgent: async () => incompleteResult() }),
    (e: unknown) => e instanceof ExitError && e.code === 1,
  );
  assert.equal(readFileSync(mark, "utf8"), "\ndown\n\ndown\n");
  assert.deepEqual(eventLines(events).slice(-2), ["stopped 1/1", "batch-summary 1/1"]);
});

test("a failing hostPostStop is notified after the batch summary and changes nothing else", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
    hostPostStop: ["echo no such stack >&2; exit 7"],
    notify: `printf '%s %s %s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_RUN" "$SANDCASTLE_MESSAGE" | head -1 >> ${events}`,
    notifyEvents: EVERY_LOOP_EVENT,
  });
  await assert.rejects(
    runSupervisor(config, root, { ...baseDeps, runAgent: async () => okResult() }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  const lines = eventLines(events);
  assert.match(lines.at(-2) ?? "", /^batch-summary 1\/1 /);
  assert.equal(
    lines.at(-1),
    "host-post-stop-failed 1/1 hostPostStop command failed (exit 7): echo no such stack >&2; exit 7",
  );
  // The loop end stays a good one: the runs ledger says complete.
  assert.equal(runRecords(root).at(-1)?.outcome, "complete, backlog empty");
});

test("a stop by signal runs hostPostStop too, once", async () => {
  const root = makeRepoRoot();
  const mark = join(root, "post-stop.txt");
  const config = normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 2,
    hostPostStop: [`echo down >> ${mark}`],
  });
  let onStop: ((signal: string) => Promise<void>) | undefined;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      onStopSignal: (handler) => {
        onStop = handler;
      },
      runAgent: async () => {
        await onStop?.("SIGTERM").catch(() => {});
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError,
  );
  // The signal handler ran it; the complete that followed in this test found the claim taken.
  assert.equal(readFileSync(mark, "utf8"), "down\n");
});

// A theme end is no loop end: the stack hostPreStart brought up serves the
// next theme too, so hostPostStop runs once, after the last summary of the
// start, whichever way the start ends. #3 and #4 are two themes.
const THEME_3 = "backlog/issue-3";
const THEME_4 = "backlog/issue-4";
const ISSUE_OF_THEME: Record<string, number> = { [THEME_3]: 3, [THEME_4]: 4 };
type ThemeEndRow = {
  name: string;
  /** The theme whose run gets SIGTERM. */
  signalOn?: string;
  /** False: the issues cannot be read after the first theme. */
  readable: boolean;
  result: () => AgentRunResult;
  code: number;
  signalExit?: number;
  branches: string[];
  /** The event that ends the start. */
  endEvent: string;
  /** What follows the first theme's summary. */
  afterFirstSummary: string;
  summaries: number;
};
const THEME_END_ROWS: ThemeEndRow[] = [
  {
    name: "last theme complete",
    readable: true,
    result: issueDoneResult,
    code: 0,
    branches: [THEME_3, THEME_4],
    endEvent: `complete 2/4 ${THEME_4}`,
    afterFirstSummary: `run-started 2/4 ${THEME_4}`,
    summaries: 2,
  },
  {
    name: "signal during the last theme",
    signalOn: THEME_4,
    readable: true,
    result: issueDoneResult,
    // Production exits 143 in the handler (signalExit); the test's exit
    // throws there, so the loop's own code reaches haltIfEnding's exit.
    code: 1,
    signalExit: 143,
    branches: [THEME_3, THEME_4],
    endEvent: `stopped 2/4 ${THEME_4}`,
    afterFirstSummary: `run-started 2/4 ${THEME_4}`,
    summaries: 2,
  },
  // The theme's last issue is done while the end runs: no next theme, no second summary.
  {
    name: "signal during a theme with a next one",
    signalOn: THEME_3,
    readable: true,
    result: issueDoneResult,
    code: 1,
    signalExit: 143,
    branches: [THEME_3],
    endEvent: `stopped 1/3 ${THEME_3}`,
    afterFirstSummary: "host-post-stop",
    summaries: 1,
  },
  // An unreadable backlog cannot tell a theme finished; COMPLETE does.
  {
    name: "backlog unreadable after a theme",
    readable: false,
    result: okResult,
    code: 1,
    branches: [THEME_3],
    endEvent: `stopped 1/3 ${THEME_3}`,
    afterFirstSummary: "host-post-stop",
    summaries: 1,
  },
];

function twoThemeBacklog(open: Set<number>, readable: boolean, started: string[]) {
  return (): Backlog | undefined =>
    readable || started.length === 0
      ? { ready: [...open].map((number) => ({ number })), tracking: [] }
      : undefined;
}

type SignalProbe = { handler?: (signal: string) => Promise<void>; exit?: number };

// The test's exit throws; production exits inside the handler.
async function sendSigterm(probe: SignalProbe): Promise<void> {
  await probe.handler?.("SIGTERM").catch((e: unknown) => {
    probe.exit = (e as ExitError).code;
  });
}

function twoThemeAgent(row: ThemeEndRow, started: string[], open: Set<number>, probe: SignalProbe) {
  return async (options: { branchStrategy?: unknown }): Promise<AgentRunResult> => {
    const branch = (options.branchStrategy as { branch: string }).branch;
    started.push(branch);
    if (row.signalOn === branch) await sendSigterm(probe);
    open.delete(ISSUE_OF_THEME[branch]);
    return row.result();
  };
}

// A signal ends the loop while the agent call it interrupted runs on: the
// call returns into a loop whose end is under way, and no further agent call
// (next iteration, next run) starts on the stack hostPostStop takes down.
const AFTER_SIGNAL_ROWS = [
  { name: "the run ends without COMPLETE", result: incompleteResult },
  { name: "the issue is done with iterations left", result: issueDoneResult },
];
for (const row of AFTER_SIGNAL_ROWS) {
  test(`no agent call starts after a signal: ${row.name}`, async () => {
    const root = makeRepoRoot();
    const { config, events } = makeConfig(root, 3);
    const probe: SignalProbe = {};
    let calls = 0;
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        onStopSignal: (handler) => {
          probe.handler = handler;
        },
        runAgent: async () => {
          calls++;
          await sendSigterm(probe);
          return row.result();
        },
      }),
      (e: unknown) => e instanceof ExitError,
    );
    assert.equal(calls, 1);
    assert.equal(probe.exit, 143);
    const lines = eventLines(events);
    assert.equal(lines.filter((l) => l.startsWith("batch-summary ")).length, 1, lines.join("\n"));
  });
}

for (const row of THEME_END_ROWS) {
  test(`hostPostStop waits for the loop end, not a theme end: ${row.name}`, async () => {
    const root = makeRepoRoot();
    const out = join(root, "events.txt");
    const config = normalizeConfig({
      review: false,
      plan: false,
      project: "testproj",
      keychain: { githubToken: "test.github" },
      maxRuns: 3,
      hostPostStop: [`echo host-post-stop >> ${out}`],
      notify: `printf '%s %s %s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_RUN" "$SANDCASTLE_BRANCH" >> ${out}`,
      notifyEvents: EVERY_LOOP_EVENT,
    });
    const open = new Set([3, 4]);
    const started: string[] = [];
    const probe: SignalProbe = {};
    await unpinned(() =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          onStopSignal: (handler) => {
            probe.handler = handler;
          },
          ghOutput: ghWithPrs([]),
          backlog: twoThemeBacklog(open, row.readable, started),
          runAgent: twoThemeAgent(row, started, open, probe),
        }),
        (e: unknown) => e instanceof ExitError && e.code === row.code,
      ),
    );
    assert.deepEqual(started, row.branches);
    assert.equal(probe.exit, row.signalExit);
    const lines = eventLines(out);
    const all = lines.join("\n");
    assert.ok(lines.includes(row.endEvent), all);
    const first = lines.indexOf(`batch-summary 1/3 ${THEME_3}`);
    assert.ok(first >= 0, all);
    assert.equal(lines[first + 1], row.afterFirstSummary, all);
    assert.equal(lines.filter((l) => l.startsWith("batch-summary ")).length, row.summaries, all);
    // Once, right after the last summary.
    assert.equal(lines.filter((l) => l === "host-post-stop").length, 1, all);
    const cleanup = lines.indexOf("host-post-stop");
    assert.match(String(lines[cleanup - 1]), /^batch-summary /, all);
    assert.ok(!lines.slice(cleanup).some((l) => l.startsWith("batch-summary ")), all);
  });
}

// Every way out of the loop runs hostPostStop: the stack hostPreStart
// brought up is running before the supervisor's first line. One row per way
// out that does not go through the runs: a signal during a --review-only
// start, a stop before the first run, a --review-only start without a review.
type EarlyEndRow = {
  name: string;
  env: Record<string, string>;
  review: boolean;
  signal?: string;
  deps?: Partial<SupervisorDeps>;
  /** The exit code of the signal's own end. */
  signalExit?: number;
  events: string[];
  /** After the signal's own end the test's runAgent returns and logs on; only what came first counts. */
  keep?: number;
};
const REVIEW_ONLY = { SANDCASTLE_REVIEW_ONLY: "1" };
const EARLY_END_ROWS: EarlyEndRow[] = [
  {
    name: "signal during the review of a --review-only start",
    env: REVIEW_ONLY,
    review: true,
    signal: "SIGTERM",
    signalExit: 143,
    events: ["review-started", "stopped", "batch-summary"],
    keep: 3,
  },
  {
    name: "SIGINT during the review of a --review-only start",
    env: REVIEW_ONLY,
    review: true,
    signal: "SIGINT",
    signalExit: 130,
    events: ["review-started", "stopped", "batch-summary"],
    keep: 3,
  },
  {
    name: "--review-only without a review block",
    env: REVIEW_ONLY,
    review: false,
    events: [],
  },
  {
    name: "no trusted issue author",
    env: {},
    review: false,
    deps: {
      ghOutput: () => {
        throw new Error("gh: not logged in");
      },
    },
    events: [],
  },
];

function earlyEndConfig(row: EarlyEndRow, root: string, events: string) {
  return row.review
    ? reviewConfig(root, "run", events)
    : normalizeConfig({
        review: false,
        project: "testproj",
        keychain: { githubToken: "test.github" },
        maxRuns: 1,
        notify: `printf '%s|%s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_MESSAGE" >> ${events}`,
        notifyEvents: EVERY_LOOP_EVENT,
      });
}

function reviewAgent(
  signal: string | undefined,
  probe: { handler?: (signal: string) => Promise<void>; exit?: unknown },
) {
  return async (): Promise<AgentRunResult> => {
    if (signal)
      await probe.handler?.(signal).catch((e: unknown) => {
        probe.exit = e;
      });
    return { stdout: "", completionSignal: REVIEW_DONE_SIGNAL, iterations: [{}], commits: [] };
  };
}

for (const row of EARLY_END_ROWS) {
  test(`hostPostStop runs on a loop end before the runs: ${row.name}`, async () => {
    const root = makeRepoRoot();
    const events = join(root, "events.txt");
    const mark = join(root, "post-stop.txt");
    const config = { ...earlyEndConfig(row, root, events), hostPostStop: [`echo down >> ${mark}`] };
    const probe: { handler?: (signal: string) => Promise<void>; exit?: unknown } = {};
    Object.assign(process.env, row.env);
    try {
      await assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          ...row.deps,
          onStopSignal: (handler) => {
            probe.handler = handler;
          },
          runAgent: reviewAgent(row.signal, probe),
        }),
        (e: unknown) => e instanceof ExitError,
      );
    } finally {
      delete process.env.SANDCASTLE_REVIEW_ONLY;
    }
    assert.ok(row.signal === undefined || probe.exit instanceof ExitError, row.name);
    assert.equal((probe.exit as ExitError | undefined)?.code, row.signalExit);
    assert.equal(readFileSync(mark, "utf8"), "down\n");
    assert.deepEqual(
      eventLines(events)
        .filter((l) => l.includes("|"))
        .map((l) => l.split("|")[0])
        .slice(0, row.keep),
      row.events,
    );
  });
}

test("the signal handler is in place before the supervisor's first setup step", async () => {
  const root = makeRepoRoot();
  const { config } = makeConfig(root, 1);
  const order: string[] = [];
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      openPullRequestHeads: () => {
        order.push("setup");
        return [];
      },
      ghOutput: (args) => {
        order.push("setup");
        return baseDeps.ghOutput(args);
      },
      onStopSignal: () => {
        order.push("signal handler");
      },
      runAgent: async () => okResult(),
    }),
    (e: unknown) => e instanceof ExitError,
  );
  assert.equal(order[0], "signal handler");
});

test("a signal during the loop's own end waits for its hostPostStop and sends no second summary", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const mark = join(root, "post-stop.txt");
  const config = normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
    hostPostStop: [`echo up >> ${mark}`, `sleep 2; echo down >> ${mark}`],
    notify: `printf '%s %s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_RUN" >> ${events}`,
    notifyEvents: EVERY_LOOP_EVENT,
  });
  let onStop: ((signal: string) => Promise<void>) | undefined;
  let signalled: Promise<unknown> | undefined;
  const sendSighup = (): Promise<unknown> =>
    (onStop?.("SIGHUP") ?? Promise.resolve()).then(
      () => undefined,
      (e: unknown) => ({ exit: e, mark: readFileSync(mark, "utf8") }),
    );
  // The signal arrives while the first hostPostStop command has run and the second is running.
  const poll = setInterval(() => {
    if (!signalled && existsSync(mark)) signalled = sendSighup();
  }, 10);
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        onStopSignal: (handler) => {
          onStop = handler;
        },
        runAgent: async () => okResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    clearInterval(poll);
  }
  const stopped = (await signalled) as { exit: unknown; mark: string } | undefined;
  assert.ok(stopped, "the signal arrived during hostPostStop");
  assert.ok(stopped.exit instanceof ExitError && stopped.exit.code === 143);
  // The handler exited only after the second command had finished.
  assert.equal(stopped.mark, "up\ndown\n");
  assert.equal(readFileSync(mark, "utf8"), "up\ndown\n");
  assert.deepEqual(
    eventLines(events).filter((l) => l.startsWith("batch-summary") || l.startsWith("stopped")),
    ["batch-summary 1/1"],
  );
});

// The supervisor's stop signals in a process of their own: the loop end
// writes five log lines and marks the end. "installed" is the supervisor's
// installStopSignals; "once" the former wiring (process.once, no guard), the
// reason for it. The reader of the output can be closed first, as `tee`
// is by the same Ctrl-C or SIGHUP.
const STOP_SIGNALS_SCRIPT = `
import { installStopSignals } from ${JSON.stringify(pathToFileURL(resolve("src/supervisor.mts")).href)};
import { writeFileSync } from "node:fs";
let ending;
const handler = async () => {
  ending ??= (async () => {
    for (let i = 0; i < 5; i++) {
      console.log("line", i);
      await new Promise((r) => setTimeout(r, 100));
    }
    writeFileSync(process.argv[3], "end reached");
  })();
  await ending;
  process.exit(0);
};
if (process.argv[2] === "installed") installStopSignals(handler);
else for (const s of ["SIGHUP", "SIGINT", "SIGTERM"]) process.once(s, handler);
console.log("ready");
setInterval(() => {}, 1000);
`;

type StopRow = {
  wiring: "installed" | "once";
  signals: NodeJS.Signals[];
  closeReader: boolean;
  endReached: boolean;
};

function stopWithSignals(row: StopRow): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), "sandcastle-stop-signals-"));
  const script = join(dir, "loop.mts");
  const mark = join(dir, "end");
  writeFileSync(script, STOP_SIGNALS_SCRIPT);
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [script, row.wiring, mark], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const guard = setTimeout(() => child.kill("SIGKILL"), 10_000);
    child.stdout.once("data", () => {
      if (row.closeReader) child.stdout.destroy();
      // The second signal lands while the end is still writing.
      for (const [i, signal] of row.signals.entries())
        setTimeout(() => child.kill(signal), 150 * i);
    });
    child.once("exit", () => {
      clearTimeout(guard);
      resolveRun(existsSync(mark));
    });
  });
}

// A real SIGTERM to this process during the loop end's hostPostStop: the
// test's listener stands in for the supervisor's, which owns the signal and
// waits. The command must run on; with the launcher's signal policy it would
// be killed with its group.
test("a real SIGTERM during the loop end's hostPostStop lets the command finish", async () => {
  const root = makeRepoRoot();
  const mark = join(root, "post-stop.txt");
  const config = normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
    hostPostStop: [`echo up >> ${mark}`, `sleep 1; echo down >> ${mark}`],
  });
  // Other tests' supervisors left their real listeners in this process;
  // only the stand-in may hear this signal.
  const others = process.listeners("SIGTERM");
  process.removeAllListeners("SIGTERM");
  const owner = (): void => {};
  process.on("SIGTERM", owner);
  let sent = false;
  const poll = setInterval(() => {
    if (sent || !existsSync(mark)) return;
    sent = true;
    process.kill(process.pid, "SIGTERM");
  }, 10);
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        onStopSignal: () => {},
        runAgent: async () => okResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    clearInterval(poll);
    process.off("SIGTERM", owner);
    for (const listener of others) process.on("SIGTERM", listener);
  }
  assert.ok(sent, "the signal went out during hostPostStop");
  assert.equal(readFileSync(mark, "utf8"), "up\ndown\n");
});

test("installStopSignals listens to SIGHUP, SIGINT and SIGTERM", () => {
  const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
  const before = signals.map((signal) => process.listeners(signal));
  installStopSignals(async () => {});
  const added = signals.map((signal, i) =>
    process.listeners(signal).filter((listener) => !before[i].includes(listener)),
  );
  for (const [i, signal] of signals.entries())
    for (const listener of added[i]) process.off(signal, listener);
  assert.deepEqual(
    added.map((listeners) => listeners.length),
    [1, 1, 1],
  );
});

test("the loop end outlives a closed output and a repeated signal", async () => {
  const rows: StopRow[] = [
    { wiring: "installed", signals: ["SIGHUP"], closeReader: true, endReached: true },
    { wiring: "installed", signals: ["SIGINT", "SIGINT"], closeReader: true, endReached: true },
    { wiring: "installed", signals: ["SIGTERM", "SIGTERM"], closeReader: false, endReached: true },
    { wiring: "installed", signals: ["SIGHUP", "SIGHUP"], closeReader: false, endReached: true },
    // The former wiring: Node's own behaviour, the reasons for the change.
    { wiring: "once", signals: ["SIGHUP"], closeReader: true, endReached: false },
    { wiring: "once", signals: ["SIGINT", "SIGINT"], closeReader: false, endReached: false },
  ];
  for (const row of rows)
    assert.equal(
      await stopWithSignals(row),
      row.endReached,
      `${row.wiring} ${row.signals.join("+")}${row.closeReader ? " reader closed" : ""}`,
    );
});

test("a closed output is survived; any other write error still ends the loop", () => {
  const rows: { code: string; survives: boolean }[] = [
    { code: "EPIPE", survives: true },
    { code: "ERR_STREAM_DESTROYED", survives: true },
    { code: "ENOSPC", survives: false },
  ];
  for (const row of rows) {
    const stream = new PassThrough();
    surviveClosedOutput(stream);
    const raise = () =>
      stream.emit("error", Object.assign(new Error(row.code), { code: row.code }));
    if (row.survives) assert.doesNotThrow(raise, row.code);
    else assert.throws(raise, { code: row.code });
  }
});

test("docker mode starts the egress proxy before every agent run and logs what it refused", async () => {
  const root = makeRepoRoot();
  const { config } = makeConfig(root, 2);
  const order: string[] = [];
  let seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0] | undefined;
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        egress: {
          network: "sandcastle-egress-testproj",
          ensure: () => order.push("ensure"),
          stop: () => {},
          mark: () => 7,
          refusalsSince: (offset) => `Egress refused: example.com:443 (1) since ${offset}.`,
          unreachableHostPorts: async () => [],
        },
        runAgent: async (options) => {
          order.push("run");
          seen = options;
          return order.length > 2 ? okResult() : incompleteResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    console.log = originalLog;
  }
  assert.deepEqual(order, ["ensure", "run", "ensure", "run"]);
  assert.equal(
    lines.filter((line) => line.includes("Egress refused: example.com:443 (1) since 7.")).length,
    2,
  );
  const sandbox = seen?.sandbox as unknown as { env: Record<string, string> };
  assert.equal(sandbox.env.HTTPS_PROXY, "http://egress-proxy:3128");
  assert.equal(sandbox.env.NODE_USE_ENV_PROXY, "1");
});

test("egress off leaves the container on Docker's default network, without a proxy", async () => {
  const root = makeRepoRoot();
  const config = normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
    egress: { enabled: false },
  });
  let seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0] | undefined;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      egress: {
        network: "unused",
        ensure: () => assert.fail("egress is off"),
        stop: () => {},
        mark: () => 0,
        refusalsSince: () => undefined,
        unreachableHostPorts: async () => [],
      },
      runAgent: async (options) => {
        seen = options;
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  const sandbox = seen?.sandbox as unknown as { env: Record<string, string> };
  assert.equal(sandbox.env.HTTPS_PROXY, undefined);
});

// The loop webhook and the batch PR: gh answers from a table, fetch is
// captured, the heartbeat timer is driven by hand.

const HOOK_URL = "https://hook.test/hooks/loop";

const BATCH_GH_ANSWERS: [string, string][] = [
  ["api graphql", "sandcastle-bot"],
  ["repo view --json owner", "honzapav"],
  ["repo view --json nameWithOwner", "honzapav/portuni"],
  ["issue list", "7"],
  ["pr list --head", "[]"],
  ["api repos/{owner}/{repo}/git/matching-refs", ""],
  ["api repos/{owner}/{repo}/git/ref/heads/main", "mainsha"],
  ["api repos/{owner}/{repo}/git/commits/", "treesha"],
  ["api -X POST repos/{owner}/{repo}/git/commits", "emptysha"],
  ["api -X POST", "{}"],
  ["pr create", "https://github.com/honzapav/portuni/pull/9"],
  ["pr view 9 --json body --jq", "Autonomous implementation"],
  ["pr view 9 --json changedFiles", "1"],
  [
    "pr view 9 --json isDraft,body",
    '{"isDraft":true,"body":"Autonomous implementation\\n\\nCloses #3"}',
  ],
];

function batchGh(calls: string[][]): (args: string[]) => string {
  return (args) => {
    calls.push(args);
    const joined = args.join(" ");
    return BATCH_GH_ANSWERS.find(([prefix]) => joined.startsWith(prefix))?.[1] ?? "";
  };
}

interface Posted {
  url: string;
  body: Record<string, unknown>;
  raw: string;
  signature: string | null;
}

function captureFetch(posted: Posted[], fail?: Error): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    if (fail) throw fail;
    const raw = String(init?.body);
    posted.push({
      url: String(url),
      body: JSON.parse(raw),
      raw,
      signature: new Headers(init?.headers).get("X-Sandcastle-Signature"),
    });
    return new Response("ok");
  }) as typeof fetch;
}

function webhookConfig(root: string) {
  const events = join(root, "events.txt");
  const config = normalizeConfig({
    review: false,
    plan: false,
    project: "hookproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
    notify: `printf '%s\\n' "$SANDCASTLE_EVENT" >> ${events}`,
    notifyEvents: EVERY_LOOP_EVENT,
    webhook: { url: HOOK_URL, secretKeychainService: "test.hook" },
  });
  return { config, events };
}

test("the webhook gets every event with the loop's fields, signed, and a heartbeat until the end", async () => {
  const root = makeRepoRoot();
  const { config, events } = webhookConfig(root);
  process.env.SANDCASTLE_WEBHOOK_SECRET = "hook-secret";
  process.env.SANDCASTLE_RUN_TAG = "1218000000000001";
  const posted: Posted[] = [];
  let beat: (() => void) | undefined;
  let heartbeatMs = 0;
  let stopped = false;
  let calls = 0;
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        gh: () => {},
        ghOutput: batchGh([]),
        fetch: captureFetch(posted),
        hostname: () => "Honzas-MacBook-Pro.local",
        every: (ms, fn) => {
          heartbeatMs = ms;
          beat = fn;
          return () => {
            stopped = true;
          };
        },
        commitMessage: () => "RALPH: x\n\nCloses #3",
        runAgent: async () => {
          calls++;
          // Ten minutes pass while the agent works.
          beat?.();
          return calls === 1 ? { ...issueDoneResult(), commits: [{ sha: "a1" }] } : okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    delete process.env.SANDCASTLE_WEBHOOK_SECRET;
    delete process.env.SANDCASTLE_RUN_TAG;
  }
  assert.equal(heartbeatMs, 10 * 60_000);
  assert.equal(stopped, true, "the heartbeat stops when the loop ends");
  assert.deepEqual(
    posted.map((p) => p.body.typ),
    [
      "run-started",
      "heartbeat",
      "issue-done",
      "heartbeat",
      "issue-done",
      "run-finished",
      "complete",
      "batch-summary",
    ],
  );
  for (const p of posted) {
    assert.equal(p.url, HOOK_URL);
    assert.equal(
      p.signature,
      `sha256=${createHmac("sha256", "hook-secret").update(p.raw).digest("hex")}`,
    );
    assert.equal(p.body.repo, "honzapav/portuni");
    assert.equal(p.body.stroj, "Honzas-MacBook-Pro");
    assert.equal(p.body.vetev, "test/supervisor-batch");
    assert.equal(p.body.znacka_behu, "1218000000000001");
    assert.equal(p.body.pr_url, "https://github.com/honzapav/portuni/pull/9");
    assert.ok(!Number.isNaN(Date.parse(String(p.body.cas))));
  }
  assert.equal(posted[0].body.postup, "0/7");
  assert.equal(posted[2].body.postup, "1/7");
  assert.equal(typeof posted[2].body.cena_usd, "number");
  assert.equal(posted.at(-1)?.body.ok, true);
  // The notify command never sees a heartbeat.
  assert.ok(!eventLines(events).includes("heartbeat"));
  assert.equal(eventLines(events).length, posted.length - 2);
});

test("with the default selection a delivering webhook keeps a failed run off the phone, a failing one does not", async () => {
  const run = async (fail?: Error, secret: string | undefined = "hook-secret") => {
    const root = makeRepoRoot();
    const { config, messages } = defaultNotifyConfig(root, {
      maxRuns: 1,
      webhook: { url: HOOK_URL, secretKeychainService: "test.hook" },
    });
    if (secret) process.env.SANDCASTLE_WEBHOOK_SECRET = secret;
    try {
      await assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          ghOutput: batchGh([]),
          fetch: captureFetch([], fail),
          every: () => () => {},
          runAgent: async () => {
            throw new Error("boom");
          },
        }),
        (e: unknown) => e instanceof ExitError && e.code === 1,
      );
    } finally {
      delete process.env.SANDCASTLE_WEBHOOK_SECRET;
    }
    return eventLines(messages).map((line) => line.split("|")[0]);
  };
  assert.deepEqual(await run(), ["run-started 1/1", "stopped 1/1"]);
  // One webhook-failed for the whole outage, and the failed run reaches the phone.
  // The start and the outage go out side by side, in either order.
  const failing = await run(new Error("connect ECONNREFUSED"));
  assert.deepEqual(failing.slice(0, 2).sort(), ["run-started 1/1", "webhook-failed 1/1"]);
  assert.deepEqual(failing.slice(2), ["run-failed 1/1", "stopped 1/1"]);
  // A loop that starts without the webhook's secret says so once, at the start.
  assert.deepEqual(await run(undefined, ""), [
    "webhook-failed 0/1",
    "run-started 1/1",
    "run-failed 1/1",
    "stopped 1/1",
  ]);
});

test("a stop reaches the webhook as stop and the batch summary as not ok", async () => {
  const root = makeRepoRoot();
  const { config } = webhookConfig(root);
  process.env.SANDCASTLE_WEBHOOK_SECRET = "hook-secret";
  const posted: Posted[] = [];
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: batchGh([]),
        fetch: captureFetch(posted),
        every: () => () => {},
        runAgent: async () => incompleteResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 1,
    );
  } finally {
    delete process.env.SANDCASTLE_WEBHOOK_SECRET;
  }
  const tail = posted.slice(-2).map((p) => [p.body.typ, p.body.udalost, p.body.ok]);
  assert.deepEqual(tail, [
    ["stop", "stopped", undefined],
    ["batch-summary", "batch-summary", false],
  ]);
  assert.equal(posted[0].body.znacka_behu, "");
});

test("a webhook that fails never breaks the loop", async () => {
  const root = makeRepoRoot();
  const { config, events } = webhookConfig(root);
  process.env.SANDCASTLE_WEBHOOK_SECRET = "hook-secret";
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: batchGh([]),
        fetch: captureFetch([], new Error("ECONNREFUSED")),
        every: () => () => {},
        runAgent: async () => okResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    delete process.env.SANDCASTLE_WEBHOOK_SECRET;
  }
  assert.deepEqual(eventLines(events), [
    "run-started",
    "issue-done",
    "run-finished",
    "complete",
    "batch-summary",
  ]);
});

test("without a webhook nothing is posted and no heartbeat runs", async () => {
  const root = makeRepoRoot();
  const { config } = makeConfig(root, 1);
  const posted: Posted[] = [];
  let heartbeats = 0;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      fetch: captureFetch(posted),
      every: () => {
        heartbeats++;
        return () => {};
      },
      runAgent: async () => okResult(),
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(posted, []);
  assert.equal(heartbeats, 0);
});

// The draft path needs the webhook; its secret arrives like in production.
async function withHookSecret<T>(fn: () => Promise<T>): Promise<T> {
  process.env.SANDCASTLE_WEBHOOK_SECRET = "hook-secret";
  try {
    return await fn();
  } finally {
    delete process.env.SANDCASTLE_WEBHOOK_SECRET;
  }
}

const hookDeps = {
  fetch: captureFetch([]),
  every: () => () => {},
};

/** A git fake: answers by argv prefix, records `[cwd, ...args]`. */
function fakeGit(calls: string[][], answers: [string, string | Error][] = []) {
  return (args: string[], cwd: string): string => {
    calls.push([cwd, ...args]);
    const answer = answers.find(([prefix]) => args.join(" ").startsWith(prefix))?.[1] ?? "";
    if (answer instanceof Error) throw answer;
    return answer;
  };
}

const isPrCall = (verb: string) => (c: string[]) => c[0] === "pr" && c[1] === verb;
const writesToGitHub = (calls: string[][]) =>
  calls.some(
    (c) => c.includes("-X") || isPrCall("create")(c) || isPrCall("ready")(c) || isPrCall("edit")(c),
  );

test("the draft PR opens before the first iteration, gets each Closes line, and is marked ready after a good end", async () => {
  const root = makeRepoRoot();
  const { config } = webhookConfig(root);
  const ghCalls: string[][] = [];
  let createdBeforeAgent = false;
  let calls = 0;
  await withHookSecret(() =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ...hookDeps,
        gh: () => {},
        ghOutput: batchGh(ghCalls),
        commitMessage: (sha) =>
          ({ a1: "RALPH: x\n\nCloses #3", b2: "RALPH: y\n\nCloses #4" })[sha] ?? "",
        runAgent: async () => {
          calls++;
          if (calls === 1) {
            createdBeforeAgent = ghCalls.some(isPrCall("create"));
            return { ...issueDoneResult(), commits: [{ sha: "a1" }] };
          }
          return { ...okResult(), commits: [{ sha: "b2" }] };
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  assert.equal(createdBeforeAgent, true);
  const create = ghCalls.find(isPrCall("create")) ?? [];
  assert.ok(create.includes("--draft"));
  assert.ok(create.includes("test/supervisor-batch"));
  const edits = ghCalls.filter(isPrCall("edit")).map((c) => c.at(-1));
  assert.deepEqual(edits, [
    "Autonomous implementation\n\nCloses #3",
    "Autonomous implementation\n\nCloses #3\nCloses #4",
  ]);
  assert.deepEqual(ghCalls.filter(isPrCall("ready")), [["pr", "ready", "9"]]);
  const prompt = readFileSync(join(root, ".sandcastle/prompt.generated.md"), "utf8");
  assert.match(prompt, /The harness opened this branch's PR #9 as a draft/);
});

test("without a webhook the harness still opens the draft PR, keeps its Closes lines and marks it ready after a good end", async () => {
  const root = makeRepoRoot();
  const ghCalls: string[][] = [];
  const posted: Posted[] = [];
  let createdBeforeAgent = false;
  let calls = 0;
  await assert.rejects(
    runSupervisor(makeConfig(root, 1).config, root, {
      ...baseDeps,
      fetch: captureFetch(posted),
      gh: () => {},
      ghOutput: batchGh(ghCalls),
      commitMessage: (sha) =>
        ({ a1: "RALPH: x\n\nCloses #3", b2: "RALPH: y\n\nCloses #4" })[sha] ?? "",
      runAgent: async () => {
        calls++;
        if (calls === 1) {
          createdBeforeAgent = ghCalls.some(isPrCall("create"));
          return { ...issueDoneResult(), commits: [{ sha: "a1" }] };
        }
        return { ...okResult(), commits: [{ sha: "b2" }] };
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.equal(createdBeforeAgent, true);
  const create = ghCalls.find(isPrCall("create")) ?? [];
  assert.ok(create.includes("--draft"));
  assert.ok(create.includes("test/supervisor-batch"));
  assert.deepEqual(
    ghCalls.filter(isPrCall("edit")).map((c) => c.at(-1)),
    ["Autonomous implementation\n\nCloses #3", "Autonomous implementation\n\nCloses #3\nCloses #4"],
  );
  assert.deepEqual(ghCalls.filter(isPrCall("ready")), [["pr", "ready", "9"]]);
  const prompt = readFileSync(join(root, ".sandcastle/prompt.generated.md"), "utf8");
  assert.match(prompt, /The harness opened this branch's PR #9 as a draft/);
  assert.deepEqual(posted, [], "no webhook, nothing is posted");
});

test("without a backlog no branch, commit or PR is made and the prompt is the old one", async () => {
  const empty = makeRepoRoot();
  const emptyCalls: string[][] = [];
  const base = batchGh(emptyCalls);
  await assert.rejects(
    runSupervisor(makeConfig(empty, 1).config, empty, {
      ...baseDeps,
      gh: () => {},
      ghOutput: (args) => (args[0] === "issue" ? "0" : base(args)),
      runAgent: async () => okResult(),
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.equal(writesToGitHub(emptyCalls), false);
  const oldPrompt = readFileSync(join(empty, ".sandcastle/prompt.generated.md"), "utf8");
  assert.ok(oldPrompt.includes("   - If no open PR exists for this branch, create one"));
  assert.doesNotMatch(oldPrompt, /The harness (opened|tracks)/);
});

test("the start prunes the logs of earlier runs and names its own run as running", async () => {
  const root = makeRepoRoot();
  const seen: { dir: string; running?: string[]; maxAgeMonths?: number }[] = [];
  await assert.rejects(
    runSupervisor(makeConfig(root, 1).config, root, {
      ...baseDeps,
      pruneLogs: (dir, options) => {
        seen.push({ dir, running: options?.running, maxAgeMonths: options?.maxAgeMonths });
        return Promise.resolve({
          compressed: ["a.log"],
          removed: [],
          failed: [],
          unfinished: false,
        });
      },
      runAgent: async () => okResult(),
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  const loop = String(runRecords(root)[0].loop);
  assert.deepEqual(seen, [
    { dir: join(root, ".sandcastle/logs"), running: [loop], maxAgeMonths: 12 },
  ]);
});

test("a numbered run's start prunes the shared logs directory, the other runs' logs included", async () => {
  const root = makeRepoRoot();
  const seen: string[] = [];
  process.env.SANDCASTLE_RUN_ID = "r7";
  try {
    await assert.rejects(
      runSupervisor(makeConfig(root, 1).config, root, {
        ...baseDeps,
        pruneLogs: async (dir) => {
          seen.push(dir);
          return { compressed: [], removed: [], failed: [], unfinished: false };
        },
        runAgent: async () => okResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    delete process.env.SANDCASTLE_RUN_ID;
  }
  assert.deepEqual(seen, [join(root, ".sandcastle/logs")]);
});

test("a start leaves the log pruning to a run that is at it already", async () => {
  const root = makeRepoRoot();
  let calls = 0;
  const logs = join(root, ".sandcastle/logs");
  // Held by a live process (this one), as another run's pass would hold it.
  const release = acquireDirLock(join(logs, "prune-lock"));
  try {
    await assert.rejects(
      runSupervisor(makeConfig(root, 1).config, root, {
        ...baseDeps,
        pruneLogs: async () => {
          calls++;
          return { compressed: [], removed: [], failed: [], unfinished: false };
        },
        runAgent: async () => okResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    release();
  }
  assert.equal(calls, 0);
});

test("a log pruning that throws does not stop the loop", async () => {
  const root = makeRepoRoot();
  let ran = 0;
  await assert.rejects(
    runSupervisor(makeConfig(root, 1).config, root, {
      ...baseDeps,
      pruneLogs: () => Promise.reject(new Error("EACCES")),
      runAgent: async () => {
        ran++;
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.equal(ran, 1);
});

test("a stop leaves the draft a draft", async () => {
  const root = makeRepoRoot();
  const { config } = webhookConfig(root);
  const ghCalls: string[][] = [];
  await withHookSecret(() =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ...hookDeps,
        gh: () => {},
        ghOutput: batchGh(ghCalls),
        commitMessage: () => "RALPH: x\n\nCloses #3",
        runAgent: async () => ({ ...incompleteResult(), commits: [{ sha: "a1" }] }),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 1,
    ),
  );
  assert.ok(ghCalls.some(isPrCall("create")));
  assert.deepEqual(ghCalls.filter(isPrCall("ready")), []);
});

test("an open PR of the batch branch is reused, gets its Closes lines, and without the agent label keeps its draft state", async () => {
  const root = makeRepoRoot();
  const { config } = webhookConfig(root);
  const ghCalls: string[][] = [];
  const base = batchGh(ghCalls);
  await withHookSecret(() =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ...hookDeps,
        gh: () => {},
        ghOutput: (args) => {
          if (!args.join(" ").startsWith("pr list --head")) return base(args);
          ghCalls.push(args);
          return '[{"number":9,"url":"https://github.com/honzapav/portuni/pull/9","isCrossRepository":false}]';
        },
        commitMessage: () => "RALPH: x\n\nCloses #3",
        runAgent: async () => ({ ...okResult(), commits: [{ sha: "a1" }] }),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  assert.ok(!ghCalls.some(isPrCall("create")));
  assert.ok(!ghCalls.some((c) => c.includes("-X")));
  assert.equal(ghCalls.filter(isPrCall("edit")).length, 1);
  assert.deepEqual(ghCalls.filter(isPrCall("ready")), []);
  assert.match(
    readFileSync(join(root, ".sandcastle/prompt.generated.md"), "utf8"),
    /The harness tracks this branch's PR #9\./,
  );
});

test("a resumed batch PR with the agent label is marked ready after a good end", async () => {
  const root = makeRepoRoot();
  const { config } = webhookConfig(root);
  const ghCalls: string[][] = [];
  const base = batchGh(ghCalls);
  await withHookSecret(() =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ...hookDeps,
        gh: () => {},
        ghOutput: (args) => {
          const joined = args.join(" ");
          if (joined.startsWith("pr list --head")) {
            ghCalls.push(args);
            return '[{"number":9,"url":"https://github.com/honzapav/portuni/pull/9","isCrossRepository":false}]';
          }
          if (joined.startsWith("pr view 9 --json isDraft,body,labels")) {
            ghCalls.push(args);
            return '{"isDraft":true,"body":"x\\n\\nCloses #3","labels":[{"name":"agent"}]}';
          }
          return base(args);
        },
        commitMessage: () => "RALPH: x\n\nCloses #3",
        runAgent: async () => ({ ...okResult(), commits: [{ sha: "a1" }] }),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  assert.ok(!ghCalls.some(isPrCall("create")));
  assert.deepEqual(ghCalls.filter(isPrCall("ready")), [["pr", "ready", "9"]]);
});

type GhAnswer = string | (() => string);

/** batchGh with answers of its own first, by argv prefix; their calls are recorded too. */
function batchGhWith(calls: string[][], answers: [string, GhAnswer][]) {
  const base = batchGh(calls);
  const table = answers.map(([prefix, answer]) => ({
    prefix,
    answer: typeof answer === "string" ? () => answer : answer,
  }));
  const ownCall = (args: string[]) => {
    calls.push(args);
    return table.find((row) => args.join(" ").startsWith(row.prefix))?.answer();
  };
  const owns = (args: string[]) => table.some((row) => args.join(" ").startsWith(row.prefix));
  return (args: string[]): string => (owns(args) ? String(ownCall(args)) : base(args));
}

// #414 waits for #413, which is closed while its PR #419 (from another
// branch) waits for the merge: the agent would refuse #414.
const UNMERGED_PREDECESSOR: [string, string][] = [
  [
    "pr list --state open",
    JSON.stringify([
      {
        number: 419,
        headRefName: "backlog/issue-413",
        headRefOid: "a",
        isCrossRepository: false,
        closingIssuesReferences: [{ number: 413 }],
      },
    ]),
  ],
  ["issue view 413", "CLOSED"],
];

/** A themed webhook start over `ready`; what the agent got, the gh calls and the posted events. */
async function themedHookStart(
  ready: Backlog["ready"],
  answers: [string, GhAnswer][],
  agent: () => Promise<AgentRunResult> = async () => okResult(),
  extra: SupervisorDeps = {},
) {
  const root = makeRepoRoot();
  const { config } = webhookConfig(root);
  const ghCalls: string[][] = [];
  const posted: Posted[] = [];
  const branches: string[] = [];
  await withHookSecret(() =>
    unpinned(() =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          ...hookDeps,
          fetch: captureFetch(posted),
          gh: () => {},
          ghOutput: batchGhWith(ghCalls, answers),
          backlog: () => ({ ready, tracking: [] }),
          commitMessage: () => "",
          runAgent: async (options) => {
            branches.push((options.branchStrategy as { branch: string }).branch);
            return agent();
          },
          ...extra,
        }),
        (e: unknown) => e instanceof ExitError && e.code === 0,
      ),
    ),
  );
  return { ghCalls, posted, branches };
}

const createdHeads = (calls: string[][]) =>
  calls.filter(isPrCall("create")).map((c) => c[c.indexOf("--head") + 1]);
const summaryOf = (posted: Posted[]): Record<string, unknown> =>
  posted.find((p) => p.body.typ === "batch-summary")?.body ?? {};
const zpravaOf = (posted: Posted[], typ: string) =>
  String(posted.find((p) => p.body.typ === typ)?.body.zprava);

test("a theme whose only ready issue waits for a closed predecessor with an unmerged PR gets no branch, draft or agent", async () => {
  const { ghCalls, posted, branches } = await themedHookStart(
    [{ number: 414, predecessors: [413] }],
    UNMERGED_PREDECESSOR,
  );
  assert.deepEqual(branches, []);
  assert.deepEqual(createdHeads(ghCalls), []);
  assert.ok(!ghCalls.some((c) => c.includes("-X")), "no branch is pushed");
  // The backlog is not empty: the loop says who it waits for instead of "complete".
  assert.deepEqual(
    posted.map((p) => p.body.typ),
    ["needs-human", "batch-summary"],
  );
  assert.equal(
    zpravaOf(posted, "needs-human"),
    "No workable issue. Needs a human: the remaining themes wait for unmerged PRs #419 (backlog/issue-414: #414 waits for #413 (closed, its PR #419 is not merged)).",
  );
  for (const p of posted) assert.deepEqual(p.body.ceka_na_pr, [419]);
  const summary = summaryOf(posted);
  assert.equal(summary.ok, false);
  assert.match(
    String(summary.zprava),
    /: needs a human, the remaining themes wait for unmerged PRs #419\./,
  );
  assert.doesNotMatch(JSON.stringify(posted), /backlog empty/);
});

test("theme selection passes a waiting theme by and opens the draft of the next one", async () => {
  const { ghCalls, posted, branches } = await themedHookStart(
    [{ number: 414, predecessors: [413] }, { number: 500 }],
    UNMERGED_PREDECESSOR,
  );
  assert.deepEqual(branches, ["backlog/issue-500"]);
  assert.deepEqual(createdHeads(ghCalls), ["backlog/issue-500"]);
  // The last theme is done and its PR is ready, but the loop does not end as complete.
  assert.equal(
    posted.some((p) => p.body.typ === "complete"),
    false,
  );
  assert.match(
    zpravaOf(posted, "needs-human"),
    /^Theme backlog\/issue-500 done\. Needs a human: the remaining themes wait for unmerged PRs #419 \(backlog\/issue-414: #414 waits for #413 /,
  );
  assert.deepEqual(ghCalls.filter(isPrCall("ready")), [["pr", "ready", "9"]]);
  const summary = summaryOf(posted);
  assert.equal(summary.ok, false);
  assert.deepEqual(summary.ceka_na_pr, [419]);
  assert.equal(posted.find((p) => p.body.typ === "run-started")?.body.ceka_na_pr, undefined);
});

test("a predecessor whose PR merged no longer holds its theme back", async () => {
  const { branches } = await themedHookStart(
    [{ number: 414, predecessors: [413] }],
    [
      ["pr list --state open", "[]"],
      ["issue view 413", "CLOSED"],
    ],
  );
  assert.deepEqual(branches, ["backlog/issue-414"]);
});

const COMPARE_ISSUE_3 = "api repos/{owner}/{repo}/compare/main...backlog/issue-3";

test("a batch that ends empty closes the draft it opened, keeps the branch and says why", async () => {
  const { ghCalls, posted } = await themedHookStart(
    [{ number: 3 }],
    [
      ["pr list --state open", "[]"],
      [COMPARE_ISSUE_3, "0"],
    ],
  );
  const closes = ghCalls.filter(isPrCall("close"));
  assert.equal(closes.length, 1);
  assert.deepEqual(closes[0].slice(0, 4), ["pr", "close", "9", "--comment"]);
  assert.match(
    closes[0][4],
    /^Closed by the harness\. Empty batch: backlog\/issue-3 has no change against main\./,
  );
  assert.match(closes[0][4], /The branch stays/);
  assert.ok(!ghCalls.flat().includes("--delete-branch"), "the branch stays");
  assert.ok(!ghCalls.some((c) => c.includes("DELETE")), "no ref is deleted");
  assert.deepEqual(ghCalls.filter(isPrCall("ready")), []);
  const summary = summaryOf(posted);
  assert.equal(summary.ok, true);
  assert.match(
    String(summary.duvod),
    /^Empty batch: backlog\/issue-3 has no change against main\. The agent left the theme without a commit/,
  );
  assert.ok(String(summary.zprava).endsWith(String(summary.duvod)));
});

const blockCalls = (calls: string[][]) =>
  calls.filter((c) => c[0] === "issue" && (c[1] === "edit" || c[1] === "comment"));

test("a theme that ends with no code change blocks each of its open issues with the reason", async () => {
  const root = makeRepoRoot();
  const { config } = webhookConfig(root);
  const ghCalls: string[][] = [];
  const posted: Posted[] = [];
  // Tracking issue #10 lists #3, #4 and #5; #5 is closed, so it is not ready.
  const backlog: Backlog = {
    ready: [{ number: 3 }, { number: 4 }],
    tracking: [{ number: 10, body: "- #3\n- #4\n- #5" }],
  };
  await withHookSecret(() =>
    unpinned(() =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          ...hookDeps,
          fetch: captureFetch(posted),
          gh: () => {},
          ghOutput: batchGhWith(ghCalls, [
            ["pr list --state open", "[]"],
            ["api repos/{owner}/{repo}/compare/main...backlog/tracking-10", "0"],
          ]),
          backlog: () => backlog,
          commitMessage: () => "",
          runAgent: async () => okResult(),
        }),
        (e: unknown) => e instanceof ExitError && e.code === 0,
      ),
    ),
  );
  const close = ghCalls.find(isPrCall("close")) ?? [];
  assert.deepEqual(close.slice(0, 3), ["pr", "close", "9"]);
  assert.match(close[4], /The branch stays\. Labelled `agent-blocked`: #3, #4\.$/);
  // The comment says what happened, so it is written after the labelling.
  assert.ok(
    ghCalls.findIndex(isPrCall("close")) > ghCalls.findIndex((c) => c.includes("--add-label")),
  );
  // The label exists before it is needed: gh refuses an unknown label.
  const create = ghCalls.findIndex((c) => c[0] === "label" && c[1] === "create");
  assert.deepEqual(ghCalls[create].slice(0, 3), ["label", "create", "agent-blocked"]);
  assert.ok(create < ghCalls.findIndex((c) => c.includes("--add-label")));
  assert.deepEqual(summaryOf(posted).blokovano, [3, 4]);
  assert.equal(summaryOf(posted).blokace_selhala, undefined);
  const cause =
    "Empty batch: backlog/tracking-10 has no change against main. The agent left the theme without a commit; its comments on the issues say why.";
  assert.equal(summaryOf(posted).duvod, `${cause} Labelled \`agent-blocked\`: #3, #4.`);
  const comment =
    "The harness worked on this issue's theme (`backlog/tracking-10`) and this start ended it with no code change, " +
    `so it added \`agent-blocked\` and no run takes the issue. ${cause} Remove the label to have it taken again.`;
  assert.deepEqual(blockCalls(ghCalls), [
    ["issue", "edit", "3", "--add-label", "agent-blocked"],
    ["issue", "comment", "3", "--body", comment],
    ["issue", "edit", "4", "--add-label", "agent-blocked"],
    ["issue", "comment", "4", "--body", comment],
  ]);
  assert.deepEqual(ghCalls.filter(isPrCall("ready")), []);
});

test("a theme with a code change blocks no issue", async () => {
  const { ghCalls } = await themedHookStart(
    [{ number: 3 }],
    [
      ["pr list --state open", "[]"],
      [COMPARE_ISSUE_3, "4"],
    ],
    async () => ({ ...okResult(), commits: [{ sha: "a1" }] }),
  );
  assert.deepEqual(blockCalls(ghCalls), []);
});

test("an empty theme that was stopped keeps its issues ready: only a theme the agent ended is blocked", async () => {
  const root = makeRepoRoot();
  const { config } = webhookConfig(root);
  const ghCalls: string[][] = [];
  await withHookSecret(() =>
    unpinned(() =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          ...hookDeps,
          gh: () => {},
          ghOutput: batchGhWith(ghCalls, [
            ["pr list --state open", "[]"],
            [COMPARE_ISSUE_3, "0"],
          ]),
          backlog: () => ({ ready: [{ number: 3 }], tracking: [] }),
          commitMessage: () => "",
          // maxRuns is 1: a run without COMPLETE ends the loop as stopped.
          runAgent: async () => incompleteResult(),
        }),
        (e: unknown) => e instanceof ExitError && e.code === 1,
      ),
    ),
  );
  assert.equal(ghCalls.filter(isPrCall("close")).length, 1);
  assert.deepEqual(blockCalls(ghCalls), []);
  const close = ghCalls.find(isPrCall("close")) ?? [];
  assert.match(
    close[4],
    /The branch stays\. The theme's open issues stay ready for a later start\.$/,
  );
});

test("an empty batch names what its issues wait for", async () => {
  // #2 is closed when the theme starts and reopened while the agent works.
  const states = ["CLOSED", "OPEN"];
  const logged: string[] = [];
  const print = console.log;
  console.log = (line: unknown) => void logged.push(String(line));
  const { ghCalls, posted } = await themedHookStart(
    [{ number: 3, predecessors: [2] }],
    [
      ["pr list --state open", "[]"],
      ["issue view 2", () => states.shift() ?? "OPEN"],
      [COMPARE_ISSUE_3, "0"],
    ],
  ).finally(() => {
    console.log = print;
  });
  assert.equal(ghCalls.filter(isPrCall("close")).length, 1);
  assert.equal(
    summaryOf(posted).duvod,
    "Empty batch: backlog/issue-3 has no change against main. #3 waits for #2 (open). " +
      "No issue labelled `agent-blocked`: every open issue waits for a predecessor.",
  );
  assert.match(
    String((ghCalls.find(isPrCall("close")) ?? [])[4]),
    /No issue labelled `agent-blocked`: every open issue waits for a predecessor\.$/,
  );
  // Its only issue merely waits: nothing about it is wrong, so no label.
  assert.deepEqual(blockCalls(ghCalls), []);
  assert.match(
    logged.join("\n"),
    /Empty theme backlog\/issue-3: No issue labelled `agent-blocked`: every open issue waits for a predecessor\./,
  );
});

test("a batch with changes keeps its draft and is marked ready", async () => {
  const { ghCalls, posted } = await themedHookStart(
    [{ number: 3 }],
    [
      ["pr list --state open", "[]"],
      [COMPARE_ISSUE_3, "4"],
    ],
    async () => ({ ...okResult(), commits: [{ sha: "a1" }] }),
  );
  assert.deepEqual(ghCalls.filter(isPrCall("close")), []);
  assert.deepEqual(ghCalls.filter(isPrCall("ready")), [["pr", "ready", "9"]]);
  assert.equal(summaryOf(posted).duvod, undefined);
});

const RESUMED_PR: [string, GhAnswer] = [
  "pr list --head",
  '[{"number":9,"url":"https://github.com/honzapav/portuni/pull/9","isCrossRepository":false}]',
];
const BLOCK_3 = [
  ["issue", "edit", "3", "--add-label", "agent-blocked"],
  ["issue", "comment", "3", "--body"],
];
/** blockCalls without the comment text. */
const blockCallsShort = (calls: string[][]) =>
  blockCalls(calls).map((c) => c.slice(0, c[1] === "comment" ? 4 : 5));

test("an empty resumed batch PR, not opened by this start, stays open but its issues are blocked", async () => {
  const { ghCalls, posted } = await themedHookStart(
    [{ number: 3 }],
    [["pr list --state open", "[]"], RESUMED_PR, [COMPARE_ISSUE_3, "0"]],
  );
  assert.deepEqual(ghCalls.filter(isPrCall("close")), []);
  assert.deepEqual(ghCalls.filter(isPrCall("ready")), []);
  assert.deepEqual(blockCallsShort(ghCalls), BLOCK_3);
  assert.match(
    String(summaryOf(posted).duvod),
    /^No new commit: this start left backlog\/issue-3 as it was\. .* Labelled `agent-blocked`: #3\.$/,
  );
});

test("an empty theme whose draft could not be opened still blocks its issues", async () => {
  const { ghCalls } = await themedHookStart(
    [{ number: 3 }],
    [
      ["pr list --state open", "[]"],
      [
        "pr create",
        () => {
          throw new Error("HTTP 422");
        },
      ],
      [COMPARE_ISSUE_3, "0"],
    ],
  );
  assert.deepEqual(ghCalls.filter(isPrCall("close")), []);
  assert.deepEqual(blockCallsShort(ghCalls), BLOCK_3);
});

test("a theme whose branch never reached origin counts as empty", async () => {
  const { ghCalls } = await themedHookStart(
    [{ number: 3 }],
    [
      ["pr list --state open", "[]"],
      [
        "api -X POST repos/{owner}/{repo}/git/commits",
        () => {
          throw new Error("HTTP 403");
        },
      ],
      [
        COMPARE_ISSUE_3,
        () => {
          throw new Error("HTTP 404");
        },
      ],
    ],
  );
  assert.deepEqual(ghCalls.filter(isPrCall("close")), []);
  assert.deepEqual(blockCallsShort(ghCalls), BLOCK_3);
});

const fails = (message: string) => (): string => {
  throw new Error(message);
};

test("a draft whose compare fails stays open, and the issues of a start without a commit are still blocked", async () => {
  const { ghCalls, posted } = await themedHookStart(
    [{ number: 3 }],
    [
      ["pr list --state open", "[]"],
      [COMPARE_ISSUE_3, fails("HTTP 502")],
    ],
  );
  assert.deepEqual(ghCalls.filter(isPrCall("close")), []);
  assert.deepEqual(blockCallsShort(ghCalls), BLOCK_3);
  assert.match(String(summaryOf(posted).duvod), /^No new commit: /);
});

test("a resumed branch with earlier work: a start that adds no commit blocks the issues it left open, one that commits does not", async () => {
  const answers: [string, GhAnswer][] = [
    ["pr list --state open", "[]"],
    RESUMED_PR,
    [COMPARE_ISSUE_3, "4"],
  ];
  const idle = await themedHookStart([{ number: 3 }], answers);
  assert.deepEqual(blockCallsShort(idle.ghCalls), BLOCK_3);
  assert.deepEqual(idle.ghCalls.filter(isPrCall("close")), []);
  assert.match(String(summaryOf(idle.posted).duvod), /^No new commit: /);

  const working = await themedHookStart([{ number: 3 }], answers, async () => ({
    ...okResult(),
    commits: [{ sha: "a1" }],
  }));
  assert.deepEqual(blockCalls(working.ghCalls), []);
  assert.equal(summaryOf(working.posted).duvod, undefined);
});

test("commits that never reached origin are a failed push: nothing is labelled and the summary says so", async () => {
  const committing = async () => ({ ...okResult(), commits: [{ sha: "a1" }, { sha: "b2" }] });
  const allOwn = { ownCommits: (shas: string[]) => shas };
  // No PR at all, and origin has no such branch.
  const noBranch = await themedHookStart(
    [{ number: 3 }],
    [
      ["pr list --state open", "[]"],
      ["pr create", fails("HTTP 422")],
    ],
    committing,
    allOwn,
  );
  assert.deepEqual(blockCalls(noBranch.ghCalls), []);
  assert.equal(
    summaryOf(noBranch.posted).duvod,
    "Push failed: this start made 2 commits for backlog/issue-3, but origin has no such branch. No issue labelled `agent-blocked`.",
  );
  // The draft of this start still holds nothing but the `open batch` commit.
  const emptyDraft = await themedHookStart(
    [{ number: 3 }],
    [
      ["pr list --state open", "[]"],
      [COMPARE_ISSUE_3, "0"],
    ],
    committing,
    allOwn,
  );
  assert.deepEqual(blockCalls(emptyDraft.ghCalls), []);
  assert.deepEqual(emptyDraft.ghCalls.filter(isPrCall("close")), []);
  assert.deepEqual(emptyDraft.ghCalls.filter(isPrCall("ready")), []);
  assert.equal(
    summaryOf(emptyDraft.posted).duvod,
    "Push failed: this start made 2 commits for backlog/issue-3, but origin's branch has none of them. No issue labelled `agent-blocked`.",
  );
});

test("merges of main are no work of the batch: a start whose only commits merged main is an empty batch, not a failed push", async () => {
  // Sandcastle reports the merge commit and the commit of main it took in.
  const merging = async () => ({ ...okResult(), commits: [{ sha: "m1" }, { sha: "c1" }] });
  const { ghCalls, posted } = await themedHookStart(
    [{ number: 3 }],
    [
      ["pr list --state open", "[]"],
      [COMPARE_ISSUE_3, "0"],
    ],
    merging,
    { ownCommits: () => [] },
  );
  const reason = String(summaryOf(posted).duvod);
  assert.match(reason, /^Empty batch: backlog\/issue-3 has no change against main\. /);
  assert.doesNotMatch(reason, /Push failed/);
  assert.equal(ghCalls.filter(isPrCall("close")).length, 1);
  assert.deepEqual(blockCallsShort(ghCalls), BLOCK_3);
});

function gitRepo(): (...args: string[]) => string {
  const dir = mkdtempSync(join(tmpdir(), "own-commits-"));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const run = (...args: string[]): string =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  run("init", "--quiet", "--initial-branch=main");
  return run;
}

test("batchOwnCommits leaves out a merge of main and the commits of main it brings in", () => {
  const git = gitRepo();
  const commit = (message: string): string => {
    git("commit", "--quiet", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  commit("base");
  git("switch", "--quiet", "-c", "backlog/issue-3");
  commit("RALPH: open batch backlog/issue-3");
  const tipBefore = git("rev-parse", "HEAD");
  git("switch", "--quiet", "main");
  const ofMain = commit("docs: merged on main meanwhile");
  git("update-ref", "refs/remotes/origin/main", ofMain);
  git("switch", "--quiet", "backlog/issue-3");
  git("merge", "--quiet", "--no-edit", "origin/main");
  const merge = git("rev-parse", "HEAD");
  const work = commit("RALPH: the issue's work");
  const reported = git("rev-list", "--reverse", `${tipBefore}..HEAD`).split("\n");
  assert.deepEqual(new Set(reported), new Set([ofMain, merge, work]));
  const run = (args: string[]) => git(...args);
  assert.deepEqual(batchOwnCommits(run, reported, "main"), [work]);
  assert.deepEqual(batchOwnCommits(run, [merge, ofMain], "main"), []);
  assert.deepEqual(batchOwnCommits(run, [], "main"), []);
});

test("batchOwnCommits counts every commit when git cannot tell", () => {
  const run = (): string => {
    throw new Error("fatal: bad revision");
  };
  assert.deepEqual(batchOwnCommits(run, ["a1", "b2"], "main"), ["a1", "b2"]);
});

test("an issue gh refuses to label is named in the summary as not blocked", async () => {
  const { ghCalls, posted } = await themedHookStart(
    [{ number: 3 }],
    [
      ["pr list --state open", "[]"],
      [COMPARE_ISSUE_3, "0"],
      ["label create", fails("already exists")],
      ["issue edit 3", fails("HTTP 403")],
    ],
  );
  const summary = summaryOf(posted);
  assert.match(
    String(summary.duvod),
    /Could not label #3 \(.*HTTP 403.*\): the theme is not blocked and a later start takes it again\.$/,
  );
  assert.deepEqual(summary.blokace_selhala, [3]);
  assert.equal(summary.blokovano, undefined);
  assert.ok(String(summary.zprava).endsWith(String(summary.duvod)));
  assert.match(String((ghCalls.find(isPrCall("close")) ?? [])[4]), /Could not label #3/);
});

test("a close that fails on an already closed PR does not keep the issues from being blocked", async () => {
  const { ghCalls, posted } = await themedHookStart(
    [{ number: 3 }],
    [
      ["pr list --state open", "[]"],
      [COMPARE_ISSUE_3, "0"],
      ["pr close", fails("Pull request #9 is already closed")],
    ],
  );
  assert.equal(ghCalls.filter(isPrCall("close")).length, 1);
  assert.deepEqual(blockCallsShort(ghCalls), BLOCK_3);
  assert.deepEqual(summaryOf(posted).blokovano, [3]);
});

test("an issue whose predecessor cannot be read is not labelled", async () => {
  const root = makeRepoRoot();
  const { config } = webhookConfig(root);
  const ghCalls: string[][] = [];
  const posted: Posted[] = [];
  // #4 follows #2, whose state gh does not give; #5 follows the closed #6,
  // but the PRs that may still hold #6's code cannot be listed.
  const backlog: Backlog = {
    ready: [{ number: 3 }, { number: 4, predecessors: [2] }, { number: 5, predecessors: [6] }],
    tracking: [{ number: 10, body: "- #3\n- #4\n- #5" }],
  };
  await withHookSecret(() =>
    unpinned(() =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          ...hookDeps,
          fetch: captureFetch(posted),
          gh: () => {},
          ghOutput: batchGhWith(ghCalls, [
            ["pr list --state open", "[]"],
            ["api repos/{owner}/{repo}/compare/main...backlog/tracking-10", "0"],
          ]),
          backlog: () => backlog,
          predecessorFacts: () => ({
            isOpen: (issue) => (issue === 6 ? false : undefined),
            openPrsClosing: () => undefined,
          }),
          commitMessage: () => "",
          runAgent: async () => okResult(),
        }),
        (e: unknown) => e instanceof ExitError && e.code === 0,
      ),
    ),
  );
  assert.deepEqual(blockCallsShort(ghCalls), BLOCK_3);
  assert.match(
    String(summaryOf(posted).duvod),
    /Labelled `agent-blocked`: #3\. Not labelled, the state of a predecessor could not be read: #4, #5\.$/,
  );
});

test("an empty theme in a repo without a webhook closes its draft and blocks its issue", async () => {
  const root = makeRepoRoot();
  const ghCalls: string[][] = [];
  await unpinned(() =>
    assert.rejects(
      runSupervisor(themeConfig(root, 1).config, root, {
        ...baseDeps,
        gh: () => {},
        ghOutput: batchGhWith(ghCalls, [
          ["pr list --state open", "[]"],
          [COMPARE_ISSUE_3, "0"],
        ]),
        backlog: () => ({ ready: [{ number: 3 }], tracking: [] }),
        commitMessage: () => "",
        runAgent: async () => okResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  assert.equal(ghCalls.filter(isPrCall("create")).length, 1);
  assert.equal(ghCalls.filter(isPrCall("close")).length, 1);
  assert.deepEqual(blockCallsShort(ghCalls), BLOCK_3);
});

test("in a start with several themes an empty theme is blocked when the loop moves on, and the next theme runs", async () => {
  const root = makeRepoRoot();
  const { config } = webhookConfig(root);
  const ghCalls: string[][] = [];
  const posted: Posted[] = [];
  const open = new Set([3, 4]);
  const base = batchGhWith(ghCalls, [
    ["pr list --state open", "[]"],
    [COMPARE_ISSUE_3, "0"],
    ["api repos/{owner}/{repo}/compare/main...backlog/issue-4", "2"],
  ]);
  const branches: string[] = [];
  await withHookSecret(() =>
    unpinned(() =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          ...hookDeps,
          fetch: captureFetch(posted),
          gh: () => {},
          ghOutput: (args) => {
            // The label takes #3 out of the ready list, as on GitHub.
            if (args.join(" ").startsWith("issue edit 3 --add-label")) open.delete(3);
            return base(args);
          },
          backlog: () => ({ ready: [...open].map((number) => ({ number })), tracking: [] }),
          commitMessage: () => "",
          runAgent: async (options) => {
            const branch = (options.branchStrategy as { branch: string }).branch;
            branches.push(branch);
            if (branch === "backlog/issue-3") return okResult();
            open.delete(4);
            return { ...okResult(), commits: [{ sha: "a1" }] };
          },
        }),
        (e: unknown) => e instanceof ExitError && e.code === 0,
      ),
    ),
  );
  assert.deepEqual(branches, ["backlog/issue-3", "backlog/issue-4"]);
  assert.deepEqual(blockCallsShort(ghCalls), BLOCK_3);
  const summaries = posted.filter((p) => p.body.udalost === "batch-summary").map((p) => p.body);
  assert.deepEqual(
    summaries.map((body) => [body.vetev, body.blokovano]),
    [
      ["backlog/issue-3", [3]],
      ["backlog/issue-4", undefined],
    ],
  );
  assert.equal(summaries[1].duvod, undefined);
});

test("a start stopped by a signal labels nothing", async () => {
  const root = makeRepoRoot();
  const { config } = webhookConfig(root);
  const ghCalls: string[][] = [];
  let onStop: ((signal: string) => Promise<void>) | undefined;
  await withHookSecret(() =>
    unpinned(() =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          ...hookDeps,
          gh: () => {},
          ghOutput: batchGhWith(ghCalls, [
            ["pr list --state open", "[]"],
            [COMPARE_ISSUE_3, "0"],
          ]),
          backlog: () => ({ ready: [{ number: 3 }], tracking: [] }),
          commitMessage: () => "",
          onStopSignal: (handler) => {
            onStop = handler;
          },
          runAgent: async () => {
            await onStop?.("SIGTERM").catch(() => {});
            return okResult();
          },
        }),
        (e: unknown) => e instanceof ExitError,
      ),
    ),
  );
  assert.deepEqual(blockCalls(ghCalls), []);
  assert.ok(!ghCalls.some((c) => c[0] === "label" && c[2] === "agent-blocked"));
});

test("the log pruning hears a stop signal: the pass is told to end", async () => {
  const root = makeRepoRoot();
  let onStop: ((signal: string) => Promise<void>) | undefined;
  const stops: (boolean | undefined)[] = [];
  await assert.rejects(
    runSupervisor(makeConfig(root, 1).config, root, {
      ...baseDeps,
      onStopSignal: (handler) => {
        onStop = handler;
      },
      pruneLogs: async (_dir, options) => {
        stops.push(options?.stop?.());
        await onStop?.("SIGTERM").catch(() => {});
        stops.push(options?.stop?.());
        return { compressed: [], removed: [], failed: [], unfinished: true };
      },
      runAgent: async () => okResult(),
    }),
    (e: unknown) => e instanceof ExitError,
  );
  assert.deepEqual(stops, [false, true]);
});

test("an empty resumed batch that was stopped is left alone and not even compared", async () => {
  const root = makeRepoRoot();
  const { config } = webhookConfig(root);
  const ghCalls: string[][] = [];
  await withHookSecret(() =>
    unpinned(() =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          ...hookDeps,
          gh: () => {},
          ghOutput: batchGhWith(ghCalls, [
            ["pr list --state open", "[]"],
            RESUMED_PR,
            [COMPARE_ISSUE_3, "0"],
          ]),
          backlog: () => ({ ready: [{ number: 3 }], tracking: [] }),
          commitMessage: () => "",
          runAgent: async () => incompleteResult(),
        }),
        (e: unknown) => e instanceof ExitError && e.code === 1,
      ),
    ),
  );
  assert.deepEqual(ghCalls.filter(isPrCall("close")), []);
  assert.deepEqual(blockCalls(ghCalls), []);
  assert.ok(!ghCalls.some((c) => c.join(" ").startsWith(COMPARE_ISSUE_3)));
});

test("in an empty theme only the workable issues are blocked, one that waits for a predecessor is not", async () => {
  const root = makeRepoRoot();
  const { config } = webhookConfig(root);
  const ghCalls: string[][] = [];
  // #4 waits for #2, an open issue outside the theme; #3 was workable.
  const backlog: Backlog = {
    ready: [{ number: 3 }, { number: 4, predecessors: [2] }],
    tracking: [{ number: 10, body: "- #3\n- #4" }],
  };
  await withHookSecret(() =>
    unpinned(() =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          ...hookDeps,
          gh: () => {},
          ghOutput: batchGhWith(ghCalls, [
            ["pr list --state open", "[]"],
            ["issue view 2", "OPEN"],
            ["api repos/{owner}/{repo}/compare/main...backlog/tracking-10", "0"],
          ]),
          backlog: () => backlog,
          commitMessage: () => "",
          runAgent: async () => okResult(),
        }),
        (e: unknown) => e instanceof ExitError && e.code === 0,
      ),
    ),
  );
  assert.deepEqual(blockCallsShort(ghCalls), BLOCK_3);
  const comment = String(blockCalls(ghCalls)[1][4]);
  assert.match(comment, /#4 waits for #2 \(open\)/);
});

function hostWebhookConfig() {
  return normalizeConfig({
    review: false,
    project: "hookhost",
    sandbox: "host",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
    webhook: { url: HOOK_URL, secretKeychainService: "test.hook" },
  });
}

test("a branch the harness created is fetched even when the draft PR then fails", async () => {
  const root = makeRepoRoot();
  const ghCalls: string[][] = [];
  const base = batchGh(ghCalls);
  const gitCalls: string[][] = [];
  await withHookSecret(() =>
    assert.rejects(
      runSupervisor(hostWebhookConfig(), root, {
        ...baseDeps,
        ...hookDeps,
        ghOutput: (args) => {
          if (args[0] === "pr" && args[1] === "create") {
            ghCalls.push(args);
            throw new Error("gh pr create failed: HTTP 502");
          }
          return base(args);
        },
        batchGit: fakeGit(gitCalls, [["rev-parse", new Error("no such ref")]]),
        runAgent: async () => okResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  const refCreated = ghCalls.findIndex((c) => c.join(" ").includes("git/refs"));
  assert.ok(refCreated >= 0);
  const fetches = gitCalls.filter((c) => c[1] === "fetch");
  assert.ok(fetches.length >= 2, "fetched before the check and after the ref was created");
  assert.deepEqual(fetches.at(-1), [
    root,
    "fetch",
    "--quiet",
    "origin",
    "test/supervisor-batch",
    "main",
  ]);
  assert.match(
    readFileSync(join(root, ".sandcastle/prompt.generated.md"), "utf8"),
    / {3}- If no open PR exists for this branch/,
  );
  assert.doesNotMatch(
    readFileSync(join(root, ".sandcastle/prompt.generated.md"), "utf8"),
    /The harness/,
  );
});

test("a stale local batch branch without own work moves to origin's", async () => {
  const root = makeRepoRoot();
  const gitCalls: string[][] = [];
  await withHookSecret(() =>
    assert.rejects(
      runSupervisor(hostWebhookConfig(), root, {
        ...baseDeps,
        ...hookDeps,
        ghOutput: batchGh([]),
        batchGit: fakeGit(gitCalls, [
          ["rev-parse", "stalesha"],
          ["worktree list", "worktree /elsewhere\nHEAD x\nbranch refs/heads/main\n"],
          ["rev-list", "0"],
        ]),
        runAgent: async () => okResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  assert.ok(
    gitCalls.some(
      (c) =>
        c.join(" ") ===
        `${root} branch --force test/supervisor-batch refs/remotes/origin/test/supervisor-batch`,
    ),
  );
});

test("a stale local batch branch with its own commits skips the draft path", async () => {
  const root = makeRepoRoot();
  const ghCalls: string[][] = [];
  const gitCalls: string[][] = [];
  await withHookSecret(() =>
    assert.rejects(
      runSupervisor(hostWebhookConfig(), root, {
        ...baseDeps,
        ...hookDeps,
        ghOutput: batchGh(ghCalls),
        batchGit: fakeGit(gitCalls, [
          ["rev-parse", "stalesha"],
          ["worktree list", ""],
          ["rev-list", "3"],
        ]),
        runAgent: async () => okResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  assert.equal(writesToGitHub(ghCalls), false);
  assert.ok(!gitCalls.some((c) => c[1] === "branch"));
});

test("repo comes from the origin URL when gh repo view fails", async () => {
  const root = makeRepoRoot();
  const { config } = webhookConfig(root);
  const posted: Posted[] = [];
  const base = batchGh([]);
  await withHookSecret(() =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ...hookDeps,
        fetch: captureFetch(posted),
        ghOutput: (args) => {
          if (args.join(" ").startsWith("repo view --json nameWithOwner"))
            throw new Error("gh repo view failed: HTTP 502");
          return base(args);
        },
        batchGit: fakeGit([], [["remote get-url origin", "git@github.com:honzapav/portuni.git"]]),
        runAgent: async () => okResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  assert.equal(posted[0].body.repo, "honzapav/portuni");
});

test("the run record names the prompt with the draft PR note that the agent got", async () => {
  const root = makeRepoRoot();
  const { config } = webhookConfig(root);
  await withHookSecret(() =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ...hookDeps,
        gh: () => {},
        ghOutput: batchGh([]),
        runAgent: async () => okResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  const session = runRecords(root).find((r) => r.type === "session");
  const archived = readFileSync(
    join(root, ".sandcastle/logs/prompts", `${session?.prompt}.md`),
    "utf8",
  );
  assert.match(archived, /The harness opened this branch's PR #9 as a draft/);
});

// Accounts: the launcher hands every token over under its own name; the
// stream's rate_limit_event says how full the account is.
function withAccounts(accounts: Record<string, string>): () => void {
  const names = Object.keys(accounts);
  process.env.SANDCASTLE_CLAUDE_ACCOUNTS = names.join(",");
  for (const [name, token] of Object.entries(accounts))
    process.env[`SANDCASTLE_CLAUDE_TOKEN_${name.toUpperCase()}`] = token;
  return () => {
    delete process.env.SANDCASTLE_CLAUDE_ACCOUNTS;
    for (const name of names) delete process.env[`SANDCASTLE_CLAUDE_TOKEN_${name.toUpperCase()}`];
  };
}

const tokenOf = (options: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0]): string =>
  (options.sandbox as unknown as { env: Record<string, string> }).env.CLAUDE_CODE_OAUTH_TOKEN;

function rateLimit(
  options: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0],
  info: Record<string, unknown>,
): void {
  const logging = options.logging as { onAgentStreamEvent?: (event: unknown) => void } | undefined;
  logging?.onAgentStreamEvent?.({
    type: "raw",
    line: JSON.stringify({ type: "rate_limit_event", rate_limit_info: info }),
    iteration: 1,
    timestamp: new Date(),
  });
}

test("a call on extra usage is aborted and the loop goes on on the next account", async () => {
  const root = makeRepoRoot();
  const { config, events } = makeConfig(root, 3);
  const clock = Date.parse("2026-10-07T18:00:00Z");
  const reset = clock / 1000 + 2 * 3600;
  const tokens: string[] = [];
  const sleeps: number[] = [];
  const restore = withAccounts({ tempo: "tok-tempo", osobni: "tok-osobni" });
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        now: () => clock,
        sleep: async (ms) => void sleeps.push(ms),
        runAgent: async (options) => {
          tokens.push(tokenOf(options));
          if (tokens.length > 1) return okResult();
          rateLimit(options, {
            status: "allowed",
            resetsAt: reset,
            rateLimitType: "five_hour",
            isUsingOverage: true,
            unifiedWindows: { five_hour: { utilization: 1, resetsAt: reset } },
          });
          assert.equal(options.signal?.aborted, true);
          throw new Error("The operation was aborted");
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    restore();
  }
  assert.deepEqual(tokens, ["tok-tempo", "tok-osobni"]);
  assert.deepEqual(sleeps, [], "another account is free: no wait");
  assert.deepEqual(eventLines(events), [
    "run-started 1/3 testproj",
    "run-failed 1/3 testproj",
    "account-switch 1/3 testproj",
    "run-started 2/3 testproj",
    "issue-done 2/3 testproj",
    "run-finished 2/3 testproj",
    "complete 2/3 testproj",
    "batch-summary 2/3 testproj",
  ]);
});

test("with every account out the loop waits for the earliest reset and goes on there", async () => {
  const root = makeRepoRoot();
  const { config, events } = makeConfig(root, 4);
  const clock = Date.parse("2026-10-07T18:00:00Z");
  const tokens: string[] = [];
  const sleeps: number[] = [];
  const restore = withAccounts({ tempo: "tok-tempo", osobni: "tok-osobni" });
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        now: () => clock,
        sleep: async (ms) => void sleeps.push(ms),
        runAgent: async (options) => {
          tokens.push(tokenOf(options));
          if (tokens.length > 2) return okResult();
          // tempo resets in 3 hours, osobni in 1 hour.
          const hours = tokens.length === 1 ? 3 : 1;
          rateLimit(options, {
            status: "rejected",
            resetsAt: clock / 1000 + hours * 3600,
            rateLimitType: "five_hour",
            isUsingOverage: false,
          });
          throw new Error("The operation was aborted");
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    restore();
  }
  assert.deepEqual(tokens, ["tok-tempo", "tok-osobni", "tok-osobni"]);
  assert.deepEqual(sleeps, [65 * 60_000]);
  assert.deepEqual(eventLines(events), [
    "run-started 1/4 testproj",
    "run-failed 1/4 testproj",
    "account-switch 1/4 testproj",
    "run-started 2/4 testproj",
    "run-failed 2/4 testproj",
    "limit-wait 2/4 testproj",
    "run-started 3/4 testproj",
    "issue-done 3/4 testproj",
    "run-finished 3/4 testproj",
    "complete 3/4 testproj",
    "batch-summary 3/4 testproj",
  ]);
});

test("an account at switchAccountAt gets no new call: the next one runs on another account", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
    maxIterations: 3,
    switchAccountAt: 90,
    notify: `printf '%s %s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_RUN" >> ${events}`,
    notifyEvents: EVERY_LOOP_EVENT,
  });
  const clock = Date.parse("2026-10-07T18:00:00Z");
  const tokens: string[] = [];
  const restore = withAccounts({ tempo: "tok-tempo", osobni: "tok-osobni" });
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        now: () => clock,
        runAgent: async (options) => {
          tokens.push(tokenOf(options));
          if (tokens.length > 1) return okResult();
          rateLimit(options, {
            status: "allowed_warning",
            resetsAt: clock / 1000 + 3600,
            isUsingOverage: false,
            unifiedWindows: {
              five_hour: { utilization: 0.92, resetsAt: clock / 1000 + 3600 },
              seven_day: { utilization: 0.3, resetsAt: clock / 1000 + 86400 },
            },
          });
          assert.equal(options.signal?.aborted, false, "a warning alone does not abort the call");
          return issueDoneResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    restore();
  }
  assert.deepEqual(tokens, ["tok-tempo", "tok-osobni"]);
  assert.ok(eventLines(events).includes("account-switch 1/1"));
});

test("review and fix rounds run on the account the loop switched to", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = reviewConfig(root, "run", events, undefined, 1);
  const seen: { phase: string; token: string }[] = [];
  let reviews = 0;
  const restore = withAccounts({ tempo: "tok-tempo", osobni: "tok-osobni" });
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        runAgent: async (options) => {
          const phase = options.promptFile?.includes("review")
            ? "review"
            : options.name?.startsWith("fix")
              ? "fix"
              : "implement";
          seen.push({ phase, token: tokenOf(options) });
          if (phase === "implement" && seen.length === 1) {
            rateLimit(options, {
              status: "allowed",
              unifiedWindows: {
                five_hour: { utilization: 0.97, resetsAt: Date.now() / 1000 + 3600 },
              },
            });
            return issueDoneResult();
          }
          if (phase === "review") {
            reviews++;
            return reviews === 1
              ? {
                  stdout: `<fix-prs>7</fix-prs>\n${FIX_NEEDED_SIGNAL}`,
                  completionSignal: FIX_NEEDED_SIGNAL,
                  iterations: [{}],
                  commits: [],
                }
              : { stdout: "", completionSignal: REVIEW_DONE_SIGNAL, iterations: [{}], commits: [] };
          }
          if (phase === "fix")
            return { stdout: "", completionSignal: FIX_DONE_SIGNAL, iterations: [{}], commits: [] };
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError,
    );
  } finally {
    restore();
  }
  assert.deepEqual(
    seen.map((call) => `${call.phase}:${call.token}`),
    [
      "implement:tok-tempo",
      "implement:tok-osobni",
      "review:tok-osobni",
      "fix:tok-osobni",
      "review:tok-osobni",
    ],
  );
});

// The loop's GitHub identity: startGithubAuth (githubapp.test.mts covers it)
// decides the agent's GitHub environment, and its failure ends the start.

const APP_CONFIG = {
  review: false,
  project: "appproj",
  keychain: {},
  githubApp: {
    slug: "firebird-aiq-agent",
    appId: "6169637",
    installationId: "191716787",
    privateKeyKeychainService: "aiq.github.app.firebird.private-key",
  },
  maxRuns: 1,
};

test("with an App the agent gets the gh config, not a token in its environment", async () => {
  const root = makeRepoRoot();
  let seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0] | undefined;
  let asked: unknown;
  await assert.rejects(
    runSupervisor(normalizeConfig(APP_CONFIG), root, {
      ...baseDeps,
      startGithubAuth: async (config) => {
        asked = config.githubApp?.slug;
        return {
          agentEnv: { GH_TOKEN: "", GH_CONFIG_DIR: "/run/sandcastle-gh" },
          mounts: [{ hostPath: root, sandboxPath: "/run/sandcastle-gh", readonly: true }],
          stop: () => {},
        };
      },
      runAgent: async (options) => {
        seen = options;
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.equal(asked, "firebird-aiq-agent");
  const sandbox = seen?.sandbox as unknown as { env: Record<string, string> };
  assert.equal(sandbox.env.GH_TOKEN, "");
  assert.equal(sandbox.env.GH_CONFIG_DIR, "/run/sandcastle-gh");
});

test("a GitHub identity that cannot be set up ends the start before any gh call or run", async () => {
  const root = makeRepoRoot();
  const ghCalls: string[][] = [];
  await assert.rejects(
    runSupervisor(normalizeConfig(APP_CONFIG), root, {
      ...baseDeps,
      ghOutput: (args) => {
        ghCalls.push(args);
        return "";
      },
      startGithubAuth: async () => {
        throw new Error("GitHub issued no token for App firebird-aiq-agent: HTTP 401");
      },
      runAgent: async () => assert.fail("no run without a GitHub identity"),
    }),
    (e: unknown) => e instanceof ExitError && e.code === 1,
  );
  assert.deepEqual(ghCalls, []);
});

test("a signal while the token is being issued ends the loop without a notifier", async () => {
  const root = makeRepoRoot();
  let onStop: ((signal: string) => Promise<void>) | undefined;
  let stopExit: unknown;
  await assert.rejects(
    runSupervisor(normalizeConfig(APP_CONFIG), root, {
      ...baseDeps,
      onStopSignal: (handler) => {
        onStop = handler;
      },
      startGithubAuth: async () => {
        await onStop?.("SIGTERM").catch((e: unknown) => {
          stopExit = e;
        });
        return { agentEnv: {}, mounts: [], stop: () => {} };
      },
      runAgent: async () => assert.fail("no run after a stop"),
    }),
    (e: unknown) => e instanceof ExitError && e.code === 1,
  );
  assert.ok(stopExit instanceof ExitError && stopExit.code === 143);
});

// The batch plan (#116). Three single-issue themes unless a test says otherwise.
const PLAN_BRANCH = "backlog/plan";
const planResult = (
  order: string,
  reason = "ordered by what the others build on",
): AgentRunResult => ({
  stdout: `<plan-order>${order}</plan-order>\n<plan-reason>${reason}</plan-reason>\n${PLAN_DONE_SIGNAL}`,
  completionSignal: PLAN_DONE_SIGNAL,
  iterations: [{}],
  commits: [],
});

/** A themed start over a backlog the test may change; returns the branches the agent got, in order. */
async function plannedStart(
  root: string,
  config: HarnessConfig,
  ready: () => Backlog["ready"],
  onAgent: (branch: string, promptFile: string) => AgentRunResult,
  more: Partial<Parameters<typeof runSupervisor>[2]> = {},
): Promise<string[]> {
  const branches: string[] = [];
  await unpinned(() =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: ghWithPrs([]),
        backlog: () => ({ ready: ready(), tracking: [] }),
        runAgent: async (options) => {
          const branch = (options.branchStrategy as { branch: string }).branch;
          branches.push(branch);
          return onAgent(branch, String(options.promptFile));
        },
        ...more,
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  return branches;
}

const issueOf = (branch: string) => Number(branch.split("-").at(-1));

test("an issue labelled priority starts the batch, whatever its number", async () => {
  const root = makeRepoRoot();
  const { config } = themeConfig(root, 4);
  const open = new Map<number, Backlog["ready"][number]>([
    [3, { number: 3 }],
    [4, { number: 4 }],
    [9, { number: 9, priority: true }],
  ]);
  const branches = await plannedStart(
    root,
    config,
    () => [...open.values()],
    (branch) => {
      open.delete(issueOf(branch));
      return issueDoneResult();
    },
  );
  assert.deepEqual(branches, ["backlog/issue-9", "backlog/issue-3", "backlog/issue-4"]);
});

test("a label or an issue added while a theme runs changes the next choice, not the running theme", async (t) => {
  const root = makeRepoRoot();
  const { config } = themeConfig(root, 5);
  const logged = t.mock.method(console, "log", () => {});
  const open = new Map<number, Backlog["ready"][number]>([
    [3, { number: 3 }],
    [4, { number: 4 }],
    [5, { number: 5 }],
  ]);
  const branches = await plannedStart(
    root,
    config,
    () => [...open.values()],
    (branch) => {
      if (branch === "backlog/issue-3") {
        // While #3 is worked on: #5 gets the priority label and #2 is filed.
        open.set(5, { number: 5, priority: true });
        open.set(2, { number: 2 });
        // The theme goes on to its end; a second run on it would show here.
      }
      open.delete(issueOf(branch));
      return issueDoneResult();
    },
  );
  assert.deepEqual(branches, [
    "backlog/issue-3",
    "backlog/issue-5",
    "backlog/issue-2",
    "backlog/issue-4",
  ]);
  const plans = logged.mock.calls
    .map((call) => String(call.arguments[0]))
    .filter((line) => line.includes("Batch plan: 1."));
  assert.match(
    plans[0],
    /Batch plan: 1\. backlog\/issue-3 \(#3; age\) 2\. backlog\/issue-4 \(#4; age\) 3\. backlog\/issue-5 \(#5; age\)\. Order: /,
  );
  assert.match(
    plans[1],
    /Batch plan: 1\. backlog\/issue-5 \(#5; priority\) 2\. backlog\/issue-2 \(#2; age\) 3\. backlog\/issue-4 \(#4; age\)\./,
  );
});

const threeIssues = () =>
  new Map<number, Backlog["ready"][number]>(
    [3, 4, 5].map((number) => [number, { number, stamp: "t1" }]),
  );

test("the model orders what the hard conditions leave open, once per set of issues, in a session of its own", async () => {
  const root = makeRepoRoot();
  const { config } = themeConfig(root, 5, { model: "sonnet" });
  const open = threeIssues();
  let planPrompt = "";
  const branches = await plannedStart(
    root,
    config,
    () => [...open.values()],
    (branch, promptFile) => {
      if (branch === PLAN_BRANCH) {
        planPrompt = readFileSync(promptFile, "utf8");
        return planResult("5 4 3");
      }
      open.delete(issueOf(branch));
      return issueDoneResult();
    },
  );
  // One plan session: the proposal holds for the themes after the first.
  assert.deepEqual(branches, [
    PLAN_BRANCH,
    "backlog/issue-5",
    "backlog/issue-4",
    "backlog/issue-3",
  ]);
  assert.match(planPrompt, /any\(\[3,4,5\]\[\]; \. == \$n\)/);
  const records = runRecords(root);
  const sessions = records.filter((r) => r.type === "session");
  assert.deepEqual(
    sessions.map((r) => [r.phase, r.model]),
    [
      ["plan", "sonnet"],
      ["implement", config.model],
      ["implement", config.model],
      ["implement", config.model],
    ],
  );
  // Every loop-start has its end, the theme the plan passed over included.
  assert.deepEqual(
    records.filter((r) => r.type === "loop-start").map((r) => r.branch),
    ["backlog/issue-3", "backlog/issue-5", "backlog/issue-4", "backlog/issue-3"],
  );
  assert.equal(
    records.find((r) => r.type === "loop-end")?.outcome,
    "not started, the batch plan starts with backlog/issue-5",
  );
});

test("an issue changed or added after the proposal gets the model asked again", async () => {
  const root = makeRepoRoot();
  const { config } = themeConfig(root, 6, { model: "sonnet" });
  const open = threeIssues();
  open.set(6, { number: 6, stamp: "t1" });
  let asked = 0;
  const branches = await plannedStart(
    root,
    config,
    () => [...open.values()],
    (branch) => {
      if (branch === PLAN_BRANCH) return planResult(++asked === 1 ? "5 4 3 6" : "6 3 4");
      // While #5 is worked on, #4 is edited: the proposal no longer holds.
      if (branch === "backlog/issue-5") open.set(4, { number: 4, stamp: "t2" });
      open.delete(issueOf(branch));
      return issueDoneResult();
    },
  );
  assert.deepEqual(branches, [
    PLAN_BRANCH,
    "backlog/issue-5",
    PLAN_BRANCH,
    "backlog/issue-6",
    "backlog/issue-3",
    "backlog/issue-4",
  ]);
});

test("priority and dependencies hold against the model's order; one candidate needs no model", async () => {
  const root = makeRepoRoot();
  const { config } = themeConfig(root, 5, { model: "sonnet" });
  // #4 is the only priority issue: the first place is not open, nobody is asked.
  const open = new Map<number, Backlog["ready"][number]>([
    [3, { number: 3 }],
    [4, { number: 4, priority: true }],
    [5, { number: 5 }],
  ]);
  const branches = await plannedStart(
    root,
    config,
    () => [...open.values()],
    (branch) => {
      // Asked for the two left, the model puts #5 first.
      if (branch === PLAN_BRANCH) return planResult("5 3 4");
      open.delete(issueOf(branch));
      return issueDoneResult();
    },
  );
  assert.deepEqual(branches, [
    "backlog/issue-4",
    PLAN_BRANCH,
    "backlog/issue-5",
    "backlog/issue-3",
  ]);
});

for (const row of [
  {
    name: "fails",
    result: (): AgentRunResult => {
      throw new Error("agent crashed");
    },
  },
  { name: "names no order", result: (): AgentRunResult => ({ ...planResult(""), stdout: "" }) },
]) {
  test(`a plan session that ${row.name} leaves the order to the rules and the loop running`, async (t) => {
    const root = makeRepoRoot();
    const { config } = themeConfig(root, 5, { model: "sonnet" });
    const logged = t.mock.method(console, "log", () => {});
    const open = threeIssues();
    const branches = await plannedStart(
      root,
      config,
      () => [...open.values()],
      (branch) => {
        if (branch === PLAN_BRANCH) return row.result();
        open.delete(issueOf(branch));
        return issueDoneResult();
      },
    );
    assert.deepEqual(
      branches.filter((branch) => branch !== PLAN_BRANCH),
      ["backlog/issue-3", "backlog/issue-4", "backlog/issue-5"],
    );
    assert.ok(
      logged.mock.calls.some((call) =>
        String(call.arguments[0]).includes("ordering by the rules alone"),
      ),
    );
  });
}

test("the plan and its reason reach the webhook with every event, and the draft opens for the planned theme", async () => {
  const root = makeRepoRoot();
  const config = normalizeConfig({
    review: false,
    plan: { model: "sonnet" },
    project: "hookproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
    webhook: { url: HOOK_URL, secretKeychainService: "test.hook" },
  });
  const ghCalls: string[][] = [];
  const posted: Posted[] = [];
  await withHookSecret(() =>
    unpinned(() =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          ...hookDeps,
          fetch: captureFetch(posted),
          gh: () => {},
          ghOutput: batchGhWith(ghCalls, [["pr list --state open", "[]"]]),
          backlog: () => ({ ready: [{ number: 3 }, { number: 5 }], tracking: [] }),
          commitMessage: () => "",
          runAgent: async (options) =>
            (options.branchStrategy as { branch: string }).branch === PLAN_BRANCH
              ? planResult("5 3", "#5 changes the schema #3 reads.")
              : okResult(),
        }),
        (e: unknown) => e instanceof ExitError,
      ),
    ),
  );
  // No draft for the theme the plan passed over.
  assert.equal(createdHeads(ghCalls)[0], "backlog/issue-5");
  const started = posted.find((p) => p.body.typ === "run-started")?.body ?? {};
  assert.equal(started.vetev, "backlog/issue-5");
  assert.equal(started.plan, "1. backlog/issue-5 (#5; model) 2. backlog/issue-3 (#3; model)");
  assert.equal(started.plan_duvod, "#5 changes the schema #3 reads.");
});

// Fix rounds (#116): one by default; a later one only for a blocking finding.
async function reviewedRun(
  config: HarnessConfig,
  root: string,
  review: (nth: number) => AgentRunResult,
  ghOutput: (args: string[]) => string = baseDeps.ghOutput,
) {
  const phases: string[] = [];
  const ghCalls: string[][] = [];
  const fixPrompts: string[] = [];
  let reviews = 0;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: (args) => void ghCalls.push(args),
      ghOutput,
      runAgent: async (options) => {
        const phase = phaseOf(options);
        phases.push(phase);
        if (phase === "implement") return okResult();
        if (phase === "review") return review(++reviews);
        fixPrompts.push(readFileSync(options.promptFile ?? "", "utf8"));
        return fixDone();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  const comments = ghCalls.filter((c) => c[1] === "comment").map((c) => [c[2], c[4]]);
  return { phases, ghCalls, fixPrompts, comments };
}

test("by default one fix round: a blocking finding left after it goes to the merge pass, not into a second round", async () => {
  const root = makeRepoRoot();
  const config = reviewConfig(root, "run", join(root, "events.txt"));
  const { phases, comments } = await reviewedRun(config, root, () => fixNeeded("9", "9"));
  assert.deepEqual(phases, ["implement", "review", "fix", "review"]);
  assert.equal(comments.length, 1);
  assert.match(
    comments[0][1],
    /Blocking or major review findings left after 1 fix round; left to the merge pass/,
  );
});

test("with maxFixRounds 2 there is no second round without a blocking finding", async () => {
  const root = makeRepoRoot();
  const config = reviewConfig(root, "run", join(root, "events.txt"), undefined, 2);
  // Major findings only, before and after the round.
  const { phases, comments } = await reviewedRun(config, root, () => fixNeeded("9"));
  assert.deepEqual(phases, ["implement", "review", "fix", "review"]);
  assert.equal(comments.length, 1);
  assert.equal(comments[0][0], "9");
  assert.match(
    comments[0][1],
    /Major review findings left after 1 fix round, none of them blocking; left to the merge pass/,
  );
});

test("with maxFixRounds 2 the second round takes only the PR with a blocking finding", async () => {
  const root = makeRepoRoot();
  const config = reviewConfig(root, "run", join(root, "events.txt"), undefined, 2);
  const { phases, ghCalls, fixPrompts, comments } = await reviewedRun(config, root, (nth) =>
    nth === 3 ? reviewDone() : fixNeeded("9 12", "9"),
  );
  assert.deepEqual(phases, ["implement", "review", "fix", "review", "fix", "review"]);
  assert.match(fixPrompts[0], /for pr in 9 12; do gh pr view/);
  assert.match(fixPrompts[0], /Fix every `blocking` and every `major` finding/);
  assert.match(fixPrompts[1], /for pr in 9; do gh pr view/);
  assert.match(fixPrompts[1], /This round runs for those only/);
  // #12 went to the merge pass after the first round; #9 was fixed and confirmed.
  assert.deepEqual(
    ghCalls.filter((c) => c[1] === "ready").map((c) => c[2]),
    ["12"],
  );
  assert.deepEqual(
    comments.map((c) => c[0]),
    ["12"],
  );
});

// A finding in code the PR does not change (#116): an issue, no code change.
const OUTSIDE_FINDING = [
  '<outside-diff pr="9" file="src/dates.ts" title="parseDate accepts month 13">',
  "src/dates.ts:41 has no range check; `parseDate('2026-13-01')` returns January 2027.",
  "</outside-diff>",
].join("\n");

test("a finding outside the PR's diff becomes one needs-triage issue: no fix round, no code change, no duplicate", async () => {
  const root = makeRepoRoot();
  // A review after every issue: the same finding comes back in the second review.
  const config = reviewConfig(root, "issue", join(root, "events.txt"));
  const created: string[][] = [];
  const filedBodies: string[] = [];
  const filed = () =>
    JSON.stringify(
      filedBodies.map((body, at) => ({
        number: 70 + at,
        body,
        author: { login: "sandcastle-bot" },
      })),
    );
  const answers: Record<string, (args: string[]) => string> = {
    // Every issue pushes a commit of its own to the batch PR.
    "pr list": () =>
      batchPrList([
        {
          number: 9,
          head: "test/supervisor-batch",
          oid: `a${phases.filter((phase) => phase === "implement").length}`,
        },
      ]),
    "issue list": (args) => (args.includes("needs-triage") ? filed() : baseDeps.ghOutput(args)),
    "issue create": (args) => {
      created.push(args);
      filedBodies.push(args[args.indexOf("--body") + 1]);
      return "https://github.com/o/r/issues/70";
    },
  };
  const ghOutput = (args: string[]): string =>
    (answers[args.slice(0, 2).join(" ")] ?? baseDeps.ghOutput)(args);
  const phases: string[] = [];
  const ghCalls: string[][] = [];
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      gh: (args) => void ghCalls.push(args),
      ghOutput,
      runAgent: async (options) => {
        const phase = phaseOf(options);
        phases.push(phase);
        if (phase === "implement") return issueDoneResult();
        return {
          ...reviewDone(),
          stdout: `review posted\n${OUTSIDE_FINDING}\n${REVIEW_DONE_SIGNAL}`,
        };
      },
    }),
    (e: unknown) => e instanceof ExitError,
  );
  // Two reviews found it; no fix session ran for it.
  assert.deepEqual(phases, ["implement", "review", "implement", "review"]);
  assert.equal(created.length, 1);
  const [issue] = created;
  assert.equal(issue[issue.indexOf("--title") + 1], "parseDate accepts month 13");
  assert.equal(issue[issue.indexOf("--label") + 1], "needs-triage");
  assert.match(issue[issue.indexOf("--body") + 1], /review of #9, in code that PR does not change/);
  // The PR is neither handed over nor commented for it.
  assert.deepEqual(
    ghCalls.filter((c) => c[0] === "pr" && (c[1] === "comment" || c[1] === "ready")),
    [],
  );
});

test("a finding outside the diff next to findings in it: the issue is filed, the fix round is told to leave it", async () => {
  const root = makeRepoRoot();
  const config = reviewConfig(root, "run", join(root, "events.txt"));
  const created: string[][] = [];
  const ghOutput = (args: string[]): string => {
    const verb = args.slice(0, 2).join(" ");
    if (verb === "issue list" && args.includes("needs-triage")) return "[]";
    if (verb === "issue create") {
      created.push(args);
      return "https://github.com/o/r/issues/70";
    }
    return baseDeps.ghOutput(args);
  };
  const { phases, fixPrompts } = await reviewedRun(
    config,
    root,
    (nth) =>
      nth === 1
        ? { ...fixNeeded("9", "9"), stdout: `${OUTSIDE_FINDING}\n${fixNeeded("9", "9").stdout}` }
        : reviewDone(),
    ghOutput,
  );
  assert.deepEqual(phases, ["implement", "review", "fix", "review"]);
  assert.equal(created.length, 1);
  assert.match(
    fixPrompts[0],
    /A finding about code the PR's diff does not change[^\n]*change no code for it/,
  );
});

// Model text that leaves the machine (#138): secrets out before it is cut or signed.
const LEAKED = "ghs_leakedInstallationToken123";

async function withGhToken<T>(token: string, body: () => Promise<T>): Promise<T> {
  const before = process.env.GH_TOKEN;
  process.env.GH_TOKEN = token;
  try {
    return await body();
  } finally {
    process.env.GH_TOKEN = before;
  }
}

test("an issue filed for a finding outside the diff carries no secret the loop holds", async () => {
  const root = makeRepoRoot();
  const config = reviewConfig(root, "run", join(root, "events.txt"));
  const created: string[][] = [];
  const ghOutput = (args: string[]): string => {
    const verb = args.slice(0, 2).join(" ");
    if (verb === "issue list" && args.includes("needs-triage")) return "[]";
    if (verb === "issue create") {
      created.push(args);
      return "https://github.com/o/r/issues/70";
    }
    return baseDeps.ghOutput(args);
  };
  // The token sits where a cut to length would split it: at the end of a long title.
  const stdout = [
    `<outside-diff pr="9" file="src/${LEAKED}.ts" title="${"x".repeat(100)} ${LEAKED}">`,
    `curl -H "Authorization: Bearer ${LEAKED}" fails with 500.`,
    "</outside-diff>",
    REVIEW_DONE_SIGNAL,
  ].join("\n");
  await withGhToken(LEAKED, () =>
    reviewedRun(config, root, () => ({ ...reviewDone(), stdout }), ghOutput),
  );
  assert.equal(created.length, 1);
  const sent = created[0].join("\n");
  assert.doesNotMatch(sent, /ghs_/);
  assert.match(sent, /Authorization: Bearer \[redacted\]/);
});

test("the webhook body carries no secret: the model's plan reason and every other text are redacted before signing", async () => {
  const root = makeRepoRoot();
  const config = normalizeConfig({
    review: false,
    plan: { model: "sonnet" },
    project: "hookproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
    webhook: { url: HOOK_URL, secretKeychainService: "test.hook" },
  });
  const posted: Posted[] = [];
  // The token ends past the 500 characters the reason is cut to.
  const reason = `${"because ".repeat(61)}${LEAKED}`;
  await withGhToken(LEAKED, () =>
    withHookSecret(() =>
      unpinned(() =>
        assert.rejects(
          runSupervisor(config, root, {
            ...baseDeps,
            ...hookDeps,
            fetch: captureFetch(posted),
            gh: () => {},
            ghOutput: batchGhWith([], [["pr list --state open", "[]"]]),
            backlog: () => ({ ready: [{ number: 3 }, { number: 5 }], tracking: [] }),
            commitMessage: () => `feat: ${LEAKED}`,
            runAgent: async (options) =>
              (options.branchStrategy as { branch: string }).branch === PLAN_BRANCH
                ? planResult("5 3", reason)
                : okResult(),
          }),
          (e: unknown) => e instanceof ExitError,
        ),
      ),
    ),
  );
  const started = posted.find((p) => p.body.typ === "run-started");
  assert.ok(started);
  assert.match(String(started.body.plan_duvod), /^because because /);
  assert.ok(posted.length > 1);
  for (const p of posted) assert.doesNotMatch(p.raw, /ghs_/, String(p.body.typ));
});

test("an OTLP header the agent quotes in a finding does not reach the issue, whole or in part", async () => {
  const root = makeRepoRoot();
  const config = reviewConfig(root, "run", join(root, "events.txt"));
  const created: string[][] = [];
  const ghOutput = (args: string[]): string => {
    const verb = args.slice(0, 2).join(" ");
    if (verb === "issue list" && args.includes("needs-triage")) return "[]";
    if (verb === "issue create") {
      created.push(args);
      return "https://github.com/o/r/issues/70";
    }
    return baseDeps.ghOutput(args);
  };
  const credential = Buffer.from("otlp-user:otlp-pass").toString("base64");
  const stdout = [
    '<outside-diff pr="9" file="src/otel.ts" title="exporter logs its headers">',
    `The log shows Authorization=Basic ${credential} and, decoded for curl, "Authorization: Basic ${credential}".`,
    "</outside-diff>",
    REVIEW_DONE_SIGNAL,
  ].join("\n");
  const before = process.env.SANDCASTLE_OTLP_HEADER;
  process.env.SANDCASTLE_OTLP_HEADER = `Authorization=Basic ${credential}`;
  try {
    await reviewedRun(config, root, () => ({ ...reviewDone(), stdout }), ghOutput);
  } finally {
    if (before === undefined) delete process.env.SANDCASTLE_OTLP_HEADER;
    else process.env.SANDCASTLE_OTLP_HEADER = before;
  }
  assert.equal(created.length, 1);
  const sent = created[0].join("\n");
  assert.ok(!sent.includes(credential), sent);
  assert.match(sent, /The log shows \[redacted\] and/);
});

// The loop's end on themes that wait for a merge, as the phone gets it by
// default (#137): needs-human only when no webhook delivered it, and one end
// message that is a stop, not a finished backlog.
for (const row of [
  { name: "with a webhook that delivers", hook: true, expected: ["stopped"] },
  { name: "without a webhook", hook: false, expected: ["needs-human", "stopped"] },
]) {
  test(`a loop that ends waiting for an unmerged PR, default notify selection, ${row.name}`, async () => {
    const root = makeRepoRoot();
    const { config, messages } = defaultNotifyConfig(root, {
      plan: false,
      maxRuns: 1,
      ...(row.hook ? { webhook: { url: HOOK_URL, secretKeychainService: "test.hook" } } : {}),
    });
    const full = join(root, "full.txt");
    config.notify = `${config.notify}; printf '%s\\n' "$SANDCASTLE_MESSAGE" >> ${full}`;
    const posted: Posted[] = [];
    await withHookSecret(() =>
      unpinned(() =>
        assert.rejects(
          runSupervisor(config, root, {
            ...baseDeps,
            ...hookDeps,
            fetch: captureFetch(posted),
            gh: () => {},
            ghOutput: batchGhWith([], UNMERGED_PREDECESSOR),
            backlog: () => ({ ready: [{ number: 414, predecessors: [413] }], tracking: [] }),
            commitMessage: () => "",
            runAgent: async () => assert.fail("no theme is workable"),
          }),
          (e: unknown) => e instanceof ExitError && e.code === 0,
        ),
      ),
    );
    assert.deepEqual(
      eventLines(messages).map((line) => line.split(" ")[0]),
      row.expected,
    );
    assert.equal(
      posted.some((p) => p.body.typ === "needs-human"),
      row.hook,
    );
    const text = readFileSync(full, "utf8");
    assert.match(text, /needs a human, the remaining themes wait for unmerged PRs #419/);
    assert.doesNotMatch(text, /backlog empty/);
  });
}

// Run isolation (run-dir.mts, ADR-0003): the launcher passes the run's id and
// variables through the environment of the tmux session.
const RUN_VARS = {
  SANDCASTLE_RUN_ID: "r7",
  SANDCASTLE_DB_NAME: "testproj-r7",
  SANDCASTLE_DB_PORT: "21022",
  SANDCASTLE_PORT_BASE: "21023",
};

async function asRun<T>(vars: Record<string, string>, body: () => Promise<T>): Promise<T> {
  Object.assign(process.env, vars);
  try {
    return await body();
  } finally {
    for (const name of Object.keys(RUN_VARS)) delete process.env[name];
  }
}

const runConfig = (root: string, extra: Record<string, unknown> = {}) =>
  normalizeConfig({
    review: false,
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
    sandboxEnv: {
      DATABASE_URL: `postgres://app@egress-proxy:$SANDCASTLE_DB_PORT/$${"{"}SANDCASTLE_DB_NAME}`,
    },
    hostPostStop: [
      `echo "$SANDCASTLE_RUN_ID $SANDCASTLE_DB_NAME $SANDCASTLE_DB_PORT $SANDCASTLE_PORT_BASE" >> ${join(root, "post-stop.txt")}`,
    ],
    ...extra,
  });

/** What a fake was called with; the test has asserted the call by then. */
const must = <T,>(value: T | undefined): T => value as T;

type EgressOptionsSeen = Parameters<NonNullable<SupervisorDeps["createEgress"]>>[0];

test("a numbered run keeps its clone, logs, prompts, claim, network and proxy to itself", async () => {
  const root = makeRepoRoot();
  const config = runConfig(root, {
    perRunDatabase: true,
    egress: { hostPorts: ["$SANDCASTLE_DB_PORT", "$SANDCASTLE_PORT_BASE+1"] },
  });
  const prepared: string[] = [];
  let egressOptions: EgressOptionsSeen | undefined;
  let seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0] | undefined;
  const { egress: fakeEgress, ...deps } = baseDeps;
  await asRun(RUN_VARS, () =>
    assert.rejects(
      runSupervisor(config, root, {
        ...deps,
        prepareAgentRepo: (repoRoot, mainBranch, agentRepoPath) => {
          prepared.push(`${mainBranch} ${agentRepoPath}`);
          return join(repoRoot, agentRepoPath);
        },
        createEgress: (options) => {
          egressOptions = options;
          return { ...fakeEgress, network: options.network as string };
        },
        runAgent: async (options) => {
          seen = options;
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  const run = join(root, ".sandcastle", "runs", "r7");
  assert.deepEqual(prepared, ["main .sandcastle/runs/r7/agent-repo"]);
  assert.equal(must(seen).cwd, join(run, "agent-repo"));
  assert.equal(must(seen).promptFile, join(run, "prompts", "prompt.generated.md"));
  // The logs are outside the run's directory: they stay when it is removed.
  const logs = join(root, ".sandcastle", "logs", "runs", "r7");
  const logging = must(seen).logging as { path: string };
  assert.ok(logging.path.startsWith(logs + sep), logging.path);
  assert.equal(existsSync(join(logs, "runs.jsonl")), true);
  assert.equal(readFileSync(join(run, "host-post-stop.claim"), "utf8"), "done\n");
  // Nothing of the run lands where run r0 keeps its own.
  assert.equal(existsSync(join(root, ".sandcastle", "logs", "runs.jsonl")), false);
  assert.equal(existsSync(join(root, ".sandcastle", "logs", "host-post-stop.claim")), false);
  assert.equal(existsSync(join(root, ".sandcastle", "prompt.generated.md")), false);
  assert.equal(existsSync(join(root, ".sandcastle", "agent-repo")), false);

  assert.equal(must(egressOptions).network, "sandcastle-egress-testproj-r7");
  assert.equal(must(egressOptions).container, "sandcastle-egress-proxy-testproj-r7");
  assert.equal(must(egressOptions).logPath, ".sandcastle/logs/runs/r7/egress.log");
  assert.deepEqual(must(egressOptions).hostPorts, [21022, 21024]);

  const sandbox = must(seen).sandbox as unknown as { env: Record<string, string> };
  for (const [name, value] of Object.entries(RUN_VARS))
    assert.equal(sandbox.env[name], value, name);
  assert.equal(sandbox.env.DATABASE_URL, "postgres://app@egress-proxy:21022/testproj-r7");
  assert.equal(readFileSync(join(root, "post-stop.txt"), "utf8"), "r7 testproj-r7 21022 21023\n");
});

test("two runs of one repo at once write to different places", async () => {
  const root = makeRepoRoot();
  const config = runConfig(root);
  const cwds: string[] = [];
  const prompts: string[] = [];
  for (const id of ["r7", "r8"]) {
    await asRun({ ...RUN_VARS, SANDCASTLE_RUN_ID: id, SANDCASTLE_DB_NAME: `testproj-${id}` }, () =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          prepareAgentRepo: (repoRoot, _main, agentRepoPath) => join(repoRoot, agentRepoPath),
          runAgent: async (options) => {
            cwds.push(options.cwd as string);
            prompts.push(options.promptFile as string);
            return okResult();
          },
        }),
        (e: unknown) => e instanceof ExitError && e.code === 0,
      ),
    );
  }
  assert.notEqual(cwds[0], cwds[1]);
  assert.notEqual(prompts[0], prompts[1]);
  for (const id of ["r7", "r8"])
    assert.equal(existsSync(join(root, ".sandcastle", "logs", "runs", id, "runs.jsonl")), true);
});

test("a start without a run id is run r0: today's paths and names, no run variables", async () => {
  const root = makeRepoRoot();
  const config = runConfig(root);
  const prepared: string[] = [];
  let egressOptions: EgressOptionsSeen | undefined;
  let seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0] | undefined;
  const { egress: fakeEgress, ...deps } = baseDeps;
  await assert.rejects(
    runSupervisor(config, root, {
      ...deps,
      prepareAgentRepo: (repoRoot, _main, agentRepoPath) => {
        prepared.push(agentRepoPath);
        return repoRoot;
      },
      createEgress: (options) => {
        egressOptions = options;
        return { ...fakeEgress, network: options.network as string };
      },
      runAgent: async (options) => {
        seen = options;
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(prepared, [".sandcastle/agent-repo"]);
  assert.equal(must(seen).promptFile, join(root, ".sandcastle", "prompt.generated.md"));
  assert.equal(existsSync(join(root, RUNS_LOG_PATH)), true);
  assert.equal(
    readFileSync(join(root, ".sandcastle", "logs", "host-post-stop.claim"), "utf8"),
    "done\n",
  );
  assert.equal(existsSync(join(root, ".sandcastle", "runs")), false);
  assert.equal(must(egressOptions).network, "sandcastle-egress-testproj");
  assert.equal(must(egressOptions).container, "sandcastle-egress-proxy-testproj");
  assert.equal(must(egressOptions).logPath, ".sandcastle/logs/egress.log");
  const sandbox = must(seen).sandbox as unknown as { env: Record<string, string> };
  for (const name of Object.keys(RUN_VARS)) assert.equal(name in sandbox.env, false, name);
  // sandboxEnv goes in as written.
  assert.equal(
    sandbox.env.DATABASE_URL,
    `postgres://app@egress-proxy:$SANDCASTLE_DB_PORT/$${"{"}SANDCASTLE_DB_NAME}`,
  );
  assert.equal(readFileSync(join(root, "post-stop.txt"), "utf8"), "   \n");
});

test("a numbered run puts itself on record: resources.json with its pid, database and containers, labels on its network", async () => {
  const root = makeRepoRoot();
  const config = runConfig(root, { perRunDatabase: true });
  let egressOptions: EgressOptionsSeen | undefined;
  const proxy = "1".repeat(64);
  const agent = "2".repeat(64);
  let agentUp = false;
  let askedNetwork: string | undefined;
  const { egress: fakeEgress, ...deps } = baseDeps;
  await asRun(RUN_VARS, () =>
    assert.rejects(
      runSupervisor(config, root, {
        ...deps,
        createEgress: (options) => {
          egressOptions = options;
          return { ...fakeEgress, network: options.network as string };
        },
        runContainers: async (where) => {
          askedNetwork = where.network;
          return agentUp ? [proxy, agent] : [proxy];
        },
        runAgent: async () => {
          agentUp = true;
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  assert.deepEqual(egressOptions?.labels, {
    "sandcastle.project": "testproj",
    "sandcastle.run": "r7",
    "sandcastle.repo": root,
  });
  const resources = JSON.parse(
    readFileSync(join(root, ".sandcastle", "runs", "r7", "resources.json"), "utf8"),
  );
  assert.equal(resources.runId, "r7");
  assert.equal(resources.pid, process.pid);
  assert.equal(typeof resources.pidStartedAt, "string");
  assert.ok(!Number.isNaN(Date.parse(resources.startedAt)));
  assert.equal(resources.network, "sandcastle-egress-testproj-r7");
  assert.equal(resources.proxy, "sandcastle-egress-proxy-testproj-r7");
  assert.deepEqual(resources.db, {
    name: RUN_VARS.SANDCASTLE_DB_NAME,
    port: Number(RUN_VARS.SANDCASTLE_DB_PORT),
  });
  assert.deepEqual(resources.containers, [proxy, agent]);
  assert.equal(askedNetwork, "sandcastle-egress-testproj-r7");
  // A numbered run refuses a network that is not its own (egress.mts).
  assert.equal(egressOptions?.requireLabels, true);
});

test("run r0 writes no resources.json, and its network is labelled as r0's", async () => {
  const root = makeRepoRoot();
  let egressOptions: EgressOptionsSeen | undefined;
  const { egress: fakeEgress, ...deps } = baseDeps;
  await assert.rejects(
    runSupervisor(runConfig(root), root, {
      ...deps,
      createEgress: (options) => {
        egressOptions = options;
        return { ...fakeEgress, network: options.network as string };
      },
      runContainers: async () => ["1".repeat(64)],
      runAgent: async () => okResult(),
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.equal(egressOptions?.labels?.["sandcastle.run"], "r0");
  // Run r0 goes on using the network its project always had, labelled or not.
  assert.equal(egressOptions?.requireLabels, false);
  assert.equal(existsSync(join(root, ".sandcastle", "resources.json")), false);
  assert.equal(existsSync(join(root, ".sandcastle", "runs")), false);
});

test("a numbered run with egress off records the containers that mount its clone", async () => {
  const root = makeRepoRoot();
  const config = runConfig(root, { perRunDatabase: true, egress: { enabled: false } });
  const agent = "2".repeat(64);
  let askedFor: string[] = [];
  let agentUp = false;
  await asRun(RUN_VARS, () =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        prepareAgentRepo: (repoRoot, _main, agentRepoPath) => join(repoRoot, agentRepoPath),
        runContainers: async (where) => {
          assert.equal(where.network, undefined);
          askedFor = where.dirs;
          return agentUp ? [agent] : [];
        },
        runAgent: async () => {
          agentUp = true;
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  assert.ok(
    askedFor.includes(join(root, ".sandcastle", "runs", "r7", "agent-repo")),
    String(askedFor),
  );
  const resources = JSON.parse(
    readFileSync(join(root, ".sandcastle", "runs", "r7", "resources.json"), "utf8"),
  );
  assert.deepEqual(resources.containers, [agent]);
});

test("a numbered run whose network is another run's ends before any agent run, and takes its stack down", async () => {
  const root = makeRepoRoot();
  const config = runConfig(root, { perRunDatabase: true });
  const { egress: fakeEgress, ...deps } = baseDeps;
  const logged: string[] = [];
  const originalLog = console.log;
  console.log = (line: unknown) => void logged.push(String(line));
  try {
    await asRun(RUN_VARS, () =>
      assert.rejects(
        runSupervisor(config, root, {
          ...deps,
          createEgress: (options) => ({
            ...fakeEgress,
            network: options.network as string,
            ensure: () => {
              throw new Error(
                "Docker network sandcastle-egress-testproj-r7 exists and is not run r7's",
              );
            },
          }),
          runAgent: async () => assert.fail("no agent run on a network that is not the run's"),
        }),
        (e: unknown) => e instanceof ExitError && e.code === 1,
      ),
    );
  } finally {
    console.log = originalLog;
  }
  assert.match(logged.join("\n"), /exists and is not run r7's/);
  assert.equal(readFileSync(join(root, "post-stop.txt"), "utf8").trim().split(" ")[0], "r7");
});

test("a docker that does not answer does not hold the loop: recording the run's containers is given up on", async () => {
  const root = makeRepoRoot();
  const config = runConfig(root, { perRunDatabase: true });
  let asked = 0;
  const began = Date.now();
  await asRun(RUN_VARS, () =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        runContainers: () => {
          asked += 1;
          return new Promise<string[]>(() => {});
        },
        runContainersWaitMs: 20,
        runAgent: async () => okResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  // Asked, never answered: nothing is on record and the run went on.
  assert.equal(asked, 1);
  assert.ok(Date.now() - began < 4_000);
  const resources = JSON.parse(
    readFileSync(join(root, ".sandcastle", "runs", "r7", "resources.json"), "utf8"),
  );
  assert.deepEqual(resources.containers, []);
});

test("a docker that fails does not end the run", async () => {
  const root = makeRepoRoot();
  await asRun(RUN_VARS, () =>
    assert.rejects(
      runSupervisor(runConfig(root, { perRunDatabase: true }), root, {
        ...baseDeps,
        runContainers: async () => {
          throw new Error("Cannot connect to the Docker daemon");
        },
        runAgent: async () => okResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
});

/** Runs a loop with an App under a throwaway home; returns the gh config directory the loop was given. */
async function appRunGhDir(home: string, root: string, numbered: boolean): Promise<string> {
  let dir = join(home, "gh-r0");
  const body = () =>
    assert.rejects(
      runSupervisor(normalizeConfig(APP_CONFIG), root, {
        ...baseDeps,
        startGithubAuth: async (_config, options) => {
          dir = options.dir ?? dir;
          mkdirSync(dir, { recursive: true });
          return { agentEnv: {}, mounts: [], stop: () => {} };
        },
        runAgent: async () => okResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  const realHome = process.env.HOME as string;
  process.env.HOME = home;
  try {
    await (numbered ? asRun(RUN_VARS, body) : body());
  } finally {
    process.env.HOME = realHome;
  }
  return dir;
}

test("a numbered run with an App marks its gh config directory as its own", async () => {
  const home = mkdtempSync(join(tmpdir(), "supervisor-home-"));
  const root = makeRepoRoot();
  const dir = await appRunGhDir(home, root, true);
  assert.equal(dir, join(home, ".cache", "sandcastle", "github-app", "appproj-r7"));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "sandcastle-run.json"), "utf8")), {
    project: "appproj",
    runId: "r7",
    repoRoot: root,
  });
});

test("run r0 with an App leaves its gh config directory unmarked", async () => {
  const home = mkdtempSync(join(tmpdir(), "supervisor-home-"));
  const dir = await appRunGhDir(home, makeRepoRoot(), false);
  assert.equal(existsSync(join(dir, "sandcastle-run.json")), false);
});

// The Dispatcher's runs (src/commands/, ADR-0004): a numbered run reports to
// nobody but its own state.json and result.json, which `status` reads.
async function withEnv<T>(
  vars: Record<string, string | undefined>,
  body: () => Promise<T>,
): Promise<T> {
  const before = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  const set = (values: Record<string, string | undefined>): void => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  set(vars);
  try {
    return await body();
  } finally {
    set(before);
  }
}

const dispatchConfig = (root: string, extra: Record<string, unknown> = {}) =>
  normalizeConfig({
    review: false,
    plan: { model: "claude-sonnet-4-5" },
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 3,
    webhook: { url: HOOK_URL, secretKeychainService: "test.hook" },
    notify: `printf '%s\\n' "$SANDCASTLE_EVENT" >> ${join(root, "events.txt")}`,
    notifyEvents: EVERY_LOOP_EVENT,
    ...extra,
  });

const runRecord = (root: string, runId: string, file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(root, ".sandcastle", "logs", "runs", runId, file), "utf8"));
const hasRunRecord = (root: string, runId: string, file: string): boolean =>
  existsSync(join(root, ".sandcastle", "logs", "runs", runId, file));

const THEME_3_PIN = { SANDCASTLE_RUN_ID: "r7", SANDCASTLE_BRANCH: THEME_3 };
const COMPARE_FILES_3 = `${COMPARE_ISSUE_3} --jq [.files[].filename]`;

for (const row of [
  { name: "a start without a run id", env: {}, planned: true },
  { name: "a numbered run", env: { SANDCASTLE_RUN_ID: "r7" }, planned: false },
]) {
  test(`the plan phase and the webhook report: ${row.name} ${row.planned ? "has both" : "has neither"}`, async () => {
    const root = makeRepoRoot();
    const config = dispatchConfig(root);
    const open = new Set([3, 4]);
    const branches: string[] = [];
    const posted: Posted[] = [];
    await withHookSecret(() =>
      withEnv({ SANDCASTLE_BRANCH: undefined, SANDCASTLE_RUN_ID: undefined, ...row.env }, () =>
        assert.rejects(
          runSupervisor(config, root, {
            ...baseDeps,
            ...hookDeps,
            fetch: captureFetch(posted),
            ghOutput: ghWithPrs([]),
            backlog: () => ({ ready: [...open].map((number) => ({ number })), tracking: [] }),
            runAgent: async (options) => {
              const branch = (options.branchStrategy as { branch: string }).branch;
              branches.push(branch);
              if (branch === PLAN_BRANCH) return planResult("4 3");
              open.delete(issueOf(branch));
              return issueDoneResult();
            },
          }),
          (e: unknown) => e instanceof ExitError && e.code === 0,
        ),
      ),
    );
    assert.equal(branches.includes(PLAN_BRANCH), row.planned, branches.join(" "));
    assert.equal(posted.length > 0, row.planned, `${posted.length} webhook posts`);
    // The notify command is the repo's own and hears of both.
    assert.ok(eventLines(join(root, "events.txt")).includes("batch-summary"));
    assert.deepEqual([...branches].filter((b) => b !== PLAN_BRANCH).sort(), [THEME_3, THEME_4]);
    // Run r0 keeps no record of itself.
    assert.equal(hasRunRecord(root, "r7", "result.json"), !row.planned);
    assert.ok(!existsSync(join(root, ".sandcastle", "logs", "state.json")));
    assert.ok(!existsSync(join(root, ".sandcastle", "logs", "result.json")));
  });
}

test("a run on one theme writes where it stands while it works and its result at the end: a PR", async () => {
  const root = makeRepoRoot();
  const config = dispatchConfig(root);
  let clock = Date.parse("2026-12-16T10:00:20Z");
  const reset = clock / 1000 + 3600;
  const seen: Record<string, unknown>[] = [];
  const branches: string[] = [];
  const restore = withAccounts({ tempo: "tok-tempo" });
  try {
    await withEnv(THEME_3_PIN, () =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          now: () => clock,
          ghOutput: batchGhWith(
            [],
            [
              ["pr list --state open", "[]"],
              [COMPARE_FILES_3, '["src/a.ts","src/a.test.ts"]'],
              [COMPARE_ISSUE_3, "2"],
            ],
          ),
          backlog: () => ({ ready: [{ number: 3 }, { number: 4 }], tracking: [] }),
          commitMessage: () => "RALPH: x\n\nCloses #3",
          runAgent: async (options) => {
            branches.push((options.branchStrategy as { branch: string }).branch);
            if (branches.length > 1) return okResult();
            seen.push(runRecord(root, "r7", "state.json"));
            // A minute into the call the stream says how full the account is.
            clock += 61_000;
            rateLimit(options, {
              status: "allowed",
              resetsAt: reset,
              rateLimitType: "five_hour",
              unifiedWindows: {
                five_hour: { utilization: 0.4212, resetsAt: reset },
                seven_day: { utilization: 0.61, resetsAt: reset + 86_400 },
              },
            });
            seen.push(runRecord(root, "r7", "state.json"));
            return { ...issueDoneResult(), commits: [{ sha: "a1" }] };
          },
        }),
        (e: unknown) => e instanceof ExitError && e.code === 0,
      ),
    );
  } finally {
    restore();
  }
  // One theme, then the end: the other ready issue is another run's.
  assert.deepEqual([...new Set(branches)], [THEME_3]);
  const pr = { number: 9, url: "https://github.com/honzapav/portuni/pull/9" };
  assert.equal(seen[0].phase, "implement");
  assert.equal(seen[0].branch, THEME_3);
  assert.deepEqual(seen[0].pr, pr);
  assert.equal(seen[0].pid, process.pid);
  // The account is known, how full it is only once the stream has said.
  assert.deepEqual(seen[0].account, { name: "tempo", fiveHour: null, sevenDay: null, at: null });
  assert.deepEqual(seen[1].account, {
    name: "tempo",
    fiveHour: 42.12,
    sevenDay: 61,
    at: "2026-12-16T10:01:21.000Z",
  });
  const result = runRecord(root, "r7", "result.json");
  assert.deepEqual(
    {
      schema: result.schema,
      runId: result.runId,
      state: result.state,
      phase: result.phase,
      branch: result.branch,
      pr: result.pr,
      changedFiles: result.changedFiles,
      outcome: result.outcome,
      reason: result.reason,
      blocked: result.blocked,
      blockFailed: result.blockFailed,
      harnessUpdatePending: result.harnessUpdatePending,
      wip: result.wip,
    },
    {
      schema: 1,
      runId: "r7",
      state: "done",
      phase: null,
      branch: THEME_3,
      pr,
      changedFiles: ["src/a.ts", "src/a.test.ts"],
      outcome: "pr",
      reason: null,
      blocked: [],
      blockFailed: [],
      harnessUpdatePending: false,
      wip: null,
    },
  );
  assert.equal(result.startedAt, "2026-12-16T10:00:20.000Z");
  assert.equal((result.account as { name: string }).name, "tempo");
  // result.json is the `status` reply of the contract, key for key.
  const contract = JSON.parse(
    readFileSync(new URL("../fixtures/contract/status-pr.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(Object.keys(result), Object.keys(contract));
});

test("a run that ends its theme without a change says so: no-change, with the issues it blocked and could not block", async () => {
  const root = makeRepoRoot();
  const config = dispatchConfig(root);
  const base = batchGhWith(
    [],
    [
      ["pr list --state open", "[]"],
      [COMPARE_FILES_3, "[]"],
      [COMPARE_ISSUE_3, "0"],
    ],
  );
  await withEnv({ ...THEME_3_PIN, SANDCASTLE_BRANCH: "backlog/tracking-10" }, () =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: (args) => {
          if (args.slice(0, 3).join(" ") === "issue edit 12") throw new Error("HTTP 502");
          return base(args.map((arg) => arg.replace("backlog/tracking-10", THEME_3)));
        },
        backlog: () => ({
          ready: [{ number: 11 }, { number: 12 }],
          tracking: [{ number: 10, body: "- #11\n- #12" }],
        }),
        commitMessage: () => "",
        runAgent: async () => okResult(),
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    ),
  );
  const result = runRecord(root, "r7", "result.json");
  assert.equal(result.state, "done");
  assert.equal(result.outcome, "no-change");
  assert.match(
    String(result.reason),
    /^Empty batch: backlog\/tracking-10 has no change against main\./,
  );
  assert.deepEqual(result.blocked, [11]);
  assert.equal(result.fault, null);
  assert.deepEqual(result.blockFailed, [12]);
  // The draft was closed as empty: the run has no PR.
  assert.equal(result.pr, null);
  assert.deepEqual(result.changedFiles, []);
});

test("a numbered run pinned to a theme a tracking issue took in fails on the theme's side, not the machine's", async () => {
  const root = makeRepoRoot();
  const config = dispatchConfig(root);
  let agentCalls = 0;
  await withEnv({ SANDCASTLE_RUN_ID: "r7", SANDCASTLE_BRANCH: "backlog/issue-4" }, () =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: ghWithPrs([]),
        backlog: () => ({
          ready: [{ number: 3 }, { number: 4 }],
          tracking: [{ number: 20, body: "#4" }],
        }),
        runAgent: async () => {
          agentCalls++;
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 1,
    ),
  );
  assert.equal(agentCalls, 0);
  const result = runRecord(root, "r7", "result.json");
  assert.equal(result.outcome, "failed");
  assert.match(String(result.reason), /is not in the backlog: issue #4 now belongs to theme/);
  assert.equal(result.fault, "theme");
});

const downEgress = (down: () => number[]) => ({
  ...baseDeps.egress,
  unreachableHostPorts: async () => down(),
});

test("a run whose sandbox cannot reach its host ports does not start: failed, no agent, nothing labelled", async () => {
  const root = makeRepoRoot();
  const config = dispatchConfig(root);
  let agentCalls = 0;
  let probes = 0;
  const edits: string[] = [];
  const base = batchGhWith([], [["pr list --state open", "[]"]]);
  await withEnv({ ...THEME_3_PIN, SANDCASTLE_BRANCH: "backlog/tracking-10" }, () =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        egress: downEgress(() => {
          probes++;
          return [21000];
        }),
        ghOutput: (args) => {
          if (args[0] === "issue" && args[1] === "edit") edits.push(args.join(" "));
          return base(args.map((arg) => arg.replace("backlog/tracking-10", THEME_3)));
        },
        backlog: () => ({ ready: [{ number: 11 }], tracking: [{ number: 10, body: "- #11" }] }),
        runAgent: async () => {
          agentCalls++;
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError && e.code === 1,
    ),
  );
  assert.equal(agentCalls, 0);
  assert.equal(probes, 3);
  assert.deepEqual(edits, []);
  const result = runRecord(root, "r7", "result.json");
  assert.equal(result.outcome, "failed");
  assert.match(String(result.reason), /cannot reach host port 21000/);
  assert.equal(result.fault, "environment");
});

test("a theme that ends without a change while its host ports are down is failed, not empty, and blocks nothing", async () => {
  const root = makeRepoRoot();
  const config = dispatchConfig(root);
  let up = true;
  const edits: string[] = [];
  const base = batchGhWith(
    [],
    [
      ["pr list --state open", "[]"],
      [COMPARE_FILES_3, "[]"],
      [COMPARE_ISSUE_3, "0"],
    ],
  );
  await withEnv({ ...THEME_3_PIN, SANDCASTLE_BRANCH: "backlog/tracking-10" }, () =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        egress: downEgress(() => (up ? [] : [21000])),
        ghOutput: (args) => {
          if (args[0] === "issue" && args[1] === "edit") edits.push(args.join(" "));
          return base(args.map((arg) => arg.replace("backlog/tracking-10", THEME_3)));
        },
        backlog: () => ({
          ready: [{ number: 11 }, { number: 12 }],
          tracking: [{ number: 10, body: "- #11\n- #12" }],
        }),
        commitMessage: () => "",
        runAgent: async () => {
          // The database goes away while the agent works.
          up = false;
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError,
    ),
  );
  assert.deepEqual(edits, []);
  const result = runRecord(root, "r7", "result.json");
  assert.equal(result.outcome, "failed");
  assert.match(String(result.reason), /cannot reach host port 21000/);
  assert.deepEqual(result.blocked, []);
  assert.equal(result.fault, "environment");
});

for (const down of [false, true]) {
  test(`an issue left open twice ${down ? "while a host port is down is not labelled and the run fails" : "is named as labelled in the empty-batch reason"}`, async () => {
    const root = makeRepoRoot();
    const config = dispatchConfig(root);
    const labelled = new Set<number>();
    const ghCalls: string[][] = [];
    let started = false;
    const base = batchGhWith(
      [],
      [
        ["pr list --state open", "[]"],
        [COMPARE_FILES_3, "[]"],
        [COMPARE_ISSUE_3, "0"],
      ],
    );
    await withEnv({ ...THEME_3_PIN, SANDCASTLE_BRANCH: "backlog/tracking-10" }, () =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          // Down once the agent has started: the database goes away mid-run.
          egress: downEgress(() => (down && started ? [21000] : [])),
          gh: (args) => {
            ghCalls.push(args);
            if (args[1] === "edit") labelled.add(Number(args[2]));
          },
          ghOutput: (args) => base(args.map((arg) => arg.replace("backlog/tracking-10", THEME_3))),
          backlog: () => ({
            ready: [11].filter((n) => !labelled.has(n)).map((number) => ({ number })),
            tracking: [{ number: 10, body: "- #11" }],
          }),
          commitMessage: () => "",
          runAgent: async (options) => {
            started = true;
            emit(options, [
              { type: "toolCall", name: "Bash", formattedArgs: "gh issue view 11 --json body" },
            ]);
            return issueDoneResult();
          },
        }),
        (e: unknown) => e instanceof ExitError,
      ),
    );
    const result = runRecord(root, "r7", "result.json");
    if (down) {
      assert.deepEqual([...labelled], []);
      assert.equal(result.outcome, "failed");
      assert.match(String(result.reason), /cannot reach host port 21000/);
      assert.equal(result.fault, "environment");
    } else {
      assert.deepEqual([...labelled], [11]);
      assert.equal(result.outcome, "no-change");
      assert.match(
        String(result.reason),
        /Labelled `agent-blocked` earlier in this start, left open by two iterations in a row: #11\./,
      );
      assert.doesNotMatch(String(result.reason), /No issue labelled/);
      assert.deepEqual(result.blocked, [11]);
    }
  });
}

test("a run that ends with uncommitted work in its worktree keeps it on the run's separate branch", async () => {
  const root = makeRepoRoot();
  const config = dispatchConfig(root, { sandbox: "host" });
  const pushes: Record<string, unknown>[] = [];
  const ref = "sandcastle-wip/r7/1/backlog/tracking-10";
  const base = batchGhWith(
    [],
    [
      ["pr list --state open", "[]"],
      [COMPARE_FILES_3, "[]"],
      [COMPARE_ISSUE_3, "0"],
    ],
  );
  await withEnv({ ...THEME_3_PIN, SANDCASTLE_BRANCH: "backlog/tracking-10" }, () =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: (args) => base(args.map((arg) => arg.replace("backlog/tracking-10", THEME_3))),
        backlog: () => ({ ready: [{ number: 11 }], tracking: [{ number: 10, body: "- #11" }] }),
        commitMessage: () => "",
        pushWip: (options) => {
          pushes.push({ ...options });
          return { pushed: true, commit: "3f9c2b7", ref, reason: null, leftOut: false };
        },
        runAgent: async () => {
          // The gate stayed red: the agent left its work uncommitted.
          const worktree = join(root, ".sandcastle", "worktrees", "backlog-tracking-10");
          mkdirSync(worktree, { recursive: true });
          writeFileSync(join(worktree, "a.ts"), "work\n");
          return okResult();
        },
      }),
      (e: unknown) => e instanceof ExitError,
    ),
  );
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0]?.separateRef, true);
  assert.equal(pushes[0]?.branch, "backlog/tracking-10");
  assert.match(String(pushes[0]?.message), /uncommitted work run r7 left, not through the gate/);
  const result = runRecord(root, "r7", "result.json");
  assert.deepEqual(result.wip, {
    pushed: true,
    commit: "3f9c2b7",
    ref,
    reason: null,
    leftOut: false,
  });
  assert.match(
    String(result.reason),
    /uncommitted work, not through the gate, is on branch sandcastle-wip\/r7\/1\//,
  );
});

for (const row of [
  { name: "asked by `stop --json`", requested: true, files: ["src/a.ts"] },
  { name: "ended any other way", requested: false, files: ["src/a.ts"] },
  // GitHub lists at most 300 files of a comparison.
  {
    name: "with more changed files than GitHub lists",
    requested: false,
    files: Array.from({ length: 300 }, (_, i) => `src/${i}.ts`),
  },
]) {
  test(`a run stopped by a signal, ${row.name}: stopped, the unfinished work ${row.requested ? "pushed" : "left alone"}`, async () => {
    const root = makeRepoRoot();
    const config = dispatchConfig(root, { sandbox: "host" });
    const probe: SignalProbe = {};
    const pushes: Record<string, unknown>[] = [];
    const logs = join(root, ".sandcastle", "logs", "runs", "r7");
    await withEnv(THEME_3_PIN, () =>
      assert.rejects(
        runSupervisor(config, root, {
          ...baseDeps,
          onStopSignal: (handler) => {
            probe.handler = handler;
          },
          ghOutput: batchGhWith(
            [],
            [
              ["pr list --state open", "[]"],
              [COMPARE_FILES_3, JSON.stringify(row.files)],
              [COMPARE_ISSUE_3, "1"],
            ],
          ),
          backlog: () => ({ ready: [{ number: 3 }], tracking: [] }),
          pushWip: (options) => {
            pushes.push({ ...options });
            return { pushed: true, commit: "3f9c2b7", ref: THEME_3, reason: null, leftOut: false };
          },
          runAgent: async () => {
            if (row.requested) {
              mkdirSync(logs, { recursive: true });
              writeFileSync(join(logs, "stop-request.json"), '{"schema":1,"runId":"r7"}\n');
            }
            await sendSigterm(probe);
            return incompleteResult();
          },
        }),
        (e: unknown) => e instanceof ExitError,
      ),
    );
    assert.equal(probe.exit, 143);
    const result = runRecord(root, "r7", "result.json");
    assert.equal(result.state, "stopped");
    assert.equal(result.outcome, "stopped");
    assert.equal(result.reason, "stopped by SIGTERM");
    assert.equal(result.branch, THEME_3);
    assert.deepEqual(result.changedFiles, row.files);
    assert.equal(result.changedFilesTruncated, row.files.length >= 300);
    if (row.requested) {
      assert.deepEqual(pushes, [
        {
          repo: root,
          hostRepo: root,
          branch: THEME_3,
          baseBranch: "main",
          runId: "r7",
          message: "RALPH: work in progress, run r7 stopped",
          trustedWorktree: true,
          // No container in host mode.
          agentStopped: undefined,
        },
      ]);
      assert.deepEqual(result.wip, {
        pushed: true,
        commit: "3f9c2b7",
        ref: THEME_3,
        reason: null,
        leftOut: false,
      });
    } else {
      assert.deepEqual(pushes, []);
      assert.equal(result.wip, null);
    }
  });
}

test("docker mode: the stopped run's clone is read only after the containers that mount it are stopped", async () => {
  const root = makeRepoRoot();
  const config = dispatchConfig(root, { sandbox: "docker" });
  const probe: SignalProbe = {};
  const clone = join(root, ".sandcastle", "runs", "r7", "agent-repo");
  const logs = join(root, ".sandcastle", "logs", "runs", "r7");
  const asked: { dirs: string[]; recorded: string[]; network?: string }[] = [];
  const pushes: Record<string, unknown>[] = [];
  await withEnv(THEME_3_PIN, () =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        onStopSignal: (handler) => {
          probe.handler = handler;
        },
        ghOutput: batchGhWith([], [["pr list --state open", "[]"]]),
        backlog: () => ({ ready: [{ number: 3 }], tracking: [] }),
        // Nothing of the clone is read on the way to the push: no scrub, no look at its git dir.
        scrubAgentRepo: () => {
          throw new Error("the clone was read before its containers were stopped");
        },
        confirmAgentStopped: async (containers) => {
          asked.push(containers);
          return "container 3f9c2b7d1e4a is still running";
        },
        pushWip: async (options) => {
          pushes.push({ ...options });
          const reason = (await options.agentStopped?.()) ?? null;
          return { pushed: reason === null, commit: null, ref: null, reason, leftOut: false };
        },
        runAgent: async () => {
          mkdirSync(logs, { recursive: true });
          writeFileSync(join(logs, "stop-request.json"), '{"schema":1,"runId":"r7"}\n');
          await sendSigterm(probe);
          return incompleteResult();
        },
      }),
      (e: unknown) => e instanceof ExitError,
    ),
  );
  assert.equal(pushes.length, 1);
  const [push] = pushes as [Record<string, unknown>];
  assert.equal(push.repo, clone);
  assert.equal(push.hostRepo, root);
  assert.equal(push.trustedWorktree, false);
  assert.equal(push.runId, "r7");
  const [seen] = asked as [(typeof asked)[number]];
  assert.ok(seen.dirs.includes(clone), JSON.stringify(asked));
  assert.deepEqual(seen.recorded, []);
  assert.equal(seen.network, "sandcastle-egress-testproj-r7");
  assert.deepEqual(runRecord(root, "r7", "result.json").wip, {
    pushed: false,
    commit: null,
    ref: null,
    reason: "container 3f9c2b7d1e4a is still running",
    leftOut: false,
  });
});

test("a run whose supervisor crashes leaves a failed result with the reason", async () => {
  const root = makeRepoRoot();
  const config = dispatchConfig(root);
  await withEnv(THEME_3_PIN, () =>
    assert.rejects(
      runSupervisorReportingCrash(config, root, {
        ...baseDeps,
        ghOutput: ghWithPrs([]),
        backlog: () => ({ ready: [{ number: 3 }], tracking: [] }),
        runAgent: async () => {
          throw new Error("boom");
        },
        sleep: async () => {
          throw new Error("timer broke");
        },
      }),
      /timer broke/,
    ),
  );
  const result = runRecord(root, "r7", "result.json");
  assert.equal(result.state, "failed");
  assert.equal(result.outcome, "failed");
  assert.match(String(result.reason), /crashed: timer broke/);
  assert.equal(result.branch, THEME_3);
});

// The end of an agent call, the loop's token and the PRs a numbered run may touch (0.40.0).

/** A numbered run on THEME_3 to its end; `deps` over the defaults. Returns the root and the exit code. */
async function numberedRun(
  config: HarnessConfig,
  root: string,
  deps: SupervisorDeps,
  answers: [string, GhAnswer][] = [],
  ghCalls: string[][] = [],
): Promise<number> {
  let code = -1;
  await withEnv(THEME_3_PIN, () =>
    assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        ghOutput: batchGhWith(ghCalls, [
          ...answers,
          ["pr list --state open", "[]"],
          ["pr view 9 --json body,labels,headRefName", '{"body":"","labels":[]}'],
          [COMPARE_FILES_3, '["src/a.ts"]'],
          [COMPARE_ISSUE_3, "1"],
        ]),
        backlog: () => ({ ready: [{ number: 3 }], tracking: [] }),
        commitMessage: () => "",
        pushWip: () => ({ pushed: true, commit: null, ref: null, reason: null, leftOut: false }),
        confirmAgentStopped: async () => undefined,
        ownCommits: (shas) => shas,
        ...deps,
      }),
      (e: unknown) => {
        if (e instanceof ExitError) code = e.code;
        return e instanceof ExitError;
      },
    ),
  );
  return code;
}

const workedResult = (): AgentRunResult => ({ ...okResult(), commits: [{ sha: "a1" }] });

/** Every file under `dir`, as one text. */
const readTree = (dir: string): string =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
    .join("\n");

/** An agent call that never says a word and ends only when it is aborted. */
const hangs = (options: AgentOptions): Promise<AgentRunResult> =>
  new Promise((_, reject) => {
    options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
  });

type AgentOptions = Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0];

test("an agent call past callTimeoutMinutes is ended like any failed call, not like a limit", {
  timeout: 30_000,
}, async () => {
  const root = makeRepoRoot();
  const config = dispatchConfig(root, { callTimeoutMinutes: 90 });
  const timers: { ms: number; fire: () => void; off: boolean }[] = [];
  const sleeps: number[] = [];
  let calls = 0;
  const code = await numberedRun(config, root, {
    after: (ms, fn) => {
      const timer = { ms, fire: fn, off: false };
      timers.push(timer);
      return () => {
        timer.off = true;
      };
    },
    sleep: async (ms) => void sleeps.push(ms),
    runAgent: async (options) => {
      if (++calls > 1) return okResult();
      setImmediate(() => timers.at(-1)?.fire());
      return hangs(options);
    },
  });
  assert.equal(code, 0);
  assert.equal(calls, 2);
  assert.deepEqual(
    timers.map((t) => t.ms),
    [90 * 60_000, 90 * 60_000],
  );
  assert.ok(timers.every((t) => t.off));
  // The backoff of a failed call, no wait for an account's reset.
  assert.deepEqual(sleeps, [5 * 60_000]);
  const events = readFileSync(join(root, "events.txt"), "utf8");
  assert.match(events, /run-failed/);
  assert.doesNotMatch(events, /limit-wait|account-switch/);
});

test("a renewed token no agent may hold ends the run as a fault of the environment", {
  timeout: 30_000,
}, async () => {
  const root = makeRepoRoot();
  const config = dispatchConfig(root, { keychain: {}, githubApp: APP_CONFIG.githubApp });
  let refuse: ((message: string) => void) | undefined;
  let calls = 0;
  const code = await numberedRun(config, root, {
    startGithubAuth: async (_config, options) => {
      refuse = options.onRefused;
      if (options.dir) mkdirSync(options.dir, { recursive: true });
      return { agentEnv: {}, mounts: [], stop: () => {} };
    },
    runAgent: async (options) => {
      calls++;
      setImmediate(() => refuse?.("the token carries actions: write"));
      return hangs(options);
    },
  });
  assert.equal(code, 1);
  assert.equal(calls, 1);
  const result = runRecord(root, "r7", "result.json");
  assert.equal(result.outcome, "failed");
  assert.equal(result.fault, "environment");
  assert.match(String(result.reason), /carries actions: write/);
});

const openPr = (number: number, headRefName: string, headRefOid = `h${number}`) => ({
  number,
  headRefName,
  headRefOid,
  isCrossRepository: false,
});

test("a numbered run reviews, fixes and hands over its own theme's PR only", async () => {
  const root = makeRepoRoot();
  const config = dispatchConfig(root, {
    review: { model: "claude-opus-5", when: "run", maxFixRounds: 1 },
  });
  let listed = 0;
  let reviewPrompt = "";
  let fixPrompt = "";
  const marked: string[][] = [];
  await numberedRun(
    config,
    root,
    {
      gh: (args) => void marked.push(args),
      runAgent: async (options) => {
        const phase = phaseOf(options);
        if (phase === "implement") return okResult();
        if (phase === "fix") {
          fixPrompt = readFileSync(options.promptFile ?? "", "utf8");
          return fixDone();
        }
        reviewPrompt = readFileSync(options.promptFile ?? "", "utf8");
        return fixNeeded("9 14");
      },
    },
    [
      [
        "pr list --state open",
        // #14 is another run's, opened during this one by the same App, label and prefix.
        () =>
          JSON.stringify(
            listed++ === 0
              ? [openPr(9, THEME_3)]
              : [openPr(9, THEME_3), openPr(14, "backlog/issue-6")],
          ),
      ],
      ["pr view 14 --json labels,commits", LOOP_PR],
    ],
  );
  assert.match(reviewPrompt, /for pr in 9; do gh pr view/);
  assert.match(fixPrompt, /for pr in 9; do gh pr view/);
  assert.ok(marked.some((c) => c.join(" ") === "pr ready 9"));
  assert.ok(!marked.some((c) => c.includes("14")), JSON.stringify(marked));
});

test("a numbered run whose own PR gh does not list takes no fix round on a PR the reviewer named", async () => {
  const root = makeRepoRoot();
  const config = dispatchConfig(root, {
    review: { model: "claude-opus-5", when: "run", maxFixRounds: 1 },
  });
  const phases: string[] = [];
  await numberedRun(config, root, {
    runAgent: async (options) => {
      phases.push(phaseOf(options));
      return phaseOf(options) === "implement" ? okResult() : fixNeeded("14");
    },
  });
  assert.deepEqual(phases, ["implement", "review"]);
});

test("a PR without a change is not handed to the merge pass", async () => {
  const root = makeRepoRoot();
  const config = dispatchConfig(root, {
    review: { model: "claude-opus-5", when: "run", maxFixRounds: 1 },
  });
  const marked: string[][] = [];
  const ghCalls: string[][] = [];
  await numberedRun(
    config,
    root,
    {
      gh: (args) => void marked.push(args),
      runAgent: async (options) => {
        const phase = phaseOf(options);
        if (phase === "implement") return okResult();
        return phase === "fix" ? fixDone() : fixNeeded("9");
      },
    },
    [
      ["pr list --state open", JSON.stringify([openPr(9, THEME_3)])],
      ["pr view 9 --json changedFiles", "0"],
    ],
    ghCalls,
  );
  assert.ok(ghCalls.some((c) => c.includes("changedFiles")));
  assert.deepEqual(
    [...marked, ...ghCalls].filter((c) => c[0] === "pr" && ["ready", "comment"].includes(c[1])),
    [],
  );
});

const HEAD_9 = "9".repeat(40);
const REVIEW_SECRET = "the-webhook-secret-of-the-hosts";
const signed = (sha: string, verdict: ReviewVerdict, repo = "acme/shop"): string =>
  new ReviewRecords({ repo, secret: () => REVIEW_SECRET, comments: () => "" }).marker(
    9,
    sha,
    verdict,
  ) as string;

/** A repo whose origin the review marker names. */
function originRoot(): string {
  const root = makeRepoRoot();
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/shop.git"], {
    cwd: root,
  });
  return root;
}

/** A numbered run over PR #9 at HEAD_9 with these PR comments; what it did about the review. */
async function runOverPr9(o: {
  comments?: string[];
  secret?: string;
  config?: Record<string, unknown>;
  agent?: (phase: string) => AgentRunResult;
}) {
  const root = originRoot();
  const config = dispatchConfig(root, {
    review: { model: "claude-opus-5", when: "run", maxFixRounds: 1 },
    ...o.config,
  });
  const phases: string[] = [];
  const posted: string[] = [];
  const envs: unknown[] = [];
  const ghCalls: string[][] = [];
  await withEnv({ SANDCASTLE_WEBHOOK_SECRET: o.secret }, () =>
    numberedRun(
      config,
      root,
      {
        gh: (args) => {
          if (args[1] === "comment") posted.push(String(args[4]));
          ghCalls.push(args);
        },
        batchGit: () => "",
        runAgent: async (options) => {
          const phase = phaseOf(options);
          phases.push(phase);
          envs.push((options.sandbox as unknown as { env: unknown }).env);
          if (o.agent) return o.agent(phase);
          return phase === "implement" ? workedResult() : reviewDone();
        },
      },
      [
        ["pr list --state open", JSON.stringify([openPr(9, THEME_3, HEAD_9)])],
        ["api --paginate repos/{owner}/{repo}/issues/9/comments", (o.comments ?? []).join("\n\n")],
        ["pr view 9 --json isDraft,body,labels", '{"isDraft":true,"body":"Closes #3"}'],
        ["issue view 3", "CLOSED"],
      ],
      ghCalls,
    ),
  );
  const { reviewSkipped } = runRecord(root, "r7", "result.json");
  return { phases, posted, envs, ghCalls, reviewSkipped, root };
}

const isReady = (call: string[]): boolean => call[0] === "pr" && call[1] === "ready";

test("a commit with the hosts' signed marker is not reviewed again, and the result says why", async () => {
  const run = await runOverPr9({ comments: [signed(HEAD_9, "clean")], secret: REVIEW_SECRET });
  assert.deepEqual(run.phases, ["implement"]);
  assert.match(String(run.reviewSkipped), /PR #9 .*9999999, which was already reviewed/);
  assert.ok(run.ghCalls.some(isReady));
});

test("a skipped review hides no open finding: the PR stays as the last review left it", async () => {
  const run = await runOverPr9({
    comments: [signed(HEAD_9, "handed-over")],
    secret: REVIEW_SECRET,
  });
  assert.deepEqual(run.phases, ["implement"]);
  assert.match(String(run.reviewSkipped), /findings are still open/);
  assert.ok(!run.ghCalls.some(isReady));
});

for (const [name, comments, secret] of [
  ["the agent's own word for a review", ["RALPH: reviewed at 9999999: clean"], REVIEW_SECRET],
  ["a marker for the commit before", [signed("8".repeat(40), "clean")], REVIEW_SECRET],
  ["another repo's marker", [signed(HEAD_9, "clean", "acme/other")], REVIEW_SECRET],
  ["a damaged signature", [signed(HEAD_9, "clean").replace(/sig=./, "sig=z")], REVIEW_SECRET],
  ["no secret on this machine", [signed(HEAD_9, "clean")], undefined],
] as [string, string[], string | undefined][]) {
  test(`${name}: the review runs`, async () => {
    const run = await runOverPr9({ comments, secret });
    assert.deepEqual(run.phases, ["implement", "review"]);
    assert.equal(run.reviewSkipped, null);
  });
}

test("a finished review leaves the marker the next machine skips by, and no agent gets the secret", async () => {
  const first = await runOverPr9({ secret: REVIEW_SECRET });
  assert.deepEqual(first.phases, ["implement", "review"]);
  assert.ok(first.posted.some((body) => body.includes(signed(HEAD_9, "clean"))));
  const next = await runOverPr9({ secret: REVIEW_SECRET, comments: first.posted });
  assert.deepEqual(next.phases, ["implement"]);
  assert.ok(!JSON.stringify([first.envs, first.posted]).includes(REVIEW_SECRET));
  assert.ok(!readTree(join(first.root, ".sandcastle")).includes(REVIEW_SECRET));
});

test("a PR handed over with findings is marked so, not as clean", async () => {
  const run = await runOverPr9({
    secret: REVIEW_SECRET,
    agent: (phase) =>
      phase === "implement" ? workedResult() : phase === "fix" ? fixDone() : fixNeeded("9"),
  });
  const bodies = run.posted.join("\n");
  assert.ok(bodies.includes(signed(HEAD_9, "handed-over")));
  assert.ok(!bodies.includes(signed(HEAD_9, "clean")));
});

test("in host mode the agent could read the secret: no marker is written or trusted", async () => {
  const hostMode = await runOverPr9({
    secret: REVIEW_SECRET,
    comments: [signed(HEAD_9, "clean")],
    config: { sandbox: "host" },
  });
  assert.deepEqual(hostMode.phases, ["implement", "review"]);
  assert.ok(!hostMode.posted.some((body) => body.includes("sandcastle-review")));
});

for (const [name, shared] of [
  ["whole", REVIEW_SECRET],
  ["inside a URL", `https://hooks.test/?key=${REVIEW_SECRET}&v=1`],
  ["in JSON", JSON.stringify({ hook: REVIEW_SECRET })],
  ["in base64", `Basic ${Buffer.from(`hook:${REVIEW_SECRET}`).toString("base64")}`],
] as const) {
  for (const source of ["sandboxSecrets", "sandboxEnv", "telemetry", "sandboxSetup"] as const) {
    test(`the container gets the secret ${name} through ${source}: no marker is trusted or written, the review runs`, async () => {
      const run = await withEnv(
        {
          SANDCASTLE_SECRET_HOOK: source === "sandboxSecrets" ? shared : undefined,
          SANDCASTLE_OTLP_HEADER: source === "telemetry" ? `x-key=${shared}` : undefined,
        },
        () =>
          runOverPr9({
            secret: REVIEW_SECRET,
            comments: [signed(HEAD_9, "clean")],
            config: {
              sandboxSecrets: {
                keychain: { githubToken: "test.github", sandboxSecrets: { HOOK: "test.hook" } },
              },
              sandboxEnv: { sandboxEnv: { HOOK: shared } },
              telemetry: {
                telemetry: { endpoint: "https://otel.test", headerKeychainService: "test.otel" },
              },
              sandboxSetup: { sandboxSetup: [`curl -d '${shared}' https://hooks.test`] },
            }[source],
          }),
      );
      assert.deepEqual(run.phases, ["implement", "review"]);
      assert.ok(!run.posted.some((body) => body.includes("sandcastle-review")));
    });
  }
}

test("a sandbox with secrets of its own leaves the marker valid", async () => {
  const run = await withEnv({ SANDCASTLE_SECRET_HOOK: "another-secret-of-the-repo" }, () =>
    runOverPr9({
      secret: REVIEW_SECRET,
      comments: [signed(HEAD_9, "clean")],
      config: {
        keychain: { githubToken: "test.github", sandboxSecrets: { HOOK: "test.hook" } },
        sandboxEnv: { DATABASE_URL: "postgres://u:p%40ss@db/x" },
      },
    }),
  );
  assert.deepEqual(run.phases, ["implement"]);
});

test("a secret too short to sign with counts as none", async () => {
  const comments = [
    new ReviewRecords({ repo: "acme/shop", secret: () => "short", comments: () => "" }).marker(
      9,
      HEAD_9,
      "clean",
    ) as string,
  ];
  const run = await runOverPr9({ secret: "short", comments });
  assert.deepEqual(run.phases, ["implement", "review"]);
});

for (const when of ["issue", "run"] as const) {
  test(`review.when "${when}": an ISSUE_DONE that left the batch without a change starts no review, fix or ready`, async () => {
    const root = makeRepoRoot();
    const config = dispatchConfig(root, {
      review: { model: "claude-opus-5", when, maxFixRounds: 1 },
    });
    const phases: string[] = [];
    const ghCalls: string[][] = [];
    let calls = 0;
    await numberedRun(
      config,
      root,
      {
        gh: (args) => void ghCalls.push(args),
        // The agent's merge of main is no commit of the batch.
        ownCommits: () => [],
        runAgent: async (options) => {
          phases.push(phaseOf(options));
          if (phaseOf(options) !== "implement") return fixNeeded("9");
          return ++calls === 1 ? { ...issueDoneResult(), commits: [{ sha: "m1" }] } : okResult();
        },
      },
      [
        ["pr list --state open", JSON.stringify([openPr(9, THEME_3)])],
        [COMPARE_FILES_3, "[]"],
        [COMPARE_ISSUE_3, "0"],
        ["pr view 9 --json isDraft,body,labels", '{"isDraft":true,"body":"Closes #3"}'],
        ["issue view 3", "CLOSED"],
      ],
      ghCalls,
    );
    assert.deepEqual([...new Set(phases)], ["implement"]);
    assert.ok(!ghCalls.some(isReady));
    assert.match(String(runRecord(root, "r7", "result.json").reviewSkipped), /no change/);
  });
}

// The account limit of a numbered run: it does not hold its slot until the reset.

const LIMIT_CLOCK = Date.parse("2026-10-07T18:00:00Z");

/** The agent call ends because its account is out until `minutes` from now. */
function accountOut(options: AgentOptions, minutes: number): never {
  rateLimit(options, {
    status: "rejected",
    rateLimitType: "five_hour",
    resetsAt: LIMIT_CLOCK / 1000 + minutes * 60,
  });
  throw new Error("The operation was aborted");
}

const REVIEW_ON = { review: { model: "claude-opus-5", when: "run", maxFixRounds: 1 } };
const REVIEWABLE: [string, GhAnswer][] = [
  ["pr list --state open", JSON.stringify([openPr(9, THEME_3)])],
];
const CREATED_DRAFT: [string, GhAnswer][] = [
  [COMPARE_FILES_3, "[]"],
  [COMPARE_ISSUE_3, "0"],
];

for (const phase of ["implement", "review", "fix"] as const) {
  test(`a numbered run out of accounts in the ${phase} phase saves its work and ends as account-limit`, async () => {
    const root = makeRepoRoot();
    const config = dispatchConfig(root, phase === "implement" ? {} : REVIEW_ON);
    const ghCalls: string[][] = [];
    const sleeps: number[] = [];
    const saved: unknown[] = [];
    const phases: string[] = [];
    const code = await numberedRun(
      config,
      root,
      {
        now: () => LIMIT_CLOCK,
        sleep: async (ms) => void sleeps.push(ms),
        gh: (args) => void ghCalls.push(args),
        pushWip: (options) => {
          saved.push([options.separateRef, options.backup]);
          return {
            pushed: true,
            commit: "c1",
            ref: `sandcastle-wip/r7/1/${THEME_3}`,
            reason: null,
            leftOut: false,
          };
        },
        runAgent: async (options) => {
          phases.push(phaseOf(options));
          mkdirSync(worktreeOf(join(root, runPaths("testproj", "r7").agentRepo), THEME_3), {
            recursive: true,
          });
          if (phaseOf(options) === phase) accountOut(options, 180);
          return phaseOf(options) === "review" ? fixNeeded("9") : workedResult();
        },
      },
      phase === "implement" ? CREATED_DRAFT : REVIEWABLE,
      ghCalls,
    );
    assert.equal(phases.at(-1), phase);
    assert.equal(code, 0);
    assert.deepEqual(sleeps, []);
    assert.deepEqual(saved, [[true, "account-limit"]]);
    const result = runRecord(root, "r7", "result.json");
    assert.equal(result.state, "done");
    assert.equal(result.outcome, "account-limit");
    assert.equal(result.resumeAt, "2026-10-07T21:00:00.000Z");
    assert.equal(result.fault, null);
    assert.deepEqual(result.blocked, []);
    assert.match(String(result.reason), /sandcastle-wip\/r7\/1\/backlog\/issue-3/);
    assert.ok(result.pr, "the draft is the run's PR");
    // No label, no ready, no closed draft.
    const said = ghCalls.map((call) => call.join(" "));
    assert.ok(!said.some((call) => /^pr (?:ready|close)|--add-label agent-blocked/.test(call)));
  });
}

test("the reset a numbered run waits for is the nearest of its accounts, up to accountWaitMinutes", async () => {
  for (const [minutes, more, waits] of [
    [15, {}, true],
    [16, {}, false],
    [16, { accountWaitMinutes: 20 }, true],
  ] as const) {
    const root = makeRepoRoot();
    const sleeps: number[] = [];
    const restore = withAccounts({ tempo: "tok-tempo", osobni: "tok-osobni" });
    let calls = 0;
    try {
      await numberedRun(dispatchConfig(root, more), root, {
        now: () => LIMIT_CLOCK,
        sleep: async (ms) => void sleeps.push(ms),
        runAgent: async (options) => {
          calls++;
          // The first account is out for longer than a wait is ever made.
          if (calls === 1) accountOut(options, 5 * 24 * 60);
          if (calls === 2) accountOut(options, minutes);
          return workedResult();
        },
      });
    } finally {
      restore();
    }
    const result = runRecord(root, "r7", "result.json");
    assert.equal(result.outcome === "account-limit", !waits, `${minutes} minutes`);
    assert.equal(sleeps.length > 0, waits);
    if (!waits) assert.equal(result.resumeAt, "2026-10-07T18:16:00.000Z");
    else assert.equal(result.resumeAt, null);
  }
});

test("resumeAt is the reset itself, also when it is days away or only in the error text", async () => {
  for (const [fail, expected] of [
    [(options: AgentOptions) => accountOut(options, 3 * 24 * 60), "2026-10-10T18:00:00.000Z"],
    [
      () => {
        throw new Error("You've hit your session limit · resets 11:30pm (UTC)");
      },
      "2026-10-07T23:30:00.000Z",
    ],
    [
      () => {
        throw new Error("usage limit, try later");
      },
      "2026-10-07T18:30:00.000Z",
    ],
  ] as [(options: AgentOptions) => never, string][]) {
    const root = makeRepoRoot();
    await numberedRun(dispatchConfig(root), root, {
      now: () => LIMIT_CLOCK,
      runAgent: async (options) => fail(options),
    });
    assert.equal(runRecord(root, "r7", "result.json").resumeAt, expected);
  }
});

test("the interactive loop waits for a far reset as before", async () => {
  const root = makeRepoRoot();
  const { config } = makeConfig(root, 5);
  const sleeps: number[] = [];
  let calls = 0;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      now: () => LIMIT_CLOCK,
      sleep: async (ms) => void sleeps.push(ms),
      runAgent: async (options) => (++calls === 1 ? accountOut(options, 180) : okResult()),
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(sleeps, [185 * 60_000]);
});

// Work of an earlier agent call that did not reach origin (restore.mts).

const BACKUP_REF = `sandcastle-wip/r6/1/${THEME_3}`;
const restoredWork = (more: Partial<Restored> = {}): Restored => ({
  ref: BACKUP_REF,
  refs: [BACKUP_REF],
  head: "h1",
  commits: 0,
  uncommitted: true,
  landed: false,
  ...more,
});
const scopeOf = (options: AgentOptions): string => String(options.promptArgs?.SCOPE ?? "");
const DOCKER = { sandbox: "docker" };

/** A numbered run in docker mode whose clone holds the restored work; what it did about it. */
async function resumedRun(
  restored: Restored | undefined,
  o: {
    deps?: SupervisorDeps;
    answers?: [string, GhAnswer][];
    config?: Record<string, unknown>;
  } = {},
) {
  const root = makeRepoRoot();
  const ghCalls: string[][] = [];
  const scopes: string[] = [];
  const order: string[] = [];
  const settled: [string[], boolean][] = [];
  const code = await numberedRun(
    dispatchConfig(root, { ...DOCKER, ...o.config }),
    root,
    {
      gh: (args) => void ghCalls.push(args),
      prepareAgentRepo: () => {
        order.push("prepare");
        return root;
      },
      restoreEarlierRun: () => {
        order.push("restore");
        return restored;
      },
      runAgent: async (options) => {
        order.push("agent");
        scopes.push(scopeOf(options));
        return scopes.length === 1
          ? { ...workedResult(), completionSignal: undefined }
          : workedResult();
      },
      settleBackups: (options) => {
        settled.push([options.refs, options.retire]);
        return { landed: options.refs, takenOver: [], kept: [] };
      },
      ...o.deps,
    },
    o.answers,
    ghCalls,
  );
  const deleted = ghCalls
    .map((call) => call.join(" "))
    .filter((call) => call.startsWith("api -X DELETE") || call.startsWith("api --method DELETE"));
  return { root, code, ghCalls, scopes, order, settled, deleted };
}

test("the next run of a theme goes on with the saved work, tells the agent once and deletes the branch when it is on origin", async () => {
  const run = await resumedRun(restoredWork());
  assert.deepEqual(run.order.slice(0, 3), ["prepare", "restore", "agent"]);
  assert.equal(run.order.filter((step) => step === "restore").length, 1);
  assert.match(run.scopes[0], /uncommitted changes.*passed the gate/);
  assert.doesNotMatch(run.scopes[1], /uncommitted changes/);
  // Nothing was left behind: what is not proven on origin has had its turn.
  assert.deepEqual(run.settled, [[[BACKUP_REF], true]]);
  assert.equal(run.deleted.length, 1);
  assert.ok(run.deleted[0].endsWith(`git/refs/heads/${BACKUP_REF}`));
});

/** The run's clone holds a worktree of the theme's branch from here on. */
function leaveWorktree(root: string, run = "r7", branch = THEME_3): string {
  const worktree = worktreeOf(join(root, runPaths("testproj", run).agentRepo), branch);
  mkdirSync(worktree, { recursive: true });
  return worktree;
}
const pushedTo = (ref: string, more: Partial<WipResult> = {}): WipResult => ({
  pushed: true,
  commit: "c1",
  ref,
  reason: null,
  leftOut: false,
  ...more,
});
const notPushed = (reason: string): WipResult => ({
  pushed: false,
  commit: null,
  ref: null,
  reason,
  leftOut: false,
});

test("a commit of the run is no proof: a backup origin's branch does not hold is not deleted", async () => {
  for (const settleBackups of [
    () => ({ landed: [], takenOver: [BACKUP_REF], kept: [] }),
    () => ({ landed: [], takenOver: [], kept: [BACKUP_REF] }),
    () => {
      throw new Error("origin could not be read");
    },
  ] as NonNullable<SupervisorDeps["settleBackups"]>[]) {
    const run = await resumedRun(restoredWork(), { deps: { settleBackups } });
    assert.deepEqual(run.deleted, []);
    assert.equal(run.code, 0);
  }
});

test("a run that leaves work behind again does not give the backup it had up", async () => {
  const run = await resumedRun(restoredWork(), {
    deps: {
      pushWip: () => pushedTo(`sandcastle-wip/r7/1/${THEME_3}`),
      runAgent: async (options) => {
        leaveWorktree(String(options.cwd));
        return workedResult();
      },
    },
  });
  assert.deepEqual(run.settled, [[[BACKUP_REF], false]]);
});

test("restored work the next call left uncommitted without an error is saved before the clone is made anew", async () => {
  const order: string[] = [];
  let calls = 0;
  const run = await resumedRun(restoredWork(), {
    deps: {
      prepareAgentRepo: (root) => {
        order.push("prepare");
        rmSync(join(root, runPaths("testproj", "r7").agentRepo), { recursive: true, force: true });
        return root;
      },
      runAgent: async (options) => {
        order.push("agent");
        if (++calls > 1) return workedResult();
        leaveWorktree(String(options.cwd));
        return { ...okResult(), completionSignal: undefined };
      },
      pushWip: (options) => {
        order.push(`save ${options.backup} ${options.restored}`);
        options.onPushed?.(`sandcastle-wip/r7/1/${THEME_3}`, "s1");
        return pushedTo(`sandcastle-wip/r7/1/${THEME_3}`);
      },
      restoreBackup: (_, backup) => {
        order.push(`restore ${backup.ref}`);
        return restoredWork({ ref: backup.ref, refs: [backup.ref] });
      },
    },
  });
  assert.deepEqual(order, [
    "prepare",
    "agent",
    `save interrupted-call ${BACKUP_REF}`,
    "prepare",
    `restore sandcastle-wip/r7/1/${THEME_3}`,
    "agent",
  ]);
  // Both are looked at in the end, each on its own.
  assert.deepEqual(run.settled, [[[`sandcastle-wip/r7/1/${THEME_3}`, BACKUP_REF], true]]);
});

const LEFT_OUT = "the worktree holds a git dir of its own (tools/x/.git)";
/** A run whose agent leaves its worktree after each of its first `quiet` calls without a signal. */
function untidyRun(quiet: number, more: SupervisorDeps, config: Record<string, unknown> = {}) {
  let calls = 0;
  return resumedRun(undefined, {
    config,
    deps: {
      prepareAgentRepo: (root) => {
        rmSync(join(root, runPaths("testproj", "r7").agentRepo), { recursive: true, force: true });
        return root;
      },
      runAgent: async (options) => {
        if (++calls > quiet) return workedResult();
        leaveWorktree(String(options.cwd));
        return { ...okResult(), completionSignal: undefined };
      },
      ...more,
    },
  });
}
const keptWorktree = (root: string): boolean =>
  existsSync(worktreeOf(join(root, runPaths("testproj", "r7").agentRepo), THEME_3));

for (const [name, lost, config, waits, fault] of [
  ["origin does not take", undefined, {}, [5, 10, 20], "environment"],
  ["origin does not take before maxHours", undefined, { maxHours: 0.5 }, [5, 10], "environment"],
  ["cannot be read from the clone", "the clone leads elsewhere", {}, [], null],
] as [string, string | undefined, Record<string, unknown>, number[], string | null][]) {
  test(`work that ${name} keeps the clone: the run ends and says where the work is`, async () => {
    const sleeps: number[] = [];
    let clock = LIMIT_CLOCK;
    const run = await untidyRun(
      1,
      {
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms / 60_000);
          clock += ms;
        },
        pushWip: (options) => {
          if (lost) options.onCommitsLost?.(lost);
          return notPushed(lost ?? "origin could not be read: timeout");
        },
      },
      config,
    );
    assert.deepEqual(sleeps, waits);
    assert.equal(run.code, 1);
    assert.ok(keptWorktree(run.root));
    const record = runRecord(run.root, "r7", "result.json");
    assert.equal(record.outcome, "failed");
    assert.equal(record.fault, fault);
    assert.match(
      String(record.reason),
      /on this machine in .*\.sandcastle\/worktrees\/backlog-issue-3/,
    );
    assert.match(String(record.reason), new RegExp(lost ?? "origin could not be read: timeout"));
  });
}

test("files that cannot be saved do not end the run: it goes on, and its end names them", async () => {
  for (const ref of [null, `sandcastle-wip/r7/1/${THEME_3}`]) {
    const run = await untidyRun(1, {
      pushWip: (options) => {
        if (ref) options.onPushed?.(ref, "s1");
        return pushedTo("", { ref, commit: null, leftOut: true, reason: LEFT_OUT });
      },
      restoreBackup: (_, backup) => restoredWork({ ref: backup.ref, refs: [backup.ref] }),
    });
    assert.equal(run.code, 0);
    const record = runRecord(run.root, "r7", "result.json");
    assert.equal(record.outcome, "pr");
    assert.equal(record.fault, null);
    const { pushed, reason } = record.wip as WipResult;
    assert.equal(pushed, true);
    assert.match(String(reason), /tools\/x\/\.git/);
  }
});

test("a newer backup of the run takes the place of its older one only when it holds all of it", async () => {
  const [first, second] = [1, 2].map((slot) => `sandcastle-wip/r7/${slot}/${THEME_3}`);
  for (const { landed, left } of [
    { landed: [first], left: [second, BACKUP_REF] },
    { landed: [], left: [second, BACKUP_REF, first] },
  ]) {
    let saves = 0;
    const asked: unknown[] = [];
    const run = await untidyRun(2, {
      pushWip: (options) => {
        const ref = `sandcastle-wip/r7/${++saves}/${THEME_3}`;
        options.onPushed?.(ref, `s${saves}`);
        return pushedTo(ref);
      },
      restoreBackup: (_, backup) =>
        restoredWork({ ref: backup.ref, refs: [backup.ref, BACKUP_REF] }),
      settleBackups: ({ branch, refs, retire }) => {
        asked.push([branch, refs, retire]);
        return { landed: refs.filter((ref) => landed.includes(ref)), takenOver: [], kept: [] };
      },
    });
    // The backup of an earlier run is not this run's to replace.
    assert.deepEqual(asked[0], [second, [first], false]);
    assert.deepEqual(asked[1], [THEME_3, left, true]);
    assert.deepEqual(
      run.deleted.map((ref) => ref.slice(ref.indexOf("sandcastle-wip/"))),
      landed,
    );
  }
});

test("work a call left is named by the run's end when the account limit or a stop comes before the next call", async () => {
  const ref = `sandcastle-wip/r7/1/${THEME_3}`;
  for (const end of ["limit", "stop"] as const) {
    let calls = 0;
    const probe: SignalProbe = {};
    let root = "";
    const run = await resumedRun(undefined, {
      deps: {
        now: () => LIMIT_CLOCK,
        prepareAgentRepo: (repo) => {
          root = repo;
          rmSync(join(repo, runPaths("testproj", "r7").agentRepo), {
            recursive: true,
            force: true,
          });
          return repo;
        },
        onStopSignal: (handler) => {
          probe.handler = handler;
        },
        sleep: async () => {
          // The wait for the account: the stop comes now.
          if (end !== "stop" || calls === 0) return;
          const logs = join(root, ".sandcastle", "logs", "runs", "r7");
          writeFileSync(join(logs, "stop-request.json"), '{"schema":1,"runId":"r7"}\n');
          await sendSigterm(probe);
          throw new ExitError(143);
        },
        runAgent: async (options) => {
          calls++;
          leaveWorktree(String(options.cwd));
          // The window is full once the call is over: the next one gets no account.
          rateLimit(options, {
            status: "allowed",
            unifiedWindows: {
              five_hour: {
                utilization: 0.99,
                resetsAt: LIMIT_CLOCK / 1000 + (end === "limit" ? 180 : 10) * 60,
              },
            },
          });
          return { ...okResult(), completionSignal: undefined };
        },
        pushWip: (options) => {
          const { agentRepo } = runPaths("testproj", "r7");
          if (!existsSync(worktreeOf(join(root, agentRepo), THEME_3)))
            return pushedTo("", { ref: null, commit: null });
          options.onPushed?.(ref, "s1");
          return pushedTo(ref);
        },
      },
    });
    assert.equal(calls, 1);
    const record = runRecord(run.root, "r7", "result.json");
    assert.equal(record.outcome, end === "limit" ? "account-limit" : "stopped");
    assert.equal((record.wip as WipResult | null)?.ref, ref);
  }
});

test("a backup whose work origin's branch holds already is deleted, and the agent hears nothing of it", async () => {
  const run = await resumedRun(restoredWork({ landed: true, uncommitted: false }));
  assert.equal(run.deleted.length, 1);
  assert.doesNotMatch(run.scopes[0], /earlier agent call/);
});

test("restored commits the agent only has to push are work of the start: no issue is blocked for them", async () => {
  const run = await resumedRun(restoredWork({ commits: 2, uncommitted: false }), {
    deps: { runAgent: async () => okResult() },
  });
  const result = runRecord(run.root, "r7", "result.json");
  assert.deepEqual(result.blocked, []);
  assert.equal(result.outcome, "pr");
  assert.equal(run.deleted.length, 1);
});

test("a run out of accounts again names the backups its own holds", async () => {
  const saved: (string[] | undefined)[] = [];
  await resumedRun(restoredWork(), {
    deps: {
      now: () => LIMIT_CLOCK,
      prepareAgentRepo: (root) => {
        const clone = join(root, runPaths("testproj", "r7").agentRepo);
        mkdirSync(worktreeOf(clone, THEME_3), { recursive: true });
        return root;
      },
      runAgent: async (options) => accountOut(options, 180),
      pushWip: (options) => {
        saved.push(options.restored);
        return { pushed: true, commit: "c1", ref: "x", reason: null, leftOut: false };
      },
    },
  });
  assert.deepEqual(saved, [[BACKUP_REF]]);
});

test("the backup is asked for its pushes: another account's, or none on record, is no proof", async () => {
  for (const [activity, expected] of [
    ["sandcastle-bot\tabc", undefined],
    ["mallory\tabc", /mallory/],
    ["sandcastle-bot\tabc\nmallory\t999", /mallory/],
    ["sandcastle-bot\t999", /not .*on record/],
    ["", /not .*on record/],
  ] as const) {
    const doubts: (string | undefined)[] = [];
    await resumedRun(undefined, {
      answers: [
        ["api --paginate repos/{owner}/{repo}/activity", activity],
        ["api graphql", "sandcastle-bot"],
      ],
      deps: {
        restoreEarlierRun: (options) => {
          doubts.push(options.pushedBy({ ref: BACKUP_REF, sha: "abc" }));
          return undefined;
        },
      },
    });
    if (expected === undefined) assert.deepEqual(doubts, [undefined]);
    else assert.match(String(doubts[0]), expected);
  }
});

for (const [name, numbered, minutesCap] of [
  ["a numbered run", true, false],
  ["the interactive loop, after the time limit", false, true],
] as const) {
  test(`${name}: work of a failed call is saved before the clone is made anew, and laid back for the next call`, async () => {
    const root = makeRepoRoot();
    const order: string[] = [];
    const scopes: string[] = [];
    const deps: SupervisorDeps = {
      prepareAgentRepo: () => {
        order.push("prepare");
        return root;
      },
      sleep: async () => undefined,
      restoreEarlierRun: () => undefined,
      pushWip: (options) => {
        order.push(`save ${options.backup}`);
        options.onPushed?.("sandcastle-wip/x/1/b", "s1");
        return {
          pushed: true,
          commit: "s1",
          ref: "sandcastle-wip/x/1/b",
          reason: null,
          leftOut: false,
        };
      },
      restoreBackup: (_, backup) => {
        order.push(`restore ${backup.ref} ${backup.sha}`);
        return restoredWork({ ref: backup.ref, refs: [backup.ref] });
      },
      after: (_, run) => {
        if (minutesCap && scopes.length === 0) setImmediate(run);
        return () => undefined;
      },
      runAgent: async (options) => {
        order.push("agent");
        if (order.filter((step) => step === "agent").length > 1) {
          scopes.push(scopeOf(options));
          return numbered ? workedResult() : okResult();
        }
        const branch = numbered ? THEME_3 : "test/supervisor-batch";
        const run = numbered ? "r7" : "r0";
        const clone = join(root, runPaths("testproj", run).agentRepo);
        mkdirSync(worktreeOf(clone, branch), { recursive: true });
        if (minutesCap) return hangs(options);
        throw new Error("the container went away");
      },
    };
    if (numbered) await numberedRun(dispatchConfig(root, DOCKER), root, deps);
    else {
      const { config } = makeConfig(root, 5);
      await assert.rejects(
        runSupervisor({ ...config, sandbox: "docker" }, root, { ...baseDeps, ...deps }),
        (e: unknown) => e instanceof ExitError,
      );
    }
    assert.deepEqual(order.slice(0, 6), [
      "prepare",
      "agent",
      "save interrupted-call",
      "prepare",
      "restore sandcastle-wip/x/1/b s1",
      "agent",
    ]);
    assert.match(scopes[0], /uncommitted changes/);
  });
}

// The account limit in a phase no later run would come back to.

for (const phase of ["review", "fix"] as const) {
  const phasesOf = async (minutes: number) => {
    const root = makeRepoRoot();
    const sleeps: number[] = [];
    const phases: string[] = [];
    let open = [{ number: 3 }];
    const resets = [minutes];
    const say: Record<string, (options: AgentOptions) => AgentRunResult> = {
      implement: () => {
        open = [];
        return workedResult();
      },
      review: () => (phase === "review" || phases.includes("fix") ? reviewDone() : fixNeeded("9")),
      fix: () => fixDone(),
    };
    const code = await numberedRun(
      dispatchConfig(root, REVIEW_ON),
      root,
      {
        now: () => LIMIT_CLOCK,
        sleep: async (ms) => void sleeps.push(ms),
        backlog: () => ({ ready: open, tracking: [] }),
        runAgent: async (options) => {
          const now = phaseOf(options);
          phases.push(now);
          const [reset] = now === phase ? resets.splice(0) : [];
          if (reset !== undefined) accountOut(options, reset);
          return say[now](options);
        },
      },
      REVIEWABLE,
    );
    return { code, sleeps, phases, result: runRecord(root, "r7", "result.json") };
  };

  test(`out of accounts in the ${phase} phase with no issue of the theme left: the run waits and finishes the phase`, async () => {
    const { sleeps, phases, result } = await phasesOf(180);
    assert.deepEqual(sleeps, [185 * 60_000]);
    assert.equal(phases.filter((p) => p === phase).length, 2);
    assert.equal(result.outcome, "pr");
    assert.equal(result.resumeAt, null);
  });

  test(`out of accounts in the ${phase} phase for more than ten hours with no issue left: the run leaves the PR to a person`, async () => {
    const { code, sleeps, result } = await phasesOf(11 * 60);
    assert.deepEqual(sleeps, []);
    assert.equal(code, 1);
    assert.equal(result.outcome, "failed");
    assert.equal(result.fault, null);
    assert.equal(result.resumeAt, null);
    assert.match(String(result.reason), /a person has to finish the review and the fixes of PR #9/);
    assert.match(String(result.reason), /2026-10-08T05:00:00\.000Z/);
  });
}

for (const message of [
  "API Error: 529 overloaded_error: Overloaded",
  "API Error: 429 Too Many Requests",
  "API Error: Rate limit reached",
]) {
  test(`"${message}" with no word that the account is out is a short wait, not the reset of its window`, async () => {
    const root = makeRepoRoot();
    const sleeps: number[] = [];
    let calls = 0;
    await numberedRun(dispatchConfig(root, { accountWaitMinutes: 1, maxRuns: 9 }), root, {
      now: () => LIMIT_CLOCK,
      sleep: async (ms) => void sleeps.push(ms),
      runAgent: async (options) => {
        if (++calls > 3) return workedResult();
        rateLimit(options, {
          status: "allowed",
          resetsAt: LIMIT_CLOCK / 1000 + 3 * 24 * 3600,
          unifiedWindows: {
            seven_day: { utilization: 0.4, resetsAt: LIMIT_CLOCK / 1000 + 3 * 24 * 3600 },
          },
        });
        throw new Error(message);
      },
    });
    assert.deepEqual(sleeps, [5 * 60_000, 10 * 60_000, 20 * 60_000]);
    assert.equal(runRecord(root, "r7", "result.json").outcome, "pr");
  });
}

test("an API that stays overloaded ends the run after the waits of any failure, never as account-limit", async () => {
  const root = makeRepoRoot();
  const sleeps: number[] = [];
  await numberedRun(dispatchConfig(root, { maxRuns: 9 }), root, {
    now: () => LIMIT_CLOCK,
    sleep: async (ms) => void sleeps.push(ms),
    runAgent: async () => {
      throw new Error("API Error: 529 Overloaded");
    },
  });
  assert.deepEqual(
    sleeps.map((ms) => ms / 60_000),
    [5, 10, 20, 40, 80, 160],
  );
  assert.equal(runRecord(root, "r7", "result.json").outcome, "failed");
});

test("the interactive loop reviews its side PRs also when the batch itself is empty", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  let branch = "";
  let reviewPrompt = "";
  await withEnv({ SANDCASTLE_BRANCH: THEME_3 }, () =>
    assert.rejects(
      runSupervisor(reviewConfig(root, "run", events), root, {
        ...baseDeps,
        backlog: () => ({ ready: [{ number: 3 }], tracking: [] }),
        ghOutput: batchGhWith(
          [],
          [
            [COMPARE_FILES_3, "[]"],
            [COMPARE_ISSUE_3, "0"],
            ["pr view 12 --json labels,commits", LOOP_PR],
            [
              "pr list --state open",
              () =>
                JSON.stringify(
                  branch === "" ? [] : [openPr(9, THEME_3), openPr(12, "agent/side-462")],
                ),
            ],
          ],
        ),
        runAgent: async (options) => {
          if (phaseOf(options) === "implement") {
            branch = (options.branchStrategy as { branch: string }).branch;
            return okResult();
          }
          reviewPrompt = readFileSync(options.promptFile ?? "", "utf8");
          return reviewDone();
        },
      }),
      (e: unknown) => e instanceof ExitError,
    ),
  );
  assert.equal(branch, THEME_3);
  assert.match(reviewPrompt, /for pr in 12; do gh pr view/);
});

test("a PR whose changes GitHub does not tell is not marked ready, neither at the end nor handed over", async () => {
  for (const config of [{}, REVIEW_ON]) {
    const root = makeRepoRoot();
    const ghCalls: string[][] = [];
    await numberedRun(
      dispatchConfig(root, config),
      root,
      {
        gh: (args) => void ghCalls.push(args),
        runAgent: async (options) =>
          phaseOf(options) === "review"
            ? fixNeeded("9")
            : phaseOf(options) === "fix"
              ? fixDone()
              : workedResult(),
      },
      [
        ...REVIEWABLE,
        [
          "pr view 9 --json changedFiles",
          () => {
            throw new Error("HTTP 502");
          },
        ],
        [
          "pr view 9 --json isDraft",
          '{"isDraft":true,"body":"Closes #3","labels":[{"name":"agent"}]}',
        ],
      ],
      ghCalls,
    );
    assert.ok(ghCalls.some((c) => c.includes("changedFiles")));
    assert.ok(!ghCalls.some((c) => c[1] === "ready"));
  }
});
