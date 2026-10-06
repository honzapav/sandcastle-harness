import assert from "node:assert/strict";
import { test } from "node:test";
import {
  listOpenPullRequests,
  type OpenPullRequest,
  resolveBatchBranch,
  reviewTargets,
} from "./batch.mts";
import { normalizeConfig } from "./config.mts";

const config = normalizeConfig({
  project: "demo",
  keychain: { githubToken: "sandcastle.demo.github-pat" },
});
const now = new Date(2026, 8, 14, 9);

test("continues on the newest batch branch with an open PR", () => {
  const heads = () => [
    "feature/x",
    "backlog/2026-09-10",
    "backlog/2026-09-13",
    "backlog/not-a-date",
  ];
  assert.deepEqual(resolveBatchBranch(config, heads, {}, now), {
    branch: "backlog/2026-09-13",
    resumed: true,
  });
});

test("only <prefix>/YYYY-MM-DD is a batch branch", () => {
  const heads = () => ["backlog-2026-09-13", "team/backlog/2026-09-13", "backlog/2026-09-13/x"];
  assert.deepEqual(resolveBatchBranch(config, heads, {}, now), {
    branch: "backlog/2026-09-14",
    resumed: false,
  });
});

test("opens today's branch when no batch PR is open", () => {
  assert.deepEqual(
    resolveBatchBranch(config, () => ["feature/x"], {}, now),
    { branch: "backlog/2026-09-14", resumed: false },
  );
  assert.deepEqual(
    resolveBatchBranch(config, () => [], {}, now),
    { branch: "backlog/2026-09-14", resumed: false },
  );
});

test("today's own open PR is not a resume", () => {
  assert.deepEqual(
    resolveBatchBranch(config, () => ["backlog/2026-09-14"], {}, now),
    { branch: "backlog/2026-09-14", resumed: false },
  );
});

test("SANDCASTLE_BRANCH wins and gh is not consulted", () => {
  let asked = false;
  const choice = resolveBatchBranch(
    config,
    () => {
      asked = true;
      return ["backlog/2026-09-13"];
    },
    { SANDCASTLE_BRANCH: "backlog/2026-09-01" },
    now,
  );
  assert.deepEqual(choice, { branch: "backlog/2026-09-01", resumed: false });
  assert.equal(asked, false);
});

test("a failing gh lookup falls back to today's branch", () => {
  const choice = resolveBatchBranch(
    config,
    () => {
      throw new Error("gh: not logged in");
    },
    {},
    now,
  );
  assert.deepEqual(choice, { branch: "backlog/2026-09-14", resumed: false });
});

test("a prefix with regex characters is matched literally", () => {
  const c = normalizeConfig({
    project: "demo",
    keychain: { githubToken: "x" },
    branchPrefix: "bot.v2/batch",
  });
  assert.deepEqual(
    resolveBatchBranch(c, () => ["botxv2/batch/2026-09-13", "bot.v2/batch/2026-09-12"], {}, now),
    { branch: "bot.v2/batch/2026-09-12", resumed: true },
  );
});

const pr = (number: number, head: string, headOid: string): OpenPullRequest => ({
  number,
  head,
  headOid,
});

test("the review covers the batch PR and every PR opened or pushed to during the run", () => {
  const before = [
    pr(10, "backlog/2026-09-14", "a1"),
    pr(11, "feature/human", "b1"),
    pr(12, "feature/pushed", "c1"),
  ];
  const now = [
    pr(10, "backlog/2026-09-14", "a1"),
    pr(11, "feature/human", "b1"),
    pr(12, "feature/pushed", "c2"),
    pr(520, "agent/central-migration-462", "d1"),
  ];
  assert.deepEqual(reviewTargets(before, now, "backlog/2026-09-14"), [10, 12, 520]);
});

test("without a start snapshot the review covers the batch PR only", () => {
  const now = [pr(10, "backlog/2026-09-14", "a1"), pr(520, "agent/side", "d1")];
  assert.deepEqual(reviewTargets(undefined, now, "backlog/2026-09-14"), [10]);
});

test("a closed or merged PR is not reviewed", () => {
  assert.deepEqual(reviewTargets([], [], "backlog/2026-09-14"), []);
});

test("open PRs come from gh as JSON; a gh failure is no list", () => {
  let asked: string[] = [];
  const list = listOpenPullRequests((args) => {
    asked = args;
    return JSON.stringify([{ number: 7, headRefName: "x", headRefOid: "abc" }]);
  });
  assert.deepEqual(list, [pr(7, "x", "abc")]);
  assert.ok(asked.includes("number,headRefName,headRefOid"));
  assert.ok(!asked.includes("--base"), "side-branch PRs may target any base");
  assert.equal(
    listOpenPullRequests(() => {
      throw new Error("offline");
    }),
    undefined,
  );
  assert.equal(
    listOpenPullRequests(() => "not json"),
    undefined,
  );
});
