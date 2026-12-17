import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "./batch.mts";
import {
  DEPENDENCY_PHRASES,
  dependencyStatements,
  describeSkip,
  describeWait,
  ghPredecessorFacts,
  listClosingReferences,
  type PredecessorFacts,
  predecessorMap,
  waitOf,
  waitOrUnknown,
  workableThemes,
} from "./predecessors.mts";

const asObject = (map: Map<number, number[]>) => Object.fromEntries(map);

// Inputs are the dependency statements the loop's repos actually write
// (tempo-finance, workflow-tools issues and tracking issues); the expected
// predecessors are what those texts say in words.
const STATEMENTS: {
  name: string;
  body: string;
  self?: number;
  expected: Record<number, number[]>;
}[] = [
  {
    name: "bold Czech line in the issue itself",
    body: "Čeká na #413; do té doby ji neber.\n\n**Závisí na:** #413.",
    self: 414,
    expected: { 414: [413] },
  },
  {
    name: "English line with two predecessors",
    body: "Depends on #12 and #15 being merged.",
    self: 20,
    expected: { 20: [12, 15] },
  },
  {
    name: "blocked by, case-insensitive",
    body: "BLOCKED BY: #7",
    self: 9,
    expected: { 9: [7] },
  },
  {
    name: "a pull request and another repo's issue are no predecessors",
    body: "Waits for PR #28, pull request #29 and Tempo-Ventures/tempo-finance#38.",
    self: 40,
    expected: {},
  },
  {
    name: "the issue naming itself is no predecessor",
    body: "Depends on #5",
    self: 5,
    expected: {},
  },
  {
    name: "a line about another issue is that issue's",
    body: "- #40 závisí na #39",
    self: 41,
    expected: { 40: [39] },
  },
  {
    name: "a phrase with nothing after it",
    body: "Issue, která v „Závisí na“ uvádí issue tempo-finance, neber.",
    self: 3,
    expected: {},
  },
  {
    name: "plain mentions are no dependency",
    body: "Follows the design of #10; see #11.",
    self: 12,
    expected: {},
  },
  {
    name: "tracking list: subject first, PR dependencies left out",
    body: [
      "**Závislosti:**",
      "- #39 závisí na sloučení PR #28",
      "- #40 závisí na #39",
      "- #48 závisí na #44 a #47",
    ].join("\n"),
    expected: { 40: [39], 48: [44, 47] },
  },
  {
    name: "tracking table with row labels",
    body: [
      "| # | Issue | Blocked by |",
      "|---|---|---|",
      "| F1 | #229 stav faktury | – |",
      "| F2 | #230 notifikace | F1 |",
      "| F4 | #232 ruční připojení | F1, F2 |",
    ].join("\n"),
    expected: { 230: [229], 232: [229, 230] },
  },
  {
    name: "tracking table with issue numbers and a column of another repo",
    body: [
      "| # | Issue | Blocked by | TF |",
      "|---|---|---|---|",
      "| 1 | #282 export | – | Tempo-Ventures/tempo-finance#20 |",
      "| 3 | #284 párování | #283 | Tempo-Ventures/tempo-finance#60 |",
      "| 4 | #285 fronta | #283, #284 | – |",
    ].join("\n"),
    expected: { 284: [283], 285: [283, 284] },
  },
  {
    name: "a table without a dependency column says nothing",
    body: "| Issue | Owner |\n|---|---|\n| #3 | #4 |",
    expected: {},
  },
];

for (const row of STATEMENTS)
  test(`dependency statements: ${row.name}`, () => {
    assert.deepEqual(asObject(dependencyStatements(row.body, row.self)), row.expected);
  });

test("the predecessor map joins the issues' own lines and every tracking issue", () => {
  const map = predecessorMap({
    ready: [{ number: 5, predecessors: [3] }, { number: 6 }],
    tracking: [
      { number: 20, body: "- #5 depends on #4\n- #6 blocked by #5" },
      { number: 21, body: "#5 waits for #3" },
    ],
  });
  assert.deepEqual(asObject(map), { 5: [3, 4], 6: [5] });
});

/** Facts from a table: issue -> open?, issue -> open PRs that close it. */
function facts(
  open: Record<number, boolean | undefined>,
  closing: Record<number, { number: number; head: string }[]> = {},
  prsReadable = true,
): PredecessorFacts {
  return {
    isOpen: (issue) => open[issue],
    openPrsClosing: (issue) => (prsReadable ? (closing[issue] ?? []) : undefined),
  };
}

const ON_BRANCH = "backlog/issue-414";
const WAITS: {
  name: string;
  facts: PredecessorFacts;
  expected: ReturnType<typeof waitOf>;
}[] = [
  {
    name: "open predecessor",
    facts: facts({ 413: true }),
    expected: { issue: 414, predecessor: 413 },
  },
  {
    name: "closed predecessor, its PR from another branch is open",
    facts: facts({ 413: false }, { 413: [{ number: 419, head: "backlog/issue-413" }] }),
    expected: { issue: 414, predecessor: 413, pr: 419 },
  },
  {
    name: "closed predecessor whose open PR is this branch's: the code is here",
    facts: facts({ 413: false }, { 413: [{ number: 419, head: ON_BRANCH }] }),
    expected: undefined,
  },
  {
    name: "closed predecessor, PR merged (no open PR)",
    facts: facts({ 413: false }),
    expected: undefined,
  },
  { name: "state unreadable", facts: facts({ 413: undefined }), expected: undefined },
  { name: "closed, PRs unreadable", facts: facts({ 413: false }, {}, false), expected: undefined },
];

for (const row of WAITS)
  test(`predecessor rule: ${row.name}`, () => {
    assert.deepEqual(waitOf(414, ON_BRANCH, new Map([[414, [413]]]), row.facts), row.expected);
  });

test("the first predecessor that counts as open is the wait", () => {
  const map = new Map([[9, [5, 6, 7]]]);
  assert.deepEqual(waitOf(9, "b", map, facts({ 5: false, 6: true, 7: true })), {
    issue: 9,
    predecessor: 6,
  });
  assert.equal(waitOf(10, "b", map, facts({})), undefined, "no predecessors, no wait");
});

const theme = (branch: string, issues: number[], tracking?: number): Theme => ({
  branch,
  issues,
  resumed: false,
  ...(tracking === undefined ? {} : { tracking }),
});

test("a theme is skipped only when none of its issues is workable", () => {
  const blocked = theme("backlog/issue-414", [414]);
  const partly = theme("backlog/tracking-20", [40, 41], 20);
  const free = theme("backlog/issue-50", [50]);
  const map = new Map([
    [414, [413]],
    [40, [39]],
  ]);
  const choice = workableThemes(
    [blocked, partly, free],
    map,
    facts({ 413: false, 39: true }, { 413: [{ number: 419, head: "backlog/issue-413" }] }),
  );
  assert.deepEqual(
    choice.workable.map((t) => t.branch),
    ["backlog/tracking-20", "backlog/issue-50"],
  );
  assert.deepEqual(choice.skipped, [
    { theme: blocked, waits: [{ issue: 414, predecessor: 413, pr: 419 }] },
  ]);
  assert.equal(
    describeSkip(choice.skipped[0]),
    "Skipping theme backlog/issue-414: #414 waits for #413 (closed, its PR #419 is not merged). Its issues stay ready for a later start.",
  );
  assert.equal(describeWait({ issue: 6, predecessor: 5 }), "#6 waits for #5 (open)");
});

test("a theme whose issues wait on each other in a chain is skipped as a whole", () => {
  const chain = theme("backlog/tracking-30", [31, 32], 30);
  const choice = workableThemes(
    [chain],
    new Map([
      [31, [29]],
      [32, [31]],
    ]),
    facts({ 29: true, 31: true }),
  );
  assert.deepEqual(choice.workable, []);
  assert.deepEqual(choice.skipped[0].waits, [
    { issue: 31, predecessor: 29 },
    { issue: 32, predecessor: 31 },
  ]);
});

test("gh facts: ready issues are open, others asked once, PRs read once", () => {
  const asked: string[][] = [];
  const gh = (args: string[]): string => {
    asked.push(args);
    if (args[0] === "issue") return { "5": "CLOSED", "6": "OPEN" }[args[2]] ?? "";
    return JSON.stringify([
      {
        number: 9,
        headRefName: "backlog/issue-5",
        closingIssuesReferences: [{ number: 5 }, { number: 8 }],
        isCrossRepository: false,
      },
      { number: 10, headRefName: "x", isCrossRepository: false },
      {
        number: 11,
        headRefName: "backlog/issue-6",
        closingIssuesReferences: [{ number: 6 }],
        isCrossRepository: true,
      },
    ]);
  };
  const got = ghPredecessorFacts(gh, [{ number: 3 }]);
  assert.equal(got.isOpen(3), true);
  assert.equal(got.isOpen(5), false);
  assert.equal(got.isOpen(5), false);
  assert.equal(got.isOpen(6), true);
  assert.equal(got.isOpen(7), undefined, "an empty answer is unknown");
  assert.deepEqual(got.openPrsClosing(5), [{ number: 9, head: "backlog/issue-5", closes: [5, 8] }]);
  assert.deepEqual(got.openPrsClosing(6), []);
  assert.deepEqual(
    asked.map((a) => a.slice(0, 3).join(" ")),
    ["issue view 5", "issue view 6", "issue view 7", "pr list --state"],
  );
  assert.deepEqual(asked.at(-1)?.slice(-1), [
    "number,headRefName,closingIssuesReferences,isCrossRepository",
  ]);
});

test("gh facts: a failing gh is unknown, never a wait", () => {
  const got = ghPredecessorFacts(() => {
    throw new Error("gh: offline");
  }, []);
  assert.equal(got.isOpen(5), undefined);
  assert.equal(got.openPrsClosing(5), undefined);
  assert.equal(
    listClosingReferences(() => "not json"),
    undefined,
  );
  assert.equal(
    listClosingReferences(() => "{}"),
    undefined,
  );
});

test("the phrases are lowercase, so the case-insensitive match finds every spelling", () => {
  for (const phrase of DEPENDENCY_PHRASES) assert.equal(phrase, phrase.toLowerCase());
});

test("waitOrUnknown: a predecessor that cannot be read is unknown, never taken for closed", () => {
  const map = new Map([[9, [5, 6]]]);
  const pr = [{ number: 419, head: "other" }];
  // Readable and done: nothing holds the issue back.
  assert.equal(waitOrUnknown(9, "b", map, facts({ 5: false, 6: false })), undefined);
  assert.equal(waitOrUnknown(10, "b", map, facts({})), undefined, "no predecessors");
  // The issue's own state is not given.
  assert.equal(waitOrUnknown(9, "b", map, facts({ 5: false })), "unknown");
  // Closed, but the PRs that may hold its code cannot be listed.
  assert.equal(waitOrUnknown(9, "b", map, facts({ 5: false, 6: false }, {}, false)), "unknown");
  // A known wait wins over an unknown predecessor, whichever comes first.
  assert.deepEqual(waitOrUnknown(9, "b", map, facts({ 6: true })), { issue: 9, predecessor: 6 });
  assert.deepEqual(waitOrUnknown(9, "b", map, facts({ 5: false, 6: false }, { 6: pr })), {
    issue: 9,
    predecessor: 6,
    pr: 419,
  });
  // The PR of the theme's own branch holds nothing back.
  assert.equal(waitOrUnknown(9, "other", map, facts({ 5: false, 6: false }, { 6: pr })), undefined);
});
