import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_REPO_PATH, hostGitEnv } from "./agentrepo.mts";
import { openPullRequestHeads, resolveBatchBranch } from "./batch.mts";
import {
  CLAUDE_HOME_PATH,
  CONFIG_PATH,
  ConfigError,
  type HarnessConfig,
  LOOP_LOG_PATH,
  loadConfig,
  REVIEW_ONLY_ENV,
  requestedHarnessUpdates,
  resolveClaudeTokenService,
} from "./config.mts";
import {
  captureCommand,
  createAnonymousDockerConfig,
  currentDockerHost,
  DOCKER_CONTEXT_PATH,
  DOCKERFILE_PATH,
  dockerBuildArgs,
  dockerBuildEnv,
  hostPreStartFailure,
  imageBuildReason,
  parseClaudeCodeVersion,
  parseImageCreated,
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
  SANDCASTLE_DIR,
  SANDCASTLE_PACKAGE_PATH,
} from "./install.mts";
import { notifyLine } from "./notify.mts";
import { resolveModelPrice } from "./pricing.mts";
import { secretExportLines, secretGuardLines } from "./secrets.mts";
import { HEADER_ENV, PROFILE_ENV } from "./telemetry.mts";
import { formatCost, formatUsage, parseLoopTotals } from "./usage.mts";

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

// Same choice the supervisor makes: the newest batch branch with an open PR,
// otherwise today's. The host gh login is enough to list PRs.
function describeBatchBranch(config: HarnessConfig): { branch: string; label: string } {
  const batch = resolveBatchBranch(config, () => openPullRequestHeads(config));
  return {
    branch: batch.branch,
    label: batch.resumed ? `${batch.branch} (resumed, its PR is open)` : batch.branch,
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

function keychainReadable(service: string): boolean {
  const result = spawnSync("security", ["find-generic-password", "-s", service, "-w"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 && (result.stdout ?? "").trim() !== "";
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
  const services = [claudeService, config.keychain.githubToken];
  if (config.telemetry) services.push(config.telemetry.headerKeychainService);
  services.push(...Object.values(config.keychain.sandboxSecrets));
  services.push(...Object.values(config.keychain.notifySecrets));
  if (services.every(keychainReadable)) return;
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
        `Keychain entry ${service} is missing or unreadable. Add it:\n` +
          `  security add-generic-password -U -s ${service} -a "$USER" -w`,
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
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 30_000,
    },
  );
  if (listed.status === 0) return listed.stdout ?? "";
  console.log("Could not list harness releases; staying on the installed version.");
  return "";
}

// `npm install --no-save` leaves package.json and the lockfile as the repo
// has them.
function upgradeTo(source: string, version: string, installed: string): void {
  console.log(`Harness v${version} is released, running v${installed}; installing it.`);
  const spec = `${HARNESS_PACKAGE}@${source}#v${version}`;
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
  const shared = ["tmux", "caffeinate", "security", "git", "gh"];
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
    throw new StartError("Docker daemon is not running: start Docker Desktop and retry.");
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
    context: DOCKER_CONTEXT_PATH,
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
// quiet; on success nothing is printed.
function runHostPreStart(config: HarnessConfig): void {
  for (const command of config.hostPreStart) {
    console.log(`hostPreStart: ${command}`);
    const result = captureCommand(command);
    if (result.error)
      throw new StartError(
        `hostPreStart command could not start: ${command} (${result.error.message})`,
      );
    if (result.status !== 0)
      throw new StartError(hostPreStartFailure(command, result.status, result.output));
  }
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
  profile?: string,
  reviewOnly = false,
): string {
  const path = process.env.PATH ?? "";
  if (path.includes("'"))
    throw new StartError("PATH contains a single quote; cannot pass it to tmux safely.");
  // The OTLP header is a secret and travels like the tokens: read inside the
  // session, never in argv, config or the log.
  const telemetry = config.telemetry
    ? [
        `export ${HEADER_ENV}="$(security find-generic-password -s '${config.telemetry.headerKeychainService}' -w)"`,
      ]
    : [];
  return [
    `export PATH='${path}'`,
    `export ${PROFILE_ENV}='${profile ?? "default"}'`,
    `export CLAUDE_CODE_OAUTH_TOKEN="$(security find-generic-password -s '${claudeService}' -w)"`,
    `export GH_TOKEN="$(security find-generic-password -s '${config.keychain.githubToken}' -w)"`,
    ...telemetry,
    // Further secrets a repo declares: read the same way, one line each.
    ...secretExportLines(config.keychain.sandboxSecrets),
    ...secretExportLines(config.keychain.notifySecrets, "notifySecrets"),
    ...(reviewOnly ? [`export ${REVIEW_ONLY_ENV}=1`] : []),
    `if [ -z "$CLAUDE_CODE_OAUTH_TOKEN" ] || [ -z "$GH_TOKEN" ]; then`,
    `  echo 'Keychain read failed inside the tmux session; unlock the login keychain and rerun sandcastle-loop start' | tee -a ${LOOP_LOG_PATH} >&2`,
    `  exit 1`,
    `fi`,
    ...secretGuardLines(config.keychain.sandboxSecrets, LOOP_LOG_PATH),
    ...secretGuardLines(config.keychain.notifySecrets, LOOP_LOG_PATH, "notifySecrets"),
    `caffeinate -is '${BIN}' run 2>&1 | tee -a ${LOOP_LOG_PATH}`,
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

function start(config: HarnessConfig, profile?: string, reviewOnly = false): void {
  const claudeService = preflight(config, profile);
  if (sessionAlive(config)) {
    throw new StartError(`Session ${socket(config)} is already running: sandcastle-loop watch`);
  }
  runHostPreStart(config);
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
      loopCommand(config, claudeService, profile, reviewOnly),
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

function stop(config: HarnessConfig): void {
  if (!sessionAlive(config)) {
    console.log(`No session ${socket(config)} running.`);
    return;
  }
  tmux(config, ["kill-session", "-t", socket(config)]);
  console.log(
    `Session ${socket(config)} stopped. The worktree and batch branch stay; the next start resumes them.`,
  );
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

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg) => arg !== "--review-only");
  const reviewOnly = process.argv.includes("--review-only");
  const command = args[0];
  if (!command) usage();
  const profile = args[1];
  const config = loadConfigOrUpdate(command);
  switch (command) {
    case "start":
      start(config, profile, reviewOnly);
      return;
    case "stop":
      stop(config);
      return;
    case "watch":
      watch(config);
      return;
    case "status":
      status(config);
      return;
    case "check": {
      const claudeService = preflight(config, profile);
      const overrides = Object.keys(config.pricing).length;
      const price = resolveModelPrice(config.model, config.pricing);
      console.log(
        `Preflight passed for ${config.project} (harness v${installedHarnessVersion()}, ${config.harnessUpdates === "latest" ? "follows the latest release" : `pinned in ${SANDCASTLE_PACKAGE_PATH}`}, ${config.sandbox === "host" ? "host mode" : `image ${config.image}, agent clone ${AGENT_REPO_PATH}`}, socket ${socket(config)}, Claude token ${profile ?? "default"}: ${claudeService}).`,
      );
      console.log(
        config.review
          ? `Review phase: on, ${config.review.model} on the start profile (${profile ?? "default"}), after every ${config.review.when}; ${
              config.review.fixRounds > 0
                ? `blocking and major findings get up to ${config.review.fixRounds} fix round${config.review.fixRounds === 1 ? "" : "s"} on ${config.model}, then the PR is labelled ${config.labels.needsHuman}.`
                : "blocking findings become issues (fixRounds 0)."
            }`
          : 'Review phase: off ("review": false in the config).',
      );
      console.log(
        config.trustedAuthors
          ? `Issue text: the agent and the reviewer see bodies and comments by ${config.trustedAuthors.join(", ")} (trustedAuthors) and by the agent's own login; the rest is left out and counted.`
          : "Issue text: the agent and the reviewer see bodies and comments by the repo owner (resolved at start; set trustedAuthors for others) and by the agent's own login; the rest is left out and counted.",
      );
      console.log(
        config.telemetry
          ? `Telemetry: on, OTLP to ${config.telemetry.endpoint} (header from Keychain ${config.telemetry.headerKeychainService}, prompts ${config.telemetry.logUserPrompts ? "included" : "not included"}).`
          : "Telemetry: off (no 'telemetry' in the config).",
      );
      const secretNames = Object.keys(config.keychain.sandboxSecrets);
      console.log(
        secretNames.length > 0
          ? `Sandbox secrets: ${secretNames.join(", ")} (from the Keychain, values never printed).`
          : "Sandbox secrets: none (keychain.sandboxSecrets).",
      );
      console.log(notifyLine(config));
      console.log(
        config.maxHours === undefined
          ? `Time cap: off (no 'maxHours' in the config; maxRuns=${config.maxRuns} caps attempts, not time).`
          : `Time cap: maxHours=${config.maxHours}, the loop stops at the deadline instead of starting or waiting for another run.`,
      );
      console.log(
        `Iteration bounds: the sandbox gets the close-guard hook, an agent that keeps working after 'gh issue close' is aborted, and an issue two consecutive iterations leave open is labelled ${config.labels.blocked}.`,
      );
      console.log(
        `Cost estimate: ${price ? `$${price.input}/$${price.output} per MTok for ${config.model}` : `off, no price for ${config.model} (add it under 'pricing' in ${CONFIG_PATH})`}` +
          `${overrides > 0 ? `, ${overrides} price override(s) from config` : ""}.`,
      );
      return;
    }
    case "run": {
      // Internal: the tmux command runs this in the session.
      const { runSupervisor } = await import("./supervisor.mts");
      await runSupervisor(config);
      return;
    }
    default:
      usage();
  }
}

main().catch((e: unknown) => {
  if (e instanceof StartError || e instanceof ConfigError) {
    console.error(e.message);
    process.exit(1);
  }
  throw e;
});
