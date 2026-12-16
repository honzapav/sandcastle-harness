import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { normalizeConfig } from "../config.mts";
import { runPaths } from "../run-dir.mts";
import { CommandError } from "./json.mts";
import { isSupervisorCall, parseRunArgs, runReply, takeRunFlag } from "./run.mts";

const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(new URL(`../../fixtures/contract/${name}.json`, import.meta.url), "utf8"),
  );

const config = normalizeConfig({
  project: "shop",
  branchPrefix: "backlog",
  keychain: { claudeToken: "c", claudeTokens: { tempo: "c.tempo" }, githubToken: "g" },
});

const refused = (reason: string, exitCode: number) => (e: unknown) =>
  e instanceof CommandError && e.reason === reason && e.exitCode === exitCode;

test("a bare `run` is the supervisor of a session an older launcher opened; `run` with arguments is the Dispatcher's", () => {
  assert.equal(isSupervisorCall(["run"]), true);
  assert.equal(isSupervisorCall(["supervise"]), true);
  assert.equal(isSupervisorCall(["run", "--theme", "backlog/issue-14", "--run-id", "r27"]), false);
  assert.equal(isSupervisorCall(["run", "--json"]), false);
  assert.equal(isSupervisorCall(["start"]), false);
});

test("run takes a theme branch of this repo, a numbered run and optionally an account", () => {
  assert.deepEqual(parseRunArgs(config, "r27", ["--theme", "backlog/issue-14"]), {
    theme: "backlog/issue-14",
    account: undefined,
  });
  assert.deepEqual(
    parseRunArgs(config, "r27", ["--json", "--account=tempo", "--theme=backlog/tracking-10"]),
    { theme: "backlog/tracking-10", account: "tempo" },
  );
});

test("run refuses what is not such a call, as a usage error (exit 2)", () => {
  const usage = refused("usage", 2);
  assert.throws(() => parseRunArgs(config, "r27", []), usage);
  assert.throws(() => parseRunArgs(config, "r27", ["--theme"]), usage);
  assert.throws(() => parseRunArgs(config, "r27", ["--theme", "backlog/issue-14", "extra"]), usage);
  assert.throws(
    () => parseRunArgs(config, "r27", ["--theme", "backlog/issue-14", "--account"]),
    usage,
  );
  // Run r0 is the manual start's; a dispatched run has a number.
  assert.throws(() => parseRunArgs(config, "r0", ["--theme", "backlog/issue-14"]), usage);
  const theme = refused("invalid-theme", 2);
  assert.throws(() => parseRunArgs(config, "r27", ["--theme", "main"]), theme);
  assert.throws(() => parseRunArgs(config, "r27", ["--theme", "backlog/2026-12-16"]), theme);
  assert.throws(() => parseRunArgs(config, "r27", ["--theme", "other/issue-14"]), theme);
  assert.throws(
    () => parseRunArgs(config, "r27", ["--theme", "backlog/issue-14", "--account", "nobody"]),
    refused("unknown-account", 2),
  );
});

test("status and stop name their run with --run; --run-id means the same", () => {
  assert.deepEqual(takeRunFlag(["--run", "r27", "--json"]), { runId: "r27", args: ["--json"] });
  assert.deepEqual(takeRunFlag(["--json", "--run=r3"]), { runId: "r3", args: ["--json"] });
  assert.deepEqual(takeRunFlag(["--json"]), { runId: undefined, args: ["--json"] });
  assert.throws(() => takeRunFlag(["--run"]), /--run needs/);
  assert.throws(() => takeRunFlag(["--run", "seven"]), /run id must be/);
});

test("what run prints once the session is up is the contract's", () => {
  assert.deepEqual(
    runReply({
      repoRoot: "/Users/agent/Agents/sandcastle/shop",
      paths: runPaths("shop", "r27"),
      theme: "backlog/issue-14",
      account: "tempo",
      pid: 48211,
      harness: "0.34.0",
      harnessUpdatePending: false,
    }),
    fixture("run"),
  );
});
