import type { Notifier, NotifyEvent } from "./notify.mts";
import type { LoopEvent } from "./webhook.mts";

// Which loop events reach the notify command. The webhook gets every event;
// the phone gets the loop's start, one message at its end, and what needs a
// human and reaches no other place: a mirror of the loop (the webhook's
// receiver) already shows the rest. `notifyEvents` in the config replaces the
// default with a plain list of names, and the command then gets the listed
// events as the loop emits them.

const KNOWN: Record<NotifyEvent, true> = {
  "run-started": true,
  "issue-done": true,
  "issue-blocked": true,
  "review-started": true,
  "review-finished": true,
  "review-failed": true,
  "fix-started": true,
  "fix-finished": true,
  "fix-failed": true,
  "needs-human": true,
  "run-finished": true,
  complete: true,
  "run-failed": true,
  "limit-wait": true,
  "webhook-failed": true,
  "supervisor-crashed": true,
  "account-switch": true,
  stopped: true,
  "batch-summary": true,
  "host-post-stop-failed": true,
};

/** Every event name `notifyEvents` accepts. */
export const ALL_NOTIFY_EVENTS = Object.keys(KNOWN) as NotifyEvent[];

/** What the notify command gets without `notifyEvents`. */
export const DEFAULT_NOTIFY_EVENTS: readonly NotifyEvent[] = [
  "run-started",
  "complete",
  "stopped",
  "limit-wait",
  "host-post-stop-failed",
  "webhook-failed",
  "supervisor-crashed",
];

// The webhook's receiver files these where a human sees them, so by default
// the command gets them only when the webhook did not deliver them.
const WEBHOOK_COVERED: ReadonlySet<NotifyEvent> = new Set(["needs-human", "run-failed"]);

export function isNotifyEvent(value: unknown): value is NotifyEvent {
  return typeof value === "string" && Object.hasOwn(KNOWN, value);
}

/** The notify command for an event sent outside the loop (`sandcastle-loop stop`); undefined when the selection leaves the event out. */
export function notifyCommandFor(
  config: { notify?: string; notifyEvents?: readonly NotifyEvent[] },
  event: NotifyEvent,
): string | undefined {
  return (config.notifyEvents ?? DEFAULT_NOTIFY_EVENTS).includes(event) ? config.notify : undefined;
}

/** `check`'s words on the selection. */
export function notifyEventsPhrase(events: readonly NotifyEvent[] | undefined): string {
  if (events === undefined)
    return "default events (the loop's start, its end, and what needs a human and reaches no webhook)";
  return events.length > 0
    ? `events ${events.join(", ")} (notifyEvents)`
    : "no events (notifyEvents is empty)";
}

export interface NotifyGateOptions {
  /** `notifyEvents` from the config; undefined is the default selection. */
  events?: readonly NotifyEvent[];
  /** Posts an event to the webhook and says whether it was delivered; undefined without a webhook. */
  post?: (event: LoopEvent, message: string, run: string) => Promise<boolean>;
}

export interface NotifyGate extends Notifier {
  /** Webhook only; a failed post still counts for `webhook-failed`. */
  heartbeat(run: string): Promise<void>;
  /** The loop's end, after its last event: the default selection sends its one end message here. */
  end(outcome: string, run: string, ok: boolean): Promise<void>;
  /** A configured webhook the loop runs without (its secret is missing). */
  webhookOff(message: string, run: string): Promise<void>;
  /** An error that ended the supervisor outside its own end. */
  crashed(message: string, run: string): Promise<void>;
}

/** Sends every event to the webhook and the selected ones to the notify command; never rejects. */
export function createNotifyGate(command: Notifier, options: NotifyGateOptions = {}): NotifyGate {
  const { events, post } = options;
  const listed = events !== undefined;
  const allowed = new Set<NotifyEvent>(events ?? DEFAULT_NOTIFY_EVENTS);
  let started = false;
  // One notification per outage, not one per event and heartbeat lost in it.
  let webhookDown = false;
  let lastEnd: { event: NotifyEvent; message: string } | undefined;
  let summary: string | undefined;

  const tell = (event: NotifyEvent, message: string, run: string): Promise<void> =>
    allowed.has(event) ? command.send(event, message, run) : Promise.resolve();

  async function deliver(event: LoopEvent, message: string, run: string): Promise<boolean> {
    if (!post) return false;
    const delivered = await post(event, message, run);
    const outageStarts = !delivered && !webhookDown;
    webhookDown = !delivered;
    if (outageStarts)
      await tell(
        "webhook-failed",
        `The webhook did not take the ${event} event (reason in loop.log); the loop continues, but the service that mirrors it does not see it until a post gets through.`,
        run,
      );
    return delivered;
  }

  async function both(event: NotifyEvent, message: string, run: string): Promise<void> {
    await Promise.all([deliver(event, message, run), tell(event, message, run)]);
  }

  return {
    async send(event, message, run) {
      if (listed) return both(event, message, run);
      if (event === "run-started") {
        // A run after a theme's `complete`: that was no loop end.
        lastEnd = undefined;
        summary = undefined;
        if (started) return void (await deliver(event, message, run));
        started = true;
        return both(event, message, run);
      }
      if (event === "complete" || event === "stopped") {
        lastEnd = { event, message };
        summary = undefined;
        return void (await deliver(event, message, run));
      }
      if (event === "batch-summary") {
        summary = message;
        return void (await deliver(event, message, run));
      }
      if (WEBHOOK_COVERED.has(event)) {
        if (!(await deliver(event, message, run))) await command.send(event, message, run);
        return;
      }
      return both(event, message, run);
    },
    async heartbeat(run) {
      await deliver("heartbeat", "", run);
    },
    async end(outcome, run, ok) {
      if (listed) return;
      const parts = [lastEnd?.message, summary].filter((part) => part !== undefined);
      const event = lastEnd?.event ?? (ok ? "complete" : "stopped");
      lastEnd = undefined;
      summary = undefined;
      await command.send(
        event,
        parts.length > 0 ? parts.join("\n\n") : `Loop ended: ${outcome}.`,
        run,
      );
    },
    webhookOff: (message, run) => tell("webhook-failed", message, run),
    crashed: (message, run) => tell("supervisor-crashed", message, run),
  };
}
