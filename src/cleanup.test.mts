import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prepareAgentRepo } from "./agentrepo.mts";
import {
  CLEANUP_EXIT,
  CleanupBusyError,
  type CleanupDeps,
  type ContainerInfo,
  cleanupOrphans,
  cleanupRun,
  containersMounting,
  createRunDocker,
  findOrphans,
  GH_DIR_MARKER,
  LivenessUnknownError,
  type NetworkInfo,
  networkContainers,
  parseCleanupArgs,
  pendingStartPath,
  RunAliveError,
  type RunDocker,
  readRunResources,
  recordRunContainers,
  runCleanupCommand,
  runLabels,
  writeGhDirMarker,
  writePendingStart,
  writeRunResources,
} from "./cleanup.mts";
import { hostPostStopState, runHostPostStop } from "./host.mts";
import { runPaths } from "./run-dir.mts";
import { DEFAULT_RUN_PORTS, reservedRunPorts, reserveRunPorts } from "./run-ports.mts";
import { startMarkerPath, writeStartMarker } from "./run-state.mts";
import { acquireDirLock, processStartedAt } from "./update-lock.mts";

const hex = (seed: string): string => seed.repeat(64).slice(0, 64);

interface World {
  networks: NetworkInfo[];
  containers: ContainerInfo[];
  /** What docker answers when asked which containers mount the run's clone. */
  mounting?: string[];
}

/** A docker that holds networks and containers in memory; never the real one. */
function fakeDocker(world: World, options: { loose?: boolean; down?: boolean } = {}) {
  const calls: string[] = [];
  const check = (): void => {
    if (options.down) throw new Error("Cannot connect to the Docker daemon");
  };
  const docker: RunDocker = {
    network(name) {
      check();
      return world.networks.find((n) => n.name === name);
    },
    container(ref) {
      check();
      return world.containers.find((c) => c.id === ref || c.name === ref);
    },
    containersOnNetwork(networkId) {
      check();
      // `loose`: a filter that matches more than it was asked for.
      return world.containers
        .filter((c) => options.loose || Object.values(c.networks).includes(networkId))
        .map((c) => c.id);
    },
    networksLabelled(labels) {
      check();
      return world.networks
        .filter((n) => Object.entries(labels).every(([k, v]) => n.labels[k] === v))
        .map((n) => n.name);
    },
    async containersMounting(dirs) {
      check();
      calls.push(`mounting ${dirs[0]}`);
      return world.mounting ?? [];
    },
    removeContainer(id) {
      check();
      calls.push(`rm ${id}`);
      world.containers = world.containers.filter((c) => c.id !== id);
    },
    removeNetwork(id) {
      check();
      if (world.containers.some((c) => Object.values(c.networks).includes(id)))
        throw new Error("network has active endpoints");
      calls.push(`network rm ${id}`);
      world.networks = world.networks.filter((n) => n.id !== id);
    },
  };
  return { docker, calls };
}

/** The docker calls that removed something. */
const removals = (s: { calls: string[] }): string[] =>
  s.calls.filter((call) => !call.startsWith("mounting "));

/**
 * hostPostStop as the cleanup command wires it: the real claim and the real
 * commands, run again when the loop's own try failed.
 */
const realPostStop =
  (root: string, commands: string[]): NonNullable<CleanupDeps["hostPostStop"]> =>
  (vars, claimPath) =>
    runHostPostStop(commands, {
      repoRoot: root,
      claimPath,
      env: { ...process.env, ...vars },
      timeoutSeconds: 5,
      log: () => {},
      retryFailed: true,
    });

interface Setup {
  root: string;
  home: string;
  stateDir: string;
  world: World;
  posts: Record<string, string>[];
  deps: CleanupDeps;
  calls: string[];
}

/** A repo with nothing alive in it: no process, no tmux session. */
function setup(extra: Partial<CleanupDeps> = {}, dockerOptions = {}): Setup {
  const root = mkdtempSync(join(tmpdir(), "cleanup-repo-"));
  const home = mkdtempSync(join(tmpdir(), "cleanup-home-"));
  const stateDir = mkdtempSync(join(tmpdir(), "cleanup-ports-"));
  const world: World = { networks: [], containers: [] };
  const posts: Record<string, string>[] = [];
  const { docker, calls } = fakeDocker(world, dockerOptions);
  const deps: CleanupDeps = {
    repoRoot: root,
    home,
    stateDir,
    docker,
    perRunDatabase: true,
    runPorts: DEFAULT_RUN_PORTS,
    hostPostStop: async (vars) => {
      posts.push(vars);
      return { ran: true, failure: null };
    },
    processAlive: () => false,
    processStart: () => undefined,
    tmuxAlive: () => false,
    ...extra,
  };
  return { root, home, stateDir, world, posts, deps, calls };
}

/** What a run of `project` leaves on the machine: folder, resources.json, network, proxy, agent container, ports, gh config. */
async function leaveRun(s: Setup, project: string, runId: string, pid = 4242) {
  const paths = runPaths(project, runId, s.home);
  const labels = runLabels(project, runId, s.root);
  const network: NetworkInfo = { id: hex(`n${project}${runId}`), name: paths.network, labels };
  const proxy: ContainerInfo = {
    id: hex(`p${project}${runId}`),
    name: paths.proxy,
    labels,
    networks: { bridge: hex("b"), [paths.network]: network.id },
  };
  const agent: ContainerInfo = {
    id: hex(`a${project}${runId}`),
    name: `sandcastle-uuid-${project}-${runId}`,
    labels: {},
    networks: { [paths.network]: network.id },
  };
  s.world.networks.push(network);
  s.world.containers.push(proxy, agent);
  const ports = await reserveRunPorts({
    project,
    runId,
    repoRoot: s.root,
    tmux: paths.tmux,
    range: DEFAULT_RUN_PORTS,
    stateDir: s.stateDir,
    portsFile: paths.ports,
    isFree: async () => true,
    alive: () => true,
  });
  if (runId !== "r0") {
    mkdirSync(join(s.root, paths.agentRepo), { recursive: true });
    writeFileSync(join(s.root, paths.agentRepo, "file.txt"), "work\n");
    writeRunResources(s.root, project, runId, {
      pid,
      db: { name: `${project}-${runId}`, port: ports.dbPort },
      processStart: () => "Wed Dec 16 10:00:00 2026",
    });
    mkdirSync(paths.ghDir, { recursive: true });
    writeGhDirMarker(paths.ghDir, project, runId, s.root);
  }
  mkdirSync(join(s.root, paths.logs), { recursive: true });
  writeFileSync(join(s.root, paths.logs, "loop.log"), "log\n");
  return { paths, network, proxy, agent, ports };
}

test("cleanup removes the run's containers, network, proxy, stack, ports, gh config and folder; a second call finds nothing", async () => {
  const s = setup();
  const run = await leaveRun(s, "shop", "r7");
  // A container the supervisor recorded that is no longer on the network.
  const stray: ContainerInfo = { id: hex("e"), name: "sandcastle-stray", labels: {}, networks: {} };
  s.world.containers.push(stray);
  recordRunContainers(s.root, "shop", "r7", [run.agent.id, stray.id]);

  const result = await cleanupRun("shop", "r7", s.deps);

  assert.deepEqual(result.left, []);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(s.world.containers, []);
  assert.deepEqual(s.world.networks, []);
  assert.deepEqual(s.posts, [
    {
      SANDCASTLE_RUN_ID: "r7",
      SANDCASTLE_DB_NAME: "shop-r7",
      SANDCASTLE_DB_PORT: String(run.ports.dbPort),
      SANDCASTLE_PORT_BASE: String(run.ports.dbPort + 1),
    },
  ]);
  assert.equal(existsSync(join(s.root, ".sandcastle", "runs", "r7")), false);
  assert.equal(existsSync(run.paths.ghDir), false);
  assert.equal(
    reservedRunPorts({ repoRoot: s.root, runId: "r7", stateDir: s.stateDir }),
    undefined,
  );
  // The logs are not the cleanup's: they age out on their own (logs.mts).
  assert.equal(readFileSync(join(s.root, run.paths.logs, "loop.log"), "utf8"), "log\n");
  assert.deepEqual(
    result.removed.map((line) => line.split(" ")[0]),
    ["proxy", "container", "container", "network", "hostPostStop", "ports", "gh-config", "dir"],
  );

  const again = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(again, { runId: "r7", removed: [], left: [], skipped: [] });
  assert.equal(s.posts.length, 1);
});

test("containers of another project, of another run and of no run stay", async () => {
  const s = setup();
  await leaveRun(s, "shop", "r7");
  const otherRun = await leaveRun(s, "shop", "r8");
  const otherProject = await leaveRun(s, "book-engine", "r7");
  const supabase: ContainerInfo = {
    id: hex("5"),
    name: "supabase_db_other-repo",
    labels: { "com.docker.compose.project": "other-repo" },
    networks: { supabase_network_other: hex("6") },
  };
  s.world.containers.push(supabase);
  s.world.networks.push({ id: hex("6"), name: "supabase_network_other", labels: {} });

  const result = await cleanupRun("shop", "r7", s.deps);

  assert.deepEqual(result.left, []);
  assert.deepEqual(
    s.world.containers.map((c) => c.name).sort(),
    [
      otherProject.agent.name,
      otherProject.proxy.name,
      otherRun.agent.name,
      otherRun.proxy.name,
      supabase.name,
    ].sort(),
  );
  assert.deepEqual(
    s.world.networks.map((n) => n.name).sort(),
    [otherProject.network.name, otherRun.network.name, "supabase_network_other"].sort(),
  );
  assert.equal(existsSync(join(s.root, ".sandcastle", "runs", "r8", "resources.json")), true);
  assert.ok(reservedRunPorts({ repoRoot: s.root, runId: "r8", stateDir: s.stateDir }));
});

test("a container the network filter returned but that is not on the run's network stays", async () => {
  const s = setup({}, { loose: true });
  await leaveRun(s, "shop", "r7");
  const foreign: ContainerInfo = {
    id: hex("f"),
    name: "postgres-of-someone",
    labels: {},
    networks: { bridge: hex("b") },
  };
  s.world.containers.push(foreign);
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(result.left, []);
  assert.deepEqual(s.world.containers, [foreign]);
});

test("project shop-r1 is not run r1 of project shop: same names, other labels, nothing is touched", async () => {
  const s = setup();
  // Run r0 of project `shop-r1` has the names run r1 of project `shop` would have.
  const theirs = runPaths("shop-r1", "r0", s.home);
  const ours = runPaths("shop", "r1", s.home);
  assert.equal(theirs.network, ours.network);
  assert.equal(theirs.proxy, ours.proxy);
  const labels = runLabels("shop-r1", "r0", s.root);
  const network: NetworkInfo = { id: hex("1"), name: theirs.network, labels };
  const proxy: ContainerInfo = {
    id: hex("2"),
    name: theirs.proxy,
    labels,
    networks: { [theirs.network]: network.id },
  };
  const agent: ContainerInfo = {
    id: hex("3"),
    name: "sandcastle-uuid",
    labels: {},
    networks: { [theirs.network]: network.id },
  };
  s.world.networks.push(network);
  s.world.containers.push(proxy, agent);
  mkdirSync(join(s.root, ours.dir), { recursive: true });

  const result = await cleanupRun("shop", "r1", s.deps);

  assert.deepEqual(s.world.networks, [network]);
  assert.deepEqual(s.world.containers, [proxy, agent]);
  assert.deepEqual(removals(s), []);
  assert.equal(result.skipped.length, 2);
  assert.match(result.skipped.join("\n"), /network sandcastle-egress-shop-r1/);
  assert.match(result.skipped.join("\n"), /proxy sandcastle-egress-proxy-shop-r1/);
  assert.deepEqual(result.left, []);
});

test("a network of the same name in another clone of the repo is not the run's", async () => {
  const s = setup();
  const run = await leaveRun(s, "shop", "r7");
  for (const item of [run.network, run.proxy])
    item.labels = runLabels("shop", "r7", "/other/clone");
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(s.world.networks, [run.network]);
  assert.deepEqual(s.world.containers, [run.proxy, run.agent]);
  assert.equal(result.skipped.length, 2);
});

test("an id in resources.json that is not a full container id is never passed to docker rm", async () => {
  const s = setup();
  await leaveRun(s, "shop", "r7");
  const victim: ContainerInfo = { id: hex("9"), name: "postgres", labels: {}, networks: {} };
  s.world.containers.push(victim);
  const file = join(s.root, ".sandcastle", "runs", "r7", "resources.json");
  const resources = JSON.parse(readFileSync(file, "utf8"));
  // A name and a short id: both resolve in docker, neither is what a supervisor records.
  writeFileSync(file, JSON.stringify({ ...resources, containers: ["postgres", "999999999999"] }));
  await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(s.world.containers, [victim]);
});

test("cleanup refuses a run whose supervisor is alive", async () => {
  const s = setup({
    processAlive: (pid) => pid === 4242,
    processStart: () => "Wed Dec 16 10:00:00 2026",
  });
  const run = await leaveRun(s, "shop", "r7");
  await assert.rejects(cleanupRun("shop", "r7", s.deps), (e: unknown) => {
    assert.ok(e instanceof RunAliveError);
    assert.match(e.message, /r7.*4242/);
    return true;
  });
  assert.deepEqual(removals(s), []);
  assert.deepEqual(s.posts, []);
  assert.equal(s.world.containers.length, 2);
  assert.equal(existsSync(join(s.root, run.paths.dir, "resources.json")), true);
  assert.deepEqual(findOrphans("shop", s.deps), []);
});

test("cleanup refuses a run whose tmux session is alive", async () => {
  const s = setup({ tmuxAlive: (socket) => socket === "sandcastle-shop-r7" });
  await leaveRun(s, "shop", "r7");
  await assert.rejects(cleanupRun("shop", "r7", s.deps), RunAliveError);
  assert.deepEqual(removals(s), []);
});

test("a run that is still starting is alive: a live start marker refuses the cleanup and hides the run from the orphans", async () => {
  // The launcher is in hostPreStart: ports reserved, ports.json written, no tmux session, no supervisor.
  const s = setup({
    processAlive: (pid) => pid === 777,
    processStart: () => "Wed Dec 16 10:00:00 2026",
  });
  const paths = runPaths("shop", "r9", s.home);
  await reserveRunPorts({
    project: "shop",
    runId: "r9",
    repoRoot: s.root,
    tmux: paths.tmux,
    range: DEFAULT_RUN_PORTS,
    stateDir: s.stateDir,
    portsFile: paths.ports,
    isFree: async () => true,
    alive: () => true,
  });
  writeStartMarker(s.root, "r9", { pid: 777, startedAt: () => "Wed Dec 16 10:00:00 2026" });

  assert.deepEqual(findOrphans("shop", s.deps), []);
  assert.deepEqual(await cleanupOrphans("shop", s.deps), { runs: [], dockerUnavailable: false });
  await assert.rejects(cleanupRun("shop", "r9", s.deps), (e: unknown) => {
    assert.ok(e instanceof RunAliveError);
    assert.match(e.message, /starting.*777/);
    return true;
  });
  assert.deepEqual(s.posts, []);
  assert.equal(existsSync(join(s.root, paths.ports)), true);
  assert.equal(existsSync(startMarkerPath(s.root, "r9")), true);
  assert.ok(reservedRunPorts({ repoRoot: s.root, runId: "r9", stateDir: s.stateDir }));
});

test("the marker of a launcher that died goes with the run", async () => {
  const s = setup();
  await leaveRun(s, "shop", "r7");
  writeStartMarker(s.root, "r7", { pid: 777, startedAt: () => "Wed Dec 16 10:00:00 2026" });
  assert.deepEqual(findOrphans("shop", s.deps), ["r7"]);
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(result.left, []);
  assert.ok(result.removed.includes("start marker"));
  assert.equal(existsSync(startMarkerPath(s.root, "r7")), false);
});

test("a start that begins while the cleanup works stops it before hostPostStop and the folder", async () => {
  const s = setup();
  let starting = false;
  s.deps.processAlive = (pid) => starting && pid === 777;
  s.deps.processStart = () => "Wed Dec 16 10:00:00 2026";
  const run = await leaveRun(s, "shop", "r7");
  const removeContainer = s.deps.docker?.removeContainer.bind(s.deps.docker);
  (s.deps.docker as RunDocker).removeContainer = (id) => {
    removeContainer?.(id);
    // The same run is started again while its old containers go.
    writeStartMarker(s.root, "r7", { pid: 777, startedAt: () => "Wed Dec 16 10:00:00 2026" });
    starting = true;
  };
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.match(result.left.join("\n"), /came alive/);
  assert.deepEqual(s.posts, []);
  assert.equal(existsSync(join(s.root, run.paths.ports)), true);
  assert.ok(reservedRunPorts({ repoRoot: s.root, runId: "r7", stateDir: s.stateDir }));
});

test("two cleanups of one run do not work at once: the second is refused while the first holds the run's lock", async () => {
  const s = setup();
  await leaveRun(s, "shop", "r7");
  let second: unknown;
  s.deps.hostPostStop = async (vars) => {
    s.posts.push(vars);
    // A second cleanup of the same run arrives while hostPostStop runs.
    second = await cleanupRun("shop", "r7", s.deps).catch((e: unknown) => e);
    return { ran: true, failure: null };
  };
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(result.left, []);
  assert.ok(second instanceof CleanupBusyError, String(second));
  assert.equal(s.posts.length, 1);
  // Another run is not held up by it.
  await leaveRun(s, "shop", "r8");
  const lock = acquireDirLock(join(s.root, ".sandcastle", "logs", "cleanup-lock", "r7"));
  try {
    assert.deepEqual((await cleanupRun("shop", "r8", s.deps)).left, []);
    await assert.rejects(cleanupRun("shop", "r7", s.deps), CleanupBusyError);
  } finally {
    lock();
  }
  assert.deepEqual(await cleanupRun("shop", "r7", s.deps), {
    runId: "r7",
    removed: [],
    left: [],
    skipped: [],
  });
});

test("egress off: the agent's container is on Docker's default network and goes by its id in resources.json", async () => {
  const s = setup();
  mkdirSync(join(s.root, ".sandcastle", "runs", "r7"), { recursive: true });
  writeRunResources(s.root, "shop", "r7", { pid: 4242, db: null, processStart: () => "x" });
  const agent: ContainerInfo = {
    id: hex("a"),
    name: "sandcastle-0b0f6c1e",
    labels: {},
    networks: { bridge: hex("b") },
  };
  // Another run's agent container, same image, same default network, not on this run's record.
  const other: ContainerInfo = { ...agent, id: hex("c"), name: "sandcastle-77aa01d2" };
  s.world.containers.push(agent, other);
  recordRunContainers(s.root, "shop", "r7", [agent.id]);
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(result.left, []);
  assert.deepEqual(s.world.containers, [other]);
});

test("containersMounting names the containers that mount something of the given directory, whole path segments only", async () => {
  const dir = "/repos/shop/.sandcastle/runs/r1/agent-repo";
  const mounts: Record<string, string> = {
    [hex("1")]: `${dir}/.sandcastle/worktrees/batch\n/home/x/.cache/gh\n`,
    [hex("2")]: `${dir}\n`,
    // Run r10 and a sibling directory start with the same characters.
    [hex("3")]: "/repos/shop/.sandcastle/runs/r10/agent-repo/.sandcastle/worktrees/batch\n",
    [hex("4")]: `${dir}-old/x\n`,
    [hex("5")]: "/var/lib/postgres\n",
  };
  const calls: string[][] = [];
  const exec = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "ps") return `${Object.keys(mounts).join("\n")}\nnot-an-id\n`;
    return mounts[args.at(-1) as string] ?? "";
  };
  assert.deepEqual(await containersMounting([dir], exec), [hex("1"), hex("2")]);
  assert.deepEqual(calls[0], ["ps", "-a", "--no-trunc", "--format", "{{.ID}}"]);
  // A container looked at once is not inspected again: its mounts do not change.
  calls.length = 0;
  assert.deepEqual(await containersMounting([dir], exec), [hex("1"), hex("2")]);
  assert.deepEqual(calls.length, 1);
  // A docker that cannot say is not a docker with no such container.
  await assert.rejects(
    containersMounting([dir], async () => {
      throw new Error("Cannot connect to the Docker daemon");
    }),
    /Cannot connect/,
  );
});

test("networkContainers lists the full ids of the containers attached to the network and nothing else", async () => {
  const net = "a".repeat(64);
  const proxy = "d".repeat(64);
  const agent = "e".repeat(64);
  const foreign = "f".repeat(64);
  const calls: string[][] = [];
  let down = false;
  const answers: Record<string, (target: string) => string> = {
    "network inspect": () => net,
    "ps -a": () => `${proxy}\n${agent}\n${foreign}`,
    "container inspect": (target) =>
      target === foreign ? "b".repeat(64) : `${"b".repeat(64)} ${net} `,
  };
  const exec = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (down) throw new Error("Cannot connect to the Docker daemon");
    const answer = answers[`${args[0]} ${args[1]}`] as (target: string) => string;
    return answer(args.at(-1) as string);
  };
  assert.deepEqual(await networkContainers("sandcastle-egress-shop-r7", exec), [proxy, agent]);
  assert.deepEqual(calls[1], [
    "ps",
    "-a",
    "--no-trunc",
    "--filter",
    `network=${net}`,
    "--format",
    "{{.ID}}",
  ]);
  // A container checked once is not inspected again.
  calls.length = 0;
  assert.deepEqual(await networkContainers("sandcastle-egress-shop-r7", exec), [proxy, agent]);
  assert.deepEqual(
    calls.filter((args) => args[0] === "container").map((args) => args.at(-1)),
    [foreign],
  );
  down = true;
  await assert.rejects(networkContainers("sandcastle-egress-shop-r7", exec), /Cannot connect/);
});

test("a pid that another process got after the run died does not keep the run alive", async () => {
  const s = setup({
    processAlive: () => true,
    // Not the start time the supervisor recorded.
    processStart: () => "Thu Dec 16 12:00:00 2100",
  });
  await leaveRun(s, "shop", "r7");
  assert.deepEqual(findOrphans("shop", s.deps), ["r7"]);
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(result.left, []);
  assert.deepEqual(s.world.containers, []);
});

test("a live pid whose start time cannot be read counts as the run", async () => {
  const s = setup({ processAlive: () => true, processStart: () => undefined });
  await leaveRun(s, "shop", "r7");
  await assert.rejects(cleanupRun("shop", "r7", s.deps), RunAliveError);
});

test("findOrphans returns a run whose supervisor was killed with SIGKILL", async () => {
  const s = setup({ processAlive: undefined, processStart: undefined, docker: undefined });
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    await once(child, "spawn");
    const pid = child.pid as number;
    assert.ok(processStartedAt(pid), "ps reports the start time of a live process");
    mkdirSync(join(s.root, ".sandcastle", "runs", "r3"), { recursive: true });
    writeRunResources(s.root, "shop", "r3", { pid, db: { name: "shop-r3", port: 21000 } });
    assert.equal(readRunResources(s.root, "shop", "r3")?.pidStartedAt, processStartedAt(pid));
    assert.deepEqual(findOrphans("shop", s.deps), []);
    await assert.rejects(cleanupRun("shop", "r3", s.deps), RunAliveError);

    child.kill("SIGKILL");
    await once(child, "exit");
    assert.deepEqual(findOrphans("shop", s.deps), ["r3"]);
  } finally {
    child.kill("SIGKILL");
  }
});

test("findOrphans sees a run by its folder or its labelled network, and never r0", async () => {
  const s = setup();
  await leaveRun(s, "shop", "r0");
  mkdirSync(join(s.root, ".sandcastle", "runs", "r2"), { recursive: true });
  s.world.networks.push(
    { id: hex("4"), name: "sandcastle-egress-shop-r5", labels: runLabels("shop", "r5", s.root) },
    {
      id: hex("5"),
      name: "sandcastle-egress-shop-r6",
      labels: runLabels("shop", "r6", "/other/clone"),
    },
    { id: hex("6"), name: "sandcastle-egress-book-r4", labels: runLabels("book", "r4", s.root) },
  );
  assert.deepEqual(findOrphans("shop", s.deps), ["r2", "r5"]);
});

test("cleanup --orphans after a reboot clears every numbered run of the repo and leaves r0 and other repos alone", async () => {
  const s = setup();
  const r0 = await leaveRun(s, "shop", "r0");
  await leaveRun(s, "shop", "r3");
  await leaveRun(s, "shop", "r4");
  // book-engine is another repo on the same machine, with a run of the same number.
  const bookEngine = setup();
  const other = await leaveRun(bookEngine, "book-engine", "r3");
  s.world.networks.push(...bookEngine.world.networks);
  s.world.containers.push(...bookEngine.world.containers);

  const { runs: results, dockerUnavailable } = await cleanupOrphans("shop", s.deps);

  assert.equal(dockerUnavailable, false);
  assert.deepEqual(
    results.map((r) => r.runId),
    ["r3", "r4"],
  );
  for (const r of results) assert.deepEqual(r.left, []);
  assert.deepEqual(
    s.world.networks.map((n) => n.name).sort(),
    [other.network.name, r0.network.name].sort(),
  );
  assert.deepEqual(
    s.world.containers.map((c) => c.name).sort(),
    [other.agent.name, other.proxy.name, r0.agent.name, r0.proxy.name].sort(),
  );
  assert.equal(existsSync(join(s.root, ".sandcastle", "runs", "r4")), false);
  assert.equal(existsSync(join(s.root, ".sandcastle")), true);
  assert.deepEqual(await cleanupOrphans("shop", s.deps), { runs: [], dockerUnavailable: false });
});

/** Run r7's clone with a worktree in it, and its result.json. */
async function leaveWork(result: string | undefined) {
  const s = setup();
  const gitIn = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const origin = mkdtempSync(join(tmpdir(), "cleanup-origin-"));
  gitIn(origin, "init", "--quiet", "--bare", "--initial-branch=main");
  gitIn(s.root, "init", "--quiet", "--initial-branch=main");
  gitIn(s.root, "remote", "add", "origin", origin);
  const user = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  gitIn(s.root, ...user, "commit", "--quiet", "--allow-empty", "-m", "init");
  gitIn(s.root, "push", "--quiet", "origin", "main");
  const clone = prepareAgentRepo(s.root, "main", ".sandcastle/runs/r7/agent-repo");
  await leaveRun(s, "shop", "r7");
  const worktree = join(clone, ".sandcastle", "worktrees", "b");
  gitIn(clone, "worktree", "add", "--quiet", "-b", "b", worktree, "HEAD");
  writeFileSync(join(worktree, "work.txt"), "work\n");
  gitIn(clone, "config", "core.fsmonitor", "touch PWNED");
  const records = join(s.root, ".sandcastle", "logs", "runs", "r7");
  mkdirSync(records, { recursive: true });
  if (result !== undefined) writeFileSync(join(records, "result.json"), result);
  const kept = (name = "r7"): string =>
    join(s.root, ".sandcastle", "runs", "kept", name, ".sandcastle", "worktrees", "b", "work.txt");
  return { s, clone, worktree, kept, runDir: join(s.root, ".sandcastle", "runs", "r7") };
}
const resultWith = (wip: unknown): string => JSON.stringify({ schema: 1, runId: "r7", wip });

test("cleanup --orphans keeps the clone of a run whose work is not all on origin, out of the run's folder", async () => {
  const ref = "sandcastle-wip/r7/1/b";
  for (const [name, record, kept] of [
    ["not pushed", resultWith({ pushed: false, ref: null, leftOut: false }), true],
    ["pushed in part", resultWith({ pushed: true, ref, leftOut: true }), true],
    ["no result", undefined, true],
    ["a result nobody can read", "{", true],
    ["pushed", resultWith({ pushed: true, ref, leftOut: false }), false],
    ["nothing left", resultWith(null), false],
  ] as const) {
    const { s, kept: keptFile, runDir } = await leaveWork(record);
    const [result] = (await cleanupOrphans("shop", s.deps)).runs;
    // The run itself is clean: the Dispatcher starts the next one.
    assert.ok(result, name);
    assert.deepEqual([result.left, result.skipped], [[], []], name);
    assert.equal(existsSync(runDir), false, name);
    assert.equal(existsSync(keptFile()), kept, name);
    const moved = result.removed.some((line) => line.includes(".sandcastle/runs/kept/r7"));
    assert.equal(moved, kept, name);
    assert.deepEqual((await cleanupOrphans("shop", s.deps)).runs, [], name);
  }
});

test("a run without a result whose clone holds nothing leaves nothing behind", async () => {
  const { s, clone, worktree, runDir } = await leaveWork(undefined);
  execFileSync("git", ["worktree", "remove", "--force", worktree], { cwd: clone, stdio: "ignore" });
  await cleanupOrphans("shop", s.deps);
  assert.equal(existsSync(runDir), false);
  assert.equal(existsSync(join(s.root, ".sandcastle", "runs", "kept")), false);
});

test("a kept clone never goes over one that is there already", async () => {
  const { s, kept } = await leaveWork(undefined);
  for (const name of ["r7", "r7-2"])
    mkdirSync(join(s.root, ".sandcastle", "runs", "kept", name), { recursive: true });
  const [result] = (await cleanupOrphans("shop", s.deps)).runs;
  assert.ok(result?.removed.some((line) => line.includes(".sandcastle/runs/kept/r7-3")));
  assert.equal(existsSync(kept("r7-3")), true);
  const config = join(s.root, ".sandcastle", "runs", "kept", "r7-3", ".git", "config");
  assert.doesNotMatch(readFileSync(config, "utf8"), /fsmonitor/);
  assert.equal(existsSync(kept()), false);
});

for (const [name, damage, aside] of [
  [
    "with a link for a hook",
    (dir) => {
      mkdirSync(join(dir, "hooks"), { recursive: true });
      symlinkSync("/bin/sh", join(dir, "hooks", "pre-commit"));
    },
    true,
  ],
  ["without a HEAD", (dir) => rmSync(join(dir, "HEAD")), true],
  ["that is gone", (dir) => rmSync(dir, { recursive: true }), false],
] as [string, (gitDir: string) => void, boolean][]) {
  test(`a clone with a git dir ${name} is kept with the git dir put aside, and holds no later run back`, async () => {
    const { s, clone, kept, runDir } = await leaveWork(undefined);
    damage(join(clone, ".git"));
    const [result] = (await cleanupOrphans("shop", s.deps)).runs;
    assert.deepEqual(result?.left, []);
    assert.equal(existsSync(runDir), false);
    assert.equal(existsSync(kept()), true);
    const moved = join(s.root, ".sandcastle", "runs", "kept", "r7");
    assert.equal(existsSync(join(moved, ".git")), false);
    assert.equal(existsSync(join(moved, ".git.agent")), aside);
    assert.equal(/its git dir .*\.git\.agent/.test(String(result?.removed)), aside);
    assert.deepEqual((await cleanupOrphans("shop", s.deps)).runs, []);
  });
}

test("a clone that cannot be moved stays, and is reported as left", async () => {
  const { s, worktree } = await leaveWork(undefined);
  writeFileSync(join(s.root, ".sandcastle", "runs", "kept"), "in the way\n");
  const [result] = (await cleanupOrphans("shop", s.deps)).runs;
  assert.match(String(result?.left), /agent-repo.*it was not moved/);
  assert.equal(existsSync(join(worktree, "work.txt")), true);
});

test("cleanup --run removes the folder also when the run's work is not on origin", async () => {
  const s = setup();
  await leaveRun(s, "shop", "r7");
  mkdirSync(join(s.root, ".sandcastle", "runs", "r7", "agent-repo"), { recursive: true });
  const records = join(s.root, ".sandcastle", "logs", "runs", "r7");
  mkdirSync(records, { recursive: true });
  writeFileSync(join(records, "result.json"), JSON.stringify({ wip: { pushed: false } }));
  await cleanupRun("shop", "r7", s.deps);
  assert.equal(existsSync(join(s.root, ".sandcastle", "runs", "kept")), false);
  assert.equal(existsSync(join(s.root, ".sandcastle", "runs", "r7")), false);
});

test("cleanup of r0 on request removes its labelled network and proxy and never the .sandcastle directory", async () => {
  const s = setup({ perRunDatabase: false });
  const run = await leaveRun(s, "shop", "r0");
  writeFileSync(join(s.root, ".sandcastle", "config.json"), "{}\n");
  const result = await cleanupRun("shop", "r0", s.deps);
  assert.deepEqual(result.left, []);
  assert.deepEqual(s.world.containers, []);
  assert.deepEqual(s.world.networks, []);
  // A repo without perRunDatabase: its one stack goes down without the run's variables.
  assert.deepEqual(s.posts, [{}]);
  assert.equal(existsSync(join(s.root, ".sandcastle", "config.json")), true);
  assert.equal(existsSync(join(s.root, run.paths.logs, "loop.log")), true);
  assert.ok(!result.removed.some((line) => line.startsWith("dir")));
});

test("the network and proxy of a loop started before runs were labelled are left alone", async () => {
  const s = setup({ perRunDatabase: false, hostPostStop: undefined });
  const run = await leaveRun(s, "shop", "r0");
  run.network.labels = {};
  run.proxy.labels = {};
  const result = await cleanupRun("shop", "r0", s.deps);
  assert.deepEqual(s.world.networks, [run.network]);
  assert.deepEqual(s.world.containers, [run.proxy, run.agent]);
  assert.equal(result.skipped.length, 2);
  assert.deepEqual(removals(s), []);
});

test("docker that cannot be asked leaves the folder, so the run is found again", async () => {
  const s = setup({}, { down: true });
  const { docker } = fakeDocker(s.world);
  await leaveRun(s, "shop", "r7");
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.match(result.left.join("\n"), /^docker: .*Cannot connect/);
  assert.equal(existsSync(join(s.root, ".sandcastle", "runs", "r7", "resources.json")), true);
  assert.ok(reservedRunPorts({ repoRoot: s.root, runId: "r7", stateDir: s.stateDir }));
  assert.deepEqual(findOrphans("shop", s.deps), ["r7"]);
  // Docker is back: the same call finishes the job.
  const retry = await cleanupRun("shop", "r7", { ...s.deps, docker });
  assert.deepEqual(retry.left, []);
  assert.deepEqual(s.world.containers, []);
  assert.equal(existsSync(join(s.root, ".sandcastle", "runs", "r7")), false);
});

test("a failed hostPostStop keeps the folder and the ports for the next try", async () => {
  let fail = true;
  const seen: Record<string, string>[] = [];
  const s = setup({
    hostPostStop: async (vars) => {
      seen.push(vars);
      return fail
        ? { ran: true, failure: "hostPostStop failed: supabase stop exited 1" }
        : { ran: true, failure: null };
    },
  });
  await leaveRun(s, "shop", "r7");
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(result.left, ["hostPostStop: hostPostStop failed: supabase stop exited 1"]);
  assert.deepEqual(s.world.containers, []);
  assert.equal(existsSync(join(s.root, ".sandcastle", "runs", "r7", "resources.json")), true);
  assert.ok(reservedRunPorts({ repoRoot: s.root, runId: "r7", stateDir: s.stateDir }));
  fail = false;
  const retry = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(retry.left, []);
  assert.deepEqual(seen[1], seen[0]);
  assert.equal(existsSync(join(s.root, ".sandcastle", "runs", "r7")), false);
});

test("the stack goes down with the port in resources.json when the registry no longer holds the run", async () => {
  const s = setup();
  const run = await leaveRun(s, "shop", "r7");
  // Another start dropped the dead run's reservation (reserveRunPorts does).
  writeFileSync(join(s.stateDir, "ports.json"), '{"reservations":[]}\n');
  await cleanupRun("shop", "r7", s.deps);
  assert.equal(s.posts[0]?.SANDCASTLE_DB_PORT, String(run.ports.dbPort));
  assert.equal(s.posts[0]?.SANDCASTLE_DB_NAME, "shop-r7");
});

test("host mode has no docker: cleanup takes the stack down and removes the folder", async () => {
  const s = setup({ docker: undefined });
  await leaveRun(s, "shop", "r7");
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(result.left, []);
  assert.equal(s.posts.length, 1);
  assert.equal(existsSync(join(s.root, ".sandcastle", "runs", "r7")), false);
});

test("resources.json carries what the plan names and collects container ids once each", () => {
  const root = mkdtempSync(join(tmpdir(), "cleanup-res-"));
  assert.equal(readRunResources(root, "shop", "r7"), undefined);
  writeRunResources(root, "shop", "r7", {
    pid: 99,
    db: { name: "shop-r7", port: 21011 },
    processStart: () => "Wed Dec 16 10:00:00 2026",
    now: () => Date.parse("2026-12-16T09:00:00Z"),
  });
  recordRunContainers(root, "shop", "r7", [hex("a")]);
  recordRunContainers(root, "shop", "r7", [hex("a"), hex("b"), "not-an-id"]);
  assert.deepEqual(
    JSON.parse(readFileSync(join(root, ".sandcastle", "runs", "r7", "resources.json"), "utf8")),
    {
      runId: "r7",
      pid: 99,
      pidStartedAt: "Wed Dec 16 10:00:00 2026",
      startedAt: "2026-12-16T09:00:00.000Z",
      containers: [hex("a"), hex("b")],
      network: "sandcastle-egress-shop-r7",
      proxy: "sandcastle-egress-proxy-shop-r7",
      db: { name: "shop-r7", port: 21011 },
    },
  );
  // The supervisor takes the file over from the launcher and keeps what was recorded.
  writeRunResources(root, "shop", "r7", { pid: 100, db: null, processStart: () => undefined });
  const taken = readRunResources(root, "shop", "r7");
  assert.equal(taken?.pid, 100);
  assert.deepEqual(taken?.containers, [hex("a"), hex("b")]);
  assert.deepEqual(taken?.db, { name: "shop-r7", port: 21011 });
  // Run r0 keeps no such file: its directory is .sandcastle itself.
  writeRunResources(root, "shop", "r0", { pid: 1, db: null });
  assert.equal(existsSync(join(root, ".sandcastle", "resources.json")), false);
  assert.equal(readRunResources(root, "shop", "r0"), undefined);
});

test("createRunDocker reads docker's answers and tells a missing object from a docker that failed", () => {
  const calls: string[][] = [];
  const missing = (what: string): never => {
    throw Object.assign(new Error("Command failed"), { stderr: `Error: No such ${what}: x\n` });
  };
  const answers: Record<string, (target: string) => string> = {
    "network inspect": (target) => {
      if (target === "gone") return missing("network");
      if (target === "down") throw new Error("Cannot connect to the Docker daemon");
      // docker resolves an id prefix too; the name it answers with is what counts.
      return JSON.stringify({ Id: hex("1"), Name: "net-full-name", Labels: { k: "v" } });
    },
    "container inspect": (target) => {
      if (target === "gone") return missing("container");
      return JSON.stringify({
        Id: hex("2"),
        Name: "/proxy",
        Config: { Labels: null },
        NetworkSettings: { Networks: { net: { NetworkID: hex("1") } } },
      });
    },
    "ps -a": () => `${hex("2")}\n${hex("3")}\n`,
    "network ls": () => "net-a\nnet-b\n",
    "rm -f": () => "",
    "network rm": () => "",
  };
  const docker = createRunDocker((args) => {
    calls.push(args);
    const answer = answers[`${args[0]} ${args[1]}`] as (target: string) => string;
    return answer(args[args.length - 1] as string);
  });
  assert.equal(docker.network("gone"), undefined);
  assert.throws(() => docker.network("down"), /Cannot connect/);
  assert.equal(docker.network("net"), undefined);
  assert.deepEqual(docker.network("net-full-name"), {
    id: hex("1"),
    name: "net-full-name",
    labels: { k: "v" },
  });
  assert.equal(docker.container("gone"), undefined);
  assert.deepEqual(docker.container("proxy"), {
    id: hex("2"),
    name: "proxy",
    labels: {},
    networks: { net: hex("1") },
  });
  assert.deepEqual(docker.containersOnNetwork(hex("1")), [hex("2"), hex("3")]);
  assert.deepEqual(calls[calls.length - 1], [
    "ps",
    "-a",
    "--no-trunc",
    "--filter",
    `network=${hex("1")}`,
    "--format",
    "{{.ID}}",
  ]);
  assert.deepEqual(docker.networksLabelled({ "sandcastle.project": "shop" }), ["net-a", "net-b"]);
  assert.deepEqual(calls[calls.length - 1], [
    "network",
    "ls",
    "--filter",
    "label=sandcastle.project=shop",
    "--format",
    "{{.Name}}",
  ]);
  docker.removeContainer(hex("2"));
  // With its anonymous volumes.
  assert.deepEqual(calls[calls.length - 1], ["rm", "-f", "-v", hex("2")]);
  docker.removeNetwork(hex("1"));
  assert.deepEqual(calls[calls.length - 1], ["network", "rm", hex("1")]);
});

test("cleanup arguments: one run or the orphans, never both, never neither", () => {
  assert.deepEqual(parseCleanupArgs(["--run", "r7"]), { runId: "r7", orphans: false, json: false });
  assert.deepEqual(parseCleanupArgs(["--run=r0", "--json"]), {
    runId: "r0",
    orphans: false,
    json: true,
  });
  assert.deepEqual(parseCleanupArgs(["--json", "--orphans"]), {
    runId: undefined,
    orphans: true,
    json: true,
  });
  assert.throws(() => parseCleanupArgs([]), /--run <id> or --orphans/);
  assert.throws(() => parseCleanupArgs(["--run", "r7", "--orphans"]), /--run <id> or --orphans/);
  assert.throws(() => parseCleanupArgs(["--run"]), /--run needs/);
  assert.throws(() => parseCleanupArgs(["--run", "shop-r1"]), /run id must be/);
  assert.throws(() => parseCleanupArgs(["--orphans", "--force"]), /--force/);
});

test("ports.json of the run's folder names the stack, before resources.json and the registry", async () => {
  const s = setup();
  await leaveRun(s, "shop", "r7");
  writeFileSync(join(s.stateDir, "ports.json"), '{"reservations":[]}\n');
  writeFileSync(
    join(s.root, runPaths("shop", "r7").ports),
    JSON.stringify({
      runId: "r7",
      dbName: "shop-r7",
      dbPort: 21044,
      portBase: 21045,
      reservedAt: "2026-12-16T09:00:00.000Z",
    }),
  );
  await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(s.posts, [
    {
      SANDCASTLE_RUN_ID: "r7",
      SANDCASTLE_DB_NAME: "shop-r7",
      SANDCASTLE_DB_PORT: "21044",
      SANDCASTLE_PORT_BASE: "21045",
    },
  ]);
});

test("a start that died after reserving ports: ports.json alone takes the stack down and the folder goes", async () => {
  const s = setup();
  const dir = join(s.root, ".sandcastle", "runs", "r9");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "ports.json"),
    JSON.stringify({ runId: "r9", dbName: "shop-r9", dbPort: 21011, portBase: 21012 }),
  );
  assert.deepEqual(findOrphans("shop", s.deps), ["r9"]);
  const result = await cleanupRun("shop", "r9", s.deps);
  assert.deepEqual(result.left, []);
  assert.equal(s.posts[0]?.SANDCASTLE_DB_PORT, "21011");
  assert.equal(existsSync(dir), false);
});

test("a folder holding only a hostPostStop claim is an orphan and goes without running anything", async () => {
  const s = setup();
  const dir = join(s.root, ".sandcastle", "runs", "r4");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "host-post-stop.claim"), "done\n");
  assert.deepEqual(findOrphans("shop", s.deps), ["r4"]);
  const [result] = (await cleanupOrphans("shop", s.deps)).runs;
  assert.deepEqual(result?.removed, ["dir .sandcastle/runs/r4"]);
  assert.deepEqual(s.posts, []);
  assert.equal(existsSync(dir), false);
});

test("names are compared whole: r1 is not r10, shop is not shop-api", async () => {
  const s = setup();
  const r10 = await leaveRun(s, "shop", "r10");
  const api = setup();
  const apiRun = await leaveRun(api, "shop-api", "r1");
  s.world.networks.push(...api.world.networks);
  s.world.containers.push(...api.world.containers);
  mkdirSync(join(s.root, ".sandcastle", "runs", "r1"), { recursive: true });

  const result = await cleanupRun("shop", "r1", s.deps);

  assert.deepEqual(result.removed, ["dir .sandcastle/runs/r1"]);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(removals(s), []);
  assert.deepEqual(s.world.networks, [r10.network, apiRun.network]);
  assert.equal(s.world.containers.length, 4);
  assert.equal(existsSync(join(s.root, ".sandcastle", "runs", "r10", "resources.json")), true);
  assert.ok(reservedRunPorts({ repoRoot: s.root, runId: "r10", stateDir: s.stateDir }));
  assert.equal(existsSync(r10.paths.ghDir), true);
  assert.deepEqual(findOrphans("shop", s.deps), ["r10"]);
});

// hostPostStop with the real claim and real commands (host.mts).

const STARTED = "Wed Dec 16 10:00:00 2026";

test("perRunDatabase off: hostPostStop is not run while another run of the repo is going on; the run's own things still go", async () => {
  const others: [string, (s: Setup) => void, Partial<CleanupDeps>][] = [
    ["r0 (running)", () => {}, { tmuxAlive: (socket) => socket === runPaths("shop", "r0").tmux }],
    [
      "r9 (starting)",
      (s) => void writeStartMarker(s.root, "r9", { pid: 777, startedAt: () => STARTED }),
      { processAlive: (pid) => pid === 777, processStart: () => STARTED },
    ],
    [
      "r8 (stopping)",
      (s) => {
        mkdirSync(join(s.root, ".sandcastle", "runs", "r8"), { recursive: true });
        writeRunResources(s.root, "shop", "r8", {
          pid: 555,
          db: null,
          processStart: () => STARTED,
        });
      },
      { processAlive: (pid) => pid === 555, processStart: () => STARTED },
    ],
    [
      "r5 (starting)",
      (s) => void writePendingStart(s.root, "r5", { pid: 888, startedAt: () => STARTED }),
      { processAlive: (pid) => pid === 888, processStart: () => STARTED },
    ],
    [
      // tmux cannot say whether r0 is going on: not known to be over.
      "r0 (running)",
      () => {},
      { tmuxAlive: (socket) => (socket === runPaths("shop", "r0").tmux ? undefined : false) },
    ],
  ];
  for (const [named, arrange, extra] of others) {
    const s = setup({ perRunDatabase: false, ...extra });
    const mark = join(mkdtempSync(join(tmpdir(), "cleanup-mark-")), "ran");
    s.deps.hostPostStop = realPostStop(s.root, [`echo down >> '${mark}'`]);
    const run = await leaveRun(s, "shop", "r7");
    arrange(s);
    const result = await cleanupRun("shop", "r7", s.deps);
    assert.equal(existsSync(mark), false, named);
    assert.equal(result.skipped.length, 1, named);
    assert.match(result.skipped[0] as string, /^hostPostStop: not run, .*perRunDatabase is off/);
    assert.ok(result.skipped[0]?.includes(named), `${named}: ${result.skipped[0]}`);
    assert.deepEqual(result.left, [], named);
    assert.deepEqual(s.world.containers, [], named);
    assert.deepEqual(s.world.networks, [], named);
    assert.equal(existsSync(join(s.root, run.paths.dir)), false, named);
    assert.equal(
      reservedRunPorts({ repoRoot: s.root, runId: "r7", stateDir: s.stateDir }),
      undefined,
      named,
    );
  }
  // Nothing else going on: the one stack is this run's to take down.
  const s = setup({ perRunDatabase: false });
  const mark = join(mkdtempSync(join(tmpdir(), "cleanup-mark-")), "ran");
  s.deps.hostPostStop = realPostStop(s.root, [`echo "down $SANDCASTLE_DB_NAME" >> '${mark}'`]);
  await leaveRun(s, "shop", "r7");
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(result.skipped, []);
  assert.ok(result.removed.includes("hostPostStop ran"));
  assert.equal(readFileSync(mark, "utf8"), "down shop-r7\n");
});

test("perRunDatabase on: another run going on does not hold this run's hostPostStop back", async () => {
  const s = setup({ tmuxAlive: (socket) => socket === runPaths("shop", "r0").tmux });
  const mark = join(mkdtempSync(join(tmpdir(), "cleanup-mark-")), "ran");
  s.deps.hostPostStop = realPostStop(s.root, [`echo down >> '${mark}'`]);
  await leaveRun(s, "shop", "r7");
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(result.skipped, []);
  assert.equal(readFileSync(mark, "utf8"), "down\n");
});

test("a hostPostStop that failed stays to be run again: the claim says failed, ports and folder stay until it succeeds", async () => {
  const s = setup();
  const tmp = mkdtempSync(join(tmpdir(), "cleanup-mark-"));
  const mark = join(tmp, "ran");
  const broken = join(tmp, "broken");
  writeFileSync(broken, "");
  s.deps.hostPostStop = realPostStop(s.root, [`echo try >> '${mark}'; test ! -e '${broken}'`]);
  const run = await leaveRun(s, "shop", "r7");

  const first = await cleanupRun("shop", "r7", s.deps);
  assert.equal(first.left.length, 1);
  assert.match(first.left[0] as string, /^hostPostStop: hostPostStop command failed \(exit 1\)/);
  assert.equal(hostPostStopState(s.root, run.paths.claim), "failed");
  assert.equal(existsSync(join(s.root, run.paths.dir, "resources.json")), true);
  assert.ok(reservedRunPorts({ repoRoot: s.root, runId: "r7", stateDir: s.stateDir }));
  // The run's containers went all the same.
  assert.deepEqual(s.world.containers, []);

  // Still broken: it is tried again, and stays.
  const second = await cleanupRun("shop", "r7", s.deps);
  assert.equal(second.left.length, 1);
  assert.equal(readFileSync(mark, "utf8"), "try\ntry\n");
  assert.ok(reservedRunPorts({ repoRoot: s.root, runId: "r7", stateDir: s.stateDir }));

  rmSync(broken);
  const third = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(third.left, []);
  assert.ok(third.removed.includes("hostPostStop ran"));
  assert.equal(readFileSync(mark, "utf8"), "try\ntry\ntry\n");
  assert.equal(existsSync(join(s.root, run.paths.dir)), false);
  assert.equal(
    reservedRunPorts({ repoRoot: s.root, runId: "r7", stateDir: s.stateDir }),
    undefined,
  );
});

test("the supervisor's own hostPostStop failed or timed out at the run's end: the cleanup runs it again", async () => {
  for (const [command, seconds] of [
    ["exit 1", 5],
    ["sleep 5", 0.2],
  ] as const) {
    const s = setup();
    const mark = join(mkdtempSync(join(tmpdir(), "cleanup-mark-")), "ran");
    const run = await leaveRun(s, "shop", "r7");
    // What the supervisor does at the end of its loop, with no retry.
    const own = await runHostPostStop([command], {
      repoRoot: s.root,
      claimPath: run.paths.claim,
      timeoutSeconds: seconds,
      killGraceMs: 50,
      log: () => {},
    });
    assert.ok(own.failure);
    assert.equal(hostPostStopState(s.root, run.paths.claim), "failed");
    s.deps.hostPostStop = realPostStop(s.root, [`echo down >> '${mark}'`]);
    const result = await cleanupRun("shop", "r7", s.deps);
    assert.deepEqual(result.left, []);
    assert.equal(readFileSync(mark, "utf8"), "down\n");
    assert.equal(existsSync(join(s.root, run.paths.dir)), false);
  }
});

test("a hostPostStop the run finished itself is not run a second time", async () => {
  const s = setup();
  const mark = join(mkdtempSync(join(tmpdir(), "cleanup-mark-")), "ran");
  const run = await leaveRun(s, "shop", "r7");
  const commands = [`echo down >> '${mark}'`];
  await runHostPostStop(commands, {
    repoRoot: s.root,
    claimPath: run.paths.claim,
    timeoutSeconds: 5,
    log: () => {},
  });
  s.deps.hostPostStop = realPostStop(s.root, commands);
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(result.left, []);
  assert.equal(readFileSync(mark, "utf8"), "down\n");
  assert.equal(existsSync(join(s.root, run.paths.dir)), false);
});

test("the run's folder is gone while its ports are on record: the folder is put back for the claim and hostPostStop runs before the ports go", async () => {
  const s = setup();
  const tmp = mkdtempSync(join(tmpdir(), "cleanup-mark-"));
  const mark = join(tmp, "ran");
  const broken = join(tmp, "broken");
  writeFileSync(broken, "");
  s.deps.hostPostStop = realPostStop(s.root, [
    `echo "down $SANDCASTLE_DB_PORT" >> '${mark}'; test ! -e '${broken}'`,
  ]);
  const run = await leaveRun(s, "shop", "r7");
  rmSync(join(s.root, run.paths.dir), { recursive: true });

  const first = await cleanupRun("shop", "r7", s.deps);
  assert.equal(readFileSync(mark, "utf8"), `down ${run.ports.dbPort}\n`);
  assert.match(first.left.join("\n"), /^hostPostStop: /);
  // The stack may still be up: its ports stay, and the claim is there to be retried.
  assert.ok(reservedRunPorts({ repoRoot: s.root, runId: "r7", stateDir: s.stateDir }));
  assert.equal(hostPostStopState(s.root, run.paths.claim), "failed");

  rmSync(broken);
  const second = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(second.left, []);
  assert.equal(
    reservedRunPorts({ repoRoot: s.root, runId: "r7", stateDir: s.stateDir }),
    undefined,
  );
  assert.equal(existsSync(join(s.root, run.paths.dir)), false);
});

// Unknown is not dead.

test("tmux that cannot be asked: the run's liveness is unknown and nothing is removed, r0 included", async () => {
  const s = setup({ tmuxAlive: () => undefined });
  const r0 = await leaveRun(s, "shop", "r0");
  const r7 = await leaveRun(s, "shop", "r7");
  for (const id of ["r0", "r7"])
    await assert.rejects(cleanupRun("shop", id, s.deps), (e: unknown) => {
      assert.ok(e instanceof LivenessUnknownError);
      assert.match(e.message, /tmux could not be asked/);
      return true;
    });
  assert.deepEqual(removals(s), []);
  assert.deepEqual(s.posts, []);
  assert.equal(s.world.containers.length, 4);
  assert.equal(existsSync(join(s.root, r7.paths.dir, "resources.json")), true);
  assert.ok(s.world.networks.some((n) => n.name === r0.network.name));
  // Not an orphan either, and --orphans says why it was passed over.
  assert.deepEqual(findOrphans("shop", s.deps), []);
  const orphans = await cleanupOrphans("shop", s.deps);
  assert.deepEqual(
    orphans.runs.map((r) => [r.runId, r.removed, /tmux could not be asked/.test(r.refused ?? "")]),
    [["r7", [], true]],
  );
});

test("the markers are asked before tmux: a starting run is alive even when tmux cannot say", async () => {
  const s = setup({
    tmuxAlive: () => undefined,
    processAlive: (pid) => pid === 777,
    processStart: () => STARTED,
  });
  await leaveRun(s, "shop", "r7");
  writeStartMarker(s.root, "r7", { pid: 777, startedAt: () => STARTED });
  await assert.rejects(cleanupRun("shop", "r7", s.deps), (e: unknown) => {
    assert.ok(e instanceof RunAliveError);
    assert.match(e.message, /starting, launcher process 777/);
    return true;
  });
});

test("a launcher that has begun a start and waits for the update lock keeps its run from the cleanup", async () => {
  const s = setup({ processAlive: (pid) => pid === 888, processStart: () => STARTED });
  // A restart of r7: its folder is there from the last loop, no start marker yet.
  const run = await leaveRun(s, "shop", "r7");
  const remove = writePendingStart(s.root, "r7", { pid: 888, startedAt: () => STARTED });
  assert.equal(existsSync(pendingStartPath(s.root, "r7")), true);
  assert.deepEqual(findOrphans("shop", s.deps), []);
  assert.deepEqual((await cleanupOrphans("shop", s.deps)).runs, []);
  await assert.rejects(
    cleanupRun("shop", "r7", s.deps),
    /starting, launcher process 888 has begun/,
  );
  assert.equal(existsSync(join(s.root, run.paths.agentRepo, "file.txt")), true);
  // The start ended: the marker is gone and the run is an orphan again.
  remove();
  assert.equal(existsSync(pendingStartPath(s.root, "r7")), false);
  assert.deepEqual(findOrphans("shop", s.deps), ["r7"]);
});

test("the pending marker of a launcher that died goes with the run", async () => {
  const s = setup();
  await leaveRun(s, "shop", "r7");
  writePendingStart(s.root, "r7", { pid: 888, startedAt: () => STARTED });
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(result.left, []);
  assert.equal(existsSync(pendingStartPath(s.root, "r7")), false);
});

test("a second start of the same run neither overwrites nor removes the first one's pending marker", () => {
  const root = mkdtempSync(join(tmpdir(), "cleanup-pending-"));
  const path = pendingStartPath(root, "r7");
  const probe = { alive: (pid: number) => pid === 888 || pid === 999, startedAt: () => STARTED };
  const removeFirst = writePendingStart(root, "r7", { pid: 888, ...probe });
  const first = readFileSync(path, "utf8");
  // The first launcher lives: the second leaves its marker as it is.
  const removeSecond = writePendingStart(root, "r7", { pid: 999, ...probe });
  assert.equal(readFileSync(path, "utf8"), first);
  removeSecond();
  assert.equal(readFileSync(path, "utf8"), first);
  removeFirst();
  assert.equal(existsSync(path), false);

  // The marker of a launcher that died is replaced.
  writePendingStart(root, "r7", { pid: 777, alive: () => true, startedAt: () => STARTED });
  const removeLive = writePendingStart(root, "r7", { pid: 999, ...probe });
  assert.equal(JSON.parse(readFileSync(path, "utf8")).pid, 999);
  removeLive();
  assert.equal(existsSync(path), false);

  // bootstrap.sh wrote the marker and became this launcher (exec keeps the pid): it is its own.
  writeFileSync(
    path,
    JSON.stringify({ runId: "r7", pid: 999, started: STARTED, at: "2026-12-17T08:00:00Z" }),
  );
  const removeOwn = writePendingStart(root, "r7", { pid: 999, ...probe });
  assert.equal(JSON.parse(readFileSync(path, "utf8")).at, "2026-12-17T08:00:00Z");
  removeOwn();
  assert.equal(existsSync(path), false);
});

// The ports on record are checked before hostPostStop acts on them.

test("ports that another run now holds: hostPostStop is not run on them, and the run stays to be looked at", async () => {
  const s = setup({ portHolderAlive: (holder) => holder.runId === "r2" });
  const run = await leaveRun(s, "shop", "r7");
  // The registry gave the dead run's ports to run r2 of another clone.
  const registry = join(s.stateDir, "ports.json");
  const holders = JSON.parse(readFileSync(registry, "utf8")) as {
    reservations: Record<string, unknown>[];
  };
  holders.reservations = holders.reservations.map((h) => ({
    ...h,
    project: "book",
    runId: "r2",
    repoRoot: "/repos/book",
    tmux: "sandcastle-book-r2",
  }));
  writeFileSync(registry, JSON.stringify(holders));
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(s.posts, []);
  assert.equal(result.left.length, 1);
  assert.match(
    result.left[0] as string,
    new RegExp(
      `^hostPostStop: not run, ports from ${run.ports.dbPort} are now held by run r2 of /repos/book`,
    ),
  );
  assert.equal(existsSync(join(s.root, run.paths.dir, "ports.json")), true);
  // The other run's reservation is not this run's to release.
  assert.equal(JSON.parse(readFileSync(registry, "utf8")).reservations.length, 1);

  // That run is over: the ports are nobody's and the stack on them is this run's.
  const later = await cleanupRun("shop", "r7", { ...s.deps, portHolderAlive: () => false });
  assert.deepEqual(later.left, []);
  assert.equal(
    (s.posts as Record<string, string>[])[0]?.SANDCASTLE_DB_PORT,
    String(run.ports.dbPort),
  );
});

test("ports on record that are not what a start of the run writes are refused: another database name, a port outside runPorts", async () => {
  for (const record of [
    { runId: "r9", dbName: "book-r9", dbPort: 21011, portBase: 21012 },
    { runId: "r9", dbName: "shop-r90", dbPort: 21011, portBase: 21012 },
    { runId: "r9", dbName: "shop-r9", dbPort: 5432, portBase: 5433 },
    { runId: "r9", dbName: "shop-r9", dbPort: 21995, portBase: 21996 },
    { runId: "r9", dbName: "shop-r9", dbPort: 21011, portBase: 8080 },
    { runId: "r8", dbName: "shop-r9", dbPort: 21011, portBase: 21012 },
  ]) {
    const s = setup();
    const dir = join(s.root, ".sandcastle", "runs", "r9");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ports.json"), JSON.stringify(record));
    const result = await cleanupRun("shop", "r9", s.deps);
    assert.deepEqual(s.posts, [], JSON.stringify(record));
    assert.equal(result.left.length, 1);
    assert.match(result.left[0] as string, /^hostPostStop: not run, the ports on record are not/);
    assert.equal(existsSync(join(dir, "ports.json")), true);
  }
});

// Egress off: no network to find the agent's container by.

test("egress off: a container that mounts the run's clone and is on no record goes before the folder it mounts", async () => {
  const s = setup();
  const run = await leaveRun(s, "shop", "r7");
  const late: ContainerInfo = {
    id: hex("9"),
    name: "sandcastle-late",
    labels: {},
    networks: { bridge: hex("b") },
  };
  const stranger: ContainerInfo = { ...late, id: hex("8"), name: "postgres" };
  s.world.containers.push(late, stranger);
  // docker names the late one; a name or a short id in the answer is not taken.
  s.world.mounting = [late.id, "postgres", hex("8").slice(0, 12)];
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(result.left, []);
  assert.ok(s.calls.includes(`mounting ${join(s.root, run.paths.agentRepo)}`));
  assert.deepEqual(s.world.containers, [stranger]);
  assert.ok(s.calls.indexOf(`rm ${late.id}`) >= 0);
  assert.equal(existsSync(join(s.root, run.paths.dir)), false);
});

// The gh config directory's name alone does not say whose it is.

test("a gh config directory without this run's marker stays: it is also run r0's of project shop-r7", async () => {
  const s = setup();
  const run = await leaveRun(s, "shop", "r7");
  // The same path, as r0 of project `shop-r7` has it.
  assert.equal(run.paths.ghDir, runPaths("shop-r7", "r0", s.home).ghDir);
  rmSync(join(run.paths.ghDir, GH_DIR_MARKER));
  writeFileSync(join(run.paths.ghDir, "hosts.yml"), "github.com:\n");
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(result.left, []);
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0] as string, /^gh-config .*not marked as run r7 of this clone/);
  assert.equal(existsSync(join(run.paths.ghDir, "hosts.yml")), true);
  assert.equal(existsSync(join(s.root, run.paths.dir)), false);

  // Marked by another clone's run of the same name: not this run's either.
  const again = await leaveRun(s, "shop", "r7");
  writeGhDirMarker(again.paths.ghDir, "shop", "r7", "/repos/another-clone");
  const second = await cleanupRun("shop", "r7", s.deps);
  assert.equal(second.skipped.length, 1);
  assert.equal(existsSync(join(again.paths.ghDir, "hosts.yml")), true);
});

// The command: what it prints and how it exits.

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { out: (l: string) => void out.push(l), err: (l: string) => void err.push(l) },
  };
}
const one = { runId: "r7", orphans: false, json: true };
const all = { runId: undefined, orphans: true, json: true };

test("cleanup --run --json prints one object and exits 0 only when nothing is left", async () => {
  const s = setup();
  await leaveRun(s, "shop", "r7");
  const clean = io();
  assert.equal(await runCleanupCommand(one, "shop", s.deps, clean.io), CLEANUP_EXIT.clean);
  assert.equal(CLEANUP_EXIT.clean, 0);
  assert.equal(clean.out.length, 1);
  const printed = JSON.parse(clean.out[0] as string);
  assert.deepEqual(Object.keys(printed), ["schema", "runId", "removed", "left", "skipped"]);
  assert.equal(printed.schema, 1);
  assert.equal(printed.runId, "r7");
  assert.ok(printed.removed.includes("dir .sandcastle/runs/r7"));
  assert.deepEqual([printed.left, printed.skipped], [[], []]);
  // Nothing there at all is clean too.
  assert.equal(await runCleanupCommand(one, "shop", s.deps, io().io), 0);

  // Something left: its own code, with the reason in `left`.
  const failing = setup({
    hostPostStop: async () => ({ ran: true, failure: "hostPostStop command failed (exit 1)" }),
  });
  await leaveRun(failing, "shop", "r7");
  const left = io();
  assert.equal(await runCleanupCommand(one, "shop", failing.deps, left.io), CLEANUP_EXIT.left);
  assert.equal(CLEANUP_EXIT.left, 3);
  assert.deepEqual(JSON.parse(left.out[0] as string).left, [
    "hostPostStop: hostPostStop command failed (exit 1)",
  ]);
  assert.ok(left.err.some((line) => line.startsWith("r7: LEFT hostPostStop")));
});

test("cleanup --run exits 75 when it is refused: the run is going on, tmux cannot be asked, another cleanup is at work", async () => {
  assert.equal(CLEANUP_EXIT.refused, 75);
  const alive = setup({ tmuxAlive: (socket) => socket === "sandcastle-shop-r7" });
  await leaveRun(alive, "shop", "r7");
  const a = io();
  assert.equal(await runCleanupCommand(one, "shop", alive.deps, a.io), 75);
  const printed = JSON.parse(a.out[0] as string);
  assert.deepEqual(Object.keys(printed), [
    "schema",
    "runId",
    "removed",
    "left",
    "skipped",
    "refused",
  ]);
  assert.match(printed.refused, /Run r7 of shop is going on \(tmux session sandcastle-shop-r7\)/);
  assert.deepEqual(printed.removed, []);

  const unknown = setup({ tmuxAlive: () => undefined });
  await leaveRun(unknown, "shop", "r7");
  const u = io();
  assert.equal(await runCleanupCommand(one, "shop", unknown.deps, u.io), 75);
  assert.match(JSON.parse(u.out[0] as string).refused, /tmux could not be asked/);
  assert.deepEqual(removals(unknown), []);

  const busy = setup();
  await leaveRun(busy, "shop", "r7");
  const lock = acquireDirLock(join(busy.root, ".sandcastle", "logs", "cleanup-lock", "r7"));
  try {
    const b = io();
    assert.equal(await runCleanupCommand(one, "shop", busy.deps, b.io), 75);
    assert.match(JSON.parse(b.out[0] as string).refused, /Another cleanup of run r7/);
  } finally {
    lock();
  }
});

test("cleanup --run with ports held by another run exits 3 and names it in left", async () => {
  const s = setup({ portHolderAlive: (holder) => holder.repoRoot === "/repos/book" });
  await leaveRun(s, "shop", "r7");
  const registry = join(s.stateDir, "ports.json");
  const holders = JSON.parse(readFileSync(registry, "utf8"));
  holders.reservations[0].repoRoot = "/repos/book";
  writeFileSync(registry, JSON.stringify(holders));
  const c = io();
  assert.equal(await runCleanupCommand(one, "shop", s.deps, c.io), 3);
  assert.match(JSON.parse(c.out[0] as string).left[0], /now held by run r7 of \/repos\/book/);
});

test("cleanup --orphans --json with docker down says so: dockerUnavailable, exit 3, never an empty clean answer", async () => {
  const s = setup({}, { down: true });
  const none = io();
  assert.equal(await runCleanupCommand(all, "shop", s.deps, none.io), 3);
  assert.deepEqual(JSON.parse(none.out[0] as string), {
    schema: 1,
    runs: [],
    dockerUnavailable: true,
  });
  assert.ok(none.err.some((line) => line.startsWith("LEFT docker could not be asked")));

  // With a run's folder there: found by the folder, and its docker things are reported as left.
  await leaveRun(s, "shop", "r7");
  const some = io();
  assert.equal(await runCleanupCommand(all, "shop", s.deps, some.io), 3);
  const printed = JSON.parse(some.out[0] as string);
  assert.equal(printed.dockerUnavailable, true);
  assert.equal(printed.runs[0].runId, "r7");
  assert.match(printed.runs[0].left[0], /^docker: .*Cannot connect/);

  // Docker up and nothing left: the clean answer.
  const up = setup();
  const clean = io();
  assert.equal(await runCleanupCommand(all, "shop", up.deps, clean.io), 0);
  assert.deepEqual(JSON.parse(clean.out[0] as string), {
    schema: 1,
    runs: [],
    dockerUnavailable: false,
  });
});

test("cleanup --orphans mixes: a refused run gives 75, anything left gives 3 before that", async () => {
  const s = setup({ tmuxAlive: (socket) => (socket === "sandcastle-shop-r4" ? undefined : false) });
  await leaveRun(s, "shop", "r3");
  await leaveRun(s, "shop", "r4");
  const c = io();
  assert.equal(await runCleanupCommand(all, "shop", s.deps, c.io), 75);
  const printed = JSON.parse(c.out[0] as string);
  assert.deepEqual(
    printed.runs.map((r: { runId: string; refused?: string }) => [
      r.runId,
      r.refused !== undefined,
    ]),
    [
      ["r3", false],
      ["r4", true],
    ],
  );
  assert.equal(existsSync(join(s.root, ".sandcastle", "runs", "r3")), false);
  assert.equal(existsSync(join(s.root, ".sandcastle", "runs", "r4", "resources.json")), true);

  const both = setup({
    tmuxAlive: (socket) => (socket === "sandcastle-shop-r4" ? undefined : false),
    hostPostStop: async () => ({ ran: true, failure: "hostPostStop command failed (exit 1)" }),
  });
  await leaveRun(both, "shop", "r3");
  await leaveRun(both, "shop", "r4");
  assert.equal(await runCleanupCommand(all, "shop", both.deps, io().io), 3);
});

test("cleanup --orphans that hits an error after cleaning some runs still prints what it did, with the error, and exits 1", async () => {
  const s = setup();
  await leaveRun(s, "shop", "r3");
  await leaveRun(s, "shop", "r4");
  // The lock of r4 cannot be taken or waited for: not a directory.
  mkdirSync(join(s.root, ".sandcastle", "logs", "cleanup-lock"), { recursive: true });
  writeFileSync(join(s.root, ".sandcastle", "logs", "cleanup-lock", "r4"), "");
  const c = io();
  assert.equal(await runCleanupCommand(all, "shop", s.deps, c.io), CLEANUP_EXIT.error);
  assert.equal(c.out.length, 1);
  const printed = JSON.parse(c.out[0] as string);
  assert.deepEqual(
    printed.runs.map((r: { runId: string }) => r.runId),
    ["r3"],
  );
  assert.ok(printed.runs[0].removed.includes("dir .sandcastle/runs/r3"));
  assert.equal(typeof printed.error, "string");
  assert.equal(printed.dockerUnavailable, false);
});

test("a run whose unfinished work was not pushed keeps its folder: everything else goes, the folder is left with the reason, and a plain cleanup removes it later", async () => {
  const s = setup();
  const run = await leaveRun(s, "shop", "r7");
  const kept = await cleanupRun("shop", "r7", {
    ...s.deps,
    keepRunDir: "the worktree holds a git dir of its own",
  });
  assert.deepEqual(kept.left, [
    "dir .sandcastle/runs/r7: kept, the run's unfinished work was not pushed (the worktree holds a git dir of its own)",
  ]);
  assert.deepEqual(s.world.containers, []);
  assert.deepEqual(s.world.networks, []);
  assert.equal(readFileSync(join(s.root, run.paths.agentRepo, "file.txt"), "utf8"), "work\n");
  // The operator's own cleanup takes it.
  const later = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(later.left, []);
  assert.equal(existsSync(join(s.root, ".sandcastle", "runs", "r7")), false);
  // A run without a folder has nothing to keep.
  assert.deepEqual((await cleanupRun("shop", "r7", { ...s.deps, keepRunDir: "x" })).left, []);
});

// The ports of a stack that may be up are never forgotten.

test("the folder put back for the claim holds the run's ports: a failed hostPostStop is found again after the registry forgot the run", async () => {
  const s = setup();
  const tmp = mkdtempSync(join(tmpdir(), "cleanup-mark-"));
  const mark = join(tmp, "ran");
  const broken = join(tmp, "broken");
  writeFileSync(broken, "");
  s.deps.hostPostStop = realPostStop(s.root, [
    `echo "down $SANDCASTLE_DB_NAME $SANDCASTLE_DB_PORT" >> '${mark}'; test ! -e '${broken}'`,
  ]);
  const run = await leaveRun(s, "shop", "r7");
  rmSync(join(s.root, run.paths.dir), { recursive: true });

  const first = await cleanupRun("shop", "r7", s.deps);
  assert.match(first.left.join("\n"), /^hostPostStop: /);
  assert.deepEqual(
    (({ runId, dbName, dbPort, portBase }) => ({ runId, dbName, dbPort, portBase }))(
      JSON.parse(readFileSync(join(s.root, run.paths.ports), "utf8")),
    ),
    { runId: "r7", dbName: "shop-r7", dbPort: run.ports.dbPort, portBase: run.ports.dbPort + 1 },
  );
  // The next start of any run drops the dead run from the registry.
  writeFileSync(join(s.stateDir, "ports.json"), '{"reservations":[]}\n');

  const second = await cleanupRun("shop", "r7", s.deps);
  assert.equal(readFileSync(mark, "utf8"), `down shop-r7 ${run.ports.dbPort}\n`.repeat(2));
  assert.match(second.left.join("\n"), /^hostPostStop: /);
  assert.equal(existsSync(join(s.root, run.paths.dir)), true);

  rmSync(broken);
  const third = await cleanupRun("shop", "r7", s.deps);
  assert.deepEqual(third.left, []);
  assert.equal(readFileSync(mark, "utf8"), `down shop-r7 ${run.ports.dbPort}\n`.repeat(3));
  assert.equal(existsSync(join(s.root, run.paths.dir)), false);
});

test("a claim that says the stack did not come down, with no ports on record, is never a run with no stack", async () => {
  for (const [claim, said] of [
    ["failed\n", /failed/],
    ["running 2147483646\n", /cut off/],
    [`running ${process.pid}\n`, /running/],
  ] as const) {
    const s = setup();
    const dir = join(s.root, ".sandcastle", "runs", "r4");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "host-post-stop.claim"), claim);
    const c = io();
    assert.equal(await runCleanupCommand({ ...one, runId: "r4" }, "shop", s.deps, c.io), 3, claim);
    const printed = JSON.parse(c.out[0] as string);
    assert.equal(printed.left.length, 1, claim);
    assert.match(printed.left[0], /^hostPostStop: not run, .*no ports on record/);
    assert.match(printed.left[0], said);
    assert.deepEqual(s.posts, []);
    assert.equal(existsSync(join(dir, "host-post-stop.claim")), true, claim);
  }
});

test("cleanup --orphans finds a run that has only its ports in the registry, of this project and clone", async () => {
  const s = setup();
  const run = await leaveRun(s, "shop", "r7");
  // Nothing but the registry entry is left of r7.
  rmSync(join(s.root, run.paths.dir), { recursive: true });
  rmSync(run.paths.ghDir, { recursive: true });
  s.world.networks = [];
  s.world.containers = [];
  // Entries that are not this clone's numbered runs of this project.
  const other = setup();
  await reserveRunPorts({
    project: "shop",
    runId: "r8",
    repoRoot: other.root,
    tmux: "sandcastle-shop-r8",
    range: DEFAULT_RUN_PORTS,
    stateDir: s.stateDir,
    isFree: async () => true,
    alive: () => true,
  });
  const registry = join(s.stateDir, "ports.json");
  const holders = JSON.parse(readFileSync(registry, "utf8"));
  const own = holders.reservations.find((h: { runId: string }) => h.runId === "r7");
  holders.reservations.push(
    { ...own, project: "book", runId: "r9", dbPort: 21500 },
    { ...own, runId: "r0", dbPort: 21600 },
    { ...own, runId: "shop-r7", dbPort: 21700 },
  );
  writeFileSync(registry, JSON.stringify(holders));

  assert.deepEqual(findOrphans("shop", s.deps), ["r7"]);
  const c = io();
  assert.equal(await runCleanupCommand(all, "shop", s.deps, c.io), 0);
  const printed = JSON.parse(c.out[0] as string);
  assert.deepEqual(
    printed.runs.map((r: { runId: string }) => r.runId),
    ["r7"],
  );
  assert.equal(s.posts[0]?.SANDCASTLE_DB_PORT, String(run.ports.dbPort));
  assert.equal(
    reservedRunPorts({ repoRoot: s.root, runId: "r7", stateDir: s.stateDir }),
    undefined,
  );
  assert.equal(existsSync(join(s.root, run.paths.dir)), false);
  assert.equal(JSON.parse(readFileSync(registry, "utf8")).reservations.length, 4);
  assert.deepEqual(findOrphans("shop", s.deps), []);
});

test("a gh config directory that is not marked is reported with what to remove by hand", async () => {
  const s = setup();
  const run = await leaveRun(s, "shop", "r7");
  rmSync(join(run.paths.ghDir, GH_DIR_MARKER));
  const result = await cleanupRun("shop", "r7", s.deps);
  assert.equal(result.skipped.length, 1);
  assert.ok(result.skipped[0]?.includes(`rm -r '${run.paths.ghDir}'`), result.skipped[0]);
  assert.match(result.skipped[0] as string, /run r0 of project shop-r7/);
});
