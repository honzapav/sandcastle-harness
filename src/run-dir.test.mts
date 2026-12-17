import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { AGENT_REPO_PATH } from "./agentrepo.mts";
import { CLAUDE_HOME_PATH, LOOP_LOG_PATH } from "./config.mts";
import { EGRESS_LOG_PATH } from "./egress.mts";
import { ghConfigDir } from "./githubapp.mts";
import { HOST_POST_STOP_CLAIM_PATH } from "./host.mts";
import { LOGS_DIR } from "./logs.mts";
import { assertRunNames, listRunIds, RUNS_DIR, type RunPaths, runPaths } from "./run-dir.mts";
import { RunIdError } from "./run-id.mts";

const HOME = "/home/loop";

const inside = (path: string, dir: string): boolean => path === dir || path.startsWith(dir + sep);

test("r0 keeps the paths and names of a start without a run id", () => {
  const paths = runPaths("shop", "r0", HOME);
  assert.deepEqual(paths, {
    runId: "r0",
    dir: ".sandcastle",
    agentRepo: AGENT_REPO_PATH,
    logs: LOGS_DIR,
    prompts: ".sandcastle",
    claim: HOST_POST_STOP_CLAIM_PATH,
    ports: ".sandcastle/logs/run-ports.json",
    claudeHome: CLAUDE_HOME_PATH,
    ghDir: ghConfigDir("shop", HOME),
    tmux: "sandcastle-shop",
    network: "sandcastle-egress-shop",
    proxy: "sandcastle-egress-proxy-shop",
  });
  assert.equal(join(paths.logs, "loop.log"), LOOP_LOG_PATH);
  assert.equal(join(paths.logs, "egress.log"), EGRESS_LOG_PATH);
});

test("a numbered run lives under .sandcastle/runs/<run id> and carries its id in every name", () => {
  assert.deepEqual(runPaths("shop", "r7", HOME), {
    runId: "r7",
    dir: ".sandcastle/runs/r7",
    agentRepo: ".sandcastle/runs/r7/agent-repo",
    logs: ".sandcastle/logs/runs/r7",
    prompts: ".sandcastle/runs/r7/prompts",
    claim: ".sandcastle/runs/r7/host-post-stop.claim",
    ports: ".sandcastle/runs/r7/ports.json",
    claudeHome: ".sandcastle/runs/r7/claude-home",
    ghDir: `${ghConfigDir("shop", HOME)}-r7`,
    tmux: "sandcastle-shop-r7",
    network: "sandcastle-egress-shop-r7",
    proxy: "sandcastle-egress-proxy-shop-r7",
  });
});

test("two runs of one project share no path and no name", () => {
  const a = runPaths("shop", "r1", HOME);
  const b = runPaths("shop", "r2", HOME);
  const keys = Object.keys(a) as (keyof typeof a)[];
  for (const key of keys) assert.notEqual(a[key], b[key], key);
  // No directory of one run lies inside a directory of the other.
  const dirs = ["dir", "agentRepo", "logs", "prompts", "claudeHome", "ghDir"] as const;
  for (const x of dirs)
    for (const y of dirs) {
      assert.equal(inside(a[x], b[y]), false, `${x} of r1 inside ${y} of r2`);
      assert.equal(inside(b[x], a[y]), false, `${x} of r2 inside ${y} of r1`);
    }
});

test("a numbered run shares no name and no working directory with r0", () => {
  const manual = runPaths("shop", "r0", HOME);
  const run = runPaths("shop", "r1", HOME);
  for (const key of ["tmux", "network", "proxy", "ghDir", "claim"] as const)
    assert.notEqual(manual[key], run[key], key);
  const outside = (mine: (keyof RunPaths)[], theirs: string, what: string): void => {
    for (const key of mine)
      assert.equal(inside(run[key], theirs), false, `${key} of r1 inside ${what} of r0`);
  };
  const everything = ["dir", "agentRepo", "logs", "prompts", "claudeHome", "ghDir"] as const;
  outside([...everything], manual.agentRepo, "agentRepo");
  outside([...everything], manual.claudeHome, "claudeHome");
  outside([...everything], manual.ghDir, "ghDir");
  // The run's logs are a directory of their own inside the shared logs
  // directory; nothing else of the run is in there.
  assert.equal(run.logs, `${manual.logs}/runs/r1`);
  outside(["dir", "agentRepo", "prompts", "claim", "claudeHome", "ghDir"], manual.logs, "the logs");
});

test("a numbered run's logs are outside its directory, so they outlive its removal", () => {
  const run = runPaths("shop", "r7", HOME);
  assert.equal(inside(run.logs, run.dir), false);
  assert.equal(inside(run.logs, LOGS_DIR), true);
  // Everything else of the run on disk goes with its directory.
  for (const key of ["agentRepo", "prompts", "claim", "claudeHome"] as const)
    assert.equal(inside(run[key], run.dir), true, key);
});

test("an invalid run id never becomes a path", () => {
  assert.throws(() => runPaths("shop", "../r1", HOME));
  assert.throws(() => runPaths("shop", "1", HOME));
});

test("listRunIds names the run directories of a repo and nothing else", () => {
  const root = mkdtempSync(join(tmpdir(), "run-dir-"));
  assert.deepEqual(listRunIds(root), []);
  for (const name of ["r12", "r3", "ports", "r07"])
    mkdirSync(join(root, RUNS_DIR, name), { recursive: true });
  writeFileSync(join(root, RUNS_DIR, "r5"), "a file, not a run");
  assert.deepEqual(listRunIds(root), ["r3", "r12"]);
});

test("a numbered run is refused in a project whose name already ends like a run id", () => {
  // sandcastle-shop-r2 + r7 would read as run r7 of shop-r2 and as nothing else,
  // but shop-r2's names are also those of run r2 of a project shop.
  assert.throws(
    () => assertRunNames("shop-r2", "r7"),
    (e: unknown) =>
      e instanceof RunIdError && /shop-r2/.test(e.message) && /-r<number>/.test(e.message),
  );
  assertRunNames("shop-r2", "r0");
  assertRunNames("shop", "r7");
  assertRunNames("shop-rx", "r7");
  assertRunNames("r2-shop", "r7");
});
