// Classifies the error of a failed run. A usage/rate limit, a monthly spend
// limit included, sets the account aside until its reset (parseResetWaitMs
// computes how long; the caller falls back to 30 minutes when no reset time
// can be parsed). An authentication failure is terminal:
// no amount of waiting turns a bad or expired token into a good one, so the
// supervisor stops at once instead of walking the failure backoff.

const LIMIT_PATTERNS = [
  /usage limit/i,
  /rate.?limit/i,
  /limit reached/i,
  /limit will reset/i,
  /session limit/i,
  // Actual CLI wording: "You've hit your monthly spend limit"
  /spend(?:ing)? limit/i,
  // Actual CLI wording: "You've hit your session limit · resets 11:30pm (UTC)" (no "at")
  /resets?\s+(?:at\s+)?\d{1,2}(?::\d{2}|\s*(?:am|pm))/i,
  /overloaded/i,
  /\b429\b/,
];

export function isLimitError(text: string): boolean {
  return LIMIT_PATTERNS.some((re) => re.test(text));
}

// An error that is about the account: its subscription window or its spend
// limit. A bare 429, "rate limit" or "overloaded" is not: the API turned one
// request away, and the account may serve the next.
const ACCOUNT_LIMIT_PATTERNS = [
  /usage limit/i,
  /(?<!rate.?)limit reached/i,
  /limit will reset/i,
  /session limit/i,
  /spend(?:ing)? limit/i,
  /resets?\s+(?:at\s+)?\d{1,2}(?::\d{2}|\s*(?:am|pm))/i,
];

/** Whether a limit error says that the account is out, not just that the API is busy. */
export function namesAccountLimit(text: string): boolean {
  return ACCOUNT_LIMIT_PATTERNS.some((re) => re.test(text));
}

const AUTH_PATTERNS = [
  // Bare 401 would also match a line number in a stack trace.
  /\b(?:error|status|http)[: ]+401\b/i,
  /\b401 unauthorized\b/i,
  /authentication[_ ]error/i,
  /invalid (?:api key|token|oauth token|credentials)/i,
  /not logged in/i,
  /please (?:run|use) \/login/i,
  /oauth token (?:has )?(?:expired|revoked)/i,
  /token (?:has )?expired/i,
  /bad credentials/i,
];

/** A bad, expired or missing token: waiting does not help, the loop must stop. */
export function isAuthError(text: string): boolean {
  return AUTH_PATTERNS.some((re) => re.test(text));
}

const MAX_WAIT_MS = 6 * 3_600_000;
const BUFFER_MS = 5 * 60_000;

/**
 * When to try again after a reset at `resetAt` (epoch ms): a few minutes
 * past it, and never more than six hours from now, so a reset days away is
 * looked at again rather than slept through.
 */
export function waitUntilMs(resetAt: number, now: number = Date.now()): number {
  return now + Math.min(Math.max(resetAt - now, 0) + BUFFER_MS, MAX_WAIT_MS);
}

/** How long to wait for the reset an error text names, waitUntilMs applied; null when it names none. */
export function parseResetWaitMs(text: string, now: Date = new Date()): number | null {
  const reset = parseResetAt(text, now);
  return reset === null ? null : waitUntilMs(reset, now.getTime()) - now.getTime();
}

function clockTimeIn(text: string): { hours: number; minutes: number } | undefined {
  const m = text.match(/resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (!m) return undefined;
  let hours = parseInt(m[1], 10);
  const minutes = m[2] ? parseInt(m[2], 10) : 0;
  const ampm = m[3]?.toLowerCase();
  if (ampm === "pm" && hours < 12) hours += 12;
  if (ampm === "am" && hours === 12) hours = 0;
  return hours > 23 || minutes > 59 ? undefined : { hours, minutes };
}

/** The reset an error text names, in epoch ms. */
export function parseResetAt(text: string, now: Date = new Date()): number | null {
  // Format "usage limit reached|<unix timestamp>"
  const tsMatch = text.match(/limit reached\|(\d{9,12})/i);
  if (tsMatch) {
    const target = Number(tsMatch[1]) * 1000;
    if (target > now.getTime()) return target;
  }

  // Format "resets at 14:00" / "reset at 4pm" / "resets at 4:30pm"
  const clock = clockTimeIn(text);
  if (!clock) return null;
  const { hours, minutes } = clock;
  const target = new Date(now);
  // "resets 11:30pm (UTC)" states the time in UTC, not in the local zone;
  // computing it locally could end the wait hours before or after the reset.
  if (/\(utc\)/i.test(text)) {
    target.setUTCHours(hours, minutes, 0, 0);
    if (target.getTime() <= now.getTime()) target.setUTCDate(target.getUTCDate() + 1);
  } else {
    target.setHours(hours, minutes, 0, 0);
    if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
  }
  return target.getTime();
}
