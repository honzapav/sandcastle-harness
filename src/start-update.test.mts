import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ActiveRun } from "./active-runs.mts";
import { ConfigError } from "./config.mts";
import type { HarnessInstallState } from "./install.mts";
import { StartError } from "./launch.mts";
import { MainTreeError } from "./main-tree.mts";
import { RunIdError } from "./run-id.mts";
import { RunPortsError } from "./run-ports.mts";
import {
  exitCodeFor,
  handOverWithLock,
  InstallError,
  launcherAdoptsLock,
  RetryableStartError,
  UPDATE_PENDING,
  type UpdateSteps,
  updateForUnreadableConfig,
  updateSharedClone,
} from "./start-update.mts";
import {
  acquireDirLock,
  LockLostError,
  LockTimeoutError,
  UPDATE_LOCK_ENV,
} from "./update-lock.mts";

// The part of a start that runs holding the update lock, with every effect
// replaced by a recorder: what it does, in which order, and what it refuses.

class HandedOver extends Error {}

const upToDate: HarnessInstallState = {
  pinned: "1.4.0",
  source: "git+https://example.com/harness.git",
  installed: "1.4.0",
  runningFromInstall: true,
};
const stale: HarnessInstallState = { ...upToDate, pinned: "1.5.0" };

const running = (runId: string): ActiveRun => ({
  runId,
  state: "running",
  session: `sandcastle-shop-${runId}`,
});
const stopping = (runId: string): ActiveRun => ({
  runId,
  state: "stopping",
  session: `sandcastle-shop-${runId}`,
  pid: 4242,
});
const starting = (runId: string): ActiveRun => ({
  runId,
  state: "starting",
  session: `sandcastle-shop-${runId}`,
  pid: 4242,
});

function steps(over: Partial<UpdateSteps> = {}): { steps: UpdateSteps; calls: string[] } {
  const calls: string[] = [];
  const base: UpdateSteps = {
    command: "start",
    runId: "r7",
    config: {
      project: "shop",
      harnessUpdates: "pin",
      hostPreStart: [],
      hostPostStop: [],
      perRunDatabase: false,
    },
    reexec: false,
    launcherReplaced: () => false,
    activeRuns: () => [],
    markStarting: () => void calls.push("mark"),
    checkMainTree: (beforeChange) => {
      beforeChange();
      calls.push("pull");
      return false;
    },
    installState: () => upToDate,
    npmCi: () => {
      calls.push("npm ci");
      return 0;
    },
    pendingRelease: () => null,
    followLatestRelease: () => void calls.push("latest"),
    handOver: (to, reason) => {
      calls.push(`hand over to ${to}: ${reason}`);
      throw new HandedOver();
    },
    assertHeld: () => void calls.push("held?"),
    log: (line) => void calls.push(`log: ${line}`),
  };
  return { steps: { ...base, ...over }, calls };
}

test("a start marks its run as starting before it touches the clone, and asks for the lock before each change", () => {
  const { steps: s, calls } = steps();
  updateSharedClone(s);
  assert.deepEqual(calls, ["held?", "mark", "held?", "pull", "latest"]);
});

test("check updates the clone like a start but is not a run: no marker", () => {
  const { steps: s, calls } = steps({ command: "check" });
  updateSharedClone(s);
  assert.deepEqual(calls, ["held?", "held?", "pull", "latest"]);
});

test("a start that waited for the lock while another start replaced the install hands over before anything else", () => {
  const { steps: s, calls } = steps({ launcherReplaced: () => true });
  assert.throws(() => updateSharedClone(s), HandedOver);
  assert.equal(calls.length, 2);
  assert.match(calls[1] as string, /^hand over to self: .*installed/);
});

test("a copy that was handed over to and finds the install changed again gives up, to be started again", () => {
  const { steps: s, calls } = steps({ launcherReplaced: () => true, reexec: true });
  assert.throws(() => updateSharedClone(s), RetryableStartError);
  assert.deepEqual(calls, ["held?"]);
});

test("a stale install is reinstalled under the lock and handed over to", () => {
  let state = stale;
  const { steps: s, calls } = steps({
    installState: () => state,
    npmCi: () => {
      calls.push("npm ci");
      state = { ...stale, installed: "1.5.0" };
      return 0;
    },
  });
  assert.throws(() => updateSharedClone(s), HandedOver);
  assert.deepEqual(calls.slice(0, 6), ["held?", "mark", "held?", "pull", calls[4], "held?"]);
  assert.match(calls[4] as string, /^log: .*pins harness v1\.5\.0.*running npm ci/);
  assert.equal(calls[6], "npm ci");
  assert.match(calls[7] as string, /^hand over to installed: Harness v1\.5\.0 installed/);
});

test("with another run alive nothing is installed, the pulled config is still read, and the pending update is reported", () => {
  // Pulled: hand over to the same launcher, which reads the pulled config.
  const pulled = steps({
    activeRuns: () => [running("r3")],
    installState: () => stale,
    checkMainTree: () => true,
  });
  assert.throws(() => updateSharedClone(pulled.steps), HandedOver);
  assert.match(pulled.calls.at(-1) as string, /^hand over to self: Pulled new commits/);
  assert.ok(!pulled.calls.includes("npm ci"));

  // The copy handed over to: still nothing installed, and it says what waits.
  const after = steps({
    activeRuns: () => [running("r3")],
    installState: () => stale,
    reexec: true,
  });
  updateSharedClone(after.steps);
  assert.ok(!after.calls.includes("npm ci") && !after.calls.includes("latest"));
  const line = after.calls.find((c) => c.startsWith(`log: ${UPDATE_PENDING}`));
  assert.match(String(line), /v1\.5\.0.*v1\.4\.0.*r3 \(running\)/);
});

test("a starting run holds the install still exactly like a running one", () => {
  const { steps: s, calls } = steps({
    activeRuns: () => [starting("r3")],
    installState: () => stale,
  });
  updateSharedClone(s);
  assert.ok(!calls.includes("npm ci"));
  assert.match(
    String(calls.find((c) => c.startsWith(`log: ${UPDATE_PENDING}`))),
    /r3 \(starting\)/,
  );
});

test("a newer release that cannot be installed under a run is reported as pending too", () => {
  const { steps: s, calls } = steps({
    config: { ...steps().steps.config, harnessUpdates: "latest" },
    activeRuns: () => [running("r0")],
    pendingRelease: () => "1.6.0",
  });
  updateSharedClone(s);
  assert.ok(!calls.includes("latest"));
  assert.match(String(calls.find((c) => c.startsWith(`log: ${UPDATE_PENDING}`))), /v1\.6\.0/);
});

test("with a run alive and nothing newer there is no pending line", () => {
  const { steps: s, calls } = steps({ activeRuns: () => [running("r0")] });
  updateSharedClone(s);
  assert.ok(!calls.some((c) => c.includes(UPDATE_PENDING)));
});

test("the same run id started twice: the second launcher is told to come back, before it marks anything", () => {
  const { steps: s, calls } = steps({ activeRuns: () => [starting("r7")] });
  assert.throws(
    () => updateSharedClone(s),
    (e: unknown) => e instanceof RetryableStartError && /r7.*process 4242/.test(e.message),
  );
  assert.deepEqual(calls, ["held?"]);
});

test("a numbered start is refused while another run uses a stack that is not per run", () => {
  const hooks = { ...steps().steps.config, hostPostStop: ["docker compose down"] };
  const refused = steps({ config: hooks, activeRuns: () => [running("r3")] });
  assert.throws(
    () => updateSharedClone(refused.steps),
    (e: unknown) =>
      e instanceof RetryableStartError &&
      /perRunDatabase/.test(e.message) &&
      /r3 \(running\)/.test(e.message),
  );
  assert.ok(!refused.calls.includes("mark"));
  // Alone, with per-run stacks, without hooks, or as r0 it goes on.
  updateSharedClone(steps({ config: hooks }).steps);
  updateSharedClone(
    steps({ config: { ...hooks, perRunDatabase: true }, activeRuns: () => [running("r3")] }).steps,
  );
  updateSharedClone(steps({ activeRuns: () => [running("r3")] }).steps);
});

test("a start without a run id is refused the same way while a numbered run uses the shared stack", () => {
  const hooks = { ...steps().steps.config, hostPreStart: ["docker compose up -d"] };
  for (const other of [running("r3"), starting("r3"), stopping("r3")]) {
    const refused = steps({ config: hooks, runId: "r0", activeRuns: () => [other] });
    assert.throws(
      () => updateSharedClone(refused.steps),
      (e: unknown) => e instanceof RetryableStartError && /perRunDatabase/.test(e.message),
    );
    assert.ok(!refused.calls.includes("mark"));
  }
  // Its own session (a second `start` of a running loop) is not another run.
  updateSharedClone(steps({ config: hooks, runId: "r0", activeRuns: () => [running("r0")] }).steps);
  updateSharedClone(steps({ config: hooks, runId: "r0" }).steps);
});

test("a run whose last supervisor is still finishing is not started again yet", () => {
  const { steps: s, calls } = steps({ activeRuns: () => [stopping("r7")] });
  assert.throws(
    () => updateSharedClone(s),
    (e: unknown) =>
      e instanceof RetryableStartError &&
      /r7/.test(e.message) &&
      /supervisor.*4242/.test(e.message),
  );
  assert.deepEqual(calls, ["held?"]);
  // A stopping run of another id holds the install still, like any run going on.
  const other = steps({ activeRuns: () => [stopping("r3")], installState: () => stale });
  updateSharedClone(other.steps);
  assert.ok(!other.calls.includes("npm ci"));
  assert.throws(
    () => updateSharedClone(steps({ activeRuns: () => [stopping("r7")] }).steps),
    (e: unknown) => e instanceof RetryableStartError && e.reason === "run-ending",
  );
});

test("which errors mean start again later, which mean something is wrong, and which are not the launcher's to report", () => {
  assert.equal(exitCodeFor(new RetryableStartError("x")), 75);
  assert.equal(exitCodeFor(new LockTimeoutError("x")), 75);
  assert.equal(exitCodeFor(new LockLostError("x")), 75);
  // A range with no free ports frees up when a run ends.
  assert.equal(exitCodeFor(new RunPortsError("x")), 75);
  assert.equal(exitCodeFor(new StartError("x")), 1);
  assert.equal(exitCodeFor(new ConfigError("x")), 1);
  assert.equal(exitCodeFor(new MainTreeError("x")), 1);
  assert.equal(exitCodeFor(new RunIdError("x")), 1);
  assert.equal(exitCodeFor(new InstallError("x")), 1);
  assert.equal(exitCodeFor(new TypeError("x")), undefined);
});

test("a numbered start is refused in a project named like a run", () => {
  const { steps: s, calls } = steps({ config: { ...steps().steps.config, project: "shop-r2" } });
  assert.throws(() => updateSharedClone(s), RunIdError);
  assert.ok(!calls.includes("mark"));
});

test("a config the installed harness cannot read installs nothing while a run is alive or starting", () => {
  const calls: string[] = [];
  const base = {
    message: 'unknown key "futureKey"',
    installedVersion: "1.4.0",
    reexec: false,
    launcherReplaced: () => false,
    followLatestRelease: () => void calls.push("latest"),
    handOver: (to: string, reason: string): never => {
      calls.push(`hand over to ${to}: ${reason}`);
      throw new HandedOver();
    },
  };
  assert.throws(
    () => updateForUnreadableConfig({ ...base, activeRuns: () => [starting("r3")] }),
    (e: unknown) =>
      e instanceof RetryableStartError &&
      /futureKey/.test(e.message) &&
      /v1\.4\.0/.test(e.message) &&
      /r3 \(starting\)/.test(e.message),
  );
  assert.deepEqual(calls, []);
  // Nothing going on: the newer release is installed as before.
  updateForUnreadableConfig({ ...base, activeRuns: () => [] });
  assert.deepEqual(calls, ["latest"]);
  // Another start installed the newer harness while this one waited: it may read the config.
  assert.throws(
    () =>
      updateForUnreadableConfig({
        ...base,
        launcherReplaced: () => true,
        activeRuns: () => [running("r3")],
      }),
    HandedOver,
  );
});

test("a tmux session of this clone holds the install still even when the config does not give the project name", () => {
  const calls: string[] = [];
  assert.throws(
    () =>
      updateForUnreadableConfig({
        message: "not JSON",
        installedVersion: "1.4.0",
        reexec: false,
        launcherReplaced: () => false,
        // What activeRuns finds without a project: the session, by where it was started.
        activeRuns: () => [{ runId: "r0", state: "running", session: "sandcastle-shop" }],
        followLatestRelease: () => void calls.push("latest"),
        handOver: (): never => {
          throw new HandedOver();
        },
      }),
    (e: unknown) => e instanceof RetryableStartError && /r0 \(running\)/.test(e.message),
  );
  assert.deepEqual(calls, []);
});

test("the lock is passed on only to a launcher that knows how to take it", () => {
  const root = mkdtempSync(join(tmpdir(), "launcher-"));
  const pkg = (name: string, lockSource: string | null): string => {
    const dir = join(root, name);
    mkdirSync(join(dir, "bin"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "bin/sandcastle-loop"), "#!/bin/sh\n");
    if (lockSource !== null) writeFileSync(join(dir, "src/update-lock.mts"), lockSource);
    return join(dir, "bin/sandcastle-loop");
  };
  assert.equal(launcherAdoptsLock(pkg("new", "export function adoptDirLock() {}")), true);
  assert.equal(launcherAdoptsLock(pkg("h2", "export function acquireDirLock() {}")), false);
  assert.equal(launcherAdoptsLock(pkg("old", null)), false);
  assert.equal(launcherAdoptsLock(join(root, "missing/bin/sandcastle-loop")), false);
  // node_modules/.bin holds a symlink to the package's launcher.
  mkdirSync(join(root, ".bin"));
  symlinkSync(join(root, "new/bin/sandcastle-loop"), join(root, ".bin/sandcastle-loop"));
  assert.equal(launcherAdoptsLock(join(root, ".bin/sandcastle-loop")), true);
});

test("a dispatched start checks what the live runs work under the lock, before its run is marked starting", () => {
  const seen: string[][] = [];
  const refusal = new Error("theme-active");
  const refused = steps({
    activeRuns: () => [running("r4")],
    refuseActive: (active) => {
      seen.push(active.map((run) => run.runId));
      throw refusal;
    },
  });
  assert.throws(
    () => updateSharedClone(refused.steps),
    (e: unknown) => e === refusal,
  );
  assert.deepEqual(seen, [["r4"]]);
  assert.ok(!refused.calls.includes("mark"));
  assert.ok(!refused.calls.includes("pull"));
  // Without the check a start goes as before.
  const plain = steps({ activeRuns: () => [running("r4")] });
  updateSharedClone(plain.steps);
  assert.ok(plain.calls.includes("mark"));
});

test("a hand-over passes the held lock to a launcher that takes it, lets it go first for one that does not, and lets it go afterwards either way", () => {
  const lockDir = (): string => join(mkdtempSync(join(tmpdir(), "hand-over-")), "lock");

  const passed = acquireDirLock(lockDir());
  const seen = handOverWithLock(passed, true, (env) => ({ env, held: passed.held() }));
  assert.deepEqual(seen, { env: { [UPDATE_LOCK_ENV]: String(passed.generation) }, held: true });
  assert.equal(passed.held(), false);

  const older = acquireDirLock(lockDir());
  assert.deepEqual(
    handOverWithLock(older, false, (env) => ({ env, held: older.held() })),
    { env: {}, held: false },
  );

  // The copy threw (or ended) without letting go: the lock is free all the same.
  const failed = acquireDirLock(lockDir());
  assert.throws(
    () =>
      handOverWithLock(failed, true, () => {
        throw new Error("spawn failed");
      }),
    /spawn failed/,
  );
  assert.equal(failed.held(), false);

  // No lock held (a command that never took it): nothing to pass.
  assert.deepEqual(
    handOverWithLock(undefined, true, (env) => env),
    {},
  );
});
