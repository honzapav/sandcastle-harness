import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeConfig } from "./config.mts";
import { COMPLETE_SIGNAL } from "./prompt.mts";
import { runSupervisor, type AgentRunResult, type SupervisorDeps } from "./supervisor.mts";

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

const okResult = (): AgentRunResult => ({ stdout: "", completionSignal: COMPLETE_SIGNAL, iterations: [{}], commits: [] });
const incompleteResult = (): AgentRunResult => ({ stdout: "", completionSignal: undefined, iterations: [{}], commits: [] });

const baseDeps = {
  exit: (code: number): never => {
    throw new ExitError(code);
  },
  sleep: async () => {},
  openPullRequestHeads: () => [] as string[],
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

test("an authentication failure stops the loop at once instead of backing off", async () => {
  const root = makeRepoRoot();
  const { config, events } = makeConfig(root, 3);
  const sleeps: number[] = [];
  const runAgent = async (): Promise<AgentRunResult> => {
    throw new Error("claude-code exited with code 1:\nInvalid API key · Please run /login");
  };
  await assert.rejects(
    runSupervisor(config, root, { ...baseDeps, sleep: async (ms) => { sleeps.push(ms); }, runAgent }),
    (e: unknown) => e instanceof ExitError && e.code === 1,
  );
  assert.deepEqual(eventLines(events), [
    "run-started 1/3 testproj",
    "run-failed 1/3 testproj",
    "stopped 1/3 testproj",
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
    if (calls === 1) return { ...incompleteResult(), stdout: "Implemented retry on 429 Too Many Requests and rate limit headers." };
    return okResult();
  };
  await assert.rejects(
    runSupervisor(config, root, { ...baseDeps, runAgent }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(eventLines(events), [
    "run-started 1/2 testproj",
    "run-finished 1/2 testproj",
    "run-started 2/2 testproj",
    "run-finished 2/2 testproj",
    "complete 2/2 testproj",
  ]);
});

test("run-finished carries per-iteration token totals and the issues the commits close", async () => {
  const root = makeRepoRoot();
  const messages = join(root, "messages.txt");
  const config = normalizeConfig({
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
    notify: `[ "$SANDCASTLE_EVENT" = run-finished ] && printf '%s\\n' "$SANDCASTLE_MESSAGE" >> ${messages}; true`,
  });
  const assistant = (id: string, usage: Record<string, number>) => JSON.stringify({ type: "assistant", message: { id, usage } });
  const session1 = join(root, "s1.jsonl");
  writeFileSync(session1, [
    assistant("m1", { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 100 }),
    assistant("m1", { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 100 }),
    assistant("m2", { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 1000, output_tokens: 200 }),
  ].join("\n"));
  const logged: string[] = [];
  const original = console.log;
  console.log = (line: string) => logged.push(line);
  try {
    await assert.rejects(
      runSupervisor(config, root, {
        ...baseDeps,
        runAgent: async () => ({
          ...okResult(),
          iterations: [
            { sessionFilePath: session1 },
            { usage: { inputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 2000, outputTokens: 50 } },
            {},
          ],
          commits: [{ sha: "a1" }, { sha: "b2" }, { sha: "c3" }],
        }),
        commitMessage: (sha) => ({ a1: "RALPH: retry on 429\n\nRefs #40", b2: "RALPH: auth fail-fast\n\nCloses #15", c3: "RALPH: unknown keys\n\nfixes #12" })[sha] ?? "",
      }),
      (e: unknown) => e instanceof ExitError && e.code === 0,
    );
  } finally {
    console.log = original;
  }
  assert.ok(logged.some((l) => l.includes("Iteration 1/3 tokens: in 20, cache write 1.0k, cache read 1.0k, out 300.")), logged.join("\n"));
  assert.ok(logged.some((l) => l.includes("Iteration 2/3 tokens: in 5, cache write 0, cache read 2.0k, out 50.")), logged.join("\n"));
  assert.ok(logged.some((l) => l.includes("Iteration 3/3 tokens: no usage data")), logged.join("\n"));
  assert.deepEqual(eventLines(messages), [
    "Run finished: 3 iterations, 3 commits closing #12, #15, tokens in 25, cache write 1.0k, cache read 3.0k, out 350 (1 iterations without data).",
  ]);
});

test("maxHours stops the loop instead of starting a run past the deadline", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = normalizeConfig({
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 5,
    maxHours: 2,
    notify: `printf '%s %s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_RUN" >> ${events}`,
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
    "run-finished 1/5",
    "run-started 2/5",
    "run-finished 2/5",
    "stopped 3/5",
  ]);
});

test("maxHours stops instead of a limit wait that would end past the deadline", async () => {
  const root = makeRepoRoot();
  const events = join(root, "events.txt");
  const config = normalizeConfig({
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 5,
    maxHours: 1,
    notify: `printf '%s %s\\n' "$SANDCASTLE_EVENT" "$SANDCASTLE_RUN" >> ${events}`,
  });
  const sleeps: number[] = [];
  let clock = 0;
  const runAgent = async (): Promise<AgentRunResult> => {
    clock += 50 * 60_000;
    throw new Error("claude-code exited with code 1:\nYou've hit your usage limit, try later");
  };
  await assert.rejects(
    runSupervisor(config, root, { ...baseDeps, runAgent, now: () => clock, sleep: async (ms) => { sleeps.push(ms); } }),
    (e: unknown) => e instanceof ExitError && e.code === 1,
  );
  assert.deepEqual(eventLines(events), ["run-started 1/5", "run-failed 1/5", "stopped 1/5"]);
  assert.deepEqual(sleeps, [], "the 30-minute fallback wait would end past the 1-hour deadline");
});

test("resumes the batch branch whose PR is still open", async () => {
  const root = makeRepoRoot();
  const out = join(root, "branch.txt");
  const config = normalizeConfig({
    project: "testproj",
    keychain: { githubToken: "test.github" },
    maxRuns: 1,
    notify: `[ "$SANDCASTLE_EVENT" = run-started ] && printf '%s\\n' "$SANDCASTLE_BRANCH" >> ${out}; true`,
  });
  let seen: Parameters<NonNullable<SupervisorDeps["runAgent"]>>[0] | undefined;
  await assert.rejects(
    runSupervisor(config, root, {
      ...baseDeps,
      openPullRequestHeads: () => ["ralph/backlog-2000-01-01"],
      runAgent: async (options) => {
        seen = options;
        return okResult();
      },
    }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
  assert.deepEqual(eventLines(out), ["ralph/backlog-2000-01-01"]);
  assert.deepEqual(seen?.branchStrategy, { type: "branch", branch: "ralph/backlog-2000-01-01" });
});

test("without notify in config the supervisor behaves as before", async () => {
  const root = makeRepoRoot();
  const config = normalizeConfig({ project: "testproj", keychain: { githubToken: "test.github" }, maxRuns: 1 });
  await assert.rejects(
    runSupervisor(config, root, { ...baseDeps, runAgent: async () => okResult() }),
    (e: unknown) => e instanceof ExitError && e.code === 0,
  );
});

test("host mode runs the agent without a container, with a private Claude config dir and no gh auth setup-git", async () => {
  const root = makeRepoRoot();
  const config = normalizeConfig({ project: "hostproj", keychain: { githubToken: "test.github" }, sandbox: "host", maxRuns: 1 });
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
  assert.equal(sandbox.tag, "none");
  assert.equal(sandbox.env.CLAUDE_CONFIG_DIR, join(root, ".sandcastle", "claude-home"));
  assert.equal(sandbox.env.GH_TOKEN, process.env.GH_TOKEN);
  assert.ok(existsSync(join(root, ".sandcastle", "claude-home")));
  const commands = (seen.hooks?.sandbox?.onSandboxReady ?? []).map((h: { command: string }) => h.command);
  assert.deepEqual(commands, []);
});

test("docker mode keeps the container sandbox and gh auth setup-git", async () => {
  const root = makeRepoRoot();
  const config = normalizeConfig({ project: "dockerproj", keychain: { githubToken: "test.github" }, sandboxSetup: ["npm ci"], maxRuns: 1 });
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
  const commands = (seen.hooks?.sandbox?.onSandboxReady ?? []).map((h: { command: string }) => h.command);
  assert.deepEqual(commands, ["gh auth setup-git", "npm ci"]);
  assert.ok(!existsSync(join(root, ".sandcastle", "claude-home")));
});
