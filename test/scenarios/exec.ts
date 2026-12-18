import assert from "node:assert/strict";
import { createModels } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { Effect } from "effect";
import { makeHarness } from "../../src/harness/agent.js";
import { platform } from "../../src/platform.js";

function response(input?: string) {
  const events: Array<object> = [];
  if (input) {
    const item = { type: "custom_tool_call", name: "exec", call_id: "call_1", id: "ctc_1" };
    events.push(
      { type: "response.output_item.added", output_index: 0, item: { ...item, input: "" } },
      { type: "response.custom_tool_call_input.delta", output_index: 0, delta: input.slice(0, 5) },
      { type: "response.custom_tool_call_input.delta", output_index: 0, delta: input.slice(5) },
      { type: "response.output_item.done", output_index: 0, item: { ...item, input } },
    );
  }
  events.push({ type: "response.completed", response: { status: "completed" } });
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

const scenario = Effect.gen(function* () {
  const models = createModels();
  models.setProvider(openaiProvider());
  const model = models.getModel("openai", "gpt-5.2")!;
  const source =
    '// @exec: {"management":true,"waitMs":3000}\r\nreturn `patch is ${typeof apply_patch}`';
  const requests: Array<{
    tools: Array<{ name: string; type: string; format: { syntax: string } }>;
    input: Array<{ type: string; input?: string; output?: string }>;
  }> = [];
  const original = yield* makeHarness({
    model: { ...model, compat: { supportsOpenAIGrammarTools: false } },
    systemPrompt: "Keep the original prompt",
    streamFn: models.streamSimple.bind(models),
  });
  const h = yield* makeHarness({
    store: original.store,
    sessionId: yield* original.store.fork(original.sessionId),
    model,
    getApiKey: () => "test",
    streamFn: (m, context, options) =>
      models.streamSimple(m, context, {
        ...options,
        fetch: async (_, init) => {
          requests.push(JSON.parse(String(init?.body)));
          return response(requests.length === 1 ? source : undefined);
        },
      }),
  });
  yield* Effect.promise(() => h.prompt("Inspect the management slot"));
  assert.equal(requests.length, 2);
  const [tool] = requests[0]!.tools;
  assert.equal(tool?.name, "exec");
  assert.equal(tool.type, "custom");
  assert.match(JSON.stringify(requests[0]), /Keep the original prompt/);
  assert.ok(JSON.stringify(requests[0]).includes(original.sessionId));
  assert.match(JSON.stringify(tool), /Send JavaScript directly/);
  assert.equal(tool.format.syntax, "lark");
  const input = requests[1]!.input;
  assert.equal(input.find((i) => i.type === "custom_tool_call")?.input, source);
  assert.match(
    JSON.stringify(input.find((i) => i.type === "custom_tool_call_output")?.output),
    /patch is undefined/,
  );
});
await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
console.log(process.versions.bun ? "bun" : "node");
