import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeConfig } from "./config.mts";
import {
  loopCommand,
  needsRunPorts,
  runStart,
  type StartSteps,
  startedLines,
  stopRunVars,
} from "./launch.mts";
import { runPaths } from "./run-dir.mts";
import { runEnv } from "./run-ports.mts";

const config = normalizeConfig({
  project: "shop",
  keychain: { claudeToken: "c.default", githubToken: "g.token" },
});

function command(runId: string, runVars: Record<string, string>, theme?: string): string {
  return loopCommand({
    config,
    theme,
    claudeService: "c.default",
    accounts: [],
    runVars,
    logPath: `${runPaths("shop", runId).logs}/loop.log`,
    path: "/usr/bin:/bin",
    bin: "/opt/harness/bin/sandcastle-loop",
    keepAwake: { setup: [], prefix: "" },
  });
}

test("the session command of a start without a run id is the one it always was: no run variables, the shared log", () => {
  const lines = command("r0", {}).split("\n");
  assert.equal(lines[0], "export PATH='/usr/bin:/bin'");
  assert.ok(
    lines.includes(
      "unset SANDCASTLE_RUN_ID SANDCASTLE_DB_NAME SANDCASTLE_DB_PORT SANDCASTLE_PORT_BASE",
    ),
  );
  assert.ok(!lines.some((line) => /^export SANDCASTLE_(RUN_ID|DB_|PORT_)/.test(line)));
  assert.equal(
    lines.at(-1),
    " '/opt/harness/bin/sandcastle-loop' supervise 2>&1 | tee -a .sandcastle/logs/loop.log",
  );
  // Which branch the loop works on stays what the launcher's environment says.
  assert.ok(!lines.some((line) => line.includes("SANDCASTLE_BRANCH")));
});

test("the session command of a run on a theme pins the supervisor to the theme's branch", () => {
  const vars = runEnv("shop", "r7", { dbPort: 21022, portBase: 21023 });
  const lines = command("r7", vars, "sandcastle/issue-14").split("\n");
  assert.ok(lines.includes("export SANDCASTLE_BRANCH='sandcastle/issue-14'"));
  assert.throws(() => command("r7", vars, "sandcastle/issue-14'; rm -rf ~; '"), /theme/);
});

test("the session command of a numbered run carries its id and ports and writes its own log", () => {
  const vars = runEnv("shop", "r7", { dbPort: 21022, portBase: 21023 });
  const lines = command("r7", vars).split("\n");
  for (const line of [
    "export SANDCASTLE_RUN_ID='r7'",
    "export SANDCASTLE_DB_NAME='shop-r7'",
    "export SANDCASTLE_DB_PORT='21022'",
    "export SANDCASTLE_PORT_BASE='21023'",
  ])
    assert.ok(lines.includes(line), line);
  assert.ok(!lines.some((line) => line.startsWith("unset ")));
  assert.match(String(lines.at(-1)), /tee -a \.sandcastle\/logs\/runs\/r7\/loop\.log$/);
});

test("what a start prints names the run in the commands to watch and stop it, and nothing extra for r0", () => {
  const said = (runId: string): string[] =>
    startedLines({
      runId,
      session: runPaths("shop", runId).tmux,
      branch: "sandcastle/2026-12-16",
      where: "in Docker image sandcastle:shop",
      profile: undefined,
      claudeService: "c.default",
      logPath: `${runPaths("shop", runId).logs}/loop.log`,
    });
  assert.deepEqual(said("r0"), [
    "Loop running in tmux session sandcastle-shop (socket sandcastle-shop), branch sandcastle/2026-12-16, agent in Docker image sandcastle:shop, Claude token default (c.default). Log: .sandcastle/logs/loop.log",
    "Watch: ./.sandcastle/node_modules/.bin/sandcastle-loop watch   (detach Ctrl-b d)",
    "Stop:  ./.sandcastle/node_modules/.bin/sandcastle-loop stop",
  ]);
  const r7 = said("r7");
  assert.match(
    r7[0] as string,
    /session sandcastle-shop-r7 .*Log: \.sandcastle\/logs\/runs\/r7\/loop\.log$/,
  );
  assert.match(r7[1] as string, /sandcastle-loop watch --run-id r7 {3}\(detach/);
  assert.match(r7[2] as string, /sandcastle-loop stop --run-id r7$/);
});

test("ports are reserved for every numbered run, and for r0 only in a repo with perRunDatabase", () => {
  assert.equal(needsRunPorts("r0", { perRunDatabase: false }), false);
  assert.equal(needsRunPorts("r0", { perRunDatabase: true }), true);
  assert.equal(needsRunPorts("r7", { perRunDatabase: false }), true);
  assert.equal(needsRunPorts("r7", { perRunDatabase: true }), true);
});

function startSteps(over: Partial<StartSteps> = {}): { steps: StartSteps; calls: string[] } {
  const calls: string[] = [];
  const steps: StartSteps = {
    session: "sandcastle-shop-r7",
    preflight: () => {
      calls.push("preflight");
      return "c.default";
    },
    sessionAlive: () => false,
    settleLastPostStop: async () => void calls.push("last hostPostStop"),
    prepare: () => void calls.push("prepare"),
    reserve: async () => {
      calls.push("reserve");
      return { SANDCASTLE_RUN_ID: "r7" };
    },
    hostPreStart: async (vars) => void calls.push(`hostPreStart ${vars.SANDCASTLE_RUN_ID}`),
    openSession: (service, vars) => void calls.push(`session ${service} ${vars.SANDCASTLE_RUN_ID}`),
    report: () => void calls.push("report"),
    unmark: () => void calls.push("unmark"),
    ...over,
  };
  return { steps, calls };
}

test("a start reserves its ports before hostPreStart and stays marked as starting until its session is up", async () => {
  const { steps, calls } = startSteps();
  await runStart(steps);
  assert.deepEqual(calls, [
    "preflight",
    "last hostPostStop",
    "prepare",
    "reserve",
    "hostPreStart r7",
    "session c.default r7",
    "unmark",
    "report",
  ]);
});

test("a start that fails on the way is not left marked as starting", async () => {
  const failing = startSteps({
    hostPreStart: async () => {
      throw new Error("compose up failed");
    },
  });
  await assert.rejects(runStart(failing.steps), /compose up failed/);
  assert.deepEqual(failing.calls, [
    "preflight",
    "last hostPostStop",
    "prepare",
    "reserve",
    "unmark",
  ]);

  const refused = startSteps({
    preflight: () => {
      throw new Error("refused under the lock");
    },
  });
  await assert.rejects(runStart(refused.steps), /refused under the lock/);
  assert.deepEqual(refused.calls, ["unmark"]);
});

test("a run that already has a session is not started again and nothing of it is touched", async () => {
  const { steps, calls } = startSteps({ sessionAlive: () => true });
  await assert.rejects(runStart(steps), /Session sandcastle-shop-r7 is already running/);
  assert.deepEqual(calls, ["preflight", "unmark"]);
});

test("stop finds the ports of its run: none needed, reserved, or not on record", () => {
  const ports = { dbPort: 21022, portBase: 21023 };
  // r0 of a repo without perRunDatabase: hostPostStop gets no run variables, as always.
  assert.deepEqual(
    stopRunVars({ project: "shop", runId: "r0", perRunDatabase: false, reserved: () => ports }),
    {},
  );
  assert.deepEqual(
    stopRunVars({ project: "shop", runId: "r7", perRunDatabase: false, reserved: () => ports }),
    runEnv("shop", "r7", ports),
  );
  assert.equal(
    stopRunVars({ project: "shop", runId: "r7", perRunDatabase: true, reserved: () => undefined }),
    undefined,
  );
});
