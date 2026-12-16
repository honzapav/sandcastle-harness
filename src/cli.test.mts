import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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
