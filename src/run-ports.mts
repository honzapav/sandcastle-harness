import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  HOST_POST_STOP_CLAIM_FILE,
  HOST_POST_STOP_CLAIM_PATH,
  hostPostStopState,
} from "./host.mts";
import { DEFAULT_RUN_ID, RUN_ID_ENV } from "./run-id.mts";
import { liveStartMarker, tmuxSessionAlive } from "./run-state.mts";
import { acquireDirLock, type DirLockOptions } from "./update-lock.mts";

// Host ports of a run. A repo with a database starts it in hostPreStart on a
// fixed port; two runs on one machine would start it twice on that port. A
// run therefore gets ports of its own: one for its database and a block of
// ten after it (a local supabase stack publishes that many), handed to the
// repo's host commands and to the sandbox as variables.
//
// A port is the machine's, not the repo's, and a port handed out is not
// listened on until hostPreStart has brought the stack up, minutes later. So
// a bind check alone would hand the same free port to two starts. The ports
// are reserved in one registry per user, changed only under a lock
// (update-lock.mts): a start takes the lock, drops the reservations of runs
// that are over, picks the first slot no live run holds and nothing listens
// on, writes its reservation and lets go.
//
// A reservation is held by the run, not by the launcher that made it: it
// holds while the run has a tmux session or is starting (run-state.mts). The
// ports are also written into the run's directory at the reservation, before
// hostPreStart: `stop` and the cleanup of a run whose registry entry is gone
// read them there, and a restart of the run takes the same ports again while
// its stack may still be listening on them.
//
// The default range is below the ports an OS hands to outgoing connections
// on its own (macOS 49152-65535, Linux 32768-60999): a port from there can be
// free at the reservation and taken a minute later.

export interface PortRange {
  from: number;
  to: number;
}

/** `runPorts` of a config that does not set it. */
export const DEFAULT_RUN_PORTS: PortRange = { from: 21000, to: 21999 };
/** Ports after the database port: SANDCASTLE_PORT_BASE .. SANDCASTLE_PORT_BASE + 9. */
export const RUN_PORT_BLOCK = 10;
/** What one run holds: its database port and the block. */
export const RUN_PORT_SLOT = 1 + RUN_PORT_BLOCK;

export const DB_NAME_ENV = "SANDCASTLE_DB_NAME";
export const DB_PORT_ENV = "SANDCASTLE_DB_PORT";
export const PORT_BASE_ENV = "SANDCASTLE_PORT_BASE";
/** What hostPreStart, hostPostStop and the sandbox get about the run they belong to. */
export const RUN_ENV_NAMES = [RUN_ID_ENV, DB_NAME_ENV, DB_PORT_ENV, PORT_BASE_ENV] as const;

export class RunPortsError extends Error {}

export interface RunPorts {
  dbPort: number;
  portBase: number;
}

/** A reservation: which run holds the slot starting at `dbPort`, and how to tell whether it is over. */
export interface PortHolder {
  dbPort: number;
  project: string;
  runId: string;
  /** The shared clone the run was started in; with runId it names the run on this machine. */
  repoRoot: string;
  /** tmux socket and session of the run. */
  tmux: string;
  at: string;
}

/** The record of a run's ports in its directory (`portsFile`). */
interface RunPortsRecord {
  runId: string;
  dbName: string;
  dbPort: number;
  portBase: number;
  reservedAt: string;
}

export function runEnv(project: string, runId: string, ports: RunPorts): Record<string, string> {
  return {
    [RUN_ID_ENV]: runId,
    [DB_NAME_ENV]: `${project}-${runId}`,
    [DB_PORT_ENV]: String(ports.dbPort),
    [PORT_BASE_ENV]: String(ports.portBase),
  };
}

const RUN_ENV_VALUE: Record<(typeof RUN_ENV_NAMES)[number], RegExp> = {
  [RUN_ID_ENV]: /^r(?:0|[1-9][0-9]*)$/,
  [DB_NAME_ENV]: /^[a-z0-9][a-z0-9-]*$/,
  [DB_PORT_ENV]: /^[0-9]{1,5}$/,
  [PORT_BASE_ENV]: /^[0-9]{1,5}$/,
};

/**
 * The run's variables as the launcher exported them into the tmux session.
 * All four or none: a start that reserved nothing (run r0 of a repo without
 * perRunDatabase) passes none, and its hooks and sandbox get what they
 * always got.
 */
export function runEnvFrom(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of RUN_ENV_NAMES) {
    const value = env[name];
    if (value === undefined || !RUN_ENV_VALUE[name].test(value)) return {};
    out[name] = value;
  }
  return out;
}

/**
 * `env` with exactly the run's variables: the ones a caller's environment
 * happens to carry (a start from inside another run) are dropped first.
 */
export function withRunEnv(
  env: NodeJS.ProcessEnv,
  vars: Record<string, string>,
): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const name of RUN_ENV_NAMES) delete out[name];
  return { ...out, ...vars };
}

/**
 * Shell lines that give the tmux session the run's variables. A session
 * inherits the environment of the tmux server, so a start that passes none
 * unsets them. The values are a run id, a project id and port numbers
 * (runEnvFrom checks the shapes), safe inside single quotes.
 */
export function runEnvShellLines(vars: Record<string, string>): string[] {
  const set = runEnvFrom(vars);
  if (Object.keys(set).length === 0) return [`unset ${RUN_ENV_NAMES.join(" ")}`];
  return RUN_ENV_NAMES.map((name) => `export ${name}='${set[name]}'`);
}

/** `$NAME` and `${NAME}` of the run's variables in a config value; every other `$` stays. */
export function expandRunEnv(value: string, env: Record<string, string>): string {
  return value.replace(
    /\$(?:\{(SANDCASTLE_[A-Z_]+)\}|(SANDCASTLE_[A-Z_]+))/g,
    (whole, braced, bare) => env[(braced ?? bare) as string] ?? whole,
  );
}

/** An address family this machine does not have cannot hold the port. */
const NO_SUCH_ADDRESS = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT", "EINVAL"]);

function bindable(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", (e: NodeJS.ErrnoException) => resolve(NO_SUCH_ADDRESS.has(e.code ?? "")));
    server.listen({ port, host, ipv6Only: host.includes(":") }, () =>
      server.close(() => resolve(true)),
    );
  });
}

/**
 * True when nothing listens on the port: on either loopback, where a host
 * service binds, and on every address, where Docker publishes.
 */
export async function portIsFree(port: number): Promise<boolean> {
  for (const host of ["127.0.0.1", "::1", "0.0.0.0", "::"])
    if (!(await bindable(port, host))) return false;
  return true;
}

/** A run holds its ports while it has a tmux session or is starting. */
function holderAlive(holder: PortHolder): boolean {
  return (
    tmuxSessionAlive(holder.tmux) || liveStartMarker(holder.repoRoot, holder.runId) !== undefined
  );
}

/**
 * A run that is over holds its ports on while its hostPostStop failed or
 * never finished: the stack hostPreStart brought up may still listen on
 * them, and a cleanup needs them to take it down. The claim is where
 * run-dir.mts places it, which this module cannot import (run-dir.mts reads
 * egress.mts, which reads this one); run-ports.test.mts holds the two together.
 */
function stackMayBeUp(holder: PortHolder): boolean {
  const claim =
    holder.runId === DEFAULT_RUN_ID
      ? HOST_POST_STOP_CLAIM_PATH
      : `.sandcastle/runs/${holder.runId}/${HOST_POST_STOP_CLAIM_FILE}`;
  try {
    return ["failed", "running", "abandoned"].includes(hostPostStopState(holder.repoRoot, claim));
  } catch {
    return false;
  }
}

/** Per user: ports are the machine's, whichever repo asks. */
export function runPortsStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.SANDCASTLE_STATE_DIR || join(env.HOME || homedir(), ".cache", "sandcastle", "run-ports")
  );
}

const REGISTRY = "ports.json";

function readRegistry(stateDir: string): PortHolder[] {
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, REGISTRY), "utf8")) as {
      reservations?: unknown;
    };
    if (!Array.isArray(parsed.reservations)) return [];
    return parsed.reservations.filter(isPortHolder);
  } catch {
    // No registry yet, or a torn one: nothing is known to be reserved, and
    // the bind check still refuses a port something listens on.
    return [];
  }
}

function isPortHolder(value: unknown): value is PortHolder {
  if (typeof value !== "object" || value === null) return false;
  const holder = value as Record<string, unknown>;
  return (
    Number.isInteger(holder.dbPort) &&
    ["runId", "repoRoot", "tmux"].every((key) => typeof holder[key] === "string")
  );
}

/** Written aside and renamed in, so a reader never sees half of it. */
function writeRegistry(stateDir: string, reservations: PortHolder[]): void {
  const aside = join(stateDir, `${REGISTRY}.${process.pid}.tmp`);
  writeFileSync(aside, `${JSON.stringify({ reservations }, null, 2)}\n`);
  renameSync(aside, join(stateDir, REGISTRY));
}

interface RunKey {
  repoRoot: string;
  runId: string;
  stateDir?: string;
}

function readRecord(repoRoot: string, portsFile: string, runId: string): RunPorts | undefined {
  try {
    const record = JSON.parse(readFileSync(join(repoRoot, portsFile), "utf8")) as RunPortsRecord;
    if (record?.runId !== runId || !Number.isInteger(record.dbPort)) return undefined;
    return { dbPort: record.dbPort, portBase: record.dbPort + 1 };
  } catch {
    return undefined;
  }
}

function writeRecord(options: ReserveOptions, ports: RunPorts): void {
  if (options.portsFile === undefined) return;
  const path = join(options.repoRoot, options.portsFile);
  const record: RunPortsRecord = {
    runId: options.runId,
    dbName: `${options.project}-${options.runId}`,
    dbPort: ports.dbPort,
    portBase: ports.portBase,
    reservedAt: new Date().toISOString(),
  };
  mkdirSync(dirname(path), { recursive: true });
  const aside = `${path}.${process.pid}.tmp`;
  writeFileSync(aside, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(aside, path);
}

const sameRun = (holder: PortHolder, key: RunKey): boolean =>
  holder.repoRoot === key.repoRoot && holder.runId === key.runId;

const overlaps = (a: number, b: number): boolean => Math.abs(a - b) < RUN_PORT_SLOT;

export interface ReserveOptions extends RunKey {
  project: string;
  tmux: string;
  range: PortRange;
  /** Where the run's ports are recorded, relative to repoRoot (run-dir.mts); none: not recorded. */
  portsFile?: string;
  /** Test seams; production binds the port and asks tmux and the start markers. */
  isFree?: (port: number) => Promise<boolean>;
  alive?: (holder: PortHolder) => boolean;
  lock?: DirLockOptions;
}

async function slotIsFree(start: number, isFree: (port: number) => Promise<boolean>) {
  for (let port = start; port < start + RUN_PORT_SLOT; port++)
    if (!(await isFree(port))) return false;
  return true;
}

/**
 * Reserves the ports of a run and returns them. Throws RunPortsError when
 * the range has no slot left.
 */
export async function reserveRunPorts(options: ReserveOptions): Promise<RunPorts> {
  const stateDir = options.stateDir ?? runPortsStateDir();
  const isFree = options.isFree ?? portIsFree;
  const going = options.alive ?? holderAlive;
  const alive = (holder: PortHolder): boolean => going(holder) || stackMayBeUp(holder);
  const { from, to } = options.range;
  mkdirSync(stateDir, { recursive: true });
  const release = acquireDirLock(join(stateDir, "lock"), options.lock);
  try {
    // The run's own earlier reservation goes: a restart reserves again.
    const live = readRegistry(stateDir).filter((h) => !sameRun(h, options) && alive(h));
    const reserve = (dbPort: number): RunPorts => {
      const ports = { dbPort, portBase: dbPort + 1 };
      writeRegistry(stateDir, [
        ...live,
        {
          dbPort,
          project: options.project,
          runId: options.runId,
          repoRoot: options.repoRoot,
          tmux: options.tmux,
          at: new Date().toISOString(),
        },
      ]);
      return ports;
    };
    // The ports the run had: its stack may still be up on them (a restart
    // after a crash, before hostPostStop), so they are not asked to be free,
    // only not to be another live run's.
    const recorded =
      options.portsFile === undefined
        ? undefined
        : readRecord(options.repoRoot, options.portsFile, options.runId);
    if (
      recorded &&
      recorded.dbPort >= from &&
      recorded.dbPort + RUN_PORT_SLOT - 1 <= to &&
      !live.some((h) => overlaps(h.dbPort, recorded.dbPort))
    )
      return reserve(recorded.dbPort);
    let start = from;
    while (start + RUN_PORT_SLOT - 1 <= to) {
      const holder = live.find((h) => overlaps(h.dbPort, start));
      if (holder) {
        // Right after the slot it holds: another repo's range may be offset against this one.
        start = holder.dbPort + RUN_PORT_SLOT;
        continue;
      }
      if (!(await slotIsFree(start, isFree))) {
        start += RUN_PORT_SLOT;
        continue;
      }
      const ports = reserve(start);
      writeRecord(options, ports);
      return ports;
    }
    writeRegistry(stateDir, live);
    throw new RunPortsError(
      `No free block of ${RUN_PORT_SLOT} ports in ${from}-${to} (runPorts): ${live.length} run${live.length === 1 ? "" : "s"} on this machine hold ports, the rest is in use. Widen runPorts in .sandcastle/config.json or stop a run.`,
    );
  } finally {
    release();
  }
}

/** Every reservation on record, of runs that are over too; whether a holder is going on is the caller's to find out (cleanup.mts). */
export function portHolders(stateDir: string = runPortsStateDir()): PortHolder[] {
  return readRegistry(stateDir);
}

/**
 * The ports a run holds, or undefined when none are known: from the registry,
 * and when its entry is gone (dropped as over by another start) from the
 * record in the run's directory, when `portsFile` names it.
 */
export function reservedRunPorts(key: RunKey & { portsFile?: string }): RunPorts | undefined {
  const holder = readRegistry(key.stateDir ?? runPortsStateDir()).find((h) => sameRun(h, key));
  if (holder) return { dbPort: holder.dbPort, portBase: holder.dbPort + 1 };
  return key.portsFile === undefined
    ? undefined
    : readRecord(key.repoRoot, key.portsFile, key.runId);
}

/** Gives the run's ports back; nothing when it holds none. */
export function releaseRunPorts(key: RunKey & { lock?: DirLockOptions }): void {
  const stateDir = key.stateDir ?? runPortsStateDir();
  mkdirSync(stateDir, { recursive: true });
  const release = acquireDirLock(join(stateDir, "lock"), key.lock);
  try {
    const all = readRegistry(stateDir);
    const rest = all.filter((h) => !sameRun(h, key));
    if (rest.length !== all.length) writeRegistry(stateDir, rest);
  } finally {
    release();
  }
}
