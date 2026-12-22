import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { run } from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import { noSandbox } from "@ai-hero/sandcastle/sandboxes/no-sandbox";
import {
  type Account,
  type Pick as AccountPick,
  AccountPool,
  accountsFromEnv,
  LimitGuard,
  nearLimit,
  type Reset,
  resetAt,
  resetOf,
  switchPercentFor,
} from "./accounts.mts";
import { loopAgent } from "./agent.mts";
import { hostGitEnv, prepareAgentRepo, scrubAgentRepo } from "./agentrepo.mts";
import { ghAuthorLookup, loginForms, resolveTrustedAuthors, trustedJqDef } from "./authors.mts";
import { type Settled, type SettleOptions, settleBackups } from "./backups.mts";
import {
  type Backlog,
  fixRoundTargets,
  isLoopPr,
  isThemeBranch,
  listOpenPullRequests,
  movedTheme,
  type OpenPullRequest,
  openPullRequestHeads,
  planThemes,
  READY_ISSUE_LIMIT,
  readBacklog,
  readyIssueSearch,
  resolveBatchBranch,
  reviewTargets,
  type Theme,
  themeNote,
  themesInScope,
} from "./batch.mts";
import {
  type BatchPr,
  blockIssues,
  createBatchBranch,
  createDraftPr,
  dropFalseClosesOfBatchPr,
  findBatchPr,
  GH_TIMEOUT_MS,
  ghRunner,
  gitRunner,
  localBranchState,
  markBatchPrReady,
  notReadyReason,
  remoteBranchSha,
  SUBPROCESS_MAX_BUFFER,
  syncCloses,
} from "./batchpr.mts";
import {
  type IterationOutcome,
  IterationWatcher,
  isStuck,
  nextStuckState,
  type StuckState,
} from "./bounds.mts";
import {
  containersMounting,
  DOCKER_ASK_TIMEOUT_MS,
  networkContainers,
  readRunResources,
  recordRunContainers,
  runLabels,
  writeGhDirMarker,
  writeRunResources,
} from "./cleanup.mts";
import { applyEnvOverrides, batchBranch, type HarnessConfig, REVIEW_ONLY_ENV } from "./config.mts";
import {
  createEgressRuntime,
  type EgressOptions,
  type EgressRuntime,
  effectiveAllowlist,
  egressProxyEnv,
  egressTunnelPorts,
  resolveHostPorts,
} from "./egress.mts";
import { type GithubAuth, startGithubAuth } from "./githubapp.mts";
import { hostCommandEnv, resetHostPostStopClaim, runHostPostStop } from "./host.mts";
import { installedHarnessVersion } from "./install.mts";
import { closedIssues, formatIssues } from "./issues.mts";
import { isAuthError, isLimitError, namesAccountLimit, parseResetAt } from "./limit.mts";
import { LOGS_DIR, pruneLogs } from "./logs.mts";
import { createNotifier } from "./notify.mts";
import { createNotifyGate } from "./notifygate.mts";
import { batchOwnCommits } from "./own-commits.mts";
import {
  formatPlan,
  openChoice,
  type PlanInputs,
  type PlanProposal,
  planBatch,
  planInputs,
  proposalHolds,
} from "./plan.mts";
import {
  describeSkip,
  describeWait,
  ghPredecessorFacts,
  type PredecessorFacts,
  predecessorMap,
  type ThemeChoice,
  type Wait,
  waitOrUnknown,
  workableThemes,
} from "./predecessors.mts";
import { resolveModelPrice, type TokenUsage } from "./pricing.mts";
import {
  blockingTargetsIn,
  COMPLETE_SIGNAL,
  FIX_DONE_SIGNAL,
  FIX_NEEDED_SIGNAL,
  fixTargetsIn,
  ISSUE_DONE_SIGNAL,
  outsideFindingsIn,
  PLAN_DONE_SIGNAL,
  planProposalIn,
  REVIEW_DONE_SIGNAL,
  writeFixPrompt as writeFixPromptFile,
  writePlanPrompt as writePlanPromptFile,
  writePrompt as writePromptFile,
  writeReviewPrompt as writeReviewPromptFile,
} from "./prompt.mts";
import {
  type Backup,
  type Restored,
  type RestoreOptions,
  restoreBackup,
  restoredNote,
  restoreEarlierRun,
} from "./restore.mts";
import { ReviewRecords } from "./review-record.mts";
import { KEPT_DIR, runPaths } from "./run-dir.mts";
import { DEFAULT_RUN_ID, parseRunId, RUN_ID_ENV } from "./run-id.mts";
import { DB_NAME_ENV, DB_PORT_ENV, expandRunEnv, runEnvFrom } from "./run-ports.mts";
import {
  type AccountUse,
  accountUse,
  createRunReport,
  NO_FACTS,
  phaseOfAgent,
  type RunFacts,
  type RunFault,
  type RunPhase,
  stopRequested,
  type WipResult,
} from "./run-result.mts";
import { createRunLog, loopId, type SessionRecord } from "./runlog.mts";
import { revealsSecret, usableSecret } from "./secret-exposure.mts";
import {
  redact,
  rememberHeader,
  rememberSecret,
  secretEnvForAgent,
  takeNotifySecrets,
} from "./secrets.mts";
import { provisionSettingsCommand, writeSettings } from "./settings.mts";
import { sequentialSetup } from "./setup.mts";
import { collectBatchSummary, formatBatchSummary } from "./summary.mts";
import { HEADER_ENV, PROFILE_ENV, telemetryEnv } from "./telemetry.mts";
import { fileOutsideFindings } from "./triage.mts";
import { acquireDirLock, LockTimeoutError } from "./update-lock.mts";
import {
  addUsage,
  costOf,
  formatCost,
  formatIterationLine,
  formatRunTotals,
  formatUsage,
  issueNumberIn,
  readSessionText,
  sessionDurationMs,
  subagentCountIn,
  subagentUsageOf,
  ZERO_USAGE,
} from "./usage.mts";
import {
  createWebhook,
  type HeartbeatOptions,
  type LoopEvent,
  loopEventBody,
  machineName,
  RUN_TAG_ENV,
  repoFromRemoteUrl,
  startHeartbeat,
  takeWebhookSecret,
} from "./webhook.mts";
import {
  type AgentContainers,
  type BackupKind,
  cloneBranch,
  cloneDirs,
  confirmAgentStopped,
  leftWorkMessage,
  pushWip,
  wipMessage,
  worktreeOf,
} from "./wip.mts";

// Supervisor: run() in a limit-survival loop. The loop never runs on extra
// usage: a call that bills as extra usage or hits a Claude subscription limit
// is aborted, its account is set aside until the reset, and the loop goes on
// on the next account, waiting only when every account is out. Started by
// the launcher inside tmux (`sandcastle-loop run`).

const LIMIT_FALLBACK_MS = 30 * 60_000;
// Exponential backoff for non-limit failures, ~5 h in total.
const FAILURE_BACKOFFS_MIN = [5, 10, 20, 40, 80, 160];
/** How long a run's detailed logs stay on the machine. */
const LOG_MAX_AGE_MONTHS = 12;
/** How long the log housekeeping may hold a loop start up. */
const LOG_PRUNE_BUDGET_MS = 30_000;
/** Tries of the sandbox's services before a numbered run starts, and the time between them. */
const STARTUP_PROBES = 3;
const STARTUP_PROBE_GAP_MS = 5_000;
/** Waits before the work in the clone is tried to be saved again, in minutes. */
const SAVE_RETRIES_MIN = [5, 10, 20];
/** The longest reset a numbered run waits for to finish a PR; the Dispatcher stops a run after 12 hours. */
const FINISH_WAIT_MS = 10 * 3_600_000;

function log(message: string): void {
  console.log(`[loop ${new Date().toISOString()}] ${secretFree(message)}`);
}

/** Text safe to log, notify or record: no secret the loop holds, the current GitHub token included. */
function secretFree(text: string): string {
  return redact(text, [process.env.GH_TOKEN]);
}

/** `1 fix round`, `2 fix rounds`. */
function roundsText(rounds: number): string {
  return `${rounds} fix round${rounds === 1 ? "" : "s"}`;
}

/** `body` with every string value made secretFree. */
function secretFreeStrings(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(body).map(([key, value]) => [
      key,
      typeof value === "string" ? secretFree(value) : value,
    ]),
  );
}

/**
 * The loop writes to a pipe into `tee` (loopCommand in cli.mts), and the
 * signal that stops the loop (Ctrl-C in the pane, the SIGHUP of `stop`)
 * reaches `tee` too. Without this, the next log line after `tee` is gone
 * ends the supervisor on an unhandled EPIPE in the middle of its loop end,
 * hostPostStop included. Lines written after that are lost; the loop goes on.
 */
export function surviveClosedOutput(stream: NodeJS.WritableStream): void {
  stream.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code === "EPIPE" || e.code === "ERR_STREAM_DESTROYED") return;
    throw e;
  });
}

/**
 * The supervisor's own stop signals. Every delivery reaches the handler, not
 * only the first: a second Ctrl-C (or a runner's second SIGTERM) during the
 * loop end would otherwise get the default action and kill the supervisor in
 * the middle of hostPostStop; the handler waits for the end already under way
 * instead. hostPostStopTimeoutSeconds bounds that wait. The closed-output
 * guard comes with the first signal, the one that takes `tee` down; before
 * it a dead `tee` still ends the loop visibly.
 */
export function installStopSignals(handler: (signal: string) => Promise<void>): void {
  let guarded = false;
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const)
    process.on(signal, () => {
      if (!guarded) {
        guarded = true;
        surviveClosedOutput(process.stdout);
        surviveClosedOutput(process.stderr);
      }
      void handler(signal);
    });
}

/** `owner/name` of origin in the host repo; empty when origin is not a GitHub url. */
function originUrlOf(repoRoot: string): string {
  try {
    return git(["remote", "get-url", "origin"], repoRoot);
  } catch {
    return "";
  }
}

const originRepoOf = (repoRoot: string): string => repoFromRemoteUrl(originUrlOf(repoRoot));

/** A sandbox or agent provider: the library gives the container the environment of both. */
type WithEnv = { env?: Record<string, string> };

/** Why an account is out and until when; `busy`: the API only turned the request away, nothing says the account is out. */
type Limit = Reset & { reason: string; busy?: boolean };

// A synchronous call that never returns stops the heartbeat, maxHours and the
// stop signals with it, so every gh and git call here has a time limit.
const BOUNDED = {
  timeout: GH_TIMEOUT_MS,
  killSignal: "SIGKILL",
  maxBuffer: SUBPROCESS_MAX_BUFFER,
} as const;

function git(args: string[], cwd?: string): string {
  return execFileSync("git", args, { encoding: "utf8", cwd, ...BOUNDED }).trim();
}

// Progress is measured by movement of the batch branch ref, not by run()'s
// return value.
function branchTip(branch: string, cwd: string): string {
  try {
    return git(["rev-parse", "--verify", "--quiet", branch], cwd);
  } catch {
    return "";
  }
}

// Sandcastle names its log file after the branch and the run name; the
// supervisor has to build the same path itself because passing `logging` (for
// the stream events) means passing the path too. Run numbers restart at every
// loop start and sandcastle appends to the file, so the loop start is part of
// the name: a restart on the same branch opens new files instead of mixing
// its sessions into the previous start's.
export function agentLogPath(
  repoRoot: string,
  branch: string,
  loopStartedAt: Date,
  name: string,
  logsDir: string = LOGS_DIR,
): string {
  return resolve(
    repoRoot,
    logsDir,
    `${branch.replace(/[/\\:*?"<>|]/g, "-")}-${loopId(loopStartedAt)}-${name}.log`,
  );
}

function requireToken(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is not set; the launcher reads it from the Keychain inside the tmux command`,
    );
  }
  return value;
}

/**
 * Sandcastle removes the run's worktree after the agent ended; an agent that
 * pruned the worktree's admin entry from inside the container (its paths
 * differ there) makes that removal fail and run() reject, although the
 * agent's work is done and pushed.
 */
function isWorktreeCleanupError(message: string): boolean {
  return /is not a working tree/i.test(message);
}

/**
 * The result of an agent run that rejected on the worktree cleanup after it
 * ended: its streamed text, and the first of `signals` in it (sandcastle's
 * own order of precedence). Rethrows any other error, a stream without a
 * signal, and a run whose work `done()` does not confirm.
 */
function afterCleanupFailure(
  error: unknown,
  streamed: string,
  signals: string | string[],
  done: () => boolean,
): AgentRunResult {
  const signal = (Array.isArray(signals) ? signals : [signals]).find((s) => streamed.includes(s));
  if (!isWorktreeCleanupError((error as Error).message) || signal === undefined || !done())
    throw error;
  return { stdout: streamed, completionSignal: signal, iterations: [], commits: [] };
}

/** Collects the agent's streamed text: a rejected run() returns none of it. */
function textCollector(): {
  onAgentStreamEvent: (event: { type: string; message?: string }) => void;
  text: () => string;
} {
  let text = "";
  return {
    onAgentStreamEvent: (event) => {
      if (event.type === "text") text += `${event.message}\n`;
    },
    text: () => text,
  };
}

const prList = (numbers: number[]) => numbers.map((pr) => `#${pr}`).join(" ");

/**
 * Sandcastle takes the first signal of the list the output contains: a
 * review that asks for a fix round must not end as done because it also
 * echoed the done signal.
 */
function reviewSignalsFor(maxFixRounds: number): string | string[] {
  return maxFixRounds > 0 ? [FIX_NEEDED_SIGNAL, REVIEW_DONE_SIGNAL] : REVIEW_DONE_SIGNAL;
}

/** `#419 #420`: the open PRs whose merge the skipped themes wait for, ascending. */
function unmergedPrsOf(skipped: ThemeChoice["skipped"]): number[] {
  const prs = skipped.flatMap((skip) => skip.waits.flatMap((w) => (w.pr ? [w.pr] : [])));
  return [...new Set(prs)].sort((a, b) => a - b);
}

/** Every PR has a review whose time `reviewedAt` gives (ISO, "" for none) at or after `since`. */
function reviewedSince(prs: number[], reviewedAt: (pr: number) => string, since: number): boolean {
  return (
    prs.length > 0 &&
    prs.every((pr) => {
      const at = Date.parse(reviewedAt(pr));
      return Number.isFinite(at) && at >= since;
    })
  );
}

/**
 * The PRs a fix round takes: those the reviewer named, as far as it
 * reviewed them, else every PR it reviewed. Without any list (gh failing)
 * the reviewer's word is all there is, except in a numbered run (`ownOnly`):
 * a PR it named there may be another run's. `ignored` are the named ones dropped.
 */
function resolveFixTargets(
  named: number[],
  reviewed: number[],
  ownOnly: boolean,
): { targets: number[]; ignored: number[] } {
  if (reviewed.length === 0)
    return ownOnly ? { targets: [], ignored: named } : { targets: named, ignored: [] };
  const kept = named.filter((pr) => reviewed.includes(pr));
  return {
    targets: kept.length > 0 ? kept : reviewed,
    ignored: named.filter((pr) => !reviewed.includes(pr)),
  };
}

/** A single-iteration phase's usage: its iterations and their subagents. */
function usageOfRun(result: AgentRunResult): TokenUsage {
  return result.iterations.reduce(
    (total, iteration) =>
      addUsage(addUsage(total, iteration.usage), subagentUsageOf(iteration.sessionFilePath)),
    ZERO_USAGE,
  );
}

/** What one iteration's captured session says; the session fields are undefined when it was not captured. */
function iterationFacts(iteration: AgentIteration): {
  usage: TokenUsage;
  issue?: number;
  durationMs?: number;
  subagents?: number;
} {
  const session = readSessionText(iteration.sessionFilePath);
  const usage = addUsage(
    addUsage(ZERO_USAGE, iteration.usage),
    subagentUsageOf(iteration.sessionFilePath),
  );
  if (session === undefined) return { usage };
  return {
    usage,
    issue: issueNumberIn(session),
    durationMs: sessionDurationMs(session),
    subagents: subagentCountIn(session),
  };
}

/** Sandcastle reports commits and the signal per call, not per iteration: they go on its last iteration. */
function callEnd(
  result: AgentRunResult,
  index: number,
): { completionSignal?: string; commits: string[] } {
  if (index !== result.iterations.length - 1) return { commits: [] };
  return {
    completionSignal: result.completionSignal,
    commits: result.commits.map((commit) => commit.sha),
  };
}

/** Whether the iteration closed `issue`, as far as the stream showed. */
function closedFor(issue: number | undefined, outcome: IterationOutcome): boolean | undefined {
  return issue !== undefined && issue === outcome.issue ? outcome.closed : undefined;
}

/** The slice of sandcastle's per-iteration result the supervisor reads. */
export interface AgentIteration {
  readonly sessionId?: string;
  readonly sessionFilePath?: string;
  readonly usage?: TokenUsage;
}

/** The slice of sandcastle's run() result the supervisor reads. */
export interface AgentRunResult {
  stdout: string;
  completionSignal?: string | undefined;
  iterations: AgentIteration[];
  /** SHAs only; the messages come from git (the worktree shares the repo's object store). */
  commits: { sha: string }[];
}

/** How often the containers on the run's network go on its record while the agent works. */
const CONTAINER_RECORD_MS = 10_000;
const CONTAINER_FIRST_RECORD_MS = 3_000;

function unrefAfter(ms: number, fn: () => void): () => void {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return () => clearTimeout(timer);
}

/** Injection points for tests; production uses the defaults. */
export { batchOwnCommits };

export interface SupervisorDeps {
  runAgent?: (options: Parameters<typeof run>[0]) => Promise<AgentRunResult>;
  exit?: (code: number) => never;
  sleep?: (ms: number) => Promise<void>;
  /** Runs `gh` on the host (labelling a stuck issue). */
  gh?: (args: string[]) => void;
  /** Full commit message of a SHA in the repo; "" when unreadable. */
  commitMessage?: (sha: string) => string;
  /** The SHAs that are the batch's own work, not mainBranch merged in; production: batchOwnCommits. */
  ownCommits?: (shas: string[]) => string[];
  /** Clock for the maxHours deadline. */
  now?: () => number;
  /** Compresses and removes old run logs at start; production works on .sandcastle/logs. */
  pruneLogs?: typeof pruneLogs;
  /** Head branches of open PRs (`--review-only`, a pinned branch); production asks gh. */
  openPullRequestHeads?: () => string[];
  /** The issues themes are chosen from; production asks gh. */
  backlog?: () => Backlog | undefined;
  /** Runs `gh` on the host and returns its trimmed stdout; throws when gh fails. */
  ghOutput?: (args: string[]) => string;
  /** Docker mode: the agent's own clone, ready for a run; returns its path. */
  prepareAgentRepo?: (repoRoot: string, mainBranch: string, agentRepoPath: string) => string;
  scrubAgentRepo?: (repoRoot: string, agentRepoPath: string) => void;
  /** Registers the handler for a stop by signal (tmux kill-session, Ctrl-C); production uses process signals. */
  onStopSignal?: (handler: (signal: string) => Promise<void>) => void;
  /** Docker mode with egress on: the allowlist proxy; production starts it with docker. */
  egress?: EgressRuntime;
  /**
   * Full ids of the run's containers right now: `network` set, the ones on
   * the run's network, otherwise (egress off) the ones mounting `dirs`, the
   * run's clone. Production asks docker (cleanup.mts).
   */
  runContainers?: (where: { network?: string; dirs: string[] }) => Promise<string[]>;
  /** How long the end of an agent run waits for that answer; production: one docker question's limit. */
  runContainersWaitMs?: number;
  /** Builds the proxy from the run's options when `egress` is not given; production: createEgressRuntime. */
  createEgress?: (options: EgressOptions) => EgressRuntime;
  /** The webhook's HTTP client; production uses the global fetch. */
  fetch?: typeof fetch;
  /** The heartbeat's timer; production uses an unref'd setInterval. */
  every?: HeartbeatOptions["every"];
  /** Calls `fn` once after `ms` unless the returned function is called first (callTimeoutMinutes); production uses an unref'd setTimeout. */
  after?: (ms: number, fn: () => void) => () => void;
  /** This machine's name for the webhook; production asks the OS. */
  hostname?: () => string;
  /** git for the batch PR's branch bookkeeping, in `cwd`; production runs git with a 60 s timeout. */
  batchGit?: (args: string[], cwd: string) => string;
  /** Issue states and the open PRs that close them, for the predecessor rule; production asks gh. */
  predecessorFacts?: (backlog: Backlog) => PredecessorFacts;
  /** The loop's GitHub identity (token from the launcher or the App's renewed tokens); production: startGithubAuth. */
  startGithubAuth?: typeof startGithubAuth;
  /** Pushes a stopped run's unfinished work to its branch; production: wip.mts. */
  pushWip?: (options: Parameters<typeof pushWip>[0]) => WipResult | Promise<WipResult>;
  /** Lays the work an earlier run of the branch saved into the clone. */
  restoreEarlierRun?: (options: RestoreOptions) => Restored | undefined;
  /** The same for work this start saved between two agent calls. */
  restoreBackup?: (options: RestoreOptions, backup: Backup) => Restored | undefined;
  /** Says which backups origin's batch branch holds. */
  settleBackups?: (options: SettleOptions) => Settled;
  /** Stops the run's containers; why that is not confirmed, or nothing (wip.mts). */
  confirmAgentStopped?: (containers: AgentContainers) => Promise<string | undefined>;
}

/** Set by the loop once its notifier exists; reports nothing for the loop's own exit. */
interface CrashReport {
  report?: (error: unknown) => Promise<void>;
}

/**
 * The loop as the launcher runs it. An error that leaves the supervisor
 * outside its own end is in no webhook event and no summary, so the notify
 * command hears of it before the process fails.
 */
export async function runSupervisorReportingCrash(
  baseConfig: HarnessConfig,
  repoRoot: string = process.cwd(),
  deps: SupervisorDeps = {},
): Promise<never> {
  const crash: CrashReport = {};
  try {
    return await runSupervisor(baseConfig, repoRoot, deps, crash);
  } catch (e) {
    await crash.report?.(e);
    throw e;
  }
}

export async function runSupervisor(
  baseConfig: HarnessConfig,
  repoRoot: string = process.cwd(),
  deps: SupervisorDeps = {},
  crash: CrashReport = {},
): Promise<never> {
  const baseRunAgent = deps.runAgent ?? run;
  const baseExit: (code: number) => never = deps.exit ?? process.exit;
  // Whatever ends the loop ends the heartbeat with it.
  let stopHeartbeat = (): void => {};
  let stopGithub = (): void => {};
  let revokeGithub = (): Promise<void> => Promise.resolve();
  // Set once the loop exits: a failure handler that catches the exit (an
  // injected exit throws) passes it on instead of taking it for a failure.
  let exiting = false;
  const exit: (code: number) => never = (code) => {
    exiting = true;
    stopHeartbeat();
    stopGithub();
    return baseExit(code);
  };
  const wait = deps.sleep ?? ((ms: number) => sleep(ms));
  const gh =
    deps.gh ?? ((args: string[]) => void execFileSync("gh", args, { stdio: "ignore", ...BOUNDED }));
  const commitMessage =
    deps.commitMessage ??
    ((sha: string) => {
      try {
        return git(["show", "-s", "--format=%B", sha], hostSide());
      } catch {
        return "";
      }
    });
  const ghOutput =
    deps.ghOutput ??
    ((args: string[]) =>
      execFileSync("gh", args, {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        ...BOUNDED,
      }).trim());
  const now = deps.now ?? Date.now;
  const after = deps.after ?? unrefAfter;
  const loopStartedAt = new Date(now());
  const ownConfig = applyEnvOverrides(baseConfig);
  // The run this supervisor is (run-dir.mts): the launcher passes its id and,
  // when it reserved ports for it, the run's variables. Without an id it is
  // run r0, with the paths and names of a loop before runs were numbered.
  const paths = runPaths(ownConfig.project, parseRunId(process.env[RUN_ID_ENV]));
  // A numbered run is the Dispatcher's: it orders the themes and reads the
  // run's state and result (run-result.mts), so the run asks no model for an
  // order (`plan`) and sends no webhook report. The repo's notify command
  // still hears of it.
  const config: HarnessConfig =
    paths.runId === DEFAULT_RUN_ID
      ? ownConfig
      : { ...ownConfig, plan: undefined, webhook: undefined };
  const runVars = runEnvFrom(process.env);
  const promptsDir = paths.runId === DEFAULT_RUN_ID ? undefined : paths.prompts;
  const writePrompt = (
    ...[c, root, trusted, note, issues]: Parameters<typeof writePromptFile>
  ): string => writePromptFile(c, root, trusted, note, issues, promptsDir);
  const writeReviewPrompt = (
    ...[c, root, trusted, prs]: Parameters<typeof writeReviewPromptFile>
  ): string => writeReviewPromptFile(c, root, trusted, prs, promptsDir);
  const writeFixPrompt = (
    ...[c, root, trusted, prs, round]: Parameters<typeof writeFixPromptFile>
  ): string => writeFixPromptFile(c, root, trusted, prs, round, promptsDir);
  const writePlanPrompt = (
    ...[c, root, trusted, issues]: Parameters<typeof writePlanPromptFile>
  ): string => writePlanPromptFile(c, root, trusted, issues, promptsDir);
  // A numbered run puts itself on record before it starts anything: a
  // cleanup after a crash tells by this process whether the run is over, and
  // by the rest what to take away (cleanup.mts).
  writeRunResources(repoRoot, config.project, paths.runId, {
    pid: process.pid,
    db:
      runVars[DB_NAME_ENV] !== undefined
        ? { name: runVars[DB_NAME_ENV], port: Number(runVars[DB_PORT_ENV]) }
        : null,
  });
  // What `status` reads of a numbered run: where it stands (state.json) and
  // how it ended (result.json). `runFacts` grows as the loop learns its
  // branch, PR and account; an end before that reports what there is.
  const report = createRunReport(repoRoot, paths, { now, warn: log });
  let runPhase: RunPhase = "prepare";
  let runFacts: () => RunFacts = () => NO_FACTS;
  let runWip: WipResult | null = null;
  // Why the last review phase was skipped.
  let reviewSkipped: string | undefined;
  // Set when a numbered run ends because every account is out for longer than it waits.
  let accountResumeAt: string | undefined;
  // The run ended with work in its clone that origin's batch branch does not have.
  let leftInClone = false;
  // What keeps the sandbox from its services (egress.hostPorts the proxy
  // cannot reach: the scratch database hostPreStart started), in a sentence,
  // or nothing. Set once the proxy exists; before, nothing is known.
  let environmentFault: () => Promise<string | undefined> = async () => undefined;
  // What a run leaves uncommitted when it ends; set once the run's clone is known.
  let pushLeftWork: ((backup?: BackupKind) => Promise<WipResult>) | undefined;
  report.update(runPhase, runFacts());
  // A new loop gets a hostPostStop run of its own (see the claim in host.mts).
  resetHostPostStopClaim(repoRoot, paths.claim);
  // The loop end in progress: every way out waits for it instead of starting
  // a second one (a signal during the normal end's hostPostStop, say).
  let ending: Promise<void> | undefined;
  // Set once everything the batch summary reads exists; a loop that ends
  // before that sends no summary, as it never did, but runs hostPostStop.
  let summaryReady = false;
  // Set once the notifier exists. The trusted-author check runs before it,
  // so a loop that ends there logs a hostPostStop failure without notifying.
  let notifierReady = false;
  // The stack hostPreStart brought up is already running, so a signal ends
  // the loop through its one end (stopBySignal) from here on: setup, a
  // --review-only start and the runs alike. Node holds a signal that has a
  // listener until the next await. The awaits before the notifier and
  // lastRunId exist (issuing the GitHub token, the end of a start with no
  // trusted author) are covered: the handler then ends the loop without
  // reading either.
  const onStopSignal = deps.onStopSignal ?? installStopSignals;
  onStopSignal((signal) => stopBySignal(signal));
  // Docker mode: the agent works in a clone of its own (agentrepo.mts), never
  // in the host repo's .git. Its git dir is writable from the container, so
  // every git call of this process and of sandcastle's on the host (they
  // inherit process.env) runs with hooks and fsmonitor off. Host mode has no
  // container: the agent's git is the host's, hooks included.
  const inContainer = config.sandbox !== "host";
  if (inContainer) Object.assign(process.env, hostGitEnv(process.env));
  const prepare = (root: string, mainBranch: string): string =>
    (deps.prepareAgentRepo ?? prepareAgentRepo)(root, mainBranch, paths.agentRepo);
  let agentRepo = repoRoot;
  const scrub = (root: string): void =>
    (deps.scrubAgentRepo ?? scrubAgentRepo)(root, paths.agentRepo);
  // The container can write the clone's git config, and git runs commands a
  // config names: the config is put back before each git call made here.
  const hostSide = (): string => {
    if (inContainer) scrub(repoRoot);
    return agentRepo;
  };
  const ownCommits =
    deps.ownCommits ??
    ((shas: string[]) => batchOwnCommits((args) => git(args, hostSide()), shas, config.mainBranch));
  const tipOf = (name: string): string => {
    try {
      return branchTip(name, hostSide());
    } catch {
      return "";
    }
  };
  // The gh calls of the webhook and the batch PR: stderr in the error, 60 s at most.
  const ghBatch = deps.ghOutput ?? ghRunner(repoRoot);
  // A renewed token no agent may hold (githubapp.mts): the call that is
  // running ends, and with it the loop, before its last token runs out.
  let brokenIdentity: string | undefined;
  const breakCall = new AbortController();
  // Before the first gh call: with an App, GH_TOKEN exists once issued.
  let github: GithubAuth;
  try {
    github = await (deps.startGithubAuth ?? startGithubAuth)(config, {
      log,
      now,
      every: deps.every,
      onRefused: (message) => {
        brokenIdentity = message;
        breakCall.abort(new Error(`GitHub: ${message}`));
      },
      repository: config.githubApp ? originRepoOf(repoRoot) : undefined,
      // A numbered run's gh config is its own: the end of one run removes
      // the directory, and another run's agent would lose its token with it.
      ...(paths.runId === DEFAULT_RUN_ID ? {} : { dir: paths.ghDir }),
    });
  } catch (e) {
    log(`GitHub: ${(e as Error).message}`);
    await finishLoop("stopped before the first run", `0/${config.maxRuns}`, false, "environment");
    exit(1);
  }
  // The directory's name is also run r0's of a project named
  // `<project>-<run id>`: a cleanup removes only one this run marked.
  if (config.githubApp && paths.runId !== DEFAULT_RUN_ID)
    writeGhDirMarker(paths.ghDir, config.project, paths.runId, repoRoot);
  stopGithub = github.stop;
  revokeGithub = () => github.revoke?.() ?? Promise.resolve();
  await haltIfEnding();
  // Issue text by anyone else never reaches a prompt: the repo may be
  // public, and a comment the agent reads is an instruction to it. Resolved
  // once: the prompts and filters below are built from this list.
  const lookup = (args: string[]): string | undefined => {
    try {
      return ghOutput(args) || undefined;
    } catch (e) {
      log(`gh ${args.join(" ")} failed: ${(e as Error).message}`);
      return undefined;
    }
  };
  const trusted = resolveTrustedAuthors(config.trustedAuthors, ghAuthorLookup(lookup));
  if (trusted.logins.length === 0) {
    log(
      "No trusted issue author: neither the private repo's access list nor the repo owner could be resolved and trustedAuthors is not set, so the agent would see no issue text. Set trustedAuthors in .sandcastle/config.json or check gh on this machine.",
    );
    // Before the notifier and lastRunId exist (the theme, and so the branch
    // events name, needs the trusted authors): the end logs only.
    await finishLoop("stopped before the first run", `0/${config.maxRuns}`, false, "environment");
    exit(1);
  }
  trusted.logLines.forEach((line) => {
    log(line);
  });

  // One PR carries one theme. A pin to a branch that is no theme's, and a
  // review-only start, work on no theme: the pin is the operator's explicit
  // choice of one branch for everything.
  const reviewOnly = process.env[REVIEW_ONLY_ENV] === "1";
  const pinned = process.env.SANDCASTLE_BRANCH || undefined;
  const scope = process.env.SANDCASTLE_SCOPE ?? "";
  const themed = !reviewOnly && (pinned === undefined || isThemeBranch(config, pinned));
  const backlogNow = deps.backlog ?? (() => readBacklog(ghBatch, config.labels, trusted.logins));
  const factsOf =
    deps.predecessorFacts ?? ((backlog: Backlog) => ghPredecessorFacts(ghOutput, backlog.ready));
  // Why the last theme choice skipped themes: each skipped theme's issues
  // wait for a predecessor (predecessors.mts), so no branch, draft or agent
  // call is spent on them. Their issues stay ready for a later start.
  let waitingThemes: string[] = [];
  let waitingSkips: ThemeChoice["skipped"] = [];
  // The batch plan (plan.mts), made again at every theme choice: what the
  // choice read, the model's last proposal with what it was made from, and
  // the plan as the log and the webhook show it.
  let planRead:
    | { themes: Theme[]; backlog: Backlog; predecessors: Map<number, number[]> }
    | undefined;
  let proposal: { made: PlanInputs; value: PlanProposal } | undefined;
  let planText: string | undefined;
  let planReason: string | undefined;
  // The themes of the last read in plan order; a proposal counts while no
  // issue it ordered changed and none was added.
  const orderThemes = (): Theme[] => {
    if (!planRead) return [];
    const { themes, backlog, predecessors } = planRead;
    const holds = proposal && proposalHolds(proposal.made, planInputs(themes, backlog));
    const plan = planBatch(themes, backlog, predecessors, holds ? proposal?.value : undefined);
    planText = formatPlan(plan);
    planReason = plan.reason;
    if (plan.themes.length > 0) log(`Batch plan: ${planText}. Order: ${planReason}.`);
    return plan.themes.map((entry) => entry.theme);
  };
  // The themes `narrow` leaves (scope, pin), without those that only wait.
  const planNow = (narrow: (themes: Theme[]) => Theme[]): Theme[] | undefined => {
    const backlog = backlogNow();
    const prs = listOpenPullRequests(ghOutput);
    if (!backlog || !prs) return undefined;
    const predecessors = predecessorMap(backlog);
    const choice = workableThemes(
      narrow(planThemes(config, backlog, prs)),
      predecessors,
      factsOf(backlog),
    );
    for (const skip of choice.skipped) log(describeSkip(skip));
    waitingSkips = choice.skipped;
    waitingThemes = choice.skipped.map(
      (skip) => `${skip.theme.branch}: ${skip.waits.map(describeWait).join("; ")}`,
    );
    planRead = { themes: choice.workable, backlog, predecessors };
    return orderThemes();
  };
  // Where the pinned theme's issue went, read from the whole backlog.
  const pinnedThemeMoved = (pin: string): string | undefined => {
    const backlog = backlogNow();
    const prs = listOpenPullRequests(ghOutput);
    return backlog && prs ? movedTheme(config, pin, planThemes(config, backlog, prs)) : undefined;
  };
  // What the themes left in the backlog wait for, when the loop ends on them:
  // a human has to merge (or unblock), so the end is no "backlog empty".
  const waitingFor = (): string => {
    const prs = unmergedPrsOf(waitingSkips);
    return prs.length > 0 ? `unmerged PRs ${prList(prs)}` : "open issues";
  };
  const planned = themed
    ? planNow((themes) =>
        pinned ? themes.filter((t) => t.branch === pinned) : themesInScope(themes, scope),
      )
    : undefined;
  let theme: Theme | undefined = planned?.[0];
  const batch =
    themed && !pinned
      ? { branch: batchBranch(config), resumed: false }
      : resolveBatchBranch(
          config,
          deps.openPullRequestHeads ?? (() => openPullRequestHeads(config, repoRoot)),
        );
  let branch = theme?.branch ?? batch.branch;
  const resumed = theme?.resumed ?? batch.resumed;
  if (resumed) log(`Continuing on ${branch}: its PR into ${config.mainBranch} is still open.`);
  // The batch as the loop webhook reports it: its PR, the issues this start
  // closed (the PR gets a Closes line for each), and what it cost so far.
  // `trackPr`: the harness keeps the batch PR (a backlog at start);
  // `openedDraft`: it opened the draft in this start.
  let batchPr: BatchPr | undefined;
  let trackPr = false;
  let openedDraft = false;
  const closedInBatch = new Set<number>();
  // Issues earlier themes of this start closed; `postup` counts the start.
  let closedEarlier = 0;
  let summarySince = loopStartedAt;
  let batchCostUsd: number | undefined;
  let batchOk: boolean | undefined;
  // Why the batch ended without work from this start, and what happened to
  // its issues, for the batch-summary event (endWithoutWork).
  let batchReason: string | undefined;
  let batchBlocked: number[] = [];
  // Issues this start labelled blocked for being left open twice (markBlocked).
  const stuckBlocked = new Set<number>();
  let batchBlockFailed: number[] = [];
  // Commits the agent made for the current theme in this start.
  let themeCommits = 0;
  // Set when the loop ends with themes left that wait for a merge: the PRs.
  let batchWaitingPrs: number[] | undefined;
  let openAtStart: number | undefined;
  let batchUsage: TokenUsage | undefined;
  // The account the loop is on, once there is a pool of them.
  let accountNow: () => AccountUse | null = () => null;
  runFacts = () => ({
    branch,
    pr: batchPr ? { number: batchPr.number, url: batchPr.url } : null,
    costUsd: batchCostUsd === undefined ? null : Math.round(batchCostUsd * 1e4) / 1e4,
    usage: batchUsage ?? null,
    account: accountNow(),
  });
  const addCost = (usd: number | undefined, usage?: TokenUsage): void => {
    if (usd !== undefined) batchCostUsd = (batchCostUsd ?? 0) + usd;
    if (usage) batchUsage = addUsage(batchUsage ?? ZERO_USAGE, usage);
    report.update(runPhase, runFacts());
  };
  const progress = (): string => {
    const done = closedEarlier + closedInBatch.size;
    return openAtStart === undefined ? String(done) : `${done}/${Math.max(openAtStart, done)}`;
  };
  const batchGit = deps.batchGit ?? ((args: string[], cwd: string) => gitRunner(cwd)(args));
  const ghQuiet = (args: string[]): string | undefined => {
    try {
      return ghBatch(args) || undefined;
    } catch {
      return undefined;
    }
  };
  const originRepo = (): string => {
    try {
      return repoFromRemoteUrl(batchGit(["remote", "get-url", "origin"], repoRoot));
    } catch {
      return "";
    }
  };
  const webhookSecret = takeWebhookSecret();
  if (config.webhook && !webhookSecret)
    log(
      `webhook is configured but its secret is empty; the loop runs without it. Check the Keychain entry ${config.webhook.secretKeychainService}.`,
    );
  const webhookOn = config.webhook !== undefined && webhookSecret !== undefined;
  const webhook = createWebhook(
    webhookOn && config.webhook
      ? { url: config.webhook.url, secret: webhookSecret ?? "" }
      : undefined,
    { warn: log, fetch: deps.fetch },
  );
  const eventContext = {
    project: config.project,
    repo: webhookOn
      ? (ghQuiet(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]) ??
        originRepo())
      : "",
    machine: machineName((deps.hostname ?? hostname)()),
    branch,
    runTag: process.env[RUN_TAG_ENV] ?? "",
  };
  {
    const count = Number(
      ghQuiet([
        "issue",
        "list",
        "--state",
        "open",
        "--label",
        config.labels.ready,
        "--search",
        readyIssueSearch(config.labels),
        "--limit",
        String(READY_ISSUE_LIMIT),
        "--json",
        "number",
        "--jq",
        "length",
      ]),
    );
    openAtStart = Number.isInteger(count) ? count : undefined;
  }
  // Every text of an event leaves the machine: secrets out of all of them,
  // here, before the body is signed.
  const postEvent = (event: LoopEvent, message: string, run: string): Promise<boolean> =>
    webhook.post(
      secretFreeStrings(
        loopEventBody(
          {
            event,
            message,
            run,
            ...(event === "batch-summary"
              ? {
                  ok: batchOk,
                  reason: batchReason,
                  blocked: batchBlocked,
                  blockFailed: batchBlockFailed,
                }
              : {}),
          },
          eventContext,
          {
            prUrl: batchPr?.url,
            progress: progress(),
            costUsd: batchCostUsd === undefined ? undefined : Math.round(batchCostUsd * 1e4) / 1e4,
            plan: planText,
            planReason,
            waitingPrs: batchWaitingPrs,
          },
          new Date(now()),
        ),
      ),
    );
  const notifyContext = { project: config.project, branch };
  const notifier = createNotifyGate(
    createNotifier(config.notify, notifyContext, { warn: log, env: takeNotifySecrets(config) }),
    { events: config.notifyEvents, post: webhookOn ? postEvent : undefined },
  );
  notifierReady = true;
  // Wall-clock deadline: maxRuns caps attempts, this caps time, so a loop
  // stretched by failure backoffs cannot run for days unnoticed. A usage
  // limit wait does not use it up: after the reset the deadline starts again.
  const deadlineFrom = (start: number): number =>
    config.maxHours === undefined ? Infinity : start + config.maxHours * 3_600_000;
  let deadline = deadlineFrom(now());
  // maxRuns caps the runs of one theme; a new theme gets its own.
  let lastRun = config.maxRuns;
  let lastRunId = `0/${lastRun}`;
  crash.report = async (error) => {
    if (exiting) return;
    const reason = error instanceof Error ? error.message : String(error);
    const message = `The supervisor crashed: ${secretFree(reason).slice(0, 300)}`;
    log(message);
    report.finish(runFacts(), {
      end: `crashed: ${secretFree(reason).slice(0, 300)}`,
      ok: false,
      fault: "environment",
      blocked: [],
      blockFailed: [],
      changedFiles: null,
      wip: null,
    });
    await notifier.crashed(message, lastRunId);
  };
  if (config.webhook && !webhookOn) {
    await notifier.webhookOff(
      "The webhook is configured but its secret is empty; the loop runs, but the service that mirrors it does not see it.",
      lastRunId,
    );
    await haltIfEnding();
  }
  const deadlineReached = async (afterMs = 0): Promise<boolean> => {
    if (now() + afterMs < deadline) return false;
    const message =
      afterMs > 0
        ? `maxHours=${config.maxHours}: a ${Math.round(afterMs / 60_000)}-minute wait would end past the deadline; stopping. The remaining backlog needs manual review.`
        : `maxHours=${config.maxHours} reached; stopping. The remaining backlog needs manual review.`;
    log(message);
    await notifier.send("stopped", message, lastRunId);
    await finishLoop("stopped at maxHours", lastRunId);
    return true;
  };
  const price = resolveModelPrice(config.model, config.pricing);
  // The launcher's guard: the start account's token is never empty.
  requireToken("CLAUDE_CODE_OAUTH_TOKEN");
  // Repo-declared secrets arrive the same way, under launcher-private names.
  const sandboxSecrets = secretEnvForAgent(config);
  for (const value of Object.values(sandboxSecrets)) rememberSecret(value);

  // Git refuses to check out one branch in two worktrees. In host mode the
  // agent gets the batch branch in a worktree of the host repo under
  // .sandcastle/worktrees/, so the main working tree must not sit on it; the
  // docker clone's own HEAD is always detached.
  const checkedOut = inContainer ? "" : git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (checkedOut === branch) {
    log(
      `The main working tree has '${branch}' checked out, which the agent worktree needs. Switch elsewhere (e.g. 'git checkout ${config.mainBranch}') and start again.`,
    );
    await finishLoop("stopped before the first run", lastRunId, false, "environment");
    exit(1);
  }

  let promptFile = writePrompt(config, repoRoot, trusted.logins, undefined, theme?.issues);
  const runLog = createRunLog(repoRoot, loopStartedAt, log, paths.logs);
  let promptHash = runLog.archivePrompt(promptFile);
  // The review phase reads the batch as its own session, without the
  // implementation phase's context, on the account the loop is on: the
  // loop's limits are the account's limits, whichever phase spends them.
  const reviewPromptFile = config.review
    ? writeReviewPrompt(config, repoRoot, trusted.logins)
    : undefined;
  // Open PRs at start: a review covers the batch PR plus every PR opened or
  // pushed to after this point (reviewTargets). A review-only start has no
  // run behind it, so it reads the batch PR alone.
  // After each review phase the list moves on to the PRs as that phase
  // left them, so a later phase does not review an untouched PR again.
  let reviewBaseline = config.review && !reviewOnly ? listOpenPullRequests(ghOutput) : undefined;
  if (config.review && !reviewOnly && reviewBaseline === undefined)
    log(
      "gh pr list failed at start: until a review phase lists the open PRs, reviews cover the batch branch's PR only.",
    );

  // The tokens travel as agent environment, never via files. Docker: container
  // env. Host: process env of the agent, plus a private Claude config dir so
  // the agent inherits none of the machine's MCP servers, hooks or skills.
  // The Claude token is the current account's, set per sandbox (makeSandbox).
  // The run's variables come first and are filled into the repo's own
  // values (a DATABASE_URL built from the run's port); a start that
  // reserved nothing has none and sandboxEnv goes in as written.
  const agentEnv = {
    ...runVars,
    ...Object.fromEntries(
      Object.entries(config.sandboxEnv).map(([name, value]) => [
        name,
        expandRunEnv(value, runVars),
      ]),
    ),
    ...sandboxSecrets,
    ...github.agentEnv,
  };
  // The agent exports its own OTLP metrics and events when the environment
  // says so. The header comes from the Keychain through the launcher, never
  // from config, and a missing one turns telemetry off instead of the loop.
  const otlpHeader = process.env[HEADER_ENV];
  // The agent gets the header in its environment and may print it, whole or
  // only the credential in it.
  rememberHeader(otlpHeader);
  const profile = process.env[PROFILE_ENV] ?? "default";
  const fromEnv = accountsFromEnv(process.env, profile);
  for (const name of fromEnv.skipped)
    log(
      `Claude account ${name}: its token came back empty from the Keychain; the loop runs without it.`,
    );
  for (const account of fromEnv.accounts) rememberSecret(account.token);
  const pool = new AccountPool(fromEnv.accounts, now);
  accountNow = () => accountUse(pool.current);
  log(
    `Claude accounts: ${pool.accounts.map((account) => account.name).join(" > ")} (never on extra usage; switch at ${config.switchAccountAt.fiveHour}% of the 5-hour, ${config.switchAccountAt.sevenDay}% of a 7-day window).`,
  );
  if (config.telemetry && !otlpHeader) {
    log(
      `telemetry is configured but ${HEADER_ENV} is empty; the agent runs without it. Check the Keychain entry ${config.telemetry.headerKeychainService}.`,
    );
  }
  const recordLoopStart = (resumedBranch: boolean): void =>
    runLog.append({
      type: "loop-start",
      project: config.project,
      branch,
      resumed: resumedBranch,
      harnessVersion: installedHarnessVersion(),
      sandbox: config.sandbox,
      profile,
      model: config.model,
      reviewModel: config.review?.model,
      reviewFallbackModel: config.review?.fallbackModel,
      maxIterations: config.maxIterations,
      maxRuns: config.maxRuns,
      maxHours: config.maxHours,
      scope: process.env.SANDCASTLE_SCOPE || undefined,
      prompt: reviewOnly ? undefined : promptHash,
      trustedAuthors: trusted.logins,
    });
  recordLoopStart(resumed);

  // The logs of earlier runs: compressed once the run is over, removed after
  // LOG_MAX_AGE_MONTHS. This run's own are named and stay as they are.
  try {
    // The shared logs directory, whichever run this is: the logs of numbered
    // runs are in it (run-dir.mts) and no later start of theirs would prune them.
    // One pass is bounded (LOG_PRUNE_BUDGET_MS) and works in streams, so a
    // stop signal is heard while it runs; what is left waits for the next start.
    // Every start of every run prunes the same directories, and two passes
    // over one file would write the same partial copy: one pass at a time,
    // and a start that finds one going on leaves the work to it.
    const releasePrune = acquireDirLock(resolve(repoRoot, LOGS_DIR, "prune-lock"), {
      timeoutMs: 0,
    });
    let pruned: Awaited<ReturnType<typeof pruneLogs>>;
    try {
      pruned = await (deps.pruneLogs ?? pruneLogs)(resolve(repoRoot, LOGS_DIR), {
        now: new Date(now()),
        maxAgeMonths: LOG_MAX_AGE_MONTHS,
        running: [runLog.loop],
        budgetMs: LOG_PRUNE_BUDGET_MS,
        stop: () => ending !== undefined,
      });
    } finally {
      releasePrune();
    }
    log(
      `Logs: ${pruned.compressed.length} compressed, ${pruned.removed.length} removed (older than ${LOG_MAX_AGE_MONTHS} months, or left by an interrupted pass)${pruned.failed.length > 0 ? `, ${pruned.failed.length} failed: ${pruned.failed.slice(0, 3).join("; ")}` : ""}${pruned.unfinished ? "; the pass ran out of time, the next start goes on" : ""}.`,
    );
  } catch (e) {
    log(
      e instanceof LockTimeoutError
        ? "Logs: another run of this repo is pruning them; left to it."
        : `Logs: could not prune ${LOGS_DIR} (${(e as Error).message}); the loop goes on.`,
    );
  }

  // One record per agent session, its transcript copied out of Claude Code's
  // store (which prunes old sessions) under the loop's id.
  function recordSession(
    iteration: AgentIteration | undefined,
    fields: Omit<
      SessionRecord,
      "type" | "branch" | "agentLog" | "sessionId" | "transcript" | "claudeCodeVersion"
    >,
  ): void {
    const archived = runLog.archiveSession(iteration?.sessionFilePath, fields.name);
    runLog.append({
      type: "session",
      ...fields,
      branch,
      sessionId: archived?.sessionId ?? iteration?.sessionId,
      transcript: archived?.transcript,
      claudeCodeVersion: archived?.claudeCodeVersion,
      agentLog: relative(
        repoRoot,
        agentLogPath(repoRoot, branch, loopStartedAt, fields.name, paths.logs),
      ),
    });
  }

  // A review or fix round: one agent call, its sessions recorded one by one.
  function recordCall(
    result: AgentRunResult,
    call: Pick<
      SessionRecord,
      "run" | "phase" | "name" | "iteration" | "model" | "prs" | "prompt"
    > & {
      callMs: number;
    },
  ): void {
    const { callMs, ...fields } = call;
    const price = resolveModelPrice(call.model, config.pricing);
    for (const [index, iteration] of result.iterations.entries()) {
      const facts = iterationFacts(iteration);
      recordSession(iteration, {
        ...fields,
        ...callEnd(result, index),
        durationMs: result.iterations.length === 1 ? callMs : undefined,
        usage: facts.usage,
        costUsd: costOf(facts.usage, price),
        subagents: facts.subagents,
      });
    }
  }

  const claudeHome = resolve(repoRoot, paths.claudeHome);
  // The agent's Claude Code settings are the harness's, not the machine's:
  // the close guard has to be there in both modes (container: written at
  // sandbox start, host: in the private config dir).
  if (config.sandbox === "host") {
    mkdirSync(claudeHome, { recursive: true });
    writeSettings(claudeHome, config.autoCompactWindow, config.mainBranch);
  }
  // Docker mode: the container's only way out is the allowlist proxy
  // (egress.mts), up before every agent run; what it refused is summed into
  // this log after the run.
  const egress =
    inContainer && config.egress.enabled
      ? (deps.egress ??
        (deps.createEgress ?? createEgressRuntime)({
          project: config.project,
          image: config.image,
          repoRoot,
          allow: effectiveAllowlist(config.egress, config.telemetry?.endpoint),
          network: paths.network,
          container: paths.proxy,
          labels: runLabels(config.project, paths.runId, repoRoot),
          requireLabels: paths.runId !== DEFAULT_RUN_ID,
          logPath: `${paths.logs}/egress.log`,
          hostPorts: resolveHostPorts(config.egress.hostPorts, runVars),
          tunnelPorts: egressTunnelPorts(config.telemetry?.endpoint),
          log,
        }))
      : undefined;
  if (egress && !deps.egress && !deps.createEgress) process.on("exit", () => egress.stop());
  // A numbered run finds out now, not at its first agent run, that the
  // network of its name is somebody else's (egress.mts).
  if (egress && paths.runId !== DEFAULT_RUN_ID) {
    try {
      egress.ensure();
    } catch (e) {
      log(`Egress: ${(e as Error).message}`);
      await finishLoop("stopped before the first run", `0/${config.maxRuns}`, false, "environment");
      exit(1);
    }
  }
  if (egress) {
    const proxy = egress;
    environmentFault = async () => {
      const down = await proxy.unreachableHostPorts();
      if (!down || down.length === 0) return undefined;
      return `the sandbox cannot reach host port${down.length > 1 ? "s" : ""} ${down.join(", ")} (egress.hostPorts: what hostPreStart started there, such as the scratch database, does not answer through the egress proxy)`;
    };
  }
  // A numbered run whose services the sandbox cannot reach would only spend
  // its agent's time on a gate that cannot pass: it does not start. The
  // probe is tried a few times, a stack may still be settling.
  if (egress && paths.runId !== DEFAULT_RUN_ID) {
    let fault = await environmentFault();
    for (let attempt = 1; fault && attempt < STARTUP_PROBES; attempt++) {
      await wait(STARTUP_PROBE_GAP_MS);
      fault = await environmentFault();
    }
    if (fault) {
      const message = `Not started: ${fault}.`;
      log(message);
      await notifier.send("stopped", message, `0/${config.maxRuns}`);
      await finishLoop(
        `stopped before the first run: ${fault}`,
        `0/${config.maxRuns}`,
        false,
        "environment",
      );
      exit(1);
    }
  }
  // The Sandcastle library names the agent's container at random and cannot
  // label it. While the agent works, the run puts on its record what is on
  // its network, or, without a network of its own (egress off), what mounts
  // its clone: that record is how a cleanup knows the container.
  const runClone = resolve(repoRoot, paths.agentRepo);
  const leftWorkRepo = inContainer ? runClone : repoRoot;
  const confirmStopped = deps.confirmAgentStopped ?? confirmAgentStopped;
  const agentNetwork = egress ? paths.network : undefined;
  // Run r0 keeps no record; the containers seen when a call ran out of time are kept here.
  const loopContainers = new Set<string>();
  const leftWorkStopped = inContainer
    ? () =>
        confirmStopped({
          dirs: cloneDirs(runClone),
          recorded: [
            ...(readRunResources(repoRoot, config.project, paths.runId)?.containers ?? []),
            ...loopContainers,
          ],
          network: agentNetwork,
        })
    : undefined;
  // Whether the clone may hold work origin lacks. The library removes a clean
  // worktree when an agent call ends; its commits stay on the clone's branch.
  const mayHaveLeftWork = (): boolean => {
    if (existsSync(worktreeOf(leftWorkRepo, branch))) return true;
    if (!existsSync(leftWorkRepo)) return false;
    try {
      const local = inContainer
        ? cloneBranch(runClone, branch)
        : branchTip(`refs/heads/${branch}`, repoRoot) || "absent";
      return local !== "absent" && local !== remoteBranchSha(ghBatch, branch);
    } catch {
      return true;
    }
  };
  pushLeftWork = async (backup) => {
    if (!mayHaveLeftWork())
      return { pushed: true, commit: null, ref: null, reason: null, leftOut: false };
    return (deps.pushWip ?? pushWip)({
      repo: leftWorkRepo,
      hostRepo: repoRoot,
      branch,
      baseBranch: config.mainBranch,
      runId: paths.runId,
      message: leftWorkMessage(config.commitPrefix, paths.runId),
      trustedWorktree: !inContainer,
      separateRef: true,
      backup,
      restored: laidBack,
      onPushed: (ref, sha) => {
        savedWork = { ref, sha };
      },
      onCommitsLost: (why) => {
        commitsLost = why;
      },
      agentStopped: leftWorkStopped,
    });
  };

  // ---- Work of an agent call that did not reach origin (restore.mts). ----

  // The backup this start pushed last, and what was laid back into the clone.
  let savedWork: Backup | undefined;
  let laidBack: string[] = [];
  // Work of an earlier call that waits for the next call, and the branch it stays on until it is laid back.
  let interrupted: Backup | undefined;
  let strandedWip: WipResult | undefined;
  let lookedBack = false;
  // The clone may hold work no backup has. In a numbered run every agent call
  // may leave some, and so may an earlier start of the same run id; the
  // interactive loop looks only after a call that ran out of time.
  let unsaved = report.active;

  // Why commits of the clone cannot be saved whatever is tried, set by a push of left work.
  let commitsLost: string | undefined;
  // Files of earlier calls that could not be saved and are gone with their clone.
  const lostFiles = new Set<string>();

  // Before the clone is made anew: what is left in it goes to the run's
  // separate branch, for the next call to go on from. Files that cannot be
  // taken are named and the run goes on; a clone whose commits are not on
  // origin is not touched any more.
  async function saveCloneWork(): Promise<void> {
    if (!inContainer || !unsaved || !pushLeftWork) return;
    savedWork = undefined;
    const result = await saveUntilPushed();
    if (commitsLost !== undefined) await endKeepingClone(commitsLost);
    if (result?.pushed === false) await endKeepingClone(result.reason, "environment");
    unsaved = false;
    if (result?.leftOut && result.reason) {
      lostFiles.add(result.reason);
      log(`Files a call left in the clone of ${branch} are not saved: ${result.reason}.`);
    }
    if (!savedWork) return;
    interrupted = savedWork;
    // What was left out goes with this clone: a later one has nothing to keep for it.
    strandedWip = result ? { ...result, leftOut: false } : undefined;
  }
  async function saveUntilPushed(): Promise<WipResult | null> {
    const save = () => {
      commitsLost = undefined;
      return keepLeftWork(() => pushLeft("interrupted-call"));
    };
    let result = await save();
    for (const minutes of SAVE_RETRIES_MIN) {
      const waitMs = minutes * 60_000;
      if (result?.pushed !== false || commitsLost !== undefined || now() + waitMs >= deadline)
        break;
      log(`Trying to save the work in the clone again in ${minutes} minutes.`);
      await wait(waitMs);
      await haltIfEnding();
      result = await save();
    }
    return result;
  }
  async function endKeepingClone(why: string | null, fault?: RunFault): Promise<never> {
    const worktree = worktreeOf(runClone, branch);
    const kept = existsSync(worktree) ? worktree : runClone;
    const end = `stopped, the work in the run's clone could not be saved (${secretFree(why ?? "no reason given")}); it is on this machine in ${kept}, which \`cleanup --orphans\` moves to ${KEPT_DIR}`;
    const message = `The run ends before its clone is made anew: ${end}.`;
    log(message);
    await notifier.send("stopped", message, lastRunId);
    await finishLoop(end, lastRunId, false, fault);
    return exit(1);
  }
  const pushLeft = (backup?: BackupKind): Promise<WipResult> =>
    (pushLeftWork as NonNullable<typeof pushLeftWork>)(backup);

  // Right before an agent call: saved work back into the fresh clone. A
  // numbered run looks once for what an earlier run of the theme saved.
  // Returns what the agent is told about it.
  function layBackSavedWork(): string {
    const own = interrupted;
    interrupted = undefined;
    if (!inContainer || (!own && (lookedBack || !report.active))) return "";
    lookedBack = true;
    const options: RestoreOptions = {
      repo: agentRepo,
      branch,
      mainBranch: config.mainBranch,
      // This start's own backup is known by its commit.
      pushedBy: own ? () => undefined : notPushedByAgent,
      log,
    };
    const restored = own
      ? (deps.restoreBackup ?? restoreBackup)(options, own)
      : (deps.restoreEarlierRun ?? restoreEarlierRun)(options);
    if (!restored) return "";
    strandedWip = undefined;
    if (restored.landed) {
      settleWork(restored.refs, true);
      return "";
    }
    // Commits of an earlier call are work a push of this start has to bring to origin.
    themeCommits += restored.commits;
    laidBack = [...new Set([...restored.refs, ...laidBack])];
    log(
      `Work saved on ${restored.ref} is back in the clone: ${restored.commits} commits origin lacks, ${restored.uncommitted ? "uncommitted changes" : "nothing uncommitted"}. It has not been through the gate.`,
    );
    return restoredNote(restored, branch);
  }

  // Anyone who can push can make a branch of that name: every push to it on
  // GitHub's record has to be the agent's own account's.
  function notPushedByAgent({ ref, sha }: Backup): string | undefined {
    const self = ghAuthorLookup(lookup).self();
    const pushes = lookup([
      "api",
      "--paginate",
      `repos/{owner}/{repo}/activity?ref=refs/heads/${ref}&per_page=100`,
      "--jq",
      ".[] | [.actor.login, .after] | @tsv",
    ]);
    const rows = (pushes ?? "")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t"));
    if (!self || rows[0]?.[1] !== sha) return "the push of its commit is not on record at GitHub";
    const own = loginForms(self);
    const other = rows.find(([actor]) => !own.includes(String(actor)));
    return other ? `${other[0] || "an unknown account"} pushed to it, not the agent's` : undefined;
  }

  function deleteBackups(refs: string[], holder = branch): void {
    for (const ref of refs) {
      try {
        ghBatch(["api", "--method", "DELETE", `repos/{owner}/{repo}/git/refs/heads/${ref}`]);
        log(`Origin's ${holder} holds the work saved on ${ref}; that branch is deleted.`);
      } catch (e) {
        log(`Could not delete ${ref}: ${(e as Error).message}`);
      }
    }
  }

  // At a theme's end: a backup whose work was laid back is deleted once
  // origin's batch branch is seen to hold it (backups.mts). That the start made
  // commits since is no proof. Any other stays on origin; when nothing is left
  // in the clone it had its turn and no later run lays it back again.
  function settleLaidBack(): void {
    const refs = laidBack;
    laidBack = [];
    if (refs.length > 0) settleWork(refs, !(report.active ? leftInClone : mayHaveLeftWork()));
  }

  // Right after a save: an earlier backup of this run goes once the new one is
  // seen on origin to hold all of it.
  function dropSuperseded(newer: string): void {
    const own = `sandcastle-wip/${paths.runId}/`;
    const older = laidBack.filter((ref) => ref !== newer && ref.startsWith(own));
    if (older.length === 0) return;
    try {
      const settle = deps.settleBackups ?? settleBackups;
      const { landed } = settle({ hostRepo: repoRoot, branch: newer, refs: older, retire: false });
      deleteBackups(landed, newer);
      laidBack = laidBack.filter((ref) => !landed.includes(ref));
    } catch (e) {
      log(
        `Could not compare ${older.join(", ")} with ${newer}: ${secretFree((e as Error).message)}`,
      );
    }
  }

  function settleWork(refs: string[], retire: boolean): void {
    try {
      const settle = deps.settleBackups ?? settleBackups;
      const { landed, takenOver, kept } = settle({ hostRepo: repoRoot, branch, refs, retire });
      deleteBackups(landed);
      const unproven = (names: string[], then: string): void => {
        if (names.length > 0)
          log(
            `Origin's ${branch} does not hold all the work saved on ${names.join(", ")}: ${then}`,
          );
      };
      unproven(takenOver, "it stays there for a person to look at, no later run lays it back.");
      unproven(kept, "it stays there.");
    } catch (e) {
      log(
        `Could not look at the work saved on ${refs.join(", ")}, it stays there: ${secretFree((e as Error).message)}`,
      );
    }
  }

  const runContainers = (): Promise<string[]> => {
    let real = runClone;
    try {
      real = realpathSync(runClone);
    } catch {
      // Not cloned yet.
    }
    const dirs = [...new Set([runClone, real])];
    if (deps.runContainers) return deps.runContainers({ network: egress?.network, dirs });
    return egress ? networkContainers(egress.network) : containersMounting(dirs);
  };
  // Never in the way of the loop: docker is asked without blocking, one
  // question at a time with a time limit, and a docker that does not answer
  // only means nothing is recorded this time.
  let recording: Promise<void> | undefined;
  const recordContainers = (): Promise<void> => {
    if (paths.runId === DEFAULT_RUN_ID || !inContainer) return Promise.resolve();
    recording ??= runContainers()
      .then((ids) => recordRunContainers(repoRoot, config.project, paths.runId, ids))
      .catch(() => {})
      .finally(() => {
        recording = undefined;
      });
    return recording;
  };
  // Run r0, before a call that ran out of time is ended: the container it runs
  // in, so that what it left can be read once that is seen to be gone.
  const noteLoopContainers = async (): Promise<void> => {
    if (report.active || !inContainer) return;
    for (const id of await runContainers().catch(() => [])) loopContainers.add(id);
  };
  // A numbered run says which phase it is in when an agent call starts, and
  // keeps its state fresh from the call's stream (at most once a minute):
  // the stream is also where the account's windows come from (LimitGuard).
  type AgentOptions = Parameters<typeof baseRunAgent>[0];
  const reported = (options: AgentOptions): AgentOptions => {
    if (!report.active) return options;
    runPhase = phaseOfAgent(options.name ?? "");
    report.update(runPhase, runFacts());
    const logging = options.logging;
    if (logging?.type !== "file") return options;
    return {
      ...options,
      logging: {
        ...logging,
        onAgentStreamEvent: (event) => {
          logging.onAgentStreamEvent?.(event);
          report.touch(runFacts);
        },
      },
    };
  };
  // A call that keeps talking is seen by no idle timeout: it ends after
  // callTimeoutMinutes, as a failed call. So does one whose GitHub identity broke.
  const boundedCall = async (options: AgentOptions): Promise<AgentRunResult> => {
    const overtime = new AbortController();
    const cancel = after(config.callTimeoutMinutes * 60_000, async () => {
      await noteLoopContainers();
      overtime.abort(
        new Error(
          `the agent call was ended after ${config.callTimeoutMinutes} minutes (callTimeoutMinutes)`,
        ),
      );
    });
    const signals = [options.signal, overtime.signal, breakCall.signal];
    try {
      return await baseRunAgent({
        ...options,
        signal: AbortSignal.any(signals.filter((signal) => signal !== undefined)),
      });
    } catch (e) {
      // The interactive loop goes on after any other failure as it always did.
      if (overtime.signal.aborted) unsaved = true;
      throw e;
    } finally {
      cancel();
    }
  };
  async function endWithoutIdentity(why: string): Promise<never> {
    const message = `Stopping: GitHub: ${why}.`;
    log(message);
    await notifier.send("stopped", message, lastRunId);
    await finishLoop(`stopped, GitHub: ${why}`, lastRunId, false, "environment");
    return exit(1);
  }
  const runAgent: typeof baseRunAgent = async (options) => {
    if (brokenIdentity !== undefined) await endWithoutIdentity(brokenIdentity);
    noteShared(() => callTexts(options));
    egress?.ensure();
    void recordContainers();
    // Soon after the start, when the agent's container is up, then at a slower pace.
    const first = setTimeout(() => void recordContainers(), CONTAINER_FIRST_RECORD_MS);
    const every = setInterval(() => void recordContainers(), CONTAINER_RECORD_MS);
    first.unref();
    every.unref();
    const offset = egress?.mark() ?? 0;
    try {
      unsaved = report.active;
      return await boundedCall(reported(options));
    } catch (e) {
      if (brokenIdentity !== undefined) await endWithoutIdentity(brokenIdentity);
      throw e;
    } finally {
      clearTimeout(first);
      clearInterval(every);
      // Once more, for a container the library could not remove; not longer
      // than one docker question may take.
      let giveUp: NodeJS.Timeout | undefined;
      await Promise.race([
        (recording ?? Promise.resolve()).then(() => recordContainers()),
        new Promise<void>((done) => {
          giveUp = setTimeout(done, deps.runContainersWaitMs ?? DOCKER_ASK_TIMEOUT_MS);
          giveUp.unref();
        }),
      ]);
      clearTimeout(giveUp);
      const refused = egress?.refusalsSince(offset);
      if (refused) log(refused);
    }
  };
  const makeSandbox = (extraEnv: Record<string, string>) =>
    config.sandbox === "host"
      ? noSandbox({
          env: {
            ...agentEnv,
            CLAUDE_CODE_OAUTH_TOKEN: pool.current.token,
            ...extraEnv,
            CLAUDE_CONFIG_DIR: claudeHome,
          },
        })
      : docker({
          imageName: config.image,
          env: {
            ...agentEnv,
            CLAUDE_CODE_OAUTH_TOKEN: pool.current.token,
            ...(egress ? egressProxyEnv() : {}),
            ...extraEnv,
          },
          ...(egress ? { network: egress.network } : {}),
          ...(github.mounts.length > 0 ? { mounts: github.mounts } : {}),
        });
  // gh auth setup-git wires GH_TOKEN into git inside the container (branch
  // push, PR). On the host git already uses gh as its credential helper
  // (checked at start); rewriting the global config there is not ours to do.
  const setupCommands =
    config.sandbox === "host"
      ? []
      : [
          { command: "gh auth setup-git" },
          {
            command: provisionSettingsCommand(
              config.autoCompactWindow,
              undefined,
              config.mainBranch,
            ),
          },
        ];
  // An agent that edits code (an issue iteration, a fix round) also gets the
  // repo's setup. Sandcastle's default hook timeout is 60 s; a cold `npm ci`
  // or a first cargo fetch exceeds it and would burn the whole iteration, so
  // setup commands get 10 minutes each.
  const implementSetup = sequentialSetup([
    ...setupCommands,
    ...config.sandboxSetup.map((command) => ({ command, timeoutMs: 600_000 })),
  ]);

  type Notify = (event: Parameters<typeof notifier.send>[0], message: string) => Promise<void>;
  // Consecutive waits with no agent call finishing in between. A real limit
  // resets and the next call finishes; seven waits in a row mean a failure
  // the limit detection mistakes for a limit, or a stuck state.
  let limitWaits = 0;
  const at = (ms: number) => new Date(ms).toISOString();

  /**
   * What a failed call says about its account: the limit and until when the
   * account is out, or undefined for any other failure. The stream's state
   * (the guard) wins; the error text is the fallback, then the account's last
   * reported reset, then 30 minutes.
   */
  function limitOf(error: Error, guard: LimitGuard): Limit | undefined {
    const textReset = (): Reset => {
      const named = parseResetAt(error.message, new Date(now()));
      if (named !== null) return resetAt(named, now());
      const again = now() + LIMIT_FALLBACK_MS;
      const info = guard.account.info;
      return (info && resetOf(info, now())) ?? { until: again, resetsAt: again };
    };
    if (guard.tripped)
      return { reason: guard.tripped.reason, ...(guard.tripped.reset ?? textReset()) };
    if (!isLimitError(error.message)) return undefined;
    // A busy API says nothing of the account: the waits are those of any failure.
    const minutes = FAILURE_BACKOFFS_MIN[Math.min(limitWaits, FAILURE_BACKOFFS_MIN.length - 1)];
    const soon = now() + minutes * 60_000;
    const line =
      error.message
        .split("\n")
        .map((part) => part.trim())
        .find((part) => part && !/exited with code/i.test(part)) ?? "usage limit";
    const reason = line.slice(0, 200);
    return namesAccountLimit(error.message)
      ? { reason, ...textReset() }
      : { reason, until: soon, resetsAt: soon, busy: true };
  }

  function setAside(account: Account, limit: Limit): void {
    pool.exhaust(account, limit.until, limit.reason, limit.resetsAt, limit.busy);
    log(`Claude account ${account.name}: ${limit.reason}; set aside until ${at(limit.until)}.`);
  }

  /** A token Claude rejects: the account is dropped, the loop goes on without it. */
  function dropAccount(account: Account, error: Error): void {
    pool.disable(account, "token rejected");
    log(
      `Claude account ${account.name}: authentication failed, dropped for this loop: ${secretFree(error.message).slice(0, 200)}`,
    );
  }

  /**
   * The account the next agent call runs on. The current one unless a window
   * is at switchAccountAt or it is set aside; then the next account in order,
   * and when every account is out, a wait for the earliest reset. Never
   * returns on an account that is out. Exits after seven waits in a row and
   * when no account is left; a wait restarts the maxHours deadline.
   */
  async function ensureAccount(notify: Notify): Promise<Account> {
    setAsideNearLimit(pool.current);
    for (;;) {
      const pick = pool.pick();
      if (pick.kind === "ready") {
        await announceSwitch(pick, notify);
        return pick.account;
      }
      if (pick.kind === "none") return stopWithoutAccount(notify);
      await waitForReset(pick, notify);
    }
  }

  /** An account with a window at its switchAccountAt gets no new call. */
  function setAsideNearLimit(account: Account): void {
    if (!account.info || account.disabled || account.exhaustedUntil > now()) return;
    const near = nearLimit(account.info, config.switchAccountAt, now());
    if (!near) return;
    setAside(account, {
      reason: `${near.window.name} window at ${Math.round(near.window.utilization * 100)}% (switchAccountAt ${switchPercentFor(near.window, config.switchAccountAt)}%)`,
      until: near.until,
      resetsAt: near.resetsAt,
    });
  }

  async function announceSwitch(
    pick: AccountPick & { kind: "ready" },
    notify: Notify,
  ): Promise<void> {
    if (!pick.switchedFrom) return;
    const message = `Switching Claude account ${pick.switchedFrom.name} -> ${pick.account.name}: ${pick.switchedFrom.reason ?? "set aside"}.`;
    log(message);
    await notify("account-switch", message);
  }

  async function stopWithoutAccount(notify: Notify): Promise<never> {
    const message = "No Claude account left: every token was rejected; stopping.";
    log(message);
    await notify("stopped", message);
    await finishLoop("stopped, no Claude account left", lastRunId);
    return exit(1);
  }

  /**
   * A numbered run does not hold its place on the machine for hours: it saves
   * its work on origin and ends, and says when an account is back. The next
   * run of the theme goes on from there.
   */
  async function endAtAccountLimit(out: string, notify: Notify): Promise<never> {
    await haltIfEnding();
    accountResumeAt = at(pool.nearestReset());
    const message = `Every Claude account is out (${out}); the nearest reset is at ${accountResumeAt}, more than ${config.accountWaitMinutes} minutes away. The run saves its work and ends.`;
    log(message);
    await notify("stopped", message);
    await finishLoop(`account limit until ${accountResumeAt}`, lastRunId, false);
    return exit(0);
  }

  /** The reset is too far away to wait for, and no other run would finish the PR. */
  async function endForAPerson(notify: Notify): Promise<never> {
    await haltIfEnding();
    const pr = batchPr ? `PR #${batchPr.number}` : `the PR of ${branch}`;
    const end = `stopped, every Claude account is out until ${at(pool.nearestReset())} and no issue of ${branch} is left that another run would be started for: a person has to finish the review and the fixes of ${pr}`;
    log(`${end}.`);
    await notify("stopped", end);
    await finishLoop(end, lastRunId);
    return exit(1);
  }

  /** An account whose request the API only turned away is no account limit. */
  const farFromReset = (): boolean =>
    !pool.someBusy() && pool.nearestReset() - now() > config.accountWaitMinutes * 60_000;

  /**
   * Whether the theme has an issue left that a run is started for. Once the
   * agent closed the last one, `themes` lists the theme no more: a run that
   * ended in its review or fix round would leave the PR a draft for good.
   */
  const anotherRunComesBack = (): boolean => (themeState()?.workable.length ?? 0) > 0;

  /** Every account is out: waits for the earliest reset, after which the loop picks again. */
  async function waitForReset(pick: AccountPick & { kind: "wait" }, notify: Notify): Promise<void> {
    const out = pool.accounts
      .filter((account) => !account.disabled)
      .map((account) => `${account.name}: ${account.reason ?? "out"}`)
      .join("; ");
    if (report.active && farFromReset()) {
      if (anotherRunComesBack()) await endAtAccountLimit(out, notify);
      if (pool.nearestReset() - now() > FINISH_WAIT_MS) await endForAPerson(notify);
      log(
        `The nearest reset is more than ${config.accountWaitMinutes} minutes away, but no issue of ${branch} is left that another run would be started for: this run waits and finishes the work itself.`,
      );
    }
    limitWaits++;
    if (limitWaits > 6) {
      const message =
        "Seventh consecutive limit wait without an agent call finishing: false limit detection or a stuck state; stopping.";
      log(message);
      await notify("stopped", message);
      await finishLoop("stopped after seven limit waits in a row", lastRunId);
      exit(1);
    }
    const waitMs = Math.max(pick.until - now(), 0);
    const waitMessage =
      pool.size > 1
        ? `Every Claude account is out (${out}); waiting ${Math.round(waitMs / 60_000)} minutes for ${pick.account.name}'s reset.`
        : `Usage limit (${out}), waiting ${Math.round(waitMs / 60_000)} minutes for the reset.`;
    log(waitMessage);
    await notify("limit-wait", waitMessage);
    await wait(waitMs);
    pool.release(pick.account);
    deadline = deadlineFrom(now());
    if (config.maxHours !== undefined) {
      log(
        `Limit reset: maxHours=${config.maxHours} starts again, deadline=${new Date(deadline).toISOString()}.`,
      );
    }
  }

  /**
   * One agent call of a phase that can simply be repeated (a review, a fix
   * round): on a limit its account is set aside and the call runs again on
   * the account ensureAccount gives, as often as it takes. Any other failure
   * is the caller's.
   */
  async function onAccount<T>(notify: Notify, call: (guard: LimitGuard) => Promise<T>): Promise<T> {
    for (;;) {
      const account = await ensureAccount(notify);
      const guard = new LimitGuard(account, now);
      try {
        const result = await call(guard);
        limitWaits = 0;
        return result;
      } catch (e) {
        const error = e instanceof Error ? e : new Error(String(e));
        const limit = limitOf(error, guard);
        if (limit) {
          setAside(account, limit);
          continue;
        }
        if (isAuthError(error.message) && pool.size > 1) {
          dropAccount(account, error);
          continue;
        }
        throw error;
      }
    }
  }

  // Labelling a stuck issue is bookkeeping: it must never take the loop down.
  function markBlocked(state: StuckState): boolean {
    const issue = String(state.issue);
    const comment =
      `The harness left this issue open after ${state.count} consecutive iterations (${state.iterations.join(", ")}) ` +
      `and added \`${config.labels.blocked}\`, so the agent skips it. Reword or split the issue and remove the label.`;
    try {
      gh(["issue", "edit", issue, "--add-label", config.labels.blocked]);
      gh(["issue", "comment", issue, "--body", comment]);
      stuckBlocked.add(state.issue);
      return true;
    } catch (e) {
      log(`Could not label issue #${issue} as ${config.labels.blocked}: ${(e as Error).message}`);
      return false;
    }
  }

  // The stream shows that `gh issue close` ran, not that it worked: a failed
  // gh or a refusal of the close guard leaves the issue open. Only GitHub's
  // answer "OPEN" takes the close back; a failed lookup leaves the stream's word.
  function issueStillOpen(issue: number): boolean {
    try {
      return (
        ghOutput(["issue", "view", String(issue), "--json", "state", "--jq", ".state"]).trim() ===
        "OPEN"
      );
    } catch {
      return false;
    }
  }

  /** Takes back a close GitHub does not confirm; true when it did. */
  function confirmClose(watcher: IterationWatcher): boolean {
    const { issue, closed } = watcher.outcome;
    if (!closed || issue === undefined || !issueStillOpen(issue)) return false;
    log(
      `The agent ran gh issue close ${issue}, but issue #${issue} is still open; not counted as closed.`,
    );
    watcher.closeFailed();
    return true;
  }

  // The prompt asks the agent to label the issue it closes; the harness does
  // it too, because a metric that depends on the model remembering is not a
  // metric. Adding a label twice is a no-op for gh.
  function labelClosed(outcome: IterationOutcome): void {
    if (!outcome.closed || outcome.issue === undefined) return;
    try {
      gh(["issue", "edit", String(outcome.issue), "--add-label", config.labels.closedByAgent]);
    } catch (e) {
      log(
        `Could not label issue #${outcome.issue} as ${config.labels.closedByAgent}: ${(e as Error).message}`,
      );
    }
  }

  // Sandcastle reports usage per iteration but neither a clock nor the issue
  // the iteration worked on; both are read from the captured session, and a
  // call of a single iteration falls back to its own output and wall clock.
  async function reportIterations(
    result: AgentRunResult,
    callMs: number,
    notify: (event: Parameters<typeof notifier.send>[0], message: string) => Promise<void>,
    call: { run: number; name: string; outcome: IterationOutcome },
  ): Promise<TokenUsage> {
    let total = ZERO_USAGE;
    for (const [index, iteration] of result.iterations.entries()) {
      const facts = iterationFacts(iteration);
      const fallback: { issue?: number; durationMs?: number } =
        result.iterations.length === 1
          ? { issue: call.outcome.issue ?? issueNumberIn(result.stdout), durationMs: callMs }
          : {};
      const issue = facts.issue ?? fallback.issue;
      const durationMs = facts.durationMs ?? fallback.durationMs;
      const costUsd = costOf(facts.usage, price);
      const line = formatIterationLine({
        iteration: index + 1,
        iterations: result.iterations.length,
        issue,
        durationMs,
        usage: facts.usage,
        costUsd,
        subagents: facts.subagents,
      });
      total = addUsage(total, facts.usage);
      recordSession(iteration, {
        run: call.run,
        phase: "implement",
        name: call.name,
        iteration: index + 1,
        model: config.model,
        issue,
        closed: closedFor(issue, call.outcome),
        ...callEnd(result, index),
        durationMs,
        usage: facts.usage,
        costUsd,
        subagents: facts.subagents,
        prompt: promptHash,
      });
      addCost(costUsd, facts.usage);
      log(line);
      await notify("issue-done", line);
    }
    return total;
  }

  // Hands a PR whose review findings the fix rounds did not clear to the
  // merge pass (the runner that merges ready PRs reviews again and runs its
  // own fix rounds before a human): marks it ready for review, since the
  // merge pass skips drafts, and says why next to the findings of its last
  // review. No label: a human adds labels.needsHuman to stop the merge pass.
  // Bookkeeping like markBlocked: a gh failure is logged, never thrown.
  // `gh pr ready` on a PR that is already ready changes nothing.
  function handToMergePass(pr: number, reason: string, reviewedSha?: string): boolean {
    // Only the batch's own PR loses the closing keywords of open issues. A PR
    // whose keywords could not be checked stays where it is: its merge could
    // close an open issue.
    try {
      const own = openedDraft && batchPr?.number === pr;
      dropFalseClosesOfBatchPr(ghBatch, pr, { label: config.labels.agent, branch, own });
    } catch (e) {
      log(`Could not check the closing keywords of PR #${pr}: ${(e as Error).message}`);
      return false;
    }
    const notReady = notReadyReason(ghBatch, pr);
    if (notReady) {
      log(`PR #${pr} is not handed to the merge pass, it stays as it is: ${notReady}.`);
      return false;
    }
    try {
      gh(["pr", "ready", String(pr)]);
    } catch (e) {
      log(`Could not mark PR #${pr} ready for review: ${(e as Error).message}`);
    }
    try {
      const findings = lookup([
        "pr",
        "view",
        String(pr),
        "--json",
        "reviews",
        "--jq",
        `${trustedJqDef(trusted.logins)} [.reviews[] | select(trusted) | .body] | last // ""`,
      ]);
      const quoted = findings
        ? `Open findings, from the last review:\n\n${findings
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n")}`
        : "Open findings: see the last review on this PR.";
      gh([
        "pr",
        "comment",
        String(pr),
        "--body",
        `${reason}; left to the merge pass, the loop leaves this PR alone.\n\n${quoted}${recordHandOver(pr, reviewedSha)}`,
      ]);
      return true;
    } catch (e) {
      log(`Could not hand PR #${pr} to the merge pass: ${(e as Error).message}`);
      return false;
    }
  }

  // The reviewer never edits code, so a failed review is a missing opinion,
  // not a failed batch: it is logged and the loop goes on. A usage limit on
  // the review model hands the review to review.fallbackModel on the same
  // account, once; a limit of the account moves the review to the next one.
  // Blocking and major findings and red checks start a fix
  // round on the implementation model, on the same branch, and a new review
  // after it, review.maxFixRounds times at most and after the first round
  // only for a blocking finding or a red check; a PR with findings left after
  // that is handed to the merge pass. The review reads the loop's own PRs
  // only; what it finds in code they do not change becomes an issue.
  async function runReviewPhase(
    runNumber: number,
    notify: (event: Parameters<typeof notifier.send>[0], message: string) => Promise<void>,
    // The theme has issues left: the loop goes on committing to its PR.
    midTheme = false,
  ): Promise<void> {
    if (!config.review || !reviewPromptFile) return;
    await haltIfEnding();
    await reviewPhase(runNumber, notify, config.review, midTheme);
    reviewBaseline = listOpenPullRequests(ghOutput) ?? reviewBaseline;
  }

  // The newest review by a trusted author on the PR, as an ISO time; "" for none.
  const lastTrustedReviewAt = (pr: number): string =>
    lookup([
      "pr",
      "view",
      String(pr),
      "--json",
      "reviews",
      "--jq",
      `${trustedJqDef(trusted.logins)} [.reviews[] | select(trusted) | .submittedAt] | max // ""`,
    ]) ?? "";

  // A PR from a side branch is reviewed only when it is the loop's own
  // (isLoopPr); a PR gh cannot describe is not.
  function madeByLoop(pr: OpenPullRequest): boolean {
    const raw = lookup([
      "pr",
      "view",
      String(pr.number),
      "--json",
      "labels,commits",
      "--jq",
      "{labels: [.labels[].name], commits: [.commits[].messageHeadline]}",
    ]);
    try {
      const { labels, commits } = JSON.parse(raw ?? "") as { labels: string[]; commits: string[] };
      return isLoopPr(labels, commits, config.labels.agent, config.commitPrefix);
    } catch {
      return false;
    }
  }

  // Which commits already had a completed review (review-record.mts). The
  // marker is signed with the webhook's secret, and only where no agent can
  // read that: in host mode it runs as this user, and a repo may give its
  // sandbox the same secret, whole, inside another value or encoded. Once
  // seen in what a container gets, it signs nothing for the rest of the start.
  const reviewSecret = usableSecret(webhookSecret);
  let secretShared = false;
  function noteShared(texts: () => Iterable<string>): void {
    if (!inContainer || reviewSecret === undefined || secretShared) return;
    try {
      secretShared = revealsSecret(reviewSecret, texts());
    } catch (e) {
      // What the container gets could not be read, so nothing says the secret is not in it.
      secretShared = true;
      log(`What the agent's container gets could not be looked through: ${(e as Error).message}`);
    }
    if (secretShared)
      log(
        "The agent's container can read the webhook's secret, so no review is recorded or skipped by a signed marker.",
      );
  }
  // What the harness puts into every container: its environment, the files it
  // mounts, the setup commands and origin's url in the clone's git config.
  // The library adds the variables a .sandcastle/.env of the clone names.
  function* containerTexts(): Iterable<string> {
    if (lstatSync(join(runClone, ".sandcastle", ".env"), { throwIfNoEntry: false }))
      throw new Error("the clone has a .sandcastle/.env of its own");
    const telemetry = telemetryEnv(config.telemetry, {
      project: config.project,
      run: 0,
      iteration: 0,
      profile,
      header: otlpHeader,
    });
    yield* Object.values((makeSandbox(telemetry) as WithEnv).env ?? {});
    yield* pool.accounts.map((account) => account.token);
    yield* implementSetup.map(({ command }) => command);
    for (const { hostPath } of github.mounts)
      for (const entry of readdirSync(hostPath, { recursive: true, withFileTypes: true }))
        if (entry.isFile()) yield readFileSync(join(entry.parentPath, entry.name), "utf8");
    yield originUrlOf(repoRoot);
  }
  // The same for one call as it goes to the library, with its prompt.
  function* callTexts(options: AgentOptions): Iterable<string> {
    yield* Object.values((options.sandbox as WithEnv).env ?? {});
    yield* Object.values((options.agent as WithEnv).env ?? {});
    yield* (options.hooks?.sandbox?.onSandboxReady ?? []).map(({ command }) => command);
    yield* Object.values(options.promptArgs ?? {}).map(String);
    if (options.prompt) yield options.prompt;
    if (options.promptFile) yield readFileSync(options.promptFile, "utf8");
  }
  const reviewRecords = new ReviewRecords({
    repo: originRepoOf(repoRoot),
    secret: () => {
      noteShared(containerTexts);
      return inContainer && !secretShared ? reviewSecret : undefined;
    },
    comments: (pr) =>
      ghOutput([
        "api",
        "--paginate",
        `repos/{owner}/{repo}/issues/${pr}/comments`,
        "--jq",
        ".[].body",
      ]),
  });
  // PRs whose review was skipped with its findings still open: this end does not mark them ready.
  const openFindings = new Set<number>();

  // Why there is nothing to review, or undefined when the review is due: the
  // batch changes nothing yet, or every PR it would cover is at a commit a
  // completed review already read.
  function skipReview(prs: OpenPullRequest[], emptyBatch: boolean): string | undefined {
    if (prs.length === 0)
      return emptyBatch ? `${branch} has no change against ${config.mainBranch}` : undefined;
    const seen = prs.map((pr) => ({ pr, verdict: reviewRecords.verdictOf(pr.number, pr.headOid) }));
    if (seen.some(({ verdict }) => verdict === undefined)) return undefined;
    return seen
      .map(({ pr, verdict }) => {
        const why = `PR #${pr.number} has no commit since ${pr.headOid.slice(0, 7)}, which was already reviewed`;
        if (verdict !== "handed-over") return why;
        openFindings.add(pr.number);
        openFixRounds.set(pr.number, "findings of the last review, no commit since");
        return `${why}; its findings are still open`;
      })
      .join("; ");
  }

  // The head commits of the PRs right now; a review counts for a commit that
  // was the head before it and still is after it.
  const headsOf = (prs: number[]): Map<number, string> =>
    new Map(
      (listOpenPullRequests(ghOutput) ?? [])
        .filter((pr) => prs.includes(pr.number) && pr.headOid !== "")
        .map((pr) => [pr.number, pr.headOid]),
    );

  // A review that asked for no fix, on record for this process and the next ones.
  function recordCleanReview(result: AgentRunResult, heads: Map<number, string>): void {
    if (result.completionSignal !== REVIEW_DONE_SIGNAL) return;
    const after = headsOf([...heads.keys()]);
    for (const [pr, sha] of heads) {
      if (after.get(pr) !== sha) continue;
      openFindings.delete(pr);
      reviewRecords.note(pr, sha, "clean");
      const marker = reviewRecords.marker(pr, sha, "clean");
      if (!marker) continue;
      try {
        const body = `Reviewed by the harness at ${sha.slice(0, 7)}, no fix asked for.\n\n${marker}`;
        gh(["pr", "comment", String(pr), "--body", body]);
      } catch (e) {
        log(`Could not note the review on PR #${pr}: ${(e as Error).message}`);
      }
    }
  }

  // The same for a PR handed over with findings open; the marker goes into the hand-over's comment.
  function recordHandOver(pr: number, sha: string | undefined): string {
    if (sha === undefined || headsOf([pr]).get(pr) !== sha) return "";
    reviewRecords.note(pr, sha, "handed-over");
    const marker = reviewRecords.marker(pr, sha, "handed-over");
    return marker ? `\n\n${marker}` : "";
  }

  // Findings outside a PR's diff, filed once each (triage.mts). Bookkeeping
  // like markBlocked: a gh failure is logged and the review goes on.
  const filedFindings = new Set<string>();
  function fileFindingsOutsideDiff(result: AgentRunResult, reviewed: number[]): void {
    // The text is the model's and goes to GitHub: secrets out first, before
    // anything is cut to length (a cut secret would no longer match).
    const findings = outsideFindingsIn(secretFree(result.stdout));
    if (findings.length === 0) return;
    const out = fileOutsideFindings(ghBatch, findings, {
      label: config.labels.needsTriage,
      reviewed,
      alreadyFiled: filedFindings,
      trusted: trusted.logins,
    });
    if (out.filed.length > 0)
      log(
        `Review findings outside the change filed as ${config.labels.needsTriage} issues: ${out.filed.join(", ")}.`,
      );
    if (out.known > 0)
      log(`${out.known} review finding(s) outside the change already have an issue; not filed.`);
    if (out.failed)
      log(
        `Could not file a review finding outside the change (${secretFree(out.failed).slice(0, 300)}); it stays in the review.`,
      );
  }

  function reviewNotNeeded(prs: OpenPullRequest[], emptyBatch: boolean): boolean {
    // An explicit --review-only is asked for: it always reviews.
    reviewSkipped = reviewOnly ? undefined : skipReview(prs, emptyBatch);
    if (reviewSkipped) log(`Review skipped: ${reviewSkipped}.`);
    return reviewSkipped !== undefined;
  }

  // The PRs of this start a review covers. A batch without a change is not
  // reviewed; the loop's PRs from other branches are.
  function reviewedPrs(
    open: OpenPullRequest[],
    mine: (pr: OpenPullRequest) => boolean,
    emptyBatch: boolean,
  ): OpenPullRequest[] {
    const numbers = reviewTargets(reviewBaseline, open, branch, mine);
    return numbers.flatMap((number) =>
      open.filter((pr) => pr.number === number && !(emptyBatch && pr.head === branch)),
    );
  }

  async function reviewPhase(
    runNumber: number,
    notify: (event: Parameters<typeof notifier.send>[0], message: string) => Promise<void>,
    review: NonNullable<HarnessConfig["review"]>,
    midTheme: boolean,
  ): Promise<void> {
    // gh failing now leaves the prompt's own fallback: the batch branch's PR.
    const openNow = listOpenPullRequests(ghOutput);
    // A PR the loop still commits to is not released to the merge pass:
    // marked ready with half a theme, it could be merged that way.
    const stillWorkedOn = (pr: number): boolean =>
      midTheme &&
      (batchPr?.number === pr || openNow?.find((open) => open.number === pr)?.head === branch);
    // Another run's PR is made by the same App, with the same label and
    // prefix: a numbered run takes the PR of its own theme and no other.
    const mine = (pr: OpenPullRequest): boolean => !report.active && madeByLoop(pr);
    const emptyBatch = trackPr && batchIsEmpty();
    const targets = reviewedPrs(openNow ?? [], mine, emptyBatch);
    const prs = targets.map((pr) => pr.number);
    if (reviewNotNeeded(targets, emptyBatch)) return;
    // What the review covers: the PRs it was given, or the batch branch's.
    const reviewed = () =>
      prs.length > 0
        ? prs
        : (listOpenPullRequests(ghOutput) ?? [])
            .filter((pr) => pr.head === branch)
            .map((pr) => pr.number);
    const promptFile = writeReviewPrompt(config, repoRoot, trusted.logins, prs);
    const reviewPromptHash = runLog.archivePrompt(promptFile);
    const covered = prs.length > 0 ? `, PRs ${prList(prs)}` : "";
    const reviewSignals = reviewSignalsFor(review.maxFixRounds);

    // A review is done when it is posted: a worktree cleanup failing after
    // that does not make it a failed review. The signal comes from the
    // agent's streamed text, since a rejected run() returns nothing.
    const reviewPosted = (since: number): boolean =>
      reviewedSince(reviewed(), lastTrustedReviewAt, since);

    async function reviewOn(
      model: string,
      name: string,
      round: number,
      guard: LimitGuard,
    ): Promise<AgentRunResult> {
      const startedAt = Date.now();
      const streamed = textCollector();
      const controller = new AbortController();
      const limitWatch = guard.watch(controller, (reason) =>
        log(`Review on account ${guard.account.name} aborted: ${reason}.`),
      );
      const agentRun = runAgent({
        name,
        cwd: agentRepo,
        signal: controller.signal,
        sandbox: makeSandbox(
          telemetryEnv(config.telemetry, {
            project: config.project,
            run: runNumber,
            iteration: 1,
            profile: guard.account.name,
            phase: "review",
            header: otlpHeader,
          }),
        ),
        agent: loopAgent(model),
        promptFile,
        maxIterations: 1,
        idleTimeoutSeconds: config.idleTimeoutSeconds,
        completionSignal: reviewSignals,
        branchStrategy: { type: "branch", branch },
        logging: {
          type: "file",
          path: agentLogPath(repoRoot, branch, loopStartedAt, name, paths.logs),
          onAgentStreamEvent: (event) => {
            streamed.onAgentStreamEvent(event);
            limitWatch(event);
          },
        },
        hooks: { sandbox: { onSandboxReady: [...setupCommands] } },
      });
      const result: AgentRunResult = await agentRun.catch((e: Error) => {
        if (guard.tripped) throw e;
        const recovered = afterCleanupFailure(e, streamed.text(), reviewSignals, () =>
          reviewPosted(startedAt),
        );
        log(
          `Worktree cleanup failed after the review ended (${secretFree(e.message).slice(0, 200)}); the review is posted, so it counts.`,
        );
        return recovered;
      });
      const reviewMs = Date.now() - startedAt;
      const usage = usageOfRun(result);
      addCost(costOf(usage, resolveModelPrice(model, config.pricing)), usage);
      const sessions = result.iterations.map((iteration) =>
        readSessionText(iteration.sessionFilePath),
      );
      const line = formatIterationLine({
        iteration: 1,
        iterations: 1,
        phase: "review",
        durationMs: reviewMs,
        usage,
        costUsd: costOf(usage, resolveModelPrice(model, config.pricing)),
        subagents: sessions.some((session) => session === undefined)
          ? undefined
          : sessions.reduce((total, session) => total + subagentCountIn(session ?? ""), 0),
      });
      recordCall(result, {
        run: runNumber,
        phase: "review",
        name,
        iteration: round,
        model,
        prs: reviewed(),
        prompt: reviewPromptHash,
        callMs: reviewMs,
      });
      log(`${line} model=${model}`);
      await notify("review-finished", line);
      return result;
    }

    /** One review of the PRs; undefined when it failed. */
    async function reviewRound(round: number): Promise<AgentRunResult | undefined> {
      const name = round === 0 ? `review-${runNumber}` : `review-${runNumber}-after-fix-${round}`;
      const startMessage =
        round === 0
          ? `Review phase starting (model=${review.model}, account=${pool.current.name}, branch=${branch}${covered}).`
          : `Review after fix round ${round}/${review.maxFixRounds} starting (model=${review.model}, branch=${branch}${covered}).`;
      log(startMessage);
      await notify("review-started", startMessage);
      // A limit the review model hits may be that model's own (the CLI says
      // "You've hit your Fable limit" and the stream reports it as rejected,
      // while the account still serves other models): the fallback model
      // gets a try on the same account first, whether the error text or the
      // stream reported the limit. A limit the fallback hits too is the
      // account's: onAccount sets the account aside and reviews again on the
      // next.
      const reviewOnAccount = (guard: LimitGuard): Promise<AgentRunResult> =>
        reviewOn(review.model, name, round, guard).catch(async (e: Error) => {
          if (!review.fallbackModel || !(guard.tripped || isLimitError(e.message))) throw e;
          const fallbackMessage = `Review on ${review.model} hit a usage limit; reviewing on ${review.fallbackModel} instead.`;
          log(fallbackMessage);
          await notify("review-started", fallbackMessage);
          guard.tripped = undefined;
          return reviewOn(review.fallbackModel, name, round, guard);
        });
      try {
        return await onAccount(notify, reviewOnAccount);
      } catch (e) {
        if (exiting) throw e;
        const message = `Review failed: ${secretFree((e as Error).message).slice(0, 300)}`;
        log(message);
        await notify("review-failed", message);
        return undefined;
      }
    }

    /** One fix round on the implementation model; false when the agent run failed. */
    async function fixRound(round: number, targets: number[]): Promise<boolean> {
      const name = `fix-${runNumber}-${round}`;
      const pending = `fix round ${round}/${review.maxFixRounds} not confirmed by a review`;
      for (const pr of targets) openFixRounds.set(pr, pending);
      const fixPromptFile = writeFixPrompt(config, repoRoot, trusted.logins, targets, round);
      const fixPromptHash = runLog.archivePrompt(fixPromptFile);
      const startMessage = `Fix round ${round}/${review.maxFixRounds} starting (model=${config.model}, branch=${branch}, PRs ${prList(targets)}).`;
      log(startMessage);
      await notify("fix-started", startMessage);
      try {
        const startedAt = Date.now();
        const result = await onAccount(notify, async (guard) => {
          const streamed = textCollector();
          const controller = new AbortController();
          const limitWatch = guard.watch(controller, (reason) =>
            log(`Fix round ${round} on account ${guard.account.name} aborted: ${reason}.`),
          );
          const agentRun = runAgent({
            name,
            cwd: agentRepo,
            signal: controller.signal,
            sandbox: makeSandbox(
              telemetryEnv(config.telemetry, {
                project: config.project,
                run: runNumber,
                iteration: round,
                profile: guard.account.name,
                phase: "fix",
                header: otlpHeader,
              }),
            ),
            agent: loopAgent(config.model),
            promptFile: fixPromptFile,
            maxIterations: 1,
            idleTimeoutSeconds: config.idleTimeoutSeconds,
            completionSignal: FIX_DONE_SIGNAL,
            branchStrategy: { type: "branch", branch },
            logging: {
              type: "file",
              path: agentLogPath(repoRoot, branch, loopStartedAt, name, paths.logs),
              onAgentStreamEvent: (event) => {
                streamed.onAgentStreamEvent(event);
                limitWatch(event);
              },
            },
            hooks: { sandbox: { onSandboxReady: implementSetup } },
          });
          // Like the review: a fix round that pushed and signalled is done,
          // whatever the worktree cleanup after it says.
          return agentRun.catch((e: Error): AgentRunResult => {
            if (guard.tripped) throw e;
            const recovered = afterCleanupFailure(e, streamed.text(), FIX_DONE_SIGNAL, () => true);
            log(
              `Worktree cleanup failed after fix round ${round} ended (${secretFree(e.message).slice(0, 200)}); the round counts.`,
            );
            return recovered;
          });
        });
        const usage = usageOfRun(result);
        addCost(costOf(usage, price), usage);
        const fixMs = Date.now() - startedAt;
        const line = formatIterationLine({
          iteration: round,
          iterations: review.maxFixRounds,
          phase: "fix",
          durationMs: fixMs,
          usage,
          costUsd: costOf(usage, price),
        });
        recordCall(result, {
          run: runNumber,
          phase: "fix",
          name,
          iteration: round,
          model: config.model,
          prs: targets,
          prompt: fixPromptHash,
          callMs: fixMs,
        });
        // Without the signal the round still counts: the next review says
        // what is left.
        log(
          result.completionSignal === FIX_DONE_SIGNAL
            ? line
            : `${line} (ended without ${FIX_DONE_SIGNAL})`,
        );
        await notify("fix-finished", line);
        return true;
      } catch (e) {
        if (exiting) throw e;
        const message = `Fix round ${round} failed: ${secretFree((e as Error).message).slice(0, 300)}`;
        log(message);
        await notify("fix-failed", message);
        return false;
      }
    }

    // The notify event keeps its name, needs-human, for the notify commands
    // and the webhook receiver that already switch on it.
    async function handOver(targets: number[], reason: string): Promise<void> {
      for (const pr of targets.filter(stillWorkedOn)) {
        openFixRounds.set(pr, `${reason}; the theme goes on, reviewed again later`);
        log(
          `${reason} on PR #${pr}; the theme has issues left, so the PR stays a draft and is reviewed again.`,
        );
      }
      // A PR handed over earlier in this start is the merge pass's already.
      const handed = targets
        .filter((pr) => !stillWorkedOn(pr) && !handedToMerge.has(pr))
        .filter((pr) => handToMergePass(pr, reason, reviewedHeads.get(pr)));
      for (const pr of handed) {
        handedToMerge.set(pr, reason);
        openFixRounds.delete(pr);
      }
      if (handed.length === 0) return;
      const message = `${reason}; PRs ${prList(handed)} left to the merge pass.`;
      log(message);
      await notify("needs-human", message);
    }

    /** The PRs the review asks a fix round for; logs the numbers it did not review. */
    function fixTargetsOf(result: AgentRunResult): number[] {
      const { targets, ignored } = resolveFixTargets(
        fixTargetsIn(result.stdout),
        reviewed(),
        report.active,
      );
      if (ignored.length > 0)
        log(`The reviewer named PRs it did not review (${prList(ignored)}); ignored.`);
      return targets;
    }

    let reviewedHeads = new Map<number, string>();
    for (let round = 0; ; round++) {
      reviewedHeads = headsOf(reviewed());
      const result = await reviewRound(round);
      // A review that asks for nothing confirms the fix rounds before it; a
      // failed one leaves them open for the batch summary.
      if (result === undefined) return;
      fileFindingsOutsideDiff(result, reviewed());
      if (result.completionSignal !== FIX_NEEDED_SIGNAL) {
        recordCleanReview(result, reviewedHeads);
        return openFixRounds.clear();
      }
      const targets = fixTargetsOf(result);
      if (round >= review.maxFixRounds)
        return handOver(
          targets,
          `Blocking or major review findings left after ${roundsText(review.maxFixRounds)}`,
        );
      // The first round takes blocking and major findings; a later one runs
      // only for a PR with a blocking finding or a red check left.
      const { next, rest } = fixRoundTargets(round, targets, blockingTargetsIn(result.stdout));
      await handOver(
        rest,
        `Major review findings left after ${roundsText(round)}, none of them blocking`,
      );
      if (next.length === 0) return;
      if (!(await fixRound(round + 1, next)))
        return handOver(next, `Fix round ${round + 1} failed with review findings open`);
    }
  }

  // What the batch summary says waits and on what, as far as this process
  // saw it; gh supplies the rest (labels set by hand, earlier starts).
  const handedToMerge = new Map<number, string>();
  const openFixRounds = new Map<number, string>();
  // gh pr checks exits non-zero when a check failed; its JSON is still the answer.
  const ghRead = (args: string[]): string | undefined => {
    try {
      return ghOutput(args) || undefined;
    } catch (e) {
      const stdout = (e as { stdout?: unknown }).stdout;
      return typeof stdout === "string" && stdout.trim() ? stdout.trim() : undefined;
    }
  };

  // The batch PR's bookkeeping. Like markBlocked: a gh failure is logged,
  // never thrown. An agent that opened the PR itself (the draft could not be
  // opened at start) gets it found here.
  function syncBatchCloses(): void {
    if (!trackPr || closedInBatch.size === 0) return;
    batchPr ??= findBatchPr(ghBatch, branch);
    if (!batchPr) return;
    try {
      const added = syncCloses(
        ghBatch,
        batchPr.number,
        [...closedInBatch].sort((a, b) => a - b),
      );
      if (added.length > 0)
        log(`PR #${batchPr.number}: added ${added.map((issue) => `Closes #${issue}`).join(", ")}.`);
    } catch (e) {
      log(`Could not add the Closes lines to PR #${batchPr.number}: ${(e as Error).message}`);
    }
  }

  // Ready for review only after a batch that ended well: the draft this
  // start opened, or a resumed PR with the agent label (a start that stopped
  // earlier opened it). A stop leaves the draft; an unlabelled resumed PR,
  // the agent's or a human's, keeps its state.
  function readyBatchPr(): void {
    if (!trackPr || !batchPr) return;
    try {
      if (markBatchPrReady(ghBatch, batchPr.number, openedDraft ? undefined : config.labels.agent))
        log(`PR #${batchPr.number} marked ready for review.`);
    } catch (e) {
      log(`Could not mark PR #${batchPr.number} ready for review: ${(e as Error).message}`);
    }
  }

  // The one end of the loop, whatever stopped it: the batch summary goes out
  // first, so the phone sees where the batch stands before the host cleanup
  // (which may take a while) starts. A second caller gets the end already in
  // progress, so one loop sends one summary and waits for its hostPostStop.
  function finishLoop(outcome: string, runId: string, ok = false, fault?: RunFault): Promise<void> {
    // hostPostStop may still need the token; it goes last.
    ending ??= endLoop(outcome, runId, ok, fault).then(() => revokeGithub());
    return ending;
  }

  async function endLoop(
    end: string,
    runId: string,
    ok: boolean,
    knownFault?: RunFault,
  ): Promise<void> {
    runPhase = "hand-over";
    report.update(runPhase, runFacts());
    // A theme that ends without work while its services are down is a failed
    // run, not an empty theme: its issues are not labelled blocked.
    const idle = ok && theme !== undefined && themeCommits === 0 && closedInBatch.size === 0;
    const fault = idle ? await environmentFault() : undefined;
    if (fault) log(`The run ends as failed, not as an empty theme: ${fault}.`);
    const outcome = fault ? `stopped, ${fault}` : end;
    if (fault) ok = false;
    try {
      await endLoopBody(outcome, runId, ok);
    } finally {
      writeRunResult(outcome, ok, fault ? "environment" : knownFault);
    }
  }

  // A numbered run's result.json: written last, after hostPostStop, so a
  // reader that finds it finds a run with nothing left to do.
  function writeRunResult(end: string, ok: boolean, fault: RunFault | undefined): void {
    if (!report.active) return;
    const facts = runFacts();
    // An end before the batch was set up has no reason, files or blocked issues.
    const reason = summaryReady ? batchReason : undefined;
    report.finish(
      // A draft closed as empty is no PR of the run.
      reason?.startsWith("Empty batch:") ? { ...facts, pr: null } : facts,
      {
        end,
        ok,
        reason,
        blocked: summaryReady ? batchBlocked : [],
        blockFailed: summaryReady ? batchBlockFailed : [],
        changedFiles: summaryReady ? changedFiles() : null,
        wip: runWip,
        fault,
        reviewSkipped,
        resumeAt: accountResumeAt,
      },
    );
  }

  // Files the batch branch changes against mainBranch, by GitHub's compare;
  // null when gh could not tell.
  function changedFiles(): string[] | null {
    try {
      const listed: unknown = JSON.parse(
        ghBatch([
          "api",
          `repos/{owner}/{repo}/compare/${config.mainBranch}...${branch}`,
          "--jq",
          "[.files[].filename]",
        ]),
      );
      return Array.isArray(listed) ? listed.map(String) : null;
    } catch {
      return null;
    }
  }

  // `stop --run <id> --json` leaves a request before it ends the session:
  // what the agent had not committed or pushed goes to the batch branch, so
  // the run's clone can be removed. Any other stop pushes nothing.
  async function keepLeftWork(push: () => Promise<WipResult>): Promise<WipResult | null> {
    const result = await push();
    if (result.pushed && result.ref) {
      log(
        `Work on ${branch} was left; it is on origin, branch ${result.ref}${result.commit ? ` (commit ${result.commit} holds what was not committed and has not been through the gate)` : ""}.${result.reason ? ` ${result.reason}.` : ""}`,
      );
      dropSuperseded(result.ref);
      return result;
    }
    if (!result.pushed) log(`Work on ${branch} may be left and was not pushed: ${result.reason}`);
    return result.pushed && !result.leftOut ? null : result;
  }

  // What the end says of the work: what the clone held, and the work of an
  // earlier call that was saved and is not back in the clone.
  function withStranded(left: WipResult | null): WipResult | null {
    leftInClone =
      left !== null &&
      !(left.pushed && !left.leftOut && (left.ref === null || left.ref === branch));
    if (!strandedWip) return withLostFiles(left);
    if (left === null || (left.pushed && !left.leftOut && left.ref === null))
      return withLostFiles(strandedWip);
    const earlier = `work of an earlier call of the run is on ${strandedWip.ref}`;
    return withLostFiles({ ...left, reason: alsoSaying(left.reason, earlier) });
  }
  const alsoSaying = (reason: string | null, more: string): string =>
    reason ? `${reason}; ${more}` : more;

  function withLostFiles(wip: WipResult | null): WipResult | null {
    const gone = [...lostFiles].filter((why) => !wip?.reason?.includes(why));
    if (gone.length === 0) return wip;
    const nothing = { pushed: true, commit: null, ref: null, reason: null, leftOut: false };
    const { reason, ...rest } = wip ?? nothing;
    return {
      ...rest,
      reason: alsoSaying(reason, `not saved from earlier calls: ${gone.join("; ")}`),
    };
  }

  async function pushStoppedWork(): Promise<WipResult> {
    // Docker mode: the container wrote the clone. Nothing of it is read
    // before the run's containers are stopped, and git never runs with a
    // git dir the agent could write (wip.mts).
    const confirm = deps.confirmAgentStopped ?? confirmAgentStopped;
    const network = egress ? paths.network : undefined;
    const result = await (deps.pushWip ?? pushWip)({
      repo: inContainer ? runClone : repoRoot,
      hostRepo: repoRoot,
      branch,
      baseBranch: config.mainBranch,
      runId: paths.runId,
      message: wipMessage(config.commitPrefix, paths.runId),
      trustedWorktree: !inContainer,
      agentStopped: inContainer
        ? () =>
            confirm({
              dirs: cloneDirs(runClone),
              recorded: readRunResources(repoRoot, config.project, paths.runId)?.containers ?? [],
              network,
            })
        : undefined,
    });
    log(
      result.pushed
        ? result.ref
          ? `Stop requested: the work on ${branch} is on origin, branch ${result.ref}${result.commit ? ` (commit ${result.commit} holds what was not committed)` : ""}.`
          : `Stop requested: nothing on ${branch} was left to push.`
        : `Stop requested, but the work on ${branch} was not pushed: ${result.reason}`,
    );
    return result;
  }

  async function endLoopBody(outcome: string, runId: string, ok: boolean): Promise<void> {
    const stopped = outcome.startsWith("stopped by ") && stopRequested(repoRoot, paths);
    if (report.active && stopped) runWip = withStranded(await pushStoppedWork());
    // Whatever else ended the run, what its agent left uncommitted or did not
    // push is not lost with the machine: it goes to the run's separate branch.
    else if (report.active && pushLeftWork)
      runWip = withStranded(
        await keepLeftWork(() =>
          pushLeft(accountResumeAt === undefined ? "run-end" : "account-limit"),
        ),
      );
    if (summaryReady) await sendBatchSummary(outcome, runId, ok);
    // Themes left waiting for a merge: the phone's end message is a stop that
    // needs a human, not a finished backlog.
    if (notifierReady) await notifier.end(outcome, runId, ok && batchWaitingPrs === undefined);
    if (config.hostPostStop.length === 0) return;
    const notifyEnd = (event: "host-post-stop-failed", message: string): Promise<void> =>
      notifierReady ? notifier.send(event, message, runId) : Promise.resolve();
    // Every way out awaits this promise and exits after it, so it never
    // rejects: a hostPostStop that cannot even start (no claim file, no
    // docker config) is a failure like any other, logged and notified.
    try {
      await runHostPostStop(config.hostPostStop, {
        repoRoot,
        claimPath: paths.claim,
        // The run's variables are in this process's environment (the
        // launcher exported them), so the commands take down this run's stack.
        env: hostCommandEnv(),
        timeoutSeconds: config.hostPostStopTimeoutSeconds,
        log,
        notify: notifyEnd,
        // A SIGINT or SIGTERM during the cleanup is stopBySignal's: it waits
        // for this end, so the command must not die with the signal.
        stopOnSignal: false,
      });
    } catch (e) {
      const message = `hostPostStop could not run: ${(e as Error).message}`;
      log(message);
      await notifyEnd("host-post-stop-failed", message);
    }
  }

  // A loop end already under way (a signal during a run or a review) is the
  // end: no next run or theme starts on a stack hostPostStop takes down, and
  // no second summary goes out. The end's own caller exits once it is over;
  // this exit is reached only if that caller did not.
  async function haltIfEnding(): Promise<void> {
    if (!ending) return;
    await ending;
    exit(1);
  }

  // A stop by signal (sandcastle-loop stop kills the tmux session) still
  // tells the phone where the batch stands and takes the stack down. A
  // signal during an end already under way waits for that end: exiting
  // would cut its hostPostStop short.
  async function stopBySignal(signal: string): Promise<void> {
    const code = signal === "SIGINT" ? 130 : 143;
    if (ending) {
      log(`${signal} while the loop was ending; waiting for that end.`);
      await ending;
      exit(code);
    }
    // A signal while the GitHub token is being issued: neither the notifier
    // nor lastRunId exists yet, the end logs only.
    if (!notifierReady) {
      log(`Stopped by ${signal}.`);
      await finishLoop(`stopped by ${signal}`, `0/${config.maxRuns}`);
      exit(code);
    }
    // The end starts now, before the first await, so the loop's own code
    // sees it (haltIfEnding) while the stopped event is still going out.
    const runId = lastRunId;
    ending = (async () => {
      const message = `Stopped by ${signal}.`;
      log(message);
      await notifier.send("stopped", message, runId);
      await endLoop(`stopped by ${signal}`, runId, false);
    })();
    await ending;
    exit(code);
  }

  // What a batch end without work from this start leads to.
  interface IdleEnd {
    /** For the summary and `duvod`: the cause and what happened to the issues. */
    reason: string;
    blocked: number[];
    blockFailed: number[];
    /** The PR is not to be marked ready: it was closed as empty, or the push failed. */
    keepDraft: boolean;
  }

  // The end of a batch this start added nothing to; undefined when it did,
  // or when gh could not tell. Two things follow, each on its own condition:
  // - The draft is closed when this start opened it and the branch has no
  //   difference against mainBranch (0 files in GitHub's compare, so nothing
  //   beyond the `open batch` commit). The branch stays; a resumed PR is
  //   never closed.
  // - The theme's workable issues get labels.blocked when the agent ended
  //   the theme itself (`ok`) and this start made no commit and closed no
  //   issue for it: the next start would take the theme again with the same
  //   result. What the branch held before does not matter, nor who opened
  //   the PR. A stopped or failed batch says nothing about the issues.
  // Commits the agent made that origin does not have are a failed push:
  // nothing is closed or labelled, and the reason says so.
  function endWithoutWork(ok: boolean): IdleEnd | undefined {
    const ownDraft = openedDraft ? batchPr : undefined;
    const blocking = ok && theme !== undefined;
    if (!trackPr || !(ownDraft || blocking)) return undefined;
    if (themeCommits > 0) return failedPush(ownDraft !== undefined);
    const emptyDraft = ownDraft !== undefined && batchIsEmpty() ? ownDraft : undefined;
    // An issue closed without a commit the supervisor saw is work all the same.
    const idle = blocking && closedInBatch.size === 0;
    return emptyDraft || idle ? idleEnd(emptyDraft, idle) : undefined;
  }

  // `emptyDraft`: the draft to close; `idle`: the theme's issues are to be blocked.
  function idleEnd(emptyDraft: BatchPr | undefined, idle: boolean): IdleEnd {
    const state = themeState();
    const cause = emptyBatchCause(state);
    const reason = emptyDraft
      ? `Empty batch: ${branch} has no change against ${config.mainBranch}. ${cause}`
      : `No new commit: this start left ${branch} as it was. ${cause}`;
    const outcome = idle ? blockIdleTheme(reason, state) : undefined;
    const note = outcome?.note ?? "The theme's open issues stay ready for a later start.";
    if (emptyDraft) closeDraft(emptyDraft.number, reason, note);
    return {
      reason: outcome ? `${reason} ${outcome.note}` : reason,
      blocked: outcome?.blocked ?? [],
      blockFailed: outcome?.failed ?? [],
      keepDraft: emptyDraft !== undefined,
    };
  }

  // Commits of this start that origin lacks: its branch holds none of them
  // (the draft's branch equals mainBranch) or does not exist (no PR either).
  function failedPush(ownDraft: boolean): IdleEnd | undefined {
    let missing: string | undefined;
    if (ownDraft) missing = batchIsEmpty() ? "origin's branch has none of them" : undefined;
    else if (!batchPr)
      missing = branchOnOrigin() === false ? "origin has no such branch" : undefined;
    if (!missing) return undefined;
    const reason = `Push failed: this start made ${themeCommits} commits for ${branch}, but ${missing}.${keptWork()} No issue labelled \`${config.labels.blocked}\`.`;
    log(reason);
    return { reason, blocked: [], blockFailed: [], keepDraft: true };
  }

  // True when GitHub's compare of mainBranch and the batch branch lists no
  // file; false when it lists some or gh could not tell.
  function batchIsEmpty(): boolean {
    try {
      const files = ghBatch([
        "api",
        `repos/{owner}/{repo}/compare/${config.mainBranch}...${branch}`,
        "--jq",
        ".files | length",
      ]).trim();
      return files === "0";
    } catch (e) {
      log(`Could not compare ${branch} with ${config.mainBranch}: ${reasonOf(e)}`);
      return false;
    }
  }

  // Whether origin has the batch branch; undefined when gh could not tell.
  function branchOnOrigin(): boolean | undefined {
    try {
      return remoteBranchSha(ghBatch, branch) !== "";
    } catch (e) {
      log(`Could not look up ${branch} on origin: ${reasonOf(e)}`);
      return undefined;
    }
  }

  // The comment says what happened to the issues, so it is written last.
  function closeDraft(pr: number, reason: string, note: string): void {
    try {
      ghBatch([
        "pr",
        "close",
        String(pr),
        "--comment",
        `Closed by the harness. ${reason} The branch stays. ${note}`,
      ]);
      log(`Closed the empty draft PR #${pr}, branch ${branch} kept. ${reason}`);
    } catch (e) {
      log(`Could not close the empty draft PR #${pr}: ${reasonOf(e)}`);
    }
  }

  // The theme's issues that are still in the ready list (open, not blocked,
  // not human-only), split by the predecessor rule: `waits` are held back by
  // a predecessor, `unknown` have one whose state could not be read, and
  // `workable` are the rest. Undefined without a theme or when the backlog
  // cannot be read.
  interface ThemeState {
    open: number[];
    workable: number[];
    waits: Wait[];
    unknown: number[];
  }
  function themeState(): ThemeState | undefined {
    const current = theme;
    const backlog = current ? backlogNow() : undefined;
    if (!current || !backlog) return undefined;
    const predecessors = predecessorMap(backlog);
    const facts = factsOf(backlog);
    const ready = new Set(backlog.ready.map((issue) => issue.number));
    const state: ThemeState = { open: [], workable: [], waits: [], unknown: [] };
    for (const issue of current.issues.filter((number) => ready.has(number))) {
      state.open.push(issue);
      const wait = waitOrUnknown(issue, branch, predecessors, facts);
      if (wait === undefined) state.workable.push(issue);
      else if (wait === "unknown") state.unknown.push(issue);
      else state.waits.push(wait);
    }
    return state;
  }

  // Labels the issues that were workable and still got no change. One that
  // waits for a predecessor is taken again once the predecessor is done, and
  // one whose predecessor could not be read may be such a one: both keep
  // their state. Labelling is bookkeeping, like markBlocked: a gh failure is
  // logged and reported, never thrown. `note` says what happened, for the
  // summary and the PR comment.
  function blockIdleTheme(
    reason: string,
    state: ThemeState | undefined,
  ): { note: string; blocked: number[]; failed: number[] } {
    const label = config.labels.blocked;
    // Issues of the theme this start already labelled for being left open
    // twice are out of the ready list, but they were labelled all the same.
    const earlier = (current: Theme | undefined): number[] =>
      [...stuckBlocked].filter((issue) => current?.issues.includes(issue)).sort((a, b) => a - b);
    const none = (why: string) => {
      const before = earlier(theme);
      const note =
        before.length > 0
          ? `Labelled \`${label}\` earlier in this start, left open by two iterations in a row: ${formatIssues(before)}. No other issue labelled: ${why}`
          : `No issue labelled \`${label}\`: ${why}`;
      log(`Empty theme ${branch}: ${note}`);
      return { note, blocked: before, failed: [] };
    };
    if (!state)
      return none(
        "the theme's issues could not be read, so the theme is not blocked and a later start takes it again.",
      );
    if (state.open.length === 0) return none("the theme has no open issue left.");
    if (state.workable.length === 0 && state.unknown.length === 0)
      return none("every open issue waits for a predecessor.");
    const comment =
      `The harness worked on this issue's theme (\`${branch}\`) and this start ended it with no code change, ` +
      `so it added \`${label}\` and no run takes the issue. ${reason} Remove the label to have it taken again.`;
    const result = blockIssues(ghBatch, state.workable, label, comment);
    const parts: string[] = [];
    if (result.blocked.length > 0)
      parts.push(`Labelled \`${label}\`: ${formatIssues(result.blocked)}.`);
    if (state.waits.length > 0)
      parts.push(
        `Not labelled, waiting for a predecessor: ${formatIssues(state.waits.map((w) => w.issue))}.`,
      );
    if (state.unknown.length > 0)
      parts.push(
        `Not labelled, the state of a predecessor could not be read: ${formatIssues(state.unknown)}.`,
      );
    for (const { issue, reason: why } of result.failed)
      parts.push(
        `Could not label #${issue} (${secretFree(why).slice(0, 200)}): the theme is not blocked and a later start takes it again.`,
      );
    if (result.uncommented.length > 0)
      log(`Could not comment on ${formatIssues(result.uncommented)} after labelling.`);
    const note = parts.join(" ");
    log(`Empty theme ${branch}: ${note}`);
    return { note, blocked: result.blocked, failed: result.failed.map((f) => f.issue) };
  }

  // Where the work is that this start leaves behind, for a reason; "" when there is none.
  function keptWork(): string {
    if (!runWip?.ref) return "";
    const what = runWip.commit ? "Its uncommitted work, not through the gate," : "Its work";
    const more = runWip.reason ? `; ${runWip.reason}` : "";
    return ` ${what} is on branch ${runWip.ref}${more}.`;
  }

  // What the theme's open issues wait for, by the predecessor rule.
  function emptyBatchCause(state: ThemeState | undefined): string {
    const kept = keptWork();
    if (!state) return `The agent left the theme without a commit.${kept}`;
    return state.waits.length > 0
      ? `${state.waits.map(describeWait).join("; ")}.${kept}`
      : `The agent left the theme without a commit; its comments on the issues say why.${kept}`;
  }

  // One message at the end of the loop: what merged, what waits and on what.
  async function sendBatchSummary(outcome: string, runId: string, ok = false): Promise<void> {
    runLog.append({ type: "loop-end", outcome });
    // An end at the account limit says nothing about the batch: its draft and issues stay as they are.
    const idle = accountResumeAt === undefined ? endWithoutWork(ok) : undefined;
    settleLaidBack();
    batchReason = accountResumeAt === undefined ? idle?.reason : keptWork().trim() || undefined;
    batchBlocked = idle?.blocked ?? [];
    batchBlockFailed = idle?.blockFailed ?? [];
    if (ok && !idle?.keepDraft && !(batchPr && openFindings.has(batchPr.number))) readyBatchPr();
    // Themes left waiting for a merge are no finished backlog, whatever the
    // last theme's own end was.
    batchOk = ok && batchWaitingPrs === undefined;
    const summary = collectBatchSummary({
      gh: ghRead,
      mainBranch: config.mainBranch,
      branch,
      since: summarySince,
      labels: { agent: config.labels.agent, needsHuman: config.labels.needsHuman },
      trusted: trusted.logins,
      handedToMerge,
      openFixRounds,
    });
    const formatted = formatBatchSummary(branch, outcome, summary);
    const message = batchReason ? `${formatted}\n${batchReason}` : formatted;
    log(message);
    await notifier.send("batch-summary", message, runId);
  }

  // The repo sandcastle checks the batch branch out of: the agent's clone
  // (docker; undefined before its first run) or this repo (host).
  const checkoutRepo = (): string | undefined => {
    if (!inContainer) return repoRoot;
    const clone = resolve(repoRoot, paths.agentRepo);
    if (!existsSync(resolve(clone, ".git", "HEAD"))) return undefined;
    try {
      scrub(repoRoot);
    } catch (e) {
      log(`Could not reset the git config of ${clone}: ${(e as Error).message}`);
      return undefined;
    }
    return clone;
  };

  // Brings origin's batch branch into the checkout repo; true when it did.
  const fetchBranch = (cwd: string): boolean => {
    try {
      batchGit(["fetch", "--quiet", "origin", branch, config.mainBranch], cwd);
      return true;
    } catch (e) {
      log(`git fetch origin ${branch} failed: ${(e as Error).message}`);
      return false;
    }
  };

  const batchSpec = () => ({
    branch,
    mainBranch: config.mainBranch,
    label: config.labels.agent,
    commitPrefix: config.commitPrefix,
  });
  const reasonOf = (e: unknown) => (e as Error).message;

  // Creates the batch branch on origin; a reason when the draft path is off
  // for this start. A local branch of that name would be checked out instead
  // of the new one and its push refused: it moves to origin's, unless it
  // holds work.
  function newBatchBranch(cwd: string | undefined): string | undefined {
    let local: ReturnType<typeof localBranchState> = { kind: "absent" };
    if (cwd) {
      fetchBranch(cwd);
      try {
        local = localBranchState((args) => batchGit(args, cwd), branch, config.mainBranch);
      } catch (e) {
        return `local branch ${branch} unreadable: ${reasonOf(e)}`;
      }
      if (local.kind === "unsafe") return `local branch ${branch} in ${cwd}: ${local.reason}`;
    }
    try {
      createBatchBranch(ghBatch, batchSpec());
    } catch (e) {
      return reasonOf(e);
    }
    if (cwd && fetchBranch(cwd) && local.kind === "safe") moveLocalBranch(cwd);
    return undefined;
  }

  function moveLocalBranch(cwd: string): void {
    try {
      batchGit(["branch", "--force", branch, `refs/remotes/origin/${branch}`], cwd);
      log(`Local branch ${branch} in ${cwd} moved to origin/${branch}.`);
    } catch (e) {
      log(`Could not move local branch ${branch} to origin/${branch}: ${reasonOf(e)}`);
    }
  }

  // The batch branch on origin, fetched into the checkout repo; a reason when it is not there.
  function batchBranchOnOrigin(cwd: string | undefined): string | undefined {
    let onOrigin: string;
    try {
      onOrigin = remoteBranchSha(ghBatch, branch);
    } catch (e) {
      return reasonOf(e);
    }
    if (!onOrigin) return newBatchBranch(cwd);
    if (cwd) fetchBranch(cwd);
    return undefined;
  }

  function openBatchDraft(): void {
    const skipped = batchBranchOnOrigin(checkoutRepo());
    try {
      if (skipped) throw new Error(skipped);
      batchPr = createDraftPr(ghBatch, batchSpec());
      openedDraft = true;
      log(`Opened draft PR #${batchPr.number} for ${branch}: ${batchPr.url}`);
    } catch (e) {
      log(
        `No draft PR for ${branch} (${secretFree(reasonOf(e)).slice(0, 300)}); the agent opens the PR with its first issue.`,
      );
    }
  }

  // The model's proposal for the batch plan: one read-only agent session
  // over the issue texts, on the account the loop is on. A plan is never
  // worth a failed loop: any failure leaves the order to the rules.
  let planCalls = 0;
  async function proposeOrder(themes: Theme[], run: number): Promise<PlanProposal | undefined> {
    const plan = config.plan;
    if (!plan) return undefined;
    await haltIfEnding();
    const name = `plan-${++planCalls}`;
    const notify: Notify = (event, message) => notifier.send(event, message, lastRunId);
    try {
      if (inContainer) agentRepo = prepare(repoRoot, config.mainBranch);
      const planPromptFile = writePlanPrompt(
        config,
        repoRoot,
        trusted.logins,
        themes.flatMap((t) => t.issues),
      );
      const planPromptHash = runLog.archivePrompt(planPromptFile);
      log(`Batch plan: asking ${plan.model} for the order of ${themes.length} themes.`);
      const startedAt = Date.now();
      const result = await onAccount(notify, (guard) => {
        const controller = new AbortController();
        const limitWatch = guard.watch(controller, (reason) =>
          log(`Batch plan on account ${guard.account.name} aborted: ${reason}.`),
        );
        return runAgent({
          name,
          cwd: agentRepo,
          signal: controller.signal,
          sandbox: makeSandbox(
            telemetryEnv(config.telemetry, {
              project: config.project,
              run,
              iteration: 1,
              profile: guard.account.name,
              phase: "plan",
              header: otlpHeader,
            }),
          ),
          agent: loopAgent(plan.model),
          promptFile: planPromptFile,
          maxIterations: 1,
          idleTimeoutSeconds: config.idleTimeoutSeconds,
          completionSignal: PLAN_DONE_SIGNAL,
          // No theme is chosen yet, and a theme's branch must not exist
          // before its draft PR: the session gets a branch of its own.
          branchStrategy: { type: "branch", branch: `${config.branchPrefix}/plan` },
          logging: {
            type: "file",
            path: agentLogPath(repoRoot, branch, loopStartedAt, name, paths.logs),
            onAgentStreamEvent: limitWatch,
          },
          hooks: { sandbox: { onSandboxReady: [...setupCommands] } },
        });
      });
      const planMs = Date.now() - startedAt;
      const usage = usageOfRun(result);
      const costUsd = costOf(usage, resolveModelPrice(plan.model, config.pricing));
      addCost(costUsd, usage);
      recordCall(result, {
        run,
        phase: "plan",
        name,
        iteration: 1,
        model: plan.model,
        prompt: planPromptHash,
        callMs: planMs,
      });
      log(
        `${formatIterationLine({ iteration: 1, iterations: 1, phase: "plan", durationMs: planMs, usage, costUsd })} model=${plan.model}`,
      );
      // The reason is the model's text and leaves with the webhook: secrets
      // out before it is cut to length.
      const value = planProposalIn(secretFree(result.stdout));
      if (!value) log("Batch plan: the model named no order; ordering by the rules alone.");
      return value;
    } catch (e) {
      if (exiting) throw e;
      log(
        `Batch plan: the model's proposal failed (${secretFree((e as Error).message).slice(0, 300)}); ordering by the rules alone.`,
      );
      return undefined;
    }
  }

  // `themes` (the last theme choice, in plan order) with a model's proposal
  // applied. The model is asked only when the hard conditions leave the first
  // place open and no proposal made from the same issues is at hand.
  async function withProposal(themes: Theme[], run: number): Promise<Theme[]> {
    if (!config.plan || !planRead || themes.length < 2) return themes;
    const made = planInputs(themes, planRead.backlog);
    if (proposal && proposalHolds(proposal.made, made)) return themes;
    if (openChoice(themes, planRead.backlog, planRead.predecessors).length < 2) return themes;
    const value = await proposeOrder(themes, run);
    if (!value) return themes;
    proposal = { made, value };
    return orderThemes();
  }

  // The loop ends with themes left that wait for a merge or an open issue: a
  // human has to act, and both the event and the summary say on what.
  async function endWaiting(prefix: string, runId: string, tail = ""): Promise<void> {
    batchWaitingPrs = unmergedPrsOf(waitingSkips);
    const message = `${prefix}. Needs a human: the remaining themes wait for ${waitingFor()} (${waitingThemes.join(" | ")}).${tail}`;
    log(message);
    await notifier.send("needs-human", message, runId);
    await finishLoop(`needs a human, the remaining themes wait for ${waitingFor()}`, runId, true);
  }

  // The webhook hears from a running loop at least every 10 minutes, limit
  // waits and backoffs included; the notify command never does.
  if (webhookOn)
    stopHeartbeat = startHeartbeat(() => void notifier.heartbeat(lastRunId), {
      every: deps.every,
    });

  if (reviewOnly && !config.review) {
    log("--review-only was given but the config has no 'review' block.");
    await finishLoop("stopped before the review", "review");
    exit(1);
  }
  summaryReady = true;

  if (reviewOnly) {
    await saveCloneWork();
    try {
      if (inContainer) agentRepo = prepare(repoRoot, config.mainBranch);
    } catch (e) {
      log(
        `Could not prepare the agent's clone for the review: ${secretFree((e as Error).message)}`,
      );
      await finishLoop("stopped before the review", "review");
      exit(1);
    }
    await runReviewPhase(1, (event, message) => notifier.send(event, message, "review"));
    await finishLoop("review-only start finished", "review", true);
    exit(0);
  }

  // With work on the branch the harness keeps the batch PR, webhook or not:
  // a draft opens now, so the PR exists from the first event on (and the
  // webhook, when one is set, reports it). An open PR of the branch (a
  // resumed batch) is the batch PR already. Every step is bookkeeping: a
  // failure is logged, and the agent opens the PR with its first issue.
  function openBatchPr(): void {
    if (!(theme || (openAtStart !== undefined && openAtStart > 0))) return;
    trackPr = true;
    batchPr = findBatchPr(ghBatch, branch);
    if (!batchPr) openBatchDraft();
    if (batchPr) {
      promptFile = writePrompt(
        config,
        repoRoot,
        trusted.logins,
        { pr: batchPr.number, opened: openedDraft },
        theme?.issues,
      );
      promptHash = runLog.archivePrompt(promptFile);
    }
  }

  if (themed && !theme) {
    if (!planned) {
      const message =
        "Could not read the issues and PRs from GitHub, so no theme can be chosen; stopping rather than mixing issues on one branch.";
      log(message);
      await notifier.send("stopped", message, lastRunId);
      await finishLoop("stopped, backlog unreadable", lastRunId, false, "environment");
      exit(1);
    }
    if (waitingThemes.length > 0) {
      await endWaiting("No workable issue", lastRunId);
      exit(0);
    }
    // A pinned theme whose issue went to another theme (a tracking issue
    // took it in) is no empty backlog: the start was given a theme that no
    // longer exists, and nothing was worked on.
    const moved = pinned ? pinnedThemeMoved(pinned) : undefined;
    if (pinned && moved) {
      const message = `Theme ${pinned} is not in the backlog: ${moved}. Nothing was worked on; start that theme instead.`;
      log(message);
      await notifier.send("stopped", message, lastRunId);
      await finishLoop(`stopped, ${message}`, lastRunId, false, "theme");
      exit(1);
    }
    const message = "No workable issue, backlog empty.";
    log(message);
    await notifier.send("complete", message, lastRunId);
    await finishLoop("complete, backlog empty", lastRunId, true);
    exit(0);
  }

  // The start chose its theme by the rules, before an agent could be asked;
  // a model's proposal may still put another theme first. The main working
  // tree's branch stays out of it (see the check above).
  if (themed && theme && planned) {
    const first = (await withProposal(planned, 0))[0];
    if (first && first.branch !== branch && first.branch !== checkedOut) {
      log(`Batch plan: starting with ${first.branch} instead of ${branch}.`);
      // The log pairs every loop-start with an end; this theme never ran.
      runLog.append({
        type: "loop-end",
        outcome: `not started, the batch plan starts with ${first.branch}`,
      });
      theme = first;
      branch = first.branch;
      eventContext.branch = branch;
      notifyContext.branch = branch;
      promptFile = writePrompt(config, repoRoot, trusted.logins, undefined, first.issues);
      promptHash = runLog.archivePrompt(promptFile);
      recordLoopStart(first.resumed);
    }
  }

  openBatchPr();

  // Issues of finished themes. A theme the agent left with issues open (an
  // open predecessor) is not taken again in this start unless it gained one.
  const attempted = new Set<number>();
  // The theme after this one; "unreadable" when gh cannot read the issues or
  // PRs, which is not an empty backlog: themes may be left.
  const nextTheme = async (run: number): Promise<Theme | "unreadable" | undefined> => {
    if (!theme || pinned) return undefined;
    for (const issue of theme.issues) attempted.add(issue);
    const themes = planNow((all) =>
      themesInScope(all, scope).filter((t) => t.issues.some((issue) => !attempted.has(issue))),
    );
    if (!themes) return "unreadable";
    return (await withProposal(themes, run))[0];
  };
  function enterTheme(next: Theme): void {
    theme = next;
    branch = next.branch;
    eventContext.branch = branch;
    notifyContext.branch = branch;
    closedEarlier += closedInBatch.size;
    closedInBatch.clear();
    summarySince = new Date(now());
    batchPr = undefined;
    trackPr = false;
    openedDraft = false;
    themeCommits = 0;
    laidBack = [];
    log(`Next theme: ${branch}, issues ${formatIssues(next.issues)}.`);
    promptFile = writePrompt(config, repoRoot, trusted.logins, undefined, next.issues);
    promptHash = runLog.archivePrompt(promptFile);
    openBatchPr();
    recordLoopStart(next.resumed);
  }
  // No issue of the theme is workable any more: nothing for an agent to do.
  const themeFinished = (): boolean => {
    const current = theme;
    if (!current) return false;
    const ready = backlogNow()?.ready;
    return ready !== undefined && !ready.some((i) => current.issues.includes(i.number));
  };

  const onlyIssueLeft = (): number | undefined => {
    const current = theme;
    const left = backlogNow()?.ready.filter(
      (i) => current?.issues.includes(i.number) && !closedInBatch.has(i.number),
    );
    return left?.length === 1 ? left[0]?.number : undefined;
  };

  let otherFailures = 0;
  let stuck: StuckState | undefined;

  for (let runNumber = 1; runNumber <= lastRun; runNumber++) {
    await haltIfEnding();
    const runId = `${runNumber}/${lastRun}`;
    lastRunId = runId;
    if (await deadlineReached()) exit(1);
    // notify() runs the user's command from config and never throws; awaiting
    // it caps the added latency at the notify timeout and guarantees terminal
    // events go out before exit().
    const notify = (event: Parameters<typeof notifier.send>[0], message: string) =>
      notifier.send(event, message, runId);

    const startMessage = `Run ${runId} starting (model=${config.model}, maxIterations=${config.maxIterations}, branch=${branch}${config.maxHours === undefined ? "" : `, deadline=${new Date(deadline).toISOString()}`}).`;
    log(startMessage);
    await notify("run-started", startMessage);

    // A stuck issue is counted across runs: the second iteration that leaves
    // it open may be the first one of the next run.
    const trackStuck = async (outcome: IterationOutcome, iterationId: string): Promise<void> => {
      stuck = nextStuckState(stuck, outcome, iterationId);
      if (!isStuck(stuck)) return;
      // An issue the agent could not finish because the sandbox lost its
      // services says nothing of the issue: no label, and the run ends.
      const fault = await environmentFault();
      if (fault) {
        const message = `Issue #${stuck.issue} left open by ${stuck.count} consecutive iterations, not labelled ${config.labels.blocked}: ${fault}. Stopping the run.`;
        log(message);
        await notify("stopped", message);
        await finishLoop(`stopped, ${fault}`, runId, false, "environment");
        exit(1);
      }
      const message = `Issue #${stuck.issue} left open by ${stuck.count} consecutive iterations (${stuck.iterations.join(", ")}); labelled ${config.labels.blocked}, the agent skips it from now on.`;
      if (markBlocked(stuck)) {
        log(message);
        await notify("issue-blocked", message);
      }
      stuck = undefined;
    };

    let failed: Error | null = null;
    // The limit guard of the call that is running, for the failure handling below.
    let callGuard: LimitGuard | undefined;
    let completed = false;
    let runUsage = ZERO_USAGE;
    let iterations = 0;
    let commits = 0;
    // What the run closed, for the run-finished line: the watcher saw the
    // close in the stream; for an iteration it did not, the closing keywords
    // of the iteration's commits say so.
    const closed = new Set<number>();
    const noteClosed = (outcome: IterationOutcome, iterationCommits: { sha: string }[]): void => {
      const issues =
        outcome.closed && outcome.issue !== undefined
          ? [outcome.issue]
          : closedIssues(iterationCommits.map((commit) => commitMessage(commit.sha)));
      for (const issue of issues) {
        closed.add(issue);
        closedInBatch.add(issue);
      }
      syncBatchCloses();
    };
    const startedAt = Date.now();
    let tipBefore = tipOf(branch);

    try {
      // Every run starts from a clean clone: fresh config, no hooks, origin
      // fetched. A failed fetch fails the run like any other failure.
      if (inContainer) {
        await saveCloneWork();
        agentRepo = prepare(repoRoot, config.mainBranch);
        tipBefore = branchTip(branch, agentRepo);
      }
      // One agent call per issue: the agent ends its turn with ISSUE_DONE and
      // the next call starts a fresh context on the same branch, which is the
      // point of the signal (a context carried from issue to issue is both the
      // expensive and the forgetful one). maxIterations budgets the iterations
      // of a run, so a run is up to that many issues.
      let budget = config.maxIterations;
      let call = 0;
      // After an issue: the review of `when: "issue"`; true when the theme is over.
      const issueFinished = async (): Promise<boolean> => {
        const finished = themeFinished();
        log(
          finished
            ? `Issue done, no workable issue left in theme ${branch}.`
            : `Issue done, next iteration (${budget} of ${config.maxIterations} left in this run).`,
        );
        if (config.review?.when === "issue") await runReviewPhase(runNumber, notify, !finished);
        return finished;
      };
      while (budget > 0) {
        call++;
        const callStartedAt = Date.now();
        const iterationId = `run ${runId} iteration ${call}`;
        const name = `worker-${runNumber}-${call}`;
        // The watcher reads the agent's own stream: which issue this
        // iteration picked, whether it closed it, and whether it started new
        // work afterwards. The last is a hard stop, not a request.
        const watcher = new IterationWatcher();
        const controller = new AbortController();
        // The account is checked before every call: a window at
        // switchAccountAt moves the run to the next account mid-run.
        const account = await ensureAccount(notify);
        // From here to the agent call nothing awaits: a signal so far stops it.
        await haltIfEnding();
        const savedNote = layBackSavedWork();
        const guard = new LimitGuard(account, now);
        callGuard = guard;
        const limitWatch = guard.watch(controller, (reason) =>
          log(`${iterationId} on account ${account.name} aborted: ${reason}.`),
        );
        let result: AgentRunResult;
        try {
          result = await runAgent({
            name,
            cwd: agentRepo,
            signal: controller.signal,
            logging: {
              type: "file",
              path: agentLogPath(repoRoot, branch, loopStartedAt, name, paths.logs),
              onAgentStreamEvent: (event) => {
                limitWatch(event);
                if (guard.tripped || !watcher.see(event)) return;
                // The agent went on after its close command: new work when the
                // issue is closed, a second attempt when the close failed. The
                // call after a failed close is never aborted: it may be the retry,
                // and GitHub can only answer for it after it has run.
                if (confirmClose(watcher) || !watcher.outcome.closed) return;
                log(
                  `Issue #${watcher.outcome.issue ?? "?"} is closed and the agent started new work; ending the iteration.`,
                );
                controller.abort(new Error("sandcastle-loop: issue closed"));
              },
            },
            sandbox: makeSandbox(
              telemetryEnv(config.telemetry, {
                project: config.project,
                run: runNumber,
                iteration: call,
                profile: account.name,
                header: otlpHeader,
              }),
            ),
            // Claude Code in subscription mode, auth via CLAUDE_CODE_OAUTH_TOKEN.
            agent: loopAgent(config.model),
            promptFile,
            // Narrow the issue selection, e.g. SANDCASTLE_SCOPE="only issue #84".
            promptArgs: {
              SCOPE: [theme ? themeNote(theme) : "", scope, savedNote].filter(Boolean).join("\n\n"),
            },
            maxIterations: budget,
            idleTimeoutSeconds: config.idleTimeoutSeconds,
            completionSignal: [COMPLETE_SIGNAL, ISSUE_DONE_SIGNAL],
            branchStrategy: { type: "branch", branch },
            hooks: { sandbox: { onSandboxReady: implementSetup } },
          });
        } catch (e) {
          if (!controller.signal.aborted || guard.tripped) throw e;
          // Everything the iteration had to produce is pushed before the
          // close, so the abort costs only the tail of the turn. Sandcastle
          // reports nothing for an aborted run, hence no usage line.
          iterations += 1;
          budget -= 1;
          log(
            `Iteration aborted after the issue was closed (${iterationId}); no usage reported for it.`,
          );
          confirmClose(watcher);
          recordSession(undefined, {
            run: runNumber,
            phase: "implement",
            name,
            iteration: 1,
            model: config.model,
            issue: watcher.outcome.issue,
            closed: watcher.outcome.closed,
            aborted: true,
            durationMs: Date.now() - callStartedAt,
            commits: [],
            prompt: promptHash,
          });
          noteClosed(watcher.outcome, []);
          labelClosed(watcher.outcome);
          await trackStuck(watcher.outcome, iterationId);
          // The issue is closed and pushed like one that ended with the
          // signal: the theme may be over, and its review is due.
          if (await issueFinished()) {
            completed = true;
            break;
          }
          continue;
        }
        limitWaits = 0;
        iterations += result.iterations.length;
        commits += result.commits.length;
        // Only the batch's own commits are work a push has to bring to origin.
        const own = ownCommits(result.commits.map((commit) => commit.sha)).length;
        themeCommits += own;
        // A call that somehow reports no iteration still costs one, otherwise
        // the budget would never run out.
        budget -= Math.max(result.iterations.length, 1);
        confirmClose(watcher);
        // Closed first, so the issue-done event carries the progress.
        noteClosed(watcher.outcome, result.commits);
        runUsage = addUsage(
          runUsage,
          await reportIterations(result, Date.now() - callStartedAt, notify, {
            run: runNumber,
            name,
            outcome: watcher.outcome,
          }),
        );
        labelClosed(watcher.outcome);
        // An iteration that only read the issue names none in a command. With
        // one issue left in the theme, that is the one it left open.
        const worked =
          result.completionSignal === ISSUE_DONE_SIGNAL &&
          watcher.outcome.issue === undefined &&
          own === 0
            ? { ...watcher.outcome, issue: onlyIssueLeft() }
            : watcher.outcome;
        await trackStuck(worked, iterationId);
        if (result.completionSignal === COMPLETE_SIGNAL) {
          // Commits of the call that ended the theme have had no review yet.
          if (config.review?.when === "issue" && own > 0) await runReviewPhase(runNumber, notify);
          completed = true;
          break;
        }
        if (result.completionSignal === ISSUE_DONE_SIGNAL) {
          if (await issueFinished()) {
            completed = true;
            break;
          }
          continue;
        }
        // No signal: the call spent its whole budget without finishing an
        // issue. The next run starts a new sandbox and syncs the branch.
        break;
      }
      const finishMessage = formatRunTotals(
        iterations,
        commits,
        Date.now() - startedAt,
        runUsage,
        costOf(runUsage, price),
        [...closed].sort((a, b) => a - b),
      );
      log(finishMessage);
      runLog.append({
        type: "run-end",
        run: runNumber,
        outcome: completed ? "complete" : "finished",
        iterations,
        commits,
        closed: [...closed].sort((a, b) => a - b),
        durationMs: Date.now() - startedAt,
        usage: runUsage,
        costUsd: costOf(runUsage, price),
      });
      await notify("run-finished", finishMessage);
      if (config.review?.when === "run")
        await runReviewPhase(runNumber, notify, !completed && runNumber < lastRun);
    } catch (e) {
      if (exiting) throw e;
      failed = e instanceof Error ? e : new Error(String(e));
      runLog.append({
        type: "run-end",
        run: runNumber,
        outcome: "failed",
        error: secretFree(failed.message).slice(0, 2000),
        iterations,
        commits,
        closed: [...closed].sort((a, b) => a - b),
        durationMs: Date.now() - startedAt,
        usage: runUsage,
        costUsd: costOf(runUsage, price),
      });
      const failMessage = `Run failed: ${secretFree(failed.message).slice(0, 300)}`;
      log(failMessage);
      await notify("run-failed", failMessage);
    }

    if (completed) {
      await haltIfEnding();
      const next = await nextTheme(runNumber);
      const done = theme ? `Theme ${branch} done` : "Agent reported COMPLETE";
      if (next === "unreadable") {
        const message = `${done}, but the issues and PRs could not be read from GitHub, so the next theme is unknown; stopping, the next start goes on. ${formatUsage(runUsage)} ${formatCost(costOf(runUsage, price))}`;
        log(message);
        await notify("stopped", message);
        await finishLoop("theme done, backlog unreadable", runId, true);
        exit(1);
      }
      const totals = `${formatUsage(runUsage)} ${formatCost(costOf(runUsage, price))}`;
      if (!next && waitingThemes.length > 0) {
        await endWaiting(done, runId, ` ${totals}`);
        exit(0);
      }
      const completeMessage = `${done}, ${next ? `next ${next.branch}` : "backlog empty"}. ${totals}`;
      log(completeMessage);
      await notify("complete", completeMessage);
      if (!next) {
        await finishLoop("complete, backlog empty", runId, true);
        exit(0);
      }
      // A theme end is no loop end: its summary goes out, the stack stays up
      // for the next theme and hostPostStop waits for the real end. A signal
      // during the awaits before stops here, the next theme not entered.
      await haltIfEnding();
      await sendBatchSummary("complete, theme done", runId, true);
      await haltIfEnding();
      enterTheme(next);
      otherFailures = 0;
      lastRun = runNumber + config.maxRuns;
      continue;
    }

    // A limit makes Claude Code exit non-zero (or the guard aborted the call
    // on the stream's word), and sandcastle turns that into an error carrying
    // stderr or the final `result` event of the failed iteration. Only that
    // text is probed: the agent's own output of a finished run is not, so an
    // issue about rate limiting or a test that prints 429 is no limit. The
    // account is set aside until its reset, a monthly spend limit included,
    // and the next run goes on on the next account, or after the wait.
    const limit = failed && callGuard ? limitOf(failed, callGuard) : undefined;
    if (failed && limit && callGuard) {
      setAside(callGuard.account, limit);
      otherFailures = 0;
      await ensureAccount(notify);
      continue;
    }

    // A rejected token: with another account the loop goes on there; with
    // none left it stops, the backoff would burn hours on a failure that
    // only a human can fix.
    if (failed && isAuthError(failed.message)) {
      if (callGuard && pool.size > 1) {
        dropAccount(callGuard.account, failed);
        await ensureAccount(notify);
        continue;
      }
      const message = `Authentication failed, stopping: ${secretFree(failed.message).slice(0, 300)}`;
      log(message);
      await notify("stopped", message);
      await finishLoop("stopped, authentication failed", runId);
      exit(1);
    }

    if (failed) {
      otherFailures = tipOf(branch) !== tipBefore ? 1 : otherFailures + 1;
      if (otherFailures > FAILURE_BACKOFFS_MIN.length) {
        const message =
          "Seventh consecutive failure without branch movement: stopping, needs manual intervention.";
        log(message);
        await notify("stopped", message);
        await finishLoop(
          "stopped after seven failures without branch movement",
          runId,
          false,
          "environment",
        );
        exit(1);
      }
      const backoffMin = FAILURE_BACKOFFS_MIN[otherFailures - 1];
      if (await deadlineReached(backoffMin * 60_000)) exit(1);
      log(
        `Non-limit failure ${otherFailures}/${FAILURE_BACKOFFS_MIN.length}, pausing ${backoffMin} minutes.`,
      );
      await wait(backoffMin * 60_000);
      continue;
    }

    otherFailures = 0;
    log("maxIterations exhausted without COMPLETE, continuing with another run.");
  }

  const exhaustedMessage = `${config.maxRuns} runs exhausted, stopping. The remaining backlog needs manual review.`;
  log(exhaustedMessage);
  await notifier.send("stopped", exhaustedMessage, `${lastRun}/${lastRun}`);
  await finishLoop(`stopped, ${config.maxRuns} runs exhausted`, `${lastRun}/${lastRun}`);
  exit(1);
}
