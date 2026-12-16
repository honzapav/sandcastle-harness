import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { trustedJqDef } from "./authors.mts";
import { READY_ISSUE_LIMIT, readyIssueSearch, TRACKING_ISSUE_LIMIT } from "./batch.mts";
import {
  GENERATED_FIX_PROMPT_PATH,
  GENERATED_PLAN_PROMPT_PATH,
  GENERATED_PROMPT_PATH,
  GENERATED_REVIEW_PROMPT_PATH,
  type HarnessConfig,
} from "./config.mts";
import type { PlanProposal } from "./plan.mts";
import { DEPENDENCY_PHRASES } from "./predecessors.mts";

const CORE_PATH = fileURLToPath(new URL("../prompt/core.md", import.meta.url));
const REVIEW_PATH = fileURLToPath(new URL("../prompt/review.md", import.meta.url));
const FIX_PATH = fileURLToPath(new URL("../prompt/fix.md", import.meta.url));
const PLAN_PATH = fileURLToPath(new URL("../prompt/plan.md", import.meta.url));
/**
 * How a decision left to a human is written. One file, filled into
 * `{{DECISIONS}}` of the implementation and the fix prompt, so both say it in
 * the same words and a project section never restates it.
 */
const DECISIONS_PATH = fileURLToPath(new URL("../prompt/decisions.md", import.meta.url));

/** Must match the "Done" section of prompt/core.md. */
export const COMPLETE_SIGNAL = "<promise>COMPLETE</promise>";
/** End of one issue: the agent stops, the harness starts the next iteration with a fresh context. */
export const ISSUE_DONE_SIGNAL = "<promise>ISSUE_DONE</promise>";
/** End of a review phase. */
export const REVIEW_DONE_SIGNAL = "<promise>REVIEW_DONE</promise>";
/** End of a review with blocking or major findings or red checks: the harness starts a fix round. */
export const FIX_NEEDED_SIGNAL = "<promise>FIX_NEEDED</promise>";
/** End of a fix round. */
export const FIX_DONE_SIGNAL = "<promise>FIX_DONE</promise>";
/** End of a batch plan proposal. */
export const PLAN_DONE_SIGNAL = "<promise>PLAN_DONE</promise>";

/** Numbers of the last `<tag>…</tag>` line in `stdout`, ascending, without repeats. */
function numbersOfLastTag(stdout: string, tag: string): number[] {
  const lines = [...stdout.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, "g"))];
  const last = lines.at(-1)?.[1] ?? "";
  const numbers = [...last.matchAll(/\d+/g)].map((match) => Number(match[0]));
  return [...new Set(numbers)].sort((a, b) => a - b);
}

/**
 * PR numbers a review names for a fix round (`<fix-prs>9 12</fix-prs>` before
 * FIX_NEEDED), ascending; the last such line counts. Empty when there is none.
 */
export function fixTargetsIn(stdout: string): number[] {
  return numbersOfLastTag(stdout, "fix-prs");
}

/**
 * PR numbers a review says carry a `blocking` finding or a failed check
 * (`<blocking-prs>9</blocking-prs>`), ascending. Only these get a fix round
 * after the first; empty when the review names none.
 */
export function blockingTargetsIn(stdout: string): number[] {
  return numbersOfLastTag(stdout, "blocking-prs");
}

/** A review finding in code the PR does not change; the harness files it as an issue. */
export interface OutsideFinding {
  pr: number;
  file: string;
  title: string;
  body: string;
}

const OUTSIDE_FINDING_RE =
  /<outside-diff\s+pr="#?(\d+)"\s+file="([^"\n]*)"\s+title="([^"\n]*)"\s*>([\s\S]*?)<\/outside-diff>/g;
const MAX_FINDING_TITLE = 120;
const MAX_FINDING_BODY = 4000;

const oneLine = (text: string): string =>
  text
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

/** The `<outside-diff …>` blocks of a review, in order; a block without a title is dropped. */
export function outsideFindingsIn(stdout: string): OutsideFinding[] {
  return [...stdout.matchAll(OUTSIDE_FINDING_RE)]
    .map((match) => ({
      pr: Number(match[1]),
      file: oneLine(match[2]),
      title: oneLine(match[3]).slice(0, MAX_FINDING_TITLE),
      body: match[4].trim().slice(0, MAX_FINDING_BODY),
    }))
    .filter((finding) => finding.title !== "");
}

const MAX_PLAN_REASON = 500;

/**
 * The order a plan proposal names (`<plan-order>12 7</plan-order>`, issue
 * numbers as written, without repeats) and its reason; undefined without an
 * order.
 */
export function planProposalIn(stdout: string): PlanProposal | undefined {
  const order = [...stdout.matchAll(/<plan-order>([^<]*)<\/plan-order>/g)].at(-1)?.[1];
  if (order === undefined) return undefined;
  const numbers = [...new Set([...order.matchAll(/\d+/g)].map((match) => Number(match[0])))];
  if (numbers.length === 0) return undefined;
  const reason = [...stdout.matchAll(/<plan-reason>([^<]*)<\/plan-reason>/g)].at(-1)?.[1] ?? "";
  return {
    order: numbers,
    reason: oneLine(reason).slice(0, MAX_PLAN_REASON) || "no reason given",
  };
}

/** `\`a\`, \`b\` and \`c\`` -- the prompt reads them as prose, not as a list. */
function inlineList(values: string[]): string {
  const quoted = values.map((value) => `\`${value}\``);
  if (quoted.length <= 1) return quoted.join("");
  return `${quoted.slice(0, -1).join(", ")} and ${quoted[quoted.length - 1]}`;
}

/**
 * Sentences of the core that only apply to some repos. A project that has no
 * value for one gets no sentence: a rule about runtimes it does not have is
 * noise in every iteration's context.
 */
function optionalValues(config: HarnessConfig): Record<string, string | undefined> {
  const vars = config.promptVars;
  return {
    RUNTIME_TARGETS: vars.runtimeTargets ? inlineList(vars.runtimeTargets) : undefined,
    LESSONS_DOC: vars.lessonsDoc ? `\`${vars.lessonsDoc}\`` : undefined,
    EVIDENCE_COMMANDS: vars.evidenceCommands ? inlineList(vars.evidenceCommands) : undefined,
  };
}

/** Drops every line carrying a placeholder this repo has no value for. */
function dropUnsetLines(core: string, optional: Record<string, string | undefined>): string {
  const unset = Object.entries(optional)
    .filter(([, value]) => value === undefined)
    .map(([key]) => `{{${key}}}`);
  if (unset.length === 0) return core;
  return core
    .split("\n")
    .filter((line) => !unset.some((placeholder) => line.includes(placeholder)))
    .join("\n");
}

function projectSection(config: HarnessConfig, repoRoot: string): string {
  const projectPath = resolve(repoRoot, config.promptProject);
  if (!existsSync(projectPath)) {
    throw new Error(
      `${config.promptProject} not found; copy templates/prompt.project.md from the harness package and fill it in`,
    );
  }
  return readFileSync(projectPath, "utf8").trim();
}

/** Claude Code injects CLAUDE.md into the context by itself; any other instruction file the agent has to open. */
const CLAUDE_INSTRUCTIONS_FILE = "CLAUDE.md";

function instructionsNote(file: string): string {
  if (file === CLAUDE_INSTRUCTIONS_FILE)
    return `\`${file}\` is already in your context; do not read it again.`;
  return `Read \`${file}\` once, at the start of the iteration: it is the repo's instruction file (dev loop, conventions, security rules, gotchas) and nothing puts it in your context for you.`;
}

/** Files that steer the agents. Only a human changes them; the agent proposes a rule in the PR body. */
const ALWAYS_INSTRUCTION_FILES = ["CLAUDE.md", "AGENTS.md"];

function instructionPaths(file: string): string {
  const files = [
    ...ALWAYS_INSTRUCTION_FILES,
    ...(ALWAYS_INSTRUCTION_FILES.includes(file) ? [] : [file]),
  ];
  return `${files.map((f) => `\`${f}\``).join(", ")} (in any directory) and anything under \`.claude/\``;
}

/** The batch PR the harness keeps, when it keeps one: `opened` when it opened the draft this start. */
export interface BatchPrNote {
  pr: number;
  opened: boolean;
}

/** Sentences in front of the publish step's PR bullet; empty without a harness batch PR. */
function batchPrNote(note: BatchPrNote | undefined): string {
  if (!note) return "";
  const who = note.opened
    ? `The harness opened this branch's PR #${note.pr} as a draft at batch start and marks it ready for review when the batch ends; leave its draft state alone.`
    : `The harness tracks this branch's PR #${note.pr}.`;
  return `${who} After each issue it adds \`Closes #<N>\` lines at the end of the body: keep them. `;
}

/** jq stage that keeps the theme's issues; empty without a theme (a pinned branch). */
function themeJq(issues: number[] | undefined): string {
  if (!issues) return "";
  return `| select(.number as $n | any([${issues.join(",")}][]; . == $n)) `;
}

/**
 * The gh arguments of the ready issue lists: the harness's own query
 * (readBacklog), so the agent sees every issue of the theme it is given.
 */
function readyIssues(config: HarnessConfig): string {
  return `--search '${readyIssueSearch(config.labels)}' --label ${config.labels.ready} --limit ${READY_ISSUE_LIMIT}`;
}

function placeholderValues(
  config: HarnessConfig,
  project: string,
  optional: Record<string, string | undefined>,
  trusted: string[],
  note?: BatchPrNote,
  themeIssues?: number[],
): Record<string, string> {
  return {
    BATCH_PR_NOTE: batchPrNote(note),
    THEME_JQ: themeJq(themeIssues),
    READY_ISSUES: readyIssues(config),
    TRACKING_LIMIT: String(TRACKING_ISSUE_LIMIT),
    TRUSTED_JQ: trustedJqDef(trusted),
    INSTRUCTIONS_FILE: config.instructionsFile,
    INSTRUCTIONS_NOTE: instructionsNote(config.instructionsFile),
    INSTRUCTION_PATHS: instructionPaths(config.instructionsFile),
    LABEL_READY: config.labels.ready,
    LABEL_TRACKING: config.labels.tracking,
    LABEL_HUMAN_ONLY: config.labels.humanOnly,
    LABEL_BLOCKED: config.labels.blocked,
    LABEL_AGENT: config.labels.agent,
    LABEL_CLOSED_BY_AGENT: config.labels.closedByAgent,
    LABEL_NEEDS_HUMAN: config.labels.needsHuman,
    LABEL_PRIORITY: config.labels.priority,
    LABEL_NEEDS_TRIAGE: config.labels.needsTriage,
    COMMIT_PREFIX: config.commitPrefix,
    MAIN_BRANCH: config.mainBranch,
    DEPENDENCY_PHRASES: DEPENDENCY_PHRASES.map((phrase) => `"${phrase}"`).join(", "),
    PROJECT_SECTION: project,
    DECISIONS: readFileSync(DECISIONS_PATH, "utf8").trim(),
    ...(Object.fromEntries(
      Object.entries(optional).filter(([, value]) => value !== undefined),
    ) as Record<string, string>),
  };
}

function render(core: string, values: Record<string, string>, signals: string[]): string {
  const out = core.replace(/\{\{([A-Z_]+)\}\}/g, (match, key: string) => {
    if (key === "SCOPE") return match;
    if (!(key in values)) throw new Error(`prompt uses unknown placeholder {{${key}}}`);
    return values[key];
  });
  for (const signal of signals) {
    if (!out.includes(signal)) throw new Error(`prompt lost the completion signal ${signal}`);
  }
  return out;
}

/**
 * Prompt = shared core + the repo's project section. Placeholders in the core
 * are filled here; `{{SCOPE}}` is left for sandcastle's promptArgs so the
 * shell expressions in the core stay verbatim for sandcastle to expand.
 * `trusted` are the logins whose issue text the expressions let through
 * (resolveTrustedAuthors); an empty list shows no issue text at all.
 * `themeIssues` limits the issue texts to the theme of the branch.
 */
export function assemblePrompt(
  config: HarnessConfig,
  repoRoot: string,
  trusted: string[],
  note?: BatchPrNote,
  themeIssues?: number[],
): string {
  const optional = optionalValues(config);
  const core = dropUnsetLines(readFileSync(CORE_PATH, "utf8"), optional);
  const values = placeholderValues(
    config,
    projectSection(config, repoRoot),
    optional,
    trusted,
    note,
    themeIssues,
  );
  return render(core, values, [COMPLETE_SIGNAL, ISSUE_DONE_SIGNAL]);
}

/** Shell words for the PRs under review; without a list, the open PR of the checked-out batch branch. */
function reviewPrWords(prs: number[]): string {
  if (prs.length > 0) return prs.join(" ");
  return `$(gh pr list --head "$(git rev-parse --abbrev-ref HEAD)" --state open --json number,isCrossRepository --jq '.[] | select(.isCrossRepository | not) | .number')`;
}

/**
 * Shell filter over PR bodies and commit messages: the issue numbers they
 * close, one per line, ascending. A closing keyword (`Closes #7`, `fixed #7`)
 * or a PR body section heading of the batch template (`## Issue #7`) counts;
 * a mention (`Regression of #7`, `see #7`) does not, and neither does a
 * keyword inside a word (`prefix #7`, `unfixed #7`).
 */
export const CLOSED_ISSUE_REFS_FILTER =
  "grep -oiE '(^|[^[:alnum:]_])(close[sd]?|fix(e[sd])?|resolve[sd]?|## issue):? +#[0-9]+' | grep -oE '[0-9]+' | sort -un";

/**
 * Shell words for the issues the PRs under review close, read from each PR's
 * body and commit messages: the review context is the batch's issues, not
 * whatever other batches closed recently.
 */
function reviewIssueWords(prs: number[]): string {
  return `$(for pr in ${reviewPrWords(prs)}; do gh pr view "$pr" --json body,commits --jq '.body, (.commits[] | .messageHeadline, .messageBody)'; done | ${CLOSED_ISSUE_REFS_FILTER})`;
}

/**
 * Review prompt = the packaged `prompt/review.md` (or the repo's own, via
 * `review.prompt`) plus the same project section the implementation phase
 * gets: the reviewer reads the batch against the repo's standards, so it
 * needs them in the same words. `prs` are the PRs the review covers
 * (reviewTargets); `{{REVIEW_PRS}}` expands to them, `{{REVIEW_ISSUES}}` to
 * the issues they close.
 */
export function assembleReviewPrompt(
  config: HarnessConfig,
  repoRoot: string,
  trusted: string[],
  prs: number[] = [],
): string {
  const path = config.review?.prompt ? resolve(repoRoot, config.review.prompt) : REVIEW_PATH;
  if (!existsSync(path)) throw new Error(`review prompt ${config.review?.prompt} not found`);
  const optional = optionalValues(config);
  const core = dropUnsetLines(readFileSync(path, "utf8"), optional);
  const values = {
    ...placeholderValues(config, projectSection(config, repoRoot), optional, trusted),
    REVIEW_PRS: reviewPrWords(prs),
    REVIEW_ISSUES: reviewIssueWords(prs),
    ...findingsRoute(config),
  };
  return render(core, values, [REVIEW_DONE_SIGNAL]);
}

/**
 * Where the reviewer's findings go (`{{FINDINGS_ROUTE}}`) and how its review
 * ends (`{{REVIEW_END}}`). With fix rounds, blocking and major findings go
 * back to the implementing agent on the same branch, signalled by
 * FIX_NEEDED; without, each blocking finding becomes an issue for the next
 * loop start.
 */
function findingsRoute(config: HarnessConfig): { FINDINGS_ROUTE: string; REVIEW_END: string } {
  const rounds = config.review?.maxFixRounds ?? 0;
  if (rounds === 0) {
    return {
      FINDINGS_ROUTE: [
        `- **One issue per blocking finding**, labelled \`${config.labels.ready}\` and linked to the PR (\`Regression of #<PR>\` when the batch broke something, \`Scope cut of #<PR>\` when it left something out, on the first line of the body). The implementation loop picks those up on its own.`,
        "- **Non-blocking findings stay in the review**, as comments. Do not file issues for them.",
      ].join("\n"),
      REVIEW_END: `When every PR under review has its review posted and every blocking finding has its issue, output:\n\n${REVIEW_DONE_SIGNAL}`,
    };
  }
  return {
    FINDINGS_ROUTE: [
      `- **No issues for findings in the change.** Blocking and major findings and failed checks go back to the implementing agent: the harness starts a fix iteration on the PR's own branch with your review as its brief, then reviews again, ${rounds} fix round${rounds === 1 ? "" : "s"} at most${rounds > 1 ? "; after the first round only a PR with a `blocking` finding or a failed check gets another" : ""}. After the last one a PR with findings left is marked ready for review and left to the merge pass, which reviews it again before a human merges it. Write every blocking and major finding so it can be fixed from the review alone.`,
      "- **Minor findings stay in the review**, as comments. They do not start a fix round.",
      "- **A PR fixed since its last review** carries a comment from the fix iteration, one line per finding (`fixed in <sha>` or `not fixed: <why>`). Check every line: a finding that is still there stays in this review at its severity; an answer that shows the finding was wrong closes it.",
    ].join("\n"),
    REVIEW_END: [
      "When every PR under review has its review posted: if any of them has a `blocking` or `major` finding or a failed check, name those PRs on one line, on the next line those of them with a `blocking` finding or a failed check (the line stays, empty, when there is none), and end with the fix signal, for example",
      "",
      "<fix-prs>9 12</fix-prs>",
      "<blocking-prs>12</blocking-prs>",
      FIX_NEEDED_SIGNAL,
      "",
      "Otherwise output:",
      "",
      REVIEW_DONE_SIGNAL,
      "",
      "Output exactly one of the two signals, once, and never quote the other one.",
    ].join("\n"),
  };
}

/**
 * Fix prompt = the packaged `prompt/fix.md` plus the project section: the
 * implementation model fixing the findings of the last review on `prs`
 * (without a list, the batch branch's PR), in round `round` of the
 * configured fix rounds.
 */
export function assembleFixPrompt(
  config: HarnessConfig,
  repoRoot: string,
  trusted: string[],
  prs: number[],
  round: number,
): string {
  const optional = optionalValues(config);
  const core = dropUnsetLines(readFileSync(FIX_PATH, "utf8"), optional);
  const values = {
    ...placeholderValues(config, projectSection(config, repoRoot), optional, trusted),
    FIX_PRS: reviewPrWords(prs),
    FIX_ROUND: String(round),
    FIX_ROUNDS: String(config.review?.maxFixRounds ?? round),
    FIX_SCOPE:
      round > 1
        ? "Fix every `blocking` finding of the last review and every failed check. This round runs for those only: leave `major` and `minor` findings as they are."
        : "Fix every `blocking` and every `major` finding of the last review, and every failed check. Leave `minor` findings as they are.",
  };
  return render(core, values, [FIX_DONE_SIGNAL]);
}

/**
 * Plan prompt = the packaged `prompt/plan.md`: the model reads the `issues`
 * (the workable themes' issues) and the tracking issues and proposes their
 * order. No project section: the order is decided from the issues alone.
 */
export function assemblePlanPrompt(
  config: HarnessConfig,
  trusted: string[],
  issues: number[],
): string {
  const values = {
    ...placeholderValues(config, "", {}, trusted),
    PLAN_JQ: themeJq(issues),
  };
  return render(readFileSync(PLAN_PATH, "utf8"), values, [PLAN_DONE_SIGNAL]);
}

// The generated prompts of run r0 sit in `.sandcastle`; a numbered run
// writes its own into its directory (run-dir.mts `prompts`), so two runs of
// one repo never read each other's prompt.
function generatedPath(repoRoot: string, defaultPath: string, promptsDir?: string): string {
  return promptsDir === undefined
    ? resolve(repoRoot, defaultPath)
    : resolve(repoRoot, promptsDir, basename(defaultPath));
}

/** Writes the plan prompt next to the others; returns its absolute path. */
export function writePlanPrompt(
  config: HarnessConfig,
  repoRoot: string,
  trusted: string[],
  issues: number[],
  promptsDir?: string,
): string {
  const path = generatedPath(repoRoot, GENERATED_PLAN_PROMPT_PATH, promptsDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, assemblePlanPrompt(config, trusted, issues));
  return path;
}

/** Writes the assembled prompt to `.sandcastle/prompt.generated.md`; returns its absolute path. */
export function writePrompt(
  config: HarnessConfig,
  repoRoot: string,
  trusted: string[],
  note?: BatchPrNote,
  themeIssues?: number[],
  promptsDir?: string,
): string {
  const path = generatedPath(repoRoot, GENERATED_PROMPT_PATH, promptsDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, assemblePrompt(config, repoRoot, trusted, note, themeIssues));
  return path;
}

/** Writes the review prompt next to it; returns its absolute path. */
export function writeReviewPrompt(
  config: HarnessConfig,
  repoRoot: string,
  trusted: string[],
  prs: number[] = [],
  promptsDir?: string,
): string {
  const path = generatedPath(repoRoot, GENERATED_REVIEW_PROMPT_PATH, promptsDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, assembleReviewPrompt(config, repoRoot, trusted, prs));
  return path;
}

/** Writes the fix prompt next to them; returns its absolute path. */
export function writeFixPrompt(
  config: HarnessConfig,
  repoRoot: string,
  trusted: string[],
  prs: number[],
  round: number,
  promptsDir?: string,
): string {
  const path = generatedPath(repoRoot, GENERATED_FIX_PROMPT_PATH, promptsDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, assembleFixPrompt(config, repoRoot, trusted, prs, round));
  return path;
}
