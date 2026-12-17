import { writeSync } from "node:fs";
import {
  CleanupArgsError,
  CleanupBusyError,
  LivenessUnknownError,
  RunAliveError,
} from "../cleanup.mts";
import { ConfigError } from "../config.mts";
import { SessionRunningError, StartError } from "../launch.mts";
import { MainTreeError } from "../main-tree.mts";
import { RunIdError } from "../run-id.mts";
import { RunPortsError } from "../run-ports.mts";
import { InstallError, RETRYABLE_EXIT_CODE, RetryableStartError } from "../start-update.mts";
import { LockLostError, LockTimeoutError } from "../update-lock.mts";

// What the Dispatcher's commands (themes, run, status, stop) print: one JSON
// object with `schema: 1` on stdout and nothing else there. An error is such
// an object too, with a reason a program can switch on. Exit 75 means the
// same call can simply be repeated later; exit 2 is a call with wrong
// arguments; exit 1 any other error.

export const SCHEMA = 1;

export interface ErrorReply {
  schema: 1;
  error: { reason: string; message: string; retryable: boolean };
}

export interface DescribedError {
  reason: string;
  message: string;
  retryable: boolean;
  exitCode: number;
}

/** An error of one of the four commands, with its reason. */
export class CommandError extends Error {
  readonly reason: string;
  readonly retryable: boolean;
  readonly exitCode: number;
  constructor(
    reason: string,
    message: string,
    options: { retryable?: boolean; exitCode?: number } = {},
  ) {
    super(message);
    this.reason = reason;
    this.retryable = options.retryable ?? false;
    this.exitCode = options.exitCode ?? (this.retryable ? RETRYABLE_EXIT_CODE : 1);
  }
}

const retry = (reason: string, message: string): DescribedError => ({
  reason,
  message,
  retryable: true,
  exitCode: RETRYABLE_EXIT_CODE,
});
const fail = (reason: string, message: string, exitCode = 1): DescribedError => ({
  reason,
  message,
  retryable: false,
  exitCode,
});

/** The reason and exit code of anything a command threw. */
export function describeError(e: unknown): DescribedError {
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof CommandError)
    return { reason: e.reason, message, retryable: e.retryable, exitCode: e.exitCode };
  if (e instanceof RetryableStartError) return retry(e.reason, message);
  if (e instanceof LockTimeoutError) return retry("lock-timeout", message);
  if (e instanceof LockLostError) return retry("lock-lost", message);
  if (e instanceof CleanupBusyError) return retry("cleanup-busy", message);
  if (e instanceof RunAliveError) return retry("run-alive", message);
  if (e instanceof LivenessUnknownError) return retry("liveness-unknown", message);
  // Another run holds the ports now; a later start finds free ones.
  if (e instanceof RunPortsError) return retry("ports", message);
  if (e instanceof RunIdError || e instanceof CleanupArgsError) return fail("usage", message, 2);
  if (e instanceof ConfigError) return fail("config", message);
  // The run id is taken: a run is not started twice.
  if (e instanceof SessionRunningError) return fail("run-exists", message);
  if (e instanceof StartError || e instanceof MainTreeError || e instanceof InstallError)
    return fail("start-failed", message);
  return fail("internal", message);
}

export function errorReply(
  error: Pick<DescribedError, "reason" | "message" | "retryable">,
): ErrorReply {
  return {
    schema: SCHEMA,
    error: { reason: error.reason, message: error.message, retryable: error.retryable },
  };
}

/** The command's one line on stdout; written before the call returns, so an exit right after loses nothing. */
export function printJson(value: unknown): void {
  writeSync(1, `${JSON.stringify(value)}\n`);
}
