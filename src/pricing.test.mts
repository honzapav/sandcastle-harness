import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PRICES, estimateCostUsd, resolveModelPrice, type TokenUsage } from "./pricing.mts";

const usage = (u: Partial<TokenUsage>): TokenUsage => ({
  inputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  outputTokens: 0,
  ...u,
});

test("cost adds the four token kinds at their prices", () => {
  const price = { input: 2, output: 10 };
  const cost = estimateCostUsd(
    usage({
      inputTokens: 1_000_000,
      cacheCreationInputTokens: 1_000_000,
      cacheReadInputTokens: 1_000_000,
      outputTokens: 1_000_000,
    }),
    price,
  );
  // 2 + 2*1.25 + 2*0.1 + 10
  assert.equal(cost, 14.7);
});

test("explicit cache prices override the multipliers", () => {
  const cost = estimateCostUsd(usage({ cacheReadInputTokens: 1_000_000 }), {
    input: 10,
    output: 50,
    cacheRead: 0.25,
  });
  assert.equal(cost, 0.25);
});

test("no tokens cost nothing", () => {
  assert.equal(estimateCostUsd(usage({}), { input: 5, output: 25 }), 0);
});

test("a known model resolves to its list price", () => {
  assert.deepEqual(resolveModelPrice("claude-sonnet-5"), DEFAULT_PRICES["claude-sonnet-5"]);
});

test("a dated model id falls back to the longest id it extends", () => {
  assert.deepEqual(
    resolveModelPrice("claude-haiku-4-5-20251001"),
    DEFAULT_PRICES["claude-haiku-4-5"],
  );
  assert.deepEqual(resolveModelPrice("claude-fable-5-1"), DEFAULT_PRICES["claude-fable-5-1"]);
});

test("Opus 5.5 and 5.6 have their own price, not the one of Opus 5", () => {
  const price = { input: 4, output: 20, cacheRead: 0.2 };
  assert.deepEqual(resolveModelPrice("claude-opus-5-5"), price);
  assert.deepEqual(resolveModelPrice("claude-opus-5-6"), price);
});

test("a Claude Code alias resolves to its family's price", () => {
  assert.deepEqual(resolveModelPrice("fable"), DEFAULT_PRICES["claude-fable-5-2"]);
  assert.deepEqual(resolveModelPrice("opus"), DEFAULT_PRICES["claude-opus-5-6"]);
});

test("config overrides win over the built-in table", () => {
  const price = resolveModelPrice("claude-sonnet-5", {
    "claude-sonnet-5": { input: 1, output: 2 },
  });
  assert.deepEqual(price, { input: 1, output: 2 });
});

test("an unknown model has no price", () => {
  assert.equal(resolveModelPrice("gpt-of-the-week"), undefined);
});

test("a context window suffix is not part of the id a price is looked up by", () => {
  assert.deepEqual(resolveModelPrice("opus[1m]"), DEFAULT_PRICES.opus);
  assert.deepEqual(resolveModelPrice("claude-sonnet-4-6[1m]"), DEFAULT_PRICES["claude-sonnet-4-6"]);
  assert.deepEqual(
    resolveModelPrice("claude-opus-4-5-20251101"),
    DEFAULT_PRICES["claude-opus-4-5"],
  );
  assert.deepEqual(resolveModelPrice("claude-sonnet-4-5"), DEFAULT_PRICES["claude-sonnet-4-5"]);
  assert.equal(resolveModelPrice("unknown[1m]"), undefined);
});
