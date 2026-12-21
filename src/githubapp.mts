import { createPrivateKey, sign } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { rememberSecret } from "./secrets.mts";

// The loop's GitHub identity is either a token from the Keychain
// (`keychain.githubToken`) or the GitHub App of the repo's world
// (`githubApp`). With the App the private key stays in the supervisor
// process; the agent and every gh call get an installation token, which
// GitHub issues for one hour. The supervisor renews it while the loop runs:
// its own gh and git calls read GH_TOKEN from process.env at each call, the
// agent's gh reads it from a gh config directory the supervisor rewrites
// (an environment variable of a running container cannot change).
//
// GitHub docs:
// - App JWT: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app
// - installation token: https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app

export interface GithubAppConfig {
  /** App slug; PRs and comments carry `<slug>[bot]`. */
  slug: string;
  appId: string;
  installationId: string;
  /** Keychain service (Linux: secret file) holding the App's private key. */
  privateKeyKeychainService: string;
  /** Other repos of the installation's owner the token also covers, by name; the loop's own is always in. */
  repositories?: string[];
}

/** Launcher-private variable the private key travels in, launcher to supervisor. */
export const GITHUB_APP_KEY_ENV = "SANDCASTLE_GITHUB_APP_KEY";

/** Where the gh config directory is mounted inside the container. */
export const SANDBOX_GH_CONFIG_DIR = "/run/sandcastle-gh";

const GITHUB_API = "https://api.github.com";
/** How often the supervisor checks the token. */
export const TOKEN_CHECK_EVERY_MS = 5 * 60_000;
/** A token with less validity left is replaced. */
const TOKEN_RENEW_BEFORE_MS = 20 * 60_000;

const PEM_RE = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/;

function pemFromHex(raw: string): string | undefined {
  if (!/^(?:[0-9a-f]{2})+$/i.test(raw)) return undefined;
  const text = Buffer.from(raw, "hex").toString("utf8");
  return PEM_RE.test(text) ? text : undefined;
}

function pemFromBase64(raw: string): string | undefined {
  const text = Buffer.from(raw, "base64").toString("utf8");
  return PEM_RE.test(text) ? text : undefined;
}

/**
 * The key as PEM. The Keychain holds it in one line: a PEM with its line
 * breaks dropped (a form field drops them), base64 of the PEM, or hex, which
 * `security find-generic-password -w` prints for a value with line breaks.
 */
export function normalizePrivateKey(raw: string): string {
  const value = raw.trim();
  const text = PEM_RE.test(value) ? value : (pemFromHex(value) ?? pemFromBase64(value));
  const match = text?.match(PEM_RE);
  if (!match)
    throw new Error("the GitHub App private key is not a PEM key (nor base64 or hex of one)");
  const lines = match[2].replace(/\s+/g, "").match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${match[1]}-----\n${lines.join("\n")}\n-----END ${match[1]}-----\n`;
}

const base64url = (value: unknown): string =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

/** RS256 JWT of the App: issued a minute back for clock drift, under GitHub's 10-minute cap. */
export function appJwt(appId: string, privateKeyPem: string, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000) - 60;
  const data = `${base64url({ alg: "RS256", typ: "JWT" })}.${base64url({ iat, exp: iat + 9 * 60, iss: appId })}`;
  const signature = sign("sha256", Buffer.from(data), createPrivateKey(privateKeyPem));
  return `${data}.${signature.toString("base64url")}`;
}

export interface InstallationToken {
  token: string;
  expiresAtMs: number;
}

export interface TokenDeps {
  fetch?: typeof fetch;
  now?: () => number;
  apiBase?: string;
  log?: (line: string) => void;
}

/**
 * What the loop's token may do, whatever the App may: push the batch branch,
 * write issues and PRs, read the checks, commit statuses and workflow runs of
 * a PR (`gh pr checks`, the batch summary). Each token is asked for with
 * these by name: the agent holds it, and an App with `actions: write` would
 * otherwise let it start any workflow of the repo, deploys included.
 */
export const TOKEN_PERMISSIONS: Readonly<Record<string, "read" | "write">> = {
  contents: "write",
  issues: "write",
  pull_requests: "write",
  actions: "read",
  checks: "read",
  statuses: "read",
  metadata: "read",
};

/** A token GitHub issued with a permission no agent may hold; it was revoked. */
export class ForbiddenTokenError extends Error {}

type Permissions = Record<string, unknown>;

/** The permission no agent may hold that a token carries, as `name: level`. */
function forbiddenPermission(permissions: Permissions): string | undefined {
  const { actions, workflows } = permissions;
  if (workflows !== undefined) return `workflows: ${String(workflows)}`;
  if (actions !== undefined && actions !== "read") return `actions: ${String(actions)}`;
  return undefined;
}

/** What the loop asks for, cut down to what the App has; never more than either. */
function grantedOf(granted: Permissions): Record<string, string> {
  const cut: Record<string, string> = {};
  for (const [name, wanted] of Object.entries(TOKEN_PERMISSIONS)) {
    const has = granted[name];
    if (typeof has === "string") cut[name] = has === "read" ? "read" : wanted;
  }
  return cut;
}

async function errorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    return String(JSON.parse(text)?.message ?? "").slice(0, 200);
  } catch {
    return text.slice(0, 200);
  }
}

// The token lands in a YAML file and in process.env; GitHub's tokens are
// within this set, anything else is refused rather than written.
const TOKEN_RE = /^[A-Za-z0-9_.-]+$/;

const appHeaders = (app: GithubAppConfig, privateKeyPem: string, nowMs: number) => ({
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
  "user-agent": "sandcastle-harness",
  authorization: `Bearer ${appJwt(app.appId, privateKeyPem, nowMs)}`,
});

/**
 * GitHub refuses the whole request (422) when the App lacks one of the
 * permissions. The smaller set to ask for then, or undefined when the App's
 * permissions cannot be read or do not explain the refusal.
 */
async function smallerSet(
  app: GithubAppConfig,
  privateKeyPem: string,
  deps: TokenDeps,
): Promise<Record<string, string> | undefined> {
  const res = await (deps.fetch ?? fetch)(
    `${deps.apiBase ?? GITHUB_API}/app/installations/${app.installationId}`,
    { method: "GET", headers: appHeaders(app, privateKeyPem, (deps.now ?? Date.now)()) },
  );
  if (!res.ok) return undefined;
  const body = (await res.json().catch(() => ({}))) as { permissions?: Permissions };
  const cut = grantedOf(body.permissions ?? {});
  const missing = Object.entries(TOKEN_PERMISSIONS)
    .filter(([name, level]) => cut[name] !== level)
    .map(([name, level]) => `${name}: ${level}`);
  if (Object.keys(cut).length === 0 || missing.length === 0) return undefined;
  deps.log?.(
    `GitHub: App ${app.slug} does not grant ${missing.join(", ")}; the loop's token goes without.`,
  );
  return cut;
}

/** A token with a permission no agent may hold is revoked and never used. */
async function refuseForbidden(
  app: GithubAppConfig,
  token: string,
  permissions: Permissions,
  deps: TokenDeps,
): Promise<void> {
  const forbidden = forbiddenPermission(permissions);
  if (!forbidden) return;
  rememberSecret(token);
  await revokeInstallationToken(token, deps);
  throw new ForbiddenTokenError(
    `the token GitHub issued for App ${app.slug} carries ${forbidden}, which no agent may hold; it was thrown away`,
  );
}

export async function issueInstallationToken(
  app: GithubAppConfig,
  privateKeyPem: string,
  deps: TokenDeps = {},
  repositories?: string[],
): Promise<InstallationToken> {
  const now = deps.now ?? Date.now;
  const url = `${deps.apiBase ?? GITHUB_API}/app/installations/${app.installationId}/access_tokens`;
  // Without the list of repos GitHub issues a token for every repo of the
  // installation, without the permissions one with all the App has.
  const ask = (permissions: Readonly<Record<string, string>>): Promise<Response> =>
    (deps.fetch ?? fetch)(url, {
      method: "POST",
      headers: { ...appHeaders(app, privateKeyPem, now()), "content-type": "application/json" },
      body: JSON.stringify({ ...(repositories ? { repositories } : {}), permissions }),
    });
  const refusal = async (res: Response): Promise<Error> =>
    new Error(
      `GitHub issued no token for App ${app.slug}: HTTP ${res.status} ${await errorMessage(res)}`.trim(),
    );
  let res = await ask(TOKEN_PERMISSIONS);
  if (res.status === 422) {
    const smaller = await smallerSet(app, privateKeyPem, deps);
    if (!smaller) throw await refusal(res);
    res = await ask(smaller);
  }
  if (!res.ok) throw await refusal(res);
  const body = (await res.json()) as {
    token?: unknown;
    expires_at?: unknown;
    permissions?: Permissions;
  };
  const token = typeof body.token === "string" ? body.token : "";
  if (!TOKEN_RE.test(token))
    throw new Error(`GitHub issued no token for App ${app.slug}: the response has no usable token`);
  await refuseForbidden(app, token, body.permissions ?? {}, deps);
  return { token, expiresAtMs: Date.parse(String(body.expires_at)) || now() + 3_600_000 };
}

const REVOKE_TIMEOUT_MS = 5_000;

/** Revokes an installation token; true when GitHub confirmed it. Never throws. */
export async function revokeInstallationToken(
  token: string,
  deps: TokenDeps = {},
): Promise<boolean> {
  try {
    const res = await (deps.fetch ?? fetch)(`${deps.apiBase ?? GITHUB_API}/installation/token`, {
      method: "DELETE",
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "sandcastle-harness",
        authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });
    return res.status === 204;
  } catch {
    return false;
  }
}

/**
 * gh's config for one token. `version: "1"` marks the config as migrated, so
 * gh never rewrites it (the container mounts it read-only). The user is
 * `x-access-token`, the username git sends with an installation token.
 */
export function ghConfigFiles(token: string): Record<"config.yml" | "hosts.yml", string> {
  if (!TOKEN_RE.test(token))
    throw new Error("refusing to write a token with unexpected characters");
  return {
    "config.yml": 'version: "1"\n',
    "hosts.yml": [
      "github.com:",
      "    users:",
      "        x-access-token:",
      `            oauth_token: ${token}`,
      "    git_protocol: https",
      `    oauth_token: ${token}`,
      "    user: x-access-token",
      "",
    ].join("\n"),
  };
}

/** Each file is written aside and renamed in, so a reader never sees half a token. */
export function writeGhConfig(dir: string, token: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [name, content] of Object.entries(ghConfigFiles(token))) {
    const tmp = join(dir, `.${name}.tmp`);
    writeFileSync(tmp, content, { mode: 0o600 });
    renameSync(tmp, join(dir, name));
  }
}

/** Host directory of the loop's gh config; under the home, which Docker Desktop shares. */
export function ghConfigDir(project: string, home: string = homedir()): string {
  return join(home, ".cache", "sandcastle", "github-app", project);
}

/** What the agent's sandbox gets for GitHub. */
export interface GithubAuth {
  /** Merged last into the agent environment. */
  agentEnv: Record<string, string>;
  /** Docker bind mounts (the gh config directory, read-only). */
  mounts: { hostPath: string; sandboxPath: string; readonly: boolean }[];
  /** Ends the renewal and deletes the token files. */
  stop: () => void;
  /** Revokes the App's current token at GitHub, so a copy of it ends with the loop; absent with a Keychain token. */
  revoke?: () => Promise<void>;
}

export interface GithubAuthOptions extends TokenDeps {
  /** The supervisor's environment: the key is taken out of it, GH_TOKEN put in. */
  env?: NodeJS.ProcessEnv;
  /** `owner/name` of the loop's repo, from origin's url: the App's token is issued for it only. */
  repository?: string;
  /** gh config directory on the host; default ghConfigDir(project). */
  dir?: string;
  log: (line: string) => void;
  /** Calls `fn` every `ms` until the returned function is called; production uses an unref'd setInterval. */
  every?: (ms: number, fn: () => void) => () => void;
  /**
   * A renewal brought a token no agent may hold: it was revoked, the current
   * one runs out within 20 minutes and is not renewed again.
   */
  onRefused?: (message: string) => void;
}

interface AuthConfig {
  project: string;
  sandbox: "docker" | "host";
  githubApp?: GithubAppConfig;
}

const unrefEvery = (ms: number, fn: () => void): (() => void) => {
  const timer = setInterval(fn, ms);
  timer.unref();
  return () => clearInterval(timer);
};

function patAuth(env: NodeJS.ProcessEnv): GithubAuth {
  const token = env.GH_TOKEN;
  if (!token)
    throw new Error(
      "GH_TOKEN is not set; the launcher reads it from the Keychain inside the tmux command",
    );
  return { agentEnv: { GH_TOKEN: token }, mounts: [], stop: () => {} };
}

function takeKey(env: NodeJS.ProcessEnv, app: GithubAppConfig): string {
  const raw = env[GITHUB_APP_KEY_ENV];
  // Out of the environment before anything else runs: every child process
  // of the supervisor (gh, git, hooks, the host-mode agent) inherits it.
  delete env[GITHUB_APP_KEY_ENV];
  if (!raw)
    throw new Error(
      `${GITHUB_APP_KEY_ENV} is not set; the launcher reads the private key of App ${app.slug} from ${app.privateKeyKeychainService} inside the tmux command`,
    );
  const key = normalizePrivateKey(raw);
  // No agent gets the key, but an error text of the signing may quote it.
  rememberSecret(raw);
  rememberSecret(key);
  return key;
}

/**
 * GH_TOKEN for the supervisor's gh and git, the gh config the agent reads,
 * and the renewal of both. With the App off, the token from the Keychain as
 * before.
 */
export async function startGithubAuth(
  config: AuthConfig,
  options: GithubAuthOptions,
): Promise<GithubAuth> {
  const env = options.env ?? process.env;
  const app = config.githubApp;
  if (!app) return patAuth(env);
  const key = takeKey(env, app);
  const now = options.now ?? Date.now;
  const dir = options.dir ?? ghConfigDir(config.project);
  const own = options.repository?.split("/")[1];
  if (!own)
    throw new Error(
      `origin is not a GitHub repo, so the token of App ${app.slug} cannot be limited to it`,
    );
  const repositories = [...new Set([own, ...(app.repositories ?? [])])];
  let current = await issueInstallationToken(app, key, options, repositories);
  const apply = (): void => {
    writeGhConfig(dir, current.token);
    env.GH_TOKEN = current.token;
    // A renewed token leaves the one before valid until it expires, and the
    // agent may still print it: every token issued stays redacted.
    rememberSecret(current.token);
  };
  apply();
  options.log(
    `GitHub: installation token of App ${app.slug} (installation ${app.installationId}) for ${repositories.join(", ")}, renewed while the loop runs.`,
  );
  let renewing = false;
  let refused = false;
  const renew = async (): Promise<void> => {
    if (renewing || refused || current.expiresAtMs - now() > TOKEN_RENEW_BEFORE_MS) return;
    renewing = true;
    try {
      current = await issueInstallationToken(app, key, options, repositories);
      apply();
      options.log(`GitHub: token of App ${app.slug} renewed.`);
    } catch (e) {
      options.log(`GitHub: renewing the token of App ${app.slug} failed: ${(e as Error).message}`);
      if (e instanceof ForbiddenTokenError) {
        refused = true;
        options.onRefused?.(e.message);
      }
    } finally {
      renewing = false;
    }
  };
  const stopRenewal = (options.every ?? unrefEvery)(TOKEN_CHECK_EVERY_MS, () => void renew());
  const inContainer = config.sandbox !== "host";
  return {
    agentEnv: {
      // Empty, not absent: a host-mode agent inherits the supervisor's
      // environment, and gh prefers GH_TOKEN over its config.
      GH_TOKEN: "",
      GH_CONFIG_DIR: inContainer ? SANDBOX_GH_CONFIG_DIR : dir,
      GH_NO_UPDATE_NOTIFIER: "1",
    },
    mounts: inContainer
      ? [{ hostPath: dir, sandboxPath: SANDBOX_GH_CONFIG_DIR, readonly: true }]
      : [],
    stop: () => {
      stopRenewal();
      rmSync(dir, { recursive: true, force: true });
    },
    revoke: async () => {
      if (!(await revokeInstallationToken(current.token, options)))
        options.log(
          `GitHub: the token of App ${app.slug} could not be revoked; it expires within the hour.`,
        );
    },
  };
}
