import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeConfig } from "./config.mts";
import type { Notifier, NotifyEvent } from "./notify.mts";
import {
  ALL_NOTIFY_EVENTS,
  createNotifyGate,
  DEFAULT_NOTIFY_EVENTS,
  notifyCommandFor,
  notifyEventsPhrase,
} from "./notifygate.mts";

const minimal = { project: "demo", keychain: { githubToken: "g" } };

// The command and the webhook are recorded; `webhook` decides each post's
// outcome ("off" is a loop without a webhook).
function gate(options: { events?: NotifyEvent[]; webhook?: "off" | (() => boolean) } = {}) {
  const told: string[] = [];
  const messages: string[] = [];
  const posted: string[] = [];
  const command: Notifier = {
    send: async (event, message, run) => {
      told.push(`${event} ${run}`);
      messages.push(message);
    },
  };
  const outcome = options.webhook ?? (() => true);
  const notifier = createNotifyGate(command, {
    events: options.events,
    post:
      outcome === "off"
        ? undefined
        : async (event) => {
            posted.push(event);
            return outcome();
          },
  });
  return { notifier, told, messages, posted };
}

test("the default selection lets through the start, the end and what needs a human outside the webhook", async () => {
  const { notifier, told, posted } = gate();
  const quiet: NotifyEvent[] = [
    "issue-done",
    "issue-blocked",
    "review-started",
    "review-finished",
    "review-failed",
    "fix-started",
    "fix-finished",
    "fix-failed",
    "needs-human",
    "run-finished",
    "run-failed",
    "account-switch",
    "batch-summary",
  ];
  for (const event of quiet) await notifier.send(event, `${event} message`, "1/3");
  await notifier.heartbeat("1/3");
  assert.deepEqual(told, [], "none of these reaches the command while the webhook delivers");
  assert.deepEqual(posted, [...quiet, "heartbeat"], "the webhook still gets every event");

  await notifier.send("run-started", "Run 1/3 starting", "1/3");
  await notifier.send("limit-wait", "Every account is out", "1/3");
  await notifier.send("host-post-stop-failed", "supabase stop failed", "1/3");
  assert.deepEqual(told, ["run-started 1/3", "limit-wait 1/3", "host-post-stop-failed 1/3"]);
});

test("the default selection covers exactly the events the README names", () => {
  assert.deepEqual(
    [...DEFAULT_NOTIFY_EVENTS],
    [
      "run-started",
      "complete",
      "stopped",
      "limit-wait",
      "host-post-stop-failed",
      "webhook-failed",
      "supervisor-crashed",
    ],
  );
  for (const event of DEFAULT_NOTIFY_EVENTS) assert.ok(ALL_NOTIFY_EVENTS.includes(event));
});

test("run-started reaches the command once per loop, not once per run", async () => {
  const { notifier, told, posted } = gate();
  await notifier.send("run-started", "Run 1/3 starting", "1/3");
  await notifier.send("run-finished", "Run 1/3 finished", "1/3");
  await notifier.send("run-started", "Run 2/3 starting", "2/3");
  await notifier.send("run-started", "Run 3/3 starting", "3/3");
  assert.deepEqual(told, ["run-started 1/3"]);
  assert.equal(posted.filter((event) => event === "run-started").length, 3);
});

test("needs-human and run-failed stay out of the command when the webhook delivered them", async () => {
  const { notifier, told, posted } = gate();
  await notifier.send("needs-human", "PR #7 left to the merge pass", "1/3");
  await notifier.send("run-failed", "Run failed: boom", "1/3");
  assert.deepEqual(told, []);
  assert.deepEqual(posted, ["needs-human", "run-failed"]);
});

test("needs-human and run-failed reach the command when the webhook did not deliver them", async () => {
  const failing = gate({ webhook: () => false });
  await failing.notifier.send("needs-human", "PR #7 left to the merge pass", "1/3");
  await failing.notifier.send("run-failed", "Run failed: boom", "1/3");
  assert.deepEqual(failing.told, ["webhook-failed 1/3", "needs-human 1/3", "run-failed 1/3"]);
  assert.match(failing.messages[0], /did not take the needs-human event/);

  const without = gate({ webhook: "off" });
  await without.notifier.send("needs-human", "PR #7 left to the merge pass", "1/3");
  await without.notifier.send("run-failed", "Run failed: boom", "1/3");
  assert.deepEqual(without.told, ["needs-human 1/3", "run-failed 1/3"]);
});

test("a webhook outage is one webhook-failed, and a new outage after a delivered post is another", async () => {
  let up = false;
  const { notifier, told } = gate({ webhook: () => up });
  await notifier.send("issue-done", "one", "1/3");
  await notifier.heartbeat("1/3");
  await notifier.send("review-started", "two", "1/3");
  assert.deepEqual(told, ["webhook-failed 1/3"]);
  up = true;
  await notifier.heartbeat("1/3");
  up = false;
  await notifier.heartbeat("2/3");
  assert.deepEqual(told, ["webhook-failed 1/3", "webhook-failed 2/3"]);
});

test("the loop's end is one message: the terminal event with the batch summary", async () => {
  const { notifier, told, messages, posted } = gate();
  await notifier.send("run-started", "Run 1/3 starting", "1/3");
  await notifier.send("complete", "Agent reported COMPLETE, nothing left.", "1/3");
  await notifier.send("batch-summary", "Batch b: complete, backlog empty.\nMerged (0):", "1/3");
  assert.deepEqual(told, ["run-started 1/3"], "nothing goes out before the end");
  await notifier.end("complete, backlog empty", "1/3", true);
  assert.deepEqual(told, ["run-started 1/3", "complete 1/3"]);
  assert.equal(
    messages[1],
    "Agent reported COMPLETE, nothing left.\n\nBatch b: complete, backlog empty.\nMerged (0):",
  );
  assert.deepEqual(posted, ["run-started", "complete", "batch-summary"]);
});

test("a stop ends with stopped, and an end without a terminal event takes its name from the outcome", async () => {
  const stopped = gate();
  await stopped.notifier.send("stopped", "maxHours=2 reached; stopping.", "3/5");
  await stopped.notifier.send("batch-summary", "Batch b: stopped at maxHours.", "3/5");
  await stopped.notifier.end("stopped at maxHours", "3/5", false);
  assert.deepEqual(stopped.told, ["stopped 3/5"]);
  assert.equal(
    stopped.messages[0],
    "maxHours=2 reached; stopping.\n\nBatch b: stopped at maxHours.",
  );

  const reviewOnly = gate();
  await reviewOnly.notifier.send("batch-summary", "Batch b: review-only start finished.", "review");
  await reviewOnly.notifier.end("review-only start finished", "review", true);
  assert.deepEqual(reviewOnly.told, ["complete review"]);
  assert.equal(reviewOnly.messages[0], "Batch b: review-only start finished.");

  const early = gate();
  await early.notifier.end("stopped before the review", "review", false);
  assert.deepEqual(early.told, ["stopped review"]);
  assert.equal(early.messages[0], "Loop ended: stopped before the review.");
});

test("a theme's complete and summary between themes send nothing; the last theme's end does", async () => {
  const { notifier, told, messages } = gate();
  await notifier.send("run-started", "Run 1/3 starting", "1/3");
  await notifier.send("complete", "Theme a done, next b.", "1/3");
  await notifier.send("batch-summary", "Batch a: complete, theme done.", "1/3");
  await notifier.send("run-started", "Run 2/4 starting", "2/4");
  await notifier.send("complete", "Theme b done, nothing left.", "2/4");
  await notifier.send("batch-summary", "Batch b: complete, backlog empty.", "2/4");
  await notifier.end("complete, backlog empty", "2/4", true);
  assert.deepEqual(told, ["run-started 1/3", "complete 2/4"]);
  assert.equal(messages[1], "Theme b done, nothing left.\n\nBatch b: complete, backlog empty.");
});

test("notifyEvents replaces the default selection with the listed events, as the loop emits them", async () => {
  const { notifier, told, posted } = gate({
    events: ["issue-done", "needs-human", "run-started", "batch-summary"],
  });
  await notifier.send("run-started", "Run 1/2 starting", "1/2");
  await notifier.send("issue-done", "one", "1/2");
  await notifier.send("needs-human", "PR #7 left to the merge pass", "1/2");
  await notifier.send("limit-wait", "Every account is out", "1/2");
  await notifier.send("run-started", "Run 2/2 starting", "2/2");
  await notifier.send("complete", "done", "2/2");
  await notifier.send("batch-summary", "Batch b: complete.", "2/2");
  await notifier.end("complete, backlog empty", "2/2", true);
  await notifier.crashed("The supervisor crashed: boom", "2/2");
  assert.deepEqual(told, [
    "run-started 1/2",
    "issue-done 1/2",
    "needs-human 1/2",
    "run-started 2/2",
    "batch-summary 2/2",
  ]);
  assert.equal(posted.length, 7, "the webhook is not filtered");
});

test("notifyEvents decides about webhook-failed and supervisor-crashed too; an empty list is silence", async () => {
  const listed = gate({ events: ["webhook-failed", "supervisor-crashed"], webhook: () => false });
  await listed.notifier.send("run-started", "Run 1/2 starting", "1/2");
  await listed.notifier.send("needs-human", "PR #7", "1/2");
  await listed.notifier.crashed("The supervisor crashed: boom", "1/2");
  assert.deepEqual(listed.told, ["webhook-failed 1/2", "supervisor-crashed 1/2"]);

  const silent = gate({ events: [], webhook: () => false });
  await silent.notifier.send("run-started", "Run 1/2 starting", "1/2");
  await silent.notifier.send("stopped", "stop", "1/2");
  await silent.notifier.end("stopped", "1/2", false);
  await silent.notifier.crashed("The supervisor crashed: boom", "1/2");
  assert.deepEqual(silent.told, []);

  const byDefault = gate({ webhook: "off" });
  await byDefault.notifier.webhookOff("The webhook is configured but its secret is empty", "0/2");
  await byDefault.notifier.crashed("The supervisor crashed: boom", "1/2");
  assert.deepEqual(byDefault.told, ["webhook-failed 0/2", "supervisor-crashed 1/2"]);
});

test("a sender outside the loop follows the same selection", () => {
  const notify = "curl ntfy";
  assert.equal(notifyCommandFor({ notify }, "host-post-stop-failed"), notify);
  assert.equal(notifyCommandFor({ notify }, "issue-done"), undefined);
  assert.equal(
    notifyCommandFor({ notify, notifyEvents: ["issue-done"] }, "host-post-stop-failed"),
    undefined,
  );
  assert.equal(notifyCommandFor({ notify, notifyEvents: ["issue-done"] }, "issue-done"), notify);
  assert.equal(notifyCommandFor({}, "host-post-stop-failed"), undefined);
});

test("notifyEvents is optional, takes known event names only and drops repeats", () => {
  assert.equal(normalizeConfig(minimal).notifyEvents, undefined);
  assert.deepEqual(
    normalizeConfig({ ...minimal, notifyEvents: ["complete", "issue-done", "complete"] })
      .notifyEvents,
    ["complete", "issue-done"],
  );
  assert.deepEqual(normalizeConfig({ ...minimal, notifyEvents: [] }).notifyEvents, []);
  assert.throws(
    () => normalizeConfig({ ...minimal, notifyEvents: ["complete", "heartbeat", 3] }),
    /notifyEvents: unknown event "heartbeat", 3; the events are run-started, /,
  );
  assert.throws(() => normalizeConfig({ ...minimal, notifyEvents: "complete" }), /notifyEvents/);
});

test("check names the selection", () => {
  assert.match(notifyEventsPhrase(undefined), /^default events \(/);
  assert.equal(
    notifyEventsPhrase(["complete", "issue-done"]),
    "events complete, issue-done (notifyEvents)",
  );
  assert.equal(notifyEventsPhrase([]), "no events (notifyEvents is empty)");
});
