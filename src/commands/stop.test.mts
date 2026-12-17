import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CleanupBusyError, type CleanupResult, type Liveness, RunAliveError } from "../cleanup.mts";
import type { RunStatus, WipResult } from "../run-result.mts";
import { CommandError } from "./json.mts";
import { type StopDeps, type StopReply, stopExitCode, stopRun } from "./stop.mts";

const fixture = <T extends object>(name: string): T =>
  JSON.parse(
    readFileSync(new URL(`../../fixtures/contract/${name}.json`, import.meta.url), "utf8"),
  );

const STOP = fixture<StopReply>("stop");
const { cleanup: CLEANED, ...STOPPED } = STOP;

function livenessOf(session: boolean, supervisor: boolean): Liveness {
  if (session) return { state: "alive", reason: "tmux session" };
  if (supervisor) return { state: "alive", reason: "supervisor process 48211" };
  return { state: "dead" };
}

/** A run with a session and a supervisor that ends `endsAfter` polls after the session is killed. */
function fakeRun(over: Partial<StopDeps> & { endsAfter?: number } = {}) {
  const log: string[] = [];
  let session = true;
  let supervisor = true;
  let polls = 0;
  let clock = 0;
  const endsAfter = over.endsAfter ?? 2;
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
      polls += session ? 0 : 1;
      supervisor &&= session || polls <= endsAfter;
      return livenessOf(session, supervisor);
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
  assert.deepEqual(log, ["request", "kill", "status", "cleanup"]);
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

// The unfinished work: `stop` itself pushes what the supervisor did not, and
// a run whose work is not on origin keeps its folder.

const NOT_PUSHED: WipResult = {
  pushed: false,
  commit: null,
  ref: null,
  reason: "the worktree of backlog/issue-14 holds a git dir of its own (sub/.git)",
  leftOut: false,
};
const PUSHED: WipResult = {
  pushed: true,
  commit: "3f9c2b7d1e4a5f60718293a4b5c6d7e8f9012345",
  ref: "sandcastle-wip/r27/1/backlog/issue-14",
  reason: null,
  leftOut: false,
};

/** A run that is over, with `wip` on its record; `attempt` is what stop's own push gives. */
function overRun(wip: WipResult | null, attempt: WipResult, over: Partial<RunStatus> = {}) {
  const calls: string[] = [];
  const kept: (string | undefined)[] = [];
  const recorded: WipResult[] = [];
  const { deps, end } = fakeRun({
    status: () => ({ ...(STOPPED as RunStatus), wip, ...over }),
    pushWip: async (status) => {
      calls.push(`push ${status.branch}`);
      return attempt;
    },
    recordWip: (result) => recorded.push(result),
    cleanup: async (keepRunDir) => {
      calls.push("cleanup");
      kept.push(keepRunDir);
      return {
        runId: "r27",
        removed: [],
        left: keepRunDir
          ? [
              `dir .sandcastle/runs/r27: kept, the run's unfinished work was not pushed (${keepRunDir})`,
            ]
          : [],
        skipped: [],
      };
    },
  });
  end();
  return { deps, calls, kept, recorded };
}

test("work the supervisor could not push is tried again by stop; still not pushed, the run's folder stays and the exit code is 3", async () => {
  const run = overRun(NOT_PUSHED, NOT_PUSHED);
  const reply = await stopRun(run.deps);
  assert.deepEqual(run.calls, ["push backlog/issue-14", "cleanup"]);
  assert.deepEqual(run.kept, [NOT_PUSHED.reason]);
  assert.deepEqual(reply, fixture<StopReply>("stop-kept"));
  assert.equal(stopExitCode(reply), 3);
  assert.deepEqual(run.recorded, [NOT_PUSHED]);
});

test("a later stop that gets the work to origin cleans the folder, and the reply says where the work is", async () => {
  const run = overRun(NOT_PUSHED, PUSHED);
  const reply = await stopRun(run.deps);
  assert.deepEqual(run.kept, [undefined]);
  assert.deepEqual(reply.wip, PUSHED);
  assert.deepEqual(reply.cleanup.left, []);
  assert.equal(stopExitCode(reply), 0);
  assert.deepEqual(run.recorded, [PUSHED]);
});

test("a run whose supervisor died gets the push from stop itself; work that is on origin is not pushed again", async () => {
  const dead = overRun(null, PUSHED, { state: "failed", outcome: "failed" });
  assert.deepEqual((await stopRun(dead.deps)).wip, PUSHED);
  assert.deepEqual(dead.calls, ["push backlog/issue-14", "cleanup"]);
  const done = overRun(PUSHED, NOT_PUSHED);
  assert.deepEqual((await stopRun(done.deps)).wip, PUSHED);
  assert.deepEqual(done.calls, ["cleanup"]);
  // Nothing is on record to push for a run nobody knows.
  const unknown = overRun(null, NOT_PUSHED, { state: "unknown", branch: null });
  assert.equal((await stopRun(unknown.deps)).wip, null);
  assert.deepEqual(unknown.calls, ["cleanup"]);
  assert.deepEqual(unknown.kept, [undefined]);
});

test("work pushed with something left out keeps the run's folder: what was left out is only there", async () => {
  const partly: WipResult = {
    ...PUSHED,
    reason: "left out, as submodule paths of the branch: sub",
    leftOut: true,
  };
  const run = overRun(partly, NOT_PUSHED);
  const reply = await stopRun(run.deps);
  assert.deepEqual(run.calls, ["cleanup"]);
  assert.deepEqual(run.kept, [partly.reason]);
  assert.equal(stopExitCode(reply), 3);
});

test("a push by stop that throws is a push that did not happen", async () => {
  const run = overRun(null, PUSHED);
  run.deps.pushWip = async () => {
    throw new Error("gh is not logged in");
  };
  const wip = (await stopRun(run.deps)).wip as WipResult;
  assert.equal(wip.pushed, false);
  assert.match(String(wip.reason), /gh is not logged in/);
  assert.match(String(run.kept[0]), /gh is not logged in/);
});
