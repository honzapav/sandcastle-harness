import { execFileSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

// The container never sees the host repo's .git. Sandcastle bind-mounts the
// git dir of the repo it is given read-write (the agent commits into it), and
// a hook or a core.fsmonitor command written there would run on the loop
// machine the next time anything on it calls git, with the Keychain
// unlocked. In docker mode the supervisor hands sandcastle a clone of its
// own under .sandcastle/agent-repo/ instead: the agent pushes to origin from
// there, and the host repo only ever fetches.
//
// The clone's git dir is still writable from the container, so every host
// git call that can touch it runs with hooks and fsmonitor off (hostGitEnv,
// inherited by sandcastle's own git calls through process.env), and the
// clone's config, hooks and attributes are rewritten before every run.

export const AGENT_REPO_PATH = ".sandcastle/agent-repo";

/** Config every host git call of the harness runs with; later entries win over the repo's. */
export const HOST_GIT_CONFIG: readonly (readonly [string, string])[] = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
];

/**
 * `env` plus HOST_GIT_CONFIG as GIT_CONFIG_COUNT/KEY/VALUE entries, after any
 * the environment already carries. Idempotent: a key whose last entry
 * already has the value is not added again.
 */
export function hostGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  let count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  if (!Number.isInteger(count) || count < 0) count = 0;
  for (const [key, value] of HOST_GIT_CONFIG) {
    if (lastValue(out, count, key) === value) continue;
    out[`GIT_CONFIG_KEY_${count}`] = key;
    out[`GIT_CONFIG_VALUE_${count}`] = value;
    count++;
  }
  out.GIT_CONFIG_COUNT = String(count);
  return out;
}

function lastValue(env: NodeJS.ProcessEnv, count: number, key: string): string | undefined {
  let value: string | undefined;
  for (let i = 0; i < count; i++) {
    if (env[`GIT_CONFIG_KEY_${i}`]?.toLowerCase() === key.toLowerCase())
      value = env[`GIT_CONFIG_VALUE_${i}`];
  }
  return value;
}

function hostGit(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: hostGitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** The clone's whole .git/config: nothing of what the container may have written survives. */
export function agentRepoConfig(originUrl: string, objectFormat: string): string {
  const lines = [
    "[core]",
    `\trepositoryformatversion = ${objectFormat === "sha1" ? 0 : 1}`,
    "\tfilemode = true",
    "\tbare = false",
    "\tlogallrefupdates = true",
  ];
  if (objectFormat !== "sha1") lines.push("[extensions]", `\tobjectformat = ${objectFormat}`);
  lines.push(
    '[remote "origin"]',
    `\turl = ${originUrl}`,
    "\tfetch = +refs/heads/*:refs/remotes/origin/*",
  );
  return `${lines.join("\n")}\n`;
}

// Files in a git dir that make git read config, hooks, attributes or objects
// from somewhere else. `worktrees` holds each worktree's admin dir (its own
// `commondir`, `HEAD` and `config.worktree`); a worktree whose admin dir or
// `.git` pointer the container rewrote would be reused by the next run with
// git reading whatever git dir the pointer names, so every run starts from a
// fresh `git worktree add` instead. rmSync removes a symlink itself, never
// its target.
const RESET_PATHS = [
  "config",
  "config.worktree",
  "commondir",
  "hooks",
  "info/attributes",
  "objects/info/alternates",
  "worktrees",
];

/** Where sandcastle checks worktrees out, relative to the repo it is given. */
const WORKTREES_PATH = ".sandcastle/worktrees";

/**
 * Creates the agent's clone of repoRoot on first use, then, before every run:
 * rewrites its git config (origin = the host repo's origin), removes hooks,
 * attributes and every worktree of a previous run, fetches origin and points a detached HEAD at
 * origin/<mainBranch>, the base of a batch branch that exists nowhere yet.
 * The clone never checks out files in its own working tree; sandcastle
 * checks the batch branch out in a worktree of the clone. Returns its path.
 */
export function prepareAgentRepo(repoRoot: string, mainBranch: string): string {
  const dir = resolve(repoRoot, AGENT_REPO_PATH);
  const originUrl = hostGit(["remote", "get-url", "origin"], repoRoot);
  const objectFormat = hostGit(["rev-parse", "--show-object-format"], repoRoot);
  if (!existsSync(join(dir, ".git", "HEAD"))) {
    // A half-made clone from an interrupted start is started over.
    rmSync(dir, { recursive: true, force: true });
    // --no-local copies the objects instead of hard-linking them: a
    // hard-linked object file is the host repo's file.
    hostGit(["clone", "--quiet", "--no-local", "--no-checkout", repoRoot, dir], repoRoot);
  }
  const gitDir = join(dir, ".git");
  for (const path of RESET_PATHS) rmSync(join(gitDir, path), { recursive: true, force: true });
  // The worktrees themselves, `.git` pointer files included: the batch branch
  // lives on origin, so nothing in them is lost.
  rmSync(join(dir, WORKTREES_PATH), { recursive: true, force: true });
  writeFileSync(join(gitDir, "config"), agentRepoConfig(originUrl, objectFormat));
  hostGit(["fetch", "--quiet", "--prune", "origin"], dir);
  hostGit(["update-ref", "--no-deref", "HEAD", `refs/remotes/origin/${mainBranch}`], dir);
  return dir;
}
