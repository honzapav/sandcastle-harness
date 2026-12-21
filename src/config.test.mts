import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  applyEnvOverrides,
  batchBranch,
  ConfigError,
  claudeAccountOrder,
  normalizeConfig,
  requestedHarnessUpdates,
  resolveClaudeTokenService,
} from "./config.mts";

const minimal = { project: "portuni", keychain: { githubToken: "sandcastle.portuni.github-pat" } };

test("fills defaults from a minimal config", () => {
  const c = normalizeConfig(minimal);
  assert.equal(c.image, "sandcastle:portuni");
  assert.equal(c.keychain.claudeToken, "sandcastle.claude-code.oauth-token");
  assert.equal(c.model, "claude-opus-5-6");
  assert.deepEqual(c.review, {
    model: "fable",
    fallbackModel: "opus",
    when: "run",
    maxFixRounds: 1,
  });
  assert.deepEqual(c.plan, { model: "sonnet" });
  assert.equal(c.maxIterations, 10);
  assert.equal(c.maxRuns, 24);
  assert.deepEqual(c.labels, {
    ready: "ready-for-agent",
    tracking: "ralph-tracking",
    humanOnly: "human-only",
    blocked: "agent-blocked",
    agent: "agent",
    closedByAgent: "closed-by-agent",
    needsHuman: "needs-human",
    priority: "priority",
    needsTriage: "needs-triage",
  });
  assert.equal(c.commitPrefix, "RALPH");
  assert.equal(c.instructionsFile, "CLAUDE.md");
  assert.equal(c.mainBranch, "main");
  assert.equal(c.requireMain, true);
  assert.equal(c.harnessUpdates, "latest");
  assert.deepEqual(c.sandboxSetup, []);
  assert.equal(c.hostPreStartTimeoutSeconds, 600);
  assert.deepEqual(c.hostPostStop, []);
  assert.equal(c.hostPostStopTimeoutSeconds, 600);
});

test("keeps explicit values", () => {
  const c = normalizeConfig({
    ...minimal,
    image: "sandcastle:custom",
    model: "claude-opus-5",
    sandboxSetup: ["pnpm install --frozen-lockfile"],
    sandboxEnv: { TEST_DATABASE_URL: "postgresql://x" },
    hostPreStart: ["npx supabase db reset --local"],
    hostPostStop: ["supabase stop"],
    labels: { ready: "agent-ready" },
    instructionsFile: "AGENTS.md",
    requireMain: false,
    harnessUpdates: "pin",
  });
  assert.equal(c.instructionsFile, "AGENTS.md");
  assert.equal(c.image, "sandcastle:custom");
  assert.equal(c.model, "claude-opus-5");
  assert.deepEqual(c.sandboxSetup, ["pnpm install --frozen-lockfile"]);
  assert.deepEqual(c.sandboxEnv, { TEST_DATABASE_URL: "postgresql://x" });
  assert.deepEqual(c.hostPreStart, ["npx supabase db reset --local"]);
  assert.deepEqual(c.hostPostStop, ["supabase stop"]);
  assert.equal(
    normalizeConfig({ ...minimal, hostPostStopTimeoutSeconds: 120 }).hostPostStopTimeoutSeconds,
    120,
  );
  assert.equal(
    normalizeConfig({ ...minimal, hostPreStartTimeoutSeconds: 1200 }).hostPreStartTimeoutSeconds,
    1200,
  );
  assert.equal(c.labels.ready, "agent-ready");
  assert.equal(c.labels.tracking, "ralph-tracking");
  assert.equal(c.requireMain, false);
  assert.equal(c.harnessUpdates, "pin");
});

test("rejects missing or malformed fields", () => {
  assert.throws(() => normalizeConfig({}), ConfigError);
  assert.throws(
    () => normalizeConfig({ project: "Bad Name", keychain: minimal.keychain }),
    /project must match/,
  );
  assert.throws(() => normalizeConfig({ project: "x" }), /keychain/);
  assert.throws(() => normalizeConfig({ ...minimal, maxIterations: 0 }), /positive integer/);
  assert.throws(() => normalizeConfig({ ...minimal, sandboxSetup: ["", "ok"] }), /sandboxSetup/);
  assert.throws(() => normalizeConfig({ ...minimal, requireMain: "yes" }), /requireMain/);
  assert.throws(() => normalizeConfig({ ...minimal, harnessUpdates: "main" }), /harnessUpdates/);
  assert.throws(
    () => normalizeConfig({ ...minimal, hostPreStartTimeoutSeconds: 0 }),
    /hostPreStartTimeoutSeconds/,
  );
  assert.throws(
    () => normalizeConfig({ ...minimal, hostPostStop: "supabase stop" }),
    /hostPostStop/,
  );
  assert.throws(() => normalizeConfig({ ...minimal, hostPostStop: [""] }), /hostPostStop/);
  assert.throws(
    () => normalizeConfig({ ...minimal, hostPostStopTimeoutSeconds: 1.5 }),
    /hostPostStopTimeoutSeconds/,
  );
});

test("notify is optional and must be a non-empty string", () => {
  assert.equal(normalizeConfig(minimal).notify, undefined);
  const c = normalizeConfig({ ...minimal, notify: "curl -s ntfy.sh/topic" });
  assert.equal(c.notify, "curl -s ntfy.sh/topic");
  assert.throws(() => normalizeConfig({ ...minimal, notify: "" }), /notify/);
  assert.throws(() => normalizeConfig({ ...minimal, notify: 42 }), /notify/);
});

test("trustedAuthors is optional and holds GitHub logins", () => {
  assert.equal(normalizeConfig(minimal).trustedAuthors, undefined);
  assert.deepEqual(
    normalizeConfig({ ...minimal, trustedAuthors: ["honzapav", "renovate[bot]"] }).trustedAuthors,
    ["honzapav", "renovate[bot]"],
  );
  assert.throws(
    () => normalizeConfig({ ...minimal, trustedAuthors: [] }),
    /at least one GitHub login/,
  );
  assert.throws(
    () => normalizeConfig({ ...minimal, trustedAuthors: "honzapav" }),
    /trustedAuthors must be an array/,
  );
  assert.throws(
    () => normalizeConfig({ ...minimal, trustedAuthors: ["a'b"] }),
    /not a GitHub login: a'b/,
  );
});

test("a setting that only mentions tokens is not a secret", () => {
  const env = { MAX_THINKING_TOKENS: "8000", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "32000", MONKEY: "1" };
  assert.deepEqual(normalizeConfig({ ...minimal, sandboxEnv: env }).sandboxEnv, env);
  for (const key of ["TOKEN_FILE", "apiKey", "DB_PASSWORD", "MY_SECRET_VALUE"])
    assert.throws(
      () => normalizeConfig({ ...minimal, sandboxEnv: { [key]: "x" } }),
      /looks like a secret/,
      key,
    );
});

test("values the prompt puts into shell commands are refused when they would break one", () => {
  const ok = normalizeConfig({
    ...minimal,
    labels: { ready: "ready-for-agent", agent: "team:agent/loop" },
    commitPrefix: "feat(loop)",
    mainBranch: "release/1.x",
  });
  assert.equal(ok.commitPrefix, "feat(loop)");
  assert.throws(
    () => normalizeConfig({ ...minimal, labels: { ready: "ready for agent" } }),
    /labels\.ready must be one word/,
  );
  assert.throws(() => normalizeConfig({ ...minimal, mainBranch: "main; rm -rf ." }), /mainBranch/);
  assert.throws(() => normalizeConfig({ ...minimal, commitPrefix: 'a"b' }), /commitPrefix/);
});

test("refuses secrets in sandboxEnv", () => {
  assert.throws(
    () => normalizeConfig({ ...minimal, sandboxEnv: { GH_TOKEN: "abc" } }),
    /looks like a secret/,
  );
  assert.throws(
    () => normalizeConfig({ ...minimal, sandboxEnv: { OPENAI_API_KEY: "abc" } }),
    /looks like a secret/,
  );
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

test("the time one agent call may take and the reset a numbered run waits for: defaults and values", () => {
  const defaults = normalizeConfig(minimal);
  assert.equal(defaults.callTimeoutMinutes, 180);
  assert.equal(defaults.accountWaitMinutes, 15);
  const set = normalizeConfig({ ...minimal, callTimeoutMinutes: 240, accountWaitMinutes: 30 });
  assert.equal(set.callTimeoutMinutes, 240);
  assert.equal(set.accountWaitMinutes, 30);
  assert.throws(
    () => normalizeConfig({ ...minimal, callTimeoutMinutes: 0 }),
    /callTimeoutMinutes must be a positive integer/,
  );
  assert.throws(
    () => normalizeConfig({ ...minimal, accountWaitMinutes: "15" }),
    /accountWaitMinutes must be a positive integer/,
  );
});

test("maxHours is optional and must be a positive number", () => {
  assert.equal(normalizeConfig(minimal).maxHours, undefined);
  assert.equal(normalizeConfig({ ...minimal, maxHours: 8 }).maxHours, 8);
  assert.equal(normalizeConfig({ ...minimal, maxHours: 0.5 }).maxHours, 0.5);
  assert.throws(
    () => normalizeConfig({ ...minimal, maxHours: 0 }),
    /maxHours must be a positive number/,
  );
  assert.throws(() => normalizeConfig({ ...minimal, maxHours: "8" }), /maxHours/);
  assert.throws(
    () => applyEnvOverrides(normalizeConfig(minimal), { SANDCASTLE_MAX_HOURS: "soon" }),
    /SANDCASTLE_MAX_HOURS/,
  );
});

test("the image builds from .sandcastle unless dockerContext says otherwise", () => {
  assert.equal(normalizeConfig(minimal).dockerContext, ".sandcastle");
  assert.equal(normalizeConfig({ ...minimal, dockerContext: "." }).dockerContext, ".");
  assert.throws(() => normalizeConfig({ ...minimal, dockerContext: 1 }), ConfigError);
});

test("batch branch is dated unless pinned", () => {
  const c = normalizeConfig(minimal);
  const now = new Date(2026, 7, 30, 12);
  assert.equal(batchBranch(c, {}, now), "backlog/2026-08-30");
  assert.equal(
    batchBranch(c, { SANDCASTLE_BRANCH: "backlog/2026-08-28" }, now),
    "backlog/2026-08-28",
  );
});

test("sandbox defaults to docker and accepts host", () => {
  assert.equal(normalizeConfig(minimal).sandbox, "docker");
  assert.equal(normalizeConfig({ ...minimal, sandbox: "host" }).sandbox, "host");
});

test("rejects an unknown sandbox", () => {
  assert.throws(() => normalizeConfig({ ...minimal, sandbox: "podman" }), ConfigError);
});

const withProfiles = {
  ...minimal,
  keychain: {
    githubToken: "sandcastle.portuni.github-pat",
    claudeTokens: {
      osobni: "sandcastle.claude-code.oauth-token",
      tempo: "sandcastle.claude-code.oauth-token.tempo",
      jrd: "sandcastle.claude-code.oauth-token.jrd",
    },
  },
};

test("no profiles configured by default", () => {
  assert.deepEqual(normalizeConfig(minimal).keychain.claudeTokens, {});
});

test("a profile selects its own Keychain service", () => {
  const c = normalizeConfig(withProfiles);
  assert.equal(resolveClaudeTokenService(c, "tempo"), "sandcastle.claude-code.oauth-token.tempo");
  assert.equal(resolveClaudeTokenService(c, "jrd"), "sandcastle.claude-code.oauth-token.jrd");
});

test("no profile keeps the single-entry default", () => {
  assert.equal(
    resolveClaudeTokenService(normalizeConfig(withProfiles)),
    "sandcastle.claude-code.oauth-token",
  );
  assert.equal(
    resolveClaudeTokenService(normalizeConfig(minimal)),
    "sandcastle.claude-code.oauth-token",
  );
});

test("an unknown profile is refused, never silently defaulted", () => {
  const c = normalizeConfig(withProfiles);
  assert.throws(
    () => resolveClaudeTokenService(c, "tepmo"),
    (e: unknown) =>
      e instanceof ConfigError && /Configured: jrd, osobni, tempo/.test((e as Error).message),
  );
});

test("a profile without any claudeTokens map is refused", () => {
  assert.throws(() => resolveClaudeTokenService(normalizeConfig(minimal), "tempo"), ConfigError);
});

test("rejects a profile key that cannot be typed as an argument", () => {
  assert.throws(
    () =>
      normalizeConfig({
        ...minimal,
        keychain: { githubToken: "g", claudeTokens: { "Tempo Osobni": "s" } },
      }),
    ConfigError,
  );
});

test("pricing defaults to an empty override table", () => {
  assert.deepEqual(normalizeConfig(minimal).pricing, {});
});

test("pricing keeps the given prices and the optional cache prices", () => {
  const c = normalizeConfig({
    ...minimal,
    pricing: { "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.25 } },
  });
  assert.deepEqual(c.pricing, { "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.25 } });
});

test("rejects a price that is not a non-negative number", () => {
  assert.throws(
    () => normalizeConfig({ ...minimal, pricing: { m: { input: "2", output: 10 } } }),
    ConfigError,
  );
  assert.throws(
    () => normalizeConfig({ ...minimal, pricing: { m: { input: -1, output: 10 } } }),
    ConfigError,
  );
  assert.throws(() => normalizeConfig({ ...minimal, pricing: { m: { input: 2 } } }), ConfigError);
  assert.throws(() => normalizeConfig({ ...minimal, pricing: [] }), ConfigError);
});

test("autoCompactWindow is a size in tokens; an old percentage becomes the size it stood for", () => {
  assert.equal(normalizeConfig(minimal).autoCompactWindow, 750_000);
  assert.equal(
    normalizeConfig({ ...minimal, autoCompactWindow: 400_000 }).autoCompactWindow,
    400_000,
  );
  assert.equal(normalizeConfig({ ...minimal, autoCompactWindow: 25 }).autoCompactWindow, 750_000);
  assert.equal(normalizeConfig({ ...minimal, autoCompactWindow: 40 }).autoCompactWindow, 600_000);
  assert.equal(normalizeConfig({ ...minimal, autoCompactWindow: 99 }).autoCompactWindow, 100_000);
  for (const bad of [0, 100, 99_999, 12.5, "auto"])
    assert.throws(() => normalizeConfig({ ...minimal, autoCompactWindow: bad }), ConfigError);
});

test("rejects unknown keys instead of ignoring them", () => {
  assert.throws(
    () => normalizeConfig({ ...minimal, maxIteration: 5 }),
    /unknown config key: maxIteration \(known: project, /,
  );
  assert.throws(
    () => normalizeConfig({ ...minimal, foo: 1, bar: 2 }),
    /unknown config keys: foo, bar/,
  );
  assert.throws(
    () => normalizeConfig({ ...minimal, keychain: { ...minimal.keychain, github: "x" } }),
    /unknown keychain key: keychain.github/,
  );
  assert.throws(
    () => normalizeConfig({ ...minimal, labels: { ready: "r", human: "h" } }),
    /unknown labels key: labels.human/,
  );
  assert.throws(
    () => normalizeConfig({ ...minimal, promptVars: { lessons: "x" } }),
    /unknown promptVars key: promptVars.lessons/,
  );
  assert.throws(
    () => normalizeConfig({ ...minimal, pricing: { m: { input: 1, output: 2, cached: 0.1 } } }),
    /unknown pricing.m key: pricing.m.cached/,
  );
  assert.throws(
    () => normalizeConfig({ ...withProfiles, review: { model: "m", after: "run" } }),
    /unknown review key: review.after/,
  );
  assert.throws(
    () =>
      normalizeConfig({
        ...minimal,
        telemetry: { endpoint: "https://x", headerKeychainService: "s", attributes: {} },
      }),
    /unknown telemetry key: telemetry.attributes/,
  );
});

test("a free-form map is not checked for known keys", () => {
  const c = normalizeConfig({
    ...withProfiles,
    pricing: { "any-model-id": { input: 1, output: 2 } },
  });
  assert.deepEqual(Object.keys(c.keychain.claudeTokens), ["osobni", "tempo", "jrd"]);
  assert.deepEqual(Object.keys(c.pricing), ["any-model-id"]);
});

test("the template config carries only known keys", () => {
  const template = JSON.parse(
    readFileSync(new URL("../templates/config.json", import.meta.url), "utf8"),
  );
  assert.doesNotThrow(() => normalizeConfig(template));
});

test("sandboxSecrets default to none and keep ENV_NAME -> Keychain service", () => {
  assert.deepEqual(normalizeConfig(minimal).keychain.sandboxSecrets, {});
  const c = normalizeConfig({
    ...minimal,
    keychain: { ...minimal.keychain, sandboxSecrets: { TURSO_TOKEN: "skill.turso.token" } },
  });
  assert.deepEqual(c.keychain.sandboxSecrets, { TURSO_TOKEN: "skill.turso.token" });
});

test("sandboxSecrets names are environment variable names with non-empty services", () => {
  const withSecrets = (sandboxSecrets: unknown) =>
    normalizeConfig({ ...minimal, keychain: { ...minimal.keychain, sandboxSecrets } });
  assert.throws(() => withSecrets({ "turso-token": "s" }), /must match/);
  assert.throws(
    () => withSecrets({ TURSO_TOKEN: "" }),
    /keychain.sandboxSecrets.TURSO_TOKEN must be a non-empty string/,
  );
  assert.throws(() => withSecrets({ TURSO_TOKEN: 3 }), ConfigError);
  assert.throws(() => withSecrets(["TURSO_TOKEN"]), ConfigError);
  assert.throws(() => withSecrets({ GH_TOKEN: "s" }), /set by the harness itself/);
  assert.throws(() => withSecrets({ CLAUDE_CODE_OAUTH_TOKEN: "s" }), /set by the harness itself/);
});

test("notifySecrets default to none and refuse the harness's own names", () => {
  assert.deepEqual(normalizeConfig(minimal).keychain.notifySecrets, {});
  const withNotify = (notifySecrets: unknown) =>
    normalizeConfig({ ...minimal, keychain: { ...minimal.keychain, notifySecrets } });
  assert.deepEqual(withNotify({ NTFY_TOPIC: "sandcastle.ntfy.topic" }).keychain.notifySecrets, {
    NTFY_TOPIC: "sandcastle.ntfy.topic",
  });
  assert.throws(
    () => withNotify({ "ntfy-topic": "s" }),
    /keychain.notifySecrets key .* must match/,
  );
  assert.throws(() => withNotify({ SANDCASTLE_EVENT: "s" }), /harness's own notify variables/);
  assert.throws(() => withNotify({ GH_TOKEN: "s" }), /set by the harness itself/);
});

test("review.profile is refused by name: the review runs on the start profile", () => {
  assert.throws(
    () => normalizeConfig({ ...withProfiles, review: { profile: "osobni", model: "m" } }),
    /review\.profile is gone \(0\.7\.0\): the review runs on the account the loop was started with/,
  );
  assert.deepEqual(normalizeConfig({ ...withProfiles, review: { model: "m" } }).review, {
    model: "m",
    when: "run",
    maxFixRounds: 1,
  });
});

test("review: false turns the review phase off; a block replaces the default", () => {
  assert.equal(normalizeConfig({ ...minimal, review: false }).review, undefined);
  assert.deepEqual(
    normalizeConfig({ ...minimal, review: { model: "claude-opus-5-5", when: "issue" } }).review,
    {
      model: "claude-opus-5-5",
      when: "issue",
      maxFixRounds: 1,
    },
  );
  assert.throws(
    () => normalizeConfig({ ...minimal, review: true }),
    /review must be an object with a model, or false/,
  );
});

test("review.maxFixRounds: 0 to 2 fix rounds per review, 1 by default", () => {
  assert.equal(normalizeConfig({ ...minimal, review: { model: "m" } }).review?.maxFixRounds, 1);
  for (const maxFixRounds of [0, 1, 2])
    assert.equal(
      normalizeConfig({ ...minimal, review: { model: "m", maxFixRounds } }).review?.maxFixRounds,
      maxFixRounds,
    );
});

test("review.maxFixRounds outside 0 to 2 is refused", () => {
  for (const maxFixRounds of [3, -1, 1.5, "2"]) {
    assert.throws(
      () => normalizeConfig({ ...minimal, review: { model: "m", maxFixRounds } }),
      /review\.maxFixRounds must be an integer from 0 to 2/,
    );
  }
});

test("review.fixRounds, the key's name before 0.33, still sets the cap", () => {
  assert.equal(
    normalizeConfig({ ...minimal, review: { model: "m", fixRounds: 2 } }).review?.maxFixRounds,
    2,
  );
  assert.throws(
    () => normalizeConfig({ ...minimal, review: { model: "m", fixRounds: 3 } }),
    /review\.fixRounds must be an integer from 0 to 2/,
  );
  assert.throws(
    () => normalizeConfig({ ...minimal, review: { model: "m", fixRounds: 2, maxFixRounds: 1 } }),
    /review\.fixRounds is the old name of review\.maxFixRounds/,
  );
});

test("plan: a model by default, false orders by the rules alone", () => {
  assert.deepEqual(normalizeConfig({ ...minimal, plan: { model: "haiku" } }).plan, {
    model: "haiku",
  });
  assert.equal(normalizeConfig({ ...minimal, plan: false }).plan, undefined);
  assert.throws(() => normalizeConfig({ ...minimal, plan: true }), /plan must be an object/);
  assert.throws(
    () => normalizeConfig({ ...minimal, plan: { model: "haiku", when: "always" } }),
    /when/,
  );
});

test("a config this version cannot load still says whether to follow releases", () => {
  const root = mkdtempSync(join(tmpdir(), "harness-updates-"));
  assert.equal(requestedHarnessUpdates(root), "latest", "no config: the default");
  mkdirSync(join(root, ".sandcastle"));
  const write = (c: unknown) =>
    writeFileSync(join(root, ".sandcastle/config.json"), JSON.stringify(c));
  write({ project: "demo", fieldFromANewerHarness: true });
  assert.equal(requestedHarnessUpdates(root), "latest");
  write({ project: "demo", fieldFromANewerHarness: true, harnessUpdates: "pin" });
  assert.equal(requestedHarnessUpdates(root), "pin");
});

test("switchAccountAt defaults to 85 for the 5-hour and 95 for a 7-day window", () => {
  const at = (value: unknown) =>
    normalizeConfig({ ...minimal, switchAccountAt: value }).switchAccountAt;
  assert.deepEqual(normalizeConfig(minimal).switchAccountAt, { fiveHour: 85, sevenDay: 95 });
  assert.deepEqual(at(100), { fiveHour: 100, sevenDay: 100 }, "a number sets both");
  assert.deepEqual(at({ fiveHour: 80 }), { fiveHour: 80, sevenDay: 95 });
  assert.deepEqual(at({ sevenDay: 98 }), { fiveHour: 85, sevenDay: 98 });
  for (const value of [0, 101, 90.5, "90"])
    assert.throws(() => at(value), /switchAccountAt must be|percentage between 1 and 100/);
  assert.throws(
    () => at({ fiveHour: 0 }),
    /switchAccountAt\.fiveHour must be an integer percentage/,
  );
  assert.throws(() => at({ fiveHours: 80 }), /unknown key 'fiveHours'/);
});

test("the accounts are the start profile first, then the others in config order", () => {
  const config = normalizeConfig({
    ...minimal,
    keychain: {
      ...minimal.keychain,
      claudeTokens: { osobni: "s.osobni", tempo: "s.tempo", copy: "s.tempo" },
    },
  });
  assert.deepEqual(claudeAccountOrder(config, "tempo"), [
    { name: "tempo", service: "s.tempo" },
    { name: "osobni", service: "s.osobni" },
  ]);
  assert.deepEqual(
    claudeAccountOrder(config).map((account) => account.name),
    ["default", "osobni", "tempo"],
  );
  assert.deepEqual(claudeAccountOrder(normalizeConfig(minimal)), [
    { name: "default", service: "sandcastle.claude-code.oauth-token" },
  ]);
});

const APP = {
  slug: "firebird-aiq-agent",
  appId: "6169637",
  installationId: 191716787,
  privateKeyKeychainService: "aiq.github.app.firebird.private-key",
};

test("githubApp.repositories holds bare repo names", () => {
  const withRepos = {
    project: "portuni",
    keychain: {},
    githubApp: { ...APP, repositories: ["shared"] },
  };
  assert.deepEqual(normalizeConfig(withRepos).githubApp?.repositories, ["shared"]);
  assert.throws(
    () =>
      normalizeConfig({
        ...withRepos,
        githubApp: { ...APP, repositories: ["honzapav/shared"] },
      }),
    /without the owner/,
  );
});

test("githubApp replaces keychain.githubToken", () => {
  const c = normalizeConfig({ project: "portuni", keychain: {}, githubApp: APP });
  assert.deepEqual(c.githubApp, { ...APP, installationId: "191716787" });
  assert.equal(c.keychain.githubToken, undefined);
  assert.equal(normalizeConfig(minimal).githubApp, undefined);
});

const GITHUB_APP_ERROR_ROWS: [string, unknown, RegExp][] = [
  ["neither identity", { keychain: {} }, /keychain\.githubToken is required/],
  ["both identities", { keychain: minimal.keychain, githubApp: APP }, /exclude each other/],
  ["not an object", { keychain: {}, githubApp: "firebird" }, /githubApp must be an object/],
  [
    "a slug in capitals",
    { keychain: {}, githubApp: { ...APP, slug: "Firebird" } },
    /githubApp\.slug/,
  ],
  [
    "an app id that is no number",
    { keychain: {}, githubApp: { ...APP, appId: "abc" } },
    /githubApp\.appId must be a numeric id/,
  ],
  [
    "no installation",
    { keychain: {}, githubApp: { ...APP, installationId: undefined } },
    /githubApp\.installationId is required/,
  ],
  [
    "no key entry",
    { keychain: {}, githubApp: { ...APP, privateKeyKeychainService: "" } },
    /githubApp\.privateKeyKeychainService/,
  ],
  [
    "an unknown key",
    { keychain: {}, githubApp: { ...APP, privateKey: "-----BEGIN" } },
    /githubApp/,
  ],
];

for (const [name, fields, error] of GITHUB_APP_ERROR_ROWS) {
  test(`githubApp refuses ${name}`, () => {
    assert.throws(() => normalizeConfig({ project: "portuni", ...(fields as object) }), error);
  });
}

test("perRunDatabase is off and runPorts is 21000-21999 unless the config says otherwise", () => {
  const c = normalizeConfig(minimal);
  assert.equal(c.perRunDatabase, false);
  assert.deepEqual(c.runPorts, { from: 21000, to: 21999 });
  const own = normalizeConfig({
    ...minimal,
    perRunDatabase: true,
    runPorts: { from: 40000, to: 40109 },
  });
  assert.equal(own.perRunDatabase, true);
  assert.deepEqual(own.runPorts, { from: 40000, to: 40109 });
});

test("runPorts is a range of unprivileged ports that fits at least one run", () => {
  for (const bad of [
    "21000-21999",
    { from: 21000 },
    { from: 80, to: 2000 },
    { from: 21000, to: 70000 },
    { from: 21000, to: 21009 },
    { from: 21100, to: 21000 },
    { from: 21000.5, to: 21999 },
    { from: 21000, to: 21999, step: 2 },
  ]) {
    assert.throws(
      () => normalizeConfig({ ...minimal, runPorts: bad }),
      (e: unknown) => e instanceof ConfigError && /runPorts/.test((e as Error).message),
      JSON.stringify(bad),
    );
  }
  assert.throws(() => normalizeConfig({ ...minimal, perRunDatabase: "yes" }), /perRunDatabase/);
});
