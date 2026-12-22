import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Account } from "./accounts.mts";
import { LOGS_DIR } from "./logs.mts";
import type { TokenUsage } from "./pricing.mts";
import type { RunPaths } from "./run-dir.mts";
import { DEFAULT_RUN_ID } from "./run-id.mts";
import { processStartedAt } from "./update-lock.mts";

// What a numbered run says about itself, for the Dispatcher's `status` and
// `stop` (commands/status.mts): where it stands while it goes on (state.json,
// rewritten by the supervisor), how it ended (result.json, written once, at
// the very end), how it was launched (launch.json, by `run --theme`) and that
// a `stop` asked for its unfinished work to be pushed (stop-request.json).
// All four are in the run's log directory, `.sandcastle/logs/runs/<run id>/`,
// which stays when the cleanup removes the run's own directory. Run r0 (a
// start without `--run-id`) writes none of them.

export const STATE_FILE = "state.json";
export const RESULT_FILE = "result.json";
export const LAUNCH_FILE = "launch.json";
export const STOP_REQUEST_FILE = "stop-request.json";
/** Whether a newer harness waits for the repo's runs to end, as the last start or check found it. */
const UPDATE_PENDING_PATH = `${LOGS_DIR}/harness-update.json`;

export type RunState =
  | "preparing"
  | "working"
  | "handing-over"
  | "done"
  | "failed"
  | "stopped"
  | "unknown";
export type RunPhase = "prepare" | "implement" | "review" | "fix" | "hand-over";
/**
 * `account-limit`: every Claude account was out and none came back soon; the
 * run saved its work and ended, and `resumeAt` says when another run of the
 * theme can go on with it. No failure of the theme or the machine.
 */
export type RunOutcome = "pr" | "no-change" | "failed" | "stopped" | "account-limit";
/**
 * Why a run is failed or unknown. `error`: the run's result says it failed;
 * `supervisor-gone`: its supervisor died without a result; `pid-stale`: its
 * supervisor is on record by its pid alone and too long silent; `launcher-gone`:
 * it was started and left nothing; `no-record`: nothing on this machine is on
 * record for it; `liveness-unknown`: whether it goes on cannot be told.
 */
export type RunCause =
  | "error"
  | "supervisor-gone"
  | "pid-stale"
  | "launcher-gone"
  | "no-record"
  | "liveness-unknown";
/**
 * Whose side a failed run failed on. `environment`: the machine or what the
 * run brings up on it (host ports that do not answer, the egress proxy or
 * GitHub that could not be set up or read from this machine, agent calls that
 * kept failing, a supervisor that crashed or died); another machine may well
 * do better. `theme`: the theme the run was given is not in the backlog any
 * more (its issue went to another theme); the caller's theme list is out of
 * date, not the machine. Null for every other failure (an account, a limit,
 * a deadline, a push GitHub refused) and every other outcome.
 */
export type RunFault = "environment" | "theme";

/**
 * How full the Claude account's windows are, as Claude Code's stream last
 * said: percent of the 5-hour window and of the fullest 7-day window, and
 * when that was read. A number the stream did not give is null.
 */
export interface AccountUse {
  name: string;
  fiveHour: number | null;
  sevenDay: number | null;
  at: string | null;
}

export interface RunPr {
  number: number;
  url: string;
}

/** Unfinished work a `stop` asked the run to push to its branch. */
export interface WipResult {
  /** True also when there was nothing to push (`ref` is null then). */
  pushed: boolean;
  commit: string | null;
  /** The branch on origin that took the work: the run's branch, or `sandcastle-wip/<run>/<slot>/<branch>` (slots 1 to 50, the first free one) when origin's branch had moved or is gone, or the work's base is not known. */
  ref: string | null;
  /** Why nothing was pushed; with `pushed`, what was left out or what went wrong after the push. */
  reason: string | null;
  /** Something of the worktree is not in the push (a submodule path the agent filled): the run's folder is kept. */
  leftOut: boolean;
}

/** The answer of `status --run <id> --json`, and the content of result.json. */
export interface RunStatus {
  schema: 1;
  runId: string;
  state: RunState;
  phase: RunPhase | null;
  startedAt: string | null;
  endedAt: string | null;
  branch: string | null;
  pr: RunPr | null;
  /** Files the branch changes against the main branch; null when not read. */
  changedFiles: string[] | null;
  /** GitHub lists at most 300 files of a comparison: true when the list may not be all of them. */
  changedFilesTruncated: boolean;
  costUsd: number | null;
  usage: TokenUsage | null;
  outcome: RunOutcome | null;
  reason: string | null;
  /** `no-change`: issues labelled as blocked, and issues that could not be labelled. */
  blocked: number[];
  blockFailed: number[];
  account: AccountUse | null;
  harnessUpdatePending: boolean;
  wip: WipResult | null;
  /** Why the run is failed or unknown; null in every other state. */
  cause: RunCause | null;
  /** Whose side a failed run failed on; null in every other state and for a failure of neither side. */
  fault: RunFault | null;
  /** Whether the machine booted after the run's supervisor or launcher started; null when not known. */
  machineRestarted: boolean | null;
  /** `account-limit`: when the first account is back, ISO; null for every other outcome. */
  resumeAt: string | null;
  /** Why the run's last review phase was skipped; null when it was not. */
  reviewSkipped: string | null;
}

/** What the supervisor knows of its run while it goes on. */
export interface RunFacts {
  branch: string | null;
  pr: RunPr | null;
  costUsd: number | null;
  usage: TokenUsage | null;
  account: AccountUse | null;
}

export const NO_FACTS: RunFacts = {
  branch: null,
  pr: null,
  costUsd: null,
  usage: null,
  account: null,
};

/** state.json. */
export interface RunProgress extends RunFacts {
  schema: 1;
  runId: string;
  /** The supervisor. */
  pid: number;
  pidStartedAt: string | null;
  startedAt: string;
  updatedAt: string;
  phase: RunPhase;
}

/** launch.json. */
export interface LaunchRecord {
  schema: 1;
  runId: string;
  theme: string;
  account: string | null;
  launchedAt: string;
}

const percent = (utilization: number): number => Math.round(utilization * 10_000) / 100;

/** The account's windows as the Dispatcher reads them; null without an account. */
export function accountUse(account: Account | undefined): AccountUse | null {
  if (!account) return null;
  const windows = account.info?.windows ?? [];
  const fiveHour = windows.find((window) => window.name === "five_hour");
  // Every other window is a 7-day one (accounts.mts); the fullest decides.
  const sevenDay = windows
    .filter((window) => window.name !== "five_hour")
    .sort((a, b) => b.utilization - a.utilization)[0];
  return {
    name: account.name,
    fiveHour: fiveHour ? percent(fiveHour.utilization) : null,
    sevenDay: sevenDay ? percent(sevenDay.utilization) : null,
    at:
      account.info && account.infoAt !== undefined ? new Date(account.infoAt).toISOString() : null,
  };
}

/**
 * How a loop end reads as a run's outcome. `end` is the loop's own word for
 * its end, `reason` the batch's `duvod` (`Empty batch:`, `No new commit:`,
 * `Push failed:`), when it has one.
 */
export function outcomeOf(o: {
  end: string;
  ok: boolean;
  reason?: string;
  pr: RunPr | null;
  resumeAt?: string;
}): {
  outcome: RunOutcome;
  reason: string | null;
} {
  if (o.end.startsWith("stopped by ")) return { outcome: "stopped", reason: o.end };
  if (o.resumeAt !== undefined)
    return { outcome: "account-limit", reason: o.reason ? `${o.end}. ${o.reason}` : o.end };
  if (o.reason?.startsWith("Push failed:")) return { outcome: "failed", reason: o.reason };
  if (!o.ok) return { outcome: "failed", reason: o.reason ? `${o.end}. ${o.reason}` : o.end };
  if (o.reason) return { outcome: "no-change", reason: o.reason };
  if (o.pr) return { outcome: "pr", reason: null };
  return { outcome: "no-change", reason: o.end };
}

/** A fault as result.json holds it; anything else (a result from before the field) is none. */
export function faultOf(value: unknown): RunFault | null {
  return value === "environment" || value === "theme" ? value : null;
}

/** The phase an agent call of this name is (`worker-1-2`, `review-1`, `fix-1-1`). */
export function phaseOfAgent(name: string): RunPhase {
  if (name.startsWith("review-")) return "review";
  if (name.startsWith("fix-")) return "fix";
  return "implement";
}

export function runFile(repoRoot: string, paths: RunPaths, file: string): string {
  return join(repoRoot, paths.logs, file);
}

/** Written aside and renamed in, so a reader never sees half of it. */
export function writeJsonFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const aside = `${path}.${process.pid}.tmp`;
  writeFileSync(aside, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(aside, path);
}

/** The object in a JSON file; undefined when there is none or it is no object. */
export function readJsonFile<T>(path: string): T | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as T)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the last start or check found a newer harness waiting; false when none has said. */
export function readUpdatePending(repoRoot: string): boolean {
  return readJsonFile<{ pending?: unknown }>(join(repoRoot, UPDATE_PENDING_PATH))?.pending === true;
}

export function writeUpdatePending(repoRoot: string, pending: boolean, detail?: string): void {
  writeJsonFile(join(repoRoot, UPDATE_PENDING_PATH), {
    pending,
    ...(detail === undefined ? {} : { detail }),
    at: new Date().toISOString(),
  });
}

/** What is left of an earlier use of the run id: a new launch starts clean. */
export function clearRunRecords(repoRoot: string, paths: RunPaths): void {
  if (paths.runId === DEFAULT_RUN_ID) return;
  for (const file of [STATE_FILE, RESULT_FILE, LAUNCH_FILE, STOP_REQUEST_FILE])
    rmSync(runFile(repoRoot, paths, file), { force: true });
}

export function stopRequested(repoRoot: string, paths: RunPaths): boolean {
  return readJsonFile(runFile(repoRoot, paths, STOP_REQUEST_FILE)) !== undefined;
}

/** What a run's end adds to what it knew while it went on. */
export interface RunEnd {
  /** The loop's own word for its end (finishLoop). */
  end: string;
  ok: boolean;
  /** The batch's `duvod`, when the batch ended without work. */
  reason?: string;
  blocked: number[];
  blockFailed: number[];
  changedFiles: string[] | null;
  wip: WipResult | null;
  /** Whose side the run failed on, when it failed (RunFault). */
  fault?: RunFault;
  /** The run ended because every account was out: when the first is back, ISO. */
  resumeAt?: string;
  reviewSkipped?: string;
}

export interface RunReport {
  /** False for run r0, which records nothing. */
  readonly active: boolean;
  /** Rewrites state.json with the phase and the facts. */
  update(phase: RunPhase, facts: RunFacts): void;
  /** Rewrites state.json, at most once a minute: the stream of a long agent call keeps it fresh. */
  touch(facts: () => RunFacts): void;
  /** Writes result.json; the first result stands. */
  finish(facts: RunFacts, end: RunEnd): void;
}

const TOUCH_EVERY_MS = 60_000;
/** What GitHub's compare API lists at most. */
const COMPARE_FILE_CAP = 300;

/** The supervisor's side: a numbered run's state.json and result.json. Never throws. */
export function createRunReport(
  repoRoot: string,
  paths: RunPaths,
  options: {
    now?: () => number;
    pid?: number;
    processStart?: (pid: number) => string | undefined;
    warn?: (line: string) => void;
  } = {},
): RunReport {
  const active = paths.runId !== DEFAULT_RUN_ID;
  const now = options.now ?? Date.now;
  const pid = options.pid ?? process.pid;
  const startedAt = new Date(now()).toISOString();
  let pidStartedAt: string | null | undefined;
  let phase: RunPhase = "prepare";
  let written = 0;
  let finished = false;
  const guarded = (what: string, write: () => void): void => {
    try {
      write();
    } catch (e) {
      options.warn?.(`Could not write the run's ${what}: ${(e as Error).message}`);
    }
  };
  const writeState = (facts: RunFacts): void => {
    if (!active || finished) return;
    pidStartedAt ??= (options.processStart ?? processStartedAt)(pid) ?? null;
    written = now();
    const state: RunProgress = {
      schema: 1,
      runId: paths.runId,
      pid,
      pidStartedAt,
      startedAt,
      updatedAt: new Date(written).toISOString(),
      phase,
      ...facts,
    };
    guarded(STATE_FILE, () => writeJsonFile(runFile(repoRoot, paths, STATE_FILE), state));
  };
  return {
    active,
    update(next, facts) {
      phase = next;
      writeState(facts);
    },
    touch(facts) {
      if (active && now() - written >= TOUCH_EVERY_MS) writeState(facts());
    },
    finish(facts, end) {
      if (!active || finished) return;
      finished = true;
      const { outcome, reason } = outcomeOf({ ...end, pr: facts.pr });
      const result: RunStatus = {
        schema: 1,
        runId: paths.runId,
        state: outcome === "failed" ? "failed" : outcome === "stopped" ? "stopped" : "done",
        phase: null,
        startedAt,
        endedAt: new Date(now()).toISOString(),
        branch: facts.branch,
        pr: facts.pr,
        changedFiles: end.changedFiles,
        changedFilesTruncated: (end.changedFiles?.length ?? 0) >= COMPARE_FILE_CAP,
        costUsd: facts.costUsd,
        usage: facts.usage,
        outcome,
        reason,
        blocked: end.blocked,
        blockFailed: end.blockFailed,
        account: facts.account,
        harnessUpdatePending: readUpdatePending(repoRoot),
        wip: end.wip,
        cause: outcome === "failed" ? "error" : null,
        fault: outcome === "failed" ? (end.fault ?? null) : null,
        // A fact of when status is asked: status reads it then.
        machineRestarted: null,
        resumeAt: outcome === "account-limit" ? (end.resumeAt ?? null) : null,
        reviewSkipped: end.reviewSkipped ?? null,
      };
      guarded(RESULT_FILE, () => writeJsonFile(runFile(repoRoot, paths, RESULT_FILE), result));
    },
  };
}
