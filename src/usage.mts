// Token consumption per iteration. sandcastle's IterationResult.usage is the
// usage of the last assistant message only (the context window at the end
// of the iteration), so summing it says nothing about what the iteration
// cost. sandcastle also captures the Claude session JSONL to the host
// (IterationResult.sessionFilePath); adding up every assistant message in
// it gives the real consumption. Claude Code writes one line per content
// block of a message, each repeating the message's usage, so lines are
// deduplicated by message id before summing.

export interface TokenUsage {
  readonly inputTokens: number;
  readonly cacheCreationInputTokens: number;
  readonly cacheReadInputTokens: number;
  readonly outputTokens: number;
}

export const ZERO_USAGE: TokenUsage = { inputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0 };

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cacheCreationInputTokens: a.cacheCreationInputTokens + b.cacheCreationInputTokens,
    cacheReadInputTokens: a.cacheReadInputTokens + b.cacheReadInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

function usageOf(value: unknown): TokenUsage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const u = value as Record<string, unknown>;
  const n = (key: string) => (typeof u[key] === "number" ? (u[key] as number) : 0);
  if (typeof u.input_tokens !== "number" && typeof u.output_tokens !== "number") return undefined;
  return {
    inputTokens: n("input_tokens"),
    cacheCreationInputTokens: n("cache_creation_input_tokens"),
    cacheReadInputTokens: n("cache_read_input_tokens"),
    outputTokens: n("output_tokens"),
  };
}

/** Total consumption of a captured Claude Code session JSONL; undefined when it holds no assistant usage. */
export function parseSessionTotals(content: string): TokenUsage | undefined {
  const byMessage = new Map<string, TokenUsage>();
  let anonymous = 0;
  for (const line of content.split("\n")) {
    if (!line.startsWith("{")) continue;
    let obj: { type?: unknown; message?: { id?: unknown; usage?: unknown } };
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.type !== "assistant") continue;
    const usage = usageOf(obj.message?.usage);
    if (!usage) continue;
    const id = typeof obj.message?.id === "string" ? obj.message.id : `anonymous-${anonymous++}`;
    byMessage.set(id, usage);
  }
  if (byMessage.size === 0) return undefined;
  let total = ZERO_USAGE;
  for (const usage of byMessage.values()) total = addUsage(total, usage);
  return total;
}

function compact(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

/** One-line summary, e.g. `in 1.2k, cache write 37.9k, cache read 410.5k, out 8.3k`. */
export function formatUsage(u: TokenUsage): string {
  return `in ${compact(u.inputTokens)}, cache write ${compact(u.cacheCreationInputTokens)}, cache read ${compact(u.cacheReadInputTokens)}, out ${compact(u.outputTokens)}`;
}
