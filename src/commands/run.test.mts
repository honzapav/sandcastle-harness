import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { normalizeConfig } from "../config.mts";
import { runPaths } from "../run-dir.mts";
import { CommandError } from "./json.mts";
import {
  activeThemes,
  commandOf,
  invocation,
  isSupervisorCall,
  panePid,
  parseRunArgs,
  refuseActiveTheme,
  runReply,
  takeRunFlag,
} from "./run.mts";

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

test("a theme a run is working, and any theme while an old-style loop is alive in the clone, is not started: repeat later", () => {
  const byTheme = new Map([["backlog/issue-14", "r5"]]);
  const again = (reason: string) => (e: unknown) =>
    e instanceof CommandError && e.reason === reason && e.exitCode === 75 && e.retryable;
  assert.throws(
    () => refuseActiveTheme("backlog/issue-14", "r6", { byTheme, loop: false }),
    again("theme-active"),
  );
  assert.throws(
    () => refuseActiveTheme("backlog/issue-15", "r6", { byTheme, loop: true }),
    again("loop-active"),
  );
  // Another theme goes; the run's own id is the start's to refuse (run-exists, run-starting).
  refuseActiveTheme("backlog/issue-15", "r6", { byTheme, loop: false });
  refuseActiveTheme("backlog/issue-14", "r5", { byTheme, loop: false });
});

test("the command is found behind flags: JSON mode does not depend on the order of the arguments", () => {
  assert.deepEqual(commandOf(["run", "--theme", "x"]), {
    command: "run",
    args: ["run", "--theme", "x"],
  });
  assert.deepEqual(commandOf(["--json", "status", "--run", "r5"]), {
    command: "status",
    args: ["status", "--json", "--run", "r5"],
  });
  assert.deepEqual(commandOf(["--run-id", "r5", "--theme", "run", "run"]), {
    command: "run",
    args: ["run", "--run-id", "r5", "--theme", "run"],
  });
  assert.deepEqual(commandOf(["--run-id=r5", "--review-only", "start", "tempo"]), {
    command: "start",
    args: ["start", "--run-id=r5", "--review-only", "tempo"],
  });
  assert.deepEqual(commandOf(["--json"]), { command: undefined, args: ["--json"] });
  assert.deepEqual(commandOf([]), { command: undefined, args: [] });
});

test("what is being worked comes from the live runs: each numbered run's theme from its launch record, r0 as the old-style loop", () => {
  const themes: Record<string, string> = { r4: "backlog/issue-14", r9: "backlog/issue-15" };
  const active = activeThemes(
    [{ runId: "r0" }, { runId: "r4" }, { runId: "r7" }, { runId: "r9" }],
    (runId) => themes[runId],
  );
  assert.equal(active.loop, true);
  // r7 was started without a theme (`start --run-id`): it names none.
  assert.deepEqual(
    [...active.byTheme],
    [
      ["backlog/issue-14", "r4"],
      ["backlog/issue-15", "r9"],
    ],
  );
  assert.deepEqual(
    activeThemes([], () => undefined),
    { byTheme: new Map(), loop: false },
  );
});

test("an invocation: its command, its arguments with the command first, and whether stdout is one JSON object", () => {
  assert.deepEqual(invocation(["--json", "status", "--run", "r5"]), {
    command: "status",
    args: ["status", "--json", "--run", "r5"],
    supervisor: false,
    json: true,
  });
  assert.equal(invocation(["status", "--run", "r5"]).json, false);
  assert.equal(invocation(["run", "--theme", "x", "--run-id", "r5"]).json, true);
  assert.equal(invocation(["start", "--json"]).json, false);
  // A bare run is the supervisor of an older launcher's session: never JSON.
  assert.deepEqual(invocation(["run"]), {
    command: "run",
    args: ["run"],
    supervisor: true,
    json: false,
  });
  assert.equal(invocation([]).json, false);
});

test("the session's pid is the first pane's, when tmux gave one", () => {
  assert.equal(panePid(0, "48211\n48300\n"), 48211);
  assert.equal(panePid(1, "48211\n"), null);
  assert.equal(panePid(0, ""), null);
  assert.equal(panePid(0, "abc"), null);
  assert.equal(panePid(0, "0"), null);
});
