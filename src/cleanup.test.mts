import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  CleanupBusyError,
  type CleanupDeps,
  type ContainerInfo,
  cleanupOrphans,
  cleanupRun,
  containersMounting,
  createRunDocker,
  findOrphans,
  type NetworkInfo,
  parseCleanupArgs,
  RunAliveError,
  type RunDocker,
  readRunResources,
  recordRunContainers,
  runLabels,
  writeRunResources,
} from "./cleanup.mts";
import { runPaths } from "./run-dir.mts";
import { DEFAULT_RUN_PORTS, reservedRunPorts, reserveRunPorts } from "./run-ports.mts";
import { startMarkerPath, writeStartMarker } from "./run-state.mts";
import { acquireDirLock, processStartedAt } from "./update-lock.mts";

const hex = (seed: string): string => seed.repeat(64).slice(0, 64);

interface World {
  networks: NetworkInfo[];
  containers: ContainerInfo[];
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
  assert.deepEqual(s.calls, []);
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
  assert.deepEqual(s.calls, []);
  assert.deepEqual(s.posts, []);
  assert.equal(s.world.containers.length, 2);
  assert.equal(existsSync(join(s.root, run.paths.dir, "resources.json")), true);
  assert.deepEqual(findOrphans("shop", s.deps), []);
});

test("cleanup refuses a run whose tmux session is alive", async () => {
  const s = setup({ tmuxAlive: (socket) => socket === "sandcastle-shop-r7" });
  await leaveRun(s, "shop", "r7");
  await assert.rejects(cleanupRun("shop", "r7", s.deps), RunAliveError);
  assert.deepEqual(s.calls, []);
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
  assert.deepEqual(await cleanupOrphans("shop", s.deps), []);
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

test("containersMounting names the containers that mount something of the given directory, whole path segments only", () => {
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
  const exec = (args: string[]): string => {
    calls.push(args);
    if (args[0] === "ps") return `${Object.keys(mounts).join("\n")}\nnot-an-id\n`;
    return mounts[args.at(-1) as string] ?? "";
  };
  assert.deepEqual(containersMounting([dir], exec), [hex("1"), hex("2")]);
  assert.deepEqual(calls[0], ["ps", "-a", "--no-trunc", "--format", "{{.ID}}"]);
  // A container looked at once is not inspected again: its mounts do not change.
  calls.length = 0;
  assert.deepEqual(containersMounting([dir], exec), [hex("1"), hex("2")]);
  assert.deepEqual(calls.length, 1);
  assert.deepEqual(
    containersMounting([dir], () => {
      throw new Error("Cannot connect to the Docker daemon");
    }),
    [],
  );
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

  const results = await cleanupOrphans("shop", s.deps);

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
  assert.deepEqual(await cleanupOrphans("shop", s.deps), []);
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
  assert.deepEqual(s.calls, []);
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
  const docker = createRunDocker((args) => {
    calls.push(args);
    const [a, b] = args;
    const target = args[args.length - 1];
    if (a === "network" && b === "inspect") {
      if (target === "gone") return missing("network");
      if (target === "down") throw new Error("Cannot connect to the Docker daemon");
      // docker resolves an id prefix too; the name it answers with is what counts.
      return JSON.stringify({ Id: hex("1"), Name: "net-full-name", Labels: { k: "v" } });
    }
    if (a === "container" && b === "inspect") {
      if (target === "gone") return missing("container");
      return JSON.stringify({
        Id: hex("2"),
        Name: "/proxy",
        Config: { Labels: null },
        NetworkSettings: { Networks: { net: { NetworkID: hex("1") } } },
      });
    }
    if (a === "ps") return `${hex("2")}\n${hex("3")}\n`;
    if (a === "network" && b === "ls") return "net-a\nnet-b\n";
    return "";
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
  assert.deepEqual(calls[calls.length - 1], ["rm", "-f", hex("2")]);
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
  const [result] = await cleanupOrphans("shop", s.deps);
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
  assert.deepEqual(s.calls, []);
  assert.deepEqual(s.world.networks, [r10.network, apiRun.network]);
  assert.equal(s.world.containers.length, 4);
  assert.equal(existsSync(join(s.root, ".sandcastle", "runs", "r10", "resources.json")), true);
  assert.ok(reservedRunPorts({ repoRoot: s.root, runId: "r10", stateDir: s.stateDir }));
  assert.equal(existsSync(r10.paths.ghDir), true);
  assert.deepEqual(findOrphans("shop", s.deps), ["r10"]);
});
