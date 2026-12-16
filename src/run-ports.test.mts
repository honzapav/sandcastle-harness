import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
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
  withRunEnv,
} from "./run-ports.mts";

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
  assert.deepEqual(ports, { dbPort: 55000, portBase: 55001 });
  assert.equal(RUN_PORT_SLOT, 11);
});

test("two runs never get the same port, in one repo or across repos", async () => {
  const state = stateDir();
  const a = await reserveRunPorts(request(state, "r1"));
  const b = await reserveRunPorts(request(state, "r2"));
  const c = await reserveRunPorts(
    request(state, "r1", { project: "blog", repoRoot: "/repos/blog", tmux: "sandcastle-blog-r1" }),
  );
  const used = [a, b, c].map((p) => [p.dbPort, p.dbPort + RUN_PORT_SLOT - 1] as const);
  for (const [i, x] of used.entries())
    for (const [j, y] of used.entries())
      if (i !== j) assert.ok(x[1] < y[0] || y[1] < x[0], `${x} overlaps ${y}`);
});

test("a repo with a range of its own does not get ports another repo's run holds", async () => {
  const state = stateDir();
  await reserveRunPorts(request(state, "r1"));
  // Starts inside the slot r1 holds (55000-55010).
  const other = await reserveRunPorts(
    request(state, "r1", {
      project: "blog",
      repoRoot: "/repos/blog",
      range: { from: 55005, to: 55100 },
    }),
  );
  assert.equal(other.dbPort, 55011);
});

test("a port something listens on is skipped, and so is the slot it is in", async () => {
  const state = stateDir();
  const busy = new Set([55003, 55011]);
  const ports = await reserveRunPorts(
    request(state, "r1", { isFree: async (port: number) => !busy.has(port) }),
  );
  assert.deepEqual(ports, { dbPort: 55022, portBase: 55023 });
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
  assert.equal(next.dbPort, 55000);
  assert.equal(
    reservedRunPorts({ repoRoot: "/repos/shop", runId: "r1", stateDir: state }),
    undefined,
  );
  assert.equal(
    reservedRunPorts({ repoRoot: "/repos/shop", runId: "r2", stateDir: state })?.dbPort,
    55011,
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
  assert.equal((await reserveRunPorts(request(state, "r2"))).dbPort, 55000);
});

test("a full range is an error that names it", async () => {
  const state = stateDir();
  const range = { from: 55000, to: 55021 };
  await reserveRunPorts(request(state, "r1", { range }));
  await reserveRunPorts(request(state, "r2", { range }));
  await assert.rejects(
    reserveRunPorts(request(state, "r3", { range })),
    (e: unknown) => e instanceof RunPortsError && /55000-55021/.test(e.message),
  );
});

test("an unreadable registry is treated as empty, not as a crash", async () => {
  const state = stateDir();
  await reserveRunPorts(request(state, "r1"));
  writeFileSync(join(state, "ports.json"), "{ torn");
  assert.equal((await reserveRunPorts(request(state, "r2"))).dbPort, 55000);
});

test("the four variables of a run", () => {
  assert.deepEqual(RUN_ENV_NAMES, [
    "SANDCASTLE_RUN_ID",
    "SANDCASTLE_DB_NAME",
    "SANDCASTLE_DB_PORT",
    "SANDCASTLE_PORT_BASE",
  ]);
  assert.deepEqual(runEnv("shop", "r7", { dbPort: 55022, portBase: 55023 }), {
    SANDCASTLE_RUN_ID: "r7",
    SANDCASTLE_DB_NAME: "shop-r7",
    SANDCASTLE_DB_PORT: "55022",
    SANDCASTLE_PORT_BASE: "55023",
  });
});

test("runEnvFrom picks the four variables out of an environment, all or none", () => {
  const env = runEnv("shop", "r7", { dbPort: 55022, portBase: 55023 });
  assert.deepEqual(runEnvFrom({ PATH: "/bin", ...env }), env);
  assert.deepEqual(runEnvFrom({ PATH: "/bin" }), {});
  assert.deepEqual(runEnvFrom({ SANDCASTLE_RUN_ID: "r7" }), {});
  assert.deepEqual(runEnvFrom({ ...env, SANDCASTLE_DB_PORT: "5432; rm -rf" }), {});
});

test("expandRunEnv fills the run's variables into a value and leaves every other $ alone", () => {
  const env = runEnv("shop", "r7", { dbPort: 55022, portBase: 55023 });
  assert.equal(
    expandRunEnv(
      `postgres://u:p$w@egress-proxy:$SANDCASTLE_DB_PORT/$${"{"}SANDCASTLE_DB_NAME}`,
      env,
    ),
    "postgres://u:p$w@egress-proxy:55022/shop-r7",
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
  const env = runEnv("shop", "r7", { dbPort: 55022, portBase: 55023 });
  assert.deepEqual(runEnvShellLines(env), [
    "export SANDCASTLE_RUN_ID='r7'",
    "export SANDCASTLE_DB_NAME='shop-r7'",
    "export SANDCASTLE_DB_PORT='55022'",
    "export SANDCASTLE_PORT_BASE='55023'",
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
