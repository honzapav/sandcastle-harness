import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isLogin } from "./authors.mts";
import {
  EGRESS_PORT,
  type EgressConfig,
  type HostPort,
  hostPortName,
  isEgressHost,
} from "./egress.mts";
import type { GithubAppConfig } from "./githubapp.mts";
import type { HarnessUpdates } from "./install.mts";
import type { NotifyEvent } from "./notify.mts";
import { ALL_NOTIFY_EVENTS, isNotifyEvent } from "./notifygate.mts";
import type { ModelPrice } from "./pricing.mts";
import { DEFAULT_RUN_PORTS, type PortRange, RUN_PORT_SLOT } from "./run-ports.mts";
import { RESERVED_SECRET_NAMES, type SecretKind } from "./secrets.mts";
import { DEFAULT_MAIN_BRANCH } from "./settings.mts";
import type { TelemetryConfig } from "./telemetry.mts";
import type { WebhookConfig } from "./webhook.mts";

// Per-repo behaviour of the loop. Everything else (launcher, supervisor,
// prompt core) is shared and versioned in this package.
export interface HarnessConfig {
  /** Short id; tmux socket and session are `sandcastle-<project>`. */
  project: string;
  /**
   * Where the agent runs. `docker`: an isolated container over the bind-mounted
   * worktree (default). `host`: directly on the loop machine (no isolation),
   * for repos whose toolchain only exists there (Xcode, macOS SDKs).
   */
  sandbox: "docker" | "host";
  /** Docker image the agent runs in (`sandbox: docker`). Default `sandcastle:<project>`. */
  image: string;
  /** Build context of the image, relative to the repo root. Default `.sandcastle`. */
  dockerContext: string;
  /** macOS Keychain service names the loop reads its tokens from. */
  keychain: {
    /** Claude token used when `start` is given no profile. */
    claudeToken: string;
    /**
     * Claude token per profile, selected by `sandcastle-loop start <profile>`.
     * The profile decides which account the loop bills and logs against; it is
     * only a Keychain lookup, the agent itself never sees a profile directory.
     */
    claudeTokens: Record<string, string>;
    /** GitHub token of the loop; absent when `githubApp` gives it. */
    githubToken?: string;
    /**
     * Further secrets the agent needs, ENV_NAME -> Keychain service. Read by
     * the launcher inside the tmux command like the tokens and handed to the
     * agent as environment; never in config.json, argv or the log.
     */
    sandboxSecrets: Record<string, string>;
    /**
     * Secrets of the notify command, ENV_NAME -> Keychain service (e.g. the
     * ntfy topic): read like sandboxSecrets, handed to the notify command's
     * environment only, never the agent's.
     */
    notifySecrets: Record<string, string>;
  };
  /** Claude model id. `SANDCASTLE_MODEL` overrides at start. */
  model: string;
  /** Theme branches are `<branchPrefix>/tracking-<n>` and `<branchPrefix>/issue-<n>`. `SANDCASTLE_BRANCH` overrides. */
  branchPrefix: string;
  /** Iterations per run. `SANDCASTLE_MAX_ITERATIONS` overrides. */
  maxIterations: number;
  /** Runs per supervisor lifetime. `SANDCASTLE_MAX_RUNS` overrides. */
  maxRuns: number;
  /**
   * Wall-clock cap on the supervisor, in hours from its start or from the
   * last usage limit reset it waited for. maxRuns caps attempts, not time:
   * failure backoffs can stretch a loop over days. Past the deadline the loop
   * stops instead of starting a run or a backoff; a limit wait never stops
   * it, the deadline starts again after the reset. `SANDCASTLE_MAX_HOURS`
   * overrides; unset: no cap.
   */
  maxHours?: number;
  /**
   * Subscription window utilization, in percent, at which the loop stops
   * starting agent calls on an account and switches to the next one (or
   * waits for the reset). The loop never runs on extra usage; this keeps it
   * off the account before the window runs out mid-call. The 5-hour window
   * resets within hours, so it gets the wider margin; a 7-day window parked
   * early would keep the account off for days.
   */
  switchAccountAt: SwitchAccountAt;
  /** Agent idle timeout; long for repos whose first build is quiet for minutes. */
  idleTimeoutSeconds: number;
  /**
   * Wall-clock cap on one agent call (an issue iteration, a review, a fix
   * round, a batch plan). The idle timeout sees only silence; a call that
   * keeps talking is ended by this and counts as a failed call.
   */
  callTimeoutMinutes: number;
  /**
   * How far away the nearest account reset may be for a numbered run to wait
   * for it when every account is out. Further away the run ends, its work
   * saved, with outcome `account-limit`. An interactive loop always waits.
   */
  accountWaitMinutes: number;
  /**
   * Percentage of the context window Claude Code compacts at, written into
   * the agent's settings.json. Not nested under `sandbox`, which is the mode.
   */
  autoCompactWindow: number;
  /** Commands run inside the sandbox after `gh auth setup-git`, before the agent starts. */
  sandboxSetup: string[];
  /** Non-secret environment injected into the sandbox. */
  sandboxEnv: Record<string, string>;
  /** Host commands the launcher runs before the tmux session starts (e.g. a scratch DB). */
  hostPreStart: string[];
  /** Each hostPreStart command is killed, with everything it started, after this long. */
  hostPreStartTimeoutSeconds: number;
  /** Host commands run once when the loop ends or `stop` kills it (the scratch DB's shutdown). */
  hostPostStop: string[];
  /** Each hostPostStop command is killed, with everything it started, after this long. */
  hostPostStopTimeoutSeconds: number;
  /** GitHub labels the prompt queries. */
  labels: {
    ready: string;
    tracking: string;
    humanOnly: string;
    /** Added by the harness to an issue two consecutive iterations left unclosed; the prompt skips it. */
    blocked: string;
    /** Carried by every PR the agent opens, so the loop's output is countable. */
    agent: string;
    /** Added to every issue the agent closes, for the same reason. */
    closedByAgent: string;
    /** Added by a human to stop the merge pass; read by the batch summary, created when missing. */
    needsHuman: string;
    /** Added by a human to an issue the batch plan puts first, ahead of every other theme. */
    priority: string;
    /** On every issue the harness files for a review finding outside the PR's diff; created when missing. */
    needsTriage: string;
  };
  /**
   * Token prices in USD per million tokens, keyed by model id, overriding the
   * built-in table used for the cost estimate in loop.log.
   */
  pricing: Record<string, ModelPrice>;
  /** Commit message prefix; also the completion marker's grep key. */
  commitPrefix: string;
  /**
   * GitHub logins whose issue bodies and comments the prompts show the agent
   * and the reviewer; the agent's own login is always added. Unset: the repo
   * owner, resolved at start.
   */
  trustedAuthors?: string[];
  /**
   * Values for the optional sentences of the prompt core. A value that is
   * absent removes its sentence from the prompt, so no project carries a rule
   * that does not apply to it.
   */
  promptVars: {
    /** Runtimes every behaviour change has to work in (e.g. local Node and Cloudflare Workers). */
    runtimeTargets?: string[];
    /** Repo document with the lessons a migration or schema change must follow. */
    lessonsDoc?: string;
    /** Commands whose summary lines the PR body has to carry. */
    evidenceCommands?: string[];
  };
  /** Repo-relative path of the project section appended to the prompt core. */
  promptProject: string;
  /**
   * The repo's agent instruction file. Claude Code injects `CLAUDE.md` by
   * itself; any other name the prompt tells the agent to read once.
   */
  instructionsFile: string;
  /** Branch the agent branches from and merges back into via PR. */
  mainBranch: string;
  /** Launcher refuses to start unless the main working tree sits on mainBranch, clean, equal to origin. */
  requireMain: boolean;
  /**
   * How the repo's install follows harness releases. `latest`: at start the
   * launcher installs the newest release tag when it is newer than the running
   * copy; the pin in .sandcastle/package.json is only the floor. `pin`: the
   * loop runs exactly the pinned version (to hold a repo still or roll back).
   */
  harnessUpdates: HarnessUpdates;
  /**
   * Second phase: a review run as its own session, without the implementation
   * phase's context, on the account the loop was started with. A config
   * without the key gets DEFAULT_REVIEW; `"review": false` turns it off.
   */
  review?: {
    /**
     * Model the review falls back to, on the same account, when the review
     * model hits a usage limit. Unset: a limit ends the review.
     */
    fallbackModel?: string;
    /** Claude model for the review (a Fable reading an Opus's work, by default). */
    model: string;
    /** Repo-relative review prompt replacing the packaged `prompt/review.md`. */
    prompt?: string;
    /** `run` (default): review when a run's implementation phase ends. `issue`: after every issue. */
    when: "run" | "issue";
    /**
     * Most fix rounds per review phase, 0 to MAX_FIX_ROUNDS (config key
     * `maxFixRounds`; `fixRounds` is its name before 0.33). The first round
     * takes blocking and major findings and red checks back to the
     * implementation model on the same branch; a later round runs only for a
     * PR with a blocking finding or a red check left. After each round the PRs
     * are reviewed again; a PR with findings left at the end is marked ready
     * and left to the merge pass. 0: blocking findings become issues.
     */
    maxFixRounds: number;
  };
  /**
   * The batch plan's model: before each theme it proposes the order of the
   * workable themes from the issue texts, when the hard conditions (plan.mts)
   * leave more than one candidate. A config without the key gets
   * DEFAULT_PLAN; `"plan": false` orders by the rules alone.
   */
  plan?: {
    model: string;
  };
  /**
   * The GitHub App the loop works as, instead of `keychain.githubToken`: the
   * supervisor issues the App's installation tokens (one hour each) from its
   * private key and renews them while the loop runs.
   */
  githubApp?: GithubAppConfig;
  /** OTLP export of the agent's own metrics and events. Unset: no telemetry. */
  telemetry?: TelemetryConfig;
  /**
   * Shell command the supervisor runs on loop lifecycle events (run-started,
   * run-finished, complete, run-failed, limit-wait, stopped). Gets the event
   * in SANDCASTLE_EVENT/MESSAGE/PROJECT/BRANCH/RUN. Unset: no notifications.
   */
  notify?: string;
  /**
   * The events the `notify` command gets, replacing the default selection
   * (the loop's start, one message at its end, and what needs a human and
   * reaches no webhook). Unset: the default.
   */
  notifyEvents?: NotifyEvent[];
  /**
   * Second event target next to `notify`: every lifecycle event and a
   * heartbeat every 10 minutes, POSTed as JSON to `url` and signed with
   * HMAC-SHA256 (`X-Sandcastle-Signature`). The secret comes from the
   * Keychain, never from config.json. Unset: no webhook.
   */
  webhook?: WebhookConfig;
  /**
   * Docker mode: the agent container reaches the outside only through an
   * allowlist proxy (egress.mts). `enabled` defaults to true; `allow` adds
   * hosts to the defaults; `hostPorts` opens single host TCP ports.
   */
  egress: EgressConfig;
  /**
   * The repo's host commands and sandbox use the run's variables
   * (SANDCASTLE_RUN_ID, SANDCASTLE_DB_NAME, SANDCASTLE_DB_PORT,
   * SANDCASTLE_PORT_BASE; run-ports.mts), so every run brings up a database
   * of its own and several runs may go on at once. Default false: a start
   * without `--run-id` then reserves no ports and passes no variables.
   */
  perRunDatabase: boolean;
  /** Host ports the runs' ports are taken from. Default 21000-21999. */
  runPorts: PortRange;
}

export const CONFIG_PATH = ".sandcastle/config.json";
export const GENERATED_PROMPT_PATH = ".sandcastle/prompt.generated.md";
export const GENERATED_REVIEW_PROMPT_PATH = ".sandcastle/prompt.review.generated.md";
export const GENERATED_FIX_PROMPT_PATH = ".sandcastle/prompt.fix.generated.md";
export const GENERATED_PLAN_PROMPT_PATH = ".sandcastle/prompt.plan.generated.md";
export const LOOP_LOG_PATH = ".sandcastle/logs/loop.log";
/** Set by `start --review-only`: skip the implementation phase. */
export const REVIEW_ONLY_ENV = "SANDCASTLE_REVIEW_ONLY";
/** Claude Code config dir for `sandbox: host`: the agent must not see the machine's own profile. */
export const CLAUDE_HOME_PATH = ".sandcastle/claude-home";

/** Percent per subscription window; every window not named five_hour counts as a 7-day one. */
export interface SwitchAccountAt {
  fiveHour: number;
  sevenDay: number;
}

export class ConfigError extends Error {}

const DEFAULTS = {
  sandbox: "docker" as const,
  dockerContext: ".sandcastle",
  model: "claude-opus-5-6",
  branchPrefix: "backlog",
  maxIterations: 10,
  maxRuns: 24,
  switchAccountAt: { fiveHour: 85, sevenDay: 95 } as SwitchAccountAt,
  idleTimeoutSeconds: 1800,
  callTimeoutMinutes: 180,
  accountWaitMinutes: 15,
  autoCompactWindow: 750_000,
  sandboxSetup: [] as string[],
  sandboxEnv: {} as Record<string, string>,
  hostPreStart: [] as string[],
  hostPreStartTimeoutSeconds: 600,
  hostPostStop: [] as string[],
  hostPostStopTimeoutSeconds: 600,
  labels: {
    ready: "ready-for-agent",
    tracking: "ralph-tracking",
    humanOnly: "human-only",
    blocked: "agent-blocked",
    agent: "agent",
    closedByAgent: "closed-by-agent",
    needsHuman: "needs-human",
    priority: "priority",
    needsTriage: "needs-triage",
  },
  commitPrefix: "RALPH",
  promptProject: ".sandcastle/prompt.project.md",
  instructionsFile: "CLAUDE.md",
  mainBranch: DEFAULT_MAIN_BRANCH,
  requireMain: true,
  harnessUpdates: "latest" as HarnessUpdates,
};

/** The review phase a config without a `review` key gets. */
const DEFAULT_REVIEW = {
  model: "fable",
  fallbackModel: "opus",
  when: "run",
  maxFixRounds: 1,
} as const;

/** Upper bound of review.maxFixRounds: a finding two fixes did not clear needs a human. */
const MAX_FIX_ROUNDS = 2;

/** The batch plan a config without a `plan` key gets. */
const DEFAULT_PLAN = { model: "sonnet" } as const;

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

// Every key config.json may carry, per block. A key outside its list is a
// typo or a field from another harness version; silently ignoring it means
// the loop runs with a default the operator believes they overrode.
// `keychain.claudeTokens` and `pricing` are free-form maps and are not listed;
// the values of `pricing` are.
export const KNOWN_KEYS = {
  "": [
    "project",
    "sandbox",
    "image",
    "dockerContext",
    "keychain",
    "model",
    "branchPrefix",
    "maxIterations",
    "maxRuns",
    "maxHours",
    "switchAccountAt",
    "idleTimeoutSeconds",
    "callTimeoutMinutes",
    "accountWaitMinutes",
    "autoCompactWindow",
    "sandboxSetup",
    "sandboxEnv",
    "hostPreStart",
    "hostPreStartTimeoutSeconds",
    "hostPostStop",
    "hostPostStopTimeoutSeconds",
    "labels",
    "pricing",
    "commitPrefix",
    "trustedAuthors",
    "promptVars",
    "promptProject",
    "instructionsFile",
    "mainBranch",
    "requireMain",
    "harnessUpdates",
    "review",
    "plan",
    "githubApp",
    "telemetry",
    "notify",
    "notifyEvents",
    "webhook",
    "egress",
    "perRunDatabase",
    "runPorts",
  ],
  keychain: ["claudeToken", "claudeTokens", "githubToken", "sandboxSecrets", "notifySecrets"],
  labels: [
    "ready",
    "tracking",
    "humanOnly",
    "blocked",
    "agent",
    "closedByAgent",
    "needsHuman",
    "priority",
    "needsTriage",
  ],
  price: ["input", "output", "cacheWrite", "cacheRead"],
  promptVars: ["runtimeTargets", "lessonsDoc", "evidenceCommands"],
  review: ["model", "fallbackModel", "prompt", "when", "maxFixRounds", "fixRounds"],
  plan: ["model"],
  githubApp: ["slug", "appId", "installationId", "privateKeyKeychainService", "repositories"],
  telemetry: ["endpoint", "headerKeychainService", "resourceAttributes", "logUserPrompts"],
  webhook: ["url", "secretKeychainService"],
  egress: ["enabled", "allow", "hostPorts"],
  runPorts: ["from", "to"],
} as const;

function rejectUnknownKeys(
  value: Record<string, unknown>,
  known: readonly string[],
  section: string,
): void {
  const unknown = Object.keys(value).filter((key) => !known.includes(key));
  if (unknown.length === 0) return;
  const where = section === "" ? "config" : section;
  const names = unknown.map((key) => (section === "" ? key : `${section}.${key}`)).join(", ");
  throw new ConfigError(
    `unknown ${where} key${unknown.length > 1 ? "s" : ""}: ${names} (known: ${known.join(", ")})`,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown, key: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.trim() === "")) {
    throw new ConfigError(`${key} must be an array of non-empty strings`);
  }
  return value as string[];
}

function positiveInt(value: unknown, key: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`${key} must be a positive integer`);
  }
  return value;
}

function positiveNumber(value: unknown, key: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new ConfigError(`${key} must be a positive number`);
  }
  return value;
}

// Claude Code reads `autoCompactWindow` as a size in tokens, at least 100k.
// A value of 1 to 99 is the percentage of a 1M window left at compaction that
// configs written before 0.32 hold; it becomes the size it stood for (25 ->
// 750 000), so those configs keep working.
const MIN_COMPACT_WINDOW = 100_000;
const LEGACY_WINDOW = 1_000_000;

function compactWindow(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ConfigError("autoCompactWindow must be a whole number of tokens, at least 100000");
  }
  if (value <= 99) return Math.max(MIN_COMPACT_WINDOW, (LEGACY_WINDOW * (100 - value)) / 100);
  if (value < MIN_COMPACT_WINDOW) {
    throw new ConfigError(
      `autoCompactWindow is a size in tokens of at least ${MIN_COMPACT_WINDOW} (or, as before, a percentage of 1 to 99); got ${value}`,
    );
  }
  return value;
}

function switchPercentage(value: unknown, key: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 100) {
    throw new ConfigError(`${key} must be an integer percentage between 1 and 100`);
  }
  return value;
}

/** A number sets both windows; an object sets either or both. */
function switchAccountAt(value: unknown, fallback: SwitchAccountAt): SwitchAccountAt {
  if (value === undefined) return fallback;
  if (typeof value === "number") {
    const both = switchPercentage(value, "switchAccountAt", fallback.fiveHour);
    return { fiveHour: both, sevenDay: both };
  }
  if (!isRecord(value))
    throw new ConfigError("switchAccountAt must be a percentage or { fiveHour, sevenDay }");
  for (const key of Object.keys(value))
    if (key !== "fiveHour" && key !== "sevenDay")
      throw new ConfigError(`switchAccountAt has unknown key '${key}' (fiveHour, sevenDay)`);
  return {
    fiveHour: switchPercentage(value.fiveHour, "switchAccountAt.fiveHour", fallback.fiveHour),
    sevenDay: switchPercentage(value.sevenDay, "switchAccountAt.sevenDay", fallback.sevenDay),
  };
}

function claudeTokens(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value))
    throw new ConfigError(
      "keychain.claudeTokens must be an object of profile -> Keychain service name",
    );
  const out: Record<string, string> = {};
  for (const [profile, service] of Object.entries(value)) {
    if (!ID_RE.test(profile)) {
      throw new ConfigError(
        `keychain.claudeTokens key '${profile}' must match /^[a-z0-9][a-z0-9-]*$/ (it is typed as a start argument)`,
      );
    }
    out[profile] = nonEmptyString(service, `keychain.claudeTokens.${profile}`);
  }
  return out;
}

const SECRET_NAME_RE = /^[A-Z_]+$/;

function secrets(value: unknown, field: SecretKind): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value))
    throw new ConfigError(
      `keychain.${field} must be an object of ENV_NAME -> Keychain service name`,
    );
  const out: Record<string, string> = {};
  for (const [name, service] of Object.entries(value)) {
    if (!SECRET_NAME_RE.test(name)) {
      throw new ConfigError(
        `keychain.${field} key '${name}' must match /^[A-Z_]+$/ (it is an environment variable name)`,
      );
    }
    if (RESERVED_SECRET_NAMES.includes(name)) {
      throw new ConfigError(
        `keychain.${field}.${name} is set by the harness itself (keychain.claudeToken, keychain.githubToken)`,
      );
    }
    // The notify command's own variables (SANDCASTLE_EVENT, ...) win anyway.
    if (field === "notifySecrets" && name.startsWith("SANDCASTLE_")) {
      throw new ConfigError(
        `keychain.notifySecrets.${name}: SANDCASTLE_* names are the harness's own notify variables`,
      );
    }
    out[name] = nonEmptyString(service, `keychain.${field}.${name}`);
  }
  return out;
}

function priceNumber(value: unknown, key: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new ConfigError(`${key} must be a non-negative number (USD per million tokens)`);
  }
  return value;
}

function pricing(value: unknown): Record<string, ModelPrice> {
  if (value === undefined) return {};
  if (!isRecord(value))
    throw new ConfigError(
      "pricing must be an object of model id -> { input, output, cacheWrite?, cacheRead? }",
    );
  const out: Record<string, ModelPrice> = {};
  for (const [model, price] of Object.entries(value)) {
    if (!isRecord(price))
      throw new ConfigError(`pricing.${model} must be an object with input and output`);
    rejectUnknownKeys(price, KNOWN_KEYS.price, `pricing.${model}`);
    out[model] = {
      input: priceNumber(price.input, `pricing.${model}.input`),
      output: priceNumber(price.output, `pricing.${model}.output`),
      ...(price.cacheWrite === undefined
        ? {}
        : { cacheWrite: priceNumber(price.cacheWrite, `pricing.${model}.cacheWrite`) }),
      ...(price.cacheRead === undefined
        ? {}
        : { cacheRead: priceNumber(price.cacheRead, `pricing.${model}.cacheRead`) }),
    };
  }
  return out;
}

// The prompt puts these values into shell commands the agent's sandbox runs
// (`gh issue list --label <ready>`, `git log --grep="<prefix>"`): a space or
// a shell character in one fails every run at the prompt, so it is refused here.
function shellWord(value: string, key: string): string {
  if (!/^[A-Za-z0-9._:/@+-]+$/.test(value))
    throw new ConfigError(
      `${key} must be one word of letters, digits and . _ : / @ + - (the prompt uses it in shell commands); got ${JSON.stringify(value)}`,
    );
  return value;
}

function quotedShellText(value: string, key: string): string {
  if (/[\s"'`$\\]/.test(value))
    throw new ConfigError(
      `${key} must not hold whitespace, quotes, a backtick, $ or \\ (the prompt uses it in shell commands); got ${JSON.stringify(value)}`,
    );
  return value;
}

function secretLooking(key: string, where: string): void {
  // A whole word of the name, so MAX_THINKING_TOKENS is a setting and GH_TOKEN a secret.
  if (
    /(?:^|_)(?:TOKEN|SECRET|PASSWORD|KEY)(?:_|$)/i.test(key) ||
    /(?:Token|Secret|Password|Key)$/.test(key)
  ) {
    throw new ConfigError(
      `${where}.${key} looks like a secret; secrets live in the Keychain, not in config.json`,
    );
  }
}

function review(value: unknown): HarnessConfig["review"] {
  if (value === undefined) return { ...DEFAULT_REVIEW };
  if (value === false) return undefined;
  if (!isRecord(value))
    throw new ConfigError("review must be an object with a model, or false to turn the review off");
  if (value.profile !== undefined) {
    throw new ConfigError(
      "review.profile is gone (0.7.0): the review runs on the account the loop was started with. Delete review.profile from " +
        CONFIG_PATH +
        ".",
    );
  }
  rejectUnknownKeys(value, KNOWN_KEYS.review, "review");
  const when = value.when === undefined ? "run" : value.when;
  if (when !== "run" && when !== "issue")
    throw new ConfigError('review.when must be "run" or "issue"');
  if (value.maxFixRounds !== undefined && value.fixRounds !== undefined)
    throw new ConfigError(
      "review.fixRounds is the old name of review.maxFixRounds; keep review.maxFixRounds only",
    );
  const key = value.fixRounds === undefined ? "maxFixRounds" : "fixRounds";
  const maxFixRounds = value[key] === undefined ? DEFAULT_REVIEW.maxFixRounds : value[key];
  if (
    typeof maxFixRounds !== "number" ||
    !Number.isInteger(maxFixRounds) ||
    maxFixRounds < 0 ||
    maxFixRounds > MAX_FIX_ROUNDS
  )
    throw new ConfigError(`review.${key} must be an integer from 0 to ${MAX_FIX_ROUNDS}`);
  return {
    model: nonEmptyString(value.model, "review.model"),
    ...(value.fallbackModel === undefined
      ? {}
      : { fallbackModel: nonEmptyString(value.fallbackModel, "review.fallbackModel") }),
    ...(value.prompt === undefined
      ? {}
      : { prompt: nonEmptyString(value.prompt, "review.prompt") }),
    when,
    maxFixRounds,
  };
}

function plan(value: unknown): HarnessConfig["plan"] {
  if (value === undefined) return { ...DEFAULT_PLAN };
  if (value === false) return undefined;
  if (!isRecord(value))
    throw new ConfigError(
      "plan must be an object with a model, or false to order themes by the rules alone",
    );
  rejectUnknownKeys(value, KNOWN_KEYS.plan, "plan");
  return { model: nonEmptyString(value.model, "plan.model") };
}

function notifyEvents(value: unknown): NotifyEvent[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new ConfigError("notifyEvents must be an array of event names");
  const unknown = value.filter((name) => !isNotifyEvent(name));
  if (unknown.length > 0)
    throw new ConfigError(
      `notifyEvents: unknown event ${unknown.map((name) => JSON.stringify(name)).join(", ")}; the events are ${ALL_NOTIFY_EVENTS.join(", ")}`,
    );
  return [...new Set(value as NotifyEvent[])];
}

function webhook(value: unknown): WebhookConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value))
    throw new ConfigError("webhook must be an object with url and secretKeychainService");
  if (value.secret !== undefined) {
    throw new ConfigError(
      "webhook secrets are read from the Keychain (webhook.secretKeychainService), never from config.json",
    );
  }
  rejectUnknownKeys(value, KNOWN_KEYS.webhook, "webhook");
  const url = nonEmptyString(value.url, "webhook.url");
  if (!/^https?:\/\//.test(url)) throw new ConfigError("webhook.url must be an http(s) URL");
  return {
    url,
    secretKeychainService: nonEmptyString(
      value.secretKeychainService,
      "webhook.secretKeychainService",
    ),
  };
}

function numericId(value: unknown, key: string): string {
  const id = typeof value === "number" ? String(value) : nonEmptyString(value, key);
  if (!/^[0-9]+$/.test(id)) throw new ConfigError(`${key} must be a numeric id`);
  return id;
}

function githubApp(value: unknown): GithubAppConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value))
    throw new ConfigError(
      "githubApp must be an object with slug, appId, installationId and privateKeyKeychainService",
    );
  rejectUnknownKeys(value, KNOWN_KEYS.githubApp, "githubApp");
  const slug = nonEmptyString(value.slug, "githubApp.slug");
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(slug))
    throw new ConfigError(
      "githubApp.slug must be the App's slug (lowercase letters, digits, hyphens)",
    );
  return {
    slug,
    appId: numericId(value.appId, "githubApp.appId"),
    installationId: numericId(value.installationId, "githubApp.installationId"),
    privateKeyKeychainService: nonEmptyString(
      value.privateKeyKeychainService,
      "githubApp.privateKeyKeychainService",
    ),
    ...(value.repositories === undefined
      ? {}
      : { repositories: repositoryNames(value.repositories) }),
  };
}

function repositoryNames(value: unknown): string[] {
  const names = stringList(value, "githubApp.repositories");
  for (const name of names)
    if (!/^[A-Za-z0-9._-]+$/.test(name))
      throw new ConfigError(
        `githubApp.repositories holds repo names without the owner (letters, digits, '.', '_', '-'); got ${JSON.stringify(name)}`,
      );
  return names;
}

// One GitHub identity per loop: a token beside an App would leave which one
// the agent works as to the order of the code.
function githubToken(value: unknown, app: GithubAppConfig | undefined): string | undefined {
  if (app === undefined) return nonEmptyString(value, "keychain.githubToken");
  if (value !== undefined)
    throw new ConfigError(
      "keychain.githubToken and githubApp exclude each other: drop keychain.githubToken to work as the App",
    );
  return undefined;
}

function telemetry(value: unknown): TelemetryConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value))
    throw new ConfigError("telemetry must be an object with endpoint and headerKeychainService");
  const endpoint = nonEmptyString(value.endpoint, "telemetry.endpoint");
  if (!/^https?:\/\//.test(endpoint))
    throw new ConfigError("telemetry.endpoint must be an http(s) URL");
  const attributesRaw = value.resourceAttributes === undefined ? {} : value.resourceAttributes;
  if (!isRecord(attributesRaw) || Object.values(attributesRaw).some((v) => typeof v !== "string")) {
    throw new ConfigError("telemetry.resourceAttributes must be an object of string values");
  }
  for (const key of Object.keys(attributesRaw)) secretLooking(key, "telemetry.resourceAttributes");
  if (value.headers !== undefined || value.header !== undefined) {
    throw new ConfigError(
      "telemetry headers are read from the Keychain (telemetry.headerKeychainService), never from config.json",
    );
  }
  rejectUnknownKeys(value, KNOWN_KEYS.telemetry, "telemetry");
  const logUserPrompts = value.logUserPrompts === undefined ? false : value.logUserPrompts;
  if (typeof logUserPrompts !== "boolean")
    throw new ConfigError("telemetry.logUserPrompts must be a boolean");
  return {
    endpoint,
    headerKeychainService: nonEmptyString(
      value.headerKeychainService,
      "telemetry.headerKeychainService",
    ),
    resourceAttributes: attributesRaw as Record<string, string>,
    logUserPrompts,
  };
}

function egress(value: unknown, perRunDatabase: boolean): EgressConfig {
  if (value === undefined) return { enabled: true, allow: [], hostPorts: [] };
  if (!isRecord(value))
    throw new ConfigError("egress must be an object with enabled, allow and/or hostPorts");
  rejectUnknownKeys(value, KNOWN_KEYS.egress, "egress");
  const enabled = value.enabled === undefined ? true : value.enabled;
  if (typeof enabled !== "boolean") throw new ConfigError("egress.enabled must be a boolean");
  const allow = stringList(value.allow, "egress.allow");
  const invalid = allow.filter((host) => !isEgressHost(host));
  if (invalid.length > 0)
    throw new ConfigError(
      `egress.allow: not a host name (host, *.domain or .domain; no scheme, port or path): ${invalid.join(", ")}`,
    );
  return { enabled, allow, hostPorts: hostPorts(value.hostPorts, enabled, perRunDatabase) };
}

const isTcpPort = (p: unknown): boolean =>
  typeof p === "number" && Number.isInteger(p) && p >= 1 && p <= 65535;

function hostPorts(value: unknown, enabled: boolean, perRunDatabase: boolean): HostPort[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.some((p) => !isTcpPort(p) && (typeof p !== "string" || hostPortName(p) === undefined))
  )
    throw new ConfigError(
      "egress.hostPorts must be an array of TCP ports (1-65535) or names of the run's ports ($SANDCASTLE_DB_PORT, $SANDCASTLE_PORT_BASE, $SANDCASTLE_PORT_BASE+1 to +9)",
    );
  const distinct = new Set(value.map((p) => (typeof p === "string" ? hostPortName(p) : p)));
  if (distinct.size !== value.length) throw new ConfigError("egress.hostPorts lists a port twice");
  if (!perRunDatabase && value.some((p) => typeof p === "string"))
    throw new ConfigError(
      "egress.hostPorts names a port of the run, which needs perRunDatabase: true (a start without --run-id reserves ports only then)",
    );
  if (value.includes(EGRESS_PORT))
    throw new ConfigError(`egress.hostPorts cannot forward ${EGRESS_PORT}, the proxy's own port`);
  if (!enabled && value.length > 0)
    throw new ConfigError(
      "egress.hostPorts needs the egress fence on; with egress.enabled false the container reaches the host directly",
    );
  return value as HostPort[];
}

function booleanOr(value: unknown, fallback: boolean, name: string): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new ConfigError(`${name} must be a boolean`);
  return value;
}

function runPorts(value: unknown): PortRange {
  if (value === undefined) return { ...DEFAULT_RUN_PORTS };
  if (!isRecord(value)) throw new ConfigError("runPorts must be an object with from and to");
  rejectUnknownKeys(value, KNOWN_KEYS.runPorts, "runPorts");
  const { from, to } = value;
  if (![from, to].every((p) => isTcpPort(p) && (p as number) >= 1024))
    throw new ConfigError("runPorts.from and runPorts.to must be TCP ports from 1024 to 65535");
  if ((to as number) - (from as number) + 1 < RUN_PORT_SLOT)
    throw new ConfigError(
      `runPorts must hold at least ${RUN_PORT_SLOT} ports (one run), from below to`,
    );
  return { from: from as number, to: to as number };
}

function trustedAuthors(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  const list = stringList(value, "trustedAuthors");
  if (list.length === 0)
    throw new ConfigError(
      "trustedAuthors must name at least one GitHub login; leave it out for the repo owner",
    );
  const invalid = list.filter((login) => !isLogin(login));
  if (invalid.length > 0)
    throw new ConfigError(`trustedAuthors: not a GitHub login: ${invalid.join(", ")}`);
  return list;
}

function promptVars(value: unknown): HarnessConfig["promptVars"] {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new ConfigError("promptVars must be an object");
  rejectUnknownKeys(value, KNOWN_KEYS.promptVars, "promptVars");
  const out: HarnessConfig["promptVars"] = {};
  if (value.runtimeTargets !== undefined) {
    const list = stringList(value.runtimeTargets, "promptVars.runtimeTargets");
    if (list.length > 0) out.runtimeTargets = list;
  }
  if (value.lessonsDoc !== undefined)
    out.lessonsDoc = nonEmptyString(value.lessonsDoc, "promptVars.lessonsDoc");
  if (value.evidenceCommands !== undefined) {
    const list = stringList(value.evidenceCommands, "promptVars.evidenceCommands");
    if (list.length > 0) out.evidenceCommands = list;
  }
  return out;
}

function nonEmptyString(value: unknown, key: string, fallback?: string): string {
  if (value === undefined) {
    if (fallback !== undefined) return fallback;
    throw new ConfigError(`${key} is required`);
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigError(`${key} must be a non-empty string`);
  }
  return value;
}

function harnessUpdates(value: unknown): HarnessUpdates {
  if (value === undefined) return DEFAULTS.harnessUpdates;
  if (value !== "latest" && value !== "pin")
    throw new ConfigError('harnessUpdates must be "latest" or "pin"');
  return value;
}

/** Validates a parsed config object and fills defaults. */
export function normalizeConfig(raw: unknown): HarnessConfig {
  if (!isRecord(raw)) throw new ConfigError("config must be a JSON object");
  rejectUnknownKeys(raw, KNOWN_KEYS[""], "");

  const project = nonEmptyString(raw.project, "project");
  if (!ID_RE.test(project)) {
    throw new ConfigError("project must match /^[a-z0-9][a-z0-9-]*$/ (it names the tmux socket)");
  }

  const keychainRaw = raw.keychain;
  if (!isRecord(keychainRaw))
    throw new ConfigError("keychain must be an object with claudeToken and githubToken");
  rejectUnknownKeys(keychainRaw, KNOWN_KEYS.keychain, "keychain");
  const app = githubApp(raw.githubApp);
  const keychain = {
    claudeToken: nonEmptyString(
      keychainRaw.claudeToken,
      "keychain.claudeToken",
      "sandcastle.claude-code.oauth-token",
    ),
    claudeTokens: claudeTokens(keychainRaw.claudeTokens),
    githubToken: githubToken(keychainRaw.githubToken, app),
    sandboxSecrets: secrets(keychainRaw.sandboxSecrets, "sandboxSecrets"),
    notifySecrets: secrets(keychainRaw.notifySecrets, "notifySecrets"),
  };

  const labelsRaw = raw.labels === undefined ? {} : raw.labels;
  if (!isRecord(labelsRaw)) throw new ConfigError("labels must be an object");
  rejectUnknownKeys(labelsRaw, KNOWN_KEYS.labels, "labels");
  const labels = {
    ready: shellWord(
      nonEmptyString(labelsRaw.ready, "labels.ready", DEFAULTS.labels.ready),
      "labels.ready",
    ),
    tracking: shellWord(
      nonEmptyString(labelsRaw.tracking, "labels.tracking", DEFAULTS.labels.tracking),
      "labels.tracking",
    ),
    humanOnly: shellWord(
      nonEmptyString(labelsRaw.humanOnly, "labels.humanOnly", DEFAULTS.labels.humanOnly),
      "labels.humanOnly",
    ),
    blocked: shellWord(
      nonEmptyString(labelsRaw.blocked, "labels.blocked", DEFAULTS.labels.blocked),
      "labels.blocked",
    ),
    agent: shellWord(
      nonEmptyString(labelsRaw.agent, "labels.agent", DEFAULTS.labels.agent),
      "labels.agent",
    ),
    closedByAgent: shellWord(
      nonEmptyString(
        labelsRaw.closedByAgent,
        "labels.closedByAgent",
        DEFAULTS.labels.closedByAgent,
      ),
      "labels.closedByAgent",
    ),
    needsHuman: shellWord(
      nonEmptyString(labelsRaw.needsHuman, "labels.needsHuman", DEFAULTS.labels.needsHuman),
      "labels.needsHuman",
    ),
    priority: shellWord(
      nonEmptyString(labelsRaw.priority, "labels.priority", DEFAULTS.labels.priority),
      "labels.priority",
    ),
    needsTriage: shellWord(
      nonEmptyString(labelsRaw.needsTriage, "labels.needsTriage", DEFAULTS.labels.needsTriage),
      "labels.needsTriage",
    ),
  };

  const sandboxEnvRaw = raw.sandboxEnv === undefined ? {} : raw.sandboxEnv;
  if (!isRecord(sandboxEnvRaw) || Object.values(sandboxEnvRaw).some((v) => typeof v !== "string")) {
    throw new ConfigError("sandboxEnv must be an object of string values");
  }
  for (const key of Object.keys(sandboxEnvRaw)) secretLooking(key, "sandboxEnv");

  const sandbox = raw.sandbox === undefined ? DEFAULTS.sandbox : raw.sandbox;
  if (sandbox !== "docker" && sandbox !== "host")
    throw new ConfigError('sandbox must be "docker" or "host"');

  const perRunDatabase = booleanOr(raw.perRunDatabase, false, "perRunDatabase");

  const requireMain = raw.requireMain === undefined ? DEFAULTS.requireMain : raw.requireMain;
  if (typeof requireMain !== "boolean") throw new ConfigError("requireMain must be a boolean");

  return {
    project,
    sandbox,
    image: nonEmptyString(raw.image, "image", `sandcastle:${project}`),
    dockerContext: nonEmptyString(raw.dockerContext, "dockerContext", DEFAULTS.dockerContext),
    keychain,
    model: nonEmptyString(raw.model, "model", DEFAULTS.model),
    branchPrefix: nonEmptyString(raw.branchPrefix, "branchPrefix", DEFAULTS.branchPrefix),
    maxIterations: positiveInt(raw.maxIterations, "maxIterations", DEFAULTS.maxIterations),
    maxRuns: positiveInt(raw.maxRuns, "maxRuns", DEFAULTS.maxRuns),
    maxHours: positiveNumber(raw.maxHours, "maxHours"),
    switchAccountAt: switchAccountAt(raw.switchAccountAt, DEFAULTS.switchAccountAt),
    idleTimeoutSeconds: positiveInt(
      raw.idleTimeoutSeconds,
      "idleTimeoutSeconds",
      DEFAULTS.idleTimeoutSeconds,
    ),
    callTimeoutMinutes: positiveInt(
      raw.callTimeoutMinutes,
      "callTimeoutMinutes",
      DEFAULTS.callTimeoutMinutes,
    ),
    accountWaitMinutes: positiveInt(
      raw.accountWaitMinutes,
      "accountWaitMinutes",
      DEFAULTS.accountWaitMinutes,
    ),
    autoCompactWindow: compactWindow(raw.autoCompactWindow, DEFAULTS.autoCompactWindow),
    sandboxSetup: stringList(raw.sandboxSetup, "sandboxSetup"),
    sandboxEnv: sandboxEnvRaw as Record<string, string>,
    hostPreStart: stringList(raw.hostPreStart, "hostPreStart"),
    hostPreStartTimeoutSeconds: positiveInt(
      raw.hostPreStartTimeoutSeconds,
      "hostPreStartTimeoutSeconds",
      DEFAULTS.hostPreStartTimeoutSeconds,
    ),
    hostPostStop: stringList(raw.hostPostStop, "hostPostStop"),
    hostPostStopTimeoutSeconds: positiveInt(
      raw.hostPostStopTimeoutSeconds,
      "hostPostStopTimeoutSeconds",
      DEFAULTS.hostPostStopTimeoutSeconds,
    ),
    labels,
    pricing: pricing(raw.pricing),
    commitPrefix: quotedShellText(
      nonEmptyString(raw.commitPrefix, "commitPrefix", DEFAULTS.commitPrefix),
      "commitPrefix",
    ),
    trustedAuthors: trustedAuthors(raw.trustedAuthors),
    promptVars: promptVars(raw.promptVars),
    promptProject: nonEmptyString(raw.promptProject, "promptProject", DEFAULTS.promptProject),
    instructionsFile: nonEmptyString(
      raw.instructionsFile,
      "instructionsFile",
      DEFAULTS.instructionsFile,
    ),
    mainBranch: shellWord(
      nonEmptyString(raw.mainBranch, "mainBranch", DEFAULTS.mainBranch),
      "mainBranch",
    ),
    requireMain,
    harnessUpdates: harnessUpdates(raw.harnessUpdates),
    review: review(raw.review),
    plan: plan(raw.plan),
    githubApp: app,
    telemetry: telemetry(raw.telemetry),
    notify: raw.notify === undefined ? undefined : nonEmptyString(raw.notify, "notify"),
    notifyEvents: notifyEvents(raw.notifyEvents),
    webhook: webhook(raw.webhook),
    egress: egress(raw.egress, perRunDatabase),
    perRunDatabase,
    runPorts: runPorts(raw.runPorts),
  };
}

/** Reads and validates `<repoRoot>/.sandcastle/config.json`. */
/**
 * `harnessUpdates` as config.json asks for it, read without validating the
 * rest, for a config this harness version cannot load. Anything but "pin"
 * counts as the default.
 */
export function requestedHarnessUpdates(repoRoot: string = process.cwd()): HarnessUpdates {
  try {
    const raw = JSON.parse(readFileSync(resolve(repoRoot, CONFIG_PATH), "utf8"));
    return raw?.harnessUpdates === "pin" ? "pin" : "latest";
  } catch {
    return DEFAULTS.harnessUpdates;
  }
}

export function loadConfig(repoRoot: string = process.cwd()): HarnessConfig {
  const path = resolve(repoRoot, CONFIG_PATH);
  if (!existsSync(path)) {
    throw new ConfigError(
      `${CONFIG_PATH} not found; run from the repo root (template: templates/config.json in the harness package)`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new ConfigError(`${CONFIG_PATH} is not valid JSON: ${(e as Error).message}`);
  }
  return normalizeConfig(parsed);
}

/** Run-time knobs: environment variables override config values. */
export function applyEnvOverrides(
  config: HarnessConfig,
  env: NodeJS.ProcessEnv = process.env,
): HarnessConfig {
  const out = { ...config };
  if (env.SANDCASTLE_MODEL) out.model = env.SANDCASTLE_MODEL;
  if (env.SANDCASTLE_MAX_ITERATIONS)
    out.maxIterations = positiveInt(
      Number(env.SANDCASTLE_MAX_ITERATIONS),
      "SANDCASTLE_MAX_ITERATIONS",
      config.maxIterations,
    );
  if (env.SANDCASTLE_MAX_RUNS)
    out.maxRuns = positiveInt(
      Number(env.SANDCASTLE_MAX_RUNS),
      "SANDCASTLE_MAX_RUNS",
      config.maxRuns,
    );
  if (env.SANDCASTLE_MAX_HOURS)
    out.maxHours = positiveNumber(Number(env.SANDCASTLE_MAX_HOURS), "SANDCASTLE_MAX_HOURS");
  return out;
}

/** Batch branch for today unless `SANDCASTLE_BRANCH` pins one (multi-day batches). */
export function batchBranch(
  config: HarnessConfig,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): string {
  if (env.SANDCASTLE_BRANCH) return env.SANDCASTLE_BRANCH;
  const today = now.toLocaleDateString("sv-SE"); // YYYY-MM-DD
  return `${config.branchPrefix}/${today}`;
}

/**
 * Keychain service holding the Claude token for this start. No profile keeps
 * today's single-entry behaviour; a profile must be one this repo declares,
 * so a typo cannot silently fall back to another account's token.
 */
export function resolveClaudeTokenService(config: HarnessConfig, profile?: string): string {
  if (profile === undefined) return config.keychain.claudeToken;
  const known = Object.keys(config.keychain.claudeTokens);
  if (known.length === 0) {
    throw new ConfigError(
      `No profiles configured: add keychain.claudeTokens to ${CONFIG_PATH} before starting with '${profile}'.`,
    );
  }
  const service = config.keychain.claudeTokens[profile];
  if (service === undefined) {
    throw new ConfigError(`Unknown profile '${profile}'. Configured: ${known.sort().join(", ")}.`);
  }
  return service;
}

/**
 * The Claude accounts a loop may run on, in the order it tries them: the
 * start profile's token first, then every other profile in config order. A
 * service listed twice is one account. Without claudeTokens it is the start
 * token alone, and a limit means waiting for its reset.
 */
export function claudeAccountOrder(
  config: HarnessConfig,
  profile?: string,
  startService: string = resolveClaudeTokenService(config, profile),
): { name: string; service: string }[] {
  const start = { name: profile ?? "default", service: startService };
  const order = [start];
  for (const [name, service] of Object.entries(config.keychain.claudeTokens)) {
    if (order.some((account) => account.service === service)) continue;
    order.push({ name, service });
  }
  return order;
}
