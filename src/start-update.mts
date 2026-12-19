import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ActiveRun, describeRuns } from "./active-runs.mts";
import type { HarnessConfig } from "./config.mts";
import { ConfigError } from "./config.mts";
import {
  type HarnessInstallState,
  installIsStale,
  SANDCASTLE_DIR,
  SANDCASTLE_PACKAGE_PATH,
} from "./install.mts";
import { StartError } from "./launch.mts";
import { MainTreeError } from "./main-tree.mts";
import { assertRunNames } from "./run-dir.mts";
import { RunIdError } from "./run-id.mts";
import { RunPortsError } from "./run-ports.mts";
import { type DirLock, LockLostError, LockTimeoutError, UPDATE_LOCK_ENV } from "./update-lock.mts";

// What `start` and `check` do while they hold the update lock
// (update-lock.mts): bring the shared clone to origin/<main> and the harness
// install to what the clone pins. Every run of the repo reads that one
// install, at every theme, review and fix round, so:
//
// - a launcher that waited for the lock may be the old code over a new
//   install: it hands over to the launcher on disk before it does anything;
// - nothing is installed while a run of the repo is running or starting, and
//   a start makes its own run visible as starting before it lets go of the
//   lock;
// - before every step that changes something, the lock is asked whether it
//   is still held.
//
// The effects are passed in, so the order and the refusals are tested without
// git, npm or tmux (start-update.test.mts); cli.mts supplies the real ones.

/**
 * A start that could not go on now and can simply be started again: another
 * start holds something, or runs are going on. The launcher exits with
 * RETRYABLE_EXIT_CODE.
 */
export class RetryableStartError extends Error {
  /** Machine-readable, for a caller that reads the launcher's JSON (commands/json.mts). */
  readonly reason: string;
  constructor(message: string, reason = "refused") {
    super(message);
    this.reason = reason;
  }
}
/** EX_TEMPFAIL: start again later, nothing is wrong with the repo. */
export const RETRYABLE_EXIT_CODE = 75;

/** Starts the line a start prints when a newer harness waits for the repo's runs to end. */
export const UPDATE_PENDING = "Harness update pending:";

export interface UpdateSteps {
  command: "start" | "check";
  runId: string;
  config: Pick<
    HarnessConfig,
    "project" | "harnessUpdates" | "hostPreStart" | "hostPostStop" | "perRunDatabase"
  >;
  /** This launcher was handed over to by another one. */
  reexec: boolean;
  /** Whether the launcher on disk is another one than this process loaded. */
  launcherReplaced(): boolean;
  /** The repo's runs that are running or starting, this run's included. */
  activeRuns(): ActiveRun[];
  /** Makes this run visible as starting (run-state.mts). */
  markStarting(): void;
  /** A dispatched start's own refusals over what the live runs work; throws to refuse. */
  refuseActive?(active: ActiveRun[]): void;
  /** Fast-forwards the clone; true when HEAD moved. Calls `beforeChange` before each change. */
  checkMainTree(beforeChange: () => void): boolean;
  installState(): HarnessInstallState | null;
  /** `npm ci` in .sandcastle; the exit status. */
  npmCi(): number | null;
  /** With harnessUpdates "latest": a release newer than the install, or null. */
  pendingRelease(): string | null;
  /** Installs the newest release and hands over to it, or returns. */
  followLatestRelease(): void;
  /** `self`: this launcher's path again. `installed`: the repo's install. */
  handOver(to: "self" | "installed", reason: string): never;
  /** Throws when the update lock is not held any more. */
  assertHeld(): void;
  log(line: string): void;
}

const REPLACED = "Another start installed another harness while this one waited";

function handOverIfReplaced(steps: Pick<UpdateSteps, "launcherReplaced" | "reexec" | "handOver">) {
  if (!steps.launcherReplaced()) return;
  if (steps.reexec)
    throw new RetryableStartError(
      "The harness install changed again right after this start was handed over to it; start again.",
      "install-changed",
    );
  steps.handOver("self", REPLACED);
}

/** What keeps this start from becoming a run; nothing is marked or changed before it passes. */
/** True when the repo's runs share what its host hooks bring up, so only one may go on at a time. */
export function sharesStack(
  config: Pick<HarnessConfig, "hostPreStart" | "hostPostStop" | "perRunDatabase">,
): boolean {
  return config.hostPreStart.length + config.hostPostStop.length > 0 && !config.perRunDatabase;
}

function refuseStart(steps: UpdateSteps, active: ActiveRun[]): void {
  const { config, runId } = steps;
  assertRunNames(config.project, runId);
  const same = active.find((run) => run.runId === runId && run.state === "starting");
  if (same)
    throw new RetryableStartError(
      `Run ${runId} is already being started${same.pid === undefined ? "" : ` by process ${same.pid}`}; wait for that start to end.`,
      "run-starting",
    );
  // After a `stop` the run's supervisor goes on until its hostPostStop is
  // over; a new supervisor of the same run would share its directory, its
  // record and its stack with it.
  const ending = active.find((run) => run.runId === runId && run.state === "stopping");
  if (ending)
    throw new RetryableStartError(
      `Run ${runId} is not started yet: the supervisor of its last loop (process ${ending.pid}) is still finishing; start again when it has ended.`,
      "run-ending",
    );
  const others = active.filter((run) => run.runId !== runId);
  // Either way round: a start without a run id under a numbered run, or a
  // numbered one under any other.
  if (sharesStack(config) && others.length > 0)
    throw new RetryableStartError(
      `Run ${runId} is not started: this repo has hostPreStart/hostPostStop commands and perRunDatabase is false, so its runs share one stack, and the hostPostStop of one run would take it down under the other. Going on: ${describeRuns(others)}. Start again when it is over, or make the stack per run (perRunDatabase: true, see README, Runs).`,
      "shared-stack",
    );
  steps.refuseActive?.(active);
}

export function updateSharedClone(steps: UpdateSteps): void {
  steps.assertHeld();
  handOverIfReplaced(steps);
  const active = steps.activeRuns();
  if (steps.command === "start") {
    refuseStart(steps, active);
    steps.markStarting();
  }
  // Runs right before the install is compared, so the pin is the one just
  // pulled. When only the checkout moved, the same launcher is started again
  // so config.json is read from the pulled tree, not the one this process
  // loaded before the pull. That hand-over does not touch the install, so it
  // happens under running runs too.
  const pulled = steps.checkMainTree(() => steps.assertHeld());
  const state = steps.installState();
  const stale = state !== null && installIsStale(state, steps.config.harnessUpdates);
  const reread = (): void => {
    if (pulled && !steps.reexec) steps.handOver("self", "Pulled new commits");
  };
  if (active.length > 0) {
    reread();
    reportPending(steps, active, stale ? state : null, state);
  } else if (stale) reinstall(steps, state);
  else {
    reread();
    steps.followLatestRelease();
  }
}

/** Under runs nothing is installed; says what waits for them to end. */
function reportPending(
  steps: UpdateSteps,
  active: ActiveRun[],
  stale: HarnessInstallState | null,
  state: HarnessInstallState | null,
): void {
  const runs = describeRuns(active);
  if (state?.runningFromInstall)
    steps.log(
      `Runs of this repo are going on (${runs}): the harness stays at v${state.installed} until they end.`,
    );
  const until = `it is installed by the first start after every run of this repo has ended (going on: ${runs})`;
  const release = stale ? null : steps.pendingRelease();
  if (stale)
    steps.log(
      `${UPDATE_PENDING} ${SANDCASTLE_PACKAGE_PATH} pins harness v${stale.pinned}, the installed harness is v${stale.installed}; ${until}.`,
    );
  else if (release !== null)
    steps.log(
      `${UPDATE_PENDING} harness v${release} is released, the installed harness is v${state?.installed}; ${until}.`,
    );
}

/** `npm ci` to the pin just pulled, then the installed copy takes over. */
function reinstall(steps: UpdateSteps, state: HarnessInstallState): void {
  const mismatch = `${SANDCASTLE_PACKAGE_PATH} pins harness v${state.pinned}, the installed harness is v${state.installed}`;
  // A lockfile that still resolves the old sha leaves the install stale after
  // `npm ci`; that needs the regenerate step from README/Upgrade.
  const regenerate =
    `${mismatch} even after npm ci: the lockfile still resolves the old commit. Regenerate it:\n` +
    `  (cd ${SANDCASTLE_DIR} && rm -rf package-lock.json node_modules && npm install) and commit package.json + package-lock.json.`;
  if (steps.reexec) throw new InstallError(regenerate);
  steps.log(`${mismatch}; running npm ci in ${SANDCASTLE_DIR}.`);
  steps.assertHeld();
  const status = steps.npmCi();
  if (status !== 0)
    throw new InstallError(
      `npm ci in ${SANDCASTLE_DIR} failed (${status}); the harness stays at v${state.installed}.`,
    );
  const now = steps.installState();
  if (now === null || now.installed === state.installed) throw new InstallError(regenerate);
  steps.handOver("installed", `Harness v${now.installed} installed`);
}

/** The install could not be brought to the pin; the message says what to do. */
export class InstallError extends Error {}

/**
 * A config written for a newer harness fails before start or check could
 * update the harness, so the update comes first: the newer version reads the
 * config again. Under a run nothing is installed, and the start says why it
 * could not go on.
 */
export function updateForUnreadableConfig(
  steps: Pick<
    UpdateSteps,
    "reexec" | "launcherReplaced" | "activeRuns" | "followLatestRelease" | "handOver"
  > & { message: string; installedVersion: string },
): void {
  handOverIfReplaced(steps);
  const active = steps.activeRuns();
  if (active.length > 0)
    throw new RetryableStartError(
      `The installed harness v${steps.installedVersion} cannot read .sandcastle/config.json: ${steps.message}\n` +
        `A newer harness may read it, but none is installed while a run of this repo is going on (${describeRuns(active)}). Start again when it is over.`,
      "config-unreadable",
    );
  steps.followLatestRelease();
}

/**
 * Whether the launcher at `path` takes an update lock handed to it
 * (adoptDirLock). An older harness would wait for the lock its starter holds.
 */
export function launcherAdoptsLock(path: string): boolean {
  try {
    const source = join(dirname(realpathSync(path)), "..", "src", "update-lock.mts");
    return readFileSync(source, "utf8").includes("adoptDirLock");
  } catch {
    return false;
  }
}

/**
 * The exit status of the launcher for an error it reports as a message:
 * RETRYABLE_EXIT_CODE when nothing is wrong with the repo and the same start
 * will work later (another start holds a lock, runs are going on, every port
 * of the range is some run's), 1 when a retry does not fix it, undefined for
 * an error that is not the launcher's to word (a bug: it is thrown on).
 */
export function exitCodeFor(error: unknown): number | undefined {
  if (
    error instanceof RetryableStartError ||
    error instanceof LockTimeoutError ||
    error instanceof LockLostError ||
    error instanceof RunPortsError
  )
    return RETRYABLE_EXIT_CODE;
  if (
    error instanceof StartError ||
    error instanceof ConfigError ||
    error instanceof MainTreeError ||
    error instanceof RunIdError ||
    error instanceof InstallError
  )
    return 1;
  return undefined;
}

/**
 * Runs `run`, the launcher handed over to, with the update lock this process
 * holds. A launcher that takes a handed lock gets its generation in the
 * environment `run` is given, and this process stays the holder on record
 * while it waits; for any other launcher the lock is let go first, since it
 * would wait for it. Afterwards the lock is let go in any case: the copy may
 * have ended before it did.
 */
export function handOverWithLock<T>(
  lock: DirLock | undefined,
  adopts: boolean,
  run: (lockEnv: Record<string, string>) => T,
): T {
  if (lock === undefined) return run({});
  const pass = adopts && lock.held();
  if (!pass) lock();
  try {
    return run(pass ? { [UPDATE_LOCK_ENV]: String(lock.generation) } : {});
  } finally {
    lock();
  }
}
