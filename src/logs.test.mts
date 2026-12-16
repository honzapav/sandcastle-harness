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

const record = (loop: string, type: string) => JSON.stringify({ schema: 1, loop, type });

function tree(dir: string, prefix = ""): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory() ? tree(dir, join(prefix, entry.name)) : [join(prefix, entry.name)],
    )
    .sort();
}

test("pruneLogs compresses the logs of finished runs and keeps what they said", () => {
  const dir = makeLogs();
  put(dir, "runs.jsonl", [record(FINISHED, "loop-start"), record(FINISHED, "loop-end")].join("\n"));
  put(dir, `backlog-issue-3-${FINISHED}-worker-1-1.log`, "agent output", 6 * DAY_MS);
  put(dir, `sessions/${FINISHED}/worker-1-1/abc.jsonl`, '{"version":"2.1.0"}', 6 * DAY_MS);
  put(dir, `sessions/${FINISHED}/worker-1-1/abc/subagents/s1.jsonl`, "{}", 6 * DAY_MS);

  const result = pruneLogs(dir, { now: NOW });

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

test("pruneLogs is done after one pass: a second one finds nothing to do", () => {
  const dir = makeLogs();
  put(dir, "runs.jsonl", record(FINISHED, "loop-end"));
  put(dir, `backlog-issue-3-${FINISHED}-worker-1-1.log`, "agent output", 6 * DAY_MS);
  pruneLogs(dir, { now: NOW });
  const before = tree(dir);
  assert.deepEqual(pruneLogs(dir, { now: NOW }), { compressed: [], removed: [], failed: [] });
  assert.deepEqual(tree(dir), before);
});

test("pruneLogs removes runs older than 12 months, compressed or not", () => {
  const dir = makeLogs();
  put(dir, "runs.jsonl", [record(OLD, "loop-end"), record(JUST_INSIDE, "loop-end")].join("\n"));
  put(dir, `backlog-issue-1-${OLD}-worker-1-1.log.gz`, "packed", 400 * DAY_MS);
  put(dir, `backlog-issue-1-${OLD}-review-1.log`, "plain", 400 * DAY_MS);
  put(dir, `sessions/${OLD}/worker-1-1/abc.jsonl.gz`, "packed", 400 * DAY_MS);
  put(dir, `backlog-issue-2-${JUST_INSIDE}-worker-1-1.log.gz`, "packed", 364 * DAY_MS);

  const result = pruneLogs(dir, { now: NOW });

  assert.deepEqual(result.removed, [
    `backlog-issue-1-${OLD}-review-1.log`,
    `backlog-issue-1-${OLD}-worker-1-1.log.gz`,
    `sessions/${OLD}`,
  ]);
  assert.deepEqual(result.compressed, []);
  assert.deepEqual(tree(dir), [`backlog-issue-2-${JUST_INSIDE}-worker-1-1.log.gz`, "runs.jsonl"]);
});

test("pruneLogs takes maxAgeMonths from the caller", () => {
  const dir = makeLogs();
  put(dir, `backlog-issue-3-${FINISHED}-worker-1-1.log.gz`, "packed", 6 * DAY_MS);
  put(dir, `backlog-issue-1-${OLD}-worker-1-1.log.gz`, "packed", 400 * DAY_MS);
  assert.deepEqual(pruneLogs(dir, { now: NOW, maxAgeMonths: 24 }).removed, []);
  assert.deepEqual(pruneLogs(dir, { now: NOW, maxAgeMonths: 1 }).removed, [
    `backlog-issue-1-${OLD}-worker-1-1.log.gz`,
  ]);
});

test("pruneLogs leaves runs.jsonl, loop.log and every file that is not a run's log alone", () => {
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

  assert.deepEqual(pruneLogs(dir, { now: NOW }), { compressed: [], removed: [], failed: [] });
  assert.deepEqual(tree(dir), Object.keys(kept).sort());
  for (const [path, content] of Object.entries(kept))
    assert.equal(readFileSync(join(dir, path), "utf8"), content);
});

test("pruneLogs does not touch the log of a running run", () => {
  const dir = makeLogs();
  // The caller's own run: named, whatever its record and its age say.
  put(dir, "runs.jsonl", [record(RUNNING, "loop-start"), record(RUNNING, "loop-end")].join("\n"));
  put(dir, `backlog-issue-5-${RUNNING}-worker-1-1.log`, "being written", 2 * DAY_MS);
  put(dir, `sessions/${RUNNING}/worker-1-1/abc.jsonl`, "{}", 2 * DAY_MS);
  // Another process's run: no loop-end and a log written a moment ago.
  put(dir, `backlog-issue-6-${FRESH_CRASH}-worker-1-1.log`, "old call", 2 * DAY_MS);
  put(dir, `backlog-issue-6-${FRESH_CRASH}-worker-1-2.log`, "being written", 60_000);
  const before = tree(dir);

  assert.deepEqual(pruneLogs(dir, { now: NOW, running: [RUNNING] }), {
    compressed: [],
    removed: [],
    failed: [],
  });
  assert.deepEqual(tree(dir), before);
});

test("pruneLogs compresses a run that never wrote its end once its logs are a day old", () => {
  const dir = makeLogs();
  put(dir, "runs.jsonl", record(CRASHED, "loop-start"));
  put(dir, `backlog-issue-4-${CRASHED}-worker-1-1.log`, "crashed", 15 * DAY_MS);
  assert.deepEqual(pruneLogs(dir, { now: NOW }).compressed, [
    `backlog-issue-4-${CRASHED}-worker-1-1.log`,
  ]);
});

test("pruneLogs on a missing directory does nothing", () => {
  const dir = join(makeLogs(), "none");
  assert.deepEqual(pruneLogs(dir, { now: NOW }), { compressed: [], removed: [], failed: [] });
  assert.equal(existsSync(dir), false);
});
