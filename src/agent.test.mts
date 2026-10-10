import assert from "node:assert/strict";
import { test } from "node:test";
import { type AgentProvider, claudeCode } from "@ai-hero/sandcastle";
import { loopAgent, withoutMcpServers } from "./agent.mts";

const printOptions = { prompt: "do it", dangerouslySkipPermissions: true };

test("the loop agent runs Claude Code with --strict-mcp-config and no MCP config of its own", () => {
  const agent = loopAgent("claude-opus-5-5");
  const { command, stdin } = agent.buildPrintCommand(printOptions);
  assert.match(command, /^claude --strict-mcp-config /);
  assert.doesNotMatch(command, /--mcp-config/);
  assert.match(command, /--dangerously-skip-permissions/);
  assert.match(command, /--model 'claude-opus-5-5'|--model claude-opus-5-5/);
  assert.equal(stdin, "do it");
  assert.equal(agent.name, "claude-code");
});

test("a resumed session keeps the flag", () => {
  const { command } = loopAgent("m").buildPrintCommand({
    ...printOptions,
    resumeSession: "abc",
  });
  assert.match(command, /^claude --strict-mcp-config /);
  assert.match(command, /--resume/);
});

test("the interactive form gets the flag too", () => {
  const args = loopAgent("m").buildInteractiveArgs?.(printOptions) ?? [];
  assert.deepEqual(args.slice(0, 2), ["claude", "--strict-mcp-config"]);
});

test("a provider whose command is not `claude ...` fails loudly instead of loading MCP servers", () => {
  const other = {
    ...claudeCode("m"),
    buildPrintCommand: () => ({ command: "npx claude --print" }),
  } as AgentProvider;
  assert.throws(
    () => withoutMcpServers(other).buildPrintCommand(printOptions),
    /strict-mcp-config/,
  );
});
