import assert from "node:assert/strict";
import { Deferred, Effect, Fiber, Schema, Stream } from "effect";
import { makeLocalEnvironment } from "#agent/environment.js";
import { readContent } from "#agent/execution/consumer.js";
import { makeObserver } from "#agent/harness/observe.js";
import { newBatch } from "#agent/harness/presentation.js";
import { makeRuntime } from "#agent/runtime.js";
import { runScenario } from "./setup.js";

const batch = () => newBatch(128_000, 20_000);
const deadline = () => performance.now() + 3000;
const update = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ chunk: Schema.optionalKey(Schema.String) })),
);

const scenario = Effect.gen(function* () {
  const reading = yield* Deferred.make<void>();
  const pixels = yield* Deferred.make<Uint8Array>();
  let attempts = 0;
  const runtime = yield* makeRuntime({
    environment: {
      ...(yield* makeLocalEnvironment()),
      readFile: () =>
        Stream.fromEffect(
          Effect.gen(function* () {
            if (++attempts === 2) {
              yield* Deferred.succeed(reading, undefined);
            }
            return yield* Deferred.await(pixels);
          }),
        ),
    },
  });
  const processId = yield* runtime.spawn({
    executable: "bash",
    args: ["-c", String.raw`printf '\377\360\237\215\216'`],
  });
  yield* runtime.result(processId);
  const proc = yield* runtime.execution(processId);
  assert.equal(proc.kind, "process");
  const processOutput = proc.output;
  const invalid = readContent(processOutput, 0, 3);
  assert.deepEqual(invalid.parts, [{ type: "text", text: "�", lossy: true }]);
  assert.equal(invalid.next, 1);
  assert.deepEqual(readContent(processOutput, invalid.next, 4).parts, [
    { type: "text", text: "🍎" },
  ]);

  const id = yield* runtime.evaluate({
    code: 'text("before"); displayImage(file("one.png")); text("after")',
  });
  yield* runtime.result(id);
  const script = yield* runtime.execution(id);
  assert.equal(script.kind, "quickjs");
  const output = script.output;
  const all = readContent(output, 0, 4096);
  assert.deepEqual(all.parts, [
    { type: "text", text: "before" },
    { type: "reference", reference: { type: "image", source: { type: "file", path: "one.png" } } },
    { type: "text", text: "after" },
  ]);
  assert.equal(all.eof, true);

  const observe = makeObserver(runtime, true);
  const first = yield* observe(id, deadline(), { ...batch(), imageBytes: 0 });
  assert.match(JSON.stringify(first.content), /before/);
  assert.match(JSON.stringify(first.content), /continueWith/);
  assert.doesNotMatch(JSON.stringify(first.content), /after/);
  assert.equal(attempts, 0);

  // Let both observations reach the same reference before either can render it.
  const a = yield* Effect.forkChild(observe(id, deadline(), batch()));
  const b = yield* Effect.forkChild(observe(id, deadline(), batch()));
  yield* Deferred.await(reading).pipe(Effect.timeout(2000));
  yield* Deferred.succeed(pixels, Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10));
  const resumed = [yield* Fiber.join(a), yield* Fiber.join(b)];
  const delivered = resumed
    .flatMap((r) => r.content)
    .flatMap((part) => (part.type === "image" ? ["image"] : [update(part.text).chunk]))
    .filter(Boolean);
  assert.deepEqual(delivered, ["image", "after"]);
  assert.deepEqual(readContent(output, 0, 4096), all);
  const done = yield* observe(id, deadline(), batch());
  assert.doesNotMatch(JSON.stringify(done.content), /before|after|"type":"image"/);

  const source = yield* runtime.evaluate({ code: "return new Uint8Array([0])" });
  yield* runtime.result(source);
  const broken = yield* runtime.evaluate({
    code: 'displayImage({type:"result", id:input});text("tail")',
    input: source,
  });
  yield* runtime.result(broken);
  yield* runtime.release(source);
  const rejected = yield* observe(broken, deadline(), batch());
  assert.match(JSON.stringify(rejected.content), /imageError/);
  const tail = yield* observe(broken, deadline(), batch());
  assert.match(JSON.stringify(tail.content), /tail/);
  assert.doesNotMatch(JSON.stringify(tail.content), /imageError/);
});
await runScenario(scenario);
