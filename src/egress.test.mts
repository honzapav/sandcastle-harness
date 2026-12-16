import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigError, normalizeConfig } from "./config.mts";
import {
  createEgressRuntime,
  DEFAULT_EGRESS_ALLOW,
  EGRESS_HOST_TARGET,
  EGRESS_LOG_PATH,
  effectiveAllowlist,
  egressContainerName,
  egressNetworkName,
  egressProxyEnv,
  egressTunnelPorts,
  resolveHostPorts,
  summarizeRefusals,
} from "./egress.mts";
import {
  createEgressProxy,
  createHostForwarder,
  hostAllowed,
  parseAuthority,
} from "./egress-proxy.mjs";

test("hostAllowed matches exact hosts and subdomains of wildcard entries only", () => {
  const allow = ["github.com", "*.githubusercontent.com", ".crates.io"];
  assert.equal(hostAllowed("github.com", allow), true);
  assert.equal(hostAllowed("GitHub.com.", allow), true);
  assert.equal(hostAllowed("api.github.com", allow), false);
  assert.equal(hostAllowed("evilgithub.com", allow), false);
  assert.equal(hostAllowed("objects.githubusercontent.com", allow), true);
  assert.equal(hostAllowed("githubusercontent.com", allow), false);
  assert.equal(hostAllowed("evilgithubusercontent.com", allow), false);
  assert.equal(hostAllowed("static.crates.io", allow), true);
  assert.equal(hostAllowed("", allow), false);
});

test("parseAuthority reads host:port and IPv6 brackets, refuses the rest", () => {
  assert.deepEqual(parseAuthority("github.com:443"), { host: "github.com", port: 443 });
  assert.deepEqual(parseAuthority("[::1]:8080"), { host: "::1", port: 8080 });
  assert.equal(parseAuthority("github.com"), undefined);
  assert.equal(parseAuthority("github.com:99999"), undefined);
});

async function listen(server: http.Server | net.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

/** Sends a CONNECT to the proxy and returns the status line of its answer. */
async function connectThrough(proxyPort: number, authority: string): Promise<string> {
  const socket = net.connect(proxyPort, "127.0.0.1");
  await once(socket, "connect");
  socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
  const [chunk] = (await once(socket, "data")) as [Buffer];
  socket.destroy();
  return chunk.toString("utf8").split("\r\n")[0];
}

test("the proxy tunnels to an allowed host and refuses and logs any other", async () => {
  const upstream = net.createServer((socket) => socket.end());
  const upstreamPort = await listen(upstream);
  const refused: unknown[] = [];
  const proxy = createEgressProxy({
    allow: ["localhost"],
    log: (e: unknown) => refused.push(e),
    tunnelPorts: [upstreamPort],
  });
  const proxyPort = await listen(proxy);
  try {
    assert.equal(
      await connectThrough(proxyPort, `localhost:${upstreamPort}`),
      "HTTP/1.1 200 Connection Established",
    );
    assert.equal(await connectThrough(proxyPort, "example.com:443"), "HTTP/1.1 403 Forbidden");
    assert.equal(refused.length, 1);
    // An allowed host on another port is another service, SSH for one.
    assert.equal(await connectThrough(proxyPort, "localhost:22"), "HTTP/1.1 403 Forbidden");
    assert.deepEqual(
      { ...(refused[1] as object), time: undefined },
      { time: undefined, host: "localhost", port: 22, method: "CONNECT" },
    );
    refused.pop();
    assert.deepEqual(
      { ...(refused[0] as object), time: undefined },
      { time: undefined, host: "example.com", port: 443, method: "CONNECT" },
    );
  } finally {
    proxy.close();
    upstream.close();
  }
});

test("a client that hangs up on a refused CONNECT leaves the proxy up", async () => {
  const upstream = net.createServer((socket) => socket.end());
  const upstreamPort = await listen(upstream);
  const proxy = createEgressProxy({
    allow: ["localhost"],
    log: () => {},
    tunnelPorts: [upstreamPort],
  });
  const proxyPort = await listen(proxy);
  try {
    for (let i = 0; i < 3; i++) {
      const socket = net.connect(proxyPort, "127.0.0.1");
      socket.on("error", () => {});
      await once(socket, "connect");
      socket.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n");
      await new Promise((done) => setImmediate(done));
      socket.resetAndDestroy();
      await once(socket, "close");
    }
    assert.equal(
      await connectThrough(proxyPort, `localhost:${upstreamPort}`),
      "HTTP/1.1 200 Connection Established",
    );
  } finally {
    proxy.close();
    upstream.close();
  }
});

test("the proxy forwards plain HTTP to an allowed host and refuses any other", async () => {
  const upstream = http.createServer((_req, res) => res.end("hello"));
  const upstreamPort = await listen(upstream);
  const refused: unknown[] = [];
  const proxy = createEgressProxy({ allow: ["localhost"], log: (e: unknown) => refused.push(e) });
  const proxyPort = await listen(proxy);
  const get = (url: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port: proxyPort, path: url }, (res) => {
          let body = "";
          res.on("data", (d) => {
            body += d;
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        })
        .on("error", reject);
    });
  try {
    assert.deepEqual(await get(`http://localhost:${upstreamPort}/x`), {
      status: 200,
      body: "hello",
    });
    assert.equal((await get("http://example.com/")).status, 403);
    assert.equal(refused.length, 1);
    assert.equal((await get("/relative")).status, 400);
    assert.equal((await get(`https://localhost:${upstreamPort}/`)).status, 400);
  } finally {
    proxy.close();
    upstream.close();
  }
});

test("egress is on by default, and allow takes host names only", () => {
  const base = { project: "p", keychain: { githubToken: "t" } };
  assert.deepEqual(normalizeConfig(base).egress, { enabled: true, allow: [], hostPorts: [] });
  assert.deepEqual(
    normalizeConfig({ ...base, egress: { enabled: false, allow: ["*.supabase.co", "pypi.org"] } })
      .egress,
    { enabled: false, allow: ["*.supabase.co", "pypi.org"], hostPorts: [] },
  );
  for (const bad of ["https://pypi.org", "pypi.org:443", "pypi.org/simple", "*"]) {
    assert.throws(
      () => normalizeConfig({ ...base, egress: { allow: [bad] } }),
      (e: unknown) => e instanceof ConfigError && /egress\.allow/.test((e as Error).message),
      bad,
    );
  }
  assert.throws(() => normalizeConfig({ ...base, egress: { enabled: "yes" } }), ConfigError);
  assert.throws(() => normalizeConfig({ ...base, egress: { hosts: [] } }), ConfigError);
});

test("the effective allowlist adds the telemetry host and the project's hosts to the defaults", () => {
  const list = effectiveAllowlist(
    { enabled: true, allow: ["pypi.org", "GitHub.com"], hostPorts: [] },
    "https://otlp-gateway-prod-eu-west-2.grafana.net/otlp",
  );
  for (const host of DEFAULT_EGRESS_ALLOW) assert.ok(list.includes(host), host);
  assert.ok(list.includes("otlp-gateway-prod-eu-west-2.grafana.net"));
  assert.ok(list.includes("pypi.org"));
  assert.equal(list.filter((h) => h === "github.com").length, 1);
});

test("the agent's proxy env points every client at the proxy alias", () => {
  const env = egressProxyEnv();
  assert.equal(env.HTTPS_PROXY, "http://egress-proxy:3128");
  assert.equal(env.http_proxy, env.HTTPS_PROXY);
  assert.equal(env.NODE_USE_ENV_PROXY, "1");
});

test("summarizeRefusals counts hosts, most refused first, and skips torn lines", () => {
  const text = [
    '{"host":"a.test","port":443}',
    '{"host":"b.test","port":443}',
    '{"host":"b.test","port":443}',
    '{"host":"b.te',
    "",
  ].join("\n");
  assert.match(
    summarizeRefusals(text) ?? "",
    /^Egress refused: b\.test:443 \(2\), a\.test:443 \(1\)\./,
  );
  assert.equal(summarizeRefusals("\n"), undefined);
});

test("the runtime creates the network and the proxy once, and reads only new refusals", () => {
  const root = mkdtempSync(join(tmpdir(), "egress-"));
  const calls: string[] = [];
  let running = false;
  let network = false;
  // A tiny docker: each command's answer, with the state it changes.
  const answers: Record<string, () => string> = {
    "network inspect": () => {
      if (!network) throw new Error("no such network");
      return "";
    },
    "network create": () => {
      network = true;
      return "";
    },
    inspect: () => String(running),
    run: () => {
      running = true;
      return "";
    },
    logs: () => "egress proxy on :3128, allow github.com",
  };
  const docker = (args: string[]): string => {
    calls.push(args.slice(0, 2).join(" "));
    const answer = answers[args.slice(0, 2).join(" ")] ?? answers[args[0]];
    return answer ? answer() : "";
  };
  const runtime = createEgressRuntime({
    project: "my repo",
    image: "sandcastle:x",
    repoRoot: root,
    allow: ["github.com"],
    docker,
    pause: () => {},
  });
  assert.equal(runtime.network, "sandcastle-egress-my-repo");
  runtime.ensure();
  assert.deepEqual(calls, [
    "network inspect",
    "network create",
    "rm -f",
    "run -d",
    "network connect",
    "logs sandcastle-egress-proxy-my-repo",
  ]);
  calls.length = 0;
  runtime.ensure();
  assert.deepEqual(calls, ["network inspect", "inspect --format"]);

  mkdirSync(join(root, ".sandcastle", "logs"), { recursive: true });
  const log = join(root, EGRESS_LOG_PATH);
  appendFileSync(log, '{"host":"old.test","port":443}\n');
  const offset = runtime.mark();
  assert.equal(runtime.refusalsSince(offset), undefined);
  appendFileSync(log, '{"host":"new.test","port":443}\n');
  assert.match(runtime.refusalsSince(offset) ?? "", /new\.test:443 \(1\)/);
  assert.doesNotMatch(runtime.refusalsSince(offset) ?? "", /old\.test/);
});

test("a proxy left running from an earlier start is replaced, its allowlist may be old", () => {
  const calls: string[] = [];
  const runtime = createEgressRuntime({
    project: "p",
    image: "i",
    repoRoot: mkdtempSync(join(tmpdir(), "egress-")),
    allow: ["github.com"],
    docker: (args) => {
      calls.push(args.slice(0, 2).join(" "));
      if (args[0] === "inspect") return "true";
      if (args[0] === "logs") return "egress proxy on :3128";
      return "";
    },
    pause: () => {},
  });
  runtime.ensure();
  assert.ok(calls.includes("rm -f") && calls.includes("run -d"));
});

test("a proxy that never says it listens fails ensure with the container name", () => {
  const runtime = createEgressRuntime({
    project: "p",
    image: "i",
    repoRoot: mkdtempSync(join(tmpdir(), "egress-")),
    allow: [],
    docker: (args) => (args[0] === "inspect" ? "false" : ""),
    pause: () => {},
  });
  assert.throws(() => runtime.ensure(), /sandcastle-egress-proxy-p did not start/);
});

test("egress.hostPorts takes distinct TCP ports, never the proxy's own, and needs the fence on", () => {
  const base = { project: "p", keychain: { githubToken: "t" } };
  assert.deepEqual(normalizeConfig({ ...base, egress: { hostPorts: [54322, 54321] } }).egress, {
    enabled: true,
    allow: [],
    hostPorts: [54322, 54321],
  });
  for (const bad of [[0], [65536], [1.5], ["54322"], [54322, 54322], [3128], "54322"]) {
    assert.throws(
      () => normalizeConfig({ ...base, egress: { hostPorts: bad } }),
      (e: unknown) => e instanceof ConfigError && /egress\.hostPorts/.test((e as Error).message),
      JSON.stringify(bad),
    );
  }
  assert.throws(
    () => normalizeConfig({ ...base, egress: { enabled: false, hostPorts: [54322] } }),
    /egress\.hostPorts/,
  );
});

test("a host port forwarder passes raw TCP both ways to its target", async () => {
  const upstream = net.createServer((socket) => socket.pipe(socket));
  const upstreamPort = await listen(upstream);
  const forwarder = createHostForwarder({ host: "127.0.0.1", port: upstreamPort });
  const forwardPort = await listen(forwarder);
  try {
    const socket = net.connect(forwardPort, "127.0.0.1");
    await once(socket, "connect");
    socket.write(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]));
    const [chunk] = (await once(socket, "data")) as [Buffer];
    assert.deepEqual([...chunk], [0, 0, 0, 8, 4, 210, 22, 47]);
    socket.destroy();
  } finally {
    forwarder.close();
    upstream.close();
  }
});

test("a host port forwarder drops the client when the target is down", async () => {
  const closed = net.createServer();
  const deadPort = await listen(closed);
  closed.close();
  await once(closed, "close");
  const forwarder = createHostForwarder({ host: "127.0.0.1", port: deadPort });
  const forwardPort = await listen(forwarder);
  try {
    const socket = net.connect(forwardPort, "127.0.0.1");
    socket.on("error", () => {});
    await once(socket, "close");
  } finally {
    forwarder.close();
  }
});

test("the agent reaches the proxy alias directly, not through the proxy", () => {
  const env = egressProxyEnv();
  assert.match(env.NO_PROXY, /(^|,)egress-proxy(,|$)/);
  assert.equal(env.no_proxy, env.NO_PROXY);
});

test("host ports go to the proxy container with a host-gateway entry; without them, nothing", () => {
  const runArgs = (hostPorts?: number[]) => {
    let args: string[] = [];
    createEgressRuntime({
      project: "p",
      image: "i",
      repoRoot: mkdtempSync(join(tmpdir(), "egress-")),
      allow: ["github.com"],
      hostPorts,
      docker: (a) => {
        if (a[0] === "run") args = a;
        if (a[0] === "logs") return "egress proxy on :3128";
        return "";
      },
      pause: () => {},
    }).ensure();
    return args;
  };
  const withPorts = runArgs([54322, 54321]);
  assert.ok(withPorts.includes("EGRESS_HOST_PORTS=54322,54321"));
  assert.ok(withPorts.includes(`EGRESS_HOST_TARGET=${EGRESS_HOST_TARGET}`));
  const addHost = withPorts.indexOf("--add-host");
  assert.ok(addHost > 0);
  assert.equal(withPorts[addHost + 1], `${EGRESS_HOST_TARGET}:host-gateway`);
  // The image is the last-but-one argument; every option precedes it.
  assert.ok(addHost < withPorts.indexOf("i"));
  const without = runArgs();
  assert.ok(!without.includes("--add-host"));
  assert.ok(!without.some((a) => a.startsWith("EGRESS_HOST_PORTS=")));
});

test("tunnels reach 443, and the port of an HTTPS telemetry endpoint", () => {
  assert.deepEqual(egressTunnelPorts(), [443]);
  assert.deepEqual(egressTunnelPorts("https://otlp.example.com/v1"), [443]);
  assert.deepEqual(egressTunnelPorts("https://otlp.example.com:4318/v1"), [443, 4318]);
  assert.deepEqual(egressTunnelPorts("http://otlp.example.com:4318"), [443]);
});

test("egress.hostPorts takes the run's ports by name, in a repo that declares perRunDatabase", () => {
  const base = { project: "p", keychain: { githubToken: "t" }, perRunDatabase: true };
  const ports = ["$SANDCASTLE_DB_PORT", "$SANDCASTLE_PORT_BASE", "$SANDCASTLE_PORT_BASE+3", 8080];
  assert.deepEqual(
    normalizeConfig({ ...base, egress: { hostPorts: ports } }).egress.hostPorts,
    ports,
  );
  for (const bad of [
    ["$SANDCASTLE_RUN_ID"],
    ["$HOME"],
    ["$SANDCASTLE_PORT_BASE+10"],
    ["$SANDCASTLE_DB_PORT+1"],
    [`$${"{"}SANDCASTLE_DB_PORT}`],
    ["$SANDCASTLE_DB_PORT", "$SANDCASTLE_DB_PORT"],
    ["$SANDCASTLE_PORT_BASE", "$SANDCASTLE_PORT_BASE+0"],
  ]) {
    assert.throws(
      () => normalizeConfig({ ...base, egress: { hostPorts: bad } }),
      (e: unknown) => e instanceof ConfigError && /egress\.hostPorts/.test((e as Error).message),
      JSON.stringify(bad),
    );
  }
  // Without perRunDatabase a start without --run-id reserves no ports: the name would stay unresolved.
  assert.throws(
    () =>
      normalizeConfig({
        project: "p",
        keychain: { githubToken: "t" },
        egress: { hostPorts: ["$SANDCASTLE_DB_PORT"] },
      }),
    /perRunDatabase/,
  );
});

test("resolveHostPorts turns the names into the run's ports", () => {
  const env = { SANDCASTLE_DB_PORT: "21022", SANDCASTLE_PORT_BASE: "21023" };
  assert.deepEqual(
    resolveHostPorts(
      ["$SANDCASTLE_DB_PORT", 8080, "$SANDCASTLE_PORT_BASE", "$SANDCASTLE_PORT_BASE+3"],
      env,
    ),
    [21022, 8080, 21023, 21026],
  );
  assert.deepEqual(resolveHostPorts([54322], {}), [54322]);
  assert.throws(() => resolveHostPorts(["$SANDCASTLE_DB_PORT"], {}), /SANDCASTLE_DB_PORT/);
  assert.throws(() => resolveHostPorts(["$SANDCASTLE_DB_PORT", 21022], env), /twice/);
  assert.throws(
    () => resolveHostPorts(["$SANDCASTLE_DB_PORT"], { SANDCASTLE_DB_PORT: "3128" }),
    /3128/,
  );
});

test("a numbered run's proxy and network carry its id; its refusals go to its own log", () => {
  const root = mkdtempSync(join(tmpdir(), "egress-run-"));
  const calls: string[][] = [];
  let running = false;
  const docker = (args: string[]): string => {
    calls.push(args);
    if (args[0] === "network" && args[1] === "inspect") throw new Error("no such network");
    if (args[0] === "inspect") return running ? "true" : "false";
    if (args[0] === "run") running = true;
    if (args[0] === "logs") return "egress proxy on :3128";
    return "";
  };
  const runtime = createEgressRuntime({
    project: "shop",
    image: "sandcastle:shop",
    repoRoot: root,
    allow: ["github.com"],
    network: egressNetworkName("shop", "r7"),
    container: egressContainerName("shop", "r7"),
    logPath: ".sandcastle/logs/runs/r7/egress.log",
    docker,
    pause: () => {},
  });
  assert.equal(runtime.network, "sandcastle-egress-shop-r7");
  runtime.ensure();
  assert.deepEqual(calls[1], ["network", "create", "--internal", "sandcastle-egress-shop-r7"]);
  const run = calls.find((args) => args[0] === "run") as string[];
  assert.equal(run[run.indexOf("--name") + 1], "sandcastle-egress-proxy-shop-r7");
  assert.ok(run.includes(`${join(root, ".sandcastle/logs/runs/r7")}:/egress/logs`));
  assert.deepEqual(
    calls.find((args) => args[0] === "network" && args[1] === "connect"),
    [
      "network",
      "connect",
      "--alias",
      "egress-proxy",
      "sandcastle-egress-shop-r7",
      "sandcastle-egress-proxy-shop-r7",
    ],
  );
  runtime.stop();
  assert.deepEqual(calls.at(-1), ["rm", "-f", "sandcastle-egress-proxy-shop-r7"]);
  // The names of run r0 are the ones the harness always used.
  assert.equal(egressNetworkName("shop"), "sandcastle-egress-shop");
  assert.equal(egressContainerName("shop"), "sandcastle-egress-proxy-shop");
});

test("the network and the proxy are labelled as the run's, so a cleanup can tell whose they are", () => {
  const calls: string[][] = [];
  const labels = {
    "sandcastle.project": "shop",
    "sandcastle.run": "r7",
    "sandcastle.repo": "/repos/shop",
  };
  const runtime = createEgressRuntime({
    project: "shop",
    image: "sandcastle:shop",
    repoRoot: mkdtempSync(join(tmpdir(), "egress-label-")),
    allow: ["github.com"],
    network: egressNetworkName("shop", "r7"),
    container: egressContainerName("shop", "r7"),
    labels,
    docker: (args) => {
      calls.push(args);
      if (args[0] === "network" && args[1] === "inspect") throw new Error("no such network");
      if (args[0] === "logs") return "egress proxy on :3128";
      return "";
    },
    pause: () => {},
  });
  runtime.ensure();
  const flags = [
    "--label",
    "sandcastle.project=shop",
    "--label",
    "sandcastle.run=r7",
    "--label",
    "sandcastle.repo=/repos/shop",
  ];
  assert.deepEqual(calls[1], [
    "network",
    "create",
    "--internal",
    ...flags,
    "sandcastle-egress-shop-r7",
  ]);
  const run = calls.find((args) => args[0] === "run") as string[];
  const at = run.indexOf("--label");
  assert.deepEqual(run.slice(at, at + flags.length), flags);
  // Before the image: after it they would be arguments of the proxy.
  assert.ok(at < run.indexOf("sandcastle:shop"));
});

test("containers() lists the full ids of the containers attached to the run's network and nothing else", () => {
  const net = "a".repeat(64);
  const proxy = "1".repeat(64);
  const agent = "2".repeat(64);
  const foreign = "3".repeat(64);
  const calls: string[][] = [];
  let down = false;
  const runtime = createEgressRuntime({
    project: "shop",
    image: "sandcastle:shop",
    repoRoot: mkdtempSync(join(tmpdir(), "egress-list-")),
    allow: [],
    docker: (args) => {
      calls.push(args);
      if (down) throw new Error("Cannot connect to the Docker daemon");
      if (args[0] === "network" && args[1] === "inspect") return net;
      if (args[0] === "ps") return `${proxy}\n${agent}\n${foreign}`;
      if (args[0] === "container" && args[1] === "inspect")
        return args.at(-1) === foreign ? "b".repeat(64) : `${"b".repeat(64)} ${net} `;
      return "";
    },
  });
  assert.deepEqual(runtime.containers?.(), [proxy, agent]);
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
  assert.deepEqual(runtime.containers?.(), [proxy, agent]);
  assert.deepEqual(
    calls.filter((args) => args[0] === "container").map((args) => args.at(-1)),
    [foreign],
  );
  down = true;
  assert.deepEqual(runtime.containers?.(), []);
});

test("a numbered run does not start on a network that is not its own", () => {
  const labels = {
    "sandcastle.project": "shop",
    "sandcastle.run": "r1",
    "sandcastle.repo": "/repos/shop",
  };
  const start = (existing: unknown): { calls: string[][]; run: () => void } => {
    const calls: string[][] = [];
    const runtime = createEgressRuntime({
      project: "shop",
      image: "sandcastle:shop",
      repoRoot: mkdtempSync(join(tmpdir(), "egress-own-")),
      allow: [],
      network: egressNetworkName("shop", "r1"),
      container: egressContainerName("shop", "r1"),
      labels,
      requireLabels: true,
      docker: (args) => {
        calls.push(args);
        if (args[0] === "network" && args[1] === "inspect") return JSON.stringify(existing);
        if (args[0] === "logs") return "egress proxy on :3128";
        return "";
      },
      pause: () => {},
    });
    return { calls, run: () => runtime.ensure() };
  };
  // Run r0 of project shop-r1 in another clone made a network of the same name.
  const foreign = start([
    {
      Name: "sandcastle-egress-shop-r1",
      Labels: { ...labels, "sandcastle.project": "shop-r1", "sandcastle.run": "r0" },
    },
  ]);
  assert.throws(foreign.run, /sandcastle-egress-shop-r1 exists and is not run r1's.*shop-r1/s);
  // Nothing was created, connected or removed on the way.
  assert.deepEqual(
    foreign.calls.map((args) => args.slice(0, 2).join(" ")),
    ["network inspect"],
  );
  // A network made before networks were labelled is nobody's on record.
  assert.throws(start([{ Name: "sandcastle-egress-shop-r1", Labels: {} }]).run, /is not run r1's/);
  assert.throws(start("garbage").run, /is not run r1's/);
  // The run's own network, left from an earlier start of the same run, is used.
  const own = start([{ Name: "sandcastle-egress-shop-r1", Labels: { ...labels, extra: "x" } }]);
  own.run();
  assert.ok(own.calls.some((args) => args[0] === "run"));
  assert.ok(!own.calls.some((args) => args[0] === "network" && args[1] === "create"));
});
