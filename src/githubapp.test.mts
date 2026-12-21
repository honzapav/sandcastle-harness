import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  appJwt,
  GITHUB_APP_KEY_ENV,
  type GithubAppConfig,
  ghConfigDir,
  ghConfigFiles,
  issueInstallationToken,
  normalizePrivateKey,
  revokeInstallationToken,
  SANDBOX_GH_CONFIG_DIR,
  startGithubAuth,
  TOKEN_CHECK_EVERY_MS,
  TOKEN_PERMISSIONS,
  writeGhConfig,
} from "./githubapp.mts";
import { redact } from "./secrets.mts";

// GitHub hands out PKCS#1 keys ("BEGIN RSA PRIVATE KEY").
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

const APP: GithubAppConfig = {
  slug: "firebird-aiq-agent",
  appId: "6169637",
  installationId: "191716787",
  privateKeyKeychainService: "aiq.github.app.firebird.private-key",
};

const NOW = Date.parse("2026-12-12T08:00:00Z");
const HOUR = 3_600_000;

const decode = (part: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

// The one-line forms the Keychain may hold the key in.
const KEY_ROWS: [string, string][] = [
  ["PEM as downloaded", PEM],
  ["PEM without line breaks", PEM.replace(/\n/g, "")],
  ["base64 of the PEM", Buffer.from(PEM).toString("base64")],
  ["hex, as security -w prints a value with line breaks", Buffer.from(PEM).toString("hex")],
  ["PEM with surrounding whitespace", `\n  ${PEM}  \n`],
];

for (const [name, raw] of KEY_ROWS) {
  test(`normalizePrivateKey: ${name}`, () => {
    assert.equal(normalizePrivateKey(raw), PEM);
  });
}

test("normalizePrivateKey refuses what is not a key", () => {
  assert.throws(() => normalizePrivateKey("ghp_notakey"), /not a PEM key/);
  assert.throws(() => normalizePrivateKey(""), /not a PEM key/);
});

test("appJwt: RS256, signed with the key, issued a minute back, under ten minutes", () => {
  const [header, payload, signature] = appJwt(APP.appId, PEM, NOW).split(".");
  assert.deepEqual(decode(header), { alg: "RS256", typ: "JWT" });
  const claims = decode(payload);
  assert.equal(claims.iss, "6169637");
  assert.equal(claims.iat, NOW / 1000 - 60);
  assert.equal(claims.exp, NOW / 1000 - 60 + 540);
  const signed = verify(
    "sha256",
    Buffer.from(`${header}.${payload}`),
    publicKey,
    Buffer.from(signature, "base64url"),
  );
  assert.equal(signed, true);
});

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(calls: Call[], answers: (() => Response)[]): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const answer = answers.shift();
    assert.ok(answer, "unexpected fetch");
    return answer();
  }) as unknown as typeof fetch;
}

const issued = (token: string, expiresAtMs: number) => () =>
  new Response(JSON.stringify({ token, expires_at: new Date(expiresAtMs).toISOString() }), {
    status: 201,
  });

test("issueInstallationToken posts the App JWT to the installation's access_tokens", async () => {
  const calls: Call[] = [];
  const token = await issueInstallationToken(APP, PEM, {
    fetch: fakeFetch(calls, [issued("ghs_one", NOW + HOUR)]),
    now: () => NOW,
  });
  assert.deepEqual(token, { token: "ghs_one", expiresAtMs: NOW + HOUR });
  assert.equal(calls[0].url, "https://api.github.com/app/installations/191716787/access_tokens");
  assert.equal(calls[0].init.method, "POST");
  const headers = calls[0].init.headers as Record<string, string>;
  const jwt = headers.authorization.replace(/^Bearer /, "");
  assert.equal(jwt, appJwt(APP.appId, PEM, NOW));
});

const FAILED_ISSUE_ROWS: [string, () => Response, RegExp][] = [
  [
    "an HTTP error names the status and GitHub's message",
    () => new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 }),
    /App firebird-aiq-agent: HTTP 401 Bad credentials/,
  ],
  [
    "a body that is not JSON is quoted",
    () => new Response("upstream down", { status: 502 }),
    /HTTP 502 upstream down/,
  ],
  ["a response without a token", () => new Response("{}", { status: 201 }), /no usable token/],
  [
    "a token that could break the YAML it lands in",
    issued("ghs_x\n  user: other", NOW + HOUR),
    /no usable token/,
  ],
];

for (const [name, answer, error] of FAILED_ISSUE_ROWS) {
  test(`issueInstallationToken fails: ${name}`, async () => {
    await assert.rejects(
      issueInstallationToken(APP, PEM, { fetch: fakeFetch([], [answer]), now: () => NOW }),
      error,
    );
  });
}

test("a missing expiry counts as one hour from now", async () => {
  const answer = () => new Response(JSON.stringify({ token: "ghs_one" }), { status: 201 });
  const token = await issueInstallationToken(APP, PEM, {
    fetch: fakeFetch([], [answer]),
    now: () => NOW,
  });
  assert.equal(token.expiresAtMs, NOW + HOUR);
});

test("gh config: migrated config.yml, token for github.com as x-access-token", () => {
  const files = ghConfigFiles("ghs_abc");
  assert.equal(files["config.yml"], 'version: "1"\n');
  assert.match(
    files["hosts.yml"],
    /^github\.com:\n {4}users:\n {8}x-access-token:\n {12}oauth_token: ghs_abc\n/,
  );
  assert.match(files["hosts.yml"], /\n {4}oauth_token: ghs_abc\n {4}user: x-access-token\n$/);
  assert.throws(() => ghConfigFiles("ghs_a b"), /unexpected characters/);
});

const tempDir = (): string => mkdtempSync(join(tmpdir(), "githubapp-"));

test("writeGhConfig creates the directory and replaces the token, owner-only", () => {
  const dir = join(tempDir(), "gh");
  writeGhConfig(dir, "ghs_one");
  writeGhConfig(dir, "ghs_two");
  const hosts = readFileSync(join(dir, "hosts.yml"), "utf8");
  assert.match(hosts, /ghs_two/);
  assert.doesNotMatch(hosts, /ghs_one/);
  assert.equal(statSync(join(dir, "hosts.yml")).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(existsSync(join(dir, ".hosts.yml.tmp")), false);
});

test("ghConfigDir is per project under the home", () => {
  assert.equal(
    ghConfigDir("portuni", "/Users/me"),
    "/Users/me/.cache/sandcastle/github-app/portuni",
  );
});

test("without an App the launcher's GH_TOKEN goes to the agent", async () => {
  const auth = await startGithubAuth(
    { project: "p", sandbox: "docker" },
    { env: { GH_TOKEN: "github_pat_x" }, log: () => {} },
  );
  assert.deepEqual(auth.agentEnv, { GH_TOKEN: "github_pat_x" });
  assert.deepEqual(auth.mounts, []);
});

test("without an App an empty GH_TOKEN refuses the start", async () => {
  await assert.rejects(
    startGithubAuth({ project: "p", sandbox: "docker" }, { env: {}, log: () => {} }),
    /GH_TOKEN is not set/,
  );
});

interface Harness {
  env: NodeJS.ProcessEnv;
  dir: string;
  lines: string[];
  calls: Call[];
  tick: () => void;
  clock: { now: number };
  stopped: { value: boolean };
  answers: (() => Response)[];
}

function appHarness(answers: (() => Response)[], key: string = PEM): Harness {
  const h: Harness = {
    env: { [GITHUB_APP_KEY_ENV]: key, GH_TOKEN: "stale" },
    dir: join(tempDir(), "gh"),
    lines: [],
    calls: [],
    tick: () => assert.fail("no renewal timer"),
    clock: { now: NOW },
    stopped: { value: false },
    answers,
  };
  return h;
}

function startApp(
  h: Harness,
  sandbox: "docker" | "host" = "docker",
  onRefused?: (message: string) => void,
) {
  return startGithubAuth(
    { project: "p", sandbox, githubApp: APP },
    {
      onRefused,
      env: h.env,
      dir: h.dir,
      repository: "honzapav/portuni",
      log: (line) => h.lines.push(line),
      fetch: fakeFetch(h.calls, h.answers),
      now: () => h.clock.now,
      every: (ms, fn) => {
        assert.equal(ms, TOKEN_CHECK_EVERY_MS);
        h.tick = fn;
        return () => {
          h.stopped.value = true;
        };
      },
    },
  );
}

const hostsToken = (dir: string): string | undefined =>
  readFileSync(join(dir, "hosts.yml"), "utf8").match(/ {4}oauth_token: (\S+)\n {4}user/)?.[1];

// Lets the renewal started by a tick settle.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("with an App: the key leaves the environment, the token goes to GH_TOKEN and gh's config", async () => {
  const h = appHarness([issued("ghs_one", NOW + HOUR)]);
  const auth = await startApp(h);
  assert.equal(h.env[GITHUB_APP_KEY_ENV], undefined);
  assert.equal(h.env.GH_TOKEN, "ghs_one");
  assert.equal(hostsToken(h.dir), "ghs_one");
  assert.deepEqual(auth.agentEnv, {
    GH_TOKEN: "",
    GH_CONFIG_DIR: SANDBOX_GH_CONFIG_DIR,
    GH_NO_UPDATE_NOTIFIER: "1",
  });
  assert.deepEqual(auth.mounts, [
    { hostPath: h.dir, sandboxPath: SANDBOX_GH_CONFIG_DIR, readonly: true },
  ]);
  assert.match(h.lines.join("\n"), /installation token of App firebird-aiq-agent/);
  auth.stop();
  assert.equal(h.stopped.value, true);
  assert.equal(existsSync(h.dir), false);
});

test("with an App in host mode the agent reads the host directory, nothing is mounted", async () => {
  const h = appHarness([issued("ghs_one", NOW + HOUR)]);
  const auth = await startApp(h, "host");
  assert.equal(auth.agentEnv.GH_CONFIG_DIR, h.dir);
  assert.equal(auth.agentEnv.GH_TOKEN, "");
  assert.deepEqual(auth.mounts, []);
});

test("the token is renewed once less than 20 minutes are left, not before", async () => {
  const h = appHarness([issued("ghs_one", NOW + HOUR), issued("ghs_two", NOW + 2 * HOUR)]);
  await startApp(h);
  h.clock.now = NOW + 35 * 60_000;
  h.tick();
  await settle();
  assert.equal(h.calls.length, 1);
  h.clock.now = NOW + 45 * 60_000;
  h.tick();
  await settle();
  assert.equal(h.calls.length, 2);
  assert.equal(h.env.GH_TOKEN, "ghs_two");
  assert.equal(hostsToken(h.dir), "ghs_two");
  assert.match(h.lines.join("\n"), /token of App firebird-aiq-agent renewed/);
});

test("ticks while a renewal is under way start no second one", async () => {
  const h = appHarness([issued("ghs_one", NOW + HOUR), issued("ghs_two", NOW + 2 * HOUR)]);
  await startApp(h);
  h.clock.now = NOW + 50 * 60_000;
  h.tick();
  h.tick();
  await settle();
  assert.equal(h.calls.length, 2);
  assert.equal(h.env.GH_TOKEN, "ghs_two");
});

test("a failed renewal keeps the token, logs, and the next tick tries again", async () => {
  const refused = () => new Response(JSON.stringify({ message: "boom" }), { status: 500 });
  const h = appHarness([
    issued("ghs_one", NOW + HOUR),
    refused,
    issued("ghs_three", NOW + 2 * HOUR),
  ]);
  await startApp(h);
  h.clock.now = NOW + 50 * 60_000;
  h.tick();
  await settle();
  assert.equal(h.env.GH_TOKEN, "ghs_one");
  assert.equal(hostsToken(h.dir), "ghs_one");
  assert.match(
    h.lines.join("\n"),
    /renewing the token of App firebird-aiq-agent failed: .*HTTP 500 boom/,
  );
  h.tick();
  await settle();
  assert.equal(h.env.GH_TOKEN, "ghs_three");
});

test("with an App a missing key refuses the start and names the Keychain entry", async () => {
  const h = appHarness([]);
  h.env[GITHUB_APP_KEY_ENV] = "";
  await assert.rejects(startApp(h), /aiq\.github\.app\.firebird\.private-key/);
});

test("with an App a key that is no key refuses the start, and leaves the environment", async () => {
  const h = appHarness([], "not-a-key");
  await assert.rejects(startApp(h), /not a PEM key/);
  assert.equal(h.env[GITHUB_APP_KEY_ENV], undefined);
});

test("with an App a refused first token refuses the start", async () => {
  const h = appHarness([() => new Response("{}", { status: 404 })]);
  await assert.rejects(startApp(h), /HTTP 404/);
  assert.equal(h.env.GH_TOKEN, "stale");
});

test("the App's token is issued for the loop's repo and the configured ones only", async () => {
  const h = appHarness([issued("ghs_one", NOW + HOUR)]);
  await startGithubAuth(
    { project: "p", sandbox: "docker", githubApp: { ...APP, repositories: ["shared", "portuni"] } },
    {
      env: h.env,
      dir: h.dir,
      repository: "honzapav/portuni",
      log: (line) => h.lines.push(line),
      fetch: fakeFetch(h.calls, h.answers),
      now: () => NOW,
      every: () => () => {},
    },
  );
  assert.deepEqual(JSON.parse(String(h.calls[0].init.body)), {
    repositories: ["portuni", "shared"],
    permissions: TOKEN_PERMISSIONS,
  });
  assert.match(h.lines[0], /for portuni, shared,/);
});

test("an App start without a GitHub origin is refused before any token is issued", async () => {
  const h = appHarness([]);
  await assert.rejects(
    startGithubAuth(
      { project: "p", sandbox: "docker", githubApp: APP },
      { env: h.env, dir: h.dir, log: () => {}, fetch: fakeFetch(h.calls, h.answers) },
    ),
    /cannot be limited/,
  );
  assert.equal(h.calls.length, 0);
});

test("revoke deletes the current token at GitHub and reports a refusal", async () => {
  const h = appHarness([
    issued("ghs_one", NOW + HOUR),
    () => new Response(null, { status: 204 }),
    () => new Response("{}", { status: 401 }),
  ]);
  const auth = await startApp(h);
  await auth.revoke?.();
  assert.equal(h.calls[1].url, "https://api.github.com/installation/token");
  assert.equal(h.calls[1].init.method, "DELETE");
  assert.equal((h.calls[1].init.headers as Record<string, string>).authorization, "Bearer ghs_one");
  assert.equal(h.lines.length, 1);
  await auth.revoke?.();
  assert.match(h.lines[1], /could not be revoked/);
});

test("revokeInstallationToken survives a network failure", async () => {
  const failing = (() => Promise.reject(new Error("offline"))) as unknown as typeof fetch;
  assert.equal(await revokeInstallationToken("ghs_one", { fetch: failing }), false);
});

test("every installation token issued stays redacted, the one before a renewal included", async () => {
  const first = "ghs_firstInstallationToken";
  const second = "ghs_secondInstallationToken";
  const h = appHarness([issued(first, NOW + HOUR), issued(second, NOW + 2 * HOUR)]);
  await startApp(h);
  h.clock.now = NOW + 45 * 60_000;
  h.tick();
  await settle();
  assert.equal(h.env.GH_TOKEN, second);
  // The first token is valid until it expires and may still be in the agent's output.
  assert.equal(redact(`old ${first}, new ${second}`), "old [redacted], new [redacted]");
});

// The App may hold more rights than the loop's token gets (actions: write,
// for a process outside the harness): the token is asked for by name.
const withPermissions = (token: string, permissions: Record<string, string>) => () =>
  new Response(
    JSON.stringify({ token, expires_at: new Date(NOW + HOUR).toISOString(), permissions }),
    { status: 201 },
  );
const notGranted = () =>
  new Response(
    JSON.stringify({ message: "The permissions requested are not granted to this installation." }),
    { status: 422 },
  );
const installation = (permissions: Record<string, string>) => () =>
  new Response(JSON.stringify({ id: 1, permissions }), { status: 200 });
const bodyOf = (call: Call): { permissions?: Record<string, string> } =>
  JSON.parse(String(call.init.body));

test("a token is asked for with the loop's permissions only: actions at most read, never workflows", async () => {
  const calls: Call[] = [];
  await issueInstallationToken(APP, PEM, {
    fetch: fakeFetch(calls, [withPermissions("ghs_one", { ...TOKEN_PERMISSIONS })]),
    now: () => NOW,
  });
  assert.deepEqual(bodyOf(calls[0]), { permissions: TOKEN_PERMISSIONS });
  assert.deepEqual(TOKEN_PERMISSIONS, {
    contents: "write",
    issues: "write",
    pull_requests: "write",
    actions: "read",
    checks: "read",
    statuses: "read",
    metadata: "read",
  });
});

for (const [name, permissions] of [
  ["actions: write", { contents: "write", actions: "write" }],
  ["actions: admin", { contents: "write", actions: "admin" }],
  ["workflows", { contents: "write", workflows: "write" }],
] as [string, Record<string, string>][]) {
  test(`a token that carries ${name} is revoked and refuses the start`, async () => {
    const h = appHarness([
      withPermissions("ghs_wide", permissions),
      () => new Response(null, { status: 204 }),
    ]);
    await assert.rejects(startApp(h), /carries (actions|workflows): (write|admin).*thrown away/);
    assert.equal(h.env.GH_TOKEN, "stale");
    assert.equal(existsSync(h.dir), false);
    assert.equal(h.calls[1].init.method, "DELETE");
    assert.equal(
      (h.calls[1].init.headers as Record<string, string>).authorization,
      "Bearer ghs_wide",
    );
  });
}

test("an App that lacks a permission gets a token of what it has, asked for by name", async () => {
  const h = appHarness([
    notGranted,
    installation({
      metadata: "read",
      contents: "write",
      issues: "write",
      pull_requests: "write",
      actions: "write",
      workflows: "write",
      checks: "write",
    }),
    withPermissions("ghs_one", { contents: "write", actions: "read" }),
  ]);
  await startApp(h);
  assert.equal(h.calls[1].url, "https://api.github.com/app/installations/191716787");
  assert.equal(h.calls[1].init.method, "GET");
  assert.deepEqual(bodyOf(h.calls[2]), {
    repositories: ["portuni"],
    permissions: {
      contents: "write",
      issues: "write",
      pull_requests: "write",
      actions: "read",
      checks: "read",
      metadata: "read",
    },
  });
  assert.equal(h.env.GH_TOKEN, "ghs_one");
  assert.match(h.lines.join("\n"), /does not grant statuses: read/);
});

test("an App with read where the loop writes gets a token that reads", async () => {
  const calls: Call[] = [];
  await issueInstallationToken(APP, PEM, {
    fetch: fakeFetch(calls, [
      notGranted,
      installation({ metadata: "read", contents: "read", issues: "admin" }),
      withPermissions("ghs_one", { contents: "read" }),
    ]),
    now: () => NOW,
  });
  assert.deepEqual(bodyOf(calls[2]).permissions, {
    contents: "read",
    issues: "write",
    metadata: "read",
  });
});

test("a refusal the permissions do not explain issues no token, and none without permissions", async () => {
  for (const second of [
    installation({ ...TOKEN_PERMISSIONS }),
    installation({}),
    () => new Response("{}", { status: 500 }),
  ]) {
    const calls: Call[] = [];
    await assert.rejects(
      issueInstallationToken(APP, PEM, {
        fetch: fakeFetch(calls, [notGranted, second]),
        now: () => NOW,
      }),
      /HTTP 422 The permissions requested/,
    );
    const posts = calls.filter((call) => call.init.method === "POST");
    assert.deepEqual(posts.map(bodyOf), [{ permissions: TOKEN_PERMISSIONS }]);
  }
});

test("a renewed token with a forbidden permission is revoked, the old one stays and the loop is told", async () => {
  const h = appHarness([
    issued("ghs_one", NOW + HOUR),
    withPermissions("ghs_wide", { actions: "write" }),
    () => new Response(null, { status: 204 }),
  ]);
  const refused: string[] = [];
  await startApp(h, "docker", (message) => refused.push(message));
  h.clock.now = NOW + 45 * 60_000;
  h.tick();
  await settle();
  assert.equal(h.env.GH_TOKEN, "ghs_one");
  assert.equal(hostsToken(h.dir), "ghs_one");
  assert.equal(h.calls[2].init.method, "DELETE");
  assert.equal(refused.length, 1);
  assert.match(refused[0] ?? "", /carries actions: write/);
  // The renewal is over: another tick asks for nothing.
  h.tick();
  await settle();
  assert.equal(h.calls.length, 3);
});
