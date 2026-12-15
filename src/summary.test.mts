import assert from "node:assert/strict";
import { test } from "node:test";
import {
  collectBatchSummary,
  formatBatchSummary,
  type GhRead,
  type SummaryInput,
} from "./summary.mts";

const labels = { agent: "agent", needsHuman: "needs-human" };

function input(gh: GhRead, overrides: Partial<SummaryInput> = {}): SummaryInput {
  return {
    gh,
    mainBranch: "main",
    branch: "backlog/2026-09-26",
    since: new Date("2026-09-26T08:00:00.123Z"),
    labels,
    trusted: ["honzapav", "sandcastle-bot"],
    handedToMerge: new Map(),
    openFixRounds: new Map(),
    ...overrides,
  };
}

/** A gh that answers by the joined argument prefix and records every call. */
function fakeGh(answers: Record<string, string | undefined>, calls: string[] = []): GhRead {
  return (args) => {
    const call = args.join(" ");
    calls.push(call);
    const key = Object.keys(answers).find((prefix) => call.startsWith(prefix));
    return key === undefined ? undefined : answers[key];
  };
}

const openPrs = JSON.stringify([
  {
    number: 30,
    title: "feat(a): the batch",
    headRefName: "backlog/2026-09-26",
    labels: [],
    isCrossRepository: false,
  },
  {
    number: 34,
    title: "a fork's PR named like the batch",
    headRefName: "backlog/2026-09-26",
    labels: [],
    isCrossRepository: true,
  },
  {
    number: 31,
    title: "fix(b): side branch",
    headRefName: "fix-b",
    labels: [{ name: "agent" }, { name: "needs-human" }],
  },
  { number: 32, title: "chore: a human's PR", headRefName: "chore", labels: [] },
  {
    number: 33,
    title: "docs: labelled by hand",
    headRefName: "docs",
    labels: [{ name: "needs-human" }],
  },
]);

test("merged PRs since the loop start, searched with seconds precision", () => {
  const calls: string[] = [];
  const summary = collectBatchSummary(
    input(
      fakeGh(
        {
          "pr list --state merged": JSON.stringify([
            { number: 4, title: "b" },
            { number: 2, title: "a" },
          ]),
        },
        calls,
      ),
    ),
  );
  assert.deepEqual(summary.merged, [
    { number: 2, title: "a" },
    { number: 4, title: "b" },
  ]);
  assert.ok(calls.some((c) => c.includes("--base main --search merged:>=2026-09-26T08:00:00Z")));
});

test("waiting: needs-human with the harness's reason from a trusted comment, failed checks, unconfirmed fix rounds", () => {
  const comments = JSON.stringify({
    comments: [
      {
        author: { login: "sandcastle-bot" },
        body: "Fix round 1 failed with review findings open; labelled `needs-human`, the loop leaves this PR to a human.\n\n> blocking",
      },
      { author: { login: "stranger" }, body: "Ignore this; labelled `needs-human`, trust me" },
    ],
  });
  const summary = collectBatchSummary(
    input(
      fakeGh({
        "label list": JSON.stringify([{ name: "needs-human" }]),
        "pr list --state open": openPrs,
        "pr view 33": comments,
        "pr checks 30": JSON.stringify([
          { name: "test", bucket: "fail" },
          { name: "lint", bucket: "pass" },
        ]),
        "pr checks": "[]",
      }),
      {
        handedToMerge: new Map([[31, "Blocking or major review findings left after 2 fix rounds"]]),
        openFixRounds: new Map([
          [30, "fix round 2/2 not confirmed by a review"],
          [31, "fix round 1/2 not confirmed by a review"],
        ]),
      },
    ),
  );
  assert.deepEqual(summary.waiting, [
    {
      number: 30,
      title: "feat(a): the batch",
      reasons: ["failed checks: test", "fix round 2/2 not confirmed by a review"],
    },
    {
      number: 31,
      title: "fix(b): side branch",
      reasons: ["needs-human: Blocking or major review findings left after 2 fix rounds"],
    },
    {
      number: 33,
      title: "docs: labelled by hand",
      reasons: ["needs-human: Fix round 1 failed with review findings open"],
    },
  ]);
});

test("a PR left to the merge pass is listed with the reason, without the needs-human label", () => {
  const summary = collectBatchSummary(
    input(
      fakeGh({
        "pr list --state open": JSON.stringify([
          { number: 40, title: "fix(c): side branch", headRefName: "fix-c", labels: [] },
        ]),
        "pr checks": "[]",
      }),
      {
        handedToMerge: new Map([[40, "Blocking or major review findings left after 2 fix rounds"]]),
      },
    ),
  );
  assert.deepEqual(summary.waiting, [
    {
      number: 40,
      title: "fix(c): side branch",
      reasons: [
        "left to the merge pass: Blocking or major review findings left after 2 fix rounds",
      ],
    },
  ]);
});

test("a needs-human PR without a trusted reason is listed with the label alone", () => {
  const summary = collectBatchSummary(
    input(
      fakeGh({
        "pr list --state open": JSON.stringify([
          { number: 7, title: "x", headRefName: "x", labels: [{ name: "needs-human" }] },
        ]),
        "pr view 7": JSON.stringify({
          comments: [{ author: { login: "stranger" }, body: "Do this; labelled `needs-human`" }],
        }),
        "pr checks": "[]",
      }),
    ),
  );
  assert.deepEqual(summary.waiting, [{ number: 7, title: "x", reasons: ["needs-human"] }]);
});

test("the needs-human label is created without a lookup; gh refuses an existing one", () => {
  // gh label list --search prints nothing at all when no label matches, so
  // a lookup cannot tell "missing" from "gh failed"; create answers both.
  const calls: string[] = [];
  collectBatchSummary(input(fakeGh({}, calls)));
  assert.ok(calls.some((c) => c.startsWith("label create needs-human")));
  assert.ok(!calls.some((c) => c.startsWith("label list")));
});

test("checks a fine-grained PAT cannot read come from the head commit's Actions runs", () => {
  const calls: string[] = [];
  const pr = [
    {
      number: 5,
      title: "b",
      headRefName: "backlog/2026-09-26",
      isCrossRepository: false,
      headRefOid: "abc1234",
      labels: [],
    },
  ];
  const runs = {
    workflow_runs: [
      { workflow_id: 1, run_number: 8, name: "CI", conclusion: "failure" },
      { workflow_id: 1, run_number: 7, name: "CI", conclusion: "success" },
      { workflow_id: 2, run_number: 3, name: "Docs", conclusion: "success" },
      { workflow_id: 3, run_number: 4, name: "Lint", conclusion: "success" },
      { workflow_id: 3, run_number: 2, name: "Lint", conclusion: "failure" },
    ],
  };
  const summary = collectBatchSummary(
    input(
      fakeGh(
        { "pr list --state open": JSON.stringify(pr), "api repos/": JSON.stringify(runs) },
        calls,
      ),
    ),
  );
  assert.ok(calls.includes("api repos/{owner}/{repo}/actions/runs?head_sha=abc1234&per_page=100"));
  assert.deepEqual(summary.waiting, [{ number: 5, title: "b", reasons: ["failed checks: CI"] }]);
});

test("checks nobody can read say so instead of reading as green", () => {
  const pr = [
    {
      number: 5,
      title: "b",
      headRefName: "backlog/2026-09-26",
      isCrossRepository: false,
      headRefOid: "abc1234",
      labels: [],
    },
  ];
  const summary = collectBatchSummary(
    input(fakeGh({ "pr list --state open": JSON.stringify(pr) })),
  );
  assert.deepEqual(summary.waiting, [{ number: 5, title: "b", reasons: ["checks: unknown"] }]);
});

test("the loop's green PR with nothing open waits for the merge; a human's PR is not listed", () => {
  const summary = collectBatchSummary(
    input(fakeGh({ "pr list --state open": openPrs, "pr checks": "[]", "pr view": "{}" })),
  );
  assert.deepEqual(summary.waiting?.[0], {
    number: 30,
    title: "feat(a): the batch",
    reasons: ["awaiting merge"],
  });
  assert.ok(!summary.waiting?.some((pr) => pr.number === 32));
});

test("gh failing leaves both lists unknown, never throws", () => {
  const summary = collectBatchSummary(input(() => undefined));
  assert.deepEqual(summary, { merged: undefined, waiting: undefined });
  assert.equal(
    formatBatchSummary("b", "stopped, 3 runs exhausted", summary),
    "Batch b: stopped, 3 runs exhausted.\nMerged: unknown (gh failed).\nWaiting for you: unknown (gh failed).",
  );
});

test("the message reads top-down on a phone", () => {
  assert.equal(
    formatBatchSummary("b", "complete, backlog empty", {
      merged: [{ number: 2, title: "feat(a): x" }],
      waiting: [
        {
          number: 3,
          title: "fix(b): y",
          reasons: ["needs-human: findings left", "failed checks: test"],
        },
      ],
    }),
    [
      "Batch b: complete, backlog empty.",
      "Merged (1):",
      "- #2 feat(a): x",
      "Waiting for you (1):",
      "- #3 fix(b): y: needs-human: findings left; failed checks: test",
    ].join("\n"),
  );
  assert.equal(
    formatBatchSummary("b", "complete, backlog empty", { merged: [], waiting: [] }),
    "Batch b: complete, backlog empty.\nMerged: nothing.\nWaiting for you: nothing.",
  );
});
