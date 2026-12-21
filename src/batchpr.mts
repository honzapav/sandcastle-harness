import { execFileSync } from "node:child_process";

// With a backlog at start, the batch PR is the harness's, not the agent's
// first issue's: a draft opens when the batch starts, so the PR and its URL
// exist from the first event on (the webhook, when one is set, carries it),
// every finished issue adds its `Closes #<n>` line, and after a
// batch that ended well the draft is marked ready for review (a resumed one
// only when it carries the agent label). GitHub refuses a PR without commits, so a new batch branch starts
// with an empty commit on mainBranch, made through the API. Every call goes
// through `gh` (or git), which throws on failure with its stderr; the
// supervisor logs and carries on, and the agent opens the PR as before.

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
type Git = (args: string[]) => string;

/** One gh or git call: longer means a stalled connection, and a synchronous call that never returns stops the whole loop. */
export const GH_TIMEOUT_MS = 60_000;
/** Output cap of one gh or git call; node's default of 1 MiB is under a backlog of a few hundred issue bodies. */
export const SUBPROCESS_MAX_BUFFER = 64 * 1024 * 1024;

const BATCH_PR_BODY =
  "Autonomous implementation by Sandcastle. A human reviews and merges.\n\n" +
  "Draft opened by the harness at batch start. Each finished issue adds its section and its `Closes #<N>` line.";

function prFromUrl(url: string): BatchPr {
  const match = /\/pull\/(\d+)\s*$/.exec(url.trim());
  if (!match) throw new Error(`gh pr create printed no PR URL: ${url.slice(0, 200)}`);
  return { number: Number(match[1]), url: url.trim() };
}

/**
 * The open PR of `branch` in this repo; undefined when there is none or gh
 * gave no list. `--head` matches a fork's branch of the same name too, so a
 * PR from another repo is passed over.
 */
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
        "100",
        "--json",
        "number,url,isCrossRepository",
      ]),
    );
  } catch {
    return undefined;
  }
  const pr = Array.isArray(parsed)
    ? parsed.find((candidate) => candidate?.isCrossRepository === false)
    : undefined;
  if (typeof pr?.number !== "number" || typeof pr?.url !== "string") return undefined;
  return { number: pr.number, url: pr.url };
}

/** Sha of `branch` on origin; "" when origin has no such branch. */
export function remoteBranchSha(gh: Gh, branch: string): string {
  return gh([
    "api",
    `repos/{owner}/{repo}/git/matching-refs/heads/${branch}`,
    "--jq",
    `.[] | select(.ref == "refs/heads/${branch}") | .object.sha`,
  ]).trim();
}

/** Creates `branch` on origin as one empty commit on mainBranch; origin must not have it yet. */
export function createBatchBranch(gh: Gh, spec: BatchPrSpec): void {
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
    `ref=refs/heads/${spec.branch}`,
    "-f",
    `sha=${commit}`,
  ]);
}

// gh's own wording when a PR is created with a label the repo lacks; gh
// then refuses the whole PR, not just the label.
const MISSING_LABEL = /could not add label: .* not found/i;

/** Opens the batch's draft PR from a branch origin has; throws when gh fails. */
export function createDraftPr(gh: Gh, spec: BatchPrSpec): BatchPr {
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
    if (!MISSING_LABEL.test((e as Error).message)) throw e;
    url = create(false);
  }
  return prFromUrl(url);
}

export type LocalBranchState =
  | { kind: "absent" }
  | { kind: "safe" }
  | { kind: "unsafe"; reason: string };

/**
 * A local branch named like a batch branch the harness is about to create
 * on origin: absent, safe to move to origin's (no commit that is not on
 * origin/<mainBranch>, the new branch's base, and not checked out in a
 * worktree), or holding work the move would drop.
 */
export function localBranchState(git: Git, branch: string, mainBranch: string): LocalBranchState {
  try {
    if (!git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).trim())
      return { kind: "absent" };
  } catch {
    return { kind: "absent" };
  }
  const worktrees = git(["worktree", "list", "--porcelain"]).split("\n\n");
  const holder = worktrees.find((entry) =>
    entry.split("\n").includes(`branch refs/heads/${branch}`),
  );
  if (holder)
    return {
      kind: "unsafe",
      reason: `checked out in ${holder.split("\n")[0].replace(/^worktree /, "")}`,
    };
  const ahead = Number(
    git([
      "rev-list",
      "--count",
      `refs/heads/${branch}`,
      "--not",
      `refs/remotes/origin/${mainBranch}`,
    ]).trim(),
  );
  if (ahead > 0) return { kind: "unsafe", reason: `${ahead} commits not on origin/${mainBranch}` };
  return { kind: "safe" };
}

function runner(command: "gh" | "git", cwd: string, timeoutMs: number): Gh {
  return (args) => {
    try {
      return execFileSync(command, args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: SUBPROCESS_MAX_BUFFER,
      }).trim();
    } catch (e) {
      const stderr = String((e as { stderr?: unknown }).stderr ?? "").trim();
      throw new Error(
        `${command} ${args.slice(0, 2).join(" ")} failed: ${stderr || (e as Error).message}`,
      );
    }
  };
}

/** Runs gh in `cwd` with a timeout; a failure carries gh's stderr in its message. */
export const ghRunner = (cwd: string, timeoutMs = GH_TIMEOUT_MS): Gh =>
  runner("gh", cwd, timeoutMs);

/** Runs git in `cwd` with a timeout, like ghRunner. */
export const gitRunner = (cwd: string, timeoutMs = GH_TIMEOUT_MS): Git =>
  runner("git", cwd, timeoutMs);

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

// Every keyword GitHub reads as closing an issue, in a PR body or, after a
// squash merge, in the commit message. Backticks do not stop it there.
const CLOSING_KEYWORD = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+#(\d+)/gi;

/** `body` with the closing keywords of open issues turned into a plain mention; undefined when none. */
export function withoutFalseCloses(
  body: string,
  isOpen: (issue: number) => boolean,
): string | undefined {
  const next = body.replace(CLOSING_KEYWORD, (match, issue: string) =>
    isOpen(Number(issue)) ? `issue #${issue}` : match,
  );
  return next === body ? undefined : next;
}

/** Edits the PR body when it names an open issue with a closing keyword; returns the body it left. */
function dropFalseCloses(gh: Gh, pr: number, body: string): string {
  const open = new Map<number, boolean>();
  const next = withoutFalseCloses(body, (issue) => {
    const known = open.get(issue);
    if (known !== undefined) return known;
    const state = gh(["issue", "view", String(issue), "--json", "state", "--jq", ".state"]);
    open.set(issue, state.trim() === "OPEN");
    return state.trim() === "OPEN";
  });
  if (next === undefined) return body;
  gh(["pr", "edit", String(pr), "--body", next]);
  return next;
}

/**
 * dropFalseCloses for a PR the merge pass gets from the review phase. The
 * review also covers PRs a human pushed to during the run; their closing
 * keywords are theirs and stay. The body changes only in a PR of the batch,
 * by the batch summary's rule: one carrying `label` or whose head is the
 * batch `branch`, or `own` (the draft this start opened). Throws when gh
 * fails, so the caller can keep a PR it could not check.
 */
export function dropFalseClosesOfBatchPr(
  gh: Gh,
  pr: number,
  batch: { label: string; branch: string; own: boolean },
): void {
  const view = JSON.parse(gh(["pr", "view", String(pr), "--json", "body,labels,headRefName"])) as {
    body?: string;
    labels?: { name?: string }[];
    headRefName?: string;
  };
  const ofBatch =
    batch.own ||
    view.headRefName === batch.branch ||
    (view.labels ?? []).some((l) => l.name === batch.label);
  if (!ofBatch) return;
  dropFalseCloses(gh, pr, view.body ?? "");
}

/**
 * Whether the PR changes no file. A merge pass merges what is ready, and an
 * empty PR would close its issues with nothing done for them. Undefined when
 * the PR changes files; without GitHub's answer it is not marked either.
 */
export function notReadyReason(gh: Gh, pr: number): string | undefined {
  let files: number;
  try {
    const view = ["pr", "view", String(pr), "--json", "changedFiles", "--jq", ".changedFiles"];
    files = Number.parseInt(gh(view).trim(), 10);
  } catch {
    files = Number.NaN;
  }
  if (Number.isNaN(files)) return "GitHub did not say what it changes";
  return files === 0 ? "it changes no file" : undefined;
}

/**
 * Marks a draft that closes at least one issue ready for review; true when
 * it did. Throws for a PR that changes no file or whose changes are not known. With `label`, only a draft that carries it: a resumed PR is the
 * batch's own only when it has the agent label. An agent explaining that it
 * left an issue open writes `Closes #<n>` in that very sentence, which made an
 * empty PR ready and closed the unfinished issue on merge, so the closing
 * keywords of open issues go first, in a PR of the batch only. A finished
 * issue is closed by now, so its line stays.
 */
export function markBatchPrReady(gh: Gh, pr: number, label?: string): boolean {
  const view = JSON.parse(gh(["pr", "view", String(pr), "--json", "isDraft,body,labels"])) as {
    isDraft?: boolean;
    body?: string;
    labels?: { name?: string }[];
  };
  if (label !== undefined && !(view.labels ?? []).some((l) => l.name === label)) return false;
  const body = dropFalseCloses(gh, pr, view.body ?? "");
  if (!view.isDraft || !/\bcloses\s+#\d+/i.test(body)) return false;
  const reason = notReadyReason(gh, pr);
  if (reason) throw new Error(reason);
  gh(["pr", "ready", String(pr)]);
  return true;
}

export interface BlockResult {
  /** Issues that got the label. */
  blocked: number[];
  /** Issues gh refused to label, with gh's reason: they are not blocked. */
  failed: { issue: number; reason: string }[];
  /** Labelled issues whose comment failed. */
  uncommented: number[];
}

/**
 * Adds `label` to each issue and leaves `comment` on it. gh refuses a label
 * the repo lacks, so the label is created first (`gh label create` refuses
 * one that exists and leaves it as it is). An issue gh refuses is reported
 * and the rest goes on; the comment goes only to an issue that got the label.
 */
export function blockIssues(gh: Gh, issues: number[], label: string, comment: string): BlockResult {
  const result: BlockResult = { blocked: [], failed: [], uncommented: [] };
  if (issues.length === 0) return result;
  try {
    gh([
      "label",
      "create",
      label,
      "--color",
      "B60205",
      "--description",
      "The agent could not get this done; a human has to look before it is taken again.",
    ]);
  } catch {
    // It exists, or gh is failing: the labelling below tells which.
  }
  for (const issue of issues) {
    try {
      gh(["issue", "edit", String(issue), "--add-label", label]);
    } catch (e) {
      result.failed.push({ issue, reason: (e as Error).message });
      continue;
    }
    result.blocked.push(issue);
    try {
      gh(["issue", "comment", String(issue), "--body", comment]);
    } catch {
      result.uncommented.push(issue);
    }
  }
  return result;
}
