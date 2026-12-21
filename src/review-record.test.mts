import assert from "node:assert/strict";
import { test } from "node:test";
import { ReviewRecords } from "./review-record.mts";

const SECRET = "a-host-secret-of-the-webhook";
const SHA = "9".repeat(40);
const OTHER_SHA = "8".repeat(40);

interface Setup {
  repo?: string;
  secret?: string;
  comments?: string[];
}

const records = (o: Setup = {}): ReviewRecords =>
  new ReviewRecords({
    repo: o.repo ?? "acme/shop",
    secret: () => ("secret" in o ? o.secret : SECRET),
    comments: () => (o.comments ?? []).join("\n"),
  });

const markerFor = (pr: number, sha: string, repo = "acme/shop", secret = SECRET): string =>
  records({ repo, secret }).marker(pr, sha, "clean") as string;

test("a signed marker on the PR says its commit was reviewed, on a machine that knows nothing of it", () => {
  const comments = ["looks good", `Reviewed.\n\n${markerFor(9, SHA)}\n`];
  assert.equal(records({ comments }).verdictOf(9, SHA), "clean");
  const handed = records().marker(9, SHA, "handed-over") as string;
  assert.equal(records({ comments: [handed] }).verdictOf(9, SHA), "handed-over");
  // Findings left open win, whichever marker is read first.
  assert.equal(records({ comments: [handed, ...comments] }).verdictOf(9, SHA), "handed-over");
});

const flip = (text: string): string =>
  text.replace(/sig=([0-9a-f])/, (_, c: string) => `sig=${c === "0" ? "1" : "0"}`);

for (const [name, comments, setup] of [
  ["no marker", ["RALPH: reviewed 9999999, nothing wrong"], {}],
  ["a marker for another commit", [markerFor(9, OTHER_SHA)], {}],
  ["a marker for another PR", [markerFor(8, SHA)], {}],
  ["a marker of another repo", [markerFor(9, SHA, "acme/other")], {}],
  ["a marker signed with another secret", [markerFor(9, SHA, "acme/shop", "guessed-secret")], {}],
  ["a damaged signature", [flip(markerFor(9, SHA))], {}],
  ["a cut signature", [markerFor(9, SHA).replace(/sig=[0-9a-f]{8}/, "sig=")], {}],
  [
    "a verdict changed after the signature",
    [
      (records().marker(9, SHA, "handed-over") as string).replace(
        "verdict=handed-over",
        "verdict=clean",
      ),
    ],
    {},
  ],
  ["no secret on this machine", [markerFor(9, SHA)], { secret: undefined }],
  ["no known repo", [markerFor(9, SHA, "")], { repo: "" }],
] as [string, string[], Setup][]) {
  test(`${name}: the commit counts as not reviewed`, () => {
    assert.equal(records({ ...setup, comments }).verdictOf(9, SHA), undefined);
  });
}

test("comments GitHub does not give leave the commit unreviewed", () => {
  const failing = new ReviewRecords({
    repo: "acme/shop",
    secret: () => SECRET,
    comments: () => {
      throw new Error("HTTP 502");
    },
  });
  assert.equal(failing.verdictOf(9, SHA), undefined);
});

test("without a secret there is no marker, but the process remembers its own reviews", () => {
  const own = records({ secret: undefined });
  assert.equal(own.marker(9, SHA, "clean"), undefined);
  own.note(9, SHA, "clean");
  assert.equal(own.verdictOf(9, SHA), "clean");
  assert.equal(own.verdictOf(9, OTHER_SHA), undefined);
  assert.equal(own.verdictOf(8, SHA), undefined);
  // The signing key never shows in what is posted.
  assert.ok(!markerFor(9, SHA).includes(SECRET));
});
