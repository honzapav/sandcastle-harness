import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CleanupBusyError, LivenessUnknownError, RunAliveError } from "../cleanup.mts";
import { ConfigError } from "../config.mts";
import { SessionRunningError, StartError } from "../launch.mts";
import { RunIdError } from "../run-id.mts";
import { RunPortsError } from "../run-ports.mts";
import { RetryableStartError } from "../start-update.mts";
import { LockTimeoutError } from "../update-lock.mts";
import {
  CommandError,
  DISPATCHER_COMMANDS_SINCE,
  describeError,
  errorReply,
  handOverEnded,
  handOverExit,
  handOverRefusal,
  handOverReply,
  harnessTooOld,
  launcherKnowsCommands,
} from "./json.mts";

const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(new URL(`../../fixtures/contract/${name}.json`, import.meta.url), "utf8"),
  );

test("a refusal the caller should repeat: exit 75 and the reason, as in the contract", () => {
  const refusal = new RetryableStartError(
    "Run r27 is already being started by process 48100; wait for that start to end.",
    "run-starting",
  );
  const described = describeError(refusal);
  assert.equal(described.exitCode, 75);
  assert.deepEqual(errorReply(described), fixture("error"));
});

test("every error has a reason and an exit code: 75 to repeat, 2 for the arguments, 1 otherwise", () => {
  const of = (e: unknown) => {
    const d = describeError(e);
    return [d.reason, d.exitCode, d.retryable];
  };
  assert.deepEqual(of(new RetryableStartError("x")), ["refused", 75, true]);
  assert.deepEqual(of(new RetryableStartError("x", "shared-stack")), ["shared-stack", 75, true]);
  assert.deepEqual(of(new LockTimeoutError("x")), ["lock-timeout", 75, true]);
  assert.deepEqual(of(new CleanupBusyError("x")), ["cleanup-busy", 75, true]);
  assert.deepEqual(of(new RunAliveError("x")), ["run-alive", 75, true]);
  assert.deepEqual(of(new LivenessUnknownError("x")), ["liveness-unknown", 75, true]);
  assert.deepEqual(of(new RunPortsError("x")), ["ports", 75, true]);
  assert.deepEqual(of(new CommandError("github-unreadable", "x", { retryable: true })), [
    "github-unreadable",
    75,
    true,
  ]);
  assert.deepEqual(of(new CommandError("usage", "x", { exitCode: 2 })), ["usage", 2, false]);
  assert.deepEqual(of(new RunIdError("x")), ["usage", 2, false]);
  assert.deepEqual(of(new ConfigError("x")), ["config", 1, false]);
  assert.deepEqual(of(new StartError("x")), ["start-failed", 1, false]);
  assert.deepEqual(of(new SessionRunningError("x")), ["run-exists", 1, false]);
  assert.deepEqual(of(new Error("boom")), ["internal", 1, false]);
  assert.equal(describeError(new Error("boom")).message, "boom");
});

test("a hand-over of a JSON command goes only to a launcher that knows the commands", () => {
  const dir = mkdtempSync(join(tmpdir(), "json-launcher-"));
  const launcher = (name: string, commands: boolean): string => {
    const root = join(dir, name);
    mkdirSync(join(root, "bin"), { recursive: true });
    mkdirSync(join(root, "src", "commands"), { recursive: true });
    writeFileSync(join(root, "bin", "sandcastle-loop"), "#!/bin/sh\n");
    if (commands) writeFileSync(join(root, "src", "commands", "run.mts"), "export {};\n");
    return join(root, "bin", "sandcastle-loop");
  };
  assert.equal(launcherKnowsCommands(launcher("new", true)), true);
  assert.equal(launcherKnowsCommands(launcher("old", false)), false);
  assert.equal(launcherKnowsCommands(join(dir, "missing", "bin", "sandcastle-loop")), false);
  const old = harnessTooOld("0.33.3");
  assert.deepEqual([old.reason, old.exitCode, old.retryable], ["harness-too-old", 1, false]);
  assert.match(old.message, /0\.33\.3.*0\.34\.0/);
  assert.equal(DISPATCHER_COMMANDS_SINCE, "0.34.0");
});

test("a handed-over launcher that a signal ended is an error with a reply of its own", () => {
  const ended = handOverEnded("SIGKILL");
  assert.deepEqual([ended.reason, ended.exitCode], ["handover-failed", 1]);
  assert.match(ended.message, /SIGKILL/);
});

test("what a hand-over comes to: refused before it for a launcher without the commands, an error after it for one a signal ended", () => {
  const dir = mkdtempSync(join(tmpdir(), "json-handover-"));
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "0.33.3" }));
  const old = join(dir, "bin", "sandcastle-loop");
  writeFileSync(old, "#!/bin/sh\n");
  assert.equal(handOverRefusal(false, old), undefined);
  const refusal = handOverRefusal(true, old) as CommandError;
  assert.equal(refusal.reason, "harness-too-old");
  assert.match(refusal.message, /v0\.33\.3/);
  assert.match(refusal.message, /bootstrap\.sh check/);
  assert.equal(handOverExit(true, { status: 3, signal: null }), 3);
  assert.equal(handOverExit(false, { status: null, signal: "SIGKILL" }), 1);
  // It answered before the signal: the answer stands, no second object.
  assert.equal(handOverExit(true, { status: null, signal: "SIGKILL", replied: true }), 1);
  assert.throws(
    () => handOverExit(true, { status: null, signal: "SIGKILL" }),
    (e: unknown) => e instanceof CommandError && e.reason === "handover-failed",
  );
});

test("the reply of a launcher a call was handed over to: passed on whole, or a JSON error when it was cut off", () => {
  const reply = Buffer.from('{"schema":1}\n');
  assert.equal(handOverReply({ stdout: reply }), reply);
  assert.equal(handOverReply({ stdout: null }).length, 0);
  // Over the buffer: what came is cut off and is not passed on.
  const cut = Object.assign(new Error("spawnSync ENOBUFS"), { code: "ENOBUFS" });
  assert.throws(
    () => handOverReply({ stdout: reply, error: cut }),
    (e: unknown) => e instanceof CommandError && e.reason === "handover-failed",
  );
});
