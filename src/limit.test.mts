import assert from "node:assert/strict";
import { test } from "node:test";
import { isAuthError, isLimitError, parseResetWaitMs, waitUntilMs } from "./limit.mts";

test("recognizes the limit wordings", () => {
  for (const text of [
    "You've hit your usage limit",
    "Rate limit exceeded",
    "usage limit reached|1760000000",
    "You've hit your session limit · resets 11:30pm (UTC)",
    "API Error: 429 Too Many Requests",
    "The API is overloaded",
    "You've hit your monthly spend limit",
  ]) {
    assert.equal(isLimitError(text), true, text);
  }
});

test("ignores ordinary failures", () => {
  for (const text of [
    "TypeError: x is undefined",
    "gate failed: 3 tests red",
    "Permission denied (403)",
  ]) {
    assert.equal(isLimitError(text), false, text);
  }
});

test("unix timestamp format adds the buffer", () => {
  const now = new Date("2026-08-30T10:00:00Z");
  const target = Math.floor(now.getTime() / 1000) + 600;
  assert.equal(parseResetWaitMs(`usage limit reached|${target}`, now), 600_000 + 5 * 60_000);
});

test("UTC clock format is computed in UTC", () => {
  const now = new Date("2026-08-30T20:00:00Z");
  const wait = parseResetWaitMs("session limit · resets 11:30pm (UTC)", now);
  assert.equal(wait, 3.5 * 3_600_000 + 5 * 60_000);
});

test("clock format in the past rolls to the next day", () => {
  const now = new Date("2026-08-30T20:00:00Z");
  const wait = parseResetWaitMs("resets 1am (UTC)", now);
  assert.equal(wait, 5 * 3_600_000 + 5 * 60_000);
});

test("caps the wait at six hours", () => {
  const now = new Date("2026-08-30T00:00:00Z");
  const wait = parseResetWaitMs("resets 11pm (UTC)", now);
  assert.equal(wait, 6 * 3_600_000);
});

test("returns null without a parsable time", () => {
  assert.equal(parseResetWaitMs("usage limit, try later"), null);
  assert.equal(parseResetWaitMs("resets at 25:00"), null);
});

test("recognizes authentication failures", () => {
  for (const text of [
    "API Error: 401 Unauthorized",
    'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"}}',
    "Invalid API key · Please run /login",
    "Not logged in · Please run /login",
    "OAuth token has expired. Please obtain a new token or refresh your existing token.",
    "Bad credentials (HTTP 401)",
  ]) {
    assert.equal(isAuthError(text), true, text);
  }
});

test("auth patterns do not match limits or ordinary failures", () => {
  for (const text of [
    "You've hit your usage limit · resets 11:30pm (UTC)",
    "API Error: 429 Too Many Requests",
    "TypeError: x is undefined",
    "gate failed: 3 tests red",
    "Permission denied (403)",
    "TypeError at /app/dist/index.js:401:12",
  ]) {
    assert.equal(isAuthError(text), false, text);
  }
});

test("a reset is retried a few minutes after it, six hours from now at most", () => {
  const now = Date.parse("2026-10-08T03:00:00Z");
  assert.equal(waitUntilMs(now + 3_600_000, now), now + 3_600_000 + 5 * 60_000);
  assert.equal(waitUntilMs(now - 60_000, now), now + 5 * 60_000);
  assert.equal(waitUntilMs(now + 3 * 86_400_000, now), now + 6 * 3_600_000);
});
