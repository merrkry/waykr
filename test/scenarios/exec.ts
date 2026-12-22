import assert from "node:assert/strict";
import { createModels } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { Effect } from "effect";
import { response } from "./response.js";
import { runScenario, testHarness, testRuntime } from "./setup.js";

function checkGuide(tools: unknown, timeoutMs: number) {
  const text = JSON.stringify(tools);
  assert.match(text, /Bash, Python and JavaScript in any combination/);
  assert.match(text, /file\(path\)\.text\(\)/);
  assert.match(text, /waitMs\\":30000/);
  assert.match(text, new RegExp(`useReservedSlot.*${timeoutMs} ms`));
  assert.doesNotMatch(text, /\\u2019|declare function text\(/);
  assert.match(text, /declare function lookup\(label/);
  assert.match(text, /const r = p\.stdout\.reader\(\)/);
  assert.match(text, /await \w+\.checkpoint\(\)/);
  assert.match(text, /\.reader\(\{cursor:\s*\w+\.cursor\}\)/);
  assert.match(text, /await Promise\.all\(\[.*execution\(\d+\)\.result\(\)/);
  assert.match(text, /await spawn\(\{runtime:/);
  assert.match(text, /declare function image\(/);
}

const forkRequests = Effect.fnUntraced(function* () {
  const models = createModels();
  models.setProvider(opencodeGoProvider());
  const model = models.getModel("opencode-go", "deepseek-v4.1-flash")!;
  const sessions: Array<string | null> = [];
  const requests: Array<{ messages: Array<unknown>; tools: Array<unknown> }> = [];
  const options = {
    model: { ...model, promptCache: { short: 300, long: 300 } },
    models,
    limits: { reservedSlotTimeoutMs: 1250 },
    inference: {
      apiKey: "test",
      fetch: async (_, init) => {
        sessions.push(new Headers(init?.headers).get("x-opencode-session"));
        requests.push(JSON.parse(String(init?.body)));
        const chunk = {
          usage: {
            prompt_tokens: 3000,
            completion_tokens: 10,
            prompt_tokens_details: {
              cached_tokens: requests.length === 1 ? 0 : 2400,
              cache_write_tokens: 100,
            },
          },
          choices: [
            { index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" },
          ],
        };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    },
  } satisfies Parameters<typeof testHarness>[0];
  const parent = yield* testHarness(options);
  yield* Effect.promise(() => parent.run("remember this"));
  const id = yield* parent.store.fork(parent.sessionId);
  yield* Effect.promise(() => parent.run("parent only"));
  const child = yield* testHarness({ ...options, store: parent.store, sessionId: id });
  assert.equal(child.cacheStats().requests, 0);
  const result = yield* Effect.promise(() => child.run("child only"));
  assert.equal(result.usage.cacheRead, 2400);
  assert.equal(result.usage.cacheWrite, 100);
  assert.equal(result.usage.output, 10);
  const [request] = yield* child.store.runs.requests(result.runId);
  assert.equal(request?.lastHttpStatus, 200);
  assert.equal(request.httpResponses, 1);
  assert.equal(parent.cacheStats().requests, 2);
  assert.equal(parent.cacheStats().hitRate, 0.4);
  const stats = child.cacheStats();
  assert.equal(stats.requests, 1);
  assert.equal(stats.promptTokens, 3000);
  assert.equal(stats.cacheRead, 2400);
  assert.equal(stats.cacheWrite, 100);
  assert.equal(stats.hitRate, 0.8);
  assert.equal(stats.recent[0]?.estimatedTtlMs, 300_000);
  assert.deepEqual(
    yield* parent.store.query(
      "SELECT count(*) AS n FROM events WHERE json_type(message, '$.usage') IS NOT NULL",
    ),
    [{ n: 0 }],
  );
  const resumed = yield* testHarness({ ...options, store: parent.store, sessionId: id });
  assert.equal(resumed.cacheStats().requests, 0);
  yield* Effect.promise(() => resumed.run("continue child"));
  assert.deepEqual(sessions, [parent.sessionId, parent.sessionId, id, id]);
  const [, original, fork] = requests;
  assert.ok(original && fork);
  const prefix = original.messages.slice(0, -1);
  assert.equal(prefix.length, 3);
  assert.deepEqual(fork.tools, original.tools);
  checkGuide(fork.tools, 1250);
  assert.partialDeepStrictEqual(fork.tools, [
    {
      type: "function",
      function: {
        name: "exec",
        parameters: {
          type: "object",
          properties: {
            code: { type: "string" },
            label: { type: "string", maxLength: 256 },
            waitMs: { type: "integer", minimum: 0, maximum: 1_800_000 },
            useReservedSlot: { type: "boolean" },
          },
          required: ["code"],
          additionalProperties: false,
        },
      },
    },
  ]);
  assert.deepEqual(fork.messages.slice(0, -2), prefix);
  assert.ok(JSON.stringify(fork.messages.at(-2)).includes(parent.sessionId));
  assert.match(JSON.stringify(fork.messages.at(-1)), /child only/);
});

const scenario = Effect.gen(function* () {
  yield* forkRequests();
  const models = createModels();
  models.setProvider(openaiProvider());
  const model = models.getModel("openai", "gpt-5.2")!;
  const source =
    '// @exec: {"useReservedSlot":true,"waitMs":1800000}\r\nreturn `patch is ${typeof apply_patch}, session ${(await history.schema()).sessionId}`';
  const requests: Array<{
    tools: Array<{ name: string; type: string; description: string; format: { syntax: string } }>;
    input: Array<{ type: string; role?: string; input?: string; output?: string }>;
  }> = [];
  const original = yield* testHarness({
    model: { ...model, compat: { supportsOpenAIGrammarTools: false } },
    systemPrompt: "Keep the original prompt",
    models,
    inference: { apiKey: "test", fetch: async () => response() },
  });
  assert.equal((yield* Effect.promise(() => original.run("start"))).reason, "completed");
  const h = yield* testHarness({
    store: original.store,
    sessionId: yield* original.store.fork(original.sessionId),
    model: { ...model, compat: { ...model.compat, supportsMidConvoSystemMessages: true } },
    models,
    inference: {
      apiKey: "test",
      fetch: async (_, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return response(requests.length === 1 ? source : undefined);
      },
    },
  });
  yield* Effect.promise(() => h.run("Inspect the reserved slot"));
  assert.equal(requests.length, 2);
  const [tool] = requests[0]!.tools;
  assert.equal(tool?.name, "exec");
  assert.equal(tool.type, "custom");
  assert.match(JSON.stringify(requests[0]), /Keep the original prompt/);
  const notice = requests[0]!.input.at(-2);
  assert.ok(notice?.role === "system" || notice?.role === "developer");
  assert.ok(JSON.stringify(notice).includes(original.sessionId));
  assert.match(JSON.stringify(tool), /Send JavaScript directly/);
  checkGuide(tool, 2000);

  // The example should find a child even when its original reader consumed the line.
  const example = tool.description.split("\n\n").find((block) => block.includes(".checkpoint()"));
  assert.ok(example);
  for (const merged of [false, true]) {
    const runtime = yield* testRuntime();
    const start = yield* runtime.evaluate({
      code: String.raw`
        const options = {stdin:{type:"interactive"}}
        if (!input) options.stderr = "separate"
        const child = await bash("printf 'é\\n'; read -r line", options)
        const out = input ? child.output : child.stdout
        return await out.reader().readLine()
      `,
      input: merged,
    });
    assert.deepEqual(yield* runtime.result(start), {
      status: "succeeded",
      value: { type: "json", value: "é\n" },
    });
    const exampleId: number = yield* runtime.evaluate({ code: example });
    assert.deepEqual(yield* runtime.result(exampleId), {
      status: "succeeded",
      value: { type: "json", value: { text: "é\n", cursor: 3, byteLength: 3, eof: false } },
    });
  }
  assert.equal(tool.format.syntax, "lark");
  const input = requests[1]!.input;
  assert.equal(input.find((i) => i.type === "custom_tool_call")?.input, source);
  assert.match(
    JSON.stringify(input.find((i) => i.type === "custom_tool_call_output")?.output),
    new RegExp("patch is function, session " + h.sessionId),
  );
});
await runScenario(scenario);
