#!/usr/bin/env node
// PreToolUse hook the harness installs in the sandbox. One iteration is one
// issue: once `gh issue close` has run in a Claude Code session, the work of
// that iteration is over, and everything that could produce more of it is
// denied until the session ends. The supervisor aborts such an iteration from
// the outside as well; this is the backstop for the window in between and for
// tools whose calls never reach the stream (Edit, Write).
//
// Independently of the close, what only the human does is denied for the
// whole session: merging a PR, tagging, releases, force pushes and pushes to
// the main branch (the first argument, `main` when absent). The harness also
// writes these as permission deny rules; the regexes here also catch them
// inside a compound command or with the flags in another order.
//
// Claude Code passes the event as JSON on stdin and reads the decision as
// JSON on stdout. State is a marker file per session id, because every tool
// call runs the hook in a fresh process.

import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const CLOSE_RE = /gh\s+issue\s+close/;
const BASH_DENIED = [/git\s+commit/, /git\s+push/, CLOSE_RE];
const REASON = "This iteration's issue is closed. Output <promise>ISSUE_DONE</promise> and stop.";

const MAIN_BRANCH = process.argv[2] || "main";
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// A command starts at the beginning, after a newline, `;`, `&`, `|` or `(`,
// optionally after environment assignments; a mention inside a quoted commit
// message or a comment does not count.
const AT_START = String.raw`(?:^|[\n;&|(])\s*(?:\w+=\S*\s+)*`;
const PUSH_ARGS = String.raw`git\s+push\b[^\n;&|]*\s`;
const HUMAN_ONLY = [
  String.raw`gh\s+pr\s+merge\b`,
  String.raw`gh\s+release\b`,
  String.raw`git\s+tag\s+\S`,
  // --force, --force-with-lease, -f or a combined short flag with f, +refspec
  String.raw`${PUSH_ARGS}(?:--force|-[A-Za-z]*f[A-Za-z]*\b|\+\S)`,
  // to the main branch, also as <src>:<main> or refs/heads/<main>
  String.raw`${PUSH_ARGS}(?:\S*:)?(?:refs/heads/)?${escapeRe(MAIN_BRANCH)}(?=\s|$|[;&|)])`,
].map((pattern) => new RegExp(AT_START + pattern));
const HUMAN_REASON = `Merging, tagging, releases, force pushes and pushes to ${MAIN_BRANCH} are the human's: push your own branch and leave the rest to the human.`;

function readStdin() {
  const chunks = [];
  return new Promise((resolve) => {
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", () => resolve(""));
  });
}

function allow() {
  process.exit(0);
}

function deny(reason = REASON) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }),
  );
  process.exit(0);
}

const input = await readStdin();
let payload = {};
try {
  payload = JSON.parse(input || "{}");
} catch {
  // A payload we cannot read must never block the agent.
  allow();
}

const session = String(payload.session_id ?? "unknown").replace(/[^A-Za-z0-9_-]/g, "") || "unknown";
const marker = join(tmpdir(), `sandcastle-issue-closed-${session}`);
const tool = String(payload.tool_name ?? "");
const command = String(payload.tool_input?.command ?? "");
const closed = existsSync(marker);

if (tool === "Bash" && HUMAN_ONLY.some((pattern) => pattern.test(command))) deny(HUMAN_REASON);

if (!closed) {
  // The close itself is allowed, and it arms the guard for the rest of the session.
  if (tool === "Bash" && CLOSE_RE.test(command)) {
    try {
      writeFileSync(marker, new Date().toISOString());
    } catch {
      // A marker we cannot write only means the guard stays off.
    }
  }
  allow();
}

if (EDIT_TOOLS.has(tool)) deny();
if (tool === "Bash" && BASH_DENIED.some((pattern) => pattern.test(command))) deny();
allow();
