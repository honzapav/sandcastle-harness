import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prepareAgentRepo } from "./agentrepo.mts";
import { checkMainTree, MainTreeError } from "./main-tree.mts";
import { runPaths } from "./run-dir.mts";

// Real git in temp dirs: a bare "origin", the shared clone the launcher runs
// in, and a numbered run's copy of the repo under it.

const plainEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_CONFIG_")) delete env[key];
  return env;
};

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: plainEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

const AS = ["-c", "user.name=t", "-c", "user.email=t@example.com"];

function commit(repo: string, file: string, message: string): string {
  writeFileSync(join(repo, file), `${message}\n`);
  git(["add", file], repo);
  git([...AS, "commit", "--quiet", "-m", message], repo);
  return git(["rev-parse", "HEAD"], repo);
}

function makeRepos(): { origin: string; shared: string; other: string } {
  const root = mkdtempSync(join(tmpdir(), "main-tree-"));
  const origin = join(root, "origin.git");
  const shared = join(root, "shared");
  const other = join(root, "other");
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], root);
  git(["clone", "--quiet", origin, shared], root);
  writeFileSync(join(shared, ".gitignore"), ".sandcastle/runs/\n.sandcastle/logs/\n");
  git(["add", ".gitignore"], shared);
  commit(shared, "README.md", "init");
  git(["push", "--quiet", "origin", "HEAD:main"], shared);
  git(["clone", "--quiet", origin, other], root);
  return { origin, shared, other };
}

const config = { requireMain: true, mainBranch: "main" };
const quiet = { stdio: "ignore" as const };

test("the check fast-forwards the shared clone and leaves a run's copy of the repo alone", () => {
  const { shared, other } = makeRepos();
  // A run in progress: its own clone under the shared one, on a commit of its
  // own, with a batch branch and a dirty worktree.
  const paths = runPaths("shop", "r1");
  const copy = prepareAgentRepo(shared, "main", paths.agentRepo);
  assert.equal(copy, join(shared, ".sandcastle/runs/r1/agent-repo"));
  git(["checkout", "--quiet", "-b", "backlog/issue-1"], copy);
  const agentCommit = commit(copy, "work.txt", "RALPH: work");
  writeFileSync(join(copy, "dirty.txt"), "uncommitted\n");

  // main moves on origin meanwhile.
  const merged = commit(other, "merged.txt", "merged");
  git(["push", "--quiet", "origin", "HEAD:main"], other);

  assert.equal(checkMainTree(config, shared, quiet), true, "the shared clone was fast-forwarded");
  assert.equal(git(["rev-parse", "HEAD"], shared), merged);
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], shared), "main");
  // The run's copy: same branch, same commit, same uncommitted file.
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], copy), "backlog/issue-1");
  assert.equal(git(["rev-parse", "HEAD"], copy), agentCommit);
  assert.match(git(["status", "--porcelain"], copy), /dirty\.txt/);
  // A second start right after finds nothing to pull.
  assert.equal(checkMainTree(config, shared, quiet), false);
});

test("a run's copy off main with local commits does not fail the check; the shared clone off main does", () => {
  const { shared } = makeRepos();
  const copy = prepareAgentRepo(shared, "main", runPaths("shop", "r2").agentRepo);
  git(["checkout", "--quiet", "-b", "backlog/issue-2"], copy);
  commit(copy, "work.txt", "RALPH: work");
  assert.equal(checkMainTree(config, shared, quiet), false);

  git(["checkout", "--quiet", "-b", "feature"], shared);
  assert.throws(
    () => checkMainTree(config, shared, quiet),
    (e: unknown) => e instanceof MainTreeError && /must have 'main' checked out/.test(e.message),
  );
});

test("the shared clone is refused with uncommitted tracked changes or local commits", () => {
  const { shared } = makeRepos();
  writeFileSync(join(shared, "README.md"), "edited\n");
  assert.throws(() => checkMainTree(config, shared, quiet), /uncommitted changes/);
  git(["checkout", "--quiet", "README.md"], shared);
  commit(shared, "local.txt", "local");
  assert.throws(
    () => checkMainTree(config, shared, quiet),
    /ahead of origin\/main \(1 local commits\)/,
  );
});

test("requireMain false skips the check", () => {
  const { shared } = makeRepos();
  git(["checkout", "--quiet", "-b", "feature"], shared);
  mkdirSync(join(shared, "x"));
  assert.equal(checkMainTree({ requireMain: false, mainBranch: "main" }, shared, quiet), false);
});

test("each step that changes the clone asks first, and a refusal leaves the clone where it was", () => {
  const { shared, other } = makeRepos();
  commit(other, "new.txt", "upstream change");
  git(["push", "--quiet", "origin", "HEAD:main"], other);
  const before = git(["rev-parse", "HEAD"], shared);
  let asked = 0;
  assert.throws(
    () =>
      checkMainTree(config, shared, {
        ...quiet,
        beforeChange: () => {
          asked += 1;
          // Fetch may go ahead; the merge may not.
          if (asked === 2) throw new Error("lock lost");
        },
      }),
    /lock lost/,
  );
  assert.equal(asked, 2);
  assert.equal(git(["rev-parse", "HEAD"], shared), before);
});

test("a fetch that does not finish in time is a start error, not a wait", () => {
  const { shared } = makeRepos();
  assert.throws(
    () => checkMainTree(config, shared, { ...quiet, fetchTimeoutMs: 1 }),
    (e: unknown) => e instanceof MainTreeError && /did not finish in/.test(e.message),
  );
});
