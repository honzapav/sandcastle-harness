import { createHash } from "node:crypto";
import type { OutsideFinding } from "./prompt.mts";

// Review findings in code a PR does not change. The review standard keeps
// them out of the PR: they block nothing and no fix round touches them. The
// harness files each as an issue for a human to triage, once: the key in the
// issue body is what a later review of the same code is compared with.

type GhOutput = (args: string[]) => string;

// The key is the last line of a body the harness wrote (findingIssueBody).
const KEY_RE = /(?:^|\n)Finding key: `(od-[0-9a-f]{12})`\s*$/;
/** Open and closed: a finding a human closed as not worth fixing is not filed again. */
const KNOWN_ISSUE_LIMIT = 500;

/** Stable for the same file and the same wording of the title, whatever the PR. */
export function findingKey(finding: Pick<OutsideFinding, "file" | "title">): string {
  const text = `${finding.file.trim().toLowerCase()}\n${finding.title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()}`;
  return `od-${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;
}

interface ListedIssue {
  body?: unknown;
  author?: { login?: unknown };
}

/** The login of an issue's author, lower case; "" when gh named none. */
function authorOf(issue: ListedIssue | null): string {
  return String(issue?.author?.login ?? "").toLowerCase();
}

/**
 * Keys of the findings already filed under `label`; undefined when gh cannot
 * list them. Only an issue by one of `trusted` (the loop's own login among
 * them) counts: anyone may file an issue, and a key in a stranger's body
 * would keep a finding from ever being filed.
 */
function filedFindingKeys(gh: GhOutput, label: string, trusted: string[]): Set<string> | undefined {
  const known = new Set(trusted.map((login) => login.toLowerCase()));
  try {
    const issues: unknown = JSON.parse(
      gh([
        "issue",
        "list",
        "--state",
        "all",
        "--label",
        label,
        "--limit",
        String(KNOWN_ISSUE_LIMIT),
        "--json",
        "number,body,author",
      ]),
    );
    if (!Array.isArray(issues)) return undefined;
    return new Set(
      issues
        .filter((issue: ListedIssue | null) => known.has(authorOf(issue)))
        .flatMap((issue: ListedIssue) => KEY_RE.exec(String(issue.body ?? ""))?.[1] ?? []),
    );
  } catch {
    return undefined;
  }
}

export function findingIssueBody(finding: OutsideFinding, pr: number): string {
  return [
    `Found by the loop's review of #${pr}, in code that PR does not change. The PR was not held back for it and nothing was changed.`,
    "",
    `File: \`${finding.file || "(not named)"}\``,
    "",
    finding.body || "(The review gave no detail; see its `Outside the change` section on the PR.)",
    "",
    `Finding key: \`${findingKey(finding)}\``,
  ].join("\n");
}

export interface FiledFindings {
  /** What `gh issue create` printed for each new issue (its URL). */
  filed: string[];
  /** Findings an issue already covers. */
  known: number;
  /** Why nothing could be filed; the findings stay in the review. */
  failed?: string;
}

/**
 * Files `findings` as issues labelled `label`, each linked to its PR. A
 * finding whose key an issue already carries, or `alreadyFiled` holds (issues
 * of this start, which a list read right after may not show yet), is skipped.
 * `reviewed` are the PRs the review covered: a finding naming any other PR is
 * linked to the first of them.
 */
export function fileOutsideFindings(
  gh: GhOutput,
  findings: OutsideFinding[],
  options: { label: string; reviewed: number[]; alreadyFiled: Set<string>; trusted: string[] },
): FiledFindings {
  const out: FiledFindings = { filed: [], known: 0 };
  if (findings.length === 0) return out;
  const existing = filedFindingKeys(gh, options.label, options.trusted);
  if (!existing) {
    out.failed = `could not list the ${options.label} issues`;
    return out;
  }
  try {
    gh([
      "label",
      "create",
      options.label,
      "--color",
      "FBCA04",
      "--description",
      "Waits for a human to triage: found outside the change under review.",
    ]);
  } catch {
    // gh refuses a label that exists and leaves it as it is.
  }
  for (const finding of findings) {
    const key = findingKey(finding);
    if (existing.has(key) || options.alreadyFiled.has(key)) {
      out.known++;
      continue;
    }
    const pr = options.reviewed.includes(finding.pr)
      ? finding.pr
      : (options.reviewed[0] ?? finding.pr);
    try {
      out.filed.push(
        gh([
          "issue",
          "create",
          "--title",
          finding.title,
          "--label",
          options.label,
          "--body",
          findingIssueBody(finding, pr),
        ]),
      );
      options.alreadyFiled.add(key);
    } catch (e) {
      out.failed = (e as Error).message;
    }
  }
  return out;
}
