import { resolve } from "node:path";
import { isThemeBranch } from "../batch.mts";
import type { HarnessConfig } from "../config.mts";
import type { RunPaths } from "../run-dir.mts";
import { DEFAULT_RUN_ID, parseRunId, RunIdError } from "../run-id.mts";
import { CommandError, SCHEMA } from "./json.mts";

// `run --theme <branch> --run-id r<number> [--account <name>]`: the
// Dispatcher starts one run on one theme. It is a `start` (the same checks,
// update, ports, hostPreStart and tmux session) whose supervisor is pinned to
// the theme's branch: it works on that theme and ends, with no ordering
// model, no `plan` phase and no webhook report (supervisor.mts). The call
// returns once the session is up; the run goes on in tmux, which is not a
// child of the caller. What became of it is `status --run <id> --json`.
//
// The name `run` was the launcher's internal command for the supervisor in
// the tmux session. A session opened by a launcher from before this command
// calls it with no argument at all, so a bare `run` still is the supervisor;
// this launcher's sessions call `supervise`.

/** Whether the launcher was called to be the supervisor of a tmux session. */
export function isSupervisorCall(argv: string[]): boolean {
  return argv.length === 1 && (argv[0] === "supervise" || argv[0] === "run");
}

const usage = (message: string): CommandError =>
  new CommandError("usage", message, { exitCode: 2 });

/** Takes `--name <value>` or `--name=<value>` out of the arguments. */
function takeOption(
  argv: string[],
  name: string,
  missing: () => Error,
): { value: string | undefined; args: string[] } {
  const args: string[] = [];
  let value: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === name) {
      value = argv[++i];
      if (value === undefined || value === "") throw missing();
    } else if (arg.startsWith(`${name}=`)) {
      value = arg.slice(name.length + 1);
      if (value === "") throw missing();
    } else args.push(arg);
  }
  return { value, args };
}

/** `--run <id>` of `status` and `stop`; throws RunIdError on a value that is no run id. */
export function takeRunFlag(argv: string[]): { runId: string | undefined; args: string[] } {
  const taken = takeOption(argv, "--run", () => new RunIdError("--run needs a value (r1, r27)"));
  return {
    runId: taken.value === undefined ? undefined : parseRunId(taken.value),
    args: taken.args,
  };
}

export interface RunArgs {
  theme: string;
  /** A key of keychain.claudeTokens: the account the run starts on; a limit moves it to the next one. */
  account: string | undefined;
}

const RUN_USAGE =
  "usage: sandcastle-loop run --theme <branch> --run-id r<number> [--account <name>]";

/** The arguments of `run` after the command and `--run-id`. */
export function parseRunArgs(config: HarnessConfig, runId: string, argv: string[]): RunArgs {
  const theme = takeOption(argv, "--theme", () => usage(`--theme needs a branch. ${RUN_USAGE}`));
  const account = takeOption(theme.args, "--account", () =>
    usage(`--account needs a name. ${RUN_USAGE}`),
  );
  const rest = account.args.filter((arg) => arg !== "--json");
  if (rest.length > 0) throw usage(`run does not take '${rest[0]}'. ${RUN_USAGE}`);
  if (theme.value === undefined) throw usage(`run needs --theme. ${RUN_USAGE}`);
  if (runId === DEFAULT_RUN_ID)
    throw usage(
      `run needs a numbered run (--run-id r1, r27); r0 is the manual start. ${RUN_USAGE}`,
    );
  if (!isThemeBranch(config, theme.value))
    throw new CommandError(
      "invalid-theme",
      `'${theme.value}' is not a theme branch of this repo (${config.branchPrefix}/tracking-<n> or ${config.branchPrefix}/issue-<n>); \`themes --json\` lists them.`,
      { exitCode: 2 },
    );
  if (account.value !== undefined && !Object.hasOwn(config.keychain.claudeTokens, account.value)) {
    const known = Object.keys(config.keychain.claudeTokens).sort();
    throw new CommandError(
      "unknown-account",
      `Unknown account '${account.value}'. ${known.length === 0 ? "This repo configures none (keychain.claudeTokens)." : `Configured: ${known.join(", ")}.`}`,
      { exitCode: 2 },
    );
  }
  return { theme: theme.value, account: account.value };
}

export interface RunReply {
  schema: 1;
  runId: string;
  branch: string;
  /** The account the run starts on: the one named, or `default`. */
  account: string;
  /** The tmux socket and session of the run. */
  tmux: string;
  /** The process of the run's tmux pane; null when tmux did not say. */
  pid: number | null;
  /** The run's log directory, absolute; `loop.log`, `state.json` and `result.json` are in it. */
  logs: string;
  harness: string;
  harnessUpdatePending: boolean;
}

export function runReply(o: {
  repoRoot: string;
  paths: RunPaths;
  theme: string;
  account: string | undefined;
  pid: number | null;
  harness: string;
  harnessUpdatePending: boolean;
}): RunReply {
  return {
    schema: SCHEMA,
    runId: o.paths.runId,
    branch: o.theme,
    account: o.account ?? "default",
    tmux: o.paths.tmux,
    pid: o.pid,
    logs: resolve(o.repoRoot, o.paths.logs),
    harness: o.harness,
    harnessUpdatePending: o.harnessUpdatePending,
  };
}

/** What is being worked in the clone: the theme of every numbered run that is alive, and whether an old-style loop (run r0) is. */
export interface ActiveThemes {
  /** Theme branch to the id of the run that works it. */
  byTheme: Map<string, string>;
  loop: boolean;
}

/**
 * What the live runs (running, starting or stopping) work: a numbered run
 * the theme of its launch record, run r0 any theme it finds.
 */
export function activeThemes(
  runs: { runId: string }[],
  themeOf: (runId: string) => string | undefined,
): ActiveThemes {
  const byTheme = new Map<string, string>();
  let loop = false;
  for (const { runId } of runs) {
    if (runId === DEFAULT_RUN_ID) {
      loop = true;
      continue;
    }
    const theme = themeOf(runId);
    if (theme !== undefined && !byTheme.has(theme)) byTheme.set(theme, runId);
  }
  return { byTheme, loop };
}

/**
 * A theme is one run's at a time, and an old-style loop takes any theme it
 * finds: both are refused to repeat later. The run's own id is the start's
 * to refuse.
 */
export function refuseActiveTheme(theme: string, runId: string, active: ActiveThemes): void {
  if (active.loop)
    throw new CommandError(
      "loop-active",
      `Run ${runId} is not started: a loop without a run id (r0) is alive in this clone and takes the themes it finds. Start again when it has ended.`,
      { retryable: true },
    );
  const other = active.byTheme.get(theme);
  if (other !== undefined && other !== runId)
    throw new CommandError(
      "theme-active",
      `Run ${runId} is not started: run ${other} is working ${theme}. Start again when it has ended.`,
      { retryable: true },
    );
}

/** Flags that take a value: what follows one is never the command. */
const VALUE_FLAGS = ["--run-id", "--run", "--theme", "--account"];

/**
 * The command among the arguments, wherever the flags are, and the arguments
 * with it in front: `--json status --run r5` is `status --json --run r5`.
 */
export function commandOf(argv: string[]): { command: string | undefined; args: string[] } {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (VALUE_FLAGS.includes(arg)) i++;
    else if (!arg.startsWith("--"))
      return { command: arg, args: [arg, ...argv.slice(0, i), ...argv.slice(i + 1)] };
  }
  return { command: undefined, args: argv };
}

/** The commands whose stdout is one JSON object with `--json`; `run` always is one. */
const JSON_COMMANDS = ["themes", "status", "stop"];

/** A launcher call: its command, the arguments with the command first, and whether stdout is one JSON object. */
export function invocation(argv: string[]): {
  command: string | undefined;
  args: string[];
  supervisor: boolean;
  json: boolean;
} {
  const { command, args } = commandOf(argv);
  const supervisor = isSupervisorCall(args);
  const jsonCommand =
    command === "run" || (JSON_COMMANDS.includes(command ?? "") && args.includes("--json"));
  return { command, args, supervisor, json: !supervisor && jsonCommand };
}

/** The pid of the session's first pane, from `tmux list-panes -F '#{pane_pid}'`. */
export function panePid(status: number | null, stdout: string): number | null {
  const pid = Number(stdout.trim().split("\n")[0]);
  return status === 0 && Number.isInteger(pid) && pid > 0 ? pid : null;
}
