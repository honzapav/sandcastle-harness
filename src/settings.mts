import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Claude Code settings the harness owns inside the sandbox. The container
// inherits nothing from the loop machine, so whatever the agent must obey has
// to be written there at every start: the close guard that ends an
// iteration's work when its issue is closed and refuses what is the human's
// (merge, tag, release, force push, push to the main branch), the same
// refusals as permission deny rules, and the context budget.
//
// `bashOutputMaxChars` is deliberately absent: Claude Code's default of
// 30 000 characters is the ceiling this harness wants, and a project whose
// gate prints more than that fixes the gate (see templates/prompt.project.md),
// not the ceiling.

const HOOK_SOURCE = fileURLToPath(new URL("../hooks/close-guard.mjs", import.meta.url));

/** File name of the guard next to settings.json. */
export const HOOK_FILENAME = "close-guard.mjs";
export const SETTINGS_FILENAME = "settings.json";
/** Claude Code's settings directory inside the container ($HOME-relative). */
const SANDBOX_SETTINGS_DIR = "$HOME/.claude";

export function closeGuardScript(): string {
  return readFileSync(HOOK_SOURCE, "utf8");
}

/** Context size in tokens at which Claude Code compacts by itself. */
export const DEFAULT_AUTO_COMPACT_WINDOW = 750_000;

/** Branch the deny rules protect when the config names none. */
export const DEFAULT_MAIN_BRANCH = "main";

/**
 * Permission deny rules for what only the human does. They match the raw
 * command text, so quoting or nesting slips past them; the close guard refuses
 * the same commands after reading them the way the shell does.
 */
export function denyRules(mainBranch: string = DEFAULT_MAIN_BRANCH): string[] {
  return [
    "Bash(gh pr merge*)",
    "Bash(gh release *)",
    "Bash(git tag *)",
    // Force flags anywhere among the arguments. The space before `-f` and `+`
    // keeps a branch name like `feat-fix` from matching.
    "Bash(git push --force*)",
    "Bash(git push *--force*)",
    "Bash(git push -f*)",
    "Bash(git push * -f*)",
    "Bash(git push * +*)",
    `Bash(git push origin ${mainBranch}*)`,
    `Bash(git push * origin ${mainBranch}*)`,
    // <src>:<main>, exactly, so a branch like `main-old` stays allowed.
    `Bash(git push *:${mainBranch})`,
    `Bash(git push *:${mainBranch} *)`,
    `Bash(git push *:refs/heads/${mainBranch})`,
    `Bash(git push *:refs/heads/${mainBranch} *)`,
  ];
}

/** Single-quoted for `sh`: the main branch is passed to the guard as an argument. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * settings.json content. `hookPath` is what the shell running the hook sees,
 * so `$HOME`-relative in the container and absolute in host mode.
 * `autoCompactWindow` is the context size in tokens at which Claude Code
 * compacts (the model's window when that is smaller): with a 1M window, the
 * default 750 000 compacts well before the top, where a compaction costs a
 * full re-read of the context.
 */
export function claudeSettings(
  hookPath: string,
  autoCompactWindow: number = DEFAULT_AUTO_COMPACT_WINDOW,
  mainBranch: string = DEFAULT_MAIN_BRANCH,
): Record<string, unknown> {
  return {
    autoCompactWindow,
    permissions: { deny: denyRules(mainBranch) },
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash|Edit|Write|MultiEdit|NotebookEdit",
          hooks: [{ type: "command", command: `node "${hookPath}" ${shellQuote(mainBranch)}` }],
        },
      ],
      // The close arms the guard only once it has run and GitHub reports the issue closed.
      PostToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: `node "${hookPath}" ${shellQuote(mainBranch)}` }],
        },
      ],
    },
  };
}

function base64(content: string): string {
  return Buffer.from(content, "utf8").toString("base64");
}

/**
 * One shell command that writes both files in the sandbox. The contents
 * travel base64-encoded: they contain quotes, newlines and `$`, and the
 * sandbox runs the command through `sh -c`.
 */
export function provisionSettingsCommand(
  autoCompactWindow?: number,
  dir: string = SANDBOX_SETTINGS_DIR,
  mainBranch?: string,
): string {
  const settings = base64(
    `${JSON.stringify(claudeSettings(`${dir}/${HOOK_FILENAME}`, autoCompactWindow, mainBranch), null, 2)}\n`,
  );
  const hook = base64(closeGuardScript());
  return [
    `mkdir -p ${dir}`,
    `printf %s '${settings}' | base64 -d > ${dir}/${SETTINGS_FILENAME}`,
    `printf %s '${hook}' | base64 -d > ${dir}/${HOOK_FILENAME}`,
  ].join(" && ");
}

/**
 * Host mode: the agent's Claude config dir is a directory on the loop machine
 * (`.sandcastle/claude-home/`), so the same two files are written directly.
 */
export function writeSettings(
  dir: string,
  autoCompactWindow?: number,
  mainBranch?: string,
): string {
  const target = resolve(dir);
  mkdirSync(target, { recursive: true });
  const hookPath = join(target, HOOK_FILENAME);
  writeFileSync(hookPath, closeGuardScript());
  writeFileSync(
    join(target, SETTINGS_FILENAME),
    `${JSON.stringify(claudeSettings(hookPath, autoCompactWindow, mainBranch), null, 2)}\n`,
  );
  return hookPath;
}
