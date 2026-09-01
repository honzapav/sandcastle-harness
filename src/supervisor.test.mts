import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeConfig } from "./config.mts";
import { COMPLETE_SIGNAL } from "./prompt.mts";
import { runSupervisor, type AgentRunResult } from "./supervisor.mts";

// The supervisor is exercised with injected deps: a stubbed agent run, a
// throwing exit and an instant sleep. The notify command appends each event
// to a file, so the test asserts the exact event sequence and env.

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
  writeFileSync(join(root, ".sandcastle", "prompt.project.md"), "## Project\ntest project section\n");
  return root;
}

function makeConfig(root: string, maxRuns: number) {
  const events = join(root, "events.txt");
  const config = normalizeConfig({
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns,
    notify: `printf '%s %s %s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_RUN" "$SANDCASTLE_PROJECT" >> ${events}`,
  });
  return { config, events };
}

function eventLines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
}

const okResult = (): AgentRunResult => ({ stdout: "", completionSignal: COMPLETE_SIGNAL, iterations: [1], commits: [] });
const incompleteResult = (): AgentRunResult => ({ stdout: "", completionSignal: undefined, iterations: [1], commits: [] });

const baseDeps = {
  exit: (code: number): never => {
    throw new ExitError(code);
  },
  sleep: async () => {},
};

process.env.CLAUDE_CODE_OAUTH_TOKEN ??= "test-claude-token";
process.env.GH_TOKEN ??= "test-gh-token";

test("notifies run-started, run-finished and complete before exiting 0", async () => {
  const root = makeRepoRoot();
  const { config, events } = makeConfig(root, 2);
  await assert.rejects(
    runSupervisor(config, root, { ...baseDeps, runAgent: async () => okResult() }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(eventLines(events), [
    "run-started 1/2 testproj",
    "run-finished 1/2 testproj",
    "complete 1/2 testproj",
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
    "run-finished 1/1 testproj",
    "stopped 1/1 testproj",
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
    "run-finished 2/3 testproj",
    "complete 2/3 testproj",
  ]);
});

test("without notify in config the supervisor behaves as before", async () => {
  const root = makeRepoRoot();
  const config = normalizeConfig({ project: "testproj", keychain: { githubToken: "test.github" }, maxRuns: 1 });
  await assert.rejects(
    runSupervisor(config, root, { ...baseDeps, runAgent: async () => okResult() }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
});
