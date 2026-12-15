import assert from "node:assert/strict";
import { test } from "node:test";
import type { Backlog, Theme } from "./batch.mts";
import {
  formatPlan,
  openChoice,
  planBatch,
  planInputs,
  proposalHolds,
  RULES_REASON,
} from "./plan.mts";
import { predecessorMap } from "./predecessors.mts";

const theme = (issues: number[], extra: Partial<Theme> = {}): Theme => ({
  branch: `backlog/issue-${issues[0]}`,
  issues,
  resumed: false,
  ...extra,
});

const backlogOf = (ready: Backlog["ready"], tracking: Backlog["tracking"] = []): Backlog => ({
  ready,
  tracking,
});

function order(
  themes: Theme[],
  backlog: Backlog,
  proposal?: { order: number[]; reason: string },
): number[] {
  return planBatch(themes, backlog, predecessorMap(backlog), proposal).themes.map(
    (entry) => entry.theme.issues[0],
  );
}

test("without a label, a dependency or a proposal the oldest issue goes first", () => {
  const backlog = backlogOf([{ number: 9 }, { number: 3 }, { number: 5 }]);
  const plan = planBatch([theme([9]), theme([3]), theme([5])], backlog, predecessorMap(backlog));
  assert.deepEqual(
    plan.themes.map((entry) => [entry.theme.issues[0], entry.why]),
    [
      [3, "age"],
      [5, "age"],
      [9, "age"],
    ],
  );
  assert.equal(plan.reason, RULES_REASON);
});

test("the priority label beats a lower number, an open PR and the model's order", () => {
  const backlog = backlogOf([{ number: 3 }, { number: 5 }, { number: 9, priority: true }]);
  const themes = [theme([3]), theme([5], { resumed: true }), theme([9])];
  assert.deepEqual(order(themes, backlog), [9, 5, 3]);
  // A proposal that puts the priority issue last changes nothing about it.
  assert.deepEqual(order(themes, backlog, { order: [3, 5, 9], reason: "r" }), [9, 5, 3]);
  const plan = planBatch(themes, backlog, predecessorMap(backlog));
  assert.deepEqual(
    plan.themes.map((entry) => entry.why),
    ["priority", "open PR", "age"],
  );
});

test("a theme comes after the theme one of its issues waits for, whatever is proposed", () => {
  // #4 waits for #8; both themes are workable (#2 of the first one is free).
  const backlog = backlogOf([
    { number: 2 },
    { number: 4, predecessors: [8] },
    { number: 8 },
    { number: 6 },
  ]);
  const themes = [theme([2, 4]), theme([6]), theme([8])];
  assert.deepEqual(order(themes, backlog), [8, 2, 6]);
  assert.deepEqual(order(themes, backlog, { order: [2, 4, 6, 8], reason: "r" }), [6, 8, 2]);
});

test("what a priority issue waits for is as urgent as the issue", () => {
  const backlog = backlogOf([
    { number: 3 },
    { number: 7 },
    { number: 9, priority: true, predecessors: [7] },
    { number: 10 },
  ]);
  const plan = planBatch(
    [theme([3]), theme([7]), theme([9, 10])],
    backlog,
    predecessorMap(backlog),
  );
  assert.deepEqual(
    plan.themes.map((entry) => [entry.theme.issues[0], entry.why]),
    [
      [7, "unblocks priority"],
      [9, "priority"],
      [3, "age"],
    ],
  );
});

test("among equals the model's order decides, then what unblocks most, then age", () => {
  // #5 unblocks #6 and, through it, #7 (both wait in themes of their own, not planned here).
  const backlog = backlogOf([
    { number: 3 },
    { number: 4 },
    { number: 5 },
    { number: 6, predecessors: [5] },
    { number: 7, predecessors: [6] },
  ]);
  const themes = [theme([3]), theme([4]), theme([5])];
  const byRules = planBatch(themes, backlog, predecessorMap(backlog));
  assert.deepEqual(
    byRules.themes.map((entry) => [entry.theme.issues[0], entry.why]),
    [
      [5, "unblocks 2"],
      [3, "age"],
      [4, "age"],
    ],
  );
  const proposed = planBatch(themes, backlog, predecessorMap(backlog), {
    order: [4, 5],
    reason: "#4 decides the schema #5 uses.",
  });
  assert.deepEqual(
    proposed.themes.map((entry) => [entry.theme.issues[0], entry.why]),
    [
      [4, "model"],
      [5, "model"],
      [3, "age"],
    ],
  );
  assert.equal(proposed.reason, "#4 decides the schema #5 uses.");
});

test("a dependency cycle between themes keeps the ranked order instead of hanging", () => {
  const backlog = backlogOf([
    { number: 3, predecessors: [4] },
    { number: 4, predecessors: [3] },
  ]);
  assert.deepEqual(order([theme([4]), theme([3])], backlog), [3, 4]);
});

test("openChoice: the model is worth asking only when the hard conditions leave the first place open", () => {
  const map = (backlog: Backlog) => predecessorMap(backlog);
  const three = [theme([3]), theme([5]), theme([9])];
  const plain = backlogOf([{ number: 3 }, { number: 5 }, { number: 9 }]);
  assert.equal(openChoice(three, plain, map(plain)).length, 3);
  const onePriority = backlogOf([{ number: 3 }, { number: 5 }, { number: 9, priority: true }]);
  assert.deepEqual(
    openChoice(three, onePriority, map(onePriority)).map((t) => t.issues[0]),
    [9],
  );
  const twoPriority = backlogOf([
    { number: 3, priority: true },
    { number: 5 },
    { number: 9, priority: true },
  ]);
  assert.deepEqual(
    openChoice(three, twoPriority, map(twoPriority)).map((t) => t.issues[0]),
    [3, 9],
  );
  const resumed = [theme([3]), theme([5], { resumed: true }), theme([9])];
  assert.deepEqual(
    openChoice(resumed, plain, map(plain)).map((t) => t.issues[0]),
    [5],
  );
  // #3 waits for #5: it is not a candidate for the first place.
  const waiting = backlogOf([{ number: 3, predecessors: [5] }, { number: 5 }]);
  assert.deepEqual(
    openChoice([theme([3]), theme([5])], waiting, map(waiting)).map((t) => t.issues[0]),
    [5],
  );
  assert.deepEqual(openChoice([], plain, map(plain)), []);
});

test("a proposal holds until an issue it ordered changes or a new one appears", () => {
  const themes = [theme([3]), theme([5])];
  const made = planInputs(
    themes,
    backlogOf([
      { number: 3, stamp: "t1" },
      { number: 5, stamp: "t1" },
    ]),
  );
  const now = (ready: Backlog["ready"], planned: Theme[], tracking: Backlog["tracking"] = []) =>
    planInputs(planned, backlogOf(ready, tracking));
  // One issue done: the rest is as it was ordered.
  assert.equal(proposalHolds(made, now([{ number: 5, stamp: "t1" }], [theme([5])])), true);
  assert.equal(proposalHolds(made, now([{ number: 5, stamp: "t2" }], [theme([5])])), false);
  assert.equal(
    proposalHolds(made, now([{ number: 5, stamp: "t1", priority: true }], [theme([5])])),
    false,
  );
  assert.equal(
    proposalHolds(
      made,
      now(
        [
          { number: 5, stamp: "t1" },
          { number: 8, stamp: "t3" },
        ],
        [theme([5]), theme([8])],
      ),
    ),
    false,
  );
  assert.equal(
    proposalHolds(
      made,
      now([{ number: 5, stamp: "t1" }], [theme([5])], [{ number: 20, body: "#5", stamp: "t9" }]),
    ),
    false,
  );
});

test("the plan reads as one line, cut after twelve themes", () => {
  const backlog = backlogOf([{ number: 3 }, { number: 9, priority: true }, { number: 10 }]);
  const plan = planBatch(
    [theme([3]), theme([9, 10], { branch: "backlog/tracking-20" })],
    backlog,
    predecessorMap(backlog),
  );
  assert.equal(
    formatPlan(plan),
    "1. backlog/tracking-20 (#9, #10; priority) 2. backlog/issue-3 (#3; age)",
  );
  const many = Array.from({ length: 15 }, (_, at) => at + 1);
  const long = backlogOf(many.map((number) => ({ number })));
  const text = formatPlan(
    planBatch(
      many.map((number) => theme([number])),
      long,
      predecessorMap(long),
    ),
  );
  assert.match(text, /12\. backlog\/issue-12 \(#12; age\) and 3 more$/);
});
