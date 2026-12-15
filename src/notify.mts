import { spawn } from "node:child_process";
import type { HarnessConfig } from "./config.mts";
import { notifyEventsPhrase } from "./notifygate.mts";

// Loop lifecycle notifications: the supervisor hands each event to the
// user-supplied `notify` shell command from config.json. The transport (ntfy,
// Slack, osascript) is the command's business; the harness only sets the env.
// A failing or hanging notify must never delay or fail the loop, so send()
// always resolves and a failure is warned about at most once per run.

export type NotifyEvent =
  | "run-started"
  | "issue-done"
  | "issue-blocked"
  | "review-started"
  | "review-finished"
  | "review-failed"
  | "fix-started"
  | "fix-finished"
  | "fix-failed"
  | "needs-human"
  | "run-finished"
  | "complete"
  | "run-failed"
  | "limit-wait"
  | "webhook-failed"
  | "supervisor-crashed"
  | "account-switch"
  | "stopped"
  | "batch-summary"
  | "host-post-stop-failed";

export interface NotifyContext {
  project: string;
  branch: string;
}

export interface NotifierOptions {
  timeoutMs?: number;
  /** Extra environment for the command only (keychain.notifySecrets), never the agent's. */
  env?: Record<string, string>;
  warn?: (message: string) => void;
}

export interface Notifier {
  /** Runs the notify command with the event env; never rejects. `run` is "N/M". */
  send(event: NotifyEvent, message: string, run: string): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 10_000;

export function createNotifier(
  command: string | undefined,
  ctx: NotifyContext,
  options: NotifierOptions = {},
): Notifier {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const warn = options.warn ?? (() => {});
  let warnedRun = "";

  function warnOncePerRun(run: string, detail: string): void {
    if (run === warnedRun) return;
    warnedRun = run;
    warn(
      `notify command failed (${detail}); the loop continues, further failures this run stay quiet.`,
    );
  }

  return {
    send(event, message, run) {
      if (!command) return Promise.resolve();
      return new Promise((resolve) => {
        const child = spawn("sh", ["-c", command], {
          env: {
            ...process.env,
            ...options.env,
            SANDCASTLE_EVENT: event,
            SANDCASTLE_MESSAGE: message,
            SANDCASTLE_PROJECT: ctx.project,
            SANDCASTLE_BRANCH: ctx.branch,
            SANDCASTLE_RUN: run,
          },
          stdio: "ignore",
          timeout: timeoutMs,
          killSignal: "SIGKILL",
        });
        child.on("error", (e) => {
          warnOncePerRun(run, e.message);
          resolve();
        });
        child.on("exit", (code, signal) => {
          if (signal) warnOncePerRun(run, `killed by ${signal} after ${timeoutMs} ms`);
          else if (code !== 0) warnOncePerRun(run, `exit ${code}`);
          resolve();
        });
      });
    },
  };
}

// An ntfy topic is the whole credential: whoever knows it reads and posts.
const PLAIN_NTFY_TOPIC = /ntfy\.sh\/(?!\$)[A-Za-z0-9_-]+/;

/** `check`'s line on notifications: on or off, which secrets, and a topic left in the config. */
export function notifyLine(config: HarnessConfig): string {
  if (!config.notify) return "Notify: off (no 'notify' in the config).";
  const names = Object.keys(config.keychain.notifySecrets);
  const secrets =
    names.length > 0
      ? ` with ${names.join(", ")} from the Keychain (keychain.notifySecrets, values never printed)`
      : "";
  const topic = PLAIN_NTFY_TOPIC.exec(config.notify);
  const warning = topic
    ? ` Warning: the command names an ntfy topic in plain text (${topic[0]}); anyone who reads the config can read and post to it. Put a new topic in the Keychain, name it under keychain.notifySecrets (e.g. "NTFY_TOPIC": "sandcastle.ntfy.topic") and use ntfy.sh/$NTFY_TOPIC in the command.`
    : "";
  return `Notify: on${secrets}, ${notifyEventsPhrase(config.notifyEvents)}.${warning}`;
}
