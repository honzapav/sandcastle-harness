import { existsSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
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

/** The first harness version with the Dispatcher's commands; `themes --json` names it as `minHarness`. */
export const DISPATCHER_COMMANDS_SINCE = "0.34.0";

/**
 * Whether the launcher at `path` has the Dispatcher's commands. To one from
 * before them `run` is the supervisor's own command: handed `run --theme …`
 * it would start a supervisor in the caller's foreground.
 */
export function launcherKnowsCommands(path: string): boolean {
  try {
    return existsSync(join(dirname(realpathSync(path)), "..", "src", "commands", "run.mts"));
  } catch {
    return false;
  }
}

/** The version of the harness the launcher at `path` belongs to, or "unknown". */
function launcherVersion(path: string): string {
  try {
    const file = join(dirname(realpathSync(path)), "..", "package.json");
    const version = (JSON.parse(readFileSync(file, "utf8")) as { version?: unknown }).version;
    return typeof version === "string" ? version : "unknown";
  } catch {
    return "unknown";
  }
}

/** The repo pins a harness from before the Dispatcher's commands: nothing is handed over to it. */
export function harnessTooOld(version: string): CommandError {
  return new CommandError(
    "harness-too-old",
    `The harness installed here (v${version}) is from before the Dispatcher's commands (v${DISPATCHER_COMMANDS_SINCE}); nothing was started. If .sandcastle/package.json already pins a newer harness, run ./.sandcastle/bootstrap.sh check once to install it; otherwise pin one there.`,
  );
}

/** The launcher the call was handed over to ended without an exit status. */
export function handOverEnded(signal: string | null): CommandError {
  return new CommandError(
    "handover-failed",
    `The harness this call was handed over to was ended by ${signal ?? "a signal"} before it answered.`,
  );
}

/** Why a JSON command is not handed over to the launcher at `path`, or nothing. */
export function handOverRefusal(json: boolean, path: string): CommandError | undefined {
  if (!json || launcherKnowsCommands(path)) return undefined;
  return harnessTooOld(launcherVersion(path));
}

/**
 * The exit code the launcher a call was handed over to ended with. A JSON
 * command whose launcher a signal ended before it answered is an error, so
 * that its reply is still given.
 */
export function handOverExit(
  json: boolean,
  ended: { status: number | null; signal: string | null; replied?: boolean },
): number {
  if (ended.status !== null) return ended.status;
  // Its reply is out already: a second object would break the one-object contract.
  if (json && ended.replied !== true) throw handOverEnded(ended.signal);
  return 1;
}

/** What a launcher a JSON call was handed over to printed, to pass on; a reply cut off at the buffer is an error. */
export function handOverReply(rerun: { stdout?: Buffer | null; error?: Error }): Buffer {
  if ((rerun.error as { code?: unknown } | undefined)?.code === "ENOBUFS")
    throw new CommandError(
      "handover-failed",
      "The reply of the harness this call was handed over to was larger than the launcher passes on; it was not passed on.",
    );
  return rerun.stdout ?? Buffer.alloc(0);
}
