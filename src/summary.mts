// Batch summary: one notify message at the end of a loop, readable on the
// phone, so nobody has to poll the loop state. What merged into main while
// the loop ran, and what waits for a human and on what: PRs labelled
// needs-human (with the reason the harness gave), red required checks, and
// fix rounds whose outcome no review confirmed. Every gh failure degrades to
// "unknown" in the message; the summary never throws.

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
  /** PR number -> reason, for PRs the harness labelled needs-human in this process. */
  handedToHuman: ReadonlyMap<number, string>;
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
 * \`needs-human\`, ...`), newest first, from trusted authors only: the text
 * ends up on a phone, and anyone can comment on a public repo's PR.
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

/** Names of the PR's required checks that failed; `gh pr checks` exits non-zero then, hence GhRead. */
function redRequiredChecks(gh: GhRead, pr: number): string[] {
  const parsed = parseJson(gh(["pr", "checks", String(pr), "--required", "--json", "name,bucket"]));
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((check) => check?.bucket === "fail")
    .map((check) => String(check?.name ?? "?"));
}

/**
 * A human hands a PR back by labelling it needs-human, so the label has to
 * exist before the harness first needed it. gh failing leaves it alone.
 */
function ensureLabel(gh: GhRead, label: string): void {
  const existing = parseJson(
    gh(["label", "list", "--search", label, "--limit", "100", "--json", "name"]),
  );
  if (!Array.isArray(existing) || existing.some((entry) => entry?.name === label)) return;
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

export function collectBatchSummary(input: SummaryInput): BatchSummary {
  const { gh, labels } = input;
  ensureLabel(gh, labels.needsHuman);
  const mergedRaw = parseJson(
    gh([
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
  const merged = Array.isArray(mergedRaw)
    ? mergedRaw
        .filter((pr) => typeof pr?.number === "number")
        .map((pr) => ({ number: pr.number as number, title: String(pr.title ?? "") }))
        .sort((a, b) => a.number - b.number)
    : undefined;

  const openRaw = parseJson(
    gh([
      "pr",
      "list",
      "--state",
      "open",
      "--limit",
      "100",
      "--json",
      "number,title,headRefName,labels",
    ]),
  );
  if (!Array.isArray(openRaw)) return { merged, waiting: undefined };
  const waiting: WaitingPr[] = [];
  for (const pr of openRaw) {
    if (typeof pr?.number !== "number") continue;
    const names: string[] = Array.isArray(pr.labels)
      ? pr.labels.map((label: { name?: unknown }) => String(label?.name ?? ""))
      : [];
    const needsHuman = names.includes(labels.needsHuman);
    const fixRound = input.openFixRounds.get(pr.number);
    // Only the loop's PRs: its label, its branch, or a fix round it ran.
    if (
      !needsHuman &&
      !names.includes(labels.agent) &&
      pr.headRefName !== input.branch &&
      fixRound === undefined
    )
      continue;
    const reasons: string[] = [];
    if (needsHuman) {
      const why =
        input.handedToHuman.get(pr.number) ??
        needsHumanReason(gh, pr.number, labels.needsHuman, input.trusted);
      reasons.push(why ? `${labels.needsHuman}: ${why}` : labels.needsHuman);
    }
    const red = redRequiredChecks(gh, pr.number);
    if (red.length > 0) reasons.push(`red required checks: ${red.join(", ")}`);
    if (fixRound !== undefined && !needsHuman) reasons.push(fixRound);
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
