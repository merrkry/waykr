import assert from "node:assert/strict";
import { normalizeContext } from "@earendil-works/pi-ai";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { Predicate } from "effect";
import { application } from "@waykr/agent/platform";
import { pixel, plot, response } from "./response.js";
import { openHost } from "waykr";
import { builtInModels, requestOptions } from "#agent/providers.js";

function capture(overflowAt?: number, firstChunk?: object) {
  const calls: Array<{ headers: Headers; body: object }> = [];
  const fetch: NonNullable<SimpleStreamOptions["fetch"]> = async (_, init) => {
    const body: unknown = JSON.parse(String(init?.body));
    assert.ok(body && typeof body === "object");
    calls.push({ headers: new Headers(init?.headers), body });
    if (calls.length === overflowAt) {
      return Response.json({ error: { message: "prompt is too long" } }, { status: 400 });
    }
    const chunk = {
      choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    };
    const item = {
      type: "message",
      id: "msg_" + calls.length,
      role: "assistant",
      content: [{ type: "output_text", text: "ok" }],
    };
    const events =
      "messages" in body
        ? [calls.length === 1 && firstChunk ? firstChunk : chunk]
        : [
            { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
            { type: "response.output_item.done", output_index: 0, item },
            { type: "response.completed", response: { status: "completed" } },
          ];
    return new Response(
      events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
        ("messages" in body ? "data: [DONE]\n\n" : ""),
      {
        headers: { "content-type": "text/event-stream" },
      },
    );
  };
  return { calls, inference: { apiKey: "sk-placeholder", fetch } };
}

function checkRequests({ calls }: ReturnType<typeof capture>, count: number, sessionId?: string) {
  assert.equal(calls.length, count);
  for (const { headers, body } of calls) {
    assert.ok(!("provider" in body));
    assert.equal(headers.get("user-agent"), "waykr/" + application.version);
    assert.equal(headers.get("x-opencode-client"), sessionId ? "waykr" : null);
    assert.equal(headers.get("x-opencode-session"), sessionId ?? null);
    for (const name of [
      "session-id",
      "x-session-id",
      "session_id",
      "x-client-request-id",
      "x-session-affinity",
    ]) {
      assert.equal(headers.get(name), null);
    }
    for (const field of ["prompt_cache_key", "previous_response_id", "conversation"]) {
      assert.ok(!(field in body));
    }
  }
}

const deepseek = { provider: "opencode-go", id: "deepseek-v4.1-flash" };
const routing = capture(2);
const other = capture();
const dataDir = process.argv[2];
assert.ok(dataDir);
await using host = await openHost({ dataDir });
const original = await host.createSession({ model: deepseek, inference: routing.inference });
const peer = await host.createSession({
  model: deepseek,
  inference: { ...other.inference, cacheRetention: "none" },
});
const [first, independent] = await Promise.all([original.run("first"), peer.run("independent")]);
assert.equal(first.reason, "completed");
assert.equal(independent.reason, "completed");
assert.notEqual(first.sessionId, independent.sessionId);
const retry = await original.run("force compaction");
assert.equal(retry.reason, "completed");
assert.notEqual(retry.runId, first.runId);
assert.notEqual(retry.runId, original.sessionId);
assert.deepEqual(
  (await original.getRequests(retry.runId)).map((r) => [r.runId, r.index, r.purpose, r.attempt]),
  [
    [retry.runId, 1, "conversation", 1],
    [retry.runId, 2, "summary", 1],
    [retry.runId, 3, "conversation", 2],
  ],
);
checkRequests(routing, 4, first.sessionId);
checkRequests(other, 1, independent.sessionId);
await original.close();

const openai = capture();
await using another = await openHost({ dataDir });
const switched = await another.resumeSession(first.sessionId, {
  model: { provider: "openai", id: "gpt-5.2" },
  inference: openai.inference,
});
assert.equal((await switched.run("switch")).reason, "completed");
checkRequests(openai, 1);
await switched.close();

// The Responses adapter also serves OpenCode Go. Reusing the routing ID as
// Pi's general sessionId here would also set an OpenAI request ID and cache key.
const back = capture();
await using resumed = await host.resumeSession(first.sessionId, {
  model: { provider: "opencode-go", id: "gpt-5.6-luna" },
  inference: { ...back.inference, apiKey: "sk-other" },
});
assert.equal((await resumed.run("back")).reason, "completed");
checkRequests(back, 1, first.sessionId);
assert.equal((await peer.run("still independent")).reason, "completed");
checkRequests(other, 2, independent.sessionId);
await peer.close();

const router = { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash-1017" };
const openRouterUpstream = "deepinfra/fp8";
const details = [{ type: "reasoning.text", text: "private reasoning", index: 0 }];
const call = {
  index: 0,
  id: "call_exec",
  type: "function",
  function: { name: "exec", arguments: JSON.stringify({ code: 'return "tool result"' }) },
};
const pinned = capture(4, {
  choices: [
    {
      index: 0,
      delta: { role: "assistant", reasoning_details: details, tool_calls: [call] },
      finish_reason: "tool_calls",
    },
  ],
});
await using routed = await host.createSession({
  model: router,
  inference: { ...pinned.inference, reasoning: "max", openRouterUpstream },
});
assert.equal((await routed.run("use exec")).reason, "completed");
assert.equal((await routed.run("continue")).reason, "completed");
assert.equal((await routed.run("force compaction")).reason, "completed");
assert.equal(pinned.calls.length, 6);
for (const { body, headers } of pinned.calls) {
  assert.equal(headers.get("authorization"), "Bearer sk-placeholder");
  assert.doesNotMatch(JSON.stringify(body), /sk-placeholder/);
  assert.ok("model" in body && "provider" in body && "reasoning" in body);
  assert.equal(body.model, router.id);
  assert.deepEqual(body.provider, { only: ["deepinfra/fp8"], allow_fallbacks: false });
  assert.deepEqual(body.reasoning, { effort: "max" });
}
assert.match(JSON.stringify(pinned.calls[0]!.body), /"name":"exec"/);
for (const { body } of pinned.calls.slice(1, 3)) {
  assert.ok("messages" in body && Array.isArray(body.messages));
  const assistant: unknown = body.messages.find(
    (m: unknown) => Predicate.hasProperty(m, "role") && m.role === "assistant",
  );
  assert.ok(Predicate.hasProperty(assistant, "reasoning_details"));
  assert.deepEqual(assistant.reasoning_details, details);
  assert.match(JSON.stringify(body.messages), /tool result/);
}
assert.doesNotMatch(JSON.stringify(pinned.calls[4]!.body), /private reasoning/);

const unpinned = capture();
await using standard = await host.createSession({ model: router, inference: unpinned.inference });
assert.equal((await standard.run("default")).reason, "completed");
const defaultBody = unpinned.calls[0]!.body;
assert.ok(!("provider" in defaultBody));
await assert.rejects(
  host.createSession({ model: deepseek, inference: { openRouterUpstream } }),
  /requires OpenRouter chat completions/,
);
await assert.rejects(
  host.createSession({ model: router, inference: { openRouterUpstream: " " } }),
  /OpenRouter upstream slug/,
);

const models = builtInModels();
const model = models.getModel(deepseek.provider, deepseek.id)!;
// All four prompts leave room for the full model output, including the summary.
for (const { body } of routing.calls) {
  assert.ok("max_tokens" in body);
  assert.equal(body.max_tokens, model.maxTokens);
}

// Keep routing independent of Pi's session-keyed resources for every API
// the built-in catalog uses, including Anthropic thread continuation.
for (const target of models.getModels("opencode-go")) {
  const options = await requestOptions({ model: target, models }, first.sessionId);
  assert.equal(options.sessionId, undefined);
  assert.equal(options.headers?.["x-opencode-session"], first.sessionId);
}

models.setProvider({ ...opencodeGoProvider(), id: "other" });
for (const target of [
  { ...model, provider: "other", baseUrl: "https://other.invalid" },
  { ...model, baseUrl: "https://opencode.ai.example.com/v1" },
]) {
  const neutral = capture();
  // Untyped callers cannot supply extra metadata through inference settings.
  const inference = {
    ...neutral.inference,
    sessionId: "injected",
    headers: { "x-opencode-session": "injected" },
  };
  const options = await requestOptions({ model: target, models, inference }, first.sessionId);
  assert.deepEqual(options, { ...neutral.inference, maxRetries: 0 });
  const stream = models.streamSimple(
    target,
    normalizeContext({ messages: [{ role: "user", timestamp: 0, content: "hello" }] }),
    options,
  );
  assert.equal((await stream.result()).stopReason, "stop");
  assert.equal(neutral.calls.length, 1);
  const { headers, body } = neutral.calls[0]!;
  assert.equal(headers.get("x-opencode-session"), null);
  assert.equal(headers.get("x-opencode-client"), null);
  assert.ok(!("prompt_cache_key" in body));
}

// Collect the next request after a real script has returned a picture.
for (const target of [
  { provider: "openai", id: "gpt-6.1-terra" },
  deepseek,
  { provider: "opencode-go", id: "deepseek-v4-pro" },
]) {
  const mock = capture();
  const responses = target.provider === "openai";
  const label = "plot";
  let sent = false;
  const fetch: NonNullable<SimpleStreamOptions["fetch"]> = async (url, init) => {
    if (sent) {
      return mock.inference.fetch(url, init);
    }
    sent = true;
    if (responses) {
      return response(`// @exec: {"label":"${label}","waitMs":3000}\n${plot}`, "functions");
    }
    const call = {
      index: 0,
      id: "call_123",
      type: "function",
      function: { name: "exec", arguments: JSON.stringify({ code: plot, label, waitMs: 3000 }) },
    };
    const event = {
      choices: [
        {
          index: 0,
          delta: { role: "assistant", tool_calls: [call] },
          finish_reason: "tool_calls",
        },
      ],
    };
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  };
  await using session = await host.createSession({
    model: target,
    inference: { ...mock.inference, fetch, ...(responses && { reasoning: "medium" }) },
  });
  const outcome = await session.run("plot");
  assert.equal(outcome.reason, "completed", JSON.stringify(outcome));
  assert.equal(mock.calls.length, 1);
  const body = mock.calls[0]!.body;
  const requestText = JSON.stringify(body);
  assert.ok(requestText.includes("small plot"));
  if (responses) {
    assert.ok("input" in body && Array.isArray(body.input));
    assert.match(requestText, /"type":"configuration_update"/);
    assert.match(requestText, /"namespace":"functions"/);
    await session.close();
    await using restored = await host.resumeSession(outcome.sessionId, {
      model: target,
      inference: { ...mock.inference, reasoning: "high" },
    });
    assert.equal((await restored.run("continue")).reason, "completed");
    const replay = mock.calls[1]!.body;
    assert.ok("input" in replay && Array.isArray(replay.input));
    assert.deepEqual(replay.input.slice(0, body.input.length), body.input);
    assert.deepEqual(replay.input.at(-1), {
      type: "configuration_update",
      reasoning: { effort: "high" },
    });
  }
  const delivered = requestText.split(pixel).length - 1;
  if (target.id === "deepseek-v4-pro") {
    assert.equal(delivered, 0);
    assert.match(requestText, /This model accepts text only/);
    assert.match(requestText, /Model accepts text only/);
  } else {
    assert.doesNotMatch(requestText, /This model accepts text only/);
    assert.equal(delivered, 1);
    assert.ok(requestText.includes("data:image/png;base64," + pixel));
    assert.ok(
      requestText.includes(responses ? '"type":"custom_tool_call_output"' : '"role":"tool"'),
    );
    assert.ok(requestText.includes(responses ? '"type":"input_image"' : '"type":"image_url"'));
  }
}

console.log(process.versions.bun ? "bun" : "node");
