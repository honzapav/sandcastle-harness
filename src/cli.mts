import { type StdioOptions, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { activeRuns } from "./active-runs.mts";
import { hostGitEnv } from "./agentrepo.mts";
import { openPullRequestHeads, resolveBatchBranch } from "./batch.mts";
import { systemBoot } from "./boot.mts";
import { checkLines } from "./check.mts";
import {
  CleanupArgsError,
  type CleanupDeps,
  cleanupRun,
  createRunDocker,
  parseCleanupArgs,
  readRunResources,
  runCleanupCommand,
  runLiveness,
  writePendingStart,
} from "./cleanup.mts";
import {
  CommandError,
  describeError,
  errorReply,
  handOverExit,
  handOverRefusal,
  handOverReply,
  printJson,
} from "./commands/json.mts";
import {
  type ActiveThemes,
  activeThemes,
  invocation,
  panePid,
  parseRunArgs,
  refuseActiveTheme,
  runReply,
  takeRunFlag,
} from "./commands/run.mts";
import { runStatus, type StatusDeps, statusLines } from "./commands/status.mts";
import { stopExitCode, stopRun } from "./commands/stop.mts";
import { ghCli, readThemes, themeLines } from "./commands/themes.mts";
import {
  CLAUDE_HOME_PATH,
  ConfigError,
  claudeAccountOrder,
  type HarnessConfig,
  loadConfig,
  requestedHarnessUpdates,
  resolveClaudeTokenService,
} from "./config.mts";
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
  latestReleaseVersion,
  launcherIdentity,
  releaseCommitOnDefaultBranch,
  releaseListFailure,
  SANDCASTLE_DIR,
} from "./install.mts";
import {
  githubService,
  loopCommand,
  needsRunPorts,
  runStart,
  StartError,
  startedLines,
  stopRunVars,
} from "./launch.mts";
import { checkMainTree } from "./main-tree.mts";
import { createNotifier, type NotifyEvent } from "./notify.mts";
import { notifyCommandFor } from "./notifygate.mts";
import { type RunPaths, runPaths } from "./run-dir.mts";
import { DEFAULT_RUN_ID, takeRunId } from "./run-id.mts";
import { reservedRunPorts, reserveRunPorts, runEnv, withRunEnv } from "./run-ports.mts";
import {
  clearRunRecords,
  LAUNCH_FILE,
  type LaunchRecord,
  RESULT_FILE,
  type RunStatus,
  readJsonFile,
  readUpdatePending,
  runFile,
  STOP_REQUEST_FILE,
  writeJsonFile,
  writeUpdatePending,
} from "./run-result.mts";
import { startingTheme, writeStartMarker } from "./run-state.mts";
import {
  keepAwake,
  platformTools,
  secretAddHint,
  secretPlatform,
  secretValue,
} from "./secretstore.mts";
import {
  exitCodeFor,
  handOverWithLock,
  launcherAdoptsLock,
  RETRYABLE_EXIT_CODE,
  UPDATE_PENDING,
  updateForUnreadableConfig,
  updateSharedClone,
} from "./start-update.mts";
import {
  acquireDirLock,
  adoptDirLock,
  type DirLock,
  IMAGE_LOCK_PATH,
  sameProcessAlive,
  UPDATE_LOCK_ENV,
  UPDATE_LOCK_PATH,
  withDirLock,
} from "./update-lock.mts";
import { formatCost, formatUsage, parseLoopTotals } from "./usage.mts";
import { cloneDirs, confirmAgentStopped, pushWip, wipMessage } from "./wip.mts";

// Launcher. `start` runs the fail-fast checks on the host and opens a tmux
// session whose command reads the tokens from the Keychain and starts the
// supervisor (`supervise`). Everything prints to the operator's terminal;
// token values never do.
//
// The Dispatcher's commands (`themes --json`, `run`, `status --json`,
// `stop --json`; src/commands/) print one JSON object on stdout and nothing
// else there: in that mode every other line of the launcher and the output
// of the processes it runs go to stderr.

const BIN = fileURLToPath(new URL("../bin/sandcastle-loop", import.meta.url));
const ENV_FILE = ".sandcastle/.env";
// Set on the re-executed launcher after a self-reinstall so a lockfile that
// still resolves the old version cannot loop the install forever.
const REEXEC_ENV = "SANDCASTLE_LOOP_REEXEC";

// What this launcher's package was on disk when the process loaded it. A
// start that waits for the update lock while another start reinstalls is,
// once it gets the lock, the old code over the new files (start-update.mts).
const LOADED_LAUNCHER = launcherIdentity();
const launcherReplaced = (): boolean => launcherIdentity() !== LOADED_LAUNCHER;

// The update lock taken for this process by whoever started it: bootstrap.sh,
// so that the install is not replaced while this launcher loads, or the
// launcher that handed over to this one. Taken out of the environment so no
// child inherits it.
let handedLock: DirLock | undefined = (() => {
  const generation = process.env[UPDATE_LOCK_ENV];
  delete process.env[UPDATE_LOCK_ENV];
  return generation === undefined
    ? undefined
    : adoptDirLock(join(process.cwd(), UPDATE_LOCK_PATH), Number(generation));
})();
// Set while this process holds the update lock (underUpdateLock).
let heldLock: DirLock | undefined;
// Set while this process's run is marked as starting (run-state.mts).
let removeStartMarker: (() => void) | undefined;

// The run this launcher call is about: `--run-id r<number>` from the
// Dispatcher, otherwise r0, whose paths and names are the ones the harness
// always had (run-dir.mts).
let RUN_ID = DEFAULT_RUN_ID;

// Set when stdout is the one JSON object of a Dispatcher's command.
let JSON_MODE = false;

// `check --update-only`: the clone and the harness install are brought up to
// date and nothing else is checked (updateClone).
const UPDATE_ONLY_FLAG = "--update-only";
let UPDATE_ONLY = false;

// The theme of a dispatched start (`run --theme`): it is refused under the
// update lock while another run works the theme or a loop without a run id
// is alive in the clone.
let DISPATCHED_THEME: string | undefined;

/** stdio of a child whose output the operator should see: never on stdout in JSON mode. */
function shown(): StdioOptions {
  return JSON_MODE ? ["inherit", 2, 2] : "inherit";
}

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
    stdio: opts.inherit ? shown() : ["ignore", "pipe", "pipe"],
  });
  return { status: result.status, stdout: result.stdout ?? "" };
}

function sessionAlive(config: HarnessConfig): boolean {
  return tmux(config, ["has-session", "-t", socket(config)]).status === 0;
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
    { stdio: shown() },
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

/** The repo's runs that are running or starting; `project` is absent when the config could not be read. */
function runsGoingOn(project: string | undefined) {
  return activeRuns({ repoRoot: process.cwd(), project });
}

/** The theme a numbered run was started on, from its launch record. */
function launchedTheme(config: HarnessConfig, runId: string): string | undefined {
  const record = readJsonFile<LaunchRecord>(
    runFile(process.cwd(), runPaths(config.project, runId), LAUNCH_FILE),
  );
  return typeof record?.theme === "string" ? record.theme : undefined;
}

/** The theme of a run: its start marker's while it is being started, else its launch record's. */
function themeOfRun(config: HarnessConfig, runId: string): string | undefined {
  const starting = startingTheme(process.cwd(), runId);
  return starting.live ? starting.theme : launchedTheme(config, runId);
}

/** What the live runs of the clone work (commands/run.mts, activeThemes). */
function liveThemes(config: HarnessConfig, runs = runsGoingOn(config.project)): ActiveThemes {
  return activeThemes(runs, (runId) => themeOfRun(config, runId));
}

// What start and check do holding the update lock, with the real effects
// (start-update.mts has the order and the reasons).
function syncSharedClone(config: HarnessConfig, command: "start" | "check"): void {
  let reinstalled = false;
  // Whether a newer harness waits for the repo's runs to end: `run` and
  // `status` pass it on to the Dispatcher (run-result.mts).
  let pending: string | undefined;
  updateSharedClone({
    command,
    runId: RUN_ID,
    config,
    reexec: process.env[REEXEC_ENV] !== undefined,
    launcherReplaced,
    activeRuns: () => runsGoingOn(config.project),
    markStarting: () => {
      // The theme is the run's from now on: a second `run` of it, after this
      // start lets go of the update lock and before its launch record is
      // written, is refused. An earlier launch record of a reused id is not.
      removeStartMarker = writeStartMarker(process.cwd(), RUN_ID, { theme: DISPATCHED_THEME });
      if (RUN_ID !== DEFAULT_RUN_ID)
        rmSync(runFile(process.cwd(), paths(config), LAUNCH_FILE), { force: true });
      mkdirSync(paths(config).dir, { recursive: true });
    },
    refuseActive:
      DISPATCHED_THEME === undefined
        ? undefined
        : (active) =>
            refuseActiveTheme(DISPATCHED_THEME as string, RUN_ID, liveThemes(config, active)),
    checkMainTree: (beforeChange) => checkMainTree(config, process.cwd(), { beforeChange }),
    // After the reinstall the running copy's package.json is the old
    // version's file; the installed one says what is there now.
    installState: () =>
      reinstalled
        ? harnessInstallState(process.cwd(), resolve(INSTALLED_PACKAGE_JSON))
        : harnessInstallState(process.cwd()),
    npmCi: () => {
      reinstalled = true;
      return spawnSync("npm", ["ci"], { cwd: SANDCASTLE_DIR, stdio: shown() }).status;
    },
    pendingRelease: () => newerRelease(config.harnessUpdates)?.version ?? null,
    followLatestRelease: () => followLatestRelease(config.harnessUpdates),
    handOver: (to, reason) => handOver(to === "self" ? BIN : INSTALLED_LAUNCHER, reason),
    assertHeld: () => heldLock?.assertHeld(),
    log: (line) => {
      if (line.startsWith(UPDATE_PENDING)) pending = line;
      console.log(line);
    },
  });
  try {
    writeUpdatePending(process.cwd(), pending !== undefined, pending);
  } catch (e) {
    console.error(`Could not record whether a harness update is pending: ${(e as Error).message}`);
  }
}

// harnessUpdates "latest": install the newest release tag of the harness
// repo on top of the pinned one, without touching package.json or the
// lockfile, and hand over to it. Best effort: when the tags cannot be listed
// or the install fails, the loop starts on the version it has.
function followLatestRelease(updates: HarnessUpdates): void {
  const newer = newerRelease(updates);
  if (newer) upgradeTo(newer.source, newer.version, newer.installed);
}

/** The release newer than the install, when this repo follows the latest one. */
function newerRelease(
  updates: HarnessUpdates,
): { source: string; version: string; installed: string } | undefined {
  const state = harnessInstallState(process.cwd());
  if (!followsLatestRelease(state, updates)) return undefined;
  const latest = latestReleaseVersion(listReleaseTags(state.source));
  if (latest === null || compareVersions(latest, state.installed) <= 0) return undefined;
  return { source: state.source, version: latest, installed: state.installed };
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
  heldLock?.assertHeld();
  const install = spawnSync("npm", ["install", "--no-save", "--no-audit", "--no-fund", spec], {
    cwd: SANDCASTLE_DIR,
    stdio: shown(),
  });
  if (install.status === 0 && installedHarnessVersion(resolve(INSTALLED_PACKAGE_JSON)) === version)
    handOver(INSTALLED_LAUNCHER, `Harness v${version} installed`);
  console.log(`Installing harness v${version} failed; staying on v${installed}.`);
}

// The copy handed over to goes on as this start: it gets the update lock
// this process holds (by its generation; this process stays the holder on
// record and waits), so no other start can replace the install between the
// two. A harness from before that could be passed would wait for the lock
// instead, so for it the lock is let go first. The start marker goes: the
// copy writes its own under the same lock.
// A JSON command goes only to a launcher that has it: to a harness from
// before the Dispatcher's commands `run` is the supervisor, which would start
// in the caller's foreground and ignore the arguments.
function handOver(launcher: string, reason: string): never {
  const refusal = handOverRefusal(JSON_MODE, launcher);
  removeStartMarker?.();
  if (refusal) throw refusal;
  console.log(`${reason}; restarting sandcastle-loop ${process.argv.slice(2).join(" ")}.`);
  const ended = handOverWithLock(heldLock, launcherAdoptsLock(launcher), (lockEnv) => {
    // In JSON mode stdout is the reply's alone: it is passed on from here, so
    // that it is known whether the launcher answered before it ended.
    const rerun = spawnSync(launcher, process.argv.slice(2), {
      stdio: ["inherit", JSON_MODE ? "pipe" : "inherit", "inherit"],
      env: { ...process.env, [REEXEC_ENV]: "1", ...lockEnv },
      maxBuffer: 64 * 1024 * 1024,
    });
    const reply = JSON_MODE ? handOverReply(rerun) : Buffer.alloc(0);
    if (reply.length > 0) writeSync(1, reply);
    return { status: rerun.status, signal: rerun.signal, replied: reply.length > 0 };
  });
  // Killed before it answered: the reply is this launcher's to give.
  process.exit(handOverExit(JSON_MODE, ended));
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
  // Starts of several runs at once would each find the image missing or old
  // and build the same tag side by side. One builds; the others wait and
  // then find it built.
  withDirLock(join(process.cwd(), IMAGE_LOCK_PATH), () => buildImageIfNeeded(config), {
    timeoutMs: 30 * 60_000,
    onWait: (pid) =>
      console.log(`Another start (process ${pid}) is checking or building the image; waiting.`),
  });
}

function buildImageIfNeeded(config: HarnessConfig): void {
  const created = imageCreated(config.image);
  const claudeCode =
    created === null
      ? { image: null, latest: null }
      : { image: claudeCodeInImage(config.image), latest: latestPublishedClaudeCode() };
  const reason = imageBuildReason({
    imageCreated: created,
    dockerfileModified: statSync(DOCKERFILE_PATH).mtime,
    imageClaudeCode: claudeCode.image,
    latestClaudeCode: claudeCode.latest,
  });
  if (reason === null) return;
  const why = {
    missing: `Docker image ${config.image} is missing`,
    "dockerfile-newer": `${DOCKERFILE_PATH} is newer than image ${config.image}`,
    "claude-code-outdated": `Image ${config.image} has Claude Code ${claudeCode.image}, the latest is ${claudeCode.latest}`,
  };
  // An outdated Claude Code sits in a cached layer: built without the cache.
  buildImage(config, why[reason], reason === "claude-code-outdated");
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
    stdio: shown(),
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

/** How long a start waits for the update lock: SANDCASTLE_LOCK_WAIT_SECONDS, as in bootstrap.sh; default 15 minutes. */
function lockWait(): { timeoutMs?: number } {
  const seconds = Number(process.env.SANDCASTLE_LOCK_WAIT_SECONDS);
  return Number.isFinite(seconds) && seconds >= 0 && process.env.SANDCASTLE_LOCK_WAIT_SECONDS
    ? { timeoutMs: seconds * 1000 }
    : {};
}

// Several runs of one repo start at once, and each start fast-forwards the
// shared clone and may reinstall the harness in it: one at a time
// (update-lock.mts). The lock is the one handed to this process when there is
// one, otherwise it is taken here, waiting for another start.
function underUpdateLock(update: () => void): void {
  const lock = handedLock?.held()
    ? handedLock
    : acquireDirLock(join(process.cwd(), UPDATE_LOCK_PATH), {
        ...lockWait(),
        onWait: (pid) =>
          console.log(`Another start (process ${pid}) is updating this clone; waiting for it.`),
      });
  handedLock = undefined;
  heldLock = lock;
  try {
    update();
  } finally {
    lock();
    heldLock = undefined;
  }
}

/** The variables of this run for the host commands and the sandbox, with ports reserved for it. */
async function reserveRunVars(config: HarnessConfig): Promise<Record<string, string>> {
  if (!needsRunPorts(RUN_ID, config)) return {};
  const ports = await reserveRunPorts({
    project: config.project,
    runId: RUN_ID,
    repoRoot: process.cwd(),
    tmux: socket(config),
    range: config.runPorts,
    portsFile: paths(config).ports,
  });
  return runEnv(config.project, RUN_ID, ports);
}

// The checks `start` and `check` share; returns the Keychain service of the
// Claude token the profile selects.
function preflight(config: HarnessConfig, command: "start" | "check", profile?: string): string {
  for (const tool of requiredTools(config)) requireTool(tool);
  underUpdateLock(() => syncSharedClone(config, command));
  const claudeService = resolveClaudeTokenService(config, profile);
  checkEnvFile();
  checkKeychain(config, claudeService);
  checkSandbox(config);
  return claudeService;
}

/** What makes a start a dispatched run (`run --theme`): one theme, a JSON reply. */
interface Dispatched {
  theme: string;
  /** Set once this start's launch record is written. */
  launched: boolean;
}

async function start(
  config: HarnessConfig,
  profile?: string,
  reviewOnly = false,
  dispatched?: Dispatched,
): Promise<void> {
  const run = paths(config);
  const session = socket(config);
  await runStart({
    session,
    preflight: () => preflight(config, "start", profile),
    sessionAlive: () => sessionAlive(config),
    settleLastPostStop: async () => {
      // The last loop's hostPostStop may still be taking its stack down (the
      // supervisor outlives its killed session until the cleanup ends): a
      // stack started now would go down with it.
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
    },
    prepare: () => {
      // The run's records start with this launch, whatever an earlier use
      // of the id left (a numbered start without a theme too; r0 has none).
      clearRunRecords(process.cwd(), run);
      mkdirSync(run.dir, { recursive: true });
      mkdirSync(run.logs, { recursive: true });
      if (!dispatched) return;
      const record: LaunchRecord = {
        schema: 1,
        runId: RUN_ID,
        theme: dispatched.theme,
        account: profile ?? null,
        launchedAt: new Date().toISOString(),
      };
      writeJsonFile(runFile(process.cwd(), run, LAUNCH_FILE), record);
      dispatched.launched = true;
    },
    reserve: () => reserveRunVars(config),
    hostPreStart: (runVars) => runHostPreStart(config, runVars),
    openSession: (claudeService, runVars) => {
      const command = loopCommand({
        config,
        claudeService,
        accounts: claudeAccountOrder(config, profile),
        runVars,
        profile,
        reviewOnly,
        theme: dispatched?.theme,
        logPath: loopLog(config),
        path: process.env.PATH ?? "",
        bin: BIN,
        keepAwake: keepAwake(loopLog(config)),
      });
      const created = tmux(
        config,
        ["new-session", "-d", "-s", session, "-c", process.cwd(), command],
        { inherit: true },
      );
      confirmSessionUp(config, created.status);
    },
    report: (claudeService) =>
      dispatched
        ? reportDispatched(config, dispatched.theme, profile)
        : reportStarted(config, profile, claudeService),
    unmark: () => removeStartMarker?.(),
  });
}

/** The session is there and its command did not end right away; it ends when, say, the tokens cannot be read. */
function confirmSessionUp(config: HarnessConfig, created: number | null): void {
  if (created !== 0) throw new StartError("tmux new-session failed.");
  spawnSync("sleep", ["2"]);
  if (sessionAlive(config)) return;
  throw new StartError(`Loop exited right after start; the reason is in ${loopLog(config)}.`);
}

/** What `run` prints once the session is up: one JSON object. */
function reportDispatched(config: HarnessConfig, theme: string, profile?: string): void {
  const pane = tmux(config, ["list-panes", "-t", socket(config), "-F", "#{pane_pid}"]);
  printJson(
    runReply({
      repoRoot: process.cwd(),
      paths: paths(config),
      theme,
      account: profile,
      pid: panePid(pane.status, pane.stdout),
      harness: installedHarnessVersion(),
      harnessUpdatePending: readUpdatePending(process.cwd()),
    }),
  );
}

/** What `start` tells the operator once the session is up. */
function reportStarted(config: HarnessConfig, profile: string | undefined, claudeService: string) {
  const where =
    config.sandbox === "host"
      ? `on the host (Claude config in ${CLAUDE_HOME_PATH})`
      : `in Docker image ${config.image}`;
  for (const line of startedLines({
    runId: RUN_ID,
    session: socket(config),
    branch: describeBatchBranch(config).label,
    where,
    profile,
    claudeService,
    logPath: loopLog(config),
  }))
    console.log(line);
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
  // for the next start to take, and its registry entry goes with that. The
  // record in the run's directory stays.
  const runVars = stopRunVars({
    project: config.project,
    runId: RUN_ID,
    perRunDatabase: config.perRunDatabase,
    reserved: () =>
      reservedRunPorts({
        repoRoot: process.cwd(),
        runId: RUN_ID,
        portsFile: paths(config).ports,
      }),
  });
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

/** What the cleanup works with on this machine (cleanup.mts). */
function cleanupDeps(config: HarnessConfig, say: (line: string) => void): CleanupDeps {
  return {
    repoRoot: process.cwd(),
    docker: config.sandbox === "host" ? undefined : createRunDocker(),
    perRunDatabase: config.perRunDatabase,
    runPorts: config.runPorts,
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
              // The run's own try may have failed with the stack still up.
              retryFailed: true,
            }),
  };
}

// What a run left on this machine goes away: `--run <id>` for one run,
// `--orphans` for every numbered run of this clone with nothing alive
// (cleanup.mts, which also has the exit codes). With --json stdout is one
// JSON object and everything else goes to stderr.
async function cleanup(config: HarnessConfig, argv: string[]): Promise<void> {
  const args = parseCleanupArgs(argv);
  const say = (line: string): void => console.error(line);
  process.exitCode = await runCleanupCommand(args, config.project, cleanupDeps(config, say), {
    out: (line) => console.log(line),
    err: say,
  });
}

// ---- The Dispatcher's commands (src/commands/). ----

const needsNumberedRun = (command: string): CommandError =>
  new CommandError(
    "usage",
    `${command} --json needs a numbered run: --run r<number>. Run r0, the manual start, keeps no record of itself.`,
    { exitCode: 2 },
  );

/** `themes [--json]`: reads GitHub, changes nothing. */
function themes(config: HarnessConfig, rest: string[]): void {
  const reply = readThemes(
    config,
    ghCli(process.cwd()),
    installedHarnessVersion(),
    liveThemes(config),
  );
  if (rest.includes("--json")) printJson(reply);
  else for (const line of themeLines(reply)) console.log(line);
}

/** `run --theme <branch> --run-id r<number> [--account <name>]`: a start on one theme; prints JSON. */
async function runTheme(config: HarnessConfig, rest: string[]): Promise<void> {
  const args = parseRunArgs(config, RUN_ID, rest);
  DISPATCHED_THEME = args.theme;
  const dispatched: Dispatched = { theme: args.theme, launched: false };
  try {
    await start(config, args.account, false, dispatched);
  } catch (e) {
    // A refusal is repeated with the same id: the run was never there. Any
    // other failure leaves the launch record, and `status` says failed.
    if (dispatched.launched && describeError(e).retryable)
      clearRunRecords(process.cwd(), paths(config));
    throw e;
  }
}

function statusDeps(config: HarnessConfig, deps: CleanupDeps): StatusDeps {
  return {
    repoRoot: process.cwd(),
    paths: paths(config),
    liveness: () => runLiveness(config.project, RUN_ID, deps),
    processAlive: (record) => sameProcessAlive(record),
    boot: systemBoot(),
  };
}

/** What `status --json` reads with: no docker, no host command, nothing that changes anything. */
function readOnlyDeps(config: HarnessConfig): CleanupDeps {
  return {
    repoRoot: process.cwd(),
    perRunDatabase: config.perRunDatabase,
    runPorts: config.runPorts,
  };
}

/** `status --run <id> --json`: reads the run's records and what is alive; changes nothing. */
function statusJson(config: HarnessConfig): void {
  printJson(runStatus(statusDeps(config, readOnlyDeps(config))));
}

// On top of the supervisor's own end: the summary, the push of the
// unfinished work and what the cleanup waits for.
const STOP_MARGIN_MS = 5 * 60_000;

/** `stop --run <id> --json`: ends the run, has its unfinished work pushed, cleans up. */
async function stopJson(config: HarnessConfig): Promise<void> {
  if (RUN_ID === DEFAULT_RUN_ID) throw needsNumberedRun("stop");
  const run = paths(config);
  const say = (line: string): void => console.error(line);
  const deps = cleanupDeps(config, say);
  const request = runFile(process.cwd(), run, STOP_REQUEST_FILE);
  const host = config.sandbox === "host";
  const clone = resolve(process.cwd(), run.agentRepo);
  const reply = await stopRun({
    runId: RUN_ID,
    sessionAlive: () => sessionAlive(config),
    requestStop: () =>
      writeJsonFile(request, { schema: 1, runId: RUN_ID, at: new Date().toISOString() }),
    killSession: () => {
      const killed = tmux(config, ["kill-session", "-t", socket(config)]).status === 0;
      // A run that goes on was not asked to push anything by a later, plain stop.
      if (!killed && sessionAlive(config)) rmSync(request, { force: true });
      return killed;
    },
    liveness: () => runLiveness(config.project, RUN_ID, deps),
    timeoutMs:
      hostPostStopBudgetMs(config.hostPostStop.length, config.hostPostStopTimeoutSeconds) +
      STOP_MARGIN_MS,
    // Docker mode: the folder holds the run's clone, the only copy of work that is not on origin.
    cleanup: (keepRunDir) =>
      cleanupRun(
        config.project,
        RUN_ID,
        host || keepRunDir === undefined ? deps : { ...deps, keepRunDir },
      ),
    status: () => runStatus(statusDeps(config, readOnlyDeps(config))),
    pushWip: (status) =>
      pushWip({
        repo: host ? process.cwd() : clone,
        hostRepo: process.cwd(),
        branch: status.branch as string,
        baseBranch: config.mainBranch,
        runId: RUN_ID,
        message: wipMessage(config.commitPrefix, RUN_ID),
        trustedWorktree: host,
        agentStopped: host
          ? undefined
          : () =>
              confirmAgentStopped({
                dirs: cloneDirs(clone),
                recorded: readRunResources(process.cwd(), config.project, RUN_ID)?.containers ?? [],
                network: config.egress.enabled ? run.network : undefined,
              }),
      }),
    recordWip: (wip) => {
      const file = runFile(process.cwd(), run, RESULT_FILE);
      const result = readJsonFile<RunStatus>(file);
      if (result) writeJsonFile(file, { ...result, wip });
    },
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    now: Date.now,
    log: say,
  });
  printJson(reply);
  // The run is stopped; 3 says something of it is still on the machine.
  process.exitCode = stopExitCode(reply);
}

function usage(): never {
  console.error(
    "usage: sandcastle-loop <start|stop|watch|status|check> [profile] [--review-only] [--update-only] [--run-id r<number>]",
  );
  console.error(
    "       sandcastle-loop themes --json | run --theme <branch> --run-id r<number> [--account <name>] | status --run r<number> --json | stop --run r<number> --json",
  );
  console.error(
    "  themes, run, status --json, stop --json: the Dispatcher's commands. Each prints one JSON object (schema 1) on stdout, also for an error; exit 75 means the same call can be repeated later. See README, Dispatcher commands",
  );
  console.error(
    "       sandcastle-loop cleanup --run r<number> [--json] | cleanup --orphans [--json]",
  );
  console.error(
    "  cleanup: removes what a run that is over left on this machine (containers on its network, the network, the proxy, its hostPostStop stack, ports, folder); --orphans: every numbered run of this repo with nothing alive. Logs stay. Exit 0: nothing left; 3: something left; 75: refused, call again later; 1: error",
  );
  console.error(
    "  --run-id: the run this call is about, numbered by the Dispatcher; several runs of one repo go on at once, each with its own copy of the repo, tmux socket, network and ports. Without it: run r0, the one loop of a manual start",
  );
  console.error(
    "  --review-only: skip the implementation phase and review the current batch branch (needs a 'review' config block)",
  );
  console.error(
    "  --update-only (check): bring the clone and the harness install up to date under the update lock, and check nothing else",
  );
  console.error(
    "  profile: a key of keychain.claudeTokens, picking which account's Claude token the loop runs on",
  );
  process.exit(2);
}

const SELF_UPDATING_COMMANDS = ["start", "check", "run"];

/** `project` of a config that could not be loaded, when that much of it can be read. */
function rawProject(): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(".sandcastle/config.json", "utf8")) as {
      project?: unknown;
    };
    return typeof raw.project === "string" && /^[a-z0-9][a-z0-9-]*$/.test(raw.project)
      ? raw.project
      : undefined;
  } catch {
    return undefined;
  }
}

// A config written for a newer harness (a field this version does not know)
// fails here, before start or check could update the harness. Update first
// and hand over: the newer version reads the config again. When there is
// nothing newer, the config error stands. Under a run of the repo nothing is
// installed (start-update.mts).
function loadConfigOrUpdate(command: string): HarnessConfig {
  try {
    return loadConfig();
  } catch (e) {
    if (e instanceof ConfigError && SELF_UPDATING_COMMANDS.includes(command)) {
      const message = e.message;
      underUpdateLock(() =>
        updateForUnreadableConfig({
          message,
          installedVersion: installedHarnessVersion(),
          reexec: process.env[REEXEC_ENV] !== undefined,
          launcherReplaced,
          activeRuns: () => runsGoingOn(rawProject()),
          followLatestRelease: () => followLatestRelease(requestedHarnessUpdates()),
          handOver: (to, reason) => handOver(to === "self" ? BIN : INSTALLED_LAUNCHER, reason),
        }),
      );
    }
    throw e;
  }
}

// What `check` does under the update lock and nothing more: fast-forward the
// clone, install the pinned or the newest release, hand over to it. No
// Keychain, no Docker, no image build, so the Dispatcher can keep an idle
// clone on the newest harness, also on a machine that takes no runs. A
// harness from before the flag takes it for a profile: it updates the same
// way and, when it has handed over to nothing newer, fails on the profile
// before anything else is checked.
function updateClone(config: HarnessConfig): void {
  for (const tool of ["git", "npm"]) requireTool(tool);
  underUpdateLock(() => syncSharedClone(config, "check"));
  console.log(
    `Harness v${installedHarnessVersion()} is installed${readUpdatePending(process.cwd()) ? "; a newer one waits for the repo's runs to end" : ""}.`,
  );
}

function check(config: HarnessConfig, profile: string | undefined): void {
  const claudeService = preflight(config, "check", profile);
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
  start: (config, profile, reviewOnly) => start(config, profile, reviewOnly),
  stop: (config, _profile, _reviewOnly, rest) =>
    rest.includes("--json") ? stopJson(config) : stop(config),
  watch: (config) => watch(config),
  status: (config, _profile, _reviewOnly, rest) => {
    if (rest.includes("--json")) return statusJson(config);
    status(config);
    // A numbered run also says what it wrote about itself.
    if (RUN_ID !== DEFAULT_RUN_ID)
      for (const line of statusLines(runStatus(statusDeps(config, readOnlyDeps(config)))))
        console.log(line);
  },
  themes: (config, _profile, _reviewOnly, rest) => themes(config, rest),
  // With arguments: the Dispatcher's start of one run on one theme. A bare
  // `run` never gets here (main): it is the supervisor of a session opened
  // by a launcher from before `supervise`.
  run: (config, _profile, _reviewOnly, rest) => runTheme(config, rest),
  check: (config, profile) => (UPDATE_ONLY ? updateClone(config) : check(config, profile)),
  cleanup: (config, _profile, _reviewOnly, rest) => cleanup(config, rest),
  // Internal: the tmux command runs this in the session.
  supervise: async (config) => {
    const { runSupervisorReportingCrash } = await import("./supervisor.mts");
    await runSupervisorReportingCrash(config);
  },
};

/** The commands that name their run with `--run`; `--run-id` means the same there. */
const RUN_FLAG_COMMANDS = ["status", "stop"];

/** The run the call is about, and the arguments without the flag that named it. */
function takeRun(argv: string[]): { runId: string; args: string[] } {
  const taken = takeRunId(argv);
  if (!RUN_FLAG_COMMANDS.includes(argv[0] ?? "")) return taken;
  const flag = takeRunFlag(taken.args);
  return flag.runId === undefined ? taken : { runId: flag.runId, args: flag.args };
}

/** Only start and check work under the update lock; a lock handed to any other command has done its job once this launcher is loaded. */
function letGoOfHandedLock(command: string): void {
  if (SELF_UPDATING_COMMANDS.includes(command)) return;
  handedLock?.();
  handedLock = undefined;
}

async function main(): Promise<void> {
  // The command first, wherever the flags were: `--json status --run r5`.
  const call = invocation(process.argv.slice(2));
  JSON_MODE = call.json;
  // In JSON mode stdout is the reply's alone (printJson writes to it directly).
  if (JSON_MODE) console.log = (...line: unknown[]) => console.error(...line);
  const taken = takeRun(call.args);
  RUN_ID = taken.runId;
  UPDATE_ONLY = taken.args.includes(UPDATE_ONLY_FLAG);
  const args = taken.args.filter((arg) => arg !== "--review-only" && arg !== UPDATE_ONLY_FLAG);
  const reviewOnly = taken.args.includes("--review-only");
  const command = call.supervisor ? "supervise" : (args[0] ?? "");
  const run = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!run) usage();
  letGoOfHandedLock(command);
  // A start says so before it waits for the update lock, here or while its
  // config is read: until the start marker is written under that lock, a
  // cleanup would take a run being started again for a dead one with a
  // folder (cleanup.mts). Gone with the launcher, however it ends.
  if ((command === "start" || command === "run") && existsSync(SANDCASTLE_DIR))
    process.on("exit", writePendingStart(process.cwd(), RUN_ID));
  await run(loadConfigOrUpdate(command), args[1], reviewOnly, args.slice(1));
}

/** The error is the reply: one object with a reason, and the exit code that says whether the same call can be repeated. */
function failAsJson(e: unknown): never {
  const described = describeError(e);
  console.error(
    described.reason === "internal" && e instanceof Error ? e.stack : described.message,
  );
  printJson(errorReply(described));
  process.exit(described.exitCode);
}

/** The error as the operator reads it. */
function failAsText(e: unknown): never {
  if (e instanceof CommandError) {
    console.error(e.message);
    process.exit(e.exitCode);
  }
  const code = e instanceof CleanupArgsError ? 1 : exitCodeFor(e);
  if (code === undefined) throw e;
  const message = (e as Error).message;
  // Nothing is wrong with the repo: another start holds a lock, runs are
  // going on, or no ports are left. The caller starts again later.
  console.error(
    code === RETRYABLE_EXIT_CODE
      ? `${message}\nNot started; start again later (exit ${RETRYABLE_EXIT_CODE}).`
      : message,
  );
  process.exit(code);
}

main().catch((e: unknown) => (JSON_MODE ? failAsJson(e) : failAsText(e)));
