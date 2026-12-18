import assert from "node:assert/strict";
import {
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxThinking,
  fauxToolCall,
  getCurrentTools,
  contentText,
} from "@earendil-works/pi-ai";
import type { Message, TranscriptContext } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { Deferred, Effect, Fiber } from "effect";
import { makeHarness } from "../../src/harness/agent.js";
import { platform } from "../../src/platform.js";

function provider() {
  const faux = fauxProvider({ models: [{ id: "small", contextWindow: 16_384 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const requests: Array<TranscriptContext> = [];
  const streamFn: StreamFn = (model, ctx, request) => {
    requests.push(ctx);
    return models.streamSimple(model, ctx, request);
  };
  const options = { model: faux.getModel(), streamFn };
  return { faux, options, requests };
}

const call = (ch: string) => fauxToolCall("exec", { code: `return "${ch}".repeat(7300)` });
const roles = (messages: Array<Message>) => messages.map((m) => m.role);
const old = "Never deploy. " + "x".repeat(31_000);
const scenario = Effect.gen(function* () {
  const { faux, options, requests } = provider();
  const h = yield* makeHarness(options);
  const { store, sessionId } = h;
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const gate = yield* Deferred.make<void>();
  const job = yield* h.runtime.evaluate(
    { code: "await gate(); return 17" },
    { gate: () => Effect.as(Deferred.await(gate), null) },
  );
  faux.setResponses([
    reply([fauxThinking("private notes"), call("a"), call("b")], { stopReason: "toolUse" }),
    async () => {
      started.resolve();
      await finish.promise;
      return reply("Do not deploy [2].");
    },
    reply("Reviewed. " + "z".repeat(18_000)),
    reply("Reviewed both results. Do not deploy [2]."),
    reply("continued"),
  ]);
  const run = yield* Effect.forkChild(Effect.promise(() => h.prompt(old)));
  yield* Effect.promise(() => started.promise);
  assert.equal((yield* h.runtime.observe(job)).status, "running");
  const notify = yield* h.runtime.evaluate({ code: 'notify("arrived during summary")' });
  yield* h.runtime.result(notify);
  yield* Deferred.succeed(gate, undefined);
  finish.resolve();
  yield* Fiber.join(run);
  assert.equal((yield* h.runtime.result(job)).status, "succeeded");
  assert.equal(requests.length, 3);
  assert.equal(getCurrentTools(requests[1]!.messages).length, 0);
  assert.match(contentText(requests[1]!.messages.at(-1)!.content), /\[2\] user Never deploy/);
  const first = requests[2]!.messages;
  assert.deepEqual(roles(first), [
    "system",
    "user",
    "assistant",
    "toolResult",
    "toolResult",
    "user",
  ]);
  assert.match(
    contentText(first[1]!.content),
    /sequences 2 through 2[\s\S]*history.query[\s\S]*Do not deploy/,
  );
  assert.match(contentText(first.at(-1)!.content), /arrived during summary/);
  assert.deepEqual(getCurrentTools(first), getCurrentTools(requests[0]!.messages));

  yield* Effect.promise(() => h.prompt("next"));
  assert.equal(requests.length, 5);
  assert.equal(h.cacheStats().requests, 5);
  const update = contentText(requests[3]!.messages.at(-1)!.content);
  assert.match(update, /Do not deploy \[2\]/);
  assert.match(update, /\[4\] toolResult/);
  assert.match(update, /\[5\] toolResult/);
  assert.match(update, /\[8\] assistant Reviewed/);
  assert.doesNotMatch(update, /Never deploy|private notes|arrived during summary/);
  const second = requests[4]!.messages;
  assert.deepEqual(roles(second), ["system", "user", "user"]);
  assert.match(
    contentText(second[1]!.content),
    /sequences 2 through 8[\s\S]*Reviewed both results/,
  );
  assert.equal(contentText(second[2]!.content), "next");
  assert.deepEqual(
    yield* store.query(
      "SELECT sequence, json_extract(message,'$.throughSequence') AS cutoff FROM events WHERE role = 'compaction' ORDER BY sequence",
    ),
    [
      { sequence: 6, cutoff: 2 },
      { sequence: 10, cutoff: 8 },
    ],
  );
  assert.deepEqual(
    yield* store.query(
      "SELECT json_extract(message,'$.content[0].text') AS original FROM events WHERE sequence=2",
    ),
    [{ original: old }],
  );

  const before = yield* store.open(yield* store.fork(sessionId, 5));
  assert.equal(before.context.compaction, undefined);
  assert.equal(contentText(before.context.entries[0]!.message.content), old);
  const after = yield* store.open(yield* store.fork(sessionId, 6));
  assert.equal(after.context.compaction?.summary, "Do not deploy [2].");
  assert.deepEqual(
    after.context.entries.map((e) => e.sequence),
    [3, 4, 5, 7],
  );
  const child = yield* store.fork(sessionId);
  for (const id of [sessionId, child]) {
    const resumed = yield* makeHarness({ ...options, store, sessionId: id });
    faux.appendResponses([reply("ok")]);
    yield* Effect.promise(() => resumed.prompt("resume"));
    const replay = requests.at(-1)!.messages;
    assert.deepEqual(replay.slice(0, 3), second);
    assert.equal(contentText(replay[3]!.content), "continued");
    assert.equal(replay.length, id === child ? 6 : 5);
    if (id === child) {
      assert.match(JSON.stringify(replay[4]), /fork/i);
    }
  }
  assert.equal(requests.length, 7);
});

const failure = Effect.gen(function* () {
  const { faux, options, requests } = provider();
  const h = yield* makeHarness(options);
  const failures: Array<string> = [];
  h.subscribe((event) => {
    if (
      event.type === "message_end" &&
      event.message.role === "assistant" &&
      event.message.errorMessage
    ) {
      failures.push(event.message.errorMessage);
    }
  });
  faux.setResponses([
    reply("y".repeat(1000)),
    reply("partial", { stopReason: "length" }),
    reply("recovered"),
    reply("ok"),
  ]);
  yield* Effect.promise(() => h.prompt(old));
  // A failed summary must leave pending notices queued for the retry.
  const notification = yield* h.runtime.evaluate({ code: 'notify("ready" + "n".repeat(4000))' });
  yield* h.runtime.result(notification);
  yield* Effect.promise(() => h.prompt("continue"));
  assert.match(failures[0] ?? "", /Compaction failed: length/);
  assert.equal((yield* h.store.open(h.sessionId)).context.compaction, undefined);
  yield* Effect.promise(() => h.prompt("retry"));
  assert.match(contentText(requests[2]!.messages.at(-1)!.content), /Never deploy/);
  assert.match(contentText(requests[3]!.messages[1]!.content), /recovered/);
  assert.match(contentText(requests[3]!.messages.at(-1)!.content), /ready/);
});

// Opening a long history can require several requests before the first
// conversational reply. Only the complete replacement belongs in history.
const interrupted = Effect.gen(function* () {
  const { faux, options, requests } = provider();
  const { store } = yield* makeHarness(options);
  const source = yield* store.open();
  for (const content of ["first", "second"]) {
    yield* source.append({ role: "user", timestamp: 1, content: content + ".".repeat(30_000) });
  }
  const h = yield* makeHarness({ ...options, store, sessionId: source.id });
  const stopped = Promise.withResolvers<void>();
  faux.setResponses([
    reply("first pass"),
    async (_, request) => {
      stopped.resolve();
      await new Promise((resolve) => {
        request?.signal?.addEventListener("abort", resolve, { once: true });
      });
      return reply("discard");
    },
    reply("first pass again"),
    reply("complete"),
    reply("ok"),
  ]);
  const run = yield* Effect.forkChild(Effect.promise(() => h.prompt("continue")));
  yield* Effect.promise(() => stopped.promise);
  h.abort();
  yield* Fiber.join(run);
  assert.equal((yield* store.open(source.id)).context.compaction, undefined);
  assert.match(contentText(requests[1]!.messages.at(-1)!.content), /first pass[\s\S]*second/);
  yield* Effect.promise(() => h.prompt("retry"));
  assert.equal(h.cacheStats().requests, 5);
  assert.match(contentText(requests[4]!.messages[1]!.content), /complete/);
  assert.deepEqual(yield* store.query("SELECT count(*) AS n FROM events WHERE role='compaction'"), [
    { n: 1 },
  ]);
});

const rejected = () => reply([], { stopReason: "error", errorMessage: "prompt is too long" });
const overflow = Effect.gen(function* () {
  const { faux, options, requests } = provider();
  const h = yield* makeHarness(options);
  const errors: Array<string> = [];
  let runs = 0;
  h.subscribe((event) => {
    if (event.type === "tool_execution_start") {
      runs++;
    }
    if (
      event.type === "message_end" &&
      event.message.role === "assistant" &&
      event.message.errorMessage
    ) {
      errors.push(event.message.errorMessage);
    }
  });
  faux.setResponses([
    reply(fauxToolCall("exec", { code: 'notify("done");return 42' }), { stopReason: "toolUse" }),
    rejected(),
    reply("summary"),
    reply("ok"),
    rejected(),
    reply("second summary"),
    rejected(),
    reply("partial", { stopReason: "error", errorMessage: "prompt is too long" }),
  ]);
  yield* Effect.promise(() => h.prompt("start"));
  assert.equal(runs, 1);
  assert.deepEqual(errors, []);
  assert.equal(requests.length, 4);
  const retry = requests[3]!.messages;
  assert.match(contentText(retry[1]!.content), /sequences 2 through 2/);
  assert.deepEqual(retry.slice(2), requests[1]!.messages.slice(2));
  assert.match(contentText(retry.at(-1)!.content), /done/);
  assert.deepEqual(yield* h.store.query("SELECT count(*) AS n FROM events WHERE transient=1"), [
    { n: 1 },
  ]);
  yield* Effect.promise(() => h.prompt("continue"));
  assert.equal(requests.length, 7);
  assert.deepEqual(errors, ["prompt is too long"]);
  yield* Effect.promise(() => h.prompt("partial"));
  assert.equal(requests.length, 8);
  assert.deepEqual(errors, ["prompt is too long", "prompt is too long"]);
});

const oversized = Effect.gen(function* () {
  const { faux, options, requests } = provider();
  const { store } = yield* makeHarness(options);
  const source = yield* store.open();
  const long = "🍎".repeat(24_000);
  yield* source.append({ role: "user", timestamp: 1, content: long });
  const h = yield* makeHarness({ ...options, store, sessionId: source.id });
  faux.setResponses([rejected(), reply("first fragment"), reply("complete"), reply("ok")]);
  yield* Effect.promise(() => h.prompt("next"));
  assert.equal(requests.length, 4);
  const pieces = requests.slice(1, 3).map((ctx) => {
    assert.equal(clampMaxTokensToContext(options.model, ctx, 2048), 2048);
    const content = contentText(ctx.messages.at(-1)!.content);
    assert.ok(content.isWellFormed());
    return content.slice(content.indexOf("🍎"));
  });
  assert.equal(pieces.join(""), long);
  assert.match(contentText(requests[3]!.messages[1]!.content), /complete/);
});

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      yield* scenario;
      yield* failure;
      yield* interrupted;
      yield* overflow;
      yield* oversized;
    }).pipe(Effect.provide(platform)),
  ),
);
console.log(process.versions.bun ? "bun" : "node");
