import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runPaths } from "./run-dir.mts";
import {
  accountUse,
  clearRunRecords,
  createRunReport,
  faultOf,
  NO_FACTS,
  outcomeOf,
  phaseOfAgent,
  type RunEnd,
  type RunProgress,
  type RunStatus,
  readUpdatePending,
  writeUpdatePending,
} from "./run-result.mts";

const root = (): string => mkdtempSync(join(tmpdir(), "run-result-"));
const read = <T,>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
const END: RunEnd = {
  end: "complete, backlog empty",
  ok: true,
  blocked: [],
  blockFailed: [],
  changedFiles: ["src/a.ts"],
  wip: null,
};
const PR = { number: 31, url: "https://github.com/acme/shop/pull/31" };

test("the outcome of a loop end: pr, no-change, failed, stopped", () => {
  assert.deepEqual(outcomeOf({ end: "complete, backlog empty", ok: true, pr: PR }), {
    outcome: "pr",
    reason: null,
  });
  const empty = "Empty batch: backlog/issue-4 has no change against main.";
  assert.deepEqual(outcomeOf({ end: "complete, backlog empty", ok: true, reason: empty, pr: PR }), {
    outcome: "no-change",
    reason: empty,
  });
  // A theme with nothing to work on leaves no PR and no batch reason.
  assert.deepEqual(outcomeOf({ end: "complete, backlog empty", ok: true, pr: null }), {
    outcome: "no-change",
    reason: "complete, backlog empty",
  });
  const push = "Push failed: this start made 2 commits for backlog/issue-4, but origin has none.";
  assert.equal(outcomeOf({ end: "complete", ok: true, reason: push, pr: PR }).outcome, "failed");
  assert.deepEqual(outcomeOf({ end: "stopped at maxHours", ok: false, pr: PR }), {
    outcome: "failed",
    reason: "stopped at maxHours",
  });
  assert.deepEqual(outcomeOf({ end: "stopped by SIGHUP", ok: false, pr: PR }), {
    outcome: "stopped",
    reason: "stopped by SIGHUP",
  });
});

test("the account's windows are what the stream said, and null where it said nothing", () => {
  assert.equal(accountUse(undefined), null);
  assert.deepEqual(accountUse({ name: "tempo", token: "t", exhaustedUntil: 0 }), {
    name: "tempo",
    fiveHour: null,
    sevenDay: null,
    at: null,
  });
  assert.deepEqual(
    accountUse({
      name: "tempo",
      token: "t",
      exhaustedUntil: 0,
      infoAt: Date.parse("2026-12-16T10:00:00Z"),
      info: {
        windows: [
          { name: "five_hour", utilization: 0.4212 },
          { name: "seven_day", utilization: 0.61 },
          { name: "seven_day_opus", utilization: 0.8 },
        ],
      },
    }),
    { name: "tempo", fiveHour: 42.12, sevenDay: 80, at: "2026-12-16T10:00:00.000Z" },
  );
  // A stream that named only one window says nothing about the other.
  assert.deepEqual(
    accountUse({
      name: "tempo",
      token: "t",
      exhaustedUntil: 0,
      infoAt: 0,
      info: { windows: [{ name: "seven_day", utilization: 0.5 }] },
    }),
    { name: "tempo", fiveHour: null, sevenDay: 50, at: "1970-01-01T00:00:00.000Z" },
  );
});

test("agent calls map to phases by their name", () => {
  assert.equal(phaseOfAgent("worker-1-2"), "implement");
  assert.equal(phaseOfAgent("review-1-after-fix-1"), "review");
  assert.equal(phaseOfAgent("fix-1-1"), "fix");
});

test("a numbered run writes its state while it goes on and its result once", () => {
  const repo = root();
  const paths = runPaths("shop", "r7");
  let clock = Date.parse("2026-12-16T10:00:00Z");
  const report = createRunReport(repo, paths, {
    now: () => clock,
    pid: 4242,
    processStart: () => "Wed Dec 16 10:00:00 2026",
  });
  assert.equal(report.active, true);
  report.update("prepare", NO_FACTS);
  const stateFile = join(repo, ".sandcastle/logs/runs/r7/state.json");
  assert.deepEqual(read<RunProgress>(stateFile), {
    schema: 1,
    runId: "r7",
    pid: 4242,
    pidStartedAt: "Wed Dec 16 10:00:00 2026",
    startedAt: "2026-12-16T10:00:00.000Z",
    updatedAt: "2026-12-16T10:00:00.000Z",
    phase: "prepare",
    ...NO_FACTS,
  });

  const facts = { ...NO_FACTS, branch: "backlog/issue-4", pr: PR, costUsd: 1.5 };
  clock += 30_000;
  report.update("implement", facts);
  // Within a minute of the last write a touch writes nothing; after it, it does.
  clock += 30_000;
  report.touch(() => ({ ...facts, costUsd: 2 }));
  assert.equal(read<RunProgress>(stateFile).costUsd, 1.5);
  clock += 30_000;
  report.touch(() => ({ ...facts, costUsd: 2 }));
  assert.equal(read<RunProgress>(stateFile).costUsd, 2);
  assert.equal(read<RunProgress>(stateFile).phase, "implement");

  clock = Date.parse("2026-12-16T11:00:00Z");
  writeUpdatePending(repo, true, "harness v0.35.0 is released");
  report.finish(facts, END);
  const resultFile = join(repo, ".sandcastle/logs/runs/r7/result.json");
  assert.deepEqual(read<RunStatus>(resultFile), {
    schema: 1,
    runId: "r7",
    state: "done",
    phase: null,
    startedAt: "2026-12-16T10:00:00.000Z",
    endedAt: "2026-12-16T11:00:00.000Z",
    branch: "backlog/issue-4",
    pr: PR,
    changedFiles: ["src/a.ts"],
    changedFilesTruncated: false,
    costUsd: 1.5,
    usage: null,
    outcome: "pr",
    reason: null,
    blocked: [],
    blockFailed: [],
    account: null,
    harnessUpdatePending: true,
    wip: null,
    cause: null,
    fault: null,
    machineRestarted: null,
    resumeAt: null,
    reviewSkipped: null,
  });
  // The first result stands, and nothing is written after it.
  report.finish(facts, { ...END, end: "stopped by SIGHUP", ok: false });
  report.update("review", facts);
  assert.equal(read<RunStatus>(resultFile).outcome, "pr");
  assert.equal(read<RunProgress>(stateFile).phase, "implement");
});

test("a failed and a stopped end give the states of the same name", () => {
  for (const [end, state] of [
    ["stopped at maxHours", "failed"],
    ["stopped by SIGHUP", "stopped"],
  ] as const) {
    const repo = root();
    const paths = runPaths("shop", "r8");
    const report = createRunReport(repo, paths, { processStart: () => undefined });
    report.finish(NO_FACTS, { ...END, end, ok: false });
    const result = read<RunStatus>(join(repo, ".sandcastle/logs/runs/r8/result.json"));
    assert.equal(result.state, state);
    assert.equal(result.outcome, state);
    assert.equal(result.harnessUpdatePending, false);
    // A failed result says why in a word a program can switch on.
    assert.equal(result.cause, state === "failed" ? "error" : null);
  }
});

test("a failed result names whose side it failed on; any other outcome names none", () => {
  for (const [end, fault, expected] of [
    ["stopped before the first run: host port 21000 down", "environment", "environment"],
    ["stopped, Theme backlog/issue-540 is not in the backlog", "theme", "theme"],
    ["stopped, authentication failed", undefined, null],
    // A stop by a human or a signal is no failure of anyone's.
    ["stopped by SIGHUP", "environment", null],
  ] as const) {
    const repo = root();
    const paths = runPaths("shop", "r8");
    const report = createRunReport(repo, paths, { processStart: () => undefined });
    report.finish(NO_FACTS, { ...END, end, ok: false, fault });
    const result = read<RunStatus>(join(repo, ".sandcastle/logs/runs/r8/result.json"));
    assert.equal(result.fault, expected, end);
  }
  const repo = root();
  const report = createRunReport(repo, runPaths("shop", "r9"), { processStart: () => undefined });
  report.finish(NO_FACTS, { ...END, fault: "theme" });
  const done = read<RunStatus>(join(repo, ".sandcastle/logs/runs/r9/result.json"));
  assert.equal(done.outcome, "no-change");
  assert.equal(done.fault, null);
});

test("a run every account of which is out ends as account-limit, with the time to go on and no fault", () => {
  const end = "stopped at the account limit";
  assert.deepEqual(outcomeOf({ end, ok: false, pr: PR, resumeAt: "2026-12-16T17:00:00.000Z" }), {
    outcome: "account-limit",
    reason: end,
  });
  const repo = root();
  const report = createRunReport(repo, runPaths("shop", "r9"), { processStart: () => undefined });
  report.finish(NO_FACTS, {
    ...END,
    end,
    ok: false,
    fault: "environment",
    resumeAt: "2026-12-16T17:00:00.000Z",
  });
  const result = read<RunStatus>(join(repo, ".sandcastle/logs/runs/r9/result.json"));
  assert.deepEqual(
    [result.state, result.outcome, result.resumeAt, result.fault, result.cause],
    ["done", "account-limit", "2026-12-16T17:00:00.000Z", null, null],
  );
  // A stop during the end is a stop.
  assert.equal(
    outcomeOf({ end: "stopped by SIGTERM", ok: false, pr: PR, resumeAt: "x" }).outcome,
    "stopped",
  );
});

test("a fault read back from a result is one of the two words, or none", () => {
  assert.equal(faultOf("environment"), "environment");
  assert.equal(faultOf("theme"), "theme");
  assert.equal(faultOf(undefined), null);
  assert.equal(faultOf("machine"), null);
});

test("run r0 records nothing", () => {
  const repo = root();
  const report = createRunReport(repo, runPaths("shop", "r0"));
  assert.equal(report.active, false);
  report.update("implement", NO_FACTS);
  report.finish(NO_FACTS, END);
  assert.equal(existsSync(join(repo, ".sandcastle")), false);
});

test("a new launch of a run id starts without the records of an earlier one", () => {
  const repo = root();
  const paths = runPaths("shop", "r7");
  const report = createRunReport(repo, paths, { processStart: () => undefined });
  report.update("implement", NO_FACTS);
  report.finish(NO_FACTS, END);
  clearRunRecords(repo, paths);
  assert.equal(existsSync(join(repo, ".sandcastle/logs/runs/r7/state.json")), false);
  assert.equal(existsSync(join(repo, ".sandcastle/logs/runs/r7/result.json")), false);
});

test("whether a harness update is pending is what the last start said; nothing said is no", () => {
  const repo = root();
  assert.equal(readUpdatePending(repo), false);
  writeUpdatePending(repo, true);
  assert.equal(readUpdatePending(repo), true);
  writeUpdatePending(repo, false);
  assert.equal(readUpdatePending(repo), false);
});
