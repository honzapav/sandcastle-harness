import assert from "node:assert/strict";
import { test } from "node:test";
import { isLogin, resolveTrustedAuthors, trustedJqDef } from "./authors.mts";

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
