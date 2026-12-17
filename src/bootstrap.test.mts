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
}): Repo {
  const root = mkdtempSync(join(tmpdir(), "bootstrap-"));
  const sandcastle = join(root, ".sandcastle");
  const binDir = join(sandcastle, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(root, "bin"));
  const log = join(root, "log.txt");
  // The launcher also says which update lock it was handed, when it was.
  const launcherBody = `#!/bin/sh\necho "launcher $*\${SANDCASTLE_UPDATE_LOCK:+ lock=$SANDCASTLE_UPDATE_LOCK}" >> ${log}\n`;
  if (options.adoptsLock) harnessThatAdoptsLock(sandcastle);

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
  const fixture = repo({ launcher: true });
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
