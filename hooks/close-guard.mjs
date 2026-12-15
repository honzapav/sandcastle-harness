#!/usr/bin/env node
// PreToolUse and PostToolUse hook the harness installs in the sandbox. One
// iteration is one issue: once `gh issue close` has closed the issue in a
// Claude Code session, the work of that iteration is over, and everything that
// could produce more of it is denied until the session ends. The supervisor
// aborts such an iteration from the outside as well; this is the backstop for
// the window in between and for tools whose calls never reach the stream
// (Edit, Write).
//
// The guard arms after the close command has run (PostToolUse) and only when
// GitHub reports the issue closed: a close that failed (`gh issue edit … &&
// gh issue close …` with a missing label, a refused token, a typo) leaves the
// agent free to fix the cause and close again.
//
// Independently of the close, what only the human does is denied for the
// whole session: merging a PR, tagging, releases, force pushes and pushes to
// the main branch (the first argument, `main` when absent). The harness also
// writes these as permission deny rules; the hook reads the command the way
// the shell will, so it also catches them inside a compound command, a
// command substitution, `bash -c`, with quoted arguments or the flags in
// another order, and lets a mere mention in a quoted message, a heredoc body
// or a comment through.
//
// Claude Code passes the event as JSON on stdin and reads the decision as
// JSON on stdout. State is a marker file per session id, because every tool
// call runs the hook in a fresh process.

import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const REASON = "This iteration's issue is closed. Output <promise>ISSUE_DONE</promise> and stop.";
const MAIN_BRANCH = process.argv[2] || "main";
const HUMAN_REASON = `Merging, tagging, releases, force pushes and pushes to ${MAIN_BRANCH} are the human's: push your own branch and leave the rest to the human.`;
const UNREADABLE_REASON =
  "The guard could not read this command. Run the commands one by one, without nesting.";

// --- Reading the command ----------------------------------------------------
//
// A small reader for the shell grammar that matters here: words after quote
// removal, split into simple commands at `;`, `&`, `|`, newlines and
// parentheses. Quoted text, heredoc bodies and comments stay data; command
// substitutions (`$(…)`, backticks, `<(…)`, also inside double quotes and
// unquoted heredocs) run, so their contents become commands of their own.

/** Index of the backtick closing the one before `from`, or the end. */
function backtickEnd(text, from) {
  let i = from;
  while (i < text.length && text[i] !== "`") i += text[i] === "\\" ? 2 : 1;
  return Math.min(i, text.length);
}

/** Reads the commands of a nested piece of script into `out`. */
function readNested(text, out) {
  new Reader(text, out).run(false);
}

/** Runs every command substitution in text that is otherwise data. */
function readSubstitutions(text, out) {
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\\") i += 2;
    else if (text.startsWith("$(", i)) i = new Reader(text, out, i + 2).run(true);
    else if (text[i] === "`") {
      const end = backtickEnd(text, i + 1);
      readNested(text.slice(i + 1, end), out);
      i = end + 1;
    } else i += 1;
  }
}

const CHARACTER_HANDLERS = {
  "\\": (r) => r.escaped(),
  "'": (r) => r.singleQuoted(),
  '"': (r) => r.doubleQuoted(),
  "`": (r) => r.backtick(),
  $: (r) => r.dollar(),
  "#": (r) => r.comment(),
  "\n": (r) => r.newline(),
  " ": (r) => r.space(),
  "\t": (r) => r.space(),
  ";": (r) => r.separator(),
  "|": (r) => r.separator(),
  "&": (r) => r.ampersand(),
  "(": (r) => r.open(),
  ")": (r, closing) => r.close(closing),
  "<": (r) => r.redirection(),
  ">": (r) => r.redirection(),
};

class Reader {
  constructor(src, out, start = 0) {
    this.src = src;
    this.out = out;
    this.i = start;
    this.words = [];
    this.word = "";
    this.inWord = false;
    this.quoted = false;
    // What the next word is: an argument (null), a redirection target to
    // drop ("drop") or a heredoc delimiter ({ strip }).
    this.target = null;
    this.heredocs = [];
    this.parens = 0;
  }

  /** Reads to the end, or past the `)` closing a substitution. Returns the index after it. */
  run(closing) {
    let done = false;
    while (!done && this.i < this.src.length) {
      const handler = CHARACTER_HANDLERS[this.src[this.i]];
      done = handler ? handler(this, closing) === true : this.append(this.src[this.i], 1);
    }
    this.endCommand();
    return this.i;
  }

  append(text, advance) {
    this.word += text;
    this.inWord = true;
    this.i += advance;
    return false;
  }

  endWord() {
    if (!this.inWord) return;
    const target = this.target;
    this.target = null;
    if (target === null) this.words.push(this.word);
    else if (target !== "drop")
      this.heredocs.push({ delimiter: this.word, strip: target.strip, expand: !this.quoted });
    this.word = "";
    this.inWord = false;
    this.quoted = false;
  }

  endCommand() {
    this.endWord();
    if (this.words.length > 0) this.out.push(this.words);
    this.words = [];
  }

  escaped() {
    if (this.src[this.i + 1] === "\n") this.i += 2;
    else {
      this.quoted = true;
      this.append(this.src[this.i + 1] ?? "", 2);
    }
  }

  singleQuoted() {
    const end = this.src.indexOf("'", this.i + 1);
    const stop = end < 0 ? this.src.length : end;
    this.quoted = true;
    this.append(this.src.slice(this.i + 1, stop), stop + 1 - this.i);
  }

  doubleQuoted() {
    this.quoted = true;
    this.append("", 1);
    while (this.i < this.src.length && this.src[this.i] !== '"') this.doubleQuotedChar();
    this.i += 1;
  }

  doubleQuotedChar() {
    const next = this.src[this.i + 1];
    if (this.src[this.i] === "\\" && next !== undefined && '$`"\\\n'.includes(next))
      this.append(next === "\n" ? "" : next, 2);
    else if (this.src[this.i] === "`") this.backtick();
    else if (this.src.startsWith("$(", this.i)) this.dollar();
    else this.append(this.src[this.i], 1);
  }

  backtick() {
    const end = backtickEnd(this.src, this.i + 1);
    readNested(this.src.slice(this.i + 1, end), this.out);
    this.append("", end + 1 - this.i);
  }

  dollar() {
    const next = this.src[this.i + 1];
    if (next === "(") this.substitution(this.i + 2);
    else if (next === "'") this.ansiQuoted();
    else this.append("$", 1);
  }

  substitution(start) {
    this.i = new Reader(this.src, this.out, start).run(true);
    this.inWord = true;
  }

  ansiQuoted() {
    this.quoted = true;
    this.append("", 2);
    while (this.i < this.src.length && this.src[this.i] !== "'") {
      const backslash = this.src[this.i] === "\\";
      this.append(this.src[this.i + (backslash ? 1 : 0)] ?? "", backslash ? 2 : 1);
    }
    this.i += 1;
  }

  comment() {
    if (this.inWord) return this.append("#", 1);
    const end = this.src.indexOf("\n", this.i);
    this.i = end < 0 ? this.src.length : end;
    return false;
  }

  newline() {
    this.endCommand();
    this.i += 1;
    for (const heredoc of this.heredocs) this.heredocBody(heredoc);
    this.heredocs = [];
  }

  heredocBody({ delimiter, strip, expand }) {
    let body = "";
    while (this.i < this.src.length) {
      const end = this.src.indexOf("\n", this.i);
      const stop = end < 0 ? this.src.length : end;
      const line = this.src.slice(this.i, stop);
      this.i = stop + 1;
      if ((strip ? line.replace(/^\t+/, "") : line) === delimiter) break;
      body += `${line}\n`;
    }
    if (expand) readSubstitutions(body, this.out);
  }

  space() {
    this.endWord();
    this.i += 1;
  }

  separator() {
    this.endCommand();
    this.i += 1;
  }

  ampersand() {
    if (this.src[this.i + 1] !== ">") return this.separator();
    this.endWord();
    this.i += 1;
    return this.redirection();
  }

  open() {
    this.parens += 1;
    this.separator();
  }

  close(closing) {
    this.separator();
    if (this.parens === 0) return closing;
    this.parens -= 1;
    return false;
  }

  redirection() {
    if (this.src[this.i + 1] === "(") {
      this.endWord();
      return this.substitution(this.i + 2);
    }
    // A file descriptor number in front belongs to the operator.
    if (this.inWord && !this.quoted && /^\d+$/.test(this.word)) this.inWord = false;
    this.word = this.inWord ? this.word : "";
    this.endWord();
    if (this.src.startsWith("<<<", this.i)) return this.redirectTo("drop", 3);
    if (this.src.startsWith("<<", this.i)) {
      const strip = this.src[this.i + 2] === "-";
      return this.redirectTo({ strip }, strip ? 3 : 2);
    }
    let length = 1;
    while ("<>&|".includes(this.src[this.i + length] ?? "_")) length += 1;
    return this.redirectTo("drop", length);
  }

  redirectTo(target, length) {
    this.target = target;
    this.i += length;
  }
}

// --- Judging the commands ---------------------------------------------------

const NONE = Object.freeze({ human: false, close: false, work: false, closes: [] });
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const KEYWORDS = new Set([
  "!",
  "{",
  "}",
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "do",
  "done",
  "while",
  "until",
]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
// Commands that run their operand as a command, with the options that take a value.
const WRAPPERS = {
  env: ["-u", "--unset", "-C", "--chdir"],
  command: [],
  builtin: [],
  exec: ["-a"],
  nohup: [],
  stdbuf: [],
  time: ["-f", "-o"],
  nice: ["-n", "--adjustment"],
  sudo: ["-u", "-g", "-C", "-h", "-p", "-U", "-r", "-t", "-D"],
  timeout: ["-s", "--signal", "-k", "--kill-after"],
  xargs: ["-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a"],
};
// Positional operands a wrapper reads before the command (the duration of timeout).
const WRAPPER_OPERANDS = { timeout: 1 };
const GIT_VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);
const GH_VALUE_OPTIONS = new Set(["-R", "--repo"]);
// `gh issue close` options that take a value, so their value is no issue number.
const GH_CLOSE_VALUE_OPTIONS = new Set(["-R", "--repo", "-c", "--comment", "-r", "--reason"]);
const PUSH_VALUE_OPTIONS = new Set(["--push-option", "--repo", "--receive-pack", "--exec"]);
// Long push options that overwrite remote history or push every branch, main included.
const PUSH_HUMAN_OPTIONS = /^--(?:force(?!-if-includes)|mirror|all|branches)(?:$|[-=])/;

const basename = (path) => path.slice(path.lastIndexOf("/") + 1);

/** Everything a script would run, judged. */
function inspect(script, depth = 0) {
  const found = { ...NONE, closes: [] };
  if (depth > 8) throw new Error("nested too deep");
  const commands = [];
  new Reader(script, commands).run(false);
  for (const words of commands) {
    const verdict = inspectCommand(words, depth);
    found.human ||= verdict.human;
    found.close ||= verdict.close;
    found.work ||= verdict.work;
    found.closes = [...found.closes, ...(verdict.closes ?? [])];
  }
  return found;
}

function inspectCommand(words, depth) {
  const command = unwrap(words);
  if (command.script !== undefined) return inspect(command.script, depth + 1);
  const tool = TOOLS[basename(command.words[0] ?? "")];
  return tool ? tool(command.words.slice(1)) : NONE;
}

/** The command a simple command really runs: its words, or a script for a shell or eval. */
function unwrap(words) {
  let args = words;
  for (;;) {
    while (args.length > 0 && (KEYWORDS.has(args[0]) || ASSIGNMENT.test(args[0])))
      args = args.slice(1);
    const name = basename(args[0] ?? "");
    if (name === "eval") return { script: args.slice(1).join(" ") };
    if (SHELLS.has(name)) return shellScript(args.slice(1));
    if (!Object.hasOwn(WRAPPERS, name)) return { words: args };
    args = wrapped(name, args.slice(1));
  }
}

/** The script of `bash -c '…'`; a shell running a file is not read. */
function shellScript(args) {
  let command = false;
  let i = 0;
  while (/^[-+]/.test(args[i] ?? "")) {
    command ||= /^-[A-Za-z]*c/.test(args[i]);
    i += /^[-+]o$/.test(args[i]) ? 2 : 1;
  }
  return command && args[i] !== undefined ? { script: args[i] } : { words: [] };
}

function wrapped(name, args) {
  let operands = WRAPPER_OPERANDS[name] ?? 0;
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--") return args.slice(i + 1);
    // `command -v git` only prints where git is.
    if (name === "command" && /^-[A-Za-z]*[vV]/.test(arg)) return [];
    if (!arg.startsWith("-") && operands-- <= 0) break;
    i += WRAPPERS[name].includes(arg) ? 2 : 1;
  }
  return args.slice(i);
}

function inspectGit(args) {
  let i = 0;
  while (args[i]?.startsWith("-")) i += GIT_VALUE_OPTIONS.has(args[i]) ? 2 : 1;
  const rest = args.slice(i + 1);
  if (args[i] === "push") return { ...NONE, work: true, human: pushIsHumans(rest) };
  if (args[i] === "commit") return { ...NONE, work: true };
  if (args[i] === "tag") return { ...NONE, human: rest.length > 0 };
  return NONE;
}

function inspectGh(args) {
  const [group, action] = positionals(args, GH_VALUE_OPTIONS);
  const close = group === "issue" && action === "close";
  return {
    ...NONE,
    human: (group === "pr" && action === "merge") || group === "release",
    close,
    closes: close ? [closeTarget(args)] : [],
  };
}

/**
 * The issue and repo of a `gh issue close`, or `{ unclear: true }` when the
 * guard cannot be sure which issue gh closes: then the guard arms anyway.
 */
function closeTarget(args) {
  const words = positionals(args, GH_CLOSE_VALUE_OPTIONS);
  const repos = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "-R" || args[i] === "--repo") repos.push(args[i + 1]);
    else if (/^(?:--repo=|-R.)/.test(args[i])) return { unclear: true };
  }
  // `issue close <target>`: exactly one target, at most one repo.
  if (words.length !== 3 || repos.length > 1 || (repos[0] === undefined && repos.length === 1))
    return { unclear: true };
  return { target: words[2], repo: repos[0] };
}

/**
 * Whether GitHub may have closed one of the issues. Only a lookup that
 * succeeds and reports OPEN counts as not closed: an unclear target, a failed
 * lookup or any other answer arms the guard.
 */
function anyClosed(closes, cwd) {
  for (const { target, repo, unclear } of closes) {
    if (unclear) return true;
    const args = ["issue", "view", target, "--json", "state", "--jq", ".state"];
    if (repo !== undefined) args.push("--repo", repo);
    const result = spawnSync("gh", args, {
      encoding: "utf8",
      timeout: 20_000,
      ...(cwd ? { cwd } : {}),
    });
    if (result.status !== 0 || result.error) return true;
    if (result.stdout.trim() !== "OPEN") return true;
  }
  return false;
}

const TOOLS = { git: inspectGit, gh: inspectGh };

function positionals(args, valueOptions) {
  const found = [];
  for (let i = 0; i < args.length; i += valueOptions.has(args[i]) ? 2 : 1)
    if (!args[i].startsWith("-")) found.push(args[i]);
  return found;
}

/** A force push, or a push that writes the main branch. */
function pushIsHumans(args) {
  const operands = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") operands.push(arg);
    else if (arg.startsWith("--")) {
      if (PUSH_HUMAN_OPTIONS.test(arg)) return true;
      if (PUSH_VALUE_OPTIONS.has(arg)) i += 1;
    } else if (shortPushFlags(arg).force) return true;
    else if (shortPushFlags(arg).takesNext) i += 1;
  }
  // The first operand is the remote, the rest are refspecs.
  return operands.slice(1).some(refspecIsHumans);
}

/** A cluster like `-uf` or `-o value`: whether it forces and whether `-o` reads the next word. */
function shortPushFlags(arg) {
  const cluster = arg.slice(1);
  const option = cluster.indexOf("o");
  const flags = option < 0 ? cluster : cluster.slice(0, option);
  return { force: flags.includes("f"), takesNext: option === cluster.length - 1 };
}

/** `+src:dst` forces; a destination of main or refs/heads/main writes main. */
function refspecIsHumans(refspec) {
  if (refspec.startsWith("+")) return true;
  const destination = refspec.slice(refspec.lastIndexOf(":") + 1);
  return destination.replace(/^refs\/heads\//, "") === MAIN_BRANCH;
}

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
const event = String(payload.hook_event_name ?? "PreToolUse");
const command = String(payload.tool_input?.command ?? "");
const closed = existsSync(marker);

let found = NONE;
if (tool === "Bash") {
  try {
    found = inspect(command);
  } catch {
    // After the command has run there is nothing left to refuse.
    if (event === "PostToolUse") allow();
    deny(UNREADABLE_REASON);
  }
}

if (event === "PostToolUse") {
  // The close has run: it arms the guard for the rest of the session, once
  // GitHub confirms it. A close without an issue number closed nothing.
  // A repo or host chosen through the environment (GH_REPO, GH_HOST, GITHUB_*,
  // an `env` wrapper) is one the lookup cannot see: the guard arms. The lookup
  // runs where the session stands after the command; a `cd` into another
  // clone is left to the supervisor, which asks GitHub for the issue itself.
  const viaEnv = /\b(?:GH|GITHUB)_[A-Z_]*=|(?:^|[\s;&|(])env\s/.test(command);
  const cwd = typeof payload.cwd === "string" && existsSync(payload.cwd) ? payload.cwd : undefined;
  if (!closed && found.close && (viaEnv || anyClosed(found.closes, cwd))) {
    try {
      writeFileSync(marker, new Date().toISOString());
    } catch {
      // A marker we cannot write only means the guard stays off.
    }
  }
  allow();
}

if (found.human) deny(HUMAN_REASON);

// Before the close everything else is allowed, the close itself included.
if (!closed) allow();

if (EDIT_TOOLS.has(tool) || found.close || found.work) deny();
allow();
