import { execFileSync } from "node:child_process";
import { ghAuthorLookup, resolveTrustedAuthors } from "../authors.mts";
import {
  listOpenPullRequests,
  planThemes,
  type ReadyIssueDetail,
  readBacklogDetails,
  type Theme,
} from "../batch.mts";
import type { HarnessConfig } from "../config.mts";
import {
  describeWait,
  listClosingReferences,
  type PredecessorFacts,
  predecessorMap,
  type Wait,
  workableThemes,
} from "../predecessors.mts";
import { sharesStack } from "../start-update.mts";
import { CommandError, DISPATCHER_COMMANDS_SINCE, SCHEMA } from "./json.mts";
import type { ActiveThemes } from "./run.mts";

// `themes --json`: what the repo has for a run to work on, for the
// Dispatcher. It reads GitHub and nothing else: no agent, no ordering model,
// no clone, no lock, no file written. The themes are the ones a run would
// find (planThemes, the predecessor rule), in the order of the rules alone:
// a theme with an open PR first, then by lowest issue number. The Dispatcher
// orders them itself.
//
// gh calls: the caller's own login, the ready issues, the tracking issues and
// the open PRs (four), plus one for the states of all predecessors outside
// the ready list when there are any, plus the lookups of the default trusted
// authors (visibility, then the access list or the owner) in a repo that does
// not set `trustedAuthors`.

export interface ThemeEntry {
  branch: string;
  issues: ReadyIssueDetail[];
  /** Branches of the other themes that hold a predecessor of one of this theme's issues. */
  dependsOn: string[];
  openPr: number | null;
  /** False when every issue of the theme waits for a predecessor, or the state of a predecessor is not known. */
  workable: boolean;
  /** What a theme that is not workable waits for. */
  wait: string | null;
  /** The run that works the theme now: its id, `r0` when a loop without a run id is alive in the clone, or null. */
  activeRun: string | null;
  /** Predecessors named by `Depends on:` that GitHub says do not exist: no dependency, the theme does not wait for them. */
  missingPredecessors: number[];
}

export interface ThemesReply {
  schema: 1;
  harness: string;
  /** The first harness version with these commands: `run` is called only when `harness` is not lower. */
  minHarness: string;
  perRunDatabase: boolean;
  /** True when only one run of the repo may go on at a time: its host hooks bring up one stack for all runs. */
  sharedStack: boolean;
  /** True when something could not be read and themes are held back for it; an empty or short list is then not the whole answer. */
  incomplete: boolean;
  themes: ThemeEntry[];
}

type Gh = (args: string[]) => string;

/** The `wait` of a theme one of whose predecessors GitHub said nothing of. */
const UNKNOWN_WAIT = "predecessor state unknown";

const GH_TIMEOUT_MS = 60_000;

/** gh in `cwd`. A failed call throws with what gh printed (`stdout`): a GraphQL answer can be partial. */
export function ghCli(cwd: string): Gh {
  return (args) =>
    execFileSync("gh", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GH_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
    }).trim();
}

const unreadable = (what: string): CommandError =>
  new CommandError("github-unreadable", `${what} could not be read from GitHub (gh).`, {
    retryable: true,
  });

interface IssueStates {
  /** OPEN (true) and CLOSED (false); an issue gh says nothing of is left out. */
  open: Map<number, boolean>;
  /** Numbers GitHub says name nothing (NOT_FOUND). */
  missing: Set<number>;
}

type GraphqlAnswer = {
  data?: { repository?: Record<string, { state?: unknown } | null> };
  errors?: { type?: unknown; path?: unknown }[];
};

/** The issues of a GraphQL answer GitHub says do not exist. */
function notFound(answer: GraphqlAnswer): Set<number> {
  const missing = new Set<number>();
  for (const error of answer.errors ?? []) {
    const key = Array.isArray(error.path) ? error.path.at(-1) : undefined;
    const issue = typeof key === "string" ? /^i(\d+)$/.exec(key)?.[1] : undefined;
    if (error.type === "NOT_FOUND" && issue !== undefined) missing.add(Number(issue));
  }
  return missing;
}

/** The states of the issues, from one GraphQL call. */
function issueStates(gh: Gh, issues: number[]): IssueStates {
  const states = new Map<number, boolean>();
  const none: IssueStates = { open: states, missing: new Set() };
  if (issues.length === 0) return none;
  const fields = issues
    .map(
      (issue) =>
        `i${issue}: issueOrPullRequest(number: ${issue}) { ... on Issue { state } ... on PullRequest { state } }`,
    )
    .join(" ");
  let out: string;
  try {
    out = gh([
      "api",
      "graphql",
      "-F",
      "owner={owner}",
      "-F",
      "name={repo}",
      "-f",
      `query=query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`,
    ]);
  } catch (e) {
    // gh fails the call when one number names nothing, and still prints the rest.
    out = String((e as { stdout?: unknown }).stdout ?? "");
  }
  let answer: GraphqlAnswer;
  try {
    answer = JSON.parse(out) as GraphqlAnswer;
  } catch {
    return none;
  }
  const found = answer.data?.repository ?? {};
  for (const issue of issues) {
    const state = found[`i${issue}`]?.state;
    if (state === "OPEN") states.set(issue, true);
    else if (state === "CLOSED") states.set(issue, false);
  }
  const missing = notFound(answer);
  return { open: states, missing: new Set(issues.filter((issue) => missing.has(issue))) };
}

/** Throws CommandError `github-unreadable` (exit 75) when the issues or PRs cannot be read. */
export function readThemes(
  config: HarnessConfig,
  gh: Gh,
  harness: string,
  active: ActiveThemes = { byTheme: new Map(), loop: false },
): ThemesReply {
  const lookup = (args: string[]): string | undefined => {
    try {
      return gh(args).trim() || undefined;
    } catch {
      return undefined;
    }
  };
  const authors = resolveTrustedAuthors(config.trustedAuthors, ghAuthorLookup(lookup));
  const trusted = authors.logins;
  if (trusted.length === 0) throw unreadable("The trusted issue authors");
  const read = readBacklogDetails(gh, config.labels, trusted);
  if (!read) throw unreadable("The issues");
  const { backlog, details } = read;

  // One listing serves both readers: the open PRs and the issues they close.
  let listed: string;
  try {
    listed = gh([
      "pr",
      "list",
      "--state",
      "open",
      "--limit",
      "100",
      "--json",
      "number,headRefName,headRefOid,isCrossRepository,closingIssuesReferences",
    ]);
  } catch {
    throw unreadable("The open PRs");
  }
  const prs = listOpenPullRequests(() => listed);
  const closing = listClosingReferences(() => listed);
  if (!prs || !closing) throw unreadable("The open PRs");

  const themes = planThemes(config, backlog, prs);
  const predecessors = predecessorMap(backlog);
  const ready = new Set(backlog.ready.map((issue) => issue.number));
  const inThemes = themes.flatMap((theme) => theme.issues);
  const outside = [...new Set(inThemes.flatMap((issue) => predecessors.get(issue) ?? []))].filter(
    (issue) => !ready.has(issue),
  );
  const { open: states, missing } = issueStates(
    gh,
    outside.sort((a, b) => a - b),
  );
  const facts: PredecessorFacts = {
    // An issue that does not exist is no dependency.
    isOpen: (issue) => (ready.has(issue) ? true : missing.has(issue) ? false : states.get(issue)),
    openPrsClosing: (issue) => closing.filter((pr) => pr.closes.includes(issue)),
  };
  // A predecessor whose state GitHub did not give: unknown never reads as fine.
  const unknown = new Set(outside.filter((issue) => !states.has(issue) && !missing.has(issue)));
  const choice = workableThemes(themes, predecessors, facts);
  const waits = new Map(choice.skipped.map((skip) => [skip.theme.branch, skip.waits]));
  const branchOf = new Map(
    themes.flatMap((theme) => theme.issues.map((issue) => [issue, theme.branch] as const)),
  );
  const detailOf = new Map(details.map((detail) => [detail.number, detail]));

  return {
    schema: SCHEMA,
    harness,
    minHarness: DISPATCHER_COMMANDS_SINCE,
    perRunDatabase: config.perRunDatabase,
    sharedStack: sharesStack(config),
    // Trusted authors that fell back to the owner leave out the issues of everyone else.
    incomplete: unknown.size > 0 || authors.warning !== undefined,
    themes: themes.map((theme) =>
      themeEntry(theme, { predecessors, unknown, missing, waits, branchOf, detailOf, prs, active }),
    ),
  };
}

/** What readThemes knows of all themes, for the entry of one. */
interface ThemeFacts {
  predecessors: Map<number, number[]>;
  unknown: Set<number>;
  missing: Set<number>;
  waits: Map<string, Wait[]>;
  branchOf: Map<number, string>;
  detailOf: Map<number, ReadyIssueDetail>;
  prs: { number: number; head: string }[];
  active: ActiveThemes;
}

function themeEntry(theme: Theme, facts: ThemeFacts): ThemeEntry {
  const wait = waitsOf(theme, facts);
  return {
    branch: theme.branch,
    issues: theme.issues
      .map((issue) => facts.detailOf.get(issue))
      .filter((detail): detail is ReadyIssueDetail => detail !== undefined),
    dependsOn: dependsOn(theme, facts),
    openPr: facts.prs.find((pr) => pr.head === theme.branch)?.number ?? null,
    workable: wait.length === 0,
    wait: wait.length === 0 ? null : wait.join("; "),
    activeRun: activeRunOf(theme.branch, facts.active),
    missingPredecessors: missingOf(theme, facts),
  };
}

/** What the theme waits for: its open predecessors, and any predecessor whose state is not known. */
function waitsOf(theme: Theme, facts: ThemeFacts): string[] {
  const waiting = (facts.waits.get(theme.branch) ?? []).map(describeWait);
  const unread = theme.issues.some((issue) =>
    (facts.predecessors.get(issue) ?? []).some((predecessor) => facts.unknown.has(predecessor)),
  );
  return unread ? [...waiting, UNKNOWN_WAIT] : waiting;
}

/** The branches of the other themes that hold a predecessor of one of the theme's issues. */
function dependsOn(theme: Theme, facts: ThemeFacts): string[] {
  const branches = theme.issues
    .flatMap((issue) => facts.predecessors.get(issue) ?? [])
    .map((issue) => facts.branchOf.get(issue))
    .filter((branch): branch is string => branch !== undefined && branch !== theme.branch);
  return [...new Set(branches)];
}

function missingOf(theme: Theme, facts: ThemeFacts): number[] {
  const named = theme.issues.flatMap((issue) => facts.predecessors.get(issue) ?? []);
  return [...new Set(named.filter((issue) => facts.missing.has(issue)))].sort((a, b) => a - b);
}

function activeRunOf(branch: string, active: ActiveThemes): string | null {
  const run = active.byTheme.get(branch);
  if (run !== undefined) return run;
  return active.loop ? "r0" : null;
}

/** `themes` without `--json`: one line a theme. */
export function themeLines(reply: ThemesReply): string[] {
  if (reply.themes.length === 0) return ["No theme: no ready issue."];
  return reply.themes.map((theme) => {
    const issues = theme.issues.map((issue) => `#${issue.number}`).join(" ");
    const pr = theme.openPr === null ? "" : `, PR #${theme.openPr}`;
    const run = theme.activeRun === null ? "" : `, run ${theme.activeRun}`;
    const wait = theme.wait === null ? "" : `, waits: ${theme.wait}`;
    return `${theme.branch}: ${issues}${pr}${run}${wait}`;
  });
}
