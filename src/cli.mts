import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openPullRequestHeads, resolveBatchBranch } from "./batch.mts";
import { CLAUDE_HOME_PATH, ConfigError, LOOP_LOG_PATH, loadConfig, type HarnessConfig } from "./config.mts";
import { imageBuildReason, parseImageCreated } from "./image.mts";
import { SANDCASTLE_PACKAGE_PATH, harnessInstallState, installIsStale, installedHarnessVersion } from "./install.mts";

// Launcher. `start` runs the fail-fast checks on the host and opens a tmux
// session whose command reads the tokens from the Keychain and starts the
// supervisor (`run`). Everything prints to the operator's terminal; token
// values never do.

const BIN = fileURLToPath(new URL("../bin/sandcastle-loop", import.meta.url));
// sandcastle's CLI: hoisted next to this package or nested under it.
const SANDCASTLE_BIN_CANDIDATES = ["../../../.bin/sandcastle", "../node_modules/.bin/sandcastle"].map((rel) =>
  fileURLToPath(new URL(rel, import.meta.url)),
);
const ENV_FILE = ".sandcastle/.env";
const DOCKERFILE = ".sandcastle/Dockerfile";
const SANDCASTLE_DIR = ".sandcastle";
// Set on the re-executed launcher after a self-reinstall so a lockfile that
// still resolves the old version cannot loop the install forever.
const REEXEC_ENV = "SANDCASTLE_LOOP_REEXEC";
const IMAGE_BUILD_HINT = (image: string) =>
  `  ./.sandcastle/node_modules/.bin/sandcastle docker build-image --image-name ${image} --dockerfile ${DOCKERFILE}`;

class StartError extends Error {}

function socket(config: HarnessConfig): string {
  return `sandcastle-${config.project}`;
}

// Same choice the supervisor makes: the newest batch branch with an open PR,
// otherwise today's. The host gh login is enough to list PRs.
function describeBatchBranch(config: HarnessConfig): string {
  const batch = resolveBatchBranch(config, () => openPullRequestHeads(config));
  return batch.resumed ? `${batch.branch} (resumed, its PR is open)` : batch.branch;
}

function tmux(config: HarnessConfig, args: string[], opts: { inherit?: boolean } = {}): { status: number | null; stdout: string } {
  const result = spawnSync("tmux", ["-L", socket(config), ...args], {
    encoding: "utf8",
    stdio: opts.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
  return { status: result.status, stdout: result.stdout ?? "" };
}

function sessionAlive(config: HarnessConfig): boolean {
  return tmux(config, ["has-session", "-t", socket(config)]).status === 0;
}

function sh(command: string, args: string[]): string {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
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
    throw new StartError(`${ENV_FILE} must not carry values (found ${withValue.split("=")[0]}=...); secrets live in the Keychain.`);
  }
}

function checkKeychain(config: HarnessConfig): void {
  const services = [config.keychain.claudeToken, config.keychain.githubToken];
  if (services.every(keychainReadable)) return;
  // Over ssh the login keychain is locked; unlocking prompts for the login
  // password (needs a TTY: ssh -t).
  spawnSync("security", ["unlock-keychain", resolve(homedir(), "Library/Keychains/login.keychain-db")], { stdio: "inherit" });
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
// the agent's batch PR.
function checkMainTree(config: HarnessConfig): void {
  if (!config.requireMain) return;
  const main = config.mainBranch;
  const head = sh("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (head !== main) throw new StartError(`Main working tree must have '${main}' checked out (is on ${head}).`);
  if (sh("git", ["status", "--porcelain", "--untracked-files=no"]) !== "") {
    throw new StartError("Main working tree has uncommitted changes to tracked files; commit, stash or discard them first.");
  }
  spawnSync("git", ["fetch", "origin", main, "--quiet"], { stdio: "inherit" });
  const merge = spawnSync("git", ["merge", "--ff-only", `origin/${main}`, "--quiet"], { stdio: "inherit" });
  if (merge.status !== 0) throw new StartError(`Could not fast-forward ${main} to origin/${main}.`);
  if (sh("git", ["rev-parse", "HEAD"]) !== sh("git", ["rev-parse", `origin/${main}`])) {
    const ahead = sh("git", ["rev-list", "--count", `origin/${main}..HEAD`]);
    throw new StartError(`HEAD is ahead of origin/${main} (${ahead} local commits). Push or drop them first.`);
  }
}

// Host mode: the agent's git push goes through the machine's git, so gh must
// be the credential helper (it serves GH_TOKEN from the environment when set).
function checkHostGit(): void {
  // gh auth setup-git writes credential.https://github.com.helper, a plain
  // credential.helper also counts.
  const helpers = spawnSync("git", ["config", "--global", "--get-regexp", "^credential(\\..*)?\\.helper$"], { encoding: "utf8" }).stdout ?? "";
  if (!/gh auth git-credential/.test(helpers)) {
    throw new StartError("Host mode needs gh as the git credential helper: run `gh auth setup-git` once on this machine.");
  }
}

// After a pin bump the launcher would run from the previous install until
// someone reinstalls by hand. Compare the pin with the running version; when
// they differ, reinstall and hand over to the fresh copy with the same
// arguments. A lockfile that still resolves the old sha leaves the install
// stale after `npm ci`; that needs the regenerate step from README/Upgrade.
function syncHarnessInstall(): void {
  const state = harnessInstallState(process.cwd());
  if (!installIsStale(state) || state === null) return;
  const mismatch = `${SANDCASTLE_PACKAGE_PATH} pins harness v${state.pinned}, the installed harness is v${state.installed}`;
  if (process.env[REEXEC_ENV]) {
    throw new StartError(
      `${mismatch} even after npm ci: the lockfile still resolves the old commit. Regenerate it:\n` +
        `  (cd ${SANDCASTLE_DIR} && rm -rf package-lock.json node_modules && npm install) and commit package.json + package-lock.json.`,
    );
  }
  console.log(`${mismatch}; running npm ci in ${SANDCASTLE_DIR}.`);
  const install = spawnSync("npm", ["ci"], { cwd: SANDCASTLE_DIR, stdio: "inherit" });
  if (install.status !== 0) throw new StartError(`npm ci in ${SANDCASTLE_DIR} failed (${install.status}); the harness stays at v${state.installed}.`);
  const now = installedHarnessVersion();
  if (now === state.installed) {
    throw new StartError(
      `${mismatch} even after npm ci: the lockfile still resolves the old commit. Regenerate it:\n` +
        `  (cd ${SANDCASTLE_DIR} && rm -rf package-lock.json node_modules && npm install) and commit package.json + package-lock.json.`,
    );
  }
  console.log(`Harness v${now} installed; restarting sandcastle-loop ${process.argv.slice(2).join(" ")} from it.`);
  const rerun = spawnSync(BIN, process.argv.slice(2), { stdio: "inherit", env: { ...process.env, [REEXEC_ENV]: "1" } });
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

function imageCreated(image: string): Date | null {
  const result = spawnSync("docker", ["image", "inspect", "--format", "{{.Created}}", image], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 ? parseImageCreated(result.stdout ?? "") : null;
}

// The image is built the same way the README documents (sandcastle's
// build-image aligns the container UID/GID with the host user), so a manual
// build and an automatic one produce the same image.
function buildImage(config: HarnessConfig, reason: string): void {
  const sandcastleBin = SANDCASTLE_BIN_CANDIDATES.find((candidate) => existsSync(candidate));
  if (!sandcastleBin) {
    throw new StartError(`${reason}, and the sandcastle CLI was not found next to the harness. Build it by hand:\n${IMAGE_BUILD_HINT(config.image)}`);
  }
  console.log(`${reason}; building it (docker build over ${DOCKERFILE}).`);
  const build = spawnSync(sandcastleBin, ["docker", "build-image", "--image-name", config.image, "--dockerfile", DOCKERFILE], { stdio: "inherit" });
  if (build.status !== 0) throw new StartError(`Building ${config.image} failed (${build.status}). Over ssh the Docker credential helper needs the login keychain unlocked (ssh -t).`);
  if (imageCreated(config.image) === null) throw new StartError(`Build finished but docker does not list ${config.image}.`);
}

function checkDocker(config: HarnessConfig): void {
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
    throw new StartError("Docker daemon is not running: start Docker Desktop and retry.");
  }
  if (!existsSync(DOCKERFILE)) throw new StartError(`${DOCKERFILE} not found; copy templates/Dockerfile from the harness package.`);
  const reason = imageBuildReason({ imageCreated: imageCreated(config.image), dockerfileModified: statSync(DOCKERFILE).mtime });
  if (reason === "missing") buildImage(config, `Docker image ${config.image} is missing`);
  else if (reason === "dockerfile-newer") buildImage(config, `${DOCKERFILE} is newer than image ${config.image}`);
}

function runHostPreStart(config: HarnessConfig): void {
  for (const command of config.hostPreStart) {
    console.log(`hostPreStart: ${command}`);
    const result = spawnSync("sh", ["-c", command], { stdio: "inherit" });
    if (result.status !== 0) throw new StartError(`hostPreStart command failed (${result.status}): ${command}`);
  }
}

// The loop process reads its own tokens: the Keychain is unlocked by the
// checks above, and the tmux server runs as the same user. A session created
// on an already-running tmux server inherits that server's environment, not
// this process's, so exporting the tokens here would be dropped or, on a
// server shared with another loop, replaced by that loop's tokens. PATH is
// passed for the same reason.
function loopCommand(config: HarnessConfig): string {
  const path = process.env.PATH ?? "";
  if (path.includes("'")) throw new StartError("PATH contains a single quote; cannot pass it to tmux safely.");
  return [
    `export PATH='${path}'`,
    `export CLAUDE_CODE_OAUTH_TOKEN="$(security find-generic-password -s '${config.keychain.claudeToken}' -w)"`,
    `export GH_TOKEN="$(security find-generic-password -s '${config.keychain.githubToken}' -w)"`,
    `if [ -z "$CLAUDE_CODE_OAUTH_TOKEN" ] || [ -z "$GH_TOKEN" ]; then`,
    `  echo 'Keychain read failed inside the tmux session; unlock the login keychain and rerun sandcastle-loop start' | tee -a ${LOOP_LOG_PATH} >&2`,
    `  exit 1`,
    `fi`,
    `caffeinate -is '${BIN}' run 2>&1 | tee -a ${LOOP_LOG_PATH}`,
  ].join("\n");
}

function start(config: HarnessConfig): void {
  syncHarnessInstall();
  for (const tool of requiredTools(config)) requireTool(tool);
  checkEnvFile();
  checkKeychain(config);
  checkMainTree(config);
  checkSandbox(config);
  if (sessionAlive(config)) {
    throw new StartError(`Session ${socket(config)} is already running: sandcastle-loop watch`);
  }
  runHostPreStart(config);
  mkdirSync(".sandcastle/logs", { recursive: true });

  const session = socket(config);
  const created = tmux(config, ["new-session", "-d", "-s", session, "-c", process.cwd(), loopCommand(config)], { inherit: true });
  if (created.status !== 0) throw new StartError("tmux new-session failed.");
  spawnSync("sleep", ["2"]);
  if (!sessionAlive(config)) {
    throw new StartError(`Loop exited right after start: the tokens could not be read inside tmux (see ${LOOP_LOG_PATH}).`);
  }
  const where = config.sandbox === "host" ? `on the host (Claude config in ${CLAUDE_HOME_PATH})` : `in Docker image ${config.image}`;
  console.log(`Loop running in tmux session ${session} (socket ${session}), branch ${describeBatchBranch(config)}, agent ${where}. Log: ${LOOP_LOG_PATH}`);
  console.log(`Watch: ./.sandcastle/node_modules/.bin/sandcastle-loop watch   (detach Ctrl-b d)`);
  console.log(`Stop:  ./.sandcastle/node_modules/.bin/sandcastle-loop stop`);
}

function stop(config: HarnessConfig): void {
  if (!sessionAlive(config)) {
    console.log(`No session ${socket(config)} running.`);
    return;
  }
  tmux(config, ["kill-session", "-t", socket(config)]);
  console.log(`Session ${socket(config)} stopped. The worktree and batch branch stay; the next start resumes them.`);
}

function watch(config: HarnessConfig): void {
  if (!sessionAlive(config)) throw new StartError(`No session ${socket(config)} running.`);
  const result = tmux(config, ["attach", "-t", socket(config)], { inherit: true });
  process.exit(result.status ?? 0);
}

function status(config: HarnessConfig): void {
  const batch = resolveBatchBranch(config, () => openPullRequestHeads(config));
  console.log(`session ${socket(config)}: ${sessionAlive(config) ? "running" : "not running"}`);
  const tip = spawnSync("git", ["rev-parse", "--verify", "--quiet", batch.branch], { encoding: "utf8" }).stdout.trim() || "not created yet";
  console.log(`branch ${batch.branch}${batch.resumed ? " (resumed, its PR is open)" : ""}: ${tip}`);
  if (existsSync(LOOP_LOG_PATH)) {
    const tail = readFileSync(LOOP_LOG_PATH, "utf8").trim().split("\n").slice(-5);
    console.log(`last loop.log lines:\n  ${tail.join("\n  ")}`);
  }
}

function usage(): never {
  console.error("usage: sandcastle-loop <start|stop|watch|status|check>");
  process.exit(2);
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (!command) usage();
  const config = loadConfig();
  switch (command) {
    case "start":
      start(config);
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
    case "check":
      syncHarnessInstall();
      for (const tool of requiredTools(config)) requireTool(tool);
      checkEnvFile();
      checkKeychain(config);
      checkMainTree(config);
      checkSandbox(config);
      console.log(
        `Preflight passed for ${config.project} (harness v${installedHarnessVersion()}, ${config.sandbox === "host" ? "host mode" : `image ${config.image}`}, socket ${socket(config)}).`,
      );
      return;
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
