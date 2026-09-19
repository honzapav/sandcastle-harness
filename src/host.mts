import { mkdtempSync, writeFileSync } from "node:fs";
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
}

/** `docker <args>` for building the sandbox image, same shape as sandcastle's build-image. */
export function dockerBuildArgs({ image, dockerfile, context, uid, gid }: DockerBuildOptions): string[] {
  const buildArgs: string[] = [];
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
export function dockerBuildEnv(env: NodeJS.ProcessEnv, configDir: string): NodeJS.ProcessEnv {
  return { ...env, DOCKER_CONFIG: configDir };
}

/** Creates that throwaway Docker config directory and returns its path. */
export function createAnonymousDockerConfig(): string {
  const dir = mkdtempSync(join(tmpdir(), "sandcastle-docker-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ auths: {} }), "utf8");
  return dir;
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
