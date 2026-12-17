import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  });
}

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
  const child = spawn("bash", [join(harness, "bin/sandcastle-loop"), "check"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stderr.on("data", (chunk) => (err += chunk));
  const waiting = new Promise<void>((resolve) => {
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("waiting for it")) resolve();
    });
  });
  await Promise.race([waiting, once(child, "exit")]);
  assert.match(
    out,
    new RegExp(`Another start \\(process ${process.pid}\\) is updating this clone`),
  );
  // The other start "installs" another harness, then lets go.
  appendFileSync(join(harness, "package.json"), "\n");
  other();
  const [code] = await once(child, "exit");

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

// `cleanup` as a process. Docker and tmux are scripts of this test on PATH,
// never the real ones; the home and the port registry are throwaway too.

function fakeTools(scripts: { docker?: string; tmux?: string }): NodeJS.ProcessEnv {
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
    const child = spawn(process.execPath, [...process.execArgv, CLI, "start", "--run-id", "r7"], {
      cwd: root,
      env: {
        ...process.env,
        ...fakeTools({ docker: "exit 0", tmux: NO_SESSION }),
        SANDCASTLE_LOCK_WAIT_SECONDS: "3",
      },
      stdio: "ignore",
    });
    const exited = once(child, "exit");
    const seen = await noteWhile(child, pending);
    assert.equal(seen.runId, "r7");
    assert.equal(seen.pid, child.pid);
    await exited;
    assert.equal(existsSync(pending), false);
  } finally {
    lock();
  }
});
