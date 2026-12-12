// Egress proxy for the agent container (docker mode). Runs in its own
// container from the project's image, the only one with a route out: the
// agent container sits on an internal Docker network and reaches the outside
// through this proxy alone. HTTPS goes through CONNECT, plain HTTP as an
// absolute-URI request; a host outside the allowlist, or a CONNECT to a port
// other than 443, gets 403 and one JSON line in the refusal log. Plain JavaScript without dependencies, so the
// image's own node runs it.
//
// Each port of EGRESS_HOST_PORTS is forwarded as raw TCP to the same port on
// EGRESS_HOST_TARGET (the Docker host), so the agent reaches a host service
// such as a scratch database as `egress-proxy:<port>`, and no other host port.
//
// Env: EGRESS_ALLOW (comma-separated hosts, `*.example.com` or
// `.example.com` for subdomains), EGRESS_TUNNEL_PORTS (comma-separated ports
// CONNECT may reach; default 443), EGRESS_PORT (default 3128), EGRESS_LOG
// (refusal log path; unset: stderr only), EGRESS_HOST_PORTS (comma-separated
// ports; unset: none), EGRESS_HOST_TARGET (default host.docker.internal).

import { appendFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";

/** True when `host` is on the allowlist: exact, or a subdomain of a `*.x` / `.x` entry. */
export function hostAllowed(host, allow) {
  const name = String(host).toLowerCase().replace(/\.$/, "");
  if (name === "") return false;
  for (const raw of allow) {
    const entry = String(raw).trim().toLowerCase();
    if (entry === "") continue;
    if (entry.startsWith("*.") || entry.startsWith(".")) {
      const suffix = entry.slice(entry.indexOf("."));
      if (name.endsWith(suffix) && name.length > suffix.length) return true;
    } else if (name === entry) return true;
  }
  return false;
}

/** `host:port` of a CONNECT target; undefined when it is not one. */
export function parseAuthority(authority) {
  const match = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(String(authority));
  if (!match) return undefined;
  const port = Number(match[2]);
  if (port < 1 || port > 65535) return undefined;
  return { host: match[1], port };
}

/** Plain HTTP: an absolute-URI request, forwarded when its host is allowed. */
function forwardHttp(req, res, allow, refuse) {
  let target;
  try {
    target = new URL(req.url ?? "");
  } catch {
    res.writeHead(400).end("egress proxy: absolute URL required\n");
    return;
  }
  if (target.protocol !== "http:") {
    res.writeHead(400).end("egress proxy: plain HTTP only; use CONNECT for HTTPS\n");
    return;
  }
  const port = Number(target.port || 80);
  if (!hostAllowed(target.hostname, allow)) {
    refuse(target.hostname, port, req.method);
    res.writeHead(403).end(`egress proxy: ${target.hostname} is not on the allowlist\n`);
    return;
  }
  const upstream = http.request(
    {
      host: target.hostname,
      port,
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers: req.headers,
    },
    (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  req.pipe(upstream);
}

/** The port a tunnel may reach: HTTPS. Another port on an allowed host is another service (SSH on github.com). */
const TUNNEL_PORTS = [443];

export function createEgressProxy({ allow, log, tunnelPorts = TUNNEL_PORTS }) {
  const refuse = (host, port, method) => {
    log({ time: new Date().toISOString(), host, port, method });
  };
  const server = http.createServer((req, res) => forwardHttp(req, res, allow, refuse));
  server.on("connect", (req, socket, head) => {
    // A client may hang up at any point, a refused one too; an unhandled
    // socket error would take the whole proxy down with every tunnel.
    let upstream;
    socket.on("error", () => upstream?.destroy());
    const target = parseAuthority(req.url);
    if (!target) {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    if (!hostAllowed(target.host, allow) || !tunnelPorts.includes(target.port)) {
      refuse(target.host, target.port, "CONNECT");
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    upstream = net.connect(target.port, target.host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
  });
  return server;
}

/** Raw TCP to `host:port`, both ways; a target that does not answer drops the client. */
export function createHostForwarder({ host, port }) {
  return net.createServer((client) => {
    const upstream = net.connect(port, host);
    client.pipe(upstream);
    upstream.pipe(client);
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const allow = (process.env.EGRESS_ALLOW ?? "").split(",").filter((entry) => entry.trim());
  const logPath = process.env.EGRESS_LOG;
  const port = Number(process.env.EGRESS_PORT ?? 3128);
  const tunnelPorts = (process.env.EGRESS_TUNNEL_PORTS ?? "443")
    .split(",")
    .filter((entry) => entry.trim())
    .map(Number);
  const server = createEgressProxy({
    allow,
    tunnelPorts,
    log: (entry) => {
      const line = JSON.stringify(entry);
      console.error(`refused ${line}`);
      if (!logPath) return;
      try {
        appendFileSync(logPath, `${line}\n`);
      } catch (e) {
        console.error(`egress log ${logPath}: ${e.message}`);
      }
    },
  });
  const hostTarget = process.env.EGRESS_HOST_TARGET ?? "host.docker.internal";
  const hostPorts = (process.env.EGRESS_HOST_PORTS ?? "")
    .split(",")
    .filter((entry) => entry.trim())
    .map(Number);
  const listening = (srv, p) => new Promise((done) => srv.listen(p, done));
  // stdout: the harness polls `docker logs` for this line, which keeps the
  // streams apart. It comes once every listener is up.
  Promise.all([
    listening(server, port),
    ...hostPorts.map((p) => listening(createHostForwarder({ host: hostTarget, port: p }), p)),
  ]).then(() => {
    const forwards =
      hostPorts.length > 0 ? `; host ports ${hostPorts.join(", ")} to ${hostTarget}` : "";
    console.log(`egress proxy on :${port}, allow ${allow.join(", ")}${forwards}`);
  });
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));
}
