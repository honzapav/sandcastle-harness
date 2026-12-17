import { CLEANUP_EXIT, type CleanupResult, type Liveness } from "../cleanup.mts";
import type { RunStatus } from "../run-result.mts";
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
// 3. Once nothing of the run is alive, the cleanup removes what it left
//    (cleanup.mts).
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
  cleanup: () => Promise<CleanupResult>;
  status: () => RunStatus;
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
  const log = deps.log ?? (() => {});
  const unknown = (reason: string): CommandError =>
    new CommandError(
      "liveness-unknown",
      `Run ${deps.runId} is not stopped or cleaned: ${reason}. Call stop again.`,
      { retryable: true },
    );
  if (deps.sessionAlive()) {
    deps.requestStop();
    if (!deps.killSession() && deps.sessionAlive())
      throw new CommandError(
        "stop-failed",
        `The tmux session of run ${deps.runId} could not be ended; the run goes on.`,
      );
    log(`Run ${deps.runId}: session ended, waiting for the supervisor to finish.`);
  } else {
    const first = deps.liveness();
    if (first.state === "unknown") throw unknown(first.reason);
    if (first.state === "alive" && first.reason.startsWith("starting"))
      throw new CommandError(
        "run-starting",
        `Run ${deps.runId} is still being started (${first.reason}) and has no session to end yet; stop it again once it has one.`,
        { retryable: true },
      );
  }
  const deadline = deps.now() + deps.timeoutMs;
  for (let live = deps.liveness(); live.state !== "dead"; live = deps.liveness()) {
    if (live.state === "unknown") throw unknown(live.reason);
    if (deps.now() >= deadline)
      throw new CommandError(
        "stop-timeout",
        `Run ${deps.runId} is still ending after ${Math.round(deps.timeoutMs / 1000)} s (${live.reason}); nothing was cleaned up. Call stop again.`,
        { retryable: true },
      );
    await deps.sleep(POLL_MS);
  }
  // A refusal (another cleanup at work, the run started again) is the caller's to repeat.
  const cleaned = await deps.cleanup();
  return {
    ...deps.status(),
    cleanup: {
      removed: cleaned.removed,
      left: cleaned.left,
      skipped: cleaned.skipped,
      dockerUnavailable: cleaned.left.some((line) => line.startsWith(DOCKER_LEFT)),
    },
  };
}
