import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

// Housekeeping of .sandcastle/logs/: the detailed logs of a run stay on the
// machine it ran on, compressed once the run is over and removed after
// `maxAgeMonths`. A run's logs are the files that carry its loop id: the
// agent logs `<branch>-<loop id>-<name>.log` and the archived sessions under
// `sessions/<loop id>/`. Everything else is left alone: runs.jsonl and
// prompts/ (the record, which names the logs), loop.log and egress.log (one
// file every loop appends to), and any file without a loop id in its name.
//
// A numbered run (run-dir.mts) has a directory of its own, `runs/<run id>/`,
// laid out the same way; a prune goes through those too, and removes such a
// directory whole once nothing in it changed for `maxAgeMonths`.
//
// A pass runs at loop start, so it must not hold the start up: files are
// read and written as streams (the supervisor's signal handlers keep
// running), and a pass ends after `budgetMs` or when the caller says stop.
// What is left is done by the next start.

export const LOGS_DIR = ".sandcastle/logs";
const SESSIONS = "sessions";
const RECORDS = "runs.jsonl";
/** Files every loop appends to; never a run's own, whatever their name holds. */
const SHARED_LOGS = new Set(["loop.log", "egress.log"]);
// `<branch>-<loop id>-<name>.log[.gz]`: the id sits before the agent's name
// (worker-1-2, review-1), which holds no id itself. The branch may: a branch
// named after a date must not pass for the run's start, so the last id wins.
const AGENT_LOG = /^.*-(\d{8}T\d{6}Z)-[^/]+?\.log(?:\.gz)?$/;
const PARTIAL = ".gz.partial";
/** Logs of the numbered runs (run-dir.mts): `runs/<run id>/`, each laid out like the directory itself. */
export const RUN_LOGS = "runs";
const RUN_ID = /^r[1-9][0-9]*$/;
const HOUR_MS = 60 * 60 * 1000;
/** A partial copy this old belongs to no pass that is still going on. */
const PARTIAL_ORPHAN_MS = 10 * 60 * 1000;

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
  /** One pass works at most this long; the rest waits for the next pass. */
  budgetMs?: number;
  /** The clock `budgetMs` is measured on. */
  clock?: () => number;
  /** Asked before every file: true ends the pass (the loop is stopping). */
  stop?: () => boolean;
}

export interface PruneResult {
  /** Files replaced by their `.gz`, relative to the directory. */
  compressed: string[];
  /** Files and session directories removed, relative to the directory. */
  removed: string[];
  /** Paths that could not be compressed or removed, with the reason. */
  failed: string[];
  /** The pass ended on its budget or on `stop` with work left. */
  unfinished: boolean;
}

/** The loop's start, read back from its id (runlog.mts `loopId`); undefined when it is no date. */
function startOf(loop: string): Date | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(loop);
  if (!m) return undefined;
  const at = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

/** The loop and type of one runs.jsonl line; undefined for a torn or foreign line. */
function recordOf(line: string): { loop: string; type: string } | undefined {
  if (!line) return undefined;
  try {
    const { loop, type } = JSON.parse(line) as { loop?: unknown; type?: unknown };
    return typeof loop === "string" && typeof type === "string" ? { loop, type } : undefined;
  } catch {
    return undefined;
  }
}

/** Loop ids whose last record in runs.jsonl is `loop-end`; the file is read line by line. */
async function endedLoops(dir: string): Promise<Set<string>> {
  const last = new Map<string, string>();
  const file = join(dir, RECORDS);
  if (!existsSync(file)) return new Set();
  try {
    for await (const line of createInterface({ input: createReadStream(file, "utf8") })) {
      const record = recordOf(line);
      if (record) last.set(record.loop, record.type);
    }
  } catch {
    // What was read before the failure still says which runs ended.
  }
  return new Set([...last].filter(([, type]) => type === "loop-end").map(([loop]) => loop));
}

/** Every file under `dir/prefix`, relative to `dir`. */
async function filesUnder(dir: string, prefix: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const path = join(prefix, entry.name);
    if (entry.isDirectory()) found.push(...(await filesUnder(dir, path)));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

interface RunLogs {
  loop: string;
  startedAt: Date;
  /** Agent logs at the top of the directory. */
  logs: string[];
  /** The run has a directory under sessions/. */
  sessions: boolean;
}

/** The loop id in an agent log's name; undefined for any other file. */
function loopOfLog(name: string): string | undefined {
  if (SHARED_LOGS.has(name)) return undefined;
  const loop = AGENT_LOG.exec(name)?.[1];
  return loop && startOf(loop) ? loop : undefined;
}

/** Loop ids that have a directory under sessions/. */
async function sessionLoops(dir: string): Promise<string[]> {
  if (!existsSync(join(dir, SESSIONS))) return [];
  const entries = await readdir(join(dir, SESSIONS), { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && startOf(entry.name))
    .map((entry) => entry.name);
}

/** The runs that left logs, oldest first. */
async function runsIn(dir: string): Promise<RunLogs[]> {
  const runs = new Map<string, RunLogs>();
  const of = (loop: string): RunLogs => {
    const run = runs.get(loop) ?? {
      loop,
      startedAt: startOf(loop) as Date,
      logs: [],
      sessions: false,
    };
    runs.set(loop, run);
    return run;
  };
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const loop = entry.isFile() ? loopOfLog(entry.name) : undefined;
    if (loop) of(loop).logs.push(entry.name);
  }
  for (const loop of await sessionLoops(dir)) of(loop).sessions = true;
  return [...runs.values()].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
}

/** Partial copies a pass left when it was cut short: at the top and under sessions/. */
async function orphanPartials(dir: string, before: number): Promise<string[]> {
  const top = (await readdir(dir, { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  const nested = existsSync(join(dir, SESSIONS)) ? await filesUnder(dir, SESSIONS) : [];
  const orphans: string[] = [];
  for (const path of [...top, ...nested].filter((name) => name.endsWith(PARTIAL))) {
    if ((await stat(join(dir, path))).mtimeMs < before) orphans.push(path);
  }
  return orphans;
}

/** Replaces `file` by `file.gz` with the same times. The original goes last, so an interrupted pass is done again by the next one. */
async function compress(file: string): Promise<void> {
  const { atime, mtime } = await stat(file);
  const partial = `${file}${PARTIAL}`;
  await pipeline(createReadStream(file), createGzip(), createWriteStream(partial));
  await utimes(partial, atime, mtime);
  await rename(partial, `${file}.gz`);
  await rm(file);
}

/** One pass: what it may still do, and what it did. */
interface Pass {
  dir: string;
  result: PruneResult;
  /** Runs `act` on `path` unless the pass is over; a failure is reported, not thrown. */
  attempt(path: string, done: string[], act: () => Promise<void>): Promise<void>;
}

/**
 * The pass over `dir`, one of the directories of a prune (the shared one,
 * then each numbered run's). `result` is the whole prune's and `prefix` is
 * where `dir` sits in it, so every path is reported relative to the shared
 * directory and the budget is one for all of them.
 */
function passOver(dir: string, prefix: string, result: PruneResult, over: () => boolean): Pass {
  const at = (path: string): string => (prefix ? join(prefix, path) : path);
  return {
    dir,
    result,
    async attempt(path, done, act) {
      if (over()) return;
      try {
        await act();
        done.push(at(path));
      } catch (e) {
        result.failed.push(`${at(path)}: ${(e as Error).message}`);
      }
    },
  };
}

async function removeRun(pass: Pass, run: RunLogs): Promise<void> {
  const { dir, result } = pass;
  const sessions = join(SESSIONS, run.loop);
  for (const log of run.logs) await pass.attempt(log, result.removed, () => rm(join(dir, log)));
  if (run.sessions)
    await pass.attempt(sessions, result.removed, () =>
      rm(join(dir, sessions), { recursive: true, force: true }),
    );
}

/** Compresses the run's logs when it is over: it wrote its end, or its logs are idle since `idleSince`. */
async function compressRun(
  pass: Pass,
  run: RunLogs,
  ended: boolean,
  idleSince: number,
): Promise<void> {
  const { dir, result } = pass;
  try {
    const sessions = run.sessions ? await filesUnder(dir, join(SESSIONS, run.loop)) : [];
    const files = [...run.logs, ...sessions].filter((name) => !name.endsWith(PARTIAL));
    const times = await Promise.all(files.map((file) => stat(join(dir, file))));
    if (!ended && Math.max(...times.map((s) => s.mtimeMs)) > idleSince) return;
    for (const file of files.filter((name) => !name.endsWith(".gz")))
      await pass.attempt(file, result.compressed, () => compress(join(dir, file)));
  } catch (e) {
    result.failed.push(`${run.loop}: ${(e as Error).message}`);
  }
}

/** One directory of logs: orphan partials, then its runs, oldest first. */
async function pruneDirectory(
  pass: Pass,
  now: Date,
  cutoff: Date,
  options: PruneOptions,
): Promise<void> {
  const { dir, result } = pass;
  const idleSince = now.getTime() - (options.idleHours ?? 24) * HOUR_MS;
  const running = new Set(options.running ?? []);
  for (const partial of await orphanPartials(dir, now.getTime() - PARTIAL_ORPHAN_MS))
    await pass.attempt(partial, result.removed, () => rm(join(dir, partial)));
  const ended = await endedLoops(dir);
  const runs = (await runsIn(dir)).filter((run) => !running.has(run.loop));
  for (const run of runs) {
    if (result.unfinished) break;
    if (run.startedAt < cutoff) await removeRun(pass, run);
    else await compressRun(pass, run, ended.has(run.loop), idleSince);
  }
}

/** The log directories of numbered runs under `dir`: `runs/r<number>`. */
async function numberedRunDirs(dir: string): Promise<string[]> {
  if (!existsSync(join(dir, RUN_LOGS))) return [];
  const entries = await readdir(join(dir, RUN_LOGS), { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && RUN_ID.test(entry.name))
    .map((entry) => join(RUN_LOGS, entry.name))
    .sort();
}

/**
 * A numbered run writes its own loop.log, egress.log, runs.jsonl and
 * prompts/, and nothing appends to them once it is over: when no file of the
 * directory changed since `cutoff`, the whole directory goes.
 */
async function removeIfOld(pass: Pass, path: string, cutoff: Date): Promise<void> {
  const { dir, result } = pass;
  try {
    const files = await filesUnder(dir, path);
    // The directory's own time moves when a file in it is removed (by this
    // pass, say), so it counts only for a directory with no file yet.
    const times = await Promise.all(
      (files.length > 0 ? files : [path]).map(
        async (file) => (await stat(join(dir, file))).mtimeMs,
      ),
    );
    if (Math.max(...times) >= cutoff.getTime()) return;
  } catch (e) {
    result.failed.push(`${path}: ${(e as Error).message}`);
    return;
  }
  await pass.attempt(path, result.removed, () => rm(join(dir, path), { recursive: true }));
}

/**
 * Compresses the logs of runs that are over and removes those of runs that
 * started more than `maxAgeMonths` ago, oldest run first: in `dir` and in the
 * directory of every numbered run under `dir/runs/`. A path that fails is
 * reported and the rest goes on; only an unreadable directory throws.
 */
export async function pruneLogs(dir: string, options: PruneOptions = {}): Promise<PruneResult> {
  const result: PruneResult = { compressed: [], removed: [], failed: [], unfinished: false };
  if (!existsSync(dir)) return result;
  const clock = options.clock ?? Date.now;
  const startedAt = clock();
  const budgetMs = options.budgetMs ?? 30_000;
  // Asked once before every file, so a pass never starts a file it has no time for.
  const over = (): boolean => {
    if (result.unfinished) return true;
    result.unfinished = Boolean(options.stop?.()) || clock() - startedAt >= budgetMs;
    return result.unfinished;
  };
  const now = options.now ?? new Date();
  const cutoff = new Date(now);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - (options.maxAgeMonths ?? 12));

  const shared = passOver(dir, "", result, over);
  await pruneDirectory(shared, now, cutoff, options);
  for (const path of await numberedRunDirs(dir)) {
    if (result.unfinished) break;
    await pruneDirectory(passOver(join(dir, path), path, result, over), now, cutoff, options);
    if (!result.unfinished) await removeIfOld(shared, path, cutoff);
  }
  result.compressed.sort();
  result.removed.sort();
  result.failed.sort();
  return result;
}
