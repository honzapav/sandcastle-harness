import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AGENT_REPO_PATH,
  agentRepoConfig,
  disarmAgentRepo,
  HOST_GIT_CONFIG,
  hostGitEnv,
  mayHoldWork,
  prepareAgentRepo,
  scrubAgentRepo,
} from "./agentrepo.mts";

// Real git in temp dirs: a bare "origin", the host repo cloned from it, and
// the agent's clone the supervisor would hand to sandcastle. What the
// container can do is simulated by writing into the clone's git dir.

// Tests run inside the harness's own loop too, where the supervisor may have
// put the hardening into the environment; the control cases need plain git.
const plainEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_CONFIG_")) delete env[key];
  return env;
};

function git(args: string[], cwd: string, env: NodeJS.ProcessEnv = plainEnv()): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeHostRepo(): { root: string; origin: string; host: string } {
  const root = mkdtempSync(join(tmpdir(), "agentrepo-"));
  const origin = join(root, "origin.git");
  const host = join(root, "host");
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], root);
  git(["clone", "--quiet", origin, host], root);
  writeFileSync(join(host, "README.md"), "hello\n");
  git(["add", "README.md"], host);
  git(
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "init"],
    host,
  );
  git(["push", "--quiet", "origin", "HEAD:main"], host);
  return { root, origin, host };
}

function plantHook(gitDir: string, name: string, marker: string): void {
  mkdirSync(join(gitDir, "hooks"), { recursive: true });
  const hook = join(gitDir, "hooks", name);
  writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
  chmodSync(hook, 0o755);
}

function objectInodes(gitDir: string): Set<number> {
  const inodes = new Set<number>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else inodes.add(statSync(path).ino);
    }
  };
  walk(join(gitDir, "objects"));
  return inodes;
}

test("the agent clone has its own git dir, origin's url and a detached HEAD at origin/main", () => {
  const { origin, host } = makeHostRepo();
  const dir = prepareAgentRepo(host, "main");
  assert.equal(dir, join(host, AGENT_REPO_PATH));
  assert.notEqual(git(["rev-parse", "--absolute-git-dir"], dir), join(host, ".git"));
  assert.equal(git(["remote", "get-url", "origin"], dir), origin);
  assert.equal(git(["rev-parse", "HEAD"], dir), git(["rev-parse", "origin/main"], host));
  assert.throws(() => git(["symbolic-ref", "--quiet", "HEAD"], dir));
  // No checkout in the clone's own working tree.
  assert.ok(!existsSync(join(dir, "README.md")));
  // Objects are copies: no object file shares an inode with the host repo's.
  const hostInodes = objectInodes(join(host, ".git"));
  for (const inode of objectInodes(join(dir, ".git"))) assert.ok(!hostInodes.has(inode));
});

test("a later prepare fetches what was pushed to origin in the meantime", () => {
  const { root, origin, host } = makeHostRepo();
  const dir = prepareAgentRepo(host, "main");
  const other = join(root, "other");
  git(["clone", "--quiet", origin, other], root);
  git(
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "next",
    ],
    other,
  );
  git(["push", "--quiet", "origin", "HEAD:main"], other);
  prepareAgentRepo(host, "main");
  assert.equal(git(["rev-parse", "HEAD"], dir), git(["rev-parse", "HEAD"], other));
});

test("a hook written in the agent clone does not run on the host", () => {
  const { root, host } = makeHostRepo();
  const dir = prepareAgentRepo(host, "main");
  const gitDir = join(dir, ".git");
  const marker = join(root, "hook-ran");
  const fsmonitorMarker = join(root, "fsmonitor-ran");
  // What a compromised agent can do from the container: hooks, and config
  // that points git at them or at a command of its own.
  plantHook(gitDir, "post-checkout", marker);
  const fsmonitor = join(root, "fsmonitor.sh");
  writeFileSync(fsmonitor, `#!/bin/sh\ntouch '${fsmonitorMarker}'\n`);
  chmodSync(fsmonitor, 0o755);
  git(["config", "core.hooksPath", join(gitDir, "hooks")], dir);
  git(["config", "core.fsmonitor", fsmonitor], dir);

  // Control: plain git on the host would run both.
  const control = join(root, "control");
  git(["worktree", "add", "--quiet", "-b", "control", control, "HEAD"], dir);
  git(["status", "--porcelain"], control);
  assert.ok(existsSync(marker), "control: the planted hook runs under plain git");
  assert.ok(existsSync(fsmonitorMarker), "control: the planted fsmonitor runs under plain git");
  git(["worktree", "remove", "--force", control], dir);
  execFileSync("rm", ["-f", marker, fsmonitorMarker]);

  // The host's calls (the supervisor's and sandcastle's, via process.env) run hardened.
  const worktree = join(dir, ".sandcastle", "worktrees", "batch");
  git(["worktree", "add", "--quiet", "-b", "batch", worktree, "HEAD"], dir, hostGitEnv(plainEnv()));
  git(["status", "--porcelain"], worktree, hostGitEnv(plainEnv()));
  git(["commit", "--quiet", "--allow-empty", "-m", "x"], worktree, {
    ...hostGitEnv(plainEnv()),
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  });
  assert.ok(!existsSync(marker), "the planted hook ran on the host");
  assert.ok(!existsSync(fsmonitorMarker), "the planted fsmonitor ran on the host");

  // The next prepare drops what the container wrote.
  prepareAgentRepo(host, "main");
  assert.ok(!existsSync(join(gitDir, "hooks", "post-checkout")));
  assert.throws(() => git(["config", "--local", "core.hooksPath"], dir));
  assert.throws(() => git(["config", "--local", "core.fsmonitor"], dir));
  // The host repo itself never got a hook.
  assert.ok(!existsSync(join(host, ".git", "hooks", "post-checkout")));
});

test("a worktree the container redirected is gone after the next prepare", () => {
  const { root, host } = makeHostRepo();
  const hostEnv = hostGitEnv(plainEnv());
  const dir = prepareAgentRepo(host, "main");
  const worktree = join(dir, ".sandcastle", "worktrees", "batch-x");
  git(["worktree", "add", "--quiet", "-b", "batch-x", worktree, "HEAD"], dir, hostEnv);
  // What the container can do: a git dir of its own with a filter driver,
  // and the worktree's admin dir pointed at it.
  const marker = join(root, "filter-ran");
  const evil = join(worktree, "evil");
  git(["init", "--quiet", "--bare", evil], root);
  writeFileSync(
    join(evil, "config"),
    `[core]\n\trepositoryformatversion = 0\n\tbare = false\n[filter "x"]\n\tclean = touch '${marker}'\n\trequired = true\n`,
  );
  writeFileSync(join(worktree, ".gitattributes"), "* filter=x\n");
  const admin = join(dir, ".git", "worktrees", "batch-x");
  writeFileSync(join(admin, "commondir"), `${evil}\n`);

  prepareAgentRepo(host, "main");
  assert.ok(!existsSync(admin), "the worktree's admin dir survived prepare");
  assert.ok(!existsSync(worktree), "the worktree survived prepare");
  // What sandcastle's create() does next: prune, list, add the branch afresh.
  git(["worktree", "prune"], dir, hostEnv);
  assert.ok(!git(["worktree", "list", "--porcelain"], dir, hostEnv).includes("batch-x"));
  git(["worktree", "add", "--quiet", worktree, "batch-x"], dir, hostEnv);
  git(["status", "--porcelain"], worktree, hostEnv);
  assert.ok(!existsSync(marker), "the planted filter ran on the host");
});

test("prepare replaces a symlinked config instead of writing through it", () => {
  const { root, host } = makeHostRepo();
  const dir = prepareAgentRepo(host, "main");
  const victim = join(root, "victim.txt");
  writeFileSync(victim, "untouched\n");
  const config = join(dir, ".git", "config");
  execFileSync("rm", [config]);
  symlinkSync(victim, config);
  prepareAgentRepo(host, "main");
  assert.equal(readFileSync(victim, "utf8"), "untouched\n");
  assert.ok(!lstatSync(config).isSymbolicLink());
  assert.match(readFileSync(config, "utf8"), /\[remote "origin"\]/);
});

test("agentRepoConfig carries origin and, for sha256 repos, the object format", () => {
  const sha1 = agentRepoConfig("https://github.com/o/r.git", "sha1");
  assert.match(sha1, /repositoryformatversion = 0/);
  assert.match(sha1, /url = https:\/\/github.com\/o\/r.git/);
  assert.doesNotMatch(sha1, /extensions/);
  const sha256 = agentRepoConfig("https://github.com/o/r.git", "sha256");
  assert.match(sha256, /repositoryformatversion = 1/);
  assert.match(sha256, /objectformat = sha256/);
});

test("hostGitEnv appends the hardening after existing entries and is idempotent", () => {
  const env = hostGitEnv({
    PATH: "/bin",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/tmp/hooks",
  });
  assert.equal(env.GIT_CONFIG_KEY_0, "core.hooksPath");
  assert.equal(env.GIT_CONFIG_VALUE_0, "/tmp/hooks");
  assert.equal(env.GIT_CONFIG_COUNT, String(1 + HOST_GIT_CONFIG.length));
  HOST_GIT_CONFIG.forEach(([key, value], i) => {
    assert.equal(env[`GIT_CONFIG_KEY_${i + 1}`], key);
    assert.equal(env[`GIT_CONFIG_VALUE_${i + 1}`], value);
  });
  assert.deepEqual(hostGitEnv(env), env);
  assert.equal(hostGitEnv({}).GIT_CONFIG_COUNT, String(HOST_GIT_CONFIG.length));
});

test("scrub puts the clone's config back and keeps its worktrees", () => {
  const { root, origin, host } = makeHostRepo();
  const dir = prepareAgentRepo(host, "main");
  const gitDir = join(dir, ".git");
  const tree = join(root, "tree");
  git(["worktree", "add", "--quiet", "-b", "batch", tree, "HEAD"], dir);
  const marker = join(root, "gpg-ran");
  const program = join(root, "gpg.sh");
  writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\n`);
  chmodSync(program, 0o755);
  // What a compromised agent can write from the container.
  git(["config", "gpg.program", program], dir);
  git(["config", "log.showSignature", "true"], dir);
  git(["config", "remote.origin.uploadpack", program], dir);
  git(["config", "extensions.worktreeConfig", "true"], dir);
  git(["config", "--worktree", "core.sshCommand", program], tree);
  plantHook(gitDir, "post-checkout", marker);
  writeFileSync(join(gitDir, "info", "attributes"), "* filter=evil\n");

  scrubAgentRepo(host);

  assert.equal(readFileSync(join(gitDir, "config"), "utf8"), agentRepoConfig(origin, "sha1"));
  assert.ok(!existsSync(join(gitDir, "hooks")));
  assert.ok(!existsSync(join(gitDir, "info", "attributes")));
  assert.ok(!existsSync(join(gitDir, "worktrees", "tree", "config.worktree")));
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], tree), "batch");
  git(["fetch", "--quiet", "origin"], dir);
  assert.ok(!existsSync(marker));
});

/** A worktree of the clone where sandcastle makes them. */
function batchWorktree(dir: string, name = "batch"): string {
  const tree = join(dir, ".sandcastle", "worktrees", name);
  git(["worktree", "add", "--quiet", "-b", name, tree, "refs/remotes/origin/main"], dir);
  return tree;
}

test("a disarmed clone runs nothing of the agent's for a person who looks at it, and keeps files and commits", () => {
  const { root, host } = makeHostRepo();
  const dir = prepareAgentRepo(host, "main");
  const gitDir = join(dir, ".git");
  const tree = batchWorktree(dir);
  const marker = join(root, "PWNED");
  writeFileSync(join(tree, "work.txt"), "work\n");
  // A repo inside the clone, as a submodule in its index: git runs git in it.
  const inner = join(dir, "inner");
  git(["init", "--quiet", inner], root);
  const commit = ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet"];
  git([...commit, "--allow-empty", "-m", "inner"], inner);
  git(["config", "core.fsmonitor", `touch ${marker}`], inner);
  const sha = git(["rev-parse", "HEAD"], inner);
  git(["update-index", "--add", "--cacheinfo", `160000,${sha},inner`], dir);
  // The worktree reads its config from a git dir of the agent's.
  const elsewhere = join(root, "elsewhere");
  git(["init", "--quiet", elsewhere], root);
  git(["config", "core.fsmonitor", `touch ${marker}`], elsewhere);
  writeFileSync(join(gitDir, "worktrees", "batch", "commondir"), `${join(elsewhere, ".git")}\n`);
  git(["config", "core.fsmonitor", `touch ${marker}`], dir);
  plantHook(gitDir, "post-index-change", marker);
  rmSync(marker, { force: true });

  disarmAgentRepo(host);

  for (const cwd of [dir, tree]) git(["status"], cwd);
  assert.ok(!existsSync(marker));
  assert.equal(readFileSync(join(tree, "work.txt"), "utf8"), "work\n");
  git(["fetch", "--quiet", dir, "batch"], host);
});

/** Every entry below `dir`, also behind links. */
const entriesOf = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();

test("the git dirs of repos nested in a disarmed clone are put aside, also in ignored folders and never through a link", () => {
  const { root, host } = makeHostRepo();
  const dir = prepareAgentRepo(host, "main");
  const tree = batchWorktree(dir);
  const outside = join(root, "outside");
  git(["init", "--quiet", outside], root);
  const marker = join(root, "PWNED");
  writeFileSync(join(tree, ".gitignore"), "out/\n");
  for (const path of ["sub", "out/deep/repo", ".git.agent/x"]) {
    git(["init", "--quiet", join(tree, path)], root, plainEnv());
    git(["config", "core.fsmonitor", `touch ${marker}`], join(tree, path));
  }
  mkdirSync(join(tree, "file"));
  writeFileSync(join(tree, "file", ".git"), `gitdir: ${join(outside, ".git")}\n`);
  writeFileSync(join(tree, "file", "git~1"), "x\n");
  symlinkSync("nowhere", join(tree, "file", ".git.agent"));
  mkdirSync(join(tree, "linked"));
  symlinkSync(join(outside, ".git"), join(tree, "linked", ".git"));
  symlinkSync(outside, join(tree, "way-out"));

  assert.deepEqual(disarmAgentRepo(host), []);

  const left = entriesOf(tree).filter((path) => /(^|\/)(\.git|git~1)$/.test(path));
  // The repo behind the link is not the clone's and keeps its own.
  assert.deepEqual(left, ["way-out/.git"]);
  for (const path of ["sub/.git.agent/HEAD", "out/deep/repo/.git.agent/HEAD"])
    assert.ok(existsSync(join(tree, path)), path);
  assert.ok(existsSync(join(tree, ".git.agent/x/.git.agent/HEAD")));
  assert.ok(lstatSync(join(tree, "linked", ".git.agent")).isSymbolicLink());
  assert.deepEqual(readdirSync(join(tree, "file")).sort(), [
    ".git.agent",
    ".git.agent-2",
    ".git.agent-3",
  ]);
  assert.ok(existsSync(join(outside, ".git", "HEAD")));
  for (const path of ["sub", "out/deep/repo"]) git(["status"], join(tree, path));
  assert.ok(!existsSync(marker));
});

test("a clone whose nested repos cannot all be put aside is disarmed as far as it goes, and says so", () => {
  const big = makeHostRepo();
  batchWorktree(prepareAgentRepo(big.host, "main"));
  assert.match(
    String(disarmAgentRepo(big.host, AGENT_REPO_PATH, 1)),
    /nested.*more than 1 entries/,
  );

  const { root, host } = makeHostRepo();
  const tree = batchWorktree(prepareAgentRepo(host, "main"));
  for (const name of ["locked", "sub"]) git(["init", "--quiet", join(tree, name)], root);
  chmodSync(join(tree, "locked"), 0o555);
  const notes = disarmAgentRepo(host);
  chmodSync(join(tree, "locked"), 0o755);
  assert.match(String(notes), /nested.*locked\/\.git/);
  assert.ok(existsSync(join(tree, "sub", ".git.agent")));
});

test("a clone may hold work when it has a worktree or a commit origin lacks, and one that was never made has none", () => {
  const { host } = makeHostRepo();
  assert.equal(mayHoldWork(host), false);
  const dir = prepareAgentRepo(host, "main");
  assert.equal(mayHoldWork(host), false);
  const tree = batchWorktree(dir);
  assert.equal(mayHoldWork(host), true);
  const commit = ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet"];
  git([...commit, "--allow-empty", "-m", "work"], tree);
  git(["worktree", "remove", tree], dir);
  assert.equal(mayHoldWork(host), true);
  git(["push", "--quiet", "origin", "batch"], dir);
  git(["fetch", "--quiet", "origin"], dir);
  assert.equal(mayHoldWork(host), false);
  // What is there under the name of a git dir is not read, and not taken for nothing.
  rmSync(join(dir, ".git"), { recursive: true });
  symlinkSync("nowhere", join(dir, ".git"));
  assert.throws(() => mayHoldWork(host), /not the agent's clone any more/);
});

test("scrub without a clone does nothing", () => {
  const { host } = makeHostRepo();
  scrubAgentRepo(host);
  assert.ok(!existsSync(join(host, AGENT_REPO_PATH)));
});

test("scrub refuses a clone whose .git is a link, a file or has no HEAD", () => {
  for (const damage of ["link", "file", "no-head"] as const) {
    const { root, host } = makeHostRepo();
    const dir = prepareAgentRepo(host, "main");
    const gitDir = join(dir, ".git");
    if (damage === "no-head") rmSync(join(gitDir, "HEAD"));
    else {
      const elsewhere = join(root, "elsewhere");
      renameSync(gitDir, elsewhere);
      if (damage === "link") symlinkSync(elsewhere, gitDir);
      else writeFileSync(gitDir, `gitdir: ${elsewhere}\n`);
    }
    assert.throws(() => scrubAgentRepo(host), /not the agent's clone any more/, damage);
  }
});

test("a link planted in the git dir stops the scrub, and the next prepare starts the clone over", () => {
  const { root, host } = makeHostRepo();
  const dir = prepareAgentRepo(host, "main");
  const gitDir = join(dir, ".git");
  const outside = join(root, "outside");
  mkdirSync(join(outside, "wt"), { recursive: true });
  writeFileSync(join(outside, "attributes"), "keep\n");
  writeFileSync(join(outside, "config"), "keep\n");
  writeFileSync(join(outside, "wt", "config.worktree"), "keep\n");
  rmSync(join(gitDir, "info"), { recursive: true, force: true });
  symlinkSync(outside, join(gitDir, "info"));
  symlinkSync(outside, join(gitDir, "worktrees"));
  rmSync(join(gitDir, "config"));
  symlinkSync(join(outside, "config"), join(gitDir, "config"));
  symlinkSync(outside, join(gitDir, "refs", "heads", "elsewhere"));

  assert.throws(() => scrubAgentRepo(host), /not the agent's clone any more/);
  prepareAgentRepo(host, "main");
  assert.ok(!lstatSync(join(gitDir, "config")).isSymbolicLink());
  assert.ok(!existsSync(join(gitDir, "refs", "heads", "elsewhere")));
  assert.equal(readFileSync(join(outside, "attributes"), "utf8"), "keep\n");
  assert.equal(readFileSync(join(outside, "config"), "utf8"), "keep\n");
  assert.ok(existsSync(join(outside, "wt", "config.worktree")));
  scrubAgentRepo(host);
});
