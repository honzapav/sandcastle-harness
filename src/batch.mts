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
    ["pr", "list", "--state", "open", "--base", config.mainBranch, "--limit", "100", "--json", "headRefName", "--jq", ".[].headRefName"],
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
  const pattern = new RegExp(`^${config.branchPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d{4}-\\d{2}-\\d{2}$`);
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
