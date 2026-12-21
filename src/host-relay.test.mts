import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createEgressRuntime } from "./egress.mts";
import { probeDown, probeScript, startHostRelay } from "./host-relay.mts";

async function listen(server: net.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  const port = await listen(server);
  server.close();
  await once(server, "close");
  return port;
}

test("the relay passes a connection on to the service on the loopback, both ways", async () => {
  const echo = net.createServer((socket) => socket.pipe(socket));
  const target = await listen(echo);
  const port = await freePort();
  const relay = startHostRelay({
    bind: "127.0.0.1",
    ports: [port],
    targetPort: () => target,
    log: (line) => assert.fail(line),
  });
  try {
    await new Promise((r) => setTimeout(r, 50));
    const client = net.connect(port, "127.0.0.1");
    await once(client, "connect");
    client.write("ping");
    const [data] = await once(client, "data");
    assert.equal(String(data), "ping");
    client.destroy();
  } finally {
    relay.stop();
    echo.close();
  }
});

test("a port already open on the address is left alone and said so", async () => {
  const taken = net.createServer();
  const port = await listen(taken);
  const lines: string[] = [];
  const relay = startHostRelay({ bind: "127.0.0.1", ports: [port], log: (l) => lines.push(l) });
  await new Promise((r) => setTimeout(r, 50));
  relay.stop();
  taken.close();
  assert.match(
    lines.join("\n"),
    new RegExp(`host port ${port} is already open on 127\\.0\\.0\\.1`),
  );
});

test("the probe names the ports that refuse or drop a connection, not those that wait for their client", async () => {
  // Holds the connection open, as Postgres does until the client speaks.
  const waits = net.createServer(() => {});
  const up = await listen(waits);
  // Accepts and drops at once, as a forwarder whose service is gone.
  const drops = net.createServer((socket) => socket.destroy());
  const dropping = await listen(drops);
  const nothing = await freePort();
  try {
    // Not a blocking call: the servers of this process must answer the probe.
    const { stdout: out } = await promisify(execFile)(process.execPath, [
      "-e",
      probeScript("127.0.0.1", [up, dropping, nothing], 300),
    ]);
    assert.deepEqual(probeDown(out)?.sort(), [dropping, nothing].sort());
  } finally {
    waits.close();
    drops.close();
  }
});

test("probeDown reads the last line, and anything else is no answer", () => {
  assert.deepEqual(probeDown("noise\n[21000]\n"), [21000]);
  assert.deepEqual(probeDown("[]"), []);
  assert.equal(probeDown(""), undefined);
  assert.equal(probeDown('["x"]'), undefined);
});

/** A docker whose proxy is up at once; `exec` answers with `gateway`. */
const proxyDocker = (gateway: string, calls: string[][]) => (args: string[]) => {
  calls.push(args);
  if (args[0] === "network" && args[1] === "inspect") throw new Error("no such network");
  if (args[0] === "logs") return "egress proxy on :3128";
  if (args[0] === "exec") return gateway;
  return "";
};

test("with host ports the runtime relays them from the host-gateway address once, and stop ends the relay", () => {
  const calls: string[][] = [];
  const started: { bind: string; ports: number[] }[] = [];
  let stopped = 0;
  const runtime = createEgressRuntime({
    project: "p",
    image: "i",
    repoRoot: mkdtempSync(join(tmpdir(), "relay-")),
    allow: [],
    hostPorts: [21000],
    relay: true,
    docker: proxyDocker("172.17.0.1", calls),
    startRelay: (o) => {
      started.push({ bind: o.bind, ports: o.ports });
      return { stop: () => stopped++ };
    },
    pause: () => {},
  });
  runtime.ensure();
  runtime.ensure();
  assert.deepEqual(started, [{ bind: "172.17.0.1", ports: [21000] }]);
  assert.ok(calls.some((c) => c[0] === "exec" && c[1] === "sandcastle-egress-proxy-p"));
  runtime.stop();
  assert.equal(stopped, 1);
});

test("without a readable gateway, or with the relay off, nothing is relayed", () => {
  for (const [gateway, relay] of [
    ["", true],
    ["172.17.0.1", false],
  ] as const) {
    const lines: string[] = [];
    let started = 0;
    const runtime = createEgressRuntime({
      project: "p",
      image: "i",
      repoRoot: mkdtempSync(join(tmpdir(), "relay-")),
      allow: [],
      hostPorts: [21000],
      relay,
      log: (l) => lines.push(l),
      docker: proxyDocker(gateway, []),
      startRelay: () => {
        started++;
        return { stop: () => {} };
      },
      pause: () => {},
    });
    runtime.ensure();
    assert.equal(started, 0);
    assert.equal(lines.length > 0, relay);
  }
});

test("the probe runs in the proxy container and reports what it printed; a failed probe is no answer", async () => {
  const seen: string[][] = [];
  const make = (answer: () => Promise<string>) =>
    createEgressRuntime({
      project: "p",
      image: "i",
      repoRoot: mkdtempSync(join(tmpdir(), "relay-")),
      allow: [],
      hostPorts: [21000, 21001],
      relay: false,
      docker: proxyDocker("", []),
      dockerAsync: (args) => {
        seen.push(args);
        return answer();
      },
      pause: () => {},
    });
  assert.deepEqual(await make(async () => "[21001]").unreachableHostPorts(), [21001]);
  assert.deepEqual(seen[0]?.slice(0, 3), ["exec", "sandcastle-egress-proxy-p", "node"]);
  assert.equal(
    await make(async () => {
      throw new Error("no such container");
    }).unreachableHostPorts(),
    undefined,
  );
  const none = createEgressRuntime({ project: "p", image: "i", repoRoot: "/x", allow: [] });
  assert.deepEqual(await none.unreachableHostPorts(), []);
});
