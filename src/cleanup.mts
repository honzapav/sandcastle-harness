import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import type { DockerExec } from "./egress.mts";
import type { HostPostStopResult } from "./host.mts";
import { LOGS_DIR } from "./logs.mts";
import { listRunIds, RUNS_DIR, type RunPaths, runPaths } from "./run-dir.mts";
import { DEFAULT_RUN_ID, parseRunId } from "./run-id.mts";
import {
  DB_NAME_ENV,
  releaseRunPorts,
  reservedRunPorts,
  runEnv,
  runPortsStateDir,
} from "./run-ports.mts";
import { liveStartMarker, startMarkerPath, tmuxSessionAlive } from "./run-state.mts";
import {
  acquireDirLock,
  type DirLock,
  LockTimeoutError,
  processAlive,
  processStartedAt,
  sameProcessAlive,
} from "./update-lock.mts";

// What a run leaves on the machine, and taking it away once the run is over:
// after its end, after a crash of its supervisor, after a reboot. Other things
// live on the same machine (another repo's supabase, another run's proxy), so
// nothing is removed for looking like the run's. A thing is the run's when:
//
// - a Docker network or the proxy container has the run's name AND the three
//   labels the harness put on it at creation: project, run id and the clone
//   the run was started in (runLabels). The name alone proves nothing: run r1
//   of project `shop` and run r0 of project `shop-r1` have the same names.
// - any other container (the agent's, which the Sandcastle library starts and
//   cannot label) is attached to that network, checked against the network's
//   id in the container's own settings, or its full id is in the run's
//   resources.json, which the run's supervisor wrote.
// - the run's folder is `.sandcastle/runs/<run id>` of this clone; the ports
//   are the registry's entry for this clone and run id.
//
// Every name is compared whole: `shop-r1` is the start of `shop-r10`, and
// `shop` of `shop-api`. And nothing is removed while the run is alive
// (runAliveReason): it has a tmux session, its supervisor lives, or its
// launcher is still starting it (the start marker, run-state.mts).

export const RESOURCES_FILE = "resources.json";

export const LABEL_PROJECT = "sandcastle.project";
export const LABEL_RUN = "sandcastle.run";
export const LABEL_REPO = "sandcastle.repo";

/** The labels of a run's network and proxy: whose they are, whatever they are named. */
export function runLabels(
  project: string,
  runId: string,
  repoRoot: string,
): Record<string, string> {
  return { [LABEL_PROJECT]: project, [LABEL_RUN]: parseRunId(runId), [LABEL_REPO]: repoRoot };
}

const hasLabels = (labels: Record<string, string>, wanted: Record<string, string>): boolean =>
  Object.entries(wanted).every(([name, value]) => labels[name] === value);

/** `.sandcastle/runs/<run id>/resources.json` of a numbered run. */
export interface RunResources {
  runId: string;
  /** The run's supervisor. */
  pid: number;
  /** When `pid` started, as `ps` prints it; tells the process from a later one with its pid. Null when ps could not say. */
  pidStartedAt: string | null;
  startedAt: string;
  /** Full ids of the containers seen on the run's network. */
  containers: string[];
  network: string;
  proxy: string;
  db: { name: string; port: number } | null;
}

const CONTAINER_ID_RE = /^[0-9a-f]{64}$/;

// Run r0 has no such file: its directory is `.sandcastle` itself, where a new
// file would be a change in the repo's working tree.
function resourcesFile(repoRoot: string, paths: RunPaths): string | undefined {
  return paths.runId === DEFAULT_RUN_ID ? undefined : join(repoRoot, paths.dir, RESOURCES_FILE);
}

export function readRunResources(
  repoRoot: string,
  project: string,
  runId: string,
): RunResources | undefined {
  const file = resourcesFile(repoRoot, runPaths(project, runId));
  if (!file) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<RunResources>;
    if (typeof parsed !== "object" || parsed === null) return undefined;
    if (!Number.isInteger(parsed.pid)) return undefined;
    const db = parsed.db;
    return {
      runId: parseRunId(runId),
      pid: parsed.pid as number,
      pidStartedAt: typeof parsed.pidStartedAt === "string" ? parsed.pidStartedAt : null,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      containers: Array.isArray(parsed.containers)
        ? parsed.containers.filter(
            (id): id is string => typeof id === "string" && CONTAINER_ID_RE.test(id),
          )
        : [],
      network: typeof parsed.network === "string" ? parsed.network : "",
      proxy: typeof parsed.proxy === "string" ? parsed.proxy : "",
      db:
        db && typeof db.name === "string" && Number.isInteger(db.port) && db.port > 0
          ? { name: db.name, port: db.port }
          : null,
    };
  } catch {
    return undefined;
  }
}

/** Written aside and renamed in, so a reader never sees half of it. */
function writeResources(file: string, resources: RunResources): void {
  mkdirSync(dirname(file), { recursive: true });
  const aside = `${file}.${process.pid}.tmp`;
  writeFileSync(aside, `${JSON.stringify(resources, null, 2)}\n`);
  renameSync(aside, file);
}

export interface WriteResourcesOptions {
  pid: number;
  /** The run's database; null keeps the one already on record. */
  db: { name: string; port: number } | null;
  // Test seams.
  processStart?: (pid: number) => string | undefined;
  now?: () => number;
}

/**
 * Puts the run on record; the supervisor does at its start, with its own
 * pid. The containers and the database already on record stay. Nothing for
 * run r0.
 */
export function writeRunResources(
  repoRoot: string,
  project: string,
  runId: string,
  options: WriteResourcesOptions,
): void {
  const paths = runPaths(project, runId);
  const file = resourcesFile(repoRoot, paths);
  if (!file) return;
  const before = readRunResources(repoRoot, project, runId);
  writeResources(file, {
    runId: paths.runId,
    pid: options.pid,
    pidStartedAt: (options.processStart ?? processStartedAt)(options.pid) ?? null,
    startedAt: new Date((options.now ?? Date.now)()).toISOString(),
    containers: before?.containers ?? [],
    network: paths.network,
    proxy: paths.proxy,
    db: options.db ?? before?.db ?? null,
  });
}

/** Adds container ids to the run's record; nothing when the run has none or the ids are known. */
export function recordRunContainers(
  repoRoot: string,
  project: string,
  runId: string,
  ids: string[],
): void {
  const file = resourcesFile(repoRoot, runPaths(project, runId));
  const before = file ? readRunResources(repoRoot, project, runId) : undefined;
  if (!file || !before) return;
  const fresh = ids.filter((id) => CONTAINER_ID_RE.test(id) && !before.containers.includes(id));
  if (fresh.length === 0) return;
  writeResources(file, { ...before, containers: [...before.containers, ...new Set(fresh)] });
}

export interface NetworkInfo {
  id: string;
  name: string;
  labels: Record<string, string>;
}

export interface ContainerInfo {
  /** Full id. */
  id: string;
  name: string;
  labels: Record<string, string>;
  /** Networks the container is attached to: name to network id. */
  networks: Record<string, string>;
}

/**
 * The docker the cleanup asks. A lookup returns undefined for a thing that
 * does not exist and throws when docker could not be asked: the two must not
 * be confused, or a daemon that is down reads as a machine with nothing left.
 */
export interface RunDocker {
  /** The network of exactly this name. */
  network(name: string): NetworkInfo | undefined;
  /** The container of this full id or name. */
  container(ref: string): ContainerInfo | undefined;
  /** Ids of the containers, stopped ones too, that may be attached to the network; the caller checks each. */
  containersOnNetwork(networkId: string): string[];
  /** Names of the networks carrying all the labels. */
  networksLabelled(labels: Record<string, string>): string[];
  removeContainer(id: string): void;
  removeNetwork(id: string): void;
}

const dockerCli: DockerExec = (args) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  }).trim();

const lines = (out: string): string[] =>
  out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

export function createRunDocker(exec: DockerExec = dockerCli): RunDocker {
  const inspect = (args: string[]): Record<string, unknown> | undefined => {
    let out: string;
    try {
      out = exec(args);
    } catch (e) {
      const stderr = String((e as { stderr?: unknown }).stderr ?? "");
      if (/no such (network|container|object)/i.test(stderr)) return undefined;
      throw e;
    }
    return JSON.parse(out) as Record<string, unknown>;
  };
  const labelsOf = (value: unknown): Record<string, string> =>
    value && typeof value === "object" ? (value as Record<string, string>) : {};
  return {
    network(name) {
      const raw = inspect(["network", "inspect", "--format", "{{json .}}", name]);
      // docker also resolves an id prefix: only the exact name is this network.
      if (!raw || raw.Name !== name || typeof raw.Id !== "string") return undefined;
      return { id: raw.Id, name, labels: labelsOf(raw.Labels) };
    },
    container(ref) {
      const raw = inspect(["container", "inspect", "--format", "{{json .}}", ref]);
      if (!raw || typeof raw.Id !== "string") return undefined;
      const name = String(raw.Name ?? "").replace(/^\//, "");
      if (raw.Id !== ref && name !== ref) return undefined;
      const attached =
        (raw.NetworkSettings as { Networks?: Record<string, { NetworkID?: string }> } | undefined)
          ?.Networks ?? {};
      return {
        id: raw.Id,
        name,
        labels: labelsOf((raw.Config as { Labels?: unknown } | undefined)?.Labels),
        networks: Object.fromEntries(
          Object.entries(attached ?? {}).map(([net, settings]) => [net, settings?.NetworkID ?? ""]),
        ),
      };
    },
    containersOnNetwork(networkId) {
      return lines(
        exec(["ps", "-a", "--no-trunc", "--filter", `network=${networkId}`, "--format", "{{.ID}}"]),
      );
    },
    networksLabelled(labels) {
      const filters = Object.entries(labels).flatMap(([name, value]) => [
        "--filter",
        `label=${name}=${value}`,
      ]);
      return lines(exec(["network", "ls", ...filters, "--format", "{{.Name}}"]));
    },
    removeContainer(id) {
      exec(["rm", "-f", id]);
    },
    removeNetwork(id) {
      exec(["network", "rm", id]);
    },
  };
}

/** Mount sources of the containers already looked at; a container's mounts never change. */
const mountsSeen = new Map<string, string[]>();

/**
 * Full ids of the containers, stopped ones too, that mount one of `dirs` or
 * something under it. Whole path segments: `runs/r1` is not `runs/r10`.
 * This is how a run finds the agent's container when it has no network of
 * its own (`egress.enabled: false`): the Sandcastle library mounts the
 * worktree in the run's clone into it. Empty when docker cannot say; never
 * throws.
 */
export function containersMounting(dirs: string[], exec: DockerExec = dockerCli): string[] {
  try {
    return lines(exec(["ps", "-a", "--no-trunc", "--format", "{{.ID}}"])).filter((id) => {
      if (!CONTAINER_ID_RE.test(id)) return false;
      let sources = mountsSeen.get(id);
      if (!sources) {
        sources = lines(
          exec([
            "container",
            "inspect",
            "--format",
            "{{range .Mounts}}{{println .Source}}{{end}}",
            id,
          ]),
        );
        mountsSeen.set(id, sources);
      }
      return sources.some((source) =>
        dirs.some((dir) => source === dir || source.startsWith(dir + sep)),
      );
    });
  } catch {
    return [];
  }
}

export interface CleanupDeps {
  /** The shared clone the runs were started in. */
  repoRoot: string;
  /** Docker mode; undefined in host mode, which has no container or network. */
  docker?: RunDocker;
  /**
   * Runs the repo's hostPostStop commands with the run's variables under the
   * run's claim (host.mts); undefined when the repo has none.
   */
  hostPostStop?: (vars: Record<string, string>, claimPath: string) => Promise<HostPostStopResult>;
  /** `perRunDatabase` of the repo: whether run r0 has variables at all. */
  perRunDatabase: boolean;
  log?: (line: string) => void;
  // Test seams; production asks the OS, tmux and the user's own directories.
  processAlive?: (pid: number) => boolean;
  processStart?: (pid: number) => string | undefined;
  tmuxAlive?: (socket: string) => boolean;
  stateDir?: string;
  home?: string;
}

/** The cleanup did not start: nothing was removed. */
export class CleanupRefusedError extends Error {}
/** The run is going on. */
export class RunAliveError extends CleanupRefusedError {}
/** Another cleanup of the same run is at work. */
export class CleanupBusyError extends CleanupRefusedError {}

/**
 * Why the run counts as going on, or undefined when nothing of it is alive:
 * its tmux session, a start of it still under way (the launcher's start
 * marker: it may be in hostPreStart, with ports reserved and no session
 * yet), or the supervisor on record in resources.json. A process counts
 * when its pid is alive and it started when the record says, so a later
 * process with the same pid does not; when ps cannot say, the pid decides
 * and the doubt keeps the run.
 */
export function runAliveReason(
  project: string,
  runId: string,
  deps: CleanupDeps,
): string | undefined {
  const paths = runPaths(project, runId, deps.home);
  if ((deps.tmuxAlive ?? tmuxSessionAlive)(paths.tmux)) return `tmux session ${paths.tmux}`;
  const alive = deps.processAlive ?? processAlive;
  const startedAt = deps.processStart ?? processStartedAt;
  const marker = liveStartMarker(deps.repoRoot, paths.runId, { alive, startedAt });
  if (marker) return `starting, launcher process ${marker.pid}`;
  const resources = readRunResources(deps.repoRoot, project, runId);
  if (
    resources &&
    sameProcessAlive(
      { pid: resources.pid, started: resources.pidStartedAt ?? undefined },
      alive,
      startedAt,
    )
  )
    return `supervisor process ${resources.pid}`;
  return undefined;
}

interface RunStack {
  dbName: string;
  dbPort: number;
  portBase: number;
}

const isPort = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) > 0 && (value as number) < 65536;

/**
 * The database name and ports hostPostStop needs to take this run's stack
 * down: from the run's own record first (ports.json, then resources.json), since
 * the registry forgets a dead run at the next start; from the registry last.
 * Run r0's record is `.sandcastle/logs/run-ports.json`.
 */
function runStack(
  project: string,
  paths: RunPaths,
  resources: RunResources | undefined,
  deps: CleanupDeps,
): RunStack | undefined {
  try {
    // The record the start wrote when it reserved the ports, before hostPreStart.
    const file = join(deps.repoRoot, paths.ports);
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (
      parsed.runId === paths.runId &&
      typeof parsed.dbName === "string" &&
      isPort(parsed.dbPort) &&
      isPort(parsed.portBase)
    )
      return { dbName: parsed.dbName, dbPort: parsed.dbPort, portBase: parsed.portBase };
  } catch {
    // No such file, or not one to trust: the next source.
  }
  const dbName = runEnv(project, paths.runId, { dbPort: 0, portBase: 0 })[DB_NAME_ENV] as string;
  if (resources?.db)
    return {
      dbName: resources.db.name,
      dbPort: resources.db.port,
      portBase: resources.db.port + 1,
    };
  const reserved = reservedRunPorts({
    repoRoot: deps.repoRoot,
    runId: paths.runId,
    stateDir: deps.stateDir ?? runPortsStateDir(),
  });
  return reserved ? { dbName, ...reserved } : undefined;
}

export interface CleanupResult {
  runId: string;
  /** What this call removed. */
  removed: string[];
  /** What is the run's and is still there, with the reason; the run's folder stays while this is not empty. */
  left: string[];
  /** What carries the run's name but could not be tied to it, and was not touched. */
  skipped: string[];
  /** cleanupOrphans: the run turned out to be alive. */
  refused?: string;
}

const short = (id: string): string => id.slice(0, 12);
const reason = (e: unknown): string =>
  String((e as { stderr?: unknown }).stderr || (e as Error).message)
    .trim()
    .split("\n")[0] as string;

function removeDockerResources(
  docker: RunDocker,
  paths: RunPaths,
  labels: Record<string, string>,
  recorded: string[],
  result: CleanupResult,
): void {
  const found = docker.network(paths.network);
  const network = found && hasLabels(found.labels, labels) ? found : undefined;
  if (found && !network)
    result.skipped.push(
      `network ${paths.network}: not labelled as run ${paths.runId} of this clone, left alone`,
    );

  // id to container, in the order found.
  const ours = new Map<string, ContainerInfo>();
  if (network) {
    for (const id of docker.containersOnNetwork(network.id)) {
      const container = docker.container(id);
      if (container && Object.values(container.networks).includes(network.id))
        ours.set(container.id, container);
    }
  }
  for (const id of recorded) {
    const container = docker.container(id);
    // The full id itself, not whatever docker resolves the string to.
    if (container && container.id === id) ours.set(container.id, container);
  }
  const proxy = docker.container(paths.proxy);
  if (proxy && proxy.name === paths.proxy && !ours.has(proxy.id)) {
    if (hasLabels(proxy.labels, labels)) ours.set(proxy.id, proxy);
    else
      result.skipped.push(
        `proxy ${paths.proxy}: not labelled as run ${paths.runId} of this clone, left alone`,
      );
  }

  for (const container of ours.values()) {
    const what = `${container.name === paths.proxy ? "proxy" : "container"} ${container.name} (${short(container.id)})`;
    try {
      docker.removeContainer(container.id);
      result.removed.push(what);
    } catch (e) {
      result.left.push(`${what}: ${reason(e)}`);
    }
  }
  if (network) {
    try {
      docker.removeNetwork(network.id);
      result.removed.push(`network ${network.name}`);
    } catch (e) {
      result.left.push(`network ${network.name}: ${reason(e)}`);
    }
  }
}

/**
 * Removes what run `runId` of the project left on this machine and reports
 * it. Safe to call again: a run with nothing left gives an empty result.
 * Throws RunAliveError for a run that is going on or starting, and
 * CleanupBusyError when another cleanup of the same run is at work. Run r0
 * (a loop started without a run id) is cleaned only when asked for by id,
 * and its directory, `.sandcastle` itself, is never removed.
 */
export async function cleanupRun(
  project: string,
  runId: string,
  deps: CleanupDeps,
): Promise<CleanupResult> {
  const id = parseRunId(runId);
  // One cleanup of a run at a time: two would run hostPostStop side by side.
  let lock: DirLock;
  try {
    lock = acquireDirLock(join(deps.repoRoot, CLEANUP_LOCKS, id), { timeoutMs: 0 });
  } catch (e) {
    if (!(e instanceof LockTimeoutError)) throw e;
    throw new CleanupBusyError(
      `Another cleanup of run ${id} of ${project} is at work (${e.message}); nothing was removed here.`,
    );
  }
  try {
    return await cleanupLocked(project, id, deps);
  } finally {
    lock();
  }
}

/** Per-run locks of the cleanup, under the shared logs directory (they outlive the run's folder). */
export const CLEANUP_LOCKS = `${LOGS_DIR}/cleanup-lock`;

async function cleanupLocked(
  project: string,
  id: string,
  deps: CleanupDeps,
): Promise<CleanupResult> {
  const paths = runPaths(project, id, deps.home);
  const log = deps.log ?? (() => {});
  const alive = runAliveReason(project, id, deps);
  if (alive)
    throw new RunAliveError(
      `Run ${id} of ${project} is going on (${alive}); nothing was removed. Stop it first: sandcastle-loop stop --run-id ${id}`,
    );
  const result: CleanupResult = { runId: id, removed: [], left: [], skipped: [] };
  const numbered = id !== DEFAULT_RUN_ID;
  const resources = readRunResources(deps.repoRoot, project, id);
  const stateDir = deps.stateDir ?? runPortsStateDir();
  const reserved = reservedRunPorts({ repoRoot: deps.repoRoot, runId: id, stateDir });

  if (deps.docker) {
    try {
      removeDockerResources(
        deps.docker,
        paths,
        runLabels(project, id, deps.repoRoot),
        resources?.containers ?? [],
        result,
      );
    } catch (e) {
      // Docker could not be asked: what is there is unknown, not gone.
      result.left.push(`docker: ${reason(e)}`);
    }
  }

  // The same run may be started again while its old containers go. From
  // here on the cleanup would take down the stack that start brings up and
  // remove the record of its ports: it stops instead.
  const cameAlive = (): boolean => {
    const now = runAliveReason(project, id, deps);
    if (now)
      result.left.push(`run ${id} came alive during the cleanup (${now}); the rest was left`);
    return now !== undefined;
  };
  if (cameAlive()) return result;

  if (deps.hostPostStop) {
    // Run r0 of a repo without perRunDatabase got no variables at its start
    // (run-ports.mts) and gets none here.
    const stack = runStack(project, paths, resources, deps);
    const vars =
      !numbered && !deps.perRunDatabase
        ? {}
        : stack
          ? {
              ...runEnv(project, id, { dbPort: stack.dbPort, portBase: stack.portBase }),
              [DB_NAME_ENV]: stack.dbName,
            }
          : undefined;
    if (vars === undefined) {
      // No record of ports: the start ended before it reserved any, so
      // before hostPreStart, and there is no stack of this run.
      log(`Run ${id}: no ports on record, hostPostStop has no stack to take down.`);
    } else {
      try {
        const outcome = await deps.hostPostStop(vars, paths.claim);
        if (outcome.failure) result.left.push(`hostPostStop: ${outcome.failure}`);
        else if (outcome.ran) result.removed.push("hostPostStop ran");
      } catch (e) {
        result.left.push(`hostPostStop: ${reason(e)}`);
      }
    }
  }

  if (cameAlive()) return result;
  // What is left of a start whose launcher died; a live one was refused above.
  const marker = startMarkerPath(deps.repoRoot, id);
  if (existsSync(marker)) {
    rmSync(marker, { force: true });
    result.removed.push("start marker");
  }
  // The ports and the folder are how the next call finds the run and its
  // stack again: they go only once everything else is gone.
  if (result.left.length === 0) {
    releaseRunPorts({ repoRoot: deps.repoRoot, runId: id, stateDir });
    if (reserved) result.removed.push(`ports from ${reserved.dbPort}`);
  }
  if (numbered) {
    if (existsSync(paths.ghDir)) {
      try {
        rmSync(paths.ghDir, { recursive: true, force: true });
        result.removed.push(`gh-config ${paths.ghDir}`);
      } catch (e) {
        result.left.push(`gh-config ${paths.ghDir}: ${reason(e)}`);
      }
    }
    const dir = join(deps.repoRoot, paths.dir);
    // Only ever `.sandcastle/runs/<run id>`: run r0's directory is `.sandcastle`.
    if (result.left.length === 0 && paths.dir === `${RUNS_DIR}/${id}` && existsSync(dir)) {
      try {
        rmSync(dir, { recursive: true, force: true });
        result.removed.push(`dir ${paths.dir}`);
      } catch (e) {
        result.left.push(`dir ${paths.dir}: ${reason(e)}`);
      }
    }
  }
  return result;
}

const runNumber = (runId: string): number => Number(runId.slice(1));

function numberedRunId(value: string | undefined): string | undefined {
  try {
    const id = parseRunId(value);
    return value !== undefined && id === value && id !== DEFAULT_RUN_ID ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Ids of the numbered runs of this project and clone that have something on
 * the machine (a folder, whatever is left in it, or a labelled network) and
 * nothing alive, lowest first. Never r0: a loop started by hand is not the
 * Dispatcher's to clear.
 */
export function findOrphans(project: string, deps: CleanupDeps): string[] {
  const ids = new Set<string>(listRunIds(deps.repoRoot));
  if (deps.docker) {
    try {
      const wanted = { [LABEL_PROJECT]: project, [LABEL_REPO]: deps.repoRoot };
      for (const name of deps.docker.networksLabelled(wanted)) {
        const network = deps.docker.network(name);
        const id = numberedRunId(network?.labels[LABEL_RUN]);
        if (
          network &&
          id &&
          hasLabels(network.labels, wanted) &&
          name === runPaths(project, id).network
        )
          ids.add(id);
      }
    } catch (e) {
      (deps.log ?? (() => {}))(`docker could not list the networks of runs: ${reason(e)}`);
    }
  }
  return [...ids]
    .filter((id) => runAliveReason(project, id, deps) === undefined)
    .sort((a, b) => runNumber(a) - runNumber(b));
}

/** Cleans every orphan (findOrphans). A run that came alive in between is reported as refused. */
export async function cleanupOrphans(project: string, deps: CleanupDeps): Promise<CleanupResult[]> {
  const results: CleanupResult[] = [];
  for (const runId of findOrphans(project, deps)) {
    try {
      results.push(await cleanupRun(project, runId, deps));
    } catch (e) {
      if (!(e instanceof CleanupRefusedError)) throw e;
      results.push({ runId, removed: [], left: [], skipped: [], refused: e.message });
    }
  }
  return results;
}

export class CleanupArgsError extends Error {}

export interface CleanupArgs {
  runId: string | undefined;
  orphans: boolean;
  json: boolean;
}

/** `cleanup --run <id> [--json]` or `cleanup --orphans [--json]`. */
export function parseCleanupArgs(argv: string[]): CleanupArgs {
  let run: string | undefined;
  let orphans = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--json") json = true;
    else if (arg === "--orphans") orphans = true;
    else if (arg === "--run") {
      run = argv[++i];
      if (!run) throw new CleanupArgsError("--run needs a run id (r7)");
    } else if (arg.startsWith("--run=")) {
      run = arg.slice("--run=".length);
      if (!run) throw new CleanupArgsError("--run needs a run id (r7)");
    } else throw new CleanupArgsError(`cleanup does not know ${arg}`);
  }
  if ((run === undefined) === !orphans)
    throw new CleanupArgsError("cleanup needs --run <id> or --orphans, one of them");
  // The id names a run exactly: nothing is defaulted to r0 here.
  return { runId: run === undefined ? undefined : parseRunId(run), orphans, json };
}
