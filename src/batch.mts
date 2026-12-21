import { spawnSync } from "node:child_process";
import { GH_TIMEOUT_MS, SUBPROCESS_MAX_BUFFER } from "./batchpr.mts";
import { batchBranch, type HarnessConfig } from "./config.mts";
import { dependencyStatements } from "./predecessors.mts";

// Which batch branch a start works on. One PR carries one theme: a tracking
// issue and the issues it lists share a branch and a PR, an issue no tracking
// issue lists gets its own (planThemes). Branch names are derived from the
// issue numbers, so a restart lands on the same branch and its open PR.
// Dated branches are the previous scheme: nothing new goes on them, their open
// PRs only wait to be merged. SANDCASTLE_BRANCH pins one branch explicitly.

export interface BatchBranchChoice {
  branch: string;
  /** True when an open batch PR's branch was picked over today's dated name. */
  resumed: boolean;
}

/** Head branches of open PRs into mainBranch, via gh; empty when gh fails (offline, no auth). */
/**
 * Head branches of the PRs whose head is in this repo. A PR from a fork can
 * carry any branch name, a batch branch's included, so a branch name tells
 * whose a PR is only after the forks are out.
 */
export const OWN_HEADS_JQ = ".[] | select(.isCrossRepository | not) | .headRefName";

export function openPullRequestHeads(config: HarnessConfig, cwd: string = process.cwd()): string[] {
  const result = spawnSync(
    "gh",
    [
      "pr",
      "list",
      "--state",
      "open",
      "--base",
      config.mainBranch,
      "--limit",
      "100",
      "--json",
      "headRefName,isCrossRepository",
      "--jq",
      OWN_HEADS_JQ,
    ],
    {
      encoding: "utf8",
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: GH_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: SUBPROCESS_MAX_BUFFER,
    },
  );
  if (result.status !== 0) return [];
  return (result.stdout ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `<prefix>/tracking-<n>` or `<prefix>/issue-<n>`: a branch that carries one theme. */
export function isThemeBranch(config: HarnessConfig, head: string): boolean {
  return new RegExp(`^${escapeRegExp(config.branchPrefix)}/(?:tracking|issue)-\\d+$`).test(head);
}

/** A theme branch, or `<prefix>/YYYY-MM-DD` of the previous scheme. */
export function isBatchBranch(config: HarnessConfig, head: string): boolean {
  return (
    isThemeBranch(config, head) ||
    new RegExp(`^${escapeRegExp(config.branchPrefix)}/\\d{4}-\\d{2}-\\d{2}$`).test(head)
  );
}

/**
 * The branch of a start that works on no theme (`--review-only`, a pin) and
 * what `status` shows: the pin, the newest open batch PR (`heads` come from gh
 * newest first), or today's dated name.
 */
export function resolveBatchBranch(
  config: HarnessConfig,
  openHeads: () => string[],
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): BatchBranchChoice {
  const dated = batchBranch(config, env, now);
  if (env.SANDCASTLE_BRANCH) return { branch: dated, resumed: false };
  let heads: string[];
  try {
    heads = openHeads();
  } catch {
    heads = [];
  }
  // A merged or closed PR is not in the list, so a reviewed batch never grows
  // after its merge.
  const newest = heads.find((head) => isBatchBranch(config, head));
  if (!newest || newest === dated) return { branch: dated, resumed: false };
  return { branch: newest, resumed: true };
}

/** What the harness reads to choose themes; text by untrusted authors never gets here. */
export interface Backlog {
  /**
   * Workable issues: open, ready, neither human-only, blocked nor tracking.
   * `followsPr` is the PR a `Regression of #<PR>` or `Scope cut of #<PR>` first line names;
   * `predecessors` are the issues the body's dependency lines name (predecessors.mts).
   * Both come from bodies by trusted authors only. `priority` is the priority
   * label (plan.mts); `stamp` changes whenever the issue does (its updatedAt),
   * so the plan knows when a model's proposal is out of date.
   */
  ready: {
    number: number;
    followsPr?: number;
    predecessors?: number[];
    priority?: boolean;
    stamp?: string;
  }[];
  /** Open tracking issues by trusted authors. */
  tracking: { number: number; body: string; stamp?: string }[];
}

type GhOutput = (args: string[]) => string;

function ghJsonList(gh: GhOutput, args: string[]): Record<string, unknown>[] | undefined {
  try {
    const parsed: unknown = JSON.parse(gh(args));
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How the harness and the prompt list the workable issues: the same search and
 * the same limit, so every issue of a theme the harness picks is in the lists
 * the agent reads (prompt/core.md). gh lists newest first and cuts at the
 * limit; a smaller limit in the prompt, or a search that lets more issues in,
 * would drop the oldest issues of the backlog from the agent's view only.
 */
export const READY_ISSUE_LIMIT = 500;
/** Open tracking issues the harness and the prompt read. */
export const TRACKING_ISSUE_LIMIT = 100;

/** The search that leaves human-only, blocked and tracking issues out of the ready list. */
export function readyIssueSearch(labels: HarnessConfig["labels"]): string {
  return `-label:"${labels.humanOnly}" -label:"${labels.blocked}" -label:"${labels.tracking}"`;
}

const FOLLOW_UP_RE = /^\s*(?:Regression|Scope cut) of #(\d+)/;

const labelNames = (issue: Record<string, unknown>): string[] =>
  (Array.isArray(issue.labels) ? issue.labels : []).map((label: { name?: unknown }) =>
    String(label?.name ?? ""),
  );

const stampOf = (issue: Record<string, unknown>): string | undefined =>
  typeof issue.updatedAt === "string" ? issue.updatedAt : undefined;

/**
 * A ready issue with what its body (by a trusted author, else "") says about
 * its place. Labels need triage rights on the repo, so the priority label
 * counts whoever wrote the issue.
 */
function readyIssue(
  raw: Record<string, unknown>,
  body: string,
  priorityLabel: string,
): Backlog["ready"][number] {
  const number = Number(raw.number);
  const issue: Backlog["ready"][number] = { number };
  const follows = FOLLOW_UP_RE.exec(body);
  if (follows) issue.followsPr = Number(follows[1]);
  const predecessors = dependencyStatements(body, number).get(number);
  if (predecessors) issue.predecessors = predecessors;
  if (labelNames(raw).includes(priorityLabel)) issue.priority = true;
  const stamp = stampOf(raw);
  if (stamp !== undefined) issue.stamp = stamp;
  return issue;
}

/** A ready issue as the Dispatcher's `themes` lists it; the title of an untrusted author is not given. */
export interface ReadyIssueDetail {
  number: number;
  title: string | null;
  labels: string[];
  author: string;
  updatedAt: string | null;
}

/** The backlog from gh; undefined when gh fails or prints no list. */
export function readBacklog(
  gh: GhOutput,
  labels: HarnessConfig["labels"],
  trusted: string[],
): Backlog | undefined {
  return readBacklogWith(gh, labels, trusted, "number,author,body,labels,updatedAt")?.backlog;
}

/**
 * The backlog with what `themes` says about each ready issue, from the same
 * two calls. Text by anyone but a trusted author stays out: no body, no title.
 */
export function readBacklogDetails(
  gh: GhOutput,
  labels: HarnessConfig["labels"],
  trusted: string[],
): { backlog: Backlog; details: ReadyIssueDetail[] } | undefined {
  return readBacklogWith(gh, labels, trusted, "number,title,author,body,labels,updatedAt");
}

function readBacklogWith(
  gh: GhOutput,
  labels: HarnessConfig["labels"],
  trusted: string[],
  readyFields: string,
): { backlog: Backlog; details: ReadyIssueDetail[] } | undefined {
  const loginOf = (issue: Record<string, unknown>): string => {
    const author = issue.author as { login?: unknown } | null | undefined;
    return String(author?.login ?? "");
  };
  const byTrusted = (issue: Record<string, unknown>): boolean =>
    trusted.includes(loginOf(issue).toLowerCase());
  const ready = ghJsonList(gh, [
    "issue",
    "list",
    "--state",
    "open",
    "--label",
    labels.ready,
    "--search",
    readyIssueSearch(labels),
    "--limit",
    String(READY_ISSUE_LIMIT),
    "--json",
    readyFields,
  ]);
  const tracking = ghJsonList(gh, [
    "issue",
    "list",
    "--state",
    "open",
    "--label",
    labels.tracking,
    "--limit",
    String(TRACKING_ISSUE_LIMIT),
    "--json",
    "number,author,body,updatedAt",
  ]);
  if (!ready || !tracking) return undefined;
  const backlog: Backlog = {
    ready: ready.map((issue) =>
      readyIssue(issue, byTrusted(issue) ? String(issue.body ?? "") : "", labels.priority),
    ),
    tracking: tracking.filter(byTrusted).map((issue) => {
      const stamp = stampOf(issue);
      return {
        number: Number(issue.number),
        body: String(issue.body ?? ""),
        ...(stamp === undefined ? {} : { stamp }),
      };
    }),
  };
  const details = ready.map((issue) => ({
    number: Number(issue.number),
    title: byTrusted(issue) && typeof issue.title === "string" ? issue.title : null,
    labels: labelNames(issue),
    author: loginOf(issue),
    updatedAt: stampOf(issue) ?? null,
  }));
  return { backlog, details };
}

/** Issue numbers a text lists: `#12`, not `other/repo#12` or `a#12`. */
export function trackedIssues(body: string): number[] {
  return [...new Set([...body.matchAll(/(?<![\w/#])#(\d+)\b/g)].map((m) => Number(m[1])))];
}

/** One branch, one PR: a tracking issue's issues, or a single issue. */
export interface Theme {
  branch: string;
  /** The tracking issue that defines the theme. */
  tracking?: number;
  /** Workable issues of the theme, ascending. */
  issues: number[];
  /** True when the branch has an open PR. */
  resumed: boolean;
}

/** Issue number -> the tracking issue it belongs to: the oldest that lists it. */
function trackingOwners(tracking: Backlog["tracking"]): Map<number, number> {
  const owner = new Map<number, number>();
  for (const { number, body } of [...tracking].sort((a, b) => a.number - b.number)) {
    for (const issue of trackedIssues(body)) if (!owner.has(issue)) owner.set(issue, number);
  }
  return owner;
}

/**
 * The themes with work in them, in working order: those with an open PR
 * first, so what is started gets finished, then by lowest issue number. An
 * issue two tracking issues list belongs to the older one. A follow-up of an
 * open batch PR (`Regression of #<PR>`) that no tracking issue lists joins
 * that PR's branch: a branch off the main branch would not hold the code it
 * is about.
 */
export function planThemes(
  config: HarnessConfig,
  backlog: Backlog,
  openPrs: OpenPullRequest[],
): Theme[] {
  const owner = trackingOwners(backlog.tracking);
  const heads = new Map(openPrs.map((pr) => [pr.number, pr.head]));
  const open = new Set(openPrs.map((pr) => pr.head));
  const branchOf = ({ number, followsPr }: Backlog["ready"][number]): string => {
    const tracking = owner.get(number);
    if (tracking !== undefined) return `${config.branchPrefix}/tracking-${tracking}`;
    const followed = heads.get(followsPr ?? 0) ?? "";
    return isBatchBranch(config, followed) ? followed : `${config.branchPrefix}/issue-${number}`;
  };
  const themes = new Map<string, Theme>();
  for (const issue of [...backlog.ready].sort((a, b) => a.number - b.number)) {
    const branch = branchOf(issue);
    const theme: Theme = themes.get(branch) ?? { branch, issues: [], resumed: open.has(branch) };
    const tracking = owner.get(issue.number);
    if (tracking !== undefined) theme.tracking = tracking;
    theme.issues.push(issue.number);
    themes.set(branch, theme);
  }
  return [...themes.values()].sort(
    (a, b) => Number(b.resumed) - Number(a.resumed) || a.issues[0] - b.issues[0],
  );
}

/**
 * The themes SANDCASTLE_SCOPE leaves: a scope that names issues (`only issue
 * #84`) keeps those and nothing else of their themes; a scope without issue
 * numbers is free text for the agent and keeps every theme.
 */
export function themesInScope(themes: Theme[], scope: string): Theme[] {
  const named = new Set(trackedIssues(scope));
  if (named.size === 0) return themes;
  return themes
    .map((theme) => ({ ...theme, issues: theme.issues.filter((issue) => named.has(issue)) }))
    .filter((theme) => theme.issues.length > 0);
}

/**
 * Why a pinned theme branch (the Dispatcher's `run --theme`) is not among the
 * themes: the theme its issue belongs to now, or undefined when its issues
 * left the ready list (closed, blocked), which is a plain empty backlog.
 */
export function movedTheme(
  config: HarnessConfig,
  pinned: string,
  themes: Theme[],
): string | undefined {
  const match = new RegExp(`^${escapeRegExp(config.branchPrefix)}/(issue|tracking)-(\\d+)$`).exec(
    pinned,
  );
  if (!match) return undefined;
  const number = Number(match[2]);
  if (match[1] === "issue") {
    const now = themes.find((theme) => theme.issues.includes(number));
    return now && now.branch !== pinned
      ? `issue #${number} now belongs to theme ${now.branch}`
      : undefined;
  }
  return undefined;
}

/** What the agent is told about its theme, in the prompt's `{{SCOPE}}`. */
export function themeNote(theme: Theme): string {
  const list = theme.issues.map((issue) => `#${issue}`).join(", ");
  const source =
    theme.tracking === undefined ? "" : ` It is defined by tracking issue #${theme.tracking}.`;
  return `This branch (\`${theme.branch}\`) and its PR carry one theme: ${list}.${source} Work on these issues only; every other issue belongs to another branch and PR.`;
}

// Which PRs a review phase reads: the ones the loop made in the batch, nobody
// else's. The batch branch's PR is always in. The agent sometimes opens a PR
// from a side branch of its own; a snapshot of the open PRs at supervisor
// start is compared with the open PRs at review time, and a PR that is new,
// or whose head moved, is in when the caller can tell it is the loop's.

export interface OpenPullRequest {
  number: number;
  head: string;
  headOid: string;
}

interface ListedPr {
  number: number;
  headRefName: string;
  headRefOid?: unknown;
}

/** An entry of `gh pr list` that is a PR from a branch of this repo. */
function isOwnOpenPr(pr: unknown): pr is ListedPr {
  const raw = (pr ?? {}) as Record<string, unknown>;
  return (
    typeof raw.number === "number" &&
    typeof raw.headRefName === "string" &&
    raw.isCrossRepository === false
  );
}

/**
 * Open PRs from branches of this repo into any base, from `gh pr list`;
 * undefined when gh fails or prints no JSON array. A PR from a fork is left
 * out before anything is compared by branch name: its head can be named like
 * a batch branch, and it is never the loop's.
 */
export function listOpenPullRequests(
  ghOutput: (args: string[]) => string,
): OpenPullRequest[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      ghOutput([
        "pr",
        "list",
        "--state",
        "open",
        "--limit",
        "100",
        "--json",
        "number,headRefName,headRefOid,isCrossRepository",
      ]),
    );
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  return parsed.filter(isOwnOpenPr).map((pr) => ({
    number: pr.number,
    head: pr.headRefName,
    headOid: String(pr.headRefOid ?? ""),
  }));
}

/**
 * PR numbers the review covers, ascending: the batch branch's PR, plus every
 * open PR that was not open at `before`, or whose head commit changed since,
 * and that `madeByLoop` confirms. Without a snapshot (gh failed at start) only
 * the batch branch's PR is in.
 */
export function reviewTargets(
  before: OpenPullRequest[] | undefined,
  now: OpenPullRequest[],
  batchBranch: string,
  madeByLoop: (pr: OpenPullRequest) => boolean,
): number[] {
  const earlier = new Map((before ?? []).map((pr) => [pr.number, pr.headOid]));
  const touched = (pr: OpenPullRequest): boolean =>
    before !== undefined && earlier.get(pr.number) !== pr.headOid;
  return now
    .filter((pr) => pr.head === batchBranch || (touched(pr) && madeByLoop(pr)))
    .map((pr) => pr.number)
    .sort((a, b) => a - b);
}

/** A review on GitHub, as far as skipping the next one needs it. */
interface PostedReview {
  login: string;
  commit: string;
  state: string;
  body: string;
}

const REVIEW_JQ =
  '.[] | {login: (.user.login // ""), commit: (.commit_id // ""), state, body: (.body // "")}';

/** A severity a fix round is for (prompt/review.md), anywhere in the review's text. */
const FIX_SEVERITY_RE = /\b(?:blocking|major)\b/i;

function lastReviewBy(gh: GhOutput, pr: number, reviewer: string[]): PostedReview | undefined {
  const lines = gh([
    "api",
    "--paginate",
    `repos/{owner}/{repo}/pulls/${pr}/reviews`,
    "--jq",
    REVIEW_JQ,
  ]);
  return lines
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as PostedReview)
    .filter((review) => review.state !== "PENDING" && reviewer.includes(review.login.toLowerCase()))
    .at(-1);
}

/**
 * Why the PR needs no review now: `reviewer` (the agent's login, in all its
 * forms, lowercased) already reviewed the commit that is its head. A draft
 * whose last review names a blocking or major finding gets another review:
 * its fix round never came (the run ended first), and only a review starts
 * one. Undefined when a review is due, or gh could not tell.
 */
export function reviewedAlready(
  gh: GhOutput,
  pr: OpenPullRequest,
  reviewer: string[],
): string | undefined {
  try {
    const last = lastReviewBy(gh, pr.number, reviewer);
    if (!last || pr.headOid === "" || last.commit !== pr.headOid) return undefined;
    if (FIX_SEVERITY_RE.test(last.body)) {
      const draft = gh(["pr", "view", String(pr.number), "--json", "isDraft", "--jq", ".isDraft"]);
      if (draft.trim() !== "false") return undefined;
    }
    return `PR #${pr.number} has no commit since ${pr.headOid.slice(0, 7)}, which was already reviewed`;
  } catch {
    return undefined;
  }
}

/**
 * The PRs of a review's fix request that get fix round `round + 1`, and the
 * rest. The first round takes every PR named; a later one only a PR with a
 * blocking finding or a red check left.
 */
export function fixRoundTargets(
  round: number,
  targets: number[],
  blocking: number[],
): { next: number[]; rest: number[] } {
  if (round === 0) return { next: targets, rest: [] };
  return {
    next: targets.filter((pr) => blocking.includes(pr)),
    rest: targets.filter((pr) => !blocking.includes(pr)),
  };
}

/**
 * Whether a PR from a side branch is the loop's own work: it carries the
 * agent label and every commit on it is one the loop's agent writes (the
 * commit prefix, or a merge of the main branch). The login alone does not
 * tell: other agents may work in the repo under the same GitHub App.
 */
export function isLoopPr(
  labels: string[],
  commitHeadlines: string[],
  agentLabel: string,
  commitPrefix: string,
): boolean {
  return (
    labels.includes(agentLabel) &&
    commitHeadlines.length > 0 &&
    commitHeadlines.every(
      (headline) => headline.startsWith(`${commitPrefix}:`) || headline.startsWith("Merge "),
    )
  );
}
