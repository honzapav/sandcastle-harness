import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeConfig } from "./config.mts";
import { COMPLETE_SIGNAL, ISSUE_DONE_SIGNAL, assemblePrompt, writePrompt } from "./prompt.mts";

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
  assert.match(prompt, /--label agent-ready --limit 100/);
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
  assert.match(prompt, /do not close it, and end the iteration with `<promise>ISSUE_DONE<\/promise>`/);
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
