import { createHmac, timingSafeEqual } from "node:crypto";

// Which commit of a PR a completed review covered, so that it is not reviewed
// again (#159). The agent has the same GitHub identity as the reviewer: it
// could post a review of its own head commit, so what stands on GitHub under
// that name proves nothing. Two records count:
//
// - what this supervisor saw itself, kept in its memory: nothing of it is on
//   a disk a container could write;
// - a marker in a PR comment, signed with a key derived from the webhook's
//   secret. That secret is on every machine of the loop and only there: the
//   launcher hands it to the supervisor, which takes it out of its
//   environment before anything else starts. The marker carries the review
//   over to a machine that knows nothing of the run that made it.
//
// Anything missing, damaged or signed for something else means the review runs.

/** `clean`: the review asked for no fix. `handed-over`: findings were left open and the PR went to the merge pass. */
export type ReviewVerdict = "clean" | "handed-over";

/** Separates this use of the secret from the webhook's own signatures. */
const KEY_PURPOSE = "sandcastle-harness review marker v1";

const MARKER_RE =
  /<!-- sandcastle-review v1 pr=(\d+) sha=([0-9a-f]{40}|[0-9a-f]{64}) verdict=(clean|handed-over) sig=([0-9a-f]{64}) -->/g;

export interface ReviewRecordsOptions {
  /** `owner/name`; "" when not known, then no marker is written or read. */
  repo: string;
  /** The webhook's secret; undefined where the agent could read it too, or there is none. */
  secret: string | undefined;
  /** The bodies of the PR's comments, as one text; throws when gh fails. */
  comments: (pr: number) => string;
}

export class ReviewRecords {
  private readonly own = new Map<string, ReviewVerdict>();
  private readonly key: Buffer | undefined;
  private readonly o: ReviewRecordsOptions;

  constructor(o: ReviewRecordsOptions) {
    this.o = o;
    this.key =
      o.secret && o.repo ? createHmac("sha256", o.secret).update(KEY_PURPOSE).digest() : undefined;
  }

  /** A review of `sha` this supervisor saw to its end. */
  note(pr: number, sha: string, verdict: ReviewVerdict): void {
    this.own.set(`${pr} ${sha}`, verdict);
  }

  /** The signed marker for a PR comment; undefined without a key. */
  marker(pr: number, sha: string, verdict: ReviewVerdict): string | undefined {
    const signature = this.sign(pr, sha, verdict)?.toString("hex");
    return (
      signature &&
      `<!-- sandcastle-review v1 pr=${pr} sha=${sha} verdict=${verdict} sig=${signature} -->`
    );
  }

  /** How the completed review of this very commit ended; undefined when none is on record. */
  verdictOf(pr: number, sha: string): ReviewVerdict | undefined {
    const seen = this.own.get(`${pr} ${sha}`);
    if (seen !== undefined || !this.key) return seen;
    let text: string;
    try {
      text = this.o.comments(pr);
    } catch {
      return undefined;
    }
    const verdicts = [...text.matchAll(MARKER_RE)]
      .filter((match) => this.valid(match, pr, sha))
      .map((match) => match[3] as ReviewVerdict);
    // Open findings are not forgotten because an earlier review saw none.
    return verdicts.includes("handed-over") ? "handed-over" : verdicts[0];
  }

  private sign(pr: number, sha: string, verdict: string): Buffer | undefined {
    if (!this.key) return undefined;
    return createHmac("sha256", this.key)
      .update([this.o.repo.toLowerCase(), pr, sha, verdict].join("\n"))
      .digest();
  }

  private valid(match: RegExpMatchArray, pr: number, sha: string): boolean {
    const [, markedPr, markedSha, verdict, signature] = match;
    if (Number(markedPr) !== pr || markedSha !== sha) return false;
    const expected = this.sign(pr, sha, String(verdict));
    return (
      expected !== undefined && timingSafeEqual(expected, Buffer.from(String(signature), "hex"))
    );
  }
}
