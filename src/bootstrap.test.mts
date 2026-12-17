import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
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
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { acquireDirLock, adoptDirLock, processStartedAt } from "./update-lock.mts";

// templates/bootstrap.sh is the one command a clean clone is driven with, so
// both of its paths (harness installed, harness missing) are exercised here
// against a fake npm and a fake launcher. PATH carries no node, as an ssh
// session on a machine with nvm does not.

const TEMPLATE = fileURLToPath(new URL("../templates/bootstrap.sh", import.meta.url));
const NODELESS_PATH = "/usr/bin:/bin";

// What a start time looks like here: boot id and clock ticks on Linux, a date from ps elsewhere.
const STARTED_RE = process.platform === "linux" ? /^[0-9a-f-]+:[0-9]+$/ : /\d{2}:\d{2}:\d{2}/;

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

/** The installed harness source by which bootstrap.sh tells that the launcher takes a handed lock. */
function harnessThatAdoptsLock(sandcastle: string): void {
  const src = join(sandcastle, "node_modules", "@honzapav", "sandcastle-harness", "src");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "update-lock.mts"), "export function adoptDirLock() {}\n", "utf8");
}

/** The installed harness source by which bootstrap.sh tells that the launcher has the Dispatcher's commands. */
function harnessWithCommands(sandcastle: string): void {
  const src = join(
    sandcastle,
    "node_modules",
    "@honzapav",
    "sandcastle-harness",
    "src",
    "commands",
  );
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "run.mts"), "export {};\n", "utf8");
}

/** What the installed harness source tells bootstrap.sh about the launcher. */
function harnessSource(
  sandcastle: string,
  options: { adoptsLock?: boolean; knowsCommands?: boolean },
): void {
  if (options.adoptsLock) harnessThatAdoptsLock(sandcastle);
  if (options.knowsCommands) harnessWithCommands(sandcastle);
}

/** The stub npm: an install that succeeds leaves the launcher behind, one that fails leaves nothing. */
function npmStub(root: string, log: string, installs: boolean | undefined): string {
  const said = `echo "npm $*$(ls "$3/logs/update-lock" | grep -v '^tmp-' | tr '\\n' ' ' | sed 's/^/ lock: /; s/ $//')" >> ${log}`;
  if (!installs) return `#!/bin/sh\necho "npm $*" >> ${log}\nexit 0\n`;
  return `#!/bin/sh\n${said}\nmkdir -p "$3/node_modules/.bin"\ncp ${JSON.stringify(join(root, "launcher-body"))} "$3/node_modules/.bin/sandcastle-loop"\nchmod +x "$3/node_modules/.bin/sandcastle-loop"\n`;
}

/** A fake repo with `.sandcastle/`, plus a PATH whose only npm is a stub. */
function repo(options: {
  launcher?: boolean;
  lockfile?: boolean;
  installs?: boolean;
  /** The installed harness takes an update lock handed to it (update-lock.mts has adoptDirLock). */
  adoptsLock?: boolean;
  /** The installed harness has the Dispatcher's commands (src/commands/run.mts). */
  knowsCommands?: boolean;
}): Repo {
  const root = mkdtempSync(join(tmpdir(), "bootstrap-"));
  const sandcastle = join(root, ".sandcastle");
  const binDir = join(sandcastle, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(root, "bin"));
  const log = join(root, "log.txt");
  // The launcher also says which update lock it was handed, when it was.
  const launcherBody = `#!/bin/sh\necho "launcher $*\${SANDCASTLE_UPDATE_LOCK:+ lock=$SANDCASTLE_UPDATE_LOCK}" >> ${log}\n`;
  harnessSource(sandcastle, options);

  copyFileSync(TEMPLATE, join(sandcastle, "bootstrap.sh"));
  writeFileSync(join(sandcastle, "package.json"), "{}", "utf8");
  if (options.lockfile) writeFileSync(join(sandcastle, "package-lock.json"), "{}", "utf8");
  if (options.launcher) executable(join(binDir, "sandcastle-loop"), launcherBody);
  // `npm ci --prefix <dir>`: $3 is the .sandcastle directory.
  executable(join(root, "bin", "npm"), npmStub(root, log, options.installs));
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
  assert.match(holder.started, STARTED_RE);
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

// A start says it has begun before it waits for the update lock (cleanup.mts
// reads the note): bootstrap.sh writes it, and the launcher it becomes owns it.

/** The JSON file once it is there, waited for while the process lives; throws when it never came. */
async function noteWhile(child: ChildProcess, path: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 100 && !existsSync(path) && child.exitCode === null; i++)
    await new Promise((r) => setTimeout(r, 30));
  return JSON.parse(readFileSync(path, "utf8"));
}

test("a start of a run leaves a pending note before the lock wait, as the launcher writes it, and takes it back when it gives up", async () => {
  const fixture = repo({ launcher: true });
  const note = join(dirname(fixture.lock), "starts", "r7.pending.json");
  const held = acquireDirLock(fixture.lock);
  try {
    const child = spawn("bash", [fixture.bootstrap, "start", "--run-id", "r7"], {
      env: { ...fixture.env, SANDCASTLE_LOCK_WAIT_SECONDS: "2" },
      stdio: "ignore",
    });
    const exited = once(child, "exit");
    const seen = await noteWhile(child, note);
    assert.equal(seen.runId, "r7");
    assert.equal(seen.pid, child.pid);
    assert.match(String(seen.started), STARTED_RE);
    assert.ok(!Number.isNaN(Date.parse(String(seen.at))));
    const [code] = await exited;
    assert.equal(code, 75);
    assert.equal(existsSync(note), false);
  } finally {
    held();
  }
});

/** A repo whose launcher logs its own pid and the pending notes it finds. */
function repoThatShowsNotes(): { fixture: Repo; starts: string } {
  const fixture = repo({ launcher: true, knowsCommands: true });
  const starts = join(dirname(fixture.lock), "starts");
  const launcher = join(dirname(fixture.lock), "..", "node_modules", ".bin", "sandcastle-loop");
  executable(
    launcher,
    `#!/bin/sh\necho "launcher $$ $(cat ${JSON.stringify(starts)}/*.pending.json 2>/dev/null)" >> ${fixture.log}\n`,
  );
  return { fixture, starts };
}

test("the pending note is handed to the launcher: bootstrap becomes it, so the note's pid is the launcher's own", () => {
  const { fixture } = repoThatShowsNotes();
  assert.equal(run(fixture, ["--run-id=r7", "start"]).status, 0);
  const said = /^launcher (\d+) (.*)$/.exec(logLines(fixture.log)[0] as string) as RegExpExecArray;
  const note = JSON.parse(said[2] as string);
  assert.equal(note.runId, "r7");
  assert.equal(String(note.pid), said[1]);
});

test("a start without a run id notes run r0", () => {
  const { fixture } = repoThatShowsNotes();
  assert.equal(run(fixture, ["start"]).status, 0);
  assert.match(logLines(fixture.log)[0] as string, /"runId":"r0"/);
});

test("a command that starts nothing leaves no note", () => {
  const { fixture, starts } = repoThatShowsNotes();
  assert.equal(run(fixture, ["status", "--run-id", "r7"]).status, 0);
  assert.equal(existsSync(join(starts, "r7.pending.json")), false);
  assert.match(logLines(fixture.log)[0] as string, /^launcher \d+\s*$/);
});

test("the pending note of another start of the same run that is alive is neither replaced nor removed", () => {
  const { fixture, starts } = repoThatShowsNotes();
  mkdirSync(starts, { recursive: true });
  // This test process stands for the other start.
  const theirs = JSON.stringify({ runId: "r7", pid: process.pid, at: "2026-12-17T08:00:00Z" });
  writeFileSync(join(starts, "r7.pending.json"), theirs);
  assert.equal(run(fixture, ["start", "--run-id", "r7"]).status, 0);
  assert.equal(readFileSync(join(starts, "r7.pending.json"), "utf8"), theirs);
  // One whose process is gone is replaced.
  writeFileSync(
    join(starts, "r7.pending.json"),
    JSON.stringify({ runId: "r7", pid: 2147483646, at: "2026-12-17T08:00:00Z" }),
  );
  assert.equal(run(fixture, ["start", "--run-id", "r7"]).status, 0);
  assert.doesNotMatch(logLines(fixture.log)[1] as string, /2147483646/);
});

test("the Dispatcher's run notes the run it names, wherever its flags are; a value of a flag is never the command", () => {
  for (const args of [
    ["run", "--theme", "backlog/issue-4", "--run-id", "r7"],
    ["--run-id=r7", "run", "--theme", "backlog/issue-4"],
    ["--theme", "start", "run", "--run-id", "r7"],
  ]) {
    const { fixture } = repoThatShowsNotes();
    assert.equal(run(fixture, args).status, 0);
    assert.match(logLines(fixture.log)[0] as string, /"runId":"r7"/, args.join(" "));
  }
  // A run without a run id is a usage error of the launcher: it names no run, so none is noted.
  const { fixture, starts } = repoThatShowsNotes();
  assert.equal(run(fixture, ["run", "--theme", "backlog/issue-4"]).status, 0);
  assert.equal(existsSync(starts), false);
  // The value of --run is no command either.
  assert.equal(run(fixture, ["stop", "--run", "start"]).status, 0);
  assert.equal(existsSync(starts), false);
});

// The Dispatcher's commands: stdout is one JSON object, also when bootstrap.sh
// itself refuses or fails, and reading commands never wait for an update.

type BootError = { reason: string; message: string; retryable: boolean };

/** The error of the one JSON object on stdout; throws when there is none. */
function errorOut(stdout: string): BootError {
  const reply = jsonOut(stdout);
  assert.ok(reply.error, stdout);
  return reply.error as BootError;
}

/** The one JSON object on stdout; throws when stdout is anything else. */
function jsonOut(stdout: string): {
  error?: { reason: string; message: string; retryable: boolean };
} {
  const lines = stdout.trim().split("\n");
  assert.equal(lines.length, 1, stdout);
  return JSON.parse(lines[0] as string);
}

const READING = [
  ["themes", "--json"],
  ["status", "--run", "r5", "--json"],
  ["--json", "stop", "--run", "r5"],
  ["cleanup", "--run", "r5", "--json"],
];

test("reading commands with a harness installed run on it without the update lock, and its answer is passed on as it is", () => {
  const fixture = repo({ launcher: true, knowsCommands: true });
  const launcher = join(dirname(fixture.lock), "..", "node_modules", ".bin", "sandcastle-loop");
  executable(launcher, `#!/bin/sh\necho "launcher $*" >> ${fixture.log}\necho '{"schema":1}'\n`);
  // An update that has ended: its generation is let go.
  acquireDirLock(fixture.lock)();
  for (const args of READING) {
    const result = run(fixture, args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '{"schema":1}\n', args.join(" "));
  }
  assert.deepEqual(
    logLines(fixture.log),
    READING.map((args) => `launcher ${args.join(" ")}`),
  );
  // No generation of the update lock was taken for them.
  assert.equal(existsSync(join(fixture.lock, "2.json")), false);
});

test("a JSON command that cannot get the update lock: exit 75 and one JSON error update-in-progress on stdout", () => {
  for (const [options, args] of [
    // Nothing installed yet: the install needs the lock.
    [{ installs: true }, ["status", "--run", "r5", "--json"]],
    [
      { launcher: true, knowsCommands: true },
      ["run", "--theme", "backlog/issue-4", "--run-id", "r5"],
    ],
  ] as const) {
    const fixture = repo(options);
    const held = acquireDirLock(fixture.lock);
    try {
      const result = spawnSync("bash", [fixture.bootstrap, ...args], {
        encoding: "utf8",
        env: { ...fixture.env, SANDCASTLE_LOCK_WAIT_SECONDS: "1" },
      });
      assert.equal(result.status, 75, result.stderr);
      const error = errorOut(result.stdout);
      assert.equal(error.reason, "update-in-progress");
      assert.equal(error.retryable, true);
      assert.match(error.message, /did not come free/);
      assert.deepEqual(logLines(fixture.log), []);
    } finally {
      held();
    }
  }
  // Without --json the refusal is for a human: nothing on stdout.
  const plain = repo({ launcher: true });
  const held = acquireDirLock(plain.lock);
  try {
    const result = spawnSync("bash", [plain.bootstrap, "start"], {
      encoding: "utf8",
      env: { ...plain.env, SANDCASTLE_LOCK_WAIT_SECONDS: "1" },
    });
    assert.equal(result.status, 75);
    assert.equal(result.stdout, "");
  } finally {
    held();
  }
});

test("a failed install in a JSON command: exit 1 and one JSON error install-failed", () => {
  // npm fails.
  const failing = repo({ lockfile: true });
  executable(join(failing.bootstrap, "..", "..", "bin", "npm"), "#!/bin/sh\nexit 7\n");
  const failed = run(failing, ["status", "--run", "r5", "--json"]);
  assert.equal(failed.status, 1, failed.stderr);
  assert.equal(errorOut(failed.stdout).reason, "install-failed");
  assert.match(errorOut(failed.stdout).message, /exit 7/);
  // npm succeeds and leaves no launcher.
  const empty = repo({ lockfile: true });
  const result = run(empty, ["themes", "--json"]);
  assert.equal(result.status, 1, result.stderr);
  const error = errorOut(result.stdout);
  assert.equal(error.reason, "install-failed");
  assert.equal(error.retryable, false);
});

test("no node on the machine in a JSON command: exit 1 and one JSON error node-missing", (t) => {
  // bootstrap.sh adds Homebrew's and /usr/local's bin to PATH: a node there is found.
  if (["/opt/homebrew/bin/npm", "/usr/local/bin/npm"].some((path) => existsSync(path)))
    return t.skip("this machine has npm where bootstrap.sh looks for it");
  const fixture = repo({ launcher: true, knowsCommands: true });
  const result = spawnSync("bash", [fixture.bootstrap, "themes", "--json"], {
    encoding: "utf8",
    env: { PATH: NODELESS_PATH, HOME: dirname(fixture.lock) },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(errorOut(result.stdout).reason, "node-missing");
});

/** `boot_fail` of the template on its own, after `boot_args` of the arguments. */
function bootFail(args: string[], message: string) {
  const script = readFileSync(TEMPLATE, "utf8");
  const fns = script.slice(script.indexOf('BOOT_COMMAND=""'), script.indexOf('boot_args "$@"'));
  return spawnSync(
    "bash",
    [
      "-c",
      `set -euo pipefail\n${fns}\nboot_args "$@"\nboot_fail node-missing "$MESSAGE" false 1`,
      "bash",
      ...args,
    ],
    { encoding: "utf8", env: { MESSAGE: message, PATH: NODELESS_PATH } },
  );
}

test("the error object of bootstrap.sh is valid JSON whatever the message holds, and only for JSON commands", () => {
  const message = 'path "C:\\x"\tand\na line';
  const json = bootFail(["--theme", "start", "run", "--run-id", "r5"], message);
  assert.equal(json.status, 1);
  assert.deepEqual(jsonOut(json.stdout), {
    schema: 1,
    error: { reason: "node-missing", message: 'path "C:\\x" and a line', retryable: false },
  });
  for (const args of [["start"], ["run"], ["status", "--run", "r5"], ["check", "--json"]])
    assert.equal(bootFail(args, message).stdout, "", args.join(" "));
});

test("a JSON command is not handed to a harness from before the Dispatcher's commands: exit 1, harness-too-old, the launcher never runs", () => {
  const fixture = repo({ launcher: true });
  const pkg = join(dirname(fixture.lock), "..", "node_modules", "@honzapav", "sandcastle-harness");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), '{\n  "name": "x",\n  "version": "0.33.3"\n}\n');
  for (const args of [
    ["run", "--theme", "backlog/issue-4", "--run-id", "r5"],
    ["themes", "--json"],
    ["status", "--run", "r5", "--json"],
    ["stop", "--run", "r5", "--json"],
  ]) {
    const result = run(fixture, args);
    assert.equal(result.status, 1, result.stderr);
    const error = errorOut(result.stdout);
    assert.equal(error.reason, "harness-too-old", args.join(" "));
    assert.match(error.message, /v0\.33\.3/);
  }
  assert.deepEqual(logLines(fixture.log), []);
  // What it always did still goes to it.
  assert.equal(run(fixture, ["start"]).status, 0);
  assert.equal(run(fixture, ["status"]).status, 0);
  assert.deepEqual(logLines(fixture.log), ["launcher start", "launcher status"]);
});

test("a half-installed harness without a package.json still gets one JSON error, not a silent exit", () => {
  const fixture = repo({ launcher: true });
  for (const args of [
    ["themes", "--json"],
    ["run", "--theme", "backlog/issue-4", "--run-id", "r5"],
  ]) {
    const result = run(fixture, args);
    assert.equal(result.status, 1, result.stderr);
    const error = errorOut(result.stdout);
    assert.equal(error.reason, "harness-too-old");
    assert.match(error.message, /vunknown/);
    // What to do when package.json already pins a newer harness.
    assert.match(error.message, /bootstrap\.sh check/);
  }
});

test("a reading command while another start holds the update lock: update-in-progress at once, never harness-too-old", () => {
  // An old launcher, half replaced: what it says while the update goes on is not to be trusted.
  const fixture = repo({ launcher: true });
  const held = acquireDirLock(fixture.lock);
  try {
    const started = Date.now();
    const result = spawnSync("bash", [fixture.bootstrap, "status", "--run", "r5", "--json"], {
      encoding: "utf8",
      env: { ...fixture.env, SANDCASTLE_LOCK_WAIT_SECONDS: "30" },
      timeout: 20_000,
    });
    assert.equal(result.status, 75, result.stderr);
    assert.ok(Date.now() - started < 10_000);
    const error = errorOut(result.stdout);
    assert.equal(error.reason, "update-in-progress");
    assert.equal(error.retryable, true);
    assert.deepEqual(logLines(fixture.log), []);
  } finally {
    held();
  }
});

test("a launcher that dies without an answer in a reading JSON command: one JSON error launcher-crashed, exit 75; an answer is passed on as it is", () => {
  const fixture = repo({ launcher: true, knowsCommands: true });
  const launcher = join(dirname(fixture.lock), "..", "node_modules", ".bin", "sandcastle-loop");
  executable(launcher, "#!/bin/sh\necho 'SyntaxError: half a file' >&2\nexit 1\n");
  const crashed = run(fixture, ["status", "--run", "r5", "--json"]);
  assert.equal(crashed.status, 75, crashed.stderr);
  assert.equal(errorOut(crashed.stdout).reason, "launcher-crashed");
  assert.equal(errorOut(crashed.stdout).retryable, true);
  assert.match(crashed.stderr, /half a file/);
  executable(launcher, `#!/bin/sh\necho '{"schema":1,"cleanup":{}}'\nexit 3\n`);
  const answered = run(fixture, ["stop", "--run", "r5", "--json"]);
  assert.equal(answered.status, 3);
  assert.equal(answered.stdout, '{"schema":1,"cleanup":{}}\n');
});

test("the error object leaves out control characters a message may hold", () => {
  const json = bootFail(["themes", "--json"], "bell\u0007 and escape\u001b[31m and nul-free");
  const error = errorOut(json.stdout);
  assert.equal(error.message, "bell and escape[31m and nul-free");
});
