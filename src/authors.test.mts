import assert from "node:assert/strict";
import { test } from "node:test";
import { isLogin, loginForms, resolveTrustedAuthors, trustedJqDef } from "./authors.mts";

const lookup = (owner?: string, self?: string) => ({ owner: () => owner, self: () => self });

test("without trustedAuthors the repo owner is trusted, plus the agent's own login", () => {
  const trusted = resolveTrustedAuthors(undefined, lookup("HonzaPav", "sandcastle-bot"));
  assert.deepEqual(trusted.logins, ["honzapav", "sandcastle-bot"]);
  assert.match(
    trusted.description,
    /by honzapav, sandcastle-bot \(the repo owner; the agent is sandcastle-bot\)/,
  );
});

test("configured logins replace the owner; the agent's login is still added once", () => {
  let ownerAsked = false;
  const trusted = resolveTrustedAuthors(["alice", "Bob"], {
    owner: () => {
      ownerAsked = true;
      return "org";
    },
    self: () => "bob",
  });
  assert.deepEqual(trusted.logins, ["alice", "bob"]);
  assert.equal(ownerAsked, false);
  assert.match(trusted.description, /\(trustedAuthors; the agent is bob\)/);
});

test("nothing resolvable leaves the list empty for the caller to refuse", () => {
  const trusted = resolveTrustedAuthors(undefined, lookup());
  assert.deepEqual(trusted.logins, []);
  assert.match(trusted.description, /by nobody .*could not be resolved/);
});

test("logins are GitHub's shape, so they cannot leave the shell's quotes", () => {
  for (const login of ["honzapav", "a-b-1", "renovate[bot]", "app/github-actions"])
    assert.ok(isLogin(login), login);
  for (const login of ["", "-a", "a-", "a'b", 'a"b', "a b", "a;b"])
    assert.equal(isLogin(login), false, login);
  assert.throws(() => trustedJqDef(["x'y"]), /not a GitHub login/);
});

test("the jq definition compares lowercased logins", () => {
  assert.equal(
    trustedJqDef(["HonzaPav", "bot"]),
    'def trusted: ((.author.login // "") | ascii_downcase) as $l | any(["honzapav","bot"][]; . == $l);',
  );
});

// The forms gh prints an App's own text under: `app/<slug>` (issue and PR
// authors), `<slug>` (comments), `<slug>[bot]` (GraphQL viewer, REST).
const LOGIN_FORM_ROWS: [string, string[]][] = [
  ["honzapav", ["honzapav"]],
  [
    "firebird-aiq-agent[bot]",
    ["firebird-aiq-agent", "app/firebird-aiq-agent", "firebird-aiq-agent[bot]"],
  ],
  ["app/tempo-aiq-agent[bot]", ["tempo-aiq-agent", "app/tempo-aiq-agent", "tempo-aiq-agent[bot]"]],
];

for (const [login, forms] of LOGIN_FORM_ROWS) {
  test(`loginForms(${login})`, () => {
    assert.deepEqual(loginForms(login), forms);
  });
}

test("an App's own login is trusted in every form gh prints it", () => {
  const trusted = resolveTrustedAuthors(undefined, lookup("honzapav", "Firebird-AIQ-Agent[bot]"));
  assert.deepEqual(trusted.logins, [
    "honzapav",
    "firebird-aiq-agent",
    "app/firebird-aiq-agent",
    "firebird-aiq-agent[bot]",
  ]);
  const jq = trustedJqDef(trusted.logins);
  assert.match(jq, /"app\/firebird-aiq-agent"/);
});
