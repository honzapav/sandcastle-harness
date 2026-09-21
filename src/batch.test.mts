import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveBatchBranch } from "./batch.mts";
import { normalizeConfig } from "./config.mts";

const config = normalizeConfig({ project: "demo", keychain: { githubToken: "sandcastle.demo.github-pat" } });
const now = new Date(2026, 8, 14, 9);

test("continues on the newest batch branch with an open PR", () => {
  const heads = () => ["feature/x", "ralph/backlog-2026-09-10", "ralph/backlog-2026-09-13", "ralph/backlog-not-a-date"];
  assert.deepEqual(resolveBatchBranch(config, heads, {}, now), { branch: "ralph/backlog-2026-09-13", resumed: true });
});

test("opens today's branch when no batch PR is open", () => {
  assert.deepEqual(resolveBatchBranch(config, () => ["feature/x"], {}, now), { branch: "ralph/backlog-2026-09-14", resumed: false });
  assert.deepEqual(resolveBatchBranch(config, () => [], {}, now), { branch: "ralph/backlog-2026-09-14", resumed: false });
});

test("today's own open PR is not a resume", () => {
  assert.deepEqual(resolveBatchBranch(config, () => ["ralph/backlog-2026-09-14"], {}, now), { branch: "ralph/backlog-2026-09-14", resumed: false });
});

test("SANDCASTLE_BRANCH wins and gh is not consulted", () => {
  let asked = false;
  const choice = resolveBatchBranch(
    config,
    () => {
      asked = true;
      return ["ralph/backlog-2026-09-13"];
    },
    { SANDCASTLE_BRANCH: "ralph/backlog-2026-09-01" },
    now,
  );
  assert.deepEqual(choice, { branch: "ralph/backlog-2026-09-01", resumed: false });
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
  assert.deepEqual(choice, { branch: "ralph/backlog-2026-09-14", resumed: false });
});

test("a prefix with regex characters is matched literally", () => {
  const c = normalizeConfig({ project: "demo", keychain: { githubToken: "x" }, branchPrefix: "bot.v2/batch" });
  assert.deepEqual(resolveBatchBranch(c, () => ["botxv2/batch-2026-09-13", "bot.v2/batch-2026-09-12"], {}, now), { branch: "bot.v2/batch-2026-09-12", resumed: true });
});
