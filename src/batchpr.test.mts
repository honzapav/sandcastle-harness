import assert from "node:assert/strict";
import { test } from "node:test";
import {
  findBatchPr,
  markBatchPrReady,
  openDraftBatchPr,
  syncCloses,
  withCloses,
} from "./batchpr.mts";

// gh is faked by a table of answers keyed on the start of its argv; every
// call is recorded so the tests assert what the harness asked GitHub for.

type Answer = string | Error | ((args: string[]) => string);

function fakeGh(answers: [string, Answer][]): {
  gh: (args: string[]) => string;
  calls: string[][];
} {
  const calls: string[][] = [];
  const gh = (args: string[]): string => {
    calls.push(args);
    const joined = args.join(" ");
    const hit = answers.find(([prefix]) => joined.startsWith(prefix));
    if (!hit) throw new Error(`unexpected gh ${joined}`);
    const answer = hit[1];
    if (answer instanceof Error) throw answer;
    return typeof answer === "function" ? answer(args) : answer;
  };
  return { gh, calls };
}

const batch = {
  branch: "ralph/backlog-2026-09-27",
  mainBranch: "main",
  label: "agent",
  commitPrefix: "RALPH",
};

test("finds the open PR of the batch branch", () => {
  const { gh, calls } = fakeGh([
    ["pr list", '[{"number":9,"url":"https://github.com/honzapav/portuni/pull/9","isDraft":true}]'],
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
    "1",
    "--json",
    "number,url",
  ]);
  assert.equal(findBatchPr(fakeGh([["pr list", "[]"]]).gh, batch.branch), undefined);
  assert.equal(findBatchPr(fakeGh([["pr list", "not json"]]).gh, batch.branch), undefined);
});

test("a new batch gets an empty commit on main, then a draft PR from it", () => {
  const { gh, calls } = fakeGh([
    ["api repos/{owner}/{repo}/git/matching-refs/heads/ralph/backlog-2026-09-27", ""],
    ["api repos/{owner}/{repo}/git/ref/heads/main", "mainsha"],
    ["api repos/{owner}/{repo}/git/commits/mainsha", "treesha"],
    ["api -X POST repos/{owner}/{repo}/git/commits", "emptysha"],
    ["api -X POST repos/{owner}/{repo}/git/refs", "{}"],
    ["pr create", "https://github.com/honzapav/portuni/pull/12\n"],
  ]);
  assert.deepEqual(openDraftBatchPr(gh, batch), {
    number: 12,
    url: "https://github.com/honzapav/portuni/pull/12",
  });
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
  const create = calls.find((c) => c[0] === "pr" && c[1] === "create") ?? [];
  assert.ok(create.includes("--draft"));
  assert.deepEqual(create.slice(create.indexOf("--base"), create.indexOf("--base") + 2), [
    "--base",
    "main",
  ]);
  assert.deepEqual(create.slice(create.indexOf("--head"), create.indexOf("--head") + 2), [
    "--head",
    batch.branch,
  ]);
  assert.deepEqual(create.slice(create.indexOf("--label"), create.indexOf("--label") + 2), [
    "--label",
    "agent",
  ]);
  assert.match(create[create.indexOf("--body") + 1], /^Autonomous implementation by Sandcastle/);
});

test("a branch that already exists on origin is left as it is", () => {
  const { gh, calls } = fakeGh([
    ["api repos/{owner}/{repo}/git/matching-refs/heads/", "branchsha"],
    ["pr create", "https://github.com/honzapav/portuni/pull/13"],
  ]);
  assert.equal(openDraftBatchPr(gh, batch).number, 13);
  assert.ok(!calls.some((c) => c.includes("-X")), "no commit or ref is written");
});

test("a repo without the agent label still gets the draft PR, unlabelled", () => {
  let creates = 0;
  const { gh, calls } = fakeGh([
    ["api repos/{owner}/{repo}/git/matching-refs/heads/", "branchsha"],
    [
      "pr create",
      (args) => {
        creates++;
        if (args.includes("--label")) throw new Error("could not add label: 'agent' not found");
        return "https://github.com/honzapav/portuni/pull/14";
      },
    ],
  ]);
  assert.equal(openDraftBatchPr(gh, batch).number, 14);
  assert.equal(creates, 2);
  assert.ok(!(calls.at(-1) ?? []).includes("--label"));
});

test("a gh failure while opening throws for the caller to log", () => {
  const { gh } = fakeGh([["api repos/{owner}/{repo}/git/matching-refs/", new Error("HTTP 401")]]);
  assert.throws(() => openDraftBatchPr(gh, batch), /HTTP 401/);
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
    ["pr ready 9", ""],
  ]);
  assert.equal(markBatchPrReady(ready.gh, 9), true);
  assert.deepEqual(ready.calls.at(-1), ["pr", "ready", "9"]);

  const empty = fakeGh([["pr view 9", '{"isDraft":true,"body":"Autonomous implementation"}']]);
  assert.equal(markBatchPrReady(empty.gh, 9), false);
  assert.ok(!empty.calls.some((c) => c[1] === "ready"));

  const already = fakeGh([["pr view 9", '{"isDraft":false,"body":"Closes #3"}']]);
  assert.equal(markBatchPrReady(already.gh, 9), false);
  assert.ok(!already.calls.some((c) => c[1] === "ready"));
});
