import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_HOOK_TIMEOUT_MS, sequentialSetup } from "./setup.mts";

test("no steps give no hook", () => {
  assert.deepEqual(sequentialSetup([]), []);
});

test("steps become one hook with the summed timeout", () => {
  const hooks = sequentialSetup([
    { command: "gh auth setup-git" },
    { command: "npm ci", timeoutMs: 600_000 },
  ]);
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].command, "(gh auth setup-git) && (npm ci)");
  assert.equal(hooks[0].timeoutMs, DEFAULT_HOOK_TIMEOUT_MS + 600_000);
});

test("a step runs after the previous one finished and the chain stops at a failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "setup-"));
  writeFileSync(join(dir, "slow.sh"), "sleep 0.3; touch ready\n");
  const [hook] = sequentialSetup([
    { command: "sh slow.sh" },
    { command: "test -f ready && echo one >> out" },
    { command: "cd sub 2>/dev/null; false" },
    { command: "echo never >> out" },
  ]);
  assert.throws(() => execFileSync("sh", ["-c", hook.command], { cwd: dir, stdio: "ignore" }));
  assert.equal(execFileSync("cat", ["out"], { cwd: dir, encoding: "utf8" }), "one\n");
});
