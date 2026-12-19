import { accountExportLines } from "./accounts.mts";
import { type HarnessConfig, REVIEW_ONLY_ENV } from "./config.mts";
import { GITHUB_APP_KEY_ENV } from "./githubapp.mts";
import { DEFAULT_RUN_ID } from "./run-id.mts";
import { type RunPorts, runEnv, runEnvShellLines } from "./run-ports.mts";
import { secretExportLines, secretGuardLines } from "./secrets.mts";
import { type KeepAwake, secretReadShell } from "./secretstore.mts";
import { HEADER_ENV, PROFILE_ENV } from "./telemetry.mts";
import { webhookExportLines } from "./webhook.mts";

// The parts of the launcher (cli.mts) that decide what a run is started
// with and in which order, kept apart from the processes it spawns so they
// can be tested: the command of the tmux session, what a start prints, the
// order of a start's steps, and which ports `start` and `stop` work with.

export class StartError extends Error {}

/** The run this start is for already has a session. */
export class SessionRunningError extends StartError {}

/** Pins the supervisor to a branch (batch.mts, resolveBatchBranch). */
const BRANCH_ENV = "SANDCASTLE_BRANCH";

/** The Keychain entry of the loop's GitHub identity: the App's private key or the token. */
export function githubService(config: HarnessConfig): string {
  return config.githubApp?.privateKeyKeychainService ?? (config.keychain.githubToken as string);
}

export interface LoopCommandOptions {
  config: HarnessConfig;
  claudeService: string;
  accounts: { name: string; service: string }[];
  /** The run's variables (run-ports.mts); empty for a start that reserved nothing. */
  runVars: Record<string, string>;
  profile?: string;
  reviewOnly?: boolean;
  /** The theme branch a dispatched run works on (`run --theme`); the supervisor is pinned to it. */
  theme?: string;
  /** The run's loop.log. */
  logPath: string;
  /** PATH of the launcher. */
  path: string;
  /** The launcher the session runs `supervise` with. */
  bin: string;
  /** Keeps the machine awake (secretstore.mts). */
  keepAwake: KeepAwake;
}

// The loop process reads its own tokens: the Keychain is unlocked by the
// launcher's checks, and the tmux server runs as the same user. A session
// created on an already-running tmux server inherits that server's
// environment, not the launcher's, so exporting the tokens there would be
// dropped or, on a server shared with another loop, replaced by that loop's
// tokens. PATH is passed for the same reason.
export function loopCommand(o: LoopCommandOptions): string {
  const { config, logPath } = o;
  if (o.path.includes("'"))
    throw new StartError("PATH contains a single quote; cannot pass it to tmux safely.");
  if (o.theme !== undefined && !/^[A-Za-z0-9._/-]+$/.test(o.theme))
    throw new StartError(`The theme branch '${o.theme}' cannot be passed to tmux safely.`);
  // The OTLP header is a secret and travels like the tokens: read inside the
  // session, never in argv, config or the log.
  // With an App the launcher hands over its private key; the supervisor
  // issues the tokens.
  const githubVar = config.githubApp ? GITHUB_APP_KEY_ENV : "GH_TOKEN";
  const telemetry = config.telemetry
    ? [`export ${HEADER_ENV}="$(${secretReadShell(config.telemetry.headerKeychainService)})"`]
    : [];
  return [
    `export PATH='${o.path}'`,
    `export ${PROFILE_ENV}='${o.profile ?? "default"}'`,
    // The run the supervisor is, and the ports reserved for it (run-ports.mts).
    ...runEnvShellLines(o.runVars),
    // A pin to a theme branch: the supervisor works on that theme and ends.
    ...(o.theme === undefined ? [] : [`export ${BRANCH_ENV}='${o.theme}'`]),
    `export CLAUDE_CODE_OAUTH_TOKEN="$(${secretReadShell(o.claudeService)})"`,
    // Every account the loop may switch to on a limit; the start one first.
    ...accountExportLines(o.accounts),
    `export ${githubVar}="$(${secretReadShell(githubService(config))})"`,
    ...telemetry,
    // Further secrets a repo declares: read the same way, one line each.
    ...secretExportLines(config.keychain.sandboxSecrets),
    ...secretExportLines(config.keychain.notifySecrets, "notifySecrets"),
    ...(o.reviewOnly ? [`export ${REVIEW_ONLY_ENV}=1`] : []),
    `if [ -z "$CLAUDE_CODE_OAUTH_TOKEN" ] || [ -z "$${githubVar}" ]; then`,
    `  echo 'Keychain read failed inside the tmux session; unlock the login keychain and rerun sandcastle-loop start' | tee -a ${logPath} >&2`,
    `  exit 1`,
    `fi`,
    ...secretGuardLines(config.keychain.sandboxSecrets, logPath),
    ...secretGuardLines(config.keychain.notifySecrets, logPath, "notifySecrets"),
    ...webhookExportLines(config, logPath),
    // `supervise` and not `run`: `run` with arguments is the Dispatcher's
    // command (cli.mts). A bare `run` still starts the supervisor, for a
    // session opened by a launcher from before the rename.
    ...o.keepAwake.setup,
    `${o.keepAwake.prefix} '${o.bin}' supervise 2>&1 | tee -a ${logPath}`,
  ].join("\n");
}

/** What a start prints once its session is up. */
export function startedLines(o: {
  runId: string;
  session: string;
  /** The batch branch, as described to the operator. */
  branch: string;
  /** `in Docker image ...` or `on the host ...`. */
  where: string;
  profile: string | undefined;
  claudeService: string;
  logPath: string;
}): string[] {
  const which = o.runId === DEFAULT_RUN_ID ? "" : ` --run-id ${o.runId}`;
  return [
    `Loop running in tmux session ${o.session} (socket ${o.session}), branch ${o.branch}, agent ${o.where}, Claude token ${o.profile ?? "default"} (${o.claudeService}). Log: ${o.logPath}`,
    `Watch: ./.sandcastle/node_modules/.bin/sandcastle-loop watch${which}   (detach Ctrl-b d)`,
    `Stop:  ./.sandcastle/node_modules/.bin/sandcastle-loop stop${which}`,
  ];
}

/**
 * Whether a run gets ports and the run variables. A start without `--run-id`
 * in a repo that has not declared perRunDatabase reserves nothing and passes
 * none: its commands and sandbox get what they always got.
 */
export function needsRunPorts(
  runId: string,
  config: Pick<HarnessConfig, "perRunDatabase">,
): boolean {
  return runId !== DEFAULT_RUN_ID || config.perRunDatabase;
}

/**
 * The run variables `stop` gives hostPostStop: none for a run that has none,
 * the reserved ones, or undefined when the run should have ports and none are
 * on record (the registry entry and the record in the run's directory are
 * both gone).
 */
export function stopRunVars(o: {
  project: string;
  runId: string;
  perRunDatabase: boolean;
  reserved: () => RunPorts | undefined;
}): Record<string, string> | undefined {
  if (!needsRunPorts(o.runId, o)) return {};
  const ports = o.reserved();
  return ports ? runEnv(o.project, o.runId, ports) : undefined;
}

/** The steps of `start`, in the order runStart takes them. */
export interface StartSteps {
  session: string;
  /**
   * The checks, with the update of the shared clone under the update lock,
   * where the run is marked as starting. Returns the Keychain service of the
   * Claude token.
   */
  preflight(): string;
  sessionAlive(): boolean;
  /** Waits for the last loop's hostPostStop and forgets its claim. */
  settleLastPostStop(): Promise<void>;
  /** The run's directories. */
  prepare(): void;
  /** Reserves the run's ports; returns the run variables. */
  reserve(): Promise<Record<string, string>>;
  hostPreStart(runVars: Record<string, string>): Promise<void>;
  /** Opens the tmux session and checks that it stays; throws when it does not. */
  openSession(claudeService: string, runVars: Record<string, string>): void;
  report(claudeService: string): void;
  /** Removes the start marker: the run now has a session, or the start failed. */
  unmark(): void;
}

/**
 * A start. The run is marked as starting from inside `preflight` until its
 * session is up, so the minutes of image build and hostPreStart in between
 * are not a gap another start could reinstall the harness in. The ports are
 * reserved before hostPreStart, which starts the stack on them.
 */
export async function runStart(steps: StartSteps): Promise<void> {
  let claudeService: string;
  try {
    claudeService = steps.preflight();
    if (steps.sessionAlive())
      throw new SessionRunningError(
        `Session ${steps.session} is already running: sandcastle-loop watch`,
      );
    await steps.settleLastPostStop();
    steps.prepare();
    const runVars = await steps.reserve();
    await steps.hostPreStart(runVars);
    steps.openSession(claudeService, runVars);
  } finally {
    steps.unmark();
  }
  steps.report(claudeService);
}
