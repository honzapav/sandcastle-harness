import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runPaths } from "../run-dir.mts";
import {
  LAUNCH_FILE,
  RESULT_FILE,
  type RunProgress,
  type RunStatus,
  runFile,
  STATE_FILE,
  writeJsonFile,
  writeUpdatePending,
} from "../run-result.mts";
import { runStatus, type StatusDeps, statusLines } from "./status.mts";

const fixture = <T extends object = RunStatus>(name: string): T =>
  JSON.parse(
    readFileSync(new URL(`../../fixtures/contract/${name}.json`, import.meta.url), "utf8"),
  );

function repo(runId: string, over: Partial<StatusDeps> = {}): StatusDeps {
  const repoRoot = mkdtempSync(join(tmpdir(), "status-"));
  return {
    repoRoot,
    paths: runPaths("shop", runId),
    liveness: () => ({ state: "dead" }),
    processAlive: () => false,
    ...over,
  };
}

const USAGE = {
  inputTokens: 1200,
  cacheCreationInputTokens: 48000,
  cacheReadInputTokens: 910000,
  outputTokens: 21000,
};
const WORKING: RunProgress = {
  schema: 1,
  runId: "r27",
  pid: 48211,
  pidStartedAt: "Wed Dec 16 10:00:19 2026",
  startedAt: "2026-12-16T10:00:20.000Z",
  updatedAt: "2026-12-16T10:31:10.000Z",
  phase: "implement",
  branch: "backlog/issue-14",
  pr: { number: 33, url: "https://github.com/acme/shop/pull/33" },
  costUsd: 1.8421,
  usage: USAGE,
  account: { name: "tempo", fiveHour: 42.12, sevenDay: 61, at: "2026-12-16T10:31:07.000Z" },
};

const files = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();

test("a run nothing is on record for is unknown, not an error", () => {
  const deps = repo("r99");
  assert.deepEqual(runStatus(deps), fixture("status-unknown"));
});

test("a run whose launcher is still starting it is preparing", () => {
  const deps = repo("r27", {
    liveness: () => ({ state: "alive", reason: "starting, launcher process 48100" }),
  });
  writeJsonFile(runFile(deps.repoRoot, deps.paths, LAUNCH_FILE), {
    schema: 1,
    runId: "r27",
    theme: "backlog/issue-14",
    account: "tempo",
    launchedAt: "2026-12-16T10:00:00.000Z",
  });
  assert.deepEqual(runStatus(deps), fixture("status-preparing"));
});

test("a run whose supervisor works is working, with what the supervisor last wrote", () => {
  const seen: { pid: number; started?: string }[] = [];
  const deps = repo("r27", {
    liveness: () => ({ state: "alive", reason: "tmux session sandcastle-shop-r27" }),
    processAlive: (record) => {
      seen.push(record);
      return true;
    },
  });
  writeJsonFile(runFile(deps.repoRoot, deps.paths, STATE_FILE), WORKING);
  writeUpdatePending(deps.repoRoot, true);
  assert.deepEqual(runStatus(deps), fixture("status-working"));
  // The pid alone is not the process: its start time is compared too.
  assert.deepEqual(seen, [{ pid: 48211, started: "Wed Dec 16 10:00:19 2026" }]);
});

test("the phases map to the states: prepare, the agent's phases, hand-over", () => {
  for (const [phase, state] of [
    ["prepare", "preparing"],
    ["implement", "working"],
    ["review", "working"],
    ["fix", "working"],
    ["hand-over", "handing-over"],
  ] as const) {
    const deps = repo("r27", {
      liveness: () => ({ state: "alive", reason: "supervisor process 48211" }),
      processAlive: () => true,
    });
    writeJsonFile(runFile(deps.repoRoot, deps.paths, STATE_FILE), { ...WORKING, phase });
    const status = runStatus(deps);
    assert.equal(status.state, state);
    assert.equal(status.phase, phase);
  }
});

test("a supervisor that died without a result is failed, never working", () => {
  // Nothing of the run is alive.
  const dead = repo("r29");
  const state = {
    ...WORKING,
    runId: "r29",
    startedAt: "2026-12-16T12:00:00.000Z",
    costUsd: 0.9,
    usage: null,
    account: null,
  };
  writeJsonFile(runFile(dead.repoRoot, dead.paths, STATE_FILE), state);
  assert.deepEqual(runStatus(dead), fixture("status-failed"));
  // Its tmux session still stands (or a process got its pid): failed all the same.
  const lingering = repo("r29", {
    liveness: () => ({ state: "alive", reason: "tmux session sandcastle-shop-r29" }),
  });
  writeJsonFile(runFile(lingering.repoRoot, lingering.paths, STATE_FILE), state);
  assert.deepEqual(runStatus(lingering), fixture("status-failed"));
});

test("a run that was launched, is not going on and wrote nothing is failed", () => {
  const deps = repo("r30");
  mkdirSync(join(deps.repoRoot, deps.paths.dir), { recursive: true });
  writeFileSync(join(deps.repoRoot, deps.paths.dir, "resources.json"), "{}");
  const status = runStatus(deps);
  assert.equal(status.state, "failed");
  assert.equal(status.outcome, "failed");
  assert.match(status.reason ?? "", /left no result/);
});

test("a finished run is its result, whatever else is on record", () => {
  for (const name of ["status-pr", "status-no-change"]) {
    const result = fixture(name);
    const deps = repo(result.runId, {
      liveness: () => ({ state: "alive", reason: "tmux session" }),
      processAlive: () => true,
    });
    writeJsonFile(runFile(deps.repoRoot, deps.paths, STATE_FILE), WORKING);
    writeJsonFile(runFile(deps.repoRoot, deps.paths, RESULT_FILE), result);
    assert.deepEqual(runStatus(deps), result);
  }
  assert.deepEqual(fixture("status-no-change").blocked, [11]);
  assert.deepEqual(fixture("status-no-change").blockFailed, [12]);
});

test("run r0 has no records: its session says working or nothing is known", () => {
  assert.equal(
    runStatus(
      repo("r0", { liveness: () => ({ state: "alive", reason: "tmux session sandcastle-shop" }) }),
    ).state,
    "working",
  );
  assert.equal(runStatus(repo("r0")).state, "unknown");
});

test("status changes nothing on disk", () => {
  const deps = repo("r27", {
    liveness: () => ({ state: "alive", reason: "tmux session" }),
    processAlive: () => true,
  });
  writeJsonFile(runFile(deps.repoRoot, deps.paths, STATE_FILE), WORKING);
  const before = files(deps.repoRoot).map((file) => [file, readFileSync(file, "utf8")]);
  runStatus(deps);
  runStatus(repo("r31", { repoRoot: deps.repoRoot } as Partial<StatusDeps>));
  assert.deepEqual(
    files(deps.repoRoot).map((file) => [file, readFileSync(file, "utf8")]),
    before,
  );
});

test("status without --json says the same in lines", () => {
  assert.deepEqual(statusLines(fixture("status-pr")), [
    "run r27: done (pr)",
    "branch backlog/issue-14, PR #33 https://github.com/acme/shop/pull/33",
    "cost $3.21, account tempo (5h 47.5%, 7d 61.4%)",
  ]);
  assert.deepEqual(statusLines(fixture("status-unknown")), [
    "run r99: unknown",
    "Nothing on this machine is on record for run r99.",
  ]);
});

test("when it cannot be told whether the run goes on, a run without a live supervisor on record is unknown, not failed", () => {
  const reason =
    "tmux could not be asked about session sandcastle-shop-r27, so whether the run is going on is not known";
  const deps = repo("r27", { liveness: () => ({ state: "unknown", reason }) });
  writeJsonFile(runFile(deps.repoRoot, deps.paths, LAUNCH_FILE), {
    schema: 1,
    runId: "r27",
    theme: "backlog/issue-14",
    account: null,
    launchedAt: "2026-12-16T10:00:00.000Z",
  });
  const status = runStatus(deps);
  assert.equal(status.state, "unknown");
  assert.equal(status.outcome, null);
  assert.equal(status.branch, "backlog/issue-14");
  assert.match(status.reason ?? "", /tmux could not be asked/);
  // A supervisor on record decides by itself, whatever tmux says.
  writeJsonFile(runFile(deps.repoRoot, deps.paths, STATE_FILE), WORKING);
  assert.equal(runStatus({ ...deps, processAlive: () => true }).state, "working");
  assert.equal(runStatus(deps).state, "failed");
});
