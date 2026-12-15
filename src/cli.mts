import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { accountExportLines } from "./accounts.mts";
import { AGENT_REPO_PATH, hostGitEnv } from "./agentrepo.mts";
import { openPullRequestHeads, resolveBatchBranch } from "./batch.mts";
import { checkLines } from "./check.mts";
import {
  CLAUDE_HOME_PATH,
  ConfigError,
  claudeAccountOrder,
  type HarnessConfig,
  LOOP_LOG_PATH,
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
  HOST_POST_STOP_CLAIM_PATH,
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
import { createNotifier, type NotifyEvent } from "./notify.mts";
import { notifyCommandFor } from "./notifygate.mts";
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

function socket(config: HarnessConfig): string {
  return `sandcastle-${config.project}`;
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

// Git on the loop machine runs without hooks and fsmonitor (agentrepo.mts);
// the environment matters to git only.
function sh(command: string, args: string[]): string {
  return execFileSync(command, args, {
    encoding: "utf8",
    env: hostGitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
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

// The agent branches off HEAD of this clone, so HEAD must be exactly
// origin/<main>: on the main branch, clean, fast-forwarded. A clone that is
// AHEAD (local commits) is refused, otherwise those commits would leak into
// the agent's batch PR. Returns whether the fast-forward moved HEAD.
function checkMainTree(config: HarnessConfig): boolean {
  if (!config.requireMain) return false;
  const main = config.mainBranch;
  const head = sh("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (head !== main)
    throw new StartError(`Main working tree must have '${main}' checked out (is on ${head}).`);
  if (sh("git", ["status", "--porcelain", "--untracked-files=no"]) !== "") {
    throw new StartError(
      "Main working tree has uncommitted changes to tracked files; commit, stash or discard them first.",
    );
  }
  const before = sh("git", ["rev-parse", "HEAD"]);
  spawnSync("git", ["fetch", "origin", main, "--quiet"], { stdio: "inherit", env: hostGitEnv() });
  const merge = spawnSync("git", ["merge", "--ff-only", `origin/${main}`, "--quiet"], {
    stdio: "inherit",
    env: hostGitEnv(),
  });
  if (merge.status !== 0) throw new StartError(`Could not fast-forward ${main} to origin/${main}.`);
  if (sh("git", ["rev-parse", "HEAD"]) !== sh("git", ["rev-parse", `origin/${main}`])) {
    const ahead = sh("git", ["rev-list", "--count", `origin/${main}..HEAD`]);
    throw new StartError(
      `HEAD is ahead of origin/${main} (${ahead} local commits). Push or drop them first.`,
    );
  }
  return sh("git", ["rev-parse", "HEAD"]) !== before;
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
  // the older code it holds in memory.
  if (sessionAlive(config)) {
    console.log(
      `Loop ${socket(config)} is running: the harness stays at v${installedHarnessVersion()} until it ends.`,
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

function handOver(launcher: string, reason: string): never {
  console.log(`${reason}; restarting sandcastle-loop ${process.argv.slice(2).join(" ")}.`);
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
async function runHostPreStart(config: HarnessConfig): Promise<void> {
  if (config.hostPreStart.length === 0) return;
  const failure = await runHostPreStartCommands(config.hostPreStart, {
    env: hostCommandEnv(),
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
  profile?: string,
  reviewOnly = false,
): string {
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
    `  echo 'Keychain read failed inside the tmux session; unlock the login keychain and rerun sandcastle-loop start' | tee -a ${LOOP_LOG_PATH} >&2`,
    `  exit 1`,
    `fi`,
    ...secretGuardLines(config.keychain.sandboxSecrets, LOOP_LOG_PATH),
    ...secretGuardLines(config.keychain.notifySecrets, LOOP_LOG_PATH, "notifySecrets"),
    ...webhookExportLines(config, LOOP_LOG_PATH),
    `${keepAwakePrefix()} '${BIN}' run 2>&1 | tee -a ${LOOP_LOG_PATH}`,
  ].join("\n");
}

// The checks `start` and `check` share; returns the Keychain service of the
// Claude token the profile selects.
function preflight(config: HarnessConfig, profile?: string): string {
  for (const tool of requiredTools(config)) requireTool(tool);
  syncHarnessInstall(config, checkMainTree(config));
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
  if (hostPostStopState() === "running") {
    console.log("Waiting for the last loop's hostPostStop to finish...");
    const state = await waitForHostPostStop({
      timeoutMs: hostPostStopBudgetMs(
        config.hostPostStop.length,
        config.hostPostStopTimeoutSeconds,
      ),
    });
    if (state === "running") {
      throw new StartError(
        `The last loop's hostPostStop is still running (${HOST_POST_STOP_CLAIM_PATH}); start again once it ends.`,
      );
    }
  }
  // A new loop's claim is free before its stack comes up: a `stop` that
  // kills the session before the supervisor reaches its own reset (still
  // importing, no signal listener yet) must not find the last loop's claim.
  resetHostPostStopClaim();
  await runHostPreStart(config);
  mkdirSync(".sandcastle/logs", { recursive: true });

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
      loopCommand(config, claudeService, claudeAccountOrder(config, profile), profile, reviewOnly),
    ],
    { inherit: true },
  );
  if (created.status !== 0) throw new StartError("tmux new-session failed.");
  spawnSync("sleep", ["2"]);
  if (!sessionAlive(config)) {
    throw new StartError(
      `Loop exited right after start: the tokens could not be read inside tmux (see ${LOOP_LOG_PATH}).`,
    );
  }
  const where =
    config.sandbox === "host"
      ? `on the host (Claude config in ${CLAUDE_HOME_PATH})`
      : `in Docker image ${config.image}`;
  console.log(
    `Loop running in tmux session ${session} (socket ${session}), branch ${describeBatchBranch(config).label}, agent ${where}, Claude token ${profile ?? "default"} (${claudeService}). Log: ${LOOP_LOG_PATH}`,
  );
  console.log(`Watch: ./.sandcastle/node_modules/.bin/sandcastle-loop watch   (detach Ctrl-b d)`);
  console.log(`Stop:  ./.sandcastle/node_modules/.bin/sandcastle-loop stop`);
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
  const killed = tmux(config, ["kill-session", "-t", socket(config)]);
  if (killed.status !== 0) throw new StartError(`tmux kill-session failed for ${socket(config)}.`);
  console.log(
    `Session ${socket(config)} stopped. The worktree and batch branch stay; the next start resumes them.`,
  );
  if (config.hostPostStop.length === 0) return;
  await runHostPostStop(config.hostPostStop, {
    env: hostCommandEnv(),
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
  const repo = config.sandbox !== "host" && existsSync(AGENT_REPO_PATH) ? AGENT_REPO_PATH : ".";
  console.log(
    `branch ${batch.label}: ${spawnSync("git", ["rev-parse", "--verify", "--quiet", batch.branch], { cwd: repo, encoding: "utf8", env: hostGitEnv() }).stdout.trim() || "not created yet"}`,
  );
  if (existsSync(LOOP_LOG_PATH)) {
    const log = readFileSync(LOOP_LOG_PATH, "utf8");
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

function usage(): never {
  console.error("usage: sandcastle-loop <start|stop|watch|status|check> [profile] [--review-only]");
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
      followLatestRelease(requestedHarnessUpdates());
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
) => void | Promise<void>;

const COMMANDS: Record<string, Command> = {
  start,
  stop: (config) => stop(config),
  watch: (config) => watch(config),
  status: (config) => status(config),
  check: (config, profile) => check(config, profile),
  // Internal: the tmux command runs this in the session.
  run: async (config) => {
    const { runSupervisorReportingCrash } = await import("./supervisor.mts");
    await runSupervisorReportingCrash(config);
  },
};

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg) => arg !== "--review-only");
  const reviewOnly = process.argv.includes("--review-only");
  const command = args[0];
  const run =
    command !== undefined && Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!run) usage();
  await run(loadConfigOrUpdate(command), args[1], reviewOnly);
}

main().catch((e: unknown) => {
  if (e instanceof StartError || e instanceof ConfigError) {
    console.error(e.message);
    process.exit(1);
  }
  throw e;
});
