import assert from "node:assert/strict";
import { Deferred, Effect } from "effect";
import { json } from "../../src/execution/result.js";
import { makeSession } from "../../src/session.js";
import { platform } from "../../src/platform.js";

const scenario = Effect.gen(function* () {
  const session = yield* makeSession({ maxRunning: 2 });
  const error = yield* session.evaluate(
    { code: 'try { await fail() } catch (e) { throw TypeError("guest: " + e.message) }' },
    {
      fail: () => Effect.fail(new Error("host failure")),
    },
  );
  assert.deepEqual(yield* session.result(error), {
    status: "failed",
    error: json({ name: "TypeError", message: "guest: host failure" }),
  });

  const started = yield* Deferred.make<void>();
  const released = yield* Deferred.make<void>();
  const blocked = yield* session.evaluate(
    { code: "await block()" },
    {
      block: () =>
        Effect.andThen(Deferred.succeed(started, undefined), Effect.never).pipe(
          Effect.ensuring(Deferred.succeed(released, undefined)),
        ),
    },
  );
  yield* Deferred.await(started);
  yield* session.cancel(blocked);
  assert.deepEqual(yield* session.result(blocked), { status: "cancelled" });
  assert.ok(yield* Deferred.isDone(released));

  const busy = Effect.fnUntraced(function* (loop: string) {
    const ready = yield* Deferred.make<void>();
    const id = yield* session.evaluate(
      { code: 'text("busy"); ready(); ' + loop },
      {
        ready: () => Deferred.succeed(ready, undefined),
      },
    );
    yield* Deferred.await(ready);
    const first = yield* session.observe(id, { maxBytes: 4 });
    assert.equal(new TextDecoder().decode(first.output?.data), "busy");
    return id;
  });
  for (const loop of ["while(true){}", "while(true) await null"]) {
    const id = yield* busy(loop);
    assert.equal((yield* session.observe(id, { waitMs: 5 })).status, "running");
    const other = yield* session.evaluate({ code: "return 42" });
    assert.deepEqual(yield* session.result(other), { status: "succeeded", value: json(42) });
    yield* session.cancel(id);
    assert.deepEqual(yield* session.result(id), { status: "cancelled" });
  }
  const bytes = 2 * 1024 * 1024 - 1;
  const large = yield* session.evaluate({
    code: 'text("x".repeat(input) + "😀"); return input',
    input: bytes,
  });
  assert.deepEqual(yield* session.result(large), { status: "succeeded", value: json(bytes) });
  const last = yield* session.observe(large, { offset: bytes - 1 });
  assert.equal(last.output?.eof, true);
  assert.equal(new TextDecoder().decode(last.output?.data), "x😀");

  const closing = yield* Deferred.make<void>();
  const cleaned = yield* Deferred.make<void>();
  yield* session.evaluate(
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
  yield* session.shutdown;
  assert.ok(yield* Deferred.isDone(cleaned));
  assert.deepEqual(yield* session.usage(), {
    running: 0,
    records: 0,
    historyBytes: 0,
    resultBytes: 0,
  });
});

await Effect.runPromise(Effect.scoped(scenario.pipe(Effect.provide(platform))));
console.log(process.versions.bun ? "bun" : "node");
