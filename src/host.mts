import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Pure helpers for the host-side steps of `start`/`check`: building the
// sandbox image and reporting a failed hostPreStart command. They are here,
// not in cli.mts, because cli.mts runs main() on import and cannot be tested.

/** Dockerfile the launcher builds the sandbox image from. */
export const DOCKERFILE_PATH = ".sandcastle/Dockerfile";
/** Build context: the .sandcastle directory, as `sandcastle docker build-image` uses it. */
export const DOCKER_CONTEXT_PATH = ".sandcastle";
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
export function dockerBuildArgs({ image, dockerfile, context, uid, gid, noCache }: DockerBuildOptions): string[] {
  const buildArgs: string[] = noCache ? ["--no-cache"] : [];
  if (uid !== undefined) buildArgs.push("--build-arg", `AGENT_UID=${uid}`);
  if (gid !== undefined) buildArgs.push("--build-arg", `AGENT_GID=${gid}`);
  return ["build", "-t", image, ...buildArgs, "-f", resolve(dockerfile), resolve(context)];
}

/**
 * Environment for the build: DOCKER_CONFIG points at a throwaway config with
 * no credential helper. Over ssh the login keychain is locked, and the
 * helper Docker Desktop writes into ~/.docker/config.json then fails the
 * build with `error getting credentials` although the base image is public
 * and needs no login.
 */
export function dockerBuildEnv(env: NodeJS.ProcessEnv, configDir: string, host?: string): NodeJS.ProcessEnv {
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
  const result = spawnSync("docker", ["context", "inspect", "--format", '{{(index .Endpoints "docker").Host}}'], { encoding: "utf8" });
  const host = result.status === 0 ? (result.stdout ?? "").trim() : "";
  return host === "" ? undefined : host;
}

/** Creates that throwaway Docker config directory and returns its path. */
export function createAnonymousDockerConfig(): string {
  const dir = mkdtempSync(join(tmpdir(), "sandcastle-docker-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ auths: {} }), "utf8");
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
  if (state.imageClaudeCode && state.latestClaudeCode && compareVersions(state.imageClaudeCode, state.latestClaudeCode) < 0) {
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
  /** The last `TAIL_BYTES` of stdout and stderr, interleaved as written. */
  output: string;
}

/** Bytes of a captured command's output kept for the failure message. */
export const TAIL_BYTES = 64 * 1024;

/**
 * Runs `sh -c <command>` with stdout and stderr on a temporary file and
 * returns the tail of what it wrote. A pipe with spawnSync's maxBuffer would
 * kill a chatty command (a database reset easily prints more than 1 MiB)
 * with ENOBUFS; the file has no such limit and only its end is read back.
 */
export function captureCommand(command: string, tailBytes: number = TAIL_BYTES): CapturedCommand {
  const dir = mkdtempSync(join(tmpdir(), "sandcastle-prestart-"));
  const file = join(dir, "output.log");
  const fd = openSync(file, "w+");
  try {
    const result = spawnSync("sh", ["-c", command], { stdio: ["ignore", fd, fd] });
    const size = fstatSync(fd).size;
    const length = Math.min(size, tailBytes);
    const buffer = Buffer.alloc(length);
    if (length > 0) readSync(fd, buffer, 0, length, size - length);
    return { status: result.status, error: result.error, output: buffer.toString("utf8") };
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Last `maxLines` non-empty-tail lines of a command's output. */
export function tailLines(output: string, maxLines: number = OUTPUT_TAIL_LINES): string[] {
  const lines = output.split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines.slice(-maxLines);
}

/**
 * What the operator sees when a hostPreStart command fails. The command's
 * output is captured, so without this the cause would be invisible.
 */
export function hostPreStartFailure(command: string, status: number | null, output: string, maxLines: number = OUTPUT_TAIL_LINES): string {
  const head = `hostPreStart command failed (${status === null ? "killed by a signal" : `exit ${status}`}): ${command}`;
  const lines = tailLines(output, maxLines);
  if (lines.length === 0) return `${head}\n  (no output; remove any >/dev/null from the command to see why)`;
  return [head, `  last ${lines.length} line(s) of output:`, ...lines.map((line) => `  | ${line}`)].join("\n");
}
