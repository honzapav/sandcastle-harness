import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GENERATED_PROMPT_PATH, type HarnessConfig } from "./config.mts";

const CORE_PATH = fileURLToPath(new URL("../prompt/core.md", import.meta.url));

/** Must match the "Done" section of prompt/core.md. */
export const COMPLETE_SIGNAL = "<promise>COMPLETE</promise>";
/** End of one issue: the agent stops, the harness starts the next iteration with a fresh context. */
export const ISSUE_DONE_SIGNAL = "<promise>ISSUE_DONE</promise>";

/**
 * Prompt = shared core + the repo's project section. Placeholders in the core
 * are filled here; `{{SCOPE}}` is left for sandcastle's promptArgs so the
 * shell expressions in the core stay verbatim for sandcastle to expand.
 */
export function assemblePrompt(config: HarnessConfig, repoRoot: string): string {
  const core = readFileSync(CORE_PATH, "utf8");
  const projectPath = resolve(repoRoot, config.promptProject);
  if (!existsSync(projectPath)) {
    throw new Error(`${config.promptProject} not found; copy templates/prompt.project.md from the harness package and fill it in`);
  }
  const project = readFileSync(projectPath, "utf8").trim();
  const values: Record<string, string> = {
    LABEL_READY: config.labels.ready,
    LABEL_TRACKING: config.labels.tracking,
    LABEL_HUMAN_ONLY: config.labels.humanOnly,
    LABEL_BLOCKED: config.labels.blocked,
    COMMIT_PREFIX: config.commitPrefix,
    MAIN_BRANCH: config.mainBranch,
    PROJECT_SECTION: project,
  };
  const out = core.replace(/\{\{([A-Z_]+)\}\}/g, (match, key: string) => {
    if (key === "SCOPE") return match;
    if (!(key in values)) throw new Error(`prompt core uses unknown placeholder {{${key}}}`);
    return values[key];
  });
  for (const signal of [COMPLETE_SIGNAL, ISSUE_DONE_SIGNAL]) {
    if (!out.includes(signal)) throw new Error(`prompt core lost the completion signal ${signal}`);
  }
  return out;
}

/** Writes the assembled prompt to `.sandcastle/prompt.generated.md`; returns its absolute path. */
export function writePrompt(config: HarnessConfig, repoRoot: string): string {
  const path = resolve(repoRoot, GENERATED_PROMPT_PATH);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, assemblePrompt(config, repoRoot));
  return path;
}
