import assert from "node:assert/strict";
import { test } from "node:test";
import { isLogin, loginForms, resolveTrustedAuthors, trustedJqDef, writersOf } from "./authors.mts";

const lookup = (
  owner?: string,
  self?: string,
  visibility: string | undefined = "PUBLIC",
  collaborators?: string[],
) => ({
  owner: () => owner,
  self: () => self,
  visibility: () => visibility,
  collaborators: () => collaborators,
});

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
    visibility: () => {
      ownerAsked = true;
      return "PRIVATE";
    },
    collaborators: () => {
      ownerAsked = true;
      return ["carol"];
    },
  });
  assert.deepEqual(trusted.logins, ["alice", "bob"]);
  assert.equal(ownerAsked, false);
  assert.equal(trusted.warning, undefined);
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

test("a private repo trusts the people with write access to it, plus the agent", () => {
  let ownerAsked = false;
  const trusted = resolveTrustedAuthors(undefined, {
    owner: () => {
      ownerAsked = true;
      return "Tempo-Ventures";
    },
    self: () => "tempo-aiq-agent[bot]",
    visibility: () => "PRIVATE",
    collaborators: () => ["HonzaPav", "honzajelinek", "honzapav"],
  });
  assert.deepEqual(trusted.logins, [
    "honzapav",
    "honzajelinek",
    "tempo-aiq-agent",
    "app/tempo-aiq-agent",
    "tempo-aiq-agent[bot]",
  ]);
  assert.equal(ownerAsked, false);
  assert.equal(trusted.warning, undefined);
  assert.match(
    trusted.description,
    /\(everyone with write access to the private repo; the agent is /,
  );
});

test("a public or internal repo keeps the owner default and never lists collaborators", () => {
  for (const visibility of ["PUBLIC", "INTERNAL"]) {
    let listed = false;
    const trusted = resolveTrustedAuthors(undefined, {
      ...lookup("honzapav", "sandcastle-bot", visibility),
      collaborators: () => {
        listed = true;
        return ["stranger"];
      },
    });
    assert.deepEqual(trusted.logins, ["honzapav", "sandcastle-bot"], visibility);
    assert.equal(listed, false, visibility);
    assert.equal(trusted.warning, undefined, visibility);
  }
});

test("an unreadable access list falls back to the owner and says which permission is missing", () => {
  for (const collaborators of [undefined, []]) {
    const trusted = resolveTrustedAuthors(
      undefined,
      lookup("Tempo-Ventures", "tempo-aiq-agent[bot]", "PRIVATE", collaborators),
    );
    assert.equal(trusted.logins[0], "tempo-ventures");
    assert.match(trusted.description, /the private repo's access list could not be read/);
    assert.match(trusted.warning ?? "", /Metadata: read/);
  }
});

test("an unreadable visibility falls back to the owner with a warning", () => {
  const trusted = resolveTrustedAuthors(undefined, {
    ...lookup("honzapav", "bot"),
    visibility: () => undefined,
  });
  assert.deepEqual(trusted.logins, ["honzapav", "bot"]);
  assert.match(trusted.warning ?? "", /visibility could not be read/);
});

test("access-list entries that are not logins are dropped", () => {
  const trusted = resolveTrustedAuthors(
    undefined,
    lookup("org", undefined, "private", ["alice", "", "a'b"]),
  );
  assert.deepEqual(trusted.logins, ["alice"]);
});

test("only users with write, maintain or admin access count as writers", () => {
  const entry = (login: string, type: string, permissions: Record<string, boolean>) =>
    JSON.stringify({ login, type, permissions });
  const lines = [
    entry("admin", "User", { admin: true, maintain: true, push: true, triage: true, pull: true }),
    entry("maintainer", "User", { admin: false, maintain: true, push: false, pull: true }),
    entry("writer", "User", { admin: false, push: true, pull: true }),
    entry("reader", "User", {
      admin: false,
      maintain: false,
      push: false,
      triage: false,
      pull: true,
    }),
    entry("triager", "User", { admin: false, push: false, triage: true, pull: true }),
    entry("some-bot[bot]", "Bot", { push: true }),
    '{"login":"nopermissions","type":"User"}',
    "not json",
    "",
  ].join("\n");
  assert.deepEqual(writersOf(lines), ["admin", "maintainer", "writer"]);
});
