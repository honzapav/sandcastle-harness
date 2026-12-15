import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeConfig } from "./config.mts";
import {
  redact,
  rememberHeader,
  rememberSecret,
  secretEnvForAgent,
  secretExportLines,
  secretGuardLines,
  takeNotifySecrets,
} from "./secrets.mts";

const config = normalizeConfig({
  project: "demo",
  keychain: {
    githubToken: "g",
    sandboxSecrets: { TURSO_TOKEN: "skill.turso.token", OPENAI_API_KEY: "skill.openai.key" },
  },
});

test("the tmux command reads one Keychain entry per secret into a launcher-private variable", () => {
  assert.deepEqual(secretExportLines(config.keychain.sandboxSecrets, "sandboxSecrets", "darwin"), [
    `export SANDCASTLE_SECRET_TURSO_TOKEN="$(security find-generic-password -s 'skill.turso.token' -w)"`,
    `export SANDCASTLE_SECRET_OPENAI_API_KEY="$(security find-generic-password -s 'skill.openai.key' -w)"`,
  ]);
  assert.deepEqual(secretExportLines({}), []);
});

test("an empty secret fails the start with the entry's name", () => {
  const lines = secretGuardLines({ TURSO_TOKEN: "skill.turso.token" }, ".sandcastle/logs/loop.log");
  assert.equal(lines[0], `if [ -z "$SANDCASTLE_SECRET_TURSO_TOKEN" ]; then`);
  assert.match(lines[1], /sandboxSecrets\.TURSO_TOKEN \(skill\.turso\.token\)/);
  assert.deepEqual(secretGuardLines({}, "x"), []);
});

test("the supervisor moves the values under the configured names", () => {
  const env = { SANDCASTLE_SECRET_TURSO_TOKEN: "t-1", SANDCASTLE_SECRET_OPENAI_API_KEY: "sk-1" };
  assert.deepEqual(secretEnvForAgent(config, env), { TURSO_TOKEN: "t-1", OPENAI_API_KEY: "sk-1" });
  assert.deepEqual(
    secretEnvForAgent(normalizeConfig({ project: "demo", keychain: { githubToken: "g" } }), {}),
    {},
  );
});

test("a missing or empty value is an error naming the entry", () => {
  assert.throws(
    () => secretEnvForAgent(config, { SANDCASTLE_SECRET_TURSO_TOKEN: "t-1" }),
    /sandboxSecrets\.OPENAI_API_KEY \(Keychain skill\.openai\.key\) is empty/,
  );
  assert.throws(
    () =>
      secretEnvForAgent(config, {
        SANDCASTLE_SECRET_TURSO_TOKEN: "",
        SANDCASTLE_SECRET_OPENAI_API_KEY: "x",
      }),
    /TURSO_TOKEN/,
  );
});

test("notify secrets travel under their own prefix and leave the process environment", () => {
  const withNotify = normalizeConfig({
    project: "demo",
    keychain: { githubToken: "g", notifySecrets: { NTFY_TOPIC: "sandcastle.ntfy.topic" } },
  });
  assert.deepEqual(
    secretExportLines(withNotify.keychain.notifySecrets, "notifySecrets", "darwin"),
    [
      `export SANDCASTLE_NOTIFY_SECRET_NTFY_TOPIC="$(security find-generic-password -s 'sandcastle.ntfy.topic' -w)"`,
    ],
  );
  const guard = secretGuardLines(withNotify.keychain.notifySecrets, "log", "notifySecrets");
  assert.match(guard[1], /notifySecrets\.NTFY_TOPIC \(sandcastle\.ntfy\.topic\)/);
  const env: NodeJS.ProcessEnv = { SANDCASTLE_NOTIFY_SECRET_NTFY_TOPIC: "t-1", OTHER: "x" };
  assert.deepEqual(takeNotifySecrets(withNotify, env), { NTFY_TOPIC: "t-1" });
  assert.deepEqual(env, { OTHER: "x" });
  assert.throws(() => takeNotifySecrets(withNotify, {}), /notifySecrets\.NTFY_TOPIC .* is empty/);
});

test("redact replaces remembered and extra secrets, and leaves short values alone", () => {
  // Built from parts: a literal that looks like a credential trips the secret scan in CI.
  const claude = ["first", "remembered", "value"].join("-");
  const github = ["second", "extra", "value"].join("-");
  rememberSecret(claude);
  rememberSecret("short");
  assert.equal(
    redact(`docker run -e A=${claude} -e B=${github} short`, [github, undefined]),
    "docker run -e A=[redacted] -e B=[redacted] short",
  );
});

test("a header is redacted whole and in parts: its value and the credential after the scheme", () => {
  // Made up here, never a literal: a secret scanner reads a base64 literal as a key.
  const basic = Buffer.from("user:password").toString("base64");
  rememberHeader(`Authorization=Basic ${basic},X-Scope-OrgID=tenant-4711`);
  assert.equal(
    redact(`env: Authorization=Basic ${basic},X-Scope-OrgID=tenant-4711`),
    "env: [redacted]",
  );
  // A partial quote: only the value, only the credential, the second header's value.
  assert.equal(
    redact(`curl -H 'Authorization: Basic ${basic}'`),
    "curl -H 'Authorization: [redacted]'",
  );
  assert.equal(redact(`token ${basic} leaked`), "token [redacted] leaked");
  assert.equal(redact("org tenant-4711"), "org [redacted]");
  const bearer = ["bearer", "value", "for", "tests"].join("-");
  rememberHeader(`Authorization: Bearer ${bearer}`);
  assert.equal(redact(`got ${bearer}`), "got [redacted]");
  rememberHeader(undefined);
});

test("the notify command's secrets are redacted once the loop holds them", () => {
  const withNotify = normalizeConfig({
    project: "demo",
    keychain: { githubToken: "g", notifySecrets: { NTFY_TOPIC: "ntfy.topic" } },
  });
  const topic = ["sandcastle", "topic", "for", "tests"].join("-");
  takeNotifySecrets(withNotify, { SANDCASTLE_NOTIFY_SECRET_NTFY_TOPIC: topic });
  assert.equal(redact(`curl ntfy.sh/${topic}`), "curl ntfy.sh/[redacted]");
});

test("a percent-encoded header is redacted as written and decoded, down to the credential", () => {
  // "…==" in base64, so the encoded form ends in %3D%3D.
  const credential = Buffer.from("percent-user:percent-pass").toString("base64");
  const encoded = encodeURIComponent(credential);
  assert.match(encoded, /%3D%3D$/);
  rememberHeader(`Authorization=Basic%20${encoded}`);
  assert.equal(redact(`env Authorization=Basic%20${encoded}`), "env [redacted]");
  // The decoded header, the decoded credential alone and the encoded one alone.
  assert.equal(redact(`sent Authorization=Basic ${credential}`), "sent [redacted]");
  assert.equal(redact(`curl -u ${credential}`), "curl -u [redacted]");
  assert.equal(redact(`raw ${encoded}`), "raw [redacted]");
  assert.equal(redact(`-H 'Authorization: Basic ${credential}'`), "-H 'Authorization: [redacted]'");
  const plus = ["plus", "separated", "value"].join("-");
  rememberHeader(`Authorization=Bearer+${plus}`);
  assert.equal(redact(`token ${plus}`), "token [redacted]");
  // A value that is no valid percent-encoding is kept as written.
  rememberHeader("X-Key=100%-secret-value");
  assert.equal(redact("key 100%-secret-value"), "key [redacted]");
});
