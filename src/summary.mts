// Batch summary: one notify message at the end of a loop, readable on the
// phone, so nobody has to poll the loop state. What merged into main while
// the loop ran, and what waits and on what: PRs labelled needs-human (with
// the reason the harness gave), PRs the fix rounds left to the merge pass,
// failed checks, fix rounds whose outcome no review confirmed, and the loop's
// own PRs that only wait for the merge. Every gh failure degrades to "unknown" in the message; the
// summary never throws.

/** Runs gh on the host and returns its stdout, also when gh exits non-zero; undefined when there is none. */
export type GhRead = (args: string[]) => string | undefined;

export interface SummaryInput {
  gh: GhRead;
  mainBranch: string;
  branch: string;
  /** Loop start: PRs merged at or after it count as merged by this batch's time. */
  since: Date;
  labels: { agent: string; needsHuman: string };
  /** Lowercased logins whose PR comments may carry the needs-human reason. */
  trusted: string[];
  /** PR number -> reason, for PRs the harness left to the merge pass in this process. */
  handedToMerge: ReadonlyMap<number, string>;
  /** PR number -> description of a fix round no review has confirmed yet. */
  openFixRounds: ReadonlyMap<number, string>;
}

export interface SummaryPr {
  number: number;
  title: string;
}

export interface WaitingPr extends SummaryPr {
  /** What the PR waits on, one short clause each. */
  reasons: string[];
}

export interface BatchSummary {
  /** Undefined when gh could not list them. */
  merged: SummaryPr[] | undefined;
  waiting: WaitingPr[] | undefined;
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** GitHub search wants seconds precision: 2026-09-26T08:00:00Z. */
function searchTime(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * The reason in the harness's own needs-human comment (`<reason>; labelled
 * \`needs-human\`, ...`, written by earlier harness versions), newest first,
 * from trusted authors only: the text ends up on a phone, and anyone can
 * comment on a public repo's PR.
 */
function needsHumanReason(
  gh: GhRead,
  pr: number,
  label: string,
  trusted: string[],
): string | undefined {
  const parsed = parseJson(gh(["pr", "view", String(pr), "--json", "comments"])) as
    | { comments?: unknown }
    | undefined;
  if (!Array.isArray(parsed?.comments)) return undefined;
  const marker = `; labelled \`${label}\``;
  for (const comment of [...parsed.comments].reverse()) {
    const login = String(comment?.author?.login ?? "").toLowerCase();
    const body = String(comment?.body ?? "");
    if (!trusted.includes(login)) continue;
    const at = body.indexOf(marker);
    if (at > 0) return body.slice(0, at).split("\n")[0];
  }
  return undefined;
}

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);

/**
 * Names of the PR's checks that failed; undefined when they cannot be read.
 * `gh pr checks` reads the status rollup, which a fine-grained PAT cannot
 * (GitHub offers it no Checks permission), and exits non-zero both on a
 * failed check and on a PR without checks; its JSON is the answer when there
 * is one. Otherwise the GitHub Actions runs of the PR's head commit answer,
 * the newest run of each workflow, readable with Actions: read.
 */
function failedChecks(gh: GhRead, pr: number, headOid: string | undefined): string[] | undefined {
  const checks = parseJson(gh(["pr", "checks", String(pr), "--json", "name,bucket"]));
  if (Array.isArray(checks))
    return checks
      .filter((check) => check?.bucket === "fail")
      .map((check) => String(check?.name ?? "?"));
  if (!headOid || !/^[0-9a-f]{7,64}$/.test(headOid)) return undefined;
  const runs = (
    parseJson(gh(["api", `repos/{owner}/{repo}/actions/runs?head_sha=${headOid}&per_page=100`])) as
      | { workflow_runs?: unknown }
      | undefined
  )?.workflow_runs;
  if (!Array.isArray(runs)) return undefined;
  const newest = new Map<unknown, { name?: unknown; conclusion?: unknown; run_number?: unknown }>();
  for (const run of runs) {
    const seen = newest.get(run?.workflow_id);
    if (!seen || Number(run?.run_number) > Number(seen.run_number))
      newest.set(run?.workflow_id, run);
  }
  return [...newest.values()]
    .filter((run) => FAILED_CONCLUSIONS.has(String(run.conclusion)))
    .map((run) => String(run.name ?? "?"));
}

/**
 * A human hands a PR back by labelling it needs-human, so the label has to
 * exist before the harness first needed it. `gh label create` refuses a
 * label that exists and leaves it as it is; gh failing leaves it alone too.
 */
function ensureLabel(gh: GhRead, label: string): void {
  gh([
    "label",
    "create",
    label,
    "--color",
    "D93F0B",
    "--description",
    "Waits for a human: review findings the agent's fix rounds did not clear, or a question.",
  ]);
}

function mergedSince(input: SummaryInput): SummaryPr[] | undefined {
  const raw = parseJson(
    input.gh([
      "pr",
      "list",
      "--state",
      "merged",
      "--base",
      input.mainBranch,
      "--search",
      `merged:>=${searchTime(input.since)}`,
      "--limit",
      "100",
      "--json",
      "number,title",
    ]),
  );
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((pr) => typeof pr?.number === "number")
    .map((pr) => ({ number: pr.number as number, title: String(pr.title ?? "") }))
    .sort((a, b) => a.number - b.number);
}

interface OpenPr {
  number: number;
  title?: unknown;
  headRefName?: unknown;
  headRefOid?: string;
  labels?: unknown;
  isCrossRepository?: unknown;
}

/** What one open PR waits on; empty when it is not the loop's business or waits on nothing. */
function waitingReasons(input: SummaryInput, pr: OpenPr): string[] {
  const { gh, labels } = input;
  const names: string[] = Array.isArray(pr.labels)
    ? pr.labels.map((label: { name?: unknown }) => String(label?.name ?? ""))
    : [];
  const needsHuman = names.includes(labels.needsHuman);
  const fixRound = input.openFixRounds.get(pr.number);
  const handed = input.handedToMerge.get(pr.number);
  // Only the loop's PRs: its label, its branch, or a fix round it ran. A fork
  // can name its branch like the loop's, so the branch counts only in this repo.
  const ownBranch = pr.headRefName === input.branch && pr.isCrossRepository === false;
  const own = names.includes(labels.agent) || ownBranch;
  if (!needsHuman && !own && fixRound === undefined && handed === undefined) return [];
  const reasons: string[] = [];
  if (needsHuman) {
    const why = handed ?? needsHumanReason(gh, pr.number, labels.needsHuman, input.trusted);
    reasons.push(why ? `${labels.needsHuman}: ${why}` : labels.needsHuman);
  } else if (handed !== undefined) reasons.push(`left to the merge pass: ${handed}`);
  const failed = failedChecks(gh, pr.number, pr.headRefOid);
  if (failed === undefined) reasons.push("checks: unknown");
  else if (failed.length > 0) reasons.push(`failed checks: ${failed.join(", ")}`);
  if (fixRound !== undefined && !needsHuman) reasons.push(fixRound);
  // The loop's PR with nothing else open waits for the merge, which is a
  // human's step too.
  if (reasons.length === 0) reasons.push("awaiting merge");
  return reasons;
}

export function collectBatchSummary(input: SummaryInput): BatchSummary {
  ensureLabel(input.gh, input.labels.needsHuman);
  const merged = mergedSince(input);
  const openRaw = parseJson(
    input.gh([
      "pr",
      "list",
      "--state",
      "open",
      "--limit",
      "100",
      "--json",
      "number,title,headRefName,headRefOid,labels,isCrossRepository",
    ]),
  );
  if (!Array.isArray(openRaw)) return { merged, waiting: undefined };
  const waiting: WaitingPr[] = [];
  for (const pr of openRaw) {
    if (typeof pr?.number !== "number") continue;
    const reasons = waitingReasons(input, pr);
    if (reasons.length > 0)
      waiting.push({ number: pr.number, title: String(pr.title ?? ""), reasons });
  }
  waiting.sort((a, b) => a.number - b.number);
  return { merged, waiting };
}

/** `outcome` is the loop's end in a few words, e.g. "complete, backlog empty". */
export function formatBatchSummary(branch: string, outcome: string, summary: BatchSummary): string {
  const lines = [`Batch ${branch}: ${outcome}.`];
  if (summary.merged === undefined) lines.push("Merged: unknown (gh failed).");
  else if (summary.merged.length === 0) lines.push("Merged: nothing.");
  else {
    lines.push(`Merged (${summary.merged.length}):`);
    for (const pr of summary.merged) lines.push(`- #${pr.number} ${pr.title}`);
  }
  if (summary.waiting === undefined) lines.push("Waiting for you: unknown (gh failed).");
  else if (summary.waiting.length === 0) lines.push("Waiting for you: nothing.");
  else {
    lines.push(`Waiting for you (${summary.waiting.length}):`);
    for (const pr of summary.waiting)
      lines.push(`- #${pr.number} ${pr.title}: ${pr.reasons.join("; ")}`);
  }
  return lines.join("\n");
}
