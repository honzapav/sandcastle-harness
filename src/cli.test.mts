import assert from "node:assert/strict";
import {
  type ChildProcess,
  execFileSync,
  type SpawnOptions,
  spawn,
  spawnSync,
} from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { pendingStartPath } from "./cleanup.mts";
import { writeStartMarker } from "./run-state.mts";
import { acquireDirLock, UPDATE_LOCK_ENV, UPDATE_LOCK_PATH } from "./update-lock.mts";

// The launcher itself, run as a process in a throwaway repo: the paths that
// end before it needs git, Docker or the Keychain.

const CLI = fileURLToPath(new URL("./cli.mts", import.meta.url));

function repo(config: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), "cli-"));
  mkdirSync(join(root, ".sandcastle"));
  writeFileSync(join(root, ".sandcastle/config.json"), JSON.stringify(config));
  return root;
}

/** The same repo with another config. */
function repoConfig(root: string, config: Record<string, unknown>): string {
  writeFileSync(join(root, ".sandcastle/config.json"), JSON.stringify(config));
  return root;
}

function cli(root: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [...process.execArgv, CLI, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: PROCESS_LIMIT_MS,
    killSignal: "SIGKILL",
  });
}

/** No launcher of these tests takes longer; one that does waits for something that never comes. */
const PROCESS_LIMIT_MS = 120_000;
/** A launcher whose test never lets go of the lock gives up by itself, before the limit. */
const LOCK_WAIT_ENV = { ...process.env, SANDCASTLE_LOCK_WAIT_SECONDS: "60" };

/**
 * Starts a process, gives `body` its exit, and ends it with everything it
 * started when `body` is over, however it ended: a launcher left waiting for
 * a lock, or a child of one, would outlive the tests by hours. The exit
 * rejects when the process outlasts `limitMs`.
 */
async function withProcess<T>(
  command: string,
  args: string[],
  options: SpawnOptions,
  body: (child: ChildProcess, exited: Promise<number | null>) => Promise<T>,
  limitMs = PROCESS_LIMIT_MS,
): Promise<T> {
  // A process group of its own: the group is what a kill reaches whole.
  const child = spawn(command, args, { ...options, detached: true });
  const killAll = (): void => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    } catch {
      // Nothing of it is left.
    }
  };
  let limit: NodeJS.Timeout | undefined;
  const exited = Promise.race([
    once(child, "exit").then(([code]) => code as number | null),
    new Promise<never>((_, reject) => {
      limit = setTimeout(
        () => reject(new Error(`${command} did not end in ${limitMs} ms`)),
        limitMs,
      );
    }),
  ]);
  // A body that fails before it waits for the exit leaves nobody to hear of the limit.
  exited.catch(() => {});
  try {
    return await body(child, exited);
  } finally {
    clearTimeout(limit);
    killAll();
  }
}

test("a process of these tests that does not end is ended with its children", async () => {
  let grandchild = 0;
  await assert.rejects(
    withProcess(
      "sh",
      ["-c", "sleep 300 & echo $!; wait"],
      { stdio: ["ignore", "pipe", "ignore"] },
      async (child, exited) => {
        child.stdout?.on("data", (chunk) => {
          grandchild = Number(String(chunk).trim());
        });
        return exited;
      },
      500,
    ),
    /did not end in 500 ms/,
  );
  assert.ok(grandchild > 0);
  // The kill is a signal: the process is gone a moment later.
  const alive = (): boolean => {
    try {
      process.kill(grandchild, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(alive(), false);
});

const valid = { project: "shop", keychain: { claudeToken: "c", githubToken: "g" } };

test("a config the harness cannot read, under a run that is starting: nothing is installed, exit 75 says why", () => {
  const root = repo({ ...valid, keyOfANewerHarness: true });
  // This test process stands for the launcher of run r3, still starting.
  const remove = writeStartMarker(root, "r3");
  try {
    const result = cli(root, ["start", "--run-id", "r7"]);
    assert.equal(result.status, 75, result.stderr);
    assert.match(result.stderr, /keyOfANewerHarness/);
    assert.match(result.stderr, /r3 \(starting\)/);
    assert.match(result.stderr, /start again later \(exit 75\)/);
    // The lock it took is let go.
    acquireDirLock(join(root, UPDATE_LOCK_PATH), { timeoutMs: 0 })();
  } finally {
    remove();
  }
  // With no run going on the config error stands, as before.
  const alone = cli(root, ["start", "--run-id", "r7"]);
  assert.equal(alone.status, 1, alone.stderr);
  assert.match(alone.stderr, /keyOfANewerHarness/);
});

test("a command that does not update the clone lets go of an update lock it was handed", () => {
  const root = repo(valid);
  const lock = acquireDirLock(join(root, UPDATE_LOCK_PATH));
  const result = cli(root, ["stop", "--run-id", "r7"], {
    [UPDATE_LOCK_ENV]: String(lock.generation),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No session sandcastle-shop-r7 running\./);
  assert.equal(lock.held(), false);
  assert.ok(existsSync(join(root, UPDATE_LOCK_PATH, `${lock.generation}.released`)));
});

test("a start that cannot get the update lock in time ends with the retry exit code", () => {
  const root = repo({ ...valid, keyOfANewerHarness: true });
  const lock = acquireDirLock(join(root, UPDATE_LOCK_PATH));
  try {
    const result = cli(root, ["check"], { SANDCASTLE_LOCK_WAIT_SECONDS: "1" });
    assert.equal(result.status, 75, result.stderr);
    assert.match(result.stderr, new RegExp(`held by process ${process.pid}`));
  } finally {
    lock();
  }
});

test("a start that waited for the lock while the install was replaced hands over to the launcher on disk, with the lock", async () => {
  // A copy of this harness that can be replaced under a waiting launcher.
  const harness = mkdtempSync(join(tmpdir(), "cli-harness-"));
  const here = fileURLToPath(new URL("..", import.meta.url));
  for (const name of ["src", "bin", "package.json"])
    cpSync(join(here, name), join(harness, name), { recursive: true });
  symlinkSync(join(here, "node_modules"), join(harness, "node_modules"));

  // The config error path: it takes the update lock and needs no git or Docker.
  const root = repo({ ...valid, keyOfANewerHarness: true });
  const lockDir = join(root, UPDATE_LOCK_PATH);
  const other = acquireDirLock(lockDir);
  let out = "";
  let err = "";
  const code = await withProcess(
    "bash",
    [join(harness, "bin/sandcastle-loop"), "check"],
    { cwd: root, env: LOCK_WAIT_ENV, stdio: ["ignore", "pipe", "pipe"] },
    async (child, exited) => {
      child.stderr?.on("data", (chunk) => (err += chunk));
      const waiting = new Promise<void>((resolve) => {
        child.stdout?.on("data", (chunk) => {
          out += chunk;
          if (out.includes("waiting for it")) resolve();
        });
      });
      await Promise.race([waiting, exited]);
      assert.match(
        out,
        new RegExp(`Another start \\(process ${process.pid}\\) is updating this clone`),
      );
      // The other start "installs" another harness, then lets go.
      appendFileSync(join(harness, "package.json"), "\n");
      other();
      return exited;
    },
  );

  assert.match(
    out,
    /Another start installed another harness while this one waited; restarting sandcastle-loop check/,
  );
  // The copy handed over to read the config again: the error is its own.
  assert.equal(code, 1, err);
  assert.match(err, /keyOfANewerHarness/);
  // It went on under the waiter's lock (generation 2) instead of taking a
  // third, and the lock is free afterwards.
  const generations = readdirSync(lockDir).filter((name) => name.endsWith(".json"));
  assert.deepEqual(generations.sort(), ["1.json", "2.json"]);
  assert.ok(existsSync(join(lockDir, "2.released")));
  acquireDirLock(lockDir, { timeoutMs: 0 })();
});

test("check --update-only brings the clone up to date and checks nothing else: no Docker, no Keychain", () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-update-"));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" });
  git(dir, "init", "-q", "--bare", "origin.git");
  git(dir, "clone", "-q", "origin.git", "clone");
  const root = join(dir, "clone");
  mkdirSync(join(root, ".sandcastle"));
  writeFileSync(join(root, ".sandcastle/config.json"), JSON.stringify(valid));
  git(root, "add", ".");
  git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  git(root, "branch", "-M", "main");
  git(root, "push", "-q", "origin", "main");
  git(root, "branch", "-q", "-u", "origin/main");
  const called = join(dir, "called");
  const tools = fakeTools({
    docker: `echo docker >> ${called}; exit 1`,
    security: `echo security >> ${called}; exit 1`,
  });
  const result = cli(root, ["check", "--update-only"], { PATH: tools.PATH });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Harness v\d+\.\d+\.\d+ is installed\.$/m);
  assert.equal(existsSync(called), false);
  // The update ran under the update lock and let go of it.
  acquireDirLock(join(root, UPDATE_LOCK_PATH), { timeoutMs: 0 })();
});

// `cleanup` as a process. Docker and tmux are scripts of this test on PATH,
// never the real ones; the home and the port registry are throwaway too.

function fakeTools(scripts: {
  docker?: string;
  tmux?: string;
  security?: string;
}): NodeJS.ProcessEnv {
  const bin = mkdtempSync(join(tmpdir(), "cli-bin-"));
  for (const [name, body] of Object.entries(scripts)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: mkdtempSync(join(tmpdir(), "cli-home-")),
    SANDCASTLE_STATE_DIR: mkdtempSync(join(tmpdir(), "cli-ports-")),
  };
}

// tmux's answer for "no such session"; a docker with nothing in it.
const NO_SESSION = "exit 1";
const EMPTY_DOCKER = [
  'echo "$*" >> "$DOCKER_CALLS"',
  'case "$1 $2" in',
  '  "network inspect"|"container inspect") echo "Error response from daemon: No such object" >&2; exit 1 ;;',
  "esac",
  "exit 0",
].join("\n");
const DOCKER_DOWN =
  'echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock" >&2; exit 1';

/** A run folder with something in it, as a dead run leaves it. */
function leftRun(root: string, runId: string): string {
  const dir = join(root, ".sandcastle", "runs", runId);
  mkdirSync(join(dir, "agent-repo"), { recursive: true });
  writeFileSync(join(dir, "agent-repo", "file.txt"), "work\n");
  return dir;
}

test("cleanup --run --json: one JSON object on stdout, exit 0 when nothing is left", () => {
  const root = repo(valid);
  const dir = leftRun(root, "r7");
  const calls = join(mkdtempSync(join(tmpdir(), "cli-calls-")), "docker");
  const env = { ...fakeTools({ docker: EMPTY_DOCKER, tmux: NO_SESSION }), DOCKER_CALLS: calls };
  const result = cli(root, ["cleanup", "--run", "r7", "--json"], env);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    schema: 1,
    runId: "r7",
    removed: ["dir .sandcastle/runs/r7"],
    left: [],
    skipped: [],
  });
  assert.match(result.stderr, /r7: removed dir \.sandcastle\/runs\/r7/);
  assert.equal(existsSync(dir), false);
  // Docker was asked and told to remove nothing.
  const asked = readFileSync(calls, "utf8");
  assert.match(asked, /network inspect/);
  assert.doesNotMatch(asked, /^(rm|network rm) /m);
  // Again: nothing there, still clean.
  const again = cli(root, ["cleanup", "--run", "r7", "--json"], env);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout).removed, []);
});

test("cleanup with tmux that cannot be asked refuses with exit 75 and removes nothing", () => {
  const root = repo(valid);
  const dir = leftRun(root, "r7");
  const calls = join(mkdtempSync(join(tmpdir(), "cli-calls-")), "docker");
  // Not 0 (a session) and not 1 (no session): tmux itself failed.
  const env = { ...fakeTools({ docker: EMPTY_DOCKER, tmux: "exit 127" }), DOCKER_CALLS: calls };
  const result = cli(root, ["cleanup", "--run", "r7", "--json"], env);
  assert.equal(result.status, 75, result.stderr);
  const printed = JSON.parse(result.stdout);
  assert.match(printed.refused, /tmux could not be asked about session sandcastle-shop-r7/);
  assert.deepEqual([printed.removed, printed.left], [[], []]);
  assert.equal(existsSync(join(dir, "agent-repo", "file.txt")), true);
  assert.equal(existsSync(calls), false);
  // Run r0, a loop started by hand, is refused the same way.
  const r0 = cli(root, ["cleanup", "--run", "r0", "--json"], env);
  assert.equal(r0.status, 75, r0.stderr);
  // --orphans passes the run over and says so.
  const orphans = cli(root, ["cleanup", "--orphans", "--json"], env);
  assert.equal(orphans.status, 75, orphans.stderr);
  assert.match(JSON.parse(orphans.stdout).runs[0].refused, /tmux could not be asked/);
  assert.equal(existsSync(join(dir, "agent-repo", "file.txt")), true);
});

test("cleanup --orphans --json with docker down: dockerUnavailable in the JSON and exit 3", () => {
  const root = repo(valid);
  const env = fakeTools({ docker: DOCKER_DOWN, tmux: NO_SESSION });
  const none = cli(root, ["cleanup", "--orphans", "--json"], env);
  assert.equal(none.status, 3, none.stderr);
  assert.deepEqual(JSON.parse(none.stdout), { schema: 1, runs: [], dockerUnavailable: true });

  const dir = leftRun(root, "r7");
  const some = cli(root, ["cleanup", "--orphans", "--json"], env);
  assert.equal(some.status, 3, some.stderr);
  const printed = JSON.parse(some.stdout);
  assert.equal(printed.dockerUnavailable, true);
  assert.equal(printed.runs[0].runId, "r7");
  assert.match(printed.runs[0].left[0], /^docker: .*Cannot connect to the Docker daemon/);
  // What docker holds is unknown, so the folder stays for the next call.
  assert.equal(existsSync(join(dir, "agent-repo", "file.txt")), true);
});

test("cleanup with ports that another run holds leaves hostPostStop alone and exits 3", () => {
  const mark = join(mkdtempSync(join(tmpdir(), "cli-mark-")), "ran");
  const root = repo({ ...valid, hostPostStop: [`echo down >> '${mark}'`] });
  const dir = leftRun(root, "r7");
  writeFileSync(
    join(dir, "ports.json"),
    JSON.stringify({ runId: "r7", dbName: "shop-r7", dbPort: 21011, portBase: 21012 }),
  );
  // Run r2 of another clone holds the same ports and has a session.
  const env = fakeTools({
    docker: EMPTY_DOCKER,
    tmux: 'case "$*" in *sandcastle-book-r2*) exit 0 ;; esac; exit 1',
  });
  writeFileSync(
    join(env.SANDCASTLE_STATE_DIR as string, "ports.json"),
    JSON.stringify({
      reservations: [
        {
          dbPort: 21011,
          project: "book",
          runId: "r2",
          repoRoot: "/repos/book",
          tmux: "sandcastle-book-r2",
          at: "2026-12-16T09:00:00.000Z",
        },
      ],
    }),
  );
  const result = cli(root, ["cleanup", "--run", "r7", "--json"], {
    ...env,
    DOCKER_CALLS: "/dev/null",
  });
  assert.equal(result.status, 3, result.stderr);
  assert.match(
    JSON.parse(result.stdout).left[0],
    /^hostPostStop: not run, ports from 21011 are now held by run r2 of \/repos\/book/,
  );
  assert.equal(existsSync(mark), false);
  assert.equal(existsSync(join(dir, "ports.json")), true);
});

test("cleanup runs a failed hostPostStop again on the next call: exit 3, then 0", () => {
  const tmp = mkdtempSync(join(tmpdir(), "cli-mark-"));
  const broken = join(tmp, "broken");
  writeFileSync(broken, "");
  const root = repo({
    ...valid,
    hostPostStop: [`echo "$SANDCASTLE_DB_NAME" >> '${join(tmp, "ran")}'; test ! -e '${broken}'`],
  });
  const dir = leftRun(root, "r7");
  writeFileSync(
    join(dir, "ports.json"),
    JSON.stringify({ runId: "r7", dbName: "shop-r7", dbPort: 21011, portBase: 21012 }),
  );
  const env = {
    ...fakeTools({ docker: EMPTY_DOCKER, tmux: NO_SESSION }),
    DOCKER_CALLS: "/dev/null",
  };
  const first = cli(root, ["cleanup", "--run", "r7", "--json"], env);
  assert.equal(first.status, 3, first.stderr);
  assert.match(JSON.parse(first.stdout).left[0], /^hostPostStop: hostPostStop command failed/);
  assert.equal(readFileSync(join(dir, "host-post-stop.claim"), "utf8"), "failed\n");
  const second = cli(root, ["cleanup", "--run", "r7", "--json"], env);
  assert.equal(second.status, 3, second.stderr);
  // Fixed: the third call takes the stack down and the folder goes.
  const fixed = repoConfig(root, {
    ...valid,
    hostPostStop: [`echo "$SANDCASTLE_DB_NAME" >> '${join(tmp, "ran")}'`],
  });
  const third = cli(fixed, ["cleanup", "--run", "r7", "--json"], env);
  assert.equal(third.status, 0, third.stderr);
  assert.equal(readFileSync(join(tmp, "ran"), "utf8"), "shop-r7\nshop-r7\nshop-r7\n");
  assert.equal(existsSync(dir), false);
});

test("cleanup with bad arguments exits 1 and prints no JSON", () => {
  const root = repo(valid);
  const result = cli(
    root,
    ["cleanup", "--json"],
    fakeTools({ docker: DOCKER_DOWN, tmux: NO_SESSION }),
  );
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /cleanup needs --run <id> or --orphans/);
});

/** The JSON file once it is there, waited for while the process lives; throws when it never came. */
async function noteWhile(child: ChildProcess, path: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 100 && !existsSync(path) && child.exitCode === null; i++)
    await new Promise((r) => setTimeout(r, 50));
  return JSON.parse(readFileSync(path, "utf8"));
}

test("a start says it has begun before it waits for the update lock, and takes the note back when it ends", async () => {
  const root = repo(valid);
  const lock = acquireDirLock(join(root, UPDATE_LOCK_PATH));
  const pending = pendingStartPath(root, "r7");
  try {
    await withProcess(
      process.execPath,
      [...process.execArgv, CLI, "start", "--run-id", "r7"],
      {
        cwd: root,
        env: {
          ...process.env,
          ...fakeTools({ docker: "exit 0", tmux: NO_SESSION }),
          SANDCASTLE_LOCK_WAIT_SECONDS: "3",
        },
        stdio: "ignore",
      },
      async (child, exited) => {
        const seen = await noteWhile(child, pending);
        assert.equal(seen.runId, "r7");
        assert.equal(seen.pid, child.pid);
        await exited;
      },
    );
    assert.equal(existsSync(pending), false);
  } finally {
    lock();
  }
});

// The Dispatcher's commands (src/commands/): stdout is one JSON object, also
// for an error. tmux, gh and the other tools are stand-ins on PATH: no
// session is looked up or started on this machine.

const contract = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`../fixtures/contract/${name}.json`, import.meta.url), "utf8"));

const dispatched = {
  project: "h4contract",
  sandbox: "host",
  branchPrefix: "backlog",
  trustedAuthors: ["honzapav"],
  keychain: { claudeToken: "c", claudeTokens: { tempo: "c.tempo" }, githubToken: "g" },
};

const FAKE_GH = `#!/bin/sh
echo "$*" >> "$FAKE_GH_LOG"
case "$1 $2" in
  "api graphql") echo sandcastle-bot ;;
  "issue list")
    case "$*" in
      *"--label tracking"*) echo '[]' ;;
      *) echo '[{"number":14,"title":"Email the export","body":"","author":{"login":"honzapav"},"labels":[{"name":"ready-for-agent"}],"updatedAt":"2026-12-16T07:30:00Z"}]' ;;
    esac ;;
  "pr list") echo '[{"number":33,"headRefName":"backlog/issue-14","headRefOid":"a1","isCrossRepository":false,"closingIssuesReferences":[]}]' ;;
  *) exit 1 ;;
esac
`;

/** A PATH with stand-ins for the tools the launcher looks for; tmux has no session. */
function dispatchTools(): { path: string; ghLog: string; tmuxLog: string } {
  const bin = mkdtempSync(join(tmpdir(), "cli-bin-"));
  const ghLog = join(bin, "gh.log");
  const tmuxLog = join(bin, "tmux.log");
  const tool = (name: string, script: string): void => {
    writeFileSync(join(bin, name), script);
    chmodSync(join(bin, name), 0o755);
  };
  tool("gh", FAKE_GH);
  tool("tmux", `#!/bin/sh\necho "$*" >> "${tmuxLog}"\nexit 1\n`);
  for (const name of ["claude", "docker", "security"]) tool(name, "#!/bin/sh\nexit 1\n");
  return { path: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, ghLog, tmuxLog };
}

function dispatch(
  root: string,
  args: string[],
  tools = dispatchTools(),
  env: NodeJS.ProcessEnv = {},
) {
  const result = cli(root, args, { PATH: tools.path, FAKE_GH_LOG: tools.ghLog, ...env });
  const lines = result.stdout.split("\n").filter((line) => line !== "");
  return {
    ...result,
    lines,
    reply: (lines.length === 1 ? JSON.parse(lines[0]) : undefined) as
      | Record<string, unknown>
      | undefined,
    tools,
  };
}

const errorOf = (
  reply: Record<string, unknown> | undefined,
): { reason?: string; retryable?: boolean } =>
  (reply?.error ?? {}) as { reason?: string; retryable?: boolean };

const everything = (root: string): string[] =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();

test("status of a run nothing is on record for: one JSON object, state unknown, exit 0, nothing written", () => {
  const root = repo(dispatched);
  const before = everything(root);
  for (const flag of ["--run", "--run-id"]) {
    const result = dispatch(root, ["status", flag, "r99", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.reply, contract("status-unknown"));
    assert.equal(result.stdout, `${result.lines[0]}\n`);
  }
  assert.deepEqual(everything(root), before);
});

test("status of a run whose supervisor is gone without a result: failed, never working", () => {
  const root = repo(dispatched);
  const logs = join(root, ".sandcastle/logs/runs/r29");
  mkdirSync(logs, { recursive: true });
  // A pid no process has: the highest a pid can be is far below.
  const state = {
    schema: 1,
    runId: "r29",
    pid: 2 ** 30,
    pidStartedAt: null,
    startedAt: "2026-12-16T12:00:00.000Z",
    updatedAt: "2026-12-16T12:10:00.000Z",
    phase: "implement",
    branch: "backlog/issue-14",
    pr: { number: 33, url: "https://github.com/acme/shop/pull/33" },
    costUsd: 0.9,
    usage: null,
    account: null,
  };
  writeFileSync(join(logs, "state.json"), JSON.stringify(state));
  const result = dispatch(root, ["status", "--run", "r29", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  // Whether the machine booted since the run started depends on this machine.
  assert.equal(typeof result.reply?.machineRestarted, "boolean");
  assert.deepEqual(result.reply, {
    ...contract("status-failed"),
    reason: `The run's supervisor (process ${2 ** 30}) is gone and left no result.`,
    machineRestarted: result.reply?.machineRestarted,
  });
});

/** The lines of a log a fake tool wrote; none when it was never called. */
function linesOf(log: string): string[] {
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
}

test("themes --json: one JSON object from four gh calls, and nothing written", () => {
  const root = repo(dispatched);
  const before = everything(root);
  const result = dispatch(root, ["themes", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const reply = result.reply as Record<string, unknown>;
  assert.equal(reply.schema, 1);
  assert.equal(reply.perRunDatabase, false);
  assert.deepEqual(reply.themes, [
    {
      branch: "backlog/issue-14",
      issues: [
        {
          number: 14,
          title: "Email the export",
          labels: ["ready-for-agent"],
          author: "honzapav",
          updatedAt: "2026-12-16T07:30:00Z",
        },
      ],
      dependsOn: [],
      openPr: 33,
      workable: true,
      wait: null,
      activeRun: null,
      missingPredecessors: [],
    },
  ]);
  assert.equal(reply.incomplete, false);
  const calls = readFileSync(result.tools.ghLog, "utf8").trim().split("\n");
  assert.equal(calls.length, 4, calls.join("\n"));
  // Which runs are alive is asked of tmux, and nothing else.
  for (const call of linesOf(result.tools.tmuxLog))
    assert.match(call, /^-L \S+ has-session -t \S+$/);
  assert.deepEqual(everything(root), before);
});

test("themes --json when GitHub cannot be read: exit 75 and a JSON error to repeat", () => {
  const root = repo(dispatched);
  const tools = dispatchTools();
  writeFileSync(join(dirname(tools.ghLog), "gh"), "#!/bin/sh\nexit 1\n");
  const result = dispatch(root, ["themes", "--json"], tools);
  assert.equal(result.status, 75, result.stderr);
  assert.equal(errorOf(result.reply).reason, "github-unreadable");
  assert.equal(errorOf(result.reply).retryable, true);
});

test("run with arguments that are no run: exit 2 and a JSON error, nothing started", () => {
  const root = repo(dispatched);
  for (const [args, reason] of [
    [["run", "--run-id", "r27"], "usage"],
    [["run", "--theme", "backlog/issue-14"], "usage"],
    [["run", "--theme", "main", "--run-id", "r27"], "invalid-theme"],
    [
      ["run", "--theme", "backlog/issue-14", "--run-id", "r27", "--account", "nobody"],
      "unknown-account",
    ],
    [["run", "--theme", "backlog/issue-14", "--run-id", "seven"], "usage"],
  ] as const) {
    const result = dispatch(root, [...args]);
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.deepEqual(Object.keys(result.reply ?? {}), ["schema", "error"]);
    assert.equal(errorOf(result.reply).reason, reason);
    assert.ok(!existsSync(result.tools.tmuxLog), "no tmux call");
  }
  // No record of a run, and the pending marker of each call went with it.
  assert.ok(!existsSync(join(root, ".sandcastle/logs/runs")));
  assert.deepEqual(readdirSync(join(root, ".sandcastle/logs/starts")), []);
});

test("run while another launcher is starting the same run: exit 75, reason run-starting, the other start's records untouched", () => {
  const root = repo(dispatched);
  const unmark = writeStartMarker(root, "r27");
  try {
    const result = dispatch(root, ["run", "--theme", "backlog/issue-14", "--run-id", "r27"]);
    assert.equal(result.status, 75, result.stderr);
    assert.deepEqual(result.reply, {
      schema: 1,
      error: {
        reason: "run-starting",
        message: `Run r27 is already being started by process ${process.pid}; wait for that start to end.`,
        retryable: true,
      },
    });
    assert.ok(!existsSync(join(root, ".sandcastle/logs/runs/r27/launch.json")));
    const calls = existsSync(result.tools.tmuxLog)
      ? readFileSync(result.tools.tmuxLog, "utf8")
      : "";
    assert.doesNotMatch(calls, /new-session/);
  } finally {
    unmark();
  }
});

test("stop --json on a run that never was, twice: exit 0 both times, the same reply, nothing to clean", () => {
  const root = repo(dispatched);
  const replies = [1, 2].map(() => {
    const result = dispatch(root, ["stop", "--run", "r99", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const calls = existsSync(result.tools.tmuxLog)
      ? readFileSync(result.tools.tmuxLog, "utf8")
      : "";
    assert.doesNotMatch(calls, /kill-session/);
    return result.reply;
  });
  assert.deepEqual(replies[0], replies[1]);
  assert.deepEqual(replies[0], {
    ...contract("status-unknown"),
    cleanup: { removed: [], left: [], skipped: [], dockerUnavailable: false },
  });
});

test("stop --json while the run is still being started: exit 75, reason run-starting", () => {
  const root = repo(dispatched);
  const unmark = writeStartMarker(root, "r27");
  try {
    const result = dispatch(root, ["stop", "--run", "r27", "--json"]);
    assert.equal(result.status, 75, result.stderr);
    assert.equal(errorOf(result.reply).reason, "run-starting");
  } finally {
    unmark();
  }
});

test("stop --json and status --json need a numbered run where r0 keeps no record", () => {
  const root = repo(dispatched);
  const result = dispatch(root, ["stop", "--json"]);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(errorOf(result.reply).reason, "usage");
});

test("a bare `run`, as the session of an older launcher calls it, is still the supervisor; so is `supervise`", () => {
  // Not a git repo and gh answers nothing: the supervisor ends at its first git call.
  for (const command of ["run", "supervise"]) {
    const root = repo(dispatched);
    const tools = dispatchTools();
    writeFileSync(join(dirname(tools.ghLog), "gh"), "#!/bin/sh\nexit 1\n");
    const result = cli(root, [command], {
      PATH: tools.path,
      GH_TOKEN: "x",
      CLAUDE_CODE_OAUTH_TOKEN: "x",
      SANDCASTLE_BRANCH: "",
      SANDCASTLE_RUN_ID: "",
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /^\[loop /, command);
    assert.match(result.stdout, /The supervisor crashed: /);
    assert.doesNotMatch(result.stdout, /"schema"/);
  }
});

test("stop --json with docker down: the reply on stdout, what is left in it, exit 3 like cleanup", () => {
  const root = repo(valid);
  const dir = leftRun(root, "r7");
  const result = cli(
    root,
    ["stop", "--run", "r7", "--json"],
    fakeTools({ docker: DOCKER_DOWN, tmux: NO_SESSION }),
  );
  assert.equal(result.status, 3, result.stderr);
  const reply = JSON.parse(result.stdout);
  assert.equal(reply.schema, 1);
  assert.equal(reply.runId, "r7");
  assert.equal(reply.error, undefined);
  assert.equal(reply.cleanup.dockerUnavailable, true);
  assert.match(reply.cleanup.left[0], /^docker: .*Cannot connect to the Docker daemon/);
  assert.equal(existsSync(join(dir, "agent-repo", "file.txt")), true);
});

test("stop --json and status --json when tmux cannot be asked: nothing cleaned, exit 75; status says unknown", () => {
  const root = repo(valid);
  const dir = leftRun(root, "r7");
  const env = fakeTools({ docker: EMPTY_DOCKER, tmux: "exit 127" });
  const stopped = cli(root, ["stop", "--run", "r7", "--json"], {
    ...env,
    DOCKER_CALLS: join(dir, "..", "docker-calls"),
  });
  assert.equal(stopped.status, 75, stopped.stderr);
  assert.equal(JSON.parse(stopped.stdout).error.reason, "liveness-unknown");
  assert.equal(existsSync(join(dir, "agent-repo", "file.txt")), true);
  const status = cli(root, ["status", "--run", "r7", "--json"], env);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).state, "unknown");
});

test("flags before the command: the reply is still one JSON object, also for a run id that is none", () => {
  const root = repo(dispatched);
  const status = dispatch(root, ["--json", "status", "--run", "r99"]);
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(status.reply, contract("status-unknown"));
  const bad = dispatch(root, ["--run-id", "seven", "run", "--theme", "backlog/issue-14"]);
  assert.equal(bad.status, 2, bad.stderr);
  assert.equal(errorOf(bad.reply).reason, "usage");
  const themes = dispatch(root, ["--json", "themes"]);
  assert.equal(themes.status, 0, themes.stderr);
  assert.equal(themes.reply?.schema, 1);
});

test("run on a theme another run is working, or while an old-style loop is alive in the clone: exit 75, nothing started", () => {
  const root = repo(dispatched);
  const logs = join(root, ".sandcastle/logs/runs/r4");
  mkdirSync(logs, { recursive: true });
  writeFileSync(
    join(logs, "launch.json"),
    JSON.stringify({ schema: 1, runId: "r4", theme: "backlog/issue-14", account: null }),
  );
  const unmark = writeStartMarker(root, "r4", { theme: "backlog/issue-14" });
  try {
    const same = dispatch(root, ["run", "--theme", "backlog/issue-14", "--run-id", "r5"]);
    assert.equal(same.status, 75, same.stderr);
    assert.equal(errorOf(same.reply).reason, "theme-active");
    assert.ok(!existsSync(join(root, ".sandcastle/logs/runs/r5")));
    // themes says who works what.
    const themes = dispatch(root, ["themes", "--json"]);
    const listed = (themes.reply?.themes ?? []) as { branch: string; activeRun: string | null }[];
    assert.deepEqual(
      listed.filter((theme) => theme.activeRun !== null).map((t) => [t.branch, t.activeRun]),
      [["backlog/issue-14", "r4"]],
    );
  } finally {
    unmark();
  }
  const unmarkLoop = writeStartMarker(root, "r0");
  try {
    const any = dispatch(root, ["run", "--theme", "backlog/issue-14", "--run-id", "r5"]);
    assert.equal(any.status, 75, any.stderr);
    assert.equal(errorOf(any.reply).reason, "loop-active");
    assert.ok(!existsSync(join(root, ".sandcastle/logs/runs/r5")));
  } finally {
    unmarkLoop();
  }
});

/** The themes `themes --json` names a run for, with that run. */
function activeThemesOf(root: string): [string, string][] {
  const reply = dispatch(root, ["themes", "--json"]).reply as {
    themes: { branch: string; activeRun: string | null }[];
  };
  return reply.themes
    .filter((theme) => theme.activeRun !== null)
    .map((theme) => [theme.branch, theme.activeRun as string]);
}

test("a run on a theme while another run of it is in its start, before any launch record: exit 75, theme-active", () => {
  const root = repo(dispatched);
  // The other start holds its start marker, which names its theme; its launch record is not written yet.
  const unmark = writeStartMarker(root, "r4", { theme: "backlog/issue-14" });
  // A reused run id: its old launch record names the theme, its new start another.
  const logs = join(root, ".sandcastle/logs/runs/r6");
  mkdirSync(logs, { recursive: true });
  writeFileSync(
    join(logs, "launch.json"),
    JSON.stringify({ schema: 1, runId: "r6", theme: "backlog/issue-9", account: null }),
  );
  const unmarkReused = writeStartMarker(root, "r6", { theme: "backlog/issue-21" });
  try {
    const same = dispatch(root, ["run", "--theme", "backlog/issue-14", "--run-id", "r5"]);
    assert.equal(same.status, 75, same.stderr);
    assert.equal(errorOf(same.reply).reason, "theme-active");
    assert.ok(!existsSync(join(root, ".sandcastle/logs/runs/r5")));
    assert.deepEqual(activeThemesOf(root), [["backlog/issue-14", "r4"]]);
    // The reused id's old theme is nobody's now.
    const old = dispatch(root, ["run", "--theme", "backlog/issue-9", "--run-id", "r7"]);
    assert.doesNotMatch(JSON.stringify(old.reply), /theme-active/, old.stderr);
  } finally {
    unmark();
    unmarkReused();
  }
});

test("run --account starts on the named account and hands over the others for a limit", () => {
  const root = repo({
    ...dispatched,
    keychain: { ...dispatched.keychain, claudeTokens: { osobni: "c", tempo: "c.tempo" } },
  });
  // A clone of an origin, on main: the start fast-forwards it.
  const origin = mkdtempSync(join(tmpdir(), "cli-origin-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      stdio: "ignore",
    });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "init");
  git("remote", "add", "origin", origin);
  git("push", "-q", "--no-verify", "-u", "origin", "main");
  const tools = dispatchTools();
  const bin = dirname(tools.tmuxLog);
  // macOS reads the secrets with `security`, Linux from files.
  writeFileSync(join(bin, "security"), "#!/bin/sh\necho token\n");
  // Host mode wants gh as git's credential helper, whatever this machine has.
  const gitconfig = join(bin, "gitconfig");
  writeFileSync(
    gitconfig,
    '[credential "https://github.com"]\n\thelper = !gh auth git-credential\n',
  );
  if (process.platform === "linux") {
    const secrets = join(bin, "config/sandcastle/secrets");
    mkdirSync(secrets, { recursive: true, mode: 0o700 });
    for (const service of ["c", "c.tempo", "g"])
      writeFileSync(join(secrets, service), "token\n", { mode: 0o600 });
  }
  const result = dispatch(
    root,
    ["run", "--theme", "backlog/issue-14", "--run-id", "r27", "--account", "tempo"],
    tools,
    { XDG_CONFIG_HOME: join(bin, "config"), GIT_CONFIG_GLOBAL: gitconfig },
  );
  assert.match(
    readFileSync(tools.tmuxLog, "utf8"),
    /SANDCASTLE_CLAUDE_ACCOUNTS='tempo,osobni'/,
    result.stderr,
  );
});

/**
 * `run` as a process of a copy of this harness that waits for the update
 * lock; once it has the lock, `replace` has turned the copy into another
 * harness, and the launcher hands over to it.
 */
async function runHandedOver(replace: (harness: string) => void) {
  const harness = mkdtempSync(join(tmpdir(), "cli-harness-"));
  const here = fileURLToPath(new URL("..", import.meta.url));
  for (const name of ["src", "bin", "package.json"])
    cpSync(join(here, name), join(harness, name), { recursive: true });
  symlinkSync(join(here, "node_modules"), join(harness, "node_modules"));
  // The config error path: it takes the update lock and needs no git or Docker.
  const root = repo({ ...valid, keyOfANewerHarness: true });
  const other = acquireDirLock(join(root, UPDATE_LOCK_PATH));
  let out = "";
  let err = "";
  const code = await withProcess(
    "bash",
    [join(harness, "bin/sandcastle-loop"), "run", "--theme", "backlog/issue-14", "--run-id", "r5"],
    { cwd: root, env: LOCK_WAIT_ENV, stdio: ["ignore", "pipe", "pipe"] },
    async (child, exited) => {
      child.stdout?.on("data", (chunk) => (out += chunk));
      const waiting = new Promise<void>((resolve) => {
        child.stderr?.on("data", (chunk) => {
          err += chunk;
          if (err.includes("waiting for it")) resolve();
        });
      });
      await Promise.race([waiting, exited]);
      replace(harness);
      appendFileSync(join(harness, "package.json"), "\n");
      other();
      return exited;
    },
  );
  return { root, code, out, err };
}

test("run handed over to a harness from before the Dispatcher's commands: a JSON error harness-too-old, exit 1, nothing started", async () => {
  const marker = join(tmpdir(), `cli-old-harness-${process.pid}-${Date.now()}`);
  const result = await runHandedOver((harness) => {
    // To such a harness `run` is the supervisor: it must never be called.
    rmSync(join(harness, "src", "commands"), { recursive: true });
    writeFileSync(
      join(harness, "bin", "sandcastle-loop"),
      `#!/bin/sh\necho started > ${JSON.stringify(marker)}\n`,
    );
  });
  assert.equal(result.code, 1, result.err);
  const lines = result.out.trim().split("\n");
  assert.equal(lines.length, 1, result.out);
  const reply = JSON.parse(lines[0] as string);
  assert.equal(reply.schema, 1);
  assert.equal(reply.error.reason, "harness-too-old");
  assert.equal(reply.error.retryable, false);
  assert.ok(!existsSync(marker), "the old harness was not started");
  assert.ok(!existsSync(join(result.root, ".sandcastle/logs/runs/r5/launch.json")));
});

test("run handed over to a launcher that a signal ends after it answered: its answer stays the only JSON object", async () => {
  const result = await runHandedOver((harness) => {
    writeFileSync(
      join(harness, "bin", "sandcastle-loop"),
      `#!/bin/sh\necho '{"schema":1,"runId":"r5"}'\nkill -9 $$\n`,
    );
  });
  assert.equal(result.code, 1, result.err);
  assert.deepEqual(result.out.trim().split("\n"), ['{"schema":1,"runId":"r5"}']);
});

test("run handed over to a launcher that a signal ends: still one JSON error on stdout", async () => {
  const result = await runHandedOver((harness) => {
    writeFileSync(join(harness, "bin", "sandcastle-loop"), "#!/bin/sh\nkill -9 $$\n");
  });
  assert.equal(result.code, 1, result.err);
  const lines = result.out.trim().split("\n");
  assert.equal(lines.length, 1, result.out);
  const reply = JSON.parse(lines[0] as string);
  assert.equal(reply.error.reason, "handover-failed");
  assert.match(reply.error.message, /SIGKILL/);
});
