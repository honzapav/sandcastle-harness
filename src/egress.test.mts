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
  EGRESS_LOG_PATH,
  effectiveAllowlist,
  egressProxyEnv,
  summarizeRefusals,
} from "./egress.mts";
import { createEgressProxy, hostAllowed, parseAuthority } from "./egress-proxy.mjs";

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
  const proxy = createEgressProxy({ allow: ["localhost"], log: (e: unknown) => refused.push(e) });
  const proxyPort = await listen(proxy);
  try {
    assert.equal(
      await connectThrough(proxyPort, `localhost:${upstreamPort}`),
      "HTTP/1.1 200 Connection Established",
    );
    assert.equal(await connectThrough(proxyPort, "example.com:443"), "HTTP/1.1 403 Forbidden");
    assert.equal(refused.length, 1);
    assert.deepEqual(
      { ...(refused[0] as object), time: undefined },
      { time: undefined, host: "example.com", port: 443, method: "CONNECT" },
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
  assert.deepEqual(normalizeConfig(base).egress, { enabled: true, allow: [] });
  assert.deepEqual(
    normalizeConfig({ ...base, egress: { enabled: false, allow: ["*.supabase.co", "pypi.org"] } })
      .egress,
    { enabled: false, allow: ["*.supabase.co", "pypi.org"] },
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
    { enabled: true, allow: ["pypi.org", "GitHub.com"] },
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
