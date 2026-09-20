import { COMPLETE_SIGNAL, ISSUE_DONE_SIGNAL } from "./prompt.mts";

// Hard bounds for one iteration. The prompt says one issue per iteration; the
// watcher below makes it true whether or not the model obeys, by reading the
// agent's stream: which issue the iteration picked, whether it closed it, and
// whether it started new work afterwards (then the supervisor aborts it).

/** The slice of sandcastle's stream events the watcher reads. */
export type StreamEvent =
  | { readonly type: "text"; readonly message: string }
  | { readonly type: "toolCall"; readonly name: string; readonly formattedArgs: string }
  | { readonly type: "raw"; readonly line: string };

const CLOSE_RE = /gh\s+issue\s+close\s+#?(\d+)/;
// The first thing an iteration does with its issue is read it; `Closes #N` in
// a commit message is the fallback for an iteration that never did.
const PICK_RE = /gh\s+issue\s+(?:view|edit|comment)\s+#?(\d+)/;
const CLOSES_RE = /Closes #(\d+)/;

export interface IterationOutcome {
  /** Issue the iteration worked on, as far as its stream showed. */
  issue?: number;
  /** Whether `gh issue close` ran in this iteration. */
  closed: boolean;
}

/**
 * Reads one iteration's stream. `see()` returns true exactly once: when the
 * issue has been closed and the agent has started a new tool call instead of
 * ending its turn, which is the moment the supervisor kills the iteration.
 *
 * A completion signal disarms it: sandcastle ends the iteration on the signal
 * by itself, and racing it would throw away the iteration's result.
 */
export class IterationWatcher {
  #armed = false;
  #issue: number | undefined;
  #closed = false;

  get outcome(): IterationOutcome {
    return { issue: this.#issue, closed: this.#closed };
  }

  see(event: StreamEvent): boolean {
    // Sandcastle emits every stdout line twice, verbatim as "raw" and then
    // parsed as "toolCall", so a raw line is never evidence of anything the
    // typed event does not carry; reading it would arm the watcher on the
    // close command and fire on that same command's typed event. Prose is
    // the same trap ("next I run gh issue close 14"): only a tool call
    // closes or picks an issue, text is read for the signal alone.
    if (event.type === "raw") return false;
    if (event.type === "text") {
      if (this.#armed && (event.message.includes(ISSUE_DONE_SIGNAL) || event.message.includes(COMPLETE_SIGNAL))) {
        this.#armed = false;
      }
      return false;
    }
    if (this.#armed) {
      this.#armed = false;
      return true;
    }
    const command = event.formattedArgs;
    const closed = CLOSE_RE.exec(command);
    if (closed) {
      this.#issue = Number(closed[1]);
      this.#closed = true;
      this.#armed = true;
      return false;
    }
    if (this.#issue === undefined) {
      const picked = PICK_RE.exec(command) ?? CLOSES_RE.exec(command);
      if (picked) this.#issue = Number(picked[1]);
    }
    return false;
  }
}

export interface StuckState {
  /** Issue the previous iteration left unclosed. */
  issue: number;
  /** How many consecutive iterations have now left it unclosed. */
  count: number;
  /** Names of those iterations, for the comment the harness posts. */
  iterations: string[];
}

/**
 * Folds one iteration's outcome into the stuck-issue counter. Two consecutive
 * iterations that pick the same issue and end without closing it mean the
 * issue is not workable as written; the caller labels it and the prompt then
 * skips it, so one bad issue cannot eat a whole loop.
 */
export function nextStuckState(
  previous: StuckState | undefined,
  outcome: IterationOutcome,
  iteration: string,
): StuckState | undefined {
  if (outcome.issue === undefined || outcome.closed) return undefined;
  if (previous?.issue === outcome.issue) {
    return { issue: outcome.issue, count: previous.count + 1, iterations: [...previous.iterations, iteration] };
  }
  return { issue: outcome.issue, count: 1, iterations: [iteration] };
}

/** True when the issue has been left unclosed by two consecutive iterations. */
export function isStuck(state: StuckState | undefined): state is StuckState {
  return state !== undefined && state.count >= 2;
}
