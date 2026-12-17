import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  captureCommand,
  claimHostPostStop,
  createAnonymousDockerConfig,
  dockerBuildArgs,
  dockerBuildEnv,
  HOST_POST_STOP_CLAIM_PATH,
  hostCommandFailure,
  hostCommandTimeout,
  hostPostStopState,
  hostPreStartFailure,
  hostPreStartTimeout,
  imageBuildReason,
  parseClaudeCodeVersion,
  parseImageCreated,
  resetHostPostStopClaim,
  runHostCommands,
  runHostPostStop,
  runHostPreStartCommands,
  tailLines,
  waitForHostPostStop,
} from "./host.mts";
import { processStartedAt } from "./update-lock.mts";

test("docker build args carry the tag, the uid/gid build args, the dockerfile and the context", () => {
  assert.deepEqual(
    dockerBuildArgs({
      image: "sandcastle:portuni",
      dockerfile: ".sandcastle/Dockerfile",
      context: ".sandcastle",
      uid: 501,
      gid: 20,
    }),
    [
      "build",
      "-t",
      "sandcastle:portuni",
      "--build-arg",
      "AGENT_UID=501",
      "--build-arg",
      "AGENT_GID=20",
      "-f",
      resolve(".sandcastle/Dockerfile"),
      resolve(".sandcastle"),
    ],
  );
});

test("docker build args omit the uid/gid flags where the platform has none", () => {
  assert.deepEqual(dockerBuildArgs({ image: "img", dockerfile: "D", context: "." }), [
    "build",
    "-t",
    "img",
    "-f",
    resolve("D"),
    resolve("."),
  ]);
});

test("the build environment points DOCKER_CONFIG at the given directory and keeps the rest", () => {
  const env = dockerBuildEnv({ PATH: "/usr/bin", DOCKER_CONFIG: "/home/me/.docker" }, "/tmp/anon");
  assert.equal(env.DOCKER_CONFIG, "/tmp/anon");
  assert.equal(env.PATH, "/usr/bin");
});

test("the build environment carries the active context's daemon as DOCKER_HOST", () => {
  const env = dockerBuildEnv(
    { PATH: "/usr/bin" },
    "/tmp/anon",
    "unix:///Users/me/.docker/run/docker.sock",
  );
  assert.equal(env.DOCKER_HOST, "unix:///Users/me/.docker/run/docker.sock");
});

test("an explicit DOCKER_HOST wins over the context, and no context sets none", () => {
  assert.equal(
    dockerBuildEnv({ DOCKER_HOST: "tcp://build:2375" }, "/tmp/anon", "unix:///x.sock").DOCKER_HOST,
    "tcp://build:2375",
  );
  assert.equal("DOCKER_HOST" in dockerBuildEnv({}, "/tmp/anon", undefined), false);
});

test("the anonymous docker config has no credential helper", () => {
  const dir = createAnonymousDockerConfig(mkdtempSync(join(tmpdir(), "user-docker-")));
  // No credsStore/credHelpers key: docker then never asks the Keychain.
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")), { auths: {} });
  assert.equal(existsSync(join(dir, "cli-plugins")), false);
});

test("the anonymous docker config links the user's CLI plugins", () => {
  const user = mkdtempSync(join(tmpdir(), "user-docker-"));
  mkdirSync(join(user, "cli-plugins"));
  const dir = createAnonymousDockerConfig(user);
  assert.equal(readlinkSync(join(dir, "cli-plugins")), join(user, "cli-plugins"));
});

test("tailLines keeps the last lines and drops the trailing blank ones", () => {
  assert.deepEqual(tailLines("a\nb\nc\n\n", 2), ["b", "c"]);
  assert.deepEqual(tailLines("only\n", 5), ["only"]);
  assert.deepEqual(tailLines("", 5), []);
});

test("a failed hostPreStart command reports the exit code and the tail of its output", () => {
  const message = hostPreStartFailure(
    "supabase start",
    1,
    "starting...\nfailed to connect to docker\n",
    10,
  );
  assert.match(message, /hostPreStart command failed \(exit 1\): supabase start/);
  assert.match(message, /\| failed to connect to docker/);
});

test("a killed hostPreStart command says so, and silence says where the output went", () => {
  const message = hostPreStartFailure("supabase db reset >/dev/null", null, "");
  assert.match(message, /killed by a signal/);
  assert.match(message, /no output/);
});

test("captureCommand keeps the tail of an output far beyond spawnSync's 1 MiB pipe limit", async () => {
  // 2 MiB of noise, then a marker line, then exit 3: the command must not
  // be killed by ENOBUFS and the marker must be in what is kept.
  const result = await captureCommand(
    "yes 0123456789 | head -c 2097152; echo; echo 'boom at the end' >&2; exit 3",
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 3);
  assert.ok(result.output.length <= 64 * 1024);
  assert.match(result.output, /boom at the end\n$/);
});

test("captureCommand reports a clean exit and an empty output", async () => {
  const result = await captureCommand("true");
  assert.equal(result.status, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.output, "");
});

test("captureCommand runs the command with the given environment", async () => {
  const result = await captureCommand('printf %s "$DOCKER_CONFIG"', {
    env: { ...process.env, DOCKER_CONFIG: "/tmp/anon" },
  });
  assert.equal(result.output, "/tmp/anon");
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a timed-out command is killed together with everything it started", async () => {
  // The grandchild ignores SIGTERM, like a process stuck in a syscall that
  // only SIGKILL ends; its pid is printed before the wait.
  const result = await captureCommand("sh -c 'trap \"\" TERM; echo $$; sleep 30' & wait", {
    timeoutMs: 300,
    killGraceMs: 200,
  });
  assert.equal(result.timedOut, true);
  const pid = Number(result.output.trim());
  assert.ok(pid > 0);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(pid), false);
});

// "finish" owns its signals like the supervisor at its loop end: on the
// signal it waits for the running command and prints what it returned.
// "launcher" is `start`: no handlers, the command's take the signal.
const SIGNAL_OWNER_SCRIPT = `
import { captureCommand } from ${JSON.stringify(pathToFileURL(resolve("src/host.mts")).href)};
const stopOnSignal = process.argv[2] === "launcher" ? undefined : false;
const running = captureCommand("sleep 2; echo FINISHED", { timeoutMs: 10000, stopOnSignal });
const waitForIt = async () => {
  const result = await running;
  console.log("awaited", result.status, result.output.trim());
  process.exit(0);
};
// The launcher has no handlers of its own; the command's decide.
if (stopOnSignal === false) {
  process.once("SIGINT", waitForIt);
  process.once("SIGTERM", waitForIt);
} else running.then(waitForIt);
console.log("ready");
`;

function signalDuringCommand(
  mode: "finish" | "launcher",
  signal: NodeJS.Signals,
): Promise<{ code: number | null; signal: string | null; stdout: string }> {
  const dir = mkdtempSync(join(tmpdir(), "sandcastle-signal-owner-"));
  const script = join(dir, "owner.mts");
  writeFileSync(script, SIGNAL_OWNER_SCRIPT);
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [script, mode], { stdio: ["ignore", "pipe", "inherit"] });
    let stdout = "";
    const guard = setTimeout(() => child.kill("SIGKILL"), 15_000);
    // The command is running a moment after the owner says so, and runs
    // two seconds: the signal lands well inside it.
    child.stdout.once("data", () => setTimeout(() => child.kill(signal), 150));
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.once("exit", (code, exitSignal) => {
      clearTimeout(guard);
      resolveRun({ code, signal: exitSignal, stdout });
    });
  });
}

test("a signal during a command the caller waits for lets it finish; the launcher's kills it", async () => {
  const rows: {
    mode: "finish" | "launcher";
    signal: NodeJS.Signals;
    expected: { code: number | null; signal: string | null; stdout: string };
  }[] = [
    {
      mode: "finish",
      signal: "SIGTERM",
      expected: { code: 0, signal: null, stdout: "ready\nawaited 0 FINISHED\n" },
    },
    {
      mode: "finish",
      signal: "SIGINT",
      expected: { code: 0, signal: null, stdout: "ready\nawaited 0 FINISHED\n" },
    },
    // The launcher's default: group killed, the process dies of the signal.
    {
      mode: "launcher",
      signal: "SIGTERM",
      expected: { code: null, signal: "SIGTERM", stdout: "ready\n" },
    },
    {
      mode: "launcher",
      signal: "SIGINT",
      expected: { code: null, signal: "SIGINT", stdout: "ready\n" },
    },
  ];
  for (const row of rows)
    assert.deepEqual(
      await signalDuringCommand(row.mode, row.signal),
      row.expected,
      `${row.mode} ${row.signal}`,
    );
});

test("a timed-out hostPreStart command names the timeout and the tail of its output", () => {
  const message = hostPreStartTimeout("npx supabase start", 600, "Pulling postgres...\n");
  assert.match(
    message,
    /did not finish in 600 s and was killed with everything it started: npx supabase start/,
  );
  assert.match(message, /\| Pulling postgres/);
});

const at = (iso: string) => new Date(iso);

test("a missing image is built", () => {
  assert.equal(
    imageBuildReason({ imageCreated: null, dockerfileModified: at("2026-09-01T10:00:00Z") }),
    "missing",
  );
});

test("a Dockerfile newer than the image triggers a rebuild", () => {
  assert.equal(
    imageBuildReason({
      imageCreated: at("2026-09-01T10:00:00Z"),
      dockerfileModified: at("2026-09-02T08:00:00Z"),
    }),
    "dockerfile-newer",
  );
});

test("an image newer than the Dockerfile, or as old, is kept", () => {
  assert.equal(
    imageBuildReason({
      imageCreated: at("2026-09-02T10:00:00Z"),
      dockerfileModified: at("2026-09-01T08:00:00Z"),
    }),
    null,
  );
  assert.equal(
    imageBuildReason({
      imageCreated: at("2026-09-02T10:00:00Z"),
      dockerfileModified: at("2026-09-02T10:00:00Z"),
    }),
    null,
  );
});

test("parses docker's creation timestamp with nanoseconds", () => {
  assert.equal(
    parseImageCreated("2026-09-03T18:39:12.123456789Z\n")?.toISOString(),
    "2026-09-03T18:39:12.123Z",
  );
  assert.equal(
    parseImageCreated("2026-09-03T18:39:12Z")?.toISOString(),
    "2026-09-03T18:39:12.000Z",
  );
  assert.equal(parseImageCreated(""), null);
  assert.equal(parseImageCreated("Error: No such image"), null);
});

test("an image with an older Claude Code than the latest is rebuilt; equal, newer or unknown versions are not", () => {
  const at = (iso: string) => new Date(iso);
  const base = {
    imageCreated: at("2026-09-02T10:00:00Z"),
    dockerfileModified: at("2026-09-01T08:00:00Z"),
  };
  assert.equal(
    imageBuildReason({ ...base, imageClaudeCode: "2.1.261", latestClaudeCode: "2.1.281" }),
    "claude-code-outdated",
  );
  assert.equal(
    imageBuildReason({ ...base, imageClaudeCode: "2.1.99", latestClaudeCode: "2.1.100" }),
    "claude-code-outdated",
  );
  assert.equal(
    imageBuildReason({ ...base, imageClaudeCode: "2.1.281", latestClaudeCode: "2.1.281" }),
    null,
  );
  assert.equal(
    imageBuildReason({ ...base, imageClaudeCode: "2.2.0", latestClaudeCode: "2.1.281" }),
    null,
  );
  assert.equal(
    imageBuildReason({ ...base, imageClaudeCode: null, latestClaudeCode: "2.1.281" }),
    null,
  );
  assert.equal(
    imageBuildReason({ ...base, imageClaudeCode: "2.1.261", latestClaudeCode: null }),
    null,
  );
});

test("Claude Code versions parse from claude --version and npm view output", () => {
  assert.equal(parseClaudeCodeVersion("2.1.281 (Claude Code)\n"), "2.1.281");
  assert.equal(parseClaudeCodeVersion("2.1.281\n"), "2.1.281");
  assert.equal(parseClaudeCodeVersion("command not found"), null);
});

test("a rebuild for an outdated Claude Code skips the layer cache", () => {
  assert.deepEqual(
    dockerBuildArgs({ image: "img", dockerfile: "D", context: ".", noCache: true }),
    ["build", "-t", "img", "--no-cache", "-f", resolve("D"), resolve(".")],
  );
});

test("hostPreStart commands run in order and the first failure stops the rest", async () => {
  const seen: string[] = [];
  const failure = await runHostPreStartCommands(["true", "echo boom; exit 4", "touch /never"], {
    timeoutSeconds: 5,
    log: (line) => seen.push(line),
  });
  assert.deepEqual(seen, ["hostPreStart: true", "hostPreStart: echo boom; exit 4"]);
  assert.match(failure ?? "", /failed \(exit 4\): echo boom; exit 4/);
});

test("hostPreStart reports a timeout and nothing when every command succeeds", async () => {
  const log = () => {};
  const timedOut = await runHostPreStartCommands(["sleep 5"], {
    timeoutSeconds: 0.2,
    killGraceMs: 100,
    log,
  });
  assert.match(timedOut ?? "", /did not finish in 0.2 s/);
  assert.equal(await runHostPreStartCommands(["true"], { timeoutSeconds: 5, log }), null);
});

test("hostPostStop messages name their phase, with the tail of the output", () => {
  const failed = hostCommandFailure("hostPostStop", "supabase stop", 1, "a\nb\nc\n", 2);
  assert.match(failed, /^hostPostStop command failed \(exit 1\): supabase stop/);
  assert.ok(failed.endsWith("last 2 line(s) of output:\n  | b\n  | c"));
  const timedOut = hostCommandTimeout("hostPostStop", "docker compose down", 600, "");
  assert.match(timedOut, /^hostPostStop command did not finish in 600 s/);
  assert.match(timedOut, /no output/);
});

test("hostPostStop commands run in order, the first failure stops the rest and is reported", async () => {
  const seen: string[] = [];
  const failure = await runHostCommands(
    "hostPostStop",
    ["true", "echo gone; exit 3", "touch /never"],
    {
      timeoutSeconds: 5,
      log: (line) => seen.push(line),
    },
  );
  assert.deepEqual(seen, ["hostPostStop: true", "hostPostStop: echo gone; exit 3"]);
  assert.match(failure ?? "", /^hostPostStop command failed \(exit 3\): echo gone; exit 3/);
  assert.match(failure ?? "", /\| gone/);
});

test("a hostPostStop command past its timeout is reported as killed; all good is null", async () => {
  const log = () => {};
  const timedOut = await runHostCommands("hostPostStop", ["sleep 5"], {
    timeoutSeconds: 0.2,
    killGraceMs: 100,
    log,
  });
  assert.match(timedOut ?? "", /^hostPostStop command did not finish in 0.2 s/);
  assert.equal(await runHostCommands("hostPostStop", ["true"], { timeoutSeconds: 5, log }), null);
});

test("the hostPostStop claim goes to the first caller only, until it is reset", () => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-claim-"));
  assert.equal(claimHostPostStop(root), true);
  assert.ok(existsSync(join(root, HOST_POST_STOP_CLAIM_PATH)));
  assert.equal(claimHostPostStop(root), false);
  resetHostPostStopClaim(root);
  assert.equal(claimHostPostStop(root), true);
  // Resetting a claim that was never made is fine.
  resetHostPostStopClaim(mkdtempSync(join(tmpdir(), "sandcastle-claim-")));
});

test("hostPostStop runs once per loop end, logs its commands and notifies a failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-poststop-"));
  const mark = join(root, "ran");
  const seen: string[] = [];
  const notified: string[] = [];
  const options = {
    repoRoot: root,
    timeoutSeconds: 5,
    log: (line: string) => seen.push(line),
    notify: async (event: string, message: string) => {
      notified.push(`${event}: ${message.split("\n")[0]}`);
    },
  };
  // Nothing configured: no claim, nothing run.
  assert.deepEqual(await runHostPostStop([], options), { ran: false, failure: null });
  assert.equal(existsSync(join(root, HOST_POST_STOP_CLAIM_PATH)), false);

  const first = await runHostPostStop([`echo one >> ${mark}`, "echo oops >&2; exit 2"], options);
  assert.equal(first.ran, true);
  assert.match(first.failure ?? "", /^hostPostStop command failed \(exit 2\)/);
  assert.equal(readFileSync(mark, "utf8"), "one\n");
  assert.deepEqual(seen.slice(0, 2), [
    `hostPostStop: echo one >> ${mark}`,
    "hostPostStop: echo oops >&2; exit 2",
  ]);
  assert.match(seen[2], /^hostPostStop command failed \(exit 2\)/);
  assert.ok(seen.some((line) => line.includes("| oops")));
  assert.deepEqual(notified, [
    "host-post-stop-failed: hostPostStop command failed (exit 2): echo oops >&2; exit 2",
  ]);

  // The other party of the same loop end finds the claim taken.
  const second = await runHostPostStop([`echo two >> ${mark}`], options);
  assert.deepEqual(second, { ran: false, failure: null });
  assert.equal(readFileSync(mark, "utf8"), "one\n");
  assert.equal(
    seen.at(-1),
    "hostPostStop: already started for this loop, waiting for it to finish.",
  );
  assert.equal(notified.length, 1);

  // A success notifies nothing.
  resetHostPostStopClaim(root);
  notified.length = 0;
  assert.deepEqual(await runHostPostStop([`echo two >> ${mark}`], options), {
    ran: true,
    failure: null,
  });
  assert.equal(readFileSync(mark, "utf8"), "one\ntwo\n");
  assert.deepEqual(notified, []);
});

test("a second hostPostStop caller returns only after the first caller's cleanup is over", async () => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-poststop-wait-"));
  const mark = join(root, "ran");
  const options = { repoRoot: root, timeoutSeconds: 5, log: () => {}, pollMs: 20 };
  // The supervisor's cleanup, still taking the stack down...
  const first = runHostPostStop([`sleep 0.5; echo down >> ${mark}`], options);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(hostPostStopState(root), "running");
  // ...and `stop`, which must not return before it ends (or a `start` after
  // it would bring up a stack the cleanup then takes down).
  const second = await runHostPostStop([`echo again >> ${mark}`], options);
  assert.deepEqual(second, { ran: false, failure: null });
  assert.equal(readFileSync(mark, "utf8"), "down\n");
  assert.equal(hostPostStopState(root), "done");
  assert.deepEqual(await first, { ran: true, failure: null });
});

test("a hostPostStop whose owner died is run again by the next caller", async () => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-poststop-dead-"));
  const mark = join(root, "ran");
  const claim = join(root, HOST_POST_STOP_CLAIM_PATH);
  mkdirSync(dirname(claim), { recursive: true });
  // A pid no process has: the owner is gone and its cleanup never finished.
  writeFileSync(claim, "running 2147483646\n");
  assert.equal(hostPostStopState(root), "abandoned");
  const result = await runHostPostStop([`echo down >> ${mark}`], {
    repoRoot: root,
    timeoutSeconds: 5,
    log: () => {},
    pollMs: 20,
  });
  assert.deepEqual(result, { ran: true, failure: null });
  assert.equal(readFileSync(mark, "utf8"), "down\n");
  assert.equal(hostPostStopState(root), "done");
});

test("waiting for hostPostStop gives up at its time limit and reports it still running", async () => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-poststop-limit-"));
  assert.equal(hostPostStopState(root), "none");
  assert.equal(await waitForHostPostStop({ repoRoot: root, timeoutMs: 50 }), "none");
  // This process owns the claim, so it stays running for the whole wait.
  assert.equal(claimHostPostStop(root), true);
  assert.equal(await waitForHostPostStop({ repoRoot: root, timeoutMs: 60, pollMs: 20 }), "running");
});

test("a numbered run's claim does not bring back a run directory that was removed", async () => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-claim-"));
  const claimPath = ".sandcastle/runs/r7/host-post-stop.claim";
  // The directory is gone (the run was cleaned up): nobody gets the claim.
  assert.equal(claimHostPostStop(root, claimPath), false);
  assert.equal(existsSync(join(root, ".sandcastle/runs/r7")), false);
  const gone = await runHostPostStop(["true"], {
    repoRoot: root,
    claimPath,
    timeoutSeconds: 10,
    log: () => {},
  });
  assert.deepEqual(gone, { ran: false, failure: null });
  assert.equal(existsSync(join(root, ".sandcastle/runs")), false);

  // Removed while the commands ran: marking it done does not recreate it.
  mkdirSync(join(root, ".sandcastle/runs/r7"), { recursive: true });
  const during = await runHostPostStop([`rm -rf '${join(root, ".sandcastle/runs/r7")}'`], {
    repoRoot: root,
    claimPath,
    timeoutSeconds: 10,
    log: () => {},
  });
  assert.equal(during.ran, true);
  assert.equal(existsSync(join(root, ".sandcastle/runs/r7")), false);

  // Run r0's claim lives in the logs directory, which a first start creates.
  assert.equal(claimHostPostStop(root), true);
});

test("a failed hostPostStop leaves a claim that says so, and a caller that asks for it runs the commands again", async () => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-poststop-failed-"));
  const mark = join(root, "ran");
  const options = { repoRoot: root, timeoutSeconds: 5, log: () => {} };
  const first = await runHostPostStop([`echo try >> ${mark}; exit 1`], options);
  assert.match(first.failure ?? "", /exit 1/);
  assert.match(readFileSync(join(root, HOST_POST_STOP_CLAIM_PATH), "utf8"), /^failed\n/);
  assert.equal(hostPostStopState(root), "failed");

  // The other party of the same loop end (stop after the supervisor) does not run them twice.
  assert.deepEqual(await runHostPostStop([`echo other >> ${mark}`], options), {
    ran: false,
    failure: null,
  });
  // A cleanup does: the stack may still be up. It fails again and stays to be retried.
  const again = await runHostPostStop([`echo try >> ${mark}; exit 1`], {
    ...options,
    retryFailed: true,
  });
  assert.equal(again.ran, true);
  assert.match(again.failure ?? "", /exit 1/);
  assert.equal(hostPostStopState(root), "failed");
  // Once it succeeds the claim is done, and nothing runs it again.
  assert.deepEqual(
    await runHostPostStop([`echo down >> ${mark}`], { ...options, retryFailed: true }),
    { ran: true, failure: null },
  );
  assert.equal(hostPostStopState(root), "done");
  assert.deepEqual(
    await runHostPostStop([`echo never >> ${mark}`], { ...options, retryFailed: true }),
    { ran: false, failure: null },
  );
  assert.equal(readFileSync(mark, "utf8"), "try\ntry\ndown\n");
});

test("a hostPostStop that timed out is a failed one", async () => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-poststop-timeout-"));
  const result = await runHostPostStop(["sleep 5"], {
    repoRoot: root,
    timeoutSeconds: 0.2,
    killGraceMs: 50,
    log: () => {},
  });
  assert.match(result.failure ?? "", /timed out|did not finish|killed/i);
  assert.equal(hostPostStopState(root), "failed");
});

test("the claim names its owner by pid and start time: the same pid started at another time has abandoned it", () => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-claim-start-"));
  const claim = join(root, HOST_POST_STOP_CLAIM_PATH);
  assert.equal(claimHostPostStop(root), true);
  // What this process is, as every other record of a process has it.
  assert.equal(
    readFileSync(claim, "utf8"),
    `running ${process.pid} ${processStartedAt(process.pid)}\n`,
  );
  assert.equal(hostPostStopState(root), "running");
  // After a reboot the pid is another process's: alive, started at another time.
  writeFileSync(claim, `running ${process.pid} Mon Jan 5 08:00:00 1970\n`);
  assert.equal(hostPostStopState(root), "abandoned");
  // The system cannot say when the process started: the pid decides.
  assert.equal(
    hostPostStopState(root, HOST_POST_STOP_CLAIM_PATH, { startedAt: () => undefined }),
    "running",
  );
});

test("a claim without a start time is its live pid's only for a bounded time", () => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-claim-old-"));
  const claim = join(root, HOST_POST_STOP_CLAIM_PATH);
  mkdirSync(dirname(claim), { recursive: true });
  // As a harness before the start time wrote it.
  writeFileSync(claim, `running ${process.pid}\n`);
  assert.equal(hostPostStopState(root), "running");
  const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(claim, longAgo, longAgo);
  assert.equal(hostPostStopState(root), "abandoned");
});

test("two callers that both find a failed claim do not both run the commands: the one that lost the claim waits for the other", async () => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-poststop-race-"));
  const mark = join(root, "ran");
  const options = {
    repoRoot: root,
    timeoutSeconds: 5,
    log: () => {},
    pollMs: 20,
    retryFailed: true,
  };
  await runHostPostStop(["exit 1"], options);
  assert.equal(hostPostStopState(root), "failed");
  const commands = [`echo down >> ${mark}; sleep 0.2`];
  const results = await Promise.all([
    runHostPostStop(commands, options),
    runHostPostStop(commands, options),
  ]);
  assert.equal(readFileSync(mark, "utf8"), "down\n");
  assert.deepEqual(results.map((r) => r.ran).sort(), [false, true]);
  assert.deepEqual(
    results.map((r) => r.failure),
    [null, null],
  );
  assert.equal(hostPostStopState(root), "done");
});

test("a caller that lost the claim to a run that failed reports the failure, not a finished cleanup", async () => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-poststop-lost-"));
  const mark = join(root, "ran");
  const options = { repoRoot: root, timeoutSeconds: 5, log: () => {}, pollMs: 20 };
  const claim = join(root, HOST_POST_STOP_CLAIM_PATH);
  mkdirSync(dirname(claim), { recursive: true });
  writeFileSync(claim, "running 2147483646\n");
  // Both find the claim abandoned; one takes it over and its commands fail.
  const commands = [`echo try >> ${mark}; sleep 0.2; exit 1`];
  const results = await Promise.all([
    runHostPostStop(commands, options),
    runHostPostStop(commands, options),
  ]);
  assert.equal(readFileSync(mark, "utf8"), "try\n");
  const lost = results.find((r) => !r.ran);
  assert.match(lost?.failure ?? "", /failed/);
});
