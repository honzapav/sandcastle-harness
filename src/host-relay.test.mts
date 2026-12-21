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
    source: () => "127.0.0.1",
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

test("a connection from any address but the egress proxy's is closed and not passed on", async () => {
  // Every container on the bridge reaches the gateway; only the proxy may
  // reach the host's loopback through it.
  let passedOn = 0;
  const service = net.createServer((socket) => {
    passedOn++;
    socket.destroy();
  });
  const target = await listen(service);
  const port = await freePort();
  const lines: string[] = [];
  for (const source of ["172.17.0.3", undefined]) {
    const relay = startHostRelay({
      bind: "127.0.0.1",
      ports: [port],
      targetPort: () => target,
      source: () => source,
      log: (l) => lines.push(l),
    });
    try {
      await new Promise((r) => setTimeout(r, 50));
      const client = net.connect(port, "127.0.0.1");
      client.on("error", () => {});
      await once(client, "close");
    } finally {
      relay.stop();
    }
  }
  service.close();
  assert.equal(passedOn, 0);
  assert.match(
    lines[0] ?? "",
    /connection from 127\.0\.0\.1 closed; only the egress proxy \(172\.17\.0\.3\)/,
  );
  assert.match(lines[1] ?? "", /only the egress proxy \(address not known\)/);
});

test("a connection from the proxy's address waits for the check that it is still the running proxy's", async () => {
  let passedOn = 0;
  const echo = net.createServer((socket) => {
    passedOn++;
    socket.pipe(socket);
  });
  const target = await listen(echo);
  const port = await freePort();
  const lines: string[] = [];
  for (const ok of [false, true]) {
    const relay = startHostRelay({
      bind: "127.0.0.1",
      ports: [port],
      targetPort: () => target,
      source: () => "127.0.0.1",
      verify: async (address) => {
        assert.equal(address, "127.0.0.1");
        await new Promise((r) => setTimeout(r, 20));
        return ok;
      },
      log: (l) => lines.push(l),
    });
    try {
      await new Promise((r) => setTimeout(r, 50));
      const client = net.connect(port, "127.0.0.1");
      client.on("error", () => {});
      await once(client, "connect");
      // Sent before the check answers: passed on after it, or never.
      client.write("ping");
      if (ok) {
        const [data] = await once(client, "data");
        assert.equal(String(data), "ping");
        client.destroy();
      } else await once(client, "close");
    } finally {
      relay.stop();
    }
  }
  echo.close();
  assert.equal(passedOn, 1);
  assert.match(lines.join("\n"), /no longer the running egress proxy's/);
});

test("a port already open on the address is left alone and said so", async () => {
  const taken = net.createServer();
  const port = await listen(taken);
  const lines: string[] = [];
  const relay = startHostRelay({
    bind: "127.0.0.1",
    ports: [port],
    source: () => "127.0.0.1",
    log: (l) => lines.push(l),
  });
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

/**
 * A docker whose proxy is up at once; `exec` answers with `gateway`, the
 * proxy's bridge address with the next of `addresses` on each start.
 */
const proxyDocker =
  (gateway: string, calls: string[][], addresses: string[] = ["172.17.0.2"]) =>
  (args: string[]) => {
    calls.push(args);
    const answers: [RegExp, () => string][] = [
      [
        /^network inspect/,
        () => {
          throw new Error("no such network");
        },
      ],
      [/^logs/, () => "egress proxy on :3128"],
      [/^exec/, () => gateway],
      [/^inspect .*IPAddress/, () => addresses.shift() ?? ""],
      [/^inspect/, () => "false"],
    ];
    return answers.find(([pattern]) => pattern.test(args.join(" ")))?.[1]() ?? "";
  };

test("with host ports the runtime relays them from the host-gateway address once, and stop ends the relay", () => {
  const calls: string[][] = [];
  const started: { bind: string; ports: number[] }[] = [];
  let source: () => string | undefined = () => "unset";
  let stopped = 0;
  const runtime = createEgressRuntime({
    project: "p",
    image: "i",
    repoRoot: mkdtempSync(join(tmpdir(), "relay-")),
    allow: [],
    hostPorts: [21000],
    relay: true,
    docker: proxyDocker("172.17.0.1", calls, ["172.17.0.2", "172.17.0.5"]),
    startRelay: (o) => {
      started.push({ bind: o.bind, ports: o.ports });
      source = o.source;
      return { stop: () => stopped++ };
    },
    pause: () => {},
  });
  runtime.ensure();
  assert.equal(source(), "172.17.0.2");
  // The proxy is gone and starts again with another address: the relay
  // stays and now admits that one only.
  runtime.ensure();
  assert.equal(source(), "172.17.0.5");
  assert.deepEqual(started, [{ bind: "172.17.0.1", ports: [21000] }]);
  assert.ok(calls.some((c) => c[0] === "exec" && c[1] === "sandcastle-egress-proxy-p"));
  runtime.stop();
  assert.equal(stopped, 1);
});

test("the proxy's address admits nothing from before the proxy is removed until a new one runs, and each connection asks docker", async () => {
  let source: () => string | undefined = () => "unset";
  let verify: ((address: string) => Promise<boolean>) | undefined;
  const atRemoval: (string | undefined)[] = [];
  const base = proxyDocker("172.17.0.1", [], ["172.17.0.2", "172.17.0.5"]);
  let running = "true 172.17.0.2";
  const runtime = createEgressRuntime({
    project: "p",
    image: "i",
    repoRoot: mkdtempSync(join(tmpdir(), "relay-")),
    allow: [],
    hostPorts: [21000],
    relay: true,
    docker: (args) => {
      if (args[0] === "rm") atRemoval.push(source());
      return base(args);
    },
    dockerAsync: async (args) => {
      assert.deepEqual(args.slice(0, 2), ["inspect", "--format"]);
      return running;
    },
    startRelay: (o) => {
      source = o.source;
      verify = o.verify;
      return { stop: () => {} };
    },
    pause: () => {},
  });
  runtime.ensure();
  assert.equal(await verify?.("172.17.0.2"), true);
  // The proxy ended and another container holds its address.
  running = "false 172.17.0.2";
  assert.equal(await verify?.("172.17.0.2"), false);
  running = "true 172.17.0.9";
  assert.equal(await verify?.("172.17.0.2"), false);
  runtime.ensure();
  assert.equal(source(), "172.17.0.5");
  runtime.stop();
  assert.equal(source(), undefined);
  // First start: no relay yet. Restart and stop: the address was cleared first.
  assert.deepEqual(atRemoval, ["unset", undefined, undefined]);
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
