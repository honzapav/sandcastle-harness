import { randomUUID } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { LOGS_DIR } from "./logs.mts";

// A lock between processes of this machine. Several runs of one repo start
// at once (the Dispatcher starts them), and every start fast-forwards the
// shared clone and may reinstall the harness under .sandcastle/node_modules:
// two `npm ci` in one directory at once leave a broken install, and a start
// that reads the install while another replaces it runs half of each.
//
// The lock is a directory that is never removed. Holding it is a row of
// generations: a file `<n>.json` naming the holder's pid. Whoever creates the
// generation one above the highest holds the lock. The file is created with
// link() from a temporary one: link is atomic and fails when the name exists,
// so of two processes after the same generation exactly one gets it. Nothing
// is ever taken over by deleting another process's file, where a fresh lock
// could be deleted between the check and the removal.
//
// Generation n is free when `<n>.released` exists, when its holder is not
// alive any more, or when it is older than `staleMs` (a recycled pid). Only
// the holder of a higher generation removes an old one, and never the one
// just below its own. A process that listed the directory before such a
// removal can create a generation that is already gone; so after creating
// one it checks that none is above it.

export class LockTimeoutError extends Error {}

export interface DirLockOptions {
  /** How long to wait for a holder that is alive; default 15 minutes. 0: one try. */
  timeoutMs?: number;
  pollMs?: number;
  /** A holder this old lost the lock even when its pid is alive; default an hour. */
  staleMs?: number;
  /** Called once, when the lock turns out to be held, with the holder's pid. */
  onWait?: (pid: number) => void;
  // Test seams.
  pid?: number;
  alive?: (pid: number) => boolean;
  now?: () => number;
  pause?: (ms: number) => void;
}

interface Holder {
  pid: number;
  at: number;
  token: string;
}

const GENERATION_RE = /^(\d+)\.json$/;
const TEMP_PREFIX = "tmp-";
/** A temporary file left by a process that died between its write and its link. */
const TEMP_MAX_AGE_MS = 60_000;

const pauseSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists, it is just not ours to signal.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function highestGeneration(dir: string): number {
  let max = 0;
  for (const name of readdirSync(dir)) {
    const m = GENERATION_RE.exec(name);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

const exists = (path: string): boolean => statSync(path, { throwIfNoEntry: false }) !== undefined;

/** Who holds generation n, or undefined when it is free. */
function holderOf(
  dir: string,
  n: number,
  alive: (pid: number) => boolean,
  now: number,
  staleMs: number,
): Holder | undefined {
  if (n === 0 || exists(join(dir, `${n}.released`))) return undefined;
  let holder: Holder;
  try {
    holder = JSON.parse(readFileSync(join(dir, `${n}.json`), "utf8")) as Holder;
  } catch {
    return undefined;
  }
  if (!Number.isInteger(holder?.pid) || typeof holder.at !== "number") return undefined;
  if (now - holder.at > staleMs) return undefined;
  return alive(holder.pid) ? holder : undefined;
}

/** Atomic: true when generation n is now ours, false when another process got it first. */
function createGeneration(dir: string, n: number, holder: Holder): boolean {
  const temp = join(dir, `${TEMP_PREFIX}${holder.token}`);
  writeFileSync(temp, JSON.stringify(holder));
  try {
    linkSync(temp, join(dir, `${n}.json`));
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    rmSync(temp, { force: true });
  }
}

/** The holder of generation n removes what is below n - 1 and the temporary files of dead processes. */
function tidy(dir: string, n: number, now: number): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (name.startsWith(TEMP_PREFIX)) {
      const stat = statSync(path, { throwIfNoEntry: false });
      if (stat && now - stat.mtimeMs > TEMP_MAX_AGE_MS) rmSync(path, { force: true });
    } else if (Number.parseInt(name, 10) < n - 1) rmSync(path, { force: true });
  }
}

type Attempt = { generation: number } | { heldBy: number } | "raced";

function attempt(
  dir: string,
  holder: Holder,
  o: Required<Omit<DirLockOptions, "onWait">>,
): Attempt {
  const n = highestGeneration(dir) + 1;
  const current = holderOf(dir, n - 1, o.alive, o.now(), o.staleMs);
  if (current) return { heldBy: current.pid };
  if (!createGeneration(dir, n, holder)) return "raced";
  if (highestGeneration(dir) !== n) {
    // A generation that was already removed, created from a stale listing:
    // the file is nobody's, the higher one stands.
    rmSync(join(dir, `${n}.json`), { force: true });
    return "raced";
  }
  tidy(dir, n, o.now());
  return { generation: n };
}

/**
 * Takes the lock `dir`, waiting while a live process holds it. Returns the
 * release, which may be called more than once. Throws LockTimeoutError when
 * the holder outlasts `timeoutMs`.
 */
export function acquireDirLock(dir: string, options: DirLockOptions = {}): () => void {
  const o = {
    timeoutMs: 15 * 60_000,
    pollMs: 200,
    staleMs: 60 * 60_000,
    pid: process.pid,
    alive: processAlive,
    now: Date.now,
    pause: pauseSync,
    ...options,
  };
  mkdirSync(dir, { recursive: true });
  const holder: Holder = { pid: o.pid, at: o.now(), token: `${o.pid}-${randomUUID()}` };
  const deadline = o.now() + o.timeoutMs;
  let announced = false;
  for (;;) {
    const result = attempt(dir, { ...holder, at: o.now() }, o);
    if (result !== "raced" && "generation" in result) {
      const marker = join(dir, `${result.generation}.released`);
      return () => {
        if (!exists(marker)) writeFileSync(marker, holder.token);
      };
    }
    if (result !== "raced") {
      if (!announced) options.onWait?.(result.heldBy);
      announced = true;
      if (o.now() >= deadline)
        throw new LockTimeoutError(
          `${dir} is held by process ${result.heldBy} and did not come free in ${Math.round(o.timeoutMs / 1000)} s`,
        );
      o.pause(o.pollMs);
    }
    // Raced: another process is taking the same generation; look again at once.
  }
}

/** Runs `fn` holding the lock. `fn` gets the release, for a hand-over that must free the lock before it returns. */
export function withDirLock<T>(
  dir: string,
  fn: (release: () => void) => T,
  options: DirLockOptions = {},
): T {
  const release = acquireDirLock(dir, options);
  try {
    return fn(release);
  } finally {
    release();
  }
}

/** Lock of everything a start changes in the shared clone: its checkout and the harness install. */
export const UPDATE_LOCK_PATH = `${LOGS_DIR}/update-lock`;

export function withUpdateLock<T>(
  rootDir: string,
  fn: (release: () => void) => T,
  options: DirLockOptions = {},
): T {
  return withDirLock(join(rootDir, UPDATE_LOCK_PATH), fn, options);
}
