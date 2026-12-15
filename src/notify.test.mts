import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeConfig } from "./config.mts";
import { createNotifier, notifyLine } from "./notify.mts";

const ctx = { project: "portuni", branch: "backlog/2026-09-01" };

test("runs the command with the event environment", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "notify-")), "env.txt");
  const notifier = createNotifier(
    `printf '%s|%s|%s|%s|%s' "$SANDCASTLE_EVENT" "$SANDCASTLE_MESSAGE" "$SANDCASTLE_PROJECT" "$SANDCASTLE_BRANCH" "$SANDCASTLE_RUN" > ${out}`,
    ctx,
  );
  await notifier.send("run-started", "Run 1/24 starting", "1/24");
  assert.equal(
    readFileSync(out, "utf8"),
    "run-started|Run 1/24 starting|portuni|backlog/2026-09-01|1/24",
  );
});

test("without a command send is a no-op", async () => {
  const warnings: string[] = [];
  const notifier = createNotifier(undefined, ctx, { warn: (m) => warnings.push(m) });
  await notifier.send("complete", "done", "1/24");
  assert.deepEqual(warnings, []);
});

test("a failing command resolves and warns once per run", async () => {
  const warnings: string[] = [];
  const notifier = createNotifier("exit 7", ctx, { warn: (m) => warnings.push(m) });
  await notifier.send("run-started", "starting", "1/24");
  await notifier.send("run-finished", "finished", "1/24");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /notify/);
  await notifier.send("run-started", "starting", "2/24");
  assert.equal(warnings.length, 2);
});

test("a hanging command is killed at the timeout and does not delay the caller", async () => {
  const warnings: string[] = [];
  const notifier = createNotifier("sleep 30", ctx, {
    timeoutMs: 100,
    warn: (m) => warnings.push(m),
  });
  const started = Date.now();
  await notifier.send("limit-wait", "waiting", "1/24");
  assert.ok(Date.now() - started < 2000, "send should resolve at the timeout, not after the sleep");
  assert.equal(warnings.length, 1);
});

test("notify secrets reach the command's environment", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "notify-")), "topic.txt");
  const notifier = createNotifier(`printf '%s' "$NTFY_TOPIC" > ${out}`, ctx, {
    env: { NTFY_TOPIC: "t-secret" },
  });
  await notifier.send("complete", "done", "1/24");
  assert.equal(readFileSync(out, "utf8"), "t-secret");
});

test("check warns about an ntfy topic in plain text, not about one from the Keychain", () => {
  const base = { project: "demo", keychain: { githubToken: "g" } };
  assert.equal(notifyLine(normalizeConfig(base)), "Notify: off (no 'notify' in the config).");
  const plain = notifyLine(
    normalizeConfig({
      ...base,
      notify: 'curl -d "$SANDCASTLE_MESSAGE" https://ntfy.sh/my-topic-1',
    }),
  );
  assert.match(plain, /Warning: .*ntfy\.sh\/my-topic-1/);
  const kept = notifyLine(
    normalizeConfig({
      ...base,
      keychain: { ...base.keychain, notifySecrets: { NTFY_TOPIC: "sandcastle.ntfy.topic" } },
      notify: 'curl -d "$SANDCASTLE_MESSAGE" https://ntfy.sh/$NTFY_TOPIC',
    }),
  );
  assert.equal(
    kept,
    "Notify: on with NTFY_TOPIC from the Keychain (keychain.notifySecrets, values never printed), default events (the loop's start, its end, and what needs a human and reaches no webhook).",
  );
  assert.equal(
    notifyLine(normalizeConfig({ ...base, notify: "true", notifyEvents: ["complete", "stopped"] })),
    "Notify: on, events complete, stopped (notifyEvents).",
  );
});
