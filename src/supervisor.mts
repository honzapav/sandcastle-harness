import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { claudeCode, run } from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import { noSandbox } from "@ai-hero/sandcastle/sandboxes/no-sandbox";
import { CLAUDE_HOME_PATH, applyEnvOverrides, batchBranch, type HarnessConfig } from "./config.mts";
import { isLimitError, parseResetWaitMs } from "./limit.mts";
import { createNotifier } from "./notify.mts";
import { COMPLETE_SIGNAL, ISSUE_DONE_SIGNAL, writePrompt } from "./prompt.mts";
import { resolveModelPrice, type TokenUsage } from "./pricing.mts";
import {
  ZERO_USAGE,
  addUsage,
  costOf,
  formatCost,
  formatIterationLine,
  formatRunTotals,
  formatUsage,
  issueNumberIn,
  readSessionText,
  sessionDurationMs,
} from "./usage.mts";

// Supervisor: run() in a limit-survival loop. A Claude subscription usage
// limit aborts the run; the supervisor waits for the reset and continues on
// the same branch. Started by the launcher inside tmux (`sandcastle-loop run`).

const LIMIT_FALLBACK_MS = 30 * 60_000;
// Exponential backoff for non-limit failures, ~5 h in total.
const FAILURE_BACKOFFS_MIN = [5, 10, 20, 40, 80, 160];

function log(message: string): void {
  console.log(`[loop ${new Date().toISOString()}] ${message}`);
}

function git(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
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

/** The slice of sandcastle's per-iteration result the supervisor reads. */
export interface AgentIteration {
  readonly sessionFilePath?: string;
  readonly usage?: TokenUsage;
}

/** The slice of sandcastle's run() result the supervisor reads. */
export interface AgentRunResult {
  stdout: string;
  completionSignal?: string | undefined;
  iterations: AgentIteration[];
  commits: unknown[];
}

/** Injection points for tests; production uses the defaults. */
export interface SupervisorDeps {
  runAgent?: (options: Parameters<typeof run>[0]) => Promise<AgentRunResult>;
  exit?: (code: number) => never;
  sleep?: (ms: number) => Promise<void>;
}

export async function runSupervisor(
  baseConfig: HarnessConfig,
  repoRoot: string = process.cwd(),
  deps: SupervisorDeps = {},
): Promise<never> {
  const runAgent = deps.runAgent ?? run;
  const exit: (code: number) => never = deps.exit ?? process.exit;
  const wait = deps.sleep ?? ((ms: number) => sleep(ms));
  const config = applyEnvOverrides(baseConfig);
  const branch = batchBranch(config);
  const notifier = createNotifier(config.notify, { project: config.project, branch }, { warn: log });
  const price = resolveModelPrice(config.model, config.pricing);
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

  // Sandcastle reports usage per iteration but neither a clock nor the issue
  // the iteration worked on; both are read from the captured session, and a
  // call of a single iteration falls back to its own output and wall clock.
  async function reportIterations(
    result: AgentRunResult,
    callMs: number,
    notify: (event: Parameters<typeof notifier.send>[0], message: string) => Promise<void>,
  ): Promise<TokenUsage> {
    let total = ZERO_USAGE;
    for (const [index, iteration] of result.iterations.entries()) {
      const session = readSessionText(iteration.sessionFilePath);
      const only = result.iterations.length === 1;
      const usage = addUsage(ZERO_USAGE, iteration.usage);
      const line = formatIterationLine({
        iteration: index + 1,
        iterations: result.iterations.length,
        issue: (session === undefined ? undefined : issueNumberIn(session)) ?? (only ? issueNumberIn(result.stdout) : undefined),
        durationMs: (session === undefined ? undefined : sessionDurationMs(session)) ?? (only ? callMs : undefined),
        usage,
        costUsd: costOf(usage, price),
      });
      total = addUsage(total, usage);
      log(line);
      await notify("issue-done", line);
    }
    return total;
  }

  let otherFailures = 0;
  let limitWaits = 0;

  for (let runNumber = 1; runNumber <= config.maxRuns; runNumber++) {
    const runId = `${runNumber}/${config.maxRuns}`;
    // notify() runs the user's command from config and never throws; awaiting
    // it caps the added latency at the notify timeout and guarantees terminal
    // events go out before exit().
    const notify = (event: Parameters<typeof notifier.send>[0], message: string) => notifier.send(event, message, runId);

    const startMessage = `Run ${runId} starting (model=${config.model}, maxIterations=${config.maxIterations}, branch=${branch}).`;
    log(startMessage);
    await notify("run-started", startMessage);

    let stdout = "";
    let failed: Error | null = null;
    let completed = false;
    let runUsage = ZERO_USAGE;
    let iterations = 0;
    let commits = 0;
    const startedAt = Date.now();
    const tipBefore = branchTip(branch);

    try {
      // One agent call per issue: the agent ends its turn with ISSUE_DONE and
      // the next call starts a fresh context on the same branch, which is the
      // point of the signal (a context carried from issue to issue is both the
      // expensive and the forgetful one). maxIterations budgets the iterations
      // of a run, so a run is up to that many issues.
      let budget = config.maxIterations;
      let call = 0;
      while (budget > 0) {
        call++;
        const callStartedAt = Date.now();
        const result = await runAgent({
          name: `worker-${runNumber}-${call}`,
          sandbox: makeSandbox(),
          // Claude Code in subscription mode, auth via CLAUDE_CODE_OAUTH_TOKEN.
          agent: claudeCode(config.model),
          promptFile,
          // Narrow the issue selection, e.g. SANDCASTLE_SCOPE="only issue #84".
          promptArgs: { SCOPE: process.env.SANDCASTLE_SCOPE ?? "" },
          maxIterations: budget,
          idleTimeoutSeconds: config.idleTimeoutSeconds,
          completionSignal: [COMPLETE_SIGNAL, ISSUE_DONE_SIGNAL],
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
        stdout = result.stdout;
        iterations += result.iterations.length;
        commits += result.commits.length;
        // A call that somehow reports no iteration still costs one, otherwise
        // the budget would never run out.
        budget -= Math.max(result.iterations.length, 1);
        runUsage = addUsage(runUsage, await reportIterations(result, Date.now() - callStartedAt, notify));
        if (result.completionSignal === COMPLETE_SIGNAL) {
          completed = true;
          break;
        }
        if (result.completionSignal === ISSUE_DONE_SIGNAL) {
          log(`Issue done, next iteration (${budget} of ${config.maxIterations} left in this run).`);
          continue;
        }
        // No signal: the call spent its whole budget without finishing an
        // issue. The next run starts a new sandbox and syncs the branch.
        break;
      }
      const finishMessage = formatRunTotals(iterations, commits, Date.now() - startedAt, runUsage, costOf(runUsage, price));
      log(finishMessage);
      await notify("run-finished", finishMessage);
    } catch (e) {
      failed = e instanceof Error ? e : new Error(String(e));
      stdout = failed.message;
      const failMessage = `Run failed: ${failed.message.slice(0, 300)}`;
      log(failMessage);
      await notify("run-failed", failMessage);
    }

    if (completed) {
      const completeMessage = `Agent reported COMPLETE, backlog empty. ${formatUsage(runUsage)} ${formatCost(costOf(runUsage, price))}`;
      log(completeMessage);
      await notify("complete", completeMessage);
      exit(0);
    }

    const probe = stdout.slice(-4000);
    if (isLimitError(probe)) {
      limitWaits = branchTip(branch) !== tipBefore ? 1 : limitWaits + 1;
      if (limitWaits > 6) {
        const message = "Seventh consecutive limit wait without a commit: false limit detection or a stuck state; stopping.";
        log(message);
        await notify("stopped", message);
        exit(1);
      }
      const waitMs = parseResetWaitMs(probe) ?? LIMIT_FALLBACK_MS;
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
