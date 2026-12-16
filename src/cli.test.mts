import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { writeStartMarker } from "./run-state.mts";
import { acquireDirLock, UPDATE_LOCK_ENV, UPDATE_LOCK_PATH } from "./update-lock.mts";

// The launcher itself, run as a process in a throwaway repo: the paths that
// end before it needs git, Docker or the Keychain.

const CLI = fileURLToPath(new URL("./cli.mts", import.meta.url));

function repo(config: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), "cli-"));
  mkdirSync(join(root, ".sandcastle"));
  writeFileSync(join(root, ".sandcastle/config.json"), JSON.stringify(config));
  return root;
}

function cli(root: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [...process.execArgv, CLI, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

const valid = { project: "shop", keychain: { claudeToken: "c", githubToken: "g" } };

test("a config the harness cannot read, under a run that is starting: nothing is installed, exit 75 says why", () => {
  const root = repo({ ...valid, keyOfANewerHarness: true });
  // This test process stands for the launcher of run r3, still starting.
  const remove = writeStartMarker(root, "r3");
  try {
    const result = cli(root, ["start", "--run-id", "r7"]);
    assert.equal(result.status, 75, result.stderr);
    assert.match(result.stderr, /keyOfANewerHarness/);
    assert.match(result.stderr, /r3 \(starting\)/);
    assert.match(result.stderr, /start again later \(exit 75\)/);
    // The lock it took is let go.
    acquireDirLock(join(root, UPDATE_LOCK_PATH), { timeoutMs: 0 })();
  } finally {
    remove();
  }
  // With no run going on the config error stands, as before.
  const alone = cli(root, ["start", "--run-id", "r7"]);
  assert.equal(alone.status, 1, alone.stderr);
  assert.match(alone.stderr, /keyOfANewerHarness/);
});

test("a command that does not update the clone lets go of an update lock it was handed", () => {
  const root = repo(valid);
  const lock = acquireDirLock(join(root, UPDATE_LOCK_PATH));
  const result = cli(root, ["stop", "--run-id", "r7"], {
    [UPDATE_LOCK_ENV]: String(lock.generation),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No session sandcastle-shop-r7 running\./);
  assert.equal(lock.held(), false);
  assert.ok(existsSync(join(root, UPDATE_LOCK_PATH, `${lock.generation}.released`)));
});

test("a start that cannot get the update lock in time ends with the retry exit code", () => {
  const root = repo({ ...valid, keyOfANewerHarness: true });
  const lock = acquireDirLock(join(root, UPDATE_LOCK_PATH));
  try {
    const result = cli(root, ["check"], { SANDCASTLE_LOCK_WAIT_SECONDS: "1" });
    assert.equal(result.status, 75, result.stderr);
    assert.match(result.stderr, new RegExp(`held by process ${process.pid}`));
  } finally {
    lock();
  }
});

test("a start that waited for the lock while the install was replaced hands over to the launcher on disk, with the lock", async () => {
  // A copy of this harness that can be replaced under a waiting launcher.
  const harness = mkdtempSync(join(tmpdir(), "cli-harness-"));
  const here = fileURLToPath(new URL("..", import.meta.url));
  for (const name of ["src", "bin", "package.json"])
    cpSync(join(here, name), join(harness, name), { recursive: true });
  symlinkSync(join(here, "node_modules"), join(harness, "node_modules"));

  // The config error path: it takes the update lock and needs no git or Docker.
  const root = repo({ ...valid, keyOfANewerHarness: true });
  const lockDir = join(root, UPDATE_LOCK_PATH);
  const other = acquireDirLock(lockDir);
  const child = spawn("bash", [join(harness, "bin/sandcastle-loop"), "check"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stderr.on("data", (chunk) => (err += chunk));
  const waiting = new Promise<void>((resolve) => {
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("waiting for it")) resolve();
    });
  });
  await Promise.race([waiting, once(child, "exit")]);
  assert.match(
    out,
    new RegExp(`Another start \\(process ${process.pid}\\) is updating this clone`),
  );
  // The other start "installs" another harness, then lets go.
  appendFileSync(join(harness, "package.json"), "\n");
  other();
  const [code] = await once(child, "exit");

  assert.match(
    out,
    /Another start installed another harness while this one waited; restarting sandcastle-loop check/,
  );
  // The copy handed over to read the config again: the error is its own.
  assert.equal(code, 1, err);
  assert.match(err, /keyOfANewerHarness/);
  // It went on under the waiter's lock (generation 2) instead of taking a
  // third, and the lock is free afterwards.
  const generations = readdirSync(lockDir).filter((name) => name.endsWith(".json"));
  assert.deepEqual(generations.sort(), ["1.json", "2.json"]);
  assert.ok(existsSync(join(lockDir, "2.released")));
  acquireDirLock(lockDir, { timeoutMs: 0 })();
});

// The Dispatcher's commands (src/commands/): stdout is one JSON object, also
// for an error. tmux, gh and the other tools are stand-ins on PATH: no
// session is looked up or started on this machine.

const contract = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`../fixtures/contract/${name}.json`, import.meta.url), "utf8"));

const dispatched = {
  project: "h4contract",
  sandbox: "host",
  branchPrefix: "backlog",
  trustedAuthors: ["honzapav"],
  keychain: { claudeToken: "c", claudeTokens: { tempo: "c.tempo" }, githubToken: "g" },
};

const FAKE_GH = `#!/bin/sh
echo "$*" >> "$FAKE_GH_LOG"
case "$1 $2" in
  "api graphql") echo sandcastle-bot ;;
  "issue list")
    case "$*" in
      *"--label tracking"*) echo '[]' ;;
      *) echo '[{"number":14,"title":"Email the export","body":"","author":{"login":"honzapav"},"labels":[{"name":"ready-for-agent"}],"updatedAt":"2026-12-16T07:30:00Z"}]' ;;
    esac ;;
  "pr list") echo '[{"number":33,"headRefName":"backlog/issue-14","headRefOid":"a1","isCrossRepository":false,"closingIssuesReferences":[]}]' ;;
  *) exit 1 ;;
esac
`;

/** A PATH with stand-ins for the tools the launcher looks for; tmux has no session. */
function fakeTools(): { path: string; ghLog: string; tmuxLog: string } {
  const bin = mkdtempSync(join(tmpdir(), "cli-bin-"));
  const ghLog = join(bin, "gh.log");
  const tmuxLog = join(bin, "tmux.log");
  const tool = (name: string, script: string): void => {
    writeFileSync(join(bin, name), script);
    chmodSync(join(bin, name), 0o755);
  };
  tool("gh", FAKE_GH);
  tool("tmux", `#!/bin/sh\necho "$*" >> "${tmuxLog}"\nexit 1\n`);
  for (const name of ["claude", "docker", "security"]) tool(name, "#!/bin/sh\nexit 1\n");
  return { path: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, ghLog, tmuxLog };
}

function dispatch(root: string, args: string[], tools = fakeTools()) {
  const result = cli(root, args, { PATH: tools.path, FAKE_GH_LOG: tools.ghLog });
  const lines = result.stdout.split("\n").filter((line) => line !== "");
  return {
    ...result,
    lines,
    reply: (lines.length === 1 ? JSON.parse(lines[0]) : undefined) as
      | Record<string, unknown>
      | undefined,
    tools,
  };
}

const errorOf = (
  reply: Record<string, unknown> | undefined,
): { reason?: string; retryable?: boolean } =>
  (reply?.error ?? {}) as { reason?: string; retryable?: boolean };

const everything = (root: string): string[] =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();

test("status of a run nothing is on record for: one JSON object, state unknown, exit 0, nothing written", () => {
  const root = repo(dispatched);
  const before = everything(root);
  for (const flag of ["--run", "--run-id"]) {
    const result = dispatch(root, ["status", flag, "r99", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.reply, contract("status-unknown"));
    assert.equal(result.stdout, `${result.lines[0]}\n`);
  }
  assert.deepEqual(everything(root), before);
});

test("status of a run whose supervisor is gone without a result: failed, never working", () => {
  const root = repo(dispatched);
  const logs = join(root, ".sandcastle/logs/runs/r29");
  mkdirSync(logs, { recursive: true });
  // A pid no process has: the highest a pid can be is far below.
  const state = {
    schema: 1,
    runId: "r29",
    pid: 2 ** 30,
    pidStartedAt: null,
    startedAt: "2026-12-16T12:00:00.000Z",
    updatedAt: "2026-12-16T12:10:00.000Z",
    phase: "implement",
    branch: "backlog/issue-14",
    pr: { number: 33, url: "https://github.com/acme/shop/pull/33" },
    costUsd: 0.9,
    usage: null,
    account: null,
  };
  writeFileSync(join(logs, "state.json"), JSON.stringify(state));
  const result = dispatch(root, ["status", "--run", "r29", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.reply, {
    ...contract("status-failed"),
    reason: `The run's supervisor (process ${2 ** 30}) is gone and left no result.`,
  });
});

test("themes --json: one JSON object from four gh calls, and nothing written", () => {
  const root = repo(dispatched);
  const before = everything(root);
  const result = dispatch(root, ["themes", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.reply?.schema, 1);
  assert.equal(result.reply?.perRunDatabase, false);
  assert.deepEqual(result.reply?.themes, [
    {
      branch: "backlog/issue-14",
      issues: [
        {
          number: 14,
          title: "Email the export",
          labels: ["ready-for-agent"],
          author: "honzapav",
          updatedAt: "2026-12-16T07:30:00Z",
        },
      ],
      dependsOn: [],
      openPr: 33,
      workable: true,
      wait: null,
    },
  ]);
  const calls = readFileSync(result.tools.ghLog, "utf8").trim().split("\n");
  assert.equal(calls.length, 4, calls.join("\n"));
  assert.ok(!existsSync(result.tools.tmuxLog), "themes asks tmux nothing");
  assert.deepEqual(everything(root), before);
});

test("themes --json when GitHub cannot be read: exit 75 and a JSON error to repeat", () => {
  const root = repo(dispatched);
  const tools = fakeTools();
  writeFileSync(join(dirname(tools.ghLog), "gh"), "#!/bin/sh\nexit 1\n");
  const result = dispatch(root, ["themes", "--json"], tools);
  assert.equal(result.status, 75, result.stderr);
  assert.equal(errorOf(result.reply).reason, "github-unreadable");
  assert.equal(errorOf(result.reply).retryable, true);
});

test("run with arguments that are no run: exit 2 and a JSON error, nothing started", () => {
  const root = repo(dispatched);
  for (const [args, reason] of [
    [["run", "--run-id", "r27"], "usage"],
    [["run", "--theme", "backlog/issue-14"], "usage"],
    [["run", "--theme", "main", "--run-id", "r27"], "invalid-theme"],
    [
      ["run", "--theme", "backlog/issue-14", "--run-id", "r27", "--account", "nobody"],
      "unknown-account",
    ],
    [["run", "--theme", "backlog/issue-14", "--run-id", "seven"], "usage"],
  ] as const) {
    const result = dispatch(root, [...args]);
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.deepEqual(Object.keys(result.reply ?? {}), ["schema", "error"]);
    assert.equal(errorOf(result.reply).reason, reason);
    assert.ok(!existsSync(result.tools.tmuxLog), "no tmux call");
  }
  assert.ok(!existsSync(join(root, ".sandcastle/logs")));
});

test("run while another launcher is starting the same run: exit 75, reason run-starting, the other start's records untouched", () => {
  const root = repo(dispatched);
  const unmark = writeStartMarker(root, "r27");
  try {
    const result = dispatch(root, ["run", "--theme", "backlog/issue-14", "--run-id", "r27"]);
    assert.equal(result.status, 75, result.stderr);
    assert.deepEqual(result.reply, {
      schema: 1,
      error: {
        reason: "run-starting",
        message: `Run r27 is already being started by process ${process.pid}; wait for that start to end.`,
        retryable: true,
      },
    });
    assert.ok(!existsSync(join(root, ".sandcastle/logs/runs/r27/launch.json")));
    const calls = existsSync(result.tools.tmuxLog)
      ? readFileSync(result.tools.tmuxLog, "utf8")
      : "";
    assert.doesNotMatch(calls, /new-session/);
  } finally {
    unmark();
  }
});

test("stop --json on a run that never was, twice: exit 0 both times, the same reply, nothing to clean", () => {
  const root = repo(dispatched);
  const replies = [1, 2].map(() => {
    const result = dispatch(root, ["stop", "--run", "r99", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const calls = existsSync(result.tools.tmuxLog)
      ? readFileSync(result.tools.tmuxLog, "utf8")
      : "";
    assert.doesNotMatch(calls, /kill-session/);
    return result.reply;
  });
  assert.deepEqual(replies[0], replies[1]);
  assert.deepEqual(replies[0], {
    ...contract("status-unknown"),
    cleanup: { removed: [], left: [], skipped: [] },
  });
});

test("stop --json while the run is still being started: exit 75, reason run-starting", () => {
  const root = repo(dispatched);
  const unmark = writeStartMarker(root, "r27");
  try {
    const result = dispatch(root, ["stop", "--run", "r27", "--json"]);
    assert.equal(result.status, 75, result.stderr);
    assert.equal(errorOf(result.reply).reason, "run-starting");
  } finally {
    unmark();
  }
});

test("stop --json and status --json need a numbered run where r0 keeps no record", () => {
  const root = repo(dispatched);
  const result = dispatch(root, ["stop", "--json"]);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(errorOf(result.reply).reason, "usage");
});

test("a bare `run`, as the session of an older launcher calls it, is still the supervisor; so is `supervise`", () => {
  // Not a git repo and gh answers nothing: the supervisor ends at its first git call.
  for (const command of ["run", "supervise"]) {
    const root = repo(dispatched);
    const tools = fakeTools();
    writeFileSync(join(dirname(tools.ghLog), "gh"), "#!/bin/sh\nexit 1\n");
    const result = cli(root, [command], {
      PATH: tools.path,
      GH_TOKEN: "x",
      CLAUDE_CODE_OAUTH_TOKEN: "x",
      SANDCASTLE_BRANCH: "",
      SANDCASTLE_RUN_ID: "",
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /^\[loop /, command);
    assert.match(result.stdout, /The supervisor crashed: /);
    assert.doesNotMatch(result.stdout, /"schema"/);
  }
});
