import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  blockIssues,
  createBatchBranch,
  createDraftPr,
  dropFalseClosesOfBatchPr,
  findBatchPr,
  ghRunner,
  localBranchState,
  markBatchPrReady,
  remoteBranchSha,
  syncCloses,
  withCloses,
  withoutFalseCloses,
} from "./batchpr.mts";

// gh is faked by a table of answers keyed on the start of its argv; every
// call is recorded so the tests assert what the harness asked GitHub for.

type Answer = string | Error | ((args: string[]) => string);

function fakeGh(answers: [string, Answer][]): {
  gh: (args: string[]) => string;
  calls: string[][];
} {
  const calls: string[][] = [];
  // A PR with changes, unless the test says otherwise.
  const files = answers.filter(([prefix]) => prefix.includes("changedFiles"));
  const table = [...files, ["pr view 9 --json changedFiles", "1"] as [string, Answer], ...answers];
  const gh = (args: string[]): string => {
    calls.push(args);
    const joined = args.join(" ");
    const hit = table.find(([prefix]) => joined.startsWith(prefix));
    if (!hit) throw new Error(`unexpected gh ${joined}`);
    const answer = hit[1];
    if (answer instanceof Error) throw answer;
    return typeof answer === "function" ? answer(args) : answer;
  };
  return { gh, calls };
}

const batch = {
  branch: "backlog/2026-09-27",
  mainBranch: "main",
  label: "agent",
  commitPrefix: "RALPH",
};

test("finds the open PR of the batch branch", () => {
  const { gh, calls } = fakeGh([
    [
      "pr list",
      // A fork's branch of the same name comes first: it is not the batch's PR.
      JSON.stringify([
        {
          number: 31,
          url: "https://github.com/honzapav/portuni/pull/31",
          isCrossRepository: true,
        },
        {
          number: 9,
          url: "https://github.com/honzapav/portuni/pull/9",
          isCrossRepository: false,
        },
      ]),
    ],
  ]);
  assert.deepEqual(findBatchPr(gh, batch.branch), {
    number: 9,
    url: "https://github.com/honzapav/portuni/pull/9",
  });
  assert.deepEqual(calls[0], [
    "pr",
    "list",
    "--head",
    batch.branch,
    "--state",
    "open",
    "--limit",
    "100",
    "--json",
    "number,url,isCrossRepository",
  ]);
  const forkOnly = fakeGh([
    [
      "pr list",
      '[{"number":31,"url":"https://github.com/honzapav/portuni/pull/31","isCrossRepository":true}]',
    ],
  ]);
  assert.equal(findBatchPr(forkOnly.gh, batch.branch), undefined);
  assert.equal(findBatchPr(fakeGh([["pr list", "[]"]]).gh, batch.branch), undefined);
  assert.equal(findBatchPr(fakeGh([["pr list", "not json"]]).gh, batch.branch), undefined);
});

test("a new batch branch is one empty commit on main, made through the API", () => {
  const { gh, calls } = fakeGh([
    ["api repos/{owner}/{repo}/git/ref/heads/main", "mainsha"],
    ["api repos/{owner}/{repo}/git/commits/mainsha", "treesha"],
    ["api -X POST repos/{owner}/{repo}/git/commits", "emptysha"],
    ["api -X POST repos/{owner}/{repo}/git/refs", "{}"],
  ]);
  createBatchBranch(gh, batch);
  const commit = calls.find((c) =>
    c.join(" ").startsWith("api -X POST repos/{owner}/{repo}/git/commits"),
  );
  assert.ok(commit?.includes("tree=treesha"));
  assert.ok(commit?.includes("parents[]=mainsha"));
  assert.ok(commit?.includes(`message=RALPH: open batch ${batch.branch}`));
  const ref = calls.find((c) =>
    c.join(" ").startsWith("api -X POST repos/{owner}/{repo}/git/refs"),
  );
  assert.ok(ref?.includes(`ref=refs/heads/${batch.branch}`));
  assert.ok(ref?.includes("sha=emptysha"));
});

test("the remote branch is read exactly, empty when origin lacks it", () => {
  const { gh, calls } = fakeGh([
    ["api repos/{owner}/{repo}/git/matching-refs/heads/", "branchsha\n"],
  ]);
  assert.equal(remoteBranchSha(gh, batch.branch), "branchsha");
  assert.match(calls[0].at(-1) ?? "", /select\(\.ref == "refs\/heads\/backlog\/2026-09-27"\)/);
  assert.equal(remoteBranchSha(fakeGh([["api", ""]]).gh, batch.branch), "");
});

test("the draft PR is opened from the batch branch with the agent label", () => {
  const { gh, calls } = fakeGh([["pr create", "https://github.com/honzapav/portuni/pull/12\n"]]);
  assert.deepEqual(createDraftPr(gh, batch), {
    number: 12,
    url: "https://github.com/honzapav/portuni/pull/12",
  });
  const create = calls[0];
  assert.ok(create.includes("--draft"));
  const after = (flag: string) => create[create.indexOf(flag) + 1];
  assert.equal(after("--base"), "main");
  assert.equal(after("--head"), batch.branch);
  assert.equal(after("--label"), "agent");
  assert.match(after("--body"), /^Autonomous implementation by Sandcastle/);
});

test("only a missing label makes the draft PR retry unlabelled", () => {
  let creates = 0;
  const missing = fakeGh([
    [
      "pr create",
      (args) => {
        creates++;
        if (args.includes("--label"))
          throw new Error("gh pr create failed: could not add label: 'agent' not found");
        return "https://github.com/honzapav/portuni/pull/14";
      },
    ],
  ]);
  assert.equal(createDraftPr(missing.gh, batch).number, 14);
  assert.equal(creates, 2);
  assert.ok(!(missing.calls.at(-1) ?? []).includes("--label"));

  const other = fakeGh([
    ["pr create", new Error("gh pr create failed: GraphQL: Head sha can't be blank (label)")],
  ]);
  assert.throws(() => createDraftPr(other.gh, batch), /Head sha can't be blank/);
  assert.equal(other.calls.length, 1);
});

test("a gh failure throws for the caller to log", () => {
  const { gh } = fakeGh([["api", new Error("HTTP 401")]]);
  assert.throws(() => createBatchBranch(gh, batch), /HTTP 401/);
});

test("a local batch branch is absent, safe to move, or holds work", () => {
  const git = (answers: Record<string, Answer>) => fakeGh(Object.entries(answers)).gh;
  const branch = batch.branch;
  assert.deepEqual(localBranchState(git({ "rev-parse": new Error("no ref") }), branch, "main"), {
    kind: "absent",
  });
  const exists = {
    "rev-parse": "localsha",
    "worktree list": "worktree /repo\nHEAD x\nbranch refs/heads/main\n",
  };
  assert.deepEqual(localBranchState(git({ ...exists, "rev-list": "0" }), branch, "main"), {
    kind: "safe",
  });
  const ahead = localBranchState(git({ ...exists, "rev-list": "2" }), branch, "main");
  assert.equal(ahead.kind, "unsafe");
  assert.match(ahead.kind === "unsafe" ? ahead.reason : "", /2 commits not on origin\/main/);
  const checkedOut = localBranchState(
    git({
      ...exists,
      "worktree list": `worktree /repo/.sandcastle/worktrees/x\nHEAD y\nbranch refs/heads/${branch}\n`,
      "rev-list": "0",
    }),
    branch,
    "main",
  );
  assert.equal(checkedOut.kind, "unsafe");
  assert.match(
    checkedOut.kind === "unsafe" ? checkedOut.reason : "",
    /checked out in \/repo\/\.sandcastle\/worktrees\/x/,
  );
});

test("the production gh runner puts gh's stderr into the error and stops at the timeout", () => {
  const bin = mkdtempSync(join(tmpdir(), "fake-gh-"));
  writeFileSync(
    join(bin, "gh"),
    '#!/bin/sh\nif [ "$1" = "slow" ]; then sleep 5; fi\necho "could not add label: \'agent\' not found" >&2\nexit 1\n',
  );
  chmodSync(join(bin, "gh"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    assert.throws(
      () => ghRunner(bin)(["pr", "create"]),
      /gh pr create failed: could not add label: 'agent' not found/,
    );
    const started = Date.now();
    assert.throws(() => ghRunner(bin, 200)(["slow"]), /gh slow failed/);
    assert.ok(Date.now() - started < 3000, "the runner stops gh at its timeout");
  } finally {
    process.env.PATH = path;
  }
});

test("withCloses appends the missing Closes lines only", () => {
  assert.equal(withCloses("Body\n", [3, 5]), "Body\n\nCloses #3\nCloses #5");
  assert.equal(withCloses("Body\n\nCloses #3", [3, 5]), "Body\n\nCloses #3\n\nCloses #5");
  assert.equal(withCloses("Body\ncloses #3\nCloses #5", [3, 5]), undefined);
  // #30 is not #3.
  assert.equal(withCloses("Closes #30", [3]), "Closes #30\n\nCloses #3");
  assert.equal(withCloses("", [7]), "Closes #7");
  assert.equal(withCloses("Body", []), undefined);
});

test("syncCloses edits the PR body only when a Closes line is missing", () => {
  const { gh, calls } = fakeGh([
    ["pr view 9", "## Issue #3 -- x\n\nCloses #3"],
    ["pr edit 9", ""],
  ]);
  assert.deepEqual(syncCloses(gh, 9, [3, 4]), [4]);
  const edit = calls.find((c) => c[0] === "pr" && c[1] === "edit") ?? [];
  assert.deepEqual(edit, [
    "pr",
    "edit",
    "9",
    "--body",
    "## Issue #3 -- x\n\nCloses #3\n\nCloses #4",
  ]);

  const unchanged = fakeGh([["pr view 9", "Closes #3"]]);
  assert.deepEqual(syncCloses(unchanged.gh, 9, [3]), []);
  assert.ok(!unchanged.calls.some((c) => c[1] === "edit"));
});

test("the draft is marked ready at the end when it closes an issue", () => {
  const ready = fakeGh([
    ["pr view 9", '{"isDraft":true,"body":"x\\n\\nCloses #3"}'],
    ["issue view 3", "CLOSED"],
    ["pr ready 9", ""],
  ]);
  assert.equal(markBatchPrReady(ready.gh, 9), true);
  assert.deepEqual(ready.calls.at(-1), ["pr", "ready", "9"]);

  const empty = fakeGh([["pr view 9", '{"isDraft":true,"body":"Autonomous implementation"}']]);
  assert.equal(markBatchPrReady(empty.gh, 9), false);
  assert.ok(!empty.calls.some((c) => c[1] === "ready"));

  const already = fakeGh([
    ["pr view 9", '{"isDraft":false,"body":"Closes #3"}'],
    ["issue view 3", "CLOSED"],
  ]);
  assert.equal(markBatchPrReady(already.gh, 9), false);
  assert.ok(!already.calls.some((c) => c[1] === "ready"));
});

test("with a label, only a draft that carries it is marked ready", () => {
  const labelled = fakeGh([
    ["pr view 9", '{"isDraft":true,"body":"Closes #3","labels":[{"name":"agent"}]}'],
    ["issue view 3", "CLOSED"],
    ["pr ready 9", ""],
  ]);
  assert.equal(markBatchPrReady(labelled.gh, 9, "agent"), true);
  assert.deepEqual(labelled.calls.at(-1), ["pr", "ready", "9"]);

  const bare = fakeGh([["pr view 9", '{"isDraft":true,"body":"Closes #3","labels":[]}']]);
  assert.equal(markBatchPrReady(bare.gh, 9, "agent"), false);
  assert.ok(!bare.calls.some((c) => c[1] === "ready"));
});

test("withoutFalseCloses keeps the keywords of closed issues", () => {
  const open = (issue: number) => issue !== 3;
  const cases: [string, string | undefined][] = [
    ["Closes #3", undefined],
    ["PR nemá řádek `Closes #59`.", "PR nemá řádek `issue #59`."],
    ["žádné `closes #62`", "žádné `issue #62`"],
    ["Fixes: #7 and resolved #8", "issue #7 and issue #8"],
    ["Closes #3\nCloses #59", "Closes #3\nissue #59"],
    ["`Closes #<N>` line, see #59", undefined],
    ["encloses #59", undefined],
  ];
  for (const [body, expected] of cases)
    assert.equal(withoutFalseCloses(body, open), expected, body);
});

test("markBatchPrReady keeps a draft that only mentions an open issue", () => {
  let body = "PR nemá řádek `Closes #59`.";
  const { gh, calls } = fakeGh([
    ["pr view", () => JSON.stringify({ isDraft: true, body, labels: [] })],
    ["issue view 59", "OPEN"],
    [
      "pr edit",
      (args) => {
        body = args[args.indexOf("--body") + 1] ?? "";
        return "";
      },
    ],
  ]);
  assert.equal(markBatchPrReady(gh, 9), false);
  assert.equal(body, "PR nemá řádek `issue #59`.");
  assert.ok(!calls.some((c) => c[1] === "ready"));
});

test("a PR that changes no file is never marked ready, whatever its body closes", () => {
  const { gh, calls } = fakeGh([
    ["pr view 9 --json changedFiles", "0"],
    ["pr view 9", '{"isDraft":true,"body":"Closes #3","labels":[]}'],
    ["issue view 3", "CLOSED"],
    ["pr ready 9", ""],
  ]);
  assert.throws(() => markBatchPrReady(gh, 9), /changes no file/);
  assert.ok(!calls.some((c) => c[1] === "ready"));
});

test("a PR whose changes GitHub does not tell stays a draft", () => {
  for (const answer of ["", "null", "HTTP 502"]) {
    const { gh, calls } = fakeGh([
      ["pr view 9 --json changedFiles", answer],
      ["pr view 9", '{"isDraft":true,"body":"Closes #3","labels":[]}'],
      ["issue view 3", "CLOSED"],
      ["pr ready 9", ""],
    ]);
    assert.throws(() => markBatchPrReady(gh, 9), /GitHub did not say/);
    assert.ok(!calls.some((c) => c[1] === "ready"));
  }
});

test("markBatchPrReady keeps the line of a closed issue and drops only the open one", () => {
  let body = "Closes #3\nnemá `Closes #59`";
  const { gh, calls } = fakeGh([
    ["pr view", () => JSON.stringify({ isDraft: true, body, labels: [] })],
    ["issue view 3", "CLOSED"],
    ["issue view 59", "OPEN"],
    [
      "pr edit",
      (args) => {
        body = args[args.indexOf("--body") + 1] ?? "";
        return "";
      },
    ],
    ["pr ready", ""],
  ]);
  assert.equal(markBatchPrReady(gh, 9), true);
  assert.equal(body, "Closes #3\nnemá `issue #59`");
  assert.ok(calls.some((c) => c[1] === "ready"));
});

test("markBatchPrReady drops the keyword of an open issue from a PR already ready", () => {
  let body = "nemá `Closes #59`";
  const { gh, calls } = fakeGh([
    ["pr view", () => JSON.stringify({ isDraft: false, body, labels: [{ name: "agent" }] })],
    ["issue view 59", "OPEN"],
    [
      "pr edit",
      (args) => {
        body = args[args.indexOf("--body") + 1] ?? "";
        return "";
      },
    ],
  ]);
  assert.equal(markBatchPrReady(gh, 9, "agent"), false);
  assert.equal(body, "nemá `issue #59`");
  assert.ok(!calls.some((c) => c[1] === "ready"));
});

test("markBatchPrReady leaves the body of a PR the batch does not own", () => {
  const { gh, calls } = fakeGh([
    ["pr view", JSON.stringify({ isDraft: true, body: "Closes #59", labels: [{ name: "human" }] })],
  ]);
  assert.equal(markBatchPrReady(gh, 9, "agent"), false);
  assert.ok(!calls.some((c) => c[1] === "edit" || c[0] === "issue"));
});

test("dropFalseClosesOfBatchPr edits the body of a PR of the batch only", () => {
  // [labels, head, own] -> whether `Fixes #59` (issue open) becomes a plain mention.
  const cases: [string[], string, boolean, boolean][] = [
    [[], "human/fix", false, false], // a human's PR pushed to during the run
    [["bug"], "human/fix", false, false], // a human's PR with other labels
    [["agent"], "human/fix", false, true], // the agent's PR
    [["bug", "agent"], "backlog/issue-7", false, true],
    [[], "backlog/issue-3", false, true], // the batch branch's PR, resumed without the label
    [[], "human/fix", true, true], // the draft this start opened
  ];
  for (const [labels, head, own, edited] of cases) {
    const { gh, calls } = fakeGh([
      [
        "pr view 12",
        JSON.stringify({
          body: "Fixes #59",
          headRefName: head,
          labels: labels.map((name) => ({ name })),
        }),
      ],
      ["issue view 59", "OPEN"],
      ["pr edit 12", ""],
    ]);
    dropFalseClosesOfBatchPr(gh, 12, { label: "agent", branch: "backlog/issue-3", own });
    const edit = calls.find((c) => c[1] === "edit");
    assert.equal(edit !== undefined, edited, `${labels.join(",")} ${head} own=${own}`);
    if (edit) assert.equal(edit[edit.indexOf("--body") + 1], "issue #59");
    // A human's PR is not even checked against the issues.
    if (!edited) assert.ok(!calls.some((c) => c[0] === "issue"));
  }
});

test("dropFalseClosesOfBatchPr throws when the PR cannot be read", () => {
  const { gh } = fakeGh([["pr view 12", new Error("HTTP 502")]]);
  assert.throws(
    () => dropFalseClosesOfBatchPr(gh, 12, { label: "agent", branch: "b", own: true }),
    /HTTP 502/,
  );
});

test("blockIssues creates the label, labels every issue and comments why", () => {
  const { gh, calls } = fakeGh([
    ["label create", ""],
    ["issue edit", ""],
    ["issue comment", ""],
  ]);
  assert.deepEqual(blockIssues(gh, [3, 4], "agent-blocked", "No code change."), {
    blocked: [3, 4],
    failed: [],
    uncommented: [],
  });
  assert.deepEqual(calls[0].slice(0, 3), ["label", "create", "agent-blocked"]);
  assert.deepEqual(calls.slice(1), [
    ["issue", "edit", "3", "--add-label", "agent-blocked"],
    ["issue", "comment", "3", "--body", "No code change."],
    ["issue", "edit", "4", "--add-label", "agent-blocked"],
    ["issue", "comment", "4", "--body", "No code change."],
  ]);
});

test("blockIssues labels in a repo where the label exists: the refused create is no failure", () => {
  const { gh } = fakeGh([
    ["label create", new Error("label with name agent-blocked already exists")],
    ["issue edit", ""],
    ["issue comment", ""],
  ]);
  assert.deepEqual(blockIssues(gh, [3], "agent-blocked", "x").blocked, [3]);
});

test("blockIssues with no issue asks gh for nothing", () => {
  const { gh, calls } = fakeGh([]);
  assert.deepEqual(blockIssues(gh, [], "agent-blocked", "x").blocked, []);
  assert.deepEqual(calls, []);
});

test("blockIssues goes on after an issue gh refuses, and comments only on a labelled one", () => {
  const { gh, calls } = fakeGh([
    ["label create", ""],
    ["issue edit 3", new Error("'agent-blocked' not found")],
    ["issue edit 4", ""],
    ["issue comment", ""],
  ]);
  const result = blockIssues(gh, [3, 4], "agent-blocked", "No code change.");
  assert.deepEqual(result.blocked, [4]);
  assert.deepEqual(result.failed, [{ issue: 3, reason: "'agent-blocked' not found" }]);
  assert.ok(!calls.some((c) => c[1] === "comment" && c[2] === "3"));
});

test("blockIssues counts an issue as blocked when only its comment fails", () => {
  const { gh } = fakeGh([
    ["label create", ""],
    ["issue edit", ""],
    ["issue comment", new Error("HTTP 502")],
  ]);
  assert.deepEqual(blockIssues(gh, [3], "agent-blocked", "No code change."), {
    blocked: [3],
    failed: [],
    uncommented: [3],
  });
});
