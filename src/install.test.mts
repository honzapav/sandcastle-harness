import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { INSTALLED_PACKAGE_JSON, harnessInstallState, installIsStale, installedHarnessVersion, pinnedHarnessVersion } from "./install.mts";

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

/** A fake repo whose `.sandcastle/node_modules` holds a harness at `installed`. */
function fakeRepo(installed: string): { root: string; own: string } {
  const root = mkdtempSync(join(tmpdir(), "install-"));
  const own = join(root, INSTALLED_PACKAGE_JSON);
  mkdirSync(join(own, ".."), { recursive: true });
  writeFileSync(own, JSON.stringify({ name: "@honzapav/sandcastle-harness", version: installed }));
  return { root, own };
}

function pin(root: string, ref: string): void {
  writeFileSync(join(root, ".sandcastle/package.json"), JSON.stringify({ dependencies: { "@honzapav/sandcastle-harness": `git+https://x/y.git${ref}` } }));
}

test("install state compares the repo pin with the installed package", () => {
  const { root, own } = fakeRepo("0.3.2");
  mkdirSync(join(root, "tmp"));
  assert.equal(harnessInstallState(join(root, "tmp"), own), null, "no .sandcastle/package.json: nothing to compare");

  pin(root, "#v0.3.2");
  assert.equal(installIsStale(harnessInstallState(root, own)), false);
  pin(root, "#v0.4.0");
  const state = harnessInstallState(root, own);
  assert.deepEqual(state, { pinned: "0.4.0", installed: "0.3.2", runningFromInstall: true });
  assert.equal(installIsStale(state), true);
  pin(root, "#deadbeef");
  assert.equal(installIsStale(harnessInstallState(root, own)), false, "a sha pin is not compared");
});

test("a harness checkout driving a repo directly is not governed by the repo's pin", () => {
  const { root } = fakeRepo("0.3.2");
  const checkout = join(root, "checkout-package.json");
  writeFileSync(checkout, JSON.stringify({ name: "@honzapav/sandcastle-harness", version: "0.9.0" }));
  pin(root, "#v0.4.0");
  const state = harnessInstallState(root, checkout);
  assert.equal(state?.runningFromInstall, false);
  assert.equal(installIsStale(state), false);
});
