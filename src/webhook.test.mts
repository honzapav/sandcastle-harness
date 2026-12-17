import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { normalizeConfig } from "./config.mts";
import { redact } from "./secrets.mts";
import {
  createWebhook,
  loopEventBody,
  loopEventType,
  machineName,
  repoFromRemoteUrl,
  startHeartbeat,
  takeWebhookSecret,
  WEBHOOK_SECRET_ENV,
  webhookExportLines,
  webhookLine,
  webhookSignature,
} from "./webhook.mts";

const minimal = { project: "portuni", keychain: { githubToken: "sandcastle.portuni.github-pat" } };

interface Received {
  body: string;
  headers: IncomingHttpHeaders;
}

/** A local receiver: records each POST and answers with `status`, or never when `hang`. */
async function receiver(
  options: { status?: number; hang?: boolean } = {},
): Promise<{ url: string; received: Received[]; close: () => void }> {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      received.push({ body, headers: req.headers });
      if (options.hang) return;
      res.writeHead(options.status ?? 200).end("ok");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hooks/loop`,
    received,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

test("config accepts a webhook block with a URL and the Keychain service of its secret", () => {
  assert.equal(normalizeConfig(minimal).webhook, undefined);
  const c = normalizeConfig({
    ...minimal,
    webhook: {
      url: "https://gh-sync.tempo.ooo/hooks/loop",
      secretKeychainService: "sandcastle.loop-webhook.secret",
    },
  });
  assert.deepEqual(c.webhook, {
    url: "https://gh-sync.tempo.ooo/hooks/loop",
    secretKeychainService: "sandcastle.loop-webhook.secret",
  });
});

test("config refuses a webhook secret in the file, a non-URL and unknown keys", () => {
  const withWebhookBlock = (webhook: unknown) => () => normalizeConfig({ ...minimal, webhook });
  assert.throws(withWebhookBlock({ url: "https://x/hooks/loop" }), /webhook.secretKeychainService/);
  assert.throws(withWebhookBlock({ url: "ftp://x", secretKeychainService: "s" }), /http\(s\) URL/);
  assert.throws(
    withWebhookBlock({ url: "https://x", secretKeychainService: "s", secret: "plain" }),
    /webhook secrets are read from the Keychain/,
  );
  assert.throws(
    withWebhookBlock({ url: "https://x", secretKeychainService: "s", retries: 3 }),
    /unknown webhook key: webhook.retries/,
  );
  assert.throws(withWebhookBlock("https://x"), /webhook must be an object/);
});

test("the signature is sha256= and the hex HMAC-SHA256 of the raw body", () => {
  const raw = '{"typ":"heartbeat"}';
  const hex = createHmac("sha256", "s3cret").update(raw).digest("hex");
  assert.equal(webhookSignature(raw, "s3cret"), `sha256=${hex}`);
});

test("posts the JSON body signed over the exact bytes it sends", async () => {
  const server = await receiver();
  try {
    const webhook = createWebhook({ url: server.url, secret: "s3cret" });
    const delivered = await webhook.post({
      typ: "run-started",
      repo: "honzapav/portuni",
      zprava: "Běží ✓",
    });
    assert.equal(delivered, true);
    assert.equal(server.received.length, 1);
    const [{ body, headers }] = server.received;
    assert.deepEqual(JSON.parse(body), {
      typ: "run-started",
      repo: "honzapav/portuni",
      zprava: "Běží ✓",
    });
    assert.equal(headers["content-type"], "application/json");
    assert.equal(headers["x-sandcastle-signature"], webhookSignature(body, "s3cret"));
  } finally {
    server.close();
  }
});

test("posts are delivered one after another, in the order they were made", async () => {
  const server = await receiver();
  try {
    const webhook = createWebhook({ url: server.url, secret: "s" });
    await Promise.all([1, 2, 3, 4].map((n) => webhook.post({ n })));
    assert.deepEqual(
      server.received.map((r) => JSON.parse(r.body).n),
      [1, 2, 3, 4],
    );
  } finally {
    server.close();
  }
});

test("a failing webhook resolves and is logged, the next post still goes out", async () => {
  const server = await receiver({ status: 500 });
  try {
    const warnings: string[] = [];
    const webhook = createWebhook(
      { url: server.url, secret: "s" },
      { warn: (m) => warnings.push(m) },
    );
    await webhook.post({ typ: "run-started" });
    await webhook.post({ typ: "heartbeat" });
    assert.equal(server.received.length, 2);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /webhook .*HTTP 500.*the loop continues/);
  } finally {
    server.close();
  }
  const warnings: string[] = [];
  const unreachable = createWebhook(
    { url: "http://127.0.0.1:1/hooks/loop", secret: "s" },
    { warn: (m) => warnings.push(m) },
  );
  assert.equal(await unreachable.post({ typ: "run-started" }), false);
  assert.equal(warnings.length, 1);
});

test("a hanging webhook is cut at the timeout and does not delay the caller", async () => {
  const server = await receiver({ hang: true });
  try {
    const warnings: string[] = [];
    const webhook = createWebhook(
      { url: server.url, secret: "s" },
      { timeoutMs: 100, warn: (m) => warnings.push(m) },
    );
    const started = Date.now();
    await webhook.post({ typ: "heartbeat" });
    assert.ok(Date.now() - started < 2000, "post should resolve at the timeout");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /webhook/);
  } finally {
    server.close();
  }
});

test("without a target post is a no-op", async () => {
  const warnings: string[] = [];
  const webhook = createWebhook(undefined, { warn: (m) => warnings.push(m) });
  assert.equal(await webhook.post({ typ: "run-started" }), false);
  assert.deepEqual(warnings, []);
});

test("the event body carries the receiver's fields next to the harness event", () => {
  const body = loopEventBody(
    { event: "issue-done", message: "iteration 1/1 issue=#12", run: "1/24" },
    {
      project: "portuni",
      repo: "honzapav/portuni",
      machine: "honzas-macbook-pro",
      branch: "backlog/2026-09-27",
      runTag: "1218000000000001",
    },
    { prUrl: "https://github.com/honzapav/portuni/pull/9", progress: "3/7", costUsd: 1.25 },
    new Date("2026-09-27T10:00:00.000Z"),
  );
  assert.deepEqual(body, {
    typ: "issue-done",
    udalost: "issue-done",
    zprava: "iteration 1/1 issue=#12",
    beh: "1/24",
    projekt: "portuni",
    repo: "honzapav/portuni",
    stroj: "honzas-macbook-pro",
    vetev: "backlog/2026-09-27",
    pr_url: "https://github.com/honzapav/portuni/pull/9",
    znacka_behu: "1218000000000001",
    postup: "3/7",
    cena_usd: 1.25,
    cas: "2026-09-27T10:00:00.000Z",
  });
});

test("unknown parts stay out of the body, ok goes on batch-summary, the run tag is never missing", () => {
  const ctx = {
    project: "portuni",
    repo: "honzapav/portuni",
    machine: "m",
    branch: "b",
    runTag: "",
  };
  const at = new Date("2026-09-27T10:00:00.000Z");
  const plain = loopEventBody({ event: "heartbeat", message: "", run: "2/24" }, ctx, {}, at);
  assert.equal(plain.znacka_behu, "");
  for (const key of ["pr_url", "postup", "cena_usd", "ok", "duvod"])
    assert.ok(!(key in plain), key);
  const summary = loopEventBody(
    { event: "batch-summary", message: "Batch b: complete", run: "2/24", ok: true },
    ctx,
    {},
    at,
  );
  assert.equal(summary.ok, true);
  assert.ok(!("duvod" in summary));
  const empty = loopEventBody(
    {
      event: "batch-summary",
      message: "Batch b: complete",
      run: "2/24",
      ok: true,
      reason: "Empty batch: b has no change against main. #4 waits for #3 (open).",
    },
    ctx,
    {},
    at,
  );
  assert.equal(empty.duvod, "Empty batch: b has no change against main. #4 waits for #3 (open).");
  assert.ok(!("blokovano" in empty) && !("blokace_selhala" in empty));
  const blocked = loopEventBody(
    {
      event: "batch-summary",
      message: "Batch b: complete",
      run: "2/24",
      ok: true,
      blocked: [3],
      blockFailed: [4],
    },
    ctx,
    {},
    at,
  );
  assert.deepEqual(blocked.blokovano, [3]);
  assert.deepEqual(blocked.blokace_selhala, [4]);
  const none = loopEventBody(
    { event: "batch-summary", message: "m", run: "2/24", ok: true, blocked: [], blockFailed: [] },
    ctx,
    {},
    at,
  );
  assert.ok(!("blokovano" in none) && !("blokace_selhala" in none));
});

test("event types follow the receiver: stopped is stop, the rest keep their names", () => {
  assert.equal(loopEventType("stopped"), "stop");
  for (const event of [
    "run-started",
    "issue-done",
    "needs-human",
    "batch-summary",
    "heartbeat",
    "run-failed",
  ] as const)
    assert.equal(loopEventType(event), event);
});

test("the heartbeat beats at its interval until it is stopped", () => {
  let tick: (() => void) | undefined;
  let intervalMs = 0;
  let cleared = false;
  let beats = 0;
  const stop = startHeartbeat(
    () => {
      beats++;
    },
    {
      every: (ms, fn) => {
        intervalMs = ms;
        tick = fn;
        return () => {
          cleared = true;
        };
      },
    },
  );
  assert.equal(intervalMs, 10 * 60_000);
  tick?.();
  tick?.();
  assert.equal(beats, 2);
  stop();
  assert.equal(cleared, true);
  stop();
});

test("the default heartbeat timer does not keep the process alive and stops", async () => {
  let beats = 0;
  const stop = startHeartbeat(
    () => {
      beats++;
    },
    { intervalMs: 5 },
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  stop();
  const seen = beats;
  assert.ok(seen > 0);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(beats, seen);
});

test("the webhook secret is taken out of the environment the agent inherits", () => {
  const env: NodeJS.ProcessEnv = { [WEBHOOK_SECRET_ENV]: "s3cret", OTHER: "x" };
  assert.equal(takeWebhookSecret(env), "s3cret");
  assert.equal(env[WEBHOOK_SECRET_ENV], undefined);
  assert.equal(env.OTHER, "x");
  assert.equal(takeWebhookSecret({}), undefined);
});

test("the machine name drops the .local suffix macOS adds", () => {
  assert.equal(machineName("Honzas-MacBook-Pro.local"), "Honzas-MacBook-Pro");
  assert.equal(machineName("loop-box"), "loop-box");
});

test("check says where the webhook posts and where its secret comes from", () => {
  assert.equal(webhookLine(normalizeConfig(minimal)), "Webhook: off (no 'webhook' in the config).");
  assert.equal(
    webhookLine(
      normalizeConfig({
        ...minimal,
        webhook: { url: "https://gh-sync.tempo.ooo/hooks/loop", secretKeychainService: "s.hook" },
      }),
    ),
    "Webhook: on, every event and a heartbeat every 10 min to https://gh-sync.tempo.ooo/hooks/loop, signed with the secret from Keychain s.hook (value never printed).",
  );
});

test("the launcher reads the webhook secret inside the tmux command and refuses an empty one", () => {
  assert.deepEqual(webhookExportLines(normalizeConfig(minimal), "log"), []);
  const lines = webhookExportLines(
    normalizeConfig({
      ...minimal,
      webhook: { url: "https://x/hooks/loop", secretKeychainService: "sandcastle.loop-webhook" },
    }),
    ".sandcastle/logs/loop.log",
    "darwin",
  );
  assert.equal(
    lines[0],
    `export ${WEBHOOK_SECRET_ENV}="$(security find-generic-password -s 'sandcastle.loop-webhook' -w)"`,
  );
  assert.equal(lines[1], `if [ -z "$${WEBHOOK_SECRET_ENV}" ]; then`);
  assert.match(
    lines[2],
    /webhook secret \(sandcastle\.loop-webhook\).*tee -a \.sandcastle\/logs\/loop\.log/,
  );
  assert.equal(lines[3], "  exit 1");
  assert.equal(lines[4], "fi");
});

test("repo falls back to owner/name from the origin URL", () => {
  for (const url of [
    "https://github.com/honzapav/portuni.git",
    "https://github.com/honzapav/portuni",
    "https://x-access-token:abc@github.com/honzapav/portuni.git",
    "git@github.com:honzapav/portuni.git",
    "ssh://git@github.com/honzapav/portuni",
  ])
    assert.equal(repoFromRemoteUrl(url), "honzapav/portuni", url);
  assert.equal(repoFromRemoteUrl("/local/path/repo"), "");
  assert.equal(repoFromRemoteUrl(""), "");
});

test("the webhook secret is redacted once the loop holds it", () => {
  takeWebhookSecret({ [WEBHOOK_SECRET_ENV]: "hook-signing-secret-91" });
  assert.equal(redact("signed with hook-signing-secret-91"), "signed with [redacted]");
});
