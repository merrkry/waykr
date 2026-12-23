import assert from "node:assert/strict";
import {
  createAssistantMessageEventStream,
  createModels,
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { Effect } from "effect";
import { runScenario, testHarness } from "./setup.js";

const faux = fauxProvider({ models: [{ id: "small", contextWindow: 16_384 }] });
const models = createModels();
models.setProvider(faux.provider);
const model = faux.getModel();
const options = { model, models };

const longRun = Effect.gen(function* () {
  const h = yield* testHarness(options);
  let tools = 0;
  let summaries = 0;
  let largest = 0;
  const count = 16;
  faux.setResponses(
    Array.from({ length: 3 * count }, () => (ctx) => {
      if (!getCurrentTools(ctx.messages).length) {
        summaries++;
        return reply("Continue counting.");
      }
      largest = Math.max(largest, ctx.messages.length);
      if (tools === count) {
        return reply("finished");
      }
      tools++;
      return reply(fauxToolCall("exec", { code: 'return "x".repeat(15000)' }), {
        stopReason: "toolUse",
      });
    }),
  );
  const outcome = yield* Effect.promise(() => h.run("start"));
  assert.equal(outcome.reason, "completed");
  assert.equal(tools, count);
  assert.ok(summaries >= count / 2);
  assert.ok(largest < 10);
  assert.deepEqual(
    yield* h.store.query("SELECT COUNT(*) AS n FROM events WHERE role='toolResult'"),
    [{ n: count }],
  );
  const reopened = yield* h.store.open(h.sessionId);
  assert.ok(reopened.context.entries.length < 10);
});

const combined = Effect.gen(function* () {
  const h = yield* testHarness(options);
  let notices = "";
  let chunk = "";
  let room = Infinity;
  faux.setResponses(
    Array.from({ length: 10 }, () => (ctx) => {
      if (!getCurrentTools(ctx.messages).length) {
        return reply("Check output.");
      }
      for (const m of ctx.messages) {
        if (
          m.role === "user" &&
          typeof m.content === "string" &&
          m.content.startsWith("Execution notices")
        ) {
          notices += /"message":"(y+)"/.exec(m.content)?.[1] ?? "";
        }
        if (m.role === "toolResult") {
          for (const item of m.content) {
            if (item.type === "text") {
              chunk = /"chunk":"(x+)"/.exec(item.text)?.[1] ?? chunk;
            }
          }
        }
      }
      room = Math.min(room, clampMaxTokensToContext(model, ctx, model.maxTokens));
      if (ctx.messages.length === 2) {
        return reply(
          fauxToolCall("exec", { code: 'text("x".repeat(30000)); notify("y".repeat(26000))' }),
          { stopReason: "toolUse" },
        );
      }
      return reply("ok");
    }),
  );
  assert.equal((yield* Effect.promise(() => h.run("run"))).reason, "completed");
  assert.ok(chunk.length > 0);
  assert.ok(notices.length > 0);
  assert.equal((yield* Effect.promise(() => h.run("continue"))).reason, "completed");
  assert.equal(notices, "y".repeat(26_000));
  assert.ok(room > 1);
});

const transient = Effect.gen(function* () {
  const h = yield* testHarness(options);
  const job = yield* h.runtime.evaluate({ code: 'notify("n".repeat(15400))' });
  yield* h.runtime.result(job);
  const sent: Array<Array<Message>> = [];
  faux.setResponses(
    Array.from({ length: 3 }, () => ({ messages }) => {
      sent.push(messages);
      return reply("ok");
    }),
  );
  const first = yield* Effect.promise(() => h.run("x".repeat(14_500)));
  assert.equal(first.reason, "completed");
  assert.ok(first.usage.input > 9000);
  assert.match(JSON.stringify(sent[0]!.at(-1)), /n{15400}/);
  const second = yield* Effect.promise(() => h.run("continue"));
  assert.equal(second.reason, "completed");
  assert.equal(second.compactions, 0);
  assert.deepEqual(sent[1]!.slice(0, 2), sent[0]!.slice(0, 2));
  assert.doesNotMatch(JSON.stringify(sent[1]), /Execution notices/);
  assert.equal(h.cacheStats().recent[0]?.promptTokens, first.usage.input);
});

const stalled = Effect.gen(function* () {
  const started = Promise.withResolvers<void>();
  const { h, run } = yield* Effect.scoped(
    Effect.gen(function* () {
      const h = yield* testHarness({
        model,
        models: {
          streamSimple: () => {
            started.resolve();
            return createAssistantMessageEventStream();
          },
        },
      });
      yield* h.runtime.evaluate({ code: "while(true){}" });
      const run = h.run("start");
      yield* Effect.promise(() => started.promise);
      return { h, run };
    }),
  );
  assert.equal((yield* Effect.promise(() => run)).reason, "aborted");
  assert.equal(
    (yield* Effect.flip(h.runtime.evaluate({ code: "return 1" }))).name,
    "SupervisorClosed",
  );
  yield* Effect.promise(() => assert.rejects(h.run("again"), /closed/i));
});

await runScenario(
  Effect.gen(function* () {
    yield* stalled;
    yield* combined;
    yield* transient;
    yield* longRun;
  }),
);
