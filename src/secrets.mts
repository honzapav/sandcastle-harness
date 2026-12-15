import type { HarnessConfig } from "./config.mts";
import { type SecretPlatform, secretPlatform, secretReadShell } from "./secretstore.mts";

// Extra secrets for the agent. A repo whose tests need a credential beyond
// the two tokens (a database token, an API key) names it under
// `keychain.sandboxSecrets` as ENV_NAME -> Keychain service. The launcher
// reads every entry inside the tmux command, exactly like the tokens, and
// exports it under a launcher-private name; the supervisor moves it into the
// agent environment under ENV_NAME. The value is never in config.json, argv
// or the log.
//
// Secrets of the notify command (`keychain.notifySecrets`, e.g. the ntfy
// topic, which lets anyone who knows it read and post) travel the same way
// under a prefix of their own and reach the notify command's environment
// only, never the agent's.

/** Prefix of the environment variables the launcher hands the secrets over in. */
export const SECRET_ENV_PREFIX = "SANDCASTLE_SECRET_";

/** Prefix of the environment variables the launcher hands the notify secrets over in. */
const NOTIFY_SECRET_ENV_PREFIX = "SANDCASTLE_NOTIFY_SECRET_";

/** Environment names the harness sets itself; a secret must not shadow them. */
export const RESERVED_SECRET_NAMES = ["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN"];

/** The config field a set of secrets comes from; it decides the prefix they travel under. */
export type SecretKind = "sandboxSecrets" | "notifySecrets";

const PREFIX: Record<SecretKind, string> = {
  sandboxSecrets: SECRET_ENV_PREFIX,
  notifySecrets: NOTIFY_SECRET_ENV_PREFIX,
};

export function secretEnvName(name: string, kind: SecretKind = "sandboxSecrets"): string {
  return `${PREFIX[kind]}${name}`;
}

/** Shell lines for the tmux command: one Keychain read per entry. */
export function secretExportLines(
  secrets: Record<string, string>,
  kind: SecretKind = "sandboxSecrets",
  platform: SecretPlatform = secretPlatform(),
): string[] {
  return Object.entries(secrets).map(
    ([name, service]) =>
      `export ${secretEnvName(name, kind)}="$(${secretReadShell(service, platform)})"`,
  );
}

/**
 * Shell condition that is true when any entry came back empty, and the
 * message naming the entry: an empty secret fails `start` the way an empty
 * token does, instead of reaching the agent or the notify command as "".
 */
export function secretGuardLines(
  secrets: Record<string, string>,
  logPath: string,
  kind: SecretKind = "sandboxSecrets",
): string[] {
  return Object.entries(secrets).flatMap(([name, service]) => [
    `if [ -z "$${secretEnvName(name, kind)}" ]; then`,
    `  echo 'Keychain read failed inside the tmux session for ${kind}.${name} (${service}); unlock the login keychain and rerun sandcastle-loop start' | tee -a ${logPath} >&2`,
    `  exit 1`,
    `fi`,
  ]);
}

function secretEnv(
  secrets: Record<string, string>,
  kind: SecretKind,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, service] of Object.entries(secrets)) {
    const value = env[secretEnvName(name, kind)];
    if (!value) {
      throw new Error(
        `${kind}.${name} (Keychain ${service}) is empty; the launcher reads it from the Keychain inside the tmux command`,
      );
    }
    out[name] = value;
  }
  return out;
}

/**
 * The agent's share of the environment: ENV_NAME -> value, read from the
 * launcher-private variables. An empty or missing one is an error naming
 * the entry, so a test that needs the credential cannot run without it
 * and fail with a puzzle instead.
 */
export function secretEnvForAgent(
  config: HarnessConfig,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return secretEnv(config.keychain.sandboxSecrets, "sandboxSecrets", env);
}

/**
 * The notify command's share: ENV_NAME -> value, like secretEnvForAgent.
 * The launcher-private variables are removed from `env`, so an agent that
 * inherits the process environment (host mode) never sees them.
 */
export function takeNotifySecrets(
  config: HarnessConfig,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out = secretEnv(config.keychain.notifySecrets, "notifySecrets", env);
  for (const name of Object.keys(out)) delete env[secretEnvName(name, "notifySecrets")];
  for (const value of Object.values(out)) rememberSecret(value);
  return out;
}

// Sandcastle passes the agent's environment to `docker run` as arguments, so
// a failed docker command can quote a secret in its error text. What the
// supervisor logs, notifies or records of an error goes through redact().
const remembered = new Set<string>();
const MIN_REDACTED_LENGTH = 8;

/** Marks a value as secret for redact(); short values are skipped, they would match ordinary text. */
export function rememberSecret(value: string | undefined): void {
  if (value && value.length >= MIN_REDACTED_LENGTH) remembered.add(value);
}

function percentDecoded(text: string): string | undefined {
  try {
    const decoded = decodeURIComponent(text);
    return decoded === text ? undefined : decoded;
  } catch {
    return undefined;
  }
}

// Between the scheme and its credential: a space, or how an OTLP header
// value writes one (`Basic%20abc`, `Basic+abc`).
const SCHEME_RE = /^(?:Basic|Bearer)(?:\s|%20|\+)+(\S+)$/i;

/**
 * Marks a header line as secret (`Authorization=Basic abc`, several joined by
 * commas, or `Authorization: Bearer abc`): the whole line, each header's
 * value and the credential after its scheme, so a quote of only a part of the
 * line is redacted too. OTLP header values are percent-encoded
 * (`Authorization=Basic%20abc%3D%3D`), so each of these is remembered as
 * written and decoded.
 */
export function rememberHeader(header: string | undefined): void {
  if (!header) return;
  const both = (text: string | undefined): void => {
    if (!text) return;
    rememberSecret(text);
    rememberSecret(percentDecoded(text));
  };
  both(header);
  for (const part of header.split(",")) {
    const value = /^[^=:]*[=:]\s*(.+)$/.exec(part.trim())?.[1]?.trim();
    if (!value) continue;
    both(value);
    both(SCHEME_RE.exec(value)?.[1]);
    both(SCHEME_RE.exec(percentDecoded(value) ?? "")?.[1]);
  }
}

/** `text` with every remembered secret, and `extra` ones, replaced by `[redacted]`. */
export function redact(text: string, extra: (string | undefined)[] = []): string {
  let out = text;
  for (const value of [...remembered, ...extra])
    if (value && value.length >= MIN_REDACTED_LENGTH) out = out.split(value).join("[redacted]");
  return out;
}
