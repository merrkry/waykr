import assert from "node:assert/strict";
import { Deferred, Effect, Fiber, Stream } from "effect";
import { json } from "../../src/execution/result.js";
import { CapacityExceeded } from "../../src/execution/supervisor.js";
import { makeSession } from "../../src/session.js";
import { platform } from "../../src/platform.js";

const scenario = Effect.gen(function* () {
  const session = yield* makeSession({ maxRunning: 2 });
  const reading = yield* Deferred.make<void>();
  const issues = yield* Deferred.make<number[]>();
  let queries = 0;
  const join = yield* session.evaluate(
    {
      code: `
    const commits = input.commits
    text("waiting")
    const rows = await issues()
    text("done")
    return rows.filter(x => commits.includes(x))
    `,
      input: { commits: [7, 9] },
    },
    {
      issues: () =>
        Effect.gen(function* () {
          queries++;
          yield* Deferred.succeed(reading, undefined);
          return yield* Deferred.await(issues);
        }),
    },
  );
  yield* Deferred.await(reading);
  const preview = yield* session.observe(join, { waitMs: 5, maxBytes: 3 });
  assert.equal(preview.status, "running");
  assert.equal(new TextDecoder().decode(preview.output?.data), "wai");
  const waiting = yield* Effect.forkChild(session.observe(join, { waitMs: 5000 }), {
    startImmediately: true,
  });
  yield* Fiber.interrupt(waiting);
  assert.equal((yield* session.observe(join)).status, "running");
  const requested = yield* Deferred.make<void>();
  const filter = session.evaluate(
    {
      code: "const [ids, fixed] = await Promise.all([prior(), ci()]); return ids.filter(id=>!fixed.includes(id))",
    },
    {
      prior: () =>
        session.result(join).pipe(
          Effect.map((out) => {
            if (out.status !== "succeeded" || out.value.type !== "json")
              throw new Error("Missing join");
            return out.value.value;
          }),
        ),
      ci: () => Effect.as(Deferred.succeed(requested, undefined), [7]),
    },
  );
  const early = yield* filter;
  yield* Deferred.await(requested);
  assert.equal((yield* session.observe(join)).status, "running");
  assert.ok(
    (yield* Effect.flip(session.evaluate({ code: "return 0" }))) instanceof CapacityExceeded,
  );
  yield* Deferred.succeed(issues, [7, 9, 11]);
  assert.deepEqual(yield* session.result(early), { status: "succeeded", value: json([9]) });
  assert.deepEqual(yield* session.result(join), { status: "succeeded", value: json([7, 9]) });
  const late = yield* filter;
  assert.deepEqual(yield* session.result(late), { status: "succeeded", value: json([9]) });
  const rest = yield* session.observe(join, { offset: preview.output!.next });
  assert.equal(new TextDecoder().decode(rest.output?.data), "tingdone");
  assert.equal(rest.output?.eof, true);
  assert.equal(queries, 1);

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
    const id = yield* session.evaluate({ code: 'text("busy"); ' + loop });
    const execution = yield* session.execution(id);
    assert.equal(execution.kind, "quickjs");
    const first = yield* execution.output.stream().pipe(Stream.take(1), Stream.runCollect);
    assert.equal(new TextDecoder().decode(first[0]?.subarray(0, 4)), "busy");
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
