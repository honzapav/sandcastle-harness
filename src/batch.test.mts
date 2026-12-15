import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Backlog,
  isBatchBranch,
  isLoopPr,
  isThemeBranch,
  listOpenPullRequests,
  type OpenPullRequest,
  OWN_HEADS_JQ,
  planThemes,
  readBacklog,
  resolveBatchBranch,
  reviewTargets,
  themeNote,
  themesInScope,
  trackedIssues,
} from "./batch.mts";
import { normalizeConfig } from "./config.mts";

const config = normalizeConfig({
  project: "demo",
  keychain: { githubToken: "sandcastle.demo.github-pat" },
});
const now = new Date(2026, 8, 14, 9);

test("names the newest open batch PR, in gh's newest-first order", () => {
  const heads = () => [
    "feature/x",
    "backlog/not-a-date",
    "backlog/tracking-12",
    "backlog/2026-09-13",
    "backlog/2026-09-10",
  ];
  assert.deepEqual(resolveBatchBranch(config, heads, {}, now), {
    branch: "backlog/tracking-12",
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

test("the review covers the batch PR and the loop's own side PRs, nobody else's", () => {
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
    pr(521, "feature/opened-by-someone", "e1"),
  ];
  const asked: number[] = [];
  const own = (candidate: { number: number }) => {
    asked.push(candidate.number);
    return candidate.number === 520;
  };
  assert.deepEqual(reviewTargets(before, now, "backlog/2026-09-14", own), [10, 520]);
  // Only a PR opened or pushed to since the snapshot is a candidate at all.
  assert.deepEqual(asked, [12, 520, 521]);
});

test("without a start snapshot the review covers the batch PR only", () => {
  const now = [pr(10, "backlog/2026-09-14", "a1"), pr(520, "agent/side", "d1")];
  assert.deepEqual(
    reviewTargets(undefined, now, "backlog/2026-09-14", () => true),
    [10],
  );
});

test("a closed or merged PR is not reviewed", () => {
  assert.deepEqual(
    reviewTargets([], [], "backlog/2026-09-14", () => true),
    [],
  );
});

test("a side PR is the loop's own by the agent label and its commits, not by who opened it", () => {
  const own = (labels: string[], commits: string[]) => isLoopPr(labels, commits, "agent", "RALPH");
  assert.equal(own(["agent"], ["RALPH: add the migration", "Merge branch 'main' into x"]), true);
  assert.equal(own([], ["RALPH: add the migration"]), false);
  assert.equal(own(["agent"], ["RALPH: one", "fix: by another agent"]), false);
  assert.equal(own(["agent"], ["RALPHY: not the prefix"]), false);
  assert.equal(own(["agent"], []), false);
});

test("open PRs come from gh as JSON; a gh failure is no list", () => {
  let asked: string[] = [];
  const list = listOpenPullRequests((args) => {
    asked = args;
    return JSON.stringify([
      { number: 7, headRefName: "x", headRefOid: "abc", isCrossRepository: false },
      // From a fork, named like a batch branch: never the loop's, so not in the list.
      { number: 8, headRefName: "backlog/issue-3", headRefOid: "f", isCrossRepository: true },
      // gh did not say where the head lives: not taken for the repo's own.
      { number: 9, headRefName: "backlog/issue-4", headRefOid: "g" },
    ]);
  });
  assert.deepEqual(list, [pr(7, "x", "abc")]);
  assert.ok(asked.includes("number,headRefName,headRefOid,isCrossRepository"));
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

test("theme branches and dated branches are told apart, literally", () => {
  assert.ok(isThemeBranch(config, "backlog/tracking-12"));
  assert.ok(isThemeBranch(config, "backlog/issue-7"));
  assert.ok(!isThemeBranch(config, "backlog/2026-09-13"));
  assert.ok(!isThemeBranch(config, "backlog/issue-7/x"));
  assert.ok(!isThemeBranch(config, "other/issue-7"));
  assert.ok(isBatchBranch(config, "backlog/2026-09-13"));
  assert.ok(isBatchBranch(config, "backlog/issue-7"));
  assert.ok(!isBatchBranch(config, "feature/x"));
});

test("a tracking body lists plain #N references only, each once", () => {
  assert.deepEqual(
    trackedIssues("- [ ] #3\n- [x] #5 after #3\nother/repo#9, abc#10, ##11, https://x/y#12"),
    [3, 5],
  );
});

const backlog = (ready: Backlog["ready"], tracking: Backlog["tracking"] = []): Backlog => ({
  ready,
  tracking,
});

test("one tracking issue is one theme, an unlisted issue stands alone", () => {
  const themes = planThemes(
    config,
    backlog(
      [{ number: 9 }, { number: 3 }, { number: 5 }, { number: 4 }],
      [{ number: 20, body: "Order: #5, then #3" }],
    ),
    [],
  );
  assert.deepEqual(themes, [
    { branch: "backlog/tracking-20", tracking: 20, issues: [3, 5], resumed: false },
    { branch: "backlog/issue-4", issues: [4], resumed: false },
    { branch: "backlog/issue-9", issues: [9], resumed: false },
  ]);
});

test("no size cap: every listed issue stays in its theme", () => {
  const numbers = Array.from({ length: 60 }, (_, i) => i + 1);
  const themes = planThemes(
    config,
    backlog(
      numbers.map((number) => ({ number })),
      [{ number: 100, body: numbers.map((n) => `#${n}`).join(" ") }],
    ),
    [],
  );
  assert.equal(themes.length, 1);
  assert.deepEqual(themes[0].issues, numbers);
});

test("a theme with an open PR comes first, then by lowest issue", () => {
  const themes = planThemes(config, backlog([{ number: 3 }, { number: 8 }]), [
    pr(40, "backlog/issue-8", "a"),
  ]);
  assert.deepEqual(
    themes.map((t) => [t.branch, t.resumed]),
    [
      ["backlog/issue-8", true],
      ["backlog/issue-3", false],
    ],
  );
});

test("an issue two tracking issues list belongs to the older one", () => {
  const shared = planThemes(
    config,
    backlog(
      [{ number: 3 }],
      [
        { number: 30, body: "#3" },
        { number: 20, body: "#3" },
      ],
    ),
    [],
  );
  assert.equal(shared[0].branch, "backlog/tracking-20");
});

test("a follow-up of an open batch PR joins its branch; of anything else it stands alone", () => {
  const prs = [
    pr(40, "backlog/tracking-20", "a"),
    pr(41, "backlog/2026-09-13", "b"),
    pr(42, "feature/x", "c"),
  ];
  const themes = planThemes(
    config,
    backlog(
      [
        { number: 3 },
        { number: 6, followsPr: 40 },
        { number: 7, followsPr: 41 },
        { number: 8, followsPr: 42 },
        { number: 9, followsPr: 999 },
      ],
      [{ number: 20, body: "#3" }],
    ),
    prs,
  );
  assert.deepEqual(
    themes.map((t) => [t.branch, t.issues]),
    [
      ["backlog/tracking-20", [3, 6]],
      ["backlog/2026-09-13", [7]],
      ["backlog/issue-8", [8]],
      ["backlog/issue-9", [9]],
    ],
  );
});

test("a tracking issue beats the follow-up line", () => {
  const themes = planThemes(
    config,
    backlog([{ number: 6, followsPr: 40 }], [{ number: 20, body: "#6" }]),
    [pr(40, "backlog/issue-2", "a")],
  );
  assert.equal(themes[0].branch, "backlog/tracking-20");
});

test("the backlog is read from gh; untrusted text decides nothing", () => {
  const asked: string[][] = [];
  const read = readBacklog(
    (args) => {
      asked.push(args);
      return args.includes(config.labels.tracking) && args[5] === config.labels.tracking
        ? JSON.stringify([
            { number: 20, author: { login: "HonzaPav" }, body: "#3" },
            { number: 21, author: { login: "mallory" }, body: "#4" },
          ])
        : JSON.stringify([
            {
              number: 3,
              author: { login: "honzapav" },
              body: "plain",
              labels: [{ name: "agent-ready" }, { name: "priority" }],
              updatedAt: "2026-12-11T08:00:00Z",
            },
            { number: 4, author: { login: "honzapav" }, body: "Regression of #40\n\ntext" },
            { number: 5, author: { login: "mallory" }, body: "Scope cut of #40" },
            { number: 6, author: null, body: "see\nRegression of #40" },
            { number: 7, author: { login: "honzapav" }, body: "**Závisí na:** #3, PR #41." },
            { number: 8, author: { login: "mallory" }, body: "Depends on #3" },
          ]);
    },
    config.labels,
    ["honzapav"],
  );
  assert.deepEqual(read, {
    ready: [
      { number: 3, priority: true, stamp: "2026-12-11T08:00:00Z" },
      { number: 4, followsPr: 40 },
      { number: 5 },
      { number: 6 },
      { number: 7, predecessors: [3] },
      { number: 8 },
    ],
    tracking: [{ number: 20, body: "#3" }],
  });
  const search = asked[0][asked[0].indexOf("--search") + 1];
  for (const label of [config.labels.humanOnly, config.labels.blocked, config.labels.tracking])
    assert.ok(search.includes(`-label:"${label}"`));
});

test("a gh failure or non-list output is no backlog", () => {
  const offline = () => {
    throw new Error("offline");
  };
  assert.equal(readBacklog(offline, config.labels, []), undefined);
  assert.equal(
    readBacklog(() => "not json", config.labels, []),
    undefined,
  );
  assert.equal(
    readBacklog(() => "{}", config.labels, []),
    undefined,
  );
});

test("a scope naming issues narrows themes to them; free text keeps every theme", () => {
  const themes = [
    { branch: "backlog/tracking-20", tracking: 20, issues: [3, 5], resumed: false },
    { branch: "backlog/issue-9", issues: [9], resumed: false },
  ];
  assert.deepEqual(themesInScope(themes, "only issue #5"), [{ ...themes[0], issues: [5] }]);
  assert.deepEqual(themesInScope(themes, "only the docs"), themes);
  assert.deepEqual(themesInScope(themes, ""), themes);
  assert.deepEqual(themesInScope(themes, "only #77"), []);
});

test("the note names the branch, the issues and the tracking issue", () => {
  const note = themeNote({
    branch: "backlog/tracking-20",
    tracking: 20,
    issues: [3, 5],
    resumed: false,
  });
  assert.match(note, /`backlog\/tracking-20`/);
  assert.match(note, /#3, #5/);
  assert.match(note, /tracking issue #20/);
  assert.doesNotMatch(
    themeNote({ branch: "backlog/issue-9", issues: [9], resumed: false }),
    /tracking issue/,
  );
});

test("a fork's PR named like a theme branch neither resumes the theme nor takes a follow-up nor gets reviewed", () => {
  const forkPrs = JSON.stringify([
    { number: 40, headRefName: "backlog/issue-3", headRefOid: "f1", isCrossRepository: true },
  ]);
  const open = listOpenPullRequests(() => forkPrs) ?? [];
  const themes = planThemes(
    config,
    { ready: [{ number: 3 }, { number: 6, followsPr: 40 }], tracking: [] },
    open,
  );
  assert.deepEqual(
    themes.map((t) => [t.branch, t.resumed]),
    [
      ["backlog/issue-3", false],
      ["backlog/issue-6", false],
    ],
  );
  assert.deepEqual(
    reviewTargets([], open, "backlog/issue-3", () => true),
    [],
  );
});

test("the resumed batch branch is looked up among the repo's own PRs", () => {
  assert.equal(OWN_HEADS_JQ, ".[] | select(.isCrossRepository | not) | .headRefName");
});
