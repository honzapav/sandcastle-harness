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
/** `\`a\`, \`b\` and \`c\`` -- the prompt reads them as prose, not as a list. */
function inlineList(values: string[]): string {
  const quoted = values.map((value) => `\`${value}\``);
  if (quoted.length <= 1) return quoted.join("");
  return `${quoted.slice(0, -1).join(", ")} and ${quoted[quoted.length - 1]}`;
}

/**
 * Sentences of the core that only apply to some repos. A project that has no
 * value for one gets no sentence: a rule about runtimes it does not have is
 * noise in every iteration's context.
 */
function optionalValues(config: HarnessConfig): Record<string, string | undefined> {
  const vars = config.promptVars;
  return {
    RUNTIME_TARGETS: vars.runtimeTargets ? inlineList(vars.runtimeTargets) : undefined,
    LESSONS_DOC: vars.lessonsDoc ? `\`${vars.lessonsDoc}\`` : undefined,
    EVIDENCE_COMMANDS: vars.evidenceCommands ? inlineList(vars.evidenceCommands) : undefined,
  };
}

/** Drops every line carrying a placeholder this repo has no value for. */
function dropUnsetLines(core: string, optional: Record<string, string | undefined>): string {
  const unset = Object.entries(optional)
    .filter(([, value]) => value === undefined)
    .map(([key]) => `{{${key}}}`);
  if (unset.length === 0) return core;
  return core
    .split("\n")
    .filter((line) => !unset.some((placeholder) => line.includes(placeholder)))
    .join("\n");
}

export function assemblePrompt(config: HarnessConfig, repoRoot: string): string {
  const optional = optionalValues(config);
  const core = dropUnsetLines(readFileSync(CORE_PATH, "utf8"), optional);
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
    LABEL_AGENT: config.labels.agent,
    LABEL_CLOSED_BY_AGENT: config.labels.closedByAgent,
    COMMIT_PREFIX: config.commitPrefix,
    MAIN_BRANCH: config.mainBranch,
    PROJECT_SECTION: project,
    ...(Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)) as Record<string, string>),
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
