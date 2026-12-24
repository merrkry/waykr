import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openHost } from "waykr";
import type { DiagnosticRecord, RunEvent } from "waykr";

const diagnostics: Array<DiagnosticRecord> = [];
const dataDir = process.argv[2]!;
await using host = await openHost({
  dataDir,
  onDiagnostic(record) {
    diagnostics.push(record);
  },
});
const model = { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash-1017" };
const calls: Array<string> = [];
const call = {
  index: 0,
  id: "call_1",
  type: "function",
  function: { name: "exec", arguments: JSON.stringify({ code: "return 42" }) },
};
function chunk(delta: object, finish_reason: string | null) {
  return {
    choices: [{ index: 0, delta, finish_reason }],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
  };
}

function stream(...events: Array<object>) {
  return new Response(
    events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n",
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}

const replies = [
  stream(chunk({ content: "discard me" }, null), chunk({ tool_calls: [call] }, "error")),
  stream(chunk({ tool_calls: [call] }, "tool_calls")),
  stream(chunk({ content: "discard too" }, null), {
    error: { message: "upstream_stream_read_error: private details" },
  }),
  stream(chunk({ content: "done" }, "stop")),
];
await using agent = await host.createSession({
  model,
  inference: {
    apiKey: "sk-private",
    openRouterUpstream: "deepinfra/fp8",
    async fetch(_, init) {
      calls.push(String(init?.body));
      const next = replies.shift();
      assert.ok(next);
      return next;
    },
  },
});
const events: Array<RunEvent> = [];
const result = await agent.run("original", {
  onEvent(event) {
    events.push(event);
    if (event.type === "text_reset" && calls.length === 1) {
      return agent.steer("correction");
    }
  },
});
assert.equal(result.reason, "completed", JSON.stringify(result));
assert.equal(result.text, "done");
assert.equal(result.toolCalls, 1);
assert.equal(result.requests, 4);
assert.equal(result.retries, 2);
assert.equal(calls.length, 4);
assert.equal(calls[0], calls[1]);
assert.equal(calls[2], calls[3]);
assert.match(calls[0]!, /deepinfra\/fp8/);
assert.doesNotMatch(calls[1]!, /correction/);
assert.match(calls[2]!, /correction/);
assert.doesNotMatch(calls[2]!, /discard me|discard too/);
const requests = await agent.getRequests(result.runId);
assert.deepEqual(
  requests.map((r) => [r.index, r.attempt, r.stopReason, r.httpResponses, r.lastHttpStatus]),
  [
    [1, 1, "error", 1, 200],
    [2, 2, "toolUse", 1, 200],
    [3, 1, "error", 1, 200],
    [4, 2, "stop", 1, 200],
  ],
);
assert.deepEqual(
  events.flatMap((e) => (e.type === "request_end" ? [e.request] : [])),
  requests,
);
assert.equal(result.usage.totalTokens, 440);
assert.equal(agent.cacheStats().requests, 4);
assert.deepEqual(
  events.flatMap((e) =>
    e.type === "text_reset" || e.type === "text_delta" || e.type === "agent_message"
      ? [[e.type, e.messageId]]
      : [],
  ),
  [
    ["text_delta", "agent:3"],
    ["text_reset", "agent:3"],
    ["text_delta", "agent:6"],
    ["text_reset", "agent:6"],
    ["text_delta", "agent:6"],
    ["agent_message", "agent:6"],
  ],
);
const history = [];
for await (const event of agent.transcript()) {
  history.push(event);
}
assert.deepEqual(
  history.map((e) => e.type),
  ["user_message", "tool_start", "tool_end", "user_message", "agent_message"],
);
assert.doesNotMatch(JSON.stringify(history), /discard me|discard too/);
await agent.close();
await host.close();
assert.deepEqual(
  diagnostics.flatMap((d) =>
    d.type === "inference_retry" ? [[d.runId, d.requestIndex, d.reason, d.delayMs]] : [],
  ),
  [
    [result.runId, 1, "stream_error", 1000],
    [result.runId, 3, "stream_error", 1000],
  ],
);
assert.doesNotMatch(JSON.stringify([requests, diagnostics]), /private|discard|correction/);
using db = new DatabaseSync(join(dataDir, "history.db"), { readOnly: true });
const errors = db
  .prepare("SELECT error_message FROM requests WHERE run_id = ? ORDER BY request_index")
  .all(result.runId)
  .map((row) => row.error_message);
assert.match(String(errors[0]), /finish_reason: error/i);
assert.equal(errors[1], null);
assert.match(String(errors[2]), /upstream_stream_read_error: private details/);
assert.equal(errors[3], null);
assert.doesNotMatch(JSON.stringify(errors), /discard me|discard too/);
console.log(process.versions.bun ? "bun" : "node");
