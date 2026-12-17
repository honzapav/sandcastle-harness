import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { activeRuns, sessionsIn } from "./active-runs.mts";
import {
  liveStartMarker,
  STARTS_DIR,
  startingRunIds,
  startingTheme,
  startMarkerPath,
  writeStartMarker,
} from "./run-state.mts";

const repo = (): string => mkdtempSync(join(tmpdir(), "run-state-"));
const at = (time: string) => () => time;
const T1 = "Wed Dec 16 10:00:00 2026";
const T2 = "Wed Dec 16 11:30:00 2026";

test("a start marker names the run that is starting while the launcher that wrote it lives", () => {
  const root = repo();
  assert.equal(liveStartMarker(root, "r7"), undefined);
  const remove = writeStartMarker(root, "r7");
  assert.equal(startMarkerPath(root, "r7"), join(root, STARTS_DIR, "r7.json"));
  assert.ok(existsSync(startMarkerPath(root, "r7")));
  assert.equal(liveStartMarker(root, "r7")?.pid, process.pid);
  assert.deepEqual(startingRunIds(root), ["r7"]);
  remove();
  remove();
  assert.equal(liveStartMarker(root, "r7"), undefined);
  assert.deepEqual(startingRunIds(root), []);
});

test("the marker of a launcher that died, or whose pid went to another process, is not a start", () => {
  const root = repo();
  writeStartMarker(root, "r1", { pid: 4242, startedAt: at(T1) });
  writeStartMarker(root, "r2", { pid: 4343, startedAt: at(T1) });
  assert.equal(liveStartMarker(root, "r1", { alive: () => false, startedAt: at(T1) }), undefined);
  assert.equal(liveStartMarker(root, "r2", { alive: () => true, startedAt: at(T2) }), undefined);
  assert.equal(liveStartMarker(root, "r2", { alive: () => true, startedAt: at(T1) })?.pid, 4343);
  assert.deepEqual(startingRunIds(root, { alive: () => true, startedAt: at(T1) }), ["r1", "r2"]);
});

test("removing a marker leaves the one another launcher wrote over it", () => {
  const root = repo();
  const mine = writeStartMarker(root, "r3", { pid: 4242, startedAt: at(T1) });
  writeStartMarker(root, "r3", { pid: 4343, startedAt: at(T1) });
  mine();
  assert.equal(liveStartMarker(root, "r3", { alive: () => true, startedAt: at(T1) })?.pid, 4343);
});

test("the runs of a repo that are going on: a tmux session, or a start that has not got that far", () => {
  const root = repo();
  mkdirSync(join(root, ".sandcastle/runs/r2"), { recursive: true });
  mkdirSync(join(root, ".sandcastle/runs/r5"), { recursive: true });
  writeStartMarker(root, "r9", { pid: 4242, startedAt: at(T1) });
  writeStartMarker(root, "r2", { pid: 4343, startedAt: at(T1) });
  const runs = activeRuns({
    repoRoot: root,
    project: "shop",
    sessionAlive: (name) => name === "sandcastle-shop" || name === "sandcastle-shop-r2",
    probe: { alive: () => true, startedAt: at(T1) },
  });
  assert.deepEqual(runs, [
    { runId: "r0", state: "running", session: "sandcastle-shop" },
    // A session counts before the marker of the start that made it is gone.
    { runId: "r2", state: "running", session: "sandcastle-shop-r2" },
    { runId: "r9", state: "starting", session: "sandcastle-shop-r9", pid: 4242 },
  ]);
  // A config that cannot be read gives no project: the starts are still seen.
  assert.deepEqual(
    activeRuns({
      repoRoot: root,
      probe: { alive: () => true, startedAt: at(T1) },
      cloneSessions: () => [],
    }).map((run) => `${run.runId} ${run.state}`),
    ["r2 starting", "r9 starting"],
  );
});

test("a numbered run whose supervisor is still finishing after its session is gone counts as stopping", () => {
  const root = repo();
  mkdirSync(join(root, ".sandcastle/runs/r4"), { recursive: true });
  mkdirSync(join(root, ".sandcastle/runs/r5"), { recursive: true });
  mkdirSync(join(root, ".sandcastle/runs/r6"), { recursive: true });
  writeFileSync(
    join(root, ".sandcastle/runs/r4/resources.json"),
    JSON.stringify({ runId: "r4", pid: 4242, pidStartedAt: T1 }),
  );
  // Its pid went to another process since: that supervisor is over.
  writeFileSync(
    join(root, ".sandcastle/runs/r5/resources.json"),
    JSON.stringify({ runId: "r5", pid: 4343, pidStartedAt: T2 }),
  );
  // r6 has no record (a harness before the record, or a start that never got that far).
  const runs = activeRuns({
    repoRoot: root,
    project: "shop",
    sessionAlive: () => false,
    probe: { alive: () => true, startedAt: at(T1) },
  });
  assert.deepEqual(runs, [
    { runId: "r4", state: "stopping", session: "sandcastle-shop-r4", pid: 4242 },
  ]);
});

test("without a project name the runs are found by what belongs to this clone: its starts, its supervisors, its tmux sessions", () => {
  const root = repo();
  mkdirSync(join(root, ".sandcastle/runs/r4"), { recursive: true });
  writeFileSync(
    join(root, ".sandcastle/runs/r4/resources.json"),
    JSON.stringify({ runId: "r4", pid: 4242, pidStartedAt: T1 }),
  );
  writeStartMarker(root, "r9", { pid: 4343, startedAt: at(T1) });
  const runs = activeRuns({
    repoRoot: root,
    probe: { alive: () => true, startedAt: at(T1) },
    cloneSessions: () => ["sandcastle-shop", "sandcastle-shop-r2"],
  });
  assert.deepEqual(
    runs.map((run) => `${run.runId} ${run.state} ${run.session}`),
    ["r0 running sandcastle-shop", "r2 running sandcastle-shop-r2", "r4 stopping ", "r9 starting "],
  );
});

test("the tmux sessions of a clone are the sandcastle ones whose session started in it", () => {
  const listed = [
    "sandcastle-shop\t/repos/shop",
    "sandcastle-shop-r2\t/repos/shop",
    "sandcastle-blog\t/repos/blog",
    "other\t/repos/shop",
    "",
  ].join("\n");
  assert.deepEqual(sessionsIn(listed, "/repos/shop"), ["sandcastle-shop", "sandcastle-shop-r2"]);
  assert.deepEqual(sessionsIn("", "/repos/shop"), []);
});

test("the start marker of a Dispatcher's run names its theme while the start lives", () => {
  const root = repo();
  const probe = { alive: () => true, startedAt: at(T1) };
  writeStartMarker(root, "r4", { pid: 4242, startedAt: at(T1), theme: "backlog/issue-14" });
  assert.deepEqual(startingTheme(root, "r4", probe), { live: true, theme: "backlog/issue-14" });
  writeStartMarker(root, "r5", { pid: 4243, startedAt: at(T1) });
  assert.deepEqual(startingTheme(root, "r5", probe), { live: true, theme: undefined });
  assert.deepEqual(startingTheme(root, "r4", { alive: () => false }), {
    live: false,
    theme: undefined,
  });
});
