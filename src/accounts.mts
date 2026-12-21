import type { SwitchAccountAt } from "./config.mts";
import { waitUntilMs } from "./limit.mts";
import { type SecretPlatform, secretPlatform, secretReadShell } from "./secretstore.mts";

// The Claude accounts a loop runs on. The loop never runs on extra usage:
// Claude Code's stream says, at every API call, how full the subscription
// windows are and whether the call already bills as extra usage. An account
// that is out (or would be at the next call) is set aside until its window
// resets; the loop goes on with the next account in order, and only when
// every account is out does it wait, for the earliest reset.

/** Account names in the order the loop tries them, comma separated. */
export const ACCOUNTS_ENV = "SANDCASTLE_CLAUDE_ACCOUNTS";

/** The variable carrying one account's token from the launcher to the supervisor. */
export function accountTokenEnv(name: string): string {
  return `SANDCASTLE_CLAUDE_TOKEN_${name.toUpperCase().replace(/-/g, "_")}`;
}

/**
 * Shell lines for the tmux command: the account order and one Keychain read
 * per account. Only the start account is guarded there; an account whose
 * token comes back empty is skipped by the supervisor, with a log line.
 */
export function accountExportLines(
  accounts: { name: string; service: string }[],
  platform: SecretPlatform = secretPlatform(),
): string[] {
  return [
    `export ${ACCOUNTS_ENV}='${accounts.map((account) => account.name).join(",")}'`,
    ...accounts.map(
      (account) =>
        `export ${accountTokenEnv(account.name)}="$(${secretReadShell(account.service, platform)})"`,
    ),
  ];
}

export interface Account {
  readonly name: string;
  readonly token: string;
  /** Epoch ms until which the account is out; 0 when usable. */
  exhaustedUntil: number;
  /** The reset itself, epoch ms: `exhaustedUntil` is a few minutes later and never more than six hours away. */
  resetsAt?: number;
  /** Why it is out, for the log. */
  reason?: string;
  /** Set aside for a short while because the API was busy; nothing said the account is out. */
  busy?: boolean;
  /** The latest rate-limit state its stream reported. */
  info?: RateLimitInfo;
  /** Epoch ms at which `info` was read from the stream. */
  infoAt?: number;
  /** A token Claude rejected: never tried again in this loop. */
  disabled?: boolean;
}

/**
 * The accounts the launcher handed over. An account whose token came back
 * empty is skipped (the start account is guarded by the launcher already).
 * Without the list (an older launcher), the single CLAUDE_CODE_OAUTH_TOKEN.
 * The account variables are removed from `env` once read.
 */
export function accountsFromEnv(
  env: NodeJS.ProcessEnv,
  profile: string,
): { accounts: Account[]; skipped: string[] } {
  const names = (env[ACCOUNTS_ENV] ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length === 0) {
    const token = env.CLAUDE_CODE_OAUTH_TOKEN;
    return { accounts: token ? [{ name: profile, token, exhaustedUntil: 0 }] : [], skipped: [] };
  }
  const accounts: Account[] = [];
  const skipped: string[] = [];
  for (const name of names) {
    const token = env[accountTokenEnv(name)];
    // Taken, not read: a host-mode agent inherits the supervisor's
    // environment and must see no other account's token.
    delete env[accountTokenEnv(name)];
    if (token) accounts.push({ name, token, exhaustedUntil: 0 });
    else skipped.push(name);
  }
  delete env[ACCOUNTS_ENV];
  return { accounts, skipped };
}

export interface RateLimitWindow {
  name: string;
  /** 0..1 */
  utilization: number;
  /** Epoch seconds. */
  resetsAt?: number;
}

export interface RateLimitInfo {
  status?: string;
  /** Epoch seconds of the reset of the window the status is about. */
  resetsAt?: number;
  rateLimitType?: string;
  isUsingOverage?: boolean;
  overageStatus?: string;
  windows: RateLimitWindow[];
}

const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** The windows with a utilization; any other entry is skipped. */
function windowsOf(value: unknown): RateLimitWindow[] {
  const windows: RateLimitWindow[] = [];
  for (const [name, entry] of Object.entries(record(value) ?? {})) {
    const utilization = num(record(entry)?.utilization);
    if (utilization !== undefined)
      windows.push({ name, utilization, resetsAt: num(record(entry)?.resetsAt) });
  }
  return windows;
}

/** The rate-limit state of a stream-json line; undefined for any other line. */
export function parseRateLimitEvent(line: string): RateLimitInfo | undefined {
  if (!line.includes("rate_limit_event")) return undefined;
  const event = record(parseJson(line));
  const raw = record(event?.rate_limit_info);
  if (event?.type !== "rate_limit_event" || !raw) return undefined;
  const windows = windowsOf(raw.unifiedWindows);
  return {
    status: str(raw.status),
    resetsAt: num(raw.resetsAt),
    rateLimitType: str(raw.rateLimitType),
    isUsingOverage: typeof raw.isUsingOverage === "boolean" ? raw.isUsingOverage : undefined,
    overageStatus: str(raw.overageStatus),
    windows,
  };
}

/** Why the call must end now: it bills as extra usage, or the account is out. */
export function limitTrip(info: RateLimitInfo): string | undefined {
  if (info.isUsingOverage === true) return "the call runs on extra usage";
  if (info.status === "rejected")
    return `the ${info.rateLimitType ?? "subscription"} limit is reached`;
  return undefined;
}

/** When a set-aside account is tried again, and the reset that time comes from. */
export interface Reset {
  until: number;
  resetsAt: number;
}

export const resetAt = (at: number, now: number): Reset => ({
  until: waitUntilMs(at, now),
  resetsAt: at,
});

/**
 * When the account the info is about is usable again: the reset of the
 * window the status is about, else of the fullest window. Undefined when the
 * info names no reset still ahead.
 */
export function resetOf(info: RateLimitInfo, now: number): Reset | undefined {
  const ahead = (seconds: number | undefined) =>
    seconds !== undefined && seconds * 1000 > now ? seconds * 1000 : undefined;
  const main = ahead(info.resetsAt);
  if (main !== undefined) return resetAt(main, now);
  const fullest = [...info.windows]
    .filter((window) => ahead(window.resetsAt) !== undefined)
    .sort((a, b) => b.utilization - a.utilization)[0];
  return fullest?.resetsAt === undefined ? undefined : resetAt(fullest.resetsAt * 1000, now);
}

/** The window at or over `percent` utilization, with its reset still ahead. */
/** The threshold of a window: five_hour has its own, every other window is a 7-day one. */
export function switchPercentFor(window: RateLimitWindow, at: SwitchAccountAt): number {
  return window.name === "five_hour" ? at.fiveHour : at.sevenDay;
}

export function nearLimit(
  info: RateLimitInfo,
  at: SwitchAccountAt,
  now: number,
): (Reset & { window: RateLimitWindow }) | undefined {
  for (const window of info.windows) {
    if (window.utilization * 100 < switchPercentFor(window, at)) continue;
    if (window.resetsAt === undefined || window.resetsAt * 1000 <= now) continue;
    return { window, ...resetAt(window.resetsAt * 1000, now) };
  }
  return undefined;
}

export type Pick =
  | { kind: "ready"; account: Account; switchedFrom?: Account }
  | { kind: "wait"; account: Account; until: number }
  | { kind: "none" };

/** The accounts and which one the loop is on. */
export class AccountPool {
  readonly accounts: Account[];
  private readonly now: () => number;
  private index = 0;

  constructor(accounts: Account[], now: () => number) {
    this.accounts = accounts;
    this.now = now;
  }

  get current(): Account {
    return this.accounts[this.index];
  }

  get size(): number {
    return this.accounts.length;
  }

  exhaust(
    account: Account,
    until: number,
    reason: string,
    resetsAt: number = until,
    busy = false,
  ): void {
    account.busy = busy;
    account.exhaustedUntil = until;
    account.resetsAt = resetsAt;
    account.reason = reason;
  }

  disable(account: Account, reason: string): void {
    account.disabled = true;
    account.reason = reason;
  }

  /** Back in after a wait for its reset: the clock alone is not trusted to say so. */
  release(account: Account): void {
    account.exhaustedUntil = 0;
    account.busy = undefined;
    account.resetsAt = undefined;
    account.reason = undefined;
    account.info = undefined;
    account.infoAt = undefined;
  }

  /** The nearest reset of the accounts that are out, epoch ms. */
  nearestReset(): number {
    const live = this.accounts.filter((account) => !account.disabled);
    return Math.min(...live.map((account) => account.resetsAt ?? account.exhaustedUntil));
  }

  /** Whether one of the accounts is only set aside because the API was busy. */
  someBusy(): boolean {
    return this.accounts.some((account) => !account.disabled && account.busy === true);
  }

  /**
   * The first usable account in order (the start account as soon as it is
   * back), else the one that resets first, else none (every token rejected).
   */
  pick(): Pick {
    const live = this.accounts.filter((account) => !account.disabled);
    if (live.length === 0) return { kind: "none" };
    const usable = live.find((account) => account.exhaustedUntil <= this.now());
    if (usable) {
      const previous = this.current;
      this.index = this.accounts.indexOf(usable);
      return previous === usable
        ? { kind: "ready", account: usable }
        : { kind: "ready", account: usable, switchedFrom: previous };
    }
    const first = [...live].sort((a, b) => a.exhaustedUntil - b.exhaustedUntil)[0];
    return { kind: "wait", account: first, until: first.exhaustedUntil };
  }
}

/**
 * Watches one agent call's stream for its account: records every rate-limit
 * state, and aborts the call the moment it bills as extra usage or the
 * account is out. `tripped` says why, and until when the account is out.
 */
export class LimitGuard {
  tripped?: { reason: string; reset?: Reset };
  readonly account: Account;
  private readonly now: () => number;

  constructor(account: Account, now: () => number) {
    this.account = account;
    this.now = now;
  }

  /** The stream handler; `onTrip` runs once, before the abort. */
  watch(
    controller: AbortController,
    onTrip: (reason: string) => void = () => {},
  ): (event: { type: string; line?: string }) => void {
    return (event) => {
      const reason = event.type === "raw" ? this.see(event.line ?? "") : undefined;
      if (!reason) return;
      onTrip(reason);
      controller.abort(new Error(`sandcastle-loop: ${reason}`));
    };
  }

  /** Records a line's rate-limit state; the reason to abort, the first time only. */
  private see(line: string): string | undefined {
    const info = parseRateLimitEvent(line);
    if (!info) return undefined;
    this.account.info = info;
    this.account.infoAt = this.now();
    const reason = limitTrip(info);
    if (!reason || this.tripped) return undefined;
    this.tripped = { reason, reset: resetOf(info, this.now()) };
    return reason;
  }
}
