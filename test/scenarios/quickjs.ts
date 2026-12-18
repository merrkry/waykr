import assert from "node:assert/strict";
import { Deferred, Effect } from "effect";
import { json } from "../../src/execution/result.js";
import { makeRuntime } from "../../src/runtime.js";
import { platform } from "../../src/platform.js";

const scenario = Effect.gen(function* () {
  const runtime = yield* makeRuntime({ limits: { maxRunning: 2 } });
  const error = yield* runtime.evaluate(
    { code: 'try { await fail() } catch (e) { throw TypeError("guest: " + e.message) }' },
    {
      fail: () => Effect.fail(new Error("host failure")),
    },
  );
  assert.deepEqual(yield* runtime.result(error), {
    status: "failed",
    error: json({ name: "TypeError", message: "guest: host failure" }),
  });

  const started = yield* Deferred.make<void>();
  const released = yield* Deferred.make<void>();
  const blocked = yield* runtime.evaluate(
    { code: "await block()" },
    {
      block: () =>
        Effect.andThen(Deferred.succeed(started, undefined), Effect.never).pipe(
          Effect.ensuring(Deferred.succeed(released, undefined)),
        ),
    },
  );
  yield* Deferred.await(started);
  yield* runtime.cancel(blocked);
  assert.deepEqual(yield* runtime.result(blocked), { status: "cancelled" });
  assert.ok(yield* Deferred.isDone(released));

  const busy = Effect.fnUntraced(function* (loop: string) {
    const ready = yield* Deferred.make<void>();
    const id = yield* runtime.evaluate(
      { code: 'text("busy"); ready(); ' + loop },
      {
        ready: () => Deferred.succeed(ready, undefined),
      },
    );
    yield* Deferred.await(ready);
    const first = yield* runtime.observe(id, { maxBytes: 4 });
    assert.equal(new TextDecoder().decode(first.output?.data), "busy");
    return id;
  });
  for (const loop of ["while(true){}", "while(true) await null"]) {
    const id = yield* busy(loop);
    assert.equal((yield* runtime.observe(id, { waitMs: 5 })).status, "running");
    const other = yield* runtime.evaluate({ code: "return 42" });
    assert.deepEqual(yield* runtime.result(other), { status: "succeeded", value: json(42) });
    yield* runtime.cancel(id);
    assert.deepEqual(yield* runtime.result(id), { status: "cancelled" });
  }
  const bytes = 2 * 1024 * 1024 - 1;
  const large = yield* runtime.evaluate({
    code: 'text("x".repeat(input) + "😀"); return input',
    input: bytes,
  });
  assert.deepEqual(yield* runtime.result(large), { status: "succeeded", value: json(bytes) });
  const last = yield* runtime.observe(large, { offset: bytes - 1 });
  assert.equal(last.output?.eof, true);
  assert.equal(new TextDecoder().decode(last.output?.data), "x😀");

  const closing = yield* Deferred.make<void>();
  const cleaned = yield* Deferred.make<void>();
  yield* runtime.evaluate(
    { code: "await stop()" },
    {
      stop: () =>
        Effect.andThen(Deferred.succeed(closing, undefined), Effect.never).pipe(
          Effect.ensuring(Deferred.succeed(cleaned, undefined)),
        ),
    },
  );
  yield* Deferred.await(closing);
  yield* busy('while(true) text("x".repeat(65536))');
  yield* runtime.shutdown;
  assert.ok(yield* Deferred.isDone(cleaned));
  assert.deepEqual(yield* runtime.usage(), {
    running: 0,
    records: 0,
    historyBytes: 0,
    resultBytes: 0,
  });
});

await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
console.log(process.versions.bun ? "bun" : "node");
