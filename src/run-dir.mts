import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENT_REPO_PATH } from "./agentrepo.mts";
import { CLAUDE_HOME_PATH } from "./config.mts";
import { egressContainerName, egressNetworkName } from "./egress.mts";
import { ghConfigDir } from "./githubapp.mts";
import { HOST_POST_STOP_CLAIM_FILE } from "./host.mts";
import { SANDCASTLE_DIR } from "./install.mts";
import { LOGS_DIR, RUN_LOGS } from "./logs.mts";
import { DEFAULT_RUN_ID, parseRunId, RunIdError } from "./run-id.mts";

// Where a run keeps its things and what it names them. Several runs of one
// project go on at once in one clone of the repo (the shared clone: config,
// Dockerfile and the harness install are read from it), so everything a run
// writes or starts is its own: the agent's clone, logs (kept under the shared
// logs directory, so they outlive the run's directory), generated prompts,
// the hostPostStop claim, the gh config, the tmux socket, the Docker network
// and the proxy on it. Run r0 is a start without `--run-id` and keeps the
// paths and names the harness had before runs were numbered (ADR-0003).

/** Directory of the numbered runs, relative to the shared clone. */
export const RUNS_DIR = `${SANDCASTLE_DIR}/runs`;
/** Clones the orphans' cleanup kept because work in them is not on origin, one folder per run id. */
export const KEPT_DIR = `${RUNS_DIR}/kept`;

export interface RunPaths {
  runId: string;
  /** The run's directory, relative to the shared clone; r0: `.sandcastle` itself. Removed after a numbered run. */
  dir: string;
  /** Docker mode: the agent's clone of the repo (agentrepo.mts). */
  agentRepo: string;
  /** loop.log, egress.log, runs.jsonl, agent logs, archived sessions and prompts; a numbered run's: `.sandcastle/logs/runs/<run id>`. */
  logs: string;
  /** Directory of the generated prompt files. */
  prompts: string;
  /** Claim of the run's one hostPostStop (host.mts). */
  claim: string;
  /** Record of the ports reserved for the run (run-ports.mts); r0 has one only with perRunDatabase. */
  ports: string;
  /** Host mode: the agent's private Claude Code config dir. */
  claudeHome: string;
  /** Absolute; the gh config of a GitHub App loop (githubapp.mts), under the home. */
  ghDir: string;
  /** tmux socket and session. */
  tmux: string;
  /** Internal Docker network of the agent container. */
  network: string;
  /** Container of the egress proxy. */
  proxy: string;
}

export function runPaths(project: string, runId: string, home: string = homedir()): RunPaths {
  const id = parseRunId(runId);
  if (id === DEFAULT_RUN_ID) {
    return {
      runId: id,
      dir: SANDCASTLE_DIR,
      agentRepo: AGENT_REPO_PATH,
      logs: LOGS_DIR,
      prompts: SANDCASTLE_DIR,
      claim: `${LOGS_DIR}/${HOST_POST_STOP_CLAIM_FILE}`,
      ports: `${LOGS_DIR}/run-ports.json`,
      claudeHome: CLAUDE_HOME_PATH,
      ghDir: ghConfigDir(project, home),
      tmux: `sandcastle-${project}`,
      network: egressNetworkName(project),
      proxy: egressContainerName(project),
    };
  }
  const dir = `${RUNS_DIR}/${id}`;
  return {
    runId: id,
    dir,
    agentRepo: `${dir}/agent-repo`,
    // Outside the run's directory: the logs stay on the machine after the
    // run's directory is removed, and the prune of the shared logs directory
    // (logs.mts) compresses and ages them like every other run's.
    logs: `${LOGS_DIR}/${RUN_LOGS}/${id}`,
    prompts: `${dir}/prompts`,
    claim: `${dir}/${HOST_POST_STOP_CLAIM_FILE}`,
    ports: `${dir}/ports.json`,
    claudeHome: `${dir}/claude-home`,
    ghDir: `${ghConfigDir(project, home)}-${id}`,
    tmux: `sandcastle-${project}-${id}`,
    network: egressNetworkName(project, id),
    proxy: egressContainerName(project, id),
  };
}

/**
 * A numbered run's names are the project's with `-<run id>` appended. In a
 * project whose own name ends in `-r<number>` they could not be told from the
 * names of another project's runs, so such a project has run r0 only.
 */
export function assertRunNames(project: string, runId: string): void {
  if (parseRunId(runId) === DEFAULT_RUN_ID || !/-r[0-9]+$/.test(project)) return;
  throw new RunIdError(
    `Project "${project}" cannot have numbered runs: its name ends in -r<number>, so the tmux session, Docker network and proxy of run ${runId} would be named like those of another project's run. Rename the project in .sandcastle/config.json, or start it without --run-id.`,
  );
}

/** Ids of the numbered runs that have a directory in the repo, lowest first. */
export function listRunIds(repoRoot: string): string[] {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(join(repoRoot, RUNS_DIR), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && isNumberedRun(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

function isNumberedRun(name: string): boolean {
  try {
    return parseRunId(name) === name && name !== DEFAULT_RUN_ID;
  } catch {
    return false;
  }
}
