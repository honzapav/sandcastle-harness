import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ConfigError, applyEnvOverrides, batchBranch, normalizeConfig } from "./config.mts";

const minimal = { project: "portuni", keychain: { githubToken: "sandcastle.portuni.github-pat" } };

test("fills defaults from a minimal config", () => {
  const c = normalizeConfig(minimal);
  assert.equal(c.image, "sandcastle:portuni");
  assert.equal(c.keychain.claudeToken, "sandcastle.claude-code.oauth-token");
  assert.equal(c.model, "claude-sonnet-5");
  assert.equal(c.maxIterations, 10);
  assert.equal(c.maxRuns, 24);
  assert.deepEqual(c.labels, { ready: "ready-for-agent", tracking: "ralph-tracking", humanOnly: "human-only" });
  assert.equal(c.commitPrefix, "RALPH");
  assert.equal(c.instructionsFile, "CLAUDE.md");
  assert.equal(c.mainBranch, "main");
  assert.equal(c.requireMain, true);
  assert.deepEqual(c.sandboxSetup, []);
});

test("keeps explicit values", () => {
  const c = normalizeConfig({
    ...minimal,
    image: "sandcastle:custom",
    model: "claude-opus-5",
    sandboxSetup: ["pnpm install --frozen-lockfile"],
    sandboxEnv: { TEST_DATABASE_URL: "postgresql://x" },
    hostPreStart: ["npx supabase db reset --local"],
    labels: { ready: "agent-ready" },
    instructionsFile: "AGENTS.md",
    requireMain: false,
  });
  assert.equal(c.instructionsFile, "AGENTS.md");
  assert.equal(c.image, "sandcastle:custom");
  assert.equal(c.model, "claude-opus-5");
  assert.deepEqual(c.sandboxSetup, ["pnpm install --frozen-lockfile"]);
  assert.deepEqual(c.sandboxEnv, { TEST_DATABASE_URL: "postgresql://x" });
  assert.deepEqual(c.hostPreStart, ["npx supabase db reset --local"]);
  assert.equal(c.labels.ready, "agent-ready");
  assert.equal(c.labels.tracking, "ralph-tracking");
  assert.equal(c.requireMain, false);
});

test("rejects missing or malformed fields", () => {
  assert.throws(() => normalizeConfig({}), ConfigError);
  assert.throws(() => normalizeConfig({ project: "Bad Name", keychain: minimal.keychain }), /project must match/);
  assert.throws(() => normalizeConfig({ project: "x" }), /keychain/);
  assert.throws(() => normalizeConfig({ ...minimal, maxIterations: 0 }), /positive integer/);
  assert.throws(() => normalizeConfig({ ...minimal, sandboxSetup: ["", "ok"] }), /sandboxSetup/);
  assert.throws(() => normalizeConfig({ ...minimal, requireMain: "yes" }), /requireMain/);
});

test("notify is optional and must be a non-empty string", () => {
  assert.equal(normalizeConfig(minimal).notify, undefined);
  const c = normalizeConfig({ ...minimal, notify: "curl -s ntfy.sh/topic" });
  assert.equal(c.notify, "curl -s ntfy.sh/topic");
  assert.throws(() => normalizeConfig({ ...minimal, notify: "" }), /notify/);
  assert.throws(() => normalizeConfig({ ...minimal, notify: 42 }), /notify/);
});

test("refuses secrets in sandboxEnv", () => {
  assert.throws(() => normalizeConfig({ ...minimal, sandboxEnv: { GH_TOKEN: "abc" } }), /looks like a secret/);
  assert.throws(() => normalizeConfig({ ...minimal, sandboxEnv: { OPENAI_API_KEY: "abc" } }), /looks like a secret/);
});

test("environment overrides model and limits", () => {
  const c = applyEnvOverrides(normalizeConfig(minimal), {
    SANDCASTLE_MODEL: "claude-opus-5",
    SANDCASTLE_MAX_ITERATIONS: "3",
    SANDCASTLE_MAX_RUNS: "2",
    SANDCASTLE_MAX_HOURS: "1.5",
  });
  assert.equal(c.model, "claude-opus-5");
  assert.equal(c.maxIterations, 3);
  assert.equal(c.maxRuns, 2);
  assert.equal(c.maxHours, 1.5);
});

test("maxHours is optional and must be a positive number", () => {
  assert.equal(normalizeConfig(minimal).maxHours, undefined);
  assert.equal(normalizeConfig({ ...minimal, maxHours: 8 }).maxHours, 8);
  assert.equal(normalizeConfig({ ...minimal, maxHours: 0.5 }).maxHours, 0.5);
  assert.throws(() => normalizeConfig({ ...minimal, maxHours: 0 }), /maxHours must be a positive number/);
  assert.throws(() => normalizeConfig({ ...minimal, maxHours: "8" }), /maxHours/);
  assert.throws(() => applyEnvOverrides(normalizeConfig(minimal), { SANDCASTLE_MAX_HOURS: "soon" }), /SANDCASTLE_MAX_HOURS/);
});

test("batch branch is dated unless pinned", () => {
  const c = normalizeConfig(minimal);
  const now = new Date(2026, 7, 30, 12);
  assert.equal(batchBranch(c, {}, now), "ralph/backlog-2026-08-30");
  assert.equal(batchBranch(c, { SANDCASTLE_BRANCH: "ralph/backlog-2026-08-28" }, now), "ralph/backlog-2026-08-28");
});

test("sandbox defaults to docker and accepts host", () => {
  assert.equal(normalizeConfig(minimal).sandbox, "docker");
  assert.equal(normalizeConfig({ ...minimal, sandbox: "host" }).sandbox, "host");
});

test("rejects an unknown sandbox", () => {
  assert.throws(() => normalizeConfig({ ...minimal, sandbox: "podman" }), ConfigError);
});

test("rejects unknown keys instead of ignoring them", () => {
  assert.throws(() => normalizeConfig({ ...minimal, maxIteration: 5 }), /unknown config key: maxIteration \(known: project, /);
  assert.throws(() => normalizeConfig({ ...minimal, foo: 1, bar: 2 }), /unknown config keys: foo, bar/);
  assert.throws(() => normalizeConfig({ ...minimal, keychain: { ...minimal.keychain, github: "x" } }), /unknown keychain key: keychain.github/);
  assert.throws(() => normalizeConfig({ ...minimal, labels: { ready: "r", human: "h" } }), /unknown labels key: labels.human/);
});

test("the template config carries only known keys", () => {
  const template = JSON.parse(readFileSync(new URL("../templates/config.json", import.meta.url), "utf8"));
  assert.doesNotThrow(() => normalizeConfig(template));
});
