import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pushWip, worktreeOf } from "./wip.mts";

// Real git over throwaway repos: an origin, a repo cloned from it and the
// worktree the Sandcastle library would have made for the batch branch.

const BRANCH = "backlog/issue-4";
const IDENTITY = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...IDENTITY, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function setup(): { origin: string; repo: string; worktree: string } {
  const base = mkdtempSync(join(tmpdir(), "wip-"));
  const origin = join(base, "origin.git");
  const repo = join(base, "repo");
  git(base, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(base, "init", "--quiet", "--initial-branch=main", repo);
  git(repo, "remote", "add", "origin", origin);
  writeFileSync(join(repo, "a.txt"), "one\n");
  writeFileSync(join(repo, ".gitignore"), "ignored.txt\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "first");
  git(repo, "push", "--quiet", "origin", "main");
  git(repo, "branch", BRANCH);
  git(repo, "push", "--quiet", "origin", BRANCH);
  const worktree = worktreeOf(repo, BRANCH);
  git(repo, "worktree", "add", "--quiet", worktree, BRANCH);
  return { origin, repo, worktree };
}

const wip = (repo: string, extra: Partial<Parameters<typeof pushWip>[0]> = {}) =>
  pushWip({ repo, branch: BRANCH, message: "RALPH: work in progress, run r7 stopped", ...extra });

test("the worktree of a branch is where the Sandcastle library puts it", () => {
  assert.equal(worktreeOf("/r", BRANCH), "/r/.sandcastle/worktrees/backlog-issue-4");
});

test("uncommitted work goes to the branch on origin as one commit on top of it", () => {
  const { origin, repo, worktree } = setup();
  const before = git(origin, "rev-parse", BRANCH);
  writeFileSync(join(worktree, "a.txt"), "two\n");
  writeFileSync(join(worktree, "new.txt"), "new\n");
  writeFileSync(join(worktree, "ignored.txt"), "secret\n");
  const result = wip(repo);
  assert.equal(result.pushed, true, result.reason ?? "");
  assert.equal(result.reason, null);
  const tip = git(origin, "rev-parse", BRANCH);
  assert.equal(result.commit, tip);
  assert.equal(git(origin, "rev-parse", `${BRANCH}^`), before);
  assert.equal(
    git(origin, "log", "-1", "--format=%s", BRANCH),
    "RALPH: work in progress, run r7 stopped",
  );
  assert.equal(git(origin, "show", `${BRANCH}:a.txt`), "two");
  assert.equal(git(origin, "show", `${BRANCH}:new.txt`), "new");
  assert.deepEqual(git(origin, "ls-tree", "--name-only", BRANCH).split("\n").sort(), [
    ".gitignore",
    "a.txt",
    "new.txt",
  ]);
});

test("commits the agent had not pushed go too, with or without uncommitted work", () => {
  const { origin, repo, worktree } = setup();
  writeFileSync(join(worktree, "b.txt"), "b\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "--quiet", "-m", "RALPH: b");
  const local = git(worktree, "rev-parse", "HEAD");
  const result = wip(repo);
  assert.deepEqual(result, { pushed: true, commit: null, reason: null });
  assert.equal(git(origin, "rev-parse", BRANCH), local);
});

test("a clean worktree with everything pushed pushes nothing new", () => {
  const { origin, repo } = setup();
  const before = git(origin, "rev-parse", BRANCH);
  assert.deepEqual(wip(repo), { pushed: true, commit: null, reason: null });
  assert.equal(git(origin, "rev-parse", BRANCH), before);
});

test("in a trusted worktree the branch and the index follow the pushed commit", () => {
  const { repo, worktree } = setup();
  writeFileSync(join(worktree, "a.txt"), "two\n");
  const result = wip(repo, { trustedWorktree: true });
  assert.equal(result.pushed, true, result.reason ?? "");
  assert.equal(git(worktree, "rev-parse", "HEAD"), result.commit);
  assert.equal(git(worktree, "status", "--porcelain"), "");
});

test("without a worktree (the agent's call had ended) the commits origin lacks still go", () => {
  const { origin, repo, worktree } = setup();
  writeFileSync(join(worktree, "b.txt"), "b\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "--quiet", "-m", "RALPH: b");
  const local = git(worktree, "rev-parse", "HEAD");
  git(repo, "worktree", "remove", "--force", worktree);
  assert.deepEqual(wip(repo), { pushed: true, commit: null, reason: null });
  assert.equal(git(origin, "rev-parse", BRANCH), local);
});

test("a branch the repo does not have is nothing to push, and the reason says so", () => {
  const { repo } = setup();
  const result = pushWip({ repo, branch: "backlog/issue-99", message: "x" });
  assert.equal(result.pushed, false);
  assert.match(result.reason ?? "", /no local branch backlog\/issue-99/);
});

test("a worktree path that leads out of the repo is not read", () => {
  const { origin, repo, worktree } = setup();
  const before = git(origin, "rev-parse", BRANCH);
  const outside = mkdtempSync(join(tmpdir(), "wip-outside-"));
  writeFileSync(join(outside, "id_rsa"), "private\n");
  rmSync(worktree, { recursive: true, force: true });
  symlinkSync(outside, worktree);
  const result = wip(repo);
  assert.equal(result.pushed, false);
  assert.match(result.reason ?? "", /not a directory of its own/);
  assert.equal(git(origin, "rev-parse", BRANCH), before);
});

test("a push origin refuses leaves the branch as it was and gives the reason", () => {
  const { origin, repo, worktree } = setup();
  // Somebody else pushed to the branch meanwhile.
  const other = join(mkdtempSync(join(tmpdir(), "wip-other-")), "clone");
  git(tmpdir(), "clone", "--quiet", "--branch", BRANCH, origin, other);
  mkdirSync(join(other, "d"));
  writeFileSync(join(other, "d/x.txt"), "x\n");
  git(other, "add", "-A");
  git(other, "commit", "--quiet", "-m", "other");
  git(other, "push", "--quiet", "origin", BRANCH);
  const theirs = git(origin, "rev-parse", BRANCH);
  const local = git(worktree, "rev-parse", "HEAD");
  writeFileSync(join(worktree, "a.txt"), "two\n");
  const result = wip(repo, { trustedWorktree: true });
  assert.equal(result.pushed, false);
  assert.match(result.reason ?? "", /push/i);
  assert.equal(git(origin, "rev-parse", BRANCH), theirs);
  assert.equal(git(worktree, "rev-parse", "HEAD"), local);
  assert.equal(git(worktree, "status", "--porcelain"), "M a.txt");
});
