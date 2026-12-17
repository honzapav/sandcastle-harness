// A run is one start of the loop. The Dispatcher numbers its runs and passes
// the number as `--run-id r<number>`; a start without it (a human at the
// terminal, bootstrap.sh) is run `r0` and keeps the paths and names the
// harness always had (run-dir.mts). Everything a numbered run creates on the
// machine carries its id: directory, tmux socket, Docker network, proxy.

export const DEFAULT_RUN_ID = "r0";
/** Carries the run id from the launcher into the supervisor, the host commands and the sandbox. */
export const RUN_ID_ENV = "SANDCASTLE_RUN_ID";

// The id ends up in paths, tmux and Docker names and a shell command, so it
// is one fixed shape and nothing else.
const RUN_ID_RE = /^r(?:0|[1-9][0-9]*)$/;

export class RunIdError extends Error {}

/** The run id a value names; unset or empty is `r0`. Throws RunIdError on any other shape. */
export function parseRunId(value: string | undefined): string {
  if (value === undefined || value === "") return DEFAULT_RUN_ID;
  if (!RUN_ID_RE.test(value))
    throw new RunIdError(`run id must be r<number> (r1, r27), got '${value}'`);
  return value;
}

/** Takes `--run-id <id>` or `--run-id=<id>` out of the launcher's arguments. */
export function takeRunId(argv: string[]): { runId: string; args: string[] } {
  const args: string[] = [];
  let value: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--run-id") {
      value = argv[++i];
      if (value === undefined) throw new RunIdError("--run-id needs a value (r1, r27)");
      if (value === "") throw new RunIdError("--run-id needs a value (r1, r27)");
    } else if (arg.startsWith("--run-id=")) {
      value = arg.slice("--run-id=".length);
      if (value === "") throw new RunIdError("--run-id needs a value (r1, r27)");
    } else args.push(arg);
  }
  return { runId: parseRunId(value), args };
}
