import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Boot, lastSignBeforeBoot } from "../boot.mts";
import { type Liveness, RESOURCES_FILE } from "../cleanup.mts";
import type { RunPaths } from "../run-dir.mts";
import { DEFAULT_RUN_ID } from "../run-id.mts";
import {
  faultOf,
  LAUNCH_FILE,
  type LaunchRecord,
  RESULT_FILE,
  type RunPhase,
  type RunProgress,
  type RunState,
  type RunStatus,
  readJsonFile,
  readUpdatePending,
  runFile,
  STATE_FILE,
} from "../run-result.mts";
import { SCHEMA } from "./json.mts";

// `status --run <id> --json`: where a run stands, from what it wrote about
// itself (run-result.mts) and from what is alive. It reads and never writes.
//
// - result.json is the run's end, whatever else is there.
// - Otherwise state.json counts only while the supervisor that wrote it is
//   alive (pid and start time): a supervisor that is gone without a result
//   is a failed run, also when its tmux session still stands.
// - Without state.json a run that is alive is being prepared: its launcher
//   is starting it, or its session is up and the supervisor has not written
//   yet.
// - A run with something on record and nothing alive is failed; a run with
//   nothing at all is unknown, and so is one of which it cannot be told
//   whether it goes on (tmux could not be asked).

export interface StatusDeps {
  /** The shared clone. */
  repoRoot: string;
  paths: RunPaths;
  /** Whether the run is going on, as far as it can be told (cleanup.mts, runLiveness). */
  liveness: () => Liveness;
  /** Whether the recorded process is still that process (update-lock.mts, sameProcessAlive). */
  processAlive: (record: { pid: number; started?: string }) => boolean;
  /** When the machine last booted (boot.mts). */
  boot: Boot;
  now?: () => number;
}

/** How long a state written by a supervisor known by its pid alone speaks for that pid. */
const PID_ALONE_MAX_AGE_MS = 15 * 60_000;

const STATE_OF: Record<RunPhase, RunState> = {
  prepare: "preparing",
  implement: "working",
  review: "working",
  fix: "working",
  "hand-over": "handing-over",
};

export function runStatus(deps: StatusDeps): RunStatus {
  const { repoRoot, paths } = deps;
  const file = (name: string): string => runFile(repoRoot, paths, name);
  const now = deps.liveness();
  // A launcher is starting the run id again: what an earlier run of the id
  // left on record is not this run's.
  const restarting =
    paths.runId !== DEFAULT_RUN_ID && now.state === "alive" && now.reason.startsWith("starting");
  const result = restarting ? undefined : readJsonFile<RunStatus>(file(RESULT_FILE));
  // Whether an update waits is a fact of now, not of when the run ended.
  if (result?.schema === SCHEMA && typeof result.state === "string")
    return resultStatus(result, readUpdatePending(repoRoot));
  const base = emptyStatus(paths.runId, readUpdatePending(repoRoot));
  const state = restarting ? undefined : readJsonFile<RunProgress>(file(STATE_FILE));
  if (state && Number.isInteger(state.pid) && state.phase in STATE_OF)
    return progressStatus(deps, base, state, now);
  // The start clears the earlier run's result and state before it writes its
  // own launch record: while either is still there, the launch record is the
  // earlier run's too.
  const earlier = restarting && (existsSync(file(RESULT_FILE)) || existsSync(file(STATE_FILE)));
  const launch = earlier ? undefined : readJsonFile<LaunchRecord>(file(LAUNCH_FILE));
  return launchStatus(deps, base, launch, now);
}

function resultStatus(result: RunStatus, harnessUpdatePending: boolean): RunStatus {
  const failed = result.state === "failed";
  return {
    ...result,
    changedFilesTruncated: result.changedFilesTruncated === true,
    harnessUpdatePending,
    cause: failed ? "error" : null,
    fault: failed ? faultOf(result.fault) : null,
    // The run ended by itself: a later restart says nothing of it.
    machineRestarted: null,
    // A result from before the fields has neither.
    resumeAt: result.resumeAt ?? null,
    reviewSkipped: result.reviewSkipped ?? null,
  };
}

function emptyStatus(runId: string, harnessUpdatePending: boolean): RunStatus {
  return {
    schema: SCHEMA,
    runId,
    state: "unknown",
    phase: null,
    startedAt: null,
    endedAt: null,
    branch: null,
    pr: null,
    changedFiles: null,
    changedFilesTruncated: false,
    costUsd: null,
    usage: null,
    outcome: null,
    reason: null,
    blocked: [],
    blockFailed: [],
    account: null,
    harnessUpdatePending,
    wip: null,
    cause: null,
    fault: null,
    machineRestarted: null,
    resumeAt: null,
    reviewSkipped: null,
  };
}

/** What state.json says, as far as the supervisor that wrote it is still that process. */
function progressStatus(
  deps: StatusDeps,
  base: RunStatus,
  state: RunProgress,
  now: Liveness,
): RunStatus {
  const known: RunStatus = {
    ...base,
    startedAt: state.startedAt ?? null,
    branch: state.branch ?? null,
    pr: state.pr ?? null,
    costUsd: state.costUsd ?? null,
    usage: state.usage ?? null,
    account: state.account ?? null,
  };
  const pidAlive = deps.processAlive({ pid: state.pid, started: state.pidStartedAt ?? undefined });
  const stale = pidAlive && staleByPidAlone(deps, state, now);
  if (pidAlive && !stale) return { ...known, state: STATE_OF[state.phase], phase: state.phase };
  return {
    ...known,
    state: "failed",
    outcome: "failed",
    cause: stale ? "pid-stale" : "supervisor-gone",
    // Killed with the machine, out of memory, or by a crash it could not report.
    fault: "environment",
    // Its last sign of life is the last state it wrote.
    machineRestarted: lastSignBeforeBoot(
      state.pidStartedAt,
      state.updatedAt ?? state.startedAt,
      deps.boot,
    ),
    reason: stale
      ? `The run's supervisor is on record by its pid alone (process ${state.pid}), its state is older than ${PID_ALONE_MAX_AGE_MS / 60_000} minutes and the run is not seen alive; it left no result.`
      : `The run's supervisor (process ${state.pid}) is gone and left no result.`,
    // What the account stood at when the supervisor died says nothing of now.
    account: null,
  };
}

/**
 * Without a start time on record the pid may be another process by now: it
 * counts only while the state is fresh, or the run is seen alive.
 */
function staleByPidAlone(deps: StatusDeps, state: RunProgress, now: Liveness): boolean {
  if (typeof state.pidStartedAt === "string" && state.pidStartedAt !== "") return false;
  const age = (deps.now ?? Date.now)() - Date.parse(state.updatedAt ?? "");
  return !(age < PID_ALONE_MAX_AGE_MS) && now.state !== "alive";
}

/** No state.json: what the launch record and the run's liveness say. */
function launchStatus(
  deps: StatusDeps,
  base: RunStatus,
  launch: LaunchRecord | undefined,
  now: Liveness,
): RunStatus {
  const { runId } = deps.paths;
  const launched: RunStatus = {
    ...base,
    startedAt: launch?.launchedAt ?? null,
    branch: launch?.theme ?? null,
  };
  // A run that left only its launch: the launch is its last sign of life.
  const restarted = lastSignBeforeBoot(null, launch?.launchedAt, deps.boot);
  if (now.state === "alive")
    // Run r0 writes no state: its session is all there is to see.
    return runId === DEFAULT_RUN_ID
      ? { ...launched, state: "working" }
      : { ...launched, state: "preparing", phase: "prepare" };
  // tmux could not be asked: the run may be going on, so it is not failed.
  if (now.state === "unknown")
    return {
      ...launched,
      cause: "liveness-unknown",
      machineRestarted: restarted,
      reason: `The state of run ${runId} is not known: ${now.reason}.`,
    };
  if (launch !== undefined || leftResources(deps))
    return {
      ...launched,
      state: "failed",
      outcome: "failed",
      cause: "launcher-gone",
      fault: "environment",
      machineRestarted: restarted,
      reason: `Run ${runId} was started, is not going on and left no result.`,
    };
  return {
    ...base,
    cause: "no-record",
    reason: `Nothing on this machine is on record for run ${runId}.`,
  };
}

function leftResources(deps: StatusDeps): boolean {
  return (
    deps.paths.runId !== DEFAULT_RUN_ID &&
    existsSync(join(deps.repoRoot, deps.paths.dir, RESOURCES_FILE))
  );
}

/** The status for a human at the terminal. */
export function statusLines(status: RunStatus): string[] {
  const lines = [
    `run ${status.runId}: ${status.state}${status.outcome ? ` (${status.outcome})` : ""}`,
  ];
  if (status.branch)
    lines.push(
      `branch ${status.branch}${status.pr ? `, PR #${status.pr.number} ${status.pr.url}` : ""}`,
    );
  const spend: string[] = [];
  if (status.costUsd !== null) spend.push(`cost $${status.costUsd.toFixed(2)}`);
  if (status.account) {
    const pct = (value: number | null): string => (value === null ? "?" : `${value}%`);
    spend.push(
      `account ${status.account.name} (5h ${pct(status.account.fiveHour)}, 7d ${pct(status.account.sevenDay)})`,
    );
  }
  if (spend.length > 0) lines.push(spend.join(", "));
  if (status.reason) lines.push(status.reason);
  return lines;
}
