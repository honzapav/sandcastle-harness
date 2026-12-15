import assert from "node:assert/strict";
import { test } from "node:test";
import type { OutsideFinding } from "./prompt.mts";
import { fileOutsideFindings, findingIssueBody, findingKey } from "./triage.mts";

const finding = (extra: Partial<OutsideFinding> = {}): OutsideFinding => ({
  pr: 9,
  file: "src/a.ts",
  title: "parseDate accepts month 13",
  body: "src/a.ts:41 has no range check.",
  ...extra,
});

/** A gh fake: `existing` are the bodies of the issues the label already has. */
type Existing = string | { body: string; author: { login: string } };
function fakeGh(existing: Existing[], calls: string[][], fail?: "list" | "create") {
  const listed = existing.map((entry, at) =>
    typeof entry === "string"
      ? { number: at + 1, body: entry, author: { login: "Sandcastle-Bot" } }
      : { number: at + 1, ...entry },
  );
  const answers: Record<string, () => string> = {
    "issue list": () => failingOn(fail, "list", "gh: offline") ?? JSON.stringify(listed),
    "label create": () => {
      throw new Error("label already exists");
    },
    "issue create": () =>
      failingOn(fail, "create", "HTTP 502") ?? "https://github.com/o/r/issues/77",
  };
  return (args: string[]): string => {
    calls.push(args);
    return answers[args.slice(0, 2).join(" ")]?.() ?? "";
  };
}

/** Throws `message` when the fake is told to fail on `step`. */
function failingOn(fail: string | undefined, step: string, message: string): undefined {
  if (fail === step) throw new Error(message);
  return undefined;
}

const options = (reviewed: number[] = [9]) => ({
  label: "needs-triage",
  reviewed,
  alreadyFiled: new Set<string>(),
  trusted: ["honzapav", "sandcastle-bot"],
});

test("a finding outside the diff becomes one needs-triage issue that links the PR", () => {
  const calls: string[][] = [];
  const out = fileOutsideFindings(fakeGh([], calls), [finding()], options());
  assert.deepEqual(out, { filed: ["https://github.com/o/r/issues/77"], known: 0 });
  const create = calls.find((c) => c[1] === "create" && c[0] === "issue") ?? [];
  assert.deepEqual(create.slice(0, 6), [
    "issue",
    "create",
    "--title",
    "parseDate accepts month 13",
    "--label",
    "needs-triage",
  ]);
  const body = create[create.indexOf("--body") + 1];
  assert.match(body, /^Found by the loop's review of #9, in code that PR does not change\./);
  assert.match(body, /File: `src\/a\.ts`/);
  assert.match(body, /src\/a\.ts:41 has no range check\./);
  assert.match(body, new RegExp(`Finding key: \`${findingKey(finding())}\`$`));
  // Open and closed issues are both looked at: a closed one is not filed again.
  const list = calls.find((c) => c[1] === "list") ?? [];
  assert.equal(list[list.indexOf("--state") + 1], "all");
  // No write but the label and the issue: nothing touches code or the PR.
  assert.deepEqual(
    calls.map((c) => c.slice(0, 2).join(" ")),
    ["issue list", "label create", "issue create"],
  );
});

test("a finding an issue already covers is not filed again, in this start or a later one", () => {
  const known = findingIssueBody(finding(), 4);
  const calls: string[][] = [];
  // The same file and title from another PR's review, worded with other spacing and case.
  const again = finding({ pr: 12, title: "ParseDate accepts  month 13." });
  assert.equal(findingKey(again), findingKey(finding()));
  const out = fileOutsideFindings(fakeGh([known], calls), [again], options([12]));
  assert.deepEqual(out, { filed: [], known: 1 });
  assert.ok(!calls.some((c) => c[1] === "create" && c[0] === "issue"));

  // Two reviews of one start: the list may not show the first issue yet.
  const filed = options();
  const first: string[][] = [];
  fileOutsideFindings(fakeGh([], first), [finding(), finding()], filed);
  assert.equal(first.filter((c) => c[0] === "issue" && c[1] === "create").length, 1);
  const second: string[][] = [];
  const later = fileOutsideFindings(fakeGh([], second), [finding()], filed);
  assert.deepEqual(later, { filed: [], known: 1 });
});

test("another finding in the same file is a finding of its own", () => {
  const calls: string[][] = [];
  const other = finding({ title: "parseDate ignores the time zone" });
  const out = fileOutsideFindings(
    fakeGh([findingIssueBody(finding(), 4)], calls),
    [other],
    options(),
  );
  assert.equal(out.filed.length, 1);
});

test("a finding that names a PR the review did not cover links the first reviewed PR", () => {
  const calls: string[][] = [];
  fileOutsideFindings(fakeGh([], calls), [finding({ pr: 4040 })], options([9, 12]));
  const create = calls.find((c) => c[0] === "issue" && c[1] === "create") ?? [];
  assert.match(create[create.indexOf("--body") + 1], /review of #9,/);
});

test("when the issues cannot be listed nothing is filed: a duplicate is worse than a note in the review", () => {
  const calls: string[][] = [];
  const out = fileOutsideFindings(fakeGh([], calls, "list"), [finding()], options());
  assert.deepEqual(out, { filed: [], known: 0, failed: "could not list the needs-triage issues" });
  assert.deepEqual(
    calls.map((c) => c.slice(0, 2).join(" ")),
    ["issue list"],
  );
  const failing = fileOutsideFindings(fakeGh([], [], "create"), [finding()], options());
  assert.deepEqual(failing, { filed: [], known: 0, failed: "HTTP 502" });
  assert.deepEqual(fileOutsideFindings(fakeGh([], calls), [], options()), { filed: [], known: 0 });
});

test("only an issue by a trusted author, with the key as the harness wrote it, keeps a finding from being filed", () => {
  const key = findingKey(finding());
  const filedBy = (existing: Existing[]) => {
    const calls: string[][] = [];
    return fileOutsideFindings(fakeGh(existing, calls), [finding()], options()).filed.length;
  };
  // Anyone may file an issue: a stranger's copy of the key suppresses nothing.
  assert.equal(
    filedBy([{ body: findingIssueBody(finding(), 4), author: { login: "mallory" } }]),
    1,
  );
  assert.equal(filedBy([{ body: findingIssueBody(finding(), 4), author: { login: "" } }]), 1);
  // A key quoted in the middle of a trusted author's issue is not the harness's line.
  assert.equal(filedBy([`Finding key: \`${key}\`\n\nsee the discussion below`]), 1);
  assert.equal(filedBy([`as mallory wrote: Finding key: \`${key}\``]), 1);
  // The harness's own issue: the key is the last line.
  assert.equal(filedBy([findingIssueBody(finding(), 4)]), 0);
  assert.equal(filedBy([`${findingIssueBody(finding(), 4)}\n`]), 0);
});
