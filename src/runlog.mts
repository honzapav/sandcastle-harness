import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { LOGS_DIR } from "./logs.mts";
import type { TokenUsage } from "./pricing.mts";

// The loop's record for later analysis: one JSON line per loop start, agent
// session, run end and loop end in runs.jsonl, the session transcripts copied
// out of Claude Code's own store (which prunes old sessions) and every prompt
// the agents got, stored by content hash. loop.log stays the human-readable
// view; this is the one to query, join with GitHub outcomes or import into a
// trace tool. Writing it is bookkeeping: a failure is reported, never thrown.

export const RUNS_LOG_PATH = ".sandcastle/logs/runs.jsonl";
export const SESSIONS_DIR = ".sandcastle/logs/sessions";
export const PROMPTS_DIR = ".sandcastle/logs/prompts";
/** Bumped when a field changes meaning or goes away; new fields do not bump it. */
export const RUN_RECORD_SCHEMA = 1;

export type AgentPhase = "implement" | "review" | "fix" | "plan";

export interface LoopStartRecord {
  type: "loop-start";
  project: string;
  branch: string;
  /** The batch branch already had an open PR (a resumed batch). */
  resumed: boolean;
  harnessVersion: string;
  sandbox: string;
  profile: string;
  model: string;
  reviewModel?: string;
  reviewFallbackModel?: string;
  maxIterations: number;
  maxRuns: number;
  maxHours?: number;
  /** SANDCASTLE_SCOPE, when the start narrowed the issue selection. */
  scope?: string;
  /** Hash of the implementation prompt, a file in PROMPTS_DIR. */
  prompt?: string;
  trustedAuthors: string[];
}

export interface SessionRecord {
  type: "session";
  /** The batch branch the session worked for; a loop can go through several themes. */
  branch: string;
  /** Run number within the loop; review-only starts use 1. */
  run: number;
  phase: AgentPhase;
  /** Sandcastle's run name, also in the agent log file name. */
  name: string;
  /** Iteration within the call (implement), fix round (fix) or review round (review). */
  iteration: number;
  model: string;
  sessionId?: string;
  /** Archived transcript, repo-relative; its subagents sit in the directory of the same name. */
  transcript?: string;
  agentLog: string;
  claudeCodeVersion?: string;
  issue?: number;
  /** The supervisor saw the agent close `issue`. */
  closed?: boolean;
  /** PRs the review or fix round was given. */
  prs?: number[];
  completionSignal?: string;
  /** The iteration was ended by the supervisor after the close; sandcastle reports nothing for it. */
  aborted?: boolean;
  durationMs?: number;
  usage?: TokenUsage;
  costUsd?: number;
  subagents?: number;
  commits: string[];
  /** Hash of the prompt the agent got, a file in PROMPTS_DIR. */
  prompt?: string;
}

export interface RunEndRecord {
  type: "run-end";
  run: number;
  outcome: "finished" | "complete" | "failed";
  error?: string;
  iterations: number;
  commits: number;
  closed: number[];
  durationMs: number;
  usage: TokenUsage;
  costUsd?: number;
}

export interface LoopEndRecord {
  type: "loop-end";
  outcome: string;
}

export type RunRecord = LoopStartRecord | SessionRecord | RunEndRecord | LoopEndRecord;

/** The loop's id: its start in UTC to the second, e.g. 20260926T081530Z. */
export function loopId(startedAt: Date): string {
  return startedAt
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

export interface RunLog {
  readonly loop: string;
  append(record: RunRecord): void;
  /** Stores the prompt file by content hash; returns the hash, undefined when unreadable. */
  archivePrompt(promptFile: string): string | undefined;
  /** Copies the session transcript and its subagents next to the loop's other sessions. */
  archiveSession(sessionFilePath: string | undefined, name: string): ArchivedSession | undefined;
}

export interface ArchivedSession {
  sessionId: string;
  /** Repo-relative path of the copy. */
  transcript: string;
  claudeCodeVersion?: string;
}

/** `logsDir` is the run's logs directory relative to repoRoot (run-dir.mts); default run r0's. */
export function createRunLog(
  repoRoot: string,
  startedAt: Date,
  warn: (message: string) => void,
  logsDir: string = LOGS_DIR,
): RunLog {
  const loop = loopId(startedAt);
  const recordsFile = join(logsDir, basename(RUNS_LOG_PATH));
  const recordsPath = resolve(repoRoot, recordsFile);
  // One warning per kind of failure: a full disk must not fill loop.log too.
  const warned = new Set<string>();
  const report = (kind: string, e: unknown) => {
    if (warned.has(kind)) return;
    warned.add(kind);
    warn(`Run record: ${kind} failed (${(e as Error).message}); the loop goes on without it.`);
  };
  return {
    loop,
    append(record) {
      try {
        mkdirSync(dirname(recordsPath), { recursive: true });
        const line = { schema: RUN_RECORD_SCHEMA, loop, at: new Date().toISOString(), ...record };
        appendFileSync(recordsPath, `${JSON.stringify(line)}\n`);
      } catch (e) {
        report(`writing ${recordsFile}`, e);
      }
    },
    archivePrompt(promptFile) {
      try {
        const text = readFileSync(promptFile);
        const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
        const target = resolve(repoRoot, logsDir, basename(PROMPTS_DIR), `${hash}.md`);
        if (!existsSync(target)) {
          mkdirSync(dirname(target), { recursive: true });
          copyFileSync(promptFile, target);
        }
        return hash;
      } catch (e) {
        report("archiving a prompt", e);
        return undefined;
      }
    },
    archiveSession(sessionFilePath, name) {
      if (!sessionFilePath?.endsWith(".jsonl") || !existsSync(sessionFilePath)) return undefined;
      try {
        const sessionId = basename(sessionFilePath, ".jsonl");
        const dir = resolve(repoRoot, logsDir, basename(SESSIONS_DIR), loop, name);
        mkdirSync(dir, { recursive: true });
        const target = join(dir, `${sessionId}.jsonl`);
        copyFileSync(sessionFilePath, target);
        // Claude Code keeps subagent transcripts (and large tool results) in
        // a directory named after the session; the copy keeps that layout so
        // tools that read Claude Code sessions read the archive as well.
        const sidecar = sessionFilePath.slice(0, -".jsonl".length);
        if (existsSync(sidecar)) cpSync(sidecar, join(dir, sessionId), { recursive: true });
        return {
          sessionId,
          transcript: relative(repoRoot, target),
          claudeCodeVersion: claudeCodeVersionIn(readFileSync(target, "utf8")),
        };
      } catch (e) {
        report("archiving a session", e);
        return undefined;
      }
    },
  };
}

/** The Claude Code version the session ran on: the `version` of its last entry that has one. */
export function claudeCodeVersionIn(session: string): string | undefined {
  const matches = [...session.matchAll(/"version":"([^"]+)"/g)];
  return matches.at(-1)?.[1];
}
