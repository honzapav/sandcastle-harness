import { execFileSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { hostGitEnv } from "./agentrepo.mts";
import {
  type AsyncDockerExec,
  containersMounting,
  dockerExec,
  networkContainers,
} from "./cleanup.mts";
import { batchOwnCommits } from "./own-commits.mts";
import type { WipResult } from "./run-result.mts";

// A run that is stopped (`stop --run <id> --json`) leaves no work behind on
// the machine: what the agent had not pushed goes to origin as one commit.
//
// In docker mode the clone, its git dir included, was writable from the
// agent's container, and git runs what a git dir's config names (filters,
// fsmonitor, hooks, an ssh or credential command, another url for the
// remote). So:
//
// - Nothing of the clone is read while a container of the run still runs
//   (confirmAgentStopped). No other one ever mounts the clone, and the next
//   agent call starts only after the push, so what is checked is what is read.
// - The clone is read only as the host made it: a directory below the host's
//   repo, with `.git` and what is read in it directories of its own, no link
//   on the way (refuseOddClone). Anything else could show git a repo of the
//   host's as the agent's, and its commits would go to GitHub.
// - Git never runs with a git dir the agent could write: not the clone's,
//   and not one nested in the worktree (a submodule, a repo the agent made,
//   a `.git` file pointing anywhere). The host lists the worktree itself and
//   gives git the names of the files; a folder with a git dir in it is not
//   among them. The commit is built in a git dir of the host's own, made
//   empty for this one push; the worktree's files are only the work tree.
// - Every git call gets an environment built here from a short list. The
//   calls that read the worktree have no credential in it; only the calls
//   that talk to origin do.
// - The commit goes to the URL of the host repo's origin, given as a URL.
// - Where the worktree was checked out is read from the clone as plain
//   files. Only when that commit is still origin's tip does the work go to
//   the branch itself; otherwise it goes to a branch of its own
//   (`sandcastle-wip/<run>/<slot>/<branch>`), so nothing anybody pushed is undone.
// - Commits of the clone that origin lacks are taken over only for a run's
//   separate branch (`separateRef`), as objects: a git dir of the host's own
//   reads the clone's object files, and git checks each commit, tree and file
//   it fetches from there.

const GIT_TIMEOUT_MS = 120_000;

/** Who the commit is by: the harness, not the operator of the machine. */
export const HARNESS_IDENTITY = {
  name: "Sandcastle harness",
  email: "sandcastle-harness@users.noreply.github.com",
};
const IDENTITY = {
  GIT_AUTHOR_NAME: HARNESS_IDENTITY.name,
  GIT_AUTHOR_EMAIL: HARNESS_IDENTITY.email,
  GIT_COMMITTER_NAME: HARNESS_IDENTITY.name,
  GIT_COMMITTER_EMAIL: HARNESS_IDENTITY.email,
};

/** Config of every git call made with the git dir of the push. */
const PUSH_GIT_CONFIG = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.attributesFile=/dev/null",
  "core.excludesFile=/dev/null",
  "core.symlinks=true",
  "protocol.ext.allow=never",
  "gc.auto=0",
  "maintenance.auto=false",
  "submodule.recurse=false",
  "diff.ignoreSubmodules=all",
  "fetch.recurseSubmodules=false",
  "push.recurseSubmodules=no",
];

/** Only where origin is talked to: gh serves the token of the environment. */
const CREDENTIAL_CONFIG = ["credential.helper=", "credential.helper=!gh auth git-credential"];

/** What a git call that reads the worktree may see of the supervisor's environment. */
const LOCAL_ENV = ["PATH", "TMPDIR", "LANG"];
/** What a call to origin needs on top: the credential and the way to the network. */
const REMOTE_ENV = [
  "HOME",
  "USER",
  "LOGNAME",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_HOST",
  "GH_CONFIG_DIR",
  "XDG_CONFIG_HOME",
  "SSH_AUTH_SOCK",
  "GIT_SSH_COMMAND",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
];

const pick = (env: NodeJS.ProcessEnv, names: string[]): NodeJS.ProcessEnv =>
  Object.fromEntries(names.filter((name) => env[name] !== undefined).map((n) => [n, env[n]]));

/** Where the Sandcastle library checks `branch` out, in the repo it is given. */
export function worktreeOf(repo: string, branch: string): string {
  return join(repo, ".sandcastle", "worktrees", branch.replace(/\//g, "-"));
}

/** The subject of the commit that holds a stopped run's unfinished work. */
export function wipMessage(commitPrefix: string, runId: string): string {
  return `${commitPrefix}: work in progress, run ${runId} stopped`;
}

/** The subject of the commit that keeps what a run left uncommitted when it ended. */
export function leftWorkMessage(commitPrefix: string, runId: string): string {
  return `${commitPrefix}: uncommitted work run ${runId} left, not through the gate`;
}

/**
 * What a backup branch was made for, as a trailer of its last commit: the
 * account limit, any other end of a run, or the clone being made anew between
 * two agent calls. For the reader; whoever can push can write it, so nothing
 * about the gate, a review or a PR follows from it.
 */
export type BackupKind = "account-limit" | "run-end" | "interrupted-call";
export const BACKUP_TRAILER = "Sandcastle-Backup";
/** The trailer's value on a backup whose work a later run had: it is not laid back again (backups.mts). */
export const TAKEN_OVER = "taken-over";
/** An older backup whose work this one holds too: the run had it restored. */
export const RESTORED_TRAILER = "Sandcastle-Restored";

/** The run's clone, by the paths a container may mount it by. */
export function cloneDirs(clone: string): string[] {
  try {
    return [...new Set([clone, realpathSync(clone)])];
  } catch {
    return [clone];
  }
}

/** The branch on origin that takes a run's unfinished work when it cannot go to `branch` itself. */
export function wipRef(runId: string, branch: string, slot = 1): string {
  return `sandcastle-wip/${runId}/${slot}/${branch}`;
}

export interface WipLimits {
  /** Changed and new files in the commit. */
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

/** More than a stopped agent leaves; a clone that holds more is kept from origin. */
const WIP_LIMITS: WipLimits = {
  maxFiles: 5_000,
  maxFileBytes: 50 * 1024 * 1024,
  maxTotalBytes: 200 * 1024 * 1024,
};

/** Entries of a worktree looked at for a nested git dir before giving up. */
const MAX_WALK = 2_000_000;

export interface WipOptions {
  /** The repo the agent's worktree belongs to: the run's clone (docker) or the host repo. */
  repo: string;
  /** The host's own repo: its origin is where the commit goes, its objects are read. */
  hostRepo: string;
  branch: string;
  /** The branch `branch` was made from. */
  baseBranch: string;
  runId: string;
  message: string;
  /**
   * Docker mode: stops what can write the clone and says why that could not
   * be confirmed, or nothing when it is. Without it nothing is pushed.
   */
  agentStopped?: () => Promise<string | undefined>;
  /** Host mode: no container wrote the worktree; its branch and index are moved to the pushed commit. */
  trustedWorktree?: boolean;
  /**
   * Only to the run's separate branch (`sandcastle-wip/...`), never to
   * `branch`: what the worktree holds uncommitted, not passed by the gate,
   * and the batch's own commits that `branch` on origin lacks, kept so they
   * are not lost with the machine. Nothing when there is neither.
   */
  separateRef?: boolean;
  /**
   * With `separateRef`: why the backup is made. The branch then always ends
   * with a commit of the harness that says so (BACKUP_TRAILER), an empty one
   * when nothing was uncommitted.
   */
  backup?: BackupKind;
  /** With `backup`: the older backups the run had restored into this work. */
  restored?: string[];
  /**
   * Called with the reason when commits of the clone stay unsaved for what
   * they or the clone hold, not because origin could not be reached.
   */
  onCommitsLost?: (reason: string) => void;
  /** Called with the branch and commit once origin has them. */
  onPushed?: (ref: string, sha: string) => void;
  limits?: Partial<WipLimits>;
  env?: NodeJS.ProcessEnv;
  /** For tests: called between the commit and the push. */
  beforePush?: () => void;
}

const firstLine = (e: unknown): string =>
  String((e as { stderr?: unknown }).stderr || (e as Error).message)
    .trim()
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(0, 3)
    .join(" ");

const isDir = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/**
 * The worktree as a directory of its own inside the repo, why it is not one,
 * or nothing: the library removes a clean worktree when an agent call ends.
 */
function ownWorktree(
  repo: string,
  branch: string,
): { path: string } | { reason: string } | undefined {
  const path = worktreeOf(repo, branch);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isDirectory())
    return { reason: `the worktree of ${branch} is not a directory of its own (${path})` };
  const real = realpathSync(path);
  if (!real.startsWith(realpathSync(repo) + sep))
    return { reason: `the worktree of ${branch} is not a directory of its own (${path})` };
  return { path: real };
}

/** Directories of a clone that are read; each is there or not, never a link or a file. */
const READ_DIRS = [
  ".sandcastle",
  ".sandcastle/worktrees",
  ".git/refs",
  ".git/refs/heads",
  ".git/worktrees",
];

/**
 * Throws unless the clone is as the host made it. A `.git` that is a link or
 * a file, a link anywhere on the way to the clone, its refs or its objects,
 * and an alternates file all lead to another repo.
 */
function refuseOddClone(o: WipOptions): void {
  const root = realpathSync(o.hostRepo);
  const below = relative(resolve(o.hostRepo), resolve(o.repo)).split(sep);
  if (below[0] === "" || below[0] === "..")
    throw new WipRefused(`the run's clone ${o.repo} is not a directory inside the host's repo`);
  let path = root;
  for (const part of below) {
    path = join(path, part);
    refuseOddDir(path);
  }
  for (const dir of [".git", ".git/objects"]) refuseOddDir(join(path, dir));
  for (const dir of READ_DIRS)
    if (lstatSync(join(path, dir), { throwIfNoEntry: false })) refuseOddDir(join(path, dir));
  refuseOddObjects(join(path, ".git", "objects"));
}

function refuseOddDir(path: string): void {
  if (!isDir(path) || realpathSync(path) !== path)
    throw new CommitsLost(`the run's clone is not as the host made it (${path}); it was not read`);
}

/** Regular files only: git follows a link or an alternates file out of the clone. */
function refuseOddObjects(objects: string): void {
  const dirs = [objects];
  while (dirs.length > 0) {
    const dir = dirs.pop() as string;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) dirs.push(path);
      else if (!entry.isFile() || /^(?:http-)?alternates$/i.test(entry.name))
        throw new CommitsLost(
          `the objects of the run's clone lead elsewhere (${path}); it was not read`,
        );
    }
  }
}

// ---- The clone's refs, read as plain files: git is never run in the clone. ----

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REF_RE = /^refs\/heads\/[A-Za-z0-9._/-]+$/;

/** A small regular file inside `root`, or nothing. */
function plainFile(root: string, path: string, maxBytes = 64 * 1024 * 1024): string | undefined {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > maxBytes) return undefined;
    if (!realpathSync(path).startsWith(realpathSync(root) + sep)) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** The commit a branch of the clone names; "absent" when the clone has no such branch. */
function cloneRef(gitDir: string, ref: string): string | "absent" | undefined {
  if (!REF_RE.test(ref) || ref.includes("..") || !isDir(gitDir)) return undefined;
  const loose = join(gitDir, ref);
  if (lstatSync(loose, { throwIfNoEntry: false })) {
    const sha = plainFile(gitDir, loose, 256)?.trim();
    return sha !== undefined && SHA_RE.test(sha) ? sha : undefined;
  }
  const packedPath = join(gitDir, "packed-refs");
  if (!lstatSync(packedPath, { throwIfNoEntry: false })) return "absent";
  const packed = plainFile(gitDir, packedPath);
  if (packed === undefined) return undefined;
  for (const line of packed.split("\n")) {
    const [sha, name] = line.split(" ");
    if (name === ref) return sha !== undefined && SHA_RE.test(sha) ? sha : undefined;
  }
  return "absent";
}

/** The commit a branch of the clone is at, read without git: "absent" when there is none, nothing when it cannot be read. */
export const cloneBranch = (repo: string, branch: string): string | "absent" | undefined =>
  cloneRef(join(repo, ".git"), `refs/heads/${branch}`);

/** The commit the worktree is checked out at, from its admin dir in the clone. */
function worktreeHead(repo: string, worktree: string): string | undefined {
  const gitDir = join(repo, ".git");
  const pointer = plainFile(worktree, join(worktree, ".git"), 4096);
  const admin = pointer?.match(/^gitdir: (.+)\n?$/)?.[1];
  if (admin === undefined || !isDir(admin) || !isDir(join(gitDir, "worktrees"))) return undefined;
  const head = plainFile(join(gitDir, "worktrees"), join(admin, "HEAD"), 256)?.trim();
  if (head === undefined) return undefined;
  if (SHA_RE.test(head)) return head;
  const ref = head.match(/^ref: (.+)$/)?.[1];
  const sha = ref === undefined ? undefined : cloneRef(gitDir, ref);
  return sha === "absent" ? undefined : sha;
}

// ---- Nested git dirs. ----

/** Characters HFS+ ignores in a name: `.g‌it` is `.git` there. */
const HFS_IGNORED = /[‌-‏‪-‮⁪-⁯﻿]/g;

/** A name git may take for a git dir on some file system: `.git` in any case, its NTFS short name. */
function isDotGit(name: string): boolean {
  const plain = name.replace(HFS_IGNORED, "").toLowerCase();
  return plain === ".git" || plain === "git~1";
}

/** What the worktree holds, by the host's own walk. */
interface Listing {
  /** Files and links git does not ignore, tracked or not. */
  files: string[];
  /** Entries that are, or may be read as, a git dir: named `.git`, a file or a directory. */
  nested: string[];
}

/**
 * Lists the worktree without git walking it: git would look into a nested git
 * dir on its way, also into one in an ignored folder. Git is only asked, one
 * level at a time, which of the names it ignores; an ignored folder is not
 * looked into. A folder with a git dir in it is left out as a whole and links
 * are not followed. Undefined when there is too much to look through.
 */
function listWorktree(g: PushGit, root: string): Listing | undefined {
  const listing: Listing = { files: [], nested: [] };
  let dirs = [""];
  let seen = 0;
  while (dirs.length > 0) {
    const level = dirs
      .map((dir) => readLevel(root, dir))
      .filter((dir) => !noteNested(dir, listing));
    const entries = level.flatMap((dir) => dir.entries);
    seen += entries.length;
    if (seen > MAX_WALK) return undefined;
    const ignored = ignoredOf(
      g,
      root,
      entries.map(({ path }) => path),
    );
    const kept = entries.filter(({ path }) => !ignored.has(path));
    for (const { path, isFile } of kept) if (isFile) listing.files.push(path);
    dirs = kept.filter(({ isDir }) => isDir).map(({ path }) => path);
  }
  return listing;
}

interface Level {
  gitDir: string | undefined;
  entries: { path: string; isDir: boolean; isFile: boolean }[];
}

function readLevel(root: string, dir: string): Level {
  const below = (name: string): string => (dir === "" ? name : `${dir}/${name}`);
  const entries = readdirSync(join(root, dir), { withFileTypes: true });
  // The worktree's own pointer to its admin dir; git is given GIT_DIR and never reads it.
  const gitDir = dir === "" ? undefined : entries.find(({ name }) => isDotGit(name));
  return {
    gitDir: gitDir && below(gitDir.name),
    entries: entries
      .filter(({ name }) => !isDotGit(name))
      .map((entry) => ({
        path: below(entry.name),
        isDir: entry.isDirectory(),
        isFile: entry.isFile() || entry.isSymbolicLink(),
      })),
  };
}

function noteNested({ gitDir }: Level, { nested }: Listing): boolean {
  if (gitDir !== undefined) nested.push(gitDir);
  return gitDir !== undefined;
}

/** Which of the paths git ignores. A tracked path, or a folder that holds one, is not. */
function ignoredOf(g: PushGit, worktree: string, paths: string[]): Set<string> {
  if (paths.length === 0) return new Set();
  try {
    return new Set(namesOf(g.inTree(worktree, ["check-ignore", "-z", "--stdin"], nameList(paths))));
  } catch (e) {
    // 1: none of them.
    if ((e as { status?: number }).status === 1) return new Set();
    throw e;
  }
}

const namesOf = (listed: string): string[] => listed.split("\0").filter((name) => name !== "");
const nameList = (names: string[]): string => names.map((name) => `${name}\0`).join("");

// ---- The agent's containers. ----

const dockerCli = dockerExec(60_000);

const CONTAINER_ID_RE = /^[0-9a-f]{64}$/;
const noSuch = (e: unknown, what: string): boolean =>
  new RegExp(`no such (${what}|object)`, "i").test(
    String((e as { stderr?: unknown }).stderr ?? ""),
  );

export interface AgentContainers {
  /** The run's clone, as the paths a container may mount it by. */
  dirs: string[];
  /** Container ids on the run's record (resources.json). */
  recorded: string[];
  /** The run's own Docker network, when it has one (egress on). */
  network?: string;
}

/**
 * Stops every container that may write the run's clone: the ones on the
 * run's record, the ones on its network and the ones that mount the clone.
 * Returns nothing when each of them is seen, by its id, not running or
 * gone; otherwise the reason. A listing that matches nothing confirms
 * nothing unless the run's own network says nobody is on it: with no
 * record, no network and no match the agent's container may simply not
 * have been found.
 */
export async function confirmAgentStopped(
  o: AgentContainers,
  exec: AsyncDockerExec = dockerCli,
): Promise<string | undefined> {
  try {
    const ids = new Set(o.recorded.filter((id) => CONTAINER_ID_RE.test(id)));
    const networkSeen = await addNetworkContainers(o.network, ids, exec);
    for (const id of await containersMounting(o.dirs, exec)) ids.add(id);
    if (ids.size === 0 && !networkSeen)
      return "no container of the run is on record and none was found, so the agent's container cannot be told from one that was missed";
    for (const id of ids) {
      const still = await stopContainer(id, exec);
      if (still !== undefined) return still;
    }
    return undefined;
  } catch (e) {
    return `docker could not be asked: ${firstLine(e)}`;
  }
}

/** Adds the containers on the run's network to `ids`; false when the run has no network (none, or gone). */
async function addNetworkContainers(
  network: string | undefined,
  ids: Set<string>,
  exec: AsyncDockerExec,
): Promise<boolean> {
  if (network === undefined) return false;
  try {
    for (const id of await networkContainers(network, exec)) ids.add(id);
    return true;
  } catch (e) {
    if (!noSuch(e, "network")) throw e;
    return false;
  }
}

/** Whether the container runs; undefined: no such container. */
async function containerRunning(id: string, exec: AsyncDockerExec): Promise<boolean | undefined> {
  try {
    const out = await exec(["container", "inspect", "--format", "{{.State.Running}}", id]);
    return out.trim() !== "false";
  } catch (e) {
    if (noSuch(e, "container")) return undefined;
    throw e;
  }
}

/** Stops a running container; the reason when it still runs afterwards. */
async function stopContainer(id: string, exec: AsyncDockerExec): Promise<string | undefined> {
  if (!(await containerRunning(id, exec))) return undefined;
  await exec(["stop", "--time", "10", id]);
  return (await containerRunning(id, exec))
    ? `container ${id.slice(0, 12)} is still running`
    : undefined;
}

// ---- The push. ----

/** Ends a push with this reason; pushWip turns it into its result. */
class WipRefused extends Error {}

/** What the clone holds keeps its commits from being saved: no other try will do better. */
class CommitsLost extends WipRefused {}

/** The worktree's files cannot be taken; the commits may be. */
class FilesRefused extends WipRefused {}

/** Ends a push that has nothing to push. */
class NothingToPush extends Error {
  readonly leftOut: string | null;
  constructor(leftOut: string | null = null) {
    super("nothing to push");
    this.leftOut = leftOut;
  }
}

/** The git calls of one push, each with its own environment (see the top of this file). */
export interface PushGit {
  /** git with arguments, in `cwd`, with exactly `env`. */
  exec(args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string): string;
  /** The host's own repo, with the config the operator gave it. */
  host(...args: string[]): string;
  /** The push's own git dir, no credential. */
  git(...args: string[]): string;
  /** The push's git dir with the worktree as work tree, no credential. */
  inTree(worktree: string, args: string[], input?: string): string;
  /** A call to origin: never with a work tree. */
  remote(...args: string[]): string;
  hostEnv: NodeJS.ProcessEnv;
  gitDir: string;
  url: string;
  /** An empty git dir next to the push's own that reads the objects in `dirs` too. */
  reader(dirs: string[]): string;
}

/** Whether the push's git dir has the commit (its own objects or the host's). */
function have(g: PushGit, sha: string): boolean {
  try {
    g.git("cat-file", "-e", `${sha}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

function hostCommit(g: PushGit, rev: string): string | undefined {
  try {
    return g.host("rev-parse", "--verify", "--quiet", `${rev}^{commit}`);
  } catch {
    return undefined;
  }
}

const runGit = (args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string): string =>
  execFileSync("git", args, {
    cwd,
    env,
    input,
    encoding: "utf8",
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: 256 * 1024 * 1024,
  });

const configured = (entries: string[]): string[] => entries.flatMap((entry) => ["-c", entry]);

/** The environment of the calls that read the worktree: no credential. */
function localGitEnv(from: NodeJS.ProcessEnv, temp: string): NodeJS.ProcessEnv {
  return {
    ...pick(from, LOCAL_ENV),
    ...IDENTITY,
    HOME: join(temp, "home"),
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_DIR: join(temp, "git"),
    GIT_INDEX_FILE: join(temp, "index"),
  };
}

/** Makes the push's empty git dir in `temp`, with the host repo's objects as alternates. */
export function pushGit(o: Pick<WipOptions, "env" | "hostRepo">, temp: string): PushGit {
  const from = o.env ?? process.env;
  const hostEnv = hostGitEnv({ ...pick(from, [...LOCAL_ENV, "HOME"]), GIT_TERMINAL_PROMPT: "0" });
  const host = (...args: string[]): string => runGit(args, o.hostRepo, hostEnv).trim();
  const url = host("remote", "get-url", "origin");
  const format = host("rev-parse", "--show-object-format");
  const hostObjects = realpathSync(
    host("rev-parse", "--path-format=absolute", "--git-path", "objects"),
  );
  const gitDir = join(temp, "git");
  mkdirSync(join(temp, "home"));
  const localEnv = localGitEnv(from, temp);
  const remoteEnv: NodeJS.ProcessEnv = { ...localEnv, ...pick(from, REMOTE_ENV) };
  const emptyGitDir = (dir: string, alternates: string[]): string => {
    runGit(
      ["init", "--quiet", "--bare", `--object-format=${format}`, "--initial-branch=wip", dir],
      temp,
      localEnv,
    );
    mkdirSync(join(dir, "objects", "info"), { recursive: true });
    writeFileSync(join(dir, "objects", "info", "alternates"), `${alternates.join("\n")}\n`);
    return dir;
  };
  emptyGitDir(gitDir, [hostObjects]);
  return {
    exec: runGit,
    host,
    git: (...args) => runGit([...configured(PUSH_GIT_CONFIG), ...args], temp, localEnv).trim(),
    inTree: (worktree, args, input) =>
      runGit(
        [...configured(PUSH_GIT_CONFIG), `--work-tree=${worktree}`, ...args],
        worktree,
        localEnv,
        input,
      ),
    remote: (...args) =>
      runGit(
        [...configured([...PUSH_GIT_CONFIG, ...CREDENTIAL_CONFIG]), ...args],
        temp,
        remoteEnv,
      ).trim(),
    hostEnv,
    gitDir,
    url,
    reader: (dirs) =>
      emptyGitDir(join(temp, "reader"), [hostObjects, join(gitDir, "objects"), ...dirs]),
  };
}

/** Why the agent's container is not known to be stopped, or nothing. Before anything of the clone is looked at. */
async function agentNotStopped(o: WipOptions): Promise<string | undefined> {
  if (o.trustedWorktree === true) return undefined;
  if (!o.agentStopped) return "nothing can confirm that it is stopped";
  try {
    return await o.agentStopped();
  } catch (e) {
    return firstLine(e);
  }
}

/** Origin's tip of the branch, undefined when origin has no such branch. */
export function originTip(g: PushGit, ref: string): string | undefined {
  try {
    return g.remote("ls-remote", g.url, ref).split(/\s+/)[0] || undefined;
  } catch (e) {
    throw new WipRefused(`origin could not be read: ${firstLine(e)}`);
  }
}

/**
 * Where the work stands on: the local branch (host mode), or the commit the
 * worktree was checked out at, read from the clone as plain files.
 */
function workBase(
  g: PushGit,
  o: WipOptions,
  worktree: string | undefined,
  tip: string | undefined,
): string | undefined {
  const ref = `refs/heads/${o.branch}`;
  if (o.trustedWorktree === true) {
    const base = hostCommit(g, ref);
    if (base === undefined) throw new WipRefused(`the repo has no local branch ${o.branch}`);
    return base;
  }
  if (worktree) return worktreeHead(o.repo, worktree);
  const local = cloneRef(join(o.repo, ".git"), ref);
  if (local === "absent" || (local !== undefined && local === tip)) throw new NothingToPush();
  throw new FilesRefused(
    `the run has no worktree of ${o.branch} and its clone has commits origin lacks`,
  );
}

// ---- Commits origin lacks (separateRef). ----

/** Commits of the batch's own that origin's branch lacks, and why they could not be taken over. */
interface Unpushed {
  count: number;
  unread?: string;
}

/** Where a run's left work stands on: like workBase, but commits without a worktree are kept too. */
function leftBase(
  g: PushGit,
  o: WipOptions,
  worktree: string | undefined,
  tip: string | undefined,
): string | undefined {
  if (o.trustedWorktree === true || worktree) return workBase(g, o, worktree, tip);
  const local = cloneBranch(o.repo, o.branch);
  if (local === "absent" || (local !== undefined && local === tip)) throw new NothingToPush();
  if (local === undefined)
    throw new CommitsLost(`branch ${o.branch} of the run's clone could not be read`);
  return local;
}

/** Brings the left commits into the push's git dir and counts the batch's own among them. */
function takeUnpushed(
  g: PushGit,
  o: WipOptions,
  worktree: string | undefined,
  base: string | undefined,
  tip: string | undefined,
): Unpushed {
  if (base === undefined || base === tip) return { count: 0 };
  fetchOriginTips(g, o, tip);
  try {
    if (!have(g, base)) adoptFromClone(g, o, base);
  } catch (e) {
    const unread = `commits of the run's clone could not be read: ${firstLine(e)}`;
    // The files of a worktree are kept all the same, on top of what origin has.
    if (!worktree) throw new CommitsLost(unread);
    o.onCommitsLost?.(unread);
    return { count: 0, unread };
  }
  const not = [`^refs/remotes/origin/${o.baseBranch}`, ...(tip === undefined ? [] : [`^${tip}`])];
  // The path leaves out commits that change no file (`open batch`).
  const listed = g.git("rev-list", "--full-history", base, ...not, "--", ".");
  const shas = listed.split("\n").filter((sha) => sha !== "");
  return { count: batchOwnCommits((args) => g.git(...args), shas, o.baseBranch).length };
}

/** What origin has of the branch and of its base branch, so that only what it lacks is counted. */
function fetchOriginTips(g: PushGit, o: WipOptions, tip: string | undefined): void {
  const refs = [`+refs/heads/${o.baseBranch}:refs/remotes/origin/${o.baseBranch}`];
  if (tip !== undefined) refs.push(`+refs/heads/${o.branch}:refs/wip/origin`);
  try {
    g.remote("fetch", "--quiet", "--no-tags", g.url, ...refs);
  } catch (e) {
    throw new WipRefused(`origin could not be read: ${firstLine(e)}`);
  }
}

/**
 * Fetches `sha` from the clone's object files. Git runs only with git dirs
 * the host made; it reads the object files, whose content it checks against
 * their names and for well-formedness.
 */
function adoptFromClone(g: PushGit, o: WipOptions, sha: string): void {
  const reader = g.reader([join(realpathSync(o.repo), ".git", "objects")]);
  const read = (...args: string[]): string => g.git(`--git-dir=${reader}`, ...args);
  const known = g
    .git("for-each-ref", "--format=^%(objectname)", "refs/remotes/origin", "refs/wip")
    .split("\n")
    .filter((ref) => ref !== "");
  const size = Number(read("rev-list", "--objects", "--disk-usage", sha, ...known));
  const limit = o.limits?.maxTotalBytes ?? WIP_LIMITS.maxTotalBytes;
  if (!(size <= limit)) throw new Error(`they are ${size} bytes, more than the ${limit} allowed`);
  read("update-ref", "refs/heads/left", sha);
  const checked = ["-c", "fetch.fsckObjects=true", "-c", "fetch.unpackLimit=1"];
  g.git(...checked, "fetch", "--quiet", "--no-tags", reader, "+refs/heads/left:refs/wip/left");
}

interface Parent {
  parent: string | undefined;
  onBranch: boolean;
}

/** Host mode: the local branch is the parent; the branch itself when origin's tip is in it. */
function trustedParent(g: PushGit, base: string, tip: string | undefined): Parent {
  // A branch origin does not have (any more: deleted once its PR was merged) is not made again.
  if (tip === undefined) return { parent: base, onBranch: false };
  if (!have(g, tip)) return { parent: base, onBranch: false };
  try {
    g.git("merge-base", "--is-ancestor", tip, base);
    return { parent: base, onBranch: true };
  } catch {
    // Origin's branch has what the local one lacks.
    return { parent: base, onBranch: false };
  }
}

/** The branch itself only when nothing anybody pushed can be undone by it. */
function chooseParent(
  g: PushGit,
  o: WipOptions,
  base: string | undefined,
  tip: string | undefined,
): Parent {
  if (o.trustedWorktree === true) return trustedParent(g, base as string, tip);
  if (base !== undefined && base === tip) {
    // What the agent itself pushed may be news to the host's repo.
    if (!have(g, tip)) fetchOriginBranch(g, o.branch);
    return { parent: tip, onBranch: true };
  }
  const known = base !== undefined && have(g, base);
  if (known) return { parent: base, onBranch: false };
  if (tip !== undefined && have(g, tip)) return { parent: tip, onBranch: false };
  return { parent: hostCommit(g, `refs/remotes/origin/${o.baseBranch}`), onBranch: false };
}

function fetchOriginBranch(g: PushGit, branch: string): void {
  try {
    g.remote("fetch", "--quiet", "--no-tags", g.url, `+refs/heads/${branch}:refs/wip/origin`);
  } catch (e) {
    throw new WipRefused(`origin could not be read: ${firstLine(e)}`);
  }
}

type Gitlink = { path: string; sha: string };

/** The submodule paths of `parent`, and the rest of its tree read into the push's index. */
function readParent(g: PushGit, worktree: string, parent: string | undefined): Gitlink[] {
  if (parent === undefined) {
    g.inTree(worktree, ["read-tree", "--empty"]);
    return [];
  }
  const gitlinks: Gitlink[] = [];
  for (const entry of g.git("ls-tree", "-r", "-z", parent).split("\0")) {
    const m = /^160000 commit ([0-9a-f]+)\t(.+)$/s.exec(entry);
    if (m) gitlinks.push({ sha: m[1] as string, path: m[2] as string });
  }
  g.inTree(worktree, ["read-tree", parent]);
  // Git compares a gitlink in the index with the git dir at its path.
  updateIndex(
    g,
    worktree,
    ["--force-remove"],
    gitlinks.map((link) => link.path),
  );
  return gitlinks;
}

/**
 * Submodule paths of the branch stay what they are. Says which of them hold
 * something that was left out.
 */
function keepGitlinks(g: PushGit, worktree: string, gitlinks: Gitlink[]): string | null {
  for (const link of gitlinks)
    g.inTree(worktree, ["update-index", "--add", "--cacheinfo", `160000,${link.sha},${link.path}`]);
  const filled = gitlinks
    .map((link) => link.path)
    .filter((path) => holdsSomething(join(worktree, path)));
  return filled.length > 0
    ? `left out, as submodule paths of the branch: ${filled.join(", ")}`
    : null;
}

function holdsSomething(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return false;
  return !stat.isDirectory() || readdirSync(path).length > 0;
}

interface Made {
  commit: string | undefined;
  leftOut: string | null;
}

/** The files a commit of the worktree takes, and what it cannot take. */
interface Changes {
  /** To add as they are on disk. */
  add: string[];
  /** Tracked, and no file on disk any more. */
  gone: string[];
  leftOut: string[];
}

/** What changed in the worktree against the push's index. Git is asked about the tracked files alone. */
function changesOf(g: PushGit, o: WipOptions, worktree: string, gitlinks: Gitlink[]): Changes {
  const listing = listWorktree(g, worktree);
  if (!listing)
    throw new FilesRefused(
      `the worktree of ${o.branch} has more than ${MAX_WALK} entries and was not looked through for nested git dirs`,
    );
  // A nested git dir, or a submodule path, and everything beside or below it.
  const closed = [...listing.nested.map((path) => dirname(path)), ...gitlinks.map((l) => l.path)];
  const open = (path: string): boolean =>
    !closed.some((dir) => path === dir || path.startsWith(`${dir}/`));
  const files = new Set(listing.files);
  const tracked = new Set(namesOf(g.inTree(worktree, ["ls-files", "-z", "--cached"])));
  const modified = new Set(namesOf(g.inTree(worktree, ["ls-files", "-z", "--modified"])));
  const changed = [...modified, ...listing.files.filter((path) => !tracked.has(path))].filter(open);
  const limits = { ...WIP_LIMITS, ...o.limits };
  const onDisk = changed.filter((path) => files.has(path));
  const big = tooBig(worktree, onDisk, limits);
  const taken = {
    add: onDisk.filter((path) => !big.has(path)),
    gone: changed.filter((path) => !files.has(path)),
  };
  const over = overLimits(worktree, taken, limits);
  if (over) throw new FilesRefused(`the changed files of ${o.branch} are not pushed: ${over}`);
  return { ...taken, leftOut: [...nestedReason(listing.nested, o.branch), ...big.values()] };
}

function nestedReason(nested: string[], branch: string): string[] {
  if (nested.length === 0) return [];
  const more = nested.length > 5 ? ", ..." : "";
  return [
    `the worktree of ${branch} holds a git dir of its own (${nested.slice(0, 5).join(", ")}${more}) and git is not run over it`,
  ];
}

/** The worktree as one commit on `parent`; `parent` itself when nothing changed. */
function commitWorktree(
  g: PushGit,
  o: WipOptions,
  worktree: string,
  parent: string | undefined,
): Made {
  const gitlinks = readParent(g, worktree, parent);
  const { add, gone, leftOut } = changesOf(g, o, worktree, gitlinks);
  // Only a separate branch takes a part of the files; a stop's commit goes to the branch itself.
  if (leftOut.length > 0 && !o.separateRef) throw new FilesRefused(leftOut.join("; "));
  updateIndex(g, worktree, ["--force-remove"], gone);
  updateIndex(g, worktree, ["--add", "--replace"], add);
  const links = keepGitlinks(g, worktree, gitlinks);
  const made = { leftOut: joinReasons(...leftOut, links) || null };
  const tree = g.git("write-tree");
  const message = commitMessage(o);
  if (parent === undefined) return { commit: g.git("commit-tree", tree, "-m", message), ...made };
  if (tree === g.git("rev-parse", `${parent}^{tree}`)) return { commit: parent, ...made };
  return { commit: g.git("commit-tree", tree, "-p", parent, "-m", message), ...made };
}

/** Git gets the names of the files; it looks for none itself. */
function updateIndex(g: PushGit, worktree: string, how: string[], paths: string[]): void {
  if (paths.length > 0)
    g.inTree(worktree, ["update-index", ...how, "-z", "--stdin"], nameList(paths));
}

function commitMessage(o: WipOptions): string {
  if (!o.backup) return o.message;
  const restored = (o.restored ?? []).map((ref) => `${RESTORED_TRAILER}: ${ref}`);
  return [o.message, "", `${BACKUP_TRAILER}: ${o.backup}`, ...restored].join("\n");
}

/** A commit that adds nothing: already origin's, or a branch origin does not have and nothing on it. */
function addsNothing(
  g: PushGit,
  o: WipOptions,
  commit: string,
  tip: string | undefined,
  onBranch: boolean,
): boolean {
  if (commit === tip) return true;
  // In docker mode the base is a commit the host's repo already had from origin.
  if (o.trustedWorktree !== true) return !onBranch || tip === undefined;
  // Host mode: the local branch's own commits go, unless origin has them.
  return onOrigin(g, commit, [tip, hostCommit(g, `refs/remotes/origin/${o.baseBranch}`)]);
}

/** Whether `commit` is one of `tips` or in their history. No empty branch is made on origin. */
function onOrigin(g: PushGit, commit: string, tips: (string | undefined)[]): boolean {
  return tips.some((tip) => tip !== undefined && have(g, tip) && isAncestor(g, commit, tip));
}

function isAncestor(g: PushGit, commit: string, of: string): boolean {
  try {
    g.git("merge-base", "--is-ancestor", commit, of);
    return true;
  } catch {
    return false;
  }
}

/**
 * How many separate branches one run may leave for one branch: slots 1 to 50.
 * Work left between two agent calls takes one each time (maxRuns is 24).
 */
const WIP_REF_SLOTS = 50;

/**
 * The run's separate branch for `commit`: the first of its names origin has
 * nothing at, or already has this commit at. A push never replaces what an
 * earlier push of the run left there.
 */
function freeWipRef(g: PushGit, o: WipOptions, commit: string): { ref: string; there: boolean } {
  const names = Array.from({ length: WIP_REF_SLOTS }, (_, i) => wipRef(o.runId, o.branch, i + 1));
  let listed: string;
  try {
    listed = g.remote("ls-remote", g.url, ...names.map((name) => `refs/heads/${name}`));
  } catch (e) {
    throw new WipRefused(`origin could not be read: ${firstLine(e)}`);
  }
  const at = new Map<string, string>();
  for (const line of listed.split("\n")) {
    const [sha, ref] = line.split("\t");
    if (sha && ref) at.set(ref, sha);
  }
  for (const name of names) {
    const sha = at.get(`refs/heads/${name}`);
    if (sha === undefined || sha === commit) return { ref: name, there: sha === commit };
  }
  throw new WipRefused(
    `origin already holds ${WIP_REF_SLOTS} separate branches of run ${o.runId} for ${o.branch} (${names[0]} to ${names.at(-1)}); nothing was pushed`,
  );
}

/**
 * Pushes the work of `branch` that origin does not have, as one commit.
 * Never throws, never forces; a push origin refuses changes nothing.
 * `pushed: true` with no `ref` means there was nothing to push.
 */
export async function pushWip(o: WipOptions): Promise<WipResult> {
  const running = await agentNotStopped(o);
  if (running !== undefined)
    return notPushed(
      `the agent's container is not known to be stopped (${running}), so its clone was not read`,
    );
  try {
    return tryPush(o);
  } catch (e) {
    // A stop takes the files alone. When it cannot, the commits origin lacks
    // still go, to the run's separate branch. Host mode keeps them where they are.
    if (!(e instanceof FilesRefused) || o.separateRef || o.trustedWorktree) return endOf(o, e);
    const commits = commitsAlone({ ...o, separateRef: true, backup: o.backup ?? "run-end" }, e);
    return commits.pushed && commits.ref === null ? endOf(o, e) : commits;
  }
}

function commitsAlone(o: WipOptions, { message }: FilesRefused): WipResult {
  try {
    return tryPush(o, message);
  } catch (e) {
    return endOf(o, e);
  }
}

const notPushed = (reason: string): WipResult => ({
  pushed: false,
  commit: null,
  ref: null,
  reason,
  leftOut: false,
});

/** `noFiles`: why the worktree's files are not taken, only the commits. */
function tryPush(o: WipOptions, noFiles?: string): WipResult {
  const temp = mkdtempSync(join(tmpdir(), "sandcastle-wip-"));
  try {
    return pushFrom(o, temp, noFiles);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** The result of a push that ended with an error. */
function endOf(o: WipOptions, e: unknown): WipResult {
  if (e instanceof NothingToPush)
    return {
      pushed: true,
      commit: null,
      ref: null,
      reason: e.leftOut,
      leftOut: e.leftOut !== null,
    };
  if (e instanceof CommitsLost) o.onCommitsLost?.(e.message);
  if (e instanceof WipRefused) return notPushed(e.message);
  return notPushed(`could not commit the work of ${o.branch}: ${firstLine(e)}`);
}

/** The worktree, when there is one of its own. */
function lookAtWorktree(o: WipOptions): string | undefined {
  if (!lstatSync(o.repo, { throwIfNoEntry: false })) throw new NothingToPush();
  let worktree: ReturnType<typeof ownWorktree>;
  try {
    if (o.trustedWorktree !== true) refuseOddClone(o);
    worktree = ownWorktree(o.repo, o.branch);
  } catch (e) {
    if (e instanceof WipRefused) throw e;
    throw new WipRefused(`the worktree of ${o.branch} could not be looked at: ${firstLine(e)}`);
  }
  if (worktree && "reason" in worktree) throw new CommitsLost(worktree.reason);
  return worktree?.path;
}

function pushFrom(o: WipOptions, temp: string, noFiles?: string): WipResult {
  const worktree = lookAtWorktree(o);
  const g = pushGit(o, temp);
  const tip = originTip(g, `refs/heads/${o.branch}`);
  const base = (o.separateRef ? leftBase : workBase)(g, o, worktree, tip);
  const unpushed: Unpushed = o.separateRef ? takeUnpushed(g, o, worktree, base, tip) : { count: 0 };
  const chosen = chooseParent(g, o, base, tip);
  const parent = chosen.parent;
  const onBranch = chosen.onBranch && o.separateRef !== true;
  const made = takeFiles(g, o, worktree, parent, noFiles);
  const worth = worthPushing(g, o, made, parent, tip, onBranch, unpushed);
  const { leftOut } = made;
  const dirty = worth !== parent;
  const commit = dirty || !o.backup ? worth : emptyBackup(g, o, worth);
  const target = onBranch ? { ref: o.branch, there: false } : freeWipRef(g, o, commit);
  const result: WipResult = {
    pushed: true,
    commit: dirty ? commit : null,
    ref: target.ref,
    reason: joinReasons(leftOut, unpushedReason(o, unpushed)) || null,
    leftOut: leftOut !== null,
  };
  if (target.there) return result;
  pushCommit(g, o, commit, target.ref, onBranch);
  o.onPushed?.(target.ref, commit);
  if (!(dirty && worktree && o.trustedWorktree === true && onBranch)) return result;
  const behind = followPushed(g, o, worktree, commit, parent as string);
  return behind === undefined ? result : { ...result, reason: joinReasons(leftOut, behind) };
}

/** The worktree's files on `parent`. At a run's end files that cannot be taken are what is left out, not a failure. */
function takeFiles(
  g: PushGit,
  o: WipOptions,
  worktree: string | undefined,
  parent: string | undefined,
  noFiles: string | undefined,
): Made {
  const without = (why: string): Made => ({
    commit: parent,
    leftOut: `the uncommitted files are not in it: ${why}`,
  });
  if (!worktree) return { commit: parent, leftOut: null };
  if (noFiles !== undefined) return without(noFiles);
  try {
    return commitWorktree(g, o, worktree, parent);
  } catch (e) {
    if (!o.separateRef) throw e;
    return without(e instanceof WipRefused ? e.message : firstLine(e));
  }
}

/** The backup's own commit when nothing was uncommitted: it carries the trailer. */
const emptyBackup = (g: PushGit, o: WipOptions, on: string): string =>
  g.git("commit-tree", `${on}^{tree}`, "-p", on, "-m", commitMessage(o));

const unpushedReason = (o: WipOptions, { count, unread }: Unpushed): string | null =>
  count > 0
    ? `it holds ${count} ${count === 1 ? "commit" : "commits"} of the run that ${o.branch} on origin lacks`
    : (unread ?? null);

/**
 * The commit to push; throws NothingToPush when it adds nothing. A separate
 * ref (work left at the end of a run) is pushed for uncommitted files and for
 * commits of the batch's own that origin's branch lacks.
 */
function worthPushing(
  g: PushGit,
  o: WipOptions,
  made: Made,
  parent: string | undefined,
  tip: string | undefined,
  onBranch: boolean,
  unpushed: Unpushed,
): string {
  const { commit, leftOut } = made;
  if (commit === undefined) throw new NothingToPush();
  if (commit !== parent) return commit;
  const nothing = o.separateRef ? unpushed.count === 0 : addsNothing(g, o, commit, tip, onBranch);
  if (nothing) throw new NothingToPush(leftOut);
  return commit;
}

function pushCommit(
  g: PushGit,
  o: WipOptions,
  commit: string,
  ref: string,
  onBranch: boolean,
): void {
  o.beforePush?.();
  try {
    // A slot is taken only while origin still has nothing there: a push never goes over another's.
    const lease = onBranch ? [] : [`--force-with-lease=refs/heads/${ref}:`];
    g.remote("push", "--quiet", ...lease, g.url, `${commit}:refs/heads/${ref}`);
  } catch (e) {
    const refusal = workflowRefusal(e);
    if (refusal) throw new CommitsLost(`git push of ${ref} failed: ${refusal}`);
    throw new WipRefused(`git push of ${ref} failed: ${firstLine(e)}`);
  }
}

/** GitHub's word that the work changes a workflow file, anywhere in what git prints; nothing for any other failure. */
function workflowRefusal(e: unknown): string | undefined {
  const said = String((e as { stderr?: unknown }).stderr ?? "");
  const refusal = said.split("\n").find((line) => /refusing to allow.*workflow/i.test(line));
  return (
    refusal &&
    `${refusal.trim()} (the work changes a workflow file, and the harness's token never may change .github/workflows)`
  );
}

const joinReasons = (...reasons: (string | null)[]): string =>
  reasons.filter((reason) => reason !== null).join("; ");

/** Host mode: the worktree's own git, its branch is the pushed commit, its files already are. */
function followPushed(
  g: PushGit,
  o: WipOptions,
  worktree: string,
  commit: string,
  parent: string,
): string | undefined {
  const own = { ...g.hostEnv, ...IDENTITY };
  try {
    g.exec(["fetch", "--quiet", "--no-tags", g.gitDir, commit], o.hostRepo, own);
    g.exec(["update-ref", `refs/heads/${o.branch}`, commit, parent], o.hostRepo, own);
    g.exec(["reset", "--quiet"], worktree, own);
    return undefined;
  } catch (e) {
    return `pushed, but the worktree's branch ${o.branch} was not moved to the pushed commit: ${firstLine(e)}`;
  }
}

/** A link is its own few bytes, never what it points at. */
const sizeOf = (worktree: string, path: string): number => lstatSync(join(worktree, path)).size;

/** Why a file is over the limit of one file, by its path. */
function tooBig(worktree: string, paths: string[], limits: WipLimits): Map<string, string> {
  const over = paths
    .map((path) => ({ path, size: sizeOf(worktree, path) }))
    .filter(({ size }) => size > limits.maxFileBytes);
  return new Map(
    over.map(({ path, size }) => [
      path,
      `${path} is ${size} bytes, more than the ${limits.maxFileBytes} a file may have`,
    ]),
  );
}

/** Why the changed files are more than the commit may hold, or nothing. */
function overLimits(
  worktree: string,
  { add, gone }: Pick<Changes, "add" | "gone">,
  limits: WipLimits,
): string | undefined {
  const count = add.length + gone.length;
  if (count > limits.maxFiles)
    return `${count} changed files, more than the ${limits.maxFiles} a stopped run may leave`;
  const total = add.reduce((sum, path) => sum + sizeOf(worktree, path), 0);
  if (total > limits.maxTotalBytes)
    return `the changed files are ${total} bytes in all, more than the ${limits.maxTotalBytes} allowed`;
  return undefined;
}
