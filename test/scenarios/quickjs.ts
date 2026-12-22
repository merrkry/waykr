import assert from "node:assert/strict";
import { Deferred, Effect } from "effect";
import { json } from "#agent/execution/result.js";
import { WithBytes } from "#agent/quickjs/backend.js";
import { runScenario, testRuntime } from "./setup.js";

const scenario = Effect.gen(function* () {
  const runtime = yield* testRuntime({ limits: { maxRunning: 2 } });
  const web = yield* runtime.evaluate({
    code: `
      const url = new URL("https://example.org/?tag=a&tag=b")
      const headers = new Headers()
      for (const tag of url.searchParams.getAll("tag")) headers.append("X-Tag", tag)
      const copy = structuredClone({ tags: [...url.searchParams] })
      url.searchParams.set("tag", "c")
      return [headers.get("x-tag"), copy.tags, url.search]
    `,
  });
  assert.deepEqual(yield* runtime.result(web), {
    status: "succeeded",
    value: json([
      "a, b",
      [
        ["tag", "a"],
        ["tag", "b"],
      ],
      "?tag=c",
    ]),
  });

  // Both URL inputs and setter arguments cross the WASM string boundary.
  const bom = yield* runtime.evaluate({
    code: `
      const url = new URL("\\uFEFFfile", "https://example.org/")
      url.search = "\\uFEFFx=1"
      return [url.href, url.searchParams.get("\\uFEFFx")]
    `,
  });
  assert.deepEqual(yield* runtime.result(bom), {
    status: "succeeded",
    value: json(["https://example.org/%EF%BB%BFfile?%EF%BB%BFx=1", "1"]),
  });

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

  // OOM and global mutations must not leak to subsequent executions reusing a warm worker.
  const oom = yield* runtime.evaluate({
    code: "globalThis.leaked = 1; return new ArrayBuffer(8 * 1024 * 1024).byteLength",
    memoryLimit: 2 * 1024 * 1024,
  });
  assert.equal((yield* runtime.result(oom)).status, "failed");
  const clean = yield* runtime.evaluate({ code: "return typeof leaked" });
  assert.deepEqual(yield* runtime.result(clean), { status: "succeeded", value: json("undefined") });

  // Many suspended scripts parked behind a shared dependency remain unaffected by a CPU loop.
  const many = yield* testRuntime({ limits: { maxRunning: 32 } });
  const sharedGate = yield* Deferred.make<number>();
  const producer = yield* many.evaluate(
    { code: "return await waitShared()" },
    { waitShared: () => Deferred.await(sharedGate) },
  );
  const waiters = yield* Effect.forEach(
    Array.from({ length: 16 }, (_, i) => i),
    (i) =>
      many.evaluate({
        input: { producer, i },
        code: "return (await execution(input.producer).result()) + input.i",
      }),
  );
  const hostile = yield* many.evaluate({
    code: 'for (;;) { try { text("x".repeat(65536)) } catch {} }',
  });
  yield* Effect.sleep("80 millis");
  yield* Deferred.succeed(sharedGate, 100);
  for (const [i, id] of waiters.entries()) {
    assert.deepEqual(yield* many.result(id), { status: "succeeded", value: json(100 + i) });
  }
  yield* many.cancel(hostile);
  assert.deepEqual(yield* many.result(hostile), { status: "cancelled" });
  yield* many.shutdown;

  // Queued replies snapshot mutable host byte buffers at handoff.
  const shared = new Uint8Array(1);
  const isolated = yield* runtime.evaluate(
    {
      code: "const a = readShared(1); const b = readShared(2); for (let i = 0; i < 200000; i++); return [(await a).data[0], (await b).data[0]]",
    },
    {
      readShared: ([n]) =>
        Effect.sync(() => {
          shared[0] = Number(n);
          return new WithBytes({}, shared);
        }),
    },
  );
  assert.deepEqual(yield* runtime.result(isolated), { status: "succeeded", value: json([1, 2]) });

  // Worker message deserialization errors (e.g. deeply nested results) fail cleanly
  // instead of stranding the worker or execution.
  const deep = yield* runtime.evaluate({
    code: "let a = 1; for (let i = 0; i < 4000; i++) a = [a]; return a",
  });
  const deepOutcome = yield* runtime.result(deep);
  assert.ok(deepOutcome.status === "failed" || deepOutcome.status === "succeeded");
  assert.deepEqual(yield* runtime.result(yield* runtime.evaluate({ code: "return 9" })), {
    status: "succeeded",
    value: json(9),
  });

  // Non-cloneable host replies fail the execution cleanly and leave workers reusable.
  for (const broken of [
    new Proxy({ x: 1 }, {}),
    {
      get x(): number {
        throw new Error("broken getter");
      },
    },
  ]) {
    const failed = yield* runtime.evaluate(
      { code: "return await brokenReply()" },
      { brokenReply: () => Effect.succeed(broken) },
    );
    assert.equal((yield* runtime.result(failed)).status, "failed");
  }
  assert.deepEqual(yield* runtime.result(yield* runtime.evaluate({ code: "return 7" })), {
    status: "succeeded",
    value: json(7),
  });

  // Program input is captured at submission even when dispatch waits for worker startup.
  const mutableInput = { x: 1 };
  const freshRuntime = yield* testRuntime();
  const captured = yield* freshRuntime.evaluate({ code: "return input.x", input: mutableInput });
  mutableInput.x = 2;
  assert.deepEqual(yield* freshRuntime.result(captured), { status: "succeeded", value: json(1) });
  const badInput = yield* freshRuntime.evaluate({
    code: "return input",
    input: new Proxy({ x: 1 }, {}),
  });
  assert.equal((yield* freshRuntime.result(badInput)).status, "failed");
  yield* freshRuntime.shutdown;

  // The reserved script must finish within its default timeout while every
  // normal slot is still occupied, including time to start a new worker.
  const saturated = yield* testRuntime({ limits: { maxRunning: 8 } });
  yield* saturated.result(yield* saturated.evaluate({ code: "return 1" }));
  let startedLoops = 0;
  const allLoopsStarted = yield* Deferred.make<void>();
  for (let i = 0; i < 8; i++) {
    yield* saturated.evaluate(
      { code: "mark(); while (true) {}" },
      {
        mark: () =>
          Effect.sync(() => {
            if (++startedLoops === 8) {
              Deferred.doneUnsafe(allLoopsStarted, Effect.void);
            }
            return null;
          }),
      },
    );
  }
  yield* Deferred.await(allLoopsStarted);
  const reserved = yield* saturated.evaluate({ code: "return 42", useReservedSlot: true });
  assert.deepEqual(yield* saturated.result(reserved), { status: "succeeded", value: json(42) });
  assert.equal((yield* saturated.usage()).running, 8);
  yield* saturated.shutdown;

  // Normal work does not serialize behind a burst of CPU loops.
  const burst = yield* testRuntime({ limits: { maxRunning: 16 } });
  yield* burst.result(yield* burst.evaluate({ code: "return 1" }));
  let burstStarted = 0;
  const allBurstStarted = yield* Deferred.make<void>();
  const burstLoops: Array<number> = [];
  for (let i = 0; i < 8; i++) {
    burstLoops.push(
      yield* burst.evaluate(
        { code: "mark(); while (true) {}" },
        {
          mark: () =>
            Effect.sync(() => {
              if (++burstStarted === 8) {
                Deferred.doneUnsafe(allBurstStarted, Effect.void);
              }
              return null;
            }),
        },
      ),
    );
  }
  const behindBurst = yield* burst.evaluate({ code: "return 42" });
  assert.deepEqual(yield* burst.result(behindBurst), { status: "succeeded", value: json(42) });
  yield* Deferred.await(allBurstStarted);
  for (const id of burstLoops) {
    yield* burst.cancel(id);
    assert.deepEqual(yield* burst.result(id), { status: "cancelled" });
  }
  yield* burst.shutdown;

  const heavyHold = yield* testRuntime({ limits: { reservedSlotTimeoutMs: 120 } });
  const held = yield* Deferred.make<void>();
  const bigVm = yield* heavyHold.evaluate(
    {
      code: "const a = []; for (let i = 0; i < 600000; i++) a.push({ x: i }); await gate(); return a.length",
    },
    { gate: () => Effect.andThen(Deferred.succeed(held, undefined), Effect.never) },
  );
  yield* Deferred.await(held);
  yield* Effect.sleep("5 millis");
  const immediate = yield* heavyHold.evaluate({ code: "return 42", useReservedSlot: true });
  const fastNormal = yield* heavyHold.evaluate({ code: "return 43" });
  assert.deepEqual(yield* heavyHold.result(immediate), { status: "succeeded", value: json(42) });
  assert.deepEqual(yield* heavyHold.result(fastNormal), { status: "succeeded", value: json(43) });
  yield* heavyHold.cancel(bigVm);
  yield* heavyHold.shutdown;

  // Forced cancellation waits for the terminated worker thread to exit before settling.
  if (!process.versions.bun) {
    const events: Array<string> = [];
    const onWorker = (w: { once(event: "exit", fn: () => void): void }) => {
      w.once("exit", () => events.push("exit"));
    };
    process.on("worker", onWorker);
    try {
      const forced = yield* testRuntime();
      const pinged = yield* Deferred.make<void>();
      const heavy = yield* forced.evaluate(
        {
          code: "const data = new Uint32Array(12000000); for (let i = 0; i < data.length; i++) data[i] = i * 104729; ping(); data.sort(); return data[0]",
        },
        { ping: () => Effect.as(Deferred.succeed(pinged, undefined), null) },
      );
      yield* Deferred.await(pinged);
      yield* Effect.sleep("2 millis");
      yield* forced.cancel(heavy);
      assert.deepEqual(yield* forced.result(heavy), { status: "cancelled" });
      events.push("cancelled");
      yield* forced.shutdown;
      assert.equal(events[0], "exit");
    } finally {
      process.off("worker", onWorker);
    }

    // Cancelling while a worker is already terminating from messageerror still waits for exit.
    const raceEvents: Array<string> = [];
    const raceRuntime = yield* testRuntime();
    let raceId = 0;
    const onRaceWorker = (w: { once(event: "exit" | "messageerror", fn: () => void): void }) => {
      w.once("exit", () => raceEvents.push("exit"));
      w.once("messageerror", () => {
        raceEvents.push("messageerror");
        Effect.runFork(raceRuntime.cancel(raceId));
      });
    };
    process.on("worker", onRaceWorker);
    try {
      raceId = yield* raceRuntime.evaluate({
        code: "let a = 1; for (let i = 0; i < 4000; i++) a = [a]; return a",
      });
      const raceOutcome = yield* raceRuntime.result(raceId);
      raceEvents.push(raceOutcome.status);
      yield* raceRuntime.shutdown;
      assert.equal(raceEvents[0], "messageerror");
      assert.equal(raceEvents[1], "exit");
    } finally {
      process.off("worker", onRaceWorker);
    }
  }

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

await runScenario(scenario);
