import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { harnessInstallState, installIsStale, installedHarnessVersion, pinnedHarnessVersion } from "./install.mts";

test("reads the version tag off the git dependency spec", () => {
  const spec = (ref: string) => ({ dependencies: { "@honzapav/sandcastle-harness": `git+https://github.com/honzapav/sandcastle-harness.git${ref}` } });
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

test("install state compares the repo pin with the installed package", () => {
  const root = mkdtempSync(join(tmpdir(), "install-"));
  assert.equal(harnessInstallState(root), null, "no .sandcastle/package.json: nothing to compare");

  mkdirSync(join(root, ".sandcastle"));
  const own = join(root, "own-package.json");
  writeFileSync(own, JSON.stringify({ name: "@honzapav/sandcastle-harness", version: "0.3.2" }));
  const pin = (ref: string) =>
    writeFileSync(join(root, ".sandcastle/package.json"), JSON.stringify({ dependencies: { "@honzapav/sandcastle-harness": `git+https://x/y.git${ref}` } }));

  pin("#v0.3.2");
  assert.equal(installIsStale(harnessInstallState(root, own)), false);
  pin("#v0.4.0");
  const state = harnessInstallState(root, own);
  assert.deepEqual(state, { pinned: "0.4.0", installed: "0.3.2" });
  assert.equal(installIsStale(state), true);
  pin("#deadbeef");
  assert.equal(installIsStale(harnessInstallState(root, own)), false, "a sha pin is not compared");
});
