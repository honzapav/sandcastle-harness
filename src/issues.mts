// Issue numbers a batch of commit messages closes, from GitHub's closing
// keywords (`Closes #12`, `fixes #3`, `Resolved: #7`). The prompt asks the
// agent for `Closes #<N>` in the final commit of an issue; the other
// keywords are accepted because GitHub accepts them too. This is the
// fallback for an iteration whose stream did not show the close itself.

const CLOSING_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)/gi;

/** Distinct issue numbers in ascending order. */
export function closedIssues(messages: string[]): number[] {
  const numbers = new Set<number>();
  for (const message of messages) {
    for (const match of message.matchAll(CLOSING_RE)) numbers.add(Number(match[1]));
  }
  return [...numbers].sort((a, b) => a - b);
}

/** `#7, #12`; empty for none. */
export function formatIssues(numbers: number[]): string {
  return numbers.map((n) => `#${n}`).join(", ");
}
