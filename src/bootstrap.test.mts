import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// templates/bootstrap.sh is the one command a clean clone is driven with, so
// both of its paths (harness installed, harness missing) are exercised here
// against a fake npm and a fake launcher. PATH carries no node, as an ssh
// session on a machine with nvm does not.

const TEMPLATE = fileURLToPath(new URL("../templates/bootstrap.sh", import.meta.url));
const NODELESS_PATH = "/usr/bin:/bin";

function executable(path: string, body: string): void {
  writeFileSync(path, body, "utf8");
  chmodSync(path, 0o755);
}

interface Repo {
  /** `.sandcastle/bootstrap.sh` of the fake repo. */
  bootstrap: string;
  env: NodeJS.ProcessEnv;
  /** Every fake npm and fake launcher call appends a line here. */
  log: string;
}

/** A fake repo with `.sandcastle/`, plus a PATH whose only npm is a stub. */
function repo(options: { launcher?: boolean; lockfile?: boolean; installs?: boolean }): Repo {
  const root = mkdtempSync(join(tmpdir(), "bootstrap-"));
  const sandcastle = join(root, ".sandcastle");
  const binDir = join(sandcastle, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(root, "bin"));
  const log = join(root, "log.txt");
  const launcherBody = `#!/bin/sh\necho "launcher $*" >> ${log}\n`;

  copyFileSync(TEMPLATE, join(sandcastle, "bootstrap.sh"));
  writeFileSync(join(sandcastle, "package.json"), "{}", "utf8");
  if (options.lockfile) writeFileSync(join(sandcastle, "package-lock.json"), "{}", "utf8");
  if (options.launcher) executable(join(binDir, "sandcastle-loop"), launcherBody);
  // `npm ci --prefix <dir>`: $3 is the .sandcastle directory. An install that
  // succeeds leaves the launcher behind, one that fails leaves nothing.
  executable(
    join(root, "bin", "npm"),
    options.installs
      ? `#!/bin/sh\necho "npm $*" >> ${log}\nmkdir -p "$3/node_modules/.bin"\ncp ${JSON.stringify(join(root, "launcher-body"))} "$3/node_modules/.bin/sandcastle-loop"\nchmod +x "$3/node_modules/.bin/sandcastle-loop"\n`
      : `#!/bin/sh\necho "npm $*" >> ${log}\nexit 0\n`,
  );
  writeFileSync(join(root, "launcher-body"), launcherBody, "utf8");

  return { bootstrap: join(sandcastle, "bootstrap.sh"), env: { PATH: `${join(root, "bin")}:${NODELESS_PATH}`, HOME: root }, log };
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
  assert.match(lines[0], /^npm ci --prefix /);
  assert.equal(lines[1], "launcher check");
});

test("without a lockfile it installs from package.json and writes no lockfile", () => {
  const fixture = repo({ installs: true });
  const result = run(fixture, ["status"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(logLines(fixture.log)[0], /^npm install --prefix .* --no-package-lock$/);
});

test("an install that leaves no launcher behind fails with an explanation", () => {
  const fixture = repo({ lockfile: true });
  const result = run(fixture, ["start"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /did not produce/);
});
