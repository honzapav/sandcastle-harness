import assert from "node:assert/strict";
import { test } from "node:test";
import { closedIssues, formatIssues } from "./issues.mts";

test("collects distinct issue numbers from closing keywords, sorted", () => {
  const messages = [
    "RALPH: add limit test\n\nRefs #40.",
    "RALPH: fail fast on auth errors\n\nCloses #15",
    "RALPH: reject unknown config keys\n\nfixes #12\nCloses #15",
    "RALPH: docs\n\nResolved: #7 and closes #100",
  ];
  assert.deepEqual(closedIssues(messages), [7, 12, 15, 100]);
});

test("ignores references that do not close", () => {
  assert.deepEqual(
    closedIssues([
      "see #3",
      "part of #4",
      "Closes: nothing",
      "closes#5 (no space, GitHub ignores it too)",
    ]),
    [],
  );
  assert.deepEqual(closedIssues([]), []);
});

test("formats as a comma list", () => {
  assert.equal(formatIssues([7, 12]), "#7, #12");
  assert.equal(formatIssues([]), "");
});
