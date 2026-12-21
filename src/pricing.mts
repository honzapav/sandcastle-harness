// Token prices per model, USD per million tokens. The loop runs on a Claude
// subscription, so the numbers here are not an invoice: they are a comparison
// unit that makes "what did this issue cost" answerable across issues, models
// and projects. The table is overridable per repo (config `pricing`) because
// prices change more often than this package is released.

/** USD per million tokens. Cache prices default to the API's multipliers of the input price. */
export interface ModelPrice {
  input: number;
  output: number;
  /** Default: `input * 1.25`. */
  cacheWrite?: number;
  /** Default: `input * 0.1`. */
  cacheRead?: number;
}

/** The four token kinds sandcastle reports per iteration. */
export interface TokenUsage {
  inputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  outputTokens: number;
}

export const CACHE_WRITE_MULTIPLIER = 1.25;
export const CACHE_READ_MULTIPLIER = 0.1;

/** Anthropic first-party list prices, December 2026 for Fable 5.2, Opus 5.5 and 5.6, June 2026 for the rest. */
export const DEFAULT_PRICES: Record<string, ModelPrice> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-fable-5-1": { input: 10, output: 50 },
  "claude-fable-5": { input: 10, output: 50 },
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-opus-4-5": { input: 5, output: 25 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-sonnet-4-5": { input: 3, output: 15 },
  "claude-haiku-4-5": { input: 1, output: 5 },
  // Claude Code model aliases follow the newest model of each family.
  fable: { input: 8, output: 40, cacheRead: 0.2 },
  opus: { input: 4, output: 20, cacheRead: 0.2 },
  sonnet: { input: 2, output: 10 },
  haiku: { input: 1, output: 5 },
};

/**
 * Price for a model id. Config overrides win over the built-in table; a dated
 * id (`claude-haiku-4-5-20251001`) falls back to the longest known id it
 * extends. An unknown model has no price, and the loop then logs the tokens
 * without a cost rather than guessing one.
 */
export function resolveModelPrice(
  model: string,
  overrides: Record<string, ModelPrice> = {},
): ModelPrice | undefined {
  // `opus[1m]`, `claude-sonnet-5[1m]`: the context window suffix is not part of the price's id.
  return priceOf(model, overrides) ?? priceOf(model.replace(/\[[^\]]*\]$/, ""), overrides);
}

function priceOf(model: string, overrides: Record<string, ModelPrice>): ModelPrice | undefined {
  for (const table of [overrides, DEFAULT_PRICES]) {
    if (table[model]) return table[model];
  }
  let best: { key: string; price: ModelPrice } | undefined;
  for (const table of [overrides, DEFAULT_PRICES]) {
    for (const [key, price] of Object.entries(table)) {
      if (!model.startsWith(`${key}-`)) continue;
      if (best && best.key.length >= key.length) continue;
      best = { key, price };
    }
    if (best) return best.price;
  }
  return undefined;
}

/** Estimated USD for one usage snapshot. */
export function estimateCostUsd(usage: TokenUsage, price: ModelPrice): number {
  const cacheWrite = price.cacheWrite ?? price.input * CACHE_WRITE_MULTIPLIER;
  const cacheRead = price.cacheRead ?? price.input * CACHE_READ_MULTIPLIER;
  const perMillion =
    usage.inputTokens * price.input +
    usage.cacheCreationInputTokens * cacheWrite +
    usage.cacheReadInputTokens * cacheRead +
    usage.outputTokens * price.output;
  return perMillion / 1_000_000;
}
