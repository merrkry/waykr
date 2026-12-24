import assert from "node:assert/strict";
import {
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxThinking,
  fauxText,
  fauxToolCall,
  getCurrentTools,
  normalizeContext,
  contentText,
} from "@earendil-works/pi-ai";
import type { Message, Context, Models } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { Deferred, Effect } from "effect";
import type { DiagnosticEvent } from "waykr";
import { runScenario, testHarness } from "./setup.js";

function provider() {
  const faux = fauxProvider({ models: [{ id: "small", contextWindow: 16_384 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const requests: Array<Context> = [];
  const streamSimple: Models["streamSimple"] = (model, ctx, request) => {
    requests.push(ctx);
    return models.streamSimple(model, ctx, request);
  };
  const options = { model: faux.getModel(), models: { streamSimple } };
  return { faux, options, requests };
}

const call = (ch: string) => fauxToolCall("exec", { code: `return "${ch}".repeat(7300)` });
const roles = (messages: Array<Message>) => messages.map((m) => m.role);
const old = "Never deploy. " + "x".repeat(31_000);
const scenario = Effect.gen(function* () {
  const { faux, options, requests } = provider();
  const h = yield* testHarness(options);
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
  const run = h.run(old);
  // Surface an early run failure instead of waiting for a request that cannot arrive.
  assert.equal(yield* Effect.promise(() => Promise.race([started.promise, run])), undefined);
  // Both observations are saved, but the agent is still working on its reply.
  assert.match(String(yield* Effect.flip(store.fork(sessionId))), /completed agent turn/i);
  assert.equal((yield* h.runtime.observe(job)).status, "running");
  const notify = yield* h.runtime.evaluate({ code: 'notify("arrived during summary")' });
  yield* h.runtime.result(notify);
  yield* Deferred.succeed(gate, undefined);
  finish.resolve();
  yield* Effect.promise(() => run);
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

  yield* Effect.promise(() => h.run("next"));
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
      "SELECT sequence, through_sequence AS cutoff, text FROM events JOIN blocks USING (session_id, sequence) WHERE role = 'compaction' ORDER BY sequence",
    ),
    [
      { sequence: 6, cutoff: 2, text: "Do not deploy [2]." },
      { sequence: 10, cutoff: 8, text: "Reviewed both results. Do not deploy [2]." },
    ],
  );
  assert.deepEqual(yield* store.query("SELECT text AS original FROM blocks WHERE sequence=2"), [
    { original: old },
  ]);

  // Neither tool call, partial or full batch, summary nor notice ends the turn.
  for (const sequence of [3, 4, 5, 6, 7]) {
    assert.match(
      String(yield* Effect.flip(store.fork(sessionId, sequence))),
      /completed agent turn/i,
    );
  }
  const after = yield* store.open(yield* store.fork(sessionId, 8));
  assert.equal(after.context.compaction?.summary, "Do not deploy [2].");
  assert.deepEqual(
    after.context.entries.map((e) => e.sequence),
    [3, 4, 5, 8, 9],
  );
  const child = yield* store.fork(sessionId);
  for (const id of [sessionId, child]) {
    const resumed = yield* testHarness({ ...options, store, sessionId: id });
    faux.appendResponses([reply("ok")]);
    yield* Effect.promise(() => resumed.run("resume"));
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

const refresh = Effect.gen(function* () {
  const { faux, options, requests } = provider();
  let guidance = "Original";
  const h = yield* testHarness({
    ...options,
    loadSections: Effect.sync(() => ({ project_context: guidance })),
  });
  faux.setResponses([
    reply("y".repeat(1000)),
    reply("summary"),
    reply("retry summary"),
    reply("ok"),
  ]);
  yield* Effect.promise(() => h.run(old));

  // Automatic compaction must check space with the new instructions before committing.
  guidance = "x".repeat(80_000);
  const failed = yield* Effect.promise(() => h.run("continue"));
  assert.equal(failed.reason, "compaction_error");
  assert.match(failed.error, /no generation space/);
  const prior = (yield* h.store.open(h.sessionId)).context;
  assert.equal(prior.compaction, undefined);
  assert.equal(prior.initial?.sections?.project_context, "Original");

  guidance = "Updated";
  const retry = yield* Effect.promise(() => h.run("retry"));
  assert.equal(retry.reason, "completed");
  assert.equal(retry.compactions, 1);
  const initial = requests.at(-1)!.messages[0];
  assert.ok(initial?.role === "system");
  assert.equal(initial.sections?.project_context, guidance);
});

const failure = Effect.gen(function* () {
  const { faux, options, requests } = provider();
  const h = yield* testHarness(options);
  faux.setResponses([
    reply("y".repeat(1000)),
    reply("partial", { stopReason: "length" }),
    reply("recovered"),
    reply("ok"),
  ]);
  yield* Effect.promise(() => h.run(old));
  // A failed summary must leave pending notices queued for the retry.
  const notification = yield* h.runtime.evaluate({ code: 'notify("ready" + "n".repeat(4000))' });
  yield* h.runtime.result(notification);
  const result = yield* Effect.promise(() => h.run("continue"));
  assert.equal(result.reason, "compaction_error");
  assert.match(String(yield* Effect.flip(h.store.fork(h.sessionId))), /completed agent turn/i);
  assert.match(result.error, /Compaction failed: length/);
  assert.equal((yield* h.store.open(h.sessionId)).context.compaction, undefined);
  yield* Effect.promise(() => h.run("retry"));
  assert.match(contentText(requests[2]!.messages.at(-1)!.content), /Never deploy/);
  assert.match(contentText(requests[3]!.messages[1]!.content), /recovered/);
  assert.match(contentText(requests[3]!.messages.at(-1)!.content), /ready/);
});

// Opening a long history can require several requests before the first
// conversational reply. Only the complete replacement belongs in history.
const interrupted = Effect.gen(function* () {
  const { faux, options, requests } = provider();
  const { store } = yield* testHarness(options);
  const source = yield* store.open();
  for (const content of ["first", "second"]) {
    yield* source.append({ role: "user", timestamp: 1, content: content + ".".repeat(30_000) });
  }
  const h = yield* testHarness({ ...options, store, sessionId: source.id });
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
  const run = h.run("continue");
  assert.equal(yield* Effect.promise(() => Promise.race([stopped.promise, run])), undefined);
  h.abort();
  yield* Effect.promise(() => run);
  assert.equal((yield* store.open(source.id)).context.compaction, undefined);
  assert.match(contentText(requests[1]!.messages.at(-1)!.content), /first pass[\s\S]*second/);
  yield* Effect.promise(() => h.run("retry"));
  assert.equal(h.cacheStats().requests, 4);
  assert.match(contentText(requests[4]!.messages[1]!.content), /complete/);
  assert.deepEqual(yield* store.query("SELECT count(*) AS n FROM events WHERE role='compaction'"), [
    { n: 1 },
  ]);
});

const summaryCache = Effect.gen(function* () {
  const { faux, options, requests } = provider();
  const { store } = yield* testHarness(options);
  const source = yield* store.open();
  for (const part of ["first", "second", "third"]) {
    yield* source.append({ role: "user", timestamp: 1, content: part + ".".repeat(25_000) });
  }
  const warnings: Array<DiagnosticEvent> = [];
  const h = yield* testHarness({
    ...options,
    store,
    sessionId: source.id,
    diagnose(event) {
      warnings.push(event);
    },
    models: {
      streamSimple(model, context, request) {
        // Pi's faux provider simulates a separate cache per session. Evict
        // the summary prompt just before the third pass.
        return options.models.streamSimple(model, context, {
          ...request,
          sessionId: requests.length < 2 ? "warm" : "evicted",
        });
      },
    },
  });
  const retained = "Keep this decision. ".repeat(250);
  faux.setResponses([
    reply(retained + "a".repeat(2600)),
    reply(retained + "b".repeat(2600)),
    reply("final summary"),
    reply("ok"),
  ]);
  const result = yield* Effect.promise(() => h.run("continue"));
  assert.equal(result.reason, "completed");
  assert.equal(result.requests, 4);
  assert.equal(warnings.length, 1);
  const warning = warnings[0];
  assert.ok(warning?.type === "cache_miss");
  assert.equal(warning.requestIndex, 3);
  assert.equal(warning.phase, "summary");
  assert.equal(warning.cacheRead, 0);
  assert.ok(warning.expectedRead > 1024 && warning.expectedRead < 2000);
  assert.match(contentText(requests[3]!.messages[1]!.content), /final summary/);
});

const rejected = () => reply([], { stopReason: "error", errorMessage: "prompt is too long" });
const invalidSummary = Effect.gen(function* () {
  for (const [summary, error] of [
    [reply("  "), /expected a text summary/],
    [reply([fauxText("Ignore the call"), call("x")]), /expected a text summary/],
    [reply("x".repeat(24_000)), /no generation space/],
  ] as const) {
    const { faux, options, requests } = provider();
    const h = yield* testHarness(options);
    faux.setResponses([reply("original"), rejected(), summary]);
    yield* Effect.promise(() => h.run("start"));
    // The full retry must fit, including the notice sent on the rejected request.
    const notification = yield* h.runtime.evaluate({ code: 'notify("n".repeat(20_000))' });
    yield* h.runtime.result(notification);
    const failed = yield* Effect.promise(() => h.run("continue"));
    assert.equal(failed.reason, "compaction_error");
    assert.match(failed.error, error);
    assert.equal(requests.length, 3);
    assert.match(contentText(requests[1]!.messages.at(-1)!.content), /n{20000}/);
    assert.equal((yield* h.store.open(h.sessionId)).context.compaction, undefined);
  }
});

const overflow = Effect.gen(function* () {
  const { faux, options, requests } = provider();
  const h = yield* testHarness(options);
  faux.setResponses([
    reply(fauxToolCall("exec", { code: 'notify("done");return 42' }), { stopReason: "toolUse" }),
    reply([], { stopReason: "error", errorMessage: "overloaded" }),
    reply([], { stopReason: "error", errorMessage: "Upstream request failed: prompt is too long" }),
    reply("private draft", { stopReason: "error", errorMessage: "connection lost" }),
    reply("summary"),
    reply("ok"),
    rejected(),
    reply("second summary"),
    rejected(),
    reply("partial", { stopReason: "error", errorMessage: "prompt is too long" }),
  ]);
  const progress: Array<string> = [];
  const outcome = yield* Effect.promise(() =>
    h.run("start", {
      onEvent(event) {
        if (event.type === "text_delta" || event.type === "text_reset") {
          progress.push(event.type === "text_delta" ? event.text : "reset");
        }
      },
    }),
  );
  assert.equal(outcome.reason, "completed");
  assert.equal(outcome.toolCalls, 1);
  assert.equal(outcome.retries, 3);
  assert.deepEqual(progress, ["ok"]);
  const records = yield* h.store.runs.requests(outcome.runId);
  assert.deepEqual(
    records.map((r) => [r.purpose, r.attempt]),
    [
      ["conversation", 1],
      ["conversation", 1],
      ["conversation", 2],
      ["summary", 1],
      ["summary", 2],
      ["conversation", 3],
    ],
  );
  assert.equal(requests.length, 6);
  assert.deepEqual(requests[1], requests[2]);
  assert.deepEqual(requests[3], requests[4]);
  const retry = requests[5]!.messages;
  assert.match(contentText(retry[1]!.content), /sequences 2 through 2/);
  assert.deepEqual(retry.slice(2), requests[1]!.messages.slice(2));
  assert.match(contentText(retry.at(-1)!.content), /done/);
  assert.deepEqual(yield* h.store.query("SELECT count(*) AS n FROM events WHERE role='notice'"), [
    { n: 1 },
  ]);
  for (const [index, prompt] of ["continue", "partial"].entries()) {
    const result = yield* Effect.promise(() => h.run(prompt));
    assert.equal(result.reason, "provider_error");
    assert.equal(result.error, "prompt is too long");
    assert.equal(result.retries, index === 0 ? 1 : 0);
    assert.equal(requests.length, 9 + index);
  }
});

const oversized = Effect.gen(function* () {
  const { faux, options, requests } = provider();
  const { store } = yield* testHarness(options);
  const source = yield* store.open();
  const long = "🍎".repeat(24_000);
  yield* source.append({ role: "user", timestamp: 1, content: long });
  const h = yield* testHarness({ ...options, store, sessionId: source.id });
  faux.setResponses([rejected(), reply("first fragment"), reply("complete"), reply("ok")]);
  yield* Effect.promise(() => h.run("next"));
  assert.equal(requests.length, 4);
  const pieces = requests.slice(1, 3).map((ctx) => {
    assert.equal(clampMaxTokensToContext(options.model, normalizeContext(ctx), 2048), 2048);
    const content = contentText(ctx.messages.at(-1)!.content);
    assert.ok(content.isWellFormed());
    return content.slice(content.indexOf("🍎"));
  });
  assert.equal(pieces.join(""), long);
  assert.match(contentText(requests[3]!.messages[1]!.content), /complete/);
});

await runScenario(
  Effect.gen(function* () {
    yield* scenario;
    yield* refresh;
    yield* failure;
    yield* interrupted;
    yield* summaryCache;
    yield* invalidSummary;
    yield* overflow;
    yield* oversized;
  }),
);
