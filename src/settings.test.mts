import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  claudeSettings,
  closeGuardScript,
  DEFAULT_AUTO_COMPACT_WINDOW,
  denyRules,
  HOOK_FILENAME,
  provisionSettingsCommand,
  SETTINGS_FILENAME,
  writeSettings,
} from "./settings.mts";

// The hook is run for real, from its source file so coverage sees it, with
// fake Claude Code payloads on stdin. Every case gets its own session id and
// therefore its own marker file in the case's own TMPDIR.

const HOOK_PATH = fileURLToPath(new URL("../hooks/close-guard.mjs", import.meta.url));

// A fake gh on the PATH answers the guard's state lookup after a close:
// FAKE_GH_STATE is what it prints, FAKE_GH_EXIT its exit code.
function hookDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "settings-"));
  mkdirSync(join(dir, "bin"));
  const gh = join(dir, "bin", "gh");
  writeFileSync(gh, '#!/bin/sh\necho "$FAKE_GH_STATE"\nexit "$FAKE_GH_EXIT"\n');
  chmodSync(gh, 0o755);
  return dir;
}

function runHook(
  dir: string,
  payload: unknown,
  args: string[] = [],
  ghState: { state?: string; exit?: number } = {},
): { stdout: string; status: number | null } {
  const result = spawnSync(process.execPath, [HOOK_PATH, ...args], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: {
      ...process.env,
      TMPDIR: dir,
      PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
      FAKE_GH_STATE: ghState.state ?? "CLOSED",
      FAKE_GH_EXIT: String(ghState.exit ?? 0),
    },
  });
  return { stdout: result.stdout.trim(), status: result.status };
}

const call = (session: string, tool: string, input: Record<string, unknown> = {}) => ({
  session_id: session,
  hook_event_name: "PreToolUse",
  tool_name: tool,
  tool_input: input,
});

const after = (session: string, tool: string, input: Record<string, unknown> = {}) => ({
  ...call(session, tool, input),
  hook_event_name: "PostToolUse",
});

/** A Bash command as Claude Code runs it: the guard before it, then after it. */
function ran(
  dir: string,
  session: string,
  command: string,
  ghState: { state?: string; exit?: number } = {},
): void {
  runHook(dir, call(session, "Bash", { command }), [], ghState);
  runHook(dir, after(session, "Bash", { command }), [], ghState);
}

function denial(stdout: string): { permissionDecision: string; permissionDecisionReason: string } {
  return JSON.parse(stdout).hookSpecificOutput;
}

test("before the close the guard allows everything, including the close itself", () => {
  const dir = hookDir();
  assert.deepEqual(runHook(dir, call("s1", "Edit", { file_path: "a.ts" })), {
    stdout: "",
    status: 0,
  });
  assert.deepEqual(runHook(dir, call("s1", "Bash", { command: "git commit -m x" })), {
    stdout: "",
    status: 0,
  });
  assert.deepEqual(runHook(dir, call("s1", "Bash", { command: "gh issue close 14" })), {
    stdout: "",
    status: 0,
  });
});

test("after the close the guard denies edits, commits, pushes and a second close", () => {
  const dir = hookDir();
  ran(dir, "s2", "gh issue close 14 --comment done");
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

test("the close arms the guard only after it has run, not before", () => {
  const dir = hookDir();
  runHook(dir, call("s6", "Bash", { command: "gh issue close 14" }));
  assert.equal(runHook(dir, call("s6", "Edit", { file_path: "a.ts" })).stdout, "");
  assert.equal(reason(dir, "s6", "gh issue close 14"), "allow");
});

test("a close GitHub reports still open leaves the guard off, so the agent can close again", () => {
  const dir = hookDir();
  // `gh issue edit … && gh issue close …` with a missing label: the close never ran.
  ran(dir, "s7", "gh issue edit 2 --add-label closed-by-agent && gh issue close 2", {
    state: "OPEN",
  });
  assert.equal(reason(dir, "s7", "gh issue close 2 --comment done"), "allow");
  assert.equal(runHook(dir, call("s7", "Edit", { file_path: "a.ts" })).stdout, "");
  ran(dir, "s7", "gh issue close 2 --comment done");
  assert.match(reason(dir, "s7", "git commit -m x"), /ISSUE_DONE/);
});

test("a state lookup that fails after the close arms the guard all the same", () => {
  const dir = hookDir();
  ran(dir, "s8", "gh issue close 14 -R owner/repo", { state: "", exit: 1 });
  assert.match(reason(dir, "s8", "git commit -m x"), /ISSUE_DONE/);
});

test("a close whose issue or repo the guard cannot pin down arms it without asking", () => {
  for (const [session, command] of [
    ["u1", "gh issue close 14 -R a/b -R c/d"],
    ["u2", "gh issue close 14 -Ra/b"],
    ["u3", "gh issue close 14 --repo=a/b"],
    ["u4", "GH_REPO=a/b gh issue close 14"],
    ["u4h", "GH_HOST=example.com gh issue close 14"],
    ["u4e", "env GITHUB_TOKEN=x gh issue close 14"],
    ["u5", "gh issue close"],
    ["u6", "gh issue close 14 15"],
  ] as const) {
    const dir = hookDir();
    ran(dir, session, command, { state: "OPEN" });
    assert.match(reason(dir, session, "git commit -m x"), /ISSUE_DONE/, command);
  }
});

test("the comment and reason values of a close are no issue numbers", () => {
  const dir = hookDir();
  ran(dir, "u7", "gh issue close -c hotovo -r completed 14 -R a/b", { state: "OPEN" });
  assert.equal(reason(dir, "u7", "git commit -m x"), "allow");
});

test("after the command has run the guard never refuses, not even an unreadable one", () => {
  const dir = hookDir();
  const nested = `${"eval ".repeat(12)}true`;
  assert.equal(runHook(dir, after("s9", "Bash", { command: nested })).stdout, "");
  assert.equal(runHook(dir, after("s9", "Bash", { command: "gh pr merge 3" })).stdout, "");
});

test("after the close, reading and running the gate stay allowed", () => {
  const dir = hookDir();
  ran(dir, "s3", "gh issue close 14");
  assert.equal(runHook(dir, call("s3", "Bash", { command: "npm test" })).stdout, "");
  assert.equal(runHook(dir, call("s3", "Read", { file_path: "a.ts" })).stdout, "");
});

test("another session is not affected, and a payload the guard cannot read allows", () => {
  const dir = hookDir();
  ran(dir, "s4", "gh issue close 14");
  assert.equal(runHook(dir, call("s5", "Edit", { file_path: "a.ts" })).stdout, "");
  const broken = spawnSync(process.execPath, [HOOK_PATH], {
    input: "not json",
    encoding: "utf8",
    env: { ...process.env, TMPDIR: dir },
  });
  assert.equal(broken.stdout.trim(), "");
  assert.equal(broken.status, 0);
});

test("settings register the guard as a PreToolUse hook for the tools it decides about", () => {
  const settings = claudeSettings("/home/agent/.claude/close-guard.mjs") as {
    hooks: { PreToolUse: { matcher: string; hooks: { type: string; command: string }[] }[] };
  };
  const entry = settings.hooks.PreToolUse[0];
  assert.deepEqual(entry.matcher.split("|").sort(), [
    "Bash",
    "Edit",
    "MultiEdit",
    "NotebookEdit",
    "Write",
  ]);
  assert.deepEqual(entry.hooks, [
    { type: "command", command: `node "/home/agent/.claude/close-guard.mjs" 'main'` },
  ]);
  const post = (settings as unknown as { hooks: { PostToolUse: (typeof entry)[] } }).hooks
    .PostToolUse[0];
  assert.equal(post.matcher, "Bash");
  assert.deepEqual(post.hooks, entry.hooks);
});

test("settings deny merging, tagging, releases, force pushes and pushes to the main branch", () => {
  const settings = claudeSettings("/h/close-guard.mjs") as { permissions: { deny: string[] } };
  assert.deepEqual(settings.permissions.deny, [
    "Bash(gh pr merge*)",
    "Bash(gh release *)",
    "Bash(git tag *)",
    "Bash(git push --force*)",
    "Bash(git push *--force*)",
    "Bash(git push -f*)",
    "Bash(git push * -f*)",
    "Bash(git push * +*)",
    "Bash(git push origin main*)",
    "Bash(git push * origin main*)",
    "Bash(git push *:main)",
    "Bash(git push *:main *)",
    "Bash(git push *:refs/heads/main)",
    "Bash(git push *:refs/heads/main *)",
  ]);
  // Only deny rules: the harness never widens what the agent may do.
  assert.deepEqual(Object.keys(settings.permissions), ["deny"]);
});

test("the deny rules and the guard follow the configured main branch, quoted for the shell", () => {
  assert.ok(denyRules("develop").includes("Bash(git push origin develop*)"));
  assert.ok(!denyRules("develop").includes("Bash(git push origin main*)"));
  const settings = claudeSettings("/h/close-guard.mjs", 25, "it's") as {
    hooks: { PreToolUse: { hooks: { command: string }[] }[] };
  };
  const command = settings.hooks.PreToolUse[0].hooks[0].command;
  assert.equal(command, `node "/h/close-guard.mjs" 'it'\\''s'`);
  const echoed = spawnSync(
    "sh",
    ["-c", command.replace('node "/h/close-guard.mjs"', "printf %s")],
    { encoding: "utf8" },
  );
  assert.equal(echoed.stdout, "it's");
});

test("the guard denies what is the human's from the first call, before any close", () => {
  const dir = hookDir();
  for (const command of [
    "gh pr merge 12 --squash",
    "gh release create v1.0.0",
    "git tag v1.0.0",
    "git tag -a v1 -m x",
    "git push --force",
    "git push -f origin backlog/issue-3",
    "git push origin backlog/issue-3 --force-with-lease",
    "git push -uf origin backlog/issue-3",
    "git push origin +backlog/issue-3",
    "git push origin main",
    "git push -u origin main",
    "git push origin HEAD:main",
    "git push origin HEAD:refs/heads/main",
    "npm test && git push origin main",
    "git fetch origin; gh pr merge 3",
    "GH_TOKEN=x gh pr merge 3",
  ]) {
    const { stdout, status } = runHook(dir, call("h1", "Bash", { command }));
    assert.equal(status, 0, command);
    const decision = denial(stdout);
    assert.equal(decision.permissionDecision, "deny", command);
    assert.match(decision.permissionDecisionReason, /are the human's/);
  }
  // Denying them arms nothing: the close guard is still off for this session.
  assert.equal(runHook(dir, call("h1", "Edit", { file_path: "a.ts" })).stdout, "");
});

test("the guard lets ordinary pushes, tag listings and mentions in messages through", () => {
  const dir = hookDir();
  for (const command of [
    "git push -u origin backlog/issue-3",
    "git push origin HEAD:backlog/issue-3",
    "git push origin backlog/main-fix",
    "git push --follow-tags origin backlog/issue-3",
    "git tag",
    "git commit -m 'never run gh pr merge or git tag v1'",
    "gh pr view 12 --json mergeable",
    "gh pr create --base main --label agent",
  ]) {
    assert.deepEqual(
      runHook(dir, call("h2", "Bash", { command })),
      { stdout: "", status: 0 },
      command,
    );
  }
});

// Expected decisions were checked against real bash: the same commands run with
// stub git and gh that log the argv bash hands them.
const reason = (dir: string, session: string, command: string): string => {
  const { stdout } = runHook(dir, call(session, "Bash", { command }));
  return stdout === "" ? "allow" : denial(stdout).permissionDecisionReason;
};

test("the guard reads quoting, escapes and nesting the way the shell does", () => {
  const dir = hookDir();
  for (const command of [
    'git push origin "HEAD:main"',
    "git push origin 'HEAD:main'",
    'git push origin HEAD:ma"in"',
    "git push origin HEAD:ma\\in",
    "git push origin $'HEAD:main'",
    'git push "origin" "main"',
    'git push origin "+backlog/issue-3"',
    'git push origin backlog/issue-3 "--force"',
    "git push origin :main",
    "git push origin --delete main",
    "git push --mirror origin",
    "git push --all origin",
    "git -C . push origin main",
    "git -c core.x=1 push origin main",
    "/usr/bin/git push origin main",
    "git push origin \\\n  main",
    "bash -c 'git push origin main'",
    'sh -lc "git push origin HEAD:main"',
    "eval 'git push origin main'",
    "echo $(git push origin main)",
    'echo "$(gh pr merge 3)"',
    "echo `git tag v1`",
    "cat <<EOF\n$(git push origin main)\nEOF",
    "cat <<EOF\ntext\nEOF\ngit push origin main",
    "npm test 2>&1 && git push origin main",
    "(cd sub && git push origin main)",
    "{ git push origin main; }",
    "if true; then gh pr merge 3; fi",
    "env GH_TOKEN=x gh pr merge 3",
    "command git push origin main",
    "nohup git push origin main",
    "nice -n 5 git tag v1",
    "gh pr --repo o/r merge 3",
    "gh -R o/r release list",
  ]) {
    assert.match(reason(dir, "q1", command), /are the human's/, command);
  }
});

test("a mention in quotes, a heredoc body or a comment is data, not a command", () => {
  const dir = hookDir();
  for (const command of [
    'git commit -m "docs: policy; git tag v1 is forbidden"',
    'git commit -m "see (gh pr merge) && git push origin main"',
    "cat <<EOF\ngh pr merge is forbidden\nEOF",
    "cat <<'EOF'\n$(git push origin main)\nEOF",
    "cat <<-EOF\n\tgit tag v1\n\tEOF\necho done",
    "cat <<EOF > notes.md\ngit push origin main; gh release create\nEOF\ngit push origin feature",
    "echo gh issue close 3 # gh pr merge",
    "# git push origin main\necho hi",
    'echo "a \\" b; gh pr merge 3"',
    "git log --grep='git push origin main'",
    "printf '%s\\n' \"git push origin main\" > script.sh",
    "npm test >log 2>&1; git push origin feature",
    "git push -o force origin feature",
    "git push --force-if-includes origin feature",
    "command -v git",
  ]) {
    assert.equal(reason(dir, "q2", command), "allow", command);
  }
});

test("only a close that runs arms the guard, wherever in the command it is", () => {
  const dir = hookDir();
  ran(dir, "q3", "echo 'gh issue close 3'");
  ran(dir, "q3", 'git commit -m "then gh issue close 3"');
  assert.equal(reason(dir, "q3", "git push origin feature"), "allow");
  ran(dir, "q3", "npm test && bash -c 'gh issue close 3'");
  assert.match(reason(dir, "q3", "echo $(git commit -m x)"), /ISSUE_DONE/);
  assert.equal(reason(dir, "q3", 'echo "git commit"'), "allow");
});

test("a command nested too deep to read is denied", () => {
  const dir = hookDir();
  const nested = `${"eval ".repeat(12)}true`;
  assert.match(reason(dir, "q4", nested), /could not read this command/);
});

test("with another main branch the guard protects that one", () => {
  const dir = hookDir();
  assert.equal(
    denial(
      runHook(dir, call("h3", "Bash", { command: "git push origin develop" }), ["develop"]).stdout,
    ).permissionDecision,
    "deny",
  );
  assert.equal(
    runHook(dir, call("h3", "Bash", { command: "git push origin main" }), ["develop"]).stdout,
    "",
  );
});

test("the sandbox command carries both files without a character a shell would eat", () => {
  const command = provisionSettingsCommand(undefined, "$HOME/.claude");
  assert.doesNotMatch(command, /[`"$]\w*\(/);
  const payloads = [...command.matchAll(/printf %s '([A-Za-z0-9+/=]+)'/g)].map((m) =>
    Buffer.from(m[1], "base64").toString("utf8"),
  );
  assert.equal(payloads.length, 2);
  assert.deepEqual(JSON.parse(payloads[0]), claudeSettings("$HOME/.claude/close-guard.mjs"));
  assert.equal(payloads[1], closeGuardScript());
  const develop = provisionSettingsCommand(undefined, "$HOME/.claude", "develop");
  const settings = JSON.parse(
    Buffer.from(develop.match(/printf %s '([A-Za-z0-9+/=]+)'/)?.[1] ?? "", "base64").toString(
      "utf8",
    ),
  );
  assert.deepEqual(settings, claudeSettings("$HOME/.claude/close-guard.mjs", undefined, "develop"));
});

test("host mode writes settings pointing at the hook next to them", () => {
  const dir = mkdtempSync(join(tmpdir(), "settings-host-"));
  const hookPath = writeSettings(dir);
  assert.equal(hookPath, join(dir, HOOK_FILENAME));
  assert.equal(readFileSync(hookPath, "utf8"), closeGuardScript());
  assert.deepEqual(
    JSON.parse(readFileSync(join(dir, SETTINGS_FILENAME), "utf8")),
    claudeSettings(hookPath),
  );
  writeSettings(dir, 30, "develop");
  assert.deepEqual(
    JSON.parse(readFileSync(join(dir, SETTINGS_FILENAME), "utf8")),
    claudeSettings(hookPath, 30, "develop"),
  );
});

test("the context budget is part of the same settings file", () => {
  assert.equal(
    (claudeSettings("/h/close-guard.mjs") as { autoCompactWindow: number }).autoCompactWindow,
    DEFAULT_AUTO_COMPACT_WINDOW,
  );
  assert.equal(
    (claudeSettings("/h/close-guard.mjs", 400_000) as { autoCompactWindow: number })
      .autoCompactWindow,
    400_000,
  );
  // Claude Code's own default bounds Bash output; the harness never raises it.
  assert.equal("bashOutputMaxChars" in claudeSettings("/h/close-guard.mjs"), false);
});
