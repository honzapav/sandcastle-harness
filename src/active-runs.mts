import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { listRunIds, runPaths } from "./run-dir.mts";
import { DEFAULT_RUN_ID } from "./run-id.mts";
import {
  byRunNumber,
  liveStartMarker,
  type ProcessProbe,
  startingRunIds,
  tmuxSessionAlive,
} from "./run-state.mts";
import { processAlive, processStartedAt, sameProcessAlive } from "./update-lock.mts";

// The runs of a repo that are going on, for every decision that must not be
// taken under a run: reinstalling the harness all runs read, starting a
// second run on a stack that is not per run, or starting a run again while
// its last supervisor is still taking its stack down.

export interface ActiveRun {
  runId: string;
  /**
   * `running`: its tmux session is alive. `starting`: a launcher is on its
   * way there. `stopping`: the session is gone and the supervisor it ran is
   * still finishing (hostPostStop, the end of the loop).
   */
  state: "running" | "starting" | "stopping";
  /** The tmux session the run has or will have; empty when the project is not known. */
  session: string;
  /** The launcher of a starting run, the supervisor of a stopping one. */
  pid?: number;
}

/** File of a numbered run's directory where its supervisor puts itself on record (cleanup.mts). */
const RESOURCES_FILE = "resources.json";

/**
 * The supervisor on record for a numbered run, when it is still that
 * process. The record is written by harness versions that clean up after
 * runs; without one nothing is known and nothing is held.
 */
function liveSupervisor(repoRoot: string, runId: string, probe: ProcessProbe): number | undefined {
  if (runId === DEFAULT_RUN_ID) return undefined;
  try {
    // The directory of a numbered run does not depend on the project.
    const file = join(repoRoot, runPaths("x", runId).dir, RESOURCES_FILE);
    const record = JSON.parse(readFileSync(file, "utf8")) as {
      pid?: unknown;
      pidStartedAt?: unknown;
    };
    if (!Number.isInteger(record?.pid)) return undefined;
    const pid = record.pid as number;
    const started = typeof record.pidStartedAt === "string" ? record.pidStartedAt : undefined;
    return sameProcessAlive(
      { pid, started },
      probe.alive ?? processAlive,
      probe.startedAt ?? processStartedAt,
    )
      ? pid
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The sandcastle sessions among `tmux list-sessions` lines
 * (`<name>\t<session path>`) that were started in the clone.
 */
export function sessionsIn(listed: string, repoRoot: string): string[] {
  const real = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  const root = real(repoRoot);
  return listed
    .split("\n")
    .map((line) => line.split("\t"))
    .filter(
      ([name, path]) =>
        name?.startsWith("sandcastle-") && path !== undefined && real(path) === root,
    )
    .map(([name]) => name as string);
}

/**
 * The tmux sessions of runs started in this clone, found without knowing the
 * project: every loop has a tmux server of its own on a socket named like
 * its session, and the session's start directory is the clone (cli.mts).
 */
export function cloneTmuxSessions(repoRoot: string): string[] {
  // Where tmux keeps its sockets: $TMUX_TMPDIR or /tmp, then tmux-<uid>.
  const dir = join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid?.() ?? ""}`);
  let sockets: string[];
  try {
    sockets = readdirSync(dir).filter((name) => name.startsWith("sandcastle-"));
  } catch {
    // No directory: no tmux server of this user was ever started.
    return [];
  }
  const found: string[] = [];
  for (const socket of sockets) {
    const listed = spawnSync(
      "tmux",
      ["-L", socket, "list-sessions", "-F", "#{session_name}\t#{session_path}"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 },
    );
    if (listed.status === 0) found.push(...sessionsIn(listed.stdout ?? "", repoRoot));
  }
  return [...new Set(found)];
}

/** The run id a session name ends in; r0 for a name without one. */
function runIdOfSession(name: string): string {
  return /-(r[1-9][0-9]*)$/.exec(name)?.[1] ?? DEFAULT_RUN_ID;
}

/**
 * Every run of the repo that is running, starting or stopping, lowest run id
 * first. Without `project` (a config that could not be read) the sessions
 * cannot be named: they are found by the clone they were started in.
 */
export function activeRuns(options: {
  repoRoot: string;
  project?: string;
  sessionAlive?: (name: string) => boolean;
  probe?: ProcessProbe;
  /** Without `project`: the tmux sessions started in this clone. */
  cloneSessions?: () => string[];
}): ActiveRun[] {
  const { repoRoot, project } = options;
  const probe = options.probe ?? {};
  const sessionAlive = options.sessionAlive ?? tmuxSessionAlive;
  const starting = startingRunIds(repoRoot, probe);
  const sessions = new Map<string, string>();
  if (project === undefined)
    for (const name of (options.cloneSessions ?? (() => cloneTmuxSessions(repoRoot)))())
      sessions.set(runIdOfSession(name), name);
  const ids = [
    ...new Set([
      ...(project === undefined ? [] : [DEFAULT_RUN_ID]),
      ...sessions.keys(),
      ...listRunIds(repoRoot),
      ...starting,
    ]),
  ].sort(byRunNumber);
  const runs: ActiveRun[] = [];
  for (const runId of ids) {
    const session = project === undefined ? "" : runPaths(project, runId).tmux;
    const found = sessions.get(runId);
    if (found !== undefined) runs.push({ runId, state: "running", session: found });
    else if (session !== "" && sessionAlive(session))
      runs.push({ runId, state: "running", session });
    else if (starting.includes(runId)) {
      const pid = liveStartMarker(repoRoot, runId, probe)?.pid;
      runs.push({ runId, state: "starting", session, ...(pid === undefined ? {} : { pid }) });
    } else {
      const pid = liveSupervisor(repoRoot, runId, probe);
      if (pid !== undefined) runs.push({ runId, state: "stopping", session, pid });
    }
  }
  return runs;
}

/** `r7 (running), r9 (starting)`: the runs as an error or a log line names them. */
export function describeRuns(runs: ActiveRun[]): string {
  return runs.map((run) => `${run.runId} (${run.state})`).join(", ");
}
