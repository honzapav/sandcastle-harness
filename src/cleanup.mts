import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { activeRuns } from "./active-runs.mts";
import { disarmAgentRepo, mayHoldWork } from "./agentrepo.mts";
import type { DockerExec } from "./egress.mts";
import { type HostPostStopResult, type HostPostStopState, hostPostStopState } from "./host.mts";
import { LOGS_DIR } from "./logs.mts";
import { KEPT_DIR, listRunIds, RUNS_DIR, type RunPaths, runPaths } from "./run-dir.mts";
import { DEFAULT_RUN_ID, parseRunId } from "./run-id.mts";
import {
  DB_NAME_ENV,
  type PortHolder,
  type PortRange,
  portHolders,
  RUN_PORT_SLOT,
  releaseRunPorts,
  reservedRunPorts,
  runEnv,
  runPortsStateDir,
} from "./run-ports.mts";
import { RESULT_FILE, readJsonFile, runFile, type WipResult } from "./run-result.mts";
import { liveStartMarker, STARTS_DIR, startMarkerPath } from "./run-state.mts";
import { RETRYABLE_EXIT_CODE } from "./start-update.mts";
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
// - any container mounts the run's clone, whole path segments compared.
// - the run's folder is `.sandcastle/runs/<run id>` of this clone; the ports
//   are the registry's entry for this clone and run id; the gh config
//   directory carries the marker the run wrote into it.
//
// Every name is compared whole: `shop-r1` is the start of `shop-r10`, and
// `shop` of `shop-api`. And nothing is removed while the run is alive
// (runLiveness): a launcher is starting it, it has a tmux session, or its
// supervisor lives. When that cannot be found out, nothing is removed either.

export const RESOURCES_FILE = "resources.json";

const LABEL_PROJECT = "sandcastle.project";
const LABEL_RUN = "sandcastle.run";
const LABEL_REPO = "sandcastle.repo";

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
  /** Ids of the containers that mount one of the directories or something under it; the caller checks each. */
  containersMounting(dirs: string[]): Promise<string[]>;
  /** With its anonymous volumes. */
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

export function createRunDocker(
  exec: DockerExec = dockerCli,
  // The same docker, asked the way containersMounting asks.
  execAsync: AsyncDockerExec = async (args) => exec(args),
): RunDocker {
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
    containersMounting(dirs) {
      return containersMounting(dirs, execAsync);
    },
    removeContainer(id) {
      // -v: the anonymous volumes of the agent's container go with it.
      exec(["rm", "-f", "-v", id]);
    },
    removeNetwork(id) {
      exec(["network", "rm", id]);
    },
  };
}

export type AsyncDockerExec = (args: string[]) => Promise<string>;

/** How long one docker question of a running supervisor may take. */
export const DOCKER_ASK_TIMEOUT_MS = 5_000;

/** The docker CLI, each call given `timeoutMs`; a failed call rejects with docker's stderr on the error. */
export function dockerExec(timeoutMs: number): AsyncDockerExec {
  return (args) =>
    new Promise((resolve, reject) => {
      execFile(
        "docker",
        args,
        { encoding: "utf8", timeout: timeoutMs },
        (error, stdout, stderr) => {
          if (error) reject(Object.assign(error, { stderr }));
          else resolve(stdout.trim());
        },
      );
    });
}

const dockerCliAsync = dockerExec(DOCKER_ASK_TIMEOUT_MS);

/** Mount sources of the containers already looked at; a container's mounts never change. */
const mountsSeen = new Map<string, string[]>();

/**
 * Full ids of the containers, stopped ones too, that mount one of `dirs` or
 * something under it. Whole path segments: `runs/r1` is not `runs/r10`.
 * This is how a run finds the agent's container when it has no network of
 * its own (`egress.enabled: false`): the Sandcastle library mounts the
 * worktree in the run's clone into it. Rejects when docker cannot say.
 */
export async function containersMounting(
  dirs: string[],
  exec: AsyncDockerExec = dockerCliAsync,
): Promise<string[]> {
  const found: string[] = [];
  for (const id of lines(await exec(["ps", "-a", "--no-trunc", "--format", "{{.ID}}"]))) {
    if (!CONTAINER_ID_RE.test(id)) continue;
    let sources = mountsSeen.get(id);
    if (!sources) {
      sources = lines(
        await exec([
          "container",
          "inspect",
          "--format",
          "{{range .Mounts}}{{println .Source}}{{end}}",
          id,
        ]),
      );
      mountsSeen.set(id, sources);
    }
    if (
      sources.some((source) => dirs.some((dir) => source === dir || source.startsWith(dir + sep)))
    )
      found.push(id);
  }
  return found;
}

/** `<network id>/<container id>` of the containers already found attached. */
const attachedSeen = new Set<string>();

/**
 * Full ids of the containers attached to the network of this name, stopped
 * ones too, each checked against the network's id in its own settings.
 * Rejects when docker cannot say.
 */
export async function networkContainers(
  network: string,
  exec: AsyncDockerExec = dockerCliAsync,
): Promise<string[]> {
  const id = await exec(["network", "inspect", "--format", "{{.Id}}", network]);
  if (!CONTAINER_ID_RE.test(id)) return [];
  const found: string[] = [];
  // The filter may match more than the one network; each container's own
  // settings say whether it is on it.
  for (const container of lines(
    await exec(["ps", "-a", "--no-trunc", "--filter", `network=${id}`, "--format", "{{.ID}}"]),
  )) {
    if (!CONTAINER_ID_RE.test(container)) continue;
    if (!attachedSeen.has(`${id}/${container}`)) {
      const networks = (
        await exec([
          "container",
          "inspect",
          "--format",
          "{{range .NetworkSettings.Networks}}{{.NetworkID}} {{end}}",
          container,
        ])
      ).split(/\s+/);
      if (!networks.includes(id)) continue;
      attachedSeen.add(`${id}/${container}`);
    }
    found.push(container);
  }
  return found;
}

/**
 * Whether the tmux session of this name exists; undefined when tmux could
 * not be asked (not installed, killed), which is not "no session".
 */
function tmuxSession(socket: string): boolean | undefined {
  const result = spawnSync("tmux", ["-L", socket, "has-session", "-t", socket], {
    stdio: "ignore",
    timeout: 10_000,
  });
  if (result.error || result.status === null) return undefined;
  // 1 is tmux's "no such session" and "no server on this socket".
  return result.status === 0 ? true : result.status === 1 ? false : undefined;
}

/**
 * A launcher that has begun a start and may still wait for the update lock:
 * `<run id>.pending.json` next to the start markers (run-state.mts), written
 * before anything else and removed when the start ends. The start marker
 * itself is written only under the lock, minutes later when another start
 * holds it; a restart of a run would in between look like a dead run with a
 * folder. Same shape as the start marker.
 */
export function pendingStartPath(repoRoot: string, runId: string): string {
  return join(repoRoot, STARTS_DIR, `${parseRunId(runId)}.pending.json`);
}

interface PendingStart {
  runId: string;
  pid: number;
  started?: string;
  at: string;
}

function readPendingStart(path: string): PendingStart | undefined {
  try {
    const marker = JSON.parse(readFileSync(path, "utf8")) as PendingStart;
    return Number.isInteger(marker?.pid) && typeof marker.runId === "string" ? marker : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Marks the run as about to start, by this process; returns the removal.
 * The marker of another start of the same run that is still alive is neither
 * replaced nor removed (templates/bootstrap.sh keeps to the same rule).
 */
export function writePendingStart(
  repoRoot: string,
  runId: string,
  options: {
    pid?: number;
    alive?: (pid: number) => boolean;
    startedAt?: (pid: number) => string | undefined;
  } = {},
): () => void {
  const pid = options.pid ?? process.pid;
  const startedAt = options.startedAt ?? processStartedAt;
  const started = startedAt(pid);
  const path = pendingStartPath(repoRoot, runId);
  let marker: PendingStart = {
    runId: parseRunId(runId),
    pid,
    ...(started === undefined ? {} : { started }),
    at: new Date().toISOString(),
  };
  const before = readPendingStart(path);
  if (before && before.pid === pid && (before.started ?? started) === started) {
    // bootstrap.sh wrote it before its own wait for the lock and then became
    // this process: the marker is this start's already.
    marker = before;
  } else if (before && sameProcessAlive(before, options.alive ?? processAlive, startedAt)) {
    // Another start of the same run is on its way: its marker stays, and is not this one's to remove.
    return () => {};
  } else {
    mkdirSync(dirname(path), { recursive: true });
    const aside = `${path}.${process.pid}.tmp`;
    writeFileSync(aside, `${JSON.stringify(marker)}\n`);
    renameSync(aside, path);
  }
  return () => {
    const now = readPendingStart(path);
    if (now && now.pid === marker.pid && now.at === marker.at) rmSync(path, { force: true });
  };
}

/** Run ids that have a start marker or a pending one, live or not. */
function markedRunIds(repoRoot: string): string[] {
  let names: string[];
  try {
    names = readdirSync(join(repoRoot, STARTS_DIR));
  } catch {
    return [];
  }
  const ids = new Set<string>();
  for (const name of names) {
    const id = /^(r(?:0|[1-9][0-9]*))(?:\.pending)?\.json$/.exec(name)?.[1];
    if (id) ids.add(id);
  }
  return [...ids];
}

export interface CleanupDeps {
  /**
   * Why the run's folder must stay: its unfinished work is in it and did not
   * get to origin (`stop --json`). Everything else of the run is removed and
   * the folder is in `left` with this reason.
   */
  keepRunDir?: string;
  /**
   * The run's clone is moved to KEPT_DIR when work in it may not have got to
   * origin (`cleanup --orphans`: nobody looks before the folder is gone).
   */
  keepUnsavedWork?: boolean;
  /** The shared clone the runs were started in. */
  repoRoot: string;
  /** Docker mode; undefined in host mode, which has no container or network. */
  docker?: RunDocker;
  /**
   * Runs the repo's hostPostStop commands with the run's variables under the
   * run's claim (host.mts), again when the run's own try failed; undefined
   * when the repo has none.
   */
  hostPostStop?: (vars: Record<string, string>, claimPath: string) => Promise<HostPostStopResult>;
  /** `perRunDatabase` of the repo. Off with hostPostStop: every run shares the one stack. */
  perRunDatabase: boolean;
  /** `runPorts` of the repo: ports on record outside it are not a run's. */
  runPorts: PortRange;
  log?: (line: string) => void;
  // Test seams; production asks the OS, tmux and the user's own directories.
  processAlive?: (pid: number) => boolean;
  processStart?: (pid: number) => string | undefined;
  /** undefined: tmux could not be asked. */
  tmuxAlive?: (socket: string) => boolean | undefined;
  /** Whether the run holding a port reservation is going on, whichever repo it is of. */
  portHolderAlive?: (holder: PortHolder) => boolean;
  stateDir?: string;
  home?: string;
}

/** The cleanup did not start: nothing was removed. Start it again later. */
class CleanupRefusedError extends Error {}
/** The run is going on or starting. */
export class RunAliveError extends CleanupRefusedError {}
/** Whether the run is going on could not be found out. */
export class LivenessUnknownError extends CleanupRefusedError {}
/** Another cleanup of the same run is at work. */
export class CleanupBusyError extends CleanupRefusedError {}

export type Liveness = { state: "dead" } | { state: "alive" | "unknown"; reason: string };

/**
 * Whether the run is going on. Alive: a launcher is starting it (the pending
 * marker while it waits for the update lock, the start marker from there to
 * the session: it may be in hostPreStart, with ports reserved), it has a
 * tmux session, or the supervisor on record in resources.json lives. The
 * markers are asked first, in the order a start changes them: the marker is
 * removed only after the session is up. A process counts when its pid is
 * alive and it started when the record says, so a later process with the
 * same pid does not; when ps cannot say, the pid decides. Unknown: tmux
 * could not be asked and nothing else says alive. Unknown is not dead.
 */
export function runLiveness(project: string, runId: string, deps: CleanupDeps): Liveness {
  const paths = runPaths(project, runId, deps.home);
  const alive = deps.processAlive ?? processAlive;
  const startedAt = deps.processStart ?? processStartedAt;
  const pending = readPendingStart(pendingStartPath(deps.repoRoot, paths.runId));
  if (pending && sameProcessAlive(pending, alive, startedAt))
    return { state: "alive", reason: `starting, launcher process ${pending.pid} has begun` };
  const marker = liveStartMarker(deps.repoRoot, paths.runId, { alive, startedAt });
  if (marker) return { state: "alive", reason: `starting, launcher process ${marker.pid}` };
  const session = (deps.tmuxAlive ?? tmuxSession)(paths.tmux);
  if (session) return { state: "alive", reason: `tmux session ${paths.tmux}` };
  const resources = readRunResources(deps.repoRoot, project, runId);
  if (
    resources &&
    sameProcessAlive(
      { pid: resources.pid, started: resources.pidStartedAt ?? undefined },
      alive,
      startedAt,
    )
  )
    return { state: "alive", reason: `supervisor process ${resources.pid}` };
  if (session === undefined)
    return {
      state: "unknown",
      reason: `tmux could not be asked about session ${paths.tmux}, so whether the run is going on is not known`,
    };
  return { state: "dead" };
}

/** Why the run is not known to be over, or undefined when nothing of it is alive. */
function runAliveReason(project: string, runId: string, deps: CleanupDeps): string | undefined {
  const liveness = runLiveness(project, runId, deps);
  return liveness.state === "dead" ? undefined : liveness.reason;
}

/**
 * The other runs of the repo, r0 included, that are running, starting or
 * stopping: the detection a start uses for the same question
 * (active-runs.mts), with a tmux that cannot be asked counted as a session,
 * plus the launchers that have begun a start and wait for the update lock.
 */
function otherRunsGoingOn(project: string, runId: string, deps: CleanupDeps): string[] {
  const probe = {
    alive: deps.processAlive ?? processAlive,
    startedAt: deps.processStart ?? processStartedAt,
  };
  const going = activeRuns({
    repoRoot: deps.repoRoot,
    project,
    sessionAlive: (name) => (deps.tmuxAlive ?? tmuxSession)(name) !== false,
    probe,
  }).map((run) => `${run.runId} (${run.state})`);
  const seen = new Set(going.map((entry) => entry.split(" ")[0]));
  for (const id of markedRunIds(deps.repoRoot)) {
    const pending = readPendingStart(pendingStartPath(deps.repoRoot, id));
    if (!seen.has(id) && pending && sameProcessAlive(pending, probe.alive, probe.startedAt))
      going.push(`${id} (starting)`);
  }
  return going
    .filter((entry) => entry.split(" ")[0] !== runId)
    .sort((a, b) => runNumber(a.split(" ")[0] as string) - runNumber(b.split(" ")[0] as string));
}

interface RunStack {
  dbName: string;
  dbPort: number;
  portBase: number;
}

/**
 * The database name and ports hostPostStop needs to take this run's stack
 * down: from the run's own record first (ports.json, written when the ports
 * were reserved, then resources.json), since the registry forgets a dead
 * run at the next start; from the registry last. Run r0's record is
 * `.sandcastle/logs/run-ports.json`.
 *
 * hostPostStop acts on what the values name, so a record counts only when
 * it is exactly what a start of this run writes: the name `<project>-<run
 * id>`, a slot inside the repo's `runPorts`, the block right after the
 * database port. `invalid` says a record was there and none was that.
 */
function runStack(
  project: string,
  paths: RunPaths,
  resources: RunResources | undefined,
  deps: CleanupDeps,
): { stack?: RunStack; invalid?: string; recorded?: boolean } {
  const dbName = runEnv(project, paths.runId, { dbPort: 0, portBase: 0 })[DB_NAME_ENV] as string;
  const candidates = stackRecords(dbName, paths, resources, deps);
  const valid = candidates.find(({ stack }) => isRunsStack(stack, dbName, deps.runPorts));
  if (valid) return { stack: valid.stack, recorded: valid.from === paths.ports };
  if (candidates.length === 0) return {};
  return {
    invalid: candidates
      .map(({ from: where, stack }) => `${where}: ${stack.dbName || "?"} on ${stack.dbPort}`)
      .join("; "),
  };
}

/** What a start of the run writes: its database name, a slot inside the range, the block after the database port. */
function isRunsStack(stack: RunStack, dbName: string, range: PortRange): boolean {
  if (stack.dbName !== dbName || !Number.isInteger(stack.dbPort)) return false;
  const inRange = stack.dbPort >= range.from && stack.dbPort + RUN_PORT_SLOT - 1 <= range.to;
  return inRange && stack.portBase === stack.dbPort + 1;
}

/** The run's ports as ports.json of the run has them; undefined without a readable file. */
function recordedStack(repoRoot: string, paths: RunPaths): RunStack | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(repoRoot, paths.ports), "utf8")) as Record<
      string,
      unknown
    >;
    return {
      dbName: parsed.runId === paths.runId ? String(parsed.dbName) : "",
      dbPort: Number(parsed.dbPort),
      portBase: Number(parsed.portBase),
    };
  } catch {
    // No such file, or not JSON.
    return undefined;
  }
}

/** Every record of the run's ports there is, the one to believe first. */
function stackRecords(
  dbName: string,
  paths: RunPaths,
  resources: RunResources | undefined,
  deps: CleanupDeps,
): { from: string; stack: RunStack }[] {
  const records: { from: string; stack: RunStack }[] = [];
  const recorded = recordedStack(deps.repoRoot, paths);
  if (recorded) records.push({ from: paths.ports, stack: recorded });
  if (resources?.db)
    records.push({
      from: RESOURCES_FILE,
      stack: {
        dbName: resources.db.name,
        dbPort: resources.db.port,
        portBase: resources.db.port + 1,
      },
    });
  const reserved = reservedRunPorts({
    repoRoot: deps.repoRoot,
    runId: paths.runId,
    stateDir: deps.stateDir ?? runPortsStateDir(),
  });
  if (reserved) records.push({ from: "the port registry", stack: { dbName, ...reserved } });
  return records;
}

export interface CleanupResult {
  runId: string;
  /** What this call removed. */
  removed: string[];
  /** What is the run's and is still there, with the reason; the run's folder stays while this is not empty. */
  left: string[];
  /** What carries the run's name but could not be tied to it, or is shared with a run going on, and was not touched. */
  skipped: string[];
  /** The cleanup did not start: the run is going on, cannot be told to be over, or is being cleaned. */
  refused?: string;
}

const short = (id: string): string => id.slice(0, 12);
const reason = (e: unknown): string =>
  String((e as { stderr?: unknown }).stderr || (e as Error).message)
    .trim()
    .split("\n")[0] as string;

/** The run's clone as docker may name it: as given and with symlinks resolved. */
function cloneDirs(repoRoot: string, paths: RunPaths): string[] {
  const dir = resolve(repoRoot, paths.agentRepo);
  try {
    return [...new Set([dir, realpathSync(dir)])];
  } catch {
    return [dir];
  }
}

/** Does `remove` and puts `what` under removed, or under left with the reason. */
function attempt(result: CleanupResult, what: string, remove: () => void): void {
  try {
    remove();
    result.removed.push(what);
  } catch (e) {
    result.left.push(`${what}: ${reason(e)}`);
  }
}

/** The network of the run's name, when it carries the run's labels. */
function labelledNetwork(
  docker: RunDocker,
  paths: RunPaths,
  labels: Record<string, string>,
  result: CleanupResult,
): NetworkInfo | undefined {
  const found = docker.network(paths.network);
  if (!found) return undefined;
  if (hasLabels(found.labels, labels)) return found;
  result.skipped.push(
    `network ${paths.network}: not labelled as run ${paths.runId} of this clone, left alone`,
  );
  return undefined;
}

/** The proxy of the run's name, when it carries the run's labels and is not among `known`. */
function labelledProxy(
  docker: RunDocker,
  paths: RunPaths,
  labels: Record<string, string>,
  result: CleanupResult,
  known: Map<string, ContainerInfo>,
): ContainerInfo | undefined {
  const proxy = docker.container(paths.proxy);
  if (!proxy || proxy.name !== paths.proxy || known.has(proxy.id)) return undefined;
  if (hasLabels(proxy.labels, labels)) return proxy;
  result.skipped.push(
    `proxy ${paths.proxy}: not labelled as run ${paths.runId} of this clone, left alone`,
  );
  return undefined;
}

/** The containers whose own settings say they are on the network. */
function containersOn(docker: RunDocker, network: NetworkInfo | undefined): ContainerInfo[] {
  if (!network) return [];
  return docker
    .containersOnNetwork(network.id)
    .map((id) => docker.container(id))
    .filter(
      (container): container is ContainerInfo =>
        container !== undefined && Object.values(container.networks).includes(network.id),
    );
}

/** The containers of exactly these full ids, not whatever docker resolves the strings to. */
function containersById(docker: RunDocker, ids: string[]): ContainerInfo[] {
  return ids
    .map((id) => [id, docker.container(id)] as const)
    .filter((found): found is readonly [string, ContainerInfo] => found[1]?.id === found[0])
    .map(([, container]) => container);
}

async function removeDockerResources(
  docker: RunDocker,
  repoRoot: string,
  paths: RunPaths,
  labels: Record<string, string>,
  recorded: string[],
  result: CleanupResult,
): Promise<void> {
  const network = labelledNetwork(docker, paths, labels, result);
  // id to container, in the order found.
  const ours = new Map<string, ContainerInfo>();
  for (const container of containersOn(docker, network)) ours.set(container.id, container);
  // What the run recorded, and what mounts its clone right now: a container
  // that came up after the last record must not outlive the folder it mounts.
  const mounting = await docker.containersMounting(cloneDirs(repoRoot, paths));
  for (const container of containersById(docker, [...recorded, ...mounting]))
    ours.set(container.id, container);
  const proxy = labelledProxy(docker, paths, labels, result, ours);
  if (proxy) ours.set(proxy.id, proxy);

  for (const container of ours.values()) {
    const kind = container.name === paths.proxy ? "proxy" : "container";
    attempt(result, `${kind} ${container.name} (${short(container.id)})`, () =>
      docker.removeContainer(container.id),
    );
  }
  if (network) attempt(result, `network ${network.name}`, () => docker.removeNetwork(network.id));
}

/** Per-run locks of the cleanup, under the shared logs directory (they outlive the run's folder). */
const CLEANUP_LOCKS = `${LOGS_DIR}/cleanup-lock`;

/** In a numbered run's gh config directory: whose it is. The name alone is also run r0's of project `<project>-r<number>`. */
export const GH_DIR_MARKER = "sandcastle-run.json";

/** Marks the gh config directory as this run's; nothing when the directory does not exist. */
export function writeGhDirMarker(
  dir: string,
  project: string,
  runId: string,
  repoRoot: string,
): void {
  if (!existsSync(dir)) return;
  writeFileSync(
    join(dir, GH_DIR_MARKER),
    `${JSON.stringify({ project, runId: parseRunId(runId), repoRoot })}\n`,
  );
}

function ghDirIsRuns(dir: string, project: string, runId: string, repoRoot: string): boolean {
  try {
    const marker = JSON.parse(readFileSync(join(dir, GH_DIR_MARKER), "utf8")) as Record<
      string,
      unknown
    >;
    return marker.project === project && marker.runId === runId && marker.repoRoot === repoRoot;
  } catch {
    return false;
  }
}

/**
 * Removes what run `runId` of the project left on this machine and reports
 * it. Safe to call again: a run with nothing left gives an empty result.
 * Throws a CleanupRefusedError, with nothing removed, for a run that is
 * going on or starting (RunAliveError), whose liveness cannot be found out
 * (LivenessUnknownError), or that another cleanup is at work on
 * (CleanupBusyError). Run r0 (a loop started without a run id) is cleaned
 * only when asked for by id, and its directory, `.sandcastle` itself, is
 * never removed.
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

async function cleanupLocked(
  project: string,
  id: string,
  deps: CleanupDeps,
): Promise<CleanupResult> {
  const liveness = runLiveness(project, id, deps);
  if (liveness.state === "alive")
    throw new RunAliveError(
      `Run ${id} of ${project} is going on (${liveness.reason}); nothing was removed. Stop it first: sandcastle-loop stop --run-id ${id}`,
    );
  if (liveness.state === "unknown")
    throw new LivenessUnknownError(
      `Run ${id} of ${project} is not cleaned: ${liveness.reason}. Nothing was removed.`,
    );
  const result: CleanupResult = { runId: id, removed: [], left: [], skipped: [] };
  try {
    await removeRun(project, id, deps, result);
  } catch (e) {
    // What was done stays in the result; the rest is the run's and still there.
    result.left.push(`the cleanup stopped on an error: ${reason(e)}`);
  }
  return result;
}

/** What one cleanup of a run works with. */
interface Work {
  project: string;
  id: string;
  numbered: boolean;
  paths: RunPaths;
  deps: CleanupDeps;
  stateDir: string;
  result: CleanupResult;
  log: (line: string) => void;
}

async function removeRun(
  project: string,
  id: string,
  deps: CleanupDeps,
  result: CleanupResult,
): Promise<void> {
  const work: Work = {
    project,
    id,
    numbered: id !== DEFAULT_RUN_ID,
    paths: runPaths(project, id, deps.home),
    deps,
    stateDir: deps.stateDir ?? runPortsStateDir(),
    result,
    log: deps.log ?? (() => {}),
  };
  const resources = readRunResources(deps.repoRoot, project, id);
  const reserved = reservedRunPorts({
    repoRoot: deps.repoRoot,
    runId: id,
    stateDir: work.stateDir,
  });

  await removeFromDocker(work, resources?.containers ?? []);
  // The same run may be started again while its old containers go. From
  // here on the cleanup would take down the stack that start brings up and
  // remove the record of its ports: it stops instead.
  if (cameAlive(work)) return;
  if (deps.hostPostStop) await takeStackDown(work, resources);
  if (cameAlive(work)) return;

  removeStartMarkers(work);
  // The ports and the folder are how the next call finds the run and its
  // stack again: they go only once everything else is gone.
  if (result.left.length === 0) {
    releaseRunPorts({ repoRoot: deps.repoRoot, runId: id, stateDir: work.stateDir });
    if (reserved) result.removed.push(`ports from ${reserved.dbPort}`);
  }
  if (!work.numbered) return;
  removeGhDir(work);
  removeRunDir(work);
}

async function removeFromDocker(work: Work, recorded: string[]): Promise<void> {
  const { deps, paths, result } = work;
  if (!deps.docker) return;
  try {
    await removeDockerResources(
      deps.docker,
      deps.repoRoot,
      paths,
      runLabels(work.project, work.id, deps.repoRoot),
      recorded,
      result,
    );
  } catch (e) {
    // Docker could not be asked: what is there is unknown, not gone.
    result.left.push(`docker: ${reason(e)}`);
  }
}

/** Whether the run is going on now, though it was not when the cleanup began; says so in `left`. */
function cameAlive({ project, id, deps, result }: Work): boolean {
  const now = runAliveReason(project, id, deps);
  if (now) result.left.push(`run ${id} came alive during the cleanup (${now}); the rest was left`);
  return now !== undefined;
}

/** What is left of a start whose launcher died; a live one was refused before anything was removed. */
function removeStartMarkers({ id, deps, result }: Work): void {
  for (const marker of [startMarkerPath(deps.repoRoot, id), pendingStartPath(deps.repoRoot, id)]) {
    if (!existsSync(marker)) continue;
    rmSync(marker, { force: true });
    result.removed.push("start marker");
  }
}

function removeGhDir({ project, id, paths, deps, result }: Work): void {
  if (!existsSync(paths.ghDir)) return;
  // The directory's name is also run r0's of a project named
  // `<project>-<run id>`: only the one this run marked as its own goes.
  if (!ghDirIsRuns(paths.ghDir, project, id, deps.repoRoot)) {
    result.skipped.push(
      `gh-config ${paths.ghDir}: not marked as run ${id} of this clone (no ${GH_DIR_MARKER} of it inside), and the same directory is run r0 of project ${project}-${id}'s; left alone. If no loop of a project ${project}-${id} uses it, remove it by hand: rm -r '${paths.ghDir}'`,
    );
    return;
  }
  attempt(result, `gh-config ${paths.ghDir}`, () =>
    rmSync(paths.ghDir, { recursive: true, force: true }),
  );
}

/**
 * Whether the run's clone holds work origin lacks: what its result says, or
 * without one a look at the clone. One that cannot be looked at may hold some.
 */
function holdsWork({ paths, deps }: Work): boolean {
  const { wip } =
    readJsonFile<{ wip?: WipResult | null }>(runFile(deps.repoRoot, paths, RESULT_FILE)) ?? {};
  if (wip === undefined) {
    try {
      return mayHoldWork(deps.repoRoot, paths.agentRepo);
    } catch {
      return true;
    }
  }
  return wip !== null && (!wip.pushed || wip.leftOut);
}

/** The first of `kept/<id>`, `kept/<id>-2`, ... that is not taken. */
function freeKeptDir(repoRoot: string, id: string): string {
  let dir = `${KEPT_DIR}/${id}`;
  for (let n = 2; existsSync(join(repoRoot, dir)); n++) dir = `${KEPT_DIR}/${id}-${n}`;
  return dir;
}

/**
 * Moves the clone of a run whose work is not all on origin out of its folder,
 * without what the agent could make git run there. False when it had to stay.
 */
function moveUnsavedWork(work: Work): boolean {
  const { id, paths, deps, result } = work;
  const clone = join(deps.repoRoot, paths.agentRepo);
  try {
    if (!existsSync(clone) || !holdsWork(work)) return true;
    const notes = disarmAgentRepo(deps.repoRoot, paths.agentRepo);
    const kept = freeKeptDir(deps.repoRoot, id);
    mkdirSync(join(deps.repoRoot, KEPT_DIR), { recursive: true });
    renameSync(clone, join(deps.repoRoot, kept));
    result.removed.push(
      [
        `clone ${paths.agentRepo}: its work may not all be on origin, moved to ${kept}`,
        ...notes,
      ].join("; "),
    );
    return true;
  } catch (e) {
    result.left.push(
      `clone ${paths.agentRepo}: its work may not all be on origin and it was not moved: ${reason(e)}`,
    );
    return false;
  }
}

function removeRunDir(work: Work): void {
  const { id, paths, deps, result } = work;
  const dir = join(deps.repoRoot, paths.dir);
  // Only ever `.sandcastle/runs/<run id>`: run r0's directory is `.sandcastle`.
  if (paths.dir !== `${RUNS_DIR}/${id}` || !existsSync(dir)) return;
  if (deps.keepRunDir !== undefined) {
    result.left.push(
      `dir ${paths.dir}: kept, the run's unfinished work was not pushed (${deps.keepRunDir})`,
    );
    return;
  }
  if (result.left.length > 0) return;
  if (deps.keepUnsavedWork && !moveUnsavedWork(work)) return;
  attempt(result, `dir ${paths.dir}`, () => rmSync(dir, { recursive: true, force: true }));
}

/** The run's ports as a start records them (run-ports.mts), written aside and renamed in. */
function writePortsRecord(repoRoot: string, paths: RunPaths, stack: RunStack): void {
  const file = join(repoRoot, paths.ports);
  mkdirSync(dirname(file), { recursive: true });
  const aside = `${file}.${process.pid}.tmp`;
  writeFileSync(
    aside,
    `${JSON.stringify({ runId: paths.runId, ...stack, reservedAt: new Date().toISOString() }, null, 2)}\n`,
  );
  renameSync(aside, file);
}

/** The hostPostStop step: the stack hostPreStart brought up for this run goes down, when it is this run's alone to take down. */
async function takeStackDown(work: Work, resources: RunResources | undefined): Promise<void> {
  const { deps, paths, result } = work;
  if (sharedStackInUse(work)) return;
  // Run r0 of a repo without perRunDatabase got no variables at its start
  // (run-ports.mts) and gets none here.
  const vars = work.numbered || deps.perRunDatabase ? stackVars(work, resources) : {};
  if (vars === undefined) return;
  try {
    const outcome = await deps.hostPostStop?.(vars, paths.claim);
    if (outcome?.failure) result.left.push(`hostPostStop: ${outcome.failure}`);
    else if (outcome?.ran) result.removed.push("hostPostStop ran");
  } catch (e) {
    result.left.push(`hostPostStop: ${reason(e)}`);
  }
}

/**
 * Without perRunDatabase the repo's commands address one stack whichever
 * run calls them (a start refuses a second run for the same reason,
 * start-update.mts). Taking it down would stop the database under a run
 * that is going on: true, with the step under `skipped`, when one is.
 */
function sharedStackInUse({ project, id, deps, result }: Work): boolean {
  if (deps.perRunDatabase) return false;
  const others = otherRunsGoingOn(project, id, deps);
  if (others.length === 0) return false;
  result.skipped.push(
    `hostPostStop: not run, the repo has one stack for all its runs (perRunDatabase is off) and other runs are going on: ${others.join(", ")}`,
  );
  return true;
}

/** The run's variables for hostPostStop; undefined, with the reason in `left` or the log, when it must not run. */
function stackVars(
  work: Work,
  resources: RunResources | undefined,
): Record<string, string> | undefined {
  const { project, id, paths, deps, result } = work;
  const { stack, invalid, recorded } = runStack(project, paths, resources, deps);
  if (invalid !== undefined) {
    result.left.push(
      `hostPostStop: not run, the ports on record are not what a start of run ${id} writes (${invalid}; expected ${project}-${id} inside ${deps.runPorts.from}-${deps.runPorts.to}). Take the run's stack down by hand, then remove the record.`,
    );
    return undefined;
  }
  if (!stack) {
    noPortsOnRecord(work);
    return undefined;
  }
  if (heldByAnotherRun(work, stack) || !putOnRecord(work, stack, recorded === true))
    return undefined;
  return {
    ...runEnv(project, id, { dbPort: stack.dbPort, portBase: stack.portBase }),
    [DB_NAME_ENV]: stack.dbName,
  };
}

const UNFINISHED_CLAIM: Partial<Record<HostPostStopState, string>> = {
  failed: "its hostPostStop failed",
  running: "its hostPostStop is still running",
  abandoned: "its hostPostStop was cut off",
};

/**
 * No ports of the run are on record. A claim that did not end well says a
 * stack was there and may still be: without its ports nothing here can take
 * it down, and nothing may call the run clean. No claim either: the start
 * ended before it reserved ports, so before hostPreStart, and there is no
 * stack of this run.
 */
function noPortsOnRecord({ id, paths, deps, result, log }: Work): void {
  const said = UNFINISHED_CLAIM[hostPostStopState(deps.repoRoot, paths.claim)];
  if (said === undefined) {
    log(`Run ${id}: no ports on record, hostPostStop has no stack to take down.`);
    return;
  }
  result.left.push(
    `hostPostStop: not run, ${said} (${paths.claim}) and run ${id} has no ports on record, so its stack cannot be named. Take the stack down by hand, then remove ${paths.claim}.`,
  );
}

/**
 * The registry gives a dead run's ports to the next start: the stack on
 * them may be another run's by now. True, with the holder in `left`, when
 * a run that is going on holds them.
 */
function heldByAnotherRun({ id, deps, stateDir, result }: Work, stack: RunStack): boolean {
  const holderAlive =
    deps.portHolderAlive ??
    ((holder: PortHolder): boolean =>
      (deps.tmuxAlive ?? tmuxSession)(holder.tmux) !== false ||
      liveStartMarker(holder.repoRoot, holder.runId) !== undefined);
  const mine = (holder: PortHolder): boolean =>
    holder.repoRoot === deps.repoRoot && holder.runId === id;
  const other = portHolders(stateDir).find(
    (holder) =>
      !mine(holder) &&
      Math.abs(holder.dbPort - stack.dbPort) < RUN_PORT_SLOT &&
      holderAlive(holder),
  );
  if (!other) return false;
  result.left.push(
    `hostPostStop: not run, ports from ${stack.dbPort} are now held by run ${other.runId} of ${other.repoRoot}, which is going on`,
  );
  return true;
}

/**
 * Makes sure the run's folder holds the claim's place and the ports. The
 * claim of a numbered run is in its folder, and host.mts never brings the
 * folder back: without it the commands would not run and nothing would say
 * so, while the ports of a stack that may be up are let go. The cleanup
 * holds the run's lock and found it dead, so the folder is its to put back;
 * it goes again once the stack is down. The registry forgets a dead run at
 * the next start of any run: should hostPostStop fail now, the run's own
 * record is what the next cleanup finds the stack by. False, with the
 * reason in `left`, when that could not be written.
 */
function putOnRecord(work: Work, stack: RunStack, recorded: boolean): boolean {
  const { id, paths, deps, result, log } = work;
  const dir = join(deps.repoRoot, paths.dir);
  try {
    if (work.numbered && paths.dir === `${RUNS_DIR}/${id}` && !existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
      log(
        `Run ${id}: its folder was gone while ports from ${stack.dbPort} are on record; put back for the hostPostStop claim.`,
      );
    }
    if (!recorded) writePortsRecord(deps.repoRoot, paths, stack);
    return true;
  } catch (e) {
    result.left.push(
      `hostPostStop: not run, the ports of run ${id} could not be put on record in its folder (${reason(e)}); the stack on ports from ${stack.dbPort} may still be up. The ports stay reserved.`,
    );
    return false;
  }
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

interface OrphanScan {
  /** Runs with something on the machine and nothing alive. */
  orphans: string[];
  /** Runs with something on the machine whose liveness could not be found out. */
  unknown: { runId: string; reason: string }[];
  /** Set when docker could not be asked for the networks of runs: runs without a folder are not seen. */
  dockerError?: string;
}

/** Numbered runs of this project and clone that hold ports in the registry: no folder and no network, maybe a stack. */
function registryRunIds(project: string, deps: CleanupDeps): string[] {
  return portHolders(deps.stateDir ?? runPortsStateDir())
    .filter((holder) => holder.repoRoot === deps.repoRoot && holder.project === project)
    .map((holder) => numberedRunId(holder.runId))
    .filter((id): id is string => id !== undefined);
}

/** Numbered runs of this project and clone that have a labelled network of their name. Throws when docker cannot say. */
function networkRunIds(project: string, docker: RunDocker, repoRoot: string): string[] {
  const wanted = { [LABEL_PROJECT]: project, [LABEL_REPO]: repoRoot };
  const ids: string[] = [];
  for (const name of docker.networksLabelled(wanted)) {
    const network = docker.network(name);
    const id = numberedRunId(network?.labels[LABEL_RUN]);
    if (!network || !id || !hasLabels(network.labels, wanted)) continue;
    if (name === runPaths(project, id).network) ids.push(id);
  }
  return ids;
}

function scanOrphans(project: string, deps: CleanupDeps): OrphanScan {
  const ids = new Set<string>([...listRunIds(deps.repoRoot), ...registryRunIds(project, deps)]);
  const scan: OrphanScan = { orphans: [], unknown: [] };
  if (deps.docker) {
    try {
      for (const id of networkRunIds(project, deps.docker, deps.repoRoot)) ids.add(id);
    } catch (e) {
      scan.dockerError = reason(e);
    }
  }
  for (const id of [...ids].sort((a, b) => runNumber(a) - runNumber(b))) {
    const liveness = runLiveness(project, id, deps);
    if (liveness.state === "dead") scan.orphans.push(id);
    else if (liveness.state === "unknown")
      scan.unknown.push({ runId: id, reason: liveness.reason });
  }
  return scan;
}

/**
 * Ids of the numbered runs of this project and clone that have something on
 * the machine (a folder, whatever is left in it, or a labelled network) and
 * nothing alive, lowest first. Never r0: a loop started by hand is not the
 * Dispatcher's to clear. A run whose liveness is unknown is not an orphan.
 */
export function findOrphans(project: string, deps: CleanupDeps): string[] {
  return scanOrphans(project, deps).orphans;
}

export interface OrphansResult {
  /** One entry per run looked at: cleaned, or refused. */
  runs: CleanupResult[];
  /** Docker could not be asked which runs have a network: a run without a folder may have been missed. */
  dockerUnavailable: boolean;
  /** What stopped the pass before every run was looked at; `runs` holds what was done until then. */
  error?: string;
}

/**
 * Cleans every orphan. A run that turned out to be going on, or whose
 * liveness is unknown, is in `runs` as refused. Never throws: what was done
 * before an error is in the result with the error.
 */
export async function cleanupOrphans(project: string, deps: CleanupDeps): Promise<OrphansResult> {
  const result: OrphansResult = { runs: [], dockerUnavailable: false };
  try {
    const scan = scanOrphans(project, deps);
    result.dockerUnavailable = scan.dockerError !== undefined;
    if (scan.dockerError)
      (deps.log ?? (() => {}))(`docker could not list the networks of runs: ${scan.dockerError}`);
    for (const { runId, reason: why } of scan.unknown)
      result.runs.push({
        runId,
        removed: [],
        left: [],
        skipped: [],
        refused: `Run ${runId} of ${project} is not cleaned: ${why}. Nothing was removed.`,
      });
    for (const runId of scan.orphans) {
      try {
        result.runs.push(await cleanupRun(project, runId, { ...deps, keepUnsavedWork: true }));
      } catch (e) {
        if (!(e instanceof CleanupRefusedError)) throw e;
        result.runs.push({ runId, removed: [], left: [], skipped: [], refused: e.message });
      }
    }
    result.runs.sort((a, b) => runNumber(a.runId) - runNumber(b.runId));
  } catch (e) {
    result.error = reason(e);
  }
  return result;
}

/**
 * Exit codes of `cleanup`. A caller that only reads the code must not take
 * "could not tell" or "something is still there" for clean.
 */
export const CLEANUP_EXIT = {
  /** Nothing of the run or runs is left, nothing was refused. */
  clean: 0,
  /** The command failed: bad arguments, an error outside a run's cleanup. */
  error: 1,
  /** Something is left (see `left`), or docker could not say which runs exist. */
  left: 3,
  /** Refused, nothing removed: the run is going on, its liveness is unknown, or another cleanup works on it. Call again later. */
  refused: RETRYABLE_EXIT_CODE,
} as const;

export interface CleanupIo {
  /** stdout: with --json exactly one line, the JSON object. */
  out(line: string): void;
  /** stderr: what was done, for a human. */
  err(line: string): void;
}

function describeResult(result: CleanupResult, io: CleanupIo): void {
  if (result.refused) {
    io.err(result.refused);
    return;
  }
  for (const line of result.removed) io.err(`${result.runId}: removed ${line}`);
  for (const line of result.skipped) io.err(`${result.runId}: skipped ${line}`);
  for (const line of result.left) io.err(`${result.runId}: LEFT ${line}`);
  if (result.removed.length + result.skipped.length + result.left.length === 0)
    io.err(`${result.runId}: nothing to remove`);
}

const exitFor = (results: CleanupResult[]): number =>
  results.some((r) => r.left.length > 0)
    ? CLEANUP_EXIT.left
    : results.some((r) => r.refused !== undefined)
      ? CLEANUP_EXIT.refused
      : CLEANUP_EXIT.clean;

/**
 * The `cleanup` command: does the work, prints the result and returns the
 * exit code. With --json the object is printed whatever happened.
 */
export async function runCleanupCommand(
  args: CleanupArgs,
  project: string,
  deps: CleanupDeps,
  io: CleanupIo,
): Promise<number> {
  return args.orphans
    ? orphansCommand(args.json, project, deps, io)
    : oneRunCommand(args.runId as string, args.json, project, deps, io);
}

async function orphansCommand(
  json: boolean,
  project: string,
  deps: CleanupDeps,
  io: CleanupIo,
): Promise<number> {
  const result = await cleanupOrphans(project, deps);
  if (json) io.out(JSON.stringify({ schema: 1, ...result }));
  for (const run of result.runs) describeResult(run, io);
  if (result.dockerUnavailable)
    io.err(
      "LEFT docker could not be asked which runs have a network: a run without a folder may be left.",
    );
  if (result.error) {
    io.err(`The cleanup stopped on an error: ${result.error}`);
    return CLEANUP_EXIT.error;
  }
  if (result.dockerUnavailable) return exitFor(result.runs) || CLEANUP_EXIT.left;
  if (result.runs.length === 0)
    io.err("No run of this repo without a live process has anything left.");
  return exitFor(result.runs);
}

async function oneRunCommand(
  runId: string,
  json: boolean,
  project: string,
  deps: CleanupDeps,
  io: CleanupIo,
): Promise<number> {
  let result: CleanupResult = { runId, removed: [], left: [], skipped: [] };
  let error: string | undefined;
  try {
    result = await cleanupRun(project, runId, deps);
  } catch (e) {
    if (e instanceof CleanupRefusedError) result.refused = e.message;
    else error = reason(e);
  }
  if (error === undefined) {
    if (json) io.out(JSON.stringify({ schema: 1, ...result }));
    describeResult(result, io);
    return exitFor([result]);
  }
  if (json) io.out(JSON.stringify({ schema: 1, ...result, error }));
  io.err(`The cleanup of ${runId} failed: ${error}`);
  return CLEANUP_EXIT.error;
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
