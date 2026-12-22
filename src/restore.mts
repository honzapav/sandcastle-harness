import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { hostGitEnv } from "./agentrepo.mts";
import { batchOwnCommits } from "./own-commits.mts";
import {
  BACKUP_TRAILER,
  HARNESS_IDENTITY,
  RESTORED_TRAILER,
  TAKEN_OVER,
  worktreeOf,
} from "./wip.mts";

// Puts the work a run saved on its separate branch (wip.mts) back into the
// clone of the run that goes on with it: commits origin's branch lacks onto
// the batch branch, the rest into the worktree, uncommitted. The Sandcastle
// library finds the worktree there and hands it to the agent as it is.
//
// What the branch holds is as little trusted as the batch branch: whoever can
// push can write it, its trailer included. It decides only what lies in the
// agent's worktree; the gate, the review and the PR's state follow from
// nothing here. So:
//
// - Only a branch whose last commit is the harness's, and which was pushed by
//   the agent's own account alone, is taken (`pushedBy`).
// - Git runs in the clone right after prepareAgentRepo rewrote its config and
//   while no container of the run is up. The checkout runs with the config
//   the library's own checkout of the batch branch has; what is laid over it
//   runs with no config of the machine, so no filter or merge driver at all.
// - A backup that does not fit is left where it is. It never fails the run.

const GIT_TIMEOUT_MS = 10 * 60_000;

export interface Backup {
  /** `sandcastle-wip/<run>/<slot>/<branch>` */
  ref: string;
  sha: string;
}

export interface RestoreOptions {
  /** The run's clone, prepared, with no container that could write it. */
  repo: string;
  branch: string;
  mainBranch: string;
  /** Why the ref cannot be taken as pushed by the agent's own account, or nothing. */
  pushedBy: (backup: Backup) => string | undefined;
  log: (message: string) => void;
}

export interface Restored {
  ref: string;
  /** The backup and the older ones whose work it holds: to be deleted once the work is on origin. */
  refs: string[];
  /** The batch branch's commit in the clone once restored. */
  head: string;
  /** Commits of the batch's own that origin's branch lacks. */
  commits: number;
  /** The worktree holds restored files that are not committed. */
  uncommitted: boolean;
  /** Nothing was to be restored: origin's batch branch holds it all. */
  landed: boolean;
}

/** Ends a restore with this reason; the backup stays. */
class NotRestored extends Error {}

const PLAIN_CONFIG = ["core.attributesFile=/dev/null", "core.excludesFile=/dev/null"];

interface CloneGit {
  /** The library's way: hooks off, the machine's config as in every checkout of the batch branch. */
  git(...args: string[]): string;
  /** No config but the clone's own. */
  plain(cwd: string, ...args: string[]): string;
}

function cloneGit(repo: string): CloneGit {
  const run = (args: string[], cwd: string, env: NodeJS.ProcessEnv): string =>
    execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
    }).trim();
  const plainEnv = {
    ...hostGitEnv(),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
  };
  const plainArgs = PLAIN_CONFIG.flatMap((entry) => ["-c", entry]);
  return {
    git: (...args) => run(args, repo, hostGitEnv()),
    plain: (cwd, ...args) => run([...plainArgs, ...args], cwd, plainEnv),
  };
}

function rev(g: CloneGit, name: string): string | undefined {
  try {
    return g.git("rev-parse", "--verify", "--quiet", `${name}^{commit}`);
  } catch {
    return undefined;
  }
}

function isAncestor(g: CloneGit, commit: string, of: string): boolean {
  try {
    g.git("merge-base", "--is-ancestor", commit, of);
    return true;
  } catch {
    return false;
  }
}

const REMOTE = "refs/remotes/origin/";

/** The run and slot numbers of a backup of `branch`, or nothing for any other ref. */
function slotOf(ref: string, branch: string): [number, number] | undefined {
  const m = /^sandcastle-wip\/r(\d+)\/(\d+)\/(.+)$/.exec(ref);
  return m && m[3] === branch ? [Number(m[1]), Number(m[2])] : undefined;
}

/** The backups of `branch` the clone fetched, the latest run's first. */
function backupsOf(g: CloneGit, branch: string): Backup[] {
  const listed = g.git(
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    `${REMOTE}sandcastle-wip/`,
  );
  return listed
    .split("\n")
    .map((line) => line.split(" "))
    .map(([name, sha]) => {
      const ref = String(name).slice(REMOTE.length);
      return { ref, sha: String(sha), slot: slotOf(ref, branch) };
    })
    .flatMap(({ ref, sha, slot }) => (slot ? [{ ref, sha, slot }] : []))
    .sort((a, b) => b.slot[0] - a.slot[0] || b.slot[1] - a.slot[1]);
}

interface BackupCommit {
  parents: string[];
  byHarness: boolean;
  kind: string;
  restored: string[];
}

function readBackup(g: CloneGit, sha: string): BackupCommit {
  const trailer = (key: string): string => `%(trailers:key=${key},valueonly,separator=%x20)`;
  const format = [
    "%P",
    "%an <%ae>",
    "%cn <%ce>",
    trailer(BACKUP_TRAILER),
    trailer(RESTORED_TRAILER),
  ].join("%x00");
  const [parents = "", author, committer, kind = "", restored = ""] = g
    .git("show", "-s", `--format=${format}`, sha)
    .split("\0");
  const harness = `${HARNESS_IDENTITY.name} <${HARNESS_IDENTITY.email}>`;
  return {
    parents: parents.split(" ").filter(Boolean),
    byHarness: author === harness && committer === harness,
    kind: kind.trim(),
    restored: restored.split(/\s+/).filter(Boolean),
  };
}

/**
 * Restores the work an earlier run of the branch saved: the latest backup,
 * whatever it was made for, unless a run has had it already. An older one is
 * never taken in its place, also not then. Undefined when there is none, or when it cannot
 * be restored; the log says why.
 */
export function restoreEarlierRun(o: RestoreOptions): Restored | undefined {
  const g = cloneGit(o.repo);
  try {
    const [latest, ...older] = backupsOf(g, o.branch);
    if (!latest) return undefined;
    const { kind, restored: held } = readBackup(g, latest.sha);
    if (kind === TAKEN_OVER) return undefined;
    const passed = older.map(({ ref }) => ref).filter((ref) => !held.includes(ref));
    if (passed.length > 0)
      o.log(
        `Older work saved on ${passed.join(", ")} is not restored, only the latest backup is. It stays on origin.`,
      );
    return restoreBackup(o, latest, g);
  } catch (e) {
    o.log(`The saved work of ${o.branch} could not be looked up: ${(e as Error).message}`);
    return undefined;
  }
}

/** Restores one backup; undefined when it does not fit, with the reason in the log. */
export function restoreBackup(
  o: RestoreOptions,
  backup: Backup,
  g: CloneGit = cloneGit(o.repo),
): Restored | undefined {
  try {
    return layBack(o, backup, g);
  } catch (e) {
    const { message } = e as Error;
    const reason = e instanceof NotRestored ? message : `git failed: ${message}`;
    o.log(
      `The work saved on ${backup.ref} is not restored: ${reason}. The branch stays on origin.`,
    );
    return undefined;
  }
}

function layBack(o: RestoreOptions, backup: Backup, g: CloneGit): Restored {
  if (rev(g, `${REMOTE}${backup.ref}`) !== backup.sha)
    throw new NotRestored("the clone does not have it as it was pushed");
  const commit = readBackup(g, backup.sha);
  const saved = commit.parents[0];
  if (!commit.byHarness || commit.parents.length !== 1 || saved === undefined)
    throw new NotRestored("its last commit is not one the harness makes");
  const doubt = o.pushedBy(backup);
  if (doubt !== undefined) throw new NotRestored(doubt);

  const local = rev(g, `refs/heads/${o.branch}`);
  const tip = rev(g, `${REMOTE}${o.branch}`);
  const head = headOf(g, o, startOf(g, o, local, tip), saved);
  const tree = mergedTree(g, o.repo, head, backup.sha);
  const uncommitted = tree !== g.git("rev-parse", `${head}^{tree}`);
  const restored: Restored = {
    ref: backup.ref,
    refs: [backup.ref, ...commit.restored.filter((ref) => slotOf(ref, o.branch) !== undefined)],
    head,
    commits: unpushedCommits(g, o, head, tip),
    uncommitted,
    landed: !uncommitted && tip !== undefined && isAncestor(g, head, tip),
  };
  if (!restored.landed) checkOut(g, o, { local, head, tree, uncommitted });
  return restored;
}

/** Where the batch branch stands in the clone: origin's tip, unless the clone has commits of its own. */
function startOf(
  g: CloneGit,
  o: RestoreOptions,
  local: string | undefined,
  tip: string | undefined,
): string {
  if (local !== undefined && (tip === undefined || !isAncestor(g, local, tip))) return local;
  const start = tip ?? rev(g, `${REMOTE}${o.mainBranch}`);
  if (start === undefined) throw new NotRestored(`the clone has neither ${o.branch} nor its base`);
  return start;
}

/** The commit the branch is to stand at: the saved commits when they only add to it, else what it has. */
function headOf(g: CloneGit, o: RestoreOptions, start: string, saved: string): string {
  if (isAncestor(g, start, saved)) return saved;
  // The branch went on without the saved commits: they come back as uncommitted
  // changes. A merge among them would bring mainBranch along as one.
  if (g.git("rev-list", "--count", "--merges", `${start}..${saved}`) !== "0")
    throw new NotRestored(`${o.branch} went on without its commits, and they hold a merge`);
  return start;
}

/** The tree of `head` with the backup's changes since their common commit. */
function mergedTree(g: CloneGit, repo: string, head: string, backup: string): string {
  try {
    return g.plain(repo, "merge-tree", "--write-tree", head, backup).split("\n")[0] as string;
  } catch (e) {
    const { status, stdout } = e as { status?: number; stdout?: unknown };
    if (status !== 1) throw e;
    const files = String(stdout).matchAll(/^\d{6} [0-9a-f]+ [123]\t(.+)$/gm);
    const names = [...new Set([...files].map((match) => match[1]))];
    throw new NotRestored(`it collides with the branch in ${names.slice(0, 5).join(", ")}`);
  }
}

function unpushedCommits(
  g: CloneGit,
  o: RestoreOptions,
  head: string,
  tip: string | undefined,
): number {
  const not = [`^${REMOTE}${o.mainBranch}`, ...(tip === undefined ? [] : [`^${tip}`])];
  const shas = g
    .git("rev-list", head, ...not)
    .split("\n")
    .filter(Boolean);
  return batchOwnCommits((args) => g.git(...args), shas, o.mainBranch).length;
}

interface Target {
  local: string | undefined;
  head: string;
  tree: string;
  uncommitted: boolean;
}

/** Makes the worktree the library will find: the branch at `head`, the files of `tree`, the index as `head`. */
function checkOut(g: CloneGit, o: RestoreOptions, to: Target): void {
  const worktree = worktreeOf(o.repo, o.branch);
  if (existsSync(worktree)) throw new NotRestored("the clone has a worktree of the branch already");
  // Git lists the worktree by its real path and the library compares that with
  // the path it was given: a link in it would make every agent call fail.
  if (to.uncommitted && realpathSync(o.repo) !== o.repo)
    throw new NotRestored(`the path of the clone (${o.repo}) holds a link`);
  const ref = `refs/heads/${o.branch}`;
  // The old value is checked; an empty one says the branch must not be there yet.
  g.git("update-ref", ref, to.head, to.local ?? "");
  if (!to.uncommitted) return;
  try {
    g.git("worktree", "add", "--quiet", worktree, o.branch);
    g.plain(worktree, "read-tree", "-m", "-u", to.head, to.tree);
    g.plain(worktree, "reset", "--quiet");
  } catch (e) {
    rmSync(worktree, { recursive: true, force: true });
    g.git("worktree", "prune");
    if (to.local === undefined) g.git("update-ref", "-d", ref);
    else g.git("update-ref", ref, to.local);
    throw e;
  }
}

/** What the agent is told about the restored work. */
export function restoredNote(restored: Restored, branch: string): string {
  const parts = [
    `An earlier agent call on ${branch} ended before its work was finished; the harness put that work back.`,
  ];
  if (restored.commits > 0)
    parts.push(
      `${restored.commits} ${restored.commits === 1 ? "commit" : "commits"} of the local branch are not on origin.`,
    );
  if (restored.uncommitted)
    parts.push("The worktree has uncommitted changes; `git status` lists them.");
  parts.push(
    "None of it is known to have passed the gate. Read it (`git diff`, `git log`) before you merge, switch branches or pick an issue. Go on from what serves the issue you take, drop what does not, run the gate over the result, then commit and push as usual.",
  );
  return parts.join(" ");
}
