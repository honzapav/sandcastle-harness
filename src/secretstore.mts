import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Where the loop's secrets live, per platform. macOS: the login Keychain,
// one generic password per service name. Linux: one file per service name in
// $XDG_CONFIG_HOME/sandcastle/secrets (default ~/.config/sandcastle/secrets),
// directory 0700, file 0600. The service names in config.json (keychain.*)
// are the same on both, so one config serves every machine.

export type SecretPlatform = "darwin" | "linux";

export function secretPlatform(platform: NodeJS.Platform = process.platform): SecretPlatform {
  return platform === "linux" ? "linux" : "darwin";
}

const SERVICE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function assertService(service: string): void {
  // The name lands in a shell command and, on Linux, in a file path.
  if (!SERVICE_RE.test(service)) {
    throw new Error(`Secret name '${service}' must match ${SERVICE_RE.source}`);
  }
}

/** The directory of the Linux secret files, as a shell expression. */
const LINUX_DIR_SHELL = '"${XDG_CONFIG_HOME:-$HOME/.config}/sandcastle/secrets';

export function linuxSecretsDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
  return join(base, "sandcastle", "secrets");
}

/**
 * Shell expression that prints the secret (used inside `"$(...)"`). Missing
 * or unreadable prints nothing, which the guards in the tmux command treat
 * as a failed read.
 */
export function secretReadShell(
  service: string,
  platform: SecretPlatform = secretPlatform(),
): string {
  assertService(service);
  if (platform === "linux") return `cat ${LINUX_DIR_SHELL}/${service}" 2>/dev/null`;
  return `security find-generic-password -s '${service}' -w`;
}

/** The secret's value, or undefined when it is missing, empty or unreadable. */
export function secretValue(
  service: string,
  platform: SecretPlatform = secretPlatform(),
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  assertService(service);
  let value = "";
  if (platform === "linux") {
    try {
      value = readFileSync(join(linuxSecretsDir(env), service), "utf8");
    } catch {
      return undefined;
    }
  } else {
    const result = spawnSync("security", ["find-generic-password", "-s", service, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.status !== 0) return undefined;
    value = result.stdout ?? "";
  }
  value = value.trim();
  return value !== "" ? value : undefined;
}

/** How to add a missing secret, for the start error. */
export function secretAddHint(
  service: string,
  platform: SecretPlatform = secretPlatform(),
): string {
  if (platform === "linux") {
    return (
      `  install -d -m 700 ${LINUX_DIR_SHELL}"\n` +
      `  (umask 077; read -rs v && printf %s "$v" > ${LINUX_DIR_SHELL}/${service}")`
    );
  }
  return `  security add-generic-password -U -s ${service} -a "$USER" -w`;
}

/** How the loop's session keeps the machine awake (loopCommand in launch.mts). */
export interface KeepAwake {
  /** Shell lines that run before the supervisor. */
  setup: string[];
  /** Command prefix of the supervisor. */
  prefix: string;
}

/**
 * Keeps the machine awake while the loop runs: caffeinate on macOS,
 * systemd-inhibit on Linux. A server may deny the inhibitor to a user without
 * a desktop session ("Failed to inhibit: Access denied"), and systemd-inhibit
 * then never runs its command. So the session tries it first, and when it is
 * denied the loop runs without it. The command sits in the positional
 * parameters: empty ones leave no word behind.
 */
export function keepAwake(logPath: string, platform: SecretPlatform = secretPlatform()): KeepAwake {
  if (platform !== "linux") return { setup: [], prefix: "caffeinate -is" };
  return {
    setup: [
      `set -- systemd-inhibit --what=idle:sleep --who=sandcastle-loop --why='loop running'`,
      `if ! "$@" true; then`,
      `  echo 'systemd-inhibit is not allowed here; the loop runs without keeping the machine awake' | tee -a ${logPath} >&2`,
      `  set --`,
      `fi`,
    ],
    prefix: `"$@"`,
  };
}

/** Platform tools the launcher needs on PATH besides tmux, git and gh. */
export function platformTools(platform: SecretPlatform = secretPlatform()): string[] {
  return platform === "linux" ? ["systemd-inhibit"] : ["caffeinate", "security"];
}
