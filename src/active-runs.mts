import { listRunIds, runPaths } from "./run-dir.mts";
import { DEFAULT_RUN_ID } from "./run-id.mts";
import {
  byRunNumber,
  liveStartMarker,
  type ProcessProbe,
  startingRunIds,
  tmuxSessionAlive,
} from "./run-state.mts";

// The runs of a repo that are going on, for every decision that must not be
// taken under a run: reinstalling the harness all runs read, or starting a
// second run on a stack that is not per run.

export interface ActiveRun {
  runId: string;
  /** `running`: its tmux session is alive. `starting`: a launcher is on its way there. */
  state: "running" | "starting";
  /** The tmux session the run has or will have; empty when the project is not known. */
  session: string;
  /** The launcher of a starting run. */
  pid?: number;
}

/**
 * Every run of the repo that is running or starting, lowest run id first.
 * Without `project` (a config that could not be read) the sessions cannot be
 * named and only the starts are seen.
 */
export function activeRuns(options: {
  repoRoot: string;
  project?: string;
  sessionAlive?: (name: string) => boolean;
  probe?: ProcessProbe;
}): ActiveRun[] {
  const { repoRoot, project } = options;
  const sessionAlive = options.sessionAlive ?? tmuxSessionAlive;
  const starting = startingRunIds(repoRoot, options.probe);
  const ids = [
    ...new Set([
      ...(project === undefined ? [] : [DEFAULT_RUN_ID, ...listRunIds(repoRoot)]),
      ...starting,
    ]),
  ].sort(byRunNumber);
  const runs: ActiveRun[] = [];
  for (const runId of ids) {
    const session = project === undefined ? "" : runPaths(project, runId).tmux;
    if (session !== "" && sessionAlive(session)) runs.push({ runId, state: "running", session });
    else if (starting.includes(runId)) {
      const pid = liveStartMarker(repoRoot, runId, options.probe)?.pid;
      runs.push({ runId, state: "starting", session, ...(pid === undefined ? {} : { pid }) });
    }
  }
  return runs;
}

/** `r7 (running), r9 (starting)`: the runs as an error or a log line names them. */
export function describeRuns(runs: ActiveRun[]): string {
  return runs.map((run) => `${run.runId} (${run.state})`).join(", ");
}
