import { execFileSync } from "node:child_process";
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
// alive any more, or when it is older than `staleMs`. A holder is its pid and
// the time that process started: a pid the system gave to another process, or
// one from before a reboot, is not the holder. Only
// the holder of a higher generation removes an old one, and never the one
// just below its own. A process that listed the directory before such a
// removal can create a generation that is already gone; so after creating
// one it checks that none is above it.
//
// A holder that lost the lock by age does not know: before every step that
// changes something it asks `assertHeld()`.
//
// templates/bootstrap.sh takes the same lock with the same files from bash,
// and hands it to the launcher it starts (adoptDirLock).

export class LockTimeoutError extends Error {}
/** The lock was taken over (this holder got older than `staleMs`) or released. */
export class LockLostError extends Error {}

/** The release of a held lock; calling it more than once is fine. */
export interface DirLock {
  (): void;
  readonly dir: string;
  readonly generation: number;
  /** False once released, or once another process holds a higher generation. */
  held(): boolean;
  /** Throws LockLostError when the lock is not held any more. */
  assertHeld(): void;
}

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
  startedAt?: (pid: number) => string | undefined;
  now?: () => number;
  pause?: (ms: number) => void;
}

interface Holder {
  pid: number;
  at: number;
  token: string;
  /** When the process started (processStartedAt). Absent or empty: pid only. */
  started?: string;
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

/**
 * Linux: `<boot id>:<start time>` of the process, the start time in clock
 * ticks since boot (field 22 of /proc/<pid>/stat). Exact and the same at
 * every read, where `ps -o lstart=` there is worked out from the uptime and
 * can differ by a second between two calls. Undefined when the process does
 * not exist or /proc cannot say.
 */
export function procStartedAt(pid: number, procRoot = "/proc"): string | undefined {
  try {
    const stat = readFileSync(join(procRoot, String(pid), "stat"), "utf8");
    // The command name (field 2) is in parentheses and may hold spaces and
    // parentheses itself: the fields are counted from the last `)`.
    const close = stat.lastIndexOf(")");
    const ticks =
      close < 0
        ? undefined
        : stat
            .slice(close + 1)
            .trim()
            .split(/\s+/)[19];
    const bootId = readFileSync(join(procRoot, "sys/kernel/random/boot_id"), "utf8").trim();
    if (ticks === undefined || !/^[0-9]+$/.test(ticks) || bootId === "") return undefined;
    return `${bootId}:${ticks}`;
  } catch {
    return undefined;
  }
}

/**
 * When the process started, or undefined when it does not exist or the
 * system cannot say: on Linux from /proc (procStartedAt), elsewhere what
 * `ps -o lstart=` prints, whitespace collapsed. The same pid with another
 * start is another process. templates/bootstrap.sh writes the same value
 * (`lock_started`).
 */
export function processStartedAt(
  pid: number,
  system: { platform?: string; procRoot?: string } = {},
): string | undefined {
  if ((system.platform ?? process.platform) === "linux") return procStartedAt(pid, system.procRoot);
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, LC_ALL: "C" },
      timeout: 5_000,
    });
    return out.trim().replace(/\s+/g, " ") || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the process a record names (pid and, when recorded, its start) is
 * still that process. When the start is not on record (absent or empty) or
 * the system cannot say it now, the pid decides.
 */
export function sameProcessAlive(
  record: { pid: number; started?: string },
  alive: (pid: number) => boolean = processAlive,
  startedAt: (pid: number) => string | undefined = processStartedAt,
): boolean {
  if (!alive(record.pid)) return false;
  if (record.started === undefined || record.started === "") return true;
  const now = startedAt(record.pid);
  return now === undefined || now === "" || now === record.started;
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
  startedAt: (pid: number) => string | undefined,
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
  return sameProcessAlive(holder, alive, startedAt) ? holder : undefined;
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
  const current = holderOf(dir, n - 1, o.alive, o.now(), o.staleMs, o.startedAt);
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
export function acquireDirLock(dir: string, options: DirLockOptions = {}): DirLock {
  const o = {
    timeoutMs: 15 * 60_000,
    pollMs: 200,
    staleMs: 60 * 60_000,
    pid: process.pid,
    alive: processAlive,
    startedAt: processStartedAt,
    now: Date.now,
    pause: pauseSync,
    ...options,
  };
  mkdirSync(dir, { recursive: true });
  const started = o.startedAt(o.pid) || undefined;
  const holder: Holder = {
    pid: o.pid,
    at: o.now(),
    token: `${o.pid}-${randomUUID()}`,
    ...(started === undefined ? {} : { started }),
  };
  const deadline = o.now() + o.timeoutMs;
  let announced = false;
  for (;;) {
    const result = attempt(dir, { ...holder, at: o.now() }, o);
    if (result !== "raced" && "generation" in result)
      return lockHandle(dir, result.generation, holder.token);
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

function lockHandle(dir: string, generation: number, token: string): DirLock {
  const marker = join(dir, `${generation}.released`);
  const held = (): boolean => {
    if (exists(marker)) return false;
    try {
      const holder = JSON.parse(readFileSync(join(dir, `${generation}.json`), "utf8")) as Holder;
      return holder.token === token && highestGeneration(dir) === generation;
    } catch {
      return false;
    }
  };
  const release = (): void => {
    if (!exists(marker)) writeFileSync(marker, token);
  };
  return Object.assign(release, {
    dir,
    generation,
    held,
    assertHeld: (): void => {
      if (!held())
        throw new LockLostError(
          `${dir} is not held by this process any more (generation ${generation} was released or taken over); nothing further was changed.`,
        );
    },
  });
}

/**
 * The lock another program took for this one and named by its generation
 * (bootstrap.sh for the launcher, a launcher for the copy it hands over to):
 * the handle of that generation when it is still the held one, otherwise
 * undefined. The holder's pid stays the one that took it, which is this
 * process (exec) or its waiting parent.
 */
export function adoptDirLock(dir: string, generation: number): DirLock | undefined {
  if (!Number.isInteger(generation) || generation < 1) return undefined;
  try {
    const holder = JSON.parse(readFileSync(join(dir, `${generation}.json`), "utf8")) as Holder;
    if (typeof holder?.token !== "string") return undefined;
    const lock = lockHandle(dir, generation, holder.token);
    return lock.held() ? lock : undefined;
  } catch {
    return undefined;
  }
}

/** Runs `fn` holding the lock. `fn` gets the lock, for a hand-over that passes it on or frees it before it returns. */
export function withDirLock<T>(
  dir: string,
  fn: (lock: DirLock) => T,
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

/** Lock of the image check and build of a start (cli.mts): one build of a tag at a time. */
export const IMAGE_LOCK_PATH = `${LOGS_DIR}/image-lock`;

/** Carries the generation of an update lock taken for the process that reads it. */
export const UPDATE_LOCK_ENV = "SANDCASTLE_UPDATE_LOCK";

export function withUpdateLock<T>(
  rootDir: string,
  fn: (lock: DirLock) => T,
  options: DirLockOptions = {},
): T {
  return withDirLock(join(rootDir, UPDATE_LOCK_PATH), fn, options);
}
