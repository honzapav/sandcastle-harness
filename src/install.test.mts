import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  compareVersions,
  followsLatestRelease,
  harnessInstallState,
  harnessSource,
  INSTALLED_PACKAGE_JSON,
  installedHarnessVersion,
  installIsStale,
  latestReleaseVersion,
  pinnedHarnessVersion,
  releaseCommitOnDefaultBranch,
  releaseListFailure,
} from "./install.mts";

test("reads the version tag off the git dependency spec", () => {
  const spec = (ref: string) => ({
    dependencies: {
      "@honzapav/sandcastle-harness": `git+https://github.com/honzapav/sandcastle-harness.git${ref}`,
    },
  });
  assert.equal(pinnedHarnessVersion(spec("#v0.3.2")), "0.3.2");
  assert.equal(pinnedHarnessVersion(spec("#0.4.0")), "0.4.0");
  assert.equal(pinnedHarnessVersion(spec("#v1.0.0-rc.1")), "1.0.0-rc.1");
  assert.equal(pinnedHarnessVersion(spec("#a989700")), null);
  assert.equal(pinnedHarnessVersion(spec("#main")), null);
  assert.equal(pinnedHarnessVersion(spec("")), null);
  assert.equal(pinnedHarnessVersion({ dependencies: {} }), null);
  assert.equal(pinnedHarnessVersion(null), null);
});

test("the running harness reports its own version", () => {
  assert.match(installedHarnessVersion(), /^\d+\.\d+\.\d+/);
});

/** A fake repo whose `.sandcastle/node_modules` holds a harness at `installed`. */
function fakeRepo(installed: string): { root: string; own: string } {
  const root = mkdtempSync(join(tmpdir(), "install-"));
  const own = join(root, INSTALLED_PACKAGE_JSON);
  mkdirSync(join(own, ".."), { recursive: true });
  writeFileSync(own, JSON.stringify({ name: "@honzapav/sandcastle-harness", version: installed }));
  return { root, own };
}

function pin(root: string, ref: string): void {
  writeFileSync(
    join(root, ".sandcastle/package.json"),
    JSON.stringify({
      dependencies: { "@honzapav/sandcastle-harness": `git+https://x/y.git${ref}` },
    }),
  );
}

test("install state compares the repo pin with the installed package", () => {
  const { root, own } = fakeRepo("0.3.2");
  mkdirSync(join(root, "tmp"));
  assert.equal(
    harnessInstallState(join(root, "tmp"), own),
    null,
    "no .sandcastle/package.json: nothing to compare",
  );

  pin(root, "#v0.3.2");
  assert.equal(installIsStale(harnessInstallState(root, own), "pin"), false);
  pin(root, "#v0.4.0");
  const state = harnessInstallState(root, own);
  assert.deepEqual(state, {
    pinned: "0.4.0",
    source: "git+https://x/y.git",
    installed: "0.3.2",
    runningFromInstall: true,
  });
  assert.equal(installIsStale(state, "pin"), true);
  pin(root, "#deadbeef");
  assert.equal(
    installIsStale(harnessInstallState(root, own), "pin"),
    false,
    "a sha pin is not compared",
  );
});

test("a harness checkout driving a repo directly is not governed by the repo's pin", () => {
  const { root } = fakeRepo("0.3.2");
  const checkout = join(root, "checkout-package.json");
  writeFileSync(
    checkout,
    JSON.stringify({ name: "@honzapav/sandcastle-harness", version: "0.9.0" }),
  );
  pin(root, "#v0.4.0");
  const state = harnessInstallState(root, checkout);
  assert.equal(state?.runningFromInstall, false);
  assert.equal(installIsStale(state, "pin"), false);
});

test("with latest, the pin is a floor: only an older install is stale", () => {
  const { root, own } = fakeRepo("0.13.0");
  pin(root, "#v0.12.0");
  const state = harnessInstallState(root, own);
  assert.equal(installIsStale(state, "latest"), false, "a newer release on top of the pin stays");
  assert.equal(installIsStale(state, "pin"), true, "pin rolls back to the pinned version");
  pin(root, "#v0.14.0");
  assert.equal(installIsStale(harnessInstallState(root, own), "latest"), true);
});

test("the harness source is the git dependency without its ref", () => {
  const spec = (s: string) => ({ dependencies: { "@honzapav/sandcastle-harness": s } });
  assert.equal(
    harnessSource(spec("git+https://github.com/a/b.git#v0.3.2")),
    "git+https://github.com/a/b.git",
  );
  assert.equal(
    harnessSource(spec("git+ssh://git@github.com/a/b.git")),
    "git+ssh://git@github.com/a/b.git",
  );
  assert.equal(harnessSource(spec("^0.3.0")), null);
});

test("the latest release is the highest version tag, not the last listed", () => {
  const out = [
    "aaa\trefs/tags/v0.10.0",
    "bbb\trefs/tags/v0.12.0",
    "ccc\trefs/tags/v0.9.1",
    "ddd\trefs/tags/v0.13.0-rc.1",
    "eee\trefs/tags/v0.2.0",
    "",
  ].join("\n");
  assert.equal(latestReleaseVersion(out), "0.12.0");
  assert.equal(latestReleaseVersion(""), null);
  assert.ok(compareVersions("0.10.0", "0.9.1") > 0);
  assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
});

test("only a latest-mode install from a git source looks for releases", () => {
  const { root, own } = fakeRepo("0.12.0");
  pin(root, "#v0.12.0");
  const state = harnessInstallState(root, own);
  assert.equal(followsLatestRelease(state, "latest"), true);
  assert.equal(followsLatestRelease(state, "pin"), false);
  assert.equal(followsLatestRelease(null, "latest"), false);
  const checkout = join(root, "checkout-package.json");
  writeFileSync(
    checkout,
    JSON.stringify({ name: "@honzapav/sandcastle-harness", version: "0.12.0" }),
  );
  assert.equal(followsLatestRelease(harnessInstallState(root, checkout), "latest"), false);
});

test("releaseListFailure names git's last error line, the spawn error, or nothing", () => {
  assert.equal(
    releaseListFailure("remote: Repository not found.\nfatal: repository 'x' not found\n\n"),
    "Could not list harness releases (fatal: repository 'x' not found); staying on the installed version.",
  );
  assert.equal(
    releaseListFailure("", new Error("spawnSync git ETIMEDOUT")),
    "Could not list harness releases (spawnSync git ETIMEDOUT); staying on the installed version.",
  );
  assert.equal(
    releaseListFailure(undefined),
    "Could not list harness releases; staying on the installed version.",
  );
});

test("a release tag counts only when the default branch contains its commit", () => {
  const root = mkdtempSync(join(tmpdir(), "release-check-"));
  const repo = join(root, "harness");
  const git = (args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } },
    ).trim();
  mkdirSync(repo);
  git(["init", "--quiet", "-b", "main"]);
  git(["commit", "--quiet", "--allow-empty", "-m", "one"]);
  git(["tag", "v1.0.0"]);
  git(["commit", "--quiet", "--allow-empty", "-m", "two"]);
  git(["tag", "-a", "v1.1.0", "-m", "annotated"]);
  const onMain = git(["rev-parse", "HEAD"]);
  git(["checkout", "--quiet", "-b", "side"]);
  git(["commit", "--quiet", "--allow-empty", "-m", "not merged"]);
  git(["tag", "v9.0.0"]);
  git(["checkout", "--quiet", "main"]);

  assert.equal(releaseCommitOnDefaultBranch(repo, "1.1.0"), onMain);
  assert.equal(releaseCommitOnDefaultBranch(repo, "1.0.0"), git(["rev-parse", "v1.0.0"]));
  assert.equal(releaseCommitOnDefaultBranch(repo, "9.0.0"), null);
  assert.equal(releaseCommitOnDefaultBranch(repo, "2.0.0"), null);
  assert.equal(releaseCommitOnDefaultBranch(join(root, "missing"), "1.0.0"), null);
});
