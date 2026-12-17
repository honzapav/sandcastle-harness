import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  acquireDirLock,
  adoptDirLock,
  LockLostError,
  LockTimeoutError,
  processStartedAt,
  procStartedAt,
  sameProcessAlive,
  UPDATE_LOCK_PATH,
  withDirLock,
  withUpdateLock,
} from "./update-lock.mts";

const MODULE = fileURLToPath(new URL("./update-lock.mts", import.meta.url));

// What a start time looks like here: boot id and clock ticks on Linux, a date from ps elsewhere.
const STARTED_RE = process.platform === "linux" ? /^[0-9a-f-]+:[0-9]+$/ : /\d{2}:\d{2}:\d{2}/;

const makeDir = (): string => mkdtempSync(join(tmpdir(), "update-lock-"));
const noPause = (): void => {};

test("the lock is free again after release, and release is idempotent", () => {
  const dir = join(makeDir(), "lock");
  const release = acquireDirLock(dir);
  assert.throws(() => acquireDirLock(dir, { timeoutMs: 0, pause: noPause }), LockTimeoutError);
  release();
  release();
  const again = acquireDirLock(dir, { timeoutMs: 0, pause: noPause });
  again();
});

test("a holder that is alive keeps the lock; the wait ends in LockTimeoutError naming it", () => {
  const dir = join(makeDir(), "lock");
  acquireDirLock(dir, { pid: 4242, alive: () => true });
  let waits = 0;
  assert.throws(
    () =>
      acquireDirLock(dir, {
        pid: 4343,
        alive: () => true,
        timeoutMs: 50,
        pollMs: 10,
        pause: noPause,
        onWait: () => waits++,
        now: (() => {
          let t = 0;
          return () => (t += 20);
        })(),
      }),
    (e: unknown) => e instanceof LockTimeoutError && /4242/.test(e.message),
  );
  assert.equal(waits, 1, "the wait is announced once");
});

test("a holder that died without releasing does not keep the lock", () => {
  const dir = join(makeDir(), "lock");
  acquireDirLock(dir, { pid: 4242, alive: () => true });
  const release = acquireDirLock(dir, {
    pid: 4343,
    alive: (pid) => pid !== 4242,
    timeoutMs: 0,
    pause: noPause,
  });
  // The dead holder's generation is not deleted to take the lock over.
  assert.equal(existsSync(join(dir, "1.json")), true);
  assert.equal(existsSync(join(dir, "2.json")), true);
  release();
});

test("a holder older than staleMs does not keep the lock, whatever its pid says", () => {
  const dir = join(makeDir(), "lock");
  acquireDirLock(dir, { pid: 4242, alive: () => true, now: () => 1_000 });
  const release = acquireDirLock(dir, {
    pid: 4343,
    alive: () => true,
    now: () => 1_000 + 60 * 60_000 + 1,
    timeoutMs: 0,
    pause: noPause,
  });
  release();
});

test("generations below the previous one are removed, the directory never is", () => {
  const dir = join(makeDir(), "lock");
  for (let i = 0; i < 5; i++) acquireDirLock(dir)();
  const names = readdirSync(dir).sort();
  assert.deepEqual(names, ["4.json", "4.released", "5.json", "5.released"]);
});

test("withDirLock releases when the function throws and hands out an early release", () => {
  const dir = join(makeDir(), "lock");
  assert.throws(
    () =>
      withDirLock(dir, () => {
        throw new Error("boom");
      }),
    /boom/,
  );
  const value = withDirLock(dir, (release) => {
    release();
    // Released early (a hand-over to another process): the lock is free inside.
    acquireDirLock(dir, { timeoutMs: 0, pause: noPause })();
    return 7;
  });
  assert.equal(value, 7);
  acquireDirLock(dir, { timeoutMs: 0, pause: noPause })();
});

test("withUpdateLock locks the shared clone's .sandcastle", () => {
  const root = makeDir();
  withUpdateLock(root, () => {
    assert.throws(
      () => withUpdateLock(root, () => {}, { timeoutMs: 0, pause: noPause }),
      LockTimeoutError,
    );
    assert.equal(existsSync(join(root, UPDATE_LOCK_PATH)), true);
  });
});

// Each child takes the lock, appends `begin`, stays in it, appends `end`.
const CHILD = `
import { appendFileSync } from "node:fs";
import { withUpdateLock } from ${JSON.stringify(MODULE)};
const [root, journal, name] = process.argv.slice(2);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
for (let i = 0; i < 5; i++) {
  withUpdateLock(root, () => {
    appendFileSync(journal, "begin " + name + "\\n");
    pause(15);
    appendFileSync(journal, "end " + name + "\\n");
  }, { pollMs: 5 });
}
`;

test("two starts of one repo at once run the update one after the other", async () => {
  const root = makeDir();
  const journal = join(root, "journal");
  const script = join(root, "child.mts");
  writeFileSync(script, CHILD);
  writeFileSync(journal, "");
  const children = ["a", "b", "c"].map((name) =>
    spawn(process.execPath, [...process.execArgv, script, root, journal, name], {
      stdio: "inherit",
    }),
  );
  for (const [code] of await Promise.all(children.map((child) => once(child, "exit"))))
    assert.equal(code, 0);
  const lines = readFileSync(journal, "utf8").trim().split("\n");
  assert.equal(lines.length, 30);
  // Never two inside: every `begin x` is followed by its own `end x`.
  for (let i = 0; i < lines.length; i += 2) {
    const [, name] = (lines[i] as string).split(" ");
    assert.equal(lines[i], `begin ${name}`);
    assert.equal(lines[i + 1], `end ${name}`);
  }
});

// Liveness is the pid and when that process started: a pid the OS gave to
// another process, or one from before a reboot, is not the holder.

test("a holder whose pid now belongs to another process does not keep the lock", () => {
  const dir = join(makeDir(), "lock");
  acquireDirLock(dir, {
    pid: 4242,
    alive: () => true,
    startedAt: () => "Wed Dec 16 10:00:00 2026",
  });
  // Same pid, alive, but started at another time: the pid was reused.
  const release = acquireDirLock(dir, {
    pid: 4343,
    alive: () => true,
    startedAt: () => "Wed Dec 16 11:30:00 2026",
    timeoutMs: 0,
    pause: noPause,
  });
  release();
});

test("a holder with the same pid and start time keeps the lock", () => {
  const dir = join(makeDir(), "lock");
  const startedAt = () => "Wed Dec 16 10:00:00 2026";
  acquireDirLock(dir, { pid: 4242, alive: () => true, startedAt });
  assert.throws(
    () =>
      acquireDirLock(dir, {
        pid: 4343,
        alive: () => true,
        startedAt,
        timeoutMs: 0,
        pause: noPause,
      }),
    LockTimeoutError,
  );
});

test("processStartedAt tells this process from a pid that does not exist", () => {
  const mine = processStartedAt(process.pid);
  assert.match(String(mine), STARTED_RE);
  assert.equal(processStartedAt(process.pid), mine);
  assert.equal(processStartedAt(2 ** 30), undefined);
});

test("the lock knows whether it is still held: not after release, not after another process took it over by age", () => {
  const dir = join(makeDir(), "lock");
  let now = 1_000;
  const lock = acquireDirLock(dir, { pid: 4242, alive: () => true, now: () => now });
  assert.equal(lock.held(), true);
  lock.assertHeld();
  now += 60 * 60_000 + 1;
  const other = acquireDirLock(dir, {
    pid: 4343,
    alive: () => true,
    now: () => now,
    timeoutMs: 0,
    pause: noPause,
  });
  assert.equal(lock.held(), false);
  assert.throws(() => lock.assertHeld(), LockLostError);
  assert.equal(other.held(), true);
  other();
  assert.equal(other.held(), false);
});

test("a lock taken by another program is adopted by its generation and released like one's own", () => {
  const dir = join(makeDir(), "lock");
  const taken = acquireDirLock(dir, { pid: process.pid });
  const adopted = adoptDirLock(dir, taken.generation);
  assert.equal(adopted?.held(), true);
  adopted?.();
  assert.equal(taken.held(), false);
  acquireDirLock(dir, { timeoutMs: 0, pause: noPause })();
  // A generation that is not the highest any more, or was released, is not adopted.
  assert.equal(adoptDirLock(dir, taken.generation), undefined);
  assert.equal(adoptDirLock(dir, 99), undefined);
});

// Linux: ps derives the start time from the uptime and can be a second off
// between two calls. The kernel's own numbers are exact.

function fakeProc(pid: number, stat: string | null, bootId = "3f0c6a4e-boot"): string {
  const root = makeDir();
  mkdirSync(join(root, "sys/kernel/random"), { recursive: true });
  writeFileSync(join(root, "sys/kernel/random/boot_id"), `${bootId}\n`);
  if (stat !== null) {
    mkdirSync(join(root, String(pid)));
    writeFileSync(join(root, String(pid), "stat"), stat);
  }
  return root;
}

// Fields 3 to 22 of /proc/<pid>/stat; the last is the start time in clock ticks since boot.
const STAT_TAIL = "S 1 4242 4242 0 -1 4194304 100 0 0 0 5 3 0 0 20 0 1 0 987654";

test("on Linux a process is told by the boot id and its start in clock ticks, read from /proc", () => {
  const root = fakeProc(4242, `4242 (node) ${STAT_TAIL} 1000 2000\n`);
  assert.equal(procStartedAt(4242, root), "3f0c6a4e-boot:987654");
  // A command name may hold spaces and parentheses.
  const odd = fakeProc(4242, `4242 (tmux: server (1) x) ${STAT_TAIL} 1000\n`);
  assert.equal(procStartedAt(4242, odd), "3f0c6a4e-boot:987654");
  assert.equal(procStartedAt(4243, root), undefined);
  assert.equal(procStartedAt(4242, fakeProc(4242, "garbage")), undefined);
  // processStartedAt goes that way when told the machine is Linux.
  assert.equal(
    processStartedAt(4242, { platform: "linux", procRoot: root }),
    "3f0c6a4e-boot:987654",
  );
  assert.equal(processStartedAt(4243, { platform: "linux", procRoot: root }), undefined);
});

test("a record with an empty start time is one whose start is not known: the pid decides", () => {
  const record = { pid: 4242, started: "" };
  assert.equal(
    sameProcessAlive(
      record,
      () => true,
      () => "Wed Dec 16 10:00:00 2026",
    ),
    true,
  );
  assert.equal(
    sameProcessAlive(
      record,
      () => false,
      () => "Wed Dec 16 10:00:00 2026",
    ),
    false,
  );
  // And a holder written that way keeps the lock.
  const dir = join(makeDir(), "lock");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "1.json"),
    JSON.stringify({ pid: process.pid, at: Date.now(), token: "bash", started: "" }),
  );
  assert.throws(() => acquireDirLock(dir, { timeoutMs: 0, pause: noPause }), LockTimeoutError);
});
