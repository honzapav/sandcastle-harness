import { createHmac } from "node:crypto";
import type { HarnessConfig } from "./config.mts";
import type { NotifyEvent } from "./notify.mts";
import { rememberSecret } from "./secrets.mts";
import { type SecretPlatform, secretPlatform, secretReadShell } from "./secretstore.mts";

// Loop events as signed JSON POSTs, the second target next to the notify
// command. A service that mirrors loops (asana-github-sync, `POST
// /hooks/loop`) gets every lifecycle event plus a heartbeat every 10
// minutes, so it can tell a running loop from a lost one. The body is the
// harness event plus the fields that service reads; the signature is
// `sha256=<hex HMAC-SHA256 of the raw body>` in `X-Sandcastle-Signature`,
// under a secret from the Keychain. Like notify, a failing or hanging
// webhook never delays or fails the loop: a post always resolves, and a
// failure is a log line.

export interface WebhookConfig {
  /** Where each event is POSTed, e.g. https://gh-sync.tempo.ooo/hooks/loop. */
  url: string;
  /** Keychain service holding the HMAC secret. */
  secretKeychainService: string;
}

/** Environment variable the launcher puts the Keychain secret in. */
export const WEBHOOK_SECRET_ENV = "SANDCASTLE_WEBHOOK_SECRET";
/** Environment variable a launcher of the loop sets to tag the run (an Asana task GID). */
export const RUN_TAG_ENV = "SANDCASTLE_RUN_TAG";
const HEARTBEAT_INTERVAL_MS = 10 * 60_000;
const DEFAULT_TIMEOUT_MS = 5_000;

export type LoopEvent = NotifyEvent | "heartbeat";

/** The receiver's name for a harness event: it knows `stop`, not `stopped`. */
export function loopEventType(event: LoopEvent): string {
  return event === "stopped" ? "stop" : event;
}

export function webhookSignature(raw: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
}

/** What stays the same for every event of one loop. */
export interface LoopEventContext {
  project: string;
  /** owner/name on GitHub. */
  repo: string;
  machine: string;
  branch: string;
  /** SANDCASTLE_RUN_TAG, "" when unset. */
  runTag: string;
}

/** What the loop knows at the moment of the event; unknown parts are left out. */
export interface LoopEventState {
  prUrl?: string;
  /** Issues closed by this loop, `done/total` when the total is known. */
  progress?: string;
  costUsd?: number;
  /** The batch plan as last made: the themes in the order they are taken. */
  plan?: string;
  /** Why the plan has that order. */
  planReason?: string;
  /**
   * Open PRs the loop's remaining themes wait for the merge of: set from the
   * event that says the loop ends on them (`needs-human`) on.
   */
  waitingPrs?: number[];
}

export interface LoopEventInput {
  event: LoopEvent;
  message: string;
  /** `N/M`, as SANDCASTLE_RUN. */
  run: string;
  /** batch-summary only: the batch ended with the backlog done. */
  ok?: boolean;
  /**
   * batch-summary only: why the batch ended without work from this start (an
   * empty draft that was closed, no new commit, a failed push) and what
   * happened to its issues.
   */
  reason?: string;
  /** batch-summary only: issues that got labels.blocked at this batch end. */
  blocked?: number[];
  /** batch-summary only: issues that should have got it and gh refused; the theme is not blocked. */
  blockFailed?: number[];
}

export function loopEventBody(
  input: LoopEventInput,
  ctx: LoopEventContext,
  state: LoopEventState,
  at: Date,
): Record<string, unknown> {
  return {
    typ: loopEventType(input.event),
    udalost: input.event,
    zprava: input.message,
    beh: input.run,
    projekt: ctx.project,
    repo: ctx.repo,
    stroj: ctx.machine,
    vetev: ctx.branch,
    ...(state.prUrl ? { pr_url: state.prUrl } : {}),
    znacka_behu: ctx.runTag,
    ...(state.progress === undefined ? {} : { postup: state.progress }),
    ...(state.costUsd === undefined ? {} : { cena_usd: state.costUsd }),
    ...(state.plan === undefined ? {} : { plan: state.plan }),
    ...(state.planReason === undefined ? {} : { plan_duvod: state.planReason }),
    ...(state.waitingPrs === undefined ? {} : { ceka_na_pr: state.waitingPrs }),
    ...(input.ok === undefined ? {} : { ok: input.ok }),
    ...(input.reason === undefined ? {} : { duvod: input.reason }),
    ...(input.blocked?.length ? { blokovano: input.blocked } : {}),
    ...(input.blockFailed?.length ? { blokace_selhala: input.blockFailed } : {}),
    cas: at.toISOString(),
  };
}

export interface WebhookTarget {
  url: string;
  secret: string;
}

export interface WebhookOptions {
  timeoutMs?: number;
  warn?: (message: string) => void;
  fetch?: typeof fetch;
}

export interface Webhook {
  /** Signs and POSTs the body after every earlier post; never rejects. True when the receiver took it. */
  post(body: Record<string, unknown>): Promise<boolean>;
}

export function createWebhook(
  target: WebhookTarget | undefined,
  options: WebhookOptions = {},
): Webhook {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const warn = options.warn ?? (() => {});
  const doFetch = options.fetch ?? fetch;
  // One post at a time: the receiver drops an event older than the last one
  // it took, so a heartbeat overtaking a terminal event would lose that event.
  let queue: Promise<boolean> = Promise.resolve(true);

  async function deliver(url: string, secret: string, raw: string): Promise<boolean> {
    try {
      const response = await doFetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Sandcastle-Signature": webhookSignature(raw, secret),
        },
        body: raw,
        signal: AbortSignal.timeout(timeoutMs),
      });
      await response.body?.cancel();
      if (!response.ok) warn(`webhook failed (HTTP ${response.status}); the loop continues.`);
      return response.ok;
    } catch (e) {
      warn(`webhook failed (${(e as Error).message}); the loop continues.`);
      return false;
    }
  }

  return {
    post(body) {
      if (!target) return Promise.resolve(false);
      const raw = JSON.stringify(body);
      queue = queue.then(() => deliver(target.url, target.secret, raw));
      return queue;
    },
  };
}

export interface HeartbeatOptions {
  intervalMs?: number;
  /** Calls `fn` every `ms` until the returned function is called; production uses setInterval. */
  every?: (ms: number, fn: () => void) => () => void;
}

function everyUnref(ms: number, fn: () => void): () => void {
  const timer = setInterval(fn, ms);
  // A heartbeat must never be what keeps the supervisor alive.
  timer.unref();
  return () => clearInterval(timer);
}

/** Starts the heartbeat; the returned function stops it and may be called more than once. */
export function startHeartbeat(beat: () => void, options: HeartbeatOptions = {}): () => void {
  const every = options.every ?? everyUnref;
  let stop: (() => void) | undefined = every(options.intervalMs ?? HEARTBEAT_INTERVAL_MS, beat);
  return () => {
    stop?.();
    stop = undefined;
  };
}

/**
 * The secret the launcher read from the Keychain, removed from `env` so an
 * agent that inherits the process environment (host mode) never sees it.
 */
export function takeWebhookSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const secret = env[WEBHOOK_SECRET_ENV];
  delete env[WEBHOOK_SECRET_ENV];
  rememberSecret(secret);
  return secret || undefined;
}

/**
 * Shell lines for the tmux command: the secret is read there like the tokens,
 * and an empty one fails the start instead of posting unsigned events.
 */
export function webhookExportLines(
  config: HarnessConfig,
  logPath: string,
  platform: SecretPlatform = secretPlatform(),
): string[] {
  if (!config.webhook) return [];
  const service = config.webhook.secretKeychainService;
  return [
    `export ${WEBHOOK_SECRET_ENV}="$(${secretReadShell(service, platform)})"`,
    `if [ -z "$${WEBHOOK_SECRET_ENV}" ]; then`,
    `  echo 'Keychain read failed inside the tmux session for the webhook secret (${service}); unlock the login keychain and rerun sandcastle-loop start' | tee -a ${logPath} >&2`,
    "  exit 1",
    "fi",
  ];
}

/** `owner/name` from a GitHub remote URL (https, ssh or scp form); "" for anything else. */
export function repoFromRemoteUrl(url: string): string {
  const match = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : "";
}

/** The host name without the `.local` macOS appends. */
export function machineName(hostname: string): string {
  return hostname.replace(/\.local$/i, "");
}

/** `check`'s line on the webhook. */
export function webhookLine(config: HarnessConfig): string {
  const webhook = config.webhook;
  if (!webhook) return "Webhook: off (no 'webhook' in the config).";
  return `Webhook: on, every event and a heartbeat every ${HEARTBEAT_INTERVAL_MS / 60_000} min to ${webhook.url}, signed with the secret from Keychain ${webhook.secretKeychainService} (value never printed).`;
}
