import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeConfig } from "./config.mts";
import {
  assemblePrompt,
  assembleReviewPrompt,
  COMPLETE_SIGNAL,
  ISSUE_DONE_SIGNAL,
  REVIEW_DONE_SIGNAL,
  writePrompt,
  writeReviewPrompt,
} from "./prompt.mts";

function repoWithProjectSection(section: string): string {
  const root = mkdtempSync(join(tmpdir(), "harness-prompt-"));
  mkdirSync(join(root, ".sandcastle"));
  writeFileSync(join(root, ".sandcastle/prompt.project.md"), section);
  return root;
}

const config = normalizeConfig({
  project: "demo",
  keychain: { githubToken: "sandcastle.demo.github-pat" },
  labels: { ready: "agent-ready", tracking: "batch", humanOnly: "humans" },
  commitPrefix: "BOT",
  mainBranch: "develop",
});

test("fills labels, prefix, main branch and the project section", () => {
  const root = repoWithProjectSection("## Gate\n\n`npm test`\n");
  const prompt = assemblePrompt(config, root);
  assert.match(prompt, /--label agent-ready --limit 100 --json number,title,labels /);
  assert.doesNotMatch(
    prompt,
    /--label agent-ready [^\n]*--json [a-z,]*(body|comments)/,
    "the backlog list must not pull issue bodies or comments into every iteration",
  );
  assert.match(prompt, /gh issue view <N> --comments/);
  // Tracking issues are few and carry the rules, so their bodies stay.
  assert.match(prompt, /--label batch --limit 10 --json number,body/);
  assert.match(prompt, /--label batch --limit 10/);
  assert.match(prompt, /Never pick a `humans` issue/);
  assert.match(prompt, /--grep="BOT"/);
  assert.match(prompt, /`BOT: <summary>`/);
  assert.match(prompt, /git merge origin\/develop/);
  assert.match(prompt, /# Project\n\n## Gate\n\n`npm test`\n\n# Done/);
  assert.ok(prompt.includes(COMPLETE_SIGNAL));
  assert.ok(prompt.includes(ISSUE_DONE_SIGNAL));
  assert.doesNotMatch(prompt, /\{\{(?!SCOPE\}\})[A-Z_]+\}\}/);
});

test("leaves {{SCOPE}} for sandcastle", () => {
  const root = repoWithProjectSection("x");
  assert.match(assemblePrompt(config, root), /\{\{SCOPE\}\}/);
});

test("fails without a project section", () => {
  const root = mkdtempSync(join(tmpdir(), "harness-prompt-"));
  assert.throws(() => assemblePrompt(config, root), /prompt\.project\.md not found/);
});

test("writes the generated prompt under .sandcastle", () => {
  const root = repoWithProjectSection("section");
  const path = writePrompt(config, root);
  assert.equal(path, join(root, ".sandcastle/prompt.generated.md"));
  assert.match(readFileSync(path, "utf8"), /section/);
});

test("the core tells the agent to end an iteration with one issue done", () => {
  const prompt = assemblePrompt(config, repoWithProjectSection("x"));
  assert.match(prompt, /Exactly one issue per iteration, start to finish/);
  assert.match(prompt, /Never start a second issue in the same iteration/);
  // A blocked issue must not end the turn silently either.
  assert.match(
    prompt,
    /do not close it, and end the iteration with `<promise>ISSUE_DONE<\/promise>`/,
  );
});

test("a repo written for another instruction file is told to read it once", () => {
  const agents = normalizeConfig({
    project: "demo",
    keychain: { githubToken: "g" },
    instructionsFile: "AGENTS.md",
  });
  const prompt = assemblePrompt(agents, repoWithProjectSection("x"));
  assert.match(prompt, /Read `AGENTS\.md` once, at the start of the iteration/);
  assert.doesNotMatch(prompt, /CLAUDE\.md/);
});

test("the core spends the context on the issue, not on re-reading", () => {
  const prompt = assemblePrompt(config, repoWithProjectSection("x"));
  // CLAUDE.md is injected by Claude Code itself; reading it again doubles it.
  assert.doesNotMatch(prompt, /Read before writing code: `CLAUDE\.md`/);
  assert.match(prompt, /`CLAUDE\.md` is already in your context; do not read it again/);
  assert.match(prompt, /Read a file once/);
  assert.match(prompt, /Run the project's gate once the issue is implemented/);
  assert.match(prompt, /send it to a file and print the summary/);
});

test("a repo without promptVars gets the generic rules and none of the optional sentences", () => {
  const prompt = assemblePrompt(config, repoWithProjectSection("x"));
  assert.match(prompt, /The numbered items of an issue are its done-list/);
  assert.match(prompt, /never close an issue on a subset/);
  assert.match(prompt, /the fix touches that location/);
  assert.match(prompt, /A claim without the line that proves it is not done/);
  assert.match(prompt, /never for a fixed sleep/);
  assert.doesNotMatch(prompt, /Every behaviour change works in each of these runtimes/);
  assert.doesNotMatch(prompt, /Before a migration or a schema change read/);
  assert.doesNotMatch(prompt, /summary lines belong in the PR body/);
  assert.doesNotMatch(prompt, /\{\{(?!SCOPE\}\})[A-Z_]+\}\}/);
});

test("promptVars fill the sentences that apply to the repo", () => {
  const withVars = normalizeConfig({
    project: "demo",
    keychain: { githubToken: "g" },
    promptVars: {
      runtimeTargets: ["local Node", "Cloudflare Workers"],
      lessonsDoc: "docs/lessons.md",
      evidenceCommands: ["npm test", "npm run bench"],
    },
  });
  const prompt = assemblePrompt(withVars, repoWithProjectSection("x"));
  assert.match(
    prompt,
    /these runtimes: `local Node` and `Cloudflare Workers`\. One of them left out is an open issue/,
  );
  assert.match(prompt, /schema change read `docs\/lessons\.md` and follow it/);
  assert.match(prompt, /: `npm test` and `npm run bench`\./);
  assert.doesNotMatch(prompt, /\{\{(?!SCOPE\}\})[A-Z_]+\}\}/);
});

test("one variable set does not pull in the others", () => {
  const onlyLessons = normalizeConfig({
    project: "demo",
    keychain: { githubToken: "g" },
    promptVars: { lessonsDoc: "LESSONS.md" },
  });
  const prompt = assemblePrompt(onlyLessons, repoWithProjectSection("x"));
  assert.match(prompt, /read `LESSONS\.md` and follow it/);
  assert.doesNotMatch(prompt, /these runtimes/);
  assert.doesNotMatch(prompt, /summary lines belong in the PR body/);
});

test("the PR body is a template with issues, evidence and what was left out", () => {
  const prompt = assemblePrompt(config, repoWithProjectSection("x"));
  assert.match(prompt, /## Issue #<N> -- <title>/);
  assert.match(prompt, /Evidence:\n {5}- `<command>`: <the summary line it printed>/);
  assert.match(prompt, /Left out: <what the issue asked for and did not get, and why>/);
  assert.match(prompt, /## Issue #<N> -- <title>\n\n {5}Needs from the reviewer: /);
  assert.match(prompt, /Not verified: <what, why, and where you looked>/);
  assert.doesNotMatch(prompt, /Closes referenced issues\. A human reviews and merges\."`/);
});

test("the core carries the conventions the loop metrics are counted from", () => {
  const prompt = assemblePrompt(config, repoWithProjectSection("x"));
  assert.match(prompt, /gh pr create --base develop --label agent/);
  assert.match(prompt, /gh issue edit <N> --add-label closed-by-agent/);
  assert.match(prompt, /see PR #<PR> into develop/);
  assert.match(prompt, /starts its body with `Regression of #<PR>`.*`Scope cut of #<PR>`/);
});

test("the review prompt is the packaged one plus this repo's project section", () => {
  const withReview = normalizeConfig({
    project: "demo",
    keychain: { githubToken: "g", claudeTokens: { osobni: "s" } },
    mainBranch: "develop",
    review: { model: "claude-opus-5" },
  });
  const root = repoWithProjectSection("## Gate\n\n`npm test`\n");
  const prompt = assembleReviewPrompt(withReview, root);
  assert.match(prompt, /git diff develop\.\.\.HEAD/);
  assert.match(prompt, /--label closed-by-agent/);
  assert.match(prompt, /labelled `ready-for-agent`/);
  assert.match(prompt, /# Project\n\n## Gate\n\n`npm test`\n\n# Done/);
  assert.ok(prompt.includes(REVIEW_DONE_SIGNAL));
  assert.match(prompt, /never edit code/);
  assert.doesNotMatch(prompt, /\{\{(?!SCOPE\}\})[A-Z_]+\}\}/);
});

test("a repo can bring its own review prompt", () => {
  const withReview = normalizeConfig({
    project: "demo",
    keychain: { githubToken: "g", claudeTokens: { osobni: "s" } },
    review: { model: "claude-opus-5", prompt: ".sandcastle/review.md" },
  });
  const root = repoWithProjectSection("x");
  writeFileSync(
    join(root, ".sandcastle/review.md"),
    "# Review\n\nour own rules\n\n<promise>REVIEW_DONE</promise>\n",
  );
  assert.match(assembleReviewPrompt(withReview, root), /our own rules/);
});

test("the core names the stops an unattended run must not make", () => {
  const prompt = assemblePrompt(config, repoWithProjectSection("x"));
  assert.match(
    prompt,
    /Never stop to report: no summary that names the next step without taking it, no offer to continue/,
  );
});

test("review findings show how they fail and unverifiable claims are listed", () => {
  const withReview = normalizeConfig({
    project: "demo",
    keychain: { githubToken: "g", claudeTokens: { osobni: "s" } },
    review: { model: "claude-opus-5" },
  });
  const prompt = assembleReviewPrompt(withReview, repoWithProjectSection("x"));
  assert.match(prompt, /Give each issue the PR closes to its own subagent/);
  assert.match(prompt, /check its evidence before you accept a finding/);
  assert.match(prompt, /how to show it fails/);
  assert.match(prompt, /A `Could not verify` list/);
});

test("the review prompt is written next to the implementation one", () => {
  const withReview = normalizeConfig({
    project: "demo",
    keychain: { githubToken: "g", claudeTokens: { osobni: "s" } },
    review: { model: "claude-opus-5" },
  });
  const root = repoWithProjectSection("x");
  assert.equal(
    writeReviewPrompt(withReview, root),
    join(root, ".sandcastle/prompt.review.generated.md"),
  );
  assert.match(
    readFileSync(join(root, ".sandcastle/prompt.review.generated.md"), "utf8"),
    /REVIEW_DONE/,
  );
});
