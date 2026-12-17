import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { pruneLogs } from "./logs.mts";

const NOW = new Date("2026-12-16T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;

// Loop ids by age against NOW.
const RUNNING = "20261216T110000Z";
const FINISHED = "20261210T080000Z";
const CRASHED = "20261201T080000Z";
const FRESH_CRASH = "20261216T090000Z";
const OLD = "20251101T080000Z";
const JUST_INSIDE = "20251217T080000Z";

function makeLogs(): string {
  return mkdtempSync(join(tmpdir(), "prune-logs-"));
}

/** Writes `dir/path` and sets its mtime to `ageMs` before NOW. */
function put(dir: string, path: string, content: string, ageMs = 0): void {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  const at = new Date(NOW.getTime() - ageMs);
  utimesSync(file, at, at);
}

const NOTHING = { compressed: [], removed: [], failed: [], unfinished: false };
const record = (loop: string, type: string) => JSON.stringify({ schema: 1, loop, type });

function tree(dir: string, prefix = ""): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory() ? tree(dir, join(prefix, entry.name)) : [join(prefix, entry.name)],
    )
    .sort();
}

test("pruneLogs compresses the logs of finished runs and keeps what they said", async () => {
  const dir = makeLogs();
  put(dir, "runs.jsonl", [record(FINISHED, "loop-start"), record(FINISHED, "loop-end")].join("\n"));
  put(dir, `backlog-issue-3-${FINISHED}-worker-1-1.log`, "agent output", 6 * DAY_MS);
  put(dir, `sessions/${FINISHED}/worker-1-1/abc.jsonl`, '{"version":"2.1.0"}', 6 * DAY_MS);
  put(dir, `sessions/${FINISHED}/worker-1-1/abc/subagents/s1.jsonl`, "{}", 6 * DAY_MS);

  const result = await pruneLogs(dir, { now: NOW });

  assert.deepEqual(result.compressed, [
    `backlog-issue-3-${FINISHED}-worker-1-1.log`,
    `sessions/${FINISHED}/worker-1-1/abc.jsonl`,
    `sessions/${FINISHED}/worker-1-1/abc/subagents/s1.jsonl`,
  ]);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(tree(dir), [
    `backlog-issue-3-${FINISHED}-worker-1-1.log.gz`,
    "runs.jsonl",
    `sessions/${FINISHED}/worker-1-1/abc.jsonl.gz`,
    `sessions/${FINISHED}/worker-1-1/abc/subagents/s1.jsonl.gz`,
  ]);
  const packed = join(dir, `backlog-issue-3-${FINISHED}-worker-1-1.log.gz`);
  assert.equal(gunzipSync(readFileSync(packed)).toString(), "agent output");
  // The copy keeps the log's time, so a listing still shows when the run wrote it.
  assert.equal(statSync(packed).mtimeMs, NOW.getTime() - 6 * DAY_MS);
});

test("pruneLogs is done after one pass: a second one finds nothing to do", async () => {
  const dir = makeLogs();
  put(dir, "runs.jsonl", record(FINISHED, "loop-end"));
  put(dir, `backlog-issue-3-${FINISHED}-worker-1-1.log`, "agent output", 6 * DAY_MS);
  await pruneLogs(dir, { now: NOW });
  const before = tree(dir);
  assert.deepEqual(await pruneLogs(dir, { now: NOW }), NOTHING);
  assert.deepEqual(tree(dir), before);
});

test("pruneLogs removes runs older than 12 months, compressed or not", async () => {
  const dir = makeLogs();
  put(dir, "runs.jsonl", [record(OLD, "loop-end"), record(JUST_INSIDE, "loop-end")].join("\n"));
  put(dir, `backlog-issue-1-${OLD}-worker-1-1.log.gz`, "packed", 400 * DAY_MS);
  put(dir, `backlog-issue-1-${OLD}-review-1.log`, "plain", 400 * DAY_MS);
  put(dir, `sessions/${OLD}/worker-1-1/abc.jsonl.gz`, "packed", 400 * DAY_MS);
  put(dir, `backlog-issue-2-${JUST_INSIDE}-worker-1-1.log.gz`, "packed", 364 * DAY_MS);

  const result = await pruneLogs(dir, { now: NOW });

  assert.deepEqual(result.removed, [
    `backlog-issue-1-${OLD}-review-1.log`,
    `backlog-issue-1-${OLD}-worker-1-1.log.gz`,
    `sessions/${OLD}`,
  ]);
  assert.deepEqual(result.compressed, []);
  assert.deepEqual(tree(dir), [`backlog-issue-2-${JUST_INSIDE}-worker-1-1.log.gz`, "runs.jsonl"]);
});

test("pruneLogs takes maxAgeMonths from the caller", async () => {
  const dir = makeLogs();
  put(dir, `backlog-issue-3-${FINISHED}-worker-1-1.log.gz`, "packed", 6 * DAY_MS);
  put(dir, `backlog-issue-1-${OLD}-worker-1-1.log.gz`, "packed", 400 * DAY_MS);
  assert.deepEqual((await pruneLogs(dir, { now: NOW, maxAgeMonths: 24 })).removed, []);
  assert.deepEqual((await pruneLogs(dir, { now: NOW, maxAgeMonths: 1 })).removed, [
    `backlog-issue-1-${OLD}-worker-1-1.log.gz`,
  ]);
});

test("pruneLogs leaves runs.jsonl, loop.log and every file that is not a run's log alone", async () => {
  const dir = makeLogs();
  const kept: Record<string, string> = {
    "runs.jsonl": [record(OLD, "loop-start"), record(OLD, "loop-end")].join("\n"),
    "loop.log": "[loop 2025-01-01T00:00:00.000Z] old line",
    "egress.log": "refused example.com",
    "gate.log": "a repo's own log",
    "host-post-stop.claim": "123",
    "ralph-backlog-2025-08-30-worker-1.log": "a log from before loop ids",
    "prompts/0123456789abcdef.md": "prompt",
  };
  for (const [path, content] of Object.entries(kept)) put(dir, path, content, 500 * DAY_MS);

  assert.deepEqual(await pruneLogs(dir, { now: NOW }), NOTHING);
  assert.deepEqual(tree(dir), Object.keys(kept).sort());
  for (const [path, content] of Object.entries(kept))
    assert.equal(readFileSync(join(dir, path), "utf8"), content);
});

test("pruneLogs does not touch the log of a running run", async () => {
  const dir = makeLogs();
  // The caller's own run: named, whatever its record and its age say.
  put(dir, "runs.jsonl", [record(RUNNING, "loop-start"), record(RUNNING, "loop-end")].join("\n"));
  put(dir, `backlog-issue-5-${RUNNING}-worker-1-1.log`, "being written", 2 * DAY_MS);
  put(dir, `sessions/${RUNNING}/worker-1-1/abc.jsonl`, "{}", 2 * DAY_MS);
  // Another process's run: no loop-end and a log written a moment ago.
  put(dir, `backlog-issue-6-${FRESH_CRASH}-worker-1-1.log`, "old call", 2 * DAY_MS);
  put(dir, `backlog-issue-6-${FRESH_CRASH}-worker-1-2.log`, "being written", 60_000);
  const before = tree(dir);

  assert.deepEqual(await pruneLogs(dir, { now: NOW, running: [RUNNING] }), NOTHING);
  assert.deepEqual(tree(dir), before);
});

test("pruneLogs compresses a run that never wrote its end once its logs are a day old", async () => {
  const dir = makeLogs();
  put(dir, "runs.jsonl", record(CRASHED, "loop-start"));
  put(dir, `backlog-issue-4-${CRASHED}-worker-1-1.log`, "crashed", 15 * DAY_MS);
  assert.deepEqual((await pruneLogs(dir, { now: NOW })).compressed, [
    `backlog-issue-4-${CRASHED}-worker-1-1.log`,
  ]);
});

test("pruneLogs on a missing directory does nothing", async () => {
  const dir = join(makeLogs(), "none");
  assert.deepEqual(await pruneLogs(dir, { now: NOW }), NOTHING);
  assert.equal(existsSync(dir), false);
});

test("pruneLogs reads the loop id from its place before the agent's name, not from the branch", async () => {
  const dir = makeLogs();
  // A branch named after a date long ago, a run from last week.
  const log = `backlog-20200101T000000Z-${FINISHED}-worker-1-1.log`;
  put(dir, "runs.jsonl", record(FINISHED, "loop-end"));
  put(dir, log, "recent", 6 * DAY_MS);
  const result = await pruneLogs(dir, { now: NOW });
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.compressed, [log]);
  assert.deepEqual(tree(dir), [`${log}.gz`, "runs.jsonl"]);
});

test("pruneLogs removes the partial copies an interrupted pass left, not one being written", async () => {
  const dir = makeLogs();
  const MINUTE_MS = 60_000;
  put(dir, `backlog-issue-3-${FINISHED}-worker-1-1.log.gz.partial`, "torn", 2 * DAY_MS);
  put(dir, `sessions/${FINISHED}/worker-1-1/abc.jsonl.gz.partial`, "torn", 2 * DAY_MS);
  put(dir, `backlog-issue-3-${FINISHED}-worker-1-2.log.gz.partial`, "in flight", MINUTE_MS);
  const result = await pruneLogs(dir, { now: NOW, running: [FINISHED] });
  assert.deepEqual(result.removed, [
    `backlog-issue-3-${FINISHED}-worker-1-1.log.gz.partial`,
    `sessions/${FINISHED}/worker-1-1/abc.jsonl.gz.partial`,
  ]);
  assert.deepEqual(tree(dir), [`backlog-issue-3-${FINISHED}-worker-1-2.log.gz.partial`]);
});

test("pruneLogs stops when its time is up and the next pass goes on where it ended", async () => {
  const dir = makeLogs();
  put(dir, "runs.jsonl", record(FINISHED, "loop-end"));
  for (const call of [1, 2, 3])
    put(dir, `backlog-issue-3-${FINISHED}-worker-1-${call}.log`, `call ${call}`, 6 * DAY_MS);
  // Every look at the clock is 4 ms later; 10 ms are enough for two files.
  let at = 0;
  const clock = () => {
    at += 4;
    return at;
  };
  const first = await pruneLogs(dir, { now: NOW, budgetMs: 10, clock });
  assert.equal(first.unfinished, true);
  assert.equal(first.compressed.length, 2);
  const second = await pruneLogs(dir, { now: NOW });
  assert.equal(second.unfinished, false);
  assert.equal(second.compressed.length, 1);
  assert.deepEqual(
    tree(dir).filter((name) => name.endsWith(".log")),
    [],
  );
});

test("pruneLogs ends the pass when the caller says stop", async () => {
  const dir = makeLogs();
  put(dir, "runs.jsonl", record(FINISHED, "loop-end"));
  put(dir, `backlog-issue-3-${FINISHED}-worker-1-1.log`, "one", 6 * DAY_MS);
  put(dir, `backlog-issue-1-${OLD}-worker-1-1.log`, "old", 400 * DAY_MS);
  const before = tree(dir);
  assert.deepEqual(await pruneLogs(dir, { now: NOW, stop: () => true }), {
    ...NOTHING,
    unfinished: true,
  });
  assert.deepEqual(tree(dir), before);
});

test("pruneLogs compresses a large log without changing a byte, and reads a long runs.jsonl with a torn line", async () => {
  const dir = makeLogs();
  const big = Buffer.alloc(3 * 1024 * 1024, "sandcastle log line\n");
  const lines = Array.from({ length: 5000 }, () => record(CRASHED, "session"));
  put(dir, "runs.jsonl", [...lines, '{"loop":"torn', record(FINISHED, "loop-end")].join("\n"));
  put(dir, `backlog-issue-3-${FINISHED}-worker-1-1.log`, "", 6 * DAY_MS);
  writeFileSync(join(dir, `backlog-issue-3-${FINISHED}-worker-1-1.log`), big);
  const result = await pruneLogs(dir, { now: NOW });
  assert.deepEqual(result.compressed, [`backlog-issue-3-${FINISHED}-worker-1-1.log`]);
  const packed = readFileSync(join(dir, `backlog-issue-3-${FINISHED}-worker-1-1.log.gz`));
  assert.ok(packed.length < big.length / 10);
  assert.ok(gunzipSync(packed).equals(big));
});

// Numbered runs (run-dir.mts) keep their logs in runs/<run id>/ under the
// shared logs directory, each with a runs.jsonl of its own.

test("pruneLogs covers the logs of numbered runs under runs/<run id>/", async () => {
  const dir = makeLogs();
  const ended = [record(FINISHED, "loop-start"), record(FINISHED, "loop-end")].join("\n");
  put(dir, "runs/r7/runs.jsonl", ended, 6 * DAY_MS);
  put(dir, "runs/r7/loop.log", "supervisor output", 6 * DAY_MS);
  put(dir, `runs/r7/backlog-issue-3-${FINISHED}-worker-1-1.log`, "agent output", 6 * DAY_MS);
  put(dir, `runs/r7/sessions/${FINISHED}/worker-1-1/abc.jsonl`, "{}", 6 * DAY_MS);
  // A run that is going on: no loop-end, logs written a moment ago.
  put(dir, "runs/r8/runs.jsonl", record(FRESH_CRASH, "loop-start"));
  put(dir, `runs/r8/backlog-issue-4-${FRESH_CRASH}-worker-1-1.log`, "still writing");
  // An orphan partial copy in a run's directory goes like one at the top.
  put(dir, `runs/r7/backlog-issue-3-${FINISHED}-review-1.log.gz.partial`, "half", 6 * DAY_MS);
  // Not a run's directory: left alone.
  put(dir, `runs/notes/backlog-issue-9-${FINISHED}-worker-1-1.log`, "x", 6 * DAY_MS);

  const result = await pruneLogs(dir, { now: NOW });

  assert.deepEqual(result.compressed, [
    `runs/r7/backlog-issue-3-${FINISHED}-worker-1-1.log`,
    `runs/r7/sessions/${FINISHED}/worker-1-1/abc.jsonl`,
  ]);
  assert.deepEqual(result.removed, [`runs/r7/backlog-issue-3-${FINISHED}-review-1.log.gz.partial`]);
  assert.deepEqual(tree(dir), [
    `runs/notes/backlog-issue-9-${FINISHED}-worker-1-1.log`,
    `runs/r7/backlog-issue-3-${FINISHED}-worker-1-1.log.gz`,
    "runs/r7/loop.log",
    "runs/r7/runs.jsonl",
    `runs/r7/sessions/${FINISHED}/worker-1-1/abc.jsonl.gz`,
    `runs/r8/backlog-issue-4-${FRESH_CRASH}-worker-1-1.log`,
    "runs/r8/runs.jsonl",
  ]);
});

test("pruneLogs removes a numbered run's whole log directory once nothing in it is younger than 12 months", async () => {
  const dir = makeLogs();
  const old = 400 * DAY_MS;
  put(dir, "runs/r3/runs.jsonl", record(OLD, "loop-end"), old);
  put(dir, "runs/r3/loop.log", "supervisor output", old);
  put(dir, "runs/r3/egress.log", "", old);
  put(dir, "runs/r3/prompts/abc.md", "prompt", old);
  put(dir, `runs/r3/backlog-issue-1-${OLD}-worker-1-1.log.gz`, "x", old);
  // Old logs, but the run wrote its record a week ago: the directory stays.
  put(dir, "runs/r4/runs.jsonl", record(OLD, "loop-end"), 7 * DAY_MS);
  put(dir, `runs/r4/backlog-issue-2-${OLD}-worker-1-1.log`, "x", old);
  // The shared directory's own files are never removed by age.
  put(dir, "loop.log", "every r0 loop appends here", old);
  put(dir, "runs.jsonl", "", old);

  const result = await pruneLogs(dir, { now: NOW });

  assert.deepEqual(result.removed, [
    "runs/r3",
    `runs/r3/backlog-issue-1-${OLD}-worker-1-1.log.gz`,
    `runs/r4/backlog-issue-2-${OLD}-worker-1-1.log`,
  ]);
  assert.deepEqual(tree(dir), ["loop.log", "runs.jsonl", "runs/r4/runs.jsonl"]);
});

test("the budget of a prune is one for the shared directory and the numbered runs together", async () => {
  const dir = makeLogs();
  put(dir, "runs.jsonl", record(FINISHED, "loop-end"));
  put(dir, `backlog-issue-3-${FINISHED}-worker-1-1.log`, "a", 6 * DAY_MS);
  put(dir, "runs/r7/runs.jsonl", record(FINISHED, "loop-end"));
  put(dir, `runs/r7/backlog-issue-3-${FINISHED}-worker-1-1.log`, "b", 6 * DAY_MS);
  let asked = 0;
  const result = await pruneLogs(dir, { now: NOW, stop: () => ++asked > 1 });
  assert.deepEqual(result.compressed, [`backlog-issue-3-${FINISHED}-worker-1-1.log`]);
  assert.equal(result.unfinished, true);
});
