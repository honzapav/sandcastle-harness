// The batch PR is the harness's, not the agent's first issue's: a draft
// opens when the batch starts, so the PR and its URL exist from the first
// event on (the loop webhook carries it), every finished issue adds its
// `Closes #<n>` line, and at the end of the batch the draft is marked ready
// for review, which is where an agent-opened PR used to start. GitHub
// refuses a PR without commits, so a new batch branch starts with an empty
// commit on mainBranch, made through the API. Every call goes through `gh`,
// which throws on failure; the supervisor logs and carries on, and the
// prompt still tells the agent to open the PR when none exists.

export interface BatchPr {
  number: number;
  url: string;
}

export interface BatchPrSpec {
  branch: string;
  mainBranch: string;
  /** labels.agent. */
  label: string;
  commitPrefix: string;
}

type Gh = (args: string[]) => string;

export const BATCH_PR_BODY =
  "Autonomous implementation by Sandcastle. A human reviews and merges.\n\n" +
  "Draft opened by the harness at batch start. Each finished issue adds its section and its `Closes #<N>` line.";

function prFromUrl(url: string): BatchPr {
  const match = /\/pull\/(\d+)\s*$/.exec(url.trim());
  if (!match) throw new Error(`gh pr create printed no PR URL: ${url.slice(0, 200)}`);
  return { number: Number(match[1]), url: url.trim() };
}

/** The open PR of `branch`; undefined when there is none or gh gave no list. */
export function findBatchPr(gh: Gh, branch: string): BatchPr | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      gh([
        "pr",
        "list",
        "--head",
        branch,
        "--state",
        "open",
        "--limit",
        "1",
        "--json",
        "number,url",
      ]),
    );
  } catch {
    return undefined;
  }
  const pr = Array.isArray(parsed) ? parsed[0] : undefined;
  if (typeof pr?.number !== "number" || typeof pr?.url !== "string") return undefined;
  return { number: pr.number, url: pr.url };
}

/** Creates `branch` on origin as one empty commit on mainBranch, unless it exists. */
function ensureBranch(gh: Gh, spec: BatchPrSpec): void {
  const ref = `refs/heads/${spec.branch}`;
  const existing = gh([
    "api",
    `repos/{owner}/{repo}/git/matching-refs/heads/${spec.branch}`,
    "--jq",
    `.[] | select(.ref == "${ref}") | .object.sha`,
  ]);
  if (existing.trim()) return;
  const base = gh([
    "api",
    `repos/{owner}/{repo}/git/ref/heads/${spec.mainBranch}`,
    "--jq",
    ".object.sha",
  ]).trim();
  const tree = gh(["api", `repos/{owner}/{repo}/git/commits/${base}`, "--jq", ".tree.sha"]).trim();
  const commit = gh([
    "api",
    "-X",
    "POST",
    "repos/{owner}/{repo}/git/commits",
    "-f",
    `message=${spec.commitPrefix}: open batch ${spec.branch}`,
    "-f",
    `tree=${tree}`,
    "-f",
    `parents[]=${base}`,
    "--jq",
    ".sha",
  ]).trim();
  gh([
    "api",
    "-X",
    "POST",
    "repos/{owner}/{repo}/git/refs",
    "-f",
    `ref=${ref}`,
    "-f",
    `sha=${commit}`,
  ]);
}

/** Opens the batch's draft PR; throws when gh fails. */
export function openDraftBatchPr(gh: Gh, spec: BatchPrSpec): BatchPr {
  ensureBranch(gh, spec);
  const create = (label: boolean) =>
    gh([
      "pr",
      "create",
      "--draft",
      "--base",
      spec.mainBranch,
      "--head",
      spec.branch,
      ...(label ? ["--label", spec.label] : []),
      "--title",
      `chore(sandcastle): batch ${spec.branch}`,
      "--body",
      BATCH_PR_BODY,
    ]);
  let url: string;
  try {
    url = create(true);
  } catch (e) {
    // A repo without the label: gh refuses the whole PR, not just the label.
    if (!/label/i.test((e as Error).message)) throw e;
    url = create(false);
  }
  return prFromUrl(url);
}

const hasCloses = (body: string, issue: number) =>
  new RegExp(`\\bcloses\\s+#${issue}(?!\\d)`, "i").test(body);

/** `body` with a `Closes #<n>` line for each issue it lacks; undefined when none is missing. */
export function withCloses(body: string, issues: number[]): string | undefined {
  const missing = issues.filter((issue) => !hasCloses(body, issue));
  if (missing.length === 0) return undefined;
  const lines = missing.map((issue) => `Closes #${issue}`).join("\n");
  const kept = body.trimEnd();
  return kept ? `${kept}\n\n${lines}` : lines;
}

/**
 * Adds the missing `Closes #<n>` lines to the PR body; returns the issues
 * added. Run after every finished issue, for every issue the batch closed:
 * an agent that rewrote the body in between loses no line.
 */
export function syncCloses(gh: Gh, pr: number, issues: number[]): number[] {
  const body = gh(["pr", "view", String(pr), "--json", "body", "--jq", ".body"]);
  const next = withCloses(body, issues);
  if (next === undefined) return [];
  gh(["pr", "edit", String(pr), "--body", next]);
  return issues.filter((issue) => !hasCloses(body, issue));
}

/** Marks a draft that closes at least one issue ready for review; true when it did. */
export function markBatchPrReady(gh: Gh, pr: number): boolean {
  const view = JSON.parse(gh(["pr", "view", String(pr), "--json", "isDraft,body"])) as {
    isDraft?: boolean;
    body?: string;
  };
  if (!view.isDraft || !/\bcloses\s+#\d+/i.test(view.body ?? "")) return false;
  gh(["pr", "ready", String(pr)]);
  return true;
}
