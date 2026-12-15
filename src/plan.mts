import type { Backlog, Theme } from "./batch.mts";

// The batch plan: in which order the workable themes are taken. It is made
// again before every theme, from the backlog as it is then, so a label set or
// an issue filed while a theme runs decides the theme after it; the running
// theme is never interrupted.
//
// Hard conditions, enforced here whatever a model proposes:
// - dependencies: a theme with an issue that waits for an issue of another
//   planned theme comes after that theme;
// - the priority label: a theme with a priority issue comes before every theme
//   without one, and so does a theme one of its issues waits for.
// Then a theme with an open PR (what is started gets finished), then the
// order a model proposed from the issue texts (supervisor.mts asks for one
// only when the conditions leave a choice), then the theme that unblocks the
// most ready issues, then the oldest issue.

/** The order a model proposed: issue numbers, most urgent first, and why. */
export interface PlanProposal {
  order: number[];
  reason: string;
}

export interface PlannedTheme {
  theme: Theme;
  /** What put the theme where it is: `priority`, `open PR`, `model`, `unblocks 2`, `age`. */
  why: string;
}

export interface BatchPlan {
  themes: PlannedTheme[];
  /** Why the order is what it is: the model's reason, or the rules. */
  reason: string;
}

export const RULES_REASON =
  "rules only: dependencies, priority label, open PR, unblocked issues, age";

interface Ranked {
  theme: Theme;
  /** Themes of this plan one of the theme's issues waits for. */
  after: Set<Theme>;
  ownPriority: boolean;
  priority: boolean;
  modelRank: number;
  unblocks: number;
}

/** The other themes `theme` waits for: those that hold a predecessor of one of its issues. */
function themesBefore(
  theme: Theme,
  themeOf: ReadonlyMap<number, Theme>,
  predecessors: ReadonlyMap<number, number[]>,
): Set<Theme> {
  const waitsFor = theme.issues.flatMap((issue) => predecessors.get(issue) ?? []);
  const others = waitsFor.map((issue) => themeOf.get(issue)).filter((other) => other !== theme);
  return new Set(others.filter((other): other is Theme => other !== undefined));
}

/** Ready issues outside `theme` that wait, directly or through others, for one of its issues. */
function unblockedBy(
  theme: Theme,
  ready: ReadonlySet<number>,
  dependents: ReadonlyMap<number, number[]>,
): number {
  const own = new Set(theme.issues);
  const seen = new Set<number>();
  const queue = [...theme.issues];
  for (let issue = queue.shift(); issue !== undefined; issue = queue.shift()) {
    for (const dependent of dependents.get(issue) ?? []) {
      if (seen.has(dependent) || own.has(dependent) || !ready.has(dependent)) continue;
      seen.add(dependent);
      queue.push(dependent);
    }
  }
  return seen.size;
}

function rank(
  themes: Theme[],
  backlog: Backlog,
  predecessors: ReadonlyMap<number, number[]>,
  proposal: PlanProposal | undefined,
): Ranked[] {
  const themeOf = new Map<number, Theme>();
  for (const theme of themes) for (const issue of theme.issues) themeOf.set(issue, theme);
  const ready = new Set(backlog.ready.map((issue) => issue.number));
  const priority = new Set(backlog.ready.filter((i) => i.priority).map((i) => i.number));
  const dependents = new Map<number, number[]>();
  for (const [issue, waitsFor] of predecessors)
    for (const predecessor of waitsFor)
      dependents.set(predecessor, [...(dependents.get(predecessor) ?? []), issue]);
  const position = new Map((proposal?.order ?? []).map((issue, at) => [issue, at]));
  const ranked = themes.map((theme): Ranked => {
    const after = themesBefore(theme, themeOf, predecessors);
    const ownPriority = theme.issues.some((issue) => priority.has(issue));
    return {
      theme,
      after,
      ownPriority,
      priority: ownPriority,
      modelRank: Math.min(...theme.issues.map((issue) => position.get(issue) ?? Infinity)),
      unblocks: unblockedBy(theme, ready, dependents),
    };
  });
  // What a priority theme waits for is as urgent as the theme itself.
  const byTheme = new Map(ranked.map((entry) => [entry.theme, entry]));
  const queue = ranked.filter((entry) => entry.priority);
  for (let entry = queue.shift(); entry !== undefined; entry = queue.shift()) {
    for (const theme of entry.after) {
      const needed = byTheme.get(theme);
      if (!needed || needed.priority) continue;
      needed.priority = true;
      queue.push(needed);
    }
  }
  return ranked;
}

function compare(a: Ranked, b: Ranked): number {
  return (
    Number(b.priority) - Number(a.priority) ||
    Number(b.theme.resumed) - Number(a.theme.resumed) ||
    // Infinity - Infinity is NaN, which `||` passes over like a tie.
    (a.modelRank === b.modelRank ? 0 : a.modelRank - b.modelRank) ||
    b.unblocks - a.unblocks ||
    a.theme.issues[0] - b.theme.issues[0]
  );
}

function whyOf(entry: Ranked): string {
  if (entry.ownPriority) return "priority";
  if (entry.priority) return "unblocks priority";
  if (entry.theme.resumed) return "open PR";
  if (entry.modelRank !== Infinity) return "model";
  return entry.unblocks > 0 ? `unblocks ${entry.unblocks}` : "age";
}

/** `sorted` with every theme after the themes it waits for; a cycle keeps the sorted order. */
function dependenciesFirst(sorted: Ranked[]): Ranked[] {
  const placed = new Set<Theme>();
  const out: Ranked[] = [];
  const left = [...sorted];
  while (left.length > 0) {
    const pending = new Set(left.map((entry) => entry.theme));
    const free = left.findIndex((entry) =>
      [...entry.after].every((theme) => placed.has(theme) || !pending.has(theme)),
    );
    const [next] = left.splice(Math.max(free, 0), 1);
    placed.add(next.theme);
    out.push(next);
  }
  return out;
}

/**
 * The workable `themes` in the order they are taken. `proposal` is a model's
 * order of their issues; it decides only among themes the hard conditions
 * leave equal.
 */
export function planBatch(
  themes: Theme[],
  backlog: Backlog,
  predecessors: ReadonlyMap<number, number[]>,
  proposal?: PlanProposal,
): BatchPlan {
  const ordered = dependenciesFirst(rank(themes, backlog, predecessors, proposal).sort(compare));
  return {
    themes: ordered.map((entry) => ({ theme: entry.theme, why: whyOf(entry) })),
    reason:
      proposal && ordered.some((entry) => whyOf(entry) === "model")
        ? proposal.reason
        : RULES_REASON,
  };
}

/**
 * The themes a proposal would decide between for the first place: those the
 * hard conditions and the open PRs leave equal at the top. One or none means
 * the next theme is settled without asking a model.
 */
export function openChoice(
  themes: Theme[],
  backlog: Backlog,
  predecessors: ReadonlyMap<number, number[]>,
): Theme[] {
  const ranked = rank(themes, backlog, predecessors, undefined);
  const pending = new Set(themes);
  const free = ranked.filter((entry) => [...entry.after].every((theme) => !pending.has(theme)));
  const pool = free.length > 0 ? free : ranked;
  const best = [...pool].sort(compare)[0];
  if (!best) return [];
  return pool
    .filter((e) => e.priority === best.priority && e.theme.resumed === best.theme.resumed)
    .map((e) => e.theme);
}

/** What a proposal was made from: each issue's stamp and priority, and the tracking issues'. */
export interface PlanInputs {
  issues: Map<number, string>;
  tracking: string;
}

export function planInputs(themes: Theme[], backlog: Backlog): PlanInputs {
  const wanted = new Set(themes.flatMap((theme) => theme.issues));
  return {
    issues: new Map(
      backlog.ready
        .filter((issue) => wanted.has(issue.number))
        .map((issue) => [issue.number, `${issue.stamp ?? ""}|${issue.priority ? 1 : 0}`]),
    ),
    tracking: backlog.tracking
      .map((issue) => `${issue.number}:${issue.stamp ?? issue.body.length}`)
      .sort()
      .join(","),
  };
}

/** A proposal made from `made` still holds for `now`: no new issue, none changed. */
export function proposalHolds(made: PlanInputs, now: PlanInputs): boolean {
  if (made.tracking !== now.tracking) return false;
  for (const [issue, stamp] of now.issues) if (made.issues.get(issue) !== stamp) return false;
  return true;
}

const MAX_LISTED_THEMES = 12;

/** `1. backlog/issue-586 (#586; priority) 2. backlog/issue-4 (#4; age)`, for the log and the webhook. */
export function formatPlan(plan: BatchPlan): string {
  const listed = plan.themes.slice(0, MAX_LISTED_THEMES).map(({ theme, why }, at) => {
    const issues = theme.issues.map((issue) => `#${issue}`).join(", ");
    return `${at + 1}. ${theme.branch} (${issues}; ${why})`;
  });
  const more = plan.themes.length - listed.length;
  return more > 0 ? `${listed.join(" ")} and ${more} more` : listed.join(" ");
}
