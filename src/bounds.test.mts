import assert from "node:assert/strict";
import { test } from "node:test";
import { IterationWatcher, isStuck, nextStuckState, type StreamEvent } from "./bounds.mts";
import { COMPLETE_SIGNAL, ISSUE_DONE_SIGNAL } from "./prompt.mts";

const bash = (command: string): StreamEvent => ({
  type: "toolCall",
  name: "Bash",
  formattedArgs: command,
});
const text = (message: string): StreamEvent => ({ type: "text", message });

test("the watcher names the issue an iteration picked", () => {
  const watcher = new IterationWatcher();
  watcher.see(text("Let me look at the backlog."));
  watcher.see(bash("gh issue view 17 --json body"));
  watcher.see(bash("gh issue view 19 --json body"));
  assert.deepEqual(watcher.outcome, { issue: 17, closed: false });
});

test("a commit message is the fallback when the issue was never read", () => {
  const watcher = new IterationWatcher();
  watcher.see(bash("git commit -m 'RALPH: fix(x): y\n\nCloses #21'"));
  assert.deepEqual(watcher.outcome, { issue: 21, closed: false });
});

test("a tool call after the close aborts the iteration, exactly once", () => {
  const watcher = new IterationWatcher();
  assert.equal(watcher.see(bash("gh issue view 14")), false);
  assert.equal(watcher.see(bash("gh issue close 14 --comment done")), false);
  assert.equal(watcher.see(text("Now the next issue.")), false);
  assert.equal(watcher.see(bash("gh issue view 15")), true);
  assert.equal(watcher.see(bash("npm test")), false);
  assert.deepEqual(watcher.outcome, { issue: 14, closed: true });
});

test("a completion signal disarms the watcher: sandcastle ends the iteration itself", () => {
  for (const signal of [ISSUE_DONE_SIGNAL, COMPLETE_SIGNAL]) {
    const watcher = new IterationWatcher();
    watcher.see(bash("gh issue close 14"));
    assert.equal(watcher.see(text(`Issue closed. ${signal}`)), false);
    assert.equal(watcher.see(bash("gh pr view")), false);
    assert.equal(watcher.outcome.closed, true);
  }
});

test("an iteration that closed its issue resets the stuck counter", () => {
  assert.equal(
    nextStuckState({ issue: 14, count: 1, iterations: ["a"] }, { issue: 14, closed: true }, "b"),
    undefined,
  );
  assert.equal(nextStuckState(undefined, { closed: false }, "b"), undefined);
});

test("two consecutive iterations on the same unclosed issue mean stuck", () => {
  const first = nextStuckState(undefined, { issue: 14, closed: false }, "run 1/2 iteration 1");
  assert.deepEqual(first, { issue: 14, count: 1, iterations: ["run 1/2 iteration 1"] });
  assert.equal(isStuck(first), false);
  const second = nextStuckState(first, { issue: 14, closed: false }, "run 1/2 iteration 2");
  assert.deepEqual(second, {
    issue: 14,
    count: 2,
    iterations: ["run 1/2 iteration 1", "run 1/2 iteration 2"],
  });
  assert.equal(isStuck(second), true);
});

test("an iteration whose issue is unknown leaves the count as it was", () => {
  const first = nextStuckState(undefined, { issue: 14, closed: false }, "i1");
  const unknown = nextStuckState(first, { closed: false }, "i2");
  assert.deepEqual(unknown, first);
  assert.equal(isStuck(nextStuckState(unknown, { issue: 14, closed: false }, "i3")), true);
});

test("a different issue starts its own count", () => {
  const first = nextStuckState(undefined, { issue: 14, closed: false }, "i1");
  const other = nextStuckState(first, { issue: 15, closed: false }, "i2");
  assert.deepEqual(other, { issue: 15, count: 1, iterations: ["i2"] });
  assert.equal(isStuck(other), false);
});

// Sandcastle emits every stdout line twice: first verbatim as "raw", then
// parsed as "toolCall". The close command therefore reaches the watcher
// twice, and the second sighting must not read as "kept working".
const raw = (line: string): StreamEvent => ({ type: "raw", line });

test("the raw line of the closing call does not arm the watcher against its own typed event", () => {
  const watcher = new IterationWatcher();
  const close = 'gh issue close 14 --comment "done"';
  assert.equal(
    watcher.see(
      raw(
        `{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"${close}"}}]}}`,
      ),
    ),
    false,
  );
  assert.equal(watcher.see(bash(close)), false);
  assert.equal(
    watcher.see(
      raw(
        '{"type":"user","message":{"content":[{"type":"tool_result","content":"Closed issue #14"}]}}',
      ),
    ),
    false,
  );
  assert.equal(watcher.see(text("Issue closed.")), false);
  assert.deepEqual(watcher.outcome, { issue: 14, closed: true });
  assert.equal(watcher.see(bash("gh issue view 15")), true);
});

test("prose that mentions the close command does not arm the watcher either", () => {
  const watcher = new IterationWatcher();
  assert.equal(watcher.see(text("Next I run gh issue close 14 and end the turn.")), false);
  assert.equal(watcher.see(bash("gh issue close 14")), false);
  assert.deepEqual(watcher.outcome, { issue: 14, closed: true });
});

test("a raw line never names the picked issue: only a tool call does", () => {
  const watcher = new IterationWatcher();
  watcher.see(
    raw(
      '{"type":"assistant","message":{"content":[{"type":"text","text":"gh issue view 99 is what I would run"}]}}',
    ),
  );
  watcher.see(text("Closes #98 is in the plan"));
  assert.deepEqual(watcher.outcome, { issue: undefined, closed: false });
  watcher.see(bash("gh issue view 17"));
  assert.deepEqual(watcher.outcome, { issue: 17, closed: false });
});

test("a predecessor's state check is not the picked issue; a comment or an edit decides", () => {
  const watcher = new IterationWatcher();
  watcher.see(bash("gh issue view 40 --json state --jq .state"));
  assert.equal(watcher.outcome.issue, undefined);
  watcher.see(bash("gh issue view 50"));
  assert.equal(watcher.outcome.issue, 50);
  watcher.see(bash("gh issue view 60"));
  assert.equal(watcher.outcome.issue, 50);
  watcher.see(bash("gh issue comment 51 --body blocked"));
  assert.deepEqual(watcher.outcome, { issue: 51, closed: false });
  watcher.see(bash("gh issue view 40"));
  watcher.see(bash('git commit -m "docs: note\n\nCloses #7"'));
  assert.equal(watcher.outcome.issue, 51);
});

test("a full view of a predecessor does not outlast the comment on the issue worked on", () => {
  const watcher = new IterationWatcher();
  watcher.see(bash("gh issue view 40"));
  watcher.see(bash("gh issue edit 50 --add-label agent-blocked"));
  assert.equal(watcher.outcome.issue, 50);
});

test("a close the supervisor found failed is taken back, and a later close counts again", () => {
  const watcher = new IterationWatcher();
  const call = (formattedArgs: string): StreamEvent => ({
    type: "toolCall",
    name: "Bash",
    formattedArgs,
  });
  assert.equal(watcher.see(call("gh issue close 17")), false);
  // The retry fires the watcher; the supervisor finds #17 open and takes the close back.
  assert.equal(watcher.see(call("gh issue close 17")), true);
  watcher.closeFailed();
  // The retry that fired it is the close now; the call after it is the new work.
  assert.deepEqual(watcher.outcome, { issue: 17, closed: true });
  assert.equal(watcher.see(call("gh issue view 19")), true);
});

test("a failed close followed by other work is no close at all", () => {
  const watcher = new IterationWatcher();
  const call = (formattedArgs: string): StreamEvent => ({
    type: "toolCall",
    name: "Bash",
    formattedArgs,
  });
  watcher.see(call("gh issue edit 2 --add-label closed-by-agent && gh issue close 2"));
  assert.equal(watcher.see(call("gh label list")), true);
  watcher.closeFailed();
  assert.deepEqual(watcher.outcome, { issue: 2, closed: false });
  assert.equal(watcher.see(call("gh issue close 2")), false);
  assert.equal(watcher.outcome.closed, true);
});
