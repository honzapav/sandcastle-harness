import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CleanupBusyError, type CleanupResult, RunAliveError } from "../cleanup.mts";
import type { RunStatus } from "../run-result.mts";
import { CommandError } from "./json.mts";
import { type StopDeps, type StopReply, stopExitCode, stopRun } from "./stop.mts";

const fixture = <T extends object>(name: string): T =>
  JSON.parse(
    readFileSync(new URL(`../../fixtures/contract/${name}.json`, import.meta.url), "utf8"),
  );

const STOP = fixture<StopReply>("stop");
const { cleanup: CLEANED, ...STOPPED } = STOP;

/** A run with a session and a supervisor that ends `endsAfter` polls after the session is killed. */
function fakeRun(over: Partial<StopDeps> & { endsAfter?: number } = {}) {
  const log: string[] = [];
  let session = true;
  let supervisor = true;
  let polls = 0;
  let clock = 0;
  const deps: StopDeps = {
    runId: "r27",
    sessionAlive: () => session,
    requestStop: () => log.push("request"),
    killSession: () => {
      log.push("kill");
      session = false;
      return true;
    },
    liveness: () => {
      if (!session && supervisor && ++polls > (over.endsAfter ?? 2)) supervisor = false;
      return session
        ? { state: "alive", reason: "tmux session" }
        : supervisor
          ? { state: "alive", reason: "supervisor process 48211" }
          : { state: "dead" };
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    timeoutMs: 60_000,
    cleanup: async (): Promise<CleanupResult> => {
      log.push("cleanup");
      return { runId: "r27", removed: CLEANED.removed, left: [], skipped: [] };
    },
    status: () => {
      log.push("status");
      return STOPPED as RunStatus;
    },
    ...over,
  };
  const end = (): void => {
    session = false;
    supervisor = false;
  };
  return { deps, log, end };
}

test("stop: asks for the work, ends the session, waits for the supervisor, cleans up; the reply is the contract's", async () => {
  const { deps, log } = fakeRun();
  assert.deepEqual(await stopRun(deps), STOP);
  // The request is on disk before the signal reaches the supervisor.
  assert.deepEqual(log, ["request", "kill", "cleanup", "status"]);
  assert.equal(STOP.outcome, "stopped");
  assert.equal(STOP.branch, "backlog/issue-14");
  assert.equal(STOP.wip?.pushed, true);
});

test("stop on a run that already ended, and a second stop: no signal, a cleanup that finds nothing, the same status", async () => {
  const { deps, log, end } = fakeRun({
    cleanup: async () => ({ runId: "r27", removed: [], left: [], skipped: [] }),
  });
  end();
  const first = await stopRun(deps);
  const second = await stopRun(deps);
  assert.deepEqual(first, second);
  assert.deepEqual(first, {
    ...STOPPED,
    cleanup: { removed: [], left: [], skipped: [], dockerUnavailable: false },
  });
  assert.ok(!log.includes("kill") && !log.includes("request"));
});

test("a session that ended between the look and the kill is a stopped run, not an error", async () => {
  let session = true;
  const { deps } = fakeRun({
    sessionAlive: () => session,
    killSession: () => {
      session = false;
      return false;
    },
    liveness: () => ({ state: "dead" }),
  });
  assert.equal((await stopRun(deps)).state, "stopped");
});

test("a session that cannot be ended is an error, and nothing is cleaned", async () => {
  const { deps, log } = fakeRun({ killSession: () => false });
  await assert.rejects(
    stopRun(deps),
    (e: unknown) => e instanceof CommandError && e.reason === "stop-failed" && e.exitCode === 1,
  );
  assert.ok(!log.includes("cleanup"));
});

test("a run that is still being started is not stopped: repeat later", async () => {
  const { deps, log } = fakeRun({
    sessionAlive: () => false,
    liveness: () => ({ state: "alive", reason: "starting, launcher process 48100 has begun" }),
  });
  await assert.rejects(
    stopRun(deps),
    (e: unknown) => e instanceof CommandError && e.reason === "run-starting" && e.exitCode === 75,
  );
  assert.deepEqual(log, []);
});

test("a supervisor that does not end in time: repeat later, nothing cleaned under it", async () => {
  const { deps, log } = fakeRun({ endsAfter: Number.POSITIVE_INFINITY, timeoutMs: 5_000 });
  await assert.rejects(
    stopRun(deps),
    (e: unknown) => e instanceof CommandError && e.reason === "stop-timeout" && e.exitCode === 75,
  );
  assert.ok(!log.includes("cleanup"));
});

test("a cleanup that is refused is passed on as it is: busy and alive are both to repeat", async () => {
  for (const refusal of [new CleanupBusyError("busy"), new RunAliveError("alive")]) {
    const { deps } = fakeRun({
      cleanup: async () => {
        throw refusal;
      },
    });
    await assert.rejects(stopRun(deps), (e: unknown) => e === refusal);
  }
});

test("what the cleanup left is in the reply, the run is stopped all the same, and the exit code is the cleanup's 3", async () => {
  const left = {
    runId: "r27",
    removed: ["ports from 21022"],
    left: ["docker: Cannot connect to the Docker daemon at unix:///var/run/docker.sock"],
    skipped: [],
  };
  const { deps } = fakeRun({ cleanup: async () => left });
  const reply = await stopRun(deps);
  assert.deepEqual(reply, fixture<StopReply>("stop-left"));
  assert.equal(reply.state, "stopped");
  assert.equal(reply.cleanup.dockerUnavailable, true);
  assert.equal(stopExitCode(reply), 3);
  assert.equal(stopExitCode(STOP), 0);
  // Left for another reason: docker was reachable.
  const other = await stopRun(
    fakeRun({ cleanup: async () => ({ ...left, left: ["hostPostStop: exit 1"] }) }).deps,
  );
  assert.equal(other.cleanup.dockerUnavailable, false);
  assert.equal(stopExitCode(other), 3);
});

test("when it cannot be told whether the run goes on, nothing is signalled or cleaned: repeat later", async () => {
  const { deps, log } = fakeRun({
    sessionAlive: () => false,
    liveness: () => ({ state: "unknown", reason: "tmux could not be asked" }),
  });
  await assert.rejects(
    stopRun(deps),
    (e: unknown) =>
      e instanceof CommandError && e.reason === "liveness-unknown" && e.exitCode === 75,
  );
  assert.deepEqual(log, []);
});
