import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentProvider } from "@ai-hero/sandcastle";
import { estimateCostUsd, type ModelPrice, type TokenUsage } from "./pricing.mts";

// One line per iteration in loop.log: what the iteration worked on, how long
// it took, what it spent. The line is written to be read back: `status` sums
// the lines of the current loop, so the shape below is a small log format,
// not free prose.

export const ZERO_USAGE: TokenUsage = {
  inputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  outputTokens: 0,
};

export function addUsage(a: TokenUsage, b: Partial<TokenUsage> | undefined): TokenUsage {
  return {
    inputTokens: a.inputTokens + (b?.inputTokens ?? 0),
    cacheCreationInputTokens: a.cacheCreationInputTokens + (b?.cacheCreationInputTokens ?? 0),
    cacheReadInputTokens: a.cacheReadInputTokens + (b?.cacheReadInputTokens ?? 0),
    outputTokens: a.outputTokens + (b?.outputTokens ?? 0),
  };
}

export function totalTokens(usage: TokenUsage): number {
  return (
    usage.inputTokens +
    usage.cacheCreationInputTokens +
    usage.cacheReadInputTokens +
    usage.outputTokens
  );
}

/** `45s`, `18m32s`, `1h02m03s`; `-` when the duration is unknown. */
export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "-";
  const seconds = Math.round(ms / 1000);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m${String(s).padStart(2, "0")}s`;
  if (m > 0) return `${m}m${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

export function formatUsage(usage: TokenUsage): string {
  return `in=${usage.inputTokens} cacheWrite=${usage.cacheCreationInputTokens} cacheRead=${usage.cacheReadInputTokens} out=${usage.outputTokens} total=${totalTokens(usage)}`;
}

/** `cost=$1.23`, or `cost=n/a` for a model with no price in the table. */
export function formatCost(costUsd: number | undefined): string {
  return costUsd === undefined ? "cost=n/a" : `cost=$${costUsd.toFixed(2)}`;
}

/** Which phase of the loop an iteration belongs to. */
export type Phase = "implement" | "review" | "fix" | "plan";

export interface IterationReport {
  /** 1-based index within the run. */
  iteration: number;
  iterations: number;
  /** Default `implement`; the review phase runs on its own token and model. */
  phase?: Phase;
  /** Issue the iteration closed, when the session says so. */
  issue?: number;
  durationMs?: number;
  usage: TokenUsage;
  costUsd?: number;
  /** Subagents the iteration spawned; undefined when its session was not captured. */
  subagents?: number;
}

export function formatIterationLine(report: IterationReport): string {
  return [
    `Iteration ${report.iteration}/${report.iterations}`,
    `phase=${report.phase ?? "implement"}`,
    `issue=${report.issue === undefined ? "-" : `#${report.issue}`}`,
    `duration=${formatDuration(report.durationMs)}`,
    formatUsage(report.usage),
    formatCost(report.costUsd),
    `subagents=${report.subagents ?? "-"}`,
  ].join(" ");
}

export function formatRunTotals(
  iterations: number,
  commits: number,
  durationMs: number | undefined,
  usage: TokenUsage,
  costUsd: number | undefined,
  closedIssues: number[] = [],
): string {
  const closing =
    closedIssues.length > 0 ? ` closing ${closedIssues.map((n) => `#${n}`).join(", ")}` : "";
  return `Run finished: ${iterations} iterations, ${commits} commits${closing}, duration=${formatDuration(durationMs)} ${formatUsage(usage)} ${formatCost(costUsd)}`;
}

/** Cost of a usage snapshot, or undefined when the model has no price. */
export function costOf(usage: TokenUsage, price: ModelPrice | undefined): number | undefined {
  return price === undefined ? undefined : estimateCostUsd(usage, price);
}

const TIMESTAMP_RE = /"timestamp"\s*:\s*"([^"]+)"/g;
const CLOSE_RE = /gh issue close\s+#?(\d+)/g;
const CLOSES_RE = /Closes #(\d+)/g;

/**
 * Wall-clock span of a captured Claude Code session, from the first to the
 * last timestamped line. sandcastle reports no per-iteration duration, and
 * the JSONL is the only place the iteration's own clock survives.
 */
export function sessionDurationMs(jsonl: string): number | undefined {
  let first: number | undefined;
  let last: number | undefined;
  for (const match of jsonl.matchAll(TIMESTAMP_RE)) {
    const at = Date.parse(match[1]);
    if (Number.isNaN(at)) continue;
    if (first === undefined || at < first) first = at;
    if (last === undefined || at > last) last = at;
  }
  if (first === undefined || last === undefined || last === first) return undefined;
  return last - first;
}

/** The issue an agent turn worked on: its last `gh issue close`, else its last `Closes #N`. */
export function issueNumberIn(text: string): number | undefined {
  for (const pattern of [CLOSE_RE, CLOSES_RE]) {
    let found: number | undefined;
    for (const match of text.matchAll(pattern)) found = Number(match[1]);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Subagents spawned in a captured session: its `Agent` tool calls (`Task` in
 * older Claude Code). The subagents' own transcripts live in a separate
 * directory, so every call counted here is the main agent's.
 */
export function subagentCountIn(jsonl: string): number {
  const ids = new Set<string>();
  for (const line of jsonl.split("\n")) {
    if (!line.includes('"tool_use"')) continue;
    let entry: { message?: { content?: unknown } };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const content = entry.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as { type?: string; id?: string; name?: string }[]) {
      if (block.type === "tool_use" && (block.name === "Agent" || block.name === "Task"))
        ids.add(block.id ?? String(ids.size));
    }
  }
  return ids.size;
}

interface RawUsage {
  input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  output_tokens?: unknown;
}

function toTokenUsage(raw: RawUsage | undefined): TokenUsage | undefined {
  if (!raw) return undefined;
  const { input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens } = raw;
  if (
    typeof input_tokens !== "number" ||
    typeof cache_creation_input_tokens !== "number" ||
    typeof cache_read_input_tokens !== "number" ||
    typeof output_tokens !== "number"
  )
    return undefined;
  return {
    inputTokens: input_tokens,
    cacheCreationInputTokens: cache_creation_input_tokens,
    cacheReadInputTokens: cache_read_input_tokens,
    outputTokens: output_tokens,
  };
}

/**
 * Tokens of a whole captured Claude Code session: the sum over its assistant
 * messages. sandcastle's own parser reads only the last one, which turned a
 * 30-minute review into ~700 output tokens. Claude Code writes one line per
 * content block, each repeating its message's usage, so a message counts
 * once (its last line). Sidechain lines are subagent traffic and stay out
 * of a main session; a subagent's own transcript is all sidechain, so it is
 * read with `sidechain: true` (subagentUsageOf).
 */
export function sessionUsageIn(
  jsonl: string,
  options: { sidechain?: boolean } = {},
): TokenUsage | undefined {
  const byMessage = new Map<string, TokenUsage>();
  for (const line of jsonl.split("\n")) {
    if (!line.startsWith("{") || !line.includes('"assistant"')) continue;
    let entry: {
      type?: string;
      isSidechain?: boolean;
      requestId?: string;
      uuid?: string;
      message?: { id?: string; usage?: RawUsage };
    };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type !== "assistant" || (entry.isSidechain === true && !options.sidechain)) continue;
    const usage = toTokenUsage(entry.message?.usage);
    if (!usage) continue;
    byMessage.set(
      entry.message?.id ?? entry.requestId ?? entry.uuid ?? String(byMessage.size),
      usage,
    );
  }
  if (byMessage.size === 0) return undefined;
  let total = ZERO_USAGE;
  for (const usage of byMessage.values()) total = addUsage(total, usage);
  return total;
}

/**
 * The session totals of a stream-json `result` event, the fallback when the
 * session file was not captured (sandcastle's stream parser drops them).
 */
export function resultUsageIn(line: string): TokenUsage | undefined {
  if (!line.startsWith("{") || !line.includes('"result"')) return undefined;
  try {
    const event = JSON.parse(line) as { type?: string; usage?: RawUsage };
    return event.type === "result" ? toTokenUsage(event.usage) : undefined;
  } catch {
    return undefined;
  }
}

/** A Claude Code provider whose iteration usage is the whole session's, not the last message's. */
export function withSessionUsage<A extends AgentProvider>(agent: A): A {
  return {
    ...agent,
    parseStreamLine(line: string) {
      const events = agent.parseStreamLine(line);
      const usage = resultUsageIn(line);
      return usage ? [...events, { type: "usage" as const, usage }] : events;
    },
    parseSessionUsage: sessionUsageIn,
  };
}

/**
 * Tokens of the subagents a captured session ran. sandcastle copies their
 * transcripts next to the session, `<session id>/subagents/agent-*.jsonl`;
 * undefined when there are none. They are priced at the iteration's model,
 * which overstates the cost of a subagent on a cheaper one.
 */
export function subagentUsageOf(sessionFilePath: string | undefined): TokenUsage | undefined {
  if (!sessionFilePath?.endsWith(".jsonl")) return undefined;
  const dir = join(sessionFilePath.slice(0, -".jsonl".length), "subagents");
  let files: string[];
  try {
    files = readdirSync(dir).filter((name) => name.startsWith("agent-") && name.endsWith(".jsonl"));
  } catch {
    return undefined;
  }
  let total: TokenUsage | undefined;
  for (const file of files) {
    const text = readSessionText(join(dir, file));
    const usage = text === undefined ? undefined : sessionUsageIn(text, { sidechain: true });
    if (usage) total = addUsage(total ?? ZERO_USAGE, usage);
  }
  return total;
}

/** Session JSONL from the host store; a missing or unreadable file is not worth failing a run over. */
export function readSessionText(path: string | undefined): string | undefined {
  if (!path) return undefined;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

export interface LoopTotals {
  iterations: number;
  usage: TokenUsage;
  /** Undefined when no line carried a cost (unpriced model). */
  costUsd: number | undefined;
}

const LINE_RE =
  /Iteration \d+\/\d+ (?:phase=\S+ )?issue=\S+ duration=\S+ in=(\d+) cacheWrite=(\d+) cacheRead=(\d+) out=(\d+) total=\d+ (?:cost=n\/a|cost=\$([\d.]+))/;
const LOOP_START_RE = /Run 1\/\d+ starting \(/;

/**
 * Totals of the current loop from loop.log. The log is appended across
 * supervisor lifetimes (`tee -a`), and each lifetime opens with `Run 1/N
 * starting`, so only the lines after the last such line count.
 */
export function parseLoopTotals(log: string): LoopTotals {
  const lines = log.split("\n");
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    if (LOOP_START_RE.test(lines[i])) start = i;
  }
  let iterations = 0;
  let usage = ZERO_USAGE;
  let costUsd: number | undefined;
  for (const line of lines.slice(start)) {
    const match = LINE_RE.exec(line);
    if (!match) continue;
    iterations++;
    usage = addUsage(usage, {
      inputTokens: Number(match[1]),
      cacheCreationInputTokens: Number(match[2]),
      cacheReadInputTokens: Number(match[3]),
      outputTokens: Number(match[4]),
    });
    if (match[5] !== undefined) costUsd = (costUsd ?? 0) + Number(match[5]);
  }
  return { iterations, usage, costUsd };
}
