import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLines } from "./check.mts";
import { normalizeConfig } from "./config.mts";

const ctx = {
  profile: "tempo",
  claudeService: "s.tempo",
  harnessVersion: "0.14.0",
  socket: "sc-demo",
};

test("check says what is on and where it comes from, one line per concern", () => {
  const lines = checkLines(
    normalizeConfig({
      project: "demo",
      keychain: { githubToken: "g", sandboxSecrets: { TURSO_TOKEN: "skill.turso.token" } },
      trustedAuthors: ["honzapav"],
      maxHours: 8,
    }),
    ctx,
  );
  assert.match(
    lines[0],
    /^Preflight passed for demo \(harness v0\.14\.0, follows the latest release, image sandcastle:demo, agent clone \.sandcastle\/agent-repo, socket sc-demo, Claude token tempo: s\.tempo\)\.$/,
  );
  assert.match(
    lines[1],
    /^Review phase: on, .* on the account the loop is on \(start: tempo\), after every run; blocking and major findings get up to 1 fix round on /,
  );
  assert.match(
    lines[2],
    /^Batch plan: on, issues labelled priority and dependencies first, then the order sonnet proposes/,
  );
  assert.match(lines[3], /by honzapav \(trustedAuthors\)/);
  assert.equal(lines[4], "Telemetry: off (no 'telemetry' in the config).");
  assert.match(lines[5], /^Egress: allowlist proxy, the container reaches only .*github\.com/);
  assert.match(lines[6], /^Sandbox secrets: TURSO_TOKEN /);
  assert.equal(lines[7], "Notify: off (no 'notify' in the config).");
  assert.equal(lines[8], "Webhook: off (no 'webhook' in the config).");
  assert.match(lines[9], /^Time cap: maxHours=8/);
  assert.match(
    lines[10],
    /^Claude accounts: tempo\. Never on extra usage: .* at 85% of the 5-hour or 95% of a 7-day window.*waits for its reset/,
  );
  assert.ok(lines.some((line) => line.startsWith("Cost estimate: ")));
});

test("check lists the accounts the loop switches to, the start one first", () => {
  const lines = checkLines(
    normalizeConfig({
      project: "demo",
      keychain: {
        githubToken: "g",
        claudeTokens: { osobni: "s.osobni", tempo: "s.tempo", dup: "s.tempo" },
      },
      switchAccountAt: 90,
    }),
    ctx,
  );
  assert.ok(
    lines.some(
      (line) =>
        line.startsWith("Claude accounts: tempo > osobni.") &&
        line.includes("at 90% of the 5-hour or 90% of a 7-day window") &&
        line.includes("switches to osobni"),
    ),
  );
});

test("check names what is off", () => {
  const lines = checkLines(
    normalizeConfig({
      project: "demo",
      sandbox: "host",
      harnessUpdates: "pin",
      review: false,
      keychain: { githubToken: "g" },
      model: "unpriced-model",
    }),
    { ...ctx, profile: undefined },
  );
  assert.match(
    lines[0],
    /pinned in \.sandcastle\/package\.json, host mode, .*Claude token default/,
  );
  assert.equal(lines[1], 'Review phase: off ("review": false in the config).');
  assert.match(
    lines[3],
    /by the people with write access to the repo if it is private, else the repo owner \(resolved at start/,
  );
  assert.equal(lines[5], "Egress: not fenced (host mode has no container).");
  assert.equal(lines[6], "Sandbox secrets: none (keychain.sandboxSecrets).");
  assert.match(lines[9], /^Time cap: off/);
  assert.match(lines.at(-1) ?? "", /^Cost estimate: off, no price for unpriced-model/);
});

test("check prints the forwarded host ports and how the agent reaches them", () => {
  const docker = checkLines(
    normalizeConfig({
      project: "demo",
      keychain: { githubToken: "g" },
      egress: { hostPorts: [54322] },
    }),
    ctx,
  );
  assert.match(
    docker[5],
    /^Egress: allowlist proxy, .*; host port 54322 open to the agent as egress-proxy:54322 \(raw TCP to the Docker host\), no other host port; refusals in /,
  );
  const host = checkLines(
    normalizeConfig({
      project: "demo",
      sandbox: "host",
      keychain: { githubToken: "g" },
      egress: { hostPorts: [54322] },
    }),
    ctx,
  );
  assert.equal(
    host[5],
    "Egress: not fenced (host mode has no container); egress.hostPorts is ignored, the agent reaches localhost directly.",
  );
});
