import { execFileSync, spawnSync } from "node:child_process";
import { hostGitEnv } from "./agentrepo.mts";
import type { HarnessConfig } from "./config.mts";

// The clone the launcher runs in is shared by every run of the repo: config,
// Dockerfile and the harness install are read from it, and each run copies
// the repo from it (agentrepo.mts). The check below is about that clone
// only. A numbered run's copy lives under .sandcastle/runs/<run id>/ (ignored
// by git, a repo of its own) and sits on its batch branch with the agent's
// commits; none of that is this check's business.

export class MainTreeError extends Error {}

export const FETCH_TIMEOUT_MS = 120_000;

// Git on the loop machine runs without hooks and fsmonitor (agentrepo.mts).
function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: hostGitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/**
 * The agent branches off HEAD of the shared clone, so HEAD must be exactly
 * origin/<main>: on the main branch, clean, fast-forwarded. A clone that is
 * AHEAD (local commits) is refused, otherwise those commits would leak into
 * the agent's batch PR. Returns whether the fast-forward moved HEAD.
 */
export function checkMainTree(
  config: Pick<HarnessConfig, "requireMain" | "mainBranch">,
  repoRoot: string = process.cwd(),
  options: {
    stdio?: "inherit" | "ignore";
    /** Called before each step that changes the clone (fetch, merge); throws to stop. */
    beforeChange?: () => void;
    fetchTimeoutMs?: number;
  } = {},
): boolean {
  if (!config.requireMain) return false;
  const stdio = options.stdio ?? "inherit";
  const main = config.mainBranch;
  const head = git(["rev-parse", "--abbrev-ref", "HEAD"], repoRoot);
  if (head !== main)
    throw new MainTreeError(`Main working tree must have '${main}' checked out (is on ${head}).`);
  if (git(["status", "--porcelain", "--untracked-files=no"], repoRoot) !== "") {
    throw new MainTreeError(
      "Main working tree has uncommitted changes to tracked files; commit, stash or discard them first.",
    );
  }
  const before = git(["rev-parse", "HEAD"], repoRoot);
  options.beforeChange?.();
  // A fetch that hangs (a dead connection) would hold the update lock against
  // every other start of the repo until the lock ages out.
  const timeoutMs = options.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;
  const fetch = spawnSync("git", ["fetch", "origin", main, "--quiet"], {
    cwd: repoRoot,
    stdio,
    env: hostGitEnv(),
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  if ((fetch.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT")
    throw new MainTreeError(
      `git fetch origin ${main} did not finish in ${Math.round(timeoutMs / 1000)} s; check the connection to origin and start again.`,
    );
  options.beforeChange?.();
  const merge = spawnSync("git", ["merge", "--ff-only", `origin/${main}`, "--quiet"], {
    cwd: repoRoot,
    stdio,
    env: hostGitEnv(),
  });
  if (merge.status !== 0)
    throw new MainTreeError(`Could not fast-forward ${main} to origin/${main}.`);
  if (git(["rev-parse", "HEAD"], repoRoot) !== git(["rev-parse", `origin/${main}`], repoRoot)) {
    const ahead = git(["rev-list", "--count", `origin/${main}..HEAD`], repoRoot);
    throw new MainTreeError(
      `HEAD is ahead of origin/${main} (${ahead} local commits). Push or drop them first.`,
    );
  }
  return git(["rev-parse", "HEAD"], repoRoot) !== before;
}
