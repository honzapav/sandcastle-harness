import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Claude Code settings the harness owns inside the sandbox. The container
// inherits nothing from the loop machine, so whatever the agent must obey has
// to be written there at every start. Today that is one PreToolUse hook: the
// close guard that ends an iteration's work when its issue is closed.

const HOOK_SOURCE = fileURLToPath(new URL("../hooks/close-guard.mjs", import.meta.url));

/** File name of the guard next to settings.json. */
export const HOOK_FILENAME = "close-guard.mjs";
export const SETTINGS_FILENAME = "settings.json";
/** Claude Code's settings directory inside the container ($HOME-relative). */
export const SANDBOX_SETTINGS_DIR = "$HOME/.claude";

export function closeGuardScript(): string {
  return readFileSync(HOOK_SOURCE, "utf8");
}

/**
 * settings.json content. `hookPath` is what the shell running the hook sees,
 * so `$HOME`-relative in the container and absolute in host mode.
 */
export function claudeSettings(hookPath: string): Record<string, unknown> {
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash|Edit|Write|MultiEdit|NotebookEdit",
          hooks: [{ type: "command", command: `node "${hookPath}"` }],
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
export function provisionSettingsCommand(dir: string = SANDBOX_SETTINGS_DIR): string {
  const settings = base64(`${JSON.stringify(claudeSettings(`${dir}/${HOOK_FILENAME}`), null, 2)}\n`);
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
export function writeSettings(dir: string): string {
  const target = resolve(dir);
  mkdirSync(target, { recursive: true });
  const hookPath = join(target, HOOK_FILENAME);
  writeFileSync(hookPath, closeGuardScript());
  writeFileSync(join(target, SETTINGS_FILENAME), `${JSON.stringify(claudeSettings(hookPath), null, 2)}\n`);
  return hookPath;
}
