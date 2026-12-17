import { execFile, execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { hostGitEnv } from "./agentrepo.mts";
import { type AsyncDockerExec, containersMounting } from "./cleanup.mts";
import type { WipResult } from "./run-result.mts";

// A run that is stopped (`stop --run <id> --json`) leaves no work behind on
// the machine: what the agent had not pushed goes to the batch branch on
// origin as one commit. The run's clone is removed right after.
//
// In docker mode the clone, its git dir included, was writable from the
// agent's container, and git runs what a git dir's config names (filters,
// fsmonitor, hooks, an ssh or credential command, another url for the
// remote) with the host's GitHub credentials. So:
//
// - Nothing is read while a container that mounts the clone still runs.
// - Git never runs with the clone's git dir. The commit is built in a git
//   dir of the host's own, made empty for this one push: its objects come
//   from the host's repo (read-only alternates) and from origin, the
//   worktree's files are only the work tree. No system or user config is
//   read either, so a filter named by a `.gitattributes` in the worktree has
//   no definition and is not run.
// - The commit goes to the URL of the host repo's origin, given as a URL.
// - What the agent committed in its clone and did not push is not read as
//   commits: the files are in the worktree and go in the one commit, on top
//   of origin's branch.
//
// Host mode has no container: the agent's git was the host's, and the local
// branch of the host's repo is the parent of the commit.

const GIT_TIMEOUT_MS = 120_000;

/** Who the commit is by: the harness, not the operator of the machine. */
const IDENTITY = {
  GIT_AUTHOR_NAME: "Sandcastle harness",
  GIT_AUTHOR_EMAIL: "sandcastle-harness@users.noreply.github.com",
  GIT_COMMITTER_NAME: "Sandcastle harness",
  GIT_COMMITTER_EMAIL: "sandcastle-harness@users.noreply.github.com",
};

/**
 * Config of every git call made with the git dir of the push. No config file
 * is read besides that git dir's own, which `git init` wrote.
 */
const PUSH_GIT_CONFIG = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.attributesFile=/dev/null",
  "core.excludesFile=/dev/null",
  "core.symlinks=true",
  "protocol.ext.allow=never",
  "gc.auto=0",
  "maintenance.auto=false",
  "fetch.recurseSubmodules=false",
  "push.recurseSubmodules=no",
  // gh serves the token of the environment (GH_TOKEN), and nothing else is asked.
  "credential.helper=",
  "credential.helper=!gh auth git-credential",
];

/** Where the Sandcastle library checks `branch` out, in the repo it is given. */
export function worktreeOf(repo: string, branch: string): string {
  return join(repo, ".sandcastle", "worktrees", branch.replace(/\//g, "-"));
}

export interface WipLimits {
  /** Changed and new files in the commit. */
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

/** More than a stopped agent leaves; a clone that holds more is kept from origin. */
export const WIP_LIMITS: WipLimits = {
  maxFiles: 5_000,
  maxFileBytes: 50 * 1024 * 1024,
  maxTotalBytes: 200 * 1024 * 1024,
};

export interface WipOptions {
  /** The repo the agent's worktree belongs to: the run's clone (docker) or the host repo. */
  repo: string;
  /** The host's own repo: its origin is where the commit goes, its objects are read. */
  hostRepo: string;
  branch: string;
  /** The parent of the commit when origin has no `branch` yet. */
  baseBranch: string;
  message: string;
  /**
   * Docker mode: stops what can write the clone and says why that could not
   * be confirmed, or nothing when it is. Without it nothing is pushed.
   */
  agentStopped?: () => Promise<string | undefined>;
  /** Host mode: no container wrote the worktree; its branch and index are moved to the pushed commit. */
  trustedWorktree?: boolean;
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

const dockerCli: AsyncDockerExec = (args) =>
  new Promise((resolve, reject) => {
    execFile("docker", args, { encoding: "utf8", timeout: 60_000 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr }));
      else resolve(stdout.trim());
    });
  });

/**
 * Stops the containers that mount one of `dirs` or something under it, and
 * returns nothing when none of them runs any more: nothing can write the
 * directories then. Otherwise the reason, also when docker could not say.
 */
export async function stopContainersMounting(
  dirs: string[],
  exec: AsyncDockerExec = dockerCli,
): Promise<string | undefined> {
  const running = (id: string): Promise<boolean> =>
    exec(["container", "inspect", "--format", "{{.State.Running}}", id]).then(
      (out) => out.trim() !== "false",
    );
  try {
    for (const id of await containersMounting(dirs, exec)) {
      if (!(await running(id))) continue;
      await exec(["stop", "--time", "10", id]);
      if (await running(id)) return `container ${id.slice(0, 12)} is still running`;
    }
    return undefined;
  } catch (e) {
    return `docker could not be asked: ${firstLine(e)}`;
  }
}

/**
 * Pushes the work of `branch` that origin does not have, as one commit.
 * Never throws, never forces; a push origin refuses changes nothing.
 */
export async function pushWip(o: WipOptions): Promise<WipResult> {
  const none = (reason: string): WipResult => ({ pushed: false, commit: null, reason });
  const trusted = o.trustedWorktree === true;
  if (!trusted) {
    // Before anything of the clone is looked at.
    let running: string | undefined;
    try {
      running = o.agentStopped ? await o.agentStopped() : "nothing can confirm that it is stopped";
    } catch (e) {
      running = firstLine(e);
    }
    if (running !== undefined)
      return none(
        `the agent's container is not known to be stopped (${running}), so its clone was not read`,
      );
  }
  let worktree: ReturnType<typeof ownWorktree>;
  try {
    worktree = ownWorktree(o.repo, o.branch);
  } catch (e) {
    return none(`the worktree of ${o.branch} could not be looked at: ${firstLine(e)}`);
  }
  if (worktree && "reason" in worktree) return none(worktree.reason);
  if (!worktree && !trusted)
    return none(
      `the run has no worktree of ${o.branch}, so nothing uncommitted is left; commits in the agent's clone are not read`,
    );
  const temp = mkdtempSync(join(tmpdir(), "sandcastle-wip-"));
  try {
    const exec = (args: string[], cwd: string, env: NodeJS.ProcessEnv): string =>
      execFileSync("git", args, {
        cwd,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: GIT_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024 * 1024,
      });
    // The host's own repo, with the config the operator gave it.
    const hostEnv = { ...hostGitEnv(o.env ?? process.env), GIT_TERMINAL_PROMPT: "0" };
    const host = (...args: string[]): string => exec(args, o.hostRepo, hostEnv).trim();
    const url = host("remote", "get-url", "origin");
    const format = host("rev-parse", "--show-object-format");
    const hostObjects = realpathSync(
      host("rev-parse", "--path-format=absolute", "--git-path", "objects"),
    );

    // The git dir of this push: empty, the host's own, gone afterwards.
    const gitDir = join(temp, "git");
    const env: NodeJS.ProcessEnv = { ...(o.env ?? process.env), ...IDENTITY };
    for (const name of Object.keys(env)) if (name.startsWith("GIT_CONFIG_")) delete env[name];
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_DIR: gitDir,
      GIT_INDEX_FILE: join(temp, "index"),
    });
    delete env.GIT_WORK_TREE;
    delete env.GIT_OBJECT_DIRECTORY;
    delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
    delete env.GIT_COMMON_DIR;
    const configured = PUSH_GIT_CONFIG.flatMap((entry) => ["-c", entry]);
    const run = (args: string[], workTree?: string): string =>
      exec(
        [...configured, ...(workTree ? [`--work-tree=${workTree}`] : []), ...args],
        workTree ?? temp,
        env,
      );
    const git = (...args: string[]): string => run(args).trim();
    exec(
      ["init", "--quiet", "--bare", `--object-format=${format}`, "--initial-branch=wip", gitDir],
      temp,
      env,
    );
    mkdirSync(join(gitDir, "objects", "info"), { recursive: true });
    writeFileSync(join(gitDir, "objects", "info", "alternates"), `${hostObjects}\n`);

    const ref = `refs/heads/${o.branch}`;
    // What origin has: the branch, or the base branch for a branch not pushed yet.
    const onOrigin = (name: string): string | undefined => {
      const listed = git("ls-remote", url, `refs/heads/${name}`);
      if (listed === "") return undefined;
      git("fetch", "--quiet", "--no-tags", url, `+refs/heads/${name}:refs/wip/origin`);
      return git("rev-parse", "--verify", "refs/wip/origin^{commit}");
    };
    let remote: string | undefined;
    let parent: string | undefined;
    try {
      remote = onOrigin(o.branch);
      parent = remote ?? onOrigin(o.baseBranch);
    } catch (e) {
      return none(`origin could not be read: ${firstLine(e)}`);
    }
    if (trusted) {
      // The local branch of the host's repo, when origin's branch is part of it.
      let local: string;
      try {
        local = host("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
      } catch {
        return none(`the repo has no local branch ${o.branch}`);
      }
      let ahead = remote === undefined;
      if (remote !== undefined) {
        try {
          git("merge-base", "--is-ancestor", remote, local);
          ahead = true;
        } catch {
          // Origin's branch has what the local one lacks: the work goes on origin's.
        }
      }
      if (ahead) parent = local;
    }
    if (parent === undefined)
      return none(`origin has neither ${o.branch} nor ${o.baseBranch} to put the work on`);

    let commit = parent;
    if (worktree) {
      const inTree = (...args: string[]): string => run(args, worktree.path);
      inTree("read-tree", parent);
      const changed = inTree("ls-files", "-z", "--modified", "--others", "--exclude-standard")
        .split("\0")
        .filter((path) => path !== "");
      const over = overLimits(worktree.path, [...new Set(changed)], {
        ...WIP_LIMITS,
        ...o.limits,
      });
      if (over) return none(`the work of ${o.branch} is not pushed: ${over}`);
      inTree("add", "-A");
      const tree = git("write-tree");
      if (tree !== git("rev-parse", `${parent}^{tree}`))
        commit = git("commit-tree", tree, "-p", parent, "-m", o.message);
    }
    const dirty = commit !== parent;
    if (commit === remote) return { pushed: true, commit: null, reason: null };
    o.beforePush?.();
    try {
      git("push", "--quiet", url, `${commit}:${ref}`);
    } catch (e) {
      return none(`git push of ${o.branch} failed: ${firstLine(e)}`);
    }
    if (dirty && worktree && trusted) {
      // The worktree's own git: its branch is the pushed commit, its files already are.
      const own = { ...hostEnv, ...IDENTITY };
      exec(["fetch", "--quiet", "--no-tags", gitDir, commit], o.hostRepo, own);
      exec(["update-ref", ref, commit, parent], o.hostRepo, own);
      exec(["reset", "--quiet"], worktree.path, own);
    }
    return { pushed: true, commit: dirty ? commit : null, reason: null };
  } catch (e) {
    return none(`could not commit the work of ${o.branch}: ${firstLine(e)}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** Why the changed files are more than the commit may hold, or nothing. */
function overLimits(worktree: string, paths: string[], limits: WipLimits): string | undefined {
  if (paths.length > limits.maxFiles)
    return `${paths.length} changed files, more than the ${limits.maxFiles} a stopped run may leave`;
  let total = 0;
  for (const path of paths) {
    // A link is its own few bytes, never what it points at; a removed file is nothing.
    const size = lstatSync(join(worktree, path), { throwIfNoEntry: false })?.size ?? 0;
    if (size > limits.maxFileBytes)
      return `${path} is ${size} bytes, more than the ${limits.maxFileBytes} a file may have`;
    total += size;
  }
  if (total > limits.maxTotalBytes)
    return `the changed files are ${total} bytes in all, more than the ${limits.maxTotalBytes} allowed`;
  return undefined;
}
