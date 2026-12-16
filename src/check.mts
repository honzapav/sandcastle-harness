import { AGENT_REPO_PATH } from "./agentrepo.mts";
import { CONFIG_PATH, claudeAccountOrder, type HarnessConfig } from "./config.mts";
import { EGRESS_ALIAS, EGRESS_LOG_PATH, effectiveAllowlist } from "./egress.mts";
import { SANDCASTLE_PACKAGE_PATH } from "./install.mts";
import { notifyLine } from "./notify.mts";
import { resolveModelPrice } from "./pricing.mts";
import { webhookLine } from "./webhook.mts";

// What `sandcastle-loop check` prints after the preflight passed: one line
// per concern, each saying what is on and where it comes from.

export interface CheckContext {
  /** The start profile, undefined for the default token. */
  profile: string | undefined;
  /** Keychain service of the Claude token the profile selects. */
  claudeService: string;
  harnessVersion: string;
  socket: string;
}

function preflightLine(config: HarnessConfig, ctx: CheckContext): string {
  const updates =
    config.harnessUpdates === "latest"
      ? "follows the latest release"
      : `pinned in ${SANDCASTLE_PACKAGE_PATH}`;
  const sandbox =
    config.sandbox === "host"
      ? "host mode"
      : `image ${config.image}, agent clone ${AGENT_REPO_PATH}`;
  return `Preflight passed for ${config.project} (harness v${ctx.harnessVersion}, ${updates}, ${sandbox}, socket ${ctx.socket}, Claude token ${ctx.profile ?? "default"}: ${ctx.claudeService}).`;
}

function reviewLine(config: HarnessConfig, profile: string | undefined): string {
  const review = config.review;
  if (!review) return 'Review phase: off ("review": false in the config).';
  const second =
    review.maxFixRounds > 1 ? " (after the first only for a blocking finding or a red check)" : "";
  const findings =
    review.maxFixRounds > 0
      ? `blocking and major findings get up to ${review.maxFixRounds} fix round${review.maxFixRounds === 1 ? "" : "s"} on ${config.model}${second}, then the PR is left to the merge pass.`
      : "blocking findings become issues (maxFixRounds 0).";
  return `Review phase: on, ${review.model} on the account the loop is on (start: ${profile ?? "default"}), after every ${review.when}; ${findings}`;
}

function planLine(config: HarnessConfig): string {
  const rules = `issues labelled ${config.labels.priority} and dependencies first`;
  return config.plan
    ? `Batch plan: on, ${rules}, then the order ${config.plan.model} proposes from the issue texts (asked only when the rules leave a choice).`
    : `Batch plan: by the rules alone ("plan": false in the config): ${rules}, then what unblocks most, then age.`;
}

function issueTextLine(config: HarnessConfig): string {
  const by = config.trustedAuthors
    ? `${config.trustedAuthors.join(", ")} (trustedAuthors)`
    : "the people with write access to the repo if it is private, else the repo owner (resolved at start; set trustedAuthors for others)";
  return `Issue text: the agent and the reviewer see titles, bodies and comments by ${by} and by the agent's own login; the rest is left out and counted.`;
}

function telemetryLine(config: HarnessConfig): string {
  const telemetry = config.telemetry;
  if (!telemetry) return "Telemetry: off (no 'telemetry' in the config).";
  return `Telemetry: on, OTLP to ${telemetry.endpoint} (header from Keychain ${telemetry.headerKeychainService}, prompts ${telemetry.logUserPrompts ? "included" : "not included"}).`;
}

function egressLine(config: HarnessConfig): string {
  const ports = config.egress.hostPorts;
  if (config.sandbox === "host")
    return ports.length > 0
      ? "Egress: not fenced (host mode has no container); egress.hostPorts is ignored, the agent reaches localhost directly."
      : "Egress: not fenced (host mode has no container).";
  if (!config.egress.enabled) return 'Egress: open ("egress": {"enabled": false} in the config).';
  const hostPorts =
    ports.length > 0
      ? `; host port${ports.length === 1 ? "" : "s"} ${ports.join(", ")} open to the agent as ${ports.map((p) => `${EGRESS_ALIAS}:${p}`).join(", ")} (raw TCP to the Docker host), no other host port`
      : "";
  return `Egress: allowlist proxy, the container reaches only ${effectiveAllowlist(config.egress, config.telemetry?.endpoint).join(", ")}${hostPorts}; refusals in ${EGRESS_LOG_PATH}.`;
}

function sandboxSecretsLine(config: HarnessConfig): string {
  const names = Object.keys(config.keychain.sandboxSecrets);
  return names.length > 0
    ? `Sandbox secrets: ${names.join(", ")} (from the Keychain, values never printed).`
    : "Sandbox secrets: none (keychain.sandboxSecrets).";
}

function timeCapLine(config: HarnessConfig): string {
  return config.maxHours === undefined
    ? `Time cap: off (no 'maxHours' in the config; maxRuns=${config.maxRuns} caps attempts, not time).`
    : `Time cap: maxHours=${config.maxHours}, the loop stops at the deadline instead of starting another run; a usage limit wait starts the deadline again.`;
}

function accountsLine(config: HarnessConfig, ctx: CheckContext): string {
  const order = claudeAccountOrder(config, ctx.profile, ctx.claudeService).map(
    (account) => account.name,
  );
  const then =
    order.length > 1
      ? `switches to ${order.slice(1).join(", then ")} and waits for the earliest reset only when every account is out`
      : "waits for its reset (add keychain.claudeTokens for accounts to switch to)";
  return `Claude accounts: ${order.join(" > ")}. Never on extra usage: a call that bills as extra usage or hits a limit is aborted, an account at ${config.switchAccountAt.fiveHour}% of the 5-hour or ${config.switchAccountAt.sevenDay}% of a 7-day window gets no new call; the loop ${then}.`;
}

function costLine(config: HarnessConfig): string {
  const overrides = Object.keys(config.pricing).length;
  const price = resolveModelPrice(config.model, config.pricing);
  const estimate = price
    ? `$${price.input}/$${price.output} per MTok for ${config.model}`
    : `off, no price for ${config.model} (add it under 'pricing' in ${CONFIG_PATH})`;
  return `Cost estimate: ${estimate}${overrides > 0 ? `, ${overrides} price override(s) from config` : ""}.`;
}

export function checkLines(config: HarnessConfig, ctx: CheckContext): string[] {
  return [
    preflightLine(config, ctx),
    reviewLine(config, ctx.profile),
    planLine(config),
    issueTextLine(config),
    telemetryLine(config),
    egressLine(config),
    sandboxSecretsLine(config),
    notifyLine(config),
    webhookLine(config),
    timeCapLine(config),
    accountsLine(config, ctx),
    `Iteration bounds: the sandbox gets the close-guard hook, an agent that keeps working after 'gh issue close' is aborted, and an issue two consecutive iterations leave open is labelled ${config.labels.blocked}.`,
    costLine(config),
  ];
}
