import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { claudeCode, run } from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import { noSandbox } from "@ai-hero/sandcastle/sandboxes/no-sandbox";
import { openPullRequestHeads, resolveBatchBranch } from "./batch.mts";
import { CLAUDE_HOME_PATH, applyEnvOverrides, type HarnessConfig } from "./config.mts";
import { isAuthError, isLimitError, parseResetWaitMs } from "./limit.mts";
import { closedIssues, formatIssues } from "./issues.mts";
import { createNotifier } from "./notify.mts";
import { COMPLETE_SIGNAL, writePrompt } from "./prompt.mts";
import { ZERO_USAGE, addUsage, formatUsage, parseSessionTotals, type TokenUsage } from "./usage.mts";

// Supervisor: run() in a limit-survival loop. A Claude subscription usage
// limit aborts the run; the supervisor waits for the reset and continues on
// the same branch. Started by the launcher inside tmux (`sandcastle-loop run`).

const LIMIT_FALLBACK_MS = 30 * 60_000;
// Exponential backoff for non-limit failures, ~5 h in total.
const FAILURE_BACKOFFS_MIN = [5, 10, 20, 40, 80, 160];

function log(message: string): void {
  console.log(`[loop ${new Date().toISOString()}] ${message}`);
}

function git(args: string[], cwd?: string): string {
  return execFileSync("git", args, { encoding: "utf8", cwd }).trim();
}

// Progress is measured by movement of the batch branch ref, not by run()'s
// return value.
function branchTip(branch: string): string {
  try {
    return git(["rev-parse", "--verify", "--quiet", branch]);
  } catch {
    return "";
  }
}

function requireToken(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set; the launcher reads it from the Keychain inside the tmux command`);
  }
  return value;
}

/** The slice of sandcastle's IterationResult the supervisor reads. */
export interface AgentIteration {
  /** Host path of the captured session JSONL; the source of the iteration's consumption. */
  sessionFilePath?: string;
  /** Last assistant message only (context window at the end); fallback when no session was captured. */
  usage?: TokenUsage;
}

/** The slice of sandcastle's run() result the supervisor reads. */
export interface AgentRunResult {
  stdout: string;
  completionSignal: string | undefined;
  iterations: AgentIteration[];
  /** SHAs only; the messages come from git (the worktree shares the repo's object store). */
  commits: { sha: string }[];
}

function iterationUsage(iteration: AgentIteration): TokenUsage | undefined {
  if (iteration.sessionFilePath && existsSync(iteration.sessionFilePath)) {
    try {
      const total = parseSessionTotals(readFileSync(iteration.sessionFilePath, "utf8"));
      if (total) return total;
    } catch {
      // unreadable session file: fall through to the snapshot
    }
  }
  return iteration.usage;
}

/** Logs each iteration's consumption; returns the run total and how many iterations had no data. */
function logUsage(iterations: AgentIteration[]): { total: TokenUsage; unknown: number } {
  let total = ZERO_USAGE;
  let unknown = 0;
  iterations.forEach((iteration, index) => {
    const usage = iterationUsage(iteration);
    const label = `Iteration ${index + 1}/${iterations.length} tokens`;
    if (!usage) {
      unknown++;
      log(`${label}: no usage data (session not captured).`);
      return;
    }
    total = addUsage(total, usage);
    log(`${label}: ${formatUsage(usage)}.`);
  });
  return { total, unknown };
}

/** Injection points for tests; production uses the defaults. */
export interface SupervisorDeps {
  runAgent?: (options: Parameters<typeof run>[0]) => Promise<AgentRunResult>;
  exit?: (code: number) => never;
  sleep?: (ms: number) => Promise<void>;
  /** Full commit message of a SHA in the repo; "" when unreadable. */
  commitMessage?: (sha: string) => string;
  /** Clock for the maxHours deadline. */
  now?: () => number;
  /** Head branches of open PRs (batch branch resume); production asks gh. */
  openPullRequestHeads?: () => string[];
}

export async function runSupervisor(
  baseConfig: HarnessConfig,
  repoRoot: string = process.cwd(),
  deps: SupervisorDeps = {},
): Promise<never> {
  const runAgent = deps.runAgent ?? run;
  const exit: (code: number) => never = deps.exit ?? process.exit;
  const wait = deps.sleep ?? ((ms: number) => sleep(ms));
  const commitMessage =
    deps.commitMessage ??
    ((sha: string) => {
      try {
        return git(["show", "-s", "--format=%B", sha], repoRoot);
      } catch {
        return "";
      }
    });
  const now = deps.now ?? Date.now;
  const config = applyEnvOverrides(baseConfig);
  const batch = resolveBatchBranch(config, deps.openPullRequestHeads ?? (() => openPullRequestHeads(config, repoRoot)));
  const branch = batch.branch;
  if (batch.resumed) log(`Continuing on ${branch}: its PR into ${config.mainBranch} is still open.`);
  const notifier = createNotifier(config.notify, { project: config.project, branch }, { warn: log });
  // Wall-clock deadline: maxRuns caps attempts, this caps time, so a loop
  // stretched by limit waits and backoffs cannot run for days unnoticed.
  const deadline = config.maxHours === undefined ? Infinity : now() + config.maxHours * 3_600_000;
  const deadlineReached = async (afterMs = 0): Promise<boolean> => {
    if (now() + afterMs < deadline) return false;
    const message =
      afterMs > 0
        ? `maxHours=${config.maxHours}: a ${Math.round(afterMs / 60_000)}-minute wait would end past the deadline; stopping. The remaining backlog needs manual review.`
        : `maxHours=${config.maxHours} reached; stopping. The remaining backlog needs manual review.`;
    log(message);
    await notifier.send("stopped", message, lastRunId);
    return true;
  };
  let lastRunId = `0/${config.maxRuns}`;
  const claudeToken = requireToken("CLAUDE_CODE_OAUTH_TOKEN");
  const githubToken = requireToken("GH_TOKEN");

  // Git refuses to check out one branch in two worktrees. The agent gets the
  // batch branch in its own worktree under .sandcastle/worktrees/, so the main
  // working tree must not sit on it.
  const checkedOut = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (checkedOut === branch) {
    log(`The main working tree has '${branch}' checked out, which the agent worktree needs. Switch elsewhere (e.g. 'git checkout ${config.mainBranch}') and start again.`);
    exit(1);
  }

  const promptFile = writePrompt(config, repoRoot);

  // The tokens travel as agent environment, never via files. Docker: container
  // env. Host: process env of the agent, plus a private Claude config dir so
  // the agent inherits none of the machine's MCP servers, hooks or skills.
  const agentEnv = {
    CLAUDE_CODE_OAUTH_TOKEN: claudeToken,
    GH_TOKEN: githubToken,
    ...config.sandboxEnv,
  };
  const claudeHome = resolve(repoRoot, CLAUDE_HOME_PATH);
  if (config.sandbox === "host") mkdirSync(claudeHome, { recursive: true });
  const makeSandbox = () =>
    config.sandbox === "host"
      ? noSandbox({ env: { ...agentEnv, CLAUDE_CONFIG_DIR: claudeHome } })
      : docker({ imageName: config.image, env: agentEnv });
  // gh auth setup-git wires GH_TOKEN into git inside the container (branch
  // push, PR). On the host git already uses gh as its credential helper
  // (checked at start); rewriting the global config there is not ours to do.
  const setupCommands = config.sandbox === "host" ? [] : [{ command: "gh auth setup-git" }];

  let otherFailures = 0;
  let limitWaits = 0;

  for (let runNumber = 1; runNumber <= config.maxRuns; runNumber++) {
    const runId = `${runNumber}/${config.maxRuns}`;
    lastRunId = runId;
    if (await deadlineReached()) exit(1);
    // notify() runs the user's command from config and never throws; awaiting
    // it caps the added latency at the notify timeout and guarantees terminal
    // events go out before exit().
    const notify = (event: Parameters<typeof notifier.send>[0], message: string) => notifier.send(event, message, runId);

    const startMessage = `Run ${runId} starting (model=${config.model}, maxIterations=${config.maxIterations}, branch=${branch}${config.maxHours === undefined ? "" : `, deadline=${new Date(deadline).toISOString()}`}).`;
    log(startMessage);
    await notify("run-started", startMessage);

    let failed: Error | null = null;
    let completed = false;
    const tipBefore = branchTip(branch);

    try {
      const result = await runAgent({
        name: `worker-${runNumber}`,
        sandbox: makeSandbox(),
        // Claude Code in subscription mode, auth via CLAUDE_CODE_OAUTH_TOKEN.
        agent: claudeCode(config.model),
        promptFile,
        // Narrow the issue selection, e.g. SANDCASTLE_SCOPE="only issue #84".
        promptArgs: { SCOPE: process.env.SANDCASTLE_SCOPE ?? "" },
        maxIterations: config.maxIterations,
        idleTimeoutSeconds: config.idleTimeoutSeconds,
        completionSignal: COMPLETE_SIGNAL,
        branchStrategy: { type: "branch", branch },
        hooks: {
          sandbox: {
            onSandboxReady: [
              ...setupCommands,
              // Sandcastle's default hook timeout is 60 s; a cold `npm ci`
              // or a first cargo fetch exceeds it and would burn the whole
              // iteration, so setup commands get 10 minutes each.
              ...config.sandboxSetup.map((command) => ({ command, timeoutMs: 600_000 })),
            ],
          },
        },
      });
      completed = result.completionSignal !== undefined;
      const usage = logUsage(result.iterations);
      const usageNote = usage.unknown === result.iterations.length ? "tokens unknown" : `tokens ${formatUsage(usage.total)}${usage.unknown ? ` (${usage.unknown} iterations without data)` : ""}`;
      const closed = closedIssues(result.commits.map((commit) => commitMessage(commit.sha)));
      const commitsNote = `${result.commits.length} commits${closed.length ? ` closing ${formatIssues(closed)}` : ""}`;
      const finishMessage = `Run finished: ${result.iterations.length} iterations, ${commitsNote}, ${usageNote}.`;
      log(finishMessage);
      await notify("run-finished", finishMessage);
    } catch (e) {
      failed = e instanceof Error ? e : new Error(String(e));
      const failMessage = `Run failed: ${failed.message.slice(0, 300)}`;
      log(failMessage);
      await notify("run-failed", failMessage);
    }

    if (completed) {
      log("Agent reported COMPLETE, backlog empty.");
      await notify("complete", "Agent reported COMPLETE, backlog empty.");
      exit(0);
    }

    // A bad or expired token is terminal: the backoff would burn hours on a
    // failure that only a human can fix.
    if (failed && isAuthError(failed.message)) {
      const message = `Authentication failed, stopping: ${failed.message.slice(0, 300)}`;
      log(message);
      await notify("stopped", message);
      exit(1);
    }

    // A usage limit makes Claude Code exit non-zero, and sandcastle turns
    // that into an error carrying stderr or the final `result` event of the
    // failed iteration. Only that text is probed: the agent's own output of
    // a finished run is not, so an issue about rate limiting or a test that
    // prints 429 no longer parks the loop for 30 minutes.
    if (failed && isLimitError(failed.message)) {
      limitWaits = branchTip(branch) !== tipBefore ? 1 : limitWaits + 1;
      if (limitWaits > 6) {
        const message = "Seventh consecutive limit wait without a commit: false limit detection or a stuck state; stopping.";
        log(message);
        await notify("stopped", message);
        exit(1);
      }
      const waitMs = parseResetWaitMs(failed.message) ?? LIMIT_FALLBACK_MS;
      if (await deadlineReached(waitMs)) exit(1);
      const waitMessage = `Usage limit, waiting ${Math.round(waitMs / 60_000)} minutes for the reset.`;
      log(waitMessage);
      await notify("limit-wait", waitMessage);
      otherFailures = 0;
      await wait(waitMs);
      continue;
    }

    if (failed) {
      otherFailures = branchTip(branch) !== tipBefore ? 1 : otherFailures + 1;
      limitWaits = 0;
      if (otherFailures > FAILURE_BACKOFFS_MIN.length) {
        const message = "Sixth consecutive failure without branch movement: stopping, needs manual intervention.";
        log(message);
        await notify("stopped", message);
        exit(1);
      }
      const backoffMin = FAILURE_BACKOFFS_MIN[otherFailures - 1];
      if (await deadlineReached(backoffMin * 60_000)) exit(1);
      log(`Non-limit failure ${otherFailures}/${FAILURE_BACKOFFS_MIN.length}, pausing ${backoffMin} minutes.`);
      await wait(backoffMin * 60_000);
      continue;
    }

    otherFailures = 0;
    limitWaits = 0;
    log("maxIterations exhausted without COMPLETE, continuing with another run.");
  }

  const exhaustedMessage = `${config.maxRuns} runs exhausted, stopping. The remaining backlog needs manual review.`;
  log(exhaustedMessage);
  await notifier.send("stopped", exhaustedMessage, `${config.maxRuns}/${config.maxRuns}`);
  exit(1);
}
