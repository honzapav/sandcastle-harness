import { CLEANUP_EXIT, type CleanupResult, type Liveness } from "../cleanup.mts";
import type { RunStatus, WipResult } from "../run-result.mts";
import { CommandError } from "./json.mts";

// `stop --run <id> --json`: ends a run for the Dispatcher and leaves nothing
// of it on the machine. In order:
//
// 1. A request is written into the run's log directory: the supervisor reads
//    it when the signal arrives and pushes the agent's unfinished work to the
//    batch branch (wip.mts) before it ends. A session ended any other way
//    (`stop` without `--json`, Ctrl-C) pushes nothing.
// 2. The tmux session is ended; the supervisor gets the signal, sends its
//    summary, runs hostPostStop and writes its result (`stopped`).
// 3. Once nothing of the run is alive: work that is not on origin yet (the
//    supervisor could not push it, or died before it tried) is pushed from
//    here, the same way. Then the cleanup removes what the run left
//    (cleanup.mts). When the work did not get to origin, the run's folder,
//    which holds it, is kept and named in `cleanup.left`; a later `stop`
//    tries the push again, and `cleanup --run <id>` removes the folder
//    whatever is in it.
// 4. The reply is the run's status plus what the cleanup did. When the
//    cleanup left something the run is stopped all the same, and the exit
//    code is the cleanup's 3 (stopExitCode).
//
// A run that already ended skips 1 and 2: the call is safe to repeat. A run
// whose launcher is still starting it has no session to end yet; the call is
// refused with exit 75 and repeated later.

/** What the cleanup did, as in `cleanup --run <id> --json`. */
export interface StopCleanup {
  removed: string[];
  left: string[];
  skipped: string[];
  /** Docker could not be asked what the run has: its containers and network may still be there. */
  dockerUnavailable: boolean;
}

export type StopReply = RunStatus & { cleanup: StopCleanup };

export interface StopDeps {
  runId: string;
  sessionAlive: () => boolean;
  /** Writes the stop request (run-result.mts). */
  requestStop: () => void;
  /** Ends the tmux session; false when tmux refused. */
  killSession: () => boolean;
  /** Whether the run is going on, as far as it can be told (cleanup.mts, runLiveness). */
  liveness: () => Liveness;
  /** How long the supervisor may take to end: its summary, the push and hostPostStop. */
  timeoutMs: number;
  /** `keepRunDir`: why the run's folder stays (cleanup.mts). */
  cleanup: (keepRunDir?: string) => Promise<CleanupResult>;
  status: () => RunStatus;
  /** Pushes the run's unfinished work from this process (wip.mts). Absent: nothing is tried. */
  pushWip?: (status: RunStatus) => Promise<WipResult>;
  /** Puts the outcome of that push on the run's record. */
  recordWip?: (wip: WipResult) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log?: (line: string) => void;
}

const POLL_MS = 500;
/** How the cleanup marks what it left because docker could not be asked (cleanup.mts). */
const DOCKER_LEFT = "docker: ";

/**
 * The exit code of `stop --json` for a reply: the run is stopped either way;
 * 3, as for `cleanup`, when something of it is still on the machine and
 * `cleanup --run <id>` has to be called again.
 */
export function stopExitCode(reply: StopReply): number {
  return reply.cleanup.left.length > 0 ? CLEANUP_EXIT.left : CLEANUP_EXIT.clean;
}

export async function stopRun(deps: StopDeps): Promise<StopReply> {
  if (deps.sessionAlive()) endSession(deps);
  else refuseWithoutSession(deps);
  await waitUntilOver(deps);
  const status = deps.status();
  const wip = await pushLeftWork(deps, status);
  const keep = keptFor(wip);
  // A refusal (another cleanup at work, the run started again) is the caller's to repeat.
  const cleaned = await deps.cleanup(keep);
  return {
    ...status,
    wip,
    cleanup: {
      removed: cleaned.removed,
      left: cleaned.left,
      skipped: cleaned.skipped,
      dockerUnavailable: cleaned.left.some((line) => line.startsWith(DOCKER_LEFT)),
    },
  };
}

const livenessUnknown = (runId: string, reason: string): CommandError =>
  new CommandError(
    "liveness-unknown",
    `Run ${runId} is not stopped or cleaned: ${reason}. Call stop again.`,
    { retryable: true },
  );

/** Asks the supervisor for the unfinished work and ends the session. */
function endSession(deps: StopDeps): void {
  deps.requestStop();
  if (!deps.killSession() && deps.sessionAlive())
    throw new CommandError(
      "stop-failed",
      `The tmux session of run ${deps.runId} could not be ended; the run goes on.`,
    );
  deps.log?.(`Run ${deps.runId}: session ended, waiting for the supervisor to finish.`);
}

/** No session: a run whose state is not known, or that is still being started, is not touched. */
function refuseWithoutSession(deps: StopDeps): void {
  const first = deps.liveness();
  if (first.state === "unknown") throw livenessUnknown(deps.runId, first.reason);
  if (first.state === "alive" && first.reason.startsWith("starting"))
    throw new CommandError(
      "run-starting",
      `Run ${deps.runId} is still being started (${first.reason}) and has no session to end yet; stop it again once it has one.`,
      { retryable: true },
    );
}

async function waitUntilOver(deps: StopDeps): Promise<void> {
  const deadline = deps.now() + deps.timeoutMs;
  for (let live = deps.liveness(); live.state !== "dead"; live = deps.liveness()) {
    if (live.state === "unknown") throw livenessUnknown(deps.runId, live.reason);
    if (deps.now() >= deadline)
      throw new CommandError(
        "stop-timeout",
        `Run ${deps.runId} is still ending after ${Math.round(deps.timeoutMs / 1000)} s (${live.reason}); nothing was cleaned up. Call stop again.`,
        { retryable: true },
      );
    await deps.sleep(POLL_MS);
  }
}

/** Why the run's folder stays: work that is not on origin, or left out of the push, is only there. */
function keptFor(wip: WipResult | null): string | undefined {
  if (wip?.pushed === false) return wip.reason ?? "the push failed";
  if (wip?.leftOut === true) return wip.reason ?? "something was left out of the push";
  return undefined;
}

/** What is not on origin yet is pushed from here; a run nobody knows has no branch to push. */
async function pushLeftWork(deps: StopDeps, status: RunStatus): Promise<WipResult | null> {
  if (status.wip?.pushed === true || status.branch === null || !deps.pushWip) return status.wip;
  let wip: WipResult;
  try {
    wip = await deps.pushWip(status);
  } catch (e) {
    wip = { pushed: false, commit: null, ref: null, reason: (e as Error).message, leftOut: false };
  }
  deps.recordWip?.(wip);
  deps.log?.(
    wip.pushed
      ? `Run ${deps.runId}: the unfinished work is on origin${wip.ref ? ` (${wip.ref})` : ""}.`
      : `Run ${deps.runId}: the unfinished work was not pushed: ${wip.reason}`,
  );
  return wip;
}
