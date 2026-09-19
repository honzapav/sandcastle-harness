import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DEFAULT_AUTO_COMPACT_WINDOW,
  HOOK_FILENAME,
  SETTINGS_FILENAME,
  claudeSettings,
  closeGuardScript,
  provisionSettingsCommand,
  writeSettings,
} from "./settings.mts";

// The hook is run for real, with fake Claude Code payloads on stdin. Every
// case gets its own session id and therefore its own marker file.

function hookDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "settings-"));
  writeFileSync(join(dir, HOOK_FILENAME), closeGuardScript());
  return dir;
}

function runHook(dir: string, payload: unknown): { stdout: string; status: number | null } {
  const result = spawnSync(process.execPath, [join(dir, HOOK_FILENAME)], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, TMPDIR: dir },
  });
  return { stdout: result.stdout.trim(), status: result.status };
}

const call = (session: string, tool: string, input: Record<string, unknown> = {}) => ({
  session_id: session,
  hook_event_name: "PreToolUse",
  tool_name: tool,
  tool_input: input,
});

function denial(stdout: string): { permissionDecision: string; permissionDecisionReason: string } {
  return JSON.parse(stdout).hookSpecificOutput;
}

test("before the close the guard allows everything, including the close itself", () => {
  const dir = hookDir();
  assert.deepEqual(runHook(dir, call("s1", "Edit", { file_path: "a.ts" })), { stdout: "", status: 0 });
  assert.deepEqual(runHook(dir, call("s1", "Bash", { command: "git commit -m x" })), { stdout: "", status: 0 });
  assert.deepEqual(runHook(dir, call("s1", "Bash", { command: "gh issue close 14" })), { stdout: "", status: 0 });
});

test("after the close the guard denies edits, commits, pushes and a second close", () => {
  const dir = hookDir();
  runHook(dir, call("s2", "Bash", { command: "gh issue close 14 --comment done" }));
  for (const [tool, input] of [
    ["Edit", { file_path: "a.ts" }],
    ["Write", { file_path: "a.ts" }],
    ["MultiEdit", { file_path: "a.ts" }],
    ["NotebookEdit", { notebook_path: "a.ipynb" }],
    ["Bash", { command: "git commit -m x" }],
    ["Bash", { command: "git push" }],
    ["Bash", { command: "gh issue close 15" }],
  ] as const) {
    const { stdout } = runHook(dir, call("s2", tool, input));
    const decision = denial(stdout);
    assert.equal(decision.permissionDecision, "deny", `${tool} ${JSON.stringify(input)}`);
    assert.match(decision.permissionDecisionReason, /<promise>ISSUE_DONE<\/promise>/);
  }
});

test("after the close, reading and running the gate stay allowed", () => {
  const dir = hookDir();
  runHook(dir, call("s3", "Bash", { command: "gh issue close 14" }));
  assert.equal(runHook(dir, call("s3", "Bash", { command: "npm test" })).stdout, "");
  assert.equal(runHook(dir, call("s3", "Read", { file_path: "a.ts" })).stdout, "");
});

test("another session is not affected, and a payload the guard cannot read allows", () => {
  const dir = hookDir();
  runHook(dir, call("s4", "Bash", { command: "gh issue close 14" }));
  assert.equal(runHook(dir, call("s5", "Edit", { file_path: "a.ts" })).stdout, "");
  const broken = spawnSync(process.execPath, [join(dir, HOOK_FILENAME)], { input: "not json", encoding: "utf8", env: { ...process.env, TMPDIR: dir } });
  assert.equal(broken.stdout.trim(), "");
  assert.equal(broken.status, 0);
});

test("settings register the guard as a PreToolUse hook for the tools it decides about", () => {
  const settings = claudeSettings("/home/agent/.claude/close-guard.mjs") as {
    hooks: { PreToolUse: { matcher: string; hooks: { type: string; command: string }[] }[] };
  };
  const entry = settings.hooks.PreToolUse[0];
  assert.deepEqual(entry.matcher.split("|").sort(), ["Bash", "Edit", "MultiEdit", "NotebookEdit", "Write"]);
  assert.deepEqual(entry.hooks, [{ type: "command", command: 'node "/home/agent/.claude/close-guard.mjs"' }]);
});

test("the sandbox command carries both files without a character a shell would eat", () => {
  const command = provisionSettingsCommand(undefined, "$HOME/.claude");
  assert.doesNotMatch(command, /[`"$]\w*\(/);
  const payloads = [...command.matchAll(/printf %s '([A-Za-z0-9+/=]+)'/g)].map((m) => Buffer.from(m[1], "base64").toString("utf8"));
  assert.equal(payloads.length, 2);
  assert.deepEqual(JSON.parse(payloads[0]), claudeSettings("$HOME/.claude/close-guard.mjs"));
  assert.equal(payloads[1], closeGuardScript());
});

test("host mode writes settings pointing at the hook next to them", () => {
  const dir = mkdtempSync(join(tmpdir(), "settings-host-"));
  const hookPath = writeSettings(dir);
  assert.equal(hookPath, join(dir, HOOK_FILENAME));
  assert.equal(readFileSync(hookPath, "utf8"), closeGuardScript());
  assert.deepEqual(JSON.parse(readFileSync(join(dir, SETTINGS_FILENAME), "utf8")), claudeSettings(hookPath));
});

test("the context budget is part of the same settings file", () => {
  assert.equal((claudeSettings("/h/close-guard.mjs") as { autoCompactWindow: number }).autoCompactWindow, DEFAULT_AUTO_COMPACT_WINDOW);
  assert.equal((claudeSettings("/h/close-guard.mjs", 40) as { autoCompactWindow: number }).autoCompactWindow, 40);
  // Claude Code's own default bounds Bash output; the harness never raises it.
  assert.equal("bashOutputMaxChars" in claudeSettings("/h/close-guard.mjs"), false);
});
