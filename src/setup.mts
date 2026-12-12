export type SetupStep = { command: string; timeoutMs?: number };

/** Sandcastle's own timeout for a hook that sets none. */
export const DEFAULT_HOOK_TIMEOUT_MS = 60_000;

/**
 * One hook that runs the steps in order and stops at the first failure.
 * Sandcastle starts every onSandboxReady hook at once, so a step that needs
 * an earlier one (a build tool after its `npm ci`) would race it.
 */
export function sequentialSetup(steps: SetupStep[]): SetupStep[] {
  if (steps.length === 0) return [];
  return [
    {
      command: steps.map((step) => `(${step.command})`).join(" && "),
      timeoutMs: steps.reduce((sum, step) => sum + (step.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS), 0),
    },
  ];
}
