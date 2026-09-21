import type { HarnessConfig } from "./config.mts";

// Extra secrets for the agent. A repo whose tests need a credential beyond
// the two tokens (a database token, an API key) names it under
// `keychain.sandboxSecrets` as ENV_NAME -> Keychain service. The launcher
// reads every entry inside the tmux command, exactly like the tokens, and
// exports it under a launcher-private name; the supervisor moves it into the
// agent environment under ENV_NAME. The value is never in config.json, argv
// or the log.

/** Prefix of the environment variables the launcher hands the secrets over in. */
export const SECRET_ENV_PREFIX = "SANDCASTLE_SECRET_";

/** Environment names the harness sets itself; a secret must not shadow them. */
export const RESERVED_SECRET_NAMES = ["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN"];

export function secretEnvName(name: string): string {
  return `${SECRET_ENV_PREFIX}${name}`;
}

/** Shell lines for the tmux command: one Keychain read per entry. */
export function secretExportLines(secrets: Record<string, string>): string[] {
  return Object.entries(secrets).map(([name, service]) => `export ${secretEnvName(name)}="$(security find-generic-password -s '${service}' -w)"`);
}

/**
 * Shell condition that is true when any entry came back empty, and the
 * message naming the entry: an empty secret fails `start` the way an empty
 * token does, instead of reaching the agent as "".
 */
export function secretGuardLines(secrets: Record<string, string>, logPath: string): string[] {
  return Object.entries(secrets).flatMap(([name, service]) => [
    `if [ -z "$${secretEnvName(name)}" ]; then`,
    `  echo 'Keychain read failed inside the tmux session for sandboxSecrets.${name} (${service}); unlock the login keychain and rerun sandcastle-loop start' | tee -a ${logPath} >&2`,
    `  exit 1`,
    `fi`,
  ]);
}

/**
 * The agent's share of the environment: ENV_NAME -> value, read from the
 * launcher-private variables. An empty or missing one is an error naming
 * the entry, so a test that needs the credential cannot run without it
 * and fail with a puzzle instead.
 */
export function secretEnvForAgent(config: HarnessConfig, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, service] of Object.entries(config.keychain.sandboxSecrets)) {
    const value = env[secretEnvName(name)];
    if (!value) {
      throw new Error(`sandboxSecrets.${name} (Keychain ${service}) is empty; the launcher reads it from the Keychain inside the tmux command`);
    }
    out[name] = value;
  }
  return out;
}
