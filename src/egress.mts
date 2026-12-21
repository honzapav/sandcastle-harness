import { execFile, execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type HostRelay, probeDown, probeScript, startHostRelay } from "./host-relay.mts";
import { DB_PORT_ENV, PORT_BASE_ENV, RUN_PORT_BLOCK } from "./run-ports.mts";

// Docker mode: the agent container has no route out except an allowlist
// proxy. It holds the Claude and GitHub tokens, and so does every dependency
// `npm ci` or the gate runs; on Docker's default bridge any of them could
// send the tokens anywhere. The agent container sits on an internal network
// (`docker network create --internal`, no gateway, no outside DNS); the
// proxy container (egress-proxy.mjs, run from the project's own image) is on
// that network and on the default bridge, and forwards only to allowed
// hosts. A refusal is a 403 for the agent and a JSON line in
// .sandcastle/logs/egress.log for the human; the supervisor sums the new
// ones into loop.log after every agent run. The host itself is closed too,
// except the ports a project lists in egress.hostPorts: the proxy forwards
// each one as raw TCP (a scratch database on the host, say).

export interface EgressConfig {
  /** Docker mode only; host mode has no container to fence. Default true. */
  enabled: boolean;
  /** Hosts the project adds to DEFAULT_EGRESS_ALLOW: `host`, `*.domain` or `.domain`. */
  allow: string[];
  /**
   * Host TCP ports the proxy forwards raw, each to the same port on the
   * Docker host; the agent reaches them as `egress-proxy:<port>`. Default none.
   * A port of the run (run-ports.mts) is named instead of numbered:
   * `$SANDCASTLE_DB_PORT`, `$SANDCASTLE_PORT_BASE`, `$SANDCASTLE_PORT_BASE+3`.
   */
  hostPorts: HostPort[];
}

/** A TCP port, or the name of one the run gets at start. */
export type HostPort = number | string;

const HOST_PORT_NAME_RE = new RegExp(
  `^\\$(?:(${DB_PORT_ENV})|(${PORT_BASE_ENV})(?:\\+([0-9]+))?)$`,
);

/**
 * The one spelling of a named port: `$SANDCASTLE_DB_PORT`,
 * `$SANDCASTLE_PORT_BASE` or `$SANDCASTLE_PORT_BASE+<1-9>`. Undefined for
 * anything else.
 */
export function hostPortName(value: string): string | undefined {
  const m = HOST_PORT_NAME_RE.exec(value);
  if (!m) return undefined;
  if (m[1]) return `$${DB_PORT_ENV}`;
  const offset = Number(m[3] ?? 0);
  if (offset >= RUN_PORT_BLOCK) return undefined;
  return offset === 0 ? `$${PORT_BASE_ENV}` : `$${PORT_BASE_ENV}+${offset}`;
}

/** The variable a named port stands for and the offset after it; no variable for any other text. */
function namedPortParts(port: string): { name: string | undefined; offset: number } {
  const m = HOST_PORT_NAME_RE.exec(port) ?? [];
  return { name: m[1] ?? m[2], offset: Number(m[3] ?? 0) };
}

function namedPort(port: string, env: Record<string, string>): number {
  const { name, offset } = namedPortParts(port);
  const base = Number(env[name ?? ""]);
  if (Number.isInteger(base) && base >= 1) return base + offset;
  throw new Error(
    `egress.hostPorts names ${port}, but this start has no ${name ?? "such port"}: the run's ports are reserved only with perRunDatabase or --run-id`,
  );
}

/**
 * egress.hostPorts with the run's ports filled in from its variables. Throws
 * when a named port has no value (the start reserved none), or when two
 * entries come out as the same port or as the proxy's own.
 */
export function resolveHostPorts(ports: HostPort[], env: Record<string, string>): number[] {
  const resolved = ports.map((port) => (typeof port === "number" ? port : namedPort(port, env)));
  if (new Set(resolved).size !== resolved.length)
    throw new Error(
      `egress.hostPorts lists a port twice once the run's ports are filled in: ${resolved.join(", ")}`,
    );
  if (resolved.includes(EGRESS_PORT))
    throw new Error(`egress.hostPorts cannot forward ${EGRESS_PORT}, the proxy's own port`);
  return resolved;
}

/** What every loop needs: GitHub (git, gh, PRs), Claude Code, npm and crates.io. */
export const DEFAULT_EGRESS_ALLOW: readonly string[] = [
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "uploads.github.com",
  "*.githubusercontent.com",
  // Claude Code: the API, and OAuth token refresh for claude.ai accounts.
  "api.anthropic.com",
  "claude.ai",
  "platform.claude.com",
  "registry.npmjs.org",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
];

export const EGRESS_PORT = 3128;
/** Name the agent container resolves the proxy by, on the internal network. */
export const EGRESS_ALIAS = "egress-proxy";
/** The Docker host as the proxy container names it; host ports are forwarded there. */
export const EGRESS_HOST_TARGET = "host.docker.internal";
export const EGRESS_LOG_PATH = ".sandcastle/logs/egress.log";

const HOST_RE =
  /^(?:\*\.|\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;

/** A host entry of `egress.allow`: a hostname, optionally `*.` or `.` for its subdomains. */
export function isEgressHost(value: string): boolean {
  return HOST_RE.test(value) && value.length <= 253;
}

/** The allowlist the proxy enforces: defaults, the telemetry endpoint's host, the project's own. */
export function effectiveAllowlist(egress: EgressConfig, telemetryEndpoint?: string): string[] {
  const extra: string[] = [];
  if (telemetryEndpoint) {
    try {
      extra.push(new URL(telemetryEndpoint).hostname);
    } catch {
      // config.mts already refused a non-URL endpoint.
    }
  }
  return [
    ...new Set([...DEFAULT_EGRESS_ALLOW, ...extra, ...egress.allow].map((h) => h.toLowerCase())),
  ];
}

/** Ports a tunnel may reach on an allowed host: HTTPS, and the telemetry endpoint's own when it is HTTPS on another. */
export function egressTunnelPorts(telemetryEndpoint?: string): number[] {
  const ports = [443];
  try {
    const url = new URL(telemetryEndpoint ?? "");
    if (url.protocol === "https:" && url.port) ports.push(Number(url.port));
  } catch {
    // No endpoint, or one config.mts already refused.
  }
  return [...new Set(ports)];
}

/** The proxy variables of the agent container; every client the loop uses reads one of them. */
export function egressProxyEnv(): Record<string, string> {
  const url = `http://${EGRESS_ALIAS}:${EGRESS_PORT}`;
  // The alias itself is reached directly: an HTTP service on a forwarded host
  // port must not be sent to the proxy, which would refuse it.
  const noProxy = `localhost,127.0.0.1,${EGRESS_ALIAS}`;
  return {
    HTTPS_PROXY: url,
    HTTP_PROXY: url,
    https_proxy: url,
    http_proxy: url,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    // Node's own fetch ignores the proxy variables without it.
    NODE_USE_ENV_PROXY: "1",
  };
}

function dockerName(project: string): string {
  return project.replace(/[^a-zA-Z0-9_.-]/g, "-");
}

// A numbered run (run-id.mts) has a network and a proxy of its own, named
// after it, so two runs of one project never share either and a cleanup can
// tell whose a container is. Run r0 passes no id and keeps the plain names.
const runSuffix = (runId?: string): string => (runId ? `-${dockerName(runId)}` : "");

export function egressNetworkName(project: string, runId?: string): string {
  return `sandcastle-egress-${dockerName(project)}${runSuffix(runId)}`;
}

export function egressContainerName(project: string, runId?: string): string {
  return `sandcastle-egress-proxy-${dockerName(project)}${runSuffix(runId)}`;
}

const PROXY_SCRIPT_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "egress-proxy.mjs");

/** Runs docker; returns trimmed stdout, throws when docker exits non-zero. */
export type DockerExec = (args: string[]) => string;

const defaultDocker: DockerExec = (args) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export interface EgressRuntime {
  /** Network the agent container joins. */
  network: string;
  /**
   * Starts the network and the proxy unless they are up; throws when docker
   * fails. The first call of a process replaces a proxy left from an earlier
   * start, which may carry an older allowlist.
   */
  ensure(): void;
  /** Removes the proxy container; never throws. */
  stop(): void;
  /**
   * The egress.hostPorts the proxy cannot reach a service on, tried from the
   * proxy's container as the agent's connections go; empty when every one
   * answers or there are none, undefined when the probe itself failed.
   * Call it after ensure().
   */
  unreachableHostPorts(): Promise<number[] | undefined>;
  /** Byte offset of the refusal log now, for refusalsSince. */
  mark(): number;
  /** One line naming the hosts refused since `offset`, with counts; undefined when none. */
  refusalsSince(offset: number): string | undefined;
}

export interface EgressOptions {
  project: string;
  image: string;
  repoRoot: string;
  allow: string[];
  /** Network of the run; default the project's (run r0). */
  network?: string;
  /** Proxy container of the run; default the project's (run r0). */
  container?: string;
  /**
   * Docker labels of the network and the proxy: whose they are (cleanup.mts).
   * A network that already exists keeps the labels it was created with.
   */
  labels?: Record<string, string>;
  /**
   * A numbered run: a network of this name that exists must carry exactly
   * these labels, or the start fails. Two runs on one internal network
   * could reach each other's proxy, and a cleanup would not know whose it
   * is. Run r0 goes on using the network its project always had.
   */
  requireLabels?: boolean;
  /** Refusal log, relative to repoRoot; default EGRESS_LOG_PATH (run r0). */
  logPath?: string;
  /** egress.hostPorts, resolved (resolveHostPorts); empty or unset: no forwarding, no host-gateway entry. */
  hostPorts?: number[];
  /** egressTunnelPorts(); unset: 443 only. */
  tunnelPorts?: number[];
  docker?: DockerExec;
  /** Docker without blocking: the probe must leave the relay of this process free to answer. */
  dockerAsync?: (args: string[]) => Promise<string>;
  /**
   * Relays hostPorts from the bridge gateway to the loopback in this process
   * (host-relay.mts). Default: on Linux, where the engine runs on this host
   * and `host-gateway` is not its loopback.
   */
  relay?: boolean;
  /** For tests: starts the relay; default startHostRelay. */
  startRelay?: typeof startHostRelay;
  /** Where relay messages go; default stderr. */
  log?: (line: string) => void;
  /** Blocks for `ms`; the proxy start is polled synchronously. */
  pause?: (ms: number) => void;
}

const defaultDockerAsync = (args: string[]): Promise<string> =>
  new Promise((done, fail) => {
    execFile("docker", args, { encoding: "utf8", timeout: 30_000 }, (error, stdout, stderr) => {
      if (error) fail(Object.assign(error, { stderr }));
      else done(stdout.trim());
    });
  });

/** `node -e` script that prints the IPv4 address `host.docker.internal` resolves to in the container. */
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const GATEWAY_LOOKUP = `require("dns").lookup(${JSON.stringify(EGRESS_HOST_TARGET)},{family:4},(e,a)=>{if(e)process.exit(1);console.log(a)})`;

const pauseSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function createEgressRuntime(options: EgressOptions): EgressRuntime {
  const docker = options.docker ?? defaultDocker;
  const pause = options.pause ?? pauseSync;
  const hostPorts = options.hostPorts ?? [];
  const network = options.network ?? egressNetworkName(options.project);
  const container = options.container ?? egressContainerName(options.project);
  const logPath = resolve(options.repoRoot, options.logPath ?? EGRESS_LOG_PATH);
  const attempt = (args: string[]): string | undefined => {
    try {
      return docker(args);
    } catch {
      return undefined;
    }
  };

  const labelFlags = Object.entries(options.labels ?? {}).flatMap(([name, value]) => [
    "--label",
    `${name}=${value}`,
  ]);
  // Before the proxy of this name is replaced: it would be the other run's too.
  const assertOwnNetwork = (inspected: string): void => {
    let found: Record<string, unknown> = {};
    let name: unknown;
    try {
      const parsed = JSON.parse(inspected) as { Name?: unknown; Labels?: unknown }[];
      name = parsed[0]?.Name;
      const labels = parsed[0]?.Labels;
      if (labels && typeof labels === "object") found = labels as Record<string, unknown>;
    } catch {
      // Not an answer to judge by: not known to be this run's.
    }
    const wanted = Object.entries(options.labels ?? {});
    if (name === network && wanted.length > 0 && wanted.every(([k, v]) => found[k] === v)) return;
    const describe = (labels: [string, unknown][]): string =>
      labels.map(([k, v]) => `${k}=${String(v)}`).join(", ") || "none";
    throw new Error(
      `Docker network ${network} exists and is not run ${options.labels?.["sandcastle.run"] ?? "?"}'s of this clone: its labels are ${describe(Object.entries(found).filter(([k]) => k.startsWith("sandcastle.")))}, this run's are ${describe(wanted)}. Another project or clone uses the name, or the network was made by an older harness. The run does not start on it; when nothing uses the network, remove it: docker network rm ${network}`,
    );
  };

  const relayOn = hostPorts.length > 0 && (options.relay ?? process.platform === "linux");
  const relayLog = options.log ?? ((line: string) => console.error(line));
  let relay: HostRelay | undefined;
  // The proxy's address on the bridge: the only source the relay passes on.
  // Cleared before the proxy is removed and while it is not running, so a
  // container that gets the address after it is never let through; read again
  // once a new proxy is running.
  let proxyAddress: string | undefined;
  const readProxyAddress = (): void => {
    const address = attempt([
      "inspect",
      "--format",
      "{{.NetworkSettings.Networks.bridge.IPAddress}}",
      container,
    ]);
    proxyAddress = address && IPV4.test(address) ? address : undefined;
    if (proxyAddress === undefined)
      relayLog(
        `Egress: the address of ${container} on the bridge could not be read; host ports ${hostPorts.join(", ")} are not relayed until it can.`,
      );
  };
  // The relay listens on what host-gateway is in the proxy's container; it
  // starts once, the first time the proxy is up, and stays for the process.
  const startRelay = (): void => {
    if (!relayOn || relay) return;
    const gateway = attempt(["exec", container, "node", "-e", GATEWAY_LOOKUP]);
    if (!gateway || !IPV4.test(gateway)) {
      relayLog(
        `Egress: the host-gateway address could not be read in ${container}; host ports ${hostPorts.join(", ")} are not relayed from it to the loopback.`,
      );
      return;
    }
    relay = (options.startRelay ?? startHostRelay)({
      bind: gateway,
      ports: hostPorts,
      source: () => proxyAddress,
      // The proxy may have ended since it was last seen, and another
      // container got its address: each connection asks docker again.
      verify: async (address) => {
        const seen = await (options.dockerAsync ?? defaultDockerAsync)([
          "inspect",
          "--format",
          "{{.State.Running}} {{.NetworkSettings.Networks.bridge.IPAddress}}",
          container,
        ]).catch(() => "");
        return seen.trim() === `true ${address}`;
      },
      log: relayLog,
    });
  };

  let started = false;
  return {
    network,
    ensure() {
      const existing = attempt(["network", "inspect", network]);
      if (existing === undefined)
        docker(["network", "create", "--internal", ...labelFlags, network]);
      else if (options.requireLabels) assertOwnNetwork(existing);
      if (started && attempt(["inspect", "--format", "{{.State.Running}}", container]) === "true")
        return;
      proxyAddress = undefined;
      attempt(["rm", "-f", container]);
      mkdirSync(dirname(logPath), { recursive: true });
      // Docker Desktop names the host host.docker.internal on its own; Linux
      // Docker Engine needs the host-gateway entry.
      const hostForward =
        hostPorts.length > 0
          ? [
              "--add-host",
              `${EGRESS_HOST_TARGET}:host-gateway`,
              "-e",
              `EGRESS_HOST_PORTS=${hostPorts.join(",")}`,
              "-e",
              `EGRESS_HOST_TARGET=${EGRESS_HOST_TARGET}`,
            ]
          : [];
      docker([
        "run",
        "-d",
        "--rm",
        "--name",
        container,
        "--network",
        "bridge",
        ...labelFlags,
        "-v",
        `${PROXY_SCRIPT_PATH}:/egress/egress-proxy.mjs:ro`,
        "-v",
        `${dirname(logPath)}:/egress/logs`,
        "-e",
        `EGRESS_ALLOW=${options.allow.join(",")}`,
        "-e",
        `EGRESS_PORT=${EGRESS_PORT}`,
        "-e",
        `EGRESS_TUNNEL_PORTS=${(options.tunnelPorts ?? [443]).join(",")}`,
        "-e",
        "EGRESS_LOG=/egress/logs/egress.log",
        ...hostForward,
        "--entrypoint",
        "node",
        options.image,
        "/egress/egress-proxy.mjs",
      ]);
      docker(["network", "connect", "--alias", EGRESS_ALIAS, network, container]);
      for (let i = 0; i < 50; i++) {
        if ((attempt(["logs", container]) ?? "").includes("egress proxy on")) {
          started = true;
          if (relayOn) readProxyAddress();
          startRelay();
          return;
        }
        pause(100);
      }
      throw new Error(`egress proxy ${container} did not start; see docker logs ${container}`);
    },
    stop() {
      proxyAddress = undefined;
      relay?.stop();
      relay = undefined;
      attempt(["rm", "-f", container]);
    },
    async unreachableHostPorts() {
      if (hostPorts.length === 0) return [];
      try {
        const out = await (options.dockerAsync ?? defaultDockerAsync)([
          "exec",
          container,
          "node",
          "-e",
          probeScript(EGRESS_HOST_TARGET, hostPorts),
        ]);
        return probeDown(out);
      } catch {
        return undefined;
      }
    },
    mark() {
      return existsSync(logPath) ? statSync(logPath).size : 0;
    },
    refusalsSince(offset) {
      if (!existsSync(logPath)) return undefined;
      const size = statSync(logPath).size;
      if (size <= offset) return undefined;
      const buffer = Buffer.alloc(size - offset);
      const fd = openSync(logPath, "r");
      try {
        readSync(fd, buffer, 0, buffer.length, offset);
      } finally {
        closeSync(fd);
      }
      return summarizeRefusals(buffer.toString("utf8"));
    },
  };
}

/** `egress refused: example.com (3), evil.test (1); add hosts under egress.allow` or undefined. */
export function summarizeRefusals(text: string): string | undefined {
  const counts = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as { host?: unknown; port?: unknown };
      const key = `${String(entry.host)}:${String(entry.port)}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    } catch {
      // A torn line from a concurrent write counts as nothing.
    }
  }
  if (counts.size === 0) return undefined;
  const list = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([host, n]) => `${host} (${n})`)
    .join(", ");
  return `Egress refused: ${list}. A host the project needs goes under egress.allow in .sandcastle/config.json; log ${EGRESS_LOG_PATH}.`;
}
