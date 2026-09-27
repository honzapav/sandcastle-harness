import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  claudeCodeVersionIn,
  createRunLog,
  loopId,
  PROMPTS_DIR,
  RUN_RECORD_SCHEMA,
  RUNS_LOG_PATH,
  SESSIONS_DIR,
} from "./runlog.mts";

const START = new Date("2026-09-27T10:15:30.456Z");

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function records(root: string): Record<string, unknown>[] {
  return readFileSync(join(root, RUNS_LOG_PATH), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("the loop id is the loop start in UTC to the second", () => {
  assert.equal(loopId(START), "20260927T101530Z");
});

test("every record is one JSON line with schema, loop id and time", () => {
  const root = tempDir("runlog-");
  const runLog = createRunLog(root, START, () => {});
  runLog.append({ type: "loop-end", outcome: "complete, backlog empty" });
  runLog.append({ type: "loop-end", outcome: "stopped by SIGTERM" });
  const [first, second] = records(root);
  assert.equal(first.schema, RUN_RECORD_SCHEMA);
  assert.equal(first.loop, "20260927T101530Z");
  assert.equal(first.type, "loop-end");
  assert.equal(first.outcome, "complete, backlog empty");
  assert.ok(!Number.isNaN(Date.parse(String(first.at))));
  assert.equal(second.outcome, "stopped by SIGTERM");
});

test("a prompt is stored once under its content hash", () => {
  const root = tempDir("runlog-");
  const prompt = join(root, "prompt.generated.md");
  writeFileSync(prompt, "# Prompt\nwork the backlog\n");
  const runLog = createRunLog(root, START, () => {});
  const hash = runLog.archivePrompt(prompt);
  assert.match(hash ?? "", /^[0-9a-f]{16}$/);
  assert.equal(runLog.archivePrompt(prompt), hash);
  assert.equal(
    readFileSync(join(root, PROMPTS_DIR, `${hash}.md`), "utf8"),
    "# Prompt\nwork the backlog\n",
  );
  writeFileSync(prompt, "# Prompt\nchanged\n");
  assert.notEqual(runLog.archivePrompt(prompt), hash);
  assert.equal(readdirSync(join(root, PROMPTS_DIR)).length, 2);
});

test("a session is copied with its subagents under the loop id and the run name", () => {
  const root = tempDir("runlog-");
  const store = tempDir("claude-projects-");
  const session = join(store, "abc-123.jsonl");
  writeFileSync(
    session,
    [
      '{"type":"user","version":"2.1.280","sessionId":"abc-123"}',
      '{"type":"assistant","version":"2.1.283","sessionId":"abc-123"}',
    ].join("\n"),
  );
  mkdirSync(join(store, "abc-123", "subagents"), { recursive: true });
  writeFileSync(join(store, "abc-123", "subagents", "agent-1.jsonl"), '{"type":"user"}\n');
  const runLog = createRunLog(root, START, () => {});
  const archived = runLog.archiveSession(session, "worker-1-1");
  const dir = join(SESSIONS_DIR, "20260927T101530Z", "worker-1-1");
  assert.deepEqual(archived, {
    sessionId: "abc-123",
    transcript: join(dir, "abc-123.jsonl"),
    claudeCodeVersion: "2.1.283",
  });
  assert.equal(
    readFileSync(join(root, dir, "abc-123.jsonl"), "utf8"),
    readFileSync(session, "utf8"),
  );
  assert.ok(existsSync(join(root, dir, "abc-123", "subagents", "agent-1.jsonl")));
});

test("a missing session is no archive and no warning", () => {
  const root = tempDir("runlog-");
  const warnings: string[] = [];
  const runLog = createRunLog(root, START, (m) => warnings.push(m));
  assert.equal(runLog.archiveSession(undefined, "worker-1-1"), undefined);
  assert.equal(runLog.archiveSession(join(root, "gone.jsonl"), "worker-1-1"), undefined);
  assert.deepEqual(warnings, []);
});

test("a write that fails warns once and never throws", () => {
  const root = tempDir("runlog-");
  // A file where the logs directory should be makes every write fail.
  writeFileSync(join(root, ".sandcastle"), "");
  const warnings: string[] = [];
  const runLog = createRunLog(root, START, (m) => warnings.push(m));
  runLog.append({ type: "loop-end", outcome: "a" });
  runLog.append({ type: "loop-end", outcome: "b" });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /runs\.jsonl failed/);
});

test("the Claude Code version is the last one the session names", () => {
  assert.equal(
    claudeCodeVersionIn(
      '{"version":"2.1.1"}\n{"text":"\\"version\\":\\"9\\""}\n{"version":"2.1.2"}',
    ),
    "2.1.2",
  );
  assert.equal(claudeCodeVersionIn('{"type":"user"}'), undefined);
});
