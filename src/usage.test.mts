import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudeCode } from "@ai-hero/sandcastle";
import type { TokenUsage } from "./pricing.mts";
import {
  addUsage,
  formatDuration,
  formatIterationLine,
  formatRunTotals,
  issueNumberIn,
  parseLoopTotals,
  readSessionText,
  resultUsageIn,
  sessionDurationMs,
  sessionUsageIn,
  subagentCountIn,
  subagentUsageOf,
  withSessionUsage,
  ZERO_USAGE,
} from "./usage.mts";

const usage: TokenUsage = {
  inputTokens: 1200,
  cacheCreationInputTokens: 34_000,
  cacheReadInputTokens: 980_000,
  outputTokens: 8_100,
};

test("durations read as time, unknown ones as a dash", () => {
  assert.equal(formatDuration(45_000), "45s");
  assert.equal(formatDuration(18 * 60_000 + 32_000), "18m32s");
  assert.equal(formatDuration(3_723_000), "1h02m03s");
  assert.equal(formatDuration(undefined), "-");
  assert.equal(formatDuration(-1), "-");
});

test("the iteration line carries issue, duration, tokens, cost and subagents", () => {
  const line = formatIterationLine({
    iteration: 2,
    iterations: 10,
    issue: 14,
    durationMs: 1_112_000,
    usage,
    costUsd: 1.234,
    subagents: 3,
  });
  assert.equal(
    line,
    "Iteration 2/10 phase=implement issue=#14 duration=18m32s in=1200 cacheWrite=34000 cacheRead=980000 out=8100 total=1023300 cost=$1.23 subagents=3",
  );
});

test("an unknown issue, duration and price degrade to placeholders", () => {
  const line = formatIterationLine({ iteration: 1, iterations: 1, usage: ZERO_USAGE });
  assert.equal(
    line,
    "Iteration 1/1 phase=implement issue=- duration=- in=0 cacheWrite=0 cacheRead=0 out=0 total=0 cost=n/a subagents=-",
  );
});

test("the run totals line keeps the iteration and commit counts it always had", () => {
  const line = formatRunTotals(3, 5, 3_723_000, usage, 12.5);
  assert.equal(
    line,
    "Run finished: 3 iterations, 5 commits, duration=1h02m03s in=1200 cacheWrite=34000 cacheRead=980000 out=8100 total=1023300 cost=$12.50",
  );
});

test("the run totals line names the issues the run closed", () => {
  const line = formatRunTotals(3, 5, 3_723_000, usage, 12.5, [12, 15]);
  assert.match(line, /^Run finished: 3 iterations, 5 commits closing #12, #15, duration=1h02m03s /);
});

test("usage sums, and a missing snapshot counts as nothing", () => {
  assert.deepEqual(addUsage(usage, undefined), usage);
  assert.deepEqual(addUsage(usage, usage), {
    inputTokens: 2400,
    cacheCreationInputTokens: 68_000,
    cacheReadInputTokens: 1_960_000,
    outputTokens: 16_200,
  });
});

test("session duration spans the first and last timestamp", () => {
  const jsonl = [
    '{"type":"user","timestamp":"2026-09-19T08:00:00.000Z"}',
    '{"type":"assistant","timestamp":"2026-09-19T08:10:00.000Z"}',
    "not json at all",
    '{"type":"assistant","timestamp":"2026-09-19T08:30:00.000Z"}',
  ].join("\n");
  assert.equal(sessionDurationMs(jsonl), 30 * 60_000);
  assert.equal(sessionDurationMs('{"timestamp":"2026-09-19T08:00:00.000Z"}'), undefined);
  assert.equal(sessionDurationMs(""), undefined);
});

test("the issue is the last one closed, else the last one a commit said it closes", () => {
  assert.equal(issueNumberIn('{"command":"gh issue close 14 --comment \\"done\\""}'), 14);
  assert.equal(issueNumberIn("RALPH: feat(loop): ...\\n\\nCloses #14\ngh issue close #15"), 15);
  assert.equal(issueNumberIn("RALPH: feat(loop): one issue\\n\\nCloses #17"), 17);
  assert.equal(issueNumberIn("nothing about issues here"), undefined);
});

test("subagents are counted from the session's Agent and Task tool calls", () => {
  const call = (id: string, name: string) =>
    JSON.stringify({
      type: "assistant",
      isSidechain: false,
      message: { role: "assistant", content: [{ type: "tool_use", id, name, input: {} }] },
    });
  const jsonl = [
    '{"type":"user","message":{"role":"user","content":"go"}}',
    call("toolu_1", "Agent"),
    call("toolu_1", "Agent"),
    call("toolu_2", "Task"),
    call("toolu_3", "Bash"),
    '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"\\"name\\":\\"Agent\\""}]}}',
    "not json",
  ].join("\n");
  assert.equal(subagentCountIn(jsonl), 2);
  assert.equal(subagentCountIn(""), 0);
});

test("an unreadable session file is not an error", () => {
  assert.equal(readSessionText(undefined), undefined);
  assert.equal(readSessionText("/nonexistent/session.jsonl"), undefined);
});

test("status totals count only the iterations of the current loop", () => {
  const log = [
    "[loop 2026-09-18T07:00:00.000Z] Run 1/24 starting (model=claude-sonnet-5, maxIterations=10, branch=b).",
    "[loop 2026-09-18T08:00:00.000Z] Iteration 1/1 issue=#11 duration=1h00m00s in=1 cacheWrite=2 cacheRead=3 out=4 total=10 cost=$9.00",
    "[loop 2026-09-19T07:00:00.000Z] Run 1/24 starting (model=claude-sonnet-5, maxIterations=10, branch=b).",
    "[loop 2026-09-19T08:00:00.000Z] Iteration 1/2 issue=#14 duration=1h00m00s in=10 cacheWrite=20 cacheRead=30 out=40 total=100 cost=$1.50",
    "[loop 2026-09-19T09:00:00.000Z] Iteration 2/2 phase=implement issue=- duration=- in=1 cacheWrite=2 cacheRead=3 out=4 total=10 cost=$0.25 subagents=2",
    "[loop 2026-09-19T09:00:01.000Z] Run finished: 2 iterations, 3 commits, duration=2h00m00s in=11 cacheWrite=22 cacheRead=33 out=44 total=110 cost=$1.75",
  ].join("\n");
  assert.deepEqual(parseLoopTotals(log), {
    iterations: 2,
    usage: {
      inputTokens: 11,
      cacheCreationInputTokens: 22,
      cacheReadInputTokens: 33,
      outputTokens: 44,
    },
    costUsd: 1.75,
  });
});

test("a log without iteration lines totals nothing", () => {
  assert.deepEqual(
    parseLoopTotals("[loop x] Run 1/24 starting (model=m, maxIterations=10, branch=b)."),
    {
      iterations: 0,
      usage: ZERO_USAGE,
      costUsd: undefined,
    },
  );
});

test("unpriced iterations still count their tokens", () => {
  const log =
    "[loop x] Iteration 1/1 issue=- duration=- in=5 cacheWrite=0 cacheRead=0 out=1 total=6 cost=n/a";
  const totals = parseLoopTotals(log);
  assert.equal(totals.iterations, 1);
  assert.equal(totals.usage.inputTokens, 5);
  assert.equal(totals.costUsd, undefined);
});

test("a review iteration says so, and older lines without a phase still count", () => {
  assert.match(
    formatIterationLine({ iteration: 1, iterations: 1, phase: "review", usage: ZERO_USAGE }),
    /phase=review/,
  );
  const old =
    "[loop x] Iteration 1/1 issue=- duration=- in=5 cacheWrite=0 cacheRead=0 out=1 total=6 cost=$0.10";
  assert.equal(parseLoopTotals(old).iterations, 1);
});

// Captured multi-turn transcript (8 messages over 14 assistant lines, text
// and tool input redacted). The last message alone is in=2 cacheWrite=1712
// cacheRead=27265 out=211, which is what sandcastle's parser reported.
const multiTurn = readFileSync(
  new URL("./fixtures/session-multi-turn.jsonl", import.meta.url),
  "utf8",
);

test("sessionUsageIn sums every message of a captured session, each once", () => {
  assert.deepEqual(sessionUsageIn(multiTurn), {
    inputTokens: 16,
    cacheCreationInputTokens: 17_284,
    cacheReadInputTokens: 170_675,
    outputTokens: 1513,
  });
});

test("sessionUsageIn leaves sidechain (subagent) lines out", () => {
  const line = (id: string, out: number, isSidechain: boolean) =>
    JSON.stringify({
      type: "assistant",
      isSidechain,
      message: {
        id,
        usage: {
          input_tokens: 1,
          cache_creation_input_tokens: 2,
          cache_read_input_tokens: 3,
          output_tokens: out,
        },
      },
    });
  const jsonl = [
    line("msg_a", 10, false),
    line("msg_b", 500, true),
    line("msg_c", 20, false),
    "not json",
  ].join("\n");
  assert.deepEqual(sessionUsageIn(jsonl), {
    inputTokens: 2,
    cacheCreationInputTokens: 4,
    cacheReadInputTokens: 6,
    outputTokens: 30,
  });
});

test("sessionUsageIn is undefined for a session without usage", () => {
  assert.equal(sessionUsageIn('{"type":"user","message":{"content":"hi"}}\n'), undefined);
});

const resultLine = JSON.stringify({
  type: "result",
  subtype: "success",
  result: "done",
  usage: {
    input_tokens: 16,
    cache_creation_input_tokens: 17_284,
    cache_read_input_tokens: 170_675,
    output_tokens: 1513,
  },
});

test("resultUsageIn reads the session totals of a stream-json result event", () => {
  assert.deepEqual(resultUsageIn(resultLine), {
    inputTokens: 16,
    cacheCreationInputTokens: 17_284,
    cacheReadInputTokens: 170_675,
    outputTokens: 1513,
  });
  assert.equal(resultUsageIn('{"type":"assistant","message":{"content":[]}}'), undefined);
  assert.equal(resultUsageIn('{"type":"result","result":"done"}'), undefined);
});

test("withSessionUsage replaces the last-message parser and adds the result totals to the stream", () => {
  const agent = withSessionUsage(claudeCode("claude-opus-5-5"));
  assert.deepEqual(agent.parseSessionUsage?.(multiTurn), sessionUsageIn(multiTurn));
  assert.deepEqual(agent.parseStreamLine(resultLine), [
    { type: "result", result: "done" },
    { type: "usage", usage: resultUsageIn(resultLine) },
  ]);
  assert.equal(agent.name, "claude-code");
  assert.ok(agent.sessionStorage);
});

test("subagentUsageOf sums the subagent transcripts sandcastle copied next to the session", () => {
  const root = mkdtempSync(join(tmpdir(), "usage-sub-"));
  const session = join(root, "abc.jsonl");
  writeFileSync(session, "");
  const sub = join(root, "abc", "subagents");
  mkdirSync(sub, { recursive: true });
  const line = (id: string, out: number) =>
    JSON.stringify({
      type: "assistant",
      isSidechain: true,
      message: {
        id,
        usage: {
          input_tokens: 1,
          cache_creation_input_tokens: 2,
          cache_read_input_tokens: 3,
          output_tokens: out,
        },
      },
    });
  writeFileSync(
    join(sub, "agent-a.jsonl"),
    `${line("m1", 10)}\n${line("m1", 10)}\n${line("m2", 5)}\n`,
  );
  writeFileSync(join(sub, "agent-b.jsonl"), `${line("m3", 7)}\n`);
  writeFileSync(join(sub, "agent-b.meta.json"), "{}");
  assert.deepEqual(subagentUsageOf(session), {
    inputTokens: 3,
    cacheCreationInputTokens: 6,
    cacheReadInputTokens: 9,
    outputTokens: 22,
  });
  assert.equal(subagentUsageOf(join(root, "none.jsonl")), undefined);
  assert.equal(subagentUsageOf(undefined), undefined);
});
