import { type AgentProvider, claudeCode } from "@ai-hero/sandcastle";
import { withSessionUsage } from "./usage.mts";

// The loop agent never loads an MCP server, in any sandbox mode. Without
// `--strict-mcp-config` Claude Code loads the repo's committed `.mcp.json`
// (in print mode with --dangerously-skip-permissions, without approval), the
// account's claude.ai connectors and plugin servers; any of them can point at
// production. The flag with no `--mcp-config` leaves the agent with none.

export const NO_MCP_FLAG = "--strict-mcp-config";

function insertAfterClaude(command: string): string {
  if (!command.startsWith("claude "))
    throw new Error(
      `cannot add ${NO_MCP_FLAG}: the agent command does not start with \`claude \` (${command.slice(0, 40)}); refusing to run an agent that may load MCP servers`,
    );
  return `claude ${NO_MCP_FLAG} ${command.slice("claude ".length)}`;
}

/** The provider with `--strict-mcp-config` right after `claude` in every command it builds. */
export function withoutMcpServers<A extends AgentProvider>(agent: A): A {
  const buildInteractiveArgs = agent.buildInteractiveArgs;
  return {
    ...agent,
    buildPrintCommand(options) {
      const built = agent.buildPrintCommand(options);
      return { ...built, command: insertAfterClaude(built.command) };
    },
    ...(buildInteractiveArgs && {
      buildInteractiveArgs(options) {
        const [head, ...rest] = buildInteractiveArgs.call(agent, options);
        if (head !== "claude") insertAfterClaude(String(head));
        return [head, NO_MCP_FLAG, ...rest];
      },
    }),
  };
}

/** Claude Code as every loop phase runs it: whole-session usage, no MCP servers. */
export function loopAgent(model: string) {
  return withoutMcpServers(withSessionUsage(claudeCode(model)));
}
