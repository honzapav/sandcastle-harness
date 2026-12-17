import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { processAlive, processStartedAt, sameProcessAlive } from "./update-lock.mts";

// Helpers for the host-side steps of `start`, `stop` and the loop end:
// building the sandbox image, running the hostPreStart and hostPostStop
// commands and reporting a failed one. They are here, not in cli.mts,
// because cli.mts runs main() on import and cannot be tested.

/** Dockerfile the launcher builds the sandbox image from. */
export const DOCKERFILE_PATH = ".sandcastle/Dockerfile";
/** Lines of a failed command's output the launcher prints. */
export const OUTPUT_TAIL_LINES = 30;

export interface DockerBuildOptions {
  image: string;
  dockerfile: string;
  context: string;
  /** Owner of the worktree; the image's agent user must match it (sandcastle refuses a UID mismatch). */
  uid?: number;
  gid?: number;
  /** Rebuild every layer; the cached `npm install -g @anthropic-ai/claude-code@latest` layer would keep the old version. */
  noCache?: boolean;
}

/** `docker <args>` for building the sandbox image, same shape as sandcastle's build-image. */
export function dockerBuildArgs({
  image,
  dockerfile,
  context,
  uid,
  gid,
  noCache,
}: DockerBuildOptions): string[] {
  const buildArgs: string[] = noCache ? ["--no-cache"] : [];
  if (uid !== undefined) buildArgs.push("--build-arg", `AGENT_UID=${uid}`);
  if (gid !== undefined) buildArgs.push("--build-arg", `AGENT_GID=${gid}`);
  return ["build", "-t", image, ...buildArgs, "-f", resolve(dockerfile), resolve(context)];
}

/**
 * Environment for every host-side docker use (the image build and the
 * hostPreStart commands): DOCKER_CONFIG points at a throwaway config with no
 * credential helper. The helper Docker Desktop writes into
 * ~/.docker/config.json breaks a pull of a public image two ways: over ssh
 * the login keychain is locked and it fails with `error getting
 * credentials`; under launchd with node as the responsible process (a runner
 * that starts the loop) macOS asks for "access data from other apps" and the
 * helper blocks until someone clicks the dialog, which on a headless machine
 * is never.
 */
export function dockerBuildEnv(
  env: NodeJS.ProcessEnv,
  configDir: string,
  host?: string,
): NodeJS.ProcessEnv {
  // The throwaway config also drops the selected Docker context (Docker
  // Desktop's `desktop-linux` on a Mac without the /var/run/docker.sock
  // symlink, or a remote context), so the daemon endpoint of the active
  // context travels as DOCKER_HOST, which overrides the context. An explicit
  // DOCKER_HOST in the environment already names the daemon and stays.
  const daemon = host && !env.DOCKER_HOST ? { DOCKER_HOST: host } : {};
  return { ...env, DOCKER_CONFIG: configDir, ...daemon };
}

/** Daemon endpoint of the active Docker context, or undefined when docker cannot say. */
export function currentDockerHost(): string | undefined {
  const result = spawnSync(
    "docker",
    ["context", "inspect", "--format", '{{(index .Endpoints "docker").Host}}'],
    { encoding: "utf8" },
  );
  const host = result.status === 0 ? (result.stdout ?? "").trim() : "";
  return host === "" ? undefined : host;
}

/** The docker config directory the user's own docker would read. */
function userDockerConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.DOCKER_CONFIG || join(homedir(), ".docker");
}

/**
 * Creates that throwaway Docker config directory and returns its path. The
 * user's CLI plugins (compose, buildx) are linked in, so a command that needs
 * one still finds it; the credential helper and the CLI hooks stay out.
 */
export function createAnonymousDockerConfig(userConfigDir: string = userDockerConfigDir()): string {
  const dir = mkdtempSync(join(tmpdir(), "sandcastle-docker-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ auths: {} }), "utf8");
  const plugins = join(userConfigDir, "cli-plugins");
  if (existsSync(plugins)) symlinkSync(plugins, join(dir, "cli-plugins"));
  return dir;
}

export interface ImageState {
  /** `docker image inspect` creation time; null when the image does not exist. */
  imageCreated: Date | null;
  /** mtime of `.sandcastle/Dockerfile`. */
  dockerfileModified: Date;
  /** `claude --version` inside the image; null when it could not be read. */
  imageClaudeCode?: string | null;
  /** Latest published Claude Code (`npm view`); null when npm could not say (offline). */
  latestClaudeCode?: string | null;
}

export type ImageBuildReason = "missing" | "dockerfile-newer" | "claude-code-outdated" | null;

/**
 * Whether the image has to be (re)built before a start: it is missing, or
 * the repo's Dockerfile changed after the image was created. Docker reports
 * the creation time; the Dockerfile's mtime is the best signal git leaves on
 * a checkout (a pull that touches the file bumps it).
 */
export function imageBuildReason(state: ImageState): ImageBuildReason {
  if (state.imageCreated === null) return "missing";
  if (state.dockerfileModified.getTime() > state.imageCreated.getTime()) return "dockerfile-newer";
  if (
    state.imageClaudeCode &&
    state.latestClaudeCode &&
    compareVersions(state.imageClaudeCode, state.latestClaudeCode) < 0
  ) {
    return "claude-code-outdated";
  }
  return null;
}

/** First `x.y.z` in a `claude --version` or `npm view` line, such as `2.1.281 (Claude Code)`. */
export function parseClaudeCodeVersion(output: string): string | null {
  const m = output.match(/\d+\.\d+\.\d+/);
  return m ? m[0] : null;
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/** Parses the `{{.Created}}` output of `docker image inspect` (RFC 3339, sometimes with nanoseconds). */
export function parseImageCreated(output: string): Date | null {
  const text = output.trim();
  if (!text) return null;
  // Date.parse handles at most millisecond precision; drop the rest.
  const normalized = text.replace(/(\.\d{3})\d+/, "$1");
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

export interface CapturedCommand {
  status: number | null;
  /** Set when the command could not be started at all. */
  error?: Error;
  /** The command ran past its timeout; its whole process group was killed. */
  timedOut: boolean;
  /** The last `TAIL_BYTES` of stdout and stderr, interleaved as written. */
  output: string;
}

export interface CaptureOptions {
  env?: NodeJS.ProcessEnv;
  /** Kill the command's whole process group after this long; unset waits forever. */
  timeoutMs?: number;
  /** Time between SIGTERM and SIGKILL of a timed-out process group. */
  killGraceMs?: number;
  tailBytes?: number;
  /**
   * What SIGINT or SIGTERM to this process does to the command. True (the
   * launcher, default): the group is killed and this process dies of the
   * same signal. False: the caller owns its signals and waits for the
   * command, which runs on to its end or its timeout (the supervisor's loop
   * end, whose hostPostStop must finish however the loop was stopped).
   */
  stopOnSignal?: boolean;
}

/** Bytes of a captured command's output kept for the failure message. */
export const TAIL_BYTES = 64 * 1024;
/** Time a timed-out command's process group gets between SIGTERM and SIGKILL. */
const KILL_GRACE_MS = 5000;

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

/**
 * Runs `sh -c <command>` with stdout and stderr on a temporary file and
 * returns the tail of what it wrote. A pipe with spawnSync's maxBuffer would
 * kill a chatty command (a database reset easily prints more than 1 MiB)
 * with ENOBUFS; the file has no such limit and only its end is read back.
 *
 * The command runs in its own process group. On a timeout, or when the
 * launcher itself is told to stop, the whole group is killed: killing only
 * `sh` would leave the commands it started (`npx supabase start`, its
 * `docker pull`s) running with nobody waiting for them.
 */
export async function captureCommand(
  command: string,
  options: CaptureOptions = {},
): Promise<CapturedCommand> {
  const {
    env,
    timeoutMs,
    killGraceMs = KILL_GRACE_MS,
    tailBytes = TAIL_BYTES,
    stopOnSignal = true,
  } = options;
  const dir = mkdtempSync(join(tmpdir(), "sandcastle-prestart-"));
  const file = join(dir, "output.log");
  const fd = openSync(file, "w+");
  try {
    const { status, error, timedOut } = await runInGroup(
      command,
      fd,
      env,
      timeoutMs,
      killGraceMs,
      stopOnSignal,
    );
    const size = fstatSync(fd).size;
    const length = Math.min(size, tailBytes);
    const buffer = Buffer.alloc(length);
    if (length > 0) readSync(fd, buffer, 0, length, size - length);
    return { status, error, timedOut, output: buffer.toString("utf8") };
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}

function runInGroup(
  command: string,
  fd: number,
  env: NodeJS.ProcessEnv | undefined,
  timeoutMs: number | undefined,
  killGraceMs: number,
  stopOnSignal: boolean,
): Promise<{ status: number | null; error?: Error; timedOut: boolean }> {
  return new Promise((resolveRun) => {
    const child = spawn("sh", ["-c", command], { stdio: ["ignore", fd, fd], env, detached: true });
    let timedOut = false;
    let killed = false;
    let exited: { status: number | null; error?: Error } | undefined;
    const settle = (): void => {
      // A timed-out group is reported only once SIGKILL went out, so nothing
      // it started outlives the launcher.
      if (!exited || (timedOut && !killed)) return;
      clearTimeout(timer);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      resolveRun({ ...exited, timedOut });
    };
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            killGroup(child.pid, "SIGTERM");
            setTimeout(() => {
              killGroup(child.pid, "SIGKILL");
              killed = true;
              settle();
            }, killGraceMs);
          }, timeoutMs);
    // The launcher stopped from outside (Ctrl-C, a runner's own timeout):
    // take the group down with it, then die of the same signal.
    function onSignal(signal: NodeJS.Signals): void {
      killGroup(child.pid, "SIGKILL");
      process.kill(process.pid, signal);
    }
    if (stopOnSignal) {
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
    }
    child.once("error", (error) => {
      exited = { status: null, error };
      settle();
    });
    child.once("exit", (code) => {
      exited = { status: code };
      settle();
    });
  });
}

/** Last `maxLines` non-empty-tail lines of a command's output. */
export function tailLines(output: string, maxLines: number = OUTPUT_TAIL_LINES): string[] {
  const lines = output.split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines.slice(-maxLines);
}

// A message head followed by the tail of the command's output, or by a hint
// when the command printed nothing.
function withOutputTail(
  head: string,
  output: string,
  silentHint: string,
  maxLines: number,
): string {
  const lines = tailLines(output, maxLines);
  if (lines.length === 0) return `${head}\n  (no output; ${silentHint})`;
  return [
    head,
    `  last ${lines.length} line(s) of output:`,
    ...lines.map((line) => `  | ${line}`),
  ].join("\n");
}

/** The config key a host command came from; it names the command in every message. */
export type HostPhase = "hostPreStart" | "hostPostStop";

/** What the operator sees when a host command runs past its timeout. */
export function hostCommandTimeout(
  phase: HostPhase,
  command: string,
  timeoutSeconds: number,
  output: string,
  maxLines: number = OUTPUT_TAIL_LINES,
): string {
  const head = `${phase} command did not finish in ${timeoutSeconds} s and was killed with everything it started: ${command}`;
  return withOutputTail(
    head,
    output,
    "remove any >/dev/null from the command to see where it stopped",
    maxLines,
  );
}

/**
 * What the operator sees when a host command fails. The command's output is
 * captured, so without this the cause would be invisible.
 */
export function hostCommandFailure(
  phase: HostPhase,
  command: string,
  status: number | null,
  output: string,
  maxLines: number = OUTPUT_TAIL_LINES,
): string {
  const head = `${phase} command failed (${status === null ? "killed by a signal" : `exit ${status}`}): ${command}`;
  return withOutputTail(
    head,
    output,
    "remove any >/dev/null from the command to see why",
    maxLines,
  );
}

export function hostPreStartTimeout(
  command: string,
  timeoutSeconds: number,
  output: string,
  maxLines: number = OUTPUT_TAIL_LINES,
): string {
  return hostCommandTimeout("hostPreStart", command, timeoutSeconds, output, maxLines);
}

export function hostPreStartFailure(
  command: string,
  status: number | null,
  output: string,
  maxLines: number = OUTPUT_TAIL_LINES,
): string {
  return hostCommandFailure("hostPreStart", command, status, output, maxLines);
}

export interface HostCommandOptions {
  env?: NodeJS.ProcessEnv;
  timeoutSeconds: number;
  /** Test seam; the launcher uses the defaults. */
  killGraceMs?: number;
  log?: (line: string) => void;
  /** See CaptureOptions.stopOnSignal; the launcher's default is true. */
  stopOnSignal?: boolean;
}

export type HostPreStartOptions = HostCommandOptions;

/**
 * Runs the commands of a phase in order and stops at the first one that
 * does not succeed. Returns what the operator should see about that one, or
 * null when all of them succeeded.
 */
export async function runHostCommands(
  phase: HostPhase,
  commands: string[],
  { env, timeoutSeconds, killGraceMs, log = console.log, stopOnSignal }: HostCommandOptions,
): Promise<string | null> {
  for (const command of commands) {
    log(`${phase}: ${command}`);
    const result = await captureCommand(command, {
      env,
      timeoutMs: timeoutSeconds * 1000,
      killGraceMs,
      stopOnSignal,
    });
    if (result.timedOut) return hostCommandTimeout(phase, command, timeoutSeconds, result.output);
    if (result.error)
      return `${phase} command could not start: ${command} (${result.error.message})`;
    if (result.status !== 0)
      return hostCommandFailure(phase, command, result.status, result.output);
  }
  return null;
}

export function runHostPreStartCommands(
  commands: string[],
  options: HostPreStartOptions,
): Promise<string | null> {
  return runHostCommands("hostPreStart", commands, options);
}

/** Environment of every host command: the throwaway Docker config of the image build. */
export function hostCommandEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return dockerBuildEnv(env, createAnonymousDockerConfig(), currentDockerHost());
}

/**
 * Claim of the one hostPostStop run a loop gets. Two parties can reach the
 * end of a loop at the same time: the supervisor (its own end, or the signal
 * `stop` sends) and the `stop` command after it killed the session. The
 * first to create the file runs the commands; the file holds `running <pid>
 * <start time of that process>` while they run, then `done`, or `failed` when a command did not succeed
 * (the stack may still be up: a cleanup runs the commands again, the other
 * party of the same loop end does not). Whoever finds it running waits for it, so
 * neither `stop` nor the next `start` returns while a cleanup is still taking
 * the stack down. `start` and the supervisor forget a finished claim.
 */
export const HOST_POST_STOP_CLAIM_FILE = "host-post-stop.claim";
/**
 * The claim of run r0. A numbered run has its own in its run directory
 * (run-dir.mts) and passes its path; that directory is removed after the run,
 * and a claim never brings it back: with the directory gone nobody gets the
 * claim and nothing is marked.
 */
export const HOST_POST_STOP_CLAIM_PATH = `.sandcastle/logs/${HOST_POST_STOP_CLAIM_FILE}`;

export function resetHostPostStopClaim(
  repoRoot: string = process.cwd(),
  claimPath: string = HOST_POST_STOP_CLAIM_PATH,
): void {
  rmSync(join(repoRoot, claimPath), { force: true });
}

/** True for the first caller since the claim was reset; it then owns the run. */
export function claimHostPostStop(
  repoRoot: string = process.cwd(),
  claimPath: string = HOST_POST_STOP_CLAIM_PATH,
): boolean {
  const file = join(repoRoot, claimPath);
  // The logs directory of r0 may not exist before the first loop; a numbered
  // run's directory exists from its start until it is removed.
  if (claimPath === HOST_POST_STOP_CLAIM_PATH) mkdirSync(dirname(file), { recursive: true });
  try {
    // O_EXCL: the create and the check are one step, so two parties cannot both win.
    const fd = openSync(file, "wx");
    try {
      // With the start time: after a reboot the pid alone may be another process.
      const started = processStartedAt(process.pid);
      writeFileSync(fd, `running ${process.pid}${started ? ` ${started}` : ""}\n`);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ENOENT") return false;
    throw e;
  }
}

function markHostPostStopEnd(repoRoot: string, claimPath: string, ok: boolean): void {
  try {
    writeFileSync(join(repoRoot, claimPath), ok ? "done\n" : "failed\n");
  } catch (e) {
    // The run's directory was removed meanwhile: there is nothing to mark.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

/**
 * Where the claim stands: `none` (no claim), `done`, `failed` (the commands
 * ran and one did not succeed), `running` (its owner is alive) or `abandoned`
 * (its owner died before it finished, or the claim was caught between its
 * create and its write).
 */
export type HostPostStopState = "none" | "running" | "done" | "failed" | "abandoned";

/**
 * How long a claim without a start time (written by a harness before the
 * start time was recorded) is believed on its live pid alone. Past it the
 * pid is taken for another process's: no hostPostStop runs that long.
 */
const CLAIM_WITHOUT_START_MAX_AGE_MS = 60 * 60 * 1000;

export function hostPostStopState(
  repoRoot: string = process.cwd(),
  claimPath: string = HOST_POST_STOP_CLAIM_PATH,
  probe: { alive?: (pid: number) => boolean; startedAt?: (pid: number) => string | undefined } = {},
): HostPostStopState {
  const file = join(repoRoot, claimPath);
  let content: string;
  let writtenAt: number;
  try {
    content = readFileSync(file, "utf8").trim();
    writtenAt = statSync(file).mtimeMs;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "none";
    throw e;
  }
  if (content === "done") return "done";
  if (content === "failed") return "failed";
  // An empty file is a claim between its create and its write: running.
  if (content === "") return "running";
  const owner = /^running (\d+)(?: (.+))?$/.exec(content);
  const pid = Number(owner?.[1]);
  if (!(pid > 0)) return "abandoned";
  const started = owner?.[2];
  if (!sameProcessAlive({ pid, started }, probe.alive ?? processAlive, probe.startedAt))
    return "abandoned";
  // No start time on record: the pid decides, for a while.
  if (started === undefined && Date.now() - writtenAt > CLAIM_WITHOUT_START_MAX_AGE_MS)
    return "abandoned";
  return "running";
}

export interface WaitForHostPostStopOptions {
  repoRoot?: string;
  /** The run's claim, relative to repoRoot; default run r0's. */
  claimPath?: string;
  timeoutMs: number;
  pollMs?: number;
}

/** Waits while a hostPostStop run is under way; returns the state it ended in. */
export async function waitForHostPostStop({
  repoRoot = process.cwd(),
  claimPath = HOST_POST_STOP_CLAIM_PATH,
  timeoutMs,
  pollMs = 500,
}: WaitForHostPostStopOptions): Promise<HostPostStopState> {
  const deadline = Date.now() + timeoutMs;
  let state = hostPostStopState(repoRoot, claimPath);
  while (state === "running" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    state = hostPostStopState(repoRoot, claimPath);
  }
  return state;
}

/** Longest a whole hostPostStop run may take: every command at its limit, plus slack. */
export function hostPostStopBudgetMs(commandCount: number, timeoutSeconds: number): number {
  return commandCount * (timeoutSeconds * 1000 + KILL_GRACE_MS) + 10_000;
}

export interface HostPostStopOptions extends HostCommandOptions {
  repoRoot?: string;
  /** The run's claim, relative to repoRoot; default run r0's. */
  claimPath?: string;
  /** Gets the failure message; the loop's result does not depend on it. */
  notify?: (event: "host-post-stop-failed", message: string) => Promise<void>;
  /** How often a caller that finds the run under way checks whether it ended. */
  pollMs?: number;
  /**
   * Run the commands again when the loop's own run of them failed. A cleanup
   * sets it: the stack is still up. The parties of one loop end do not, or
   * `stop` would repeat what the supervisor just tried.
   */
  retryFailed?: boolean;
}

export interface HostPostStopResult {
  /** False when there was nothing to run or another party ran it (this caller waited for it). */
  ran: boolean;
  failure: string | null;
}

interface ClaimWait {
  log: (line: string) => void;
  notify: HostPostStopOptions["notify"];
  pollMs: number | undefined;
  retryFailed: boolean;
  timeoutSeconds: number;
}

/**
 * Gets the claim for this caller, or waits for the caller that has it.
 * Undefined: the claim is this caller's and the commands are its to run.
 * Otherwise what the caller reports without having run them.
 */
async function claimOrWait(
  commandCount: number,
  root: string,
  claim: string,
  wait: ClaimWait,
): Promise<HostPostStopResult | undefined> {
  // Set once this caller meant to run the commands itself and another got the claim first.
  let lost = false;
  for (let tries = 0; !claimHostPostStop(root, claim); tries++) {
    if (tries === 0)
      wait.log("hostPostStop: already started for this loop, waiting for it to finish.");
    const state = await waitForHostPostStop({
      repoRoot: root,
      claimPath: claim,
      timeoutMs: hostPostStopBudgetMs(commandCount, wait.timeoutSeconds),
      pollMs: wait.pollMs,
    });
    // Its owner died mid-cleanup, or its commands failed and this caller runs them again.
    const takeOver = state === "abandoned" || (state === "failed" && wait.retryFailed);
    if (!takeOver || tries >= 3) return endedWithoutClaim(state, lost, wait);
    lost = true;
    takeOverClaim(root, claim, state, wait.log);
  }
  return undefined;
}

/** What a caller reports that waited for the claim's owner and did not run the commands itself. */
async function endedWithoutClaim(
  state: HostPostStopState,
  lost: boolean,
  wait: ClaimWait,
): Promise<HostPostStopResult> {
  if (state === "running") {
    const failure =
      "hostPostStop of this loop is still running after its time limit; not waiting longer.";
    wait.log(failure);
    await wait.notify?.("host-post-stop-failed", failure);
    return { ran: false, failure };
  }
  // The caller that got the claim ahead of this one ran the commands and
  // they failed: that is not a finished cleanup.
  if (state === "failed" && lost) {
    const failure =
      "hostPostStop was run by another caller meanwhile and failed; the stack may still be up.";
    wait.log(failure);
    return { ran: false, failure };
  }
  return { ran: false, failure: null };
}

/** Frees a claim found in `state` for the next try, unless another caller took it over since. */
function takeOverClaim(
  root: string,
  claim: string,
  state: HostPostStopState,
  log: (line: string) => void,
): void {
  if (hostPostStopState(root, claim) !== state) return;
  log(
    state === "failed"
      ? "hostPostStop: the previous run failed, running it again."
      : "hostPostStop: the previous run was cut off, running it again.",
  );
  resetHostPostStopClaim(root, claim);
}

/**
 * The hostPostStop run of a loop end: the commands run once per loop (see
 * the claim), a failure is logged and notified and nothing else, since the
 * loop's outcome is decided by then.
 */
export async function runHostPostStop(
  commands: string[],
  { repoRoot, claimPath, notify, pollMs, retryFailed, ...options }: HostPostStopOptions,
): Promise<HostPostStopResult> {
  const log = options.log ?? console.log;
  if (commands.length === 0) return { ran: false, failure: null };
  const root = repoRoot ?? process.cwd();
  const claim = claimPath ?? HOST_POST_STOP_CLAIM_PATH;
  const taken = await claimOrWait(commands.length, root, claim, {
    log,
    notify,
    pollMs,
    retryFailed: retryFailed === true,
    timeoutSeconds: options.timeoutSeconds,
  });
  if (taken) return taken;
  // Anything but a clean end leaves the claim failed, a thrown error included.
  let failure: string | null = "hostPostStop did not finish";
  try {
    failure = await runHostCommands("hostPostStop", commands, { ...options, log });
  } finally {
    markHostPostStopEnd(root, claim, failure === null);
  }
  if (failure) {
    log(failure);
    await notify?.("host-post-stop-failed", failure);
  }
  return { ran: true, failure };
}
