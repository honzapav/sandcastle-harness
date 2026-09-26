import { spawn } from "node:child_process";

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
  | "stopped"
  | "batch-summary";

export interface NotifyContext {
  project: string;
  branch: string;
}

export interface NotifierOptions {
  timeoutMs?: number;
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
