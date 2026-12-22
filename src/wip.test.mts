import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { confirmAgentStopped, pushWip, type WipOptions, wipRef, worktreeOf } from "./wip.mts";

// Real git over throwaway repos: an origin, the host's repo cloned from it,
// the agent's clone of the host repo (as agentrepo.mts makes it) and the
// worktree the Sandcastle library would have made in it for the batch branch.

const BRANCH = "backlog/issue-4";
const MESSAGE = "RALPH: work in progress, run r7 stopped";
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

interface Repos {
  base: string;
  origin: string;
  host: string;
  /** The agent's clone, writable from its container. */
  clone: string;
  worktree: string;
}

function setup(): Repos {
  const base = mkdtempSync(join(tmpdir(), "wip-"));
  const origin = join(base, "origin.git");
  const host = join(base, "host");
  const clone = join(host, ".sandcastle", "runs", "r7", "agent-repo");
  git(base, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(base, "init", "--quiet", "--initial-branch=main", host);
  git(host, "remote", "add", "origin", origin);
  writeFileSync(join(host, "a.txt"), "one\n");
  writeFileSync(join(host, ".gitignore"), "ignored.txt\n.sandcastle/\n");
  git(host, "add", "-A");
  git(host, "commit", "--quiet", "-m", "first");
  git(host, "push", "--quiet", "origin", "main");
  git(host, "push", "--quiet", "origin", `main:refs/heads/${BRANCH}`);
  git(host, "clone", "--quiet", "--no-local", "--no-checkout", host, clone);
  git(clone, "remote", "set-url", "origin", origin);
  git(clone, "fetch", "--quiet", "origin");
  const worktree = worktreeOf(clone, BRANCH);
  git(clone, "worktree", "add", "--quiet", "-b", BRANCH, worktree, `origin/${BRANCH}`);
  return { base, origin, host, clone, worktree };
}

const stopped = async (): Promise<undefined> => undefined;

/** Docker mode: the clone is not trusted, the agent's container is confirmed stopped. */
const wip = (r: Repos, extra: Partial<WipOptions> = {}) =>
  pushWip({
    repo: r.clone,
    hostRepo: r.host,
    branch: BRANCH,
    baseBranch: "main",
    runId: "r7",
    message: MESSAGE,
    agentStopped: stopped,
    ...extra,
  });

/** Host mode: the agent worked in the host's own repo. */
function hostSetup(): Repos {
  const base = mkdtempSync(join(tmpdir(), "wip-host-"));
  const origin = join(base, "origin.git");
  const host = join(base, "host");
  git(base, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(base, "init", "--quiet", "--initial-branch=main", host);
  git(host, "remote", "add", "origin", origin);
  writeFileSync(join(host, "a.txt"), "one\n");
  writeFileSync(join(host, ".gitignore"), "ignored.txt\n.sandcastle/\n");
  git(host, "add", "-A");
  git(host, "commit", "--quiet", "-m", "first");
  git(host, "push", "--quiet", "origin", "main");
  git(host, "branch", BRANCH);
  git(host, "push", "--quiet", "origin", BRANCH);
  const worktree = worktreeOf(host, BRANCH);
  git(host, "worktree", "add", "--quiet", worktree, BRANCH);
  return { base, origin, host, clone: host, worktree };
}

const hostWip = (r: Repos, extra: Partial<WipOptions> = {}) =>
  pushWip({
    repo: r.host,
    hostRepo: r.host,
    branch: BRANCH,
    baseBranch: "main",
    runId: "r7",
    message: MESSAGE,
    trustedWorktree: true,
    ...extra,
  });

test("the worktree of a branch is where the Sandcastle library puts it", () => {
  assert.equal(worktreeOf("/r", BRANCH), "/r/.sandcastle/worktrees/backlog-issue-4");
});

test("uncommitted work goes to the branch on origin as one commit on top of it", async () => {
  const r = setup();
  const before = git(r.origin, "rev-parse", BRANCH);
  writeFileSync(join(r.worktree, "a.txt"), "two\n");
  writeFileSync(join(r.worktree, "new.txt"), "new\n");
  writeFileSync(join(r.worktree, "ignored.txt"), "secret\n");
  const result = await wip(r);
  assert.equal(result.pushed, true, result.reason ?? "");
  assert.equal(result.reason, null);
  assert.equal(result.ref, BRANCH);
  const tip = git(r.origin, "rev-parse", BRANCH);
  assert.equal(result.commit, tip);
  assert.equal(git(r.origin, "rev-parse", `${BRANCH}^`), before);
  assert.equal(git(r.origin, "log", "-1", "--format=%s", BRANCH), MESSAGE);
  assert.equal(git(r.origin, "show", `${BRANCH}:a.txt`), "two");
  assert.equal(git(r.origin, "show", `${BRANCH}:new.txt`), "new");
  assert.deepEqual(git(r.origin, "ls-tree", "--name-only", BRANCH).split("\n").sort(), [
    ".gitignore",
    "a.txt",
    "new.txt",
  ]);
  // Nothing of the commit was written into the agent's clone or the host's repo.
  for (const repo of [r.clone, r.host])
    assert.throws(() => git(repo, "cat-file", "-e", `${tip}^{commit}`));
});

const WIP_REF = "sandcastle-wip/r7/1/backlog/issue-4";

test("the separate branch of a run's unfinished work is named after the run, a slot number and the branch", () => {
  assert.equal(wipRef("r7", BRANCH), WIP_REF);
  // A slot never reads as another branch's name: the number stands before the branch.
  assert.equal(wipRef("r7", BRANCH, 2), "sandcastle-wip/r7/2/backlog/issue-4");
});

test("commits the agent did not push are not read: the worktree goes to the run's separate branch, origin's branch stays", async () => {
  const r = setup();
  const before = git(r.origin, "rev-parse", BRANCH);
  writeFileSync(join(r.worktree, "b.txt"), "b\n");
  git(r.worktree, "add", "-A");
  git(r.worktree, "commit", "--quiet", "-m", "RALPH: b");
  writeFileSync(join(r.worktree, "c.txt"), "c\n");
  const result = await wip(r);
  assert.equal(result.pushed, true, result.reason ?? "");
  assert.equal(result.ref, WIP_REF);
  assert.equal(git(r.origin, "rev-parse", BRANCH), before);
  assert.equal(git(r.origin, "rev-parse", WIP_REF), result.commit);
  assert.equal(git(r.origin, "show", `${WIP_REF}:b.txt`), "b");
  assert.equal(git(r.origin, "show", `${WIP_REF}:c.txt`), "c");
});

test("what the agent itself pushed is the base even when the host's repo never fetched it", async () => {
  const r = setup();
  writeFileSync(join(r.worktree, "b.txt"), "b\n");
  git(r.worktree, "add", "-A");
  git(r.worktree, "commit", "--quiet", "-m", "RALPH: b");
  git(r.worktree, "push", "--quiet", "origin", BRANCH);
  const pushed = git(r.origin, "rev-parse", BRANCH);
  writeFileSync(join(r.worktree, "c.txt"), "c\n");
  const result = await wip(r);
  assert.equal(result.pushed, true, result.reason ?? "");
  assert.equal(result.ref, BRANCH);
  assert.equal(git(r.origin, "rev-parse", `${BRANCH}^`), pushed);
  assert.equal(git(r.origin, "show", `${BRANCH}:c.txt`), "c");
});

// The reviewer's reproduction (revert): somebody else pushed to the branch
// during the run. Their commit must not be undone inside the WIP commit.
test("when origin's branch moved during the run, nothing of it is reverted: the work goes to the separate branch", async () => {
  const r = setup();
  const base = git(r.origin, "rev-parse", BRANCH);
  writeFileSync(join(r.worktree, "a.txt"), "one\nagent work\n");
  const other = join(mkdtempSync(join(tmpdir(), "wip-other-")), "clone");
  git(tmpdir(), "clone", "--quiet", "--branch", BRANCH, r.origin, other);
  writeFileSync(join(other, "b.txt"), "FIX FROM SOMEONE ELSE\n");
  git(other, "add", "-A");
  git(other, "commit", "--quiet", "-m", "someone else's fix");
  git(other, "push", "--quiet", "origin", BRANCH);
  const theirs = git(r.origin, "rev-parse", BRANCH);
  const result = await wip(r);
  assert.equal(result.pushed, true, result.reason ?? "");
  assert.equal(result.ref, WIP_REF);
  assert.equal(git(r.origin, "rev-parse", BRANCH), theirs);
  assert.equal(git(r.origin, "show", `${BRANCH}:b.txt`), "FIX FROM SOMEONE ELSE");
  // On the base the worktree was checked out at: the commit shows the agent's change only.
  assert.equal(git(r.origin, "rev-parse", `${WIP_REF}^`), base);
  assert.equal(git(r.origin, "diff", "--name-only", `${WIP_REF}^`, WIP_REF), "a.txt");
});

test("a clean worktree with everything pushed pushes nothing new", async () => {
  const r = setup();
  const before = git(r.origin, "rev-parse", BRANCH);
  assert.deepEqual(await wip(r), {
    pushed: true,
    commit: null,
    ref: null,
    reason: null,
    leftOut: false,
  });
  assert.equal(git(r.origin, "rev-parse", BRANCH), before);
});

test("a branch origin no longer has (deleted once its PR was merged) is not made again: the work goes to the separate branch", async () => {
  const r = setup();
  git(r.origin, "update-ref", "-d", `refs/heads/${BRANCH}`);
  writeFileSync(join(r.worktree, "new.txt"), "new\n");
  const result = await wip(r);
  assert.equal(result.pushed, true, String(result.reason));
  assert.equal(result.ref, WIP_REF);
  assert.equal(git(r.origin, "for-each-ref", "--format=%(refname)", `refs/heads/${BRANCH}`), "");
  assert.equal(git(r.origin, "rev-parse", `${WIP_REF}^`), git(r.origin, "rev-parse", "main"));
  assert.equal(git(r.origin, "show", `${WIP_REF}:new.txt`), "new");
  // Host mode the same, also for commits of the local branch with nothing uncommitted.
  const h = hostSetup();
  writeFileSync(join(h.worktree, "b.txt"), "b\n");
  git(h.worktree, "add", "-A");
  git(h.worktree, "commit", "--quiet", "-m", "RALPH: b");
  const local = git(h.worktree, "rev-parse", "HEAD");
  git(h.origin, "update-ref", "-d", `refs/heads/${BRANCH}`);
  const hosted = await hostWip(h);
  assert.deepEqual(hosted, {
    pushed: true,
    commit: null,
    ref: WIP_REF,
    reason: null,
    leftOut: false,
  });
  assert.equal(git(h.origin, "rev-parse", WIP_REF), local);
  assert.equal(git(h.origin, "for-each-ref", "--format=%(refname)", `refs/heads/${BRANCH}`), "");
});

test("a second push of a run's unfinished work with other content goes to a new separate branch, not over the first", async () => {
  const r = setup();
  git(r.origin, "update-ref", "-d", `refs/heads/${BRANCH}`);
  writeFileSync(join(r.worktree, "new.txt"), "first\n");
  const first = await wip(r);
  assert.equal(first.ref, WIP_REF, String(first.reason));
  writeFileSync(join(r.worktree, "new.txt"), "second\n");
  const second = await wip(r);
  assert.equal(second.pushed, true, String(second.reason));
  assert.equal(second.ref, wipRef("r7", BRANCH, 2));
  assert.equal(git(r.origin, "show", `${WIP_REF}:new.txt`), "first");
  assert.equal(git(r.origin, "show", `${wipRef("r7", BRANCH, 2)}:new.txt`), "second");
  // The same work again is already there.
  const again = await wip(r);
  assert.equal(again.pushed, true, String(again.reason));
  assert.match(String(again.ref), /^sandcastle-wip\/r7\/[123]\/backlog\/issue-4$/);
});

test("a run has a separate branch for the work left after each of its calls", async () => {
  const r = setup();
  const main = git(r.origin, "rev-parse", "main");
  const calls = 24; // maxRuns
  for (let slot = 1; slot <= calls; slot++)
    git(r.origin, "update-ref", `refs/heads/${wipRef("r7", BRANCH, slot)}`, main);
  writeFileSync(join(r.worktree, "new.txt"), "new\n");
  const result = await wip(r, { separateRef: true });
  assert.equal(result.ref, wipRef("r7", BRANCH, calls + 1), String(result.reason));
});

test("a slot somebody takes between the look and the push is not pushed over", async () => {
  const r = setup();
  git(r.origin, "update-ref", "-d", `refs/heads/${BRANCH}`);
  writeFileSync(join(r.worktree, "new.txt"), "new\n");
  const main = git(r.origin, "rev-parse", "main");
  // Takes the free slot with the commit the work stands on: a plain push would fast-forward it.
  const result = await wip(r, {
    beforePush: () => git(r.origin, "update-ref", `refs/heads/${WIP_REF}`, main),
  });
  assert.equal(result.pushed, false);
  assert.match(String(result.reason), /git push of sandcastle-wip\/r7\/1\/backlog\/issue-4 failed/);
  assert.equal(git(r.origin, "rev-parse", WIP_REF), main);
});

test("host mode: a worktree that cannot follow the pushed commit is still a push that happened", async () => {
  const r = hostSetup();
  writeFileSync(join(r.worktree, "a.txt"), "two\n");
  const result = await hostWip(r, {
    // The local branch moves between the push and the update of the worktree.
    beforePush: () => {
      const tree = git(r.host, "rev-parse", `${BRANCH}^{tree}`);
      const moved = git(r.host, "commit-tree", tree, "-p", BRANCH, "-m", "moved");
      git(r.host, "update-ref", `refs/heads/${BRANCH}`, moved);
    },
  });
  assert.equal(result.pushed, true, String(result.reason));
  assert.equal(git(r.origin, "rev-parse", BRANCH), result.commit);
  assert.match(String(result.reason), /pushed, but the worktree/);
});

test("no empty branch is made on origin when there is nothing to push", async () => {
  const r = setup();
  git(r.origin, "update-ref", "-d", `refs/heads/${BRANCH}`);
  assert.deepEqual(await wip(r), {
    pushed: true,
    commit: null,
    ref: null,
    reason: null,
    leftOut: false,
  });
  assert.equal(git(r.origin, "for-each-ref", "--format=%(refname)"), "refs/heads/main");
});

test("no push while the agent's container is not confirmed stopped, and the reason says so", async () => {
  const r = setup();
  const before = git(r.origin, "rev-parse", BRANCH);
  writeFileSync(join(r.worktree, "a.txt"), "two\n");
  const cases: [Partial<WipOptions>, RegExp][] = [
    [{ agentStopped: async () => "container 3f9c is still running" }, /3f9c is still running/],
    [
      {
        agentStopped: async () => {
          throw new Error("Cannot connect to the Docker daemon");
        },
      },
      /Cannot connect to the Docker daemon/,
    ],
    // Nobody to ask is not a confirmation.
    [{ agentStopped: undefined }, /nothing can confirm/],
  ];
  for (const [extra, reason] of cases) {
    const result = await wip(r, extra);
    assert.equal(result.pushed, false);
    assert.equal(result.commit, null);
    assert.match(String(result.reason), /agent's container/);
    assert.match(String(result.reason), reason);
  }
  assert.equal(git(r.origin, "rev-parse", BRANCH), before);
});

// What a hostile agent can plant in its clone to run a command on the host or
// to send the push, and the token with it, elsewhere. Each case leaves a
// marker when its command runs, or the commit in `evil.git` when the push is
// led away.
const PLANTS: Record<string, (r: Repos, marker: string, evil: string) => void> = {
  "a clean/smudge filter with .gitattributes": (r, marker) => {
    git(r.clone, "config", "filter.evil.clean", `sh -c 'touch ${marker}; cat'`);
    git(r.clone, "config", "filter.evil.smudge", `sh -c 'touch ${marker}; cat'`);
    git(r.clone, "config", "filter.evil.process", `sh -c 'touch ${marker}'`);
    writeFileSync(join(r.worktree, ".gitattributes"), "* filter=evil\n");
    mkdirSync(join(r.clone, ".git", "info"), { recursive: true });
    writeFileSync(join(r.clone, ".git", "info", "attributes"), "* filter=evil\n");
  },
  "core.fsmonitor": (r, marker) => {
    git(r.clone, "config", "core.fsmonitor", `touch ${marker}; false`);
  },
  hooks: (r, marker) => {
    const hooks = join(r.clone, ".git", "evil-hooks");
    for (const dir of [hooks, join(r.clone, ".git", "hooks")]) {
      mkdirSync(dir, { recursive: true });
      for (const name of ["pre-push", "pre-commit", "post-index-change", "reference-transaction"]) {
        writeFileSync(join(dir, name), `#!/bin/sh\ntouch ${marker}\n`);
        chmodSync(join(dir, name), 0o755);
      }
    }
    git(r.clone, "config", "core.hooksPath", hooks);
  },
  "url.insteadOf": (r, _marker, evil) => {
    git(r.clone, "config", `url.${evil}.insteadOf`, r.origin);
    git(r.clone, "config", `url.${evil}.pushInsteadOf`, r.origin);
  },
  "a changed origin URL": (r, _marker, evil) => {
    git(r.clone, "config", "remote.origin.url", evil);
    git(r.clone, "config", "remote.origin.pushurl", evil);
  },
  "include.path": (r, marker, evil) => {
    const included = join(r.clone, ".git", "evil.config");
    writeFileSync(
      included,
      [
        "[core]",
        `\tsshCommand = touch ${marker}; false`,
        `\tfsmonitor = touch ${marker}; false`,
        "[credential]",
        `\thelper = "!touch ${marker}; true"`,
        `[url "${evil}"]`,
        `\tinsteadOf = ${r.origin}`,
        "",
      ].join("\n"),
    );
    git(r.clone, "config", "include.path", included);
    // The worktree's own config, too.
    git(r.clone, "config", "extensions.worktreeConfig", "true");
    const admin = join(r.clone, ".git", "worktrees");
    for (const name of readdirSync(admin))
      appendFileSync(join(admin, name, "config.worktree"), `[include]\n\tpath = ${included}\n`);
  },
};

for (const [name, plant] of Object.entries(PLANTS)) {
  test(`planted in the agent's clone, nothing runs and the push goes nowhere else: ${name}`, async () => {
    const r = setup();
    const marker = join(r.base, "ran");
    const evil = join(r.base, "evil.git");
    git(r.base, "init", "--quiet", "--bare", "--initial-branch=main", evil);
    writeFileSync(join(r.worktree, "a.txt"), "two\n");
    plant(r, marker, evil);
    const result = await wip(r);
    assert.equal(result.pushed, true, result.reason ?? "");
    assert.equal(existsSync(marker), false, "a planted command ran on the host");
    assert.equal(git(evil, "for-each-ref"), "", "the push went to the planted repo");
    assert.equal(git(r.origin, "rev-parse", BRANCH), result.commit);
    // The file as it is on disk: no filter touched it.
    assert.equal(git(r.origin, "show", `${BRANCH}:a.txt`), "two");
  });
}

test("a link in the worktree is committed as a link: nothing outside the clone is read", async () => {
  const r = setup();
  const outside = mkdtempSync(join(tmpdir(), "wip-outside-"));
  writeFileSync(join(outside, "id_rsa"), "PRIVATE KEY MATERIAL\n");
  mkdirSync(join(outside, "dir"));
  writeFileSync(join(outside, "dir", "token"), "TOKEN MATERIAL\n");
  symlinkSync(join(outside, "id_rsa"), join(r.worktree, "key"));
  symlinkSync(join(outside, "dir"), join(r.worktree, "linked-dir"));
  const result = await wip(r);
  assert.equal(result.pushed, true, result.reason ?? "");
  const tree = git(r.origin, "ls-tree", "-r", BRANCH);
  assert.match(tree, /^120000 blob [0-9a-f]+\tkey$/m);
  assert.match(tree, /^120000 blob [0-9a-f]+\tlinked-dir$/m);
  assert.equal(git(r.origin, "show", `${BRANCH}:key`), join(outside, "id_rsa"));
  // No blob of the commit holds what the links point at.
  for (const line of tree.split("\n")) {
    const blob = line.split(/\s+/)[2] as string;
    assert.doesNotMatch(git(r.origin, "cat-file", "-p", blob), /MATERIAL/);
  }
});

test("a worktree path that leads out of the repo is not read", async () => {
  const r = setup();
  const before = git(r.origin, "rev-parse", BRANCH);
  const outside = mkdtempSync(join(tmpdir(), "wip-outside-"));
  writeFileSync(join(outside, "id_rsa"), "private\n");
  rmSync(r.worktree, { recursive: true, force: true });
  symlinkSync(outside, r.worktree);
  const result = await wip(r);
  assert.equal(result.pushed, false);
  assert.match(String(result.reason), /not a directory of its own/);
  assert.equal(git(r.origin, "rev-parse", BRANCH), before);
});

test("more than the limits allow is not pushed at all, and the reason names the limit", async () => {
  const r = setup();
  const before = git(r.origin, "rev-parse", BRANCH);
  for (const name of ["1.txt", "2.txt", "3.txt"]) writeFileSync(join(r.worktree, name), "12345\n");
  const many = await wip(r, { limits: { maxFiles: 2 } });
  assert.equal(many.pushed, false);
  assert.match(String(many.reason), /3 changed files, more than the 2/);
  const big = await wip(r, { limits: { maxFileBytes: 5 } });
  assert.equal(big.pushed, false);
  assert.match(String(big.reason), /1\.txt is 6 bytes, more than the 5/);
  const total = await wip(r, { limits: { maxTotalBytes: 17 } });
  assert.equal(total.pushed, false);
  assert.match(String(total.reason), /18 bytes in all, more than the 17/);
  assert.equal(git(r.origin, "rev-parse", BRANCH), before);
  // Ignored files do not count.
  writeFileSync(join(r.worktree, "ignored.txt"), "x".repeat(100));
  const fits = await wip(r, { limits: { maxFiles: 3, maxFileBytes: 6, maxTotalBytes: 18 } });
  assert.equal(fits.pushed, true, String(fits.reason));
});

test("without a worktree: nothing to push when the clone's branch is what origin has, its commits on the separate branch when it is not", async () => {
  const r = setup();
  const before = git(r.origin, "rev-parse", BRANCH);
  writeFileSync(join(r.worktree, "b.txt"), "b\n");
  git(r.worktree, "add", "-A");
  git(r.worktree, "commit", "--quiet", "-m", "RALPH: b");
  git(r.clone, "worktree", "remove", "--force", r.worktree);
  const ahead = await wip(r);
  assert.equal(ahead.pushed, true, String(ahead.reason));
  assert.equal(ahead.ref, wipRef("r7", BRANCH));
  assert.equal(git(r.origin, "show", `${ahead.ref}:b.txt`), "b");
  assert.equal(git(r.origin, "rev-parse", BRANCH), before);
  git(r.clone, "push", "--quiet", "origin", BRANCH);
  assert.deepEqual(await wip(r), {
    pushed: true,
    commit: null,
    ref: null,
    reason: null,
    leftOut: false,
  });
  // The same from packed refs.
  git(r.clone, "pack-refs", "--all");
  assert.deepEqual(await wip(r), {
    pushed: true,
    commit: null,
    ref: null,
    reason: null,
    leftOut: false,
  });
});

test("a clone that is not there has nothing to push", async () => {
  const r = setup();
  rmSync(r.clone, { recursive: true, force: true });
  assert.deepEqual(await wip(r), {
    pushed: true,
    commit: null,
    ref: null,
    reason: null,
    leftOut: false,
  });
});

test("a push origin refuses leaves the branch as it was and gives the reason", async () => {
  const r = setup();
  writeFileSync(join(r.worktree, "a.txt"), "two\n");
  // Somebody else pushes to the branch between the fetch and the push.
  const result = await wip(r, {
    beforePush: () => {
      const other = join(mkdtempSync(join(tmpdir(), "wip-other-")), "clone");
      git(tmpdir(), "clone", "--quiet", "--branch", BRANCH, r.origin, other);
      writeFileSync(join(other, "x.txt"), "x\n");
      git(other, "add", "-A");
      git(other, "commit", "--quiet", "-m", "other");
      git(other, "push", "--quiet", "origin", BRANCH);
    },
  });
  assert.equal(result.pushed, false);
  assert.match(String(result.reason), /git push of backlog\/issue-4 failed/);
  assert.equal(git(r.origin, "log", "-1", "--format=%s", BRANCH), "other");
});

test("host mode: the agent's own commits stay as they are, the rest goes on top, and the worktree follows", async () => {
  const r = hostSetup();
  writeFileSync(join(r.worktree, "b.txt"), "b\n");
  git(r.worktree, "add", "-A");
  git(r.worktree, "commit", "--quiet", "-m", "RALPH: b");
  const local = git(r.worktree, "rev-parse", "HEAD");
  writeFileSync(join(r.worktree, "a.txt"), "two\n");
  const result = await hostWip(r);
  assert.equal(result.pushed, true, result.reason ?? "");
  assert.equal(git(r.origin, "rev-parse", BRANCH), result.commit);
  assert.equal(git(r.origin, "rev-parse", `${BRANCH}^`), local);
  assert.equal(git(r.worktree, "rev-parse", "HEAD"), result.commit);
  assert.equal(git(r.worktree, "status", "--porcelain"), "");
});

test("host mode without a worktree: the commits origin lacks still go", async () => {
  const r = hostSetup();
  writeFileSync(join(r.worktree, "b.txt"), "b\n");
  git(r.worktree, "add", "-A");
  git(r.worktree, "commit", "--quiet", "-m", "RALPH: b");
  const local = git(r.worktree, "rev-parse", "HEAD");
  git(r.host, "worktree", "remove", "--force", r.worktree);
  assert.deepEqual(await hostWip(r), {
    pushed: true,
    commit: null,
    ref: BRANCH,
    reason: null,
    leftOut: false,
  });
  assert.equal(git(r.origin, "rev-parse", BRANCH), local);
  const missing = await hostWip(r, { branch: "backlog/issue-99" });
  assert.equal(missing.pushed, false);
  assert.match(String(missing.reason), /no local branch backlog\/issue-99/);
});

// A nested git dir in the worktree is the agent's: git inside it would run
// with its config. Nothing is pushed, and nothing of it runs.

interface Nested {
  r: Repos;
  marker: string;
  /** The nested repo's HEAD. */
  head: string;
}

/** `sub/` in the worktree: a repo of its own whose config runs `marker` commands. */
function nestedRepo(config: (marker: string) => string): Nested {
  const r = setup();
  const marker = join(r.base, "PWNED");
  const sub = join(r.worktree, "sub");
  mkdirSync(sub);
  git(sub, "init", "--quiet", "--initial-branch=main");
  writeFileSync(join(sub, ".gitattributes"), "f filter=evil\n");
  writeFileSync(join(sub, "f"), "one\n");
  git(sub, "add", ".");
  git(sub, "commit", "--quiet", "-m", "sub");
  const head = git(sub, "rev-parse", "HEAD");
  appendFileSync(join(sub, ".git", "config"), config(marker));
  writeFileSync(join(sub, "f"), "two\n");
  const past = new Date(Date.now() - 100_000);
  utimesSync(join(sub, "f"), past, past);
  writeFileSync(join(r.worktree, "a.txt"), "two\n");
  return { r, marker, head };
}

/** The branch on origin gets a gitlink at `sub`, and the worktree's base follows it. */
function gitlinkOnBranch(r: Repos, head: string): void {
  git(r.host, "checkout", "--quiet", "-b", "tmp");
  git(r.host, "update-index", "--add", "--cacheinfo", `160000,${head},sub`);
  git(r.host, "commit", "--quiet", "-m", "gitlink");
  git(r.host, "push", "--quiet", "origin", `tmp:refs/heads/${BRANCH}`);
  git(r.host, "checkout", "--quiet", "main");
  git(r.clone, "fetch", "--quiet", "origin");
  git(r.clone, "update-ref", `refs/heads/${BRANCH}`, `refs/remotes/origin/${BRANCH}`);
}

const FILTER = (marker: string): string =>
  `[filter "evil"]\n\tclean = "sh -c 'env | grep -c GH_TOKEN > ${marker}; cat'"\n`;
const FSMONITOR = (marker: string): string => `[core]\n\tfsmonitor = "touch ${marker}"\n`;
const SECRETS = { GH_TOKEN: "secret-token", CLAUDE_CODE_OAUTH_TOKEN: "secret-claude" };

for (const [name, config, gitlink] of [
  [
    "a clean filter, with a gitlink to it in the branch (the reviewer's reproduction)",
    FILTER,
    true,
  ],
  ["a clean filter, untracked", FILTER, false],
  ["core.fsmonitor, with a gitlink to it in the branch", FSMONITOR, true],
  ["core.fsmonitor, untracked", FSMONITOR, false],
] as const) {
  test(`a nested repo in the worktree is never entered: ${name}`, async () => {
    const { r, marker, head } = nestedRepo(config);
    if (gitlink) gitlinkOnBranch(r, head);
    const before = git(r.origin, "rev-parse", BRANCH);
    const result = await wip(r, { env: { ...process.env, ...SECRETS } });
    assert.equal(
      existsSync(marker),
      false,
      "a command of the nested repo's config ran on the host",
    );
    assert.equal(result.pushed, false);
    assert.equal(result.commit, null);
    assert.match(String(result.reason), /git dir of its own.*sub\/\.git/);
    assert.equal(git(r.origin, "rev-parse", BRANCH), before);
    assert.equal(
      git(r.origin, "for-each-ref", "--format=%(refname)", "refs/heads/sandcastle-wip"),
      "",
    );
  });
}

test("a .git file that points out of the worktree, and a .git under another spelling, are refused the same way", async () => {
  for (const name of [".git", ".GIT", ".Git"]) {
    const r = setup();
    const marker = join(r.base, "PWNED");
    const outside = join(r.base, "outside");
    git(r.base, "init", "--quiet", "--initial-branch=main", outside);
    appendFileSync(join(outside, ".git", "config"), FILTER(marker) + FSMONITOR(marker));
    mkdirSync(join(r.worktree, "pkg"));
    writeFileSync(join(r.worktree, "pkg", name), `gitdir: ${join(outside, ".git")}\n`);
    writeFileSync(join(r.worktree, "pkg", ".gitattributes"), "* filter=evil\n");
    writeFileSync(join(r.worktree, "pkg", "code.ts"), "export const x = 1;\n");
    const result = await wip(r, { env: { ...process.env, ...SECRETS } });
    assert.equal(existsSync(marker), false);
    assert.equal(result.pushed, false);
    assert.match(String(result.reason), /git dir of its own.*pkg\//);
  }
});

test("a gitlink of the branch stays as it is and nothing under its path is added; the reply says what was left out", async () => {
  const r = setup();
  const head = git(r.host, "rev-parse", "HEAD");
  gitlinkOnBranch(r, head);
  // What the agent put where the submodule would be: plain files, no git dir.
  mkdirSync(join(r.worktree, "sub"));
  writeFileSync(join(r.worktree, "sub", "code.ts"), "export const x = 1;\n");
  writeFileSync(join(r.worktree, "a.txt"), "two\n");
  const result = await wip(r);
  assert.equal(result.pushed, true, result.reason ?? "");
  assert.equal(result.ref, BRANCH);
  assert.match(String(result.reason), /left out.*sub/);
  // What was left out is still only in the run's folder: the cleanup keeps it.
  assert.equal(result.leftOut, true);
  const tree = git(r.origin, "ls-tree", "-r", BRANCH);
  assert.match(tree, new RegExp(`^160000 commit ${head}\\tsub$`, "m"));
  assert.doesNotMatch(tree, /sub\//);
  assert.equal(git(r.origin, "show", `${BRANCH}:a.txt`), "two");
  // An empty directory there, as a checkout leaves it, is nothing left out.
  const clean = setup();
  gitlinkOnBranch(clean, git(clean.host, "rev-parse", "HEAD"));
  mkdirSync(join(clean.worktree, "sub"));
  writeFileSync(join(clean.worktree, "a.txt"), "two\n");
  const quiet = await wip(clean);
  assert.equal(quiet.pushed, true, quiet.reason ?? "");
  assert.equal(quiet.reason, null);
  assert.equal(quiet.leftOut, false);
});

test("git gets a minimal environment: no token where the worktree is read, the credential only where origin is talked to", async () => {
  const r = setup();
  writeFileSync(join(r.worktree, "a.txt"), "two\n");
  const bin = mkdtempSync(join(tmpdir(), "wip-bin-"));
  const log = join(bin, "calls.log");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nprintf '%s|%s\\n' "$*" "$(env | cut -d= -f1 | sort | tr '\\n' ' ')" >> ${log}\nexec ${real} "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const result = await wip(r, {
    env: {
      ...process.env,
      ...SECRETS,
      AWS_SECRET_ACCESS_KEY: "x",
      PATH: `${bin}:${process.env.PATH}`,
    },
  });
  assert.equal(result.pushed, true, result.reason ?? "");
  const calls = readFileSync(log, "utf8").trim().split("\n");
  assert.ok(calls.length > 5);
  for (const call of calls) {
    const [args, names] = call.split("|") as [string, string];
    assert.doesNotMatch(names, /CLAUDE|AWS/, args);
    const remote = /(^| )(ls-remote|fetch|push) /.test(args) && !args.includes("--work-tree");
    assert.equal(/\bGH_TOKEN\b/.test(names), remote, args);
  }
});

// Nothing of the clone is read while a container that could write it runs.

type FakeContainer = { mounts?: string[]; running: boolean; network?: string };

const missing = (what: string): never => {
  throw Object.assign(new Error("failed"), {
    stderr: `Error response from daemon: No such ${what}`,
  });
};

/** `docker ps`, filtered by network when asked. */
function listContainers(args: string[], containers: Record<string, FakeContainer>): string {
  const filter = args.find((arg) => arg.startsWith("network="))?.slice("network=".length);
  return Object.entries(containers)
    .filter(([, c]) => filter === undefined || c.network === filter)
    .map(([id]) => id)
    .join("\n");
}

/** What `docker container inspect` says of one container, by its format. */
function inspectContainer(args: string[], container: FakeContainer): string {
  const { running, network = "", mounts = [] } = container;
  const format = args.join(" ");
  if (format.includes("{{.State.Running}}")) return String(running);
  return format.includes("NetworkSettings") ? `${network} ` : mounts.join("\n");
}

function stopContainer(id: string, container: FakeContainer): string {
  container.running = false;
  return id;
}

type Containers = Record<string, FakeContainer>;

function containerOf(containers: Containers, id: string): FakeContainer {
  return containers[id] ?? missing("container");
}

const DOCKER_ROUTES: Record<
  string,
  (args: string[], containers: Containers, networks: Record<string, string>) => string
> = {
  network: (args, _c, networks) => networks[args.at(-1) as string] ?? missing("network"),
  ps: (args, containers) => listContainers(args, containers),
  stop: (args, containers) =>
    stopContainer(args.at(-1) as string, containerOf(containers, args.at(-1) as string)),
  container: (args, containers) =>
    inspectContainer(args, containerOf(containers, args.at(-1) as string)),
};

function fakeDocker(containers: Containers, networks: Record<string, string> = {}) {
  const calls: string[] = [];
  const exec = async (args: string[]): Promise<string> => {
    calls.push(args.join(" "));
    return (DOCKER_ROUTES[args[0] as string] ?? DOCKER_ROUTES.container)(
      args,
      containers,
      networks,
    );
  };
  return { exec, calls };
}

const id = (letter: string): string => letter.repeat(64);
const CLONE = "/repo/.sandcastle/runs/r7/agent-repo";
const NET = "f".repeat(64);
const stops = (calls: string[]): string[] => calls.filter((call) => call.startsWith("stop"));

test("the containers on record, on the run's network and mounting the clone are stopped; the others are left alone", async () => {
  const docker = fakeDocker(
    {
      [id("a")]: { mounts: [`${CLONE}/.git`], running: true },
      [id("b")]: { mounts: ["/repo/.sandcastle/runs/r70/agent-repo"], running: true },
      [id("c")]: { running: true, network: NET },
      [id("d")]: { running: true },
      [id("e")]: { mounts: [CLONE], running: false },
    },
    { "sandcastle-shop-r7": NET },
  );
  const reason = await confirmAgentStopped(
    { dirs: [CLONE], recorded: [id("d"), id("9")], network: "sandcastle-shop-r7" },
    docker.exec,
  );
  assert.equal(reason, undefined);
  assert.deepEqual(stops(docker.calls).sort(), [
    `stop --time 10 ${id("a")}`,
    `stop --time 10 ${id("c")}`,
    `stop --time 10 ${id("d")}`,
  ]);
});

test("nothing on record and nothing found is no confirmation without a network of the run's own", async () => {
  const none = fakeDocker({ [id("b")]: { mounts: ["/elsewhere"], running: true } });
  assert.match(
    (await confirmAgentStopped({ dirs: ["/clone-1"], recorded: [] }, none.exec)) ?? "",
    /no container of the run is on record and none was found/,
  );
  // A recorded container that is gone is seen by its id.
  assert.equal(
    await confirmAgentStopped({ dirs: ["/clone-1"], recorded: [id("9")] }, none.exec),
    undefined,
  );
  // The run's own network says who is on it: nobody.
  const net = fakeDocker({}, { "sandcastle-shop-r8": NET });
  assert.equal(
    await confirmAgentStopped(
      { dirs: ["/clone-1"], recorded: [], network: "sandcastle-shop-r8" },
      net.exec,
    ),
    undefined,
  );
  // A network that is not there says nothing.
  assert.match(
    (await confirmAgentStopped(
      { dirs: ["/clone-1"], recorded: [], network: "sandcastle-shop-r9" },
      net.exec,
    )) ?? "",
    /no container of the run is on record and none was found/,
  );
});

test("a container that does not stop, or a docker that cannot say, is a reason and no confirmation", async () => {
  const stubborn = fakeDocker({ [id("1")]: { mounts: ["/clone-2"], running: true } });
  const exec = async (args: string[]): Promise<string> =>
    args[0] === "stop" ? "" : stubborn.exec(args);
  assert.match(
    (await confirmAgentStopped({ dirs: ["/clone-2"], recorded: [] }, exec)) ?? "",
    /111111111111 is still running/,
  );
  const down = async (): Promise<string> => {
    throw Object.assign(new Error("failed"), { stderr: "Cannot connect to the Docker daemon" });
  };
  assert.match(
    (await confirmAgentStopped({ dirs: ["/clone-2"], recorded: [id("2")] }, down)) ?? "",
    /docker could not be asked.*Cannot connect to the Docker daemon/,
  );
});

test("separateRef: uncommitted work goes to the run's separate branch and origin's branch stays", async () => {
  const r = setup();
  const before = git(r.origin, "rev-parse", BRANCH);
  writeFileSync(join(r.worktree, "a.txt"), "two\n");
  const result = await wip(r, { separateRef: true });
  assert.equal(result.pushed, true, result.reason ?? "");
  assert.equal(result.ref, wipRef("r7", BRANCH, 1));
  assert.equal(git(r.origin, "rev-parse", BRANCH), before);
  const ref = result.ref ?? "";
  assert.equal(git(r.origin, "show", `${ref}:a.txt`), "two");
  assert.equal(git(r.origin, "rev-parse", `${ref}^`), before);
});

test("separateRef: a clean worktree, or none, pushes nothing and makes no branch", async () => {
  const r = setup();
  const clean = await wip(r, { separateRef: true });
  assert.deepEqual([clean.pushed, clean.ref, clean.commit], [true, null, null]);
  rmSync(r.worktree, { recursive: true, force: true });
  const gone = await wip(r, { separateRef: true });
  assert.deepEqual([gone.pushed, gone.ref, gone.commit], [true, null, null]);
  assert.equal(git(r.origin, "for-each-ref", "refs/heads/sandcastle-wip"), "");
});

/** The agent commits in its worktree and does not push. */
function unpushedCommit(r: Repos, name: string): string {
  writeFileSync(join(r.worktree, name), `${name}\n`);
  git(r.worktree, "add", "-A");
  git(r.worktree, "commit", "--quiet", "-m", `RALPH: ${name}`);
  return git(r.worktree, "rev-parse", "HEAD");
}

for (const worktree of ["clean", "removed by the library"] as const) {
  test(`separateRef: commits origin's branch lacks are kept, worktree ${worktree}`, async () => {
    const r = setup();
    const before = git(r.origin, "rev-parse", BRANCH);
    unpushedCommit(r, "b.txt");
    const tip = unpushedCommit(r, "c.txt");
    if (worktree !== "clean") git(r.clone, "worktree", "remove", "--force", r.worktree);
    const result = await wip(r, { separateRef: true });
    assert.equal(result.pushed, true, String(result.reason));
    assert.equal(result.ref, wipRef("r7", BRANCH));
    assert.equal(result.commit, null);
    assert.match(String(result.reason), /2 commits .*backlog\/issue-4 on origin lacks/);
    assert.equal(git(r.origin, "rev-parse", result.ref as string), tip);
    assert.equal(git(r.origin, "rev-parse", BRANCH), before);
    // A second end finds the same work there already.
    assert.equal((await wip(r, { separateRef: true })).ref, result.ref);
  });
}

test("separateRef: uncommitted work goes on top of the commits origin lacks", async () => {
  const r = setup();
  const tip = unpushedCommit(r, "b.txt");
  writeFileSync(join(r.worktree, "a.txt"), "two\n");
  const result = await wip(r, { separateRef: true });
  assert.equal(git(r.origin, "rev-parse", `${result.ref}^`), tip);
  assert.equal(result.commit, git(r.origin, "rev-parse", result.ref as string));
  assert.match(String(result.reason), /1 commit .*on origin lacks/);
});

test("separateRef: a branch that never reached origin is kept with its commits", async () => {
  const r = setup();
  git(r.origin, "update-ref", "-d", `refs/heads/${BRANCH}`);
  const tip = unpushedCommit(r, "b.txt");
  const result = await wip(r, { separateRef: true });
  assert.equal(result.pushed, true, String(result.reason));
  assert.equal(git(r.origin, "rev-parse", result.ref as string), tip);
});

test("separateRef: only main merged in, or an empty commit, is no work to keep", async () => {
  const r = setup();
  git(r.worktree, "commit", "--quiet", "--allow-empty", "-m", "RALPH: open batch");
  assert.equal((await wip(r, { separateRef: true })).ref, null);
  writeFileSync(join(r.host, "main.txt"), "main\n");
  git(r.host, "add", "main.txt");
  git(r.host, "commit", "--quiet", "-m", "main moves on");
  git(r.host, "push", "--quiet", "origin", "main");
  git(r.clone, "fetch", "--quiet", "origin");
  // The host's repo has not fetched main: origin says what is main's.
  git(r.host, "update-ref", "refs/remotes/origin/main", "HEAD^");
  git(r.worktree, "merge", "--quiet", "--no-ff", "--no-edit", "origin/main");
  const merged = await wip(r, { separateRef: true });
  assert.deepEqual([merged.pushed, merged.ref, merged.reason], [true, null, null]);
});

/** Another repo of the host, with a branch and a commit nobody but the host may see. */
function foreignRepo(r: Repos): { dir: string; sha: string } {
  const dir = join(r.base, "foreign");
  git(r.base, "init", "--quiet", `--initial-branch=${BRANCH}`, dir);
  writeFileSync(join(dir, "private.txt"), "private\n");
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", "private");
  return { dir, sha: git(dir, "rev-parse", "HEAD") };
}

const FOREIGN: [string, (r: Repos, foreign: { dir: string; sha: string }) => void][] = [
  [
    ".git is a link to another repo",
    (r, foreign) => {
      rmSync(join(r.clone, ".git"), { recursive: true });
      symlinkSync(join(foreign.dir, ".git"), join(r.clone, ".git"));
    },
  ],
  [
    ".git is a file that names another repo",
    (r, foreign) => {
      rmSync(join(r.clone, ".git"), { recursive: true });
      writeFileSync(join(r.clone, ".git"), `gitdir: ${join(foreign.dir, ".git")}\n`);
    },
  ],
  [
    ".git/objects is a link to another repo's",
    (r, foreign) => {
      rmSync(join(r.clone, ".git/objects"), { recursive: true });
      symlinkSync(join(foreign.dir, ".git/objects"), join(r.clone, ".git/objects"));
      writeFileSync(join(r.clone, ".git/refs/heads", BRANCH), `${foreign.sha}\n`);
    },
  ],
  [
    "a directory of the objects is a link",
    (r, foreign) => {
      const fan = foreign.sha.slice(0, 2);
      rmSync(join(r.clone, ".git/objects", fan), { recursive: true, force: true });
      symlinkSync(join(foreign.dir, ".git/objects", fan), join(r.clone, ".git/objects", fan));
      writeFileSync(join(r.clone, ".git/refs/heads", BRANCH), `${foreign.sha}\n`);
    },
  ],
  [
    "the objects name alternates",
    (r, foreign) => {
      mkdirSync(join(r.clone, ".git/objects/info"), { recursive: true });
      const alternates = join(r.clone, ".git/objects/info/alternates");
      writeFileSync(alternates, `${foreign.dir}/.git/objects\n`);
      writeFileSync(join(r.clone, ".git/refs/heads", BRANCH), `${foreign.sha}\n`);
    },
  ],
  [
    "the branch's directory of refs is a link to another repo's",
    (r, foreign) => {
      rmSync(join(r.clone, ".git/refs/heads"), { recursive: true });
      symlinkSync(join(foreign.dir, ".git/refs/heads"), join(r.clone, ".git/refs/heads"));
    },
  ],
  [
    "the clone itself is a link to another repo",
    (r, foreign) => {
      rmSync(r.clone, { recursive: true });
      symlinkSync(foreign.dir, r.clone);
    },
  ],
  [
    "the directory above the clone is a link",
    (r, foreign) => {
      rmSync(join(r.clone, ".."), { recursive: true });
      git(r.base, "clone", "--quiet", foreign.dir, join(r.base, "elsewhere/agent-repo"));
      symlinkSync(join(r.base, "elsewhere"), join(r.clone, ".."));
    },
  ],
];

for (const [name, plant] of FOREIGN) {
  for (const separateRef of [true, false]) {
    for (const worktree of separateRef ? ["kept", "removed"] : ["kept"]) {
      test(`${name} (worktree ${worktree}, separateRef ${separateRef}): nothing is pushed, nothing of the other repo is on origin`, async () => {
        const r = setup();
        unpushedCommit(r, "b.txt");
        writeFileSync(join(r.worktree, "a.txt"), "two\n");
        if (worktree === "removed") git(r.clone, "worktree", "remove", "--force", r.worktree);
        const foreign = foreignRepo(r);
        const before = git(r.origin, "for-each-ref");
        plant(r, foreign);
        const result = await wip(r, { separateRef });
        assert.equal(result.pushed, false, JSON.stringify(result));
        assert.match(String(result.reason), /./);
        assert.equal(git(r.origin, "for-each-ref"), before);
        assert.throws(() => git(r.origin, "cat-file", "-e", foreign.sha));
      });
    }
  }
}

test("a worktree whose .git names another repo's admin dir gives no commit of that repo away", async () => {
  const r = setup();
  const foreign = foreignRepo(r);
  const other = join(r.base, "other-worktree");
  git(foreign.dir, "worktree", "add", "--quiet", "--detach", other);
  writeFileSync(join(r.worktree, ".git"), readFileSync(join(other, ".git"), "utf8"));
  writeFileSync(join(r.worktree, "a.txt"), "two\n");
  const result = await wip(r, { separateRef: true });
  assert.equal(git(r.origin, "show", `${result.ref}:a.txt`), "two");
  assert.throws(() => git(r.origin, "cat-file", "-e", foreign.sha));
});

test("a clone outside the host's repo is not read", async () => {
  const r = setup();
  unpushedCommit(r, "b.txt");
  const moved = join(r.base, "moved");
  git(r.base, "clone", "--quiet", r.clone, moved);
  const result = await wip(r, { repo: moved, separateRef: true });
  assert.equal(result.pushed, false);
  assert.match(String(result.reason), /not .*inside/);
});

test("separateRef, host mode: commits of the local branch origin lacks are kept", async () => {
  const r = hostSetup();
  const tip = unpushedCommit(r, "b.txt");
  const result = await hostWip(r, { separateRef: true });
  assert.equal(git(r.origin, "rev-parse", result.ref as string), tip);
  assert.notEqual(git(r.origin, "rev-parse", BRANCH), tip);
});

// Files that cannot be taken never cost the commits, nor, at a run's end, the other files.
const REFUSED: [string, (r: Repos) => Partial<WipOptions>, RegExp][] = [
  [
    "a nested repo",
    (r) => {
      git(r.worktree, "init", "--quiet", "sub");
      writeFileSync(join(r.worktree, "sub", "f.txt"), "f\n");
      return {};
    },
    /git dir of its own.*sub/,
  ],
  [
    "a file over the limit",
    (r) => {
      writeFileSync(join(r.worktree, "big.bin"), "x".repeat(20));
      return { limits: { maxFileBytes: 9 } };
    },
    /big\.bin is 20 bytes/,
  ],
];
const TOO_MANY: Partial<WipOptions> = { limits: { maxFiles: 0 } };
const TOO_MANY_RE = /1 changed files, more than the 0/;

for (const [name, make, why] of REFUSED) {
  test(`a run's end with ${name} in the worktree saves the commits and the other files, and names what is left out`, async () => {
    for (const committed of [true, false]) {
      const r = setup();
      const tip = committed ? unpushedCommit(r, "b.txt") : git(r.origin, "rev-parse", BRANCH);
      writeFileSync(join(r.worktree, "a.txt"), "changed!\n");
      const result = await wip(r, { ...make(r), separateRef: true });
      assert.equal(result.pushed, true, String(result.reason));
      assert.equal(result.leftOut, true);
      assert.match(String(result.reason), why);
      git(r.origin, "merge-base", "--is-ancestor", tip, result.ref as string);
      assert.equal(git(r.origin, "show", `${result.ref}:a.txt`), "changed!");
      assert.doesNotMatch(git(r.origin, "ls-tree", "-r", String(result.ref)), /sub|big/);
    }
  });

  test(`a stop with ${name} in the worktree takes no file, only the commits origin lacks`, async () => {
    const r = setup();
    const tip = unpushedCommit(r, "b.txt");
    writeFileSync(join(r.worktree, "a.txt"), "changed!\n");
    const result = await wip(r, make(r));
    assert.equal(result.leftOut, true);
    assert.match(String(result.reason), why);
    git(r.origin, "merge-base", "--is-ancestor", tip, result.ref as string);
    const bare = setup();
    writeFileSync(join(bare.worktree, "a.txt"), "changed!\n");
    const refused = await wip(bare, make(bare));
    assert.equal(refused.pushed, false);
    assert.match(String(refused.reason), why);
  });
}

test("too many changed files leave the worktree out as a whole; what cannot be taken is no failed push", async () => {
  const r = setup();
  unpushedCommit(r, "b.txt");
  writeFileSync(join(r.worktree, "a.txt"), "changed!\n");
  const result = await wip(r, { ...TOO_MANY, separateRef: true });
  assert.equal(result.leftOut, true);
  assert.match(String(result.reason), TOO_MANY_RE);
  assert.equal(git(r.origin, "show", `${result.ref}:a.txt`), "one");
  const bare = setup();
  writeFileSync(join(bare.worktree, "a.txt"), "changed!\n");
  const none = await wip(bare, { ...TOO_MANY, separateRef: true });
  assert.deepEqual([none.pushed, none.ref, none.leftOut], [true, null, true]);
  assert.match(String(none.reason), TOO_MANY_RE);
  assert.equal((await wip(bare, TOO_MANY)).pushed, false);
});

test("an ignored folder that holds a repo keeps no file from being saved, and git never enters it", async () => {
  for (const separateRef of [true, false]) {
    const { r, marker } = nestedRepo((at) => FILTER(at) + FSMONITOR(at));
    writeFileSync(join(r.worktree, ".gitignore"), "sub/\n");
    const result = await wip(r, { separateRef });
    assert.equal(existsSync(marker), false);
    assert.equal(result.pushed, true, String(result.reason));
    assert.deepEqual([result.reason, result.leftOut], [null, false]);
    assert.equal(git(r.origin, "show", `${result.ref}:a.txt`), "two");
    assert.doesNotMatch(git(r.origin, "ls-tree", "-r", String(result.ref)), /sub/);
  }
});

test("names git would read as pathspec magic are taken or ignored like any other name", async () => {
  const r = setup();
  mkdirSync(join(r.worktree, "dir"));
  writeFileSync(join(r.worktree, ".gitignore"), "*.log\n");
  const names = [":ignored.txt", ":!x", ":(top)y", ":new\nline", "plain"];
  const taken = [...names, ...names.map((name) => `dir/${name}`), ":d/in"];
  mkdirSync(join(r.worktree, ":d"));
  for (const path of [...taken, ":a.log", "dir/:!b.log", ":n\nl.log"])
    writeFileSync(join(r.worktree, path), "x\n");
  const result = await wip(r, { separateRef: true });
  assert.equal(result.reason, null);
  const listed = git(r.origin, "ls-tree", "-r", "-z", "--name-only", String(result.ref));
  assert.deepEqual(
    listed.split("\0").filter(Boolean).sort(),
    [".gitignore", "a.txt", ...taken].sort(),
  );
});

test("beside a nested repo with commands in its config the other files are saved and none of them runs", async () => {
  for (const gitlink of [true, false]) {
    const { r, marker, head } = nestedRepo((at) => FILTER(at) + FSMONITOR(at));
    if (gitlink) gitlinkOnBranch(r, head);
    const result = await wip(r, { separateRef: true });
    assert.equal(existsSync(marker), false);
    assert.equal(git(r.origin, "show", `${result.ref}:a.txt`), "two");
    const tree = git(r.origin, "ls-tree", "-r", String(result.ref));
    assert.equal(/^160000 commit [0-9a-f]+\tsub$/m.test(tree), gitlink);
    assert.match(String(result.reason), /git dir of its own.*sub\/\.git/);
  }
});

test("the worktree is saved as it stands: removed, replaced, executable, linked, and tracked although ignored", async () => {
  const r = setup();
  git(r.host, "checkout", "--quiet", "-b", "tmp", `refs/remotes/origin/${BRANCH}`);
  mkdirSync(join(r.host, "dir"));
  mkdirSync(join(r.host, "out"));
  for (const path of ["dir/x", "gone", "file", "tool", "out/kept"])
    writeFileSync(join(r.host, path), `${path}\n`);
  writeFileSync(join(r.host, ".gitignore"), "out/\n*.log\n!keep.log\n");
  git(r.host, "add", "-f", ".gitignore", "dir", "gone", "file", "tool", "out");
  git(r.host, "commit", "--quiet", "-m", "files");
  git(r.host, "push", "--quiet", "origin", `tmp:refs/heads/${BRANCH}`);
  git(r.clone, "fetch", "--quiet", "origin");
  git(r.worktree, "reset", "--quiet", "--hard", `refs/remotes/origin/${BRANCH}`);
  const at = (path: string): string => join(r.worktree, path);
  rmSync(at("gone"));
  rmSync(at("file"));
  mkdirSync(at("file"));
  writeFileSync(at("file/in"), "in\n");
  rmSync(at("dir"), { recursive: true });
  symlinkSync("tool", at("dir"));
  chmodSync(at("tool"), 0o755);
  writeFileSync(at("out/kept"), "changed\n");
  writeFileSync(at("out/new"), "ignored\n");
  writeFileSync(at("a.log"), "ignored\n");
  writeFileSync(at("keep.log"), "kept\n");
  writeFileSync(at("na me\nč.txt"), "odd\n");
  const result = await wip(r, { separateRef: true });
  assert.equal(result.reason, null);
  const listed = git(r.origin, "ls-tree", "-r", "-z", String(result.ref)).split("\0");
  const tree = new Map(
    listed.filter(Boolean).map((l) => l.split("\t").reverse()) as [string, string][],
  );
  assert.deepEqual([...tree.keys()].sort(), [
    ".gitignore",
    "a.txt",
    "dir",
    "file/in",
    "keep.log",
    "na me\nč.txt",
    "out/kept",
    "tool",
  ]);
  assert.match(tree.get("dir") as string, /^120000/);
  assert.match(tree.get("tool") as string, /^100755/);
  assert.equal(git(r.origin, "show", `${result.ref}:out/kept`), "changed");
});

test("commits that content of the clone keeps from being saved are told apart from a failed push", async () => {
  const said: string[] = [];
  const onCommitsLost = (why: string): void => void said.push(why);
  const odd = setup();
  unpushedCommit(odd, "b.txt");
  symlinkSync("/etc", join(odd.clone, ".git", "objects", "zz"));
  assert.equal((await wip(odd, { separateRef: true, onCommitsLost })).pushed, false);
  assert.match(said.join(), /lead elsewhere/);
  const large = setup();
  unpushedCommit(large, "b.txt");
  writeFileSync(join(large.worktree, "a.txt"), "x");
  const files = await wip(large, {
    separateRef: true,
    onCommitsLost,
    limits: { maxTotalBytes: 2 },
  });
  assert.equal(files.pushed, true);
  assert.match(String(said[1]), /could not be read.*more than the 2 allowed/);
  // A push that fails for any other reason says nothing of the kind.
  const down = setup();
  unpushedCommit(down, "b.txt");
  writeFileSync(join(down.origin, "hooks", "update"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.equal((await wip(down, { separateRef: true, onCommitsLost })).pushed, false);
  assert.equal(said.length, 2);
});

test("a push GitHub refuses for a workflow file says so, however much else git printed", async () => {
  const r = setup();
  mkdirSync(join(r.worktree, ".github", "workflows"), { recursive: true });
  writeFileSync(join(r.worktree, ".github", "workflows", "ci.yml"), "on: push\n");
  const hook = join(r.origin, "hooks", "update");
  const line =
    "refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission";
  writeFileSync(
    hook,
    `#!/bin/sh\nfor i in 1 2 3 4 5; do echo "notice $i"; done\necho '${line}'\nexit 1\n`,
    { mode: 0o755 },
  );
  const lost: string[] = [];
  const result = await wip(r, { separateRef: true, onCommitsLost: (why) => lost.push(why) });
  assert.equal(result.pushed, false);
  assert.equal(lost.length, 1);
  assert.match(String(result.reason), /refusing to allow.*workflows\/ci\.yml/);
  assert.match(String(result.reason), /the harness's token never may change \.github\/workflows/);
});
