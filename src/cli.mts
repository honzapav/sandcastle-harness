import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { accountExportLines } from "./accounts.mts";
import { hostGitEnv } from "./agentrepo.mts";
import { openPullRequestHeads, resolveBatchBranch } from "./batch.mts";
import { checkLines } from "./check.mts";
import {
  CleanupArgsError,
  type CleanupDeps,
  type CleanupResult,
  cleanupOrphans,
  cleanupRun,
  createRunDocker,
  parseCleanupArgs,
  RunAliveError,
} from "./cleanup.mts";
import {
  CLAUDE_HOME_PATH,
  ConfigError,
  claudeAccountOrder,
  type HarnessConfig,
  loadConfig,
  REVIEW_ONLY_ENV,
  requestedHarnessUpdates,
  resolveClaudeTokenService,
} from "./config.mts";
import { GITHUB_APP_KEY_ENV } from "./githubapp.mts";
import {
  createAnonymousDockerConfig,
  currentDockerHost,
  DOCKERFILE_PATH,
  dockerBuildArgs,
  dockerBuildEnv,
  hostCommandEnv,
  hostPostStopBudgetMs,
  hostPostStopState,
  imageBuildReason,
  parseClaudeCodeVersion,
  parseImageCreated,
  resetHostPostStopClaim,
  runHostPostStop,
  runHostPreStartCommands,
  waitForHostPostStop,
} from "./host.mts";
import {
  compareVersions,
  followsLatestRelease,
  HARNESS_PACKAGE,
  type HarnessUpdates,
  harnessInstallState,
  INSTALLED_LAUNCHER,
  INSTALLED_PACKAGE_JSON,
  installedHarnessVersion,
  installIsStale,
  latestReleaseVersion,
  releaseCommitOnDefaultBranch,
  releaseListFailure,
  SANDCASTLE_DIR,
  SANDCASTLE_PACKAGE_PATH,
} from "./install.mts";
import { checkMainTree, MainTreeError } from "./main-tree.mts";
import { createNotifier, type NotifyEvent } from "./notify.mts";
import { notifyCommandFor } from "./notifygate.mts";
import { listRunIds, type RunPaths, runPaths } from "./run-dir.mts";
import { DEFAULT_RUN_ID, RunIdError, takeRunId } from "./run-id.mts";
import {
  RunPortsError,
  reservedRunPorts,
  reserveRunPorts,
  runEnv,
  runEnvShellLines,
  withRunEnv,
} from "./run-ports.mts";
import { secretExportLines, secretGuardLines } from "./secrets.mts";
import {
  keepAwakePrefix,
  platformTools,
  secretAddHint,
  secretPlatform,
  secretReadShell,
  secretValue,
} from "./secretstore.mts";
import { HEADER_ENV, PROFILE_ENV } from "./telemetry.mts";
import { LockTimeoutError, withUpdateLock } from "./update-lock.mts";
import { formatCost, formatUsage, parseLoopTotals } from "./usage.mts";
import { webhookExportLines } from "./webhook.mts";

// Launcher. `start` runs the fail-fast checks on the host and opens a tmux
// session whose command reads the tokens from the Keychain and starts the
// supervisor (`run`). Everything prints to the operator's terminal; token
// values never do.

const BIN = fileURLToPath(new URL("../bin/sandcastle-loop", import.meta.url));
const ENV_FILE = ".sandcastle/.env";
// Set on the re-executed launcher after a self-reinstall so a lockfile that
// still resolves the old version cannot loop the install forever.
const REEXEC_ENV = "SANDCASTLE_LOOP_REEXEC";

class StartError extends Error {}

// The run this launcher call is about: `--run-id r<number>` from the
// Dispatcher, otherwise r0, whose paths and names are the ones the harness
// always had (run-dir.mts).
let RUN_ID = DEFAULT_RUN_ID;

function paths(config: HarnessConfig): RunPaths {
  return runPaths(config.project, RUN_ID);
}

function socket(config: HarnessConfig): string {
  return paths(config).tmux;
}

function loopLog(config: HarnessConfig): string {
  return `${paths(config).logs}/loop.log`;
}

// Which theme a start takes is the supervisor's choice (it reads the issues);
// this names the newest batch branch with an open PR, otherwise today's. The
// host gh login is enough to list PRs.
function describeBatchBranch(config: HarnessConfig): { branch: string; label: string } {
  const batch = resolveBatchBranch(config, () => openPullRequestHeads(config));
  return {
    branch: batch.branch,
    label: batch.resumed
      ? `${batch.branch} (newest open batch PR; the loop chooses the theme)`
      : process.env.SANDCASTLE_BRANCH
        ? batch.branch
        : `${batch.branch} (no open batch PR; the loop chooses the theme)`,
  };
}

function tmux(
  config: HarnessConfig,
  args: string[],
  opts: { inherit?: boolean } = {},
): { status: number | null; stdout: string } {
  const result = spawnSync("tmux", ["-L", socket(config), ...args], {
    encoding: "utf8",
    stdio: opts.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
  return { status: result.status, stdout: result.stdout ?? "" };
}

function sessionAlive(config: HarnessConfig): boolean {
  return tmux(config, ["has-session", "-t", socket(config)]).status === 0;
}

/** The tmux session of any run of this repo that is going on: r0 and every numbered run with a directory. */
function runningSession(config: HarnessConfig): string | undefined {
  return [DEFAULT_RUN_ID, ...listRunIds(process.cwd())]
    .map((runId) => runPaths(config.project, runId).tmux)
    .find(
      (name) =>
        spawnSync("tmux", ["-L", name, "has-session", "-t", name], { stdio: "ignore" }).status ===
        0,
    );
}

/** The value of a Keychain entry, or undefined when it is missing, empty or the keychain is locked. */
function keychainValue(service: string): string | undefined {
  return secretValue(service);
}

function keychainReadable(service: string): boolean {
  return keychainValue(service) !== undefined;
}

function requireTool(name: string): void {
  const result = spawnSync("sh", ["-c", `command -v ${name}`], { stdio: "ignore" });
  if (result.status !== 0) throw new StartError(`Missing ${name} on PATH.`);
}

function checkEnvFile(): void {
  if (!existsSync(ENV_FILE)) return;
  const withValue = readFileSync(ENV_FILE, "utf8")
    .split("\n")
    .find((line) => /^[A-Z_]+=.+/.test(line));
  if (withValue) {
    throw new StartError(
      `${ENV_FILE} must not carry values (found ${withValue.split("=")[0]}=...); secrets live in the Keychain.`,
    );
  }
}

/** The Keychain entry of the loop's GitHub identity: the App's private key or the token. */
function githubService(config: HarnessConfig): string {
  return config.githubApp?.privateKeyKeychainService ?? (config.keychain.githubToken as string);
}

function checkKeychain(config: HarnessConfig, claudeService: string): void {
  const services = [claudeService, githubService(config)];
  if (config.telemetry) services.push(config.telemetry.headerKeychainService);
  services.push(...Object.values(config.keychain.sandboxSecrets));
  services.push(...Object.values(config.keychain.notifySecrets));
  if (config.webhook) services.push(config.webhook.secretKeychainService);
  if (services.every(keychainReadable)) return;
  if (secretPlatform() === "linux") {
    const missing = services.filter((service) => !keychainReadable(service));
    throw new StartError(
      `Secret file missing or empty for ${missing.join(", ")}. Add each one:\n` +
        missing.map((service) => secretAddHint(service)).join("\n"),
    );
  }
  // Over ssh the login keychain is locked; unlocking prompts for the login
  // password (needs a TTY: ssh -t).
  spawnSync(
    "security",
    ["unlock-keychain", resolve(homedir(), "Library/Keychains/login.keychain-db")],
    { stdio: "inherit" },
  );
  for (const service of services) {
    if (!keychainReadable(service)) {
      throw new StartError(
        `Keychain entry ${service} is missing or unreadable. Add it:\n${secretAddHint(service)}`,
      );
    }
  }
}

// Host mode: the agent's git push goes through the machine's git, so gh must
// be the credential helper (it serves GH_TOKEN from the environment when set).
function checkHostGit(): void {
  // gh auth setup-git writes credential.https://github.com.helper, a plain
  // credential.helper also counts.
  const helpers =
    spawnSync("git", ["config", "--global", "--get-regexp", "^credential(\\..*)?\\.helper$"], {
      encoding: "utf8",
    }).stdout ?? "";
  if (!/gh auth git-credential/.test(helpers)) {
    throw new StartError(
      "Host mode needs gh as the git credential helper: run `gh auth setup-git` once on this machine.",
    );
  }
}

// Runs right after checkMainTree's fast-forward, so the pin it compares is
// the one just pulled. When the pin and the running version differ, reinstall
// and hand over to the fresh copy with the same arguments. When only the
// checkout moved, hand over to the same launcher so config.json is read from
// the pulled tree, not the one this process loaded before the pull. A
// lockfile that still resolves the old sha leaves the install stale after
// `npm ci`; that needs the regenerate step from README/Upgrade.
function syncHarnessInstall(config: HarnessConfig, pulled: boolean): void {
  // The running loop reads its prompt templates from the install at every
  // theme, review and fix round: a reinstall under it would pair them with
  // the older code it holds in memory. Every run of the repo reads the same
  // install, so any of them holds it still.
  const running = runningSession(config);
  if (running) {
    console.log(
      `Loop ${running} is running: the harness stays at v${installedHarnessVersion()} until it ends.`,
    );
    return;
  }
  const state = harnessInstallState(process.cwd());
  if (state === null || !installIsStale(state, config.harnessUpdates)) {
    if (pulled && !process.env[REEXEC_ENV]) handOver(BIN, "Pulled new commits");
    followLatestRelease(config.harnessUpdates);
    return;
  }
  const mismatch = `${SANDCASTLE_PACKAGE_PATH} pins harness v${state.pinned}, the installed harness is v${state.installed}`;
  const regenerate =
    `${mismatch} even after npm ci: the lockfile still resolves the old commit. Regenerate it:\n` +
    `  (cd ${SANDCASTLE_DIR} && rm -rf package-lock.json node_modules && npm install) and commit package.json + package-lock.json.`;
  if (process.env[REEXEC_ENV]) throw new StartError(regenerate);
  console.log(`${mismatch}; running npm ci in ${SANDCASTLE_DIR}.`);
  const install = spawnSync("npm", ["ci"], { cwd: SANDCASTLE_DIR, stdio: "inherit" });
  if (install.status !== 0)
    throw new StartError(
      `npm ci in ${SANDCASTLE_DIR} failed (${install.status}); the harness stays at v${state.installed}.`,
    );
  const now = harnessInstallState(process.cwd(), resolve(INSTALLED_PACKAGE_JSON));
  if (now === null || now.installed === state.installed) throw new StartError(regenerate);
  handOver(INSTALLED_LAUNCHER, `Harness v${now.installed} installed`);
}

// harnessUpdates "latest": install the newest release tag of the harness
// repo on top of the pinned one, without touching package.json or the
// lockfile, and hand over to it. Best effort: when the tags cannot be listed
// or the install fails, the loop starts on the version it has.
function followLatestRelease(updates: HarnessUpdates): void {
  const state = harnessInstallState(process.cwd());
  if (!followsLatestRelease(state, updates)) return;
  const latest = latestReleaseVersion(listReleaseTags(state.source));
  if (latest === null || compareVersions(latest, state.installed) <= 0) return;
  upgradeTo(state.source, latest, state.installed);
}

function listReleaseTags(source: string): string {
  const listed = spawnSync(
    "git",
    ["ls-remote", "--tags", "--refs", source.replace(/^git\+/, ""), "v*"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    },
  );
  if (listed.status === 0) return listed.stdout ?? "";
  console.log(releaseListFailure(listed.stderr, listed.error));
  return "";
}

// `npm install --no-save` leaves package.json and the lockfile as the repo
// has them.
function upgradeTo(source: string, version: string, installed: string): void {
  const commit = releaseCommitOnDefaultBranch(source.replace(/^git\+/, ""), version);
  if (commit === null) {
    console.log(
      `Harness tag v${version} is not on the default branch of the harness repo (or could not be checked); staying on v${installed}.`,
    );
    return;
  }
  console.log(`Harness v${version} is released, running v${installed}; installing it.`);
  // The commit that was checked, not the tag: a tag can move in between.
  const spec = `${HARNESS_PACKAGE}@${source}#${commit}`;
  const install = spawnSync("npm", ["install", "--no-save", "--no-audit", "--no-fund", spec], {
    cwd: SANDCASTLE_DIR,
    stdio: "inherit",
  });
  if (install.status === 0 && installedHarnessVersion(resolve(INSTALLED_PACKAGE_JSON)) === version)
    handOver(INSTALLED_LAUNCHER, `Harness v${version} installed`);
  console.log(`Installing harness v${version} failed; staying on v${installed}.`);
}

// Set while this process holds the update lock (updateSharedClone).
let releaseUpdateLock: (() => void) | undefined;

function handOver(launcher: string, reason: string): never {
  console.log(`${reason}; restarting sandcastle-loop ${process.argv.slice(2).join(" ")}.`);
  // The copy handed over to takes the lock itself; this process waits for it
  // and would otherwise hold the lock against it.
  releaseUpdateLock?.();
  const rerun = spawnSync(launcher, process.argv.slice(2), {
    stdio: "inherit",
    env: { ...process.env, [REEXEC_ENV]: "1" },
  });
  process.exit(rerun.status ?? 1);
}

function requiredTools(config: HarnessConfig): string[] {
  const shared = ["tmux", ...platformTools(), "git", "gh"];
  return config.sandbox === "host" ? [...shared, "claude"] : [...shared, "docker"];
}

function checkSandbox(config: HarnessConfig): void {
  if (config.sandbox === "host") {
    checkHostGit();
    return;
  }
  checkDocker(config);
}

function checkDocker(config: HarnessConfig): void {
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
    throw new StartError(
      secretPlatform() === "linux"
        ? "Docker daemon is not reachable: start it (systemctl start docker) and check that this user is in the docker group (log in again after usermod)."
        : "Docker daemon is not running: start Docker Desktop and retry.",
    );
  }
  if (!existsSync(DOCKERFILE_PATH)) {
    throw new StartError(
      `${DOCKERFILE_PATH} not found; copy templates/Dockerfile from the harness package.`,
    );
  }
  const created = imageCreated(config.image);
  const imageClaudeCode = created === null ? null : claudeCodeInImage(config.image);
  const latestClaudeCode = created === null ? null : latestPublishedClaudeCode();
  const reason = imageBuildReason({
    imageCreated: created,
    dockerfileModified: statSync(DOCKERFILE_PATH).mtime,
    imageClaudeCode,
    latestClaudeCode,
  });
  if (reason === "missing") buildImage(config, `Docker image ${config.image} is missing`);
  else if (reason === "dockerfile-newer")
    buildImage(config, `${DOCKERFILE_PATH} is newer than image ${config.image}`);
  else if (reason === "claude-code-outdated") {
    buildImage(
      config,
      `Image ${config.image} has Claude Code ${imageClaudeCode}, the latest is ${latestClaudeCode}`,
      true,
    );
  }
}

// A newer model can need a newer Claude Code than the image was built with
// (the CLI refuses it with a 400), and the cached install layer never picks
// up a new release on its own. Both lookups are best effort: when either
// fails, the image stays as it is.
function claudeCodeInImage(image: string): string | null {
  const result = spawnSync(
    "docker",
    ["run", "--rm", "--entrypoint", "claude", image, "--version"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  return result.status === 0 ? parseClaudeCodeVersion(result.stdout ?? "") : null;
}

function latestPublishedClaudeCode(): string | null {
  const result = spawnSync("npm", ["view", "@anthropic-ai/claude-code", "version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 ? parseClaudeCodeVersion(result.stdout ?? "") : null;
}

function imageCreated(image: string): Date | null {
  const result = spawnSync("docker", ["image", "inspect", "--format", "{{.Created}}", image], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 ? parseImageCreated(result.stdout ?? "") : null;
}

// A clean clone has no image and a Dockerfile change leaves a stale one;
// building it is a step nobody should have to remember, so the launcher does
// it with its own PATH and without the credential helper (see dockerBuildEnv).
function buildImage(config: HarnessConfig, reason: string, noCache = false): void {
  console.log(`${reason}; building it from ${DOCKERFILE_PATH}. This takes minutes.`);
  const args = dockerBuildArgs({
    image: config.image,
    dockerfile: DOCKERFILE_PATH,
    context: config.dockerContext,
    uid: process.getuid?.(),
    gid: process.getgid?.(),
    noCache,
  });
  const built = spawnSync("docker", args, {
    stdio: "inherit",
    env: dockerBuildEnv(process.env, createAnonymousDockerConfig(), currentDockerHost()),
  });
  if (built.status !== 0) {
    throw new StartError(
      `docker build failed for ${config.image} (exit ${built.status}); the output above says why. Fix ${DOCKERFILE_PATH} and start again.`,
    );
  }
  console.log(`Image ${config.image} built.`);
}

// Output is captured (to a file, so its size cannot kill the command) rather
// than inherited so a failure can be shown even when the command itself is
// quiet; on success nothing is printed. The commands get the same throwaway
// docker config as the image build (see dockerBuildEnv) and a timeout, so a
// pull that waits on something nobody answers ends as a start error.
async function runHostPreStart(
  config: HarnessConfig,
  runVars: Record<string, string>,
): Promise<void> {
  if (config.hostPreStart.length === 0) return;
  const failure = await runHostPreStartCommands(config.hostPreStart, {
    env: hostCommandEnv(withRunEnv(process.env, runVars)),
    timeoutSeconds: config.hostPreStartTimeoutSeconds,
  });
  if (failure) throw new StartError(failure);
}

// A `stop` runs outside the tmux session, so its notify secrets are read
// here, when a failure needs them. With the login keychain locked (plain
// ssh) a secret stays unset and the notify command fails on its own; the
// notifier says so once.
function notifyFromStop(config: HarnessConfig, event: NotifyEvent, message: string): Promise<void> {
  const command = notifyCommandFor(config, event);
  if (!command) return Promise.resolve();
  const env: Record<string, string> = {};
  for (const [name, service] of Object.entries(config.keychain.notifySecrets)) {
    const value = keychainValue(service);
    if (value !== undefined) env[name] = value;
  }
  return createNotifier(
    command,
    { project: config.project, branch: describeBatchBranch(config).branch },
    { env, warn: (line) => console.error(line) },
  ).send(event, message, "stop");
}

// The loop process reads its own tokens: the Keychain is unlocked by the
// checks above, and the tmux server runs as the same user. A session created
// on an already-running tmux server inherits that server's environment, not
// this process's, so exporting the tokens here would be dropped or, on a
// server shared with another loop, replaced by that loop's tokens. PATH is
// passed for the same reason.
function loopCommand(
  config: HarnessConfig,
  claudeService: string,
  accounts: { name: string; service: string }[],
  runVars: Record<string, string>,
  profile?: string,
  reviewOnly = false,
): string {
  const logPath = loopLog(config);
  const path = process.env.PATH ?? "";
  if (path.includes("'"))
    throw new StartError("PATH contains a single quote; cannot pass it to tmux safely.");
  // The OTLP header is a secret and travels like the tokens: read inside the
  // session, never in argv, config or the log.
  // With an App the launcher hands over its private key; the supervisor
  // issues the tokens.
  const githubVar = config.githubApp ? GITHUB_APP_KEY_ENV : "GH_TOKEN";
  const telemetry = config.telemetry
    ? [`export ${HEADER_ENV}="$(${secretReadShell(config.telemetry.headerKeychainService)})"`]
    : [];
  return [
    `export PATH='${path}'`,
    `export ${PROFILE_ENV}='${profile ?? "default"}'`,
    // The run the supervisor is, and the ports reserved for it (run-ports.mts).
    ...runEnvShellLines(runVars),
    `export CLAUDE_CODE_OAUTH_TOKEN="$(${secretReadShell(claudeService)})"`,
    // Every account the loop may switch to on a limit; the start one first.
    ...accountExportLines(accounts),
    `export ${githubVar}="$(${secretReadShell(githubService(config))})"`,
    ...telemetry,
    // Further secrets a repo declares: read the same way, one line each.
    ...secretExportLines(config.keychain.sandboxSecrets),
    ...secretExportLines(config.keychain.notifySecrets, "notifySecrets"),
    ...(reviewOnly ? [`export ${REVIEW_ONLY_ENV}=1`] : []),
    `if [ -z "$CLAUDE_CODE_OAUTH_TOKEN" ] || [ -z "$${githubVar}" ]; then`,
    `  echo 'Keychain read failed inside the tmux session; unlock the login keychain and rerun sandcastle-loop start' | tee -a ${logPath} >&2`,
    `  exit 1`,
    `fi`,
    ...secretGuardLines(config.keychain.sandboxSecrets, logPath),
    ...secretGuardLines(config.keychain.notifySecrets, logPath, "notifySecrets"),
    ...webhookExportLines(config, logPath),
    `${keepAwakePrefix()} '${BIN}' run 2>&1 | tee -a ${logPath}`,
  ].join("\n");
}

// Several runs of one repo start at once, and each start fast-forwards the
// shared clone and may reinstall the harness in it: one at a time
// (update-lock.mts). A hand-over to the fresh copy frees the lock first.
function updateSharedClone(update: () => void): void {
  try {
    withUpdateLock(
      process.cwd(),
      (release) => {
        releaseUpdateLock = release;
        update();
      },
      {
        onWait: (pid) =>
          console.log(`Another start (process ${pid}) is updating this clone; waiting for it.`),
      },
    );
  } finally {
    releaseUpdateLock = undefined;
  }
}

/**
 * The variables of this run for the host commands and the sandbox, with
 * ports reserved for it. A start without `--run-id` in a repo that has not
 * declared perRunDatabase reserves nothing and passes none: its commands and
 * sandbox get what they always got.
 */
async function reserveRunVars(config: HarnessConfig): Promise<Record<string, string>> {
  if (RUN_ID === DEFAULT_RUN_ID && !config.perRunDatabase) return {};
  const ports = await reserveRunPorts({
    project: config.project,
    runId: RUN_ID,
    repoRoot: process.cwd(),
    tmux: socket(config),
    range: config.runPorts,
  });
  return runEnv(config.project, RUN_ID, ports);
}

/** The same variables for a run that is already going (`stop`): what its start reserved. */
function reservedRunVars(config: HarnessConfig): Record<string, string> | undefined {
  if (RUN_ID === DEFAULT_RUN_ID && !config.perRunDatabase) return {};
  const ports = reservedRunPorts({ repoRoot: process.cwd(), runId: RUN_ID });
  return ports ? runEnv(config.project, RUN_ID, ports) : undefined;
}

// The checks `start` and `check` share; returns the Keychain service of the
// Claude token the profile selects.
function preflight(config: HarnessConfig, profile?: string): string {
  for (const tool of requiredTools(config)) requireTool(tool);
  updateSharedClone(() => syncHarnessInstall(config, checkMainTree(config)));
  const claudeService = resolveClaudeTokenService(config, profile);
  checkEnvFile();
  checkKeychain(config, claudeService);
  checkSandbox(config);
  return claudeService;
}

async function start(config: HarnessConfig, profile?: string, reviewOnly = false): Promise<void> {
  const claudeService = preflight(config, profile);
  if (sessionAlive(config)) {
    throw new StartError(`Session ${socket(config)} is already running: sandcastle-loop watch`);
  }
  // The last loop's hostPostStop may still be taking its stack down (the
  // supervisor outlives its killed session until the cleanup ends): a stack
  // started now would go down with it.
  const run = paths(config);
  if (hostPostStopState(process.cwd(), run.claim) === "running") {
    console.log("Waiting for the last loop's hostPostStop to finish...");
    const state = await waitForHostPostStop({
      claimPath: run.claim,
      timeoutMs: hostPostStopBudgetMs(
        config.hostPostStop.length,
        config.hostPostStopTimeoutSeconds,
      ),
    });
    if (state === "running") {
      throw new StartError(
        `The last loop's hostPostStop is still running (${run.claim}); start again once it ends.`,
      );
    }
  }
  // A new loop's claim is free before its stack comes up: a `stop` that
  // kills the session before the supervisor reaches its own reset (still
  // importing, no signal listener yet) must not find the last loop's claim.
  resetHostPostStopClaim(process.cwd(), run.claim);
  mkdirSync(run.logs, { recursive: true });
  const runVars = await reserveRunVars(config);
  await runHostPreStart(config, runVars);

  const session = socket(config);
  const created = tmux(
    config,
    [
      "new-session",
      "-d",
      "-s",
      session,
      "-c",
      process.cwd(),
      loopCommand(
        config,
        claudeService,
        claudeAccountOrder(config, profile),
        runVars,
        profile,
        reviewOnly,
      ),
    ],
    { inherit: true },
  );
  if (created.status !== 0) throw new StartError("tmux new-session failed.");
  spawnSync("sleep", ["2"]);
  if (!sessionAlive(config)) {
    throw new StartError(
      `Loop exited right after start: the tokens could not be read inside tmux (see ${loopLog(config)}).`,
    );
  }
  const where =
    config.sandbox === "host"
      ? `on the host (Claude config in ${CLAUDE_HOME_PATH})`
      : `in Docker image ${config.image}`;
  console.log(
    `Loop running in tmux session ${session} (socket ${session}), branch ${describeBatchBranch(config).label}, agent ${where}, Claude token ${profile ?? "default"} (${claudeService}). Log: ${loopLog(config)}`,
  );
  const which = RUN_ID === DEFAULT_RUN_ID ? "" : ` --run-id ${RUN_ID}`;
  console.log(
    `Watch: ./.sandcastle/node_modules/.bin/sandcastle-loop watch${which}   (detach Ctrl-b d)`,
  );
  console.log(`Stop:  ./.sandcastle/node_modules/.bin/sandcastle-loop stop${which}`);
}

// The supervisor gets a SIGHUP from the kill and runs hostPostStop itself
// when it lives long enough; the claim (host.mts) keeps the two from both
// running it, so this side runs the commands whenever the supervisor did not
// and otherwise waits until the supervisor's run is over.
async function stop(config: HarnessConfig): Promise<void> {
  if (!sessionAlive(config)) {
    console.log(`No session ${socket(config)} running.`);
    return;
  }
  // Read before the kill: once the session is gone the run's ports are free
  // for the next start to take.
  const runVars = reservedRunVars(config);
  const killed = tmux(config, ["kill-session", "-t", socket(config)]);
  if (killed.status !== 0) throw new StartError(`tmux kill-session failed for ${socket(config)}.`);
  console.log(
    `Session ${socket(config)} stopped. The worktree and batch branch stay; the next start resumes them.`,
  );
  if (config.hostPostStop.length === 0) return;
  if (runVars === undefined) {
    // Without the run's ports the commands would not know which stack is
    // this run's. The supervisor has them and runs hostPostStop on the signal.
    throw new StartError(
      `The ports reserved for run ${RUN_ID} are not on record, so hostPostStop is not run from here; the loop runs it itself as it ends (see ${loopLog(config)}).`,
    );
  }
  await runHostPostStop(config.hostPostStop, {
    claimPath: paths(config).claim,
    env: hostCommandEnv(withRunEnv(process.env, runVars)),
    timeoutSeconds: config.hostPostStopTimeoutSeconds,
    notify: (event, message) => notifyFromStop(config, event, message),
  });
}

function watch(config: HarnessConfig): void {
  if (!sessionAlive(config)) throw new StartError(`No session ${socket(config)} running.`);
  const result = tmux(config, ["attach", "-t", socket(config)], { inherit: true });
  process.exit(result.status ?? 0);
}

function status(config: HarnessConfig): void {
  const batch = describeBatchBranch(config);
  console.log(`session ${socket(config)}: ${sessionAlive(config) ? "running" : "not running"}`);
  // Docker mode commits land in the agent's clone; host mode in this repo.
  const agentRepo = paths(config).agentRepo;
  const repo = config.sandbox !== "host" && existsSync(agentRepo) ? agentRepo : ".";
  console.log(
    `branch ${batch.label}: ${spawnSync("git", ["rev-parse", "--verify", "--quiet", batch.branch], { cwd: repo, encoding: "utf8", env: hostGitEnv() }).stdout.trim() || "not created yet"}`,
  );
  if (existsSync(loopLog(config))) {
    const log = readFileSync(loopLog(config), "utf8");
    const totals = parseLoopTotals(log);
    console.log(
      totals.iterations === 0
        ? "this loop: no finished iteration yet"
        : `this loop: ${totals.iterations} iterations ${formatUsage(totals.usage)} ${formatCost(totals.costUsd)}`,
    );
    const tail = log.trim().split("\n").slice(-5);
    console.log(`last loop.log lines:\n  ${tail.join("\n  ")}`);
  }
}

// What a run left on this machine goes away: `--run <id>` for one run,
// `--orphans` for every numbered run of this clone with nothing alive
// (cleanup.mts). With --json stdout is one JSON object and everything else
// goes to stderr. A run that is going on is refused, exit 1.
async function cleanup(config: HarnessConfig, argv: string[]): Promise<void> {
  const args = parseCleanupArgs(argv);
  const say = (line: string): void => console.error(line);
  const deps: CleanupDeps = {
    repoRoot: process.cwd(),
    docker: config.sandbox === "host" ? undefined : createRunDocker(),
    perRunDatabase: config.perRunDatabase,
    log: say,
    hostPostStop:
      config.hostPostStop.length === 0
        ? undefined
        : (vars, claimPath) =>
            runHostPostStop(config.hostPostStop, {
              claimPath,
              env: hostCommandEnv(withRunEnv(process.env, vars)),
              timeoutSeconds: config.hostPostStopTimeoutSeconds,
              log: say,
            }),
  };
  const describe = (result: CleanupResult): void => {
    if (result.refused) {
      say(result.refused);
      return;
    }
    for (const line of result.removed) say(`${result.runId}: removed ${line}`);
    for (const line of result.skipped) say(`${result.runId}: skipped ${line}`);
    for (const line of result.left) say(`${result.runId}: LEFT ${line}`);
    if (result.removed.length + result.skipped.length + result.left.length === 0)
      say(`${result.runId}: nothing to remove`);
  };
  if (args.orphans) {
    const runs = await cleanupOrphans(config.project, deps);
    if (args.json) console.log(JSON.stringify({ schema: 1, runs }));
    for (const result of runs) describe(result);
    if (runs.length === 0) say("No run of this repo without a live process has anything left.");
    return;
  }
  let result: CleanupResult;
  try {
    result = await cleanupRun(config.project, args.runId as string, deps);
  } catch (e) {
    if (!(e instanceof RunAliveError)) throw e;
    result = {
      runId: args.runId as string,
      removed: [],
      left: [],
      skipped: [],
      refused: e.message,
    };
    process.exitCode = 1;
  }
  if (args.json) console.log(JSON.stringify({ schema: 1, ...result }));
  describe(result);
}

function usage(): never {
  console.error(
    "usage: sandcastle-loop <start|stop|watch|status|check> [profile] [--review-only] [--run-id r<number>]",
  );
  console.error(
    "       sandcastle-loop cleanup --run r<number> [--json] | cleanup --orphans [--json]",
  );
  console.error(
    "  cleanup: removes what a run that is over left on this machine (containers on its network, the network, the proxy, its hostPostStop stack, ports, folder); --orphans: every numbered run of this repo with nothing alive. Logs stay",
  );
  console.error(
    "  --run-id: the run this call is about, numbered by the Dispatcher; several runs of one repo go on at once, each with its own copy of the repo, tmux socket, network and ports. Without it: run r0, the one loop of a manual start",
  );
  console.error(
    "  --review-only: skip the implementation phase and review the current batch branch (needs a 'review' config block)",
  );
  console.error(
    "  profile: a key of keychain.claudeTokens, picking which account's Claude token the loop runs on",
  );
  process.exit(2);
}

const SELF_UPDATING_COMMANDS = ["start", "check"];

// A config written for a newer harness (a field this version does not know)
// fails here, before start or check could update the harness. Update first
// and hand over: the newer version reads the config again. When there is
// nothing newer, the config error stands.
function loadConfigOrUpdate(command: string): HarnessConfig {
  try {
    return loadConfig();
  } catch (e) {
    if (e instanceof ConfigError && SELF_UPDATING_COMMANDS.includes(command))
      updateSharedClone(() => followLatestRelease(requestedHarnessUpdates()));
    throw e;
  }
}

function check(config: HarnessConfig, profile: string | undefined): void {
  const claudeService = preflight(config, profile);
  const ctx = {
    profile,
    claudeService,
    harnessVersion: installedHarnessVersion(),
    socket: socket(config),
  };
  for (const line of checkLines(config, ctx)) console.log(line);
}

type Command = (
  config: HarnessConfig,
  profile: string | undefined,
  reviewOnly: boolean,
  /** Everything after the command. */
  rest: string[],
) => void | Promise<void>;

const COMMANDS: Record<string, Command> = {
  start,
  stop: (config) => stop(config),
  watch: (config) => watch(config),
  status: (config) => status(config),
  check: (config, profile) => check(config, profile),
  cleanup: (config, _profile, _reviewOnly, rest) => cleanup(config, rest),
  // Internal: the tmux command runs this in the session.
  run: async (config) => {
    const { runSupervisorReportingCrash } = await import("./supervisor.mts");
    await runSupervisorReportingCrash(config);
  },
};

async function main(): Promise<void> {
  const taken = takeRunId(process.argv.slice(2));
  RUN_ID = taken.runId;
  const args = taken.args.filter((arg) => arg !== "--review-only");
  const reviewOnly = taken.args.includes("--review-only");
  const command = args[0];
  const run =
    command !== undefined && Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!run) usage();
  await run(loadConfigOrUpdate(command), args[1], reviewOnly, args.slice(1));
}

main().catch((e: unknown) => {
  if (
    e instanceof StartError ||
    e instanceof ConfigError ||
    e instanceof MainTreeError ||
    e instanceof RunIdError ||
    e instanceof RunPortsError ||
    e instanceof CleanupArgsError ||
    e instanceof LockTimeoutError
  ) {
    console.error(e.message);
    process.exit(1);
  }
  throw e;
});
