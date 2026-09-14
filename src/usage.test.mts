import assert from "node:assert/strict";
import { test } from "node:test";
import { addUsage, formatUsage, parseSessionTotals } from "./usage.mts";

const assistant = (id: string, usage: Record<string, number>, block = "text") =>
  JSON.stringify({ type: "assistant", message: { id, usage, content: [{ type: block }] } });

test("sums assistant messages, counting a message once however many content blocks it has", () => {
  const content = [
    JSON.stringify({ type: "user", message: { role: "user" } }),
    assistant("msg_1", { input_tokens: 2, cache_creation_input_tokens: 37972, cache_read_input_tokens: 0, output_tokens: 237 }, "thinking"),
    assistant("msg_1", { input_tokens: 2, cache_creation_input_tokens: 37972, cache_read_input_tokens: 0, output_tokens: 237 }, "text"),
    assistant("msg_1", { input_tokens: 2, cache_creation_input_tokens: 37972, cache_read_input_tokens: 0, output_tokens: 237 }, "tool_use"),
    "not json",
    assistant("msg_2", { input_tokens: 5, cache_creation_input_tokens: 1200, cache_read_input_tokens: 37972, output_tokens: 900 }),
    JSON.stringify({ type: "system", subtype: "init" }),
  ].join("\n");
  assert.deepEqual(parseSessionTotals(content), {
    inputTokens: 7,
    cacheCreationInputTokens: 39172,
    cacheReadInputTokens: 37972,
    outputTokens: 1137,
  });
});

test("a session without assistant usage yields undefined", () => {
  assert.equal(parseSessionTotals(""), undefined);
  assert.equal(parseSessionTotals(JSON.stringify({ type: "assistant", message: { id: "x" } })), undefined);
});

test("adds and formats", () => {
  const total = addUsage(
    { inputTokens: 700, cacheCreationInputTokens: 37_900, cacheReadInputTokens: 410_500, outputTokens: 8_300 },
    { inputTokens: 500, cacheCreationInputTokens: 0, cacheReadInputTokens: 1_100_000, outputTokens: 0 },
  );
  assert.equal(formatUsage(total), "in 1.2k, cache write 37.9k, cache read 1.51M, out 8.3k");
  assert.equal(formatUsage({ inputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 12 }), "in 0, cache write 0, cache read 0, out 12");
});
