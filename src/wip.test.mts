import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pushWip, stopContainersMounting, type WipOptions, worktreeOf } from "./wip.mts";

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

test("what the agent committed and did not push goes too, in the one commit on origin's tip", async () => {
  const r = setup();
  const before = git(r.origin, "rev-parse", BRANCH);
  writeFileSync(join(r.worktree, "b.txt"), "b\n");
  git(r.worktree, "add", "-A");
  git(r.worktree, "commit", "--quiet", "-m", "RALPH: b");
  writeFileSync(join(r.worktree, "c.txt"), "c\n");
  const result = await wip(r);
  assert.equal(result.pushed, true, result.reason ?? "");
  assert.equal(git(r.origin, "rev-parse", `${BRANCH}^`), before);
  assert.equal(git(r.origin, "show", `${BRANCH}:b.txt`), "b");
  assert.equal(git(r.origin, "show", `${BRANCH}:c.txt`), "c");
});

test("a clean worktree with everything pushed pushes nothing new", async () => {
  const r = setup();
  const before = git(r.origin, "rev-parse", BRANCH);
  assert.deepEqual(await wip(r), { pushed: true, commit: null, reason: null });
  assert.equal(git(r.origin, "rev-parse", BRANCH), before);
});

test("a branch origin does not have yet is made on top of the base branch", async () => {
  const r = setup();
  git(r.origin, "update-ref", "-d", `refs/heads/${BRANCH}`);
  writeFileSync(join(r.worktree, "new.txt"), "new\n");
  const result = await wip(r);
  assert.equal(result.pushed, true, result.reason ?? "");
  assert.equal(git(r.origin, "rev-parse", `${BRANCH}^`), git(r.origin, "rev-parse", "main"));
  assert.equal(git(r.origin, "show", `${BRANCH}:new.txt`), "new");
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
    assert.match(result.reason ?? "", /agent's container/);
    assert.match(result.reason ?? "", reason);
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
  assert.match(result.reason ?? "", /not a directory of its own/);
  assert.equal(git(r.origin, "rev-parse", BRANCH), before);
});

test("more than the limits allow is not pushed at all, and the reason names the limit", async () => {
  const r = setup();
  const before = git(r.origin, "rev-parse", BRANCH);
  for (const name of ["1.txt", "2.txt", "3.txt"]) writeFileSync(join(r.worktree, name), "12345\n");
  const many = await wip(r, { limits: { maxFiles: 2 } });
  assert.equal(many.pushed, false);
  assert.match(many.reason ?? "", /3 changed files, more than the 2/);
  const big = await wip(r, { limits: { maxFileBytes: 5 } });
  assert.equal(big.pushed, false);
  assert.match(big.reason ?? "", /1\.txt is 6 bytes, more than the 5/);
  const total = await wip(r, { limits: { maxTotalBytes: 17 } });
  assert.equal(total.pushed, false);
  assert.match(total.reason ?? "", /18 bytes in all, more than the 17/);
  assert.equal(git(r.origin, "rev-parse", BRANCH), before);
  // Ignored files do not count.
  writeFileSync(join(r.worktree, "ignored.txt"), "x".repeat(100));
  const fits = await wip(r, { limits: { maxFiles: 3, maxFileBytes: 6, maxTotalBytes: 18 } });
  assert.equal(fits.pushed, true, fits.reason ?? "");
});

test("without a worktree nothing of the agent's clone is read: no push, and the reason says so", async () => {
  const r = setup();
  const before = git(r.origin, "rev-parse", BRANCH);
  git(r.clone, "worktree", "remove", "--force", r.worktree);
  const result = await wip(r);
  assert.equal(result.pushed, false);
  assert.match(result.reason ?? "", /no worktree/);
  assert.equal(git(r.origin, "rev-parse", BRANCH), before);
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
  assert.match(result.reason ?? "", /git push of backlog\/issue-4 failed/);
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
  assert.deepEqual(await hostWip(r), { pushed: true, commit: null, reason: null });
  assert.equal(git(r.origin, "rev-parse", BRANCH), local);
  const missing = await hostWip(r, { branch: "backlog/issue-99" });
  assert.equal(missing.pushed, false);
  assert.match(missing.reason ?? "", /no local branch backlog\/issue-99/);
});

// The containers that can write the clone are stopped before git reads it.

function fakeDocker(containers: Record<string, { mounts: string[]; running: boolean }>) {
  const calls: string[] = [];
  const exec = async (args: string[]): Promise<string> => {
    calls.push(args.join(" "));
    const id = args.at(-1) as string;
    if (args[0] === "ps") return Object.keys(containers).join("\n");
    if (args[0] === "stop") {
      (containers[id] as { running: boolean }).running = false;
      return id;
    }
    if (args.includes("{{.State.Running}}")) return String(containers[id]?.running);
    return (containers[id]?.mounts ?? []).join("\n");
  };
  return { exec, calls };
}

const ID_A = "a".repeat(64);
const ID_B = "b".repeat(64);
const ID_C = "c".repeat(64);

test("the containers that mount the clone are stopped, the others are left alone", async () => {
  const docker = fakeDocker({
    [ID_A]: { mounts: ["/repo/.sandcastle/runs/r7/agent-repo/.git"], running: true },
    [ID_B]: { mounts: ["/repo/.sandcastle/runs/r70/agent-repo"], running: true },
    [ID_C]: { mounts: ["/repo/.sandcastle/runs/r7/agent-repo"], running: false },
  });
  const reason = await stopContainersMounting(
    ["/repo/.sandcastle/runs/r7/agent-repo"],
    docker.exec,
  );
  assert.equal(reason, undefined);
  assert.deepEqual(
    docker.calls.filter((call) => call.startsWith("stop")),
    [`stop --time 10 ${ID_A}`],
  );
});

test("a container that does not stop, or a docker that cannot say, is a reason and no confirmation", async () => {
  // A container's mounts are asked once (cleanup.mts): an id of its own.
  const stubborn = fakeDocker({ ["d".repeat(64)]: { mounts: ["/clone"], running: true } });
  const exec = async (args: string[]): Promise<string> =>
    args[0] === "stop" ? "" : stubborn.exec(args);
  assert.match(
    (await stopContainersMounting(["/clone"], exec)) ?? "",
    /dddddddddddd is still running/,
  );
  const down = async (): Promise<string> => {
    throw Object.assign(new Error("failed"), { stderr: "Cannot connect to the Docker daemon" });
  };
  assert.match(
    (await stopContainersMounting(["/clone"], down)) ?? "",
    /docker could not be asked.*Cannot connect to the Docker daemon/,
  );
});
