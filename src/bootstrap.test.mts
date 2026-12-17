import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { pendingStartPath, runLiveness } from "./cleanup.mts";
import { acquireDirLock, adoptDirLock, processStartedAt } from "./update-lock.mts";

// templates/bootstrap.sh is the one command a clean clone is driven with, so
// both of its paths (harness installed, harness missing) are exercised here
// against a fake npm and a fake launcher. PATH carries no node, as an ssh
// session on a machine with nvm does not.

const TEMPLATE = fileURLToPath(new URL("../templates/bootstrap.sh", import.meta.url));
const NODELESS_PATH = "/usr/bin:/bin";

function executable(path: string, body: string): void {
  writeFileSync(path, body, "utf8");
  chmodSync(path, 0o755);
}

interface Repo {
  /** `.sandcastle/bootstrap.sh` of the fake repo. */
  bootstrap: string;
  env: NodeJS.ProcessEnv;
  /** The update lock of the fake repo (update-lock.mts). */
  lock: string;
  /** Every fake npm and fake launcher call appends a line here. */
  log: string;
  root: string;
  /** The pid the fake launcher ran as. */
  launcherPid: string;
}

/** A fake repo with `.sandcastle/`, plus a PATH whose only npm is a stub. */
function repo(options: {
  launcher?: boolean;
  lockfile?: boolean;
  installs?: boolean;
  /** The installed harness takes an update lock handed to it (update-lock.mts has adoptDirLock). */
  adoptsLock?: boolean;
  /** The installed harness writes the pending marker of a start itself (cleanup.mts has writePendingStart). */
  marksPending?: boolean;
}): Repo {
  const root = mkdtempSync(join(tmpdir(), "bootstrap-"));
  const sandcastle = join(root, ".sandcastle");
  const binDir = join(sandcastle, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(root, "bin"));
  const log = join(root, "log.txt");
  // The launcher also says which update lock it was handed, when it was.
  const launcherPid = join(root, "launcher.pid");
  const launcherBody = `#!/bin/sh\necho "launcher $*\${SANDCASTLE_UPDATE_LOCK:+ lock=$SANDCASTLE_UPDATE_LOCK}" >> ${log}\necho $$ > ${launcherPid}\n`;
  if (options.marksPending) {
    const src = join(sandcastle, "node_modules", "@honzapav", "sandcastle-harness", "src");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "cleanup.mts"), "export function writePendingStart() {}\n", "utf8");
  }
  if (options.adoptsLock) {
    const src = join(sandcastle, "node_modules", "@honzapav", "sandcastle-harness", "src");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "update-lock.mts"), "export function adoptDirLock() {}\n", "utf8");
  }

  copyFileSync(TEMPLATE, join(sandcastle, "bootstrap.sh"));
  writeFileSync(join(sandcastle, "package.json"), "{}", "utf8");
  if (options.lockfile) writeFileSync(join(sandcastle, "package-lock.json"), "{}", "utf8");
  if (options.launcher) executable(join(binDir, "sandcastle-loop"), launcherBody);
  // `npm ci --prefix <dir>`: $3 is the .sandcastle directory. An install that
  // succeeds leaves the launcher behind, one that fails leaves nothing.
  executable(
    join(root, "bin", "npm"),
    options.installs
      ? `#!/bin/sh\necho "npm $*$(ls "$3/logs/update-lock" | grep -v '^tmp-' | tr '\\n' ' ' | sed 's/^/ lock: /; s/ $//')" >> ${log}\nmkdir -p "$3/node_modules/.bin"\ncp ${JSON.stringify(join(root, "launcher-body"))} "$3/node_modules/.bin/sandcastle-loop"\nchmod +x "$3/node_modules/.bin/sandcastle-loop"\n`
      : `#!/bin/sh\necho "npm $*" >> ${log}\nexit 0\n`,
  );
  writeFileSync(join(root, "launcher-body"), launcherBody, "utf8");

  return {
    bootstrap: join(sandcastle, "bootstrap.sh"),
    lock: join(sandcastle, "logs", "update-lock"),
    env: { PATH: `${join(root, "bin")}:${NODELESS_PATH}`, HOME: root },
    log,
    root,
    launcherPid,
  };
}

function run({ bootstrap, env }: Repo, args: string[]) {
  return spawnSync("bash", [bootstrap, ...args], { encoding: "utf8", env });
}

function logLines(log: string): string[] {
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
}

test("with the harness installed it hands the arguments to the launcher and never runs npm", () => {
  const fixture = repo({ launcher: true });
  const result = run(fixture, ["start", "tempo"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(logLines(fixture.log), ["launcher start tempo"]);
});

test("without the harness it installs from the lockfile, then hands over", () => {
  const fixture = repo({ lockfile: true, installs: true });
  const result = run(fixture, ["check"]);
  assert.equal(result.status, 0, result.stderr);
  const lines = logLines(fixture.log);
  // The install runs holding the update lock: generation 1, not released.
  assert.match(lines[0], /^npm ci --prefix \S+ lock: 1\.json$/);
  assert.equal(lines[1], "launcher check");
});

test("without a lockfile it installs from package.json and writes no lockfile", () => {
  const fixture = repo({ installs: true });
  const result = run(fixture, ["status"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    logLines(fixture.log)[0],
    /^npm install --prefix .* --no-package-lock lock: 1\.json$/,
  );
});

test("an install that leaves no launcher behind fails with an explanation", () => {
  const fixture = repo({ lockfile: true });
  const result = run(fixture, ["start"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /did not produce/);
});

// The install path and the launcher's updates exclude each other: bootstrap.sh
// takes the launcher's update lock (update-lock.mts) with the same files.

test("a launcher that can take the lock is handed it, still held, so nothing replaces the install while it loads", () => {
  const fixture = repo({ launcher: true, adoptsLock: true });
  const result = run(fixture, ["start"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(logLines(fixture.log), ["launcher start lock=1"]);
  assert.equal(existsSync(join(fixture.lock, "1.released")), false);
  // The record is one the launcher reads: pid, time, token, start time of the process.
  const holder = JSON.parse(readFileSync(join(fixture.lock, "1.json"), "utf8"));
  assert.ok(Number.isInteger(holder.pid) && Number.isInteger(holder.at));
  assert.equal(typeof holder.token, "string");
  assert.match(holder.started, /\d{2}:\d{2}:\d{2}/);
  // The stub launcher ended without letting go: its pid is gone, the lock is free.
  assert.equal(adoptDirLock(fixture.lock, 1)?.held(), true);
  acquireDirLock(fixture.lock, { timeoutMs: 0 })();
});

test("an older launcher is not handed the lock: it is let go before the hand-over", () => {
  const fixture = repo({ launcher: true });
  const result = run(fixture, ["start"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(logLines(fixture.log), ["launcher start"]);
  assert.equal(existsSync(join(fixture.lock, "1.released")), true);
});

test("while a start holds the update lock, bootstrap waits and then gives up with the retry exit code, touching nothing", () => {
  const fixture = repo({ lockfile: true, installs: true, adoptsLock: true });
  const held = acquireDirLock(fixture.lock);
  const waited = spawnSync("bash", [fixture.bootstrap, "start"], {
    encoding: "utf8",
    env: { ...fixture.env, SANDCASTLE_LOCK_WAIT_SECONDS: "1" },
  });
  assert.equal(waited.status, 75, waited.stderr);
  assert.match(waited.stderr, new RegExp(`held by process ${process.pid}`));
  assert.match(waited.stderr, /start again/i);
  assert.deepEqual(logLines(fixture.log), []);
  // Let go: the next call installs under its own generation and hands it on.
  held();
  const result = run(fixture, ["start"]);
  assert.equal(result.status, 0, result.stderr);
  const lines = logLines(fixture.log);
  assert.match(lines[0], /^npm ci --prefix \S+ lock: 1\.json 1\.released 2\.json$/);
  assert.equal(lines[1], "launcher start lock=2");
});

test("the install runs with the lock held, and a failed install lets it go", () => {
  const fixture = repo({ lockfile: true });
  // npm notes whether the lock was let go while it ran.
  const probe = join(fixture.lock, "..", "probe.txt");
  executable(
    join(fixture.bootstrap, "..", "..", "bin", "npm"),
    `#!/bin/sh\nls "$3/logs/update-lock" | grep -c released > ${probe}\nexit 0\n`,
  );
  const result = run(fixture, ["start"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /did not produce/);
  assert.equal(readFileSync(probe, "utf8").trim(), "0");
  assert.equal(existsSync(join(fixture.lock, "1.released")), true);
  assert.doesNotThrow(() => acquireDirLock(fixture.lock, { timeoutMs: 0 })());
});

/** `lock_started <pid>` of the template, run on its own with the given shell variables. */
function lockStarted(pid: number, vars: string): string {
  const script = readFileSync(TEMPLATE, "utf8");
  const fn = script.slice(script.indexOf("lock_started() {"), script.indexOf("lock_highest() {"));
  const result = spawnSync(
    "bash",
    ["-c", `set -euo pipefail\n${vars}\n${fn}\nlock_started ${pid}`],
    {
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test("bash and the launcher write the same start time for a process, on Linux from /proc", () => {
  const proc = mkdtempSync(join(tmpdir(), "bootstrap-proc-"));
  mkdirSync(join(proc, "sys/kernel/random"), { recursive: true });
  mkdirSync(join(proc, "4242"));
  writeFileSync(join(proc, "sys/kernel/random/boot_id"), "3f0c6a4e-boot\n");
  writeFileSync(
    join(proc, "4242/stat"),
    "4242 (tmux: server (1) x) S 1 4242 4242 0 -1 4194304 100 0 0 0 5 3 0 0 20 0 1 0 987654 1000 2000\n",
  );
  const linux = `LOCK_OS=Linux\nLOCK_PROC=${proc}`;
  assert.equal(lockStarted(4242, linux), "3f0c6a4e-boot:987654");
  assert.equal(
    lockStarted(4242, linux),
    processStartedAt(4242, { platform: "linux", procRoot: proc }),
  );
  // A process that is not there: nothing, and no error.
  assert.equal(lockStarted(4243, linux), "");
  // Elsewhere both ask ps.
  if (process.platform !== "linux")
    assert.equal(
      lockStarted(process.pid, "LOCK_OS=Darwin\nLOCK_PROC=/proc"),
      processStartedAt(process.pid),
    );
});

test("when the start time of the process cannot be read, the record has no start time rather than an empty one", (t) => {
  // On Linux the start time comes from /proc, which a test cannot take away.
  if (process.platform === "linux") return t.skip("ps is not asked on Linux");
  const fixture = repo({ launcher: true, adoptsLock: true });
  // A ps that says nothing.
  executable(join(fixture.bootstrap, "..", "..", "bin", "ps"), "#!/bin/sh\nexit 1\n");
  const result = run(fixture, ["start"]);
  assert.equal(result.status, 0, result.stderr);
  const holder = JSON.parse(readFileSync(join(fixture.lock, "1.json"), "utf8"));
  assert.equal("started" in holder, false);
  assert.ok(Number.isInteger(holder.pid));
});

test("a lock file that cannot be created is an error after the wait, not an endless loop", () => {
  const fixture = repo({ launcher: true });
  executable(
    join(fixture.bootstrap, "..", "..", "bin", "ln"),
    "#!/bin/sh\necho 'ln: Operation not permitted' >&2\nexit 1\n",
  );
  const result = spawnSync("bash", [fixture.bootstrap, "start"], {
    encoding: "utf8",
    env: { ...fixture.env, SANDCASTLE_LOCK_WAIT_SECONDS: "1" },
    timeout: 20_000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /could not be created/);
  assert.match(result.stderr, /Operation not permitted/);
  assert.deepEqual(logLines(fixture.log), []);
});

// A start with a run id says so before it waits for the update lock: the
// same marker the launcher writes (cleanup.mts, writePendingStart), so a
// cleanup does not take the run being started for a dead one with a folder.

const pendingOf = (fixture: Repo, runId: string): string => pendingStartPath(fixture.root, runId);

async function until(what: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!what() && Date.now() < end) await new Promise((done) => setTimeout(done, 20));
}

for (const args of [
  ["start", "--run-id", "r7"],
  ["run", "--theme", "backlog/issue-4", "--run-id=r7"],
  ["--run-id", "r7", "start", "--review-only"],
]) {
  test(`bootstrap ${args.join(" ")}: the run is marked as starting while the lock is waited for, and unmarked when the wait gives up`, async () => {
    const fixture = repo({ launcher: true, adoptsLock: true, marksPending: true });
    const held = acquireDirLock(fixture.lock);
    const child = spawn("bash", [fixture.bootstrap, ...args], {
      env: { ...fixture.env, SANDCASTLE_LOCK_WAIT_SECONDS: "2" },
      stdio: "ignore",
    });
    const ended = once(child, "exit");
    const path = pendingOf(fixture, "r7");
    await until(() => existsSync(path));
    const marker = JSON.parse(readFileSync(path, "utf8"));
    // What the launcher writes: the run, the pid, when that process started, the time.
    assert.deepEqual(Object.keys(marker).sort(), ["at", "pid", "runId", "started"]);
    assert.equal(marker.runId, "r7");
    assert.equal(marker.pid, child.pid);
    assert.equal(marker.started, processStartedAt(child.pid as number));
    assert.match(marker.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.ok(Math.abs(Date.parse(marker.at) - Date.now()) < 60_000);
    // The cleanup reads it as a run being started.
    assert.deepEqual(
      runLiveness("shop", "r7", {
        repoRoot: fixture.root,
        perRunDatabase: false,
        runPorts: undefined as never,
        tmuxAlive: () => false,
      }),
      { state: "alive", reason: `starting, launcher process ${child.pid} has begun` },
    );
    const [code] = await ended;
    held();
    assert.equal(code, 75);
    assert.equal(existsSync(path), false);
    assert.deepEqual(logLines(fixture.log), []);
  });
}

test("handed over, the marker stays for the launcher: the same process, which removes it itself", () => {
  const fixture = repo({ launcher: true, adoptsLock: true, marksPending: true });
  const result = run(fixture, ["start", "--run-id", "r7"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(logLines(fixture.log), ["launcher start --run-id r7 lock=1"]);
  const marker = JSON.parse(readFileSync(pendingOf(fixture, "r7"), "utf8"));
  assert.equal(String(marker.pid), readFileSync(fixture.launcherPid, "utf8").trim());
});

test("a launcher from before the marker would leave it behind: it is removed before the hand-over", () => {
  const fixture = repo({ launcher: true, adoptsLock: true });
  const result = run(fixture, ["start", "--run-id", "r7"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(logLines(fixture.log), ["launcher start --run-id r7 lock=1"]);
  assert.equal(existsSync(pendingOf(fixture, "r7")), false);
});

test("a failed install unmarks the run", () => {
  const fixture = repo({ lockfile: true, marksPending: true });
  const result = run(fixture, ["start", "--run-id", "r7"]);
  assert.equal(result.status, 1);
  assert.equal(existsSync(pendingOf(fixture, "r7")), false);
});

test("no marker without a run id, for another command, or for a run id that is none", () => {
  const fixture = repo({ launcher: true, adoptsLock: true, marksPending: true });
  const starts = join(fixture.root, ".sandcastle", "logs", "starts");
  for (const args of [
    [],
    ["start"],
    ["start", "main"],
    ["status", "--run-id", "r7"],
    ["cleanup", "--run", "r7"],
    ["stop", "--run", "r7", "--json"],
    ["start", "--run-id", "../../evil"],
    ["start", "--run-id", "r07"],
    ["start", "--run-id"],
  ]) {
    const result = run(fixture, args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(starts), false, args.join(" "));
  }
  assert.equal(existsSync(join(fixture.root, "evil.pending.json")), false);
});
