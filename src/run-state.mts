import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LOGS_DIR } from "./logs.mts";
import { parseRunId } from "./run-id.mts";
import { processAlive, processStartedAt, sameProcessAlive } from "./update-lock.mts";

// Which runs of a repo are going on. A run that loops has a tmux session. A
// run that is starting has none yet: between the moment its launcher lets go
// of the update lock and the moment the session exists it builds the image
// and runs hostPreStart, for minutes. Another start that looked only at tmux
// would reinstall the harness under it. So a start writes a marker while it
// holds the update lock (update-lock.mts) and removes it when it ends, with
// or without a session. The marker names the launcher's pid and when that
// process started; it counts while that process lives, so a launcher that was
// killed leaves nothing to clean up.
//
// The markers live under the shared logs directory, not in the run's
// directory: a marker says the run is starting before its directory is
// anyone's business, and it must not keep a removed directory alive.

/** Start markers of the repo's runs, relative to the shared clone: `<run id>.json`. */
export const STARTS_DIR = `${LOGS_DIR}/starts`;

export interface StartMarker {
  runId: string;
  pid: number;
  /** When the launcher started (`ps -o lstart=`); absent when ps could not say. */
  started?: string;
  at: string;
  /** The theme a `run` of the Dispatcher starts the run on: known from the start on, before any launch record. */
  theme?: string;
}

export interface ProcessProbe {
  alive?: (pid: number) => boolean;
  startedAt?: (pid: number) => string | undefined;
}

export function startMarkerPath(repoRoot: string, runId: string): string {
  return join(repoRoot, STARTS_DIR, `${parseRunId(runId)}.json`);
}

function readMarker(path: string): StartMarker | undefined {
  try {
    const marker = JSON.parse(readFileSync(path, "utf8")) as StartMarker;
    return Number.isInteger(marker?.pid) && typeof marker.runId === "string" ? marker : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Marks the run as starting, by this process. Call it holding the update
 * lock. Returns the removal, which leaves a marker another launcher wrote
 * over this one and may be called more than once.
 */
export function writeStartMarker(
  repoRoot: string,
  runId: string,
  options: { pid?: number; startedAt?: (pid: number) => string | undefined; theme?: string } = {},
): () => void {
  const pid = options.pid ?? process.pid;
  const started = (options.startedAt ?? processStartedAt)(pid);
  const path = startMarkerPath(repoRoot, runId);
  const marker: StartMarker = {
    runId: parseRunId(runId),
    pid,
    ...(started === undefined ? {} : { started }),
    at: new Date().toISOString(),
    ...(options.theme === undefined ? {} : { theme: options.theme }),
  };
  mkdirSync(join(repoRoot, STARTS_DIR), { recursive: true });
  // Written aside and renamed in, so a reader never sees half of it.
  const aside = `${path}.${process.pid}.tmp`;
  writeFileSync(aside, `${JSON.stringify(marker)}\n`);
  renameSync(aside, path);
  return () => {
    const now = readMarker(path);
    if (now && now.pid === marker.pid && now.at === marker.at) rmSync(path, { force: true });
  };
}

/** The marker of a start of the run that is still going on, or undefined. */
export function liveStartMarker(
  repoRoot: string,
  runId: string,
  probe: ProcessProbe = {},
): StartMarker | undefined {
  const marker = readMarker(startMarkerPath(repoRoot, runId));
  if (!marker) return undefined;
  return sameProcessAlive(marker, probe.alive ?? processAlive, probe.startedAt ?? processStartedAt)
    ? marker
    : undefined;
}

/**
 * The theme of a run that is being started: `live` when a start of it is
 * going on, and then the theme its marker names (none for a `start`). While
 * it is live, what an earlier run of the id left on record is not its theme.
 */
export function startingTheme(
  repoRoot: string,
  runId: string,
  probe: ProcessProbe = {},
): { live: boolean; theme: string | undefined } {
  const marker = liveStartMarker(repoRoot, runId, probe);
  return { live: marker !== undefined, theme: marker?.theme };
}

/** Run ids in the order of their numbers. */
export const byRunNumber = (a: string, b: string): number =>
  Number(a.slice(1)) - Number(b.slice(1));

/** Ids of the runs with a live start marker, lowest first. */
export function startingRunIds(repoRoot: string, probe: ProcessProbe = {}): string[] {
  let names: string[];
  try {
    names = readdirSync(join(repoRoot, STARTS_DIR));
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    try {
      if (parseRunId(id) !== id) continue;
    } catch {
      continue;
    }
    if (liveStartMarker(repoRoot, id, probe)) ids.push(id);
  }
  return ids.sort(byRunNumber);
}

export function tmuxSessionAlive(name: string): boolean {
  return (
    spawnSync("tmux", ["-L", name, "has-session", "-t", name], { stdio: "ignore" }).status === 0
  );
}
