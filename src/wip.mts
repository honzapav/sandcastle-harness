import { execFile, execFileSync } from "node:child_process";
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
import { join, sep } from "node:path";
import { hostGitEnv } from "./agentrepo.mts";
import { type AsyncDockerExec, containersMounting, networkContainers } from "./cleanup.mts";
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
//   (confirmAgentStopped).
// - Git never runs with a git dir the agent could write: not the clone's,
//   and not one nested in the worktree (a submodule, a repo the agent made,
//   a `.git` file pointing anywhere). A worktree that holds one is not
//   pushed at all. The commit is built in a git dir of the host's own, made
//   empty for this one push; the worktree's files are only the work tree.
// - Every git call gets an environment built here from a short list. The
//   calls that read the worktree have no credential in it; only the calls
//   that talk to origin do.
// - The commit goes to the URL of the host repo's origin, given as a URL.
// - Where the worktree was checked out is read from the clone as plain
//   files. Only when that commit is still origin's tip does the work go to
//   the branch itself; otherwise it goes to a branch of its own
//   (`sandcastle-wip/<run>/<branch>`), so nothing anybody pushed is undone.

const GIT_TIMEOUT_MS = 120_000;

/** Who the commit is by: the harness, not the operator of the machine. */
const IDENTITY = {
  GIT_AUTHOR_NAME: "Sandcastle harness",
  GIT_AUTHOR_EMAIL: "sandcastle-harness@users.noreply.github.com",
  GIT_COMMITTER_NAME: "Sandcastle harness",
  GIT_COMMITTER_EMAIL: "sandcastle-harness@users.noreply.github.com",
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

/** The run's clone, by the paths a container may mount it by. */
export function cloneDirs(clone: string): string[] {
  try {
    return [...new Set([clone, realpathSync(clone)])];
  } catch {
    return [clone];
  }
}

/** The branch on origin that takes a run's unfinished work when it cannot go to `branch` itself. */
export function wipRef(runId: string, branch: string): string {
  return `sandcastle-wip/${runId}/${branch}`;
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

/**
 * Paths below the worktree's root that are, or may be read as, a git dir:
 * any entry named `.git`, a file or a directory. Links are not followed.
 * `over` when the worktree is too large to look through.
 */
function nestedGitDirs(root: string): { found: string[]; over: boolean } {
  const found: string[] = [];
  const dirs = [""];
  let seen = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop() as string;
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (++seen > MAX_WALK) return { found, over: true };
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (isDotGit(entry.name)) {
        // The worktree's own pointer to its admin dir; git is given GIT_DIR and never reads it.
        if (dir !== "") found.push(path);
      } else if (entry.isDirectory()) dirs.push(path);
    }
  }
  return { found, over: false };
}

// ---- The agent's containers. ----

const dockerCli: AsyncDockerExec = (args) =>
  new Promise((resolve, reject) => {
    execFile("docker", args, { encoding: "utf8", timeout: 60_000 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr }));
      else resolve(stdout.trim());
    });
  });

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
  /** undefined: no such container. */
  const running = async (id: string): Promise<boolean | undefined> => {
    try {
      const out = await exec(["container", "inspect", "--format", "{{.State.Running}}", id]);
      return out.trim() !== "false";
    } catch (e) {
      if (noSuch(e, "container")) return undefined;
      throw e;
    }
  };
  try {
    const ids = new Set(o.recorded.filter((id) => CONTAINER_ID_RE.test(id)));
    let networkSeen = false;
    if (o.network !== undefined) {
      try {
        for (const id of await networkContainers(o.network, exec)) ids.add(id);
        networkSeen = true;
      } catch (e) {
        if (!noSuch(e, "network")) throw e;
      }
    }
    for (const id of await containersMounting(o.dirs, exec)) ids.add(id);
    if (ids.size === 0 && !networkSeen)
      return "no container of the run is on record and none was found, so the agent's container cannot be told from one that was missed";
    for (const id of ids) {
      if (!(await running(id))) continue;
      await exec(["stop", "--time", "10", id]);
      if (await running(id)) return `container ${id.slice(0, 12)} is still running`;
    }
    return undefined;
  } catch (e) {
    return `docker could not be asked: ${firstLine(e)}`;
  }
}

// ---- The push. ----

/**
 * Pushes the work of `branch` that origin does not have, as one commit.
 * Never throws, never forces; a push origin refuses changes nothing.
 * `pushed: true` with no `ref` means there was nothing to push.
 */
export async function pushWip(o: WipOptions): Promise<WipResult> {
  const none = (reason: string): WipResult => ({ pushed: false, commit: null, ref: null, reason });
  const nothing: WipResult = { pushed: true, commit: null, ref: null, reason: null };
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
  if (!lstatSync(o.repo, { throwIfNoEntry: false })) return nothing;
  let worktree: ReturnType<typeof ownWorktree>;
  try {
    worktree = ownWorktree(o.repo, o.branch);
  } catch (e) {
    return none(`the worktree of ${o.branch} could not be looked at: ${firstLine(e)}`);
  }
  if (worktree && "reason" in worktree) return none(worktree.reason);
  const temp = mkdtempSync(join(tmpdir(), "sandcastle-wip-"));
  try {
    const from = o.env ?? process.env;
    const exec = (args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string): string =>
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
    // The host's own repo, with the config the operator gave it.
    const hostEnv = hostGitEnv({
      ...pick(from, [...LOCAL_ENV, "HOME"]),
      GIT_TERMINAL_PROMPT: "0",
    });
    const host = (...args: string[]): string => exec(args, o.hostRepo, hostEnv).trim();
    const url = host("remote", "get-url", "origin");
    const format = host("rev-parse", "--show-object-format");
    const hostObjects = realpathSync(
      host("rev-parse", "--path-format=absolute", "--git-path", "objects"),
    );

    // The git dir of this push: empty, the host's own, gone afterwards.
    const gitDir = join(temp, "git");
    const home = join(temp, "home");
    mkdirSync(home);
    const localEnv: NodeJS.ProcessEnv = {
      ...pick(from, LOCAL_ENV),
      ...IDENTITY,
      HOME: home,
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_DIR: gitDir,
      GIT_INDEX_FILE: join(temp, "index"),
    };
    const remoteEnv: NodeJS.ProcessEnv = { ...localEnv, ...pick(from, REMOTE_ENV) };
    const configured = (entries: string[]): string[] => entries.flatMap((entry) => ["-c", entry]);
    const git = (...args: string[]): string =>
      exec([...configured(PUSH_GIT_CONFIG), ...args], temp, localEnv).trim();
    /** A call to origin: never with a work tree. */
    const remote = (...args: string[]): string =>
      exec(
        [...configured([...PUSH_GIT_CONFIG, ...CREDENTIAL_CONFIG]), ...args],
        temp,
        remoteEnv,
      ).trim();
    exec(
      ["init", "--quiet", "--bare", `--object-format=${format}`, "--initial-branch=wip", gitDir],
      temp,
      localEnv,
    );
    mkdirSync(join(gitDir, "objects", "info"), { recursive: true });
    writeFileSync(join(gitDir, "objects", "info", "alternates"), `${hostObjects}\n`);
    const have = (sha: string): boolean => {
      try {
        git("cat-file", "-e", `${sha}^{commit}`);
        return true;
      } catch {
        return false;
      }
    };
    const hostCommit = (rev: string): string | undefined => {
      try {
        return host("rev-parse", "--verify", "--quiet", `${rev}^{commit}`);
      } catch {
        return undefined;
      }
    };

    const ref = `refs/heads/${o.branch}`;
    let tip: string | undefined;
    try {
      tip = remote("ls-remote", url, ref).split(/\s+/)[0] || undefined;
    } catch (e) {
      return none(`origin could not be read: ${firstLine(e)}`);
    }

    // Where the work stands on: the local branch (host mode), or the commit
    // the worktree was checked out at, read from the clone as plain files.
    let base: string | undefined;
    if (trusted) {
      base = hostCommit(ref);
      if (base === undefined) return none(`the repo has no local branch ${o.branch}`);
    } else if (worktree) {
      base = worktreeHead(o.repo, worktree.path);
    } else {
      const local = cloneRef(join(o.repo, ".git"), ref);
      if (local === "absent" || (local !== undefined && local === tip)) return nothing;
      return none(
        `the run has no worktree of ${o.branch} and its clone has commits origin lacks; commits in the agent's clone are not read`,
      );
    }

    // The branch itself only when nothing anybody pushed can be undone by it.
    let parent: string | undefined;
    let onBranch = false;
    if (trusted) {
      parent = base;
      if (tip === undefined) onBranch = true;
      else if (have(tip)) {
        try {
          git("merge-base", "--is-ancestor", tip, base as string);
          onBranch = true;
        } catch {
          // Origin's branch has what the local one lacks.
        }
      }
    } else if (base !== undefined && base === tip) {
      // What the agent itself pushed may be news to the host's repo.
      if (!have(tip)) {
        try {
          remote("fetch", "--quiet", "--no-tags", url, `+${ref}:refs/wip/origin`);
        } catch (e) {
          return none(`origin could not be read: ${firstLine(e)}`);
        }
      }
      parent = tip;
      onBranch = true;
    } else if (base !== undefined && tip === undefined && have(base)) {
      parent = base;
      onBranch = true;
    } else {
      parent =
        base !== undefined && have(base)
          ? base
          : tip !== undefined && have(tip)
            ? tip
            : hostCommit(`refs/remotes/origin/${o.baseBranch}`);
    }
    const target = onBranch ? o.branch : wipRef(o.runId, o.branch);

    let commit = parent;
    let leftOut: string | null = null;
    if (worktree) {
      // Git must never enter a git dir the agent could write.
      const nested = nestedGitDirs(worktree.path);
      if (nested.over)
        return none(
          `the worktree of ${o.branch} has more than ${MAX_WALK} entries and was not looked through for nested git dirs`,
        );
      if (nested.found.length > 0)
        return none(
          `the worktree of ${o.branch} holds a git dir of its own (${nested.found.slice(0, 5).join(", ")}${nested.found.length > 5 ? ", ..." : ""}); git is not run over it and nothing was pushed`,
        );
      const inTree = (args: string[], input?: string): string =>
        exec(
          [...configured(PUSH_GIT_CONFIG), `--work-tree=${worktree.path}`, ...args],
          worktree.path,
          localEnv,
          input,
        );
      // Submodule paths of the branch: they stay what they are, and nothing
      // under them is added.
      const gitlinks: { path: string; sha: string }[] = [];
      if (parent !== undefined) {
        for (const entry of git("ls-tree", "-r", "-z", parent).split("\0")) {
          const m = /^160000 commit ([0-9a-f]+)\t(.+)$/s.exec(entry);
          if (m) gitlinks.push({ sha: m[1] as string, path: m[2] as string });
        }
        inTree(["read-tree", parent]);
      } else inTree(["read-tree", "--empty"]);
      const changed = inTree(["ls-files", "-z", "--modified", "--others", "--exclude-standard"])
        .split("\0")
        .filter((path) => path !== "");
      const over = overLimits(worktree.path, [...new Set(changed)], {
        ...WIP_LIMITS,
        ...o.limits,
      });
      if (over) return none(`the work of ${o.branch} is not pushed: ${over}`);
      inTree(["add", "-A", "--ignore-errors"]);
      if (gitlinks.length > 0) {
        const under = (path: string): boolean =>
          gitlinks.some((link) => path === link.path || path.startsWith(`${link.path}/`));
        const staged = inTree(["ls-files", "-z", "--cached"]).split("\0").filter(under);
        if (staged.length > 0)
          inTree(["update-index", "--force-remove", "-z", "--stdin"], `${staged.join("\0")}\0`);
        for (const link of gitlinks)
          inTree(["update-index", "--add", "--cacheinfo", `160000,${link.sha},${link.path}`]);
        const filled = gitlinks
          .map((link) => link.path)
          .filter((path) => {
            const stat = lstatSync(join(worktree.path, path), { throwIfNoEntry: false });
            return (
              stat !== undefined &&
              (!stat.isDirectory() || readdirSync(join(worktree.path, path)).length > 0)
            );
          });
        if (filled.length > 0)
          leftOut = `left out, as submodule paths of the branch: ${filled.join(", ")}`;
      }
      const tree = git("write-tree");
      if (parent === undefined) commit = git("commit-tree", tree, "-m", o.message);
      else if (tree !== git("rev-parse", `${parent}^{tree}`))
        commit = git("commit-tree", tree, "-p", parent, "-m", o.message);
    }
    if (commit === undefined) return nothing;
    const dirty = commit !== parent;
    if (!dirty) {
      if (!onBranch || commit === tip) return { ...nothing, reason: leftOut };
      // A branch origin does not have and nothing on it: no empty branch is made.
      if (
        tip === undefined &&
        (!trusted || commit === hostCommit(`refs/remotes/origin/${o.baseBranch}`))
      )
        return { ...nothing, reason: leftOut };
    }
    o.beforePush?.();
    try {
      remote("push", "--quiet", url, `${commit}:refs/heads/${target}`);
    } catch (e) {
      return none(`git push of ${target} failed: ${firstLine(e)}`);
    }
    if (dirty && worktree && trusted && onBranch) {
      // The worktree's own git: its branch is the pushed commit, its files already are.
      const own = { ...hostEnv, ...IDENTITY };
      exec(["fetch", "--quiet", "--no-tags", gitDir, commit], o.hostRepo, own);
      exec(["update-ref", ref, commit, parent as string], o.hostRepo, own);
      exec(["reset", "--quiet"], worktree.path, own);
    }
    return { pushed: true, commit: dirty ? commit : null, ref: target, reason: leftOut };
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
