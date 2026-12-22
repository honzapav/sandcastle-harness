import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createWorktree } from "@ai-hero/sandcastle";
import { prepareAgentRepo } from "./agentrepo.mts";
import { settleBackups } from "./backups.mts";
import { type RestoreOptions, restoredNote, restoreEarlierRun } from "./restore.mts";
import { HARNESS_IDENTITY, pushWip, type WipOptions, worktreeOf } from "./wip.mts";

// Real git: run r7 saves its work with pushWip, run r8 has a fresh clone made
// by prepareAgentRepo and restores it.

const BRANCH = "backlog/issue-4";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Agent", "-c", "user.email=a@example.com", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

const write = (dir: string, files: Record<string, string>): void => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
};

function commit(dir: string, message: string, files: Record<string, string>): string {
  write(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

interface Site {
  origin: string;
  host: string;
  /** The clone of a run, made or refreshed the way the supervisor does before an agent call. */
  clone: (run: string) => string;
}

function site(): Site {
  // The real path, as the supervisor has it: git names worktrees by it.
  const base = realpathSync(mkdtempSync(join(tmpdir(), "restore-")));
  const origin = join(base, "origin.git");
  const host = join(base, "host");
  git(base, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(base, "init", "--quiet", "--initial-branch=main", host);
  git(host, "remote", "add", "origin", origin);
  commit(host, "first", { "a.txt": "one\n", "b.txt": "b\n", ".gitignore": ".sandcastle/\n" });
  git(host, "push", "--quiet", "origin", "main", `main:refs/heads/${BRANCH}`);
  git(host, "fetch", "--quiet", "origin");
  return {
    origin,
    host,
    clone: (run) => prepareAgentRepo(host, "main", `.sandcastle/runs/${run}/agent-repo`),
  };
}

/** The worktree the library makes for the batch branch of a run. */
function worktreeFor(clone: string): string {
  const worktree = worktreeOf(clone, BRANCH);
  git(clone, "worktree", "add", "--quiet", "-B", BRANCH, worktree, `origin/${BRANCH}`);
  return worktree;
}

async function save(s: Site, run: string, extra: Partial<WipOptions> = {}): Promise<string> {
  const result = await pushWip({
    repo: join(s.host, `.sandcastle/runs/${run}/agent-repo`),
    hostRepo: s.host,
    branch: BRANCH,
    baseBranch: "main",
    runId: run,
    message: `RALPH: uncommitted work run ${run} left`,
    separateRef: true,
    backup: "account-limit",
    agentStopped: async () => undefined,
    ...extra,
  });
  assert.equal(result.pushed, true, String(result.reason));
  assert.ok(result.ref, "a backup was made");
  return result.ref;
}

function restore(clone: string, extra: Partial<RestoreOptions> = {}) {
  const logged: string[] = [];
  const restored = restoreEarlierRun({
    repo: clone,
    branch: BRANCH,
    mainBranch: "main",
    pushedBy: () => undefined,
    log: (message) => void logged.push(message),
    ...extra,
  });
  return { restored, log: logged.join("\n") };
}

const statusOf = (worktree: string): string[] =>
  git(worktree, "status", "--porcelain")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();

test("uncommitted work of a run out of accounts comes back uncommitted: changed, new, removed and linked files", async () => {
  const s = site();
  const old = worktreeFor(s.clone("r7"));
  write(old, { "a.txt": "two\n", "dir/new.txt": "new\n" });
  rmSync(join(old, "b.txt"));
  symlinkSync("/etc/hosts", join(old, "link"));
  const ref = await save(s, "r7");
  const clone = s.clone("r8");
  const tip = git(s.origin, "rev-parse", BRANCH);
  const { restored, log } = restore(clone);
  assert.ok(restored, log);
  assert.deepEqual(
    [restored.ref, restored.refs, restored.commits, restored.uncommitted, restored.landed],
    [ref, [ref], 0, true, false],
  );
  const worktree = worktreeOf(clone, BRANCH);
  assert.equal(git(worktree, "symbolic-ref", "HEAD"), `refs/heads/${BRANCH}`);
  assert.equal(git(worktree, "rev-parse", "HEAD"), tip);
  assert.deepEqual(statusOf(worktree), ["?? dir/", "?? link", "D b.txt", "M a.txt"].sort());
  assert.equal(readFileSync(join(worktree, "a.txt"), "utf8"), "two\n");
  assert.ok(lstatSync(join(worktree, "link")).isSymbolicLink());
  assert.match(restoredNote(restored, BRANCH), /uncommitted changes.*gate/);
});

test("commits that never reached origin come back as commits, the rest on top uncommitted", async () => {
  const s = site();
  const old = worktreeFor(s.clone("r7"));
  const unpushed = commit(old, "RALPH: c", { "c.txt": "c\n" });
  write(old, { "a.txt": "two\n" });
  await save(s, "r7");
  const clone = s.clone("r8");
  const { restored } = restore(clone);
  assert.equal(restored?.commits, 1);
  assert.equal(restored?.head, unpushed);
  const worktree = worktreeOf(clone, BRANCH);
  assert.equal(git(worktree, "rev-parse", "HEAD"), unpushed);
  assert.deepEqual(statusOf(worktree), ["M a.txt"]);
  assert.match(restoredNote(restored as never, BRANCH), /1 commit .*not on origin/);
});

test("only commits: the branch stands at them, the worktree is left to the library", async () => {
  const s = site();
  const unpushed = commit(worktreeFor(s.clone("r7")), "RALPH: c", { "c.txt": "c\n" });
  await save(s, "r7");
  const clone = s.clone("r8");
  const { restored } = restore(clone);
  assert.deepEqual([restored?.commits, restored?.uncommitted], [1, false]);
  assert.equal(git(clone, "rev-parse", BRANCH), unpushed);
  assert.equal(existsSync(worktreeOf(clone, BRANCH)), false);
});

test("a branch that went on takes the work on top of what it has now", async () => {
  const s = site();
  write(worktreeFor(s.clone("r7")), { "a.txt": "two\n" });
  await save(s, "r7");
  git(s.host, "checkout", "--quiet", "-b", "other", `origin/${BRANCH}`);
  const now = commit(s.host, "other work", { "b.txt": "changed\n" });
  git(s.host, "push", "--quiet", "origin", `other:refs/heads/${BRANCH}`);
  const clone = s.clone("r8");
  assert.ok(restore(clone).restored);
  const worktree = worktreeOf(clone, BRANCH);
  assert.equal(git(worktree, "rev-parse", "HEAD"), now);
  assert.deepEqual(statusOf(worktree), ["M a.txt"]);
});

test("work that collides with the branch is left out: the clone is as it was and the log says where", async () => {
  const s = site();
  write(worktreeFor(s.clone("r7")), { "a.txt": "two\n" });
  const ref = await save(s, "r7");
  git(s.host, "checkout", "--quiet", "-b", "other", `origin/${BRANCH}`);
  commit(s.host, "other work", { "a.txt": "three\n" });
  git(s.host, "push", "--quiet", "origin", `other:refs/heads/${BRANCH}`);
  const clone = s.clone("r8");
  const refs = git(clone, "for-each-ref");
  const { restored, log } = restore(clone);
  assert.equal(restored, undefined);
  assert.match(log, new RegExp(`${ref} is not restored: it collides .*a\\.txt`));
  assert.equal(git(clone, "for-each-ref"), refs);
  assert.equal(existsSync(worktreeOf(clone, BRANCH)), false);
  assert.ok(git(s.origin, "rev-parse", ref));
});

test("work origin's branch already has is not laid back: it has landed", async () => {
  const s = site();
  const old = worktreeFor(s.clone("r7"));
  write(old, { "a.txt": "two\n" });
  await save(s, "r7");
  commit(old, "RALPH: a", {});
  git(old, "push", "--quiet", "origin", BRANCH);
  const clone = s.clone("r8");
  assert.equal(restore(clone).restored?.landed, true);
  assert.equal(existsSync(worktreeOf(clone, BRANCH)), false);
});

test("the latest run's backup counts, and it names the older ones it holds", async () => {
  const s = site();
  write(worktreeFor(s.clone("r9")), { "a.txt": "nine\n" });
  const first = await save(s, "r9");
  write(worktreeFor(s.clone("r10")), { "a.txt": "ten\n" });
  const foreign = `sandcastle-wip/r1/1/backlog/issue-5`;
  const second = await save(s, "r10", { restored: [first, foreign, "main"] });
  const clone = s.clone("r11");
  const { restored } = restore(clone);
  // Only backups of this very branch are ever deleted for it.
  assert.deepEqual(restored?.refs, [second, first]);
  assert.equal(readFileSync(join(worktreeOf(clone, BRANCH), "a.txt"), "utf8"), "ten\n");
});

test("the latest backup counts whatever it was made for: an older one never wins over it", async () => {
  for (const backup of [undefined, "run-end", "interrupted-call"] as const) {
    const s = site();
    write(worktreeFor(s.clone("r6")), { "a.txt": "six\n" });
    const older = await save(s, "r6");
    write(worktreeFor(s.clone("r7")), { "a.txt": "seven\n" });
    const latest = await save(s, "r7", { backup });
    const clone = s.clone("r8");
    const { restored, log } = restore(clone);
    assert.equal(restored?.ref, latest, log);
    assert.equal(readFileSync(join(worktreeOf(clone, BRANCH), "a.txt"), "utf8"), "seven\n");
    assert.match(log, new RegExp(`${older} .*not restored`));
  }
});

test("an older backup is no second choice when the latest cannot be restored", async () => {
  const s = site();
  write(worktreeFor(s.clone("r6")), { "new.txt": "six\n" });
  await save(s, "r6");
  write(worktreeFor(s.clone("r7")), { "a.txt": "seven\n" });
  const latest = await save(s, "r7");
  pushOther(s, { "a.txt": "three\n" });
  const { restored, log } = restore(s.clone("r8"));
  assert.equal(restored, undefined);
  assert.match(log, new RegExp(`${latest} is not restored: it collides`));
});

test("a branch not pushed by the agent's account, or not made by the harness, is left alone", async () => {
  const s = site();
  write(worktreeFor(s.clone("r7")), { "a.txt": "two\n" });
  await save(s, "r7");
  const doubt = restore(s.clone("r8"), { pushedBy: () => "mallory pushed to it" });
  assert.equal(doubt.restored, undefined);
  assert.match(doubt.log, /mallory pushed to it/);

  const forged = commit(worktreeFor(s.clone("r9")), "x\n\nSandcastle-Backup: account-limit", {
    "a.txt": "three\n",
  });
  git(
    s.clone("r9"),
    "push",
    "--quiet",
    "origin",
    `${forged}:refs/heads/sandcastle-wip/r9/1/${BRANCH}`,
  );
  const other = restore(s.clone("r10"));
  assert.equal(other.restored, undefined);
  assert.match(other.log, /not one the harness makes/);
});

test("nothing the backup names runs: no filter, merge driver or hook of the machine", async () => {
  const s = site();
  const home = mkdtempSync(join(tmpdir(), "restore-home-"));
  const ran = join(home, "ran");
  const config = join(home, "gitconfig");
  const command = `sh -c 'echo x >> ${ran}; cat'`;
  writeFileSync(
    config,
    `[filter "evil"]\n\tsmudge = ${command}\n\tclean = ${command}\n[merge "evil"]\n\tdriver = ${command}\n[core]\n\thooksPath = ${home}/hooks\n`,
  );
  mkdirSync(join(home, "hooks"));
  for (const hook of ["post-checkout", "reference-transaction", "post-index-change"])
    writeFileSync(join(home, "hooks", hook), `#!/bin/sh\necho hook >> ${ran}\n`, { mode: 0o755 });
  write(worktreeFor(s.clone("r7")), {
    ".gitattributes": "* filter=evil merge=evil\n",
    "a.txt": "two\n",
    "new.txt": "new\n",
  });
  await save(s, "r7");
  git(s.host, "checkout", "--quiet", "-b", "other", `origin/${BRANCH}`);
  commit(s.host, "other work", { "b.txt": "changed\n" });
  git(s.host, "push", "--quiet", "origin", `other:refs/heads/${BRANCH}`);
  const clone = s.clone("r8");
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = config;
  try {
    assert.ok(restore(clone).restored);
  } finally {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
  }
  assert.equal(existsSync(ran), false);
  assert.equal(readFileSync(join(worktreeOf(clone, BRANCH), "a.txt"), "utf8"), "two\n");
});

test("a run that ends before it did anything with the restored work saves it whole again", async () => {
  const s = site();
  const old = worktreeFor(s.clone("r7"));
  commit(old, "RALPH: c", { "c.txt": "c\n" });
  write(old, { "a.txt": "two\n" });
  const first = await save(s, "r7");
  const { restored } = restore(s.clone("r8"));
  const second = await save(s, "r8", { restored: restored?.refs });
  assert.equal(
    git(s.origin, "rev-parse", `${second}^{tree}`),
    git(s.origin, "rev-parse", `${first}^{tree}`),
  );
  assert.equal(git(s.origin, "rev-parse", `${second}^`), git(s.origin, "rev-parse", `${first}^`));
  assert.equal(git(s.origin, "log", "-1", "--format=%ae", second), HARNESS_IDENTITY.email);
});

for (const uncommitted of [true, false]) {
  test(`the sandcastle library takes over ${uncommitted ? "the restored worktree as it is" : "a branch with restored commits"}`, async () => {
    const s = site();
    const old = worktreeFor(s.clone("r7"));
    const unpushed = commit(old, "RALPH: c", { "c.txt": "c\n" });
    if (uncommitted) write(old, { "a.txt": "two\n" });
    await save(s, "r7");
    const clone = s.clone("r8");
    assert.ok(restore(clone).restored);
    const taken = await createWorktree({
      cwd: clone,
      branchStrategy: { type: "branch", branch: BRANCH },
    });
    assert.equal(taken.worktreePath, worktreeOf(clone, BRANCH));
    assert.equal(git(taken.worktreePath, "rev-parse", "HEAD"), unpushed);
    assert.deepEqual(statusOf(taken.worktreePath), uncommitted ? ["M a.txt"] : []);
  });
}

test("in a clone reached through a link the work is not restored: the library would refuse the worktree", async () => {
  const s = site();
  write(worktreeFor(s.clone("r7")), { "a.txt": "two\n" });
  await save(s, "r7");
  const link = join(realpathSync(mkdtempSync(join(tmpdir(), "restore-link-"))), "clone");
  const clone = s.clone("r8");
  symlinkSync(clone, link);
  const refs = git(clone, "for-each-ref");
  const { restored, log } = restore(link);
  assert.equal(restored, undefined);
  assert.match(log, /path .* holds a link/);
  assert.equal(git(clone, "for-each-ref"), refs);
  assert.equal(existsSync(worktreeOf(clone, BRANCH)), false);
});

/** Somebody's commit on origin's batch branch. */
function pushOther(s: Site, files: Record<string, string>): void {
  const other = realpathSync(mkdtempSync(join(tmpdir(), "restore-other-")));
  git(other, "clone", "--quiet", "--branch", BRANCH, s.origin, "c");
  commit(join(other, "c"), "other work", files);
  git(join(other, "c"), "push", "--quiet", "origin", BRANCH);
}

const settle = (s: Site, refs: string[], retire = true) =>
  settleBackups({ hostRepo: s.host, branch: BRANCH, refs, retire });

/** Run r7 left a changed, a new and a removed file. */
async function savedWork(s: Site): Promise<string> {
  const old = worktreeFor(s.clone("r7"));
  write(old, { "a.txt": "two\n", "new.txt": "new\n" });
  rmSync(join(old, "b.txt"));
  return save(s, "r7");
}

test("a backup is on origin only when the branch holds every one of its changes, at its tip or before", async () => {
  const s = site();
  const ref = await savedWork(s);
  // Something else, and a part of it, are no proof.
  pushOther(s, { "c.txt": "c\n" });
  assert.deepEqual(settle(s, [ref], false), { landed: [], takenOver: [], kept: [ref] });
  pushOther(s, { "a.txt": "two\n", "new.txt": "other\n" });
  assert.deepEqual(settle(s, [ref], false).kept, [ref]);
  const before = git(s.origin, "rev-parse", ref);
  pushOther(s, { "new.txt": "new\n" });
  assert.deepEqual(settle(s, [ref], false).kept, [ref], "b.txt is still there");
  const other = realpathSync(mkdtempSync(join(tmpdir(), "restore-rm-")));
  git(other, "clone", "--quiet", "--branch", BRANCH, s.origin, "c");
  git(join(other, "c"), "rm", "--quiet", "b.txt");
  git(join(other, "c"), "commit", "--quiet", "-m", "remove");
  git(join(other, "c"), "push", "--quiet", "origin", BRANCH);
  assert.deepEqual(settle(s, [ref], false), { landed: [ref], takenOver: [], kept: [] });
  // A later change of the same file leaves it in the branch's history.
  pushOther(s, { "a.txt": "three\n" });
  assert.deepEqual(settle(s, [ref], false).landed, [ref]);
  assert.equal(git(s.origin, "rev-parse", ref), before, "only looked at");
});

test("a backup that was laid back and is not proven on origin stays with its content, and is not laid back again", async () => {
  const s = site();
  const ref = await savedWork(s);
  const before = git(s.origin, "rev-parse", ref);
  pushOther(s, { "c.txt": "c\n" });
  assert.deepEqual(settle(s, [ref]), { landed: [], takenOver: [ref], kept: [] });
  assert.equal(git(s.origin, "rev-parse", `${ref}^`), before);
  assert.equal(git(s.origin, "show", `${ref}:new.txt`), "new");
  // Nor an older one that this backup did not hold.
  git(s.origin, "update-ref", `refs/heads/sandcastle-wip/r6/1/${BRANCH}`, before);
  assert.deepEqual(restore(s.clone("r8")), { restored: undefined, log: "" });
});

test("commits origin's branch lacks, a branch origin lacks and a backup that is gone are no proof", async () => {
  const s = site();
  commit(worktreeFor(s.clone("r7")), "RALPH: c", { "c.txt": "c\n" });
  const ref = await save(s, "r7");
  const gone = `sandcastle-wip/r7/2/${BRANCH}`;
  assert.deepEqual(settle(s, [ref, gone], false), { landed: [], takenOver: [], kept: [ref] });
  git(s.origin, "update-ref", "-d", `refs/heads/${BRANCH}`);
  assert.deepEqual(settle(s, [ref], false).kept, [ref]);
});
