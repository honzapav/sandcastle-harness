import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { accountExportLines } from "./accounts.mts";
import {
  keepAwakePrefix,
  linuxSecretsDir,
  platformTools,
  secretPlatform,
  secretReadShell,
  secretValue,
} from "./secretstore.mts";

test("secretPlatform: linux is linux, everything else reads the Keychain", () => {
  assert.equal(secretPlatform("linux"), "linux");
  assert.equal(secretPlatform("darwin"), "darwin");
});

test("on Linux the tmux command reads the secret from a file under XDG_CONFIG_HOME", () => {
  assert.equal(
    secretReadShell("sandcastle.me.github-pat", "linux"),
    'cat "${XDG_CONFIG_HOME:-$HOME/.config}/sandcastle/secrets/sandcastle.me.github-pat" 2>/dev/null',
  );
  assert.deepEqual(
    accountExportLines([{ name: "osobni", service: "s.osobni" }], "linux")[1],
    'export SANDCASTLE_CLAUDE_TOKEN_OSOBNI="$(cat "${XDG_CONFIG_HOME:-$HOME/.config}/sandcastle/secrets/s.osobni" 2>/dev/null)"',
  );
});

test("a secret name that is not a plain word is refused before it reaches a shell or a path", () => {
  for (const bad of ["../x", "a b", "a'b", "", "$(x)"]) {
    assert.throws(() => secretReadShell(bad, "linux"));
    assert.throws(() => secretReadShell(bad, "darwin"));
  }
});

test("secretValue on Linux: trimmed file content, missing or empty is undefined", () => {
  const home = mkdtempSync(join(tmpdir(), "secretstore-"));
  const env = { XDG_CONFIG_HOME: home };
  const dir = linuxSecretsDir(env);
  assert.equal(dir, join(home, "sandcastle", "secrets"));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "tok"), "abc\n", { mode: 0o600 });
  writeFileSync(join(dir, "empty"), "\n");
  assert.equal(secretValue("tok", "linux", env), "abc");
  assert.equal(secretValue("empty", "linux", env), undefined);
  assert.equal(secretValue("missing", "linux", env), undefined);
  chmodSync(join(dir, "tok"), 0o000);
  if (process.getuid?.() !== 0) assert.equal(secretValue("tok", "linux", env), undefined);
});

test("keep-awake and required tools per platform", () => {
  assert.equal(keepAwakePrefix("darwin"), "caffeinate -is");
  assert.match(keepAwakePrefix("linux"), /^systemd-inhibit --what=idle:sleep /);
  assert.deepEqual(platformTools("darwin"), ["caffeinate", "security"]);
  assert.deepEqual(platformTools("linux"), ["systemd-inhibit"]);
});
