import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runPaths } from "./run-dir.mts";
import {
  DB_NAME_ENV,
  DEFAULT_RUN_PORTS,
  expandRunEnv,
  portIsFree,
  RUN_ENV_NAMES,
  RUN_PORT_SLOT,
  RunPortsError,
  releaseRunPorts,
  reservedRunPorts,
  reserveRunPorts,
  runEnv,
  runEnvFrom,
  runEnvShellLines,
  runPortsStateDir,
  withRunEnv,
} from "./run-ports.mts";
import { writeStartMarker } from "./run-state.mts";

const MODULE = fileURLToPath(new URL("./run-ports.mts", import.meta.url));

const stateDir = (): string => mkdtempSync(join(tmpdir(), "run-ports-"));
const allFree = async (): Promise<boolean> => true;

function request(state: string, runId: string, extra: Record<string, unknown> = {}) {
  return {
    project: "shop",
    runId,
    repoRoot: "/repos/shop",
    tmux: `sandcastle-shop-${runId}`,
    range: DEFAULT_RUN_PORTS,
    stateDir: state,
    isFree: allFree,
    alive: () => true,
    ...extra,
  };
}

test("a run gets a database port and a block of ten ports after it, inside the range", async () => {
  const ports = await reserveRunPorts(request(stateDir(), "r1"));
  assert.deepEqual(ports, { dbPort: 21000, portBase: 21001 });
  assert.equal(RUN_PORT_SLOT, 11);
});

test("two runs never get the same port, in one repo or across repos", async () => {
  const state = stateDir();
  const a = await reserveRunPorts(request(state, "r1"));
  const b = await reserveRunPorts(request(state, "r2"));
  const c = await reserveRunPorts(
    request(state, "r1", { project: "blog", repoRoot: "/repos/blog", tmux: "sandcastle-blog-r1" }),
  );
  // Slots of RUN_PORT_SLOT ports that do not overlap start at least that far apart.
  const starts = [a, b, c].map((p) => p.dbPort).sort((x, y) => x - y);
  assert.ok(Number(starts[1]) - Number(starts[0]) >= RUN_PORT_SLOT, starts.join(","));
  assert.ok(Number(starts[2]) - Number(starts[1]) >= RUN_PORT_SLOT, starts.join(","));
});

test("a repo with a range of its own does not get ports another repo's run holds", async () => {
  const state = stateDir();
  await reserveRunPorts(request(state, "r1"));
  // Starts inside the slot r1 holds (21000-21010).
  const other = await reserveRunPorts(
    request(state, "r1", {
      project: "blog",
      repoRoot: "/repos/blog",
      range: { from: 21005, to: 21100 },
    }),
  );
  assert.equal(other.dbPort, 21011);
});

test("a port something listens on is skipped, and so is the slot it is in", async () => {
  const state = stateDir();
  const busy = new Set([21003, 21011]);
  const ports = await reserveRunPorts(
    request(state, "r1", { isFree: async (port: number) => !busy.has(port) }),
  );
  assert.deepEqual(ports, { dbPort: 21022, portBase: 21023 });
});

test("portIsFree is a real bind: a listening port is not free", async () => {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;
  try {
    assert.equal(await portIsFree(port), false);
  } finally {
    server.close();
    await once(server, "close");
  }
  assert.equal(await portIsFree(port), true);
});

test("the ports of a run that is over go to the next run; a live run keeps its own", async () => {
  const state = stateDir();
  await reserveRunPorts(request(state, "r1"));
  await reserveRunPorts(request(state, "r2"));
  const next = await reserveRunPorts(
    request(state, "r3", {
      alive: (holder: { runId: string }) => holder.runId !== "r1",
    }),
  );
  assert.equal(next.dbPort, 21000);
  assert.equal(
    reservedRunPorts({ repoRoot: "/repos/shop", runId: "r1", stateDir: state }),
    undefined,
  );
  assert.equal(
    reservedRunPorts({ repoRoot: "/repos/shop", runId: "r2", stateDir: state })?.dbPort,
    21011,
  );
});

test("a restart of the same run replaces its own reservation", async () => {
  const state = stateDir();
  const first = await reserveRunPorts(request(state, "r1"));
  const second = await reserveRunPorts(request(state, "r1"));
  assert.deepEqual(second, first);
});

test("release frees the ports at once and is harmless twice", async () => {
  const state = stateDir();
  await reserveRunPorts(request(state, "r1"));
  releaseRunPorts({ repoRoot: "/repos/shop", runId: "r1", stateDir: state });
  releaseRunPorts({ repoRoot: "/repos/shop", runId: "r1", stateDir: state });
  assert.equal((await reserveRunPorts(request(state, "r2"))).dbPort, 21000);
});

test("a full range is an error that names it", async () => {
  const state = stateDir();
  const range = { from: 21000, to: 21021 };
  await reserveRunPorts(request(state, "r1", { range }));
  await reserveRunPorts(request(state, "r2", { range }));
  await assert.rejects(
    reserveRunPorts(request(state, "r3", { range })),
    (e: unknown) => e instanceof RunPortsError && /21000-21021/.test(e.message),
  );
});

test("an unreadable registry is treated as empty, not as a crash", async () => {
  const state = stateDir();
  await reserveRunPorts(request(state, "r1"));
  writeFileSync(join(state, "ports.json"), "{ torn");
  assert.equal((await reserveRunPorts(request(state, "r2"))).dbPort, 21000);
});

test("the four variables of a run", () => {
  assert.deepEqual(RUN_ENV_NAMES, [
    "SANDCASTLE_RUN_ID",
    "SANDCASTLE_DB_NAME",
    "SANDCASTLE_DB_PORT",
    "SANDCASTLE_PORT_BASE",
  ]);
  assert.deepEqual(runEnv("shop", "r7", { dbPort: 21022, portBase: 21023 }), {
    SANDCASTLE_RUN_ID: "r7",
    SANDCASTLE_DB_NAME: "shop-r7",
    SANDCASTLE_DB_PORT: "21022",
    SANDCASTLE_PORT_BASE: "21023",
  });
});

test("runEnvFrom picks the four variables out of an environment, all or none", () => {
  const env = runEnv("shop", "r7", { dbPort: 21022, portBase: 21023 });
  assert.deepEqual(runEnvFrom({ PATH: "/bin", ...env }), env);
  assert.deepEqual(runEnvFrom({ PATH: "/bin" }), {});
  assert.deepEqual(runEnvFrom({ SANDCASTLE_RUN_ID: "r7" }), {});
  assert.deepEqual(runEnvFrom({ ...env, SANDCASTLE_DB_PORT: "5432; rm -rf" }), {});
});

test("expandRunEnv fills the run's variables into a value and leaves every other $ alone", () => {
  const env = runEnv("shop", "r7", { dbPort: 21022, portBase: 21023 });
  assert.equal(
    expandRunEnv(
      `postgres://u:p$w@egress-proxy:$SANDCASTLE_DB_PORT/$${"{"}SANDCASTLE_DB_NAME}`,
      env,
    ),
    "postgres://u:p$w@egress-proxy:21022/shop-r7",
  );
  assert.equal(expandRunEnv("$SANDCASTLE_DB_PORTAL $HOME", env), "$SANDCASTLE_DB_PORTAL $HOME");
  // Run r0 of a repo without perRunDatabase has no variables: nothing changes.
  assert.equal(expandRunEnv("x:$SANDCASTLE_DB_PORT", {}), "x:$SANDCASTLE_DB_PORT");
});

const CHILD = `
import { reserveRunPorts, DEFAULT_RUN_PORTS } from ${JSON.stringify(MODULE)};
const [state, runId] = process.argv.slice(2);
const ports = await reserveRunPorts({
  project: "shop", runId, repoRoot: "/repos/shop", tmux: "none", range: DEFAULT_RUN_PORTS,
  stateDir: state, alive: () => true,
});
console.log(JSON.stringify(ports));
`;

test("starts in separate processes at the same moment get different ports", async () => {
  const state = stateDir();
  const script = join(state, "child.mts");
  writeFileSync(script, CHILD);
  const children = ["r1", "r2", "r3", "r4", "r5", "r6"].map((runId) => {
    const child = spawn(process.execPath, [...process.execArgv, script, state, runId], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    return once(child, "exit").then(([code]) => {
      assert.equal(code, 0);
      return JSON.parse(out) as { dbPort: number };
    });
  });
  const ports = (await Promise.all(children)).map((p) => p.dbPort).sort((a, b) => a - b);
  for (let i = 1; i < ports.length; i++)
    assert.ok((ports[i] as number) - (ports[i - 1] as number) >= RUN_PORT_SLOT, ports.join(","));
  const registry = JSON.parse(readFileSync(join(state, "ports.json"), "utf8"));
  assert.equal(registry.reservations.length, 6);
});

test("the tmux session gets the run's variables, and none left over from the caller's environment", () => {
  const env = runEnv("shop", "r7", { dbPort: 21022, portBase: 21023 });
  assert.deepEqual(runEnvShellLines(env), [
    "export SANDCASTLE_RUN_ID='r7'",
    "export SANDCASTLE_DB_NAME='shop-r7'",
    "export SANDCASTLE_DB_PORT='21022'",
    "export SANDCASTLE_PORT_BASE='21023'",
  ]);
  assert.deepEqual(runEnvShellLines({}), [
    "unset SANDCASTLE_RUN_ID SANDCASTLE_DB_NAME SANDCASTLE_DB_PORT SANDCASTLE_PORT_BASE",
  ]);
  assert.deepEqual(
    withRunEnv({ PATH: "/bin", SANDCASTLE_DB_PORT: "1", SANDCASTLE_RUN_ID: "r3" }, {}),
    {
      PATH: "/bin",
    },
  );
  assert.deepEqual(withRunEnv({ PATH: "/bin", SANDCASTLE_RUN_ID: "r3" }, env), {
    PATH: "/bin",
    ...env,
  });
});

// The record of a run's ports in its directory, and what a reservation hangs on.

const repoDir = (): string => mkdtempSync(join(tmpdir(), "run-ports-repo-"));

test("the default range is below the ports an OS hands out on its own", () => {
  assert.deepEqual(DEFAULT_RUN_PORTS, { from: 21000, to: 21999 });
});

test("the reserved ports are written into the run's directory at the reservation", async () => {
  const root = repoDir();
  const portsFile = ".sandcastle/runs/r7/ports.json";
  const ports = await reserveRunPorts(request(stateDir(), "r7", { repoRoot: root, portsFile }));
  const record = JSON.parse(readFileSync(join(root, portsFile), "utf8"));
  assert.deepEqual(
    { ...record, reservedAt: typeof record.reservedAt },
    {
      runId: "r7",
      dbName: "shop-r7",
      dbPort: ports.dbPort,
      portBase: ports.portBase,
      reservedAt: "string",
    },
  );
});

test("a restart of a run takes its recorded ports again, though its stack still listens on them", async () => {
  const root = repoDir();
  const portsFile = ".sandcastle/runs/r7/ports.json";
  const state = stateDir();
  // r1 first, so r7's ports are not simply the first slot of the range.
  await reserveRunPorts(request(state, "r1"));
  const first = await reserveRunPorts(request(state, "r7", { repoRoot: root, portsFile }));
  assert.equal(first.dbPort, 21011);
  // The registry entry is gone (the run was over), its stack is still up.
  releaseRunPorts({ repoRoot: root, runId: "r7", stateDir: state });
  const again = await reserveRunPorts(
    request(state, "r7", { repoRoot: root, portsFile, isFree: async () => false }),
  );
  assert.deepEqual(again, first);
  assert.equal(reservedRunPorts({ repoRoot: root, runId: "r7", stateDir: state })?.dbPort, 21011);
});

test("recorded ports another live run took meanwhile are not taken again", async () => {
  const root = repoDir();
  const portsFile = ".sandcastle/runs/r7/ports.json";
  const state = stateDir();
  const first = await reserveRunPorts(request(state, "r7", { repoRoot: root, portsFile }));
  releaseRunPorts({ repoRoot: root, runId: "r7", stateDir: state });
  await reserveRunPorts(request(state, "r1"));
  const again = await reserveRunPorts(request(state, "r7", { repoRoot: root, portsFile }));
  assert.notEqual(again.dbPort, first.dbPort);
  assert.equal(JSON.parse(readFileSync(join(root, portsFile), "utf8")).dbPort, again.dbPort);
});

test("without a registry entry the ports of a run are read from its directory", async () => {
  const root = repoDir();
  const portsFile = ".sandcastle/runs/r7/ports.json";
  const state = stateDir();
  const ports = await reserveRunPorts(request(state, "r7", { repoRoot: root, portsFile }));
  releaseRunPorts({ repoRoot: root, runId: "r7", stateDir: state });
  assert.equal(reservedRunPorts({ repoRoot: root, runId: "r7", stateDir: state }), undefined);
  assert.deepEqual(
    reservedRunPorts({ repoRoot: root, runId: "r7", stateDir: state, portsFile }),
    ports,
  );
  // A record of another run (a copied directory) is not this run's.
  assert.equal(
    reservedRunPorts({ repoRoot: root, runId: "r8", stateDir: state, portsFile }),
    undefined,
  );
});

test("a reservation holds while the run is starting, whatever became of the launcher that made it", async () => {
  const root = repoDir();
  const state = stateDir();
  const live = { repoRoot: root, tmux: "sandcastle-no-such-session-x1", alive: undefined };
  const first = await reserveRunPorts(request(state, "r1", live));
  // No tmux session and no start marker: the run is over, its ports are free.
  assert.equal((await reserveRunPorts(request(state, "r2", live))).dbPort, first.dbPort);
  // A start marker of r2 keeps them.
  const remove = writeStartMarker(root, "r2");
  assert.notEqual((await reserveRunPorts(request(state, "r3", live))).dbPort, first.dbPort);
  remove();
  assert.equal((await reserveRunPorts(request(state, "r4", live))).dbPort, first.dbPort);
});

test("portIsFree sees a listener on the IPv6 loopback too", async (t) => {
  const server = net.createServer();
  const listening = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(0, "::1", () => resolve(true));
  });
  if (!listening) return t.skip("no IPv6 loopback on this machine");
  const port = (server.address() as net.AddressInfo).port;
  try {
    assert.equal(await portIsFree(port), false);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("the registry is the user's, wherever the repo is; SANDCASTLE_STATE_DIR moves it", () => {
  assert.equal(runPortsStateDir({ HOME: "/home/loop" }), "/home/loop/.cache/sandcastle/run-ports");
  assert.equal(
    runPortsStateDir({ HOME: "/home/loop", SANDCASTLE_STATE_DIR: "/tmp/state" }),
    "/tmp/state",
  );
  // The database of a run is named after the project and the run.
  assert.equal(runEnv("shop", "r7", { dbPort: 21022, portBase: 21023 })[DB_NAME_ENV], "shop-r7");
});

/** A repo in which run `runId` reserved the first ports and left the claim; then run r2 reserves, with nothing alive. */
async function reserveAfter(runId: string, claim: string): Promise<[number, number | undefined]> {
  const state = stateDir();
  const root = mkdtempSync(join(tmpdir(), "run-ports-claim-"));
  await reserveRunPorts(request(state, runId, { repoRoot: root }));
  // Where the run's claim is (run-dir.mts), which run-ports.mts names on its own.
  const file = join(root, runPaths("shop", runId).claim);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, claim);
  const next = await reserveRunPorts(request(state, "r2", { repoRoot: root, alive: () => false }));
  return [next.dbPort, reservedRunPorts({ repoRoot: root, runId, stateDir: state })?.dbPort];
}

test("a dead run whose hostPostStop failed or never finished keeps its ports: its stack may still be up on them", async () => {
  // The next run gets the second slot, and the dead run's reservation stays.
  assert.deepEqual(await reserveAfter("r1", "failed\n"), [21011, 21000]);
  assert.deepEqual(await reserveAfter("r1", "running 2147483646\n"), [21011, 21000]);
  // Run r0's claim is in the shared logs.
  assert.deepEqual(await reserveAfter("r0", "failed\n"), [21011, 21000]);
  // A stack that came down holds nothing.
  assert.deepEqual(await reserveAfter("r1", "done\n"), [21000, undefined]);
});
