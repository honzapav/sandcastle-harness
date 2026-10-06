import { spawnSync } from "node:child_process";
import { batchBranch, type HarnessConfig } from "./config.mts";

// Which batch branch a start works on. The dated name is computed at
// supervisor start, so a restart the next day opened a new branch and a new
// PR while the previous PR still waited for review, and the agent (syncing
// with main only) drifted from it. A start now continues on the newest
// batch branch that still has an open PR; a new dated branch is opened only
// when no batch is under review. SANDCASTLE_BRANCH pins one explicitly.

export interface BatchBranchChoice {
  branch: string;
  /** True when an open PR's branch was picked over today's dated name. */
  resumed: boolean;
}

/** Head branches of open PRs into mainBranch, via gh; empty when gh fails (offline, no auth). */
export function openPullRequestHeads(config: HarnessConfig, cwd: string = process.cwd()): string[] {
  const result = spawnSync(
    "gh",
    [
      "pr",
      "list",
      "--state",
      "open",
      "--base",
      config.mainBranch,
      "--limit",
      "100",
      "--json",
      "headRefName",
      "--jq",
      ".[].headRefName",
    ],
    { encoding: "utf8", cwd, stdio: ["ignore", "pipe", "ignore"] },
  );
  if (result.status !== 0) return [];
  return (result.stdout ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function resolveBatchBranch(
  config: HarnessConfig,
  openHeads: () => string[],
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): BatchBranchChoice {
  const dated = batchBranch(config, env, now);
  if (env.SANDCASTLE_BRANCH) return { branch: dated, resumed: false };
  const pattern = new RegExp(
    `^${config.branchPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\d{4}-\\d{2}-\\d{2}$`,
  );
  let heads: string[];
  try {
    heads = openHeads();
  } catch {
    heads = [];
  }
  // Dated names sort chronologically as strings. A merged or closed PR is
  // not in the list, so a reviewed batch never grows after its merge.
  const open = heads.filter((head) => pattern.test(head)).sort();
  const newest = open.at(-1);
  if (!newest || newest === dated) return { branch: dated, resumed: false };
  return { branch: newest, resumed: true };
}

// Which PRs a review phase reads. The agent sometimes opens a PR from a side
// branch of its own; reading only the batch branch's PR left those without a
// review. A snapshot of the open PRs at supervisor start is compared with the
// open PRs at review time: a PR that is new, or whose head moved, was opened
// or pushed to during the run. The batch branch's PR is always in.

export interface OpenPullRequest {
  number: number;
  head: string;
  headOid: string;
}

/** Open PRs into any base, from `gh pr list`; undefined when gh fails or prints no JSON array. */
export function listOpenPullRequests(
  ghOutput: (args: string[]) => string,
): OpenPullRequest[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      ghOutput([
        "pr",
        "list",
        "--state",
        "open",
        "--limit",
        "100",
        "--json",
        "number,headRefName,headRefOid",
      ]),
    );
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  return parsed
    .filter(
      (pr): pr is { number: number; headRefName: string; headRefOid: string } =>
        typeof pr?.number === "number" && typeof pr?.headRefName === "string",
    )
    .map((pr) => ({
      number: pr.number,
      head: pr.headRefName,
      headOid: String(pr.headRefOid ?? ""),
    }));
}

/**
 * PR numbers the review covers, ascending: the batch branch's PR plus every
 * open PR that was not open at `before`, or whose head commit changed since.
 * Without a snapshot (gh failed at start) only the batch branch's PR is in.
 */
export function reviewTargets(
  before: OpenPullRequest[] | undefined,
  now: OpenPullRequest[],
  batchBranch: string,
): number[] {
  const earlier = new Map((before ?? []).map((pr) => [pr.number, pr.headOid]));
  return now
    .filter(
      (pr) =>
        pr.head === batchBranch || (before !== undefined && earlier.get(pr.number) !== pr.headOid),
    )
    .map((pr) => pr.number)
    .sort((a, b) => a - b);
}
