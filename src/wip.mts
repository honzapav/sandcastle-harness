import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { hostGitEnv } from "./agentrepo.mts";
import type { WipResult } from "./run-result.mts";

// A run that is stopped (`stop --run <id> --json`) leaves no work behind on
// the machine: what the agent had not committed goes to the batch branch on
// origin as one commit, with whatever commits it had not pushed. The run's
// clone is removed right after.
//
// In docker mode the worktree and its `.git` pointer were writable from the
// container, so git is never run inside it: the commit is built with the
// clone's own git dir (scrubbed by the caller), the worktree's files as the
// work tree and an index of its own. The worktree is found by the path the
// Sandcastle library gives it, and only a real directory inside the repo is
// read: a link planted at that path could name any directory of the host.

const GIT_TIMEOUT_MS = 120_000;

/** Who the commit is by: the harness, not the operator of the machine. */
const IDENTITY = {
  GIT_AUTHOR_NAME: "Sandcastle harness",
  GIT_AUTHOR_EMAIL: "sandcastle-harness@users.noreply.github.com",
  GIT_COMMITTER_NAME: "Sandcastle harness",
  GIT_COMMITTER_EMAIL: "sandcastle-harness@users.noreply.github.com",
};

/** Where the Sandcastle library checks `branch` out, in the repo it is given. */
export function worktreeOf(repo: string, branch: string): string {
  return join(repo, ".sandcastle", "worktrees", branch.replace(/\//g, "-"));
}

export interface WipOptions {
  /** The repo the agent's worktree belongs to: the run's clone (docker) or the host repo. */
  repo: string;
  branch: string;
  message: string;
  /** Host mode: nothing else wrote the worktree, so its branch and index are moved to the pushed commit. */
  trustedWorktree?: boolean;
  env?: NodeJS.ProcessEnv;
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

/**
 * Pushes the work of `branch` that origin does not have: the uncommitted
 * changes of its worktree as one commit, on top of the local branch. Never
 * throws, never forces; a push origin refuses changes nothing.
 */
export function pushWip(o: WipOptions): WipResult {
  const none = (reason: string): WipResult => ({ pushed: false, commit: null, reason });
  const worktree = ownWorktree(o.repo, o.branch);
  if (worktree && "reason" in worktree) return none(worktree.reason);
  const index = mkdtempSync(join(tmpdir(), "sandcastle-wip-"));
  try {
    const base = { ...hostGitEnv(o.env ?? process.env), GIT_TERMINAL_PROMPT: "0" };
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
    const gitDir = run(["rev-parse", "--absolute-git-dir"], o.repo, base);
    // Without a worktree there is nothing uncommitted: the branch goes as it is.
    const env = {
      ...base,
      ...IDENTITY,
      GIT_DIR: gitDir,
      GIT_INDEX_FILE: join(index, "index"),
      ...(worktree ? { GIT_WORK_TREE: worktree.path } : {}),
    };
    const git = (...args: string[]): string => run(args, worktree?.path ?? o.repo, env);
    const ref = `refs/heads/${o.branch}`;
    let tip: string;
    try {
      tip = git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
    } catch {
      return none(`the repo has no local branch ${o.branch}`);
    }
    let tree = "";
    if (worktree) {
      git("read-tree", tip);
      git("add", "-A");
      tree = git("write-tree");
    }
    const dirty = worktree !== undefined && tree !== git("rev-parse", `${tip}^{tree}`);
    const commit = dirty ? git("commit-tree", tree, "-p", tip, "-m", o.message) : tip;
    try {
      // gh serves the token of the environment (GH_TOKEN); a helper the
      // clone's config names is not asked.
      git(
        "-c",
        "credential.helper=",
        "-c",
        "credential.helper=!gh auth git-credential",
        "push",
        "--quiet",
        "origin",
        `${commit}:${ref}`,
      );
    } catch (e) {
      return none(`git push of ${o.branch} failed: ${firstLine(e)}`);
    }
    if (dirty && worktree && o.trustedWorktree) {
      // The worktree's own git: its branch is the pushed commit, its files already are.
      const own = { ...base, ...IDENTITY };
      run(["update-ref", ref, commit, tip], o.repo, own);
      run(["reset", "--quiet"], worktree.path, own);
    }
    return { pushed: true, commit: dirty ? commit : null, reason: null };
  } catch (e) {
    return none(`could not commit the work of ${o.branch}: ${firstLine(e)}`);
  } finally {
    rmSync(index, { recursive: true, force: true });
  }
}
