import type { Backlog, Theme } from "./batch.mts";

// The predecessor rule, in one place: which issues an issue waits for, and
// when such a predecessor still counts as open. Theme selection skips a
// theme none of whose issues is workable, so no draft batch PR opens for work
// the agent would refuse; the prompt (prompt/core.md, issue selection rule 1)
// states the same rule with the phrases below, filled in from here.
//
// A predecessor is an issue of this repo a dependency statement names:
// - a line of the issue's own body: `Depends on: #12`, `**Závisí na:** #12.`;
// - a line of a tracking issue that starts with the dependent issue:
//   `- #48 závisí na #44 a #47`;
// - a markdown table of a tracking issue with a dependency column
//   (`| # | Issue | Blocked by |`): the row's issue waits for the issues or
//   the row labels (`F1`, `A2`) that column names.
// `PR #28` and `owner/repo#12` are no predecessors: the first is a pull
// request, the second an issue of another repo the harness does not read.
// What the statements leave out, the agent may still find in a tracking
// issue's prose and refuse; the empty-batch safety net covers that.

/** Phrases that start a dependency statement, lowercase; matched case-insensitively. */
export const DEPENDENCY_PHRASES = [
  "depends on",
  "blocked by",
  "waits for",
  "závisí na",
  "čeká na",
] as const;

const PHRASE_RE = new RegExp(`(?:${DEPENDENCY_PHRASES.join("|")})`, "iu");

/** `#12` of this repo: not `other/repo#12`, `a#12`, `##12` or `PR #12`. */
const ISSUE_REF_RE = /(?<![\p{L}\p{N}_/#])(?<!\bPR\s?)(?<!\bpull request\s)#(\d+)\b/giu;

/** Issue numbers a piece of text names, in order, without repeats. */
function refs(text: string): number[] {
  return [...new Set([...text.matchAll(ISSUE_REF_RE)].map((m) => Number(m[1])))];
}

/** Markdown emphasis off, so `**Závisí na:**` reads as the phrase. */
const plain = (line: string): string => line.replace(/[*_`]/g, "");

const cellsOf = (line: string): string[] =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());

const isTableRow = (line: string): boolean => line.trim().startsWith("|");
const isSeparatorRow = (cells: string[]): boolean =>
  cells.every((cell) => /^:?-{1,}:?$/.test(cell));

/** A row label like `F1` or `A12`, the way tracking tables name their rows. */
const ROW_LABEL_RE = /^[\p{L}]{1,3}\d+$/u;

function addAll(map: Map<number, number[]>, issue: number, predecessors: number[]): void {
  const kept = predecessors.filter((p) => p !== issue);
  if (kept.length === 0) return;
  map.set(issue, [...new Set([...(map.get(issue) ?? []), ...kept])]);
}

/** The markdown tables in `lines`, each a list of rows of cells. */
function tablesOf(lines: string[]): string[][][] {
  const tables: string[][][] = [];
  let current: string[][] | undefined;
  for (const line of lines) {
    if (!isTableRow(line)) {
      current = undefined;
      continue;
    }
    if (!current) {
      current = [];
      tables.push(current);
    }
    current.push(cellsOf(plain(line)));
  }
  return tables;
}

/** A table row's issue (its first `#N` outside the dependency column) and that column's text. */
function tableRow(
  cells: string[],
  column: number,
): { issue?: number; label: string; cell: string } {
  const issue = cells.flatMap((cell, at) => (at === column ? [] : refs(cell)))[0];
  const first = cells[0] ?? "";
  return {
    issue,
    label: ROW_LABEL_RE.test(first) ? first.toUpperCase() : "",
    cell: cells[column] ?? "",
  };
}

/** Issues a dependency cell names: `#N` refs and row labels of the same table. */
function cellPredecessors(cell: string, labels: ReadonlyMap<string, number>): number[] {
  const named = cell
    .split(/[,;\s]+/)
    .map((token) => labels.get(token.toUpperCase()))
    .filter((n): n is number => n !== undefined);
  return [...refs(cell), ...named];
}

/** Dependencies of one table, when its header has a dependency column. */
function tableDependencies(table: string[][], out: Map<number, number[]>): void {
  const [header, ...rest] = table;
  const column = header.findIndex((cell) => PHRASE_RE.test(cell));
  if (column < 0) return;
  const rows = rest
    .filter((cells) => !isSeparatorRow(cells))
    .map((cells) => tableRow(cells, column))
    .filter(
      (row): row is { issue: number; label: string; cell: string } => row.issue !== undefined,
    );
  const labels = new Map(rows.filter((row) => row.label).map((row) => [row.label, row.issue]));
  for (const row of rows) addAll(out, row.issue, cellPredecessors(row.cell, labels));
}

/**
 * Issue -> its predecessors, from one issue body. `self` is the issue whose
 * body it is: its lines without a leading issue number are about it. A
 * tracking issue's body has no `self`: only lines that start with the
 * dependent issue (`#48 závisí na #44`) and dependency tables count.
 */
export function dependencyStatements(body: string, self?: number): Map<number, number[]> {
  const out = new Map<number, number[]>();
  const lines = body.split(/\r?\n/);
  for (const raw of lines) {
    if (isTableRow(raw)) continue;
    const line = plain(raw);
    const match = PHRASE_RE.exec(line);
    if (!match) continue;
    const subject = refs(line.slice(0, match.index))[0] ?? self;
    if (subject === undefined) continue;
    addAll(out, subject, refs(line.slice(match.index + match[0].length)));
  }
  for (const table of tablesOf(lines)) tableDependencies(table, out);
  return out;
}

/** Predecessors of every issue, from the ready issues' bodies and all tracking issues. */
export function predecessorMap(backlog: Backlog): Map<number, number[]> {
  const out = new Map<number, number[]>();
  for (const { number, predecessors } of backlog.ready)
    if (predecessors) addAll(out, number, predecessors);
  for (const { body } of backlog.tracking)
    for (const [issue, predecessors] of dependencyStatements(body))
      addAll(out, issue, predecessors);
  return out;
}

/** What the harness knows about other issues and PRs; undefined is "could not tell". */
export interface PredecessorFacts {
  /** True for an open issue, false for a closed one. */
  isOpen(issue: number): boolean | undefined;
  /** Open PRs whose closing keywords name the issue (GitHub's closingIssuesReferences). */
  openPrsClosing(issue: number): { number: number; head: string }[] | undefined;
}

/** Why an issue is not workable: its first predecessor that still counts as open. */
export interface Wait {
  issue: number;
  predecessor: number;
  /** The open PR that holds the closed predecessor's code; absent for an open predecessor. */
  pr?: number;
}

/**
 * The first predecessor of `issue` that counts as open for work on `branch`:
 * an open issue, or a closed one an open PR into another branch still closes
 * (its code waits for the merge, so it is on neither `branch` nor main).
 * A predecessor the harness cannot read counts as closed: the agent decides,
 * and an empty batch is closed by the safety net.
 */
export function waitOf(
  issue: number,
  branch: string,
  predecessors: ReadonlyMap<number, number[]>,
  facts: PredecessorFacts,
): Wait | undefined {
  for (const predecessor of predecessors.get(issue) ?? []) {
    const open = facts.isOpen(predecessor);
    if (open === true) return { issue, predecessor };
    if (open !== false) continue;
    const pr = (facts.openPrsClosing(predecessor) ?? []).find((p) => p.head !== branch);
    if (pr) return { issue, predecessor, pr: pr.number };
  }
  return undefined;
}

/**
 * waitOf for a decision that must not guess: "unknown" when no predecessor
 * is known to hold the issue back but the state of one could not be read (the
 * issue itself, or the PRs that may still carry a closed one's code).
 */
export function waitOrUnknown(
  issue: number,
  branch: string,
  predecessors: ReadonlyMap<number, number[]>,
  facts: PredecessorFacts,
): Wait | "unknown" | undefined {
  let unknown = false;
  for (const predecessor of predecessors.get(issue) ?? []) {
    const open = facts.isOpen(predecessor);
    if (open === true) return { issue, predecessor };
    const prs = open === false ? facts.openPrsClosing(predecessor) : undefined;
    if (!prs) {
      unknown = true;
      continue;
    }
    const pr = prs.find((p) => p.head !== branch);
    if (pr) return { issue, predecessor, pr: pr.number };
  }
  return unknown ? "unknown" : undefined;
}

export interface ThemeChoice {
  workable: Theme[];
  /** Themes none of whose issues is workable, with the wait of each issue. */
  skipped: { theme: Theme; waits: Wait[] }[];
}

/** Splits themes into those with a workable issue and those that only wait. */
export function workableThemes(
  themes: Theme[],
  predecessors: ReadonlyMap<number, number[]>,
  facts: PredecessorFacts,
): ThemeChoice {
  const choice: ThemeChoice = { workable: [], skipped: [] };
  for (const theme of themes) {
    const waits: Wait[] = [];
    let workable = false;
    for (const issue of theme.issues) {
      const wait = waitOf(issue, theme.branch, predecessors, facts);
      if (!wait) {
        workable = true;
        break;
      }
      waits.push(wait);
    }
    if (workable) choice.workable.push(theme);
    else choice.skipped.push({ theme, waits });
  }
  return choice;
}

/** `#414 waits for #413 (closed, its PR #419 is not merged)`. */
export function describeWait(wait: Wait): string {
  const state = wait.pr === undefined ? "open" : `closed, its PR #${wait.pr} is not merged`;
  return `#${wait.issue} waits for #${wait.predecessor} (${state})`;
}

/** One log line for a skipped theme. */
export function describeSkip(skip: { theme: Theme; waits: Wait[] }): string {
  return `Skipping theme ${skip.theme.branch}: ${skip.waits.map(describeWait).join("; ")}. Its issues stay ready for a later start.`;
}

/** Open PRs with the issues their closing keywords name, from gh; undefined when gh fails. */
export function listClosingReferences(
  ghOutput: (args: string[]) => string,
): { number: number; head: string; closes: number[] }[] | undefined {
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
        "number,headRefName,closingIssuesReferences,isCrossRepository",
      ]),
    );
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  // A PR from a fork is anyone's: its closing keywords must not hold a theme back.
  return parsed
    .filter((pr) => pr?.isCrossRepository === false)
    .filter((pr) => typeof pr?.number === "number" && typeof pr?.headRefName === "string")
    .map((pr) => ({
      number: pr.number as number,
      head: pr.headRefName as string,
      closes: (Array.isArray(pr.closingIssuesReferences) ? pr.closingIssuesReferences : [])
        .map((ref: { number?: unknown }) => Number(ref?.number))
        .filter(Number.isInteger),
    }));
}

/**
 * PredecessorFacts from gh, read once per theme choice: the ready issues are
 * open; any other issue's state comes from `gh issue view` (no issue text),
 * cached; the open PRs and the issues they close from one `gh pr list`.
 */
export function ghPredecessorFacts(
  ghOutput: (args: string[]) => string,
  ready: Backlog["ready"],
): PredecessorFacts {
  const readySet = new Set(ready.map((issue) => issue.number));
  const states = new Map<number, boolean | undefined>();
  let closing: ReturnType<typeof listClosingReferences> | null = null;
  return {
    isOpen(issue) {
      if (readySet.has(issue)) return true;
      if (!states.has(issue)) {
        let state: boolean | undefined;
        try {
          const out = ghOutput([
            "issue",
            "view",
            String(issue),
            "--json",
            "state",
            "--jq",
            ".state",
          ]);
          state = out.trim() === "OPEN" ? true : out.trim() === "CLOSED" ? false : undefined;
        } catch {
          state = undefined;
        }
        states.set(issue, state);
      }
      return states.get(issue);
    },
    openPrsClosing(issue) {
      if (closing === null) closing = listClosingReferences(ghOutput);
      return closing?.filter((pr) => pr.closes.includes(issue));
    },
  };
}
