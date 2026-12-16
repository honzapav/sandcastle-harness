import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { acquireDirLock, adoptDirLock } from "./update-lock.mts";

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
}

/** A fake repo with `.sandcastle/`, plus a PATH whose only npm is a stub. */
function repo(options: {
  launcher?: boolean;
  lockfile?: boolean;
  installs?: boolean;
  /** The installed harness takes an update lock handed to it (update-lock.mts has adoptDirLock). */
  adoptsLock?: boolean;
}): Repo {
  const root = mkdtempSync(join(tmpdir(), "bootstrap-"));
  const sandcastle = join(root, ".sandcastle");
  const binDir = join(sandcastle, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(root, "bin"));
  const log = join(root, "log.txt");
  // The launcher also says which update lock it was handed, when it was.
  const launcherBody = `#!/bin/sh\necho "launcher $*\${SANDCASTLE_UPDATE_LOCK:+ lock=$SANDCASTLE_UPDATE_LOCK}" >> ${log}\n`;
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
