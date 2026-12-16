import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

// Housekeeping of .sandcastle/logs/: the detailed logs of a run stay on the
// machine it ran on, compressed once the run is over and removed after
// `maxAgeMonths`. A run's logs are the files that carry its loop id: the
// agent logs `<branch>-<loop id>-<name>.log` and the archived sessions under
// `sessions/<loop id>/`. Everything else is left alone: runs.jsonl and
// prompts/ (the record, which names the logs), loop.log and egress.log (one
// file every loop appends to), and any file without a loop id in its name.

export const LOGS_DIR = ".sandcastle/logs";
const SESSIONS = "sessions";
const RECORDS = "runs.jsonl";
/** Files every loop appends to; never a run's own, whatever their name holds. */
const SHARED_LOGS = new Set(["loop.log", "egress.log"]);
const LOOP_ID = /\d{8}T\d{6}Z/;
const HOUR_MS = 60 * 60 * 1000;

export interface PruneOptions {
  now?: Date;
  /** Runs that started longer ago are removed. */
  maxAgeMonths?: number;
  /** Loop ids of runs known to be going on (the caller's own); their logs are not touched. */
  running?: string[];
  /**
   * A run without a `loop-end` in runs.jsonl (it crashed, or it is another
   * process's and still going) counts as over once none of its logs changed
   * for this long.
   */
  idleHours?: number;
}

export interface PruneResult {
  /** Files replaced by their `.gz`, relative to the directory. */
  compressed: string[];
  /** Files and session directories removed, relative to the directory. */
  removed: string[];
  /** Paths that could not be compressed or removed, with the reason. */
  failed: string[];
}

/** The loop's start, read back from its id (runlog.mts `loopId`); undefined when it is no date. */
function startOf(loop: string): Date | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(loop);
  if (!m) return undefined;
  const at = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

/** Loop ids whose last record in runs.jsonl is `loop-end`. */
function endedLoops(dir: string): Set<string> {
  const last = new Map<string, string>();
  let text = "";
  try {
    text = readFileSync(join(dir, RECORDS), "utf8");
  } catch {
    return new Set();
  }
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const record = JSON.parse(line) as { loop?: unknown; type?: unknown };
      if (typeof record.loop === "string" && typeof record.type === "string")
        last.set(record.loop, record.type);
    } catch {
      // A torn line is no record.
    }
  }
  return new Set([...last].filter(([, type]) => type === "loop-end").map(([loop]) => loop));
}

/** Every file under `dir/prefix`, relative to `dir`. */
function filesUnder(dir: string, prefix: string): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const path = join(prefix, entry.name);
    if (entry.isDirectory()) return filesUnder(dir, path);
    return entry.isFile() ? [path] : [];
  });
}

interface RunLogs {
  /** Agent logs at the top of the directory. */
  logs: string[];
  /** The run has a directory under sessions/. */
  sessions: boolean;
}

/** The loop id in an agent log's name; undefined for any other file. */
function loopOfLog(name: string): string | undefined {
  if (SHARED_LOGS.has(name)) return undefined;
  if (!name.endsWith(".log") && !name.endsWith(".log.gz")) return undefined;
  const loop = LOOP_ID.exec(name)?.[0];
  return loop && startOf(loop) ? loop : undefined;
}

/** Loop ids that have a directory under sessions/. */
function sessionLoops(dir: string): string[] {
  if (!existsSync(join(dir, SESSIONS))) return [];
  return readdirSync(join(dir, SESSIONS), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && startOf(entry.name))
    .map((entry) => entry.name);
}

function runsIn(dir: string): Map<string, RunLogs> {
  const runs = new Map<string, RunLogs>();
  const of = (loop: string): RunLogs => {
    const run = runs.get(loop) ?? { logs: [], sessions: false };
    runs.set(loop, run);
    return run;
  };
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const loop = entry.isFile() ? loopOfLog(entry.name) : undefined;
    if (loop) of(loop).logs.push(entry.name);
  }
  for (const loop of sessionLoops(dir)) of(loop).sessions = true;
  return runs;
}

/** Replaces `file` by `file.gz` with the same times. The original goes last, so an interrupted pass is done again by the next one. */
function compress(file: string): void {
  const { atime, mtime } = statSync(file);
  const partial = `${file}.gz.partial`;
  writeFileSync(partial, gzipSync(readFileSync(file)));
  utimesSync(partial, atime, mtime);
  renameSync(partial, `${file}.gz`);
  rmSync(file);
}

/**
 * Compresses the logs of runs that are over and removes those of runs that
 * started more than `maxAgeMonths` ago. A path that fails is reported and
 * the rest goes on; only an unreadable directory throws.
 */
export function pruneLogs(dir: string, options: PruneOptions = {}): PruneResult {
  const result: PruneResult = { compressed: [], removed: [], failed: [] };
  if (!existsSync(dir)) return result;
  const now = options.now ?? new Date();
  const cutoff = new Date(now);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - (options.maxAgeMonths ?? 12));
  const idleSince = now.getTime() - (options.idleHours ?? 24) * HOUR_MS;
  const running = new Set(options.running ?? []);
  const ended = endedLoops(dir);
  const attempt = (path: string, done: string[], act: () => void): void => {
    try {
      act();
      done.push(path);
    } catch (e) {
      result.failed.push(`${path}: ${(e as Error).message}`);
    }
  };
  const remove = (loop: string, run: RunLogs): void => {
    const sessions = join(SESSIONS, loop);
    for (const log of run.logs) attempt(log, result.removed, () => rmSync(join(dir, log)));
    if (run.sessions)
      attempt(sessions, result.removed, () =>
        rmSync(join(dir, sessions), { recursive: true, force: true }),
      );
  };
  const compressRun = (loop: string, run: RunLogs): void => {
    const files = [...run.logs, ...(run.sessions ? filesUnder(dir, join(SESSIONS, loop)) : [])];
    const newest = Math.max(...files.map((file) => statSync(join(dir, file)).mtimeMs));
    if (!ended.has(loop) && newest > idleSince) return;
    for (const file of files.filter((name) => !/\.gz(\.partial)?$/.test(name)))
      attempt(file, result.compressed, () => compress(join(dir, file)));
  };

  for (const [loop, run] of runsIn(dir)) {
    if (running.has(loop)) continue;
    if ((startOf(loop) as Date) < cutoff) remove(loop, run);
    else attempt(loop, [], () => compressRun(loop, run));
  }
  result.compressed.sort();
  result.removed.sort();
  result.failed.sort();
  return result;
}
