import net from "node:net";

// egress.hostPorts on a Linux Docker Engine. The proxy forwards a host port to
// `host.docker.internal`, which Docker Desktop maps to the Mac's loopback and
// a Linux engine (`host-gateway`) to the bridge's gateway address, such as
// 172.17.0.1. A service published on 127.0.0.1 only (a scratch database's
// `127.0.0.1:${SANDCASTLE_DB_PORT}:5432`) does not listen there, so on Linux
// every connection of the agent was dropped (r40 on DigitalOcean, r45 on
// Vercel Sandbox). The supervisor runs on the engine's host, so it listens on
// the gateway address itself and passes each connection on to the loopback.
// The service stays off the machine's public addresses: only the gateway
// address, which containers reach, is opened, and only for the egress proxy:
// every container on the bridge reaches the gateway, so a connection from
// any other address is closed before it is passed on.

export interface HostRelay {
  /** Closes every listener; connections already passed on end with their peer. */
  stop(): void;
}

export interface HostRelayOptions {
  /** The address containers reach the host by (what `host-gateway` resolves to). */
  bind: string;
  ports: number[];
  /** Where the service listens; default the loopback. */
  target?: string;
  /** For tests: the port to pass a connection on to; default the same port. */
  targetPort?: (port: number) => number;
  /**
   * The one address a connection is passed on from: the egress proxy's on
   * the bridge, read again whenever the proxy starts. Undefined: none.
   */
  source: () => string | undefined;
  /**
   * Checked for each connection from `source` before it is passed on: is the
   * address still the running proxy's? False closes the connection. Default:
   * no check.
   */
  verify?: (address: string) => Promise<boolean>;
  log: (line: string) => void;
}

/** `::ffff:172.17.0.2` (an IPv4 client on a dual-stack socket) as `172.17.0.2`. */
function plainAddress(address: string | undefined): string | undefined {
  return address?.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
}

/** Why a connection from `from` is not passed on; undefined when it is. */
function refusal(from: string | undefined, allowed: string | undefined): string | undefined {
  if (from !== undefined && from === allowed) return undefined;
  return `connection from ${from ?? "an unknown address"} closed; only the egress proxy (${allowed ?? "address not known"}) is relayed.`;
}

/** Joins the two sockets both ways; an error on either ends both. */
function joinSockets(client: net.Socket, upstream: net.Socket): void {
  const end = (): void => {
    client.destroy();
    upstream.destroy();
  };
  client.on("error", end);
  upstream.on("error", end);
  client.pipe(upstream).pipe(client);
}

/** After `verify`: passes the connection on, or closes it. */
function afterCheck(
  ok: boolean,
  client: net.Socket,
  passOn: () => void,
  refused: () => void,
): void {
  if (ok && !client.destroyed) {
    passOn();
    return;
  }
  client.destroy();
  if (!ok) refused();
}

function onConnection(
  client: net.Socket,
  port: number,
  options: HostRelayOptions,
  connect: () => net.Socket,
): void {
  const from = plainAddress(client.remoteAddress);
  const refused = refusal(from, options.source());
  if (refused !== undefined || from === undefined) {
    client.destroy();
    options.log(`Egress: host port ${port}: ${refused}`);
    return;
  }
  const passOn = (): void => joinSockets(client, connect());
  const verify = options.verify;
  if (verify === undefined) {
    passOn();
    return;
  }
  // Held until the check answers; what the client sends meanwhile waits.
  client.pause();
  client.on("error", () => client.destroy());
  verify(from).then(
    (ok) =>
      afterCheck(ok, client, passOn, () =>
        options.log(
          `Egress: host port ${port}: connection from ${from} closed; the address is no longer the running egress proxy's.`,
        ),
      ),
    () => client.destroy(),
  );
}

/**
 * Starts one listener per port on `bind`. A port another socket already
 * holds on every address (a service published on 0.0.0.0) is reached
 * without the relay and is left alone.
 */
export function startHostRelay(options: HostRelayOptions): HostRelay {
  const target = options.target ?? "127.0.0.1";
  const targetPort = options.targetPort ?? ((port: number) => port);
  const servers: net.Server[] = [];
  for (const port of options.ports) {
    const server = net.createServer((client) =>
      onConnection(client, port, options, () => net.connect(targetPort(port), target)),
    );
    server.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "EADDRINUSE")
        options.log(
          `Egress: host port ${port} is already open on ${options.bind}; the sandbox reaches it without the relay.`,
        );
      else
        options.log(
          `Egress: host port ${port} cannot be relayed from ${options.bind} to ${target}: ${e.message}`,
        );
    });
    server.listen(port, options.bind);
    // The relay must not keep the supervisor alive at its end.
    server.unref();
    servers.push(server);
  }
  return {
    stop() {
      for (const server of servers) server.close();
    },
  };
}

/**
 * Node script for `node -e` in the proxy container: connects to each port of
 * `host` and prints the ones that do not answer. A port whose connection is
 * refused, or closed within `holdMs` (a relay or forwarder whose service is
 * not there), is down; a service that waits for its client (Postgres, HTTP)
 * keeps the connection open.
 */
export function probeScript(host: string, ports: number[], holdMs = 1500): string {
  return `const net=require("net");const host=${JSON.stringify(host)};const hold=${holdMs};
Promise.all(${JSON.stringify(ports)}.map((p)=>new Promise((done)=>{let over=false;const s=net.connect(p,host);
const end=(ok)=>{if(over)return;over=true;s.destroy();done(ok?null:p)};
s.on("connect",()=>setTimeout(()=>end(true),hold));s.on("error",()=>end(false));s.on("close",()=>end(false));
setTimeout(()=>end(false),hold+5000)}))).then((r)=>{const down=r.filter((p)=>p!==null);console.log(JSON.stringify(down))});`;
}

/** The ports a probe printed as down; undefined when its output is no answer. */
export function probeDown(output: string): number[] | undefined {
  try {
    const parsed: unknown = JSON.parse(output.trim().split("\n").at(-1) ?? "");
    return Array.isArray(parsed) && parsed.every((p) => Number.isInteger(p))
      ? (parsed as number[])
      : undefined;
  } catch {
    return undefined;
  }
}
