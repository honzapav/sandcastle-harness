import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  ghAuthorLookup,
  isLogin,
  loginForms,
  resolveTrustedAuthors,
  trustedJqDef,
  writersOf,
} from "./authors.mts";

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

// The forms of an App's login that only an App can hold: `app/<slug>` (issue
// and PR authors) and `<slug>[bot]` (GraphQL viewer, REST). Never the bare
// `<slug>`: a GitHub User may hold that login.
const LOGIN_FORM_ROWS: [string, string[]][] = [
  ["honzapav", ["honzapav"]],
  ["firebird-aiq-agent[bot]", ["app/firebird-aiq-agent", "firebird-aiq-agent[bot]"]],
  ["app/tempo-aiq-agent[bot]", ["app/tempo-aiq-agent", "tempo-aiq-agent[bot]"]],
  ["app/tempo-aiq-agent", ["app/tempo-aiq-agent", "tempo-aiq-agent[bot]"]],
  ["tempo-aiq-agent", ["tempo-aiq-agent"]],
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

test("ghAuthorLookup asks gh for each source and keeps only writers", () => {
  const calls: string[] = [];
  // The collaborators path names {owner}, so it is matched first.
  const answers: Record<string, string | undefined> = {
    collaborators: [
      '{"login":"writer","type":"User","permissions":{"push":true}}',
      '{"login":"reader","type":"User","permissions":{"push":false,"pull":true}}',
    ].join("\n"),
    owner: "honzapav",
    visibility: "PRIVATE",
    viewer: "bot[bot]",
  };
  const gh = (args: string[]): string | undefined => {
    const joined = args.join(" ");
    calls.push(joined);
    const key = Object.keys(answers).find((part) => joined.includes(part));
    return key === undefined ? undefined : answers[key];
  };
  const lookup = ghAuthorLookup(gh);
  assert.equal(lookup.owner(), "honzapav");
  assert.equal(lookup.visibility(), "PRIVATE");
  assert.deepEqual(lookup.collaborators(), ["writer"]);
  assert.equal(lookup.self(), "bot[bot]");
  assert.ok(calls.some((c) => c.includes("collaborators?affiliation=all&per_page=100")));
  answers.collaborators = undefined;
  assert.equal(lookup.collaborators(), undefined);
});

test("logLines put the fallback warning before the description", () => {
  const ok = resolveTrustedAuthors(undefined, lookup("honzapav", "bot"));
  assert.deepEqual(ok.logLines, [ok.description]);
  const fallback = resolveTrustedAuthors(undefined, lookup("org", "bot", "PRIVATE", undefined));
  assert.deepEqual(fallback.logLines, [fallback.warning, fallback.description]);
});

test("a configured App login trusts every form gh shows it in, whoever runs gh", () => {
  // `themes` runs gh as the operator, the loop as the App: both must trust a
  // tracking issue the App opened (gh prints its author as `app/<slug>`).
  const configured = ["honzapav", "tempo-aiq-agent[bot]"];
  const asOperator = resolveTrustedAuthors(configured, lookup(undefined, "honzapav"));
  const asApp = resolveTrustedAuthors(configured, lookup(undefined, "tempo-aiq-agent[bot]"));
  assert.deepEqual(asOperator.logins, ["honzapav", "app/tempo-aiq-agent", "tempo-aiq-agent[bot]"]);
  assert.deepEqual([...asApp.logins].sort(), [...asOperator.logins].sort());
});

test("a User holding an App's bare slug as login is not trusted", () => {
  // gh prints an App's comments under the bare `<slug>` without saying it is
  // a bot; a User may register that login, so the bare form trusts nobody.
  const trusted = resolveTrustedAuthors(
    ["honzapav", "tempo-aiq-agent[bot]"],
    lookup(undefined, "tempo-aiq-agent[bot]"),
  );
  assert.ok(!trusted.logins.includes("tempo-aiq-agent"));
  if (spawnSync("jq", ["--version"]).status !== 0) return;
  const authors = [
    { login: "tempo-aiq-agent" },
    { login: "tempo-aiq-agent", is_bot: false },
    { login: "app/tempo-aiq-agent", is_bot: true },
    { login: "tempo-aiq-agent[bot]" },
  ].map((author) => ({ author }));
  const result = spawnSync("jq", ["-c", `${trustedJqDef(trusted.logins)} [.[] | trusted]`], {
    input: JSON.stringify(authors),
    encoding: "utf8",
  });
  assert.equal(result.stdout.trim(), "[false,false,true,true]");
});
