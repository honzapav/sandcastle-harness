import type { CleanupResult } from "../cleanup.mts";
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
// 4. The reply is the run's status plus what the cleanup did.
//
// A run that already ended skips 1 and 2: the call is safe to repeat. A run
// whose launcher is still starting it has no session to end yet; the call is
// refused with exit 75 and repeated later.

export type StopReply = RunStatus & { cleanup: Omit<CleanupResult, "runId"> };

export interface StopDeps {
  runId: string;
  /** Pid of the launcher that is starting the run now (a live start marker), or undefined. */
  starting: () => number | undefined;
  sessionAlive: () => boolean;
  /** Writes the stop request (run-result.mts). */
  requestStop: () => void;
  /** Ends the tmux session; false when tmux refused. */
  killSession: () => boolean;
  /** Why the run still counts as going on (cleanup.mts, runAliveReason), or undefined. */
  aliveReason: () => string | undefined;
  /** How long the supervisor may take to end: its summary, the push and hostPostStop. */
  timeoutMs: number;
  cleanup: () => Promise<CleanupResult>;
  status: () => RunStatus;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log?: (line: string) => void;
}

const POLL_MS = 500;

export async function stopRun(deps: StopDeps): Promise<StopReply> {
  const log = deps.log ?? (() => {});
  if (deps.sessionAlive()) {
    deps.requestStop();
    if (!deps.killSession() && deps.sessionAlive())
      throw new CommandError(
        "stop-failed",
        `The tmux session of run ${deps.runId} could not be ended; the run goes on.`,
      );
    log(`Run ${deps.runId}: session ended, waiting for the supervisor to finish.`);
  } else {
    const launcher = deps.starting();
    if (launcher !== undefined)
      throw new CommandError(
        "run-starting",
        `Run ${deps.runId} is still being started (launcher process ${launcher}) and has no session to end yet; stop it again once it has one.`,
        { retryable: true },
      );
  }
  const deadline = deps.now() + deps.timeoutMs;
  for (let alive = deps.aliveReason(); alive !== undefined; alive = deps.aliveReason()) {
    if (deps.now() >= deadline)
      throw new CommandError(
        "stop-timeout",
        `Run ${deps.runId} is still ending after ${Math.round(deps.timeoutMs / 1000)} s (${alive}); nothing was cleaned up. Call stop again.`,
        { retryable: true },
      );
    await deps.sleep(POLL_MS);
  }
  // A refusal (another cleanup at work, the run started again) is the caller's to repeat.
  const { runId: _runId, ...cleanup } = await deps.cleanup();
  return { ...deps.status(), cleanup };
}
