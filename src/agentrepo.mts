import { execFileSync } from "node:child_process";
import {
  type Dirent,
  existsSync,
  lstatSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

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

/** The clone of run r0; a numbered run has its own under its directory (run-dir.mts) and passes its path. */
export const AGENT_REPO_PATH = ".sandcastle/agent-repo";

/** Config every host git call of the harness runs with; later entries win over the repo's. */
export const HOST_GIT_CONFIG: readonly (readonly [string, string])[] = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["log.showSignature", "false"],
  ["protocol.ext.allow", "never"],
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

const HOST_GIT_TIMEOUT_MS = 10 * 60_000;

function hostGit(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: hostGitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
    // A clone or a fetch of a large repo takes minutes; a stalled one must
    // still end, since this call blocks the whole supervisor.
    timeout: HOST_GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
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
const CONFIG_PATHS = [
  "config",
  "config.worktree",
  "commondir",
  "hooks",
  "info/attributes",
  "objects/info/alternates",
];
const RESET_PATHS = [...CONFIG_PATHS, "worktrees"];

const isLink = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;

/**
 * Removes `relative` under `base`. The container can turn a directory on the
 * way into a link to a host directory; the link itself is removed then, and
 * nothing behind it. rmSync removes a link as the last component, never its
 * target.
 */
function removeInside(base: string, relative: string): void {
  const parts = relative.split("/");
  let path = base;
  for (const part of parts.slice(0, -1)) {
    path = join(path, part);
    if (isLink(path)) {
      rmSync(path, { force: true });
      return;
    }
  }
  rmSync(join(path, parts.at(-1) as string), { recursive: true, force: true });
}

/** Loose objects and packs are only read through, and there are many: their files are not walked. */
const UNWALKED = /^objects\/(?:[0-9a-f]{2}|pack)$/;

/** True when the git dir holds a link (the container can plant one): git would read or write through it. */
function hasLink(gitDir: string, relative = ""): boolean {
  for (const entry of readdirSync(join(gitDir, relative), { withFileTypes: true })) {
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) return true;
    if (entry.isDirectory() && !UNWALKED.test(path) && hasLink(gitDir, path)) return true;
  }
  return false;
}

/** The clone's `.git` is a directory of its own with a HEAD and no link inside. */
function isOwnGitDir(gitDir: string): boolean {
  return (
    lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory() === true &&
    existsSync(join(gitDir, "HEAD")) &&
    !hasLink(gitDir)
  );
}

/** Written aside and renamed in: a rename replaces a link at the name, a write would follow it. */
function writeConfig(gitDir: string, content: string): void {
  const aside = join(gitDir, "config.harness-new");
  rmSync(aside, { recursive: true, force: true });
  writeFileSync(aside, content, { flag: "wx" });
  renameSync(aside, join(gitDir, "config"));
}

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
export function prepareAgentRepo(
  repoRoot: string,
  mainBranch: string,
  agentRepoPath: string = AGENT_REPO_PATH,
): string {
  const dir = resolve(repoRoot, agentRepoPath);
  const originUrl = hostGit(["remote", "get-url", "origin"], repoRoot);
  const objectFormat = hostGit(["rev-parse", "--show-object-format"], repoRoot);
  const gitDir = join(dir, ".git");
  if (!isOwnGitDir(gitDir)) {
    // A half-made clone from an interrupted start is started over, and so
    // is one whose git dir the container replaced or planted a link in.
    rmSync(dir, { recursive: true, force: true });
    // --no-local copies the objects instead of hard-linking them: a
    // hard-linked object file is the host repo's file.
    hostGit(["clone", "--quiet", "--no-local", "--no-checkout", repoRoot, dir], repoRoot);
  }
  for (const path of RESET_PATHS) removeInside(gitDir, path);
  // The worktrees themselves, `.git` pointer files included: the batch branch
  // lives on origin, so nothing in them is lost.
  removeInside(dir, WORKTREES_PATH);
  writeConfig(gitDir, agentRepoConfig(originUrl, objectFormat));
  hostGit(["fetch", "--quiet", "--prune", "origin"], dir);
  hostGit(["update-ref", "--no-deref", "HEAD", `refs/remotes/origin/${mainBranch}`], dir);
  return dir;
}

/**
 * Puts the clone's git config back to what prepareAgentRepo wrote, worktrees
 * kept. Git runs the commands a repo's config names (gpg.program, a remote's
 * uploadpack, an ext:: url), so the supervisor calls this before each of its
 * own git calls in the clone once a container has had it. No clone: nothing.
 * Throws when the clone's `.git` is no longer a git dir of its own, or holds a link.
 */
export function scrubAgentRepo(repoRoot: string, agentRepoPath: string = AGENT_REPO_PATH): void {
  const dir = resolve(repoRoot, agentRepoPath);
  const gitDir = join(dir, ".git");
  if (!existsSync(dir)) return;
  // A git dir that is a link or a file names another git dir, one without
  // HEAD sends git to the repo above, and a link inside it takes git's reads
  // and writes elsewhere: none of them is the clone to run git in.
  if (!isOwnGitDir(gitDir))
    throw new Error(
      `${dir} is not the agent's clone any more (its .git is not a git dir of its own)`,
    );
  const originUrl = hostGit(["remote", "get-url", "origin"], repoRoot);
  const objectFormat = hostGit(["rev-parse", "--show-object-format"], repoRoot);
  for (const path of CONFIG_PATHS) removeInside(gitDir, path);
  const admin = join(gitDir, "worktrees");
  if (isLink(admin)) rmSync(admin, { force: true });
  else if (existsSync(admin))
    for (const name of readdirSync(admin)) removeInside(admin, `${name}/config.worktree`);
  writeConfig(gitDir, agentRepoConfig(originUrl, objectFormat));
}

/** Characters HFS+ ignores in a name: `.g‌it` is `.git` there. */
const HFS_IGNORED = /[‌-‏‪-‮⁪-⁯﻿]/g;

/** A name git may take for a git dir on some file system: `.git` in any case, its NTFS short name. */
export function isDotGit(name: string): boolean {
  const plain = name.replace(HFS_IGNORED, "").toLowerCase();
  return plain === ".git" || plain === "git~1";
}

/** Entries of a tree looked at for a nested git dir before giving up. */
export const MAX_WALK = 2_000_000;

/**
 * Whether the clone may hold work that is nowhere else: a worktree, or a
 * commit on a branch that origin lacks. Throws when the clone is not one to
 * run git in (scrubAgentRepo).
 */
export function mayHoldWork(repoRoot: string, agentRepoPath: string = AGENT_REPO_PATH): boolean {
  const dir = resolve(repoRoot, agentRepoPath);
  const worktrees = join(dir, WORKTREES_PATH);
  if (existsSync(worktrees) && readdirSync(worktrees).length > 0) return true;
  if (!isThere(join(dir, ".git"))) return false;
  scrubAgentRepo(repoRoot, agentRepoPath);
  return hostGit(["rev-list", "--max-count=1", "--branches", "--not", "--remotes"], dir) !== "";
}

/** A link counts, whatever it points at. */
const isThere = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/**
 * Makes the clone safe for a person to run git in, files and commits kept:
 * scrubAgentRepo, no worktree records or index of the agent's (a worktree's
 * admin dir names the git dir its config comes from, and git runs git in every
 * submodule an index names), and every other git dir in it renamed. A git dir
 * of the clone's that cannot be put back is renamed too. Returns what a person
 * has to know of it; throws when that rename fails.
 */
export function disarmAgentRepo(
  repoRoot: string,
  agentRepoPath: string = AGENT_REPO_PATH,
  maxEntries = MAX_WALK,
): string[] {
  const dir = resolve(repoRoot, agentRepoPath);
  const notes: string[] = [];
  try {
    scrubAgentRepo(repoRoot, agentRepoPath);
    for (const path of ["worktrees", "index"]) removeInside(join(dir, ".git"), path);
  } catch (e) {
    if (isThere(join(dir, ".git")))
      notes.push(`its git dir is now ${putAside(dir, ".git")} (${(e as Error).message})`);
  }
  const missed = putNestedAside(dir, maxEntries);
  if (missed.length > 0) {
    const more = missed.length > 5 ? "; ..." : "";
    notes.push(
      `repos nested in it may still have the agent's git config (${missed.slice(0, 5).join("; ")}${more})`,
    );
  }
  return notes;
}

/** Renames the entry itself, a link not followed, to a name git does not look for. Returns the name. */
function putAside(dir: string, name: string): string {
  let aside = ".git.agent";
  for (let n = 2; isThere(join(dir, aside)); n++) aside = `.git.agent-${n}`;
  renameSync(join(dir, name), join(dir, aside));
  return aside;
}

/** Puts every git dir below the clone's own aside, links not followed. Returns what was not done, and why. */
function putNestedAside(root: string, maxEntries: number): string[] {
  const missed: string[] = [];
  let seen = 0;
  // Grows while it is read: the folders found on the way.
  const dirs = [""];
  for (const dir of dirs) {
    const entries = readFolder(root, dir, missed);
    seen += entries.length;
    const nested = entries.filter(({ name }) => isDotGit(name));
    for (const { name } of nested) tryAside(root, join(dir, name), missed);
    if (seen > maxEntries)
      return [...missed, `more than ${maxEntries} entries, the rest was not looked through`];
    const folders = entries.filter((entry) => entry.isDirectory() && !isDotGit(entry.name));
    for (const { name } of folders) dirs.push(join(dir, name));
  }
  return missed;
}

function readFolder(root: string, dir: string, missed: string[]): Dirent[] {
  try {
    return readdirSync(join(root, dir), { withFileTypes: true });
  } catch (e) {
    missed.push((e as Error).message);
    return [];
  }
}

function tryAside(root: string, path: string, missed: string[]): void {
  // The clone's own, which was put back.
  if (path === ".git") return;
  try {
    putAside(join(root, dirname(path)), basename(path));
  } catch (e) {
    missed.push((e as Error).message);
  }
}
