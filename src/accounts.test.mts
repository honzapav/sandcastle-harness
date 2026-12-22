import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACCOUNTS_ENV,
  type Account,
  AccountPool,
  accountExportLines,
  accountsFromEnv,
  accountTokenEnv,
  LimitGuard,
  limitTrip,
  nearLimit,
  parseRateLimitEvent,
  resetOf,
  switchPercentFor,
} from "./accounts.mts";

const NOW = Date.parse("2026-10-08T03:00:00Z");
const S = NOW / 1000;

// The line Claude Code 2.1 prints in -p --output-format stream-json.
const LIVE_LINE =
  '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1791445800,"rateLimitType":"five_hour","overageStatus":"rejected","overageDisabledReason":"org_level_disabled_until","isUsingOverage":false,"unifiedWindows":{"five_hour":{"utilization":0.35,"resetsAt":1791445800},"seven_day":{"utilization":0.19,"resetsAt":1791975600}}},"uuid":"u","session_id":"s"}';

test("reads the rate-limit state from a stream-json line", () => {
  const info = parseRateLimitEvent(LIVE_LINE);
  assert.deepEqual(info, {
    status: "allowed",
    resetsAt: 1791445800,
    rateLimitType: "five_hour",
    isUsingOverage: false,
    overageStatus: "rejected",
    windows: [
      { name: "five_hour", utilization: 0.35, resetsAt: 1791445800 },
      { name: "seven_day", utilization: 0.19, resetsAt: 1791975600 },
    ],
  });
  assert.equal(limitTrip(info ?? { windows: [] }), undefined);
});

test("any other line, broken JSON and missing fields are no rate-limit state", () => {
  assert.equal(parseRateLimitEvent('{"type":"assistant","message":{}}'), undefined);
  assert.equal(parseRateLimitEvent("rate_limit_event {"), undefined);
  assert.equal(parseRateLimitEvent('{"type":"rate_limit_event"}'), undefined);
  assert.deepEqual(
    parseRateLimitEvent(
      '{"type":"rate_limit_event","rate_limit_info":{"status":7,"unifiedWindows":{"x":{"utilization":"high"}}}}',
    ),
    {
      status: undefined,
      resetsAt: undefined,
      rateLimitType: undefined,
      isUsingOverage: undefined,
      overageStatus: undefined,
      windows: [],
    },
  );
});

test("extra usage and a rejected status trip the guard, a warning does not", () => {
  assert.match(limitTrip({ isUsingOverage: true, windows: [] }) ?? "", /extra usage/);
  assert.match(
    limitTrip({ status: "rejected", rateLimitType: "seven_day", windows: [] }) ?? "",
    /seven_day limit/,
  );
  assert.equal(limitTrip({ status: "allowed_warning", windows: [] }), undefined);
});

test("the reset is the status window's, else the fullest window's, plus the buffer", () => {
  const buffer = 5 * 60_000;
  assert.equal(resetOf({ resetsAt: S + 3600, windows: [] }, NOW)?.until, NOW + 3600_000 + buffer);
  assert.equal(
    resetOf(
      {
        resetsAt: S - 10,
        windows: [
          { name: "five_hour", utilization: 0.2, resetsAt: S + 600 },
          { name: "seven_day", utilization: 1, resetsAt: S + 7200 },
        ],
      },
      NOW,
    )?.until,
    NOW + 7200_000 + buffer,
  );
  assert.equal(resetOf({ windows: [] }, NOW), undefined);
  // A reset days away is looked at again after six hours.
  const far = resetOf({ resetsAt: S + 5 * 86400, windows: [] }, NOW);
  assert.deepEqual(far, { until: NOW + 6 * 3600_000, resetsAt: NOW + 5 * 86400_000 });
});

test("a window at the threshold is near the limit while its reset is ahead", () => {
  const info = {
    windows: [
      { name: "five_hour", utilization: 0.5, resetsAt: S + 600 },
      { name: "seven_day", utilization: 0.95, resetsAt: S + 3600 },
    ],
  };
  const at = (fiveHour: number, sevenDay: number) => ({ fiveHour, sevenDay });
  assert.equal(nearLimit(info, at(85, 95), NOW)?.window.name, "seven_day");
  assert.equal(nearLimit(info, at(85, 96), NOW), undefined);
  assert.equal(
    nearLimit(info, at(50, 96), NOW)?.window.name,
    "five_hour",
    "each window has its own",
  );
  assert.equal(nearLimit(info, at(85, 95), NOW + 2 * 3600_000), undefined, "the window has reset");
});

test("five_hour has its own threshold, every other window counts as a 7-day one", () => {
  const at = { fiveHour: 85, sevenDay: 95 };
  assert.equal(switchPercentFor({ name: "five_hour", utilization: 0 }, at), 85);
  assert.equal(switchPercentFor({ name: "seven_day", utilization: 0 }, at), 95);
  assert.equal(switchPercentFor({ name: "seven_day_opus", utilization: 0 }, at), 95);
});

test("the pool takes the first usable account, back to the start one once it resets", () => {
  let now = NOW;
  const pool = new AccountPool(
    [
      { name: "tempo", token: "a", exhaustedUntil: 0 },
      { name: "osobni", token: "b", exhaustedUntil: 0 },
    ],
    () => now,
  );
  assert.deepEqual(pool.pick(), { kind: "ready", account: pool.accounts[0] });
  pool.exhaust(pool.accounts[0], NOW + 1000, "out");
  assert.deepEqual(pool.pick(), {
    kind: "ready",
    account: pool.accounts[1],
    switchedFrom: pool.accounts[0],
  });
  pool.exhaust(pool.accounts[1], NOW + 500, "out");
  assert.deepEqual(pool.pick(), { kind: "wait", account: pool.accounts[1], until: NOW + 500 });
  now = NOW + 2000;
  assert.equal(pool.current.name, "osobni");
  assert.deepEqual(pool.pick(), {
    kind: "ready",
    account: pool.accounts[0],
    switchedFrom: pool.accounts[1],
  });
  pool.disable(pool.accounts[0], "token rejected");
  pool.disable(pool.accounts[1], "token rejected");
  assert.deepEqual(pool.pick(), { kind: "none" });
});

test("the guard records the state and aborts once, on extra usage", () => {
  const account: Account = { name: "tempo", token: "a", exhaustedUntil: 0 };
  const guard = new LimitGuard(account, () => NOW);
  const controller = new AbortController();
  const trips: string[] = [];
  const watch = guard.watch(controller, (reason) => trips.push(reason));
  // The guard writes the account behind the compiler's back.
  const info = () => account.info;
  watch({ type: "text", line: LIVE_LINE });
  assert.equal(info(), undefined, "only raw lines are read");
  watch({ type: "raw", line: LIVE_LINE });
  assert.equal(info()?.windows[0].utilization, 0.35);
  assert.equal(controller.signal.aborted, false);
  const overage = LIVE_LINE.replace('"isUsingOverage":false', '"isUsingOverage":true').replace(
    "1791445800,",
    `${S + 3600},`,
  );
  watch({ type: "raw", line: overage });
  watch({ type: "raw", line: overage });
  assert.equal(controller.signal.aborted, true);
  assert.equal(trips.length, 1);
  assert.equal(guard.tripped?.reset?.until, NOW + 3600_000 + 5 * 60_000);
});

test("accounts come from the launcher's list; an empty token is skipped", () => {
  const env = {
    [ACCOUNTS_ENV]: "tempo,osobni,jrd-x",
    [accountTokenEnv("tempo")]: "a",
    [accountTokenEnv("jrd-x")]: "c",
  };
  const { accounts, skipped } = accountsFromEnv(env, "tempo");
  assert.deepEqual(
    accounts.map((account) => `${account.name}:${account.token}`),
    ["tempo:a", "jrd-x:c"],
  );
  assert.deepEqual(skipped, ["osobni"]);
  assert.equal(accountTokenEnv("jrd-x"), "SANDCASTLE_CLAUDE_TOKEN_JRD_X");
  // Taken out of the environment a host-mode agent would inherit.
  assert.deepEqual(env, {});
});

test("without the list the single start token is the one account", () => {
  const { accounts } = accountsFromEnv({ CLAUDE_CODE_OAUTH_TOKEN: "t" }, "default");
  assert.deepEqual(accounts, [{ name: "default", token: "t", exhaustedUntil: 0 }]);
});

test("the launcher reads every account's token inside the tmux command", () => {
  assert.deepEqual(
    accountExportLines(
      [
        { name: "tempo", service: "s.tempo" },
        { name: "osobni", service: "s.osobni" },
      ],
      "darwin",
    ),
    [
      `export ${ACCOUNTS_ENV}='tempo,osobni'`,
      `export SANDCASTLE_CLAUDE_TOKEN_TEMPO="$(security find-generic-password -s 's.tempo' -w)"`,
      `export SANDCASTLE_CLAUDE_TOKEN_OSOBNI="$(security find-generic-password -s 's.osobni' -w)"`,
    ],
  );
});

test("the guard records when the stream last said how full the account is; a released account says nothing", () => {
  let now = NOW;
  const account: Account = { name: "tempo", token: "a", exhaustedUntil: 0 };
  const pool = new AccountPool([account], () => now);
  const seen = () => account.infoAt;
  assert.equal(seen(), undefined);
  new LimitGuard(account, () => now).watch(new AbortController())({ type: "raw", line: LIVE_LINE });
  assert.equal(seen(), NOW);
  now = NOW + 90_000;
  new LimitGuard(account, () => now).watch(new AbortController())({ type: "raw", line: LIVE_LINE });
  assert.equal(seen(), NOW + 90_000);
  pool.release(account);
  assert.equal(seen(), undefined);
  assert.equal(account.info, undefined);
});
